import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderTurnTokenUsage,
  ProviderInteractionMode,
  ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { stripTerminalEscapes } from "@t3tools/provider-core/server/cloud/cli";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { redactUrlCredentials } from "@t3tools/shared/cloud";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const UnknownFromJson = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownOption(UnknownFromJson);

const VALID_CLAUDE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const SESSION_ID_PATTERN = /(?:Session ID:\s*|\b)((?:session|cse)_[A-Za-z0-9_-]+)/iu;
const SESSION_URL_PATTERN = /(https:\/\/claude\.ai\/code\/[^\s)\]'"`<>]+)/iu;
const BRANCH_LINE_PATTERN = /(?:^|\n)\s*(?:Git\s+)?Branch\s*:\s*([A-Za-z0-9._/-]+)/iu;
const PR_URL_PATTERN =
  /https:\/\/(?:github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+|gitlab\.com\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/-\/merge_requests\/\d+)/iu;
const THEME_PICKER_PATTERN = /choosethetextstyle|choose\s+the\s+text\s+style/iu;

export interface ClaudeCloudUsageSummary {
  readonly inputTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly outputTokens: number;
  readonly reasoningOutputTokens?: number;
  readonly contextWindow?: number;
  readonly totalCostUsd?: number;
}

export interface ClaudeFollowupJsonResult {
  readonly ok: boolean;
  readonly sessionId?: string;
  readonly url?: string;
  readonly branch?: string;
  readonly prUrl?: string;
  readonly result?: string;
  readonly error?: string;
  readonly usage?: ClaudeCloudUsageSummary;
}

type ClaudeCloudLaunchParse =
  | { readonly kind: "theme_picker" }
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly url?: string;
      readonly branch?: string;
      readonly prUrl?: string;
      readonly strippedOutput: string;
    }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "pending" };

export interface ClaudeTranscriptEntry {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export type ClaudeTranscriptControlResult =
  | { readonly ok: true; readonly entries: ReadonlyArray<ClaudeTranscriptEntry> }
  | { readonly ok: false; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function readNonEmptyString(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): string | undefined {
  const value = readString(record, ...keys)?.trim();
  return value && value.length > 0 ? value : undefined;
}

function readFiniteNonNegativeNumber(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

function decodeJson(text: string): unknown {
  return Option.getOrUndefined(decodeUnknownJson(text));
}

export function buildClaudeCloudSessionUrl(sessionId: string): string {
  return redactUrlCredentials(`https://claude.ai/code/${encodeURIComponent(sessionId)}`);
}

export function extractClaudePrUrl(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const match = PR_URL_PATTERN.exec(text);
  return match?.[0] ? redactUrlCredentials(match[0]) : undefined;
}

function normalizeClaudeCliEffort(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === "ultracode") return "xhigh";
  return VALID_CLAUDE_EFFORTS.has(trimmed) ? trimmed : undefined;
}

export function sanitizeClaudeCloudEnv(
  env: NodeJS.ProcessEnv,
  explicitVarNames: ReadonlySet<string> = new Set(),
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    const isExplicit = explicitVarNames.has(upper);
    if (
      !isExplicit &&
      (upper === "CLAUDECODE" ||
        upper.startsWith("CLAUDE_CODE_") ||
        upper.startsWith("CLAUDE_SESSION_") ||
        upper.startsWith("ANTHROPIC_"))
    ) {
      continue;
    }
    next[key] = value;
  }
  return next;
}

export function buildClaudeCloudMcpConfigJson(input: {
  readonly remoteEndpoint: string;
  readonly authorizationHeader: string;
}): string {
  return JSON.stringify({
    mcpServers: {
      "t3-code": {
        type: "http",
        url: input.remoteEndpoint,
        headers: { Authorization: input.authorizationHeader },
      },
    },
  });
}

export function buildClaudeCloudLaunchArgs(input: {
  readonly cloudEnvironment?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly mcpConfigPath?: string | undefined;
  readonly prompt: string;
}): ReadonlyArray<string> {
  const env = input.cloudEnvironment?.trim();
  const model = input.model?.trim();
  const effort = normalizeClaudeCliEffort(input.effort);
  const mcpConfigPath = input.mcpConfigPath?.trim();
  const envArgs = !env
    ? []
    : env.startsWith("ccpool_")
      ? ["--environment", env]
      : ["--settings", JSON.stringify({ remote: { defaultEnvironmentId: env } })];
  return [
    "--cloud",
    ...envArgs,
    ...(mcpConfigPath ? ["--mcp-config", mcpConfigPath] : []),
    ...(model && model !== "default" ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []),
    ...(input.interactionMode === "plan" ? ["--permission-mode", "plan"] : []),
    "--",
    input.prompt,
  ];
}

export function buildClaudeCloudFollowupArgs(input: {
  readonly sessionId: string;
  readonly effort?: string | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly mcpConfigPath?: string | undefined;
}): ReadonlyArray<string> {
  const effort = normalizeClaudeCliEffort(input.effort);
  const mcpConfigPath = input.mcpConfigPath?.trim();
  return [
    "-p",
    "--cloud",
    input.sessionId,
    "--output-format",
    "json",
    ...(mcpConfigPath ? ["--mcp-config", mcpConfigPath] : []),
    ...(effort ? ["--effort", effort] : []),
    ...(input.interactionMode === "plan" ? ["--permission-mode", "plan"] : []),
  ];
}

function stripEchoedPrompt(text: string, echoedPrompt: string | undefined): string {
  const normalizedPrompt = echoedPrompt?.replaceAll("\r\n", "\n").trim();
  if (!normalizedPrompt) return text;
  const escaped = normalizedPrompt.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return text.replace(new RegExp(`(?:^|\\n)${escaped}(?=\\n|$)`, "u"), "\n").trimStart();
}

export function parseClaudeCloudLaunchOutput(
  rawOutput: string,
  options?: {
    readonly echoedPrompt?: string;
    readonly requireCompleteLine?: boolean;
  },
): ClaudeCloudLaunchParse {
  const stripped = stripEchoedPrompt(stripTerminalEscapes(rawOutput), options?.echoedPrompt);
  if (THEME_PICKER_PATTERN.test(stripped)) {
    return { kind: "theme_picker" };
  }
  const completeText = options?.requireCompleteLine
    ? stripped.includes("\n")
      ? stripped.slice(0, stripped.lastIndexOf("\n") + 1)
      : ""
    : stripped;
  if (completeText.length === 0) {
    return { kind: "pending" };
  }
  const sessionMatch = SESSION_ID_PATTERN.exec(completeText);
  const urlMatch = SESSION_URL_PATTERN.exec(completeText);
  const branchMatch = BRANCH_LINE_PATTERN.exec(completeText);
  const prUrl = extractClaudePrUrl(completeText);
  if (sessionMatch?.[1]) {
    return {
      kind: "session",
      sessionId: sessionMatch[1],
      ...(urlMatch?.[1] ? { url: redactUrlCredentials(urlMatch[1]) } : {}),
      ...(branchMatch?.[1] ? { branch: branchMatch[1].trim() } : {}),
      ...(prUrl ? { prUrl } : {}),
      strippedOutput: stripped,
    };
  }
  if (urlMatch?.[1]) {
    const trailingId = urlMatch[1].split("/").at(-1)?.split(/[?#]/u)[0];
    if (trailingId && /^(?:session|cse)_[A-Za-z0-9_-]+$/u.test(trailingId)) {
      return {
        kind: "session",
        sessionId: trailingId,
        url: redactUrlCredentials(urlMatch[1]),
        ...(branchMatch?.[1] ? { branch: branchMatch[1].trim() } : {}),
        ...(prUrl ? { prUrl } : {}),
        strippedOutput: stripped,
      };
    }
  }
  const lower = completeText.toLowerCase();
  if (
    lower.includes("not logged in") ||
    lower.includes("please run claude auth login") ||
    lower.includes("authentication failed") ||
    lower.includes("rate limit") ||
    lower.includes("usage limit") ||
    lower.includes("unknown environment")
  ) {
    return { kind: "error", message: completeText.trim() };
  }
  return { kind: "pending" };
}

function parseClaudeUsageSummary(
  parsed: Record<string, unknown>,
): ClaudeCloudUsageSummary | undefined {
  const usageRecord = isRecord(parsed["usage"]) ? parsed["usage"] : undefined;
  const modelUsageRecord = isRecord(parsed["modelUsage"]) ? parsed["modelUsage"] : undefined;
  const totalCostUsd = readFiniteNonNegativeNumber(parsed, "total_cost_usd", "cost_usd");

  let contextWindow: number | undefined;
  let ledgerInput = 0;
  let ledgerCacheRead = 0;
  let ledgerCacheCreation = 0;
  let ledgerOutput = 0;
  let ledgerThinking = 0;
  let ledgerCost = 0;
  let hasLedger = false;

  if (modelUsageRecord) {
    for (const entry of Object.values(modelUsageRecord)) {
      if (!isRecord(entry)) continue;
      const win = readFiniteNonNegativeNumber(entry, "contextWindow", "context_window");
      if (win !== undefined && win > 0 && (contextWindow === undefined || win > contextWindow)) {
        contextWindow = Math.round(win);
      }
      const inTok = readFiniteNonNegativeNumber(entry, "inputTokens", "input_tokens");
      const outTok = readFiniteNonNegativeNumber(entry, "outputTokens", "output_tokens");
      const cacheRead = readFiniteNonNegativeNumber(
        entry,
        "cacheReadInputTokens",
        "cache_read_input_tokens",
      );
      const cacheWrite = readFiniteNonNegativeNumber(
        entry,
        "cacheCreationInputTokens",
        "cache_creation_input_tokens",
      );
      const thinkingTok = readFiniteNonNegativeNumber(entry, "thinkingTokens", "thinking_tokens");
      const cost = readFiniteNonNegativeNumber(entry, "costUSD", "cost_usd");
      if (
        inTok !== undefined ||
        outTok !== undefined ||
        cacheRead !== undefined ||
        cacheWrite !== undefined
      ) {
        hasLedger = true;
        ledgerInput += Math.round(inTok ?? 0);
        ledgerCacheRead += Math.round(cacheRead ?? 0);
        ledgerCacheCreation += Math.round(cacheWrite ?? 0);
        ledgerOutput += Math.round(outTok ?? 0);
        ledgerThinking += Math.round(thinkingTok ?? 0);
      }
      if (cost !== undefined) {
        ledgerCost += cost;
      }
    }
  }

  let uncachedInput = usageRecord
    ? readFiniteNonNegativeNumber(usageRecord, "input_tokens", "inputTokens")
    : undefined;
  let cachedInput = usageRecord
    ? readFiniteNonNegativeNumber(usageRecord, "cache_read_input_tokens", "cacheReadInputTokens")
    : undefined;
  let cacheCreation = usageRecord
    ? readFiniteNonNegativeNumber(
        usageRecord,
        "cache_creation_input_tokens",
        "cacheCreationInputTokens",
      )
    : undefined;
  let outputTokens = usageRecord
    ? readFiniteNonNegativeNumber(usageRecord, "output_tokens", "outputTokens")
    : undefined;
  const outputDetails =
    usageRecord && isRecord(usageRecord["output_tokens_details"])
      ? usageRecord["output_tokens_details"]
      : undefined;
  let reasoningOutputTokens = outputDetails
    ? readFiniteNonNegativeNumber(outputDetails, "thinking_tokens", "reasoning_tokens")
    : usageRecord
      ? readFiniteNonNegativeNumber(usageRecord, "thinking_tokens", "reasoning_output_tokens")
      : undefined;

  if (
    uncachedInput === undefined &&
    cachedInput === undefined &&
    cacheCreation === undefined &&
    outputTokens === undefined
  ) {
    if (!hasLedger) return undefined;
    uncachedInput = ledgerInput;
    cachedInput = ledgerCacheRead;
    cacheCreation = ledgerCacheCreation;
    outputTokens = ledgerOutput;
    if (ledgerThinking > 0) reasoningOutputTokens = ledgerThinking;
  }

  const totalInput =
    Math.round(uncachedInput ?? 0) + Math.round(cachedInput ?? 0) + Math.round(cacheCreation ?? 0);
  const roundedOutput = Math.round(outputTokens ?? 0);
  if (totalInput === 0 && roundedOutput === 0) return undefined;

  const resolvedCost = totalCostUsd ?? (ledgerCost > 0 ? ledgerCost : undefined);
  return {
    inputTokens: totalInput,
    ...(cachedInput !== undefined ? { cachedInputTokens: Math.round(cachedInput) } : {}),
    ...(cacheCreation !== undefined ? { cacheCreationTokens: Math.round(cacheCreation) } : {}),
    outputTokens: roundedOutput,
    ...(reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: Math.round(reasoningOutputTokens) }
      : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(resolvedCost !== undefined ? { totalCostUsd: resolvedCost } : {}),
  };
}

export function toClaudeCloudTokenUsage(
  usage: ClaudeCloudUsageSummary | undefined,
  updatedAtIso: string,
): OrchestrationV2ProviderTurnTokenUsage | undefined {
  if (!usage) return undefined;
  const usedTokens = usage.inputTokens + usage.outputTokens;
  if (usedTokens === 0) return undefined;
  return {
    usedTokens,
    maxTokens: usage.contextWindow ?? null,
    inputTokens: usage.inputTokens,
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    outputTokens: usage.outputTokens,
    ...(usage.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: usage.reasoningOutputTokens }
      : {}),
    updatedAt: updatedAtIso,
  };
}

export function toClaudeCloudContextUsage(
  usage: ClaudeCloudUsageSummary | undefined,
): ThreadTokenUsageSnapshot | undefined {
  if (!usage) return undefined;
  const usedTokens = usage.inputTokens + usage.outputTokens;
  if (usedTokens === 0) return undefined;
  return {
    usedTokens,
    ...(usage.contextWindow !== undefined && usage.contextWindow > 0
      ? { maxTokens: usage.contextWindow }
      : {}),
    inputTokens: usage.inputTokens,
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    outputTokens: usage.outputTokens,
    ...(usage.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: usage.reasoningOutputTokens }
      : {}),
    lastUsedTokens: usedTokens,
    lastInputTokens: usage.inputTokens,
    ...(usage.cachedInputTokens !== undefined
      ? { lastCachedInputTokens: usage.cachedInputTokens }
      : {}),
    lastOutputTokens: usage.outputTokens,
    ...(usage.reasoningOutputTokens !== undefined
      ? { lastReasoningOutputTokens: usage.reasoningOutputTokens }
      : {}),
    ...(usage.totalCostUsd !== undefined && usage.totalCostUsd >= 0
      ? { cost: { amount: usage.totalCostUsd, currency: "USD" } }
      : {}),
  };
}

export function parseClaudeCloudFollowupJson(stdout: string): ClaudeFollowupJsonResult | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const parsed = decodeJson(trimmed);
  if (!isRecord(parsed)) return null;
  const ok = parsed["ok"] !== false && parsed["is_error"] !== true;
  const sessionId = readNonEmptyString(parsed, "session_id");
  const rawUrl = readNonEmptyString(parsed, "url", "session_url");
  const branch = readNonEmptyString(parsed, "branch", "git_branch", "gitBranch");
  const result = readString(parsed, "result");
  const rawPrUrl = readNonEmptyString(parsed, "pr_url", "pull_request_url", "prUrl");
  const prUrl = rawPrUrl ? redactUrlCredentials(rawPrUrl) : extractClaudePrUrl(result);
  const errorsText = Array.isArray(parsed["errors"])
    ? parsed["errors"]
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .join("; ")
        .trim()
    : "";
  const error =
    readString(parsed, "error") ??
    (!ok && result && result.trim().length > 0 ? result.trim() : undefined) ??
    (!ok && errorsText.length > 0 ? errorsText : undefined);
  const usage = parseClaudeUsageSummary(parsed);
  return {
    ok,
    ...(sessionId ? { sessionId } : {}),
    ...(rawUrl ? { url: redactUrlCredentials(rawUrl) } : {}),
    ...(branch ? { branch } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(usage ? { usage } : {}),
  };
}

export function buildClaudeTranscriptControlInput(sessionId: string): string {
  return (
    [
      JSON.stringify({
        type: "control_request",
        request_id: "init_1",
        request: { subtype: "initialize" },
      }),
      JSON.stringify({
        type: "control_request",
        request_id: "transcript_1",
        request: { subtype: "get_cloud_session_transcript", session_id: sessionId },
      }),
    ].join("\n") + "\n"
  );
}

function extractMessageText(message: unknown): string {
  if (typeof message === "string") return message.trim();
  if (!isRecord(message)) return "";
  const direct = readString(message, "text") ?? readString(message, "content");
  if (typeof direct === "string" && direct.trim().length > 0) return direct.trim();
  const content =
    message["content"] ??
    (isRecord(message["message"]) ? message["message"]["content"] : undefined);
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => {
      if (typeof part === "string") return [part];
      if (!isRecord(part)) return [];
      const type = readString(part, "type");
      if (type !== undefined && type !== "text" && type !== "output_text") return [];
      const text = readString(part, "text");
      return text ? [text] : [];
    })
    .join("\n")
    .trim();
}

export function parseClaudeTranscriptControlOutput(stdout: string): ClaudeTranscriptControlResult {
  const entries: Array<ClaudeTranscriptEntry> = [];
  for (const rawLine of stdout.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) continue;
    const parsed = decodeJson(trimmed);
    if (!isRecord(parsed) || readString(parsed, "type") !== "control_response") continue;
    const response = isRecord(parsed["response"]) ? parsed["response"] : parsed;
    const inner = isRecord(response["response"]) ? response["response"] : response;
    const reqId = readString(response, "request_id") ?? readString(parsed, "request_id");
    if (reqId !== "transcript_1") continue;
    if (readString(response, "subtype") === "error") {
      const error =
        readString(response, "error") ??
        readString(inner, "error") ??
        "Claude transcript request failed.";
      return { ok: false, error };
    }
    const messages = inner["messages"] ?? inner["transcript"];
    if (!Array.isArray(messages)) continue;
    for (const item of messages) {
      if (!isRecord(item)) continue;
      const nestedRole = isRecord(item["message"])
        ? readString(item["message"], "role")
        : undefined;
      const roleRaw = readString(item, "role") ?? readString(item, "type") ?? nestedRole;
      if (roleRaw !== "user" && roleRaw !== "assistant") continue;
      const text = extractMessageText(item);
      if (text.length === 0) continue;
      entries.push({ role: roleRaw, text });
    }
  }
  return { ok: true, entries };
}

export function classifyClaudeCloudFailure(
  rawMessage: string,
  stderr = "",
): OrchestrationV2ProviderFailure {
  const combined = `${rawMessage}\n${stderr}`.trim();
  const normalized = combined.toLowerCase();
  if (
    normalized.includes("rate limit") ||
    normalized.includes("usage limit") ||
    normalized.includes("quota") ||
    normalized.includes("429")
  ) {
    return makeProviderFailure({
      class: "usage_limit",
      message: rawMessage.trim() || "Claude Cloud rate or usage limit reached.",
      retryable: true,
    });
  }
  if (
    normalized.includes("timed out") ||
    normalized.includes("econn") ||
    normalized.includes("enotfound") ||
    normalized.includes("network")
  ) {
    return makeProviderFailure({
      class: "transport_error",
      message: rawMessage.trim() || "Claude Cloud request failed due to network interruption.",
      retryable: true,
    });
  }
  if (
    normalized.includes("choosethetextstyle") ||
    normalized.includes("first-run") ||
    normalized.includes("not logged in") ||
    normalized.includes("claude auth login") ||
    normalized.includes("sign in to claude.ai") ||
    normalized.includes("signing in with a claude.ai") ||
    normalized.includes("claude.ai subscription") ||
    normalized.includes("claude.ai account") ||
    normalized.includes("requires a claude.ai") ||
    normalized.includes("unauthorized") ||
    normalized.includes("forbidden")
  ) {
    return makeProviderFailure({
      class: "permission_error",
      message: rawMessage.trim() || "Claude Cloud authentication is required.",
      retryable: false,
    });
  }
  if (normalized.includes("environment") && normalized.includes("not found")) {
    return makeProviderFailure({
      class: "validation_error",
      message: rawMessage.trim(),
      retryable: false,
    });
  }
  return makeProviderFailure({
    class: "provider_error",
    message: rawMessage.trim() || stderr.trim() || "Claude Cloud failed.",
    retryable: false,
  });
}

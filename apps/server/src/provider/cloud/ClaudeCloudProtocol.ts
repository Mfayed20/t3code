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

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const SESSION_ID_RE = /(?:Session ID:\s*|\b)((?:session|cse)_[A-Za-z0-9_-]+)/iu;
const SESSION_URL_RE = /(https:\/\/claude\.ai\/code\/[^\s)\]'"`<>]+)/iu;
const BRANCH_LINE_RE = /(?:^|\n)\s*(?:Git\s+)?Branch\s*:\s*([A-Za-z0-9._/-]+)/iu;
const PR_URL_RE =
  /https:\/\/(?:github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+|gitlab\.com\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/-\/merge_requests\/\d+)/iu;
const THEME_PICKER_RE = /choosethetextstyle|choose\s+the\s+text\s+style/iu;

export type ClaudeCloudLaunchParse =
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

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const readStr = (
  r: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): string | undefined => {
  for (const k of keys) if (typeof r[k] === "string") return r[k];
  return undefined;
};
const readNonEmpty = (r: Record<string, unknown>, ...keys: ReadonlyArray<string>) =>
  readStr(r, ...keys)?.trim() || undefined;
const readNum = (
  r: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): number | undefined => {
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  }
  return undefined;
};
const decodeJson = (text: string): unknown => Option.getOrUndefined(decodeUnknownJson(text));

export const buildClaudeCloudSessionUrl = (sessionId: string): string =>
  redactUrlCredentials(`https://claude.ai/code/${encodeURIComponent(sessionId)}`);

export const extractClaudePrUrl = (text: string | undefined): string | undefined => {
  const m = text ? PR_URL_RE.exec(text) : null;
  return m?.[0] ? redactUrlCredentials(m[0]) : undefined;
};

const normalizeEffort = (raw: string | undefined): string | undefined => {
  const t = raw?.trim().toLowerCase();
  return !t ? undefined : t === "ultracode" ? "xhigh" : VALID_EFFORTS.has(t) ? t : undefined;
};

export function sanitizeClaudeCloudEnv(
  env: NodeJS.ProcessEnv,
  explicit: ReadonlySet<string> = new Set(),
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const u = k.toUpperCase();
    if (!explicit.has(u) && /^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_SESSION_|ANTHROPIC_)/u.test(u))
      continue;
    next[k] = v;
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

export function buildClaudeCloudLaunchArgs(i: {
  readonly cloudEnvironment?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly mcpConfigPath?: string | undefined;
  readonly prompt: string;
}): ReadonlyArray<string> {
  const env = i.cloudEnvironment?.trim();
  const model = i.model?.trim();
  const effort = normalizeEffort(i.effort);
  const mcpConfigPath = i.mcpConfigPath?.trim();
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
    ...(i.interactionMode === "plan" ? ["--permission-mode", "plan"] : []),
    "--",
    i.prompt,
  ];
}

export function buildClaudeCloudFollowupArgs(i: {
  readonly sessionId: string;
  readonly effort?: string | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly mcpConfigPath?: string | undefined;
}): ReadonlyArray<string> {
  const effort = normalizeEffort(i.effort);
  const mcpConfigPath = i.mcpConfigPath?.trim();
  return [
    "-p",
    "--cloud",
    i.sessionId,
    "--output-format",
    "json",
    ...(mcpConfigPath ? ["--mcp-config", mcpConfigPath] : []),
    ...(effort ? ["--effort", effort] : []),
    ...(i.interactionMode === "plan" ? ["--permission-mode", "plan"] : []),
  ];
}

export function parseClaudeCloudLaunchOutput(
  rawOutput: string,
  options?: { readonly echoedPrompt?: string; readonly requireCompleteLine?: boolean },
): ClaudeCloudLaunchParse {
  let stripped = stripTerminalEscapes(rawOutput);
  const echoed = options?.echoedPrompt?.replaceAll("\r\n", "\n").trim();
  if (echoed) {
    stripped = stripped
      .replace(
        new RegExp(`(?:^|\\n)${echoed.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?=\\n|$)`, "u"),
        "\n",
      )
      .trimStart();
  }
  if (THEME_PICKER_RE.test(stripped)) return { kind: "theme_picker" };
  const text = options?.requireCompleteLine
    ? stripped.includes("\n")
      ? stripped.slice(0, stripped.lastIndexOf("\n") + 1)
      : ""
    : stripped;
  if (!text) return { kind: "pending" };
  const urlMatch = SESSION_URL_RE.exec(text);
  const trailingId = urlMatch?.[1]?.split("/").at(-1)?.split(/[?#]/u)[0];
  const sessionId =
    SESSION_ID_RE.exec(text)?.[1] ??
    (trailingId && /^(?:session|cse)_[A-Za-z0-9_-]+$/u.test(trailingId) ? trailingId : undefined);
  if (sessionId) {
    const branch = BRANCH_LINE_RE.exec(text)?.[1]?.trim();
    const prUrl = extractClaudePrUrl(text);
    return {
      kind: "session",
      sessionId,
      ...(urlMatch?.[1] ? { url: redactUrlCredentials(urlMatch[1]) } : {}),
      ...(branch ? { branch } : {}),
      ...(prUrl ? { prUrl } : {}),
      strippedOutput: stripped,
    };
  }
  return /(not logged in|please run claude auth login|authentication failed|rate limit|usage limit|unknown environment)/iu.test(
    text,
  )
    ? { kind: "error", message: text.trim() }
    : { kind: "pending" };
}

function readUsageFields(r: Record<string, unknown>) {
  const details = isRecord(r["output_tokens_details"]) ? r["output_tokens_details"] : undefined;
  return {
    inT: readNum(r, "input_tokens", "inputTokens"),
    cr: readNum(r, "cache_read_input_tokens", "cacheReadInputTokens"),
    cw: readNum(r, "cache_creation_input_tokens", "cacheCreationInputTokens"),
    outT: readNum(r, "output_tokens", "outputTokens"),
    think: details
      ? readNum(details, "thinking_tokens", "reasoning_tokens")
      : readNum(r, "thinking_tokens", "thinkingTokens", "reasoning_output_tokens"),
  };
}

function parseClaudeUsageSummary(parsed: Record<string, unknown>) {
  let contextWindow: number | undefined;
  let lIn = 0;
  let lCr = 0;
  let lCw = 0;
  let lOut = 0;
  let lThink = 0;
  let lCost = 0;
  let hasLedger = false;
  if (isRecord(parsed["modelUsage"])) {
    for (const e of Object.values(parsed["modelUsage"])) {
      if (!isRecord(e)) continue;
      const win = readNum(e, "contextWindow", "context_window");
      if (win && (!contextWindow || win > contextWindow)) contextWindow = Math.round(win);
      const f = readUsageFields(e);
      if (f.inT !== undefined || f.outT !== undefined || f.cr !== undefined || f.cw !== undefined) {
        hasLedger = true;
        lIn += Math.round(f.inT ?? 0);
        lCr += Math.round(f.cr ?? 0);
        lCw += Math.round(f.cw ?? 0);
        lOut += Math.round(f.outT ?? 0);
        lThink += Math.round(f.think ?? 0);
      }
      lCost += readNum(e, "costUSD", "cost_usd") ?? 0;
    }
  }
  const u = isRecord(parsed["usage"]) ? readUsageFields(parsed["usage"]) : undefined;
  const hasUsage =
    u && (u.inT !== undefined || u.cr !== undefined || u.cw !== undefined || u.outT !== undefined);
  if (!hasUsage && !hasLedger) return undefined;
  const uncached = hasUsage ? u.inT : lIn;
  const cached = hasUsage ? u.cr : lCr;
  const cacheCreate = hasUsage ? u.cw : lCw;
  const outTok = hasUsage ? u.outT : lOut;
  const reasoning = hasUsage ? u.think : lThink > 0 ? lThink : undefined;
  const inputTokens =
    Math.round(uncached ?? 0) + Math.round(cached ?? 0) + Math.round(cacheCreate ?? 0);
  const outputTokens = Math.round(outTok ?? 0);
  if (inputTokens === 0 && outputTokens === 0) return undefined;
  const totalCostUsd =
    readNum(parsed, "total_cost_usd", "cost_usd") ?? (lCost > 0 ? lCost : undefined);
  return {
    inputTokens,
    outputTokens,
    ...(cached !== undefined ? { cachedInputTokens: Math.round(cached) } : {}),
    ...(cacheCreate !== undefined ? { cacheCreationTokens: Math.round(cacheCreate) } : {}),
    ...(reasoning !== undefined ? { reasoningOutputTokens: Math.round(reasoning) } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
  };
}

export function toClaudeCloudUsagePayloads(
  usage: ReturnType<typeof parseClaudeUsageSummary>,
  updatedAt: string,
):
  | {
      readonly tokenUsage: OrchestrationV2ProviderTurnTokenUsage;
      readonly contextUsage: ThreadTokenUsageSnapshot;
    }
  | undefined {
  if (!usage) return undefined;
  const usedTokens = usage.inputTokens + usage.outputTokens;
  if (usedTokens === 0) return undefined;
  const shared = {
    usedTokens,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    ...(usage.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: usage.reasoningOutputTokens }
      : {}),
  };
  return {
    tokenUsage: { ...shared, maxTokens: usage.contextWindow ?? null, updatedAt },
    contextUsage: {
      ...shared,
      ...(usage.contextWindow && usage.contextWindow > 0 ? { maxTokens: usage.contextWindow } : {}),
      lastUsedTokens: usedTokens,
      lastInputTokens: usage.inputTokens,
      lastOutputTokens: usage.outputTokens,
      ...(usage.cachedInputTokens !== undefined
        ? { lastCachedInputTokens: usage.cachedInputTokens }
        : {}),
      ...(usage.reasoningOutputTokens !== undefined
        ? { lastReasoningOutputTokens: usage.reasoningOutputTokens }
        : {}),
      ...(usage.totalCostUsd !== undefined && usage.totalCostUsd >= 0
        ? { cost: { amount: usage.totalCostUsd, currency: "USD" } }
        : {}),
    },
  };
}

export function parseClaudeCloudFollowupJson(stdout: string) {
  const parsed = stdout.trim() ? decodeJson(stdout.trim()) : undefined;
  if (!isRecord(parsed)) return null;
  const ok = parsed["ok"] !== false && parsed["is_error"] !== true;
  const result = readStr(parsed, "result");
  const rawUrl = readNonEmpty(parsed, "url", "session_url");
  const rawPr = readNonEmpty(parsed, "pr_url", "pull_request_url", "prUrl");
  const prUrl = rawPr ? redactUrlCredentials(rawPr) : extractClaudePrUrl(result);
  const errorsText = Array.isArray(parsed["errors"])
    ? parsed["errors"]
        .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
        .join("; ")
        .trim()
    : "";
  const error = readStr(parsed, "error") ?? (!ok && (result?.trim() || errorsText || undefined));
  const sessionId = readNonEmpty(parsed, "session_id");
  const branch = readNonEmpty(parsed, "branch", "git_branch", "gitBranch");
  const usage = parseClaudeUsageSummary(parsed);
  return {
    ok,
    ...(sessionId ? { sessionId } : {}),
    ...(rawUrl ? { url: redactUrlCredentials(rawUrl) } : {}),
    ...(branch ? { branch } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(error ? { error } : {}),
    ...(usage ? { usage } : {}),
  };
}

export const buildClaudeTranscriptControlInput = (sessionId: string): string =>
  `${JSON.stringify({ type: "control_request", request_id: "init_1", request: { subtype: "initialize" } })}\n${JSON.stringify({ type: "control_request", request_id: "transcript_1", request: { subtype: "get_cloud_session_transcript", session_id: sessionId } })}\n`;

function extractMessageText(message: unknown): string {
  if (typeof message === "string") return message.trim();
  if (!isRecord(message)) return "";
  const direct = readNonEmpty(message, "text", "content");
  if (direct) return direct;
  const content =
    message["content"] ??
    (isRecord(message["message"]) ? message["message"]["content"] : undefined);
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((p) => {
      if (typeof p === "string") return [p];
      if (!isRecord(p)) return [];
      const t = readStr(p, "type");
      const txt = readStr(p, "text");
      return (t === undefined || t === "text" || t === "output_text") && txt ? [txt] : [];
    })
    .join("\n")
    .trim();
}

export function parseClaudeTranscriptControlOutput(
  stdout: string,
):
  | { readonly ok: true; readonly entries: ReadonlyArray<ClaudeTranscriptEntry> }
  | { readonly ok: false; readonly error: string } {
  const entries: Array<ClaudeTranscriptEntry> = [];
  for (const rawLine of stdout.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) continue;
    const parsed = decodeJson(trimmed);
    if (!isRecord(parsed) || readStr(parsed, "type") !== "control_response") continue;
    const response = isRecord(parsed["response"]) ? parsed["response"] : parsed;
    const inner = isRecord(response["response"]) ? response["response"] : response;
    if ((readStr(response, "request_id") ?? readStr(parsed, "request_id")) !== "transcript_1")
      continue;
    if (readStr(response, "subtype") === "error") {
      return {
        ok: false,
        error:
          readStr(response, "error") ??
          readStr(inner, "error") ??
          "Claude transcript request failed.",
      };
    }
    const messages = inner["messages"] ?? inner["transcript"];
    if (!Array.isArray(messages)) continue;
    for (const item of messages) {
      if (!isRecord(item)) continue;
      const role =
        readStr(item, "role", "type") ??
        (isRecord(item["message"]) ? readStr(item["message"], "role") : undefined);
      if (role !== "user" && role !== "assistant") continue;
      const text = extractMessageText(item);
      if (text) entries.push({ role, text });
    }
  }
  return { ok: true, entries };
}

export function classifyClaudeCloudFailure(
  rawMessage: string,
  stderr = "",
): OrchestrationV2ProviderFailure {
  const norm = `${rawMessage}\n${stderr}`.toLowerCase();
  const msg = rawMessage.trim();
  const fail = (
    cls: OrchestrationV2ProviderFailure["class"],
    fallback: string,
    retryable: boolean,
  ) => makeProviderFailure({ class: cls, message: msg || fallback, retryable });
  if (/(rate limit|usage limit|quota|\b429\b)/u.test(norm)) {
    return fail("usage_limit", "Claude Cloud rate or usage limit reached.", true);
  }
  if (/(timed out|econn|enotfound|network)/u.test(norm)) {
    return fail(
      "transport_error",
      "Claude Cloud request failed due to network interruption.",
      true,
    );
  }
  if (
    /(choosethetextstyle|first-run|not logged in|claude auth login|sign in to claude\.ai|signing in with a claude\.ai|claude\.ai subscription|claude\.ai account|requires a claude\.ai|unauthorized|forbidden)/u.test(
      norm,
    )
  ) {
    return fail("permission_error", "Claude Cloud authentication is required.", false);
  }
  if (norm.includes("environment") && norm.includes("not found")) {
    return fail("validation_error", "Claude Cloud environment not found.", false);
  }
  return fail("provider_error", stderr.trim() || "Claude Cloud failed.", false);
}

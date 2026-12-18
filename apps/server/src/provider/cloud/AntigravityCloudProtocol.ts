import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ProviderTurnTokenUsage,
  ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { stripTerminalEscapes } from "@t3tools/provider-core/server/cloud/cli";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { redactUrlCredentials } from "@t3tools/shared/cloud";

export interface AntigravityCloudUsageSummary {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
}

interface AntigravityCloudParsedOutput {
  readonly stripped: string;
  readonly promptReady: boolean;
  readonly trailingPrompt: boolean;
  readonly conversationId?: string;
  readonly sessionUrl?: string;
  readonly branch?: string;
  readonly prUrl?: string;
  readonly usage?: AntigravityCloudUsageSummary;
  readonly replyText?: string;
  readonly error?: {
    readonly failureClass: OrchestrationV2ProviderFailureClass;
    readonly message: string;
    readonly retryable: boolean;
  };
}

const SAFE_THINKING_LEVEL_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u;
const URL_PATTERN = /(https:\/\/antigravity\.google\.com\/[^\s)\]'"`<>]+)/iu;
const CONVERSATION_PATH_PATTERN = /(v1\/default\/[A-Za-z0-9_.-]+\/[0-9a-f-]{8,})/iu;
const CONVERSATION_LABEL_PATTERN =
  /(?:Conversation\s+ID|Remote\s+Agent\s+ID|Session\s+ID)\s*:\s*([A-Za-z0-9_./:-]{8,})/iu;
const BRANCH_LABEL_PATTERN = /(?:^|\n)\s*(?:Git\s+)?Branch\s*:\s*([A-Za-z0-9._/-]+)/iu;
const PR_URL_PATTERN =
  /https:\/\/(?:github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+|gitlab\.com\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/-\/merge_requests\/\d+)/iu;
const TOKEN_SUMMARY_PATTERN =
  /(?:^|\n)\s*(?:Tokens|Usage)\s*:\s*([0-9,]+)\s*(?:in|input)\s*[,/|]\s*([0-9,]+)\s*(?:out|output)/iu;
const URL_UUID_PATTERN = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/iu;

const PROMPT_READY_PATTERN =
  /(?:^|\n)\s*(?:>|›|❯)\s*$|(?:what would you like to work on|enter (?:your )?(?:task|prompt)|ask anything|remote agent ready)/iu;
const TRAILING_PROMPT_PATTERN = /(?:^|\n)\s*(?:>|›|❯)\s*$/u;
const PERMISSION_ERROR_PATTERN =
  /google ai (?:pro|ultra)|not eligible|upgrade your plan|sign in with google|authentication required|gemini_api_key.*(?:not supported|unsupported)|api key.*(?:not supported|unsupported)|remote agents require/iu;
const LOCAL_CONVERSATION_ERROR_PATTERN =
  /local conversation|cannot resume local|not a remote agent conversation|conversation .* not found/iu;
const QUOTA_ERROR_PATTERN = /quota|rate limit|usage limit|resource_exhausted|429/iu;

export function buildAntigravityCloudSessionUrl(conversationId: string): string | undefined {
  const uuid = URL_UUID_PATTERN.exec(conversationId)?.[1];
  if (!uuid) return undefined;
  return redactUrlCredentials(`https://antigravity.google.com/agents/${encodeURIComponent(uuid)}`);
}

export function sanitizeAntigravityCloudEnv(
  env: NodeJS.ProcessEnv,
  explicitVarNames: ReadonlySet<string> = new Set(),
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    const isExplicit = explicitVarNames.has(upper);
    if (!isExplicit && (upper === "GEMINI_API_KEY" || upper === "GOOGLE_API_KEY")) {
      continue;
    }
    next[key] = value;
  }
  return next;
}

export function buildAntigravityCloudArgs(input: {
  readonly cloudProject?: string | undefined;
  readonly conversationId?: string | null | undefined;
  readonly model?: string | undefined;
  readonly thinkingLevel?: string | undefined;
}): ReadonlyArray<string> {
  const project = input.cloudProject?.trim();
  const conversation = input.conversationId?.trim();
  const model = input.model?.trim();
  const rawThinking = input.thinkingLevel?.trim();
  const thinkingLevel =
    rawThinking && SAFE_THINKING_LEVEL_PATTERN.test(rawThinking) ? rawThinking : undefined;
  return [
    "--remote-agent",
    ...(project ? [`--project=${project}`] : []),
    ...(conversation ? [`--conversation=${conversation}`] : []),
    ...(model && model !== "default" ? ["--model", model] : []),
    ...(thinkingLevel ? [`--thinking-level=${thinkingLevel}`] : []),
  ];
}

function isAntigravityPromptReady(strippedOutput: string): boolean {
  if (
    PERMISSION_ERROR_PATTERN.test(strippedOutput) ||
    LOCAL_CONVERSATION_ERROR_PATTERN.test(strippedOutput) ||
    QUOTA_ERROR_PATTERN.test(strippedOutput)
  ) {
    return false;
  }
  return PROMPT_READY_PATTERN.test(strippedOutput);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function extractReplyText(stripped: string, echoedPrompt: string | undefined): string | undefined {
  const normalizedPrompt = echoedPrompt?.replaceAll("\r\n", "\n").trim();
  let source = stripped;
  if (normalizedPrompt && normalizedPrompt.length > 0) {
    source = source.replace(
      new RegExp(`(?:^|\\n)(?:(?:>|›|❯)\\s*)?${escapeRegex(normalizedPrompt)}(?=\\n|$)`, "u"),
      "\n",
    );
  }
  const lines = source.split("\n");
  const cleanLines: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();
    if (!trimmed) {
      if (cleanLines.length > 0 && cleanLines.at(-1) !== "") cleanLines.push("");
      continue;
    }
    if (
      normalizedPrompt &&
      (trimmed === normalizedPrompt || trimmed.replace(/^(?:>|›|❯)\s*/u, "") === normalizedPrompt)
    ) {
      continue;
    }
    if (/^(?:>|›|❯)\s*$/u.test(trimmed)) continue;
    if (CONVERSATION_LABEL_PATTERN.test(trimmed)) continue;
    if (URL_PATTERN.test(trimmed) && trimmed.startsWith("http")) continue;
    if (/^(?:Remote Agent Ready|Connecting to Antigravity Remote Agents)/iu.test(trimmed)) continue;
    cleanLines.push(line);
  }
  const joined = cleanLines.join("\n").trim();
  return joined.length > 0 ? joined : undefined;
}

function parseTokenSummary(stripped: string): AntigravityCloudUsageSummary | undefined {
  const match = TOKEN_SUMMARY_PATTERN.exec(stripped);
  if (!match?.[1] || !match[2]) return undefined;
  const inputTokens = Number.parseInt(match[1].replaceAll(",", ""), 10);
  const outputTokens = Number.parseInt(match[2].replaceAll(",", ""), 10);
  if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens)) return undefined;
  if (inputTokens <= 0 && outputTokens <= 0) return undefined;
  return {
    inputTokens: Math.max(0, inputTokens),
    outputTokens: Math.max(0, outputTokens),
  };
}

export function toAntigravityCloudTokenUsage(
  usage: AntigravityCloudUsageSummary | undefined,
  updatedAtIso: string,
): OrchestrationV2ProviderTurnTokenUsage | undefined {
  if (!usage) return undefined;
  const usedTokens = usage.inputTokens + usage.outputTokens;
  if (usedTokens <= 0) return undefined;
  return {
    usedTokens,
    maxTokens: null,
    inputTokens: usage.inputTokens,
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    outputTokens: usage.outputTokens,
    updatedAt: updatedAtIso,
  };
}

export function toAntigravityCloudContextUsage(
  usage: AntigravityCloudUsageSummary | undefined,
): ThreadTokenUsageSnapshot | undefined {
  if (!usage) return undefined;
  const usedTokens = usage.inputTokens + usage.outputTokens;
  if (usedTokens <= 0) return undefined;
  return {
    usedTokens,
    inputTokens: usage.inputTokens,
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    outputTokens: usage.outputTokens,
    lastUsedTokens: usedTokens,
    lastInputTokens: usage.inputTokens,
    ...(usage.cachedInputTokens !== undefined
      ? { lastCachedInputTokens: usage.cachedInputTokens }
      : {}),
    lastOutputTokens: usage.outputTokens,
  };
}

export function parseAntigravityCloudOutput(
  rawOutput: string,
  options?: {
    readonly echoedPrompt?: string;
    readonly allowErrorClassification?: boolean;
  },
): AntigravityCloudParsedOutput {
  const stripped = stripTerminalEscapes(rawOutput);
  const urlMatch = URL_PATTERN.exec(stripped);
  const pathMatch = CONVERSATION_PATH_PATTERN.exec(stripped);
  const labelMatch = CONVERSATION_LABEL_PATTERN.exec(stripped);
  const branchMatch = BRANCH_LABEL_PATTERN.exec(stripped);
  const prMatch = PR_URL_PATTERN.exec(stripped);
  const urlUuidMatch = urlMatch?.[1] ? URL_UUID_PATTERN.exec(urlMatch[1]) : null;
  const conversationId = pathMatch?.[1] ?? labelMatch?.[1] ?? urlUuidMatch?.[1];
  const sessionUrl = urlMatch?.[1] ? redactUrlCredentials(urlMatch[1]) : undefined;
  const branch = branchMatch?.[1]?.trim();
  const prUrl = prMatch?.[0] ? redactUrlCredentials(prMatch[0]) : undefined;
  const usage = parseTokenSummary(stripped);
  const trailingPrompt = TRAILING_PROMPT_PATTERN.test(stripped);

  let error: AntigravityCloudParsedOutput["error"];
  if (options?.allowErrorClassification === true) {
    if (PERMISSION_ERROR_PATTERN.test(stripped)) {
      error = {
        failureClass: "permission_error",
        message:
          stripped.trim() ||
          "Antigravity Cloud (Remote Agents) requires a personal Google AI Pro or Ultra sign-in (`agy` login, not GEMINI_API_KEY).",
        retryable: false,
      };
    } else if (LOCAL_CONVERSATION_ERROR_PATTERN.test(stripped)) {
      error = {
        failureClass: "validation_error",
        message:
          stripped.trim() ||
          "Antigravity Remote Agents cannot resume a local conversation ID; start a new cloud thread.",
        retryable: false,
      };
    } else if (QUOTA_ERROR_PATTERN.test(stripped)) {
      error = {
        failureClass: "usage_limit",
        message: stripped.trim() || "Antigravity Cloud quota or rate limit reached.",
        retryable: true,
      };
    }
  }

  const replyText = extractReplyText(stripped, options?.echoedPrompt);
  return {
    stripped,
    promptReady: isAntigravityPromptReady(stripped),
    trailingPrompt,
    ...(conversationId ? { conversationId } : {}),
    ...(sessionUrl ? { sessionUrl } : {}),
    ...(branch ? { branch } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(usage ? { usage } : {}),
    ...(replyText ? { replyText } : {}),
    ...(error ? { error } : {}),
  };
}

export function classifyAntigravityCloudFailure(
  rawMessage: string,
  stderr = "",
): OrchestrationV2ProviderFailure {
  const combined = `${rawMessage}\n${stderr}`.trim();
  if (PERMISSION_ERROR_PATTERN.test(combined)) {
    return makeProviderFailure({
      class: "permission_error",
      message:
        rawMessage.trim() ||
        "Antigravity Cloud requires signing in with a personal Google AI Pro or Ultra account.",
      retryable: false,
    });
  }
  if (LOCAL_CONVERSATION_ERROR_PATTERN.test(combined)) {
    return makeProviderFailure({
      class: "validation_error",
      message: rawMessage.trim(),
      retryable: false,
    });
  }
  if (QUOTA_ERROR_PATTERN.test(combined)) {
    return makeProviderFailure({
      class: "usage_limit",
      message: rawMessage.trim() || "Antigravity Cloud rate or usage limit reached.",
      retryable: true,
    });
  }
  const normalized = combined.toLowerCase();
  if (
    normalized.includes("timed out") ||
    normalized.includes("econn") ||
    normalized.includes("enotfound") ||
    normalized.includes("network")
  ) {
    return makeProviderFailure({
      class: "transport_error",
      message: rawMessage.trim() || "Antigravity Cloud connection timed out.",
      retryable: true,
    });
  }
  return makeProviderFailure({
    class: "provider_error",
    message: rawMessage.trim() || stderr.trim() || "Antigravity Cloud failed.",
    retryable: false,
  });
}

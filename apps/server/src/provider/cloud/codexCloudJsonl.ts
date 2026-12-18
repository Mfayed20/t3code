import {
  PlanId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanStep,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import type { CloudBaseTurnItemFields } from "@t3tools/provider-core/server/cloud/session";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { redactUrlCredentials } from "@t3tools/shared/cloud";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const SAFE_CODEX_OPTION_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
const PR_URL_PATTERN =
  /https:\/\/(?:github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+|gitlab\.com\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/-\/merge_requests\/\d+)/iu;
const UnknownFromJson = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownOption(UnknownFromJson);

export interface CodexCloudUsagePayload {
  readonly input_tokens?: number;
  readonly cached_input_tokens?: number;
  readonly output_tokens?: number;
  readonly reasoning_output_tokens?: number;
  readonly context_window?: number;
  readonly cost_usd?: number;
}

export interface CodexCloudMetadataFields {
  readonly url?: string;
  readonly branch?: string;
  readonly prUrl?: string;
}

type CodexCloudJsonlEvent =
  | ({ readonly type: "thread.started"; readonly threadId: string } & CodexCloudMetadataFields)
  | { readonly type: "turn.started" }
  | ({
      readonly type: "turn.completed";
      readonly usage?: CodexCloudUsagePayload;
    } & CodexCloudMetadataFields)
  | { readonly type: "turn.failed"; readonly message: string }
  | { readonly type: "error"; readonly message: string }
  | {
      readonly type: "item.started" | "item.updated" | "item.completed";
      readonly item: Readonly<Record<string, unknown>>;
    };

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

function readNumber(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function readMetadataFields(record: Record<string, unknown>): CodexCloudMetadataFields {
  const rawUrl = readNonEmptyString(record, "url", "task_url", "session_url", "web_url");
  const branch = readNonEmptyString(record, "branch", "git_branch", "gitBranch", "ref");
  const rawPrUrl = readNonEmptyString(record, "pr_url", "pull_request_url", "prUrl");
  return {
    ...(rawUrl ? { url: redactUrlCredentials(rawUrl) } : {}),
    ...(branch ? { branch } : {}),
    ...(rawPrUrl ? { prUrl: redactUrlCredentials(rawPrUrl) } : {}),
  };
}

export function extractPrUrlFromText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const match = PR_URL_PATTERN.exec(text);
  return match?.[0] ? redactUrlCredentials(match[0]) : undefined;
}

export function buildCodexCloudSessionUrl(threadId: string, env: NodeJS.ProcessEnv): string {
  const rawBase = (env.CODEX_CLOUD_BASE_URL ?? env.CHATGPT_BASE_URL ?? "https://chatgpt.com")
    .trim()
    .replace(/\/+$/u, "");
  const baseUrl = rawBase.length > 0 ? rawBase : "https://chatgpt.com";
  return redactUrlCredentials(`${baseUrl}/codex/tasks/${encodeURIComponent(threadId)}`);
}

function sanitizeCodexOptionToken(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !SAFE_CODEX_OPTION_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

export const CODEX_CLOUD_MCP_BEARER_ENV_VAR = "T3_MCP_BEARER_TOKEN";

export function buildCodexCloudArgs(input: {
  readonly cloudThreadId: string | null;
  readonly prompt: string;
  readonly model?: string | undefined;
  readonly cloudEnvironment?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly serviceTier?: string | undefined;
  readonly mcpRemoteEndpoint?: string | undefined;
  readonly imagePaths: ReadonlyArray<string>;
}): ReadonlyArray<string> {
  const imageArgs = input.imagePaths.flatMap((imagePath) => ["--image", imagePath]);
  const reasoningEffort = sanitizeCodexOptionToken(input.reasoningEffort);
  const serviceTier = sanitizeCodexOptionToken(input.serviceTier);
  const mcpUrl = input.mcpRemoteEndpoint?.trim();
  const mcpArgs = mcpUrl
    ? [
        "-c",
        `mcp_servers.t3-code.url=${JSON.stringify(mcpUrl)}`,
        "-c",
        `mcp_servers.t3-code.bearer_token_env_var=${JSON.stringify(CODEX_CLOUD_MCP_BEARER_ENV_VAR)}`,
        "-c",
        "mcp_servers.t3-code.required=false",
      ]
    : [];
  const configArgs: string[] = [
    ...(reasoningEffort ? ["-c", `model_reasoning_effort=${reasoningEffort}`] : []),
    ...(serviceTier ? ["-c", `service_tier=${serviceTier}`] : []),
    ...mcpArgs,
  ];
  if (input.cloudThreadId !== null) {
    // Cloud resume rejects --model / --cloud-env because the thread keeps its saved config.
    return [
      "exec",
      "--cloud",
      "resume",
      "--json",
      ...configArgs,
      ...imageArgs,
      "--",
      input.cloudThreadId,
      input.prompt,
    ];
  }
  const env = input.cloudEnvironment?.trim();
  const model = input.model?.trim();
  return [
    "exec",
    "--cloud",
    "--json",
    ...configArgs,
    ...(env ? ["--cloud-env", env] : []),
    ...(model && model !== "default" ? ["--model", model] : []),
    ...imageArgs,
    "--",
    input.prompt,
  ];
}

export function parseCodexCloudJsonlLine(rawLine: string): CodexCloudJsonlEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("{")) return null;
  const parsed = Option.getOrUndefined(decodeUnknownJson(trimmed));
  if (!isRecord(parsed)) return null;
  const type = readString(parsed, "type");
  if (type === "thread.started") {
    const threadId = readNonEmptyString(parsed, "thread_id", "task_id");
    if (!threadId) return null;
    return {
      type: "thread.started",
      threadId,
      ...readMetadataFields(parsed),
    };
  }
  if (type === "turn.started") {
    return { type: "turn.started" };
  }
  if (type === "turn.completed") {
    const metadata = readMetadataFields(parsed);
    const usageRecord = parsed["usage"];
    if (!isRecord(usageRecord)) return { type: "turn.completed", ...metadata };
    const inputTokens = readNumber(usageRecord, "input_tokens");
    const cachedInputTokens = readNumber(usageRecord, "cached_input_tokens");
    const outputTokens = readNumber(usageRecord, "output_tokens");
    const reasoningOutputTokens = readNumber(
      usageRecord,
      "reasoning_output_tokens",
      "reasoning_tokens",
    );
    const contextWindow = readNumber(usageRecord, "context_window", "max_tokens");
    const costUsd = readNumber(usageRecord, "cost_usd") ?? readNumber(parsed, "cost_usd");
    return {
      type: "turn.completed",
      ...metadata,
      usage: {
        ...(inputTokens === undefined ? {} : { input_tokens: inputTokens }),
        ...(cachedInputTokens === undefined ? {} : { cached_input_tokens: cachedInputTokens }),
        ...(outputTokens === undefined ? {} : { output_tokens: outputTokens }),
        ...(reasoningOutputTokens === undefined
          ? {}
          : { reasoning_output_tokens: reasoningOutputTokens }),
        ...(contextWindow === undefined ? {} : { context_window: contextWindow }),
        ...(costUsd === undefined ? {} : { cost_usd: costUsd }),
      },
    };
  }
  if (type === "turn.failed") {
    const errorRecord = parsed["error"];
    const message =
      (isRecord(errorRecord) ? readString(errorRecord, "message") : undefined) ??
      readString(parsed, "message") ??
      "Codex Cloud turn failed.";
    return { type: "turn.failed", message };
  }
  if (type === "error") {
    const message = readString(parsed, "message") ?? "Codex Cloud reported an error.";
    return { type: "error", message };
  }
  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    const item = parsed["item"];
    if (!isRecord(item)) return null;
    return { type, item };
  }
  return null;
}

export function toCodexCloudTokenUsage(
  usage: CodexCloudUsagePayload | undefined,
  updatedAtIso: string,
): OrchestrationV2ProviderTurnTokenUsage | undefined {
  if (!usage) return undefined;
  const inputTokens = Math.max(0, Math.round(usage.input_tokens ?? 0));
  const cachedInputTokens = Math.max(0, Math.round(usage.cached_input_tokens ?? 0));
  const outputTokens = Math.max(0, Math.round(usage.output_tokens ?? 0));
  const reasoningOutputTokens =
    usage.reasoning_output_tokens !== undefined
      ? Math.max(0, Math.round(usage.reasoning_output_tokens))
      : undefined;
  const maxTokens =
    usage.context_window !== undefined && usage.context_window > 0
      ? Math.round(usage.context_window)
      : null;
  const usedTokens = inputTokens + outputTokens;
  if (usedTokens === 0 && cachedInputTokens === 0) return undefined;
  return {
    usedTokens,
    maxTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    updatedAt: updatedAtIso,
  };
}

export function toCodexCloudContextUsage(
  usage: CodexCloudUsagePayload | undefined,
): ThreadTokenUsageSnapshot | undefined {
  if (!usage) return undefined;
  const inputTokens = Math.max(0, Math.round(usage.input_tokens ?? 0));
  const cachedInputTokens = Math.max(0, Math.round(usage.cached_input_tokens ?? 0));
  const outputTokens = Math.max(0, Math.round(usage.output_tokens ?? 0));
  const reasoningOutputTokens =
    usage.reasoning_output_tokens !== undefined
      ? Math.max(0, Math.round(usage.reasoning_output_tokens))
      : undefined;
  const maxTokens =
    usage.context_window !== undefined && usage.context_window > 0
      ? Math.round(usage.context_window)
      : undefined;
  const usedTokens = inputTokens + outputTokens;
  if (usedTokens === 0 && cachedInputTokens === 0) return undefined;
  return {
    usedTokens,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    inputTokens,
    cachedInputTokens,
    outputTokens,
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    lastUsedTokens: usedTokens,
    lastInputTokens: inputTokens,
    lastCachedInputTokens: cachedInputTokens,
    lastOutputTokens: outputTokens,
    ...(reasoningOutputTokens !== undefined
      ? { lastReasoningOutputTokens: reasoningOutputTokens }
      : {}),
    ...(usage.cost_usd !== undefined && usage.cost_usd >= 0
      ? { cost: { amount: usage.cost_usd, currency: "USD" } }
      : {}),
  };
}

export function classifyCodexCloudFailure(
  rawMessage: string,
  stderr = "",
): OrchestrationV2ProviderFailure {
  const combined = `${rawMessage}\n${stderr}`.trim();
  const normalized = combined.toLowerCase();
  if (
    normalized.includes("usage limit") ||
    normalized.includes("rate limit") ||
    normalized.includes("quota") ||
    normalized.includes("too many requests") ||
    normalized.includes("429")
  ) {
    return makeProviderFailure({
      class: "usage_limit",
      message: rawMessage.trim() || "Codex Cloud rate or usage limit reached.",
      retryable: true,
    });
  }
  if (
    normalized.includes("stream disconnected") ||
    normalized.includes("econn") ||
    normalized.includes("enotfound") ||
    normalized.includes("etimedout") ||
    normalized.includes("network") ||
    normalized.includes("timed out") ||
    normalized.includes("socket") ||
    normalized.includes("bad gateway") ||
    normalized.includes("service unavailable") ||
    /\b50[234]\b/u.test(normalized)
  ) {
    return makeProviderFailure({
      class: "transport_error",
      message: rawMessage.trim() || "Codex Cloud connection interrupted.",
      retryable: true,
    });
  }
  if (
    normalized.includes("not logged in") ||
    normalized.includes("logged in using") ||
    normalized.includes("unauthorized") ||
    normalized.includes("forbidden") ||
    normalized.includes("authentication") ||
    normalized.includes("chatgpt login") ||
    normalized.includes("chatgpt account") ||
    normalized.includes("requires a chatgpt") ||
    normalized.includes("sign in with chatgpt")
  ) {
    return makeProviderFailure({
      class: "permission_error",
      message:
        rawMessage.trim() || "Codex Cloud requires a ChatGPT account sign-in (run `codex login`).",
      retryable: false,
    });
  }
  return makeProviderFailure({
    class: "provider_error",
    message: rawMessage.trim() || stderr.trim() || "Codex Cloud failed.",
    retryable: false,
  });
}

function codexItemStatus(
  phase: "item.started" | "item.updated" | "item.completed",
  item: Readonly<Record<string, unknown>>,
): OrchestrationV2TurnItemStatus {
  const raw = readString(item, "status");
  if (raw === "failed" || raw === "error") return "failed";
  if (raw === "completed" || phase === "item.completed") return "completed";
  return "running";
}

type CodexCloudProjectedItem =
  | {
      readonly kind: "assistant_message";
      readonly nativeItemId: string;
      readonly text: string;
      readonly streaming: boolean;
    }
  | {
      readonly kind: "reasoning";
      readonly nativeItemId: string;
      readonly text: string;
      readonly streaming: boolean;
    }
  | {
      readonly kind: "turn_item";
      readonly nativeItemId: string;
      readonly nodeKind: OrchestrationV2ExecutionNode["kind"];
      readonly build: (base: CloudBaseTurnItemFields) => OrchestrationV2TurnItem;
    };

export function projectCodexCloudItem(
  phase: "item.started" | "item.updated" | "item.completed",
  item: Readonly<Record<string, unknown>>,
): CodexCloudProjectedItem | null {
  const itemType = readString(item, "type");
  const nativeItemId = readString(item, "id")?.trim();
  if (!itemType || !nativeItemId) return null;
  const status = codexItemStatus(phase, item);
  const completedAtForStatus = (base: CloudBaseTurnItemFields) =>
    status === "running" || status === "pending" ? null : base.updatedAt;

  if (itemType === "agent_message") {
    const text = readString(item, "text") ?? "";
    return {
      kind: "assistant_message",
      nativeItemId,
      text,
      streaming: phase !== "item.completed",
    };
  }
  if (itemType === "reasoning") {
    const text = readString(item, "text") ?? "";
    return {
      kind: "reasoning",
      nativeItemId,
      text,
      streaming: phase !== "item.completed",
    };
  }
  if (itemType === "command_execution") {
    const command = readString(item, "command") ?? "command";
    const output = readString(item, "aggregated_output");
    const exitCode = readNumber(item, "exit_code");
    return {
      kind: "turn_item",
      nativeItemId,
      nodeKind: "tool_call",
      build: (base) => ({
        ...base,
        status,
        title: command,
        completedAt: completedAtForStatus(base),
        type: "command_execution",
        input: command,
        ...(output === undefined ? {} : { output }),
        ...(exitCode === undefined ? {} : { exitCode: Math.trunc(exitCode) }),
      }),
    };
  }
  if (itemType === "file_change") {
    const rawChanges = Array.isArray(item["changes"]) ? item["changes"] : [];
    const changes = rawChanges.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const path = readString(entry, "path")?.trim();
      const operation = readString(entry, "kind")?.trim() ?? "update";
      return path ? [{ operation, path }] : [];
    });
    const fileName = changes[0]?.path ?? "workspace";
    return {
      kind: "turn_item",
      nativeItemId,
      nodeKind: "tool_call",
      build: (base) => ({
        ...base,
        status,
        title: fileName,
        completedAt: completedAtForStatus(base),
        type: "file_change",
        fileName,
        ...(changes.length > 0 ? { changes } : {}),
      }),
    };
  }
  if (itemType === "web_search") {
    const query = readString(item, "query")?.trim();
    return {
      kind: "turn_item",
      nativeItemId,
      nodeKind: "tool_call",
      build: (base) => ({
        ...base,
        status,
        title: query ?? "Web search",
        completedAt: completedAtForStatus(base),
        type: "web_search",
        ...(query ? { patterns: [query] } : {}),
      }),
    };
  }
  if (itemType === "mcp_tool_call" || itemType === "collab_tool_call") {
    const server = readString(item, "server")?.trim();
    const tool = readString(item, "tool")?.trim();
    const toolName = server && tool ? `${server}.${tool}` : (tool ?? server ?? itemType);
    return {
      kind: "turn_item",
      nativeItemId,
      nodeKind: "tool_call",
      build: (base) => ({
        ...base,
        status,
        title: toolName,
        completedAt: completedAtForStatus(base),
        type: "dynamic_tool",
        toolName,
        input: item["arguments"] ?? item,
        ...(item["result"] !== undefined
          ? { output: item["result"] }
          : item["error"] !== undefined
            ? { output: item["error"] }
            : {}),
      }),
    };
  }
  if (itemType === "todo_list") {
    const rawItems = Array.isArray(item["items"]) ? item["items"] : [];
    const steps: ReadonlyArray<OrchestrationV2PlanStep> = rawItems.flatMap((entry, index) => {
      if (!isRecord(entry)) return [];
      const text = readString(entry, "text")?.trim();
      if (!text) return [];
      const rawStepStatus = readString(entry, "status");
      const stepStatus =
        entry["completed"] === true || rawStepStatus === "completed"
          ? ("completed" as const)
          : rawStepStatus === "in_progress" || rawStepStatus === "running"
            ? ("running" as const)
            : ("pending" as const);
      return [
        {
          id: readString(entry, "id")?.trim() || `${nativeItemId}:step:${index + 1}`,
          text,
          status: stepStatus,
        },
      ];
    });
    return {
      kind: "turn_item",
      nativeItemId,
      nodeKind: "plan",
      build: (base) => ({
        ...base,
        status,
        title: "Todo list",
        completedAt: completedAtForStatus(base),
        type: "todo_list",
        planId: PlanId.make(`codex-cloud-todo:${base.providerTurnId}:${nativeItemId}`),
        steps: [...steps],
      }),
    };
  }
  if (itemType === "error") {
    const message = readString(item, "message") ?? "Codex Cloud item error.";
    return {
      kind: "turn_item",
      nativeItemId,
      nodeKind: "system",
      build: (base) => ({
        ...base,
        status: "failed",
        title: null,
        completedAt: base.updatedAt,
        type: "error",
        failure: classifyCodexCloudFailure(message),
      }),
    };
  }
  return null;
}

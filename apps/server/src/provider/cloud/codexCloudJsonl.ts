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

const SAFE_OPTION_RE = /^[A-Za-z0-9_-]{1,64}$/u;
const PR_URL_RE =
  /https:\/\/(?:github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+|gitlab\.com\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/-\/merge_requests\/\d+)/iu;
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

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

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const readStr = (
  r: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): string | undefined => {
  for (const k of keys) {
    if (typeof r[k] === "string") return r[k];
  }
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
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
};

function readMetadata(r: Record<string, unknown>): CodexCloudMetadataFields {
  const url = readNonEmpty(r, "url", "task_url", "session_url", "web_url");
  const branch = readNonEmpty(r, "branch", "git_branch", "gitBranch", "ref");
  const prUrl = readNonEmpty(r, "pr_url", "pull_request_url", "prUrl");
  return {
    ...(url ? { url: redactUrlCredentials(url) } : {}),
    ...(branch ? { branch } : {}),
    ...(prUrl ? { prUrl: redactUrlCredentials(prUrl) } : {}),
  };
}

export function extractPrUrlFromText(text: string | undefined): string | undefined {
  const match = text ? PR_URL_RE.exec(text) : null;
  return match?.[0] ? redactUrlCredentials(match[0]) : undefined;
}

export function buildCodexCloudSessionUrl(threadId: string, env: NodeJS.ProcessEnv): string {
  const base =
    (env.CODEX_CLOUD_BASE_URL ?? env.CHATGPT_BASE_URL ?? "https://chatgpt.com")
      .trim()
      .replace(/\/+$/u, "") || "https://chatgpt.com";
  return redactUrlCredentials(`${base}/codex/tasks/${encodeURIComponent(threadId)}`);
}

const sanitizeOption = (v: string | undefined) => {
  const t = v?.trim();
  return t && SAFE_OPTION_RE.test(t) ? t : undefined;
};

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
  const imageArgs = input.imagePaths.flatMap((p) => ["--image", p]);
  const effort = sanitizeOption(input.reasoningEffort);
  const tier = sanitizeOption(input.serviceTier);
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
  const configArgs = [
    ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : []),
    ...(tier ? ["-c", `service_tier=${tier}`] : []),
    ...mcpArgs,
  ];
  if (input.cloudThreadId !== null) {
    // Cloud resume keeps the thread's saved model and environment.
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
  const type = readStr(parsed, "type");
  if (type === "thread.started") {
    const threadId = readNonEmpty(parsed, "thread_id", "task_id");
    return threadId ? { type, threadId, ...readMetadata(parsed) } : null;
  }
  if (type === "turn.started") return { type };
  if (type === "turn.completed") {
    const meta = readMetadata(parsed);
    const u = parsed["usage"];
    if (!isRecord(u)) return { type, ...meta };
    const input_tokens = readNum(u, "input_tokens");
    const cached_input_tokens = readNum(u, "cached_input_tokens");
    const output_tokens = readNum(u, "output_tokens");
    const reasoning_output_tokens = readNum(u, "reasoning_output_tokens", "reasoning_tokens");
    const context_window = readNum(u, "context_window", "max_tokens");
    const cost_usd = readNum(u, "cost_usd") ?? readNum(parsed, "cost_usd");
    return {
      type,
      ...meta,
      usage: {
        ...(input_tokens !== undefined ? { input_tokens } : {}),
        ...(cached_input_tokens !== undefined ? { cached_input_tokens } : {}),
        ...(output_tokens !== undefined ? { output_tokens } : {}),
        ...(reasoning_output_tokens !== undefined ? { reasoning_output_tokens } : {}),
        ...(context_window !== undefined ? { context_window } : {}),
        ...(cost_usd !== undefined ? { cost_usd } : {}),
      },
    };
  }
  if (type === "turn.failed") {
    const err = parsed["error"];
    const message =
      (isRecord(err) ? readStr(err, "message") : undefined) ??
      readStr(parsed, "message") ??
      "Codex Cloud turn failed.";
    return { type, message };
  }
  if (type === "error") {
    return { type, message: readStr(parsed, "message") ?? "Codex Cloud reported an error." };
  }
  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    const item = parsed["item"];
    return isRecord(item) ? { type, item } : null;
  }
  return null;
}

function normalizeUsageCounts(usage: CodexCloudUsagePayload | undefined) {
  if (!usage) return undefined;
  const inputTokens = Math.max(0, Math.round(usage.input_tokens ?? 0));
  const cachedInputTokens = Math.max(0, Math.round(usage.cached_input_tokens ?? 0));
  const outputTokens = Math.max(0, Math.round(usage.output_tokens ?? 0));
  const usedTokens = inputTokens + outputTokens;
  if (usedTokens === 0 && cachedInputTokens === 0) return undefined;
  const reasoningOutputTokens =
    usage.reasoning_output_tokens !== undefined
      ? Math.max(0, Math.round(usage.reasoning_output_tokens))
      : undefined;
  const maxTokens =
    usage.context_window !== undefined && usage.context_window > 0
      ? Math.round(usage.context_window)
      : undefined;
  return {
    usedTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    maxTokens,
    costUsd: usage.cost_usd !== undefined && usage.cost_usd >= 0 ? usage.cost_usd : undefined,
  };
}

export function toCodexCloudTokenUsage(
  usage: CodexCloudUsagePayload | undefined,
  updatedAt: string,
): OrchestrationV2ProviderTurnTokenUsage | undefined {
  const c = normalizeUsageCounts(usage);
  if (!c) return undefined;
  return {
    usedTokens: c.usedTokens,
    maxTokens: c.maxTokens ?? null,
    inputTokens: c.inputTokens,
    cachedInputTokens: c.cachedInputTokens,
    outputTokens: c.outputTokens,
    ...(c.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: c.reasoningOutputTokens }
      : {}),
    updatedAt,
  };
}

export function toCodexCloudContextUsage(
  usage: CodexCloudUsagePayload | undefined,
): ThreadTokenUsageSnapshot | undefined {
  const c = normalizeUsageCounts(usage);
  if (!c) return undefined;
  return {
    usedTokens: c.usedTokens,
    ...(c.maxTokens !== undefined ? { maxTokens: c.maxTokens } : {}),
    inputTokens: c.inputTokens,
    cachedInputTokens: c.cachedInputTokens,
    outputTokens: c.outputTokens,
    ...(c.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: c.reasoningOutputTokens }
      : {}),
    lastUsedTokens: c.usedTokens,
    lastInputTokens: c.inputTokens,
    lastCachedInputTokens: c.cachedInputTokens,
    lastOutputTokens: c.outputTokens,
    ...(c.reasoningOutputTokens !== undefined
      ? { lastReasoningOutputTokens: c.reasoningOutputTokens }
      : {}),
    ...(c.costUsd !== undefined ? { cost: { amount: c.costUsd, currency: "USD" } } : {}),
  };
}

export function classifyCodexCloudFailure(
  rawMessage: string,
  stderr = "",
): OrchestrationV2ProviderFailure {
  const normalized = `${rawMessage}\n${stderr}`.toLowerCase();
  if (/(usage limit|rate limit|quota|too many requests|\b429\b)/u.test(normalized)) {
    return makeProviderFailure({
      class: "usage_limit",
      message: rawMessage.trim() || "Codex Cloud rate or usage limit reached.",
      retryable: true,
    });
  }
  if (
    /(stream disconnected|econn|enotfound|etimedout|network|timed out|socket|bad gateway|service unavailable|\b50[234]\b)/u.test(
      normalized,
    )
  ) {
    return makeProviderFailure({
      class: "transport_error",
      message: rawMessage.trim() || "Codex Cloud connection interrupted.",
      retryable: true,
    });
  }
  if (
    /(not logged in|logged in using|unauthorized|forbidden|authentication|chatgpt login|chatgpt account|requires a chatgpt|sign in with chatgpt)/u.test(
      normalized,
    )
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
  const itemType = readStr(item, "type");
  const nativeItemId = readNonEmpty(item, "id");
  if (!itemType || !nativeItemId) return null;
  const rawStatus = readStr(item, "status");
  const status: OrchestrationV2TurnItemStatus =
    rawStatus === "failed" || rawStatus === "error"
      ? "failed"
      : rawStatus === "completed" || phase === "item.completed"
        ? "completed"
        : "running";
  const doneAt = (base: CloudBaseTurnItemFields) => (status === "running" ? null : base.updatedAt);

  if (itemType === "agent_message" || itemType === "reasoning") {
    return {
      kind: itemType === "agent_message" ? "assistant_message" : "reasoning",
      nativeItemId,
      text: readStr(item, "text") ?? "",
      streaming: phase !== "item.completed",
    };
  }
  if (itemType === "command_execution") {
    const command = readStr(item, "command") ?? "command";
    const output = readStr(item, "aggregated_output");
    const exitCode = readNum(item, "exit_code");
    return {
      kind: "turn_item",
      nativeItemId,
      nodeKind: "tool_call",
      build: (base) => ({
        ...base,
        status,
        title: command,
        completedAt: doneAt(base),
        type: "command_execution",
        input: command,
        ...(output !== undefined ? { output } : {}),
        ...(exitCode !== undefined ? { exitCode: Math.trunc(exitCode) } : {}),
      }),
    };
  }
  if (itemType === "file_change") {
    const changes = (Array.isArray(item["changes"]) ? item["changes"] : []).flatMap((e) => {
      if (!isRecord(e)) return [];
      const path = readNonEmpty(e, "path");
      return path ? [{ operation: readNonEmpty(e, "kind") ?? "update", path }] : [];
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
        completedAt: doneAt(base),
        type: "file_change",
        fileName,
        ...(changes.length > 0 ? { changes } : {}),
      }),
    };
  }
  if (itemType === "web_search") {
    const query = readNonEmpty(item, "query");
    return {
      kind: "turn_item",
      nativeItemId,
      nodeKind: "tool_call",
      build: (base) => ({
        ...base,
        status,
        title: query ?? "Web search",
        completedAt: doneAt(base),
        type: "web_search",
        ...(query ? { patterns: [query] } : {}),
      }),
    };
  }
  if (itemType === "mcp_tool_call" || itemType === "collab_tool_call") {
    const server = readNonEmpty(item, "server");
    const tool = readNonEmpty(item, "tool");
    const toolName = server && tool ? `${server}.${tool}` : (tool ?? server ?? itemType);
    const output = item["result"] !== undefined ? item["result"] : item["error"];
    return {
      kind: "turn_item",
      nativeItemId,
      nodeKind: "tool_call",
      build: (base) => ({
        ...base,
        status,
        title: toolName,
        completedAt: doneAt(base),
        type: "dynamic_tool",
        toolName,
        input: item["arguments"] ?? item,
        ...(output !== undefined ? { output } : {}),
      }),
    };
  }
  if (itemType === "todo_list") {
    const steps: ReadonlyArray<OrchestrationV2PlanStep> = (
      Array.isArray(item["items"]) ? item["items"] : []
    ).flatMap((entry, idx) => {
      if (!isRecord(entry)) return [];
      const text = readNonEmpty(entry, "text");
      if (!text) return [];
      const st = readStr(entry, "status");
      const stepStatus =
        entry["completed"] === true || st === "completed"
          ? ("completed" as const)
          : st === "in_progress" || st === "running"
            ? ("running" as const)
            : ("pending" as const);
      return [
        {
          id: readNonEmpty(entry, "id") ?? `${nativeItemId}:step:${idx + 1}`,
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
        completedAt: doneAt(base),
        type: "todo_list",
        planId: PlanId.make(`codex-cloud-todo:${base.providerTurnId}:${nativeItemId}`),
        steps: [...steps],
      }),
    };
  }
  if (itemType === "error") {
    const message = readStr(item, "message") ?? "Codex Cloud item error.";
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

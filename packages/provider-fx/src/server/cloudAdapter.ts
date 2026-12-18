import {
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ServerProviderCloudCapabilities,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { redactUrlCredentials } from "@t3tools/shared/cloud";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { commandDescription } from "@t3tools/shared/toolActivity";
import { stripTerminalEscapes } from "@t3tools/provider-core/server/cloud/cli";
import {
  classifyRemoteSshFailure,
  makeUniversalRemoteCloudAdapterV2,
  type RemoteSshLineParseResult,
  type RemoteSshTurnOutcome,
} from "@t3tools/provider-core/server/cloud/remoteRunner";
import {
  makeCloudCapabilities,
  type CloudBaseTurnItemFields,
  type CloudNativeThreadMetadataUpdate,
  type CloudTurnContext,
} from "@t3tools/provider-core/server/cloud/session";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { fxSessionModeForPolicy } from "./acpSupport.ts";
import { FX_DEFAULT_MODEL_SLUG, FX_DRIVER_KIND, FX_FULL_ACCESS_MODE_ID } from "./constants.ts";

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const FX_EFFORT_VALUES = new Set([
  "auto",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const FX_CLOUD_CAPABILITIES = {
  supported: true,
  executionMode: "remote_ssh",
  environmentIdKind: "ssh_target",
  supportsDefaultEnvironment: false,
  supportsAccountEnvironmentSync: false,
  supportsCreateEnvironment: false,
  supportsRepoMatching: false,
  supportsLiveSessionUrl: false,
  supportsCancel: true,
  supportsCreateConfig: false,
} as const satisfies ServerProviderCloudCapabilities;

export const FX_CLOUD_ADAPTER_CAPABILITIES = makeCloudCapabilities({
  threads: {
    canCreateEmptyThread: true,
    exposesNativeThreadId: true,
  },
  turns: {
    supportsInterrupt: true,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
  },
});

export interface FxCloudModelSpec {
  readonly provider?: string;
  readonly model?: string;
}

export function parseFxCloudModelSpec(model: string): FxCloudModelSpec {
  const trimmed = model.trim();
  if (trimmed.length === 0 || trimmed === FX_DEFAULT_MODEL_SLUG) {
    return {};
  }
  const separator = trimmed.indexOf(":");
  if (separator > 0 && separator < trimmed.length - 1) {
    const provider = trimmed.slice(0, separator).trim();
    const modelId = trimmed.slice(separator + 1).trim();
    if (provider.length > 0 && modelId.length > 0) {
      return { provider, model: modelId };
    }
  }
  return { model: trimmed };
}

export interface BuildFxRemoteArgsInput {
  readonly prompt: string;
  readonly model: string;
  readonly effort?: string | undefined;
  readonly sessionMode: "ask" | "auto" | typeof FX_FULL_ACCESS_MODE_ID;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly nativeSessionId: string | null;
}

export function buildFxRemoteArgs(input: BuildFxRemoteArgsInput): ReadonlyArray<string> {
  const args: Array<string> = ["ask", "--json"];
  const effectiveSessionMode = input.interactionMode === "plan" ? "ask" : input.sessionMode;
  if (effectiveSessionMode === FX_FULL_ACCESS_MODE_ID) {
    args.push("--full-access");
  } else if (effectiveSessionMode === "auto") {
    args.push("--auto");
  }
  const modelSpec = parseFxCloudModelSpec(input.model);
  if (modelSpec.provider !== undefined) {
    args.push("--provider", modelSpec.provider);
  }
  if (modelSpec.model !== undefined) {
    args.push("--model", modelSpec.model);
  }
  const effort = input.effort?.trim();
  if (effort && FX_EFFORT_VALUES.has(effort)) {
    args.push("--effort", effort);
  }
  const trimmedSessionId = input.nativeSessionId?.trim();
  if (trimmedSessionId) {
    args.push("--resume", trimmedSessionId);
  }
  args.push("--", input.prompt);
  return args;
}

interface CachedFxToolState {
  readonly toolName: string;
  readonly input: unknown;
}

export interface FxRemoteLineParserState {
  nativeSessionId?: string | undefined;
  contextWindow?: number | undefined;
  readonly tools: Map<string, CachedFxToolState>;
}

export function createFxRemoteLineParserState(
  initialNativeSessionId?: string | null,
): FxRemoteLineParserState {
  return {
    nativeSessionId: initialNativeSessionId ?? undefined,
    tools: new Map(),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

function readNonEmptyString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (!Predicate.isString(value)) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readRawString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return Predicate.isString(value) ? value : undefined;
}

function readNonNegativeInt(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  if (!Predicate.isNumber(value) || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

function readFiniteNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

function extractTextFromContent(content: unknown): string | undefined {
  if (Predicate.isString(content)) {
    return content.length > 0 ? content : undefined;
  }
  if (isPlainRecord(content)) {
    return readRawString(content, "text");
  }
  if (!Array.isArray(content)) return undefined;
  const parts: Array<string> = [];
  for (const part of content) {
    if (Predicate.isString(part)) {
      parts.push(part);
      continue;
    }
    if (!isPlainRecord(part)) continue;
    const text = readRawString(part, "text");
    if (text !== undefined && (part["type"] === undefined || part["type"] === "text")) {
      parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

function tryParseJsonRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = stripTerminalEscapes(text).trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  const decoded = decodeJsonRecord(trimmed);
  return Option.isSome(decoded) && isPlainRecord(decoded.value) ? decoded.value : undefined;
}

function extractFxSessionId(record: Record<string, unknown>): string | undefined {
  const direct =
    readNonEmptyString(record, "session_id") ?? readNonEmptyString(record, "sessionId");
  if (direct !== undefined) return direct;
  const session = record["session"];
  if (isPlainRecord(session)) {
    return (
      readNonEmptyString(session, "session_id") ??
      readNonEmptyString(session, "sessionId") ??
      readNonEmptyString(session, "id")
    );
  }
  return undefined;
}

function extractFxMetadata(
  record: Record<string, unknown>,
): CloudNativeThreadMetadataUpdate | undefined {
  const session = isPlainRecord(record["session"]) ? record["session"] : undefined;
  const rawUrl =
    readNonEmptyString(record, "session_url") ??
    readNonEmptyString(record, "sessionUrl") ??
    readNonEmptyString(record, "url") ??
    (session
      ? (readNonEmptyString(session, "session_url") ??
        readNonEmptyString(session, "sessionUrl") ??
        readNonEmptyString(session, "url"))
      : undefined);
  const branch =
    readNonEmptyString(record, "branch") ??
    readNonEmptyString(record, "git_branch") ??
    readNonEmptyString(record, "gitBranch") ??
    (session
      ? (readNonEmptyString(session, "branch") ??
        readNonEmptyString(session, "git_branch") ??
        readNonEmptyString(session, "gitBranch"))
      : undefined);
  const rawPrUrl =
    readNonEmptyString(record, "pr_url") ??
    readNonEmptyString(record, "prUrl") ??
    readNonEmptyString(record, "pull_request_url") ??
    readNonEmptyString(record, "pullRequestUrl") ??
    (session
      ? (readNonEmptyString(session, "pr_url") ??
        readNonEmptyString(session, "prUrl") ??
        readNonEmptyString(session, "pull_request_url") ??
        readNonEmptyString(session, "pullRequestUrl"))
      : undefined);
  const url = rawUrl ? redactUrlCredentials(rawUrl) : undefined;
  const prUrl = rawPrUrl ? redactUrlCredentials(rawPrUrl) : undefined;
  if (url === undefined && branch === undefined && prUrl === undefined) return undefined;
  return {
    ...(url !== undefined ? { url } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(prUrl !== undefined ? { prUrl } : {}),
  };
}

function mergeMetadata(
  current: CloudNativeThreadMetadataUpdate | undefined,
  next: CloudNativeThreadMetadataUpdate | undefined,
): CloudNativeThreadMetadataUpdate | undefined {
  if (current === undefined) return next;
  if (next === undefined) return current;
  return {
    ...(current.url !== undefined ? { url: current.url } : {}),
    ...(current.branch !== undefined ? { branch: current.branch } : {}),
    ...(current.prUrl !== undefined ? { prUrl: current.prUrl } : {}),
    ...(next.url !== undefined ? { url: next.url } : {}),
    ...(next.branch !== undefined ? { branch: next.branch } : {}),
    ...(next.prUrl !== undefined ? { prUrl: next.prUrl } : {}),
  };
}

function extractFxUsage(
  record: Record<string, unknown>,
  state: FxRemoteLineParserState,
  updatedAtIso: string,
): {
  readonly tokenUsage?: OrchestrationV2ProviderTurnTokenUsage | undefined;
  readonly contextUsage?: ThreadTokenUsageSnapshot | undefined;
} {
  const stats = isPlainRecord(record["stats"]) ? record["stats"] : undefined;
  const contextRecord = isPlainRecord(record["context_usage"])
    ? record["context_usage"]
    : isPlainRecord(record["contextUsage"])
      ? record["contextUsage"]
      : isPlainRecord(stats?.["context_usage"])
        ? stats["context_usage"]
        : isPlainRecord(stats?.["contextUsage"])
          ? stats["contextUsage"]
          : undefined;
  const usageRecord = isPlainRecord(record["usage"])
    ? record["usage"]
    : isPlainRecord(record["token_usage"])
      ? record["token_usage"]
      : isPlainRecord(record["tokenUsage"])
        ? record["tokenUsage"]
        : isPlainRecord(stats?.["usage"])
          ? stats["usage"]
          : undefined;

  const discoveredWindow =
    (contextRecord
      ? (readNonNegativeInt(contextRecord, "max_tokens") ??
        readNonNegativeInt(contextRecord, "maxTokens") ??
        readNonNegativeInt(contextRecord, "context_window") ??
        readNonNegativeInt(contextRecord, "contextWindow") ??
        readNonNegativeInt(contextRecord, "window_tokens") ??
        readNonNegativeInt(contextRecord, "windowTokens"))
      : undefined) ??
    (usageRecord
      ? (readNonNegativeInt(usageRecord, "max_tokens") ??
        readNonNegativeInt(usageRecord, "maxTokens") ??
        readNonNegativeInt(usageRecord, "context_window") ??
        readNonNegativeInt(usageRecord, "contextWindow"))
      : undefined) ??
    readNonNegativeInt(record, "context_window") ??
    readNonNegativeInt(record, "contextWindow");
  if (discoveredWindow !== undefined && discoveredWindow > 0) {
    state.contextWindow = discoveredWindow;
  }

  if (usageRecord === undefined && contextRecord === undefined) {
    return {};
  }

  const inputTokens = usageRecord
    ? (readNonNegativeInt(usageRecord, "input_tokens") ??
      readNonNegativeInt(usageRecord, "inputTokens") ??
      readNonNegativeInt(usageRecord, "prompt_tokens") ??
      readNonNegativeInt(usageRecord, "promptTokens") ??
      readNonNegativeInt(usageRecord, "input"))
    : undefined;
  const outputTokens = usageRecord
    ? (readNonNegativeInt(usageRecord, "output_tokens") ??
      readNonNegativeInt(usageRecord, "outputTokens") ??
      readNonNegativeInt(usageRecord, "completion_tokens") ??
      readNonNegativeInt(usageRecord, "completionTokens") ??
      readNonNegativeInt(usageRecord, "output"))
    : undefined;
  const cachedInputTokens = usageRecord
    ? (readNonNegativeInt(usageRecord, "cached_input_tokens") ??
      readNonNegativeInt(usageRecord, "cachedInputTokens") ??
      readNonNegativeInt(usageRecord, "cache_read_tokens") ??
      readNonNegativeInt(usageRecord, "cacheReadTokens") ??
      readNonNegativeInt(usageRecord, "cached_tokens") ??
      readNonNegativeInt(usageRecord, "cachedTokens"))
    : undefined;
  const reasoningOutputTokens = usageRecord
    ? (readNonNegativeInt(usageRecord, "reasoning_output_tokens") ??
      readNonNegativeInt(usageRecord, "reasoningOutputTokens") ??
      readNonNegativeInt(usageRecord, "reasoning_tokens") ??
      readNonNegativeInt(usageRecord, "reasoningTokens"))
    : undefined;
  const explicitTotal = usageRecord
    ? (readNonNegativeInt(usageRecord, "total_tokens") ??
      readNonNegativeInt(usageRecord, "totalTokens") ??
      readNonNegativeInt(usageRecord, "used_tokens") ??
      readNonNegativeInt(usageRecord, "usedTokens"))
    : undefined;
  const contextUsed = contextRecord
    ? (readNonNegativeInt(contextRecord, "used_tokens") ??
      readNonNegativeInt(contextRecord, "usedTokens") ??
      readNonNegativeInt(contextRecord, "tokens"))
    : undefined;

  const computedTotal =
    inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined;
  const usedTokens = contextUsed ?? explicitTotal ?? computedTotal;
  if (usedTokens === undefined || (usedTokens === 0 && contextUsed === undefined)) return {};

  const maxTokens =
    state.contextWindow !== undefined && state.contextWindow > 0 ? state.contextWindow : undefined;

  const rawCostUsd =
    (usageRecord
      ? (readFiniteNumber(usageRecord, "cost_usd") ??
        readFiniteNumber(usageRecord, "total_cost_usd"))
      : undefined) ??
    readFiniteNumber(record, "cost_usd") ??
    readFiniteNumber(record, "total_cost_usd");
  const rawCostObj =
    usageRecord && isPlainRecord(usageRecord["cost"])
      ? usageRecord["cost"]
      : isPlainRecord(record["cost"])
        ? record["cost"]
        : undefined;
  let cost: ThreadTokenUsageSnapshot["cost"];
  if (rawCostObj !== undefined) {
    const amount = readFiniteNumber(rawCostObj, "amount") ?? readFiniteNumber(rawCostObj, "total");
    const currency = readNonEmptyString(rawCostObj, "currency") ?? "USD";
    if (amount !== undefined && amount >= 0) {
      cost = { amount, currency };
    }
  } else if (rawCostUsd !== undefined && rawCostUsd >= 0) {
    cost = { amount: rawCostUsd, currency: "USD" };
  }

  const tokenUsage: OrchestrationV2ProviderTurnTokenUsage = {
    usedTokens,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    updatedAt: updatedAtIso,
  };
  const contextUsage: ThreadTokenUsageSnapshot = {
    usedTokens,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
  return { tokenUsage, contextUsage };
}

function isFxToolEventType(type: string): boolean {
  return (
    type === "tool_call" ||
    type === "tool_use" ||
    type === "tool_start" ||
    type === "tool_call_start" ||
    type === "tool_call_update" ||
    type === "tool_update" ||
    type === "tool_result" ||
    type === "tool_end" ||
    type === "tool_completed" ||
    type === "command_execution" ||
    type === "file_change"
  );
}

function resolveFxToolStatus(
  record: Record<string, unknown>,
  type: string,
): OrchestrationV2TurnItemStatus {
  const statusRaw = readNonEmptyString(record, "status")?.toLowerCase();
  if (statusRaw === "completed" || statusRaw === "done" || statusRaw === "success") {
    return "completed";
  }
  if (
    statusRaw === "failed" ||
    statusRaw === "error" ||
    record["is_error"] === true ||
    record["isError"] === true
  ) {
    return "failed";
  }
  if (statusRaw === "cancelled" || statusRaw === "canceled" || statusRaw === "interrupted") {
    return "cancelled";
  }
  if (statusRaw === "running" || statusRaw === "in_progress" || statusRaw === "pending") {
    return "running";
  }
  if (type === "tool_result" || type === "tool_end" || type === "tool_completed") {
    return "completed";
  }
  return "running";
}

function buildFxToolTurnItem(
  record: Record<string, unknown>,
  type: string,
  state: FxRemoteLineParserState,
  fallbackToolId: string,
): RemoteSshLineParseResult["turnItem"] {
  const toolId =
    readNonEmptyString(record, "tool_call_id") ??
    readNonEmptyString(record, "toolCallId") ??
    readNonEmptyString(record, "call_id") ??
    readNonEmptyString(record, "id") ??
    fallbackToolId;
  const previous = state.tools.get(toolId);
  const toolName =
    readNonEmptyString(record, "tool_name") ??
    readNonEmptyString(record, "toolName") ??
    readNonEmptyString(record, "name") ??
    readNonEmptyString(record, "tool") ??
    previous?.toolName ??
    (type === "command_execution" ? "bash" : type === "file_change" ? "edit" : "tool");
  const rawInput =
    record["input"] ?? record["arguments"] ?? record["args"] ?? previous?.input ?? {};
  state.tools.set(toolId, { toolName, input: rawInput });

  const status = resolveFxToolStatus(record, type);
  const completed = status !== "running" && status !== "pending";
  const outputValue =
    record["output"] ??
    record["result"] ??
    (record["content"] !== undefined ? extractTextFromContent(record["content"]) : undefined);
  const outputText = Predicate.isString(outputValue)
    ? outputValue
    : extractTextFromContent(outputValue);
  const inputRecord = isPlainRecord(rawInput) ? rawInput : undefined;
  const normalizedName = toolName.toLowerCase();

  if (
    type === "command_execution" ||
    normalizedName === "bash" ||
    normalizedName === "shell" ||
    normalizedName === "exec" ||
    normalizedName === "run_command" ||
    normalizedName === "command" ||
    readNonEmptyString(record, "kind")?.toLowerCase() === "execute"
  ) {
    const command =
      readRawString(record, "command") ??
      (inputRecord
        ? (readRawString(inputRecord, "command") ?? readRawString(inputRecord, "cmd"))
        : undefined) ??
      (Predicate.isString(rawInput) ? rawInput : "");
    const commandResult = isPlainRecord(record["command_result"])
      ? record["command_result"]
      : undefined;
    const rawExitCode =
      readFiniteNumber(record, "exit_code") ??
      readFiniteNumber(record, "exitCode") ??
      (commandResult ? readFiniteNumber(commandResult, "exit_code") : undefined);
    const exitCode =
      rawExitCode !== undefined && Number.isInteger(rawExitCode) ? rawExitCode : undefined;
    return {
      nativeItemId: toolId,
      nodeKind: "tool_call",
      item: (base: CloudBaseTurnItemFields): OrchestrationV2TurnItem => ({
        ...base,
        status,
        title: toolName,
        completedAt: completed ? base.updatedAt : null,
        type: "command_execution",
        input: command,
        ...commandDescription(inputRecord),
        ...(outputText !== undefined ? { output: outputText } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      }),
    };
  }

  if (
    type === "file_change" ||
    normalizedName === "edit" ||
    normalizedName === "write" ||
    normalizedName === "patch" ||
    normalizedName === "edit_file" ||
    normalizedName === "write_file"
  ) {
    const fileName =
      readNonEmptyString(record, "file_path") ??
      readNonEmptyString(record, "fileName") ??
      readNonEmptyString(record, "path") ??
      (inputRecord
        ? (readNonEmptyString(inputRecord, "file_path") ??
          readNonEmptyString(inputRecord, "filePath") ??
          readNonEmptyString(inputRecord, "path"))
        : undefined);
    if (fileName !== undefined) {
      const diffStr =
        readRawString(record, "diff") ??
        readRawString(record, "patch") ??
        (inputRecord
          ? (readRawString(inputRecord, "diff") ?? readRawString(inputRecord, "patch"))
          : undefined);
      const oldStr = inputRecord
        ? (readRawString(inputRecord, "old_string") ?? readRawString(inputRecord, "old_str"))
        : undefined;
      const newStr = inputRecord
        ? (readRawString(inputRecord, "new_string") ??
          readRawString(inputRecord, "new_str") ??
          readRawString(inputRecord, "content"))
        : undefined;
      return {
        nativeItemId: toolId,
        nodeKind: "tool_call",
        item: (base: CloudBaseTurnItemFields): OrchestrationV2TurnItem => ({
          ...base,
          status,
          title: toolName,
          completedAt: completed ? base.updatedAt : null,
          type: "file_change",
          fileName,
          ...(diffStr !== undefined ? { diffStr } : {}),
          ...(oldStr !== undefined ? { oldStr } : {}),
          ...(newStr !== undefined ? { newStr } : {}),
        }),
      };
    }
  }

  return {
    nativeItemId: toolId,
    nodeKind: "tool_call",
    item: (base: CloudBaseTurnItemFields): OrchestrationV2TurnItem => ({
      ...base,
      status,
      title: toolName,
      completedAt: completed ? base.updatedAt : null,
      type: "dynamic_tool",
      toolName,
      input: rawInput,
      ...(outputValue !== undefined ? { output: outputValue } : {}),
    }),
  };
}

function parseFxJsonRecord(
  record: Record<string, unknown>,
  state: FxRemoteLineParserState,
  updatedAtIso: string,
  stderr: string,
  fallbackToolId: string,
): RemoteSshLineParseResult | null {
  const directSessionId = extractFxSessionId(record);
  if (directSessionId !== undefined) {
    state.nativeSessionId = directSessionId;
  }
  const nativeMetadata = extractFxMetadata(record);
  const nativeSessionId =
    directSessionId ?? (nativeMetadata !== undefined ? state.nativeSessionId : undefined);
  const { tokenUsage, contextUsage } = extractFxUsage(record, state, updatedAtIso);

  const type = (
    readNonEmptyString(record, "type") ??
    readNonEmptyString(record, "event") ??
    ""
  ).toLowerCase();

  let assistantDelta: string | undefined;
  let assistantText: string | undefined;
  let reasoningDelta: string | undefined;
  let reasoningText: string | undefined;
  let turnItem: RemoteSshLineParseResult["turnItem"];
  let failure: RemoteSshLineParseResult["failure"];

  if (isFxToolEventType(type)) {
    turnItem = buildFxToolTurnItem(record, type, state, fallbackToolId);
  } else if (
    type === "thinking_delta" ||
    type === "reasoning_delta" ||
    type === "thought_delta" ||
    type === "agent_thought_chunk"
  ) {
    const delta =
      readRawString(record, "delta") ??
      readRawString(record, "thinking") ??
      readRawString(record, "reasoning") ??
      readRawString(record, "text") ??
      extractTextFromContent(record["content"]);
    if (delta !== undefined && delta.length > 0) {
      reasoningDelta = delta;
    }
  } else if (type === "thinking" || type === "reasoning" || type === "thought") {
    const delta = readRawString(record, "delta");
    if (delta !== undefined && delta.length > 0) {
      reasoningDelta = delta;
    } else {
      const text =
        readNonEmptyString(record, "thinking") ??
        readNonEmptyString(record, "reasoning") ??
        readNonEmptyString(record, "text") ??
        extractTextFromContent(record["content"])?.trim();
      if (text !== undefined && text.length > 0) {
        reasoningText = text;
      }
    }
  } else if (
    type === "text_delta" ||
    type === "assistant_delta" ||
    type === "message_delta" ||
    type === "content_delta" ||
    type === "delta" ||
    type === "agent_message_chunk"
  ) {
    const delta =
      readRawString(record, "delta") ??
      readRawString(record, "text") ??
      extractTextFromContent(record["content"]);
    if (delta !== undefined && delta.length > 0) {
      assistantDelta = delta;
    }
  } else {
    if (isPlainRecord(record["message"])) {
      const message = record["message"];
      const role = readNonEmptyString(message, "role")?.toLowerCase();
      if (role === undefined || role === "assistant") {
        const msgText =
          readNonEmptyString(message, "text") ?? extractTextFromContent(message["content"])?.trim();
        if (msgText !== undefined && msgText.length > 0) {
          assistantText = msgText;
        }
      }
    }

    const output =
      readNonEmptyString(record, "final_output") ??
      readNonEmptyString(record, "finalOutput") ??
      readNonEmptyString(record, "reply") ??
      readNonEmptyString(record, "result") ??
      readNonEmptyString(record, "output") ??
      readNonEmptyString(record, "text");
    if (output !== undefined && type !== "error" && !type.includes("fail")) {
      assistantText = output;
    }
  }

  if (isPlainRecord(record["auth_failure"])) {
    const authFailure = record["auth_failure"];
    const source = readNonEmptyString(authFailure, "source");
    const reason = readNonEmptyString(authFailure, "reason");
    const message =
      reason !== undefined
        ? `fx remote authentication failed${source ? ` (${source})` : ""}: ${redactUrlCredentials(reason)}`
        : "fx remote authentication failed. Run `fx login` on the remote host.";
    failure = makeProviderFailure({
      class: "permission_error",
      message,
      retryable: false,
    });
  } else if (isPlainRecord(record["recovery"])) {
    const recovery = record["recovery"];
    const recoveryState = readNonEmptyString(recovery, "state");
    if (recoveryState === "failed" || recoveryState === "need_user") {
      const cause = readNonEmptyString(recovery, "cause");
      const need = readNonEmptyString(recovery, "need");
      const rawMessage =
        readNonEmptyString(recovery, "message") ??
        (need !== undefined
          ? `fx remote turn requires user action (${need}).`
          : cause !== undefined
            ? `fx remote request failed (${cause}).`
            : "fx remote request failed.");
      const isTransient = cause === "dropped" || cause === "server" || cause === "rate_limited";
      failure = makeProviderFailure({
        class: isTransient
          ? "transport_error"
          : need === "rejected"
            ? "permission_error"
            : "provider_error",
        message: redactUrlCredentials(rawMessage),
        retryable: isTransient,
      });
    }
  }

  const errField = record["error"];
  if (errField !== undefined && failure === undefined) {
    const errMsg = Predicate.isString(errField)
      ? errField.trim()
      : isPlainRecord(errField)
        ? (readNonEmptyString(errField, "message") ?? "")
        : "";
    if (errMsg.length > 0) {
      failure = classifyRemoteSshFailure("fx", redactUrlCredentials(errMsg));
    }
  }

  const jsonExitCode = record["exit_code"];
  if (
    !isFxToolEventType(type) &&
    Predicate.isNumber(jsonExitCode) &&
    jsonExitCode !== 0 &&
    assistantText === undefined &&
    failure === undefined
  ) {
    failure = classifyRemoteSshFailure(
      "fx",
      redactUrlCredentials(stderr.trim()) || `fx remote session exited with code ${jsonExitCode}.`,
    );
  }

  if (
    nativeSessionId === undefined &&
    nativeMetadata === undefined &&
    assistantDelta === undefined &&
    assistantText === undefined &&
    reasoningDelta === undefined &&
    reasoningText === undefined &&
    turnItem === undefined &&
    tokenUsage === undefined &&
    contextUsage === undefined &&
    failure === undefined
  ) {
    return null;
  }

  return {
    ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
    ...(nativeMetadata !== undefined ? { nativeMetadata } : {}),
    ...(assistantDelta !== undefined ? { assistantDelta } : {}),
    ...(assistantText !== undefined ? { assistantText } : {}),
    ...(reasoningDelta !== undefined ? { reasoningDelta } : {}),
    ...(reasoningText !== undefined ? { reasoningText } : {}),
    ...(turnItem !== undefined ? { turnItem } : {}),
    ...(tokenUsage !== undefined ? { tokenUsage } : {}),
    ...(contextUsage !== undefined ? { contextUsage } : {}),
    ...(failure !== undefined ? { failure } : {}),
  };
}

export function parseFxRemoteLine(
  line: string,
  options?: {
    readonly state?: FxRemoteLineParserState | undefined;
    readonly updatedAtIso?: string | undefined;
    readonly fallbackToolId?: string | undefined;
  },
): RemoteSshLineParseResult | null {
  const record = tryParseJsonRecord(line);
  if (record === undefined) return null;
  const state = options?.state ?? createFxRemoteLineParserState();
  const updatedAtIso =
    options?.updatedAtIso ??
    readNonEmptyString(record, "timestamp") ??
    DateTime.formatIso(DateTime.nowUnsafe());
  return parseFxJsonRecord(record, state, updatedAtIso, "", options?.fallbackToolId ?? "fx-tool");
}

function parseFxJsonRecords(
  records: ReadonlyArray<Record<string, unknown>>,
  stderr: string,
  updatedAtIso?: string,
): RemoteSshTurnOutcome {
  const state = createFxRemoteLineParserState();
  let nativeSessionId: string | undefined;
  let nativeMetadata: CloudNativeThreadMetadataUpdate | undefined;
  let replyText: string | undefined;
  let streamedDelta = "";
  let tokenUsage: OrchestrationV2ProviderTurnTokenUsage | undefined;
  let contextUsage: ThreadTokenUsageSnapshot | undefined;
  let failure: RemoteSshTurnOutcome["failure"];

  for (const record of records) {
    const timestamp =
      updatedAtIso ??
      readNonEmptyString(record, "timestamp") ??
      DateTime.formatIso(DateTime.nowUnsafe());
    const parsed = parseFxJsonRecord(record, state, timestamp, stderr, "fx-tool");
    if (parsed === null) continue;
    if (parsed.nativeSessionId !== undefined) {
      nativeSessionId = parsed.nativeSessionId;
    }
    if (parsed.nativeMetadata !== undefined) {
      nativeMetadata = mergeMetadata(nativeMetadata, parsed.nativeMetadata);
    }
    if (parsed.assistantDelta !== undefined) {
      streamedDelta += parsed.assistantDelta;
    }
    if (parsed.assistantText !== undefined) {
      replyText = parsed.assistantText;
    }
    if (parsed.tokenUsage !== undefined) {
      tokenUsage = parsed.tokenUsage;
    }
    if (parsed.contextUsage !== undefined) {
      contextUsage = parsed.contextUsage;
    }
    if (parsed.failure !== undefined) {
      failure = parsed.failure;
    }
  }

  const finalReply = replyText ?? (streamedDelta.trim() || undefined);
  if (failure !== undefined && finalReply === undefined) {
    return {
      ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
      ...(nativeMetadata !== undefined ? { nativeMetadata } : {}),
      ...(tokenUsage !== undefined ? { tokenUsage } : {}),
      ...(contextUsage !== undefined ? { contextUsage } : {}),
      failure,
    };
  }
  return {
    ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
    ...(nativeMetadata !== undefined ? { nativeMetadata } : {}),
    ...(finalReply !== undefined ? { replyText: finalReply } : {}),
    ...(tokenUsage !== undefined ? { tokenUsage } : {}),
    ...(contextUsage !== undefined ? { contextUsage } : {}),
  };
}

export function parseFxRemoteOutput(input: {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly updatedAtIso?: string | undefined;
}): RemoteSshTurnOutcome {
  const cleanedStdout = stripTerminalEscapes(input.stdout).trim();
  const cleanedStderr = stripTerminalEscapes(input.stderr).trim();
  const finalize = (outcome: RemoteSshTurnOutcome): RemoteSshTurnOutcome => {
    if (input.exitCode !== 0 && outcome.replyText === undefined && outcome.failure === undefined) {
      const detail =
        redactUrlCredentials(cleanedStderr || cleanedStdout) ||
        `fx remote SSH command exited with code ${input.exitCode}.`;
      return {
        ...(outcome.nativeSessionId !== undefined
          ? { nativeSessionId: outcome.nativeSessionId }
          : {}),
        ...(outcome.nativeMetadata !== undefined ? { nativeMetadata: outcome.nativeMetadata } : {}),
        ...(outcome.tokenUsage !== undefined ? { tokenUsage: outcome.tokenUsage } : {}),
        ...(outcome.contextUsage !== undefined ? { contextUsage: outcome.contextUsage } : {}),
        failure: classifyRemoteSshFailure("fx", detail),
      };
    }
    return outcome;
  };

  if (cleanedStdout.length === 0) {
    return finalize({});
  }

  const singleRecord = tryParseJsonRecord(cleanedStdout);
  if (singleRecord !== undefined) {
    return finalize(parseFxJsonRecords([singleRecord], cleanedStderr, input.updatedAtIso));
  }

  const nonEmptyLines = cleanedStdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const parsedRecords: Array<Record<string, unknown>> = [];
  for (const line of nonEmptyLines) {
    const record = tryParseJsonRecord(line);
    if (record !== undefined) {
      parsedRecords.push(record);
    }
  }
  if (parsedRecords.length > 0 && parsedRecords.length === nonEmptyLines.length) {
    return finalize(parseFxJsonRecords(parsedRecords, cleanedStderr, input.updatedAtIso));
  }

  if (input.exitCode === 0) {
    return { replyText: cleanedStdout };
  }
  return finalize({});
}

export function makeFxCloudAdapterV2(options: {
  readonly instanceId: ProviderInstanceId;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const parserStateByTurn = new WeakMap<CloudTurnContext, FxRemoteLineParserState>();
  const getParserState = (ctx: CloudTurnContext): FxRemoteLineParserState => {
    const existing = parserStateByTurn.get(ctx);
    if (existing !== undefined) return existing;
    const created = createFxRemoteLineParserState(
      ctx.providerThread().nativeThreadRef?.nativeId ?? null,
    );
    parserStateByTurn.set(ctx, created);
    return created;
  };

  return makeUniversalRemoteCloudAdapterV2({
    instanceId: options.instanceId,
    driver: FX_DRIVER_KIND,
    displayName: "fx",
    remoteBinary: "fx",
    environment: options.environment,
    capabilities: FX_CLOUD_ADAPTER_CAPABILITIES,
    buildInvocation: ({ ctx, prompt, model, nativeSessionId }) => {
      const effort = getModelSelectionStringOptionValue(ctx.turnInput.modelSelection, "effort");
      return {
        remoteArgs: buildFxRemoteArgs({
          prompt,
          model,
          effort,
          sessionMode:
            ctx.interactionMode === "plan"
              ? "ask"
              : fxSessionModeForPolicy(ctx.turnInput.runtimePolicy),
          interactionMode: ctx.interactionMode,
          nativeSessionId,
        }),
      };
    },
    parseLine: ({ line, ctx }) =>
      parseFxRemoteLine(line, {
        state: getParserState(ctx),
        fallbackToolId: `tool:${ctx.turnInput.attemptId}`,
      }),
    parseResult: ({ stdout, stderr, exitCode }) =>
      parseFxRemoteOutput({ stdout, stderr, exitCode }),
  });
}

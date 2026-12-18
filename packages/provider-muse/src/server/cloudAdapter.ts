import {
  ProviderDriverKind,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerProviderCloudCapabilities,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { redactUrlCredentials } from "@t3tools/shared/cloud";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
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

import { museToolPresentation } from "./itemPresentation.ts";
import type { MuseItem } from "./protocol.ts";

const MUSE_DRIVER_KIND = ProviderDriverKind.make("muse");

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const MUSE_REASONING_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

export const MUSE_CLOUD_CAPABILITIES = {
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

export const MUSE_CLOUD_ADAPTER_CAPABILITIES = makeCloudCapabilities({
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

export interface BuildMuseRemoteArgsInput {
  readonly prompt: string;
  readonly model: string;
  readonly reasoningEffort?: string | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly nativeSessionId: string | null;
}

export function buildMuseRemoteArgs(input: BuildMuseRemoteArgsInput): ReadonlyArray<string> {
  const args: Array<string> = ["exec", "--json", "--trust-workspace"];
  if (input.runtimeMode === "full-access") {
    args.push("--disable-approval", "--disable-sandbox");
  }
  const trimmedModel = input.model.trim();
  if (trimmedModel.length > 0 && trimmedModel !== "default") {
    args.push("--model", trimmedModel);
  }
  const effort = input.reasoningEffort?.trim();
  if (effort && MUSE_REASONING_EFFORTS.has(effort)) {
    args.push("--reasoning-effort", effort);
  }
  const trimmedSessionId = input.nativeSessionId?.trim();
  if (trimmedSessionId) {
    args.push("--session-id", trimmedSessionId);
  }
  args.push("--", input.prompt);
  return args;
}

interface CachedMuseToolState {
  readonly kind?: string | undefined;
  readonly tool?: string | undefined;
  readonly args?: string | undefined;
  readonly commandText?: string | undefined;
}

export interface MuseRemoteLineParserState {
  nativeSessionId?: string | undefined;
  contextUsedTokens?: number | undefined;
  contextWindow?: number | undefined;
  readonly itemRoles: Map<string, "assistant" | "reasoning" | "tool">;
  readonly toolSnapshots: Map<string, CachedMuseToolState>;
}

export function createMuseRemoteLineParserState(
  initialNativeSessionId?: string | null,
): MuseRemoteLineParserState {
  return {
    nativeSessionId: initialNativeSessionId ?? undefined,
    itemRoles: new Map(),
    toolSnapshots: new Map(),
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

function readInt(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  if (!Predicate.isNumber(value) || !Number.isFinite(value) || !Number.isInteger(value)) {
    return undefined;
  }
  return value;
}

function readStringArray(
  record: Record<string, unknown>,
  key: string,
): ReadonlyArray<string> | undefined {
  const value = record[key];
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter(Predicate.isString);
  return strings.length > 0 ? strings : undefined;
}

function extractContentText(content: unknown): string | undefined {
  if (Predicate.isString(content)) {
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const parts: Array<string> = [];
  for (const part of content) {
    if (!isPlainRecord(part)) continue;
    const text = readNonEmptyString(part, "text");
    if (text !== undefined && (part["type"] === undefined || part["type"] === "text")) {
      parts.push(text);
    }
  }
  const joined = parts.join("\n").trim();
  return joined.length > 0 ? joined : undefined;
}

function tryParseJsonRecord(line: string): Record<string, unknown> | undefined {
  const trimmed = stripTerminalEscapes(line).trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  const decoded = decodeJsonRecord(trimmed);
  return Option.isSome(decoded) && isPlainRecord(decoded.value) ? decoded.value : undefined;
}

function isAssistantItem(item: Record<string, unknown>): boolean {
  if (item["retracted"] === true) return false;
  const kind = readNonEmptyString(item, "kind")?.toLowerCase();
  const role = readNonEmptyString(item, "role")?.toLowerCase();
  if (role === "user" || role === "system" || role === "tool") return false;
  if (role === "assistant") return true;
  if (kind === undefined) return false;
  return (
    kind === "assistant" ||
    kind === "assistant_message" ||
    kind === "assistantmessage" ||
    kind === "agent_message" ||
    kind === "agentmessage" ||
    kind === "message" ||
    kind === "final_answer"
  );
}

function isReasoningItem(item: Record<string, unknown>): boolean {
  if (item["retracted"] === true) return false;
  const kind = readNonEmptyString(item, "kind")?.toLowerCase();
  return kind === "reasoning" || kind === "thinking" || kind === "thought";
}

function isMuseToolItem(item: Record<string, unknown>): boolean {
  if (item["retracted"] === true) return false;
  const role = readNonEmptyString(item, "role")?.toLowerCase();
  if (role === "user" || role === "system") return false;
  const kind = readNonEmptyString(item, "kind")?.toLowerCase();
  if (kind === undefined) {
    return (
      readNonEmptyString(item, "tool") !== undefined ||
      readNonEmptyString(item, "tool_name") !== undefined ||
      readNonEmptyString(item, "commandText") !== undefined ||
      readNonEmptyString(item, "command_text") !== undefined
    );
  }
  return (
    kind === "toolcall" ||
    kind === "tool_call" ||
    kind === "tool" ||
    kind === "usershell" ||
    kind === "user_shell" ||
    kind === "command" ||
    kind === "command_execution" ||
    kind === "shell" ||
    kind === "file_change" ||
    kind === "web_search" ||
    kind === "subagent" ||
    kind === "workflow"
  );
}

function normalizeMuseToolKind(rawKind: string | undefined): string {
  const lowered = rawKind?.toLowerCase();
  switch (lowered) {
    case "tool_call":
    case "toolcall":
    case "tool":
    case "file_change":
    case "web_search":
      return "toolCall";
    case "user_shell":
    case "usershell":
    case "command":
    case "command_execution":
    case "shell":
      return "userShell";
    case "subagent":
      return "subagent";
    case "workflow":
      return "workflow";
    default:
      return rawKind ?? "toolCall";
  }
}

function resolveMuseToolStatus(
  item: Record<string, unknown>,
  eventType: string,
): { readonly museStatus: string; readonly turnStatus: OrchestrationV2TurnItemStatus } {
  const raw = readNonEmptyString(item, "status")?.toLowerCase();
  if (
    raw === "inprogress" ||
    raw === "in_progress" ||
    raw === "running" ||
    raw === "started" ||
    raw === "pending"
  ) {
    return { museStatus: "inProgress", turnStatus: "running" };
  }
  if (raw === "cancelled" || raw === "canceled" || raw === "interrupted") {
    return { museStatus: "cancelled", turnStatus: "cancelled" };
  }
  if (
    raw === "failed" ||
    raw === "error" ||
    item["isError"] === true ||
    item["is_error"] === true
  ) {
    return { museStatus: "failed", turnStatus: "failed" };
  }
  if (raw === "completed" || raw === "done" || raw === "succeeded" || raw === "success") {
    return { museStatus: "completed", turnStatus: "completed" };
  }
  if (
    eventType.includes("completed") ||
    eventType.includes("end") ||
    eventType.includes("result")
  ) {
    return { museStatus: "completed", turnStatus: "completed" };
  }
  if (eventType.includes("failed") || eventType.includes("error")) {
    return { museStatus: "failed", turnStatus: "failed" };
  }
  return { museStatus: "inProgress", turnStatus: "running" };
}

function serializeToolArgs(rawArgs: unknown): string | undefined {
  if (Predicate.isString(rawArgs)) return rawArgs;
  if (isPlainRecord(rawArgs) || Array.isArray(rawArgs)) {
    try {
      return JSON.stringify(rawArgs);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function buildMuseToolTurnItem(
  item: Record<string, unknown>,
  eventType: string,
  state: MuseRemoteLineParserState,
): RemoteSshLineParseResult["turnItem"] {
  const itemId =
    readNonEmptyString(item, "itemId") ??
    readNonEmptyString(item, "item_id") ??
    readNonEmptyString(item, "id");
  if (itemId === undefined) return undefined;

  state.itemRoles.set(itemId, "tool");
  const previous = state.toolSnapshots.get(itemId);
  const rawKind = readNonEmptyString(item, "kind") ?? previous?.kind;
  const kind = normalizeMuseToolKind(rawKind);
  const defaultToolName =
    rawKind?.toLowerCase() === "file_change"
      ? "edit"
      : rawKind?.toLowerCase() === "web_search"
        ? "web_search"
        : undefined;
  const tool =
    readNonEmptyString(item, "tool") ??
    readNonEmptyString(item, "tool_name") ??
    readNonEmptyString(item, "toolName") ??
    readNonEmptyString(item, "name") ??
    previous?.tool ??
    defaultToolName;
  const args =
    serializeToolArgs(item["args"] ?? item["input"] ?? item["arguments"]) ?? previous?.args;
  const commandText =
    readRawString(item, "commandText") ??
    readRawString(item, "command_text") ??
    readRawString(item, "command") ??
    previous?.commandText;

  state.toolSnapshots.set(itemId, { kind: rawKind, tool, args, commandText });

  const { museStatus, turnStatus } = resolveMuseToolStatus(item, eventType);
  const visibleOutput =
    readRawString(item, "visibleOutput") ??
    readRawString(item, "visible_output") ??
    readRawString(item, "output");
  const exitCode = readInt(item, "exitCode") ?? readInt(item, "exit_code");
  const failureReason =
    readNonEmptyString(item, "failureReason") ?? readNonEmptyString(item, "failure_reason");
  const text = readRawString(item, "text") ?? extractContentText(item["content"]);
  const summary = readStringArray(item, "summary");
  const finalSummary = readRawString(item, "finalSummary") ?? readRawString(item, "final_summary");
  const fallbackText = readRawString(item, "fallbackText") ?? readRawString(item, "fallback_text");
  const objective = readRawString(item, "objective");
  const role = readRawString(item, "role");
  const entryId = readRawString(item, "entryId") ?? readRawString(item, "entry_id");
  const rawResult = item["result"];
  const result = isPlainRecord(rawResult)
    ? (() => {
        const resultSummary = readRawString(rawResult, "summary");
        if (resultSummary === undefined) return undefined;
        const resultText = readRawString(rawResult, "text");
        return {
          summary: resultSummary,
          ...(resultText !== undefined ? { text: resultText } : {}),
        };
      })()
    : undefined;

  const museItem: MuseItem = {
    itemId,
    kind,
    revision: 1,
    status: museStatus,
    ...(tool !== undefined ? { tool } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(visibleOutput !== undefined ? { visibleOutput } : {}),
    ...(commandText !== undefined ? { commandText } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(failureReason !== undefined ? { failureReason } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(finalSummary !== undefined ? { finalSummary } : {}),
    ...(fallbackText !== undefined ? { fallbackText } : {}),
    ...(objective !== undefined ? { objective } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(entryId !== undefined ? { entryId } : {}),
    ...(result !== undefined ? { result } : {}),
  };
  const presentation = museToolPresentation(museItem, turnStatus);

  return {
    nativeItemId: itemId,
    nodeKind: "tool_call",
    item: (base: CloudBaseTurnItemFields): OrchestrationV2TurnItem => ({
      ...base,
      completedAt: turnStatus === "running" || turnStatus === "pending" ? null : base.updatedAt,
      ...presentation,
    }),
  };
}

function extractMuseSessionId(record: Record<string, unknown>): string | undefined {
  const directSessionId =
    readNonEmptyString(record, "session_id") ?? readNonEmptyString(record, "sessionId");
  if (directSessionId !== undefined) return directSessionId;
  const session = record["session"];
  if (isPlainRecord(session)) {
    return (
      readNonEmptyString(session, "sessionId") ??
      readNonEmptyString(session, "session_id") ??
      readNonEmptyString(session, "id")
    );
  }
  return undefined;
}

function extractMuseMetadata(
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

function extractMuseUsage(
  record: Record<string, unknown>,
  eventType: string,
  state: MuseRemoteLineParserState,
  updatedAtIso: string,
): {
  readonly tokenUsage?: OrchestrationV2ProviderTurnTokenUsage | undefined;
  readonly contextUsage?: ThreadTokenUsageSnapshot | undefined;
} {
  const isContextUsageEvent =
    eventType === "session/contextusage" ||
    eventType === "session.context_usage" ||
    eventType === "session.contextusage" ||
    eventType === "context_usage" ||
    eventType === "contextusage";
  const contextRecord = isContextUsageEvent
    ? record
    : isPlainRecord(record["contextUsage"])
      ? record["contextUsage"]
      : isPlainRecord(record["context_usage"])
        ? record["context_usage"]
        : undefined;
  const item = isPlainRecord(record["item"]) ? record["item"] : undefined;
  const usageRecord = isPlainRecord(record["usage"])
    ? record["usage"]
    : isPlainRecord(record["token_usage"])
      ? record["token_usage"]
      : isPlainRecord(record["tokenUsage"])
        ? record["tokenUsage"]
        : isPlainRecord(item?.["usage"])
          ? item["usage"]
          : undefined;

  if (contextRecord !== undefined) {
    const used =
      readNonNegativeInt(contextRecord, "usedTokens") ??
      readNonNegativeInt(contextRecord, "used_tokens") ??
      readNonNegativeInt(contextRecord, "tokens");
    const windowTokens =
      readNonNegativeInt(contextRecord, "windowTokens") ??
      readNonNegativeInt(contextRecord, "window_tokens") ??
      readNonNegativeInt(contextRecord, "contextWindow") ??
      readNonNegativeInt(contextRecord, "context_window") ??
      readNonNegativeInt(contextRecord, "maxTokens") ??
      readNonNegativeInt(contextRecord, "max_tokens");
    if (used !== undefined) state.contextUsedTokens = used;
    if (windowTokens !== undefined && windowTokens > 0) state.contextWindow = windowTokens;
  }

  if (usageRecord === undefined && contextRecord === undefined) {
    return {};
  }

  const inputTokens = usageRecord
    ? (readNonNegativeInt(usageRecord, "inputTokens") ??
      readNonNegativeInt(usageRecord, "input_tokens") ??
      readNonNegativeInt(record, "promptTokens") ??
      readNonNegativeInt(record, "prompt_tokens"))
    : undefined;
  const outputTokens = usageRecord
    ? (readNonNegativeInt(usageRecord, "outputTokens") ??
      readNonNegativeInt(usageRecord, "output_tokens"))
    : undefined;
  const cachedInputTokens = usageRecord
    ? (readNonNegativeInt(usageRecord, "cacheReadTokens") ??
      readNonNegativeInt(usageRecord, "cache_read_tokens") ??
      readNonNegativeInt(usageRecord, "cachedTokens") ??
      readNonNegativeInt(usageRecord, "cached_tokens") ??
      readNonNegativeInt(usageRecord, "cachedInputTokens") ??
      readNonNegativeInt(usageRecord, "cached_input_tokens"))
    : undefined;
  const reasoningOutputTokens = usageRecord
    ? (readNonNegativeInt(usageRecord, "reasoningTokens") ??
      readNonNegativeInt(usageRecord, "reasoning_tokens") ??
      readNonNegativeInt(usageRecord, "reasoningOutputTokens") ??
      readNonNegativeInt(usageRecord, "reasoning_output_tokens"))
    : undefined;
  const explicitTotal = usageRecord
    ? (readNonNegativeInt(usageRecord, "totalTokens") ??
      readNonNegativeInt(usageRecord, "total_tokens") ??
      readNonNegativeInt(usageRecord, "usedTokens") ??
      readNonNegativeInt(usageRecord, "used_tokens"))
    : undefined;
  const usageWindow = usageRecord
    ? (readNonNegativeInt(usageRecord, "windowTokens") ??
      readNonNegativeInt(usageRecord, "window_tokens") ??
      readNonNegativeInt(usageRecord, "contextWindow") ??
      readNonNegativeInt(usageRecord, "maxTokens"))
    : undefined;
  if (usageWindow !== undefined && usageWindow > 0) {
    state.contextWindow = usageWindow;
  }

  const computedTotal =
    inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined;
  const usedTokens =
    (contextRecord !== undefined ? state.contextUsedTokens : undefined) ??
    explicitTotal ??
    state.contextUsedTokens ??
    computedTotal;
  if (usedTokens === undefined || (usedTokens === 0 && contextRecord === undefined)) return {};

  const maxTokens =
    state.contextWindow !== undefined && state.contextWindow > 0 ? state.contextWindow : undefined;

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
  };
  return { tokenUsage, contextUsage };
}

function parseMuseJsonRecord(
  record: Record<string, unknown>,
  state: MuseRemoteLineParserState,
  updatedAtIso: string,
  treatErrorFieldAsFailure: boolean,
): RemoteSshLineParseResult | null {
  const directSessionId = extractMuseSessionId(record);
  if (directSessionId !== undefined) {
    state.nativeSessionId = directSessionId;
  }
  const nativeMetadata = extractMuseMetadata(record);
  const nativeSessionId =
    directSessionId ?? (nativeMetadata !== undefined ? state.nativeSessionId : undefined);

  const type = (
    readNonEmptyString(record, "type") ??
    readNonEmptyString(record, "event") ??
    readNonEmptyString(record, "method") ??
    ""
  ).toLowerCase();

  const { tokenUsage, contextUsage } = extractMuseUsage(record, type, state, updatedAtIso);

  let assistantDelta: string | undefined;
  let assistantText: string | undefined;
  let reasoningDelta: string | undefined;
  let reasoningText: string | undefined;
  let turnItem: RemoteSshLineParseResult["turnItem"];
  let failure: RemoteSshLineParseResult["failure"];

  if (isPlainRecord(record["item"])) {
    const item = record["item"];
    const itemId =
      readNonEmptyString(item, "itemId") ??
      readNonEmptyString(item, "item_id") ??
      readNonEmptyString(item, "id");
    if (isAssistantItem(item)) {
      if (itemId !== undefined) state.itemRoles.set(itemId, "assistant");
      const text = readNonEmptyString(item, "text") ?? extractContentText(item["content"]);
      if (text !== undefined) {
        assistantText = text;
      }
    } else if (isReasoningItem(item)) {
      if (itemId !== undefined) state.itemRoles.set(itemId, "reasoning");
      const summary = readStringArray(item, "summary")?.join("\n").trim();
      const text =
        readNonEmptyString(item, "text") ??
        (summary && summary.length > 0 ? summary : undefined) ??
        extractContentText(item["content"]);
      if (text !== undefined) {
        reasoningText = text;
      }
    } else if (isMuseToolItem(item)) {
      turnItem = buildMuseToolTurnItem(item, type, state);
    }
  }

  if (isPlainRecord(record["message"])) {
    const message = record["message"];
    const role = readNonEmptyString(message, "role")?.toLowerCase();
    if (role === undefined || role === "assistant") {
      const text = readNonEmptyString(message, "text") ?? extractContentText(message["content"]);
      if (text !== undefined) {
        assistantText = text;
      }
    }
  }

  if (type.includes("delta")) {
    const delta = readRawString(record, "delta") ?? readRawString(record, "text");
    if (delta !== undefined && delta.length > 0) {
      const field = readNonEmptyString(record, "field")?.toLowerCase();
      const deltaItemId =
        readNonEmptyString(record, "itemId") ?? readNonEmptyString(record, "item_id");
      const itemRole = deltaItemId !== undefined ? state.itemRoles.get(deltaItemId) : undefined;
      if (
        type.includes("reason") ||
        type.includes("think") ||
        field === "reasoning" ||
        field === "thinking" ||
        field?.startsWith("summary.") ||
        itemRole === "reasoning"
      ) {
        reasoningDelta = delta;
      } else if (field !== "output" && field !== "visibleoutput" && itemRole !== "tool") {
        assistantDelta = delta;
      }
    }
  } else {
    const directReply =
      readNonEmptyString(record, "final_output") ??
      readNonEmptyString(record, "finalOutput") ??
      readNonEmptyString(record, "reply") ??
      readNonEmptyString(record, "result") ??
      readNonEmptyString(record, "output");
    if (directReply !== undefined && !type.includes("error") && !type.includes("fail")) {
      assistantText = directReply;
    } else if (
      (type.includes("reason") || type.includes("think")) &&
      !type.includes("error") &&
      !type.includes("fail")
    ) {
      const text = readNonEmptyString(record, "text") ?? extractContentText(record["content"]);
      if (text !== undefined) {
        reasoningText = text;
      }
    } else if (
      (type.includes("assistant") ||
        type.includes("message") ||
        type.includes("result") ||
        type.includes("final") ||
        type.includes("completed") ||
        readNonEmptyString(record, "role")?.toLowerCase() === "assistant") &&
      !type.includes("error") &&
      !type.includes("fail")
    ) {
      const text = readNonEmptyString(record, "text") ?? extractContentText(record["content"]);
      if (text !== undefined) {
        assistantText = text;
      }
    }
  }

  const terminal = readNonEmptyString(record, "terminal")?.toLowerCase();
  const isErrorEvent =
    type === "error" ||
    type.endsWith(".failed") ||
    type.endsWith("/failed") ||
    type.endsWith(".error") ||
    type.endsWith("/error") ||
    terminal === "failed" ||
    (treatErrorFieldAsFailure && record["error"] !== undefined);
  if (isErrorEvent) {
    const err = record["error"];
    if (Predicate.isString(err) && err.trim().length > 0) {
      failure = classifyRemoteSshFailure("Muse Code", redactUrlCredentials(err.trim()));
    } else if (isPlainRecord(err)) {
      const errKind = readNonEmptyString(err, "kind");
      const msg = readNonEmptyString(err, "message");
      if (errKind === "authRequired") {
        failure = makeProviderFailure({
          class: "permission_error",
          message: "Muse Code is not signed in on the remote host. Run `muse login` there.",
          retryable: false,
        });
      } else if (errKind === "usageLimit" || err["quota"] !== undefined) {
        failure = makeProviderFailure({
          class: "usage_limit",
          message: redactUrlCredentials(msg ?? "Muse Code usage limit reached."),
          retryable: false,
        });
      } else if (msg !== undefined) {
        failure = classifyRemoteSshFailure("Muse Code", redactUrlCredentials(msg));
      }
    } else {
      const msg = readNonEmptyString(record, "message") ?? readNonEmptyString(record, "reason");
      if (msg !== undefined) {
        failure = classifyRemoteSshFailure("Muse Code", redactUrlCredentials(msg));
      }
    }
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

export function parseMuseRemoteLine(
  line: string,
  options?: {
    readonly state?: MuseRemoteLineParserState | undefined;
    readonly updatedAtIso?: string | undefined;
  },
): RemoteSshLineParseResult | null {
  const record = tryParseJsonRecord(line);
  if (record === undefined) return null;
  const state = options?.state ?? createMuseRemoteLineParserState();
  const updatedAtIso =
    options?.updatedAtIso ??
    readNonEmptyString(record, "timestamp") ??
    DateTime.formatIso(DateTime.nowUnsafe());
  return parseMuseJsonRecord(record, state, updatedAtIso, true);
}

function parseMuseJsonRecords(
  records: ReadonlyArray<Record<string, unknown>>,
  exitCode: number,
  updatedAtIso?: string,
): RemoteSshTurnOutcome {
  const state = createMuseRemoteLineParserState();
  let nativeSessionId: string | undefined;
  let nativeMetadata: CloudNativeThreadMetadataUpdate | undefined;
  let lastReply: string | undefined;
  let streamedDelta = "";
  let tokenUsage: OrchestrationV2ProviderTurnTokenUsage | undefined;
  let contextUsage: ThreadTokenUsageSnapshot | undefined;
  let failure: RemoteSshTurnOutcome["failure"];

  for (const record of records) {
    const timestamp =
      updatedAtIso ??
      readNonEmptyString(record, "timestamp") ??
      DateTime.formatIso(DateTime.nowUnsafe());
    const parsed = parseMuseJsonRecord(record, state, timestamp, exitCode !== 0);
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
      lastReply = parsed.assistantText;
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

  const replyText = lastReply ?? (streamedDelta.trim() || undefined);
  if (failure !== undefined && replyText === undefined) {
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
    ...(replyText !== undefined ? { replyText } : {}),
    ...(tokenUsage !== undefined ? { tokenUsage } : {}),
    ...(contextUsage !== undefined ? { contextUsage } : {}),
  };
}

export function parseMuseRemoteOutput(input: {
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
        `Muse Code remote SSH command exited with code ${input.exitCode}.`;
      return {
        ...(outcome.nativeSessionId !== undefined
          ? { nativeSessionId: outcome.nativeSessionId }
          : {}),
        ...(outcome.nativeMetadata !== undefined ? { nativeMetadata: outcome.nativeMetadata } : {}),
        ...(outcome.tokenUsage !== undefined ? { tokenUsage: outcome.tokenUsage } : {}),
        ...(outcome.contextUsage !== undefined ? { contextUsage: outcome.contextUsage } : {}),
        failure: classifyRemoteSshFailure("Muse Code", detail),
      };
    }
    return outcome;
  };

  if (cleanedStdout.length === 0) {
    return finalize({});
  }

  const singleRecord = tryParseJsonRecord(cleanedStdout);
  if (singleRecord !== undefined) {
    return finalize(parseMuseJsonRecords([singleRecord], input.exitCode, input.updatedAtIso));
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
    return finalize(parseMuseJsonRecords(parsedRecords, input.exitCode, input.updatedAtIso));
  }

  if (input.exitCode === 0) {
    return { replyText: cleanedStdout };
  }
  return finalize({});
}

export function makeMuseCloudAdapterV2(options: {
  readonly instanceId: ProviderInstanceId;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const parserStateByTurn = new WeakMap<CloudTurnContext, MuseRemoteLineParserState>();
  const getParserState = (ctx: CloudTurnContext): MuseRemoteLineParserState => {
    const existing = parserStateByTurn.get(ctx);
    if (existing !== undefined) return existing;
    const created = createMuseRemoteLineParserState(
      ctx.providerThread().nativeThreadRef?.nativeId ?? null,
    );
    parserStateByTurn.set(ctx, created);
    return created;
  };

  return makeUniversalRemoteCloudAdapterV2({
    instanceId: options.instanceId,
    driver: MUSE_DRIVER_KIND,
    displayName: "Muse Code",
    remoteBinary: "muse",
    environment: options.environment,
    capabilities: MUSE_CLOUD_ADAPTER_CAPABILITIES,
    buildInvocation: ({ ctx, prompt, model, nativeSessionId }) => {
      const reasoningEffort = getModelSelectionStringOptionValue(
        ctx.turnInput.modelSelection,
        "reasoningEffort",
      );
      return {
        remoteArgs: buildMuseRemoteArgs({
          prompt,
          model,
          reasoningEffort,
          runtimeMode: ctx.turnInput.runtimePolicy.runtimeMode,
          nativeSessionId,
        }),
      };
    },
    parseLine: ({ line, ctx }) => parseMuseRemoteLine(line, { state: getParserState(ctx) }),
    parseResult: ({ stdout, stderr, exitCode }) =>
      parseMuseRemoteOutput({ stdout, stderr, exitCode }),
  });
}

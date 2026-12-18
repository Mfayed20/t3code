import {
  ProviderDriverKind,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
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
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

import { PI_T3_MCP_EXTENSION_SOURCE } from "./mcpExtensionSource.ts";
import { isPiThinkingLevel } from "./modelCapabilities.ts";

const PI_DRIVER_KIND = ProviderDriverKind.make("pi");
const PI_REMOTE_MCP_EXTENSION_BASE64 = Buffer.from(PI_T3_MCP_EXTENSION_SOURCE, "utf8").toString(
  "base64",
);

/**
 * Stages the secret-free T3 MCP extension once under `${XDG_CACHE_HOME:-$HOME/.cache}/t3code/`
 * using an atomic `mktemp` + `mv`, exporting `T3_PI_EXT` for `--extension "$T3_PI_EXT"`.
 * Gracefully leaves `T3_PI_EXT` empty if staging fails so the remote turn still runs.
 */
export const buildPiRemoteMcpExtensionPreamble = Effect.fn("PiCloudAdapterV2.mcpExtensionPreamble")(
  function* () {
    const digestOption = yield* Effect.serviceOption(Digest.Digest);
    const digest = Option.isSome(digestOption)
      ? digestOption.value
      : yield* Digest.Digest.pipe(Effect.provide(Digest.layerWebCrypto));
    const hash = (yield* digest
      .digestHex(Digest.sha256, new TextEncoder().encode(PI_T3_MCP_EXTENSION_SOURCE))
      .pipe(Effect.orDie)).slice(0, 16);
    const filename = `pi-t3-mcp-${hash}.ts`;
    return [
      `T3_PI_EXT=""`,
      `T3_PI_CACHE_DIR="\${XDG_CACHE_HOME:-$HOME/.cache}/t3code"`,
      `T3_PI_TARGET="$T3_PI_CACHE_DIR/${filename}"`,
      `if [ -f "$T3_PI_TARGET" ]; then T3_PI_EXT="$T3_PI_TARGET"; elif mkdir -p "$T3_PI_CACHE_DIR" 2>/dev/null; then T3_PI_TMP=$(mktemp "$T3_PI_CACHE_DIR/pi-t3-mcp-${hash}.XXXXXX" 2>/dev/null || true); if [ -n "$T3_PI_TMP" ]; then if printf '%s' '${PI_REMOTE_MCP_EXTENSION_BASE64}' | (base64 -d 2>/dev/null || base64 -D 2>/dev/null) > "$T3_PI_TMP" && mv -f "$T3_PI_TMP" "$T3_PI_TARGET" 2>/dev/null; then T3_PI_EXT="$T3_PI_TARGET"; else rm -f "$T3_PI_TMP" 2>/dev/null || true; fi; fi; fi`,
    ].join("; ");
  },
);

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

export const PI_CLOUD_CAPABILITIES = {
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

export const PI_CLOUD_ADAPTER_CAPABILITIES = makeCloudCapabilities({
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
    supportsMcpTools: true,
  },
});

export interface BuildPiRemoteArgsInput {
  readonly prompt: string;
  readonly model: string;
  readonly thinking?: string | undefined;
  readonly nativeSessionId: string | null;
}

export function buildPiRemoteArgs(input: BuildPiRemoteArgsInput): ReadonlyArray<string> {
  const args: Array<string> = ["-p", "--mode", "json"];
  const trimmedModel = input.model.trim();
  if (trimmedModel.length > 0 && trimmedModel !== "default") {
    args.push("--model", trimmedModel);
  }
  if (input.thinking !== undefined && isPiThinkingLevel(input.thinking)) {
    args.push("--thinking", input.thinking);
  }
  const trimmedSessionId = input.nativeSessionId?.trim();
  if (trimmedSessionId) {
    args.push("--session", trimmedSessionId);
  }
  args.push("--", input.prompt);
  return args;
}

export interface PiRemoteLineParserState {
  nativeSessionId?: string | undefined;
  contextWindow?: number | undefined;
  readonly toolArgs: Map<string, unknown>;
}

export function createPiRemoteLineParserState(
  initialNativeSessionId?: string | null,
): PiRemoteLineParserState {
  return {
    nativeSessionId: initialNativeSessionId ?? undefined,
    toolArgs: new Map(),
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

function extractMessageText(content: unknown): string | undefined {
  if (Predicate.isString(content)) {
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const parts: Array<string> = [];
  for (const block of content) {
    if (!isPlainRecord(block)) continue;
    const text = readNonEmptyString(block, "text");
    if (text !== undefined && (block["type"] === undefined || block["type"] === "text")) {
      parts.push(text);
    }
  }
  const joined = parts.join("\n").trim();
  return joined.length > 0 ? joined : undefined;
}

function extractThinkingText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: Array<string> = [];
  for (const block of content) {
    if (!isPlainRecord(block)) continue;
    if (block["type"] !== "thinking" && block["type"] !== "reasoning") continue;
    const text = readNonEmptyString(block, "thinking") ?? readNonEmptyString(block, "text");
    if (text !== undefined) {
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

function extractPiSessionId(record: Record<string, unknown>): string | undefined {
  const sessionFromSelf =
    readNonEmptyString(record, "sessionId") ??
    readNonEmptyString(record, "session_id") ??
    readNonEmptyString(record, "sessionFile");
  if (sessionFromSelf !== undefined) return sessionFromSelf;
  if (record["type"] === "session") {
    return readNonEmptyString(record, "id") ?? readNonEmptyString(record, "file");
  }
  const nested = record["session"];
  if (isPlainRecord(nested)) {
    return (
      readNonEmptyString(nested, "sessionId") ??
      readNonEmptyString(nested, "session_id") ??
      readNonEmptyString(nested, "id")
    );
  }
  return undefined;
}

function extractPiMetadata(
  record: Record<string, unknown>,
): CloudNativeThreadMetadataUpdate | undefined {
  const nested = isPlainRecord(record["session"]) ? record["session"] : undefined;
  const rawUrl =
    readNonEmptyString(record, "sessionUrl") ??
    readNonEmptyString(record, "session_url") ??
    readNonEmptyString(record, "url") ??
    (nested
      ? (readNonEmptyString(nested, "sessionUrl") ??
        readNonEmptyString(nested, "session_url") ??
        readNonEmptyString(nested, "url"))
      : undefined);
  const branch =
    readNonEmptyString(record, "branch") ??
    readNonEmptyString(record, "gitBranch") ??
    readNonEmptyString(record, "git_branch") ??
    (nested
      ? (readNonEmptyString(nested, "branch") ?? readNonEmptyString(nested, "gitBranch"))
      : undefined);
  const rawPrUrl =
    readNonEmptyString(record, "prUrl") ??
    readNonEmptyString(record, "pr_url") ??
    readNonEmptyString(record, "pullRequestUrl") ??
    (nested
      ? (readNonEmptyString(nested, "prUrl") ?? readNonEmptyString(nested, "pr_url"))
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

function extractPiUsage(
  record: Record<string, unknown>,
  state: PiRemoteLineParserState,
  updatedAtIso: string,
): {
  readonly tokenUsage?: OrchestrationV2ProviderTurnTokenUsage | undefined;
  readonly contextUsage?: ThreadTokenUsageSnapshot | undefined;
} {
  const model = isPlainRecord(record["model"]) ? record["model"] : undefined;
  const message = isPlainRecord(record["message"]) ? record["message"] : undefined;
  const stats = isPlainRecord(record["stats"]) ? record["stats"] : undefined;
  const contextUsageRecord = isPlainRecord(record["contextUsage"])
    ? record["contextUsage"]
    : isPlainRecord(stats?.["contextUsage"])
      ? stats["contextUsage"]
      : undefined;
  const usageRecord = isPlainRecord(record["usage"])
    ? record["usage"]
    : isPlainRecord(message?.["usage"])
      ? message["usage"]
      : undefined;

  const discoveredWindow =
    (contextUsageRecord
      ? (readNonNegativeInt(contextUsageRecord, "contextWindow") ??
        readNonNegativeInt(contextUsageRecord, "maxTokens") ??
        readNonNegativeInt(contextUsageRecord, "windowTokens"))
      : undefined) ??
    (usageRecord
      ? (readNonNegativeInt(usageRecord, "contextWindow") ??
        readNonNegativeInt(usageRecord, "maxTokens"))
      : undefined) ??
    (model ? readNonNegativeInt(model, "contextWindow") : undefined) ??
    readNonNegativeInt(record, "contextWindow");
  if (discoveredWindow !== undefined && discoveredWindow > 0) {
    state.contextWindow = discoveredWindow;
  }

  const maxTokens =
    state.contextWindow !== undefined && state.contextWindow > 0 ? state.contextWindow : undefined;

  if (usageRecord === undefined && contextUsageRecord === undefined) {
    return {};
  }

  let inputTokens: number | undefined;
  let cachedInputTokens: number | undefined;
  let outputTokens: number | undefined;
  let reasoningOutputTokens: number | undefined;
  let totalTokens: number | undefined;
  let cost: ThreadTokenUsageSnapshot["cost"];

  if (usageRecord !== undefined) {
    const uncachedInput = readNonNegativeInt(usageRecord, "input");
    const explicitInput =
      readNonNegativeInt(usageRecord, "inputTokens") ??
      readNonNegativeInt(usageRecord, "input_tokens");
    cachedInputTokens =
      readNonNegativeInt(usageRecord, "cacheRead") ??
      readNonNegativeInt(usageRecord, "cachedInputTokens") ??
      readNonNegativeInt(usageRecord, "cache_read_tokens");
    const cacheWrite =
      readNonNegativeInt(usageRecord, "cacheWrite") ??
      readNonNegativeInt(usageRecord, "cacheCreationTokens") ??
      readNonNegativeInt(usageRecord, "cache_write_tokens");
    inputTokens =
      explicitInput ??
      (uncachedInput !== undefined
        ? uncachedInput + (cachedInputTokens ?? 0) + (cacheWrite ?? 0)
        : undefined);
    outputTokens =
      readNonNegativeInt(usageRecord, "output") ??
      readNonNegativeInt(usageRecord, "outputTokens") ??
      readNonNegativeInt(usageRecord, "output_tokens");
    reasoningOutputTokens =
      readNonNegativeInt(usageRecord, "reasoningOutputTokens") ??
      readNonNegativeInt(usageRecord, "reasoningTokens") ??
      readNonNegativeInt(usageRecord, "reasoning_tokens");
    totalTokens =
      readNonNegativeInt(usageRecord, "totalTokens") ??
      readNonNegativeInt(usageRecord, "total_tokens") ??
      readNonNegativeInt(usageRecord, "usedTokens");

    const rawCost = usageRecord["cost"];
    if (isPlainRecord(rawCost)) {
      const amount = readFiniteNumber(rawCost, "total") ?? readFiniteNumber(rawCost, "amount");
      const currency = readNonEmptyString(rawCost, "currency") ?? "USD";
      if (amount !== undefined && amount >= 0) {
        cost = { amount, currency };
      }
    }
  }

  const contextTokens = contextUsageRecord
    ? (readNonNegativeInt(contextUsageRecord, "tokens") ??
      readNonNegativeInt(contextUsageRecord, "usedTokens") ??
      readNonNegativeInt(contextUsageRecord, "used_tokens"))
    : undefined;

  const computedTotal =
    inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined;
  const usedTokens = contextTokens ?? totalTokens ?? computedTotal;
  if (usedTokens === undefined || (usedTokens === 0 && contextTokens === undefined)) return {};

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

function buildPiToolTurnItem(
  record: Record<string, unknown>,
  phase: "start" | "update" | "end",
  state: PiRemoteLineParserState,
): RemoteSshLineParseResult["turnItem"] {
  const toolCallId =
    readNonEmptyString(record, "toolCallId") ??
    readNonEmptyString(record, "tool_call_id") ??
    readNonEmptyString(record, "id");
  if (toolCallId === undefined) return undefined;

  const toolName =
    readNonEmptyString(record, "toolName") ??
    readNonEmptyString(record, "tool_name") ??
    readNonEmptyString(record, "name") ??
    "tool";

  if (record["args"] !== undefined) {
    state.toolArgs.set(toolCallId, record["args"]);
  } else if (record["input"] !== undefined && !state.toolArgs.has(toolCallId)) {
    state.toolArgs.set(toolCallId, record["input"]);
  }
  const args = record["args"] ?? record["input"] ?? state.toolArgs.get(toolCallId);
  const completed = phase === "end";
  const isError = record["isError"] === true || record["is_error"] === true;
  const status = completed ? (isError ? ("failed" as const) : ("completed" as const)) : "running";
  const resultRecord = completed ? record["result"] : record["partialResult"];
  const outputText = isPlainRecord(resultRecord)
    ? extractMessageText(resultRecord["content"])
    : extractMessageText(resultRecord);

  if (toolName === "bash" || toolName === "powershell") {
    const argsRecord = isPlainRecord(args) ? args : undefined;
    const command = argsRecord ? (readRawString(argsRecord, "command") ?? "") : "";
    const structured =
      isPlainRecord(resultRecord) && isPlainRecord(resultRecord["structuredContent"])
        ? resultRecord["structuredContent"]
        : undefined;
    const details =
      isPlainRecord(resultRecord) && isPlainRecord(resultRecord["details"])
        ? resultRecord["details"]
        : undefined;
    const exitCode =
      (structured ? readFiniteNumber(structured, "exit_code") : undefined) ??
      (details ? readFiniteNumber(details, "exitCode") : undefined);
    const normalizedExitCode =
      exitCode !== undefined && Number.isInteger(exitCode) ? exitCode : undefined;
    return {
      nativeItemId: toolCallId,
      nodeKind: "tool_call",
      item: (base: CloudBaseTurnItemFields): OrchestrationV2TurnItem => ({
        ...base,
        status,
        title: toolName,
        completedAt: completed ? base.updatedAt : null,
        type: "command_execution",
        input: command,
        ...commandDescription(argsRecord),
        ...(outputText !== undefined ? { output: outputText } : {}),
        ...(normalizedExitCode !== undefined ? { exitCode: normalizedExitCode } : {}),
      }),
    };
  }

  if (toolName === "edit" || toolName === "write") {
    const argsRecord = isPlainRecord(args) ? args : undefined;
    const rawPath = argsRecord
      ? (readNonEmptyString(argsRecord, "path") ?? readNonEmptyString(argsRecord, "file_path"))
      : undefined;
    const fileName = rawPath?.replace(/^@/u, "").trim();
    if (fileName) {
      const details =
        isPlainRecord(resultRecord) && isPlainRecord(resultRecord["details"])
          ? resultRecord["details"]
          : undefined;
      const patch = details ? readNonEmptyString(details, "patch") : undefined;
      const diffStr = patch ?? (isError && outputText !== undefined ? outputText : undefined);
      const newStr =
        toolName === "write" && argsRecord ? readRawString(argsRecord, "content") : undefined;
      return {
        nativeItemId: toolCallId,
        nodeKind: "tool_call",
        item: (base: CloudBaseTurnItemFields): OrchestrationV2TurnItem => ({
          ...base,
          status,
          title: toolName,
          completedAt: completed ? base.updatedAt : null,
          type: "file_change",
          fileName,
          ...(toolName === "edit" ? { operation: "edit" as const } : {}),
          ...(diffStr !== undefined ? { diffStr } : {}),
          ...(newStr !== undefined ? { newStr } : {}),
        }),
      };
    }
  }

  const output = outputText ?? (resultRecord !== undefined ? resultRecord : undefined);
  return {
    nativeItemId: toolCallId,
    nodeKind: "tool_call",
    item: (base: CloudBaseTurnItemFields): OrchestrationV2TurnItem => ({
      ...base,
      status,
      title: toolName,
      completedAt: completed ? base.updatedAt : null,
      type: "dynamic_tool",
      toolName,
      input: args ?? {},
      ...(output !== undefined ? { output } : {}),
    }),
  };
}

function parsePiJsonRecord(
  record: Record<string, unknown>,
  state: PiRemoteLineParserState,
  updatedAtIso: string,
  treatErrorFieldAsFailure: boolean,
): RemoteSshLineParseResult | null {
  const directSessionId = extractPiSessionId(record);
  if (directSessionId !== undefined) {
    state.nativeSessionId = directSessionId;
  }
  const nativeMetadata = extractPiMetadata(record);
  const nativeSessionId =
    directSessionId ?? (nativeMetadata !== undefined ? state.nativeSessionId : undefined);
  const { tokenUsage, contextUsage } = extractPiUsage(record, state, updatedAtIso);

  const type = readNonEmptyString(record, "type");
  let assistantDelta: string | undefined;
  let assistantText: string | undefined;
  let reasoningDelta: string | undefined;
  let reasoningText: string | undefined;
  let turnItem: RemoteSshLineParseResult["turnItem"];
  let failure: RemoteSshLineParseResult["failure"];

  if (type === "message_end" && isPlainRecord(record["message"])) {
    const message = record["message"];
    if (readNonEmptyString(message, "role") === "assistant") {
      if (readNonEmptyString(message, "stopReason") === "error") {
        const rawError = readNonEmptyString(message, "errorMessage");
        const httpStatus = rawError?.match(/^([45]\d\d)\b/u)?.[1];
        const detail =
          httpStatus !== undefined
            ? `Pi remote model provider returned HTTP ${httpStatus}.`
            : "Pi remote model provider reported an error.";
        failure = makeProviderFailure({
          class: "provider_error",
          message: detail,
          retryable: false,
        });
      } else {
        assistantText = extractMessageText(message["content"]);
        reasoningText = extractThinkingText(message["content"]);
      }
    }
  } else if (type === "message_update" && isPlainRecord(record["assistantMessageEvent"])) {
    const event = record["assistantMessageEvent"];
    const eventType = readNonEmptyString(event, "type");
    if (eventType === "text_delta") {
      const delta = readRawString(event, "delta");
      if (delta !== undefined && delta.length > 0) {
        assistantDelta = delta;
      }
    } else if (eventType === "text_end") {
      const content = readNonEmptyString(event, "content");
      if (content !== undefined) {
        assistantText = content;
      }
    } else if (eventType === "thinking_delta") {
      const delta = readRawString(event, "delta");
      if (delta !== undefined && delta.length > 0) {
        reasoningDelta = delta;
      }
    } else if (eventType === "thinking_end") {
      const thinking =
        readNonEmptyString(event, "thinking") ?? readNonEmptyString(event, "content");
      if (thinking !== undefined) {
        reasoningText = thinking;
      }
    }
  } else if (
    type === "tool_execution_start" ||
    type === "tool_execution_update" ||
    type === "tool_execution_end"
  ) {
    const phase =
      type === "tool_execution_start"
        ? "start"
        : type === "tool_execution_update"
          ? "update"
          : "end";
    turnItem = buildPiToolTurnItem(record, phase, state);
  } else {
    const directReply =
      readNonEmptyString(record, "reply") ??
      readNonEmptyString(record, "final_output") ??
      readNonEmptyString(record, "result") ??
      readNonEmptyString(record, "output") ??
      readNonEmptyString(record, "text");
    if (directReply !== undefined && type !== "error") {
      assistantText = directReply;
    }

    if (type === "error" || (treatErrorFieldAsFailure && record["error"] !== undefined)) {
      const rawError = record["error"];
      let errorDetail: string | undefined;
      if (Predicate.isString(rawError) && rawError.trim().length > 0) {
        errorDetail = redactUrlCredentials(rawError.trim());
      } else if (isPlainRecord(rawError)) {
        const msg = readNonEmptyString(rawError, "message");
        if (msg !== undefined) errorDetail = redactUrlCredentials(msg);
      } else {
        const msg = readNonEmptyString(record, "message");
        if (msg !== undefined) errorDetail = redactUrlCredentials(msg);
      }
      if (errorDetail !== undefined) {
        failure = makeProviderFailure({
          class: "provider_error",
          message: errorDetail,
          retryable: false,
        });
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

export function parsePiRemoteLine(
  line: string,
  options?: {
    readonly state?: PiRemoteLineParserState | undefined;
    readonly updatedAtIso?: string | undefined;
  },
): RemoteSshLineParseResult | null {
  const record = tryParseJsonRecord(line);
  if (record === undefined) return null;
  const state = options?.state ?? createPiRemoteLineParserState();
  const updatedAtIso =
    options?.updatedAtIso ??
    readNonEmptyString(record, "timestamp") ??
    DateTime.formatIso(DateTime.nowUnsafe());
  return parsePiJsonRecord(record, state, updatedAtIso, true);
}

function parsePiJsonRecords(
  records: ReadonlyArray<Record<string, unknown>>,
  exitCode: number,
  updatedAtIso?: string,
): RemoteSshTurnOutcome {
  const state = createPiRemoteLineParserState();
  let nativeSessionId: string | undefined;
  let nativeMetadata: CloudNativeThreadMetadataUpdate | undefined;
  let lastReply: string | undefined;
  let streamedText = "";
  let tokenUsage: OrchestrationV2ProviderTurnTokenUsage | undefined;
  let contextUsage: ThreadTokenUsageSnapshot | undefined;
  let failure: RemoteSshTurnOutcome["failure"];

  for (const record of records) {
    const timestamp =
      updatedAtIso ??
      readNonEmptyString(record, "timestamp") ??
      DateTime.formatIso(DateTime.nowUnsafe());
    const parsed = parsePiJsonRecord(record, state, timestamp, exitCode !== 0);
    if (parsed === null) continue;
    if (parsed.nativeSessionId !== undefined) {
      nativeSessionId = parsed.nativeSessionId;
    }
    if (parsed.nativeMetadata !== undefined) {
      nativeMetadata = mergeMetadata(nativeMetadata, parsed.nativeMetadata);
    }
    if (parsed.assistantDelta !== undefined) {
      streamedText += parsed.assistantDelta;
    }
    if (parsed.assistantText !== undefined) {
      lastReply = parsed.assistantText;
      failure = undefined;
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

  const replyText = lastReply ?? (streamedText.trim() || undefined);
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

export function parsePiRemoteOutput(input: {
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
        `Pi remote SSH command exited with code ${input.exitCode}.`;
      return {
        ...(outcome.nativeSessionId !== undefined
          ? { nativeSessionId: outcome.nativeSessionId }
          : {}),
        ...(outcome.nativeMetadata !== undefined ? { nativeMetadata: outcome.nativeMetadata } : {}),
        ...(outcome.tokenUsage !== undefined ? { tokenUsage: outcome.tokenUsage } : {}),
        ...(outcome.contextUsage !== undefined ? { contextUsage: outcome.contextUsage } : {}),
        failure: classifyRemoteSshFailure("Pi", detail),
      };
    }
    return outcome;
  };

  if (cleanedStdout.length === 0) {
    return finalize({});
  }

  const singleRecord = tryParseJsonRecord(cleanedStdout);
  if (singleRecord !== undefined) {
    return finalize(parsePiJsonRecords([singleRecord], input.exitCode, input.updatedAtIso));
  }

  const nonEmptyLines = cleanedStdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length > 0 && nonEmptyLines.every((line) => line.startsWith("{"))) {
    const parsedRecords: Array<Record<string, unknown>> = [];
    for (const line of nonEmptyLines) {
      const record = tryParseJsonRecord(line);
      if (record !== undefined) parsedRecords.push(record);
    }
    if (parsedRecords.length === nonEmptyLines.length) {
      return finalize(parsePiJsonRecords(parsedRecords, input.exitCode, input.updatedAtIso));
    }
  }

  if (input.exitCode === 0) {
    return { replyText: cleanedStdout };
  }
  return finalize({});
}

export const makePiCloudAdapterV2 = Effect.fn("PiCloudAdapterV2.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const parserStateByTurn = new WeakMap<CloudTurnContext, PiRemoteLineParserState>();
  const getParserState = (ctx: CloudTurnContext): PiRemoteLineParserState => {
    const existing = parserStateByTurn.get(ctx);
    if (existing !== undefined) return existing;
    const created = createPiRemoteLineParserState(
      ctx.providerThread().nativeThreadRef?.nativeId ?? null,
    );
    parserStateByTurn.set(ctx, created);
    return created;
  };
  const mcpExtensionPreamble = yield* buildPiRemoteMcpExtensionPreamble();

  return yield* makeUniversalRemoteCloudAdapterV2({
    instanceId: options.instanceId,
    driver: PI_DRIVER_KIND,
    displayName: "Pi",
    remoteBinary: "pi",
    environment: options.environment,
    capabilities: PI_CLOUD_ADAPTER_CAPABILITIES,
    enableMcpReverseTunnel: true,
    remoteMcpPreamble: () => mcpExtensionPreamble,
    remoteMcpExtraArgsFromEnv: [{ flag: "--extension", envVar: "T3_PI_EXT" }],
    buildInvocation: ({ ctx, prompt, model, nativeSessionId }) => {
      const thinking = getModelSelectionStringOptionValue(ctx.turnInput.modelSelection, "thinking");
      return {
        remoteArgs: buildPiRemoteArgs({
          prompt,
          model,
          thinking,
          nativeSessionId,
        }),
      };
    },
    parseLine: ({ line, ctx }) => parsePiRemoteLine(line, { state: getParserState(ctx) }),
    parseResult: ({ stdout, stderr, exitCode }) =>
      parsePiRemoteOutput({ stdout, stderr, exitCode }),
  });
});

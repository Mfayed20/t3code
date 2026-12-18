import {
  ProviderDriverKind,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurnTokenUsage,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { stripTerminalEscapes } from "@t3tools/provider-core/server/cloud/cli";
import {
  classifyRemoteSshFailure,
  makeUniversalRemoteCloudAdapterV2,
  type RemoteSshLineParseResult,
} from "@t3tools/provider-core/server/cloud/remoteRunner";
import {
  makeCloudCapabilities,
  makeCloudSessionAdapterV2,
  type CloudNativeThreadMetadataUpdate,
} from "@t3tools/provider-core/server/cloud/session";
import { streamSseFrames, type SseFrame } from "@t3tools/provider-core/server/cloud/sse";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { redactUrlCredentials } from "@t3tools/shared/cloud";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { AcpRegistrySettings } from "../settings.ts";

const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");
const ACP_HTTP_RPC_TIMEOUT_MS = 30_000;
const ACP_HTTP_PROMPT_TIMEOUT_MS = 180_000;
const ACP_HTTP_CANCEL_TIMEOUT_MS = 10_000;

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const ACP_CLOUD_CAPABILITIES = makeCloudCapabilities({
  sessions: {
    supportsModelSwitchInSession: true,
  },
  threads: {
    canCreateEmptyThread: true,
    exposesNativeThreadId: true,
  },
  turns: {
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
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

// SSH parseLine streams assistant text, reasoning deltas, and tool status items,
// but does not stream incremental tool stdout chunks.
const ACP_SSH_CLOUD_CAPABILITIES = makeCloudCapabilities({
  sessions: {
    supportsModelSwitchInSession: true,
  },
  threads: {
    canCreateEmptyThread: true,
    exposesNativeThreadId: true,
  },
  turns: {
    emitsTurnStarted: false,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function supportsAcpHttpMcp(initBody: unknown): boolean {
  if (!isRecord(initBody)) return false;
  const result = isRecord(initBody["result"]) ? initBody["result"] : initBody;
  const agentCapabilities = isRecord(result["agentCapabilities"])
    ? result["agentCapabilities"]
    : undefined;
  const mcpCapabilities =
    agentCapabilities && isRecord(agentCapabilities["mcpCapabilities"])
      ? agentCapabilities["mcpCapabilities"]
      : undefined;
  return mcpCapabilities?.["http"] === true;
}

function scrubBearerToken(message: string, bearerToken: string | undefined): string {
  if (!bearerToken) return message;
  return message.replaceAll(bearerToken, "[REDACTED]");
}

function readString(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function readRawString(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function readNumber(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function isAcpHttpEndpoint(raw: string | undefined): boolean {
  const trimmed = raw?.trim().toLowerCase() ?? "";
  return trimmed.startsWith("http://") || trimmed.startsWith("https://");
}

interface ResolvedAcpHttpEndpoint {
  readonly endpointUrl: string;
  readonly displayUrl: string;
  readonly authorization?: string;
}

function resolveAcpHttpEndpoint(rawUrl: string): ResolvedAcpHttpEndpoint | null {
  const trimmed = rawUrl.trim();
  const parsed = URL.parse(trimmed);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return null;
  }
  let authorization: string | undefined;
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    const username = safeDecodeUriComponent(parsed.username);
    const password = safeDecodeUriComponent(parsed.password);
    authorization = `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
  }
  parsed.username = "";
  parsed.password = "";
  const endpointUrl = parsed.toString();
  return {
    endpointUrl,
    displayUrl: redactUrlCredentials(endpointUrl),
    ...(authorization === undefined ? {} : { authorization }),
  };
}

function classifyAcpCloudFailure(rawMessage: string): OrchestrationV2ProviderFailure {
  const sanitized = redactUrlCredentials(rawMessage).trim();
  const normalized = sanitized.toLowerCase();
  if (
    normalized.includes("rate limit") ||
    normalized.includes("usage limit") ||
    normalized.includes("quota") ||
    normalized.includes("429")
  ) {
    return makeProviderFailure({
      class: "usage_limit",
      message: sanitized || "Remote ACP endpoint rate limit reached.",
      retryable: true,
    });
  }
  if (
    normalized.includes("unauthorized") ||
    normalized.includes("forbidden") ||
    normalized.includes("authentication") ||
    normalized.includes("401") ||
    normalized.includes("403")
  ) {
    return makeProviderFailure({
      class: "permission_error",
      message: sanitized || "Remote ACP endpoint rejected authentication.",
      retryable: false,
    });
  }
  if (
    normalized.includes("timed out") ||
    normalized.includes("timeout") ||
    normalized.includes("econn") ||
    normalized.includes("enotfound") ||
    normalized.includes("fetch failed") ||
    normalized.includes("network") ||
    normalized.includes("502") ||
    normalized.includes("503") ||
    normalized.includes("504")
  ) {
    return makeProviderFailure({
      class: "transport_error",
      message: sanitized || "Could not reach remote ACP endpoint.",
      retryable: true,
    });
  }
  return makeProviderFailure({
    class: "provider_error",
    message: sanitized || "Remote ACP execution failed.",
    retryable: false,
  });
}

function readContentText(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (isRecord(value)) {
    return readRawString(value, "text", "delta", "content");
  }
  if (Array.isArray(value)) {
    const parts: Array<string> = [];
    for (const item of value) {
      if (isRecord(item) && (item["type"] === "text" || item["type"] === undefined)) {
        const text = readRawString(item, "text", "content");
        if (text) parts.push(text);
      } else if (typeof item === "string" && item.length > 0) {
        parts.push(item);
      }
    }
    return parts.length > 0 ? parts.join("") : undefined;
  }
  return undefined;
}

function readJsonRpcErrorMessage(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const err = payload["error"];
  if (typeof err === "string" && err.trim().length > 0) return err.trim();
  if (isRecord(err)) {
    return readString(err, "message", "detail");
  }
  return undefined;
}

function normalizeToolStatus(raw: string | undefined): "running" | "completed" | "failed" {
  const normalized = (raw ?? "").toLowerCase();
  if (normalized === "completed" || normalized === "finished" || normalized === "success") {
    return "completed";
  }
  if (normalized === "failed" || normalized === "error") {
    return "failed";
  }
  return "running";
}

function extractAcpCloudMetadata(
  payload: Record<string, unknown>,
  fallbackBranch?: string,
): CloudNativeThreadMetadataUpdate {
  const meta = isRecord(payload["_meta"]) ? payload["_meta"] : undefined;
  const rawUrl =
    readString(payload, "sessionUrl", "session_url", "webUrl", "web_url", "url") ??
    (meta ? readString(meta, "sessionUrl", "session_url", "webUrl", "web_url", "url") : undefined);
  const url = rawUrl ? redactUrlCredentials(rawUrl) : undefined;
  const branch =
    readString(payload, "branch", "branchName", "branch_name", "ref") ??
    (meta ? readString(meta, "branch", "branchName", "branch_name", "ref") : undefined) ??
    fallbackBranch;
  const rawPrUrl =
    readString(payload, "prUrl", "pr_url", "pullRequestUrl", "pull_request_url") ??
    (meta ? readString(meta, "prUrl", "pr_url", "pullRequestUrl", "pull_request_url") : undefined);
  const prUrl = rawPrUrl ? redactUrlCredentials(rawPrUrl) : undefined;
  return {
    ...(url ? { url } : {}),
    ...(branch ? { branch } : {}),
    ...(prUrl ? { prUrl } : {}),
  };
}

function hasCloudMetadata(meta: CloudNativeThreadMetadataUpdate): boolean {
  return meta.url !== undefined || meta.branch !== undefined || meta.prUrl !== undefined;
}

function extractAcpUsage(
  payload: Record<string, unknown>,
  updatedAt: string,
):
  | {
      readonly tokenUsage: OrchestrationV2ProviderTurnTokenUsage;
      readonly contextUsage: ThreadTokenUsageSnapshot;
    }
  | undefined {
  const usageRecord =
    (isRecord(payload["usage"]) ? payload["usage"] : undefined) ??
    (isRecord(payload["tokenUsage"]) ? payload["tokenUsage"] : undefined) ??
    (isRecord(payload["tokens"]) ? payload["tokens"] : undefined) ??
    (readString(payload, "sessionUpdate", "type", "kind")?.toLowerCase() === "usage_update"
      ? payload
      : undefined);
  if (usageRecord === undefined) {
    return undefined;
  }

  const inputRaw = readNumber(
    usageRecord,
    "inputTokens",
    "input_tokens",
    "promptTokens",
    "prompt_tokens",
    "input",
  );
  const outputRaw = readNumber(
    usageRecord,
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens",
    "output",
  );
  const cachedRaw = readNumber(
    usageRecord,
    "cachedInputTokens",
    "cached_input_tokens",
    "cacheReadTokens",
    "cache_read_input_tokens",
  );
  const reasoningRaw = readNumber(
    usageRecord,
    "reasoningOutputTokens",
    "reasoning_output_tokens",
    "reasoningTokens",
    "reasoning_tokens",
  );
  const totalRaw = readNumber(
    usageRecord,
    "usedTokens",
    "used_tokens",
    "totalTokens",
    "total_tokens",
    "used",
  );
  const maxRaw = readNumber(
    usageRecord,
    "maxTokens",
    "max_tokens",
    "contextWindow",
    "context_window",
    "size",
  );

  const inputTokens = inputRaw !== undefined ? Math.max(0, Math.round(inputRaw)) : undefined;
  const outputTokens = outputRaw !== undefined ? Math.max(0, Math.round(outputRaw)) : undefined;
  const cachedInputTokens =
    cachedRaw !== undefined ? Math.max(0, Math.round(cachedRaw)) : undefined;
  const reasoningOutputTokens =
    reasoningRaw !== undefined ? Math.max(0, Math.round(reasoningRaw)) : undefined;
  const computedTotal = (inputTokens ?? 0) + (outputTokens ?? 0);
  const usedTokens =
    totalRaw !== undefined ? Math.max(0, Math.round(totalRaw)) : Math.max(0, computedTotal);
  if (usedTokens <= 0) {
    return undefined;
  }
  const maxTokens = maxRaw !== undefined && Math.round(maxRaw) > 0 ? Math.round(maxRaw) : undefined;

  return {
    tokenUsage: {
      usedTokens,
      maxTokens: maxTokens ?? null,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
      updatedAt,
    },
    contextUsage: {
      usedTokens,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    },
  };
}

interface AcpHttpResponse {
  readonly status: number;
  readonly connectionId?: string;
  readonly streamedSse: boolean;
  readonly body: unknown;
}

class AcpHttpError extends Schema.TaggedError<AcpHttpError>()("AcpHttpError", {
  operation: Schema.String,
  stage: Schema.Literals(["request", "sse_stream"]),
  endpointUrl: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const safeUrl = redactUrlCredentials(this.endpointUrl);
    return this.stage === "sse_stream"
      ? `Network stream error while reading ACP endpoint at ${safeUrl} during ${this.operation}.`
      : `Network request failed for ACP endpoint at ${safeUrl} during ${this.operation}.`;
  }
}

function readCaseInsensitiveHeader(
  headers: Readonly<Record<string, string | undefined>>,
  target: string,
): string | undefined {
  const lower = target.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

const makeAcpStreamableHttpCloudAdapterV2 = Effect.fn(
  "AcpRegistryCloudAdapterV2.makeStreamableHttp",
)(function* (input: {
  readonly instanceId: ProviderAdapter.ProviderAdapter["Service"]["instanceId"];
}): Effect.fn.Return<ProviderAdapter.ProviderAdapter["Service"], never, never> {
  const httpClientOption = yield* Effect.serviceOption(HttpClient.HttpClient);
  const http = Option.isSome(httpClientOption)
    ? httpClientOption.value
    : yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
  const activeSessionsRef = yield* Ref.make<
    Map<
      string,
      {
        readonly endpointUrl: string;
        readonly connectionId?: string;
        readonly authorization?: string;
        readonly sessionId: string;
      }
    >
  >(new Map());

  const postJsonRpc = Effect.fn("AcpRegistryCloudAdapterV2.postJsonRpc")(function* (req: {
    readonly operation: string;
    readonly endpointUrl: string;
    readonly connectionId?: string;
    readonly authorization?: string;
    readonly payload: Record<string, unknown>;
    readonly timeoutMs: number;
    readonly onSseFrame?: (frame: SseFrame) => Effect.Effect<void>;
  }): Effect.fn.Return<Option.Option<AcpHttpResponse>, AcpHttpError> {
    const safeEndpointUrl = redactUrlCredentials(req.endpointUrl);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: req.onSseFrame ? "application/json, text/event-stream" : "application/json",
      ...(req.connectionId !== undefined ? { "acp-connection-id": req.connectionId } : {}),
      ...(req.authorization !== undefined ? { authorization: req.authorization } : {}),
    };

    const clientRequest = HttpClientRequest.post(req.endpointUrl).pipe(
      HttpClientRequest.setHeaders(headers),
      HttpClientRequest.setBody(HttpBody.jsonUnsafe(req.payload)),
    );
    return yield* Effect.scoped(
      http.execute(clientRequest).pipe(
        Effect.mapError(
          (cause) =>
            new AcpHttpError({
              operation: req.operation,
              stage: "request",
              endpointUrl: safeEndpointUrl,
              cause,
            }),
        ),
        Effect.flatMap((response) => {
          const contentType = (
            readCaseInsensitiveHeader(response.headers, "content-type") ?? ""
          ).toLowerCase();
          const connectionId = readCaseInsensitiveHeader(response.headers, "acp-connection-id");
          if (
            req.onSseFrame !== undefined &&
            response.status < 400 &&
            contentType.includes("text/event-stream")
          ) {
            return streamSseFrames(response.stream, req.onSseFrame).pipe(
              Effect.mapError(
                (cause) =>
                  new AcpHttpError({
                    operation: req.operation,
                    stage: "sse_stream",
                    endpointUrl: safeEndpointUrl,
                    cause,
                  }),
              ),
              Effect.as<AcpHttpResponse>({
                status: response.status,
                ...(connectionId === undefined ? {} : { connectionId }),
                streamedSse: true,
                body: undefined,
              }),
            );
          }
          return response.text.pipe(
            Effect.map((rawText): AcpHttpResponse => {
              const decoded = decodeJsonUnknown(rawText);
              return {
                status: response.status,
                ...(connectionId === undefined ? {} : { connectionId }),
                streamedSse: false,
                body: Option.isSome(decoded) ? decoded.value : undefined,
              };
            }),
            Effect.orElseSucceed((): AcpHttpResponse => ({
              status: response.status,
              ...(connectionId === undefined ? {} : { connectionId }),
              streamedSse: false,
              body: undefined,
            })),
          );
        }),
        Effect.timeoutOption(Duration.millis(req.timeoutMs)),
      ),
    );
  });

  return yield* makeCloudSessionAdapterV2<never>({
    instanceId: input.instanceId,
    driver: ACP_REGISTRY_DRIVER,
    capabilities: ACP_CLOUD_CAPABILITIES,
    classifyError: (error) =>
      classifyAcpCloudFailure(error instanceof Error ? error.message : String(error)),
    onInterrupt: Effect.fn("AcpRegistryCloudAdapterV2.onInterrupt")(
      function* (_turnInput, providerThread) {
        const active = (yield* Ref.get(activeSessionsRef)).get(providerThread.id);
        if (!active) return;
        yield* postJsonRpc({
          operation: "session/cancel",
          endpointUrl: active.endpointUrl,
          ...(active.connectionId === undefined ? {} : { connectionId: active.connectionId }),
          ...(active.authorization === undefined ? {} : { authorization: active.authorization }),
          payload: {
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: active.sessionId },
          },
          timeoutMs: ACP_HTTP_CANCEL_TIMEOUT_MS,
        }).pipe(Effect.ignore);
      },
    ),
    runTurn: Effect.fn("AcpRegistryCloudAdapterV2.runHttpTurn")(function* (ctx) {
      const rawUrl = ctx.turnInput.runtimePolicy.cloudExecution?.environmentId?.trim() ?? "";
      const endpoint = resolveAcpHttpEndpoint(rawUrl);
      if (!endpoint) {
        yield* ctx.failTurn(
          makeProviderFailure({
            class: "validation_error",
            message: `Invalid ACP HTTP endpoint '${redactUrlCredentials(rawUrl)}'. Expected an http:// or https:// URL.`,
            retryable: false,
          }),
        );
        return;
      }

      const initResult = yield* postJsonRpc({
        operation: "initialize",
        endpointUrl: endpoint.endpointUrl,
        ...(endpoint.authorization === undefined ? {} : { authorization: endpoint.authorization }),
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: "t3-code", version: "1.0.0" },
          },
        },
        timeoutMs: ACP_HTTP_RPC_TIMEOUT_MS,
      }).pipe(Effect.result);

      if (Result.isFailure(initResult)) {
        yield* ctx.failTurn(classifyAcpCloudFailure(initResult.failure.message));
        return;
      }
      if (Option.isNone(initResult.success)) {
        yield* ctx.failTurn(
          classifyAcpCloudFailure(`Timed out initializing ACP endpoint at ${endpoint.displayUrl}.`),
        );
        return;
      }
      const initResponse = initResult.success.value;
      const initRpcError = readJsonRpcErrorMessage(initResponse.body);
      if (initResponse.status >= 400 || initRpcError !== undefined) {
        yield* ctx.failTurn(
          classifyAcpCloudFailure(
            initRpcError ??
              `ACP endpoint at ${endpoint.displayUrl} returned HTTP ${initResponse.status} during initialize.`,
          ),
        );
        return;
      }

      const connectionId = initResponse.connectionId;
      const cwd = ctx.turnInput.runtimePolicy.cwd?.trim() || ".";
      const existingSessionId = ctx.providerThread().nativeThreadRef?.nativeId ?? null;

      const mcpSession = yield* ctx.readMcpSession();
      const mcpUrl = mcpSession?.remoteEndpoint?.trim() || mcpSession?.tailnetEndpoint?.trim();
      const mcpBearerToken =
        mcpUrl && mcpSession
          ? mcpSession.authorizationHeader.replace(/^Bearer\s+/i, "").trim()
          : "";
      const scrub = (message: string) => scrubBearerToken(message, mcpBearerToken);
      const mcpServers =
        supportsAcpHttpMcp(initResponse.body) && mcpUrl && mcpBearerToken
          ? [
              {
                type: "http",
                name: "t3-code",
                url: mcpUrl,
                headers: [{ name: "Authorization", value: `Bearer ${mcpBearerToken}` }],
              },
            ]
          : [];

      const sessionRpcMethod = existingSessionId === null ? "session/new" : "session/load";
      const sessionRpcParams =
        existingSessionId === null
          ? { cwd, mcpServers }
          : { sessionId: existingSessionId, cwd, mcpServers };

      const sessionResult = yield* postJsonRpc({
        operation: sessionRpcMethod,
        endpointUrl: endpoint.endpointUrl,
        ...(connectionId === undefined ? {} : { connectionId }),
        ...(endpoint.authorization === undefined ? {} : { authorization: endpoint.authorization }),
        payload: {
          jsonrpc: "2.0",
          id: 2,
          method: sessionRpcMethod,
          params: sessionRpcParams,
        },
        timeoutMs: ACP_HTTP_RPC_TIMEOUT_MS,
      }).pipe(Effect.result);

      if (Result.isFailure(sessionResult)) {
        yield* ctx.failTurn(classifyAcpCloudFailure(scrub(sessionResult.failure.message)));
        return;
      }
      if (Option.isNone(sessionResult.success)) {
        yield* ctx.failTurn(
          classifyAcpCloudFailure(
            `Timed out calling ${sessionRpcMethod} at ${endpoint.displayUrl}.`,
          ),
        );
        return;
      }
      const sessionResponse = sessionResult.success.value;
      const sessionRpcError = readJsonRpcErrorMessage(sessionResponse.body);
      if (sessionResponse.status >= 400 || sessionRpcError !== undefined) {
        yield* ctx.failTurn(
          classifyAcpCloudFailure(
            scrub(
              sessionRpcError ??
                `ACP endpoint at ${endpoint.displayUrl} returned HTTP ${sessionResponse.status} during ${sessionRpcMethod}.`,
            ),
          ),
        );
        return;
      }

      const sessionResultObj =
        isRecord(sessionResponse.body) && isRecord(sessionResponse.body["result"])
          ? sessionResponse.body["result"]
          : isRecord(sessionResponse.body)
            ? sessionResponse.body
            : {};
      const sessionId =
        readString(sessionResultObj, "sessionId", "session_id", "id") ?? existingSessionId;
      if (!sessionId) {
        yield* ctx.failTurn(
          classifyAcpCloudFailure(
            `ACP endpoint at ${endpoint.displayUrl} did not return a sessionId.`,
          ),
        );
        return;
      }
      yield* ctx.bindNativeThreadId(
        sessionId,
        extractAcpCloudMetadata(sessionResultObj, ctx.cloudBranch),
      );

      let resolvedConnectionId = sessionResponse.connectionId ?? connectionId;
      let nextRpcId = 3;

      // Forward explicit non-default model and model options via best-effort ACP config options.
      const configOptionWrites: Array<{ readonly configId: string; readonly value: string }> = [];
      const requestedModel = ctx.turnInput.modelSelection.model.trim();
      if (requestedModel.length > 0 && requestedModel !== "default") {
        configOptionWrites.push({ configId: "model", value: requestedModel });
      }
      for (const option of ctx.turnInput.modelSelection.options ?? []) {
        const configId = option.id.trim();
        if (configId.length > 0) {
          configOptionWrites.push({ configId, value: String(option.value) });
        }
      }
      for (const write of configOptionWrites) {
        const rpcId = nextRpcId;
        nextRpcId += 1;
        const setConfigResp = yield* postJsonRpc({
          operation: "session/set_config_option",
          endpointUrl: endpoint.endpointUrl,
          ...(resolvedConnectionId === undefined ? {} : { connectionId: resolvedConnectionId }),
          ...(endpoint.authorization === undefined
            ? {}
            : { authorization: endpoint.authorization }),
          payload: {
            jsonrpc: "2.0",
            id: rpcId,
            method: "session/set_config_option",
            params: {
              sessionId,
              configId: write.configId,
              value: write.value,
            },
          },
          timeoutMs: ACP_HTTP_RPC_TIMEOUT_MS,
        }).pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(setConfigResp) && setConfigResp.value.connectionId !== undefined) {
          resolvedConnectionId = setConfigResp.value.connectionId;
        }
      }

      const threadKey = ctx.turnInput.providerThread.id;
      yield* Ref.update(activeSessionsRef, (prev) => {
        const next = new Map(prev);
        next.set(threadKey, {
          endpointUrl: endpoint.endpointUrl,
          ...(resolvedConnectionId === undefined ? {} : { connectionId: resolvedConnectionId }),
          ...(endpoint.authorization === undefined
            ? {}
            : { authorization: endpoint.authorization }),
          sessionId,
        });
        return next;
      });

      const assistantItemId = `${sessionId}:turn:${ctx.turnInput.attemptId}:assistant`;
      const reasoningItemId = `${sessionId}:turn:${ctx.turnInput.attemptId}:reasoning`;
      let assistantText = "";
      let reasoningText = "";
      let terminalFailure: string | undefined;

      // Hot per-update handler invoked for every ACP SSE event and JSON response update entry.
      const handleSessionUpdate = Effect.fnUntraced(function* (
        update: Record<string, unknown>,
        streaming: boolean,
      ) {
        const meta = extractAcpCloudMetadata(update);
        if (hasCloudMetadata(meta)) {
          yield* ctx.bindNativeThreadId(sessionId, meta);
        }

        const usage = extractAcpUsage(update, DateTime.formatIso(yield* DateTime.now));
        if (usage !== undefined) {
          yield* ctx.updateTokenUsage(usage.tokenUsage);
          yield* ctx.updateContextUsage(usage.contextUsage);
        }

        const updateKind = (
          readString(update, "sessionUpdate", "type", "kind") ?? ""
        ).toLowerCase();

        if (updateKind === "usage_update") {
          return;
        }

        if (
          updateKind === "agent_message_chunk" ||
          updateKind === "assistant_message" ||
          updateKind === "assistant" ||
          updateKind === "text" ||
          updateKind === "message"
        ) {
          const text =
            readContentText(update["content"]) ?? readRawString(update, "delta", "text") ?? "";
          if (!text) return;
          assistantText += text;
          if (streaming) {
            yield* ctx.emitAssistantMessage({
              nativeItemId: assistantItemId,
              text: assistantText,
              streaming: true,
            });
          }
          return;
        }

        if (
          updateKind === "agent_thought_chunk" ||
          updateKind === "thought" ||
          updateKind === "thinking" ||
          updateKind === "reasoning"
        ) {
          const text =
            readContentText(update["content"]) ?? readRawString(update, "delta", "text") ?? "";
          if (!text) return;
          reasoningText += text;
          if (streaming) {
            yield* ctx.emitReasoning({
              nativeItemId: reasoningItemId,
              text: reasoningText,
              streaming: true,
            });
          }
          return;
        }

        if (updateKind === "tool_call" || updateKind === "tool_call_update") {
          const toolId =
            readString(update, "toolCallId", "id", "tool_call_id") ??
            `tool:${ctx.turnInput.attemptId}`;
          const toolName = readString(update, "title", "name", "toolName") ?? "tool";
          const status = normalizeToolStatus(readString(update, "status"));
          const toolInput = update["rawInput"] ?? update["input"] ?? update["arguments"] ?? {};
          const toolOutput =
            update["rawOutput"] !== undefined
              ? update["rawOutput"]
              : update["output"] !== undefined
                ? update["output"]
                : update["content"];
          yield* ctx.emitTurnItem({
            nativeItemId: toolId,
            nodeKind: "tool_call",
            item: (base) => ({
              ...base,
              status,
              title: toolName,
              completedAt: status === "running" ? null : base.updatedAt,
              type: "dynamic_tool",
              toolName,
              input: toolInput,
              ...(toolOutput !== undefined ? { output: toolOutput } : {}),
            }),
          });
        }
      });

      // Hot per-frame SSE handler invoked inside CloudSse.streamSseFrames.
      const handleSseFrame = Effect.fnUntraced(function* (frame: SseFrame) {
        if (ctx.isInterrupted()) return;
        const parsedOption = decodeJsonUnknown(frame.data);
        if (Option.isNone(parsedOption) || !isRecord(parsedOption.value)) return;
        const payload = parsedOption.value;

        const rpcError = readJsonRpcErrorMessage(payload);
        if (rpcError !== undefined) {
          terminalFailure = scrub(rpcError);
          return;
        }

        const method = readString(payload, "method");
        if (method === "session/update") {
          const params = isRecord(payload["params"]) ? payload["params"] : payload;
          const update = isRecord(params["update"]) ? params["update"] : params;
          yield* handleSessionUpdate(update, true);
          return;
        }

        if (isRecord(payload["update"])) {
          yield* handleSessionUpdate(payload["update"], true);
          return;
        }

        if (readString(payload, "sessionUpdate") !== undefined) {
          yield* handleSessionUpdate(payload, true);
          return;
        }

        if (isRecord(payload["result"])) {
          const resultObj = payload["result"];
          const meta = extractAcpCloudMetadata(resultObj);
          if (hasCloudMetadata(meta)) {
            yield* ctx.bindNativeThreadId(sessionId, meta);
          }
          const usage = extractAcpUsage(resultObj, DateTime.formatIso(yield* DateTime.now));
          if (usage !== undefined) {
            yield* ctx.updateTokenUsage(usage.tokenUsage);
            yield* ctx.updateContextUsage(usage.contextUsage);
          }
          const resultText =
            readContentText(resultObj["content"]) ??
            readRawString(resultObj, "text", "output", "message");
          if (resultText && assistantText.length === 0) {
            assistantText = resultText;
          }
        }
      });

      const processTurn = Effect.gen(function* () {
        const promptRpcId = nextRpcId;
        const promptResult = yield* postJsonRpc({
          operation: "session/prompt",
          endpointUrl: endpoint.endpointUrl,
          ...(resolvedConnectionId === undefined ? {} : { connectionId: resolvedConnectionId }),
          ...(endpoint.authorization === undefined
            ? {}
            : { authorization: endpoint.authorization }),
          payload: {
            jsonrpc: "2.0",
            id: promptRpcId,
            method: "session/prompt",
            params: {
              sessionId,
              prompt: [{ type: "text", text: ctx.turnInput.message.text }],
            },
          },
          timeoutMs: ACP_HTTP_PROMPT_TIMEOUT_MS,
          onSseFrame: handleSseFrame,
        }).pipe(Effect.result);

        if (ctx.isInterrupted()) return;
        if (Result.isFailure(promptResult)) {
          yield* ctx.failTurn(classifyAcpCloudFailure(scrub(promptResult.failure.message)));
          return;
        }
        if (Option.isNone(promptResult.success)) {
          yield* ctx.failTurn(
            classifyAcpCloudFailure(
              `Timed out waiting for session/prompt at ${endpoint.displayUrl}.`,
            ),
          );
          return;
        }

        const response = promptResult.success.value;
        const rpcError = readJsonRpcErrorMessage(response.body);
        if (response.status >= 400 || rpcError !== undefined) {
          yield* ctx.failTurn(
            classifyAcpCloudFailure(
              scrub(
                rpcError ??
                  `ACP endpoint at ${endpoint.displayUrl} returned HTTP ${response.status} during session/prompt.`,
              ),
            ),
          );
          return;
        }

        if (!response.streamedSse && isRecord(response.body)) {
          const resultObj = isRecord(response.body["result"])
            ? response.body["result"]
            : response.body;
          const resultMeta = extractAcpCloudMetadata(resultObj);
          if (hasCloudMetadata(resultMeta)) {
            yield* ctx.bindNativeThreadId(sessionId, resultMeta);
          }
          const resultUsage = extractAcpUsage(resultObj, DateTime.formatIso(yield* DateTime.now));
          if (resultUsage !== undefined) {
            yield* ctx.updateTokenUsage(resultUsage.tokenUsage);
            yield* ctx.updateContextUsage(resultUsage.contextUsage);
          }
          if (Array.isArray(resultObj["updates"])) {
            for (const rawUpdate of resultObj["updates"]) {
              if (isRecord(rawUpdate)) {
                yield* handleSessionUpdate(rawUpdate, false);
              }
            }
          }
          if (assistantText.length === 0) {
            const directText =
              readContentText(resultObj["content"]) ??
              readRawString(resultObj, "text", "output", "message");
            if (directText) {
              assistantText = directText;
            }
          }
        }

        if (ctx.isInterrupted()) return;
        if (terminalFailure) {
          yield* ctx.failTurn(classifyAcpCloudFailure(scrub(terminalFailure)));
          return;
        }

        if (reasoningText.length > 0) {
          yield* ctx.emitReasoning({
            nativeItemId: reasoningItemId,
            text: reasoningText,
            streaming: false,
          });
        }

        const finalText = assistantText.trim() || "ACP remote prompt completed.";
        yield* ctx.emitAssistantMessage({
          nativeItemId: assistantItemId,
          text: finalText,
          streaming: false,
        });
      });

      yield* processTurn.pipe(
        Effect.ensuring(
          Ref.update(activeSessionsRef, (prev) => {
            const next = new Map(prev);
            next.delete(threadKey);
            return next;
          }),
        ),
      );
    }),
  });
});

function parseAcpSshUpdateRecord(
  update: Record<string, unknown>,
  attemptId: string,
  sessionId: string | undefined,
  fallbackBranch: string | undefined,
): RemoteSshLineParseResult {
  const nowIso = DateTime.formatIso(DateTime.nowUnsafe());
  const meta = extractAcpCloudMetadata(update, fallbackBranch);
  const usage = extractAcpUsage(update, nowIso);
  const updateKind = (readString(update, "sessionUpdate", "type", "kind") ?? "").toLowerCase();

  let assistantDelta: string | undefined;
  let reasoningDelta: string | undefined;
  let turnItem: RemoteSshLineParseResult["turnItem"];

  if (
    updateKind === "agent_message_chunk" ||
    updateKind === "assistant_message" ||
    updateKind === "assistant" ||
    updateKind === "text" ||
    updateKind === "message"
  ) {
    assistantDelta =
      readContentText(update["content"]) ?? readRawString(update, "delta", "text", "reply");
  } else if (
    updateKind === "agent_thought_chunk" ||
    updateKind === "thought" ||
    updateKind === "thinking" ||
    updateKind === "reasoning"
  ) {
    reasoningDelta = readContentText(update["content"]) ?? readRawString(update, "delta", "text");
  } else if (updateKind === "tool_call" || updateKind === "tool_call_update") {
    const toolId = readString(update, "toolCallId", "id", "tool_call_id") ?? `tool:${attemptId}`;
    const toolName = readString(update, "title", "name", "toolName") ?? "tool";
    const status = normalizeToolStatus(readString(update, "status"));
    const toolInput = update["rawInput"] ?? update["input"] ?? update["arguments"] ?? {};
    const toolOutput =
      update["rawOutput"] !== undefined
        ? update["rawOutput"]
        : update["output"] !== undefined
          ? update["output"]
          : update["content"];
    turnItem = {
      nativeItemId: toolId,
      nodeKind: "tool_call",
      item: (base) => ({
        ...base,
        status,
        title: toolName,
        completedAt: status === "running" ? null : base.updatedAt,
        type: "dynamic_tool",
        toolName,
        input: toolInput,
        ...(toolOutput !== undefined ? { output: toolOutput } : {}),
      }),
    };
  }

  return {
    ...(sessionId ? { nativeSessionId: sessionId } : {}),
    ...(hasCloudMetadata(meta) ? { nativeMetadata: meta } : {}),
    ...(assistantDelta ? { assistantDelta } : {}),
    ...(reasoningDelta ? { reasoningDelta } : {}),
    ...(turnItem ? { turnItem } : {}),
    ...(usage ? { tokenUsage: usage.tokenUsage, contextUsage: usage.contextUsage } : {}),
  };
}

function parseAcpSshLine(
  line: string,
  attemptId: string,
  fallbackBranch: string | undefined,
): RemoteSshLineParseResult | undefined {
  const cleaned = stripTerminalEscapes(line).trim();
  if (!cleaned) return undefined;

  const decoded = decodeJsonUnknown(cleaned);
  if (Option.isSome(decoded) && isRecord(decoded.value)) {
    const obj = decoded.value;
    const rpcError = readJsonRpcErrorMessage(obj);
    if (rpcError !== undefined) {
      return { failure: classifyAcpCloudFailure(rpcError) };
    }

    const params = isRecord(obj["params"]) ? obj["params"] : undefined;
    const resultObj = isRecord(obj["result"]) ? obj["result"] : undefined;
    const isJsonRpc = obj["jsonrpc"] !== undefined;
    const sessionId =
      readString(obj, "sessionId", "session_id") ??
      (!isJsonRpc ? readString(obj, "id") : undefined) ??
      (params ? readString(params, "sessionId", "session_id") : undefined) ??
      (resultObj ? readString(resultObj, "sessionId", "session_id") : undefined);

    const method = readString(obj, "method");
    if (method === "session/update") {
      const update = params && isRecord(params["update"]) ? params["update"] : (params ?? obj);
      return parseAcpSshUpdateRecord(update, attemptId, sessionId, fallbackBranch);
    }
    if (isRecord(obj["update"])) {
      return parseAcpSshUpdateRecord(obj["update"], attemptId, sessionId, fallbackBranch);
    }
    if (readString(obj, "sessionUpdate") !== undefined) {
      return parseAcpSshUpdateRecord(obj, attemptId, sessionId, fallbackBranch);
    }

    const payload = resultObj ?? obj;
    const nowIso = DateTime.formatIso(DateTime.nowUnsafe());
    const meta = extractAcpCloudMetadata(payload, fallbackBranch);
    const usage = extractAcpUsage(payload, nowIso);
    const delta = readRawString(payload, "delta");
    const fullText =
      readContentText(payload["content"]) ??
      readRawString(payload, "reply", "text", "output", "message");
    const reasoning = readRawString(payload, "reasoning", "thinking");
    return {
      ...(sessionId ? { nativeSessionId: sessionId } : {}),
      ...(hasCloudMetadata(meta) ? { nativeMetadata: meta } : {}),
      ...(delta ? { assistantDelta: delta } : fullText ? { assistantText: fullText } : {}),
      ...(reasoning ? { reasoningDelta: reasoning } : {}),
      ...(usage ? { tokenUsage: usage.tokenUsage, contextUsage: usage.contextUsage } : {}),
    };
  }

  // Stream plain-text lines incrementally, ignoring standalone JSON punctuation lines.
  if (cleaned === "{" || cleaned === "}" || cleaned === "[" || cleaned === "]") {
    return undefined;
  }
  return { assistantDelta: `${cleaned}\n` };
}

function parseAcpSshStdout(stdout: string): {
  readonly nativeSessionId?: string;
  readonly nativeMetadata?: CloudNativeThreadMetadataUpdate;
  readonly replyText?: string;
  readonly tokenUsage?: OrchestrationV2ProviderTurnTokenUsage;
  readonly contextUsage?: ThreadTokenUsageSnapshot;
} {
  const cleaned = stripTerminalEscapes(stdout).trim();
  if (!cleaned) return {};
  const decodedWhole = decodeJsonUnknown(cleaned);
  if (Option.isSome(decodedWhole) && isRecord(decodedWhole.value)) {
    const obj = decodedWhole.value;
    const payload = isRecord(obj["result"]) ? obj["result"] : obj;
    const isJsonRpc = obj["jsonrpc"] !== undefined;
    const sessionId =
      readString(payload, "sessionId", "session_id") ??
      readString(obj, "sessionId", "session_id") ??
      (!isJsonRpc ? readString(obj, "id") : undefined);
    const replyText =
      readContentText(payload["content"]) ??
      readString(payload, "text", "reply", "output", "message");
    const meta = extractAcpCloudMetadata(payload);
    const usage = extractAcpUsage(payload, DateTime.formatIso(DateTime.nowUnsafe()));
    return {
      ...(sessionId ? { nativeSessionId: sessionId } : {}),
      ...(hasCloudMetadata(meta) ? { nativeMetadata: meta } : {}),
      ...(replyText ? { replyText } : {}),
      ...(usage ? { tokenUsage: usage.tokenUsage, contextUsage: usage.contextUsage } : {}),
    };
  }
  // Multi-line JSONL / JSON-RPC streams are already parsed incrementally by parseLine.
  const lines = cleaned.split("\n").map((entry) => entry.trim());
  const allJsonLines =
    lines.length > 0 &&
    lines.every((entry) => entry.length === 0 || Option.isSome(decodeJsonUnknown(entry)));
  if (allJsonLines) {
    return {};
  }
  return { replyText: cleaned };
}

export const makeAcpRegistryCloudAdapterV2 = Effect.fn("AcpRegistryCloudAdapterV2.make")(
  function* (input: {
    readonly instanceId: ProviderAdapter.ProviderAdapter["Service"]["instanceId"];
    readonly displayName: string;
    readonly settings: Pick<AcpRegistrySettings, "agentId" | "commandPath" | "commandArgs">;
    readonly environment: NodeJS.ProcessEnv;
  }): Effect.fn.Return<
    ProviderAdapter.ProviderAdapter["Service"],
    never,
    ChildProcessSpawner.ChildProcessSpawner
  > {
    const httpAdapter = yield* makeAcpStreamableHttpCloudAdapterV2({
      instanceId: input.instanceId,
    });
    const remoteBinary =
      input.settings.commandPath.trim() || input.settings.agentId.trim() || "acp";
    const baseArgs = input.settings.commandArgs;

    const sshAdapter = yield* makeUniversalRemoteCloudAdapterV2({
      instanceId: input.instanceId,
      driver: ACP_REGISTRY_DRIVER,
      displayName: input.displayName,
      remoteBinary,
      environment: input.environment,
      capabilities: ACP_SSH_CLOUD_CAPABILITIES,
      buildInvocation: ({ prompt, model, nativeSessionId }) => ({
        remoteArgs: [
          ...baseArgs,
          ...(model && model !== "default" ? ["--model", model] : []),
          ...(nativeSessionId ? ["--session", nativeSessionId] : []),
          prompt,
        ],
      }),
      parseLine: ({ line, ctx }) => parseAcpSshLine(line, ctx.turnInput.attemptId, ctx.cloudBranch),
      parseResult: ({ stdout, stderr, exitCode }) => {
        const parsed = parseAcpSshStdout(stdout);
        if (exitCode !== 0 && !parsed.replyText) {
          return {
            failure: classifyRemoteSshFailure(
              input.displayName,
              redactUrlCredentials(
                stderr.trim() ||
                  `${input.displayName} remote SSH command exited with code ${exitCode}.`,
              ),
            ),
          };
        }
        return parsed;
      },
    });

    return {
      instanceId: input.instanceId,
      driver: ACP_REGISTRY_DRIVER,
      getCapabilities: (capOptions) =>
        capOptions?.cloudExecution?.environmentId !== undefined &&
        !isAcpHttpEndpoint(capOptions.cloudExecution.environmentId)
          ? sshAdapter.getCapabilities(capOptions)
          : httpAdapter.getCapabilities(capOptions),
      planSelectionTransition: (transitionInput) =>
        isAcpHttpEndpoint(transitionInput.cloudExecution?.environmentId)
          ? httpAdapter.planSelectionTransition(transitionInput)
          : sshAdapter.planSelectionTransition(transitionInput),
      openSession: (sessionInput) =>
        isAcpHttpEndpoint(sessionInput.runtimePolicy.cloudExecution?.environmentId)
          ? httpAdapter.openSession(sessionInput)
          : sshAdapter.openSession(sessionInput),
    };
  },
);

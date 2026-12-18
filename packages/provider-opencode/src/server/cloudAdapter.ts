import {
  ProviderDriverKind,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurnTokenUsage,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeCloudCapabilities,
  makeCloudSessionAdapterV2,
  type CloudNativeThreadMetadataUpdate,
} from "@t3tools/provider-core/server/cloud/session";
import { streamSseFrames, type SseFrame } from "@t3tools/provider-core/server/cloud/sse";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { redactUrlCredentials } from "@t3tools/shared/cloud";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const OPENCODE_SESSION_HTTP_TIMEOUT_MS = 30_000;
const OPENCODE_MESSAGE_HTTP_TIMEOUT_MS = 180_000;
const OPENCODE_ABORT_HTTP_TIMEOUT_MS = 10_000;
const OPENCODE_MCP_HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_VARIANT_CHOICE_ID = "default";

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export const makeOpenCodeCloudMcpServerName = Effect.fn("OpenCodeCloudAdapterV2.mcpServerName")(
  function* (threadId: string) {
    const digestOption = yield* Effect.serviceOption(Digest.Digest);
    const digest = Option.isSome(digestOption)
      ? digestOption.value
      : yield* Digest.Digest.pipe(Effect.provide(Digest.layerWebCrypto));
    const hex = yield* digest
      .digestHex(Digest.sha256, new TextEncoder().encode(threadId))
      .pipe(Effect.orDie);
    return `t3-code-${hex.slice(0, 16)}`;
  },
);

function scrubBearerToken(message: string, bearerToken: string | undefined): string {
  if (!bearerToken) return message;
  return message.replaceAll(bearerToken, "[REDACTED]");
}

const OPENCODE_CLOUD_CAPABILITIES = makeCloudCapabilities({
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

export interface OpenCodeRemoteTarget {
  readonly baseUrl: string;
  readonly displayUrl: string;
  readonly authorization?: string;
}

/**
 * Resolves a remote OpenCode HTTP(S) server URL, extracting Basic Auth from URL userinfo
 * or falling back to `opencode:${defaultServerPassword}` using UTF-8 base64 encoding.
 * Always strips embedded credentials from `baseUrl` so HTTP clients and errors never leak them.
 */
export function resolveOpenCodeRemoteTarget(
  rawUrl: string,
  defaultServerPassword?: string,
): OpenCodeRemoteTarget | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return null;
  }

  let authorization: string | undefined;
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    const username = safeDecodeUriComponent(parsed.username) || "opencode";
    const password = safeDecodeUriComponent(parsed.password);
    authorization = `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
  } else if (defaultServerPassword && defaultServerPassword.length > 0) {
    authorization = `Basic ${Buffer.from(`opencode:${defaultServerPassword}`, "utf8").toString("base64")}`;
  }

  parsed.username = "";
  parsed.password = "";
  const baseUrl = parsed.toString().replace(/\/+$/, "");
  const displayUrl = redactUrlCredentials(baseUrl);
  return {
    baseUrl,
    displayUrl,
    ...(authorization === undefined ? {} : { authorization }),
  };
}

export function splitOpenCodeModelSlug(
  rawModel: string,
): { readonly providerID: string; readonly modelID: string } | undefined {
  const trimmed = rawModel.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex >= trimmed.length - 1) {
    return undefined;
  }
  const providerID = trimmed.slice(0, slashIndex).trim();
  const modelID = trimmed.slice(slashIndex + 1).trim();
  if (!providerID || !modelID) {
    return undefined;
  }
  return { providerID, modelID };
}

function buildOpenCodeSessionUrl(displayUrl: string, sessionId: string, provided?: string): string {
  const trimmed = provided?.trim();
  if (trimmed) {
    return redactUrlCredentials(trimmed);
  }
  return redactUrlCredentials(`${displayUrl}/session/${encodeURIComponent(sessionId)}`);
}

function extractOpenCodeSessionMetadata(
  payload: Record<string, unknown>,
  options?: {
    readonly displayUrl?: string;
    readonly sessionId?: string;
    readonly fallbackBranch?: string | undefined;
    readonly includeDefaultUrl?: boolean;
  },
): CloudNativeThreadMetadataUpdate {
  const nestedData = isRecord(payload["data"]) ? payload["data"] : undefined;
  const nestedInfo = isRecord(payload["info"]) ? payload["info"] : undefined;
  const share =
    (isRecord(payload["share"]) ? payload["share"] : undefined) ??
    (nestedData && isRecord(nestedData["share"]) ? nestedData["share"] : undefined) ??
    (nestedInfo && isRecord(nestedInfo["share"]) ? nestedInfo["share"] : undefined);

  const rawUrl =
    (share ? readString(share, "url") : undefined) ??
    readString(payload, "url", "sessionUrl", "session_url", "webUrl", "web_url") ??
    (nestedData
      ? readString(nestedData, "url", "sessionUrl", "session_url", "webUrl", "web_url")
      : undefined) ??
    (nestedInfo ? readString(nestedInfo, "url", "sessionUrl", "webUrl") : undefined);

  const url =
    rawUrl !== undefined
      ? redactUrlCredentials(rawUrl)
      : options?.includeDefaultUrl === true &&
          options.displayUrl !== undefined &&
          options.sessionId !== undefined
        ? buildOpenCodeSessionUrl(options.displayUrl, options.sessionId)
        : undefined;

  const branch =
    readString(payload, "branch", "branchName", "branch_name") ??
    (nestedData ? readString(nestedData, "branch", "branchName", "branch_name") : undefined) ??
    (nestedInfo ? readString(nestedInfo, "branch", "branchName", "branch_name") : undefined) ??
    options?.fallbackBranch;

  const rawPrUrl =
    readString(payload, "prUrl", "pr_url", "pullRequestUrl", "pull_request_url") ??
    (nestedData
      ? readString(nestedData, "prUrl", "pr_url", "pullRequestUrl", "pull_request_url")
      : undefined) ??
    (nestedInfo
      ? readString(nestedInfo, "prUrl", "pr_url", "pullRequestUrl", "pull_request_url")
      : undefined);
  const prUrl = rawPrUrl ? redactUrlCredentials(rawPrUrl) : undefined;

  return {
    ...(url ? { url } : {}),
    ...(branch ? { branch } : {}),
    ...(prUrl ? { prUrl } : {}),
  };
}

function extractOpenCodeUsage(
  payload: Record<string, unknown>,
  updatedAt: string,
):
  | {
      readonly tokenUsage: OrchestrationV2ProviderTurnTokenUsage;
      readonly contextUsage: ThreadTokenUsageSnapshot;
    }
  | undefined {
  const nestedInfo = isRecord(payload["info"]) ? payload["info"] : undefined;
  const nestedData = isRecord(payload["data"]) ? payload["data"] : undefined;
  const tokensRecord =
    (isRecord(payload["tokens"]) ? payload["tokens"] : undefined) ??
    (isRecord(payload["usage"]) ? payload["usage"] : undefined) ??
    (nestedInfo && isRecord(nestedInfo["tokens"]) ? nestedInfo["tokens"] : undefined) ??
    (nestedInfo && isRecord(nestedInfo["usage"]) ? nestedInfo["usage"] : undefined) ??
    (nestedData && isRecord(nestedData["tokens"]) ? nestedData["tokens"] : undefined) ??
    (nestedData && isRecord(nestedData["usage"]) ? nestedData["usage"] : undefined);
  if (tokensRecord === undefined) {
    return undefined;
  }

  const cacheRecord = isRecord(tokensRecord["cache"]) ? tokensRecord["cache"] : undefined;
  const cacheReadRaw =
    (cacheRecord ? readNumber(cacheRecord, "read") : undefined) ??
    readNumber(tokensRecord, "cachedInputTokens", "cached_input_tokens", "cacheRead", "cache_read");
  const cacheWriteRaw =
    (cacheRecord ? readNumber(cacheRecord, "write") : undefined) ??
    readNumber(
      tokensRecord,
      "cacheCreationTokens",
      "cache_creation_tokens",
      "cacheWrite",
      "cache_write",
    );
  const rawInput = readNumber(
    tokensRecord,
    "input",
    "inputTokens",
    "input_tokens",
    "promptTokens",
    "prompt_tokens",
  );
  const rawOutput = readNumber(
    tokensRecord,
    "output",
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens",
  );
  const rawReasoning = readNumber(
    tokensRecord,
    "reasoning",
    "reasoningOutputTokens",
    "reasoning_output_tokens",
    "reasoningTokens",
    "reasoning_tokens",
  );
  const rawTotal = readNumber(
    tokensRecord,
    "usedTokens",
    "used_tokens",
    "totalTokens",
    "total_tokens",
  );
  const rawMax =
    readNumber(tokensRecord, "maxTokens", "max_tokens", "contextWindow", "context_window") ??
    readNumber(payload, "maxTokens", "max_tokens", "contextWindow", "context_window") ??
    (nestedInfo
      ? readNumber(nestedInfo, "maxTokens", "max_tokens", "contextWindow", "context_window")
      : undefined);

  const cachedInputTokens =
    cacheReadRaw !== undefined ? Math.max(0, Math.round(cacheReadRaw)) : undefined;
  const cacheWriteTokens = cacheWriteRaw !== undefined ? Math.max(0, Math.round(cacheWriteRaw)) : 0;
  // OpenCode reports `tokens.input` separately from `tokens.cache.{read,write}`.
  const inputTokens =
    rawInput !== undefined
      ? Math.max(
          0,
          Math.round(rawInput) +
            (cacheRecord !== undefined ? (cachedInputTokens ?? 0) + cacheWriteTokens : 0),
        )
      : undefined;
  const outputTokens = rawOutput !== undefined ? Math.max(0, Math.round(rawOutput)) : undefined;
  const reasoningOutputTokens =
    rawReasoning !== undefined ? Math.max(0, Math.round(rawReasoning)) : undefined;
  const computedTotal = (inputTokens ?? 0) + (outputTokens ?? 0);
  const usedTokens =
    rawTotal !== undefined ? Math.max(0, Math.round(rawTotal)) : Math.max(0, computedTotal);
  if (usedTokens <= 0) {
    return undefined;
  }
  const maxTokens = rawMax !== undefined && Math.round(rawMax) > 0 ? Math.round(rawMax) : undefined;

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

export function classifyOpenCodeCloudFailure(rawMessage: string): OrchestrationV2ProviderFailure {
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
      message: sanitized || "Remote OpenCode server rate limit reached.",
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
      message:
        sanitized ||
        "Remote OpenCode server rejected authentication. Check the server URL credentials or password.",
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
      message: sanitized || "Could not reach remote OpenCode server.",
      retryable: true,
    });
  }
  return makeProviderFailure({
    class: "provider_error",
    message: sanitized || "Remote OpenCode turn failed.",
    retryable: false,
  });
}

function extractApiErrorMessage(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const direct = readString(body, "message", "detail");
  if (direct) return direct;
  const errorValue = body["error"];
  if (typeof errorValue === "string" && errorValue.trim().length > 0) {
    return errorValue.trim();
  }
  if (isRecord(errorValue)) {
    const nested = readString(errorValue, "message", "detail", "name");
    if (nested) return nested;
    if (isRecord(errorValue["data"])) {
      return readString(errorValue["data"], "message", "detail");
    }
  }
  if (isRecord(body["info"]) && isRecord(body["info"]["error"])) {
    const infoErr = body["info"]["error"];
    return (
      readString(infoErr, "message", "name") ??
      (isRecord(infoErr["data"]) ? readString(infoErr["data"], "message") : undefined)
    );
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

interface HttpExecutionResult {
  readonly status: number;
  readonly contentType: string;
  readonly streamedSse: boolean;
  readonly body: unknown;
  readonly rawText: string;
}

class OpenCodeRemoteHttpError extends Schema.TaggedError<OpenCodeRemoteHttpError>()(
  "OpenCodeRemoteHttpError",
  {
    operation: Schema.String,
    stage: Schema.Literals(["request", "sse_stream"]),
    targetUrl: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const safeUrl = redactUrlCredentials(this.targetUrl);
    return this.stage === "sse_stream"
      ? `Network stream error while reading OpenCode server at ${safeUrl} during ${this.operation}.`
      : `Network request failed for OpenCode server at ${safeUrl} during ${this.operation}.`;
  }
}

export const makeOpenCodeCloudAdapterV2 = Effect.fn("OpenCodeCloudAdapterV2.make")(
  function* (input: {
    readonly instanceId: ProviderAdapter.ProviderAdapter["Service"]["instanceId"];
    readonly defaultServerUrl?: string | undefined;
    readonly defaultServerPassword?: string | undefined;
  }): Effect.fn.Return<ProviderAdapter.ProviderAdapter["Service"], never, never> {
    const httpClientOption = yield* Effect.serviceOption(HttpClient.HttpClient);
    const http = Option.isSome(httpClientOption)
      ? httpClientOption.value
      : yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
    const activeSessionsRef = yield* Ref.make<
      Map<
        string,
        {
          readonly baseUrl: string;
          readonly sessionId: string;
          readonly authorization?: string;
        }
      >
    >(new Map());

    const executeRequest = Effect.fn("OpenCodeCloudAdapterV2.executeRequest")(function* (req: {
      readonly operation: string;
      readonly method: "POST" | "GET" | "DELETE";
      readonly url: string;
      readonly authorization?: string;
      readonly accept: string;
      readonly body?: unknown;
      readonly timeoutMs: number;
      readonly onSseFrame?: (frame: SseFrame) => Effect.Effect<void>;
    }): Effect.fn.Return<Option.Option<HttpExecutionResult>, OpenCodeRemoteHttpError> {
      const safeTargetUrl = redactUrlCredentials(req.url);
      const headers: Record<string, string> = {
        accept: req.accept,
        ...(req.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(req.authorization !== undefined ? { authorization: req.authorization } : {}),
      };

      const baseRequest =
        req.method === "POST"
          ? HttpClientRequest.post(req.url)
          : req.method === "DELETE"
            ? HttpClientRequest.delete(req.url)
            : HttpClientRequest.get(req.url);
      let clientRequest = HttpClientRequest.setHeaders(baseRequest, headers);
      if (req.body !== undefined) {
        clientRequest = HttpClientRequest.setBody(clientRequest, HttpBody.jsonUnsafe(req.body));
      }

      return yield* Effect.scoped(
        http.execute(clientRequest).pipe(
          Effect.mapError(
            (cause) =>
              new OpenCodeRemoteHttpError({
                operation: req.operation,
                stage: "request",
                targetUrl: safeTargetUrl,
                cause,
              }),
          ),
          Effect.flatMap((response) => {
            const contentType = (response.headers["content-type"] ?? "").toLowerCase();
            if (
              req.onSseFrame !== undefined &&
              response.status < 400 &&
              contentType.includes("text/event-stream")
            ) {
              return streamSseFrames(response.stream, req.onSseFrame).pipe(
                Effect.mapError(
                  (cause) =>
                    new OpenCodeRemoteHttpError({
                      operation: req.operation,
                      stage: "sse_stream",
                      targetUrl: safeTargetUrl,
                      cause,
                    }),
                ),
                Effect.as<HttpExecutionResult>({
                  status: response.status,
                  contentType,
                  streamedSse: true,
                  body: undefined,
                  rawText: "",
                }),
              );
            }
            return response.text.pipe(
              Effect.map((rawText): HttpExecutionResult => {
                const decoded = decodeJsonUnknown(rawText);
                return {
                  status: response.status,
                  contentType,
                  streamedSse: false,
                  body: Option.isSome(decoded) ? decoded.value : undefined,
                  rawText,
                };
              }),
              Effect.orElseSucceed((): HttpExecutionResult => ({
                status: response.status,
                contentType,
                streamedSse: false,
                body: undefined,
                rawText: "",
              })),
            );
          }),
          Effect.timeoutOption(Duration.millis(req.timeoutMs)),
        ),
      );
    });

    return yield* makeCloudSessionAdapterV2<never>({
      instanceId: input.instanceId,
      driver: OPENCODE_DRIVER,
      capabilities: OPENCODE_CLOUD_CAPABILITIES,
      classifyError: (error) =>
        classifyOpenCodeCloudFailure(error instanceof Error ? error.message : String(error)),
      onInterrupt: Effect.fn("OpenCodeCloudAdapterV2.onInterrupt")(
        function* (_turnInput, providerThread) {
          const active = (yield* Ref.get(activeSessionsRef)).get(providerThread.id);
          if (!active) return;
          yield* executeRequest({
            operation: "abort-session",
            method: "POST",
            url: `${active.baseUrl}/session/${encodeURIComponent(active.sessionId)}/abort`,
            ...(active.authorization === undefined ? {} : { authorization: active.authorization }),
            accept: "application/json",
            body: {},
            timeoutMs: OPENCODE_ABORT_HTTP_TIMEOUT_MS,
          }).pipe(Effect.ignore);
        },
      ),
      runTurn: Effect.fn("OpenCodeCloudAdapterV2.runTurn")(function* (ctx) {
        const rawUrl =
          ctx.turnInput.runtimePolicy.cloudExecution?.environmentId?.trim() ||
          input.defaultServerUrl?.trim() ||
          "";
        if (!rawUrl) {
          yield* ctx.failTurn(
            makeProviderFailure({
              class: "validation_error",
              message:
                "Select or configure a remote OpenCode server URL (http:// or https://) before running OpenCode in Cloud.",
              retryable: false,
            }),
          );
          return;
        }

        const target = resolveOpenCodeRemoteTarget(rawUrl, input.defaultServerPassword);
        if (!target) {
          yield* ctx.failTurn(
            makeProviderFailure({
              class: "validation_error",
              message: `Invalid remote OpenCode server URL '${redactUrlCredentials(rawUrl)}'. Expected an http:// or https:// URL.`,
              retryable: false,
            }),
          );
          return;
        }

        const mcpSession = yield* ctx.readMcpSession();
        const mcpUrl = mcpSession?.remoteEndpoint?.trim() || mcpSession?.tailnetEndpoint?.trim();
        const mcpBearerToken =
          mcpUrl && mcpSession
            ? mcpSession.authorizationHeader.replace(/^Bearer\s+/i, "").trim()
            : "";
        const hasRemoteMcp = Boolean(mcpUrl && mcpBearerToken);
        const mcpServerName = hasRemoteMcp
          ? yield* makeOpenCodeCloudMcpServerName(ctx.turnInput.threadId)
          : undefined;
        const scrub = (message: string) => scrubBearerToken(message, mcpBearerToken);

        const existingSessionId = ctx.providerThread().nativeThreadRef?.nativeId ?? null;
        let sessionId = existingSessionId;
        let initialMetadata: CloudNativeThreadMetadataUpdate;

        if (sessionId === null) {
          const createResult = yield* executeRequest({
            operation: "create-session",
            method: "POST",
            url: `${target.baseUrl}/session`,
            ...(target.authorization === undefined ? {} : { authorization: target.authorization }),
            accept: "application/json",
            body: { title: ctx.turnInput.appThread.title },
            timeoutMs: OPENCODE_SESSION_HTTP_TIMEOUT_MS,
          }).pipe(Effect.result);

          if (Result.isFailure(createResult)) {
            yield* ctx.failTurn(classifyOpenCodeCloudFailure(scrub(createResult.failure.message)));
            return;
          }
          if (Option.isNone(createResult.success)) {
            yield* ctx.failTurn(
              classifyOpenCodeCloudFailure(
                `Timed out creating OpenCode session at ${target.displayUrl}.`,
              ),
            );
            return;
          }
          const created = createResult.success.value;
          if (created.status >= 400 || !isRecord(created.body)) {
            const detail = extractApiErrorMessage(created.body);
            yield* ctx.failTurn(
              classifyOpenCodeCloudFailure(
                scrub(
                  detail ??
                    `OpenCode server at ${target.displayUrl} returned HTTP ${created.status} creating session.`,
                ),
              ),
            );
            return;
          }
          const resolvedId =
            readString(created.body, "id", "sessionId", "session_id") ??
            (isRecord(created.body["data"]) ? readString(created.body["data"], "id") : undefined);
          if (!resolvedId) {
            yield* ctx.failTurn(
              classifyOpenCodeCloudFailure(
                `OpenCode server at ${target.displayUrl} did not return a session ID.`,
              ),
            );
            return;
          }
          sessionId = resolvedId;
          initialMetadata = extractOpenCodeSessionMetadata(created.body, {
            displayUrl: target.displayUrl,
            sessionId,
            fallbackBranch: ctx.cloudBranch,
            includeDefaultUrl: true,
          });
        } else {
          const existingUrl = ctx.providerThread().nativeMetadata?.cloudSessionUrl;
          initialMetadata = {
            url: existingUrl ?? buildOpenCodeSessionUrl(target.displayUrl, sessionId),
            ...(ctx.cloudBranch ? { branch: ctx.cloudBranch } : {}),
          };
        }

        // Bind on every turn so nativeMetadata (session URL, branch, modelSelection) stays fresh.
        yield* ctx.bindNativeThreadId(sessionId, initialMetadata);

        const threadKey = ctx.turnInput.providerThread.id;
        yield* Ref.update(activeSessionsRef, (prev) => {
          const next = new Map(prev);
          next.set(threadKey, {
            baseUrl: target.baseUrl,
            sessionId,
            ...(target.authorization === undefined ? {} : { authorization: target.authorization }),
          });
          return next;
        });

        const assistantItemId = `${sessionId}:turn:${ctx.turnInput.attemptId}:assistant`;
        const reasoningItemId = `${sessionId}:turn:${ctx.turnInput.attemptId}:reasoning`;
        let assistantText = "";
        let reasoningText = "";
        let terminalFailure: string | undefined;

        // Hot per-part event helper invoked inside SSE frame handling and JSON response parsing.
        const emitPart = Effect.fnUntraced(function* (
          part: Record<string, unknown>,
          streaming: boolean,
          deltaOverride?: string,
        ) {
          const partType = (readString(part, "type") ?? "").toLowerCase();
          if (partType === "text" || partType === "assistant" || partType === "message") {
            const delta = deltaOverride ?? readRawString(part, "delta");
            const full = readRawString(part, "text", "content");
            if (delta !== undefined && delta.length > 0) {
              assistantText += delta;
            } else if (full !== undefined && full.length > 0) {
              assistantText = streaming
                ? full
                : assistantText.length > 0
                  ? `${assistantText}\n${full}`
                  : full;
            } else {
              return;
            }
            if (streaming) {
              yield* ctx.emitAssistantMessage({
                nativeItemId: assistantItemId,
                text: assistantText,
                streaming: true,
              });
            }
            return;
          }

          if (partType === "reasoning" || partType === "thinking") {
            const delta = deltaOverride ?? readRawString(part, "delta");
            const full = readRawString(part, "text", "content");
            if (delta !== undefined && delta.length > 0) {
              reasoningText += delta;
            } else if (full !== undefined && full.length > 0) {
              reasoningText = streaming
                ? full
                : reasoningText.length > 0
                  ? `${reasoningText}\n${full}`
                  : full;
            } else {
              return;
            }
            if (streaming) {
              yield* ctx.emitReasoning({
                nativeItemId: reasoningItemId,
                text: reasoningText,
                streaming: true,
              });
            }
            return;
          }

          if (partType === "step-finish" || partType === "usage") {
            const usage = extractOpenCodeUsage(part, DateTime.formatIso(yield* DateTime.now));
            if (usage !== undefined) {
              yield* ctx.updateTokenUsage(usage.tokenUsage);
              yield* ctx.updateContextUsage(usage.contextUsage);
            }
            return;
          }

          if (partType === "tool" || partType === "tool_call" || partType === "tool-invocation") {
            const toolState = isRecord(part["state"]) ? part["state"] : part;
            const toolId =
              readString(part, "callID", "id", "toolCallId", "tool_call_id") ??
              `tool:${ctx.turnInput.attemptId}`;
            const toolName = readString(part, "tool", "name", "toolName") ?? "tool";
            const status = normalizeToolStatus(readString(toolState, "status"));
            const toolInput = toolState["input"] ?? toolState["arguments"] ?? part["input"] ?? {};
            const toolOutput =
              toolState["output"] !== undefined
                ? toolState["output"]
                : toolState["error"] !== undefined
                  ? toolState["error"]
                  : part["output"];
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
          const parsed = parsedOption.value;
          const eventType = (readString(parsed, "type") ?? frame.event).toLowerCase();

          if (eventType === "message.part.updated") {
            const properties = isRecord(parsed["properties"]) ? parsed["properties"] : parsed;
            const part = isRecord(properties["part"]) ? properties["part"] : undefined;
            const delta = readRawString(properties, "delta");
            if (part) {
              yield* emitPart(part, true, delta);
            }
            return;
          }

          if (
            eventType === "session.step.ended" ||
            eventType === "message.updated" ||
            eventType === "usage"
          ) {
            const properties = isRecord(parsed["properties"]) ? parsed["properties"] : parsed;
            const usage = extractOpenCodeUsage(properties, DateTime.formatIso(yield* DateTime.now));
            if (usage !== undefined) {
              yield* ctx.updateTokenUsage(usage.tokenUsage);
              yield* ctx.updateContextUsage(usage.contextUsage);
            }
            return;
          }

          if (eventType === "session.updated") {
            const properties = isRecord(parsed["properties"]) ? parsed["properties"] : parsed;
            const meta = extractOpenCodeSessionMetadata(properties);
            if (meta.url !== undefined || meta.branch !== undefined || meta.prUrl !== undefined) {
              yield* ctx.bindNativeThreadId(sessionId, meta);
            }
            return;
          }

          if (eventType === "session.error" || eventType === "error" || eventType === "failed") {
            const properties = isRecord(parsed["properties"]) ? parsed["properties"] : parsed;
            terminalFailure = scrub(
              extractApiErrorMessage(properties) ?? "Remote OpenCode server reported an error.",
            );
            return;
          }

          if (
            eventType === "text" ||
            eventType === "assistant" ||
            eventType === "message" ||
            eventType === "reasoning" ||
            eventType === "thinking" ||
            eventType === "step-finish" ||
            eventType === "tool" ||
            eventType === "tool_call" ||
            eventType === "tool-invocation"
          ) {
            yield* emitPart({ ...parsed, type: eventType }, true);
            return;
          }

          if (eventType === "result" || eventType === "done" || eventType === "completed") {
            const finalText = readRawString(parsed, "text", "content", "result");
            if (finalText) {
              assistantText = finalText;
            }
            const meta = extractOpenCodeSessionMetadata(parsed);
            if (meta.url !== undefined || meta.branch !== undefined || meta.prUrl !== undefined) {
              yield* ctx.bindNativeThreadId(sessionId, meta);
            }
            const usage = extractOpenCodeUsage(parsed, DateTime.formatIso(yield* DateTime.now));
            if (usage !== undefined) {
              yield* ctx.updateTokenUsage(usage.tokenUsage);
              yield* ctx.updateContextUsage(usage.contextUsage);
            }
          }
        });

        const parsedModel = splitOpenCodeModelSlug(ctx.turnInput.modelSelection.model);
        const rawVariant = getModelSelectionStringOptionValue(
          ctx.turnInput.modelSelection,
          "variant",
        );
        const variant =
          rawVariant !== undefined && rawVariant !== DEFAULT_VARIANT_CHOICE_ID
            ? rawVariant
            : undefined;
        const agent = ctx.interactionMode === "plan" ? "plan" : undefined;

        let mcpRegistered = false;
        const unregisterMcp =
          mcpServerName === undefined
            ? Effect.void
            : Effect.suspend(() =>
                mcpRegistered
                  ? executeRequest({
                      operation: "unregister-mcp",
                      method: "DELETE",
                      url: `${target.baseUrl}/mcp/${encodeURIComponent(mcpServerName)}`,
                      ...(target.authorization === undefined
                        ? {}
                        : { authorization: target.authorization }),
                      accept: "application/json",
                      timeoutMs: OPENCODE_MCP_HTTP_TIMEOUT_MS,
                    }).pipe(Effect.ignore)
                  : Effect.void,
              );

        const processTurn = Effect.gen(function* () {
          if (mcpServerName !== undefined && mcpUrl !== undefined) {
            // Best-effort remote MCP registration; a registration failure must not fail the turn.
            const registerResult = yield* executeRequest({
              operation: "register-mcp",
              method: "POST",
              url: `${target.baseUrl}/mcp`,
              ...(target.authorization === undefined
                ? {}
                : { authorization: target.authorization }),
              accept: "application/json",
              body: {
                name: mcpServerName,
                config: {
                  type: "remote",
                  url: mcpUrl,
                  headers: { Authorization: `Bearer ${mcpBearerToken}` },
                  oauth: false,
                },
              },
              timeoutMs: OPENCODE_MCP_HTTP_TIMEOUT_MS,
            }).pipe(Effect.result);
            if (
              Result.isSuccess(registerResult) &&
              (Option.isNone(registerResult.success) || registerResult.success.value.status < 400)
            ) {
              mcpRegistered = true;
            }
          }

          const messageResult = yield* executeRequest({
            operation: "send-message",
            method: "POST",
            url: `${target.baseUrl}/session/${encodeURIComponent(sessionId)}/message`,
            ...(target.authorization === undefined ? {} : { authorization: target.authorization }),
            accept: "application/json, text/event-stream",
            body: {
              ...(parsedModel === undefined ? {} : { model: parsedModel }),
              ...(variant === undefined ? {} : { variant }),
              ...(agent === undefined ? {} : { agent }),
              parts: [{ type: "text", text: ctx.turnInput.message.text }],
            },
            timeoutMs: OPENCODE_MESSAGE_HTTP_TIMEOUT_MS,
            onSseFrame: handleSseFrame,
          }).pipe(Effect.result);

          if (ctx.isInterrupted()) return;
          if (Result.isFailure(messageResult)) {
            yield* ctx.failTurn(classifyOpenCodeCloudFailure(scrub(messageResult.failure.message)));
            return;
          }
          if (Option.isNone(messageResult.success)) {
            yield* ctx.failTurn(
              classifyOpenCodeCloudFailure(
                `Timed out waiting for OpenCode server at ${target.displayUrl}.`,
              ),
            );
            return;
          }

          const response = messageResult.success.value;
          if (response.status >= 400) {
            const detail = extractApiErrorMessage(response.body);
            yield* ctx.failTurn(
              classifyOpenCodeCloudFailure(
                scrub(
                  detail ??
                    `OpenCode server at ${target.displayUrl} returned HTTP ${response.status}.`,
                ),
              ),
            );
            return;
          }

          if (!response.streamedSse && isRecord(response.body)) {
            const apiErr = extractApiErrorMessage(response.body);
            if (apiErr && !Array.isArray(response.body["parts"])) {
              terminalFailure = scrub(apiErr);
            } else {
              const responseMeta = extractOpenCodeSessionMetadata(response.body);
              if (
                responseMeta.url !== undefined ||
                responseMeta.branch !== undefined ||
                responseMeta.prUrl !== undefined
              ) {
                yield* ctx.bindNativeThreadId(sessionId, responseMeta);
              }
              const responseUsage = extractOpenCodeUsage(
                response.body,
                DateTime.formatIso(yield* DateTime.now),
              );
              if (responseUsage !== undefined) {
                yield* ctx.updateTokenUsage(responseUsage.tokenUsage);
                yield* ctx.updateContextUsage(responseUsage.contextUsage);
              }

              const partsCandidate = Array.isArray(response.body["parts"])
                ? response.body["parts"]
                : isRecord(response.body["message"]) &&
                    Array.isArray(response.body["message"]["parts"])
                  ? response.body["message"]["parts"]
                  : isRecord(response.body["data"]) && Array.isArray(response.body["data"]["parts"])
                    ? response.body["data"]["parts"]
                    : undefined;

              if (partsCandidate) {
                for (const rawPart of partsCandidate) {
                  if (isRecord(rawPart)) {
                    yield* emitPart(rawPart, false);
                  }
                }
              } else {
                const directText = readRawString(response.body, "text", "content", "output");
                if (directText) {
                  assistantText = directText;
                }
              }
            }
          }

          if (ctx.isInterrupted()) return;
          if (terminalFailure) {
            yield* ctx.failTurn(classifyOpenCodeCloudFailure(scrub(terminalFailure)));
            return;
          }

          if (reasoningText.length > 0) {
            yield* ctx.emitReasoning({
              nativeItemId: reasoningItemId,
              text: reasoningText,
              streaming: false,
            });
          }

          const finalText = assistantText.trim() || "OpenCode remote turn completed.";
          yield* ctx.emitAssistantMessage({
            nativeItemId: assistantItemId,
            text: finalText,
            streaming: false,
          });
        });

        yield* processTurn.pipe(
          Effect.ensuring(
            unregisterMcp.pipe(
              Effect.andThen(
                Ref.update(activeSessionsRef, (prev) => {
                  const next = new Map(prev);
                  next.delete(threadKey);
                  return next;
                }),
              ),
            ),
          ),
        );
      }),
    });
  },
);

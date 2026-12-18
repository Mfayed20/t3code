import {
  ProviderDriverKind,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurnTokenUsage,
  type ProviderSetupError,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { resolveLocalGitRemoteInfo } from "@t3tools/provider-core/server/cloud/discovery";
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
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { CURSOR_CLOUD_PORTAL_URL, normalizeCursorApiBase } from "./cloudEnvironments.ts";

const CURSOR_DRIVER = ProviderDriverKind.make("cursor");
const CURSOR_CLOUD_POLL_INTERVAL_MS = 1_500;
const CURSOR_CLOUD_MAX_POLLS = 120;
const CURSOR_CLOUD_HTTP_TIMEOUT_MS = 30_000;

const CURSOR_CLOUD_CAPABILITIES = makeCloudCapabilities({
  sessions: {
    supportsModelSwitchInSession: true,
  },
  threads: {
    canCreateEmptyThread: true,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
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
  },
});

const CURSOR_CLOUD_OPTION_TO_PARAMETER: Readonly<Record<string, string>> = {
  contextWindow: "context",
  fastMode: "fast",
  reasoningEffort: "effort",
};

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

function extractCursorModelParameters(
  options: ProviderAdapter.ProviderAdapterTurnInput["modelSelection"]["options"],
): ReadonlyArray<{ readonly id: string; readonly value: string }> {
  if (!options || options.length === 0) return [];
  const params: Array<{ readonly id: string; readonly value: string }> = [];
  for (const option of options) {
    const trimmedId = option.id.trim();
    if (!trimmedId) continue;
    const mappedId = CURSOR_CLOUD_OPTION_TO_PARAMETER[trimmedId] ?? trimmedId;
    params.push({ id: mappedId, value: String(option.value) });
  }
  return params;
}

function extractCursorCloudMetadata(
  payload: Record<string, unknown>,
  agentId: string,
  options?: {
    readonly fallbackBranch?: string | undefined;
    readonly includeDefaultUrl?: boolean;
  },
): CloudNativeThreadMetadataUpdate {
  const target = isRecord(payload["target"]) ? payload["target"] : undefined;
  const source = isRecord(payload["source"]) ? payload["source"] : undefined;
  const rawUrl =
    readString(payload, "url", "webUrl", "web_url") ??
    (target ? readString(target, "url", "webUrl", "web_url") : undefined);
  const url =
    rawUrl !== undefined
      ? redactUrlCredentials(rawUrl)
      : options?.includeDefaultUrl === true
        ? cursorAgentWebUrl(agentId)
        : undefined;
  const branch =
    readString(payload, "branch", "branchName", "branch_name", "ref") ??
    (target ? readString(target, "branchName", "branch_name", "branch", "ref") : undefined) ??
    (source ? readString(source, "ref", "branch", "branchName") : undefined) ??
    options?.fallbackBranch;
  const rawPrUrl =
    readString(payload, "prUrl", "pr_url", "pullRequestUrl", "pull_request_url") ??
    (target
      ? readString(target, "prUrl", "pr_url", "pullRequestUrl", "pull_request_url")
      : undefined);
  const prUrl = rawPrUrl ? redactUrlCredentials(rawPrUrl) : undefined;
  return {
    ...(url ? { url } : {}),
    ...(branch ? { branch } : {}),
    ...(prUrl ? { prUrl } : {}),
  };
}

function extractCursorUsage(
  payload: Record<string, unknown>,
  updatedAt: string,
):
  | {
      readonly tokenUsage: OrchestrationV2ProviderTurnTokenUsage;
      readonly contextUsage: ThreadTokenUsageSnapshot;
    }
  | undefined {
  const usageRecord = isRecord(payload["usage"]) ? payload["usage"] : payload;
  const inputRaw = readNumber(
    usageRecord,
    "inputTokens",
    "input_tokens",
    "promptTokens",
    "prompt_tokens",
  );
  const outputRaw = readNumber(
    usageRecord,
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens",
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
  );
  const maxRaw = readNumber(
    usageRecord,
    "maxTokens",
    "max_tokens",
    "contextWindow",
    "context_window",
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

export function classifyCursorCloudFailure(rawMessage: string): OrchestrationV2ProviderFailure {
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
      message: sanitized || "Cursor Cloud rate limit reached.",
      retryable: true,
    });
  }
  if (
    normalized.includes("unauthorized") ||
    normalized.includes("forbidden") ||
    normalized.includes("api key") ||
    normalized.includes("sign in") ||
    normalized.includes("401") ||
    normalized.includes("403")
  ) {
    return makeProviderFailure({
      class: "permission_error",
      message:
        sanitized ||
        "Cursor Cloud requires Grok Build sign-in or CURSOR_API_KEY in provider settings.",
      retryable: false,
    });
  }
  if (
    normalized.includes("timed out") ||
    normalized.includes("econn") ||
    normalized.includes("network") ||
    normalized.includes("502") ||
    normalized.includes("503") ||
    normalized.includes("504")
  ) {
    return makeProviderFailure({
      class: "transport_error",
      message: sanitized || "Cursor Cloud request failed due to a network error.",
      retryable: true,
    });
  }
  return makeProviderFailure({
    class: "provider_error",
    message: sanitized || "Cursor Cloud agent run failed.",
    retryable: false,
  });
}

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function cursorAgentWebUrl(agentId: string, provided?: string): string {
  const trimmed = provided?.trim();
  return trimmed
    ? redactUrlCredentials(trimmed)
    : `${CURSOR_CLOUD_PORTAL_URL}/${encodeURIComponent(agentId)}`;
}

export const makeCursorCloudAdapterV2 = Effect.fn("CursorCloudAdapterV2.make")(function* (input: {
  readonly instanceId: ProviderAdapter.ProviderAdapter["Service"]["instanceId"];
  readonly apiEndpoint?: string | undefined;
  readonly readApiKey: Effect.Effect<string | undefined, ProviderSetupError>;
}): Effect.fn.Return<ProviderAdapter.ProviderAdapter["Service"], never, HttpClient.HttpClient> {
  const http = yield* HttpClient.HttpClient;
  const spawnerOption = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const baseUrl = normalizeCursorApiBase(input.apiEndpoint);
  const activeRunsRef = yield* Ref.make<
    Map<string, { readonly agentId: string; readonly runId: string }>
  >(new Map());

  // Internal HTTP helper called inside traced runTurn and onInterrupt spans.
  const executeJson = Effect.fnUntraced(function* (
    request: HttpClientRequest.HttpClientRequest,
    apiKey: string,
  ) {
    const authed = request.pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${apiKey}`),
      HttpClientRequest.setHeader("accept", "application/json"),
    );
    return yield* Effect.scoped(
      http.execute(authed).pipe(
        Effect.flatMap((response) =>
          response.json.pipe(
            Effect.map((body) => ({ status: response.status, body })),
            Effect.orElseSucceed(() => ({ status: response.status, body: undefined })),
          ),
        ),
        Effect.timeoutOption(Duration.millis(CURSOR_CLOUD_HTTP_TIMEOUT_MS)),
      ),
    );
  });

  return yield* makeCloudSessionAdapterV2<never>({
    instanceId: input.instanceId,
    driver: CURSOR_DRIVER,
    capabilities: CURSOR_CLOUD_CAPABILITIES,
    classifyError: (error) =>
      classifyCursorCloudFailure(error instanceof Error ? error.message : String(error)),
    onInterrupt: Effect.fn("CursorCloudAdapterV2.onInterrupt")(
      function* (_turnInput, providerThread) {
        const active = (yield* Ref.get(activeRunsRef)).get(providerThread.id);
        if (!active) return;
        const apiKeyOpt = yield* input.readApiKey.pipe(Effect.option);
        if (Option.isNone(apiKeyOpt) || !apiKeyOpt.value?.trim()) return;
        const cancelRequest = HttpClientRequest.post(
          `${baseUrl}/v1/agents/${encodeURIComponent(active.agentId)}/runs/${encodeURIComponent(active.runId)}/cancel`,
        );
        yield* executeJson(cancelRequest, apiKeyOpt.value.trim()).pipe(Effect.ignore);
      },
    ),
    runTurn: Effect.fn("CursorCloudAdapterV2.runTurn")(function* (ctx) {
      const apiKeyOption = yield* input.readApiKey.pipe(Effect.option);
      const apiKey = Option.isSome(apiKeyOption) ? apiKeyOption.value?.trim() : undefined;
      if (!apiKey) {
        yield* ctx.failTurn(
          classifyCursorCloudFailure(
            "Sign in to Grok Build or add CURSOR_API_KEY in provider settings to use Cursor Cloud Agents.",
          ),
        );
        return;
      }

      const existingAgentId = ctx.providerThread().nativeThreadRef?.nativeId ?? null;
      const cwd = ctx.turnInput.runtimePolicy.cwd ?? "";
      const cloudEnvId = ctx.turnInput.runtimePolicy.cloudExecution?.environmentId?.trim();
      const model = ctx.turnInput.modelSelection.model.trim();
      const modelParameters = extractCursorModelParameters(ctx.turnInput.modelSelection.options);

      let repoInfo: {
        readonly repoSlug?: string;
        readonly remoteUrl?: string;
        readonly branch?: string;
      } = {};
      if (existingAgentId === null && cwd && Option.isSome(spawnerOption)) {
        repoInfo = yield* resolveLocalGitRemoteInfo(cwd).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerOption.value),
        );
      }

      const targetBranch = ctx.cloudBranch ?? repoInfo.branch;
      const sanitizedRepository = repoInfo.remoteUrl
        ? redactUrlCredentials(repoInfo.remoteUrl)
        : repoInfo.repoSlug
          ? `https://github.com/${repoInfo.repoSlug}`
          : undefined;

      const startRequest =
        existingAgentId === null
          ? HttpClientRequest.post(`${baseUrl}/v1/agents`).pipe(
              HttpClientRequest.setBody(
                HttpBody.jsonUnsafe({
                  prompt: { text: ctx.turnInput.message.text },
                  ...(model && model !== "auto" ? { model } : {}),
                  ...(modelParameters.length > 0 ? { modelParameters } : {}),
                  ...(cloudEnvId ? { environmentId: cloudEnvId } : {}),
                  ...(sanitizedRepository
                    ? {
                        source: {
                          repository: sanitizedRepository,
                          ...(targetBranch ? { ref: targetBranch } : {}),
                        },
                      }
                    : {}),
                }),
              ),
            )
          : HttpClientRequest.post(
              `${baseUrl}/v1/agents/${encodeURIComponent(existingAgentId)}/runs`,
            ).pipe(
              HttpClientRequest.setBody(
                HttpBody.jsonUnsafe({
                  prompt: { text: ctx.turnInput.message.text },
                  ...(model && model !== "auto" ? { model } : {}),
                  ...(modelParameters.length > 0 ? { modelParameters } : {}),
                }),
              ),
            );

      const startResult = yield* executeJson(startRequest, apiKey).pipe(Effect.result);
      if (Result.isFailure(startResult)) {
        yield* ctx.failTurn(
          classifyCursorCloudFailure(
            `Failed to contact Cursor Cloud API: ${String(startResult.failure)}`,
          ),
        );
        return;
      }
      const startResponse = startResult.success;
      if (Option.isNone(startResponse)) {
        yield* ctx.failTurn(
          classifyCursorCloudFailure("Timed out starting Cursor Cloud Agent run."),
        );
        return;
      }

      const startPayload = startResponse.value.body;
      if (startResponse.value.status >= 400 || !isRecord(startPayload)) {
        const apiMessage =
          isRecord(startPayload) && isRecord(startPayload["error"])
            ? readString(startPayload["error"], "message")
            : isRecord(startPayload)
              ? readString(startPayload, "message")
              : undefined;
        yield* ctx.failTurn(
          classifyCursorCloudFailure(
            apiMessage ?? `Cursor Cloud Agents API returned HTTP ${startResponse.value.status}.`,
          ),
        );
        return;
      }

      const agentId =
        existingAgentId ??
        readString(startPayload, "id", "agentId", "agent_id") ??
        (isRecord(startPayload["agent"]) ? readString(startPayload["agent"], "id") : undefined);
      if (!agentId) {
        yield* ctx.failTurn(
          classifyCursorCloudFailure("Cursor Cloud Agents API did not return an agent ID."),
        );
        return;
      }

      const runId =
        readString(startPayload, "runId", "run_id") ??
        (existingAgentId !== null ? readString(startPayload, "id") : undefined) ??
        ctx.turnInput.attemptId;
      const startMetadata = extractCursorCloudMetadata(startPayload, agentId, {
        fallbackBranch: targetBranch,
        includeDefaultUrl: true,
      });
      const liveUrl = startMetadata.url ?? cursorAgentWebUrl(agentId);
      yield* ctx.bindNativeThreadId(agentId, startMetadata);

      const threadKey = ctx.turnInput.providerThread.id;
      yield* Ref.update(activeRunsRef, (prev) => {
        const next = new Map(prev);
        next.set(threadKey, { agentId, runId });
        return next;
      });

      const assistantItemId = `${agentId}:run:${runId}:assistant`;
      const reasoningItemId = `${agentId}:run:${runId}:reasoning`;
      let assistantText = "";
      let reasoningText = "";
      let terminalFailure: string | undefined;
      let streamCompleted = false;

      // Hot per-frame SSE handler invoked inside CloudSse.streamSseFrames.
      const handleSseFrame = Effect.fnUntraced(function* (frame: SseFrame) {
        if (ctx.isInterrupted()) return;
        const parsedOption = decodeJsonUnknown(frame.data);
        if (Option.isNone(parsedOption) || !isRecord(parsedOption.value)) return;
        const parsed = parsedOption.value;
        const kind = (readString(parsed, "type") ?? frame.event).toLowerCase();

        if (kind === "assistant" || kind === "message") {
          const delta = readRawString(parsed, "delta", "text", "content") ?? "";
          if (delta) {
            assistantText = parsed["delta"] !== undefined ? assistantText + delta : delta;
            yield* ctx.emitAssistantMessage({
              nativeItemId: assistantItemId,
              text: assistantText,
              streaming: true,
            });
          }
          return;
        }

        if (kind === "thinking" || kind === "reasoning") {
          const delta = readRawString(parsed, "delta", "text", "content") ?? "";
          if (delta) {
            reasoningText = parsed["delta"] !== undefined ? reasoningText + delta : delta;
            yield* ctx.emitReasoning({
              nativeItemId: reasoningItemId,
              text: reasoningText,
              streaming: true,
            });
          }
          return;
        }

        if (kind === "tool_call" || kind === "tool") {
          const toolId = readString(parsed, "id", "toolCallId", "tool_call_id") ?? `tool:${runId}`;
          const toolName = readString(parsed, "name", "toolName", "tool") ?? "tool";
          const rawStatus = (readString(parsed, "status") ?? "running").toLowerCase();
          const status =
            rawStatus === "completed" || rawStatus === "finished" || rawStatus === "success"
              ? ("completed" as const)
              : rawStatus === "failed" || rawStatus === "error"
                ? ("failed" as const)
                : ("running" as const);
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
              input: parsed["input"] ?? parsed["arguments"] ?? {},
              ...(parsed["output"] !== undefined ? { output: parsed["output"] } : {}),
            }),
          });
          return;
        }

        if (kind === "usage") {
          const usage = extractCursorUsage(parsed, DateTime.formatIso(yield* DateTime.now));
          if (usage !== undefined) {
            yield* ctx.updateTokenUsage(usage.tokenUsage);
            yield* ctx.updateContextUsage(usage.contextUsage);
          }
          return;
        }

        if (kind === "result" || kind === "done" || kind === "completed") {
          streamCompleted = true;
          const finalText = readString(parsed, "text", "summary", "result", "message");
          if (finalText) {
            assistantText = finalText;
          }
          yield* ctx.bindNativeThreadId(agentId, extractCursorCloudMetadata(parsed, agentId));
          const usage = extractCursorUsage(parsed, DateTime.formatIso(yield* DateTime.now));
          if (usage !== undefined) {
            yield* ctx.updateTokenUsage(usage.tokenUsage);
            yield* ctx.updateContextUsage(usage.contextUsage);
          }
          return;
        }

        if (kind === "error" || kind === "failed") {
          terminalFailure =
            readString(parsed, "message", "error") ?? "Cursor Cloud run reported an error.";
          return;
        }

        if (kind === "status") {
          yield* ctx.bindNativeThreadId(agentId, extractCursorCloudMetadata(parsed, agentId));
          const st = (readString(parsed, "status") ?? "").toUpperCase();
          if (st === "FAILED" || st === "ERROR") {
            terminalFailure =
              readString(parsed, "message", "error") ?? "Cursor Cloud agent run failed.";
          } else if (st === "FINISHED" || st === "COMPLETED") {
            streamCompleted = true;
          }
        }
      });

      const processTurn = Effect.gen(function* () {
        const streamRequest = HttpClientRequest.get(
          `${baseUrl}/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/stream`,
        ).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${apiKey}`),
          HttpClientRequest.setHeader("accept", "text/event-stream"),
        );

        yield* Effect.scoped(
          http.execute(streamRequest).pipe(
            Effect.flatMap((response) => {
              const contentType = response.headers["content-type"] ?? "";
              if (response.status >= 400 || !contentType.includes("text/event-stream")) {
                return Effect.void;
              }
              return streamSseFrames(response.stream, handleSseFrame);
            }),
            Effect.timeoutOption(Duration.millis(180_000)),
          ),
        ).pipe(Effect.orElseSucceed(() => Option.none()));

        if (!streamCompleted && !terminalFailure && !ctx.isInterrupted()) {
          for (let attempt = 0; attempt < CURSOR_CLOUD_MAX_POLLS; attempt += 1) {
            if (ctx.isInterrupted()) return;
            const statusReq = HttpClientRequest.get(
              `${baseUrl}/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}`,
            );
            const polledResult = yield* executeJson(statusReq, apiKey).pipe(Effect.result);
            if (Result.isFailure(polledResult)) {
              terminalFailure = `Failed to check Cursor Cloud run status: ${String(polledResult.failure)}`;
              break;
            }
            const polled = polledResult.success;
            if (
              Option.isNone(polled) ||
              polled.value.status >= 400 ||
              !isRecord(polled.value.body)
            ) {
              const statusCode = Option.isSome(polled) ? polled.value.status : undefined;
              if (statusCode === 404 && attempt === 0) {
                // Single-turn APIs without per-run polling endpoint treat creation summary as ready.
                streamCompleted = true;
                break;
              }
              terminalFailure = statusCode
                ? `Cursor Cloud status check returned HTTP ${statusCode}.`
                : "Cursor Cloud status check timed out.";
              break;
            }
            const body = polled.value.body;
            yield* ctx.bindNativeThreadId(agentId, extractCursorCloudMetadata(body, agentId));
            const st = (readString(body, "status") ?? "").toUpperCase();
            if (st === "FINISHED" || st === "COMPLETED" || st === "SUCCEEDED") {
              streamCompleted = true;
              const summaryText = readString(body, "summary", "result", "text", "output");
              if (summaryText) {
                assistantText = summaryText;
              }
              const polledUsage = extractCursorUsage(body, DateTime.formatIso(yield* DateTime.now));
              if (polledUsage !== undefined) {
                yield* ctx.updateTokenUsage(polledUsage.tokenUsage);
                yield* ctx.updateContextUsage(polledUsage.contextUsage);
              }
              break;
            }
            if (st === "FAILED" || st === "ERROR" || st === "CANCELLED") {
              terminalFailure =
                readString(body, "error", "message") ??
                `Cursor Cloud agent ended with status ${st}.`;
              break;
            }
            yield* Effect.sleep(Duration.millis(CURSOR_CLOUD_POLL_INTERVAL_MS));
          }
        }

        if (ctx.isInterrupted()) return;
        if (terminalFailure) {
          yield* ctx.failTurn(classifyCursorCloudFailure(terminalFailure));
          return;
        }

        // Best-effort usage retrieval for token and context accounting.
        const usageReq = HttpClientRequest.get(
          `${baseUrl}/v1/agents/${encodeURIComponent(agentId)}/usage?runId=${encodeURIComponent(runId)}`,
        );
        const usageResp = yield* executeJson(usageReq, apiKey).pipe(
          Effect.orElseSucceed(() => Option.none()),
        );
        if (
          Option.isSome(usageResp) &&
          usageResp.value.status < 400 &&
          isRecord(usageResp.value.body)
        ) {
          const usage = extractCursorUsage(
            usageResp.value.body,
            DateTime.formatIso(yield* DateTime.now),
          );
          if (usage !== undefined) {
            yield* ctx.updateTokenUsage(usage.tokenUsage);
            yield* ctx.updateContextUsage(usage.contextUsage);
          }
        }

        if (reasoningText.length > 0) {
          yield* ctx.emitReasoning({
            nativeItemId: reasoningItemId,
            text: reasoningText,
            streaming: false,
          });
        }
        const finalMessage =
          assistantText.trim() || `Started Cursor Cloud Agent \`${agentId}\`: ${liveUrl}`;
        yield* ctx.emitAssistantMessage({
          nativeItemId: assistantItemId,
          text: finalMessage,
          streaming: false,
        });
      });

      yield* processTurn.pipe(
        Effect.ensuring(
          Ref.update(activeRunsRef, (prev) => {
            const next = new Map(prev);
            next.delete(threadKey);
            return next;
          }),
        ),
      );
    }),
  });
});

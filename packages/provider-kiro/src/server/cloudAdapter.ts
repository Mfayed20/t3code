import {
  ProviderDriverKind,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurnTokenUsage,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { isCloudCliError, streamCloudCommandLines } from "@t3tools/provider-core/server/cloud/cli";
import { resolveLocalGitRemoteInfo } from "@t3tools/provider-core/server/cloud/discovery";
import {
  makeCloudCapabilities,
  makeCloudSessionAdapterV2,
  type CloudNativeThreadMetadataUpdate,
} from "@t3tools/provider-core/server/cloud/session";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { normalizeGitRepoSlug, redactUrlCredentials } from "@t3tools/shared/cloud";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { KIRO_AGENT_CONFIG_ID } from "./constants.ts";

const KIRO_DRIVER = ProviderDriverKind.make("kiro");
const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const KIRO_CLOUD_CAPABILITIES = makeCloudCapabilities({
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
  },
});

const KIRO_STDERR_SESSION_PATTERN = /\[cloud\]\s+session\s+([A-Za-z0-9._:-]+)/i;
const KIRO_STDERR_URL_PATTERN = /(https?:\/\/[^\s"'<>]+)/giu;
const KIRO_PR_URL_PATTERN = /\/(?:pull|pulls|merge_requests)\/\d+/iu;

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

function extractKiroCloudMetadata(
  record: Record<string, unknown>,
  fallbackBranch?: string,
): CloudNativeThreadMetadataUpdate {
  const rawUrl = readString(record, "url", "sessionUrl", "session_url", "webUrl", "web_url");
  const url = rawUrl ? redactUrlCredentials(rawUrl) : undefined;
  const branch = readString(record, "branch", "branchName", "branch_name", "ref") ?? fallbackBranch;
  const rawPrUrl = readString(record, "prUrl", "pr_url", "pullRequestUrl", "pull_request_url");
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

function extractKiroStderrMetadata(
  stderr: string,
  fallbackBranch?: string,
): CloudNativeThreadMetadataUpdate {
  let url: string | undefined;
  let prUrl: string | undefined;
  for (const match of stderr.matchAll(KIRO_STDERR_URL_PATTERN)) {
    const candidate = match[1]?.replace(/[.,);]+$/u, "");
    if (!candidate) continue;
    const safeUrl = redactUrlCredentials(candidate);
    if (KIRO_PR_URL_PATTERN.test(safeUrl)) {
      prUrl ??= safeUrl;
    } else {
      url ??= safeUrl;
    }
  }
  return {
    ...(url ? { url } : {}),
    ...(fallbackBranch ? { branch: fallbackBranch } : {}),
    ...(prUrl ? { prUrl } : {}),
  };
}

function extractKiroUsage(
  record: Record<string, unknown>,
  recordType: string,
  updatedAt: string,
):
  | {
      readonly tokenUsage: OrchestrationV2ProviderTurnTokenUsage;
      readonly contextUsage: ThreadTokenUsageSnapshot;
    }
  | undefined {
  const usageRecord =
    (isRecord(record["usage"]) ? record["usage"] : undefined) ??
    (isRecord(record["tokenUsage"]) ? record["tokenUsage"] : undefined) ??
    (isRecord(record["tokens"]) ? record["tokens"] : undefined) ??
    (recordType === "usage" ||
    recordType === "metadata" ||
    recordType === "result" ||
    recordType === "turn_end" ||
    recordType === "done"
      ? record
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

function classifyKiroCloudFailure(rawMessage: string, stderr = ""): OrchestrationV2ProviderFailure {
  const sanitizedMessage = redactUrlCredentials(rawMessage).trim();
  const sanitizedStderr = redactUrlCredentials(stderr).trim();
  const combined = `${sanitizedMessage}\n${sanitizedStderr}`.trim();
  const normalized = combined.toLowerCase();
  if (
    normalized.includes("rate limit") ||
    normalized.includes("quota") ||
    normalized.includes("throttl") ||
    normalized.includes("429")
  ) {
    return makeProviderFailure({
      class: "usage_limit",
      message: sanitizedMessage || "Kiro Cloud usage or rate limit reached.",
      retryable: true,
    });
  }
  if (
    normalized.includes("not signed in") ||
    normalized.includes("kiro-cli login") ||
    normalized.includes("unauthorized") ||
    normalized.includes("forbidden") ||
    normalized.includes("credentials") ||
    normalized.includes("access denied")
  ) {
    return makeProviderFailure({
      class: "permission_error",
      message: sanitizedMessage || "Sign in with `kiro-cli login` to run Kiro Cloud sessions.",
      retryable: false,
    });
  }
  if (
    normalized.includes("timed out") ||
    normalized.includes("econn") ||
    normalized.includes("network") ||
    normalized.includes("connection")
  ) {
    return makeProviderFailure({
      class: "transport_error",
      message: sanitizedMessage || "Kiro Cloud connection interrupted.",
      retryable: true,
    });
  }
  return makeProviderFailure({
    class: "provider_error",
    message: sanitizedMessage || sanitizedStderr || "Kiro Cloud failed.",
    retryable: false,
  });
}

export function buildKiroCloudArgs(input: {
  readonly prompt: string;
  readonly model?: string;
  readonly repoSlug?: string;
  readonly branch?: string;
  readonly resumeId?: string | null;
  readonly effort?: string;
  readonly agent?: string;
}): ReadonlyArray<string> {
  return [
    "chat",
    "--v3",
    "--no-interactive",
    "--cloud",
    ...(input.repoSlug ? ["--repo", input.repoSlug] : []),
    ...(input.branch ? ["--branch", input.branch] : []),
    ...(input.model && input.model !== "default" ? ["--model", input.model] : []),
    ...(input.effort ? ["--effort", input.effort] : []),
    ...(input.agent && input.agent !== "default" ? ["--agent", input.agent] : []),
    ...(input.resumeId ? ["--resume-id", input.resumeId] : []),
    "--trust-all-tools",
    "--output-format",
    "stream-json",
    input.prompt,
  ];
}

export const makeKiroCloudAdapterV2 = Effect.fn("KiroCloudAdapterV2.make")(function* (input: {
  readonly instanceId: ProviderAdapter.ProviderAdapter["Service"]["instanceId"];
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
}): Effect.fn.Return<
  ProviderAdapter.ProviderAdapter["Service"],
  never,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const command = input.binaryPath.trim() || "kiro-cli";

  return yield* makeCloudSessionAdapterV2<ChildProcessSpawner.ChildProcessSpawner>({
    instanceId: input.instanceId,
    driver: KIRO_DRIVER,
    capabilities: KIRO_CLOUD_CAPABILITIES,
    classifyError: (error) => {
      if (isCloudCliError(error)) {
        return classifyKiroCloudFailure(error.message);
      }
      return classifyKiroCloudFailure(error instanceof Error ? error.message : String(error));
    },
    runTurn: Effect.fn("KiroCloudAdapterV2.runTurn")(function* (ctx) {
      const cwd = ctx.turnInput.runtimePolicy.cwd ?? "";
      const existingSessionId = ctx.providerThread().nativeThreadRef?.nativeId ?? null;
      const envId = ctx.turnInput.runtimePolicy.cloudExecution?.environmentId?.trim();
      const cloudBranch = ctx.cloudBranch;

      let repoSlug = normalizeGitRepoSlug(envId);
      if (!repoSlug && cwd) {
        const gitInfo = yield* resolveLocalGitRemoteInfo(cwd);
        repoSlug = gitInfo.repoSlug;
      }

      const effortOption = ctx.turnInput.modelSelection.options?.find(
        (opt) => opt.id === "effort" || opt.id === "reasoningEffort",
      );
      const effort =
        typeof effortOption?.value === "string" && effortOption.value.trim().length > 0
          ? effortOption.value.trim()
          : undefined;

      const agentOption = ctx.turnInput.modelSelection.options?.find(
        (opt) => opt.id === KIRO_AGENT_CONFIG_ID || opt.id === "agent",
      );
      const agent =
        typeof agentOption?.value === "string" && agentOption.value.trim().length > 0
          ? agentOption.value.trim()
          : undefined;

      const args = buildKiroCloudArgs({
        prompt: ctx.turnInput.message.text,
        model: ctx.turnInput.modelSelection.model,
        ...(repoSlug ? { repoSlug } : {}),
        ...(cloudBranch ? { branch: cloudBranch } : {}),
        resumeId: existingSessionId,
        ...(effort ? { effort } : {}),
        ...(agent ? { agent } : {}),
      });

      const assistantItemId = `${ctx.turnInput.providerThread.id}:turn:${ctx.turnInput.attemptId}:assistant`;
      const reasoningItemId = `${ctx.turnInput.providerThread.id}:turn:${ctx.turnInput.attemptId}:reasoning`;
      const assistantTextRef = yield* Ref.make("");
      const reasoningTextRef = yield* Ref.make("");
      const runErrorRef = yield* Ref.make<string | null>(null);
      const sessionIdRef = yield* Ref.make<string | null>(existingSessionId);

      const cliResult = yield* streamCloudCommandLines({
        command,
        args,
        ...(cwd ? { cwd } : {}),
        env: input.environment,
        operation: existingSessionId === null ? "kiro-cloud-launch" : "kiro-cloud-resume",
        provider: KIRO_DRIVER,
        // Per-line JSONL parser callback inside CloudCli.streamCloudCommandLines.
        onLine: Effect.fnUntraced(function* (line) {
          const parsedOption = decodeJsonUnknown(line);
          if (Option.isNone(parsedOption) || !isRecord(parsedOption.value)) return;
          const parsed = parsedOption.value;
          const recordType = (readString(parsed, "type") ?? "").toLowerCase();
          const data = isRecord(parsed["data"]) ? parsed["data"] : parsed;

          const discoveredSessionId =
            readString(data, "sessionId", "session_id", "conversationId") ??
            readString(parsed, "sessionId", "session_id", "conversationId");
          const metadata = extractKiroCloudMetadata(data, cloudBranch);
          const fallbackMetadata = hasCloudMetadata(metadata)
            ? metadata
            : extractKiroCloudMetadata(parsed, cloudBranch);

          if (discoveredSessionId) {
            yield* Ref.set(sessionIdRef, discoveredSessionId);
            yield* ctx.bindNativeThreadId(discoveredSessionId, fallbackMetadata);
          } else if (hasCloudMetadata(fallbackMetadata)) {
            const currentSessionId = yield* Ref.get(sessionIdRef);
            if (currentSessionId !== null) {
              yield* ctx.bindNativeThreadId(currentSessionId, fallbackMetadata);
            }
          }

          const usage =
            extractKiroUsage(data, recordType, DateTime.formatIso(yield* DateTime.now)) ??
            extractKiroUsage(parsed, recordType, DateTime.formatIso(yield* DateTime.now));
          if (usage !== undefined) {
            yield* ctx.updateTokenUsage(usage.tokenUsage);
            yield* ctx.updateContextUsage(usage.contextUsage);
          }

          if (recordType === "runerror" || recordType === "error") {
            const msg = readString(data, "message", "error") ?? "Kiro Cloud returned an error.";
            yield* Ref.set(runErrorRef, msg);
            return;
          }

          if (
            recordType === "assistant" ||
            recordType === "text" ||
            recordType === "delta" ||
            recordType === "message"
          ) {
            const delta = readRawString(data, "delta", "text", "content") ?? "";
            if (!delta) return;
            const nextText =
              data["delta"] !== undefined ? (yield* Ref.get(assistantTextRef)) + delta : delta;
            yield* Ref.set(assistantTextRef, nextText);
            yield* ctx.emitAssistantMessage({
              nativeItemId: assistantItemId,
              text: nextText,
              streaming: true,
            });
            return;
          }

          if (recordType === "thinking" || recordType === "reasoning") {
            const delta = readRawString(data, "delta", "text", "content") ?? "";
            if (!delta) return;
            const nextText =
              data["delta"] !== undefined ? (yield* Ref.get(reasoningTextRef)) + delta : delta;
            yield* Ref.set(reasoningTextRef, nextText);
            yield* ctx.emitReasoning({
              nativeItemId: reasoningItemId,
              text: nextText,
              streaming: true,
            });
            return;
          }

          if (
            recordType === "tool_use" ||
            recordType === "tool_call" ||
            recordType === "tool_result"
          ) {
            const toolId =
              readString(data, "id", "toolCallId", "toolUseId") ??
              `tool:${ctx.turnInput.attemptId}`;
            const toolName = readString(data, "name", "toolName") ?? "tool";
            const status =
              recordType === "tool_result"
                ? data["isError"] === true
                  ? ("failed" as const)
                  : ("completed" as const)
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
                input: data["input"] ?? data["arguments"] ?? {},
                ...(data["output"] !== undefined ? { output: data["output"] } : {}),
              }),
            });
          }
        }),
      });

      if (ctx.isInterrupted()) return;

      const stderrSession = KIRO_STDERR_SESSION_PATTERN.exec(cliResult.stderr)?.[1]?.trim();
      const stderrMetadata = extractKiroStderrMetadata(cliResult.stderr, cloudBranch);
      if (stderrSession) {
        yield* Ref.set(sessionIdRef, stderrSession);
        yield* ctx.bindNativeThreadId(stderrSession, stderrMetadata);
      } else if (hasCloudMetadata(stderrMetadata)) {
        const currentSessionId = yield* Ref.get(sessionIdRef);
        if (currentSessionId !== null) {
          yield* ctx.bindNativeThreadId(currentSessionId, stderrMetadata);
        }
      }

      const runError = yield* Ref.get(runErrorRef);
      if (runError !== null) {
        yield* ctx.failTurn(classifyKiroCloudFailure(runError, cliResult.stderr));
        return;
      }

      if (cliResult.exitCode !== 0) {
        yield* ctx.failTurn(
          classifyKiroCloudFailure(
            cliResult.stderr.trim() || `Kiro Cloud exited with code ${cliResult.exitCode}.`,
            cliResult.stderr,
          ),
        );
        return;
      }

      const reasoningText = yield* Ref.get(reasoningTextRef);
      if (reasoningText.length > 0) {
        yield* ctx.emitReasoning({
          nativeItemId: reasoningItemId,
          text: reasoningText,
          streaming: false,
        });
      }

      const assistantText = (yield* Ref.get(assistantTextRef)).trim();
      const resolvedSessionId = yield* Ref.get(sessionIdRef);
      const finalText =
        assistantText ||
        (resolvedSessionId
          ? `Kiro Cloud session \`${resolvedSessionId}\` completed.`
          : "Kiro Cloud run completed.");

      yield* ctx.emitAssistantMessage({
        nativeItemId: assistantItemId,
        text: finalText,
        streaming: false,
      });
    }),
  });
});

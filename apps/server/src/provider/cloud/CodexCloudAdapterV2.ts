import { ProviderDriverKind, type ProviderSetupError } from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { isCloudCliError, streamCloudCommandLines } from "@t3tools/provider-core/server/cloud/cli";
import {
  makeCloudCapabilities,
  makeCloudSessionAdapterV2,
} from "@t3tools/provider-core/server/cloud/session";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  buildCodexCloudArgs,
  buildCodexCloudSessionUrl,
  classifyCodexCloudFailure,
  CODEX_CLOUD_MCP_BEARER_ENV_VAR,
  extractPrUrlFromText,
  parseCodexCloudJsonlLine,
  projectCodexCloudItem,
  toCodexCloudContextUsage,
  toCodexCloudTokenUsage,
} from "./codexCloudJsonl.ts";

const CODEX_CLOUD_CAPABILITIES = makeCloudCapabilities({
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
  planning: {
    emitsTodoList: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "none",
    nativeItemIds: "strong",
    nativeRequestIds: "none",
  },
});

export type CodexCloudAdapterEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost;

const CODEX_DRIVER = ProviderDriverKind.make("codex");

export function sanitizeCodexCloudEnv(
  env: NodeJS.ProcessEnv,
  explicitVarNames: ReadonlySet<string> = new Set(),
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      (upper === "OPENAI_API_KEY" || upper === CODEX_CLOUD_MCP_BEARER_ENV_VAR) &&
      !explicitVarNames.has(upper)
    ) {
      continue;
    }
    next[key] = value;
  }
  return next;
}

export const makeCodexCloudAdapterV2 = Effect.fn("CodexCloudAdapterV2.make")(function* (input: {
  readonly instanceId: ProviderAdapter.ProviderAdapter["Service"]["instanceId"];
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly explicitEnvVarNames?: ReadonlySet<string>;
  readonly resolveRuntime?: Effect.Effect<
    { readonly binaryPath: string; readonly environment: NodeJS.ProcessEnv },
    ProviderSetupError,
    Scope.Scope
  >;
}): Effect.fn.Return<ProviderAdapter.ProviderAdapter["Service"], never, CodexCloudAdapterEnv> {
  const host = yield* ProviderHost.ProviderHost;
  const fallbackCommand = input.binaryPath || "codex";
  const fallbackEnv = sanitizeCodexCloudEnv(input.environment, input.explicitEnvVarNames);

  return yield* makeCloudSessionAdapterV2({
    instanceId: input.instanceId,
    driver: CODEX_DRIVER,
    capabilities: CODEX_CLOUD_CAPABILITIES,
    planSelectionTransition: ({ current, target }) =>
      current.model !== target.model
        ? { type: "create_with_handoff" }
        : { type: "apply_on_next_turn" },
    classifyError: (error) => {
      if (isCloudCliError(error)) {
        return classifyCodexCloudFailure(error.message);
      }
      return classifyCodexCloudFailure(error instanceof Error ? error.message : String(error));
    },
    runTurn: Effect.fn("CodexCloudAdapterV2.runTurn")(function* (ctx) {
      const cloudThreadId = ctx.providerThread().nativeThreadRef?.nativeId ?? null;
      const lockedModel = ctx.providerThread().nativeMetadata?.modelSelection?.model;
      if (
        cloudThreadId !== null &&
        lockedModel !== undefined &&
        lockedModel !== ctx.turnInput.modelSelection.model
      ) {
        yield* ctx.failTurn(
          makeProviderFailure({
            class: "validation_error",
            message:
              "Codex Cloud resume keeps the thread's saved model and environment. Start a new thread to change models.",
            retryable: false,
          }),
        );
        return;
      }

      let command = fallbackCommand;
      let codexEnv = fallbackEnv;
      if (input.resolveRuntime !== undefined) {
        const runtimeExit = yield* Effect.exit(Effect.scoped(input.resolveRuntime));
        if (Exit.isFailure(runtimeExit)) {
          const squashed = Cause.squash(runtimeExit.cause);
          const failureMessage =
            typeof squashed === "object" &&
            squashed !== null &&
            "detail" in squashed &&
            typeof squashed.detail === "string"
              ? squashed.detail
              : squashed instanceof Error
                ? squashed.message
                : Cause.pretty(runtimeExit.cause);
          yield* ctx.failTurn(
            makeProviderFailure({
              class: "validation_error",
              message: failureMessage || "Could not resolve Codex runtime for cloud execution.",
              retryable: false,
            }),
          );
          return;
        }
        command = runtimeExit.value.binaryPath || fallbackCommand;
        codexEnv = sanitizeCodexCloudEnv(runtimeExit.value.environment, input.explicitEnvVarNames);
      }

      const imagePaths = ctx.turnInput.message.attachments.flatMap((attachment) => {
        if (attachment.type !== "image") return [];
        const resolved = host.resolveAttachmentPath(attachment);
        return resolved === null ? [] : [resolved];
      });

      const reasoningEffort = getModelSelectionStringOptionValue(
        ctx.turnInput.modelSelection,
        "reasoningEffort",
      );
      const rawServiceTier = getModelSelectionStringOptionValue(
        ctx.turnInput.modelSelection,
        "serviceTier",
      );
      const fastMode = getModelSelectionBooleanOptionValue(
        ctx.turnInput.modelSelection,
        "fastMode",
      );
      const serviceTier = rawServiceTier ?? (fastMode === true ? "fast" : undefined);

      const cloudBranch = ctx.cloudBranch;
      const prompt =
        cloudThreadId === null && cloudBranch && !ctx.turnInput.message.text.includes(cloudBranch)
          ? `[Target git branch: ${cloudBranch}]\n\n${ctx.turnInput.message.text}`
          : ctx.turnInput.message.text;

      const mcpSession = yield* ctx.readMcpSession();
      const mcpRemoteEndpoint = mcpSession?.remoteEndpoint?.trim();
      const mcpBearerToken =
        mcpRemoteEndpoint && mcpSession
          ? mcpSession.authorizationHeader.replace(/^Bearer\s+/i, "").trim()
          : "";
      const hasRemoteMcp = Boolean(mcpRemoteEndpoint && mcpBearerToken);
      const turnEnv: NodeJS.ProcessEnv = hasRemoteMcp
        ? { ...codexEnv, [CODEX_CLOUD_MCP_BEARER_ENV_VAR]: mcpBearerToken }
        : codexEnv;

      const args = buildCodexCloudArgs({
        cloudThreadId,
        prompt,
        model: ctx.turnInput.modelSelection.model,
        cloudEnvironment: ctx.turnInput.runtimePolicy.cloudExecution?.environmentId ?? "",
        reasoningEffort,
        serviceTier,
        ...(hasRemoteMcp ? { mcpRemoteEndpoint } : {}),
        imagePaths,
      });

      const sawTurnCompleted = yield* Ref.make(false);
      const turnFailedRef = yield* Ref.make<string | null>(null);
      const streamErrorRef = yield* Ref.make<string | null>(null);
      const activeThreadIdRef = yield* Ref.make<string | null>(cloudThreadId);
      const discoveredUrlRef = yield* Ref.make<string | undefined>(
        ctx.providerThread().nativeMetadata?.cloudSessionUrl,
      );
      const discoveredBranchRef = yield* Ref.make<string | undefined>(cloudBranch);
      const discoveredPrUrlRef = yield* Ref.make<string | undefined>(
        ctx.providerThread().nativeMetadata?.cloudPrUrl,
      );

      const syncNativeMetadata = Effect.fn("CodexCloudAdapterV2.syncNativeMetadata")(function* (
        nativeId: string,
        update: { readonly url?: string; readonly branch?: string; readonly prUrl?: string } = {},
      ) {
        yield* Ref.set(activeThreadIdRef, nativeId);
        const url =
          update.url ??
          (yield* Ref.get(discoveredUrlRef)) ??
          buildCodexCloudSessionUrl(nativeId, codexEnv);
        const branch = update.branch ?? (yield* Ref.get(discoveredBranchRef));
        const prUrl = update.prUrl ?? (yield* Ref.get(discoveredPrUrlRef));
        yield* Ref.set(discoveredUrlRef, url);
        if (branch) yield* Ref.set(discoveredBranchRef, branch);
        if (prUrl) yield* Ref.set(discoveredPrUrlRef, prUrl);
        yield* ctx.bindNativeThreadId(nativeId, {
          url,
          ...(branch ? { branch } : {}),
          ...(prUrl ? { prUrl } : {}),
        });
      });

      const cliResult = yield* streamCloudCommandLines({
        command,
        args,
        ...(ctx.turnInput.runtimePolicy.cwd ? { cwd: ctx.turnInput.runtimePolicy.cwd } : {}),
        env: turnEnv,
        provider: CODEX_DRIVER,
        operation: cloudThreadId === null ? "codex-cloud-exec" : "codex-cloud-resume",
        /* Invoked per JSONL stdout line inside streamCloudCommandLines; runTurn owns the span. */
        onLine: Effect.fnUntraced(function* (line) {
          const event = parseCodexCloudJsonlLine(line);
          if (event === null) return;
          if (event.type === "thread.started") {
            yield* syncNativeMetadata(event.threadId, {
              ...(event.url ? { url: event.url } : {}),
              ...(event.branch ? { branch: event.branch } : {}),
              ...(event.prUrl ? { prUrl: event.prUrl } : {}),
            });
            return;
          }
          if (event.type === "turn.failed") {
            yield* Ref.set(turnFailedRef, event.message);
            return;
          }
          if (event.type === "error") {
            yield* Ref.set(streamErrorRef, event.message);
            return;
          }
          if (event.type === "turn.completed") {
            yield* Ref.set(sawTurnCompleted, true);
            yield* Ref.set(streamErrorRef, null);
            const activeId = yield* Ref.get(activeThreadIdRef);
            if (activeId !== null && (event.url || event.branch || event.prUrl)) {
              yield* syncNativeMetadata(activeId, {
                ...(event.url ? { url: event.url } : {}),
                ...(event.branch ? { branch: event.branch } : {}),
                ...(event.prUrl ? { prUrl: event.prUrl } : {}),
              });
            }
            const updatedAtIso = DateTime.formatIso(yield* DateTime.now);
            const usage = toCodexCloudTokenUsage(event.usage, updatedAtIso);
            if (usage !== undefined) {
              yield* ctx.updateTokenUsage(usage);
            }
            const contextUsage = toCodexCloudContextUsage(event.usage);
            if (contextUsage !== undefined) {
              yield* ctx.updateContextUsage(contextUsage);
            }
            return;
          }
          if (
            event.type === "item.started" ||
            event.type === "item.updated" ||
            event.type === "item.completed"
          ) {
            const projected = projectCodexCloudItem(event.type, event.item);
            if (projected === null) return;
            if (projected.kind === "assistant_message") {
              const detectedPr = extractPrUrlFromText(projected.text);
              const activeId = yield* Ref.get(activeThreadIdRef);
              if (detectedPr && activeId !== null) {
                yield* syncNativeMetadata(activeId, { prUrl: detectedPr });
              }
              yield* ctx.emitAssistantMessage({
                nativeItemId: projected.nativeItemId,
                text: projected.text,
                streaming: projected.streaming,
              });
            } else if (projected.kind === "reasoning") {
              yield* ctx.emitReasoning({
                nativeItemId: projected.nativeItemId,
                text: projected.text,
                streaming: projected.streaming,
              });
            } else {
              if (event.type === "item.completed") {
                const rawOutput =
                  typeof event.item["aggregated_output"] === "string"
                    ? event.item["aggregated_output"]
                    : undefined;
                const detectedPr = extractPrUrlFromText(rawOutput);
                const activeId = yield* Ref.get(activeThreadIdRef);
                if (detectedPr && activeId !== null) {
                  yield* syncNativeMetadata(activeId, { prUrl: detectedPr });
                }
              }
              yield* ctx.emitTurnItem({
                nativeItemId: projected.nativeItemId,
                nodeKind: projected.nodeKind,
                item: projected.build,
              });
            }
          }
        }),
      });

      if (ctx.isInterrupted()) return;
      const activeId = yield* Ref.get(activeThreadIdRef);
      if (activeId !== null) {
        yield* syncNativeMetadata(activeId);
      }
      const turnFailed = yield* Ref.get(turnFailedRef);
      const streamError = yield* Ref.get(streamErrorRef);
      const completed = yield* Ref.get(sawTurnCompleted);
      const failureMessage = turnFailed ?? streamError;
      if (failureMessage !== null) {
        yield* ctx.failTurn(classifyCodexCloudFailure(failureMessage, cliResult.stderr));
        return;
      }
      if (cliResult.exitCode !== 0 || !completed) {
        const fallback =
          !completed && cliResult.exitCode === 0
            ? "Stream disconnected before Codex Cloud finished the turn."
            : `Codex Cloud exited with code ${cliResult.exitCode}.`;
        yield* ctx.failTurn(classifyCodexCloudFailure(fallback, cliResult.stderr));
      }
    }),
  });
});

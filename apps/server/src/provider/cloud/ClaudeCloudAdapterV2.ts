import {
  ProviderDriverKind,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderFailure,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CloudCliError,
  isCloudCliError,
  runCloudCommand,
} from "@t3tools/provider-core/server/cloud/cli";
import {
  makeCloudCapabilities,
  makeCloudSessionAdapterV2,
} from "@t3tools/provider-core/server/cloud/session";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import type * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { runCloudPtyCommand } from "./CloudCli.ts";
import {
  buildClaudeCloudFollowupArgs,
  buildClaudeCloudLaunchArgs,
  buildClaudeCloudMcpConfigJson,
  buildClaudeCloudSessionUrl,
  buildClaudeTranscriptControlInput,
  classifyClaudeCloudFailure,
  extractClaudePrUrl,
  parseClaudeCloudFollowupJson,
  parseClaudeCloudLaunchOutput,
  parseClaudeTranscriptControlOutput,
  sanitizeClaudeCloudEnv,
  toClaudeCloudContextUsage,
  toClaudeCloudTokenUsage,
  type ClaudeTranscriptEntry,
} from "./ClaudeCloudProtocol.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CLAUDE_CLOUD_TURN_TIMEOUT_MS = 180_000;
const CLAUDE_TRANSCRIPT_TIMEOUT_MS = 15_000;
const FIRST_RUN_THEME_ERROR =
  "Run `claude` once in a terminal to complete first-run setup before using Claude Cloud.";

const CLAUDE_CLOUD_CAPABILITIES = makeCloudCapabilities({
  threads: {
    canReadThreadSnapshot: true,
  },
  turns: {
    terminalStatusQuality: "weak",
  },
  tools: {
    supportsMcpTools: true,
  },
});

export type ClaudeCloudAdapterEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | PtyAdapter.PtyAdapter
  | IdAllocator.IdAllocatorV2;

function withEphemeralMcpConfig<A, E, R>(
  mcp: McpProviderSessionConfig | undefined,
  fsOption: Option.Option<FileSystem.FileSystem>,
  pathOption: Option.Option<Path.Path>,
  use: (mcpConfigPath: string | undefined) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  const remoteEndpoint = mcp?.remoteEndpoint?.trim();
  const authorizationHeader = mcp?.authorizationHeader;
  if (!remoteEndpoint || !authorizationHeader || Option.isNone(fsOption)) return use(undefined);
  const fs = fsOption.value;
  const joinPath = Option.isSome(pathOption)
    ? (dir: string, file: string) => pathOption.value.join(dir, file)
    : (dir: string, file: string) => `${dir}/${file}`;
  return Effect.scoped(
    Effect.gen(function* () {
      const configPath = yield* Effect.acquireRelease(
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectory({ prefix: "t3-claude-cloud-mcp-" });
          yield* fs.chmod(dir, 0o700).pipe(Effect.ignore);
          const filePath = joinPath(dir, "mcp.json");
          yield* fs.writeFileString(
            filePath,
            buildClaudeCloudMcpConfigJson({
              remoteEndpoint,
              authorizationHeader,
            }),
            { mode: 0o600 },
          );
          yield* fs.chmod(filePath, 0o600).pipe(Effect.ignore);
          return { dir, filePath };
        }),
        ({ dir, filePath }) =>
          fs
            .remove(filePath, { force: true })
            .pipe(
              Effect.ignore,
              Effect.andThen(fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)),
            ),
      ).pipe(
        Effect.map(({ filePath }) => filePath),
        Effect.orElseSucceed(() => undefined),
      );
      return yield* use(configPath);
    }),
  );
}

const fetchClaudeCloudTranscript = Effect.fn("ClaudeCloudAdapterV2.fetchTranscript")(
  function* (input: {
    readonly command: string;
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly sessionId: string;
  }): Effect.fn.Return<
    ReadonlyArray<ClaudeTranscriptEntry>,
    CloudCliError | ProviderAdapter.ProviderAdapterProtocolError,
    ChildProcessSpawner.ChildProcessSpawner
  > {
    const result = yield* runCloudCommand({
      command: input.command,
      args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
      ...(input.cwd ? { cwd: input.cwd } : {}),
      env: input.env,
      provider: CLAUDE_DRIVER,
      stdinText: buildClaudeTranscriptControlInput(input.sessionId),
      timeoutMs: CLAUDE_TRANSCRIPT_TIMEOUT_MS,
      operation: "claude-cloud-transcript",
    });
    if (result.exitCode !== 0) {
      return yield* new CloudCliError({
        operation: "claude-cloud-transcript",
        provider: CLAUDE_DRIVER,
        stage: "non_zero_exit",
        command: input.command,
        exitCode: result.exitCode,
      });
    }
    const parsed = parseClaudeTranscriptControlOutput(result.stdout);
    if (!parsed.ok) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_DRIVER,
        detail: parsed.error,
      });
    }
    return parsed.entries;
  },
);

export const makeClaudeCloudAdapterV2 = Effect.fn("ClaudeCloudAdapterV2.make")(function* (input: {
  readonly instanceId: ProviderAdapter.ProviderAdapter["Service"]["instanceId"];
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly explicitEnvVarNames?: ReadonlySet<string>;
}): Effect.fn.Return<ProviderAdapter.ProviderAdapter["Service"], never, ClaudeCloudAdapterEnv> {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const command = input.binaryPath || "claude";
  const claudeEnv = sanitizeClaudeCloudEnv(input.environment, input.explicitEnvVarNames);
  const transcriptWatermarkRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

  return yield* makeCloudSessionAdapterV2({
    instanceId: input.instanceId,
    driver: CLAUDE_DRIVER,
    capabilities: CLAUDE_CLOUD_CAPABILITIES,
    planSelectionTransition: ({ current, target }) =>
      current.model !== target.model
        ? { type: "create_with_handoff" }
        : { type: "apply_on_next_turn" },
    classifyError: (error) => {
      if (isCloudCliError(error)) {
        return classifyClaudeCloudFailure(error.message);
      }
      return classifyClaudeCloudFailure(error instanceof Error ? error.message : String(error));
    },
    readThreadSnapshot: Effect.fn("ClaudeCloudAdapterV2.readThreadSnapshot")(
      function* (snapshotInput) {
        const sessionId = snapshotInput.providerThread.nativeThreadRef?.nativeId;
        if (!sessionId) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_DRIVER,
            detail: "Claude Cloud thread has no native cloud session ID yet",
          });
        }
        const entries = yield* fetchClaudeCloudTranscript({
          command,
          env: claudeEnv,
          sessionId,
        });
        const now = yield* DateTime.now;
        const threadId = snapshotInput.providerThread.appThreadId;
        if (threadId === null) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_DRIVER,
            detail: "Claude Cloud provider thread has no owning app thread ID",
          });
        }
        const messages: ReadonlyArray<OrchestrationV2ConversationMessage> = entries.map(
          (entry, index) => ({
            id: idAllocator.derive.messageFromProviderItem({
              driver: CLAUDE_DRIVER,
              nativeItemId: `${sessionId}:snapshot:${index}`,
            }),
            threadId,
            runId: null,
            nodeId: null,
            role: entry.role,
            text: entry.text,
            attachments: [],
            streaming: false,
            createdBy: entry.role === "assistant" ? "agent" : "user",
            creationSource: "provider",
            createdAt: now,
            updatedAt: now,
          }),
        );
        return {
          providerThread: {
            ...snapshotInput.providerThread,
            status: "idle" as const,
            updatedAt: now,
          },
          messages,
          runtimeRequests: [],
        };
      },
    ),
    runTurn: Effect.fn("ClaudeCloudAdapterV2.runTurn")(function* (ctx) {
      const cwd = ctx.turnInput.runtimePolicy.cwd ?? ".";
      const existingSessionId = ctx.providerThread().nativeThreadRef?.nativeId ?? null;
      const lockedModel = ctx.providerThread().nativeMetadata?.modelSelection?.model;
      if (
        existingSessionId !== null &&
        lockedModel !== undefined &&
        lockedModel !== ctx.turnInput.modelSelection.model
      ) {
        yield* ctx.failTurn(
          makeProviderFailure({
            class: "validation_error",
            message:
              "Claude Cloud sessions keep their initial model. Start a new thread to change models.",
            retryable: false,
          }),
        );
        return;
      }

      const effort = getModelSelectionStringOptionValue(ctx.turnInput.modelSelection, "effort");
      const interactionMode = ctx.interactionMode;
      const cloudBranch = ctx.cloudBranch;
      const mcpSession = yield* ctx.readMcpSession();

      if (existingSessionId === null) {
        const launchPrompt =
          cloudBranch && !ctx.turnInput.message.text.includes(cloudBranch)
            ? `[Target git branch: ${cloudBranch}]\n\n${ctx.turnInput.message.text}`
            : ctx.turnInput.message.text;
        type ClaudeLaunchOutcome =
          | {
              readonly kind: "session";
              readonly sessionId: string;
              readonly url?: string;
              readonly branch?: string;
              readonly prUrl?: string;
            }
          | { readonly kind: "failure"; readonly failure: OrchestrationV2ProviderFailure };
        const launched = yield* withEphemeralMcpConfig(
          mcpSession,
          fsOption,
          pathOption,
          (mcpConfigPath) =>
            runCloudPtyCommand<ClaudeLaunchOutcome>({
              command,
              args: buildClaudeCloudLaunchArgs({
                cloudEnvironment: ctx.turnInput.runtimePolicy.cloudExecution?.environmentId ?? "",
                model: ctx.turnInput.modelSelection.model,
                effort,
                interactionMode,
                mcpConfigPath,
                prompt: launchPrompt,
              }),
              cwd,
              env: claudeEnv,
              timeoutMs: CLAUDE_CLOUD_TURN_TIMEOUT_MS,
              operation: "claude-cloud-launch",
              onData: (_chunk, ptyCtx) => {
                const parsed = parseClaudeCloudLaunchOutput(ptyCtx.rawOutput(), {
                  echoedPrompt: launchPrompt,
                  requireCompleteLine: true,
                });
                if (parsed.kind === "theme_picker") {
                  ptyCtx.succeed({
                    kind: "failure",
                    failure: classifyClaudeCloudFailure(FIRST_RUN_THEME_ERROR),
                  });
                  return;
                }
                if (parsed.kind === "error") {
                  ptyCtx.succeed({
                    kind: "failure",
                    failure: classifyClaudeCloudFailure(parsed.message),
                  });
                  return;
                }
                if (parsed.kind === "session") {
                  ptyCtx.succeed({
                    kind: "session",
                    sessionId: parsed.sessionId,
                    ...(parsed.url ? { url: parsed.url } : {}),
                    ...(parsed.branch ? { branch: parsed.branch } : {}),
                    ...(parsed.prUrl ? { prUrl: parsed.prUrl } : {}),
                  });
                }
              },
              onExit: (event, ptyCtx) => {
                const parsed = parseClaudeCloudLaunchOutput(ptyCtx.rawOutput(), {
                  echoedPrompt: launchPrompt,
                });
                if (parsed.kind === "session") {
                  ptyCtx.succeed({
                    kind: "session",
                    sessionId: parsed.sessionId,
                    ...(parsed.url ? { url: parsed.url } : {}),
                    ...(parsed.branch ? { branch: parsed.branch } : {}),
                    ...(parsed.prUrl ? { prUrl: parsed.prUrl } : {}),
                  });
                  return;
                }
                if (parsed.kind === "theme_picker") {
                  ptyCtx.succeed({
                    kind: "failure",
                    failure: classifyClaudeCloudFailure(FIRST_RUN_THEME_ERROR),
                  });
                  return;
                }
                const rawMessage =
                  parsed.kind === "error"
                    ? parsed.message
                    : `Claude Cloud exited before returning a session ID (exit code ${event.exitCode}).`;
                ptyCtx.succeed({
                  kind: "failure",
                  failure: classifyClaudeCloudFailure(rawMessage, ptyCtx.strippedOutput()),
                });
              },
            }),
        );

        if (ctx.isInterrupted()) return;
        if (launched.kind === "failure") {
          yield* ctx.failTurn(launched.failure);
          return;
        }
        const sessionUrl = launched.url ?? buildClaudeCloudSessionUrl(launched.sessionId);
        const resolvedBranch = launched.branch ?? cloudBranch;
        yield* ctx.bindNativeThreadId(launched.sessionId, {
          url: sessionUrl,
          ...(resolvedBranch ? { branch: resolvedBranch } : {}),
          ...(launched.prUrl ? { prUrl: launched.prUrl } : {}),
        });

        const transcript = yield* fetchClaudeCloudTranscript({
          command,
          cwd,
          env: claudeEnv,
          sessionId: launched.sessionId,
        }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ClaudeTranscriptEntry>));
        if (transcript.length > 0) {
          yield* Ref.update(transcriptWatermarkRef, (prev) => {
            const next = new Map(prev);
            next.set(launched.sessionId, transcript.length);
            return next;
          });
        }
        const latestAssistant = [...transcript]
          .reverse()
          .find((entry) => entry.role === "assistant")?.text;
        const detectedPrUrl = launched.prUrl ?? extractClaudePrUrl(latestAssistant);
        if (detectedPrUrl && detectedPrUrl !== launched.prUrl) {
          yield* ctx.bindNativeThreadId(launched.sessionId, {
            url: sessionUrl,
            ...(resolvedBranch ? { branch: resolvedBranch } : {}),
            prUrl: detectedPrUrl,
          });
        }
        const fallbackMessage = launched.url
          ? `Started Claude Cloud session \`${launched.sessionId}\`: ${launched.url}`
          : `Started Claude Cloud session \`${launched.sessionId}\`.`;
        yield* ctx.emitAssistantMessage({
          nativeItemId: `${launched.sessionId}:turn:${ctx.turnInput.attemptId}`,
          text: latestAssistant ?? fallbackMessage,
          streaming: false,
        });
        return;
      }

      const followupResult = yield* withEphemeralMcpConfig(
        mcpSession,
        fsOption,
        pathOption,
        (mcpConfigPath) =>
          runCloudCommand({
            command,
            args: buildClaudeCloudFollowupArgs({
              sessionId: existingSessionId,
              effort,
              interactionMode,
              mcpConfigPath,
            }),
            cwd,
            env: claudeEnv,
            provider: CLAUDE_DRIVER,
            stdinText: ctx.turnInput.message.text,
            timeoutMs: CLAUDE_CLOUD_TURN_TIMEOUT_MS,
            operation: "claude-cloud-followup",
          }),
      );

      if (ctx.isInterrupted()) return;
      const parsedFollowup = parseClaudeCloudFollowupJson(followupResult.stdout);
      if (followupResult.exitCode !== 0 || parsedFollowup === null || !parsedFollowup.ok) {
        const message =
          parsedFollowup?.error ??
          (followupResult.stderr.trim() ||
            `Claude Cloud follow-up failed (exit code ${followupResult.exitCode}).`);
        yield* ctx.failTurn(classifyClaudeCloudFailure(message, followupResult.stderr));
        return;
      }

      const resolvedSessionId = parsedFollowup.sessionId ?? existingSessionId;
      const resolvedUrl =
        parsedFollowup.url ??
        ctx.providerThread().nativeMetadata?.cloudSessionUrl ??
        buildClaudeCloudSessionUrl(resolvedSessionId);
      const resolvedBranch = parsedFollowup.branch ?? cloudBranch;
      const resolvedPrUrl = parsedFollowup.prUrl ?? ctx.providerThread().nativeMetadata?.cloudPrUrl;

      yield* ctx.bindNativeThreadId(resolvedSessionId, {
        url: resolvedUrl,
        ...(resolvedBranch ? { branch: resolvedBranch } : {}),
        ...(resolvedPrUrl ? { prUrl: resolvedPrUrl } : {}),
      });

      if (parsedFollowup.usage) {
        const updatedAtIso = DateTime.formatIso(yield* DateTime.now);
        const tokenUsage = toClaudeCloudTokenUsage(parsedFollowup.usage, updatedAtIso);
        if (tokenUsage !== undefined) {
          yield* ctx.updateTokenUsage(tokenUsage);
        }
        const contextUsage = toClaudeCloudContextUsage(parsedFollowup.usage);
        if (contextUsage !== undefined) {
          yield* ctx.updateContextUsage(contextUsage);
        }
      }

      let replyText = parsedFollowup.result?.trim() ?? "";
      if (replyText.length === 0) {
        const transcript = yield* fetchClaudeCloudTranscript({
          command,
          cwd,
          env: claudeEnv,
          sessionId: resolvedSessionId,
        }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ClaudeTranscriptEntry>));
        const watermark = (yield* Ref.get(transcriptWatermarkRef)).get(resolvedSessionId) ?? 0;
        const trimmedPrompt = ctx.turnInput.message.text.trim();
        let sliceForTurn =
          watermark > 0 && transcript.length > watermark
            ? transcript.slice(watermark)
            : watermark === 0
              ? transcript
              : [];
        if (trimmedPrompt.length > 0 && sliceForTurn.length > 0) {
          const matchedUserIndex = sliceForTurn.findLastIndex(
            (entry) => entry.role === "user" && entry.text.trim() === trimmedPrompt,
          );
          if (matchedUserIndex !== -1) {
            sliceForTurn = sliceForTurn.slice(matchedUserIndex + 1);
          } else if (watermark === 0 || sliceForTurn.some((entry) => entry.role === "user")) {
            sliceForTurn = [];
          }
        }
        replyText =
          [...sliceForTurn].reverse().find((entry) => entry.role === "assistant")?.text ?? "";
        if (transcript.length > watermark) {
          yield* Ref.update(transcriptWatermarkRef, (prev) => {
            const next = new Map(prev);
            next.set(resolvedSessionId, transcript.length);
            return next;
          });
        }
      }
      const detectedPrUrl = resolvedPrUrl ?? extractClaudePrUrl(replyText);
      if (detectedPrUrl && detectedPrUrl !== resolvedPrUrl) {
        yield* ctx.bindNativeThreadId(resolvedSessionId, {
          url: resolvedUrl,
          ...(resolvedBranch ? { branch: resolvedBranch } : {}),
          prUrl: detectedPrUrl,
        });
      }
      if (replyText.length === 0) {
        replyText = parsedFollowup.url
          ? `Sent follow-up to Claude Cloud session \`${resolvedSessionId}\`: ${parsedFollowup.url}`
          : `Sent follow-up to Claude Cloud session \`${resolvedSessionId}\`.`;
      }
      yield* ctx.emitAssistantMessage({
        nativeItemId: `${resolvedSessionId}:turn:${ctx.turnInput.attemptId}`,
        text: replyText,
        streaming: false,
      });
    }),
  });
});

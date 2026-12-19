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
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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
  toClaudeCloudUsagePayloads,
  type ClaudeCloudLaunchParse,
  type ClaudeTranscriptEntry,
} from "./ClaudeCloudProtocol.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const TURN_TIMEOUT_MS = 180_000;
const TRANSCRIPT_TIMEOUT_MS = 15_000;
const FIRST_RUN_THEME_ERROR =
  "Run `claude` once in a terminal to complete first-run setup before using Claude Cloud.";
const CLAUDE_CLOUD_CAPABILITIES = makeCloudCapabilities({
  threads: { canReadThreadSnapshot: true },
  turns: { terminalStatusQuality: "weak" },
  tools: { supportsMcpTools: true },
});

export type ClaudeCloudAdapterEnv = ChildProcessSpawner.ChildProcessSpawner;

type LaunchOutcome =
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly url?: string;
      readonly branch?: string;
      readonly prUrl?: string;
    }
  | { readonly kind: "failure"; readonly failure: OrchestrationV2ProviderFailure };

function toLaunchOutcome(
  parsed: ClaudeCloudLaunchParse,
  fallback?: { readonly exitCode: number; readonly strippedOutput: string },
): LaunchOutcome | undefined {
  if (parsed.kind === "session") {
    const { strippedOutput: _, ...session } = parsed;
    return session;
  }
  if (parsed.kind === "theme_picker") {
    return { kind: "failure", failure: classifyClaudeCloudFailure(FIRST_RUN_THEME_ERROR) };
  }
  if (parsed.kind === "error") {
    return {
      kind: "failure",
      failure: classifyClaudeCloudFailure(parsed.message, fallback?.strippedOutput),
    };
  }
  if (!fallback) return undefined;
  return {
    kind: "failure",
    failure: classifyClaudeCloudFailure(
      `Claude Cloud exited before returning a session ID (exit code ${fallback.exitCode}).`,
      fallback.strippedOutput,
    ),
  };
}

const fetchTranscript = Effect.fn("ClaudeCloudAdapterV2.fetchTranscript")(function* (input: {
  readonly command: string;
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionId: string;
}) {
  const res = yield* runCloudCommand({
    command: input.command,
    args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
    ...(input.cwd ? { cwd: input.cwd } : {}),
    env: input.env,
    provider: CLAUDE_DRIVER,
    stdinText: buildClaudeTranscriptControlInput(input.sessionId),
    timeoutMs: TRANSCRIPT_TIMEOUT_MS,
    operation: "claude-cloud-transcript",
  });
  if (res.exitCode !== 0) {
    return yield* new CloudCliError({
      operation: "claude-cloud-transcript",
      provider: CLAUDE_DRIVER,
      stage: "non_zero_exit",
      command: input.command,
      exitCode: res.exitCode,
    });
  }
  const parsed = parseClaudeTranscriptControlOutput(res.stdout);
  if (!parsed.ok) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_DRIVER,
      detail: parsed.error,
    });
  }
  return parsed.entries;
});

function sliceTurnTranscript(
  transcript: ReadonlyArray<ClaudeTranscriptEntry>,
  watermark: number,
  prompt: string,
): string {
  let slice =
    watermark > 0 && transcript.length > watermark
      ? transcript.slice(watermark)
      : watermark === 0
        ? transcript
        : [];
  const trimmed = prompt.trim();
  if (trimmed && slice.length > 0) {
    const idx = slice.findLastIndex((e) => e.role === "user" && e.text.trim() === trimmed);
    slice =
      idx !== -1
        ? slice.slice(idx + 1)
        : watermark === 0 || slice.some((e) => e.role === "user")
          ? []
          : slice;
  }
  return [...slice].reverse().find((e) => e.role === "assistant")?.text ?? "";
}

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

export const makeClaudeCloudAdapterV2 = Effect.fn("ClaudeCloudAdapterV2.make")(function* (input: {
  readonly instanceId: ProviderAdapter.ProviderAdapter["Service"]["instanceId"];
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly explicitEnvVarNames?: ReadonlySet<string>;
}): Effect.fn.Return<ProviderAdapter.ProviderAdapter["Service"], never, ClaudeCloudAdapterEnv> {
  const alloc = yield* Effect.serviceOption(IdAllocator.IdAllocatorV2);
  const derive = Option.isSome(alloc) ? alloc.value.derive : IdAllocator.derive;
  const ptyOption = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const command = input.binaryPath || "claude";
  const claudeEnv = sanitizeClaudeCloudEnv(input.environment, input.explicitEnvVarNames);
  const watermarkRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const setWatermark = (id: string, len: number) =>
    Ref.update(watermarkRef, (prev) => new Map(prev).set(id, len));
  const safeTranscript = (sessionId: string, cwd: string) =>
    fetchTranscript({ command, cwd, env: claudeEnv, sessionId }).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<ClaudeTranscriptEntry>),
    );

  return yield* makeCloudSessionAdapterV2({
    instanceId: input.instanceId,
    driver: CLAUDE_DRIVER,
    capabilities: CLAUDE_CLOUD_CAPABILITIES,
    planSelectionTransition: ({ current, target }) =>
      current.model !== target.model
        ? { type: "create_with_handoff" }
        : { type: "apply_on_next_turn" },
    classifyError: (err) =>
      classifyClaudeCloudFailure(
        isCloudCliError(err) ? err.message : err instanceof Error ? err.message : String(err),
      ),
    readThreadSnapshot: Effect.fn("ClaudeCloudAdapterV2.readThreadSnapshot")(function* (snap) {
      const sessionId = snap.providerThread.nativeThreadRef?.nativeId;
      const threadId = snap.providerThread.appThreadId;
      if (!sessionId || !threadId) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_DRIVER,
          detail: !sessionId
            ? "Claude Cloud thread has no native cloud session ID yet"
            : "Claude Cloud provider thread has no owning app thread ID",
        });
      }
      const entries = yield* fetchTranscript({ command, env: claudeEnv, sessionId });
      const now = yield* DateTime.now;
      return {
        providerThread: { ...snap.providerThread, status: "idle" as const, updatedAt: now },
        messages: entries.map((e, idx): OrchestrationV2ConversationMessage => ({
          id: derive.messageFromProviderItem({
            driver: CLAUDE_DRIVER,
            nativeItemId: `${sessionId}:snapshot:${idx}`,
          }),
          threadId,
          runId: null,
          nodeId: null,
          role: e.role,
          text: e.text,
          attachments: [],
          streaming: false,
          createdBy: e.role === "assistant" ? "agent" : "user",
          creationSource: "provider",
          createdAt: now,
          updatedAt: now,
        })),
        runtimeRequests: [],
      };
    }),
    runTurn: Effect.fn("ClaudeCloudAdapterV2.runTurn")(function* (ctx) {
      const cwd = ctx.turnInput.runtimePolicy.cwd ?? ".";
      const existingSessionId = ctx.providerThread().nativeThreadRef?.nativeId ?? null;
      const lockedModel = ctx.providerThread().nativeMetadata?.modelSelection?.model;
      if (existingSessionId && lockedModel && lockedModel !== ctx.turnInput.modelSelection.model) {
        return yield* ctx.failTurn(
          makeProviderFailure({
            class: "validation_error",
            message:
              "Claude Cloud sessions keep their initial model. Start a new thread to change models.",
            retryable: false,
          }),
        );
      }

      const effort = getModelSelectionStringOptionValue(ctx.turnInput.modelSelection, "effort");
      const { interactionMode, cloudBranch } = ctx;
      const mcpSession = yield* ctx.readMcpSession();
      const bindMeta = (id: string, url: string, branch?: string, prUrl?: string) =>
        ctx.bindNativeThreadId(id, {
          url,
          ...(branch ? { branch } : {}),
          ...(prUrl ? { prUrl } : {}),
        });
      // Shared reply finalizer inside ClaudeCloudAdapterV2.runTurn span.
      const emitReply = Effect.fnUntraced(function* (
        id: string,
        url: string,
        branch: string | undefined,
        prUrl: string | undefined,
        text: string,
      ) {
        const detectedPr = prUrl ?? extractClaudePrUrl(text);
        if (detectedPr && detectedPr !== prUrl) yield* bindMeta(id, url, branch, detectedPr);
        yield* ctx.emitAssistantMessage({
          nativeItemId: `${id}:turn:${ctx.turnInput.attemptId}`,
          text,
          streaming: false,
        });
      });

      if (existingSessionId === null) {
        if (Option.isNone(ptyOption)) {
          return yield* ctx.failTurn(
            makeProviderFailure({
              class: "provider_error",
              message: "PTY adapter is unavailable for launching Claude Cloud sessions.",
              retryable: false,
            }),
          );
        }
        const prompt =
          cloudBranch && !ctx.turnInput.message.text.includes(cloudBranch)
            ? `[Target git branch: ${cloudBranch}]\n\n${ctx.turnInput.message.text}`
            : ctx.turnInput.message.text;
        const launched = yield* withEphemeralMcpConfig(
          mcpSession,
          fsOption,
          pathOption,
          (mcpConfigPath) =>
            runCloudPtyCommand<LaunchOutcome>({
              command,
              args: buildClaudeCloudLaunchArgs({
                cloudEnvironment: ctx.turnInput.runtimePolicy.cloudExecution?.environmentId ?? "",
                model: ctx.turnInput.modelSelection.model,
                effort,
                interactionMode,
                mcpConfigPath,
                prompt,
              }),
              cwd,
              env: claudeEnv,
              timeoutMs: TURN_TIMEOUT_MS,
              operation: "claude-cloud-launch",
              onData: (_chunk, ptyCtx) => {
                const out = toLaunchOutcome(
                  parseClaudeCloudLaunchOutput(ptyCtx.rawOutput(), {
                    echoedPrompt: prompt,
                    requireCompleteLine: true,
                  }),
                );
                if (out) ptyCtx.succeed(out);
              },
              onExit: (event, ptyCtx) => {
                const out = toLaunchOutcome(
                  parseClaudeCloudLaunchOutput(ptyCtx.rawOutput(), { echoedPrompt: prompt }),
                  {
                    exitCode: event.exitCode,
                    strippedOutput: ptyCtx.strippedOutput(),
                  },
                );
                if (out) ptyCtx.succeed(out);
              },
            }).pipe(Effect.provideService(PtyAdapter.PtyAdapter, ptyOption.value)),
        );
        if (ctx.isInterrupted()) return;
        if (launched.kind === "failure") return yield* ctx.failTurn(launched.failure);

        const url = launched.url ?? buildClaudeCloudSessionUrl(launched.sessionId);
        const branch = launched.branch ?? cloudBranch;
        yield* bindMeta(launched.sessionId, url, branch, launched.prUrl);
        const transcript = yield* safeTranscript(launched.sessionId, cwd);
        if (transcript.length > 0) yield* setWatermark(launched.sessionId, transcript.length);
        const reply =
          [...transcript].reverse().find((e) => e.role === "assistant")?.text ??
          (launched.url
            ? `Started Claude Cloud session \`${launched.sessionId}\`: ${launched.url}`
            : `Started Claude Cloud session \`${launched.sessionId}\`.`);
        return yield* emitReply(launched.sessionId, url, branch, launched.prUrl, reply);
      }

      const res = yield* withEphemeralMcpConfig(mcpSession, fsOption, pathOption, (mcpConfigPath) =>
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
          timeoutMs: TURN_TIMEOUT_MS,
          operation: "claude-cloud-followup",
        }),
      );
      if (ctx.isInterrupted()) return;
      const parsed = parseClaudeCloudFollowupJson(res.stdout);
      if (res.exitCode !== 0 || !parsed?.ok) {
        const msg =
          parsed?.error ??
          (res.stderr.trim() || `Claude Cloud follow-up failed (exit code ${res.exitCode}).`);
        return yield* ctx.failTurn(classifyClaudeCloudFailure(msg, res.stderr));
      }

      const sessionId = parsed.sessionId ?? existingSessionId;
      const url =
        parsed.url ??
        ctx.providerThread().nativeMetadata?.cloudSessionUrl ??
        buildClaudeCloudSessionUrl(sessionId);
      const branch = parsed.branch ?? cloudBranch;
      const prUrl = parsed.prUrl ?? ctx.providerThread().nativeMetadata?.cloudPrUrl;
      yield* bindMeta(sessionId, url, branch, prUrl);

      const usage = toClaudeCloudUsagePayloads(
        parsed.usage,
        DateTime.formatIso(yield* DateTime.now),
      );
      if (usage) {
        yield* ctx.updateTokenUsage(usage.tokenUsage);
        yield* ctx.updateContextUsage(usage.contextUsage);
      }

      let reply = parsed.result?.trim() ?? "";
      if (!reply) {
        const transcript = yield* safeTranscript(sessionId, cwd);
        const wm = (yield* Ref.get(watermarkRef)).get(sessionId) ?? 0;
        reply = sliceTurnTranscript(transcript, wm, ctx.turnInput.message.text);
        if (transcript.length > wm) yield* setWatermark(sessionId, transcript.length);
      }
      yield* emitReply(
        sessionId,
        url,
        branch,
        prUrl,
        reply ||
          (parsed.url
            ? `Sent follow-up to Claude Cloud session \`${sessionId}\`: ${parsed.url}`
            : `Sent follow-up to Claude Cloud session \`${sessionId}\`.`),
      );
    }),
  });
});

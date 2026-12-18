import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { CloudCliError, isCloudCliError } from "@t3tools/provider-core/server/cloud/cli";
import {
  buildRemoteSshCommandArgs,
  parseRemoteSshTarget,
} from "@t3tools/provider-core/server/cloud/remoteRunner";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  FX_CLOUD_ADAPTER_CAPABILITIES,
  FX_CLOUD_CAPABILITIES,
  buildFxRemoteArgs,
  createFxRemoteLineParserState,
  parseFxCloudModelSpec,
  parseFxRemoteLine,
  parseFxRemoteOutput,
} from "./cloudAdapter.ts";
import { FxDriver } from "./driver.ts";

const testSettings = { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false };

const testProviderHostLayer = Layer.succeed(ProviderHost.ProviderHost, {
  paths: {
    cwd: "/machine",
    baseDir: "/tmp/t3-fx-cloud-test",
    stateDir: "/tmp/t3-fx-cloud-test/state",
    providerStatusCacheDir: "/tmp/t3-fx-cloud-test/cache",
    attachmentsDir: "/tmp/t3-fx-cloud-test/attachments",
  },
  settings: {
    get: Effect.succeed(testSettings),
    withSnapshot: (use) => use(testSettings),
    changes: Stream.empty,
    subscribe: Effect.succeed(Stream.empty),
  },
  shouldRunBackgroundWork: () => Effect.succeed(false),
  resolveAttachmentPath: () => null,
  credentials: (namespace, bindingId) =>
    Effect.succeed({
      binding: { owner: "t3", key: `${namespace}:${bindingId}` },
      get: Effect.succeedNone,
      set: () => Effect.void,
      remove: Effect.void,
    }),
  compatibility: noCompatibilityPolicy,
});

const layerTest = Layer.mergeAll(
  testProviderHostLayer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP request")),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

function stringifyArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (Redacted.isRedacted(arg)) return String(Redacted.value(arg));
  return String(arg);
}

function makeAppThread(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly providerThreadId: ProviderThreadId;
  readonly environmentId: string;
}): OrchestrationV2AppThread {
  const now = DateTime.makeUnsafe(0);
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: input.projectId,
    title: "fx remote SSH test",
    providerInstanceId: input.instanceId,
    modelSelection: { instanceId: input.instanceId, model: input.model },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    cloudExecution: { environmentId: input.environmentId },
    activeProviderThreadId: input.providerThreadId,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

describe("fx remote SSH cloud adapter helpers", () => {
  it("parses backend-qualified and bare model slugs and builds fx ask --json args (including plan mode)", () => {
    assert.deepStrictEqual(parseFxCloudModelSpec("default"), {});
    assert.deepStrictEqual(parseFxCloudModelSpec("gateway:anthropic/claude-sonnet-5.5"), {
      provider: "gateway",
      model: "anthropic/claude-sonnet-5.5",
    });
    assert.deepStrictEqual(parseFxCloudModelSpec("gpt-5.5"), { model: "gpt-5.5" });

    assert.deepStrictEqual(
      buildFxRemoteArgs({
        prompt: "Check build",
        model: "default",
        sessionMode: "ask",
        nativeSessionId: null,
      }),
      ["ask", "--json", "--", "Check build"],
    );

    assert.deepStrictEqual(
      buildFxRemoteArgs({
        prompt: "- fix tests",
        model: "google:gemini-4-neon",
        effort: "high",
        sessionMode: "full-access",
        nativeSessionId: "fx-sess-99",
      }),
      [
        "ask",
        "--json",
        "--full-access",
        "--provider",
        "google",
        "--model",
        "gemini-4-neon",
        "--effort",
        "high",
        "--resume",
        "fx-sess-99",
        "--",
        "- fix tests",
      ],
    );

    // Plan mode must drop --full-access even when sessionMode is full-access.
    assert.deepStrictEqual(
      buildFxRemoteArgs({
        prompt: "Outline migration plan",
        model: "codex:gpt-5.5",
        effort: "medium",
        sessionMode: "full-access",
        interactionMode: "plan",
        nativeSessionId: null,
      }),
      [
        "ask",
        "--json",
        "--provider",
        "codex",
        "--model",
        "gpt-5.5",
        "--effort",
        "medium",
        "--",
        "Outline migration plan",
      ],
    );
  });

  it("parses incremental fx JSONL lines, usage/cost, metadata, auth/recovery failures, and plain text fallback", () => {
    const state = createFxRemoteLineParserState();
    const updatedAtIso = "2026-12-18T00:00:00.000Z";

    assert.deepStrictEqual(
      parseFxRemoteLine(
        JSON.stringify({
          type: "session",
          session_id: "fx-sess-123",
          session_url: "https://fxuser:secret@fx.example/s/123",
          branch: "feat/fx-cloud",
          pr_url: "https://github.com/org/repo/pull/42",
        }),
        { state, updatedAtIso },
      ),
      {
        nativeSessionId: "fx-sess-123",
        nativeMetadata: {
          url: "https://fx.example/s/123",
          branch: "feat/fx-cloud",
          prUrl: "https://github.com/org/repo/pull/42",
        },
      },
    );

    assert.deepStrictEqual(
      parseFxRemoteLine(
        JSON.stringify({ type: "thinking_delta", delta: "Analyzing zig build..." }),
        { state, updatedAtIso },
      ),
      { reasoningDelta: "Analyzing zig build..." },
    );

    const toolStart = parseFxRemoteLine(
      JSON.stringify({
        type: "tool_call",
        id: "fx-cmd-1",
        name: "bash",
        input: { command: "zig build test" },
      }),
      { state, updatedAtIso },
    );
    assert.strictEqual(toolStart?.turnItem?.nativeItemId, "fx-cmd-1");

    // Non-zero exit_code on a tool_result marks the tool item failed without failing the turn.
    const toolResult = parseFxRemoteLine(
      JSON.stringify({
        type: "tool_result",
        id: "fx-cmd-1",
        exit_code: 1,
        is_error: true,
        output: "1 test failed",
      }),
      { state, updatedAtIso },
    );
    assert.strictEqual(toolResult?.turnItem?.nativeItemId, "fx-cmd-1");
    assert.isUndefined(toolResult?.failure);

    assert.deepStrictEqual(
      parseFxRemoteLine(JSON.stringify({ type: "text_delta", delta: "Patched " }), {
        state,
        updatedAtIso,
      }),
      { assistantDelta: "Patched " },
    );

    const finalLine = parseFxRemoteLine(
      JSON.stringify({
        session_id: "fx-sess-123",
        final_output: "Patched the parser.",
        exit_code: 0,
        usage: {
          input_tokens: 800,
          cached_input_tokens: 200,
          output_tokens: 150,
          reasoning_tokens: 50,
          total_tokens: 950,
          context_window: 200_000,
          cost_usd: 0.004,
        },
      }),
      { state, updatedAtIso },
    );
    assert.strictEqual(finalLine?.assistantText, "Patched the parser.");
    assert.deepStrictEqual(finalLine?.tokenUsage, {
      usedTokens: 950,
      maxTokens: 200_000,
      inputTokens: 800,
      cachedInputTokens: 200,
      outputTokens: 150,
      reasoningOutputTokens: 50,
      updatedAt: updatedAtIso,
    });
    assert.deepStrictEqual(finalLine?.contextUsage, {
      usedTokens: 950,
      maxTokens: 200_000,
      inputTokens: 800,
      cachedInputTokens: 200,
      outputTokens: 150,
      reasoningOutputTokens: 50,
      cost: { amount: 0.004, currency: "USD" },
    });

    assert.deepStrictEqual(
      parseFxRemoteOutput({
        stdout: JSON.stringify({
          session_id: "fx-sess-123",
          final_output: "Patched the parser.",
          exit_code: 0,
        }),
        stderr: "",
        exitCode: 0,
      }),
      {
        nativeSessionId: "fx-sess-123",
        replyText: "Patched the parser.",
      },
    );

    const authFailed = parseFxRemoteOutput({
      stdout: JSON.stringify({
        exit_code: 1,
        auth_failure: { source: "fx login", reason: "token expired" },
      }),
      stderr: "",
      exitCode: 1,
    });
    assert.strictEqual(authFailed.failure?.class, "permission_error");
    assert.strictEqual(authFailed.failure?.retryable, false);
    assert.include(authFailed.failure?.message ?? "", "fx login");

    const transientFailed = parseFxRemoteOutput({
      stdout: JSON.stringify({
        exit_code: 1,
        recovery: { state: "failed", cause: "rate_limited", message: "Too many requests" },
      }),
      stderr: "",
      exitCode: 1,
    });
    assert.strictEqual(transientFailed.failure?.class, "transport_error");
    assert.strictEqual(transientFailed.failure?.retryable, true);

    assert.deepStrictEqual(
      parseFxRemoteOutput({ stdout: "Fallback plain output\n", stderr: "", exitCode: 0 }),
      { replyText: "Fallback plain output" },
    );

    const stderrErrored = parseFxRemoteOutput({
      stdout: "",
      stderr: "Gateway rejected https://fxuser:secretkey@gateway.example.com/v1",
      exitCode: 1,
    });
    assert.isDefined(stderrErrored.failure);
    assert.isFalse(stderrErrored.failure!.message.includes("secretkey"));

    const cliError = new CloudCliError({
      operation: "fx-remote-ssh",
      provider: "fx",
      stage: "timeout",
      command: "ssh",
      timeoutMs: 180_000,
      summary: "timed out calling https://fx:mysecret@gateway.example.com",
    });
    assert.isTrue(isCloudCliError(cliError));
    assert.isFalse(cliError.message.includes("mysecret"));
    assert.isFalse("stderr" in cliError);
  });
});

it.layer(layerTest)("FxDriver cloud routing & snapshot capabilities", (it) => {
  it.effect("stamps clean remote_ssh cloudCapabilities without UI copy onto fx snapshots", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(777_001),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make("fx 0.0.19\n")),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );

      const instance = yield* FxDriver.create({
        instanceId: ProviderInstanceId.make("fx-cloud-cap"),
        displayName: "fx",
        enabled: false,
        environment: [],
        config: FxDriver.defaultConfig(),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const snapshot = yield* instance.snapshot.getSnapshot;
      assert.deepStrictEqual(snapshot.cloudCapabilities, FX_CLOUD_CAPABILITIES);
      assert.strictEqual(snapshot.cloudCapabilities?.executionMode, "remote_ssh");
      assert.strictEqual(snapshot.cloudCapabilities?.environmentIdKind, "ssh_target");
      assert.strictEqual(snapshot.cloudCapabilities?.supportsCancel, true);
      assert.strictEqual(snapshot.cloudCapabilities?.supportsCreateConfig, false);
      assert.strictEqual(snapshot.cloudCapabilities?.supportsDefaultEnvironment, false);
      assert.isFalse("environmentPlaceholder" in (snapshot.cloudCapabilities ?? {}));
      assert.isFalse("setupHint" in (snapshot.cloudCapabilities ?? {}));

      const cloudCaps = yield* instance.orchestrationAdapter.getCapabilities({
        cloudExecution: { environmentId: "ssh://ops@buildbox.internal/srv/fx-repo" },
      });
      assert.deepStrictEqual(cloudCaps, FX_CLOUD_ADAPTER_CAPABILITIES);
      assert.strictEqual(cloudCaps.streaming.streamsAssistantText, true);
      assert.strictEqual(cloudCaps.streaming.streamsReasoning, true);
      assert.strictEqual(cloudCaps.tools.emitsToolStarted, true);
      assert.strictEqual(cloudCaps.turns.supportsQueuedMessages, true);
    }),
  );

  it.effect(
    "streams fx JSONL over SSH (reasoning, tools, deltas, usage, metadata), resumes session_id, and respects plan mode",
    () =>
      Effect.gen(function* () {
        const recorded: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
          [];
        let turnIndex = 0;

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            const isSsh = ChildProcess.isStandardCommand(command) && command.command === "ssh";
            let chunks: ReadonlyArray<string> = ["fx 0.0.19\n"];
            if (isSsh) {
              recorded.push({
                command: command.command,
                args: command.args.map(stringifyArg),
              });
              turnIndex += 1;
              chunks =
                turnIndex === 1
                  ? [
                      `${JSON.stringify({
                        type: "session",
                        session_id: "fx-remote-sess-42",
                        session_url: "https://fx:pw@fx.example/sessions/42",
                        branch: "feat/fx-remote",
                      })}\n`,
                      `${JSON.stringify({ type: "thinking_delta", delta: "Running zig test..." })}\n`,
                      `${JSON.stringify({ type: "tool_call", id: "fx-t1", name: "bash", input: { command: "zig test" } })}\n`,
                      `${JSON.stringify({ type: "tool_result", id: "fx-t1", exit_code: 0, output: "All 12 tests passed" })}\n`,
                      `${JSON.stringify({ type: "text_delta", delta: "fx remote " })}\n`,
                      `${JSON.stringify({ type: "text_delta", delta: "turn 1 done." })}\n`,
                      `${JSON.stringify({
                        session_id: "fx-remote-sess-42",
                        final_output: "fx remote turn 1 done.",
                        exit_code: 0,
                        usage: {
                          input_tokens: 700,
                          output_tokens: 200,
                          total_tokens: 900,
                          context_window: 128_000,
                        },
                      })}\n`,
                    ]
                  : [
                      `${JSON.stringify({
                        session_id: "fx-remote-sess-42",
                        final_output: "fx remote plan turn done.",
                        exit_code: 0,
                      })}\n`,
                    ];
            }
            const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(777_002),
              exitCode,
              exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.fromIterable(chunks)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );

        const instanceId = ProviderInstanceId.make("fx-cloud-route");
        const instance = yield* FxDriver.create({
          instanceId,
          displayName: "fx",
          enabled: true,
          environment: [],
          config: FxDriver.defaultConfig(),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const target = "ssh://ops@buildbox.internal/srv/fx-repo";
        const parsedTarget = parseRemoteSshTarget(target)!;
        const threadId = ThreadId.make("thread:fx-remote");
        const projectId = ProjectId.make("project:fx-remote");

        const collected = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("session:fx-remote"),
              modelSelection: {
                instanceId,
                model: "codex:gpt-5.5",
                options: [{ id: "effort", value: "high" }],
              },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/local",
                cloudExecution: { environmentId: target },
              },
            });

            const providerThread: OrchestrationV2ProviderThread = yield* runtime.ensureThread({
              threadId,
              modelSelection: {
                instanceId,
                model: "codex:gpt-5.5",
                options: [{ id: "effort", value: "high" }],
              },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/local",
                cloudExecution: { environmentId: target },
              },
            });

            const appThread = makeAppThread({
              threadId,
              projectId,
              instanceId,
              model: "codex:gpt-5.5",
              providerThreadId: ProviderThreadId.make(providerThread.id),
              environmentId: target,
            });

            yield* runtime.startTurn({
              appThread,
              threadId,
              runId: RunId.make("run:fx-1"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt:fx-1"),
              rootNodeId: NodeId.make("node:fx-1"),
              providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
              message: {
                messageId: MessageId.make("msg:fx-1"),
                text: "Run zig test",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: {
                instanceId,
                model: "codex:gpt-5.5",
                options: [{ id: "effort", value: "high" }],
              },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/local",
                cloudExecution: { environmentId: target },
              },
            });

            const firstEvents = yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );

            // Turn 2 runs in plan mode -> must omit --full-access!
            yield* runtime.startTurn({
              appThread,
              threadId,
              runId: RunId.make("run:fx-2"),
              runOrdinal: 2,
              providerTurnOrdinal: 2,
              attemptId: RunAttemptId.make("attempt:fx-2"),
              rootNodeId: NodeId.make("node:fx-2"),
              providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
              message: {
                messageId: MessageId.make("msg:fx-2"),
                text: "Draft refactor plan",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: { instanceId, model: "default" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "plan",
                cwd: "/local",
                cloudExecution: { environmentId: target },
              },
            });

            const secondEvents = yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );

            return { firstEvents, secondEvents };
          }),
        );

        assert.strictEqual(recorded.length, 2);
        assert.strictEqual(recorded[0]!.command, "ssh");
        assert.deepStrictEqual(
          recorded[0]!.args,
          buildRemoteSshCommandArgs({
            target: parsedTarget,
            remoteBinary: "fx",
            remoteArgs: [
              "ask",
              "--json",
              "--full-access",
              "--provider",
              "codex",
              "--model",
              "gpt-5.5",
              "--effort",
              "high",
              "--",
              "Run zig test",
            ],
            remotePidFile: "/tmp/t3-cloud-ssh-attempt_fx-1.pid",
          }),
        );
        assert.deepStrictEqual(
          recorded[1]!.args,
          buildRemoteSshCommandArgs({
            target: parsedTarget,
            remoteBinary: "fx",
            remoteArgs: [
              "ask",
              "--json",
              "--resume",
              "fx-remote-sess-42",
              "--",
              "Draft refactor plan",
            ],
            remotePidFile: "/tmp/t3-cloud-ssh-attempt_fx-2.pid",
          }),
        );

        const firstMessages = collected.firstEvents.filter(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated",
        );
        assert.isTrue(
          firstMessages.some((m) => m.message.streaming && m.message.text === "fx remote "),
        );
        assert.strictEqual(firstMessages.at(-1)?.message.text, "fx remote turn 1 done.");
        assert.strictEqual(firstMessages.at(-1)?.message.streaming, false);

        const turnItems = collected.firstEvents.filter(
          (
            ev,
          ): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }> =>
            ev.type === "turn_item.updated",
        );
        assert.isTrue(
          turnItems.some(
            (ev) => ev.turnItem.type === "reasoning" && ev.turnItem.text === "Running zig test...",
          ),
        );
        assert.isTrue(
          turnItems.some(
            (ev) =>
              ev.turnItem.type === "command_execution" &&
              ev.turnItem.status === "completed" &&
              ev.turnItem.input === "zig test" &&
              ev.turnItem.exitCode === 0,
          ),
        );

        const threadUpdates = collected.firstEvents.filter(
          (
            ev,
          ): ev is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { type: "provider_thread.updated" }
          > => ev.type === "provider_thread.updated",
        );
        const latestThread = threadUpdates.at(-1)?.providerThread;
        assert.strictEqual(
          latestThread?.nativeMetadata?.cloudSessionUrl,
          "https://fx.example/sessions/42",
        );
        assert.strictEqual(latestThread?.nativeMetadata?.cloudBranch, "feat/fx-remote");
        assert.strictEqual(latestThread?.contextUsage?.usedTokens, 900);
        assert.strictEqual(latestThread?.contextUsage?.maxTokens, 128_000);

        const turnUpdates = collected.firstEvents.filter(
          (
            ev,
          ): ev is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { type: "provider_turn.updated" }
          > => ev.type === "provider_turn.updated",
        );
        assert.isTrue(
          turnUpdates.some(
            (ev) =>
              ev.providerTurn.tokenUsage?.usedTokens === 900 &&
              ev.providerTurn.tokenUsage?.maxTokens === 128_000,
          ),
        );

        const secondReply = collected.secondEvents.find(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated",
        );
        assert.strictEqual(secondReply?.message.text, "fx remote plan turn done.");
      }),
  );

  it.effect("cancels remote SSH PID on interruptTurn and handles spawn CloudCliError", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const sshCalls: Array<ReadonlyArray<string>> = [];
      let failSpawn = false;

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const isSsh = ChildProcess.isStandardCommand(command) && command.command === "ssh";
          if (!isSsh) {
            const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(777_005),
              exitCode,
              exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make("fx 0.0.19\n")),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }
          if (failSpawn) {
            return yield* PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              description: "ssh missing",
            });
          }
          const args = command.args.map(stringifyArg);
          sshCalls.push(args);
          if (sshCalls.length === 1) {
            yield* Deferred.succeed(started, undefined);
            const neverExit = Effect.never as Effect.Effect<ChildProcessSpawner.ExitCode>;
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(777_003),
              exitCode: neverExit,
              exitStatus: neverExit.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.never,
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }
          const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(777_004),
            exitCode,
            exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );

      const instanceId = ProviderInstanceId.make("fx-cloud-interrupt");
      const instance = yield* FxDriver.create({
        instanceId,
        displayName: "fx",
        enabled: true,
        environment: [],
        config: FxDriver.defaultConfig(),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const target = "ssh://ops@buildbox.internal/srv/fx-repo";
      const threadId = ThreadId.make("thread:fx-interrupt");
      const projectId = ProjectId.make("project:fx-interrupt");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("session:fx-interrupt"),
            modelSelection: { instanceId, model: "codex:gpt-5.5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/local",
              cloudExecution: { environmentId: target },
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "codex:gpt-5.5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/local",
              cloudExecution: { environmentId: target },
            },
          });
          yield* runtime.startTurn({
            appThread: makeAppThread({
              threadId,
              projectId,
              instanceId,
              model: "codex:gpt-5.5",
              providerThreadId: ProviderThreadId.make(providerThread.id),
              environmentId: target,
            }),
            threadId,
            runId: RunId.make("run:fx-hang"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt:fx-hang"),
            rootNodeId: NodeId.make("node:fx-hang"),
            providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
            message: {
              messageId: MessageId.make("msg:fx-hang"),
              text: "Run long build",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "codex:gpt-5.5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/local",
              cloudExecution: { environmentId: target },
            },
          });
          yield* Deferred.await(started);
          const turnUpdated = yield* runtime.events.pipe(
            Stream.filter(
              (
                ev,
              ): ev is Extract<
                ProviderAdapter.ProviderAdapterEvent,
                { type: "provider_turn.updated" }
              > => ev.type === "provider_turn.updated",
            ),
            Stream.runHead,
          );
          if (turnUpdated._tag !== "Some") {
            assert.fail("Expected provider_turn.updated event");
          }
          yield* runtime.interruptTurn({
            providerThread,
            providerTurnId: turnUpdated.value.providerTurn.id,
          });
        }),
      );

      assert.strictEqual(sshCalls.length, 2);
      assert.isTrue(sshCalls[0]!.at(-1)!.includes("/tmp/t3-cloud-ssh-attempt_fx-hang.pid"));
      assert.isTrue(sshCalls[1]!.at(-1)!.includes("/tmp/t3-cloud-ssh-attempt_fx-hang.pid"));
      assert.isTrue(sshCalls[1]!.at(-1)!.includes("kill -TERM"));

      failSpawn = true;
      const failEvents = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("session:fx-spawn-fail"),
            modelSelection: { instanceId, model: "codex:gpt-5.5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/local",
              cloudExecution: { environmentId: target },
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "codex:gpt-5.5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/local",
              cloudExecution: { environmentId: target },
            },
          });
          yield* runtime.startTurn({
            appThread: makeAppThread({
              threadId,
              projectId,
              instanceId,
              model: "codex:gpt-5.5",
              providerThreadId: ProviderThreadId.make(providerThread.id),
              environmentId: target,
            }),
            threadId,
            runId: RunId.make("run:fx-spawn-fail"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt:fx-spawn-fail"),
            rootNodeId: NodeId.make("node:fx-spawn-fail"),
            providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
            message: {
              messageId: MessageId.make("msg:fx-spawn-fail"),
              text: "Run",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "codex:gpt-5.5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/local",
              cloudExecution: { environmentId: target },
            },
          });
          return yield* runtime.events.pipe(
            Stream.takeUntil((ev) => ev.type === "turn.terminal"),
            Stream.runCollect,
          );
        }),
      );
      const terminal = failEvents.find(
        (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
          ev.type === "turn.terminal",
      );
      assert.strictEqual(terminal?.status, "failed");
      assert.include(terminal?.failure?.message ?? "", "Failed to spawn 'ssh'");
    }),
  );
});

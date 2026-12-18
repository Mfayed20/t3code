import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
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
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { CloudCliError, isCloudCliError } from "@t3tools/provider-core/server/cloud/cli";
import {
  buildRemoteSshCommandArgs,
  parseRemoteSshTarget,
} from "@t3tools/provider-core/server/cloud/remoteRunner";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  PI_CLOUD_ADAPTER_CAPABILITIES,
  PI_CLOUD_CAPABILITIES,
  buildPiRemoteArgs,
  buildPiRemoteMcpExtensionPreamble,
  createPiRemoteLineParserState,
  parsePiRemoteLine,
  parsePiRemoteOutput,
} from "./cloudAdapter.ts";
import { PiDriver } from "./driver.ts";

const layerTest = Layer.mergeAll(
  TestProviderHost.layer({
    cwd: "/machine",
    settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
    runBackgroundWork: false,
  }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP")),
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
    title: "Pi remote SSH test",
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

describe("Pi remote SSH cloud adapter helpers", () => {
  it("builds non-interactive pi JSON print args with model, thinking, session, and -- separator", () => {
    assert.deepStrictEqual(
      buildPiRemoteArgs({
        prompt: "Inspect repo",
        model: "default",
        nativeSessionId: null,
      }),
      ["-p", "--mode", "json", "--", "Inspect repo"],
    );

    assert.deepStrictEqual(
      buildPiRemoteArgs({
        prompt: "- summarize diff",
        model: "anthropic/claude-sonnet-4-5",
        thinking: "high",
        nativeSessionId: "/home/dev/.pi/sessions/abc.jsonl",
      }),
      [
        "-p",
        "--mode",
        "json",
        "--model",
        "anthropic/claude-sonnet-4-5",
        "--thinking",
        "high",
        "--session",
        "/home/dev/.pi/sessions/abc.jsonl",
        "--",
        "- summarize diff",
      ],
    );
  });

  it("parses incremental JSONL lines for session, reasoning, tools, deltas, usage, and fallback output", () => {
    const state = createPiRemoteLineParserState();
    const updatedAtIso = "2026-12-18T00:00:00.000Z";

    assert.deepStrictEqual(
      parsePiRemoteLine(
        JSON.stringify({
          type: "session",
          id: "pi-sess-42",
          contextWindow: 200_000,
          branch: "feat/remote-pi",
        }),
        { state, updatedAtIso },
      ),
      {
        nativeSessionId: "pi-sess-42",
        nativeMetadata: { branch: "feat/remote-pi" },
      },
    );

    assert.deepStrictEqual(
      parsePiRemoteLine(
        JSON.stringify({
          type: "message_update",
          assistantMessageEvent: { type: "thinking_delta", delta: "Checking tests..." },
        }),
        { state, updatedAtIso },
      ),
      { reasoningDelta: "Checking tests..." },
    );

    const toolStart = parsePiRemoteLine(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "call-bash-1",
        toolName: "bash",
        args: { command: "pnpm test" },
      }),
      { state, updatedAtIso },
    );
    assert.strictEqual(toolStart?.turnItem?.nativeItemId, "call-bash-1");

    const toolEnd = parsePiRemoteLine(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "call-bash-1",
        toolName: "bash",
        isError: false,
        result: {
          content: [{ type: "text", text: "10 passed" }],
          details: { exitCode: 0 },
        },
      }),
      { state, updatedAtIso },
    );
    assert.strictEqual(toolEnd?.turnItem?.nativeItemId, "call-bash-1");

    assert.deepStrictEqual(
      parsePiRemoteLine(
        JSON.stringify({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "Done on " },
          usage: { input: 0, output: 0, totalTokens: 0 },
        }),
        { state, updatedAtIso },
      ),
      { assistantDelta: "Done on " },
    );

    const endLine = parsePiRemoteLine(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Done on remote host." }],
          usage: {
            input: 1_000,
            cacheRead: 250,
            cacheWrite: 50,
            output: 300,
            totalTokens: 1_600,
            cost: { total: 0.012 },
          },
        },
      }),
      { state, updatedAtIso },
    );
    assert.strictEqual(endLine?.assistantText, "Done on remote host.");
    assert.deepStrictEqual(endLine?.tokenUsage, {
      usedTokens: 1_600,
      maxTokens: 200_000,
      inputTokens: 1_300,
      cachedInputTokens: 250,
      outputTokens: 300,
      updatedAt: updatedAtIso,
    });
    assert.deepStrictEqual(endLine?.contextUsage, {
      usedTokens: 1_600,
      maxTokens: 200_000,
      inputTokens: 1_300,
      cachedInputTokens: 250,
      outputTokens: 300,
      cost: { amount: 0.012, currency: "USD" },
    });

    assert.deepStrictEqual(
      parsePiRemoteOutput({
        stdout: "\u001b[32mAll tests passed.\u001b[0m\n",
        stderr: "",
        exitCode: 0,
      }),
      { replyText: "All tests passed." },
    );

    const errored = parsePiRemoteOutput({
      stdout: "Failed contacting https://user:supersecret@api.example.com/v1",
      stderr: "",
      exitCode: 1,
    });
    assert.isDefined(errored.failure);
    assert.isFalse(errored.failure!.message.includes("supersecret"));

    const cliError = new CloudCliError({
      operation: "pi-remote-ssh",
      provider: "pi",
      stage: "spawn",
      command: "ssh",
      summary: "failed via https://alice:secretpass@proxy.example.com",
    });
    assert.isTrue(isCloudCliError(cliError));
    assert.isFalse(cliError.message.includes("secretpass"));
    assert.isFalse("stderr" in cliError);
    assert.isFalse("detail" in cliError);
  });
});

it.layer(layerTest)("PiDriver cloud routing & snapshot capabilities", (it) => {
  it.effect("stamps clean remote_ssh cloudCapabilities without UI copy onto snapshots", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(999_001),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make("pi 1.0.2\n")),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );

      const instance = yield* PiDriver.create({
        instanceId: ProviderInstanceId.make("pi-cloud-cap"),
        displayName: "Pi",
        enabled: true,
        environment: [],
        config: PiDriver.defaultConfig(),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const initial = yield* instance.snapshot.getSnapshot;
      assert.deepStrictEqual(initial.cloudCapabilities, PI_CLOUD_CAPABILITIES);
      assert.strictEqual(initial.cloudCapabilities?.executionMode, "remote_ssh");
      assert.strictEqual(initial.cloudCapabilities?.environmentIdKind, "ssh_target");
      assert.strictEqual(initial.cloudCapabilities?.supportsCancel, true);
      assert.strictEqual(initial.cloudCapabilities?.supportsCreateConfig, false);
      assert.strictEqual(initial.cloudCapabilities?.supportsDefaultEnvironment, false);
      assert.isFalse("environmentPlaceholder" in (initial.cloudCapabilities ?? {}));
      assert.isFalse("setupHint" in (initial.cloudCapabilities ?? {}));

      const refreshed = yield* instance.snapshot.refresh;
      assert.deepStrictEqual(refreshed.cloudCapabilities, PI_CLOUD_CAPABILITIES);

      const cloudCaps = yield* instance.orchestrationAdapter.getCapabilities({
        cloudExecution: { environmentId: "ssh://dev@vm.example/repo" },
      });
      assert.deepStrictEqual(cloudCaps, PI_CLOUD_ADAPTER_CAPABILITIES);
      assert.strictEqual(cloudCaps.streaming.streamsAssistantText, true);
      assert.strictEqual(cloudCaps.streaming.streamsReasoning, true);
      assert.strictEqual(cloudCaps.tools.emitsToolStarted, true);
      assert.strictEqual(cloudCaps.turns.supportsQueuedMessages, true);
    }),
  );

  it.effect(
    "streams Pi JSONL over SSH (reasoning, tools, deltas, usage) and resumes bound sessions",
    () =>
      Effect.gen(function* () {
        const recorded: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
          [];
        let turnIndex = 0;

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            const isSsh = ChildProcess.isStandardCommand(command) && command.command === "ssh";
            let chunks: ReadonlyArray<string> = ["pi 1.0.2\n"];
            if (isSsh) {
              recorded.push({
                command: command.command,
                args: command.args.map(stringifyArg),
              });
              turnIndex += 1;
              chunks =
                turnIndex === 1
                  ? [
                      `${JSON.stringify({ type: "session", id: "pi-remote-sess-1", contextWindow: 128_000 })}\n`,
                      `${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Inspecting..." } })}\n`,
                      `${JSON.stringify({ type: "tool_execution_start", toolCallId: "pi-tool-1", toolName: "bash", args: { command: "git status" } })}\n`,
                      `${JSON.stringify({ type: "tool_execution_end", toolCallId: "pi-tool-1", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "clean" }], details: { exitCode: 0 } } })}\n`,
                      `${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "First " } })}\n`,
                      `${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "remote reply." } })}\n`,
                      `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "First remote reply." }], usage: { input: 500, output: 120, totalTokens: 620 } } })}\n`,
                    ]
                  : ["Second remote reply.\n"];
            }
            const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999_002),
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

        const instanceId = ProviderInstanceId.make("pi-cloud-route");
        const instance = yield* PiDriver.create({
          instanceId,
          displayName: "Pi",
          enabled: true,
          environment: [],
          config: PiDriver.defaultConfig(),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const target = "ssh://dev@vm.example:2222/srv/repo";
        const parsedTarget = parseRemoteSshTarget(target)!;
        const capabilities = yield* instance.orchestrationAdapter.getCapabilities({
          cloudExecution: { environmentId: target },
        });
        const cloudTransition = yield* instance.orchestrationAdapter.planSelectionTransition({
          current: { instanceId, model: "anthropic/claude-sonnet-4-5" },
          target: { instanceId, model: "openai/gpt-5" },
          sessionCapabilities: capabilities,
          cloudExecution: { environmentId: target },
        });
        assert.deepStrictEqual(cloudTransition, { type: "apply_on_next_turn" });

        const threadId = ThreadId.make("thread:pi-remote");
        const projectId = ProjectId.make("project:pi-remote");
        const sessionId = ProviderSessionId.make("session:pi-remote");

        const collected = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: sessionId,
              modelSelection: {
                instanceId,
                model: "anthropic/claude-sonnet-4-5",
                options: [{ id: "thinking", value: "high" }],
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
                model: "anthropic/claude-sonnet-4-5",
                options: [{ id: "thinking", value: "high" }],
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
              model: "anthropic/claude-sonnet-4-5",
              providerThreadId: ProviderThreadId.make(providerThread.id),
              environmentId: target,
            });

            yield* runtime.startTurn({
              appThread,
              threadId,
              runId: RunId.make("run:pi-1"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt:pi-1"),
              rootNodeId: NodeId.make("node:pi-1"),
              providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
              message: {
                messageId: MessageId.make("msg:pi-1"),
                text: "Check status",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: {
                instanceId,
                model: "anthropic/claude-sonnet-4-5",
                options: [{ id: "thinking", value: "high" }],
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

            yield* runtime.startTurn({
              appThread,
              threadId,
              runId: RunId.make("run:pi-2"),
              runOrdinal: 2,
              providerTurnOrdinal: 2,
              attemptId: RunAttemptId.make("attempt:pi-2"),
              rootNodeId: NodeId.make("node:pi-2"),
              providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
              message: {
                messageId: MessageId.make("msg:pi-2"),
                text: "Follow up",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: { instanceId, model: "default" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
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
            remoteBinary: "pi",
            remoteArgs: [
              "-p",
              "--mode",
              "json",
              "--model",
              "anthropic/claude-sonnet-4-5",
              "--thinking",
              "high",
              "--",
              "Check status",
            ],
            remotePidFile: "/tmp/t3-cloud-ssh-attempt_pi-1.pid",
          }),
        );
        assert.deepStrictEqual(
          recorded[1]!.args,
          buildRemoteSshCommandArgs({
            target: parsedTarget,
            remoteBinary: "pi",
            remoteArgs: [
              "-p",
              "--mode",
              "json",
              "--session",
              "pi-remote-sess-1",
              "--",
              "Follow up",
            ],
            remotePidFile: "/tmp/t3-cloud-ssh-attempt_pi-2.pid",
          }),
        );

        const firstMessages = collected.firstEvents.filter(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated",
        );
        assert.isTrue(
          firstMessages.some((m) => m.message.streaming && m.message.text === "First "),
        );
        assert.strictEqual(firstMessages.at(-1)?.message.text, "First remote reply.");
        assert.strictEqual(firstMessages.at(-1)?.message.streaming, false);

        const turnItems = collected.firstEvents.filter(
          (
            ev,
          ): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }> =>
            ev.type === "turn_item.updated",
        );
        assert.isTrue(
          turnItems.some(
            (ev) => ev.turnItem.type === "reasoning" && ev.turnItem.text === "Inspecting...",
          ),
        );
        assert.isTrue(
          turnItems.some(
            (ev) =>
              ev.turnItem.type === "command_execution" &&
              ev.turnItem.status === "completed" &&
              ev.turnItem.input === "git status" &&
              ev.turnItem.exitCode === 0,
          ),
        );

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
              ev.providerTurn.tokenUsage?.usedTokens === 620 &&
              ev.providerTurn.tokenUsage?.maxTokens === 128_000,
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
        assert.isTrue(
          threadUpdates.some(
            (ev) =>
              ev.providerThread.contextUsage?.usedTokens === 620 &&
              ev.providerThread.contextUsage?.maxTokens === 128_000,
          ),
        );

        const secondMessages = collected.secondEvents.filter(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated",
        );
        assert.strictEqual(secondMessages.at(-1)?.message.text, "Second remote reply.");
      }),
  );

  it.effect("cancels remote SSH PID on interruptTurn and handles spawn CloudCliError", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const sshCalls: Array<ReadonlyArray<string>> = [];
      let shouldFailSpawn = false;

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const isSsh = ChildProcess.isStandardCommand(command) && command.command === "ssh";
          if (!isSsh) {
            const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999_006),
              exitCode,
              exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make("pi 1.0.2\n")),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }
          if (shouldFailSpawn) {
            return yield* PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              description: "ssh binary missing",
            });
          }
          const args = command.args.map(stringifyArg);
          sshCalls.push(args);
          if (sshCalls.length === 1) {
            yield* Deferred.succeed(started, undefined);
            const neverExit = Effect.never as Effect.Effect<ChildProcessSpawner.ExitCode>;
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999_004),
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
            pid: ChildProcessSpawner.ProcessId(999_005),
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

      const instanceId = ProviderInstanceId.make("pi-cloud-interrupt");
      const instance = yield* PiDriver.create({
        instanceId,
        displayName: "Pi",
        enabled: true,
        environment: [],
        config: PiDriver.defaultConfig(),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const target = "ssh://dev@vm.example/repo";
      const threadId = ThreadId.make("thread:pi-interrupt");
      const projectId = ProjectId.make("project:pi-interrupt");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("session:pi-interrupt"),
            modelSelection: { instanceId, model: "default" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/local",
              cloudExecution: { environmentId: target },
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "default" },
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
              model: "default",
              providerThreadId: ProviderThreadId.make(providerThread.id),
              environmentId: target,
            }),
            threadId,
            runId: RunId.make("run:pi-hang"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt:pi-hang"),
            rootNodeId: NodeId.make("node:pi-hang"),
            providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
            message: {
              messageId: MessageId.make("msg:pi-hang"),
              text: "Long running command",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "default" },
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
      assert.isTrue(sshCalls[0]!.at(-1)!.includes("/tmp/t3-cloud-ssh-attempt_pi-hang.pid"));
      assert.isTrue(sshCalls[1]!.at(-1)!.includes("/tmp/t3-cloud-ssh-attempt_pi-hang.pid"));
      assert.isTrue(sshCalls[1]!.at(-1)!.includes("kill -TERM"));

      shouldFailSpawn = true;
      const spawnFailEvents = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("session:pi-spawn-fail"),
            modelSelection: { instanceId, model: "default" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/local",
              cloudExecution: { environmentId: target },
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "default" },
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
              model: "default",
              providerThreadId: ProviderThreadId.make(providerThread.id),
              environmentId: target,
            }),
            threadId,
            runId: RunId.make("run:pi-spawn-fail"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt:pi-spawn-fail"),
            rootNodeId: NodeId.make("node:pi-spawn-fail"),
            providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
            message: {
              messageId: MessageId.make("msg:pi-spawn-fail"),
              text: "Run",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "default" },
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
      const terminal = spawnFailEvents.find(
        (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
          ev.type === "turn.terminal",
      );
      assert.strictEqual(terminal?.status, "failed");
      assert.include(terminal?.failure?.message ?? "", "Failed to spawn 'ssh'");
    }),
  );

  it.effect(
    "fails with validation_error without spawning ssh when SSH target is missing or unsafe",
    () =>
      Effect.gen(function* () {
        let sshSpawnCount = 0;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            if (ChildProcess.isStandardCommand(command) && command.command === "ssh") {
              sshSpawnCount += 1;
            }
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999_003),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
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

        const instanceId = ProviderInstanceId.make("pi-cloud-invalid");
        const instance = yield* PiDriver.create({
          instanceId,
          displayName: "Pi",
          enabled: true,
          environment: [],
          config: PiDriver.defaultConfig(),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        for (const badEnv of [{}, { environmentId: "-oProxyCommand=id" }]) {
          const events = yield* Effect.scoped(
            Effect.gen(function* () {
              const threadId = ThreadId.make("thread:pi-bad");
              const runtime = yield* instance.orchestrationAdapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make("session:pi-bad"),
                modelSelection: { instanceId, model: "default" },
                runtimePolicy: {
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: "/local",
                  cloudExecution: badEnv,
                },
              });
              const providerThread = yield* runtime.ensureThread({
                threadId,
                modelSelection: { instanceId, model: "default" },
                runtimePolicy: {
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: "/local",
                  cloudExecution: badEnv,
                },
              });
              yield* runtime.startTurn({
                appThread: makeAppThread({
                  threadId,
                  projectId: ProjectId.make("project:pi-bad"),
                  instanceId,
                  model: "default",
                  providerThreadId: ProviderThreadId.make(providerThread.id),
                  environmentId: badEnv.environmentId ?? "",
                }),
                threadId,
                runId: RunId.make("run:pi-bad"),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make("attempt:pi-bad"),
                rootNodeId: NodeId.make("node:pi-bad"),
                providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
                message: {
                  messageId: MessageId.make("msg:pi-bad"),
                  text: "Hello",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: { instanceId, model: "default" },
                runtimePolicy: {
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: "/local",
                  cloudExecution: badEnv,
                },
              });
              return yield* runtime.events.pipe(
                Stream.takeUntil((ev) => ev.type === "turn.terminal"),
                Stream.runCollect,
              );
            }),
          );

          const terminal = events.find(
            (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
              ev.type === "turn.terminal",
          );
          assert.isDefined(terminal);
          assert.strictEqual(terminal!.status, "failed");
          assert.strictEqual(terminal!.failure?.class, "validation_error");
        }

        assert.strictEqual(sshSpawnCount, 0);
      }),
  );

  it.effect(
    "declares supportsMcpTools: true and builds secret-free content-addressed Pi MCP extension preamble",
    () =>
      Effect.gen(function* () {
        assert.isTrue(PI_CLOUD_ADAPTER_CAPABILITIES.tools.supportsMcpTools);
        const preamble = yield* buildPiRemoteMcpExtensionPreamble();
        assert.include(preamble, "${XDG_CACHE_HOME:-$HOME/.cache}/t3code");
        assert.match(preamble, /pi-t3-mcp-[0-9a-f]{16}\.ts/u);
        assert.include(preamble, "mktemp");
        assert.include(preamble, "mv -f");
        assert.include(preamble, "T3_PI_EXT=");
        assert.isFalse(preamble.includes("Bearer "));
      }),
  );

  it.effect(
    "opens loopback reverse SSH tunnel, delivers bearer on stdin line 1, stages Pi MCP extension with --extension, and scrubs bearer from stderr errors",
    () =>
      Effect.gen(function* () {
        const secretToken = "pi-ssh-reverse-tunnel-secret-abc";
        const spawnedCalls: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly stdinText: string | undefined;
        }> = [];
        let failWithSecret = false;

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            let stdinText: string | undefined;
            if (ChildProcess.isStandardCommand(command)) {
              const stdinOption = command.options.stdin;
              if (
                stdinOption !== null &&
                typeof stdinOption === "object" &&
                "stream" in stdinOption &&
                Stream.isStream(stdinOption.stream)
              ) {
                stdinText = yield* stdinOption.stream.pipe(
                  Stream.decodeText(),
                  Stream.mkString,
                  Effect.orElseSucceed(() => undefined),
                );
              }
              spawnedCalls.push({
                command: command.command,
                args: command.args.map(stringifyArg),
                stdinText,
              });
            }
            const stdoutText = failWithSecret
              ? ""
              : `${JSON.stringify({
                  type: "session",
                  id: "pi_mcp_session_1",
                })}\n${JSON.stringify({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    content: [{ type: "text", text: "Spawned child via tunneled T3 MCP." }],
                  },
                })}\n`;
            const stderrText = failWithSecret ? `pi remote crashed while using ${secretToken}` : "";
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999_004),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(failWithSecret ? 1 : 0)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(failWithSecret ? 1 : 0),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: stdoutText ? Stream.make(new TextEncoder().encode(stdoutText)) : Stream.empty,
              stderr: stderrText ? Stream.make(new TextEncoder().encode(stderrText)) : Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );

        const instanceId = ProviderInstanceId.make("pi-cloud-mcp-tunnel");
        const threadId = ThreadId.make("thread:pi-mcp-tunnel");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-1"),
          threadId,
          providerSessionId: "mcp-cred-pi",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:4173/mcp",
          authorizationHeader: `Bearer ${secretToken}`,
          browserToolsAvailable: false,
        });

        const instance = yield* PiDriver.create({
          instanceId,
          displayName: "Pi",
          enabled: true,
          environment: [],
          config: PiDriver.defaultConfig(),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const runTurn = (ordinal: number) =>
          Effect.scoped(
            Effect.gen(function* () {
              const cloudExecution = { environmentId: "ssh://dev@vm.example/workspace" };
              const runtime = yield* instance.orchestrationAdapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(`session:pi-mcp-${ordinal}`),
                modelSelection: { instanceId, model: "default" },
                runtimePolicy: {
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: "/local",
                  cloudExecution,
                },
              });
              const providerThread = yield* runtime.ensureThread({
                threadId,
                modelSelection: { instanceId, model: "default" },
                runtimePolicy: {
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: "/local",
                  cloudExecution,
                },
              });
              yield* runtime.startTurn({
                appThread: makeAppThread({
                  threadId,
                  projectId: ProjectId.make("project:pi-mcp"),
                  instanceId,
                  model: "default",
                  providerThreadId: ProviderThreadId.make(providerThread.id),
                  environmentId: cloudExecution.environmentId,
                }),
                threadId,
                runId: RunId.make(`run:pi-mcp:${ordinal}`),
                runOrdinal: ordinal,
                providerTurnOrdinal: ordinal,
                attemptId: RunAttemptId.make(`attempt:pi-mcp:${ordinal}`),
                rootNodeId: NodeId.make(`node:pi-mcp:${ordinal}`),
                providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
                message: {
                  messageId: MessageId.make(`msg:pi-mcp:${ordinal}`),
                  text: "Launch a child thread",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: { instanceId, model: "default" },
                runtimePolicy: {
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: "/local",
                  cloudExecution,
                },
              });
              const events = yield* runtime.events.pipe(
                Stream.takeUntil((ev) => ev.type === "turn.terminal"),
                Stream.runCollect,
              );
              return events.find(
                (
                  ev,
                ): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
                  ev.type === "turn.terminal",
              );
            }),
          );

        const okTerminal = yield* runTurn(1);
        assert.strictEqual(okTerminal?.status, "completed");
        assert.strictEqual(spawnedCalls.length, 1);
        const call = spawnedCalls[0]!;
        assert.strictEqual(call.command, "ssh");
        const rIndex = call.args.indexOf("-R");
        assert.isAtLeast(rIndex, 0);
        const forwardSpec = call.args[rIndex + 1]!;
        const match = /^127\.0\.0\.1:(\d+):127\.0\.0\.1:4173$/u.exec(forwardSpec);
        assert.isNotNull(match);
        const remotePort = Number(match![1]);
        assert.isAtLeast(remotePort, 39_000);
        assert.isBelow(remotePort, 60_000);
        assert.include(call.args, "ExitOnForwardFailure=no");
        assert.isFalse(call.args.some((arg) => arg.includes(secretToken)));
        assert.strictEqual(call.stdinText, `${secretToken}\n`);
        const remoteScript = call.args.at(-1)!;
        assert.include(remoteScript, "IFS= read -r T3_MCP_BEARER_TOKEN");
        assert.include(
          remoteScript,
          `export T3_MCP_URL='\\''http://127.0.0.1:${remotePort}/mcp'\\''`,
        );
        assert.match(remoteScript, /pi-t3-mcp-[0-9a-f]{16}\.ts/u);
        assert.include(remoteScript, "set -- '\\''--extension'\\'' \"$T3_PI_EXT\"");

        // Error path scrubs bearer token from stderr failure message.
        failWithSecret = true;
        const errTerminal = yield* runTurn(2);
        assert.strictEqual(errTerminal?.status, "failed");
        if (errTerminal?.status === "failed") {
          assert.isFalse(errTerminal.failure.message.includes(secretToken));
          assert.include(errTerminal.failure.message, "[REDACTED]");
        }
      }),
  );
});

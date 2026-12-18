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
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  MUSE_CLOUD_ADAPTER_CAPABILITIES,
  MUSE_CLOUD_CAPABILITIES,
  buildMuseRemoteArgs,
  createMuseRemoteLineParserState,
  parseMuseRemoteLine,
  parseMuseRemoteOutput,
} from "./cloudAdapter.ts";
import { MuseDriver } from "./driver.ts";

const layerTest = TestProviderHost.layer({
  runBackgroundWork: false,
  settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP request")),
    ),
  ),
  Layer.provideMerge(NodeCrypto.layer),
);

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
    title: "Muse remote SSH test",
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

describe("Muse remote SSH cloud adapter helpers", () => {
  it("builds muse exec args with runtime mode, model, effort, session-id, and -- separator", () => {
    assert.deepStrictEqual(
      buildMuseRemoteArgs({
        prompt: "Audit build",
        model: "default",
        runtimeMode: "auto",
        nativeSessionId: null,
      }),
      ["exec", "--json", "--trust-workspace", "--", "Audit build"],
    );

    assert.deepStrictEqual(
      buildMuseRemoteArgs({
        prompt: "--explain",
        model: "muse-spark-1.3",
        reasoningEffort: "xhigh",
        runtimeMode: "full-access",
        nativeSessionId: "0194-session-uuid",
      }),
      [
        "exec",
        "--json",
        "--trust-workspace",
        "--disable-approval",
        "--disable-sandbox",
        "--model",
        "muse-spark-1.3",
        "--reasoning-effort",
        "xhigh",
        "--session-id",
        "0194-session-uuid",
        "--",
        "--explain",
      ],
    );
  });

  it("parses incremental muse JSONL events, usage, metadata, failures, and plain text fallback", () => {
    const state = createMuseRemoteLineParserState();
    const updatedAtIso = "2026-12-18T00:00:00.000Z";

    assert.deepStrictEqual(
      parseMuseRemoteLine(
        JSON.stringify({
          type: "session.started",
          session_id: "muse-sess-77",
          session_url: "https://tok:secret@muse.example/sessions/77",
          branch: "feat/muse-cloud",
          pr_url: "https://github.com/org/repo/pull/12",
        }),
        { state, updatedAtIso },
      ),
      {
        nativeSessionId: "muse-sess-77",
        nativeMetadata: {
          url: "https://muse.example/sessions/77",
          branch: "feat/muse-cloud",
          prUrl: "https://github.com/org/repo/pull/12",
        },
      },
    );

    assert.deepStrictEqual(
      parseMuseRemoteLine(
        JSON.stringify({
          type: "item.started",
          item: { itemId: "r-1", kind: "reasoning", status: "inProgress", text: "Planning..." },
        }),
        { state, updatedAtIso },
      ),
      { reasoningText: "Planning..." },
    );

    assert.deepStrictEqual(
      parseMuseRemoteLine(
        JSON.stringify({
          type: "item.delta",
          itemId: "r-1",
          delta: " step 2",
        }),
        { state, updatedAtIso },
      ),
      { reasoningDelta: " step 2" },
    );

    const toolStarted = parseMuseRemoteLine(
      JSON.stringify({
        type: "item.started",
        item: {
          itemId: "cmd-1",
          kind: "toolCall",
          tool: "bash",
          status: "inProgress",
          args: { command: "vp test" },
        },
      }),
      { state, updatedAtIso },
    );
    assert.strictEqual(toolStarted?.turnItem?.nativeItemId, "cmd-1");

    const contextLine = parseMuseRemoteLine(
      JSON.stringify({
        type: "session/contextUsage",
        usedTokens: 4_200,
        windowTokens: 256_000,
      }),
      { state, updatedAtIso },
    );
    assert.deepStrictEqual(contextLine?.contextUsage, {
      usedTokens: 4_200,
      maxTokens: 256_000,
    });

    const usageLine = parseMuseRemoteLine(
      JSON.stringify({
        type: "turn.completed",
        terminal: "completed",
        usage: {
          inputTokens: 3_000,
          outputTokens: 600,
          cachedTokens: 400,
          reasoningTokens: 150,
        },
      }),
      { state, updatedAtIso },
    );
    assert.deepStrictEqual(usageLine?.tokenUsage, {
      usedTokens: 4_200,
      maxTokens: 256_000,
      inputTokens: 3_000,
      cachedInputTokens: 400,
      outputTokens: 600,
      reasoningOutputTokens: 150,
      updatedAt: updatedAtIso,
    });

    const jsonl = [
      JSON.stringify({ type: "session.started", session_id: "muse-sess-77" }),
      JSON.stringify({
        type: "item.completed",
        item: { kind: "assistant_message", text: "Build succeeded cleanly." },
      }),
      JSON.stringify({ type: "turn.completed", terminal: "completed" }),
    ].join("\n");

    assert.deepStrictEqual(parseMuseRemoteOutput({ stdout: jsonl, stderr: "", exitCode: 0 }), {
      nativeSessionId: "muse-sess-77",
      replyText: "Build succeeded cleanly.",
    });

    const authErr = parseMuseRemoteOutput({
      stdout: JSON.stringify({
        type: "turn.failed",
        terminal: "failed",
        error: { kind: "authRequired", message: "Not logged in" },
      }),
      stderr: "",
      exitCode: 1,
    });
    assert.strictEqual(authErr.failure?.class, "permission_error");
    assert.include(authErr.failure?.message ?? "", "muse login");

    const quotaErr = parseMuseRemoteOutput({
      stdout: JSON.stringify({
        type: "turn.failed",
        terminal: "failed",
        error: { message: "HTTP 429 quota exceeded", quota: { resetsAtMs: 1_800_000_000_000 } },
      }),
      stderr: "",
      exitCode: 1,
    });
    assert.strictEqual(quotaErr.failure?.class, "usage_limit");

    assert.deepStrictEqual(
      parseMuseRemoteOutput({ stdout: "Plain output reply\n", stderr: "", exitCode: 0 }),
      { replyText: "Plain output reply" },
    );

    const stderrErrored = parseMuseRemoteOutput({
      stdout: "",
      stderr: "Failed reaching https://muse:secretpass@api.example.com/v1",
      exitCode: 1,
    });
    assert.isDefined(stderrErrored.failure);
    assert.isFalse(stderrErrored.failure!.message.includes("secretpass"));

    const cliError = new CloudCliError({
      operation: "muse-remote-ssh",
      provider: "muse",
      stage: "non_zero_exit",
      command: "ssh",
      exitCode: 255,
      summary: "rejected https://muse:tokensecret@api.example.com",
    });
    assert.isTrue(isCloudCliError(cliError));
    assert.isFalse(cliError.message.includes("tokensecret"));
    assert.isFalse("stderr" in cliError);
  });
});

it.layer(layerTest)("MuseDriver cloud routing & snapshot capabilities", (it) => {
  it.effect("stamps clean remote_ssh cloudCapabilities without UI copy onto Muse snapshots", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(888_001),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make("muse 1.4.6-R1.1\n")),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );

      const instance = yield* MuseDriver.create({
        instanceId: ProviderInstanceId.make("muse-cloud-cap"),
        displayName: "Muse Code",
        enabled: false,
        environment: [],
        config: MuseDriver.defaultConfig(),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const snapshot = yield* instance.snapshot.getSnapshot;
      assert.deepStrictEqual(snapshot.cloudCapabilities, MUSE_CLOUD_CAPABILITIES);
      assert.strictEqual(snapshot.cloudCapabilities?.executionMode, "remote_ssh");
      assert.strictEqual(snapshot.cloudCapabilities?.environmentIdKind, "ssh_target");
      assert.strictEqual(snapshot.cloudCapabilities?.supportsCancel, true);
      assert.strictEqual(snapshot.cloudCapabilities?.supportsCreateConfig, false);
      assert.strictEqual(snapshot.cloudCapabilities?.supportsDefaultEnvironment, false);
      assert.isFalse("environmentPlaceholder" in (snapshot.cloudCapabilities ?? {}));
      assert.isFalse("setupHint" in (snapshot.cloudCapabilities ?? {}));

      const cloudCaps = yield* instance.orchestrationAdapter.getCapabilities({
        cloudExecution: { environmentId: "deploy@gpu.internal:/workspace/app" },
      });
      assert.deepStrictEqual(cloudCaps, MUSE_CLOUD_ADAPTER_CAPABILITIES);
      assert.strictEqual(cloudCaps.streaming.streamsAssistantText, true);
      assert.strictEqual(cloudCaps.streaming.streamsReasoning, true);
      assert.strictEqual(cloudCaps.tools.emitsToolStarted, true);
      assert.strictEqual(cloudCaps.turns.supportsQueuedMessages, true);
    }),
  );

  it.effect(
    "streams Muse JSONL over SSH (reasoning, tools, deltas, metadata, usage) and resumes session_id",
    () =>
      Effect.gen(function* () {
        const recorded: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
          [];
        let turnIndex = 0;

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            const isSsh = ChildProcess.isStandardCommand(command) && command.command === "ssh";
            let chunks: ReadonlyArray<string> = ["muse 1.4.6-R1.1\n"];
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
                        type: "session.started",
                        session_id: "muse-remote-1",
                        session_url: "https://user:pw@muse.example/s/1",
                        branch: "feat/remote-muse",
                        pr_url: "https://github.com/org/repo/pull/9",
                      })}\n`,
                      `${JSON.stringify({
                        type: "item.started",
                        item: {
                          itemId: "reason-1",
                          kind: "reasoning",
                          status: "inProgress",
                          text: "Checking test suite",
                        },
                      })}\n`,
                      `${JSON.stringify({
                        type: "item.started",
                        item: {
                          itemId: "tool-1",
                          kind: "toolCall",
                          tool: "bash",
                          status: "inProgress",
                          args: { command: "pnpm test" },
                        },
                      })}\n`,
                      `${JSON.stringify({
                        type: "item.completed",
                        item: {
                          itemId: "tool-1",
                          kind: "toolCall",
                          tool: "bash",
                          status: "completed",
                          visibleOutput: "all green",
                          exitCode: 0,
                        },
                      })}\n`,
                      `${JSON.stringify({ type: "item.delta", itemId: "msg-1", delta: "Remote Muse " })}\n`,
                      `${JSON.stringify({ type: "item.delta", itemId: "msg-1", delta: "turn 1 complete." })}\n`,
                      `${JSON.stringify({ type: "session/contextUsage", usedTokens: 1_500, windowTokens: 200_000 })}\n`,
                      `${JSON.stringify({
                        type: "turn.completed",
                        terminal: "completed",
                        usage: {
                          inputTokens: 1_100,
                          outputTokens: 400,
                          cachedTokens: 200,
                          reasoningTokens: 80,
                        },
                      })}\n`,
                    ]
                  : [
                      `${JSON.stringify({
                        session_id: "muse-remote-1",
                        final_output: "Remote Muse turn 2 complete.",
                      })}\n`,
                    ];
            }
            const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(888_002),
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

        const instanceId = ProviderInstanceId.make("muse-cloud-route");
        const instance = yield* MuseDriver.create({
          instanceId,
          displayName: "Muse Code",
          enabled: true,
          environment: [],
          config: MuseDriver.defaultConfig(),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const target = "deploy@gpu.internal:/workspace/app";
        const parsedTarget = parseRemoteSshTarget(target)!;
        const threadId = ThreadId.make("thread:muse-remote");
        const projectId = ProjectId.make("project:muse-remote");

        const collected = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("session:muse-remote"),
              modelSelection: {
                instanceId,
                model: "muse-wonder-1.0",
                options: [{ id: "reasoningEffort", value: "high" }],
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
                model: "muse-wonder-1.0",
                options: [{ id: "reasoningEffort", value: "high" }],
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
              model: "muse-wonder-1.0",
              providerThreadId: ProviderThreadId.make(providerThread.id),
              environmentId: target,
            });

            yield* runtime.startTurn({
              appThread,
              threadId,
              runId: RunId.make("run:muse-1"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt:muse-1"),
              rootNodeId: NodeId.make("node:muse-1"),
              providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
              message: {
                messageId: MessageId.make("msg:muse-1"),
                text: "Run tests",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: {
                instanceId,
                model: "muse-wonder-1.0",
                options: [{ id: "reasoningEffort", value: "high" }],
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
              runId: RunId.make("run:muse-2"),
              runOrdinal: 2,
              providerTurnOrdinal: 2,
              attemptId: RunAttemptId.make("attempt:muse-2"),
              rootNodeId: NodeId.make("node:muse-2"),
              providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
              message: {
                messageId: MessageId.make("msg:muse-2"),
                text: "Check lint",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: { instanceId, model: "muse-wonder-1.0" },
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
            remoteBinary: "muse",
            remoteArgs: [
              "exec",
              "--json",
              "--trust-workspace",
              "--disable-approval",
              "--disable-sandbox",
              "--model",
              "muse-wonder-1.0",
              "--reasoning-effort",
              "high",
              "--",
              "Run tests",
            ],
            remotePidFile: "/tmp/t3-cloud-ssh-attempt_muse-1.pid",
          }),
        );
        assert.deepStrictEqual(
          recorded[1]!.args,
          buildRemoteSshCommandArgs({
            target: parsedTarget,
            remoteBinary: "muse",
            remoteArgs: [
              "exec",
              "--json",
              "--trust-workspace",
              "--disable-approval",
              "--disable-sandbox",
              "--model",
              "muse-wonder-1.0",
              "--session-id",
              "muse-remote-1",
              "--",
              "Check lint",
            ],
            remotePidFile: "/tmp/t3-cloud-ssh-attempt_muse-2.pid",
          }),
        );

        const firstMessages = collected.firstEvents.filter(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated",
        );
        assert.isTrue(
          firstMessages.some((m) => m.message.streaming && m.message.text === "Remote Muse "),
        );
        assert.strictEqual(firstMessages.at(-1)?.message.text, "Remote Muse turn 1 complete.");
        assert.strictEqual(firstMessages.at(-1)?.message.streaming, false);

        const turnItems = collected.firstEvents.filter(
          (
            ev,
          ): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }> =>
            ev.type === "turn_item.updated",
        );
        assert.isTrue(
          turnItems.some(
            (ev) => ev.turnItem.type === "reasoning" && ev.turnItem.text === "Checking test suite",
          ),
        );
        assert.isTrue(
          turnItems.some(
            (ev) =>
              ev.turnItem.type === "command_execution" &&
              ev.turnItem.status === "completed" &&
              ev.turnItem.input === "pnpm test" &&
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
          "https://muse.example/s/1",
        );
        assert.strictEqual(latestThread?.nativeMetadata?.cloudBranch, "feat/remote-muse");
        assert.strictEqual(
          latestThread?.nativeMetadata?.cloudPrUrl,
          "https://github.com/org/repo/pull/9",
        );
        assert.strictEqual(latestThread?.contextUsage?.usedTokens, 1_500);
        assert.strictEqual(latestThread?.contextUsage?.maxTokens, 200_000);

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
              ev.providerTurn.tokenUsage?.usedTokens === 1_500 &&
              ev.providerTurn.tokenUsage?.outputTokens === 400,
          ),
        );

        const secondReply = collected.secondEvents.find(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated",
        );
        assert.strictEqual(secondReply?.message.text, "Remote Muse turn 2 complete.");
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
              pid: ChildProcessSpawner.ProcessId(888_005),
              exitCode,
              exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make("muse 1.4.6-R1.1\n")),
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
              pid: ChildProcessSpawner.ProcessId(888_003),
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
            pid: ChildProcessSpawner.ProcessId(888_004),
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

      const instanceId = ProviderInstanceId.make("muse-cloud-interrupt");
      const instance = yield* MuseDriver.create({
        instanceId,
        displayName: "Muse Code",
        enabled: true,
        environment: [],
        config: MuseDriver.defaultConfig(),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const target = "deploy@gpu.internal:/workspace/app";
      const threadId = ThreadId.make("thread:muse-interrupt");
      const projectId = ProjectId.make("project:muse-interrupt");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("session:muse-interrupt"),
            modelSelection: { instanceId, model: "muse-wonder-1.0" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/local",
              cloudExecution: { environmentId: target },
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "muse-wonder-1.0" },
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
              model: "muse-wonder-1.0",
              providerThreadId: ProviderThreadId.make(providerThread.id),
              environmentId: target,
            }),
            threadId,
            runId: RunId.make("run:muse-hang"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt:muse-hang"),
            rootNodeId: NodeId.make("node:muse-hang"),
            providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
            message: {
              messageId: MessageId.make("msg:muse-hang"),
              text: "Run long job",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "muse-wonder-1.0" },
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
      assert.isTrue(sshCalls[0]!.at(-1)!.includes("/tmp/t3-cloud-ssh-attempt_muse-hang.pid"));
      assert.isTrue(sshCalls[1]!.at(-1)!.includes("/tmp/t3-cloud-ssh-attempt_muse-hang.pid"));
      assert.isTrue(sshCalls[1]!.at(-1)!.includes("kill -TERM"));

      failSpawn = true;
      const failEvents = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("session:muse-spawn-fail"),
            modelSelection: { instanceId, model: "muse-wonder-1.0" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/local",
              cloudExecution: { environmentId: target },
            },
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "muse-wonder-1.0" },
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
              model: "muse-wonder-1.0",
              providerThreadId: ProviderThreadId.make(providerThread.id),
              environmentId: target,
            }),
            threadId,
            runId: RunId.make("run:muse-spawn-fail"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt:muse-spawn-fail"),
            rootNodeId: NodeId.make("node:muse-spawn-fail"),
            providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
            message: {
              messageId: MessageId.make("msg:muse-spawn-fail"),
              text: "Run",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "muse-wonder-1.0" },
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

import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  buildRemoteSshCancelCommandArgs,
  buildRemoteSshCommandArgs,
  makeUniversalRemoteCloudAdapterV2,
  parseLoopbackMcpEndpoint,
  parseRemoteSshTarget,
  quotePosixShellArg,
} from "./remoteRunner.ts";
import { makeCloudCapabilities } from "./session.ts";

const decodeRemoteReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      sessionId: Schema.optional(Schema.String),
      reply: Schema.optional(Schema.String),
      delta: Schema.optional(Schema.String),
      reasoning: Schema.optional(Schema.String),
      url: Schema.optional(Schema.String),
      branch: Schema.optional(Schema.String),
    }),
  ),
);

function makeTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly environmentId: string;
}): OrchestrationV2AppThread {
  const now = DateTime.makeUnsafe(0);
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: input.projectId,
    title: "Remote SSH test",
    providerInstanceId: input.instanceId,
    modelSelection: { instanceId: input.instanceId, model: "gpt-5" },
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

describe("cloud remoteRunner", () => {
  it("parses safe SSH URLs, SCP syntax, and plain hosts while blocking injection", () => {
    assert.deepStrictEqual(parseRemoteSshTarget("ssh://alice@devbox.internal:2222/srv/repo/"), {
      destination: "alice@devbox.internal",
      host: "devbox.internal",
      username: "alice",
      port: 2222,
      remoteCwd: "/srv/repo",
    });
    assert.deepStrictEqual(parseRemoteSshTarget("deploy@10.0.0.5:/home/deploy/app"), {
      destination: "deploy@10.0.0.5",
      host: "10.0.0.5",
      username: "deploy",
      remoteCwd: "/home/deploy/app",
    });
    assert.deepStrictEqual(parseRemoteSshTarget("my-ssh-alias"), {
      destination: "my-ssh-alias",
      host: "my-ssh-alias",
    });

    assert.isNull(parseRemoteSshTarget("-oProxyCommand=whoami"));
    assert.isNull(parseRemoteSshTarget("ssh://-oProxyCommand=id@host/repo"));
    assert.isNull(parseRemoteSshTarget("user:secret@host:/repo"));
    assert.isNull(parseRemoteSshTarget("ssh://user:secret@host/repo"));
    assert.isNull(parseRemoteSshTarget("host;rm -rf /"));
    assert.isNull(parseRemoteSshTarget("   "));
  });

  it("quotes POSIX args, inserts '--' before SSH destination, and builds PID cancel commands", () => {
    const target = parseRemoteSshTarget("ssh://dev@vm.example:2202/repo'name");
    assert.isNotNull(target);
    const args = buildRemoteSshCommandArgs({
      target: target!,
      remoteBinary: "pi",
      remoteArgs: ["-p", "hello $(whoami) `id`"],
    });
    assert.deepStrictEqual(args.slice(0, 7), [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=15",
      "-p",
      "2202",
      "--",
    ]);
    assert.strictEqual(args[7], "dev@vm.example");
    assert.strictEqual(
      args[8],
      `cd ${quotePosixShellArg("/repo'name")} && 'pi' '-p' 'hello $(whoami) \`id\`'`,
    );

    const trackedArgs = buildRemoteSshCommandArgs({
      target: target!,
      remoteBinary: "pi",
      remoteArgs: ["-p", "hi"],
      remotePidFile: "/tmp/t3-cloud-ssh-attempt1.pid",
    });
    assert.isTrue(trackedArgs[8]!.includes("/tmp/t3-cloud-ssh-attempt1.pid"));

    const cancelArgs = buildRemoteSshCancelCommandArgs({
      target: target!,
      remotePidFile: "/tmp/t3-cloud-ssh-attempt1.pid",
    });
    assert.strictEqual(cancelArgs[7], "dev@vm.example");
    assert.isTrue(cancelArgs[8]!.includes("/tmp/t3-cloud-ssh-attempt1.pid"));
    assert.isTrue(cancelArgs[8]!.includes("kill -TERM"));
  });

  it.effect("clamps buffered SSH capabilities and runs buffered turn without IdAllocatorV2", () => {
    const recorded: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (command._tag === "StandardCommand") {
          recorded.push({
            command: command.command,
            args: command.args.map((arg) =>
              typeof arg === "string"
                ? arg
                : Redacted.isRedacted(arg)
                  ? String(Redacted.value(arg))
                  : String(arg),
            ),
          });
        }
        const exitCodeEffect = Effect.succeed(ChildProcessSpawner.ExitCode(0));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(101),
          exitCode: exitCodeEffect,
          exitStatus: exitCodeEffect.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.encodeText(
            Stream.make(
              JSON.stringify({ sessionId: "remote-sess-9", reply: "All checks green on VM." }),
            ),
          ),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );

    const driver = ProviderDriverKind.make("pi");
    const instanceId = ProviderInstanceId.make("pi_default");
    const projectId = ProjectId.make("proj:remote");
    const threadId = ThreadId.make("thread:remote");
    const sessionId = ProviderSessionId.make("provider-session:remote");
    const runId = RunId.make("run:remote");
    const attemptId = RunAttemptId.make("attempt:remote");
    const rootNodeId = NodeId.make("node:root");
    const messageId = MessageId.make("msg:user");

    return Effect.gen(function* () {
      const adapter = yield* makeUniversalRemoteCloudAdapterV2({
        instanceId,
        driver,
        displayName: "Pi",
        remoteBinary: "pi",
        environment: { PATH: "/usr/bin" },
        // Pass streaming capabilities without parseLine: adapter must clamp truthfully.
        capabilities: makeCloudCapabilities({
          streaming: { streamsAssistantText: true, streamsReasoning: true },
          tools: { emitsToolStarted: true },
        }),
        buildInvocation: ({ prompt, model }) => ({
          remoteArgs: ["-p", prompt, "--model", model],
        }),
        parseResult: ({ stdout }) => {
          const parsed = decodeRemoteReply(stdout);
          return {
            ...(parsed.sessionId ? { nativeSessionId: parsed.sessionId } : {}),
            ...(parsed.reply ? { replyText: parsed.reply } : {}),
          };
        },
      });

      const caps = yield* adapter.getCapabilities();
      assert.strictEqual(caps.streaming.streamsAssistantText, false);
      assert.strictEqual(caps.streaming.streamsReasoning, false);
      assert.strictEqual(caps.tools.emitsToolStarted, false);
      assert.strictEqual(caps.turns.supportsQueuedMessages, true);

      const events = yield* Effect.scoped(
        Effect.gen(function* () {
          const rt = yield* adapter.openSession({
            threadId,
            providerSessionId: sessionId,
            modelSelection: { instanceId, model: "gpt-5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/local",
              cloudExecution: { environmentId: "ssh://ubuntu@build.example/repo" },
            },
          });
          const providerThread: OrchestrationV2ProviderThread = yield* rt.ensureThread({
            threadId,
            modelSelection: { instanceId, model: "gpt-5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/local",
              cloudExecution: { environmentId: "ssh://ubuntu@build.example/repo" },
            },
          });
          const appThread = makeTestAppThread({
            threadId,
            projectId,
            instanceId,
            providerThreadId: ProviderThreadId.make(providerThread.id),
            environmentId: "ssh://ubuntu@build.example/repo",
          });

          yield* rt.startTurn({
            appThread,
            threadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId,
            rootNodeId,
            providerThread: {
              ...providerThread,
              id: ProviderThreadId.make(providerThread.id),
            },
            message: {
              messageId,
              text: "Run tests",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: { instanceId, model: "gpt-5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/local",
              cloudExecution: { environmentId: "ssh://ubuntu@build.example/repo" },
            },
          });

          return yield* rt.events.pipe(
            Stream.takeUntil((ev) => ev.type === "turn.terminal"),
            Stream.runCollect,
          );
        }),
      );

      assert.strictEqual(recorded.length, 1);
      assert.strictEqual(recorded[0]!.command, "ssh");
      assert.isTrue(recorded[0]!.args.includes("--"));
      assert.isTrue(recorded[0]!.args.includes("ubuntu@build.example"));

      const assistantMessages = events.filter(
        (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
          ev.type === "message.updated",
      );
      assert.strictEqual(assistantMessages.length, 1);
      assert.strictEqual(assistantMessages[0]!.message.text, "All checks green on VM.");

      const terminals = events.filter(
        (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
          ev.type === "turn.terminal",
      );
      assert.strictEqual(terminals.length, 1);
      assert.strictEqual(terminals[0]!.status, "completed");
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });

  it.effect(
    "streams incremental deltas, redacts invalid target credentials, and kills remote PID on interrupt",
    () => {
      const driver = ProviderDriverKind.make("muse");
      const instanceId = ProviderInstanceId.make("muse_default");
      const projectId = ProjectId.make("proj:stream");
      const threadId = ThreadId.make("thread:stream");
      const sessionId = ProviderSessionId.make("provider-session:stream");
      const runId = RunId.make("run:stream");
      const attemptId = RunAttemptId.make("attempt:stream-1");
      const rootNodeId = NodeId.make("node:root");
      const messageId = MessageId.make("msg:user");

      return Effect.gen(function* () {
        // 1) Streaming turn with deltas, reasoning, and native metadata
        const streamSpawner = ChildProcessSpawner.make(() =>
          Effect.sync(() => {
            const exitCodeEffect = Effect.succeed(ChildProcessSpawner.ExitCode(0));
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(202),
              exitCode: exitCodeEffect,
              exitStatus: exitCodeEffect.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(
                Stream.make(
                  `${JSON.stringify({ sessionId: "muse-s1", url: "https://tok:sec@muse.example/s/1", branch: "feat/remote" })}\n`,
                  `${JSON.stringify({ reasoning: "Checking..." })}\n`,
                  `${JSON.stringify({ delta: "Hello " })}\n`,
                  `${JSON.stringify({ delta: "world!" })}\n`,
                ),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );

        const streamingAdapter = yield* makeUniversalRemoteCloudAdapterV2({
          instanceId,
          driver,
          displayName: "Muse",
          remoteBinary: "muse",
          environment: { PATH: "/usr/bin" },
          buildInvocation: ({ prompt }) => ({ remoteArgs: ["exec", "--json", prompt] }),
          parseLine: ({ line }) => {
            if (!line.trim()) return null;
            const parsed = decodeRemoteReply(line);
            return {
              ...(parsed.sessionId ? { nativeSessionId: parsed.sessionId } : {}),
              ...(parsed.url || parsed.branch
                ? { nativeMetadata: { url: parsed.url, branch: parsed.branch } }
                : {}),
              ...(parsed.reasoning ? { reasoningDelta: parsed.reasoning } : {}),
              ...(parsed.delta ? { assistantDelta: parsed.delta } : {}),
            };
          },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, streamSpawner));

        const streamCaps = yield* streamingAdapter.getCapabilities();
        assert.strictEqual(streamCaps.streaming.streamsAssistantText, true);

        const streamEvents = yield* Effect.scoped(
          Effect.gen(function* () {
            const rt = yield* streamingAdapter.openSession({
              threadId,
              providerSessionId: sessionId,
              modelSelection: { instanceId, model: "muse-1" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/local",
                cloudExecution: { environmentId: "ssh://dev@vm.example/repo" },
              },
            });
            const providerThread = yield* rt.ensureThread({
              threadId,
              modelSelection: { instanceId, model: "muse-1" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/local",
                cloudExecution: { environmentId: "ssh://dev@vm.example/repo" },
              },
            });
            yield* rt.startTurn({
              appThread: makeTestAppThread({
                threadId,
                projectId,
                instanceId,
                providerThreadId: ProviderThreadId.make(providerThread.id),
                environmentId: "ssh://dev@vm.example/repo",
              }),
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId,
              rootNodeId,
              providerThread,
              message: {
                messageId,
                text: "Say hi",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: { instanceId, model: "muse-1" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/local",
                cloudExecution: { environmentId: "ssh://dev@vm.example/repo" },
              },
            });
            return yield* rt.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
          }),
        );

        const messages = streamEvents.filter(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated",
        );
        assert.isTrue(messages.some((m) => m.message.streaming && m.message.text === "Hello "));
        assert.strictEqual(messages.at(-1)?.message.text, "Hello world!");
        assert.strictEqual(messages.at(-1)?.message.streaming, false);

        const threadUpdates = streamEvents.filter(
          (
            ev,
          ): ev is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { type: "provider_thread.updated" }
          > => ev.type === "provider_thread.updated",
        );
        assert.strictEqual(
          threadUpdates.at(-1)?.providerThread.nativeMetadata?.cloudSessionUrl,
          "https://muse.example/s/1",
        );
        assert.strictEqual(
          threadUpdates.at(-1)?.providerThread.nativeMetadata?.cloudBranch,
          "feat/remote",
        );

        // 2) Invalid target with embedded password must be redacted in failure message
        const badTargetEvents = yield* Effect.scoped(
          Effect.gen(function* () {
            const rt = yield* streamingAdapter.openSession({
              threadId,
              providerSessionId: sessionId,
              modelSelection: { instanceId, model: "muse-1" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/local",
                cloudExecution: { environmentId: "user:supersecret@vm.example:/repo" },
              },
            });
            const providerThread = yield* rt.ensureThread({
              threadId,
              modelSelection: { instanceId, model: "muse-1" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/local",
                cloudExecution: { environmentId: "user:supersecret@vm.example:/repo" },
              },
            });
            yield* rt.startTurn({
              appThread: makeTestAppThread({
                threadId,
                projectId,
                instanceId,
                providerThreadId: ProviderThreadId.make(providerThread.id),
                environmentId: "user:supersecret@vm.example:/repo",
              }),
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt:bad"),
              rootNodeId,
              providerThread,
              message: {
                messageId,
                text: "Say hi",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: { instanceId, model: "muse-1" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/local",
                cloudExecution: { environmentId: "user:supersecret@vm.example:/repo" },
              },
            });
            return yield* rt.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
          }),
        );
        const failedTerminal = badTargetEvents.find(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
            ev.type === "turn.terminal",
        );
        assert.strictEqual(failedTerminal?.status, "failed");
        assert.isFalse(failedTerminal?.failure?.message.includes("supersecret") ?? true);
        assert.isTrue(failedTerminal?.failure?.message.includes("user@vm.example:/repo") ?? false);

        // 3) Interrupting an active SSH turn dispatches remote PID cleanup over SSH
        const startedDeferred = yield* Deferred.make<void>();
        const spawnedCalls: Array<ReadonlyArray<string>> = [];
        const hangingSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args =
              command._tag === "StandardCommand"
                ? command.args.map((arg) =>
                    typeof arg === "string"
                      ? arg
                      : Redacted.isRedacted(arg)
                        ? String(Redacted.value(arg))
                        : String(arg),
                  )
                : [];
            spawnedCalls.push(args);
            const isCancel = spawnedCalls.length > 1;
            if (!isCancel) {
              yield* Deferred.succeed(startedDeferred, undefined);
              const neverExit = Effect.never as Effect.Effect<ChildProcessSpawner.ExitCode>;
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(303),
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
            const exitCodeEffect = Effect.succeed(ChildProcessSpawner.ExitCode(0));
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(304),
              exitCode: exitCodeEffect,
              exitStatus: exitCodeEffect.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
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

        const interruptAdapter = yield* makeUniversalRemoteCloudAdapterV2({
          instanceId,
          driver,
          displayName: "Muse",
          remoteBinary: "muse",
          environment: { PATH: "/usr/bin" },
          buildInvocation: ({ prompt }) => ({ remoteArgs: ["exec", prompt] }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, hangingSpawner));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const rt = yield* interruptAdapter.openSession({
              threadId,
              providerSessionId: sessionId,
              modelSelection: { instanceId, model: "muse-1" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/local",
                cloudExecution: { environmentId: "ssh://dev@vm.example/repo" },
              },
            });
            const providerThread = yield* rt.ensureThread({
              threadId,
              modelSelection: { instanceId, model: "muse-1" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/local",
                cloudExecution: { environmentId: "ssh://dev@vm.example/repo" },
              },
            });
            yield* rt.startTurn({
              appThread: makeTestAppThread({
                threadId,
                projectId,
                instanceId,
                providerThreadId: ProviderThreadId.make(providerThread.id),
                environmentId: "ssh://dev@vm.example/repo",
              }),
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt:hang"),
              rootNodeId,
              providerThread,
              message: {
                messageId,
                text: "Long task",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: { instanceId, model: "muse-1" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/local",
                cloudExecution: { environmentId: "ssh://dev@vm.example/repo" },
              },
            });
            yield* Deferred.await(startedDeferred);
            const firstEvent = yield* rt.events.pipe(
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
            if (firstEvent._tag !== "Some") {
              assert.fail("Expected provider_turn.updated event");
            }
            yield* rt.interruptTurn({
              providerThread,
              providerTurnId: firstEvent.value.providerTurn.id,
            });
          }),
        );

        assert.strictEqual(spawnedCalls.length, 2);
        assert.isTrue(spawnedCalls[0]!.at(-1)!.includes("/tmp/t3-cloud-ssh-attempt_hang.pid"));
        assert.isTrue(spawnedCalls[1]!.at(-1)!.includes("/tmp/t3-cloud-ssh-attempt_hang.pid"));
        assert.isTrue(spawnedCalls[1]!.at(-1)!.includes("kill -TERM"));
      });
    },
  );

  it("parses loopback MCP endpoints and builds -R reverse tunnel SSH args without secrets in argv", () => {
    assert.deepStrictEqual(parseLoopbackMcpEndpoint("http://127.0.0.1:3773/mcp"), {
      host: "127.0.0.1",
      port: 3773,
    });
    assert.deepStrictEqual(parseLoopbackMcpEndpoint("http://localhost:4173/mcp/"), {
      host: "127.0.0.1",
      port: 4173,
    });
    assert.deepStrictEqual(parseLoopbackMcpEndpoint("http://[::1]:5173/mcp"), {
      host: "[::1]",
      port: 5173,
    });
    assert.isNull(parseLoopbackMcpEndpoint("https://example.com/mcp"));
    assert.isNull(parseLoopbackMcpEndpoint("http://127.0.0.1:3773/other"));
    assert.isNull(parseLoopbackMcpEndpoint("http://127.0.0.1/mcp"));
    assert.isNull(parseLoopbackMcpEndpoint(undefined));

    const target = parseRemoteSshTarget("ssh://dev@vm.example:2202/repo");
    assert.isNotNull(target);
    const args = buildRemoteSshCommandArgs({
      target: target!,
      remoteBinary: "pi",
      remoteArgs: ["-p", "--", "hello"],
      remotePidFile: "/tmp/t3-cloud-ssh-mcp-1.pid",
      mcpTunnel: {
        localHost: "127.0.0.1",
        localPort: 3773,
        remotePort: 45_678,
        remoteUrl: "http://127.0.0.1:45678/mcp",
        remotePreamble: `T3_PI_EXT="/cache/ext.ts"`,
        remoteExtraArgsFromEnv: [{ flag: "--extension", envVar: "T3_PI_EXT" }],
      },
    });
    const rIdx = args.indexOf("-R");
    assert.isAtLeast(rIdx, 0);
    assert.strictEqual(args[rIdx + 1], "127.0.0.1:45678:127.0.0.1:3773");
    assert.include(args, "ExitOnForwardFailure=no");
    const remoteScript = args.at(-1)!;
    assert.include(remoteScript, "IFS= read -r T3_MCP_BEARER_TOKEN");
    assert.include(remoteScript, "export T3_MCP_BEARER_TOKEN");
    assert.include(remoteScript, "export T3_MCP_URL='\\''http://127.0.0.1:45678/mcp'\\''");
    assert.include(remoteScript, "set -- '\\''--extension'\\'' \"$T3_PI_EXT\"");
  });

  it.effect(
    "delivers MCP bearer on SSH stdin line 1 with -R loopback tunnel, never in argv, and scrubs bearer from stderr errors",
    () =>
      Effect.gen(function* () {
        const secretToken = "remote-runner-secret-bearer-token-xyz";
        const calls: Array<{
          readonly args: ReadonlyArray<string>;
          readonly stdinText: string | undefined;
        }> = [];
        let failMode = false;

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            let stdinText: string | undefined;
            const args = ChildProcess.isStandardCommand(command)
              ? command.args.map((arg) =>
                  Redacted.isRedacted(arg) ? String(Redacted.value(arg)) : String(arg),
                )
              : [];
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
            }
            calls.push({ args, stdinText });
            const stdoutText = failMode ? "" : "Remote SSH MCP turn succeeded.\n";
            const stderrText = failMode ? `SSH failed echoing ${secretToken}` : "";
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(44_401),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(failMode ? 1 : 0)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(failMode ? 1 : 0),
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

        const instanceId = ProviderInstanceId.make("ssh-mcp-runner");
        const driver = ProviderDriverKind.make("pi");
        const threadId = ThreadId.make("thread:ssh-mcp-runner");
        const projectId = ProjectId.make("project:ssh-mcp-runner");

        const runWithLayer = Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId,
            providerSessionId: "mcp-cred-ssh-runner",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:4242/mcp",
            authorizationHeader: `Bearer ${secretToken}`,
            browserToolsAvailable: false,
          });

          const adapter = yield* makeUniversalRemoteCloudAdapterV2({
            instanceId,
            driver,
            displayName: "RemoteTool",
            remoteBinary: "remote-cli",
            environment: { PATH: "/usr/bin" },
            enableMcpReverseTunnel: true,
            pickRemoteTunnelPort: () => 48_123,
            buildInvocation: ({ prompt }) => ({
              remoteArgs: ["run", prompt],
              stdinText: "payload-line-2\n",
            }),
          });

          const executeTurn = (ordinal: number) =>
            Effect.scoped(
              Effect.gen(function* () {
                const rt = yield* adapter.openSession({
                  threadId,
                  providerSessionId: ProviderSessionId.make(`session:ssh-mcp-${ordinal}`),
                  modelSelection: { instanceId, model: "default" },
                  runtimePolicy: {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd: "/tmp/local",
                    cloudExecution: { environmentId: "ssh://dev@vm.example/repo" },
                  },
                });
                const providerThread = yield* rt.ensureThread({
                  threadId,
                  modelSelection: { instanceId, model: "default" },
                  runtimePolicy: {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd: "/tmp/local",
                    cloudExecution: { environmentId: "ssh://dev@vm.example/repo" },
                  },
                });
                yield* rt.startTurn({
                  appThread: makeTestAppThread({
                    threadId,
                    projectId,
                    instanceId,
                    providerThreadId: ProviderThreadId.make(providerThread.id),
                    environmentId: "ssh://dev@vm.example/repo",
                  }),
                  threadId,
                  runId: RunId.make(`run:ssh-mcp:${ordinal}`),
                  runOrdinal: ordinal,
                  providerTurnOrdinal: ordinal,
                  attemptId: RunAttemptId.make(`attempt:ssh-mcp:${ordinal}`),
                  rootNodeId: NodeId.make(`node:ssh-mcp:${ordinal}`),
                  providerThread,
                  message: {
                    messageId: MessageId.make(`msg:ssh-mcp:${ordinal}`),
                    text: "Run with MCP tunnel",
                    attachments: [],
                    createdBy: "user",
                    creationSource: "web",
                  },
                  modelSelection: { instanceId, model: "default" },
                  runtimePolicy: {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd: "/tmp/local",
                    cloudExecution: { environmentId: "ssh://dev@vm.example/repo" },
                  },
                });
                const events = yield* rt.events.pipe(
                  Stream.takeUntil((ev) => ev.type === "turn.terminal"),
                  Stream.runCollect,
                );
                return events.find(
                  (
                    ev,
                  ): ev is Extract<
                    ProviderAdapter.ProviderAdapterEvent,
                    { type: "turn.terminal" }
                  > => ev.type === "turn.terminal",
                );
              }),
            );

          const okTerminal = yield* executeTurn(1);
          assert.strictEqual(okTerminal?.status, "completed");
          assert.strictEqual(calls.length, 1);
          const firstCall = calls[0]!;
          const rIdx = firstCall.args.indexOf("-R");
          assert.isAtLeast(rIdx, 0);
          assert.strictEqual(firstCall.args[rIdx + 1], "127.0.0.1:48123:127.0.0.1:4242");
          assert.include(firstCall.args, "ExitOnForwardFailure=no");
          assert.isFalse(firstCall.args.some((arg) => arg.includes(secretToken)));
          assert.strictEqual(firstCall.stdinText, `${secretToken}\npayload-line-2\n`);

          failMode = true;
          const failTerminal = yield* executeTurn(2);
          assert.strictEqual(failTerminal?.status, "failed");
          if (failTerminal?.status === "failed") {
            assert.isFalse(failTerminal.failure.message.includes(secretToken));
            assert.include(failTerminal.failure.message, "[REDACTED]");
          }
        }).pipe(
          Effect.provide(
            Layer.merge(
              McpProviderSessions.layer,
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          ),
        );

        yield* runWithLayer;
      }),
  );
});

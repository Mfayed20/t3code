import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  GitRefName,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CLOUD_TEST_SESSION_ID,
  CLOUD_TEST_THREAD_ID,
  cloudTestAllocatorLayer,
  collectEventsUntilTerminal,
  makeCloudTurnInput,
  makeFakeSpawner,
} from "./CloudTestKit.testkit.ts";
import { makeClaudeCloudAdapterV2 } from "./ClaudeCloudAdapterV2.ts";
import { buildClaudeCloudLaunchArgs, sanitizeClaudeCloudEnv } from "./ClaudeCloudProtocol.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const INSTANCE_ID = ProviderInstanceId.make("claude_test");

describe("ClaudeCloudAdapterV2", () => {
  it("strips inherited CLAUDECODE and ANTHROPIC_* env vars unless explicitly configured", () => {
    const cleaned = sanitizeClaudeCloudEnv(
      {
        PATH: "/usr/bin",
        CLAUDECODE: "1",
        CLAUDE_CODE_ENTRYPOINT: "cli",
        ANTHROPIC_API_KEY: "sk-ant-ambient",
        ANTHROPIC_BASE_URL: "https://proxy.example",
        ANTHROPIC_CUSTOM_HEADERS: "x-test: 1",
        KEEP_ME: "yes",
      },
      new Set(["ANTHROPIC_API_KEY"]),
    );
    assert.strictEqual(cleaned.PATH, "/usr/bin");
    assert.strictEqual(cleaned.KEEP_ME, "yes");
    assert.isUndefined(cleaned.CLAUDECODE);
    assert.isUndefined(cleaned.CLAUDE_CODE_ENTRYPOINT);
    assert.isUndefined(cleaned.ANTHROPIC_BASE_URL);
    assert.isUndefined(cleaned.ANTHROPIC_CUSTOM_HEADERS);
    assert.strictEqual(cleaned.ANTHROPIC_API_KEY, "sk-ant-ambient");
  });

  it.effect(
    "writes ephemeral 0600 --mcp-config JSON without leaking bearer token in argv and unlinks it after each turn",
    () => {
      const secretToken = "claude-cloud-secret-bearer-token-456";
      const observedPaths: Array<string> = [];
      const observedContents: Array<{ readonly mode: number; readonly body: string }> = [];

      return Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: "mcp-cred-claude",
            providerInstanceId: INSTANCE_ID,
            endpoint: "http://127.0.0.1:3773/mcp",
            remoteEndpoint: "https://t3-claude.example.com/mcp",
            authorizationHeader: `Bearer ${secretToken}`,
            browserToolsAvailable: false,
          });

          const inspectMcpArg = (args: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              assert.isFalse(args.some((arg) => arg.includes(secretToken)));
              const idx = args.indexOf("--mcp-config");
              assert.isAtLeast(idx, 0);
              const filePath = args[idx + 1]!;
              observedPaths.push(filePath);
              const stat = yield* fs.stat(filePath);
              const body = yield* fs.readFileString(filePath);
              observedContents.push({ mode: stat.mode & 0o777, body });
            }).pipe(Effect.orDie);

          const ptyLayer = Layer.succeed(
            PtyAdapter.PtyAdapter,
            PtyAdapter.PtyAdapter.of({
              spawn: (input) =>
                inspectMcpArg(input.args ?? []).pipe(
                  Effect.as({
                    pid: 602,
                    write: () => {},
                    resize: () => {},
                    kill: () => {},
                    onData: (cb: (data: string) => void) => {
                      queueMicrotask(() => {
                        cb("Session ID: session_claude_mcp_1\r\n");
                      });
                      return () => {};
                    },
                    onExit: () => () => {},
                  }),
                ),
            }),
          );
          const { spawner } = makeFakeSpawner((call) => {
            if (call.args.includes("stream-json")) {
              return Effect.succeed({
                stdout: `${JSON.stringify({
                  type: "control_response",
                  response: { request_id: "t1", messages: [{ role: "assistant", content: "Hi" }] },
                })}\n`,
                exitCode: 0,
              });
            }
            return inspectMcpArg(call.args).pipe(
              Effect.as({
                stdout: JSON.stringify({
                  ok: true,
                  session_id: "session_claude_mcp_1",
                  result: "Follow-up ok",
                }),
                exitCode: 0,
              }),
            );
          });

          const adapter = yield* makeClaudeCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "/usr/local/bin/claude",
            environment: { PATH: "/usr/bin" },
          }).pipe(
            Effect.provide(ptyLayer),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: {
              cwd: null,
              runtimeMode: "full-access",
              interactionMode: "default",
              cloudExecution: {},
            },
          });
          assert.strictEqual(session.idleTimeoutMs, 10_000);
          const pt = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: {
              cwd: null,
              runtimeMode: "full-access",
              interactionMode: "default",
              cloudExecution: {},
            },
          });

          const f1 = yield* Effect.forkChild(collectEventsUntilTerminal(session.events));
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              model: "default",
              providerThread: pt,
              prompt: "Turn 1",
              cloudExecution: {},
            }),
          );
          yield* Fiber.join(f1);

          const f2 = yield* Effect.forkChild(collectEventsUntilTerminal(session.events));
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              model: "default",
              providerThread: {
                ...pt,
                nativeThreadRef: {
                  driver: CLAUDE_DRIVER,
                  nativeId: "session_claude_mcp_1",
                  strength: "strong",
                },
              },
              prompt: "Turn 2",
              ordinal: 2,
              cloudExecution: {},
            }),
          );
          yield* Fiber.join(f2);

          assert.strictEqual(observedPaths.length, 2);
          for (const observed of observedContents) {
            assert.strictEqual(observed.mode, 0o600);
            assert.deepStrictEqual(JSON.parse(observed.body), {
              mcpServers: {
                "t3-code": {
                  type: "http",
                  url: "https://t3-claude.example.com/mcp",
                  headers: { Authorization: `Bearer ${secretToken}` },
                },
              },
            });
          }
          for (const filePath of observedPaths) {
            assert.isFalse(yield* fs.exists(filePath));
          }
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(cloudTestAllocatorLayer, McpProviderSessions.layer, NodeServices.layer),
        ),
      );
    },
  );

  it.effect(
    "launches turn 1 in PTY, reads transcript, and sends follow-ups over stdin JSON",
    () => {
      const ptySpawnArgs: Array<ReadonlyArray<string>> = [];
      const dataListeners = new Set<(chunk: string) => void>();
      const ptyReady = Deferred.makeUnsafe<void>();
      const ptyProcess: PtyAdapter.PtyProcess = {
        pid: 77,
        write: () => {},
        resize: () => {},
        kill: () => {},
        onData: (cb) => {
          dataListeners.add(cb);
          Deferred.doneUnsafe(ptyReady, Exit.void);
          return () => void dataListeners.delete(cb);
        },
        onExit: () => () => {},
      };
      const ptyLayer = Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: (spawnInput) =>
            Effect.sync(() => {
              ptySpawnArgs.push(spawnInput.args ?? []);
              return ptyProcess;
            }),
        }),
      );

      const { calls, spawner } = makeFakeSpawner((call) => {
        if (call.args.includes("stream-json")) {
          return Effect.succeed({
            stdout: `${JSON.stringify({
              type: "control_response",
              response: {
                request_id: "transcript_1",
                messages: [
                  { role: "user", content: "Inspect PR" },
                  { role: "assistant", content: "Cloud session reviewed your PR." },
                ],
              },
            })}\n`,
            exitCode: 0,
          });
        }
        return Effect.succeed({
          stdout: JSON.stringify({
            ok: true,
            session_id: "session_claude_01",
            url: "https://claude.ai/code/session_claude_01",
            result: "Applied requested follow-up cleanly.",
          }),
          exitCode: 0,
        });
      });

      const layer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ptyLayer,
        cloudTestAllocatorLayer,
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const cloudExecution = { environmentId: "env_claude_prod", label: "Prod" };
          const adapter = yield* makeClaudeCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "",
            environment: { PATH: "/usr/bin", CLAUDECODE: "nested" },
          });
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: {
              instanceId: INSTANCE_ID,
              model: "claude-fable-5-2",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/repo",
              cloudExecution,
            },
          });
          const thread1 = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: {
              instanceId: INSTANCE_ID,
              model: "claude-fable-5-2",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/repo",
              cloudExecution,
            },
          });

          const collectFiber1 = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread1,
              prompt: "Inspect PR",
              model: "claude-fable-5-2",
              cloudExecution,
            }),
          );
          yield* Deferred.await(ptyReady);
          for (const listener of dataListeners) {
            listener(
              "\u001B[32mSession ID: session_claude_01\u001B[0m\r\nhttps://claude.ai/code/session_claude_01\r\n",
            );
          }
          const events1 = yield* Fiber.join(collectFiber1);
          assert.strictEqual(
            events1.find((event) => event.type === "turn.terminal")?.status,
            "completed",
          );
          assert.deepStrictEqual(ptySpawnArgs[0], [
            "--cloud",
            "--settings",
            JSON.stringify({ remote: { defaultEnvironmentId: "env_claude_prod" } }),
            "--model",
            "claude-fable-5-2",
            "--",
            "Inspect PR",
          ]);
          const boundThread = [...events1]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(boundThread?.nativeThreadRef?.nativeId, "session_claude_01");
          assert.isTrue(
            events1.some(
              (event) =>
                event.type === "message.updated" &&
                event.message.text === "Cloud session reviewed your PR.",
            ),
          );

          const collectFiber2 = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: boundThread!,
              prompt: "Fix lint too",
              model: "claude-fable-5-2",
              ordinal: 2,
            }),
          );
          const events2 = yield* Fiber.join(collectFiber2);
          assert.strictEqual(
            events2.find((event) => event.type === "turn.terminal")?.status,
            "completed",
          );
          const followupCall = calls.find(
            (call) => call.args.includes("-p") && call.args.includes("--cloud"),
          );
          assert.deepStrictEqual(followupCall?.args, [
            "-p",
            "--cloud",
            "session_claude_01",
            "--output-format",
            "json",
          ]);
          assert.strictEqual(followupCall?.stdinText, "Fix lint too");
          assert.isUndefined(followupCall?.env["CLAUDECODE"]);

          const snapshot = yield* session.readThreadSnapshot({
            providerThread: boundThread!,
          });
          assert.strictEqual(snapshot.messages.length, 2);
          assert.strictEqual(snapshot.messages[1]?.text, "Cloud session reviewed your PR.");
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect("fails fast on first-run theme picker and cleans up on interrupt", () => {
    let killed = false;
    const dataListeners = new Set<(chunk: string) => void>();
    const ptyReady = Deferred.makeUnsafe<void>();
    const ptyProcess: PtyAdapter.PtyProcess = {
      pid: 88,
      write: () => {},
      resize: () => {},
      kill: () => {
        killed = true;
      },
      onData: (cb) => {
        dataListeners.add(cb);
        Deferred.doneUnsafe(ptyReady, Exit.void);
        return () => void dataListeners.delete(cb);
      },
      onExit: () => () => {},
    };
    const ptyLayer = Layer.succeed(
      PtyAdapter.PtyAdapter,
      PtyAdapter.PtyAdapter.of({ spawn: () => Effect.succeed(ptyProcess) }),
    );
    const { spawner } = makeFakeSpawner(() => Effect.succeed({ exitCode: 0 }));
    const layer = Layer.mergeAll(
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ptyLayer,
      cloudTestAllocatorLayer,
    );

    return Effect.scoped(
      Effect.gen(function* () {
        const ids = yield* IdAllocator.IdAllocatorV2;
        const adapter = yield* makeClaudeCloudAdapterV2({
          instanceId: INSTANCE_ID,
          binaryPath: "",
          environment: { PATH: "/usr/bin" },
        });
        const session = yield* adapter.openSession({
          threadId: CLOUD_TEST_THREAD_ID,
          providerSessionId: CLOUD_TEST_SESSION_ID,
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "default",
          },
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
        });
        const thread = yield* session.ensureThread({
          threadId: CLOUD_TEST_THREAD_ID,
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "default",
          },
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
        });

        const collectFiber1 = yield* collectEventsUntilTerminal(session.events).pipe(
          Effect.forkChild,
        );
        yield* session.startTurn(
          makeCloudTurnInput({
            instanceId: INSTANCE_ID,
            providerThread: thread,
            prompt: "Hello",
            model: "default",
          }),
        );
        yield* Deferred.await(ptyReady);
        for (const listener of dataListeners) {
          listener("Choose the text style that looks best");
        }
        const events1 = yield* Fiber.join(collectFiber1);
        const terminal1 = events1.find((event) => event.type === "turn.terminal");
        assert.strictEqual(terminal1?.status, "failed");
        if (terminal1?.status === "failed") {
          assert.strictEqual(terminal1.failure.class, "permission_error");
          assert.include(terminal1.failure.message, "first-run");
        }
        assert.isTrue(killed);

        // Interrupt a running launch cleanly.
        const ready2 = Deferred.makeUnsafe<void>();
        const listeners2 = new Set<(chunk: string) => void>();
        killed = false;
        const ptyLayer2 = Layer.succeed(
          PtyAdapter.PtyAdapter,
          PtyAdapter.PtyAdapter.of({
            spawn: () =>
              Effect.succeed({
                pid: 89,
                write: () => {},
                resize: () => {},
                kill: () => {
                  killed = true;
                },
                onData: (cb) => {
                  listeners2.add(cb);
                  Deferred.doneUnsafe(ready2, Exit.void);
                  return () => void listeners2.delete(cb);
                },
                onExit: () => () => {},
              }),
          }),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const adapter2 = yield* makeClaudeCloudAdapterV2({
              instanceId: INSTANCE_ID,
              binaryPath: "",
              environment: { PATH: "/usr/bin" },
            });
            const session2 = yield* adapter2.openSession({
              threadId: CLOUD_TEST_THREAD_ID,
              providerSessionId: CLOUD_TEST_SESSION_ID,
              modelSelection: {
                instanceId: INSTANCE_ID,
                model: "default",
              },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/repo",
              },
            });
            const thread2 = yield* session2.ensureThread({
              threadId: CLOUD_TEST_THREAD_ID,
              modelSelection: {
                instanceId: INSTANCE_ID,
                model: "default",
              },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/repo",
              },
            });
            const collectFiber2 = yield* collectEventsUntilTerminal(session2.events).pipe(
              Effect.forkChild,
            );
            const turnInput2 = makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread2,
              prompt: "Cancel me",
              model: "default",
            });
            yield* session2.startTurn(turnInput2);
            yield* Deferred.await(ready2);
            yield* session2.interruptTurn({
              providerThread: thread2,
              providerTurnId: ids.derive.providerTurn({
                driver: CLAUDE_DRIVER,
                nativeTurnId: `${thread2.id}:attempt:${turnInput2.attemptId}`,
              }),
            });
            const events2 = yield* Fiber.join(collectFiber2);
            assert.strictEqual(
              events2.find((event) => event.type === "turn.terminal")?.status,
              "interrupted",
            );
            assert.isTrue(killed);
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
              ptyLayer2,
              cloudTestAllocatorLayer,
            ),
          ),
        );
      }),
    ).pipe(Effect.provide(layer));
  });

  it.effect(
    "plans create_with_handoff on mid-thread model switches and fails turn if a bound thread is forced onto a mismatched model",
    () => {
      const ptyLayer = Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: () => Effect.die(new Error("PTY should not spawn on mismatched bound thread")),
        }),
      );
      const { calls, spawner } = makeFakeSpawner(() => Effect.succeed({ exitCode: 0 }));
      const layer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ptyLayer,
        cloudTestAllocatorLayer,
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeClaudeCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "",
            environment: { PATH: "/usr/bin" },
          });
          const capabilities = yield* adapter.getCapabilities();
          const plan = yield* adapter.planSelectionTransition({
            current: { instanceId: INSTANCE_ID, model: "claude-opus-5-5" },
            target: { instanceId: INSTANCE_ID, model: "claude-fable-5-2" },
            sessionCapabilities: capabilities,
          });
          assert.strictEqual(plan.type, "create_with_handoff");

          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "claude-opus-5-5" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
          });
          const baseThread = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "claude-opus-5-5" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
          });
          const lockedThread = yield* session.resumeThread({
            providerThread: {
              ...baseThread,
              nativeThreadRef: {
                driver: CLAUDE_DRIVER,
                nativeId: "session_locked_1",
                strength: "strong",
              },
              nativeMetadata: {
                modelSelection: { instanceId: INSTANCE_ID, model: "claude-opus-5-5" },
              },
            },
          });

          const collectFiber = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: lockedThread,
              prompt: "Switch model",
              model: "claude-fable-5-2",
              ordinal: 2,
            }),
          );
          const events = yield* Fiber.join(collectFiber);
          const terminal = events.find((event) => event.type === "turn.terminal");
          assert.strictEqual(terminal?.status, "failed");
          if (terminal?.status === "failed") {
            assert.strictEqual(terminal.failure.class, "validation_error");
          }
          assert.strictEqual(calls.length, 0);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "surfaces is_error follow-up text and fails readThreadSnapshot on control response errors",
    () => {
      const ptyLayer = Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: () => Effect.die(new Error("Unexpected PTY spawn")),
        }),
      );
      const { spawner } = makeFakeSpawner((call) => {
        if (call.args.includes("stream-json")) {
          return Effect.succeed({
            stdout: `${JSON.stringify({
              type: "control_response",
              response: {
                request_id: "transcript_1",
                subtype: "error",
                error: "Session archived",
              },
            })}\n`,
            exitCode: 0,
          });
        }
        return Effect.succeed({
          stdout: JSON.stringify({
            is_error: true,
            result: "Usage limit exceeded",
          }),
          exitCode: 0,
        });
      });
      const layer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ptyLayer,
        cloudTestAllocatorLayer,
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeClaudeCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "",
            environment: { PATH: "/usr/bin" },
          });
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "claude-fable-5-2" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
          });
          const initial = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "claude-fable-5-2" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
          });
          const lockedThread = yield* session.resumeThread({
            providerThread: {
              ...initial,
              nativeThreadRef: {
                driver: CLAUDE_DRIVER,
                nativeId: "session_err_1",
                strength: "strong",
              },
            },
          });

          const collectFiber = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: lockedThread,
              prompt: "Follow up",
              model: "claude-fable-5-2",
              ordinal: 2,
            }),
          );
          const events = yield* Fiber.join(collectFiber);
          const terminal = events.find((event) => event.type === "turn.terminal");
          assert.strictEqual(terminal?.status, "failed");
          if (terminal?.status === "failed") {
            assert.strictEqual(terminal.failure.class, "usage_limit");
            assert.include(terminal.failure.message, "Usage limit exceeded");
          }

          const snapshotError = yield* session
            .readThreadSnapshot({ providerThread: lockedThread })
            .pipe(Effect.flip);
          assert.include(String(snapshotError.cause), "Session archived");
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "handles prompt echo containing error phrases, split URL chunks, and unchanged Turn 2 transcript",
    () => {
      const ptySpawnArgs: Array<ReadonlyArray<string>> = [];
      const dataListeners = new Set<(chunk: string) => void>();
      const ptyReady = Deferred.makeUnsafe<void>();
      const ptyLayer = Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: (spawnInput) =>
            Effect.sync(() => {
              ptySpawnArgs.push(spawnInput.args ?? []);
              return {
                pid: 99,
                write: () => {},
                resize: () => {},
                kill: () => {},
                onData: (cb) => {
                  dataListeners.add(cb);
                  Deferred.doneUnsafe(ptyReady, Exit.void);
                  return () => void dataListeners.delete(cb);
                },
                onExit: () => () => {},
              };
            }),
        }),
      );
      const { spawner } = makeFakeSpawner((call) => {
        if (call.args.includes("stream-json")) {
          return Effect.succeed({
            stdout: `${JSON.stringify({
              type: "control_response",
              response: {
                request_id: "transcript_1",
                messages: [
                  { role: "user", content: "Investigate rate limit" },
                  { role: "assistant", content: "Turn 1 cloud result." },
                ],
              },
            })}\n`,
            exitCode: 0,
          });
        }
        return Effect.succeed({
          stdout: JSON.stringify({
            ok: true,
            session_id: "session_split_99",
            result: "",
          }),
          exitCode: 0,
        });
      });
      const layer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ptyLayer,
        cloudTestAllocatorLayer,
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeClaudeCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "",
            environment: { PATH: "/usr/bin" },
          });
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/repo",
              cloudExecution: {},
            },
          });
          const thread1 = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/repo",
              cloudExecution: {},
            },
          });

          const collect1 = yield* collectEventsUntilTerminal(session.events).pipe(Effect.forkChild);
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread1,
              prompt: "Investigate rate limit",
              model: "default",
              cloudExecution: {},
            }),
          );
          yield* Deferred.await(ptyReady);
          for (const listener of dataListeners) {
            listener("Investigate rate limit\r\n");
            listener("https://claude.ai/code/session_spli");
          }
          yield* Effect.yieldNow;
          for (const listener of dataListeners) {
            listener("t_99\r\n");
          }
          const events1 = yield* Fiber.join(collect1);
          assert.isFalse(ptySpawnArgs[0]?.includes("--environment"));
          assert.strictEqual(
            events1.find((event) => event.type === "turn.terminal")?.status,
            "completed",
          );
          const boundThread = [...events1]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(boundThread?.nativeThreadRef?.nativeId, "session_split_99");

          const collect2 = yield* collectEventsUntilTerminal(session.events).pipe(Effect.forkChild);
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: boundThread!,
              prompt: "Follow up",
              model: "default",
              ordinal: 2,
            }),
          );
          const events2 = yield* Fiber.join(collect2);
          const msg2 = events2.find((event) => event.type === "message.updated")?.message.text;
          assert.strictEqual(msg2, "Sent follow-up to Claude Cloud session `session_split_99`.");
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it("uses --environment only for ccpool_ IDs and --settings remote.defaultEnvironmentId for env_ IDs", () => {
    assert.deepStrictEqual(
      buildClaudeCloudLaunchArgs({
        cloudEnvironment: "env_01ABC",
        model: "claude-sonnet-5-5",
        prompt: "Review PR",
      }),
      [
        "--cloud",
        "--settings",
        JSON.stringify({ remote: { defaultEnvironmentId: "env_01ABC" } }),
        "--model",
        "claude-sonnet-5-5",
        "--",
        "Review PR",
      ],
    );
    assert.deepStrictEqual(
      buildClaudeCloudLaunchArgs({
        cloudEnvironment: "ccpool_pool_01",
        model: "default",
        prompt: "Run tests",
      }),
      ["--cloud", "--environment", "ccpool_pool_01", "--", "Run tests"],
    );
    assert.deepStrictEqual(
      buildClaudeCloudLaunchArgs({
        cloudEnvironment: undefined,
        model: undefined,
        effort: "high",
        interactionMode: "plan",
        prompt: "Quick check",
      }),
      ["--cloud", "--effort", "high", "--permission-mode", "plan", "--", "Quick check"],
    );
  });

  it.effect(
    "persists live session URL/branch/PR metadata, forwards effort/plan mode, and reports token/context usage",
    () => {
      const ptySpawnArgs: Array<ReadonlyArray<string>> = [];
      const dataListeners = new Set<(chunk: string) => void>();
      const ptyReady = Deferred.makeUnsafe<void>();
      const ptyLayer = Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: (spawnInput) =>
            Effect.sync(() => {
              ptySpawnArgs.push(spawnInput.args ?? []);
              return {
                pid: 121,
                write: () => {},
                resize: () => {},
                kill: () => {},
                onData: (cb) => {
                  dataListeners.add(cb);
                  Deferred.doneUnsafe(ptyReady, Exit.void);
                  return () => void dataListeners.delete(cb);
                },
                onExit: () => () => {},
              };
            }),
        }),
      );
      const { calls, spawner } = makeFakeSpawner((call) => {
        if (call.args.includes("stream-json")) {
          return Effect.succeed({
            stdout: `${JSON.stringify({
              type: "control_response",
              response: {
                request_id: "transcript_1",
                messages: [{ role: "assistant", content: "Initial plan ready." }],
              },
            })}\n`,
            exitCode: 0,
          });
        }
        return Effect.succeed({
          stdout: JSON.stringify({
            ok: true,
            session_id: "session_usage_01",
            url: "https://claude.ai/code/session_usage_01",
            result: "Created https://github.com/pingdotgg/t3code/pull/77",
            total_cost_usd: 0.125,
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 900,
              cache_creation_input_tokens: 50,
              output_tokens: 200,
              output_tokens_details: { thinking_tokens: 45 },
            },
            modelUsage: {
              "claude-fable-5-2": {
                inputTokens: 100,
                outputTokens: 200,
                cacheReadInputTokens: 900,
                cacheCreationInputTokens: 50,
                contextWindow: 200_000,
                costUSD: 0.125,
              },
            },
          }),
          exitCode: 0,
        });
      });
      const layer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ptyLayer,
        cloudTestAllocatorLayer,
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeClaudeCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "",
            environment: { PATH: "/usr/bin" },
          });
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "claude-fable-5-2" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "plan", cwd: "/repo" },
          });
          const thread1 = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "claude-fable-5-2" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "plan", cwd: "/repo" },
          });

          const collect1 = yield* collectEventsUntilTerminal(session.events).pipe(Effect.forkChild);
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread1,
              prompt: "Draft plan",
              model: "claude-fable-5-2",
              options: [{ id: "effort", value: "high" }],
              interactionMode: "plan",
              branch: GitRefName.make("feat/claude-branch"),
            }),
          );
          yield* Deferred.await(ptyReady);
          for (const listener of dataListeners) {
            listener("Session ID: session_usage_01\r\n");
          }
          const events1 = yield* Fiber.join(collect1);
          assert.include(ptySpawnArgs[0] ?? [], "--effort");
          assert.include(ptySpawnArgs[0] ?? [], "high");
          assert.include(ptySpawnArgs[0] ?? [], "--permission-mode");
          assert.include(ptySpawnArgs[0] ?? [], "plan");
          assert.include(ptySpawnArgs[0]?.at(-1) ?? "", "[Target git branch: feat/claude-branch]");

          const bound1 = [...events1]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(
            bound1?.nativeMetadata?.cloudSessionUrl,
            "https://claude.ai/code/session_usage_01",
          );
          assert.strictEqual(bound1?.nativeMetadata?.cloudBranch, "feat/claude-branch");

          const collect2 = yield* collectEventsUntilTerminal(session.events).pipe(Effect.forkChild);
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: bound1!,
              prompt: "Execute plan",
              model: "claude-fable-5-2",
              options: [{ id: "effort", value: "max" }],
              interactionMode: "plan",
              ordinal: 2,
            }),
          );
          const events2 = yield* Fiber.join(collect2);
          const followupCall = calls.find(
            (call) => call.args.includes("-p") && call.args.includes("--cloud"),
          );
          assert.include(followupCall?.args ?? [], "--effort");
          assert.include(followupCall?.args ?? [], "max");
          assert.include(followupCall?.args ?? [], "--permission-mode");
          assert.include(followupCall?.args ?? [], "plan");

          const bound2 = [...events2]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(
            bound2?.nativeMetadata?.cloudPrUrl,
            "https://github.com/pingdotgg/t3code/pull/77",
          );
          assert.strictEqual(bound2?.contextUsage?.usedTokens, 1_250);
          assert.strictEqual(bound2?.contextUsage?.maxTokens, 200_000);
          assert.strictEqual(bound2?.contextUsage?.reasoningOutputTokens, 45);
          assert.strictEqual(bound2?.contextUsage?.cost?.amount, 0.125);
        }),
      ).pipe(Effect.provide(layer));
    },
  );
});

const CLAUDE_CONTRACT_OPEN_OPTIONS = {
  runtimeMode: "full-access" as const,
  runtimePolicy: { cloudExecution: {} },
};

const makeClaudeContractFixture = (input: {
  readonly ptyOutput?: string;
  readonly ptyExitCode?: number;
  readonly hangPty?: boolean;
  readonly onPtyStart?: Deferred.Deferred<void>;
  readonly spawnerHandler?: Parameters<typeof makeFakeSpawner>[0];
}) =>
  Effect.gen(function* () {
    const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
    const ptyAdapter = PtyAdapter.PtyAdapter.of({
      spawn: () =>
        Effect.sync(() => {
          const dataListeners = new Set<(chunk: string) => void>();
          return {
            pid: 500,
            write: () => {},
            resize: () => {},
            kill: () => {},
            onData: (cb) => {
              dataListeners.add(cb);
              if (!input.hangPty && input.ptyOutput !== undefined) {
                queueMicrotask(() => {
                  for (const listener of dataListeners) {
                    listener(input.ptyOutput!);
                  }
                  if (input.ptyExitCode !== undefined) {
                    for (const listener of exitListeners) {
                      listener({ exitCode: input.ptyExitCode, signal: null });
                    }
                  }
                });
              }
              return () => void dataListeners.delete(cb);
            },
            onExit: (cb) => {
              exitListeners.add(cb);
              if (input.onPtyStart) {
                Deferred.doneUnsafe(input.onPtyStart, Exit.void);
              }
              return () => void exitListeners.delete(cb);
            },
          };
        }),
    });
    const { spawner } = makeFakeSpawner(
      input.spawnerHandler ??
        ((call) => {
          if (call.args.includes("stream-json")) {
            return Effect.succeed({
              stdout: `${JSON.stringify({
                type: "control_response",
                response: {
                  request_id: "transcript_1",
                  messages: [{ role: "assistant", content: "Hello from Claude Cloud" }],
                },
              })}\n`,
              exitCode: 0,
            });
          }
          return Effect.succeed({
            stdout: JSON.stringify({
              ok: true,
              session_id: "session_contract_1",
              result: "Second Claude Cloud reply",
            }),
            exitCode: 0,
          });
        }),
    );
    const adapter = yield* makeClaudeCloudAdapterV2({
      instanceId: INSTANCE_ID,
      binaryPath: "",
      environment: { PATH: "/usr/bin" },
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(PtyAdapter.PtyAdapter, ptyAdapter),
    );
    const emitExit = (exitCode: number) =>
      Effect.sync(() => {
        for (const listener of exitListeners) {
          listener({ exitCode, signal: null });
        }
      });
    return { adapter, openOptions: CLAUDE_CONTRACT_OPEN_OPTIONS, emitExit };
  });

AdapterContract.suite("ClaudeCloudAdapterV2", {
  driver: CLAUDE_DRIVER,
  defaultModel: "default",
  idle: () =>
    makeClaudeContractFixture({
      ptyOutput: "Session ID: session_contract_1\r\n",
    }),
  basicTurn: () =>
    makeClaudeContractFixture({
      ptyOutput: "Session ID: session_contract_1\r\n",
    }),
  multiTurn: () =>
    makeClaudeContractFixture({
      ptyOutput: "Session ID: session_contract_1\r\n",
    }),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fixture = yield* makeClaudeContractFixture({
        hangPty: true,
        onPtyStart: started,
      });
      return { ...fixture, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: {
    unsupported:
      "Claude Cloud runs non-interactively in full-access mode without runtime requests.",
  },
  turnFailure: () =>
    makeClaudeContractFixture({
      ptyOutput: "Unknown environment env_missing\r\n",
      ptyExitCode: 1,
    }),
  usageLimitFailure: () =>
    makeClaudeContractFixture({
      ptyOutput: "Rate limit exceeded\r\n",
      ptyExitCode: 1,
    }),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fixture = yield* makeClaudeContractFixture({
        hangPty: true,
        onPtyStart: started,
      });
      return {
        ...fixture,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: fixture.emitExit(1),
      };
    }),
  hungOpen: {
    unsupported: "Claude Cloud openSession completes locally without a remote handshake.",
  },
});

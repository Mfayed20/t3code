import { assert, describe, it } from "@effect/vitest";
import { GitRefName, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { makeAntigravityCloudAdapterV2 } from "./AntigravityCloudAdapterV2.ts";
import { sanitizeAntigravityCloudEnv } from "./AntigravityCloudProtocol.ts";
import {
  CLOUD_TEST_SESSION_ID,
  CLOUD_TEST_THREAD_ID,
  cloudTestAllocatorLayer,
  collectEventsUntilTerminal,
  makeCloudTurnInput,
} from "./CloudTestKit.testkit.ts";

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const INSTANCE_ID = ProviderInstanceId.make("antigravity_test");

describe("AntigravityCloudAdapterV2", () => {
  it("strips ambient GEMINI_API_KEY unless explicitly configured", () => {
    const stripped = sanitizeAntigravityCloudEnv({
      PATH: "/usr/bin",
      GEMINI_API_KEY: "AIza-ambient",
      GOOGLE_API_KEY: "AIza-other",
    });
    assert.isUndefined(stripped.GEMINI_API_KEY);
    assert.isUndefined(stripped.GOOGLE_API_KEY);

    const preserved = sanitizeAntigravityCloudEnv(
      { PATH: "/usr/bin", GEMINI_API_KEY: "explicit" },
      new Set(["GEMINI_API_KEY"]),
    );
    assert.strictEqual(preserved.GEMINI_API_KEY, "explicit");
  });

  it.effect(
    "writes prompt when remote agent TUI is ready, binds conversation ID, and resumes with --conversation",
    () => {
      const spawns: Array<PtyAdapter.PtySpawnInput> = [];
      const written: string[] = [];
      let turnIndex = 0;
      const ptyLayer = Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: (spawnInput) =>
            Effect.sync(() => {
              spawns.push(spawnInput);
              turnIndex += 1;
              const currentTurn = turnIndex;
              const dataListeners = new Set<(chunk: string) => void>();
              const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
              return {
                pid: 200 + currentTurn,
                write: (text: string) => {
                  written.push(text);
                  for (const cb of dataListeners) {
                    if (currentTurn === 1) {
                      cb(
                        "Conversation ID: v1/default/remote_agents/11111111-2222-3333-4444-555555555555\r\n" +
                          "https://antigravity.google.com/agents/11111111-2222-3333-4444-555555555555\r\n" +
                          "Remote agent implemented the requested refactor.\r\n",
                      );
                    } else {
                      cb("Follow-up completed in remote agent.\r\n");
                    }
                  }
                  for (const cb of exitListeners) {
                    cb({ exitCode: 0, signal: null });
                  }
                },
                resize: () => {},
                kill: () => {},
                onData: (cb) => {
                  dataListeners.add(cb);
                  return () => void dataListeners.delete(cb);
                },
                onExit: (cb) => {
                  exitListeners.add(cb);
                  queueMicrotask(() => {
                    for (const d of dataListeners) {
                      d("\u001B[32mRemote Agent Ready\u001B[0m\r\n> ");
                    }
                  });
                  return () => void exitListeners.delete(cb);
                },
              } satisfies PtyAdapter.PtyProcess;
            }),
        }),
      );

      const layer = Layer.mergeAll(ptyLayer, cloudTestAllocatorLayer);

      return Effect.scoped(
        Effect.gen(function* () {
          const cloudExecution = { environmentId: "proj-alpha", label: "Alpha" };
          const adapter = yield* makeAntigravityCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "",
            environment: { PATH: "/usr/bin", GEMINI_API_KEY: "should-strip" },
          });
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: {
              instanceId: INSTANCE_ID,
              model: "gemini-4-carbon",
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
              model: "gemini-4-carbon",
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
              prompt: "Build remote feature",
              model: "gemini-4-carbon",
              cloudExecution,
            }),
          );
          const events1 = yield* Fiber.join(collectFiber1);
          assert.strictEqual(
            events1.find((event) => event.type === "turn.terminal")?.status,
            "completed",
          );
          assert.deepStrictEqual(spawns[0]?.args, [
            "--remote-agent",
            "--project=proj-alpha",
            "--model",
            "gemini-4-carbon",
          ]);
          assert.isUndefined(spawns[0]?.env["GEMINI_API_KEY"]);
          assert.strictEqual(written[0], "Build remote feature\r");

          const boundThread = [...events1]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(
            boundThread?.nativeThreadRef?.nativeId,
            "v1/default/remote_agents/11111111-2222-3333-4444-555555555555",
          );
          assert.strictEqual(
            boundThread?.nativeMetadata?.cloudSessionUrl,
            "https://antigravity.google.com/agents/11111111-2222-3333-4444-555555555555",
          );
          assert.isTrue(
            events1.some(
              (event) =>
                event.type === "message.updated" &&
                event.message.text === "Remote agent implemented the requested refactor.",
            ),
          );

          const collectFiber2 = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: boundThread!,
              prompt: "Add docs",
              model: "gemini-4-carbon",
              ordinal: 2,
              cloudExecution,
            }),
          );
          const events2 = yield* Fiber.join(collectFiber2);
          assert.strictEqual(
            events2.find((event) => event.type === "turn.terminal")?.status,
            "completed",
          );
          assert.deepStrictEqual(spawns[1]?.args, [
            "--remote-agent",
            "--project=proj-alpha",
            "--conversation=v1/default/remote_agents/11111111-2222-3333-4444-555555555555",
            "--model",
            "gemini-4-carbon",
          ]);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "classifies ineligible Google plan or GEMINI_API_KEY errors and settles interrupt cleanly",
    () => {
      const dataListeners = new Set<(chunk: string) => void>();
      const ready = Deferred.makeUnsafe<void>();
      let killed = false;
      const ptyLayer = Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: () =>
            Effect.succeed({
              pid: 301,
              write: () => {},
              resize: () => {},
              kill: () => {
                killed = true;
              },
              onData: (cb) => {
                dataListeners.add(cb);
                Deferred.doneUnsafe(ready, Exit.void);
                return () => void dataListeners.delete(cb);
              },
              onExit: () => () => {},
            }),
        }),
      );
      const layer = Layer.mergeAll(ptyLayer, cloudTestAllocatorLayer);

      return Effect.scoped(
        Effect.gen(function* () {
          const ids = yield* IdAllocator.IdAllocatorV2;
          const adapter = yield* makeAntigravityCloudAdapterV2({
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
              prompt: "Check plan",
              model: "default",
            }),
          );
          yield* Deferred.await(ready);
          for (const listener of dataListeners) {
            listener("Error: Remote Agents require a personal Google AI Pro or Ultra plan.");
          }
          const events1 = yield* Fiber.join(collectFiber1);
          const terminal1 = events1.find((event) => event.type === "turn.terminal");
          assert.strictEqual(terminal1?.status, "failed");
          if (terminal1?.status === "failed") {
            assert.strictEqual(terminal1.failure.class, "permission_error");
          }
          assert.isTrue(killed);

          // Now verify interrupt settles cleanly on an active session.
          killed = false;
          const ready2 = Deferred.makeUnsafe<void>();
          const ptyLayer2 = Layer.succeed(
            PtyAdapter.PtyAdapter,
            PtyAdapter.PtyAdapter.of({
              spawn: () =>
                Effect.succeed({
                  pid: 302,
                  write: () => {},
                  resize: () => {},
                  kill: () => {
                    killed = true;
                  },
                  onData: () => {
                    Deferred.doneUnsafe(ready2, Exit.void);
                    return () => {};
                  },
                  onExit: () => () => {},
                }),
            }),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const adapter2 = yield* makeAntigravityCloudAdapterV2({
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
                prompt: "Stop me",
                model: "default",
              });
              yield* session2.startTurn(turnInput2);
              yield* Deferred.await(ready2);
              yield* session2.interruptTurn({
                providerThread: thread2,
                providerTurnId: ids.derive.providerTurn({
                  driver: ANTIGRAVITY_DRIVER,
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
          ).pipe(Effect.provide(Layer.mergeAll(ptyLayer2, cloudTestAllocatorLayer)));
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "treats exit code 0 replies mentioning keys or quotas as normal output and ignores Session prose",
    () => {
      const ptyLayer = Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: () =>
            Effect.sync(() => {
              const dataListeners = new Set<(chunk: string) => void>();
              const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
              return {
                pid: 310,
                write: () => {
                  for (const cb of dataListeners) {
                    cb(
                      "Conversation ID: v1/default/remote_agents/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\r\n" +
                        "Session: completed successfully\r\n" +
                        "Avoid pasting GEMINI_API_KEY; Google AI Pro avoids 429 rate limit warnings.\r\n",
                    );
                  }
                  for (const cb of exitListeners) {
                    cb({ exitCode: 0, signal: null });
                  }
                },
                resize: () => {},
                kill: () => {},
                onData: (cb) => {
                  dataListeners.add(cb);
                  return () => void dataListeners.delete(cb);
                },
                onExit: (cb) => {
                  exitListeners.add(cb);
                  queueMicrotask(() => {
                    for (const d of dataListeners) {
                      d("Remote Agent Ready\r\n> ");
                    }
                  });
                  return () => void exitListeners.delete(cb);
                },
              } satisfies PtyAdapter.PtyProcess;
            }),
        }),
      );
      const layer = Layer.mergeAll(ptyLayer, cloudTestAllocatorLayer);

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeAntigravityCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "",
            environment: { PATH: "/usr/bin" },
          });
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
          });
          const thread = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
          });

          const collectFiber = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread,
              prompt: "Explain quotas",
              model: "default",
            }),
          );
          const events = yield* Fiber.join(collectFiber);
          assert.strictEqual(
            events.find((event) => event.type === "turn.terminal")?.status,
            "completed",
          );
          const boundThread = [...events]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(
            boundThread?.nativeThreadRef?.nativeId,
            "v1/default/remote_agents/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          );
          const message = events.find((event) => event.type === "message.updated")?.message.text;
          assert.include(message ?? "", "Session: completed successfully");
          assert.include(message ?? "", "GEMINI_API_KEY");
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "uses bracketed paste for multiline prompts, strips echoed prompt, and sends Ctrl-D on trailing prompt",
    () => {
      const spawns: Array<PtyAdapter.PtySpawnInput> = [];
      const written: string[] = [];
      const ptyLayer = Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: (spawnInput) =>
            Effect.sync(() => {
              spawns.push(spawnInput);
              const dataListeners = new Set<(chunk: string) => void>();
              const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
              return {
                pid: 311,
                write: (text: string) => {
                  written.push(text);
                  if (text === "\u0004") {
                    for (const cb of exitListeners) {
                      cb({ exitCode: 0, signal: null });
                    }
                    return;
                  }
                  for (const cb of dataListeners) {
                    cb(
                      "Line one\nLine two\r\n" +
                        "Conversation ID: v1/default/remote_agents/22222222-3333-4444-5555-666666666666\r\n" +
                        "Done cleanly.\r\n> ",
                    );
                  }
                },
                resize: () => {},
                kill: () => {},
                onData: (cb) => {
                  dataListeners.add(cb);
                  return () => void dataListeners.delete(cb);
                },
                onExit: (cb) => {
                  exitListeners.add(cb);
                  queueMicrotask(() => {
                    for (const d of dataListeners) {
                      d("Remote Agent Ready\r\n> ");
                    }
                  });
                  return () => void exitListeners.delete(cb);
                },
              } satisfies PtyAdapter.PtyProcess;
            }),
        }),
      );
      const layer = Layer.mergeAll(ptyLayer, cloudTestAllocatorLayer);

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeAntigravityCloudAdapterV2({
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
          const thread = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/repo",
              cloudExecution: {},
            },
          });

          const collectFiber = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread,
              prompt: "Line one\nLine two",
              model: "default",
              cloudExecution: {},
            }),
          );
          const events = yield* Fiber.join(collectFiber);
          assert.isFalse(spawns[0]?.args?.some((arg) => arg.startsWith("--project")));
          assert.strictEqual(
            events.find((event) => event.type === "turn.terminal")?.status,
            "completed",
          );
          assert.deepStrictEqual(written, ["\u001B[200~Line one\nLine two\u001B[201~\r", "\u0004"]);
          const message = events.find((event) => event.type === "message.updated")?.message.text;
          assert.strictEqual(message, "Done cleanly.");
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "forwards thinking_level, respects cloudBranch, and persists PR URL and token/context usage",
    () => {
      const spawns: Array<PtyAdapter.PtySpawnInput> = [];
      const written: string[] = [];
      const ptyLayer = Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: (spawnInput) =>
            Effect.sync(() => {
              spawns.push(spawnInput);
              const dataListeners = new Set<(chunk: string) => void>();
              const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
              return {
                pid: 312,
                write: (text: string) => {
                  written.push(text);
                  for (const cb of dataListeners) {
                    cb(
                      "Conversation ID: v1/default/remote_agents/33333333-4444-5555-6666-777777777777\r\n" +
                        "Branch: feat/agy-cloud\r\n" +
                        "Tokens: 1,200 in / 350 out\r\n" +
                        "Opened https://github.com/pingdotgg/t3code/pull/99\r\n",
                    );
                  }
                  for (const cb of exitListeners) {
                    cb({ exitCode: 0, signal: null });
                  }
                },
                resize: () => {},
                kill: () => {},
                onData: (cb) => {
                  dataListeners.add(cb);
                  return () => void dataListeners.delete(cb);
                },
                onExit: (cb) => {
                  exitListeners.add(cb);
                  queueMicrotask(() => {
                    for (const d of dataListeners) {
                      d("Remote Agent Ready\r\n> ");
                    }
                  });
                  return () => void exitListeners.delete(cb);
                },
              } satisfies PtyAdapter.PtyProcess;
            }),
        }),
      );
      const layer = Layer.mergeAll(ptyLayer, cloudTestAllocatorLayer);

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeAntigravityCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "",
            environment: { PATH: "/usr/bin" },
          });
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "gemini-4-carbon" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
          });
          const thread = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "gemini-4-carbon" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
          });

          const collectFiber = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread,
              prompt: "Ship feature",
              model: "gemini-4-carbon",
              options: [{ id: "thinking_level", value: "high" }],
              branch: GitRefName.make("feat/agy-cloud"),
            }),
          );
          const events = yield* Fiber.join(collectFiber);
          assert.include(spawns[0]?.args ?? [], "--thinking-level=high");
          assert.include(written[0] ?? "", "[Target git branch: feat/agy-cloud]");

          const boundThread = [...events]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(
            boundThread?.nativeMetadata?.cloudSessionUrl,
            "https://antigravity.google.com/agents/33333333-4444-5555-6666-777777777777",
          );
          assert.strictEqual(boundThread?.nativeMetadata?.cloudBranch, "feat/agy-cloud");
          assert.strictEqual(
            boundThread?.nativeMetadata?.cloudPrUrl,
            "https://github.com/pingdotgg/t3code/pull/99",
          );
          assert.strictEqual(boundThread?.contextUsage?.usedTokens, 1_550);
          assert.strictEqual(boundThread?.contextUsage?.inputTokens, 1_200);
          assert.strictEqual(boundThread?.contextUsage?.outputTokens, 350);
        }),
      ).pipe(Effect.provide(layer));
    },
  );
});

const AGY_CONTRACT_OPEN_OPTIONS = {
  runtimeMode: "full-access" as const,
  runtimePolicy: { cloudExecution: {} },
};

const makeAntigravityContractFixture = (input: {
  readonly mode: "ok" | "fail" | "quota" | "hang" | "crash";
  readonly onStart?: Deferred.Deferred<void>;
}) =>
  Effect.gen(function* () {
    let turn = 0;
    const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
    const ptyAdapter = PtyAdapter.PtyAdapter.of({
      spawn: () =>
        Effect.sync(() => {
          turn += 1;
          const currentTurn = turn;
          const dataListeners = new Set<(chunk: string) => void>();
          return {
            pid: 600 + currentTurn,
            write: () => {
              if (input.mode === "ok") {
                for (const cb of dataListeners) {
                  cb(
                    `Conversation ID: v1/default/remote_agents/44444444-5555-6666-7777-888888888888\r\n` +
                      `Reply ${currentTurn} from Antigravity Cloud.\r\n`,
                  );
                }
                for (const cb of exitListeners) {
                  cb({ exitCode: 0, signal: null });
                }
              }
            },
            resize: () => {},
            kill: () => {},
            onData: (cb) => {
              dataListeners.add(cb);
              return () => void dataListeners.delete(cb);
            },
            onExit: (cb) => {
              exitListeners.add(cb);
              if (input.onStart) {
                Deferred.doneUnsafe(input.onStart, Exit.void);
              }
              queueMicrotask(() => {
                if (input.mode === "ok") {
                  for (const d of dataListeners) d("Remote Agent Ready\r\n> ");
                } else if (input.mode === "fail") {
                  for (const d of dataListeners) d("Remote agent failed unexpectedly.\r\n");
                  for (const e of exitListeners) e({ exitCode: 1, signal: null });
                } else if (input.mode === "quota") {
                  for (const d of dataListeners) d("Error: 429 quota exceeded.\r\n");
                  for (const e of exitListeners) e({ exitCode: 1, signal: null });
                }
              });
              return () => void exitListeners.delete(cb);
            },
          };
        }),
    });
    const adapter = yield* makeAntigravityCloudAdapterV2({
      instanceId: INSTANCE_ID,
      binaryPath: "",
      environment: { PATH: "/usr/bin" },
    }).pipe(Effect.provideService(PtyAdapter.PtyAdapter, ptyAdapter));
    const emitExit = (exitCode: number) =>
      Effect.sync(() => {
        for (const listener of exitListeners) {
          listener({ exitCode, signal: null });
        }
      });
    return { adapter, openOptions: AGY_CONTRACT_OPEN_OPTIONS, emitExit };
  });

AdapterContract.suite("AntigravityCloudAdapterV2", {
  driver: ANTIGRAVITY_DRIVER,
  defaultModel: "default",
  idle: () => makeAntigravityContractFixture({ mode: "ok" }),
  basicTurn: () => makeAntigravityContractFixture({ mode: "ok" }),
  multiTurn: () => makeAntigravityContractFixture({ mode: "ok" }),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fixture = yield* makeAntigravityContractFixture({
        mode: "hang",
        onStart: started,
      });
      return { ...fixture, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: {
    unsupported:
      "Antigravity Cloud runs non-interactively in full-access mode without runtime requests.",
  },
  turnFailure: () => makeAntigravityContractFixture({ mode: "fail" }),
  usageLimitFailure: () => makeAntigravityContractFixture({ mode: "quota" }),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fixture = yield* makeAntigravityContractFixture({
        mode: "crash",
        onStart: started,
      });
      return {
        ...fixture,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: fixture.emitExit(1),
      };
    }),
  hungOpen: {
    unsupported: "Antigravity Cloud openSession completes locally without a remote handshake.",
  },
});

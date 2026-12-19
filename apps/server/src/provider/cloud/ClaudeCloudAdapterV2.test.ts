import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  GitRefName,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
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
} from "../../../testkit/CloudTestKit.ts";
import { makeClaudeCloudAdapterV2 } from "./ClaudeCloudAdapterV2.ts";
import {
  buildClaudeCloudLaunchArgs,
  classifyClaudeCloudFailure,
  sanitizeClaudeCloudEnv,
} from "./ClaudeCloudProtocol.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const INSTANCE_ID = ProviderInstanceId.make("claude_test");

describe("ClaudeCloudAdapterV2", () => {
  it("sanitizes ambient Claude/Anthropic env vars, builds launch args, and classifies failures", () => {
    const cleaned = sanitizeClaudeCloudEnv({
      PATH: "/usr/bin",
      CLAUDECODE: "1",
      CLAUDE_CODE_USE_BEDROCK: "1",
      ANTHROPIC_API_KEY: "sk-ant-ambient",
    });
    assert.deepStrictEqual(cleaned, { PATH: "/usr/bin" });

    const preserved = sanitizeClaudeCloudEnv(
      { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-ant-explicit" },
      new Set(["ANTHROPIC_API_KEY"]),
    );
    assert.strictEqual(preserved.ANTHROPIC_API_KEY, "sk-ant-explicit");

    assert.include(
      buildClaudeCloudLaunchArgs({ cloudEnvironment: "ccpool_123", prompt: "hi" }),
      "--environment",
    );
    assert.include(
      buildClaudeCloudLaunchArgs({ cloudEnvironment: "env_123", prompt: "hi" }),
      "--settings",
    );
    assert.include(
      buildClaudeCloudLaunchArgs({ effort: "ultracode", interactionMode: "plan", prompt: "hi" }),
      "xhigh",
    );
    assert.strictEqual(classifyClaudeCloudFailure("Rate limit exceeded").class, "usage_limit");
    assert.strictEqual(
      classifyClaudeCloudFailure("Please run claude auth login").class,
      "permission_error",
    );
    assert.strictEqual(
      classifyClaudeCloudFailure("Unknown environment env_x not found").class,
      "validation_error",
    );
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
    "launches via PTY, runs follow-up JSON with usage/PR URL, reads snapshots, and blocks model changes",
    () => {
      const ptySpawnedArgs: Array<ReadonlyArray<string>> = [];
      const ptyLayer = Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: (input) =>
            Effect.sync(() => {
              ptySpawnedArgs.push(input.args ?? []);
              return {
                pid: 601,
                write: () => {},
                resize: () => {},
                kill: () => {},
                onData: (cb) => {
                  queueMicrotask(() => {
                    cb(
                      "Session ID: session_claude_1\r\nURL: https://claude.ai/code/session_claude_1\r\nBranch: feat/claude-cloud\r\n",
                    );
                  });
                  return () => {};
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
                messages: [
                  { role: "user", content: "Initial task" },
                  { role: "assistant", content: "Started work on the repo." },
                ],
              },
            })}\n`,
            exitCode: 0,
          });
        }
        return Effect.succeed({
          stdout: JSON.stringify({
            ok: true,
            session_id: "session_claude_1",
            result: "Opened https://github.com/pingdotgg/t3code/pull/999",
            usage: {
              input_tokens: 120,
              cache_read_input_tokens: 30,
              output_tokens: 50,
            },
            modelUsage: {
              "claude-opus-4-6": { contextWindow: 200_000, costUSD: 0.05 },
            },
          }),
          exitCode: 0,
        });
      });

      const layer = Layer.mergeAll(
        cloudTestAllocatorLayer,
        ptyLayer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeClaudeCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "/usr/local/bin/claude",
            environment: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-drop" },
          });
          const runtimePolicy = {
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            cwd: "/tmp/repo",
            cloudExecution: { environmentId: "env_claude_1" },
          };
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "claude-opus-4-6" },
            runtimePolicy,
          });
          const thread = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "claude-opus-4-6" },
            runtimePolicy,
          });

          const collect1 = yield* Effect.forkChild(collectEventsUntilTerminal(session.events));
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread,
              prompt: "Initial task",
              model: "claude-opus-4-6",
              options: [{ id: "effort", value: "high" }],
              branch: GitRefName.make("feat/claude-cloud"),
              cloudExecution: { environmentId: "env_claude_1" },
            }),
          );
          const events1 = yield* Fiber.join(collect1);
          assert.strictEqual(events1.find((e) => e.type === "turn.terminal")?.status, "completed");
          assert.include(ptySpawnedArgs[0] ?? [], "--cloud");
          assert.include(ptySpawnedArgs[0] ?? [], "--settings");

          const boundThread = [...events1]
            .reverse()
            .find((e) => e.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(boundThread?.nativeThreadRef?.nativeId, "session_claude_1");
          assert.strictEqual(
            boundThread?.nativeMetadata?.cloudSessionUrl,
            "https://claude.ai/code/session_claude_1",
          );
          assert.strictEqual(boundThread?.nativeMetadata?.cloudBranch, "feat/claude-cloud");

          const snapshot = yield* session.readThreadSnapshot({ providerThread: boundThread! });
          assert.strictEqual(snapshot.messages.length, 2);

          // Turn 2 follow-up via claude -p --cloud <sessionId> --output-format json
          const collect2 = yield* Effect.forkChild(collectEventsUntilTerminal(session.events));
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: boundThread!,
              prompt: "Open the PR",
              model: "claude-opus-4-6",
              ordinal: 2,
              cloudExecution: { environmentId: "env_claude_1" },
            }),
          );
          const events2 = yield* Fiber.join(collect2);
          assert.strictEqual(events2.find((e) => e.type === "turn.terminal")?.status, "completed");
          const followupCall = calls.find((c) => c.args.includes("json"));
          assert.isDefined(followupCall);
          assert.strictEqual(followupCall.stdinText, "Open the PR");
          const updatedThread = [...events2]
            .reverse()
            .find((e) => e.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(
            updatedThread?.nativeMetadata?.cloudPrUrl,
            "https://github.com/pingdotgg/t3code/pull/999",
          );
          assert.strictEqual(updatedThread?.contextUsage?.maxTokens, 200_000);
          assert.strictEqual(updatedThread?.contextUsage?.cost?.amount, 0.05);

          // Turn 3 model switch rejected
          const collect3 = yield* Effect.forkChild(collectEventsUntilTerminal(session.events));
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: updatedThread!,
              prompt: "Switch model",
              model: "claude-sonnet-4-6",
              ordinal: 3,
              cloudExecution: { environmentId: "env_claude_1" },
            }),
          );
          const events3 = yield* Fiber.join(collect3);
          const term3 = events3.find((e) => e.type === "turn.terminal");
          assert.strictEqual(term3?.status, "failed");
          assert.strictEqual(term3?.failure?.class, "validation_error");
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
                  for (const listener of dataListeners) listener(input.ptyOutput!);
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
              if (input.onPtyStart) Deferred.doneUnsafe(input.onPtyStart, Exit.void);
              return () => void exitListeners.delete(cb);
            },
          };
        }),
    });
    const { spawner } = makeFakeSpawner((call) => {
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
    });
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
        for (const listener of exitListeners) listener({ exitCode, signal: null });
      });
    return { adapter, openOptions: CLAUDE_CONTRACT_OPEN_OPTIONS, emitExit };
  });

AdapterContract.suite("ClaudeCloudAdapterV2", {
  driver: CLAUDE_DRIVER,
  defaultModel: "default",
  idle: () => makeClaudeContractFixture({ ptyOutput: "Session ID: session_contract_1\r\n" }),
  basicTurn: () => makeClaudeContractFixture({ ptyOutput: "Session ID: session_contract_1\r\n" }),
  multiTurn: () => makeClaudeContractFixture({ ptyOutput: "Session ID: session_contract_1\r\n" }),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fixture = yield* makeClaudeContractFixture({ hangPty: true, onPtyStart: started });
      return { ...fixture, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: {
    unsupported:
      "Claude Cloud runs non-interactively in full-access mode without runtime requests.",
  },
  turnFailure: () =>
    makeClaudeContractFixture({ ptyOutput: "Unknown environment env_missing\r\n", ptyExitCode: 1 }),
  usageLimitFailure: () =>
    makeClaudeContractFixture({ ptyOutput: "Rate limit exceeded\r\n", ptyExitCode: 1 }),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fixture = yield* makeClaudeContractFixture({ hangPty: true, onPtyStart: started });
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

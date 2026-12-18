import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  EnvironmentId,
  GitRefName,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CLOUD_TEST_SESSION_ID,
  CLOUD_TEST_THREAD_ID,
  cloudTestAllocatorLayer,
  collectEventsUntilTerminal,
  makeCloudTestHost,
  makeCloudTurnInput,
  makeFakeSpawner,
} from "./CloudTestKit.testkit.ts";
import { makeCodexCloudAdapterV2, sanitizeCodexCloudEnv } from "./CodexCloudAdapterV2.ts";
import { classifyCodexCloudFailure, CODEX_CLOUD_MCP_BEARER_ENV_VAR } from "./codexCloudJsonl.ts";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const INSTANCE_ID = ProviderInstanceId.make("codex_test");

describe("CodexCloudAdapterV2", () => {
  it("strips ambient OPENAI_API_KEY and T3_MCP_BEARER_TOKEN unless explicitly configured", () => {
    const cleaned = sanitizeCodexCloudEnv({
      PATH: "/usr/bin",
      OPENAI_API_KEY: "sk-ambient",
      [CODEX_CLOUD_MCP_BEARER_ENV_VAR]: "stale-token",
    });
    assert.isUndefined(cleaned.OPENAI_API_KEY);
    assert.isUndefined(cleaned[CODEX_CLOUD_MCP_BEARER_ENV_VAR]);
    assert.strictEqual(cleaned.PATH, "/usr/bin");

    const preserved = sanitizeCodexCloudEnv(
      { PATH: "/usr/bin", OPENAI_API_KEY: "sk-explicit" },
      new Set(["OPENAI_API_KEY"]),
    );
    assert.strictEqual(preserved.OPENAI_API_KEY, "sk-explicit");
  });

  it.effect(
    "injects remote HTTPS MCP config via -c flags and child env without leaking bearer token in argv",
    () => {
      const secretToken = "codex-cloud-secret-bearer-token-123";
      const { calls, spawner } = makeFakeSpawner(() =>
        Effect.succeed({
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: "codex-mcp-1" }),
            JSON.stringify({
              type: "item.completed",
              item: { id: "m1", type: "agent_message", text: "Done" },
            }),
            JSON.stringify({ type: "turn.completed" }),
          ].join("\n"),
          exitCode: 0,
        }),
      );
      const layer = Layer.mergeAll(
        cloudTestAllocatorLayer,
        McpProviderSessions.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(ProviderHost.ProviderHost, makeCloudTestHost()),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-1"),
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: "mcp-cred-1",
            providerInstanceId: INSTANCE_ID,
            endpoint: "http://127.0.0.1:3773/mcp",
            remoteEndpoint: "https://t3-box.example.com/mcp",
            authorizationHeader: `Bearer ${secretToken}`,
            browserToolsAvailable: false,
          });
          const adapter = yield* makeCodexCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "/usr/local/bin/codex",
            environment: { PATH: "/usr/bin" },
          });
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
            runtimePolicy: {
              cwd: null,
              runtimeMode: "full-access",
              interactionMode: "default",
              cloudExecution: {},
            },
          });
          assert.strictEqual(session.idleTimeoutMs, 10_000);
          const providerThread = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
            runtimePolicy: {
              cwd: null,
              runtimeMode: "full-access",
              interactionMode: "default",
              cloudExecution: {},
            },
          });
          const fiber = yield* Effect.forkChild(collectEventsUntilTerminal(session.events));
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              model: "gpt-5",
              providerThread,
              prompt: "Spawn a child task",
              cloudExecution: {},
            }),
          );
          yield* Fiber.join(fiber);

          assert.strictEqual(calls.length, 1);
          const call = calls[0]!;
          assert.include(call.args, 'mcp_servers.t3-code.url="https://t3-box.example.com/mcp"');
          assert.include(
            call.args,
            `mcp_servers.t3-code.bearer_token_env_var="${CODEX_CLOUD_MCP_BEARER_ENV_VAR}"`,
          );
          assert.include(call.args, "mcp_servers.t3-code.required=false");
          assert.strictEqual(call.env[CODEX_CLOUD_MCP_BEARER_ENV_VAR], secretToken);
          assert.isFalse(call.args.some((arg) => arg.includes(secretToken)));
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "streams new turn JSONL items, binds cloud thread ID, and resumes without --model or --cloud-env",
    () => {
      const firstTurnJsonl = [
        JSON.stringify({ type: "thread.started", thread_id: "019b-codex-cloud-thread-1" }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "item.started",
          item: { id: "reason_1", type: "reasoning", text: "Planning..." },
        }),
        JSON.stringify({
          type: "item.completed",
          item: {
            id: "cmd_1",
            type: "command_execution",
            command: "pnpm test",
            aggregated_output: "ok\n",
            exit_code: 0,
            status: "completed",
          },
        }),
        JSON.stringify({
          type: "item.completed",
          item: {
            id: "fc_1",
            type: "file_change",
            changes: [{ path: "src/app.ts", kind: "update" }],
            status: "completed",
          },
        }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "msg_1", type: "agent_message", text: "All tests pass in cloud." },
        }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 120, cached_input_tokens: 40, output_tokens: 30 },
        }),
      ].join("\n");

      const secondTurnJsonl = [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "msg_2", type: "agent_message", text: "Follow-up complete." },
        }),
        JSON.stringify({ type: "turn.completed" }),
      ].join("\n");

      const { calls, spawner } = makeFakeSpawner((call) =>
        Effect.succeed({
          stdout: call.args.includes("resume") ? secondTurnJsonl : firstTurnJsonl,
          exitCode: 0,
        }),
      );

      const layer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(ProviderHost.ProviderHost, makeCloudTestHost()),
        cloudTestAllocatorLayer,
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const cloudExecution = { environmentId: "env_prod_123", label: "Prod" };
          const adapter = yield* makeCodexCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "",
            environment: { PATH: "/usr/bin" },
          });
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: {
              instanceId: INSTANCE_ID,
              model: "gpt-6.3-astra",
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
              model: "gpt-6.3-astra",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/repo",
              cloudExecution,
            },
          });
          assert.isNull(thread1.nativeThreadRef);

          const collectFiber1 = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread1,
              prompt: "Run checks",
              model: "gpt-6.3-astra",
              cloudExecution,
              attachments: [
                {
                  type: "image",
                  id: ChatAttachmentId.make("att-1"),
                  name: "screen.png",
                  mimeType: "image/png",
                  sizeBytes: 128,
                },
              ],
            }),
          );
          const events1 = yield* Fiber.join(collectFiber1);
          const terminal1 = events1.find((event) => event.type === "turn.terminal");
          assert.strictEqual(terminal1?.status, "completed");

          const boundThread = [...events1]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(boundThread?.nativeThreadRef?.nativeId, "019b-codex-cloud-thread-1");
          assert.strictEqual(
            boundThread?.nativeMetadata?.cloudSessionUrl,
            "https://chatgpt.com/codex/tasks/019b-codex-cloud-thread-1",
          );
          assert.strictEqual(boundThread?.contextUsage?.usedTokens, 150);
          assert.strictEqual(boundThread?.contextUsage?.inputTokens, 120);
          assert.strictEqual(boundThread?.contextUsage?.cachedInputTokens, 40);
          assert.strictEqual(boundThread?.contextUsage?.outputTokens, 30);
          assert.isTrue(
            events1.some(
              (event) =>
                event.type === "message.updated" &&
                event.message.text === "All tests pass in cloud.",
            ),
          );
          assert.isTrue(
            events1.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "command_execution" &&
                event.turnItem.exitCode === 0,
            ),
          );
          assert.isTrue(
            events1.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "file_change" &&
                event.turnItem.fileName === "src/app.ts",
            ),
          );

          assert.deepStrictEqual(calls[0]?.args, [
            "exec",
            "--cloud",
            "--json",
            "--cloud-env",
            "env_prod_123",
            "--model",
            "gpt-6.3-astra",
            "--image",
            "/tmp/cloud-test/attachments/att-1",
            "--",
            "Run checks",
          ]);

          const plan = yield* adapter.planSelectionTransition({
            current: {
              instanceId: INSTANCE_ID,
              model: "gpt-6.3-astra",
            },
            target: { instanceId: INSTANCE_ID, model: "gpt-6.1-sol" },
            sessionCapabilities: yield* adapter.getCapabilities(),
          });
          assert.strictEqual(plan.type, "create_with_handoff");

          const collectFiber2 = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: boundThread!,
              prompt: "Summarize",
              model: "gpt-6.3-astra",
              ordinal: 2,
            }),
          );
          const events2 = yield* Fiber.join(collectFiber2);
          assert.strictEqual(
            events2.find((event) => event.type === "turn.terminal")?.status,
            "completed",
          );
          assert.deepStrictEqual(calls[1]?.args, [
            "exec",
            "--cloud",
            "resume",
            "--json",
            "--",
            "019b-codex-cloud-thread-1",
            "Summarize",
          ]);
          assert.isFalse(calls[1]?.args.includes("--model"));
          assert.isFalse(calls[1]?.args.includes("--cloud-env"));
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "classifies usage limits and mid-turn stream disconnects while preserving bound cloud thread ID",
    () => {
      const disconnectJsonl = [
        JSON.stringify({ type: "thread.started", thread_id: "019b-cloud-disconnect" }),
        JSON.stringify({
          type: "turn.failed",
          error: { message: "Rate limit exceeded (429)" },
        }),
      ].join("\n");
      const { calls, spawner } = makeFakeSpawner(() =>
        Effect.succeed({ stdout: disconnectJsonl, exitCode: 1 }),
      );
      const layer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(ProviderHost.ProviderHost, makeCloudTestHost()),
        cloudTestAllocatorLayer,
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeCodexCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "",
            environment: { PATH: "/usr/bin" },
          });
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: {
              instanceId: INSTANCE_ID,
              model: "gpt-6.3-astra",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/repo",
              cloudExecution: {},
            },
          });
          const thread = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: {
              instanceId: INSTANCE_ID,
              model: "gpt-6.3-astra",
            },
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
              prompt: "Check quota",
              model: "gpt-6.3-astra",
              cloudExecution: {},
            }),
          );
          const events = yield* Fiber.join(collectFiber);
          assert.isFalse(calls[0]?.args.includes("--cloud-env"));
          const terminal = events.find((event) => event.type === "turn.terminal");
          assert.strictEqual(terminal?.status, "failed");
          if (terminal?.status === "failed") {
            assert.strictEqual(terminal.failure.class, "usage_limit");
          }
          const updatedThread = [...events]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(updatedThread?.nativeThreadRef?.nativeId, "019b-cloud-disconnect");
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "refuses non-full-access runtime policies, scopes reused item IDs across turns, and tolerates transient errors before completion",
    () => {
      let callCount = 0;
      const turn1Jsonl = [
        JSON.stringify({ type: "thread.started", thread_id: "019b-cloud-reused" }),
        JSON.stringify({ type: "error", message: "Temporary stream hiccup; retrying" }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "item_1", type: "agent_message", text: "Turn 1 reply" },
        }),
        JSON.stringify({ type: "turn.completed" }),
      ].join("\n");
      const turn2Jsonl = [
        JSON.stringify({
          type: "item.completed",
          item: { id: "item_1", type: "agent_message", text: "Turn 2 reply" },
        }),
        JSON.stringify({ type: "turn.completed" }),
      ].join("\n");

      const { calls, spawner } = makeFakeSpawner(() => {
        callCount += 1;
        return Effect.succeed({
          stdout: callCount === 1 ? turn1Jsonl : turn2Jsonl,
          exitCode: 0,
        });
      });
      const layer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(ProviderHost.ProviderHost, makeCloudTestHost()),
        cloudTestAllocatorLayer,
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeCodexCloudAdapterV2({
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

          const baseInput = makeCloudTurnInput({
            instanceId: INSTANCE_ID,
            providerThread: thread,
            prompt: "Blocked",
            model: "default",
          });
          const errRuntime = yield* session
            .startTurn({
              ...baseInput,
              runtimePolicy: { ...baseInput.runtimePolicy, runtimeMode: "approval-required" },
            })
            .pipe(Effect.flip);
          assert.strictEqual(errRuntime._tag, "ProviderAdapterTurnStartError");
          if (errRuntime._tag === "ProviderAdapterTurnStartError") {
            assert.isTrue(errRuntime.refusedBeforePrompt);
          }
          const errCeiling = yield* session
            .startTurn({
              ...baseInput,
              runtimePolicy: { ...baseInput.runtimePolicy, maxRuntimeMode: "auto-accept-edits" },
            })
            .pipe(Effect.flip);
          assert.strictEqual(errCeiling._tag, "ProviderAdapterTurnStartError");
          assert.strictEqual(calls.length, 0);

          const collect1 = yield* collectEventsUntilTerminal(session.events).pipe(Effect.forkChild);
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread,
              prompt: "First",
              model: "default",
              ordinal: 1,
            }),
          );
          const events1 = yield* Fiber.join(collect1);
          assert.strictEqual(
            events1.find((event) => event.type === "turn.terminal")?.status,
            "completed",
          );
          const boundThread = [...events1]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;

          const collect2 = yield* collectEventsUntilTerminal(session.events).pipe(Effect.forkChild);
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: boundThread!,
              prompt: "Second",
              model: "default",
              ordinal: 2,
            }),
          );
          const events2 = yield* Fiber.join(collect2);
          assert.strictEqual(
            events2.find((event) => event.type === "turn.terminal")?.status,
            "completed",
          );

          const msg1 = events1.find((event) => event.type === "message.updated")?.message;
          const msg2 = events2.find((event) => event.type === "message.updated")?.message;
          const item1 = events1.find((event) => event.type === "turn_item.updated")?.turnItem;
          const item2 = events2.find((event) => event.type === "turn_item.updated")?.turnItem;
          assert.notStrictEqual(msg1?.id, msg2?.id);
          assert.notStrictEqual(item1?.id, item2?.id);
          assert.notStrictEqual(item1?.nodeId, item2?.nodeId);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "interruptTurn settles open streaming items and classifies network errors mentioning chatgpt as transport_error",
    () => {
      const transportFailure = classifyCodexCloudFailure("ECONNRESET talking to chatgpt backend");
      assert.strictEqual(transportFailure.class, "transport_error");

      const started = Deferred.makeUnsafe<void>();
      const { spawner } = makeFakeSpawner(() =>
        Effect.succeed({
          stdout: Stream.encodeText(
            Stream.make(
              `${JSON.stringify({ type: "thread.started", thread_id: "019b-cloud-stop" })}\n`,
              `${JSON.stringify({
                type: "item.started",
                item: { id: "msg_open", type: "agent_message", text: "Partial reply" },
              })}\n`,
            ).pipe(
              Stream.tap(() => Deferred.succeed(started, undefined)),
              Stream.concat(Stream.never),
            ),
          ),
          exitCode: Effect.never,
        }),
      );
      const layer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(ProviderHost.ProviderHost, makeCloudTestHost()),
        cloudTestAllocatorLayer,
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const ids = yield* IdAllocator.IdAllocatorV2;
          const adapter = yield* makeCodexCloudAdapterV2({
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

          const collectFiber = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          const turnInput = makeCloudTurnInput({
            instanceId: INSTANCE_ID,
            providerThread: thread,
            prompt: "Long job",
            model: "default",
          });
          yield* session.startTurn(turnInput);
          yield* Deferred.await(started);

          const expectedTurnId = ids.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: `${thread.id}:attempt:${turnInput.attemptId}`,
          });
          yield* session.interruptTurn({
            providerThread: thread,
            providerTurnId: expectedTurnId,
          });

          const events = yield* Fiber.join(collectFiber);
          const terminalIndex = events.findIndex((event) => event.type === "turn.terminal");
          const terminalEvent = events[terminalIndex];
          assert.strictEqual(
            terminalEvent?.type === "turn.terminal" ? terminalEvent.status : undefined,
            "interrupted",
          );
          const settledItemIndex = events.findLastIndex(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.status === "interrupted" &&
              !event.turnItem.streaming,
          );
          assert.isAtLeast(settledItemIndex, 0);
          assert.isBelow(settledItemIndex, terminalIndex);
          const settledMessage = [...events]
            .reverse()
            .find(
              (event): event is Extract<typeof event, { type: "message.updated" }> =>
                event.type === "message.updated" && !event.message.streaming,
            );
          assert.strictEqual(settledMessage?.message.text, "Partial reply");
          const updatedThread = [...events]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(updatedThread?.nativeThreadRef?.nativeId, "019b-cloud-stop");
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "forwards reasoningEffort/fastMode flags, respects cloudBranch, and persists PR URL metadata",
    () => {
      const jsonl = [
        JSON.stringify({ type: "thread.started", thread_id: "019b-codex-branch-1" }),
        JSON.stringify({
          type: "item.completed",
          item: {
            id: "msg_1",
            type: "agent_message",
            text: "Opened https://github.com/pingdotgg/t3code/pull/4242 on your branch.",
          },
        }),
        JSON.stringify({
          type: "turn.completed",
          usage: {
            input_tokens: 500,
            cached_input_tokens: 100,
            output_tokens: 80,
            reasoning_output_tokens: 20,
            context_window: 200_000,
          },
        }),
      ].join("\n");
      const { calls, spawner } = makeFakeSpawner(() =>
        Effect.succeed({ stdout: jsonl, exitCode: 0 }),
      );
      const layer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(ProviderHost.ProviderHost, makeCloudTestHost()),
        cloudTestAllocatorLayer,
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeCodexCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "",
            environment: { PATH: "/usr/bin" },
          });
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: {
              instanceId: INSTANCE_ID,
              model: "gpt-6.3-astra",
              options: [
                { id: "reasoningEffort", value: "high" },
                { id: "fastMode", value: true },
              ],
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/repo",
              cloudExecution: { environmentId: "env_prod_123" },
            },
          });
          const thread = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: {
              instanceId: INSTANCE_ID,
              model: "gpt-6.3-astra",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/repo",
              cloudExecution: { environmentId: "env_prod_123" },
            },
          });

          const collectFiber = yield* collectEventsUntilTerminal(session.events).pipe(
            Effect.forkChild,
          );
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread,
              prompt: "Finish PR",
              model: "gpt-6.3-astra",
              options: [
                { id: "reasoningEffort", value: "high" },
                { id: "fastMode", value: true },
              ],
              branch: GitRefName.make("feat/worktree-cloud"),
              cloudExecution: { environmentId: "env_prod_123" },
            }),
          );
          const events = yield* Fiber.join(collectFiber);
          assert.strictEqual(
            events.find((event) => event.type === "turn.terminal")?.status,
            "completed",
          );
          assert.include(calls[0]?.args ?? [], "model_reasoning_effort=high");
          assert.include(calls[0]?.args ?? [], "service_tier=fast");
          assert.include(calls[0]?.args.at(-1) ?? "", "[Target git branch: feat/worktree-cloud]");

          const boundThread = [...events]
            .reverse()
            .find((event) => event.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(boundThread?.nativeMetadata?.cloudBranch, "feat/worktree-cloud");
          assert.strictEqual(
            boundThread?.nativeMetadata?.cloudPrUrl,
            "https://github.com/pingdotgg/t3code/pull/4242",
          );
          assert.strictEqual(boundThread?.contextUsage?.maxTokens, 200_000);
          assert.strictEqual(boundThread?.contextUsage?.reasoningOutputTokens, 20);
        }),
      ).pipe(Effect.provide(layer));
    },
  );
});

const CODEX_CONTRACT_OPEN_OPTIONS = {
  runtimeMode: "full-access" as const,
  runtimePolicy: { cloudExecution: {} },
};

const makeCodexContractFixture = (handler: Parameters<typeof makeFakeSpawner>[0]) =>
  Effect.gen(function* () {
    const { spawner } = makeFakeSpawner(handler);
    const adapter = yield* makeCodexCloudAdapterV2({
      instanceId: INSTANCE_ID,
      binaryPath: "",
      environment: { PATH: "/usr/bin" },
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    return { adapter, openOptions: CODEX_CONTRACT_OPEN_OPTIONS };
  });

AdapterContract.suite("CodexCloudAdapterV2", {
  driver: CODEX_DRIVER,
  defaultModel: "default",
  idle: () => makeCodexContractFixture(() => Effect.succeed({ stdout: "", exitCode: 0 })),
  basicTurn: () =>
    makeCodexContractFixture(() =>
      Effect.succeed({
        stdout: [
          JSON.stringify({ type: "thread.started", thread_id: "codex-contract-1" }),
          JSON.stringify({
            type: "item.completed",
            item: { id: "msg_1", type: "agent_message", text: "Hello from Codex Cloud" },
          }),
          JSON.stringify({ type: "turn.completed" }),
        ].join("\n"),
        exitCode: 0,
      }),
    ),
  multiTurn: () =>
    makeCodexContractFixture((call) =>
      Effect.succeed({
        stdout: [
          ...(call.args.includes("resume")
            ? []
            : [JSON.stringify({ type: "thread.started", thread_id: "codex-contract-multi" })]),
          JSON.stringify({
            type: "item.completed",
            item: {
              id: call.args.includes("resume") ? "msg_2" : "msg_1",
              type: "agent_message",
              text: call.args.includes("resume") ? "Second reply" : "First reply",
            },
          }),
          JSON.stringify({ type: "turn.completed" }),
        ].join("\n"),
        exitCode: 0,
      }),
    ),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fixture = yield* makeCodexContractFixture(() =>
        Effect.succeed({
          stdout: Stream.encodeText(
            Stream.make(
              `${JSON.stringify({ type: "thread.started", thread_id: "codex-contract-int" })}\n`,
              `${JSON.stringify({
                type: "item.started",
                item: { id: "msg_1", type: "agent_message", text: "Working..." },
              })}\n`,
            ).pipe(
              Stream.tap(() => Deferred.succeed(started, undefined)),
              Stream.concat(Stream.never),
            ),
          ),
          exitCode: Effect.never,
        }),
      );
      return { ...fixture, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: {
    unsupported: "Codex Cloud runs non-interactively in full-access mode without runtime requests.",
  },
  turnFailure: () =>
    makeCodexContractFixture(() =>
      Effect.succeed({
        stdout: JSON.stringify({ type: "turn.failed", message: "Cloud execution error" }),
        exitCode: 1,
      }),
    ),
  usageLimitFailure: () =>
    makeCodexContractFixture(() =>
      Effect.succeed({
        stdout: JSON.stringify({ type: "turn.failed", message: "Rate limit exceeded (429)" }),
        exitCode: 1,
      }),
    ),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const crash = yield* Deferred.make<number>();
      const fixture = yield* makeCodexContractFixture(() =>
        Effect.succeed({
          stdout: Stream.encodeText(
            Stream.make(
              `${JSON.stringify({ type: "thread.started", thread_id: "codex-contract-crash" })}\n`,
            ).pipe(
              Stream.tap(() => Deferred.succeed(started, undefined)),
              Stream.concat(
                Stream.fromEffect(Deferred.await(crash)).pipe(Stream.flatMap(() => Stream.empty)),
              ),
            ),
          ),
          exitCode: Deferred.await(crash),
        }),
      );
      return {
        ...fixture,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: Deferred.succeed(crash, 1).pipe(Effect.asVoid),
      };
    }),
  hungOpen: {
    unsupported: "Codex Cloud openSession completes locally without a remote handshake.",
  },
});

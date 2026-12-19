import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  EnvironmentId,
  GitRefName,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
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
} from "../../../testkit/CloudTestKit.ts";
import { makeCodexCloudAdapterV2, sanitizeCodexCloudEnv } from "./CodexCloudAdapterV2.ts";
import { classifyCodexCloudFailure, CODEX_CLOUD_MCP_BEARER_ENV_VAR } from "./codexCloudJsonl.ts";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const INSTANCE_ID = ProviderInstanceId.make("codex_test");

describe("CodexCloudAdapterV2", () => {
  it("strips ambient OPENAI_API_KEY and T3_MCP_BEARER_TOKEN unless explicitly configured and classifies errors", () => {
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

    assert.strictEqual(classifyCodexCloudFailure("Rate limit exceeded (429)").class, "usage_limit");
    assert.strictEqual(classifyCodexCloudFailure("Not logged in").class, "permission_error");
    assert.strictEqual(classifyCodexCloudFailure("Stream disconnected").class, "transport_error");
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
    "streams JSONL items, binds cloud metadata/usage/PR URL, resumes without --model/--cloud-env, and blocks model switches on resume",
    () => {
      const turn1Jsonl = [
        JSON.stringify({
          type: "thread.started",
          thread_id: "019b-codex-cloud-1",
          branch: "feat/cloud-work",
        }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "item.started",
          item: { id: "r1", type: "reasoning", text: "Planning" },
        }),
        JSON.stringify({
          type: "item.completed",
          item: {
            id: "cmd1",
            type: "command_execution",
            command: "pnpm test",
            aggregated_output: "PR: https://github.com/pingdotgg/t3code/pull/4242",
            exit_code: 0,
            status: "completed",
          },
        }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "fc1", type: "file_change", changes: [{ kind: "update", path: "src/a.ts" }] },
        }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "td1", type: "todo_list", items: [{ text: "Ship PR", completed: true }] },
        }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "m1", type: "agent_message", text: "Done." },
        }),
        JSON.stringify({
          type: "turn.completed",
          usage: {
            input_tokens: 100,
            cached_input_tokens: 20,
            output_tokens: 50,
            reasoning_output_tokens: 15,
            context_window: 200_000,
            cost_usd: 0.02,
          },
        }),
      ].join("\n");
      const turn2Jsonl = [
        JSON.stringify({
          type: "item.completed",
          item: { id: "m2", type: "agent_message", text: "Follow-up complete." },
        }),
        JSON.stringify({ type: "turn.completed" }),
      ].join("\n");

      const { calls, spawner } = makeFakeSpawner((call) =>
        Effect.succeed({
          stdout: call.args.includes("resume") ? turn2Jsonl : turn1Jsonl,
          exitCode: 0,
        }),
      );
      const layer = Layer.mergeAll(
        cloudTestAllocatorLayer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(ProviderHost.ProviderHost, makeCloudTestHost()),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* makeCodexCloudAdapterV2({
            instanceId: INSTANCE_ID,
            binaryPath: "/usr/local/bin/codex",
            environment: { PATH: "/usr/bin", OPENAI_API_KEY: "sk-drop" },
          });
          const runtimePolicy = {
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            cwd: "/tmp/repo",
            cloudExecution: { environmentId: "env_prod_1" },
          };
          const session = yield* adapter.openSession({
            threadId: CLOUD_TEST_THREAD_ID,
            providerSessionId: CLOUD_TEST_SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5.4" },
            runtimePolicy,
          });
          const thread = yield* session.ensureThread({
            threadId: CLOUD_TEST_THREAD_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5.4" },
            runtimePolicy,
          });

          const collect1 = yield* Effect.forkChild(collectEventsUntilTerminal(session.events));
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: thread,
              prompt: "Implement feature",
              model: "gpt-5.4",
              options: [
                { id: "reasoningEffort", value: "high" },
                { id: "fastMode", value: true },
              ],
              branch: GitRefName.make("feat/cloud-work"),
              cloudExecution: { environmentId: "env_prod_1" },
              attachments: [
                {
                  type: "image",
                  id: ChatAttachmentId.make("att_img_1"),
                  name: "shot.png",
                  mimeType: "image/png",
                  sizeBytes: 128,
                },
              ],
            }),
          );
          const events1 = yield* Fiber.join(collect1);
          assert.strictEqual(events1.find((e) => e.type === "turn.terminal")?.status, "completed");
          assert.isUndefined(calls[0]?.env.OPENAI_API_KEY);
          assert.include(calls[0]?.args ?? [], "--cloud-env");
          assert.include(calls[0]?.args ?? [], "env_prod_1");
          assert.include(calls[0]?.args ?? [], "--model");
          assert.include(calls[0]?.args ?? [], "model_reasoning_effort=high");
          assert.include(calls[0]?.args ?? [], "service_tier=fast");
          assert.include(calls[0]?.args ?? [], "--image");

          const boundThread = [...events1]
            .reverse()
            .find((e) => e.type === "provider_thread.updated")?.providerThread;
          assert.strictEqual(boundThread?.nativeThreadRef?.nativeId, "019b-codex-cloud-1");
          assert.strictEqual(
            boundThread?.nativeMetadata?.cloudSessionUrl,
            "https://chatgpt.com/codex/tasks/019b-codex-cloud-1",
          );
          assert.strictEqual(boundThread?.nativeMetadata?.cloudBranch, "feat/cloud-work");
          assert.strictEqual(
            boundThread?.nativeMetadata?.cloudPrUrl,
            "https://github.com/pingdotgg/t3code/pull/4242",
          );
          assert.strictEqual(boundThread?.contextUsage?.maxTokens, 200_000);
          assert.strictEqual(boundThread?.contextUsage?.reasoningOutputTokens, 15);

          // Turn 2 resumes without --model or --cloud-env
          const collect2 = yield* Effect.forkChild(collectEventsUntilTerminal(session.events));
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: boundThread!,
              prompt: "Add docs",
              model: "gpt-5.4",
              ordinal: 2,
              cloudExecution: { environmentId: "env_prod_1" },
            }),
          );
          const events2 = yield* Fiber.join(collect2);
          assert.strictEqual(events2.find((e) => e.type === "turn.terminal")?.status, "completed");
          assert.include(calls[1]?.args ?? [], "resume");
          assert.notInclude(calls[1]?.args ?? [], "--model");
          assert.notInclude(calls[1]?.args ?? [], "--cloud-env");

          // Turn 3 attempting a model switch on resumed cloud thread fails validation
          const collect3 = yield* Effect.forkChild(collectEventsUntilTerminal(session.events));
          yield* session.startTurn(
            makeCloudTurnInput({
              instanceId: INSTANCE_ID,
              providerThread: boundThread!,
              prompt: "Switch model",
              model: "gpt-5.3-codex",
              ordinal: 3,
              cloudExecution: { environmentId: "env_prod_1" },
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

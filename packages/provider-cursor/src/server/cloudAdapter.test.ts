import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  GitRefName,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type ThreadCloudExecution,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { classifyCursorCloudFailure, makeCursorCloudAdapterV2 } from "./cloudAdapter.ts";
import {
  createCursorCloudEnvironment,
  extractCursorCloudEnvironments,
  listCursorCloudEnvironments,
} from "./cloudEnvironments.ts";

const INSTANCE_ID = ProviderInstanceId.make("cursor_test");

function makeTurnInput(input: {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly prompt: string;
  readonly model: string;
  readonly ordinal: number;
  readonly cloudExecution?: ThreadCloudExecution;
  readonly branch?: string | null;
  readonly options?: ModelSelection["options"];
}): ProviderAdapter.ProviderAdapterTurnInput {
  const now = DateTime.makeUnsafe(0);
  const threadId = input.providerThread.appThreadId ?? ThreadId.make("thread:cursor-cloud");
  const modelSelection: ModelSelection = {
    instanceId: INSTANCE_ID,
    model: input.model,
    ...(input.options === undefined ? {} : { options: input.options }),
  };
  const runId = RunId.make(`run:cursor:${input.ordinal}`);
  const rootNodeId = NodeId.make(`node:cursor:${input.ordinal}`);
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:cursor"),
    title: "Cursor Cloud Test",
    providerInstanceId: INSTANCE_ID,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: input.branch ? GitRefName.make(input.branch) : null,
    worktreePath: null,
    ...(input.cloudExecution === undefined ? {} : { cloudExecution: input.cloudExecution }),
    activeProviderThreadId: input.providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  return {
    appThread,
    threadId,
    runId,
    runOrdinal: input.ordinal,
    providerTurnOrdinal: input.ordinal,
    attemptId: RunAttemptId.make(`attempt:cursor:${input.ordinal}`),
    rootNodeId,
    providerThread: input.providerThread,
    message: {
      messageId: MessageId.make(`msg:cursor:${input.ordinal}`),
      text: input.prompt,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy: {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/tmp/cursor-cloud-test",
      ...(input.cloudExecution === undefined ? {} : { cloudExecution: input.cloudExecution }),
    },
  };
}

describe("CursorCloudAdapterV2", () => {
  it.effect("lists and creates environments while ignoring model catalog { items: [...] }", () => {
    let returnCatalogFallback = false;
    const http = HttpClient.make((request) => {
      if (request.url.endsWith("/v1/environments") && request.method === "GET") {
        if (returnCatalogFallback) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ items: [{ id: "claude-4", displayName: "Claude 4" }] }),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              environments: [
                {
                  id: "env_cursor_1",
                  name: "t3code Cloud",
                  repository: "pingdotgg/t3code",
                  networkAccess: "limited",
                  isDefault: true,
                },
              ],
            }),
          ),
        );
      }
      if (request.url.endsWith("/v1/environments") && request.method === "POST") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              environment: {
                id: "env_cursor_2",
                name: "New Repo Env",
                repository: "acme/app",
              },
            }),
          ),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ items: [{ id: "claude-4", displayName: "Claude 4" }] }),
        ),
      );
    });

    return Effect.gen(function* () {
      assert.deepStrictEqual(
        extractCursorCloudEnvironments({ items: [{ id: "claude-4", displayName: "Claude 4" }] }),
        [],
      );

      const listed = yield* listCursorCloudEnvironments({ apiKey: "ck-test" });
      assert.strictEqual(listed.environments.length, 1);
      assert.strictEqual(listed.environments[0]!.id, "env_cursor_1");
      assert.strictEqual(listed.environments[0]!.repo, "pingdotgg/t3code");

      returnCatalogFallback = true;
      const catalogOnly = yield* listCursorCloudEnvironments({ apiKey: "ck-test" });
      assert.deepStrictEqual(catalogOnly.environments, []);

      const created = yield* createCursorCloudEnvironment({
        apiKey: "ck-test",
        request: { name: "New Repo Env", cwd: "acme/app" },
      });
      assert.strictEqual(created.environment?.id, "env_cursor_2");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, Layer.succeed(HttpClient.HttpClient, http)),
      ),
    );
  });

  it.effect(
    "streams Cursor Cloud SSE turn, persists URL/branch/PR metadata, forwards cloudBranch & options, reports token & context usage, and resumes followups",
    () => {
      const seenUrls: Array<string> = [];
      const seenBodies: Array<string> = [];
      const ssePayload = [
        `event: thinking\ndata: ${JSON.stringify({ delta: "Inspecting tests" })}\n\n`,
        `event: tool_call\ndata: ${JSON.stringify({ id: "tc_1", name: "run_tests", status: "completed", output: "ok" })}\n\n`,
        `event: assistant\ndata: ${JSON.stringify({ delta: "Fixed bug in Cloud Agent." })}\n\n`,
        `event: result\ndata: ${JSON.stringify({
          text: "Fixed bug in Cloud Agent.",
          prUrl: "https://token:secret@github.com/acme/repo/pull/42",
        })}\n\n`,
      ].join("");

      const http = HttpClient.make((request) => {
        seenUrls.push(`${request.method} ${request.url}`);
        if (request.body._tag === "Uint8Array") {
          seenBodies.push(new TextDecoder().decode(request.body.body));
        }
        if (request.url.endsWith("/v1/agents") && request.method === "POST") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                id: "agent_cloud_99",
                runId: "run_1",
                target: {
                  url: "https://user:url_secret@cursor.com/agents/agent_cloud_99",
                  branchName: "cursor/fix-bug",
                },
              }),
            ),
          );
        }
        if (request.url.endsWith("/v1/agents/agent_cloud_99/runs") && request.method === "POST") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ runId: "run_2" })),
          );
        }
        if (request.url.includes("/stream")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(ssePayload, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              }),
            ),
          );
        }
        if (request.url.includes("/usage")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ inputTokens: 100, outputTokens: 50, maxTokens: 200_000 }),
            ),
          );
        }
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
      });

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = command._tag === "StandardCommand" ? command.args : [];
          const stdout = args.includes("get-url") ? "https://github.com/acme/repo.git\n" : "main\n";
          const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode,
            exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );

      return Effect.gen(function* () {
        const adapter = yield* makeCursorCloudAdapterV2({
          instanceId: INSTANCE_ID,
          readApiKey: Effect.succeed("ck-live"),
        });

        const capabilities = yield* adapter.getCapabilities();
        assert.isTrue(capabilities.turns.supportsQueuedMessages);

        const events = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* adapter.openSession({
              threadId: ThreadId.make("thread:c1"),
              providerSessionId: ProviderSessionId.make("session:c1"),
              modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/cursor-cloud-test",
                cloudExecution: { environmentId: "env_cursor_1" },
              },
            });
            const pThread = yield* runtime.ensureThread({
              threadId: ThreadId.make("thread:c1"),
              modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/cursor-cloud-test",
                cloudExecution: { environmentId: "env_cursor_1" },
              },
            });
            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: pThread,
                prompt: "Fix failing test",
                model: "gpt-5",
                ordinal: 1,
                cloudExecution: { environmentId: "env_cursor_1" },
                branch: "feat/cloud-worktree",
                options: [
                  { id: "reasoningEffort", value: "high" },
                  { id: "fastMode", value: true },
                ],
              }),
            );
            const firstTurn = yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
            const updatedThread = [...firstTurn]
              .toReversed()
              .find(
                (
                  ev,
                ): ev is Extract<
                  ProviderAdapter.ProviderAdapterEvent,
                  { type: "provider_thread.updated" }
                > =>
                  ev.type === "provider_thread.updated" &&
                  ev.providerThread.nativeThreadRef !== null,
              )?.providerThread;
            assert.strictEqual(updatedThread?.nativeThreadRef?.nativeId, "agent_cloud_99");
            assert.strictEqual(
              updatedThread?.nativeMetadata?.cloudSessionUrl,
              "https://cursor.com/agents/agent_cloud_99",
            );
            assert.strictEqual(updatedThread?.nativeMetadata?.cloudBranch, "cursor/fix-bug");
            assert.strictEqual(
              updatedThread?.nativeMetadata?.cloudPrUrl,
              "https://github.com/acme/repo/pull/42",
            );
            assert.strictEqual(updatedThread?.contextUsage?.usedTokens, 150);
            assert.strictEqual(updatedThread?.contextUsage?.maxTokens, 200_000);

            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: updatedThread!,
                prompt: "Now summarize",
                model: "gpt-5",
                ordinal: 2,
                cloudExecution: { environmentId: "env_cursor_1" },
                options: [{ id: "reasoningEffort", value: "medium" }],
              }),
            );
            const secondTurn = yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
            return [...firstTurn, ...secondTurn];
          }),
        );

        assert.isTrue(seenUrls.some((entry) => entry.endsWith("/v1/agents")));
        assert.isTrue(seenUrls.some((entry) => entry.endsWith("/v1/agents/agent_cloud_99/runs")));
        // cloudBranch takes precedence over local git branch ("main") in source.ref.
        assert.isTrue(seenBodies[0]!.includes('"ref":"feat/cloud-worktree"'));
        assert.isTrue(seenBodies[0]!.includes('"id":"effort","value":"high"'));
        assert.isTrue(seenBodies[0]!.includes('"id":"fast","value":"true"'));
        assert.isTrue(seenBodies[1]!.includes('"id":"effort","value":"medium"'));
        const completedMessages = events.filter(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated" && !ev.message.streaming,
        );
        assert.strictEqual(completedMessages.length, 2);
        assert.strictEqual(completedMessages[0]!.message.text, "Fixed bug in Cloud Agent.");
        assert.strictEqual(completedMessages[1]!.message.text, "Fixed bug in Cloud Agent.");
        const usageUpdate = events.find(
          (
            ev,
          ): ev is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { type: "provider_turn.updated" }
          > => ev.type === "provider_turn.updated" && ev.providerTurn.tokenUsage !== undefined,
        );
        assert.strictEqual(usageUpdate?.providerTurn.tokenUsage?.usedTokens, 150);
        assert.strictEqual(usageUpdate?.providerTurn.tokenUsage?.maxTokens, 200_000);
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
    },
  );

  it.effect("cancels active remote run on interruptTurn", () => {
    const streamStarted = Deferred.makeUnsafe<void>();
    const cancelledUrls: Array<string> = [];
    const http = HttpClient.make((request) => {
      if (request.url.endsWith("/v1/agents") && request.method === "POST") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ id: "agent_cancel_1", runId: "run_cancel_1" }),
          ),
        );
      }
      if (request.url.endsWith("/cancel") && request.method === "POST") {
        cancelledUrls.push(request.url);
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ cancelled: true })),
        );
      }
      if (request.url.includes("/stream")) {
        Deferred.doneUnsafe(streamStarted, Exit.void);
        return Effect.never;
      }
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
    });

    return Effect.gen(function* () {
      const adapter = yield* makeCursorCloudAdapterV2({
        instanceId: INSTANCE_ID,
        readApiKey: Effect.succeed("ck-live"),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* adapter.openSession({
            threadId: ThreadId.make("thread:c2"),
            providerSessionId: ProviderSessionId.make("session:c2"),
            modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/cursor-cloud-test",
              cloudExecution: {},
            },
          });
          const pThread = yield* runtime.ensureThread({
            threadId: ThreadId.make("thread:c2"),
            modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/cursor-cloud-test",
              cloudExecution: {},
            },
          });
          yield* runtime.startTurn(
            makeTurnInput({
              providerThread: pThread,
              prompt: "Long job",
              model: "gpt-5",
              ordinal: 1,
              cloudExecution: {},
            }),
          );
          yield* Deferred.await(streamStarted);
          const turnUpdate = yield* runtime.events.pipe(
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
          if (Option.isNone(turnUpdate)) {
            assert.fail("Expected provider_turn.updated event before interruptTurn");
          }
          yield* runtime.interruptTurn({
            providerThread: pThread,
            providerTurnId: turnUpdate.value.providerTurn.id,
          });
        }),
      );
      assert.isTrue(
        cancelledUrls.some((url) =>
          url.endsWith("/v1/agents/agent_cancel_1/runs/run_cancel_1/cancel"),
        ),
      );
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  });

  it.effect(
    "redacts URL credentials in remote repository, live URL, environment URLs, and errors",
    () => {
      const startBodies: Array<string> = [];
      const http = HttpClient.make((request) => {
        if (request.url.endsWith("/v1/agents") && request.method === "POST") {
          if (request.body._tag === "Uint8Array") {
            startBodies.push(new TextDecoder().decode(request.body.body));
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                id: "agent_redact_1",
                runId: "run_redact_1",
                target: { url: "https://bob:web_secret@cursor.com/agents/agent_redact_1" },
              }),
            ),
          );
        }
        if (request.url.includes("/stream") || request.url.endsWith("/runs/run_redact_1")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
          );
        }
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
      });

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = command._tag === "StandardCommand" ? command.args : [];
          const isGetUrl = args.includes("get-url");
          const stdout = isGetUrl
            ? "https://alice:ghp_secret_token@github.com/acme/private-repo.git\n"
            : "main\n";
          const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode,
            exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );

      return Effect.gen(function* () {
        const envs = extractCursorCloudEnvironments({
          environments: [
            {
              id: "env_redact",
              name: "Private Env",
              webUrl: "https://user:env_secret@cursor.com/agents/env_redact",
            },
          ],
        });
        assert.strictEqual(envs.length, 1);
        assert.strictEqual(envs[0]!.url, "https://cursor.com/agents/env_redact");

        const failure = classifyCursorCloudFailure(
          "Failed to contact https://admin:api_secret@api.example.com/v1/agents: 503",
        );
        assert.isFalse(failure.message.includes("api_secret"));
        assert.isFalse(failure.message.includes("admin:api_secret"));

        const adapter = yield* makeCursorCloudAdapterV2({
          instanceId: INSTANCE_ID,
          readApiKey: Effect.succeed("ck-live"),
        });
        const events = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* adapter.openSession({
              threadId: ThreadId.make("thread:redact"),
              providerSessionId: ProviderSessionId.make("session:redact"),
              modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/cursor-redact-repo",
                cloudExecution: {},
              },
            });
            const pThread = yield* runtime.ensureThread({
              threadId: ThreadId.make("thread:redact"),
              modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/cursor-redact-repo",
                cloudExecution: {},
              },
            });
            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: pThread,
                prompt: "Check redaction",
                model: "gpt-5",
                ordinal: 1,
                cloudExecution: {},
              }),
            );
            return yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
          }),
        );

        assert.strictEqual(startBodies.length, 1);
        assert.isTrue(startBodies[0]!.includes("https://github.com/acme/private-repo.git"));
        assert.isFalse(startBodies[0]!.includes("ghp_secret_token"));
        assert.isFalse(startBodies[0]!.includes("alice:"));

        const finalMsg = events.find(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated" && !ev.message.streaming,
        );
        assert.isDefined(finalMsg);
        assert.isTrue(finalMsg!.message.text.includes("https://cursor.com/agents/agent_redact_1"));
        assert.isFalse(finalMsg!.message.text.includes("web_secret"));
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
    },
  );
});

const CURSOR_CLOUD_CONTRACT_OPEN_OPTIONS = {
  runtimeMode: "full-access" as const,
  runtimePolicy: {
    runtimeMode: "full-access" as const,
    cloudExecution: { environmentId: "env_contract" },
  },
};

function makeCursorCloudContractFixture(handler: Parameters<typeof HttpClient.make>[0]) {
  return makeCursorCloudAdapterV2({
    instanceId: ProviderInstanceId.make("cursor-cloud-contract"),
    readApiKey: Effect.succeed("ck-contract"),
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, HttpClient.make(handler)),
    Effect.map((adapter) => ({
      adapter,
      openOptions: CURSOR_CLOUD_CONTRACT_OPEN_OPTIONS,
    })),
  );
}

const makeCursorCloudSuccessHttp: Parameters<typeof HttpClient.make>[0] = (request) => {
  if (request.url.endsWith("/v1/agents") && request.method === "POST") {
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json({ id: "agent_c1", runId: "run_c1" })),
    );
  }
  if (request.url.endsWith("/v1/agents/agent_c1/runs") && request.method === "POST") {
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ runId: "run_c2" })));
  }
  if (request.url.includes("/stream")) {
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(
          `event: assistant\ndata: ${JSON.stringify({ delta: "Cursor Cloud reply." })}\n\nevent: result\ndata: ${JSON.stringify({ text: "Cursor Cloud reply." })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      ),
    );
  }
  return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
};

AdapterContract.suite("CursorCloudAdapterV2", {
  driver: ProviderDriverKind.make("cursor"),
  defaultModel: "gpt-5",
  idle: () => makeCursorCloudContractFixture(makeCursorCloudSuccessHttp),
  basicTurn: () => makeCursorCloudContractFixture(makeCursorCloudSuccessHttp),
  multiTurn: () => makeCursorCloudContractFixture(makeCursorCloudSuccessHttp),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fixture = yield* makeCursorCloudContractFixture((request) => {
        if (request.url.endsWith("/v1/agents") && request.method === "POST") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ id: "agent_int", runId: "run_int" }),
            ),
          );
        }
        if (request.url.includes("/stream")) {
          return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
        }
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
      });
      return { ...fixture, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: {
    unsupported: "Cloud session adapters run in full-access without interactive runtime requests",
  },
  turnFailure: () =>
    makeCursorCloudContractFixture((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ error: { message: "Cursor Cloud internal error" } }, { status: 500 }),
        ),
      ),
    ),
  usageLimitFailure: () =>
    makeCursorCloudContractFixture((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ error: { message: "Rate limit exceeded (429)" } }, { status: 429 }),
        ),
      ),
    ),
  transportCrashMidTurn: {
    unsupported: "Cursor Cloud falls back to status polling when the SSE stream closes",
  },
  hungOpen: {
    unsupported: "Cloud adapters open sessions locally without a startup network handshake",
  },
});

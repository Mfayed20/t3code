import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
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
  type ProviderInteractionMode,
  type ThreadCloudExecution,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { vi } from "vite-plus/test";

import {
  classifyOpenCodeCloudFailure,
  makeOpenCodeCloudAdapterV2,
  makeOpenCodeCloudMcpServerName,
  resolveOpenCodeRemoteTarget,
  splitOpenCodeModelSlug,
} from "./cloudAdapter.ts";

const INSTANCE_ID = ProviderInstanceId.make("opencode_cloud_test");

function makeTurnInput(input: {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly prompt: string;
  readonly model: string;
  readonly ordinal: number;
  readonly cloudExecution?: ThreadCloudExecution;
  readonly interactionMode?: ProviderInteractionMode;
  readonly options?: ModelSelection["options"];
  readonly branch?: string | null;
}): ProviderAdapter.ProviderAdapterTurnInput {
  const now = DateTime.makeUnsafe(0);
  const threadId = input.providerThread.appThreadId ?? ThreadId.make("thread:opencode-cloud");
  const modelSelection: ModelSelection = {
    instanceId: INSTANCE_ID,
    model: input.model,
    ...(input.options === undefined ? {} : { options: input.options }),
  };
  const interactionMode = input.interactionMode ?? "default";
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:opencode"),
    title: "OpenCode Cloud Test",
    providerInstanceId: INSTANCE_ID,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode,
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
    runId: RunId.make(`run:opencode:${input.ordinal}`),
    runOrdinal: input.ordinal,
    providerTurnOrdinal: input.ordinal,
    attemptId: RunAttemptId.make(`attempt:opencode:${input.ordinal}`),
    rootNodeId: NodeId.make(`node:opencode:${input.ordinal}`),
    providerThread: input.providerThread,
    message: {
      messageId: MessageId.make(`msg:opencode:${input.ordinal}`),
      text: input.prompt,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy: {
      runtimeMode: "full-access",
      interactionMode,
      cwd: "/tmp/opencode-cloud-test",
      ...(input.cloudExecution === undefined ? {} : { cloudExecution: input.cloudExecution }),
    },
  };
}

describe("OpenCodeCloudAdapterV2", () => {
  it("parses Basic Auth from URL userinfo or default password and splits provider/model", () => {
    const fromUrl = resolveOpenCodeRemoteTarget(
      "https://alice:s3cr3t%21@opencode.example.com:4096/",
      "fallback-pass",
    );
    assert.isNotNull(fromUrl);
    assert.strictEqual(fromUrl!.baseUrl, "https://opencode.example.com:4096");
    assert.strictEqual(fromUrl!.displayUrl, "https://opencode.example.com:4096");
    assert.strictEqual(
      fromUrl!.authorization,
      `Basic ${Buffer.from("alice:s3cr3t!", "utf8").toString("base64")}`,
    );

    const fromDefaultPass = resolveOpenCodeRemoteTarget(
      "http://opencode.internal:4096",
      "pässwörd",
    );
    assert.isNotNull(fromDefaultPass);
    assert.strictEqual(
      fromDefaultPass!.authorization,
      `Basic ${Buffer.from("opencode:pässwörd", "utf8").toString("base64")}`,
    );

    assert.isNull(resolveOpenCodeRemoteTarget("ssh://user@host/repo"));
    assert.deepStrictEqual(splitOpenCodeModelSlug("anthropic/claude-sonnet-4"), {
      providerID: "anthropic",
      modelID: "claude-sonnet-4",
    });
    assert.isUndefined(splitOpenCodeModelSlug("default"));
  });

  it.effect(
    "creates remote session, extracts text/reasoning/tool/usage parts, forwards variant & plan agent, refreshes metadata every turn, and reuses session on followup",
    () => {
      const seenRequests: Array<{
        readonly method: string;
        readonly url: string;
        readonly auth: string | undefined;
        readonly body: string;
      }> = [];
      const sseFollowup = [
        `event: message\ndata: ${JSON.stringify({ type: "message.part.updated", properties: { part: { type: "text" }, delta: "Followup " } })}\n\n`,
        `event: message\ndata: ${JSON.stringify({ type: "message.part.updated", properties: { part: { type: "text" }, delta: "from SSE." } })}\n\n`,
        `event: message\ndata: ${JSON.stringify({
          type: "session.step.ended",
          properties: {
            tokens: { input: 200, output: 80, reasoning: 20, cache: { read: 50, write: 10 } },
            maxTokens: 128_000,
          },
        })}\n\n`,
      ].join("");

      let messageCount = 0;
      const http = HttpClient.make((request) => {
        const rawBody =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        seenRequests.push({
          method: request.method,
          url: request.url,
          auth: request.headers.authorization,
          body: rawBody,
        });
        if (request.url.endsWith("/session") && request.method === "POST") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ id: "sess_oc_remote_1" })),
          );
        }
        if (
          request.url.endsWith("/session/sess_oc_remote_1/message") &&
          request.method === "POST"
        ) {
          messageCount += 1;
          if (messageCount === 1) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  parts: [
                    { type: "reasoning", text: "Checking build files" },
                    {
                      type: "tool",
                      callID: "tc_oc_1",
                      tool: "bash",
                      state: { status: "completed", input: { cmd: "ls" }, output: "ok" },
                    },
                    { type: "text", text: "Remote OpenCode answer." },
                    {
                      type: "step-finish",
                      tokens: {
                        input: 100,
                        output: 40,
                        reasoning: 10,
                        cache: { read: 20, write: 5 },
                      },
                      contextWindow: 200_000,
                    },
                  ],
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(sseFollowup, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              }),
            ),
          );
        }
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
      });

      return Effect.gen(function* () {
        const adapter = yield* makeOpenCodeCloudAdapterV2({
          instanceId: INSTANCE_ID,
          defaultServerPassword: "default-secret",
        });

        const events = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* adapter.openSession({
              threadId: ThreadId.make("thread:oc1"),
              providerSessionId: ProviderSessionId.make("session:oc1"),
              modelSelection: { instanceId: INSTANCE_ID, model: "anthropic/claude-sonnet-4" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/opencode-cloud-test",
                cloudExecution: { environmentId: "https://opencode.example.com:4096" },
              },
            });
            const pThread = yield* runtime.ensureThread({
              threadId: ThreadId.make("thread:oc1"),
              modelSelection: { instanceId: INSTANCE_ID, model: "anthropic/claude-sonnet-4" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/opencode-cloud-test",
                cloudExecution: { environmentId: "https://opencode.example.com:4096" },
              },
            });
            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: pThread,
                prompt: "Explain repo",
                model: "anthropic/claude-sonnet-4",
                ordinal: 1,
                cloudExecution: { environmentId: "https://opencode.example.com:4096" },
                interactionMode: "plan",
                options: [{ id: "variant", value: "high" }],
                branch: "feat/opencode-cloud",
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
            assert.strictEqual(updatedThread?.nativeThreadRef?.nativeId, "sess_oc_remote_1");
            assert.strictEqual(
              updatedThread?.nativeMetadata?.cloudSessionUrl,
              "https://opencode.example.com:4096/session/sess_oc_remote_1",
            );
            assert.strictEqual(updatedThread?.nativeMetadata?.cloudBranch, "feat/opencode-cloud");
            assert.strictEqual(updatedThread?.contextUsage?.usedTokens, 165);
            assert.strictEqual(updatedThread?.contextUsage?.maxTokens, 200_000);

            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: updatedThread!,
                prompt: "Follow up",
                model: "anthropic/claude-sonnet-4",
                ordinal: 2,
                cloudExecution: { environmentId: "https://opencode.example.com:4096" },
                options: [{ id: "variant", value: "max" }],
              }),
            );
            const secondTurn = yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
            const secondThread = [...secondTurn]
              .toReversed()
              .find(
                (
                  ev,
                ): ev is Extract<
                  ProviderAdapter.ProviderAdapterEvent,
                  { type: "provider_thread.updated" }
                > => ev.type === "provider_thread.updated",
              )?.providerThread;
            assert.deepStrictEqual(secondThread?.nativeMetadata?.modelSelection?.options, [
              { id: "variant", value: "max" },
            ]);
            assert.strictEqual(
              secondThread?.nativeMetadata?.cloudSessionUrl,
              "https://opencode.example.com:4096/session/sess_oc_remote_1",
            );
            assert.strictEqual(secondThread?.contextUsage?.usedTokens, 340);
            assert.strictEqual(secondThread?.contextUsage?.maxTokens, 128_000);
            return [...firstTurn, ...secondTurn];
          }),
        );

        const createCalls = seenRequests.filter((r) => r.url.endsWith("/session"));
        const messageCalls = seenRequests.filter((r) =>
          r.url.endsWith("/session/sess_oc_remote_1/message"),
        );
        assert.strictEqual(createCalls.length, 1);
        assert.strictEqual(messageCalls.length, 2);
        const expectedAuth = `Basic ${Buffer.from("opencode:default-secret", "utf8").toString("base64")}`;
        assert.strictEqual(createCalls[0]!.auth, expectedAuth);
        assert.isTrue(
          messageCalls[0]!.body.includes('"providerID":"anthropic"') &&
            messageCalls[0]!.body.includes('"modelID":"claude-sonnet-4"'),
        );
        assert.isTrue(messageCalls[0]!.body.includes('"variant":"high"'));
        assert.isTrue(messageCalls[0]!.body.includes('"agent":"plan"'));
        assert.isTrue(messageCalls[1]!.body.includes('"variant":"max"'));
        assert.isFalse(messageCalls[1]!.body.includes('"agent":"plan"'));

        const completedMessages = events.filter(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated" && !ev.message.streaming,
        );
        assert.strictEqual(completedMessages.length, 2);
        assert.strictEqual(completedMessages[0]!.message.text, "Remote OpenCode answer.");
        assert.strictEqual(completedMessages[1]!.message.text, "Followup from SSE.");

        const toolItem = events.find(
          (
            ev,
          ): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }> =>
            ev.type === "turn_item.updated" && ev.turnItem.type === "dynamic_tool",
        );
        assert.isDefined(toolItem);
        const reasoningItem = events.find(
          (
            ev,
          ): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }> =>
            ev.type === "turn_item.updated" && ev.turnItem.type === "reasoning",
        );
        assert.isDefined(reasoningItem);
        const tokenUsageTurn = events.find(
          (
            ev,
          ): ev is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { type: "provider_turn.updated" }
          > => ev.type === "provider_turn.updated" && ev.providerTurn.tokenUsage !== undefined,
        );
        assert.strictEqual(tokenUsageTurn?.providerTurn.tokenUsage?.usedTokens, 165);
      }).pipe(Effect.provideService(HttpClient.HttpClient, http));
    },
  );

  it.effect(
    "sends Basic Auth from URL userinfo, redacts credentials in errors, and supports fetch fallback",
    () => {
      const seenAuthHeaders: Array<string | null> = [];
      const seenUrls: Array<string> = [];
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(url);
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get("authorization"));
        return new Response(
          JSON.stringify({
            error: { message: "Unauthorized at https://alice:top_secret@opencode.example.com" },
          }),
          {
            status: 401,
            headers: { "content-type": "application/json" },
          },
        );
      });

      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            fetchSpy.mockRestore();
          }),
        );

        const redactedFailure = classifyOpenCodeCloudFailure(
          "Fetch failed for https://alice:top_secret@opencode.example.com:4096/session",
        );
        assert.strictEqual(redactedFailure.class, "transport_error");
        assert.isFalse(redactedFailure.message.includes("top_secret"));

        const adapter = yield* makeOpenCodeCloudAdapterV2({
          instanceId: INSTANCE_ID,
        });
        const events = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* adapter.openSession({
              threadId: ThreadId.make("thread:oc-auth"),
              providerSessionId: ProviderSessionId.make("session:oc-auth"),
              modelSelection: { instanceId: INSTANCE_ID, model: "openai/gpt-5" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/opencode-cloud-test",
                cloudExecution: {
                  environmentId: "https://alice:top_secret@opencode.example.com:4096",
                },
              },
            });
            const pThread = yield* runtime.ensureThread({
              threadId: ThreadId.make("thread:oc-auth"),
              modelSelection: { instanceId: INSTANCE_ID, model: "openai/gpt-5" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/opencode-cloud-test",
                cloudExecution: {
                  environmentId: "https://alice:top_secret@opencode.example.com:4096",
                },
              },
            });
            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: pThread,
                prompt: "Hello",
                model: "openai/gpt-5",
                ordinal: 1,
                cloudExecution: {
                  environmentId: "https://alice:top_secret@opencode.example.com:4096",
                },
              }),
            );
            return yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
          }),
        );

        assert.strictEqual(seenUrls[0], "https://opencode.example.com:4096/session");
        assert.strictEqual(
          seenAuthHeaders[0],
          `Basic ${Buffer.from("alice:top_secret", "utf8").toString("base64")}`,
        );
        const terminal = events.find(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
            ev.type === "turn.terminal",
        );
        assert.strictEqual(terminal?.status, "failed");
        if (terminal?.status === "failed") {
          assert.strictEqual(terminal.failure.class, "permission_error");
          assert.isFalse(terminal.failure.message.includes("top_secret"));
        }
      }).pipe(Effect.scoped);
    },
  );

  it.effect("aborts remote session via POST /session/:id/abort on interruptTurn", () => {
    const messageStarted = Deferred.makeUnsafe<void>();
    const abortedUrls: Array<string> = [];
    const http = HttpClient.make((request) => {
      if (request.url.endsWith("/session") && request.method === "POST") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ id: "sess_oc_abort_1" })),
        );
      }
      if (request.url.endsWith("/session/sess_oc_abort_1/abort") && request.method === "POST") {
        abortedUrls.push(request.url);
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ aborted: true })),
        );
      }
      if (request.url.endsWith("/session/sess_oc_abort_1/message") && request.method === "POST") {
        Deferred.doneUnsafe(messageStarted, Exit.void);
        return Effect.never;
      }
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
    });

    return Effect.gen(function* () {
      const adapter = yield* makeOpenCodeCloudAdapterV2({
        instanceId: INSTANCE_ID,
        defaultServerUrl: "https://opencode.example.com:4096",
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* adapter.openSession({
            threadId: ThreadId.make("thread:oc-abort"),
            providerSessionId: ProviderSessionId.make("session:oc-abort"),
            modelSelection: { instanceId: INSTANCE_ID, model: "openai/gpt-5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/opencode-cloud-test",
              cloudExecution: {},
            },
          });
          const pThread = yield* runtime.ensureThread({
            threadId: ThreadId.make("thread:oc-abort"),
            modelSelection: { instanceId: INSTANCE_ID, model: "openai/gpt-5" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/opencode-cloud-test",
              cloudExecution: {},
            },
          });
          yield* runtime.startTurn(
            makeTurnInput({
              providerThread: pThread,
              prompt: "Long job",
              model: "openai/gpt-5",
              ordinal: 1,
              cloudExecution: {},
            }),
          );
          yield* Deferred.await(messageStarted);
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
      assert.isTrue(abortedUrls.some((url) => url.endsWith("/session/sess_oc_abort_1/abort")));
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  });

  it.effect("fails with validation_error when remote URL is missing or not http(s)://", () =>
    Effect.gen(function* () {
      const adapter = yield* makeOpenCodeCloudAdapterV2({
        instanceId: INSTANCE_ID,
      });

      const runWithEnv = Effect.fn("OpenCodeCloudAdapterV2.test.runWithEnv")(function* (
        cloudExecution: ThreadCloudExecution,
      ) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* adapter.openSession({
              threadId: ThreadId.make("thread:oc-val"),
              providerSessionId: ProviderSessionId.make("session:oc-val"),
              modelSelection: { instanceId: INSTANCE_ID, model: "default" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/opencode-cloud-test",
                cloudExecution,
              },
            });
            const pThread = yield* runtime.ensureThread({
              threadId: ThreadId.make("thread:oc-val"),
              modelSelection: { instanceId: INSTANCE_ID, model: "default" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/opencode-cloud-test",
                cloudExecution,
              },
            });
            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: pThread,
                prompt: "Hello",
                model: "default",
                ordinal: 1,
                cloudExecution,
              }),
            );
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
      });

      const missingTerminal = yield* runWithEnv({});
      assert.strictEqual(missingTerminal?.status, "failed");
      if (missingTerminal?.status === "failed") {
        assert.strictEqual(missingTerminal.failure.class, "validation_error");
      }

      const invalidTerminal = yield* runWithEnv({
        environmentId: "ftp://user:secret_pass@bad.example.com",
      });
      assert.strictEqual(invalidTerminal?.status, "failed");
      if (invalidTerminal?.status === "failed") {
        assert.strictEqual(invalidTerminal.failure.class, "validation_error");
        assert.isFalse(invalidTerminal.failure.message.includes("secret_pass"));
      }
    }),
  );

  it.effect(
    "registers remote MCP on POST /mcp, unregisters DELETE /mcp/{name} on success and failure, supports tailnetEndpoint, scrubs bearer, and falls back gracefully when /mcp fails",
    () =>
      Effect.gen(function* () {
        const secretToken = "opencode-remote-mcp-secret-789";
        const threadId = ThreadId.make("thread:opencode-remote-mcp");
        const expectedServerName = yield* makeOpenCodeCloudMcpServerName(threadId);
        assert.match(expectedServerName, /^t3-code-[0-9a-f]{16}$/u);

        const runScenario = (options: {
          readonly remoteEndpoint?: string;
          readonly tailnetEndpoint?: string;
          readonly mcpRegisterStatus?: number;
          readonly messageStatus?: number;
          readonly messageErrorBody?: Record<string, unknown>;
        }) =>
          Effect.gen(function* () {
            const requests: Array<{
              readonly method: string;
              readonly url: string;
              readonly body: unknown;
            }> = [];
            const httpLayer = Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                const decodedBody =
                  request.body._tag === "Uint8Array"
                    ? JSON.parse(new TextDecoder().decode(request.body.body))
                    : undefined;
                requests.push({ method: request.method, url: request.url, body: decodedBody });
                if (request.url.endsWith("/session") && request.method === "POST") {
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(request, Response.json({ id: "sess_oc_mcp" })),
                  );
                }
                if (request.url.endsWith("/mcp") && request.method === "POST") {
                  const status = options.mcpRegisterStatus ?? 200;
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      Response.json(status >= 400 ? { error: "mcp unsupported" } : { ok: true }, {
                        status,
                      }),
                    ),
                  );
                }
                if (
                  request.url.endsWith(`/mcp/${expectedServerName}`) &&
                  request.method === "DELETE"
                ) {
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(request, Response.json({ ok: true })),
                  );
                }
                if (
                  request.url.endsWith("/session/sess_oc_mcp/message") &&
                  request.method === "POST"
                ) {
                  const messageStatus = options.messageStatus ?? 200;
                  if (messageStatus >= 400) {
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(
                        request,
                        Response.json(options.messageErrorBody ?? { error: "turn failed" }, {
                          status: messageStatus,
                        }),
                      ),
                    );
                  }
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      Response.json({ parts: [{ type: "text", text: "OpenCode MCP ok." }] }),
                    ),
                  );
                }
                return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
              }),
            );

            return yield* Effect.scoped(
              Effect.gen(function* () {
                const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
                yield* mcpSessions.set({
                  environmentId: EnvironmentId.make("env-1"),
                  threadId,
                  providerSessionId: "mcp-cred-oc",
                  providerInstanceId: INSTANCE_ID,
                  endpoint: "http://127.0.0.1:3773/mcp",
                  ...(options.remoteEndpoint === undefined
                    ? {}
                    : { remoteEndpoint: options.remoteEndpoint }),
                  ...(options.tailnetEndpoint === undefined
                    ? {}
                    : { tailnetEndpoint: options.tailnetEndpoint }),
                  authorizationHeader: `Bearer ${secretToken}`,
                  browserToolsAvailable: false,
                });
                const adapter = yield* makeOpenCodeCloudAdapterV2({ instanceId: INSTANCE_ID });
                const capabilities = yield* adapter.getCapabilities();
                assert.isTrue(capabilities.tools.supportsMcpTools);

                const cloudExecution = { environmentId: "https://oc.example.com:4096" };
                const runtime = yield* adapter.openSession({
                  threadId,
                  providerSessionId: ProviderSessionId.make("session:oc-mcp"),
                  modelSelection: { instanceId: INSTANCE_ID, model: "anthropic/claude-sonnet-4" },
                  runtimePolicy: {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd: "/tmp/oc-mcp",
                    cloudExecution,
                  },
                });
                const providerThread = yield* runtime.ensureThread({
                  threadId,
                  modelSelection: { instanceId: INSTANCE_ID, model: "anthropic/claude-sonnet-4" },
                  runtimePolicy: {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd: "/tmp/oc-mcp",
                    cloudExecution,
                  },
                });
                yield* runtime.startTurn(
                  makeTurnInput({
                    providerThread,
                    prompt: "Use T3 MCP",
                    model: "anthropic/claude-sonnet-4",
                    ordinal: 1,
                    cloudExecution,
                  }),
                );
                const events = yield* runtime.events.pipe(
                  Stream.takeUntil((ev) => ev.type === "turn.terminal"),
                  Stream.runCollect,
                );
                const terminal = events.find(
                  (
                    ev,
                  ): ev is Extract<
                    ProviderAdapter.ProviderAdapterEvent,
                    { type: "turn.terminal" }
                  > => ev.type === "turn.terminal",
                );
                return { requests, terminal };
              }),
            ).pipe(Effect.provide(Layer.merge(httpLayer, McpProviderSessions.layer)));
          });

        // 1) Success with remoteEndpoint: registers POST /mcp and cleans up DELETE /mcp/{name}.
        const okRun = yield* runScenario({ remoteEndpoint: "https://t3-oc.example.com/mcp" });
        assert.strictEqual(okRun.terminal?.status, "completed");
        const postMcp = okRun.requests.find(
          (r) => r.method === "POST" && r.url === "https://oc.example.com:4096/mcp",
        );
        assert.isDefined(postMcp);
        assert.deepStrictEqual(postMcp!.body, {
          name: expectedServerName,
          config: {
            type: "remote",
            url: "https://t3-oc.example.com/mcp",
            headers: { Authorization: `Bearer ${secretToken}` },
            oauth: false,
          },
        });
        assert.isTrue(
          okRun.requests.some(
            (r) =>
              r.method === "DELETE" &&
              r.url === `https://oc.example.com:4096/mcp/${expectedServerName}`,
          ),
        );

        // 2) Turn failure still executes DELETE /mcp/{name} and scrubs bearer token from errors.
        const failRun = yield* runScenario({
          remoteEndpoint: "https://t3-oc.example.com/mcp",
          messageStatus: 500,
          messageErrorBody: { error: `Upstream failed with token ${secretToken}` },
        });
        assert.strictEqual(failRun.terminal?.status, "failed");
        if (failRun.terminal?.status === "failed") {
          assert.isFalse(failRun.terminal.failure.message.includes(secretToken));
          assert.include(failRun.terminal.failure.message, "[REDACTED]");
        }
        assert.isTrue(
          failRun.requests.some(
            (r) =>
              r.method === "DELETE" &&
              r.url === `https://oc.example.com:4096/mcp/${expectedServerName}`,
          ),
        );

        // 3) Tailscale tailnetEndpoint fallback when remoteEndpoint is absent.
        const tailnetRun = yield* runScenario({
          tailnetEndpoint: "https://devbox.tailnet.ts.net/mcp",
        });
        assert.strictEqual(tailnetRun.terminal?.status, "completed");
        const tailnetPost = tailnetRun.requests.find(
          (r) => r.method === "POST" && r.url === "https://oc.example.com:4096/mcp",
        );
        assert.deepStrictEqual(tailnetPost?.body, {
          name: expectedServerName,
          config: {
            type: "remote",
            url: "https://devbox.tailnet.ts.net/mcp",
            headers: { Authorization: `Bearer ${secretToken}` },
            oauth: false,
          },
        });

        // 4) Graceful fallback when POST /mcp fails (HTTP 500): turn still completes cleanly.
        const fallbackRun = yield* runScenario({
          remoteEndpoint: "https://t3-oc.example.com/mcp",
          mcpRegisterStatus: 500,
        });
        assert.strictEqual(fallbackRun.terminal?.status, "completed");
      }),
  );
});

const OPENCODE_CLOUD_CONTRACT_OPEN_OPTIONS = {
  runtimeMode: "full-access" as const,
  runtimePolicy: {
    runtimeMode: "full-access" as const,
    cloudExecution: { environmentId: "https://opencode.example.com:4096" },
  },
};

function makeOpenCodeCloudContractFixture(handler: Parameters<typeof HttpClient.make>[0]) {
  return makeOpenCodeCloudAdapterV2({
    instanceId: ProviderInstanceId.make("opencode-cloud-contract"),
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, HttpClient.make(handler)),
    Effect.map((adapter) => ({
      adapter,
      openOptions: OPENCODE_CLOUD_CONTRACT_OPEN_OPTIONS,
    })),
  );
}

const makeOpenCodeCloudSuccessHttp: Parameters<typeof HttpClient.make>[0] = (request) => {
  if (request.url.endsWith("/session") && request.method === "POST") {
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ id: "sess_oc_c1" })));
  }
  if (request.url.endsWith("/session/sess_oc_c1/message") && request.method === "POST") {
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({ parts: [{ type: "text", text: "OpenCode Cloud reply." }] }),
      ),
    );
  }
  return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
};

AdapterContract.suite("OpenCodeCloudAdapterV2", {
  driver: ProviderDriverKind.make("opencode"),
  defaultModel: "anthropic/claude-sonnet-4",
  idle: () => makeOpenCodeCloudContractFixture(makeOpenCodeCloudSuccessHttp),
  basicTurn: () => makeOpenCodeCloudContractFixture(makeOpenCodeCloudSuccessHttp),
  multiTurn: () => makeOpenCodeCloudContractFixture(makeOpenCodeCloudSuccessHttp),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fixture = yield* makeOpenCodeCloudContractFixture((request) => {
        if (request.url.endsWith("/session") && request.method === "POST") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ id: "sess_oc_int" })),
          );
        }
        if (request.url.endsWith("/session/sess_oc_int/message") && request.method === "POST") {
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
    makeOpenCodeCloudContractFixture((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ error: { message: "OpenCode remote failure" } }, { status: 500 }),
        ),
      ),
    ),
  usageLimitFailure: () =>
    makeOpenCodeCloudContractFixture((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ error: { message: "Rate limit exceeded (429)" } }, { status: 429 }),
        ),
      ),
    ),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const crashGate = yield* Deferred.make<never, HttpClientError.HttpClientError>();
      const fixture = yield* makeOpenCodeCloudContractFixture((request) => {
        if (request.url.endsWith("/session") && request.method === "POST") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ id: "sess_oc_crash" })),
          );
        }
        if (request.url.endsWith("/session/sess_oc_crash/message") && request.method === "POST") {
          return Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(crashGate)),
          );
        }
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
      });
      return {
        ...fixture,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: Deferred.fail(
          crashGate,
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request: HttpClientRequest.post(
                "https://opencode.example.com:4096/session/sess_oc_crash/message",
              ),
              cause: new Error("raw-secret-transport-error"),
            }),
          }),
        ).pipe(Effect.asVoid),
        verify: (harness) =>
          Effect.sync(() => {
            const terminal = harness.events().find((ev) => ev.type === "turn.terminal");
            assert.isDefined(terminal);
            if (terminal?.type === "turn.terminal" && terminal.status === "failed") {
              assert.isFalse(terminal.failure.message.includes("raw-secret-transport-error"));
            }
          }),
      };
    }),
  hungOpen: {
    unsupported: "Cloud adapters open sessions locally without a startup network handshake",
  },
});

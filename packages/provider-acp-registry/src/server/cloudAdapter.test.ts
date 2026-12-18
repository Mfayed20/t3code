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
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { AcpRegistrySettings } from "../settings.ts";
import { makeAcpRegistryCloudAdapterV2 } from "./cloudAdapter.ts";
import { buildCheckedAcpRegistrySnapshot } from "./driver.ts";

const INSTANCE_ID = ProviderInstanceId.make("acp_cloud_test");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function makeTurnInput(input: {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly prompt: string;
  readonly model: string;
  readonly ordinal: number;
  readonly cloudExecution?: ThreadCloudExecution;
  readonly options?: ModelSelection["options"];
  readonly branch?: string | null;
}): ProviderAdapter.ProviderAdapterTurnInput {
  const now = DateTime.makeUnsafe(0);
  const threadId = input.providerThread.appThreadId ?? ThreadId.make("thread:acp-cloud");
  const modelSelection: ModelSelection = {
    instanceId: INSTANCE_ID,
    model: input.model,
    ...(input.options === undefined ? {} : { options: input.options }),
  };
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:acp"),
    title: "ACP Cloud Test",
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
    runId: RunId.make(`run:acp:${input.ordinal}`),
    runOrdinal: input.ordinal,
    providerTurnOrdinal: input.ordinal,
    attemptId: RunAttemptId.make(`attempt:acp:${input.ordinal}`),
    rootNodeId: NodeId.make(`node:acp:${input.ordinal}`),
    providerThread: input.providerThread,
    message: {
      messageId: MessageId.make(`msg:acp:${input.ordinal}`),
      text: input.prompt,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy: {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/tmp/acp-cloud-test",
      ...(input.cloudExecution === undefined ? {} : { cloudExecution: input.cloudExecution }),
    },
  };
}

function makeUnusedSpawner(): ChildProcessSpawner.ChildProcessSpawner["Service"] {
  return ChildProcessSpawner.make(() => Effect.die("SSH spawner must not run for HTTP ACP"));
}

function parseRpcPayload(body: HttpClientRequestBody): Record<string, unknown> {
  if (body._tag !== "Uint8Array") return {};
  const decoded = decodeJsonUnknown(new TextDecoder().decode(body.body));
  if (Option.isNone(decoded) || typeof decoded.value !== "object" || decoded.value === null) {
    return {};
  }
  return decoded.value as Record<string, unknown>;
}

function parseRpcMethod(body: HttpClientRequestBody): string {
  const method = parseRpcPayload(body)["method"];
  return typeof method === "string" ? method : "";
}

type HttpClientRequestBody = Parameters<Parameters<typeof HttpClient.make>[0]>[0]["body"];

describe("AcpRegistryCloudAdapterV2", () => {
  it("stamps cloudCapabilities onto ACP Registry snapshots", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      instanceId: INSTANCE_ID,
      displayName: "Remote ACP",
      accentColor: undefined,
      continuationKey: "acpRegistry:instance:acp_cloud_test",
      settings: decodeSettings({ agentId: "devin" }),
      checkedAt: "2026-12-18T11:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "devin",
        version: "1.0.0",
        distribution: "npx",
      },
    });
    assert.deepStrictEqual(snapshot.cloudCapabilities, {
      supported: true,
      executionMode: "remote_server",
      environmentIdKind: "remote_url",
      supportsDefaultEnvironment: false,
      supportsAccountEnvironmentSync: false,
      supportsCreateEnvironment: false,
      supportsRepoMatching: false,
      supportsLiveSessionUrl: false,
      supportsCancel: true,
      supportsCreateConfig: false,
    });
  });

  it.effect(
    "speaks Streamable HTTP ACP JSON-RPC + SSE with Acp-Connection-Id, persists metadata & usage, forwards model options, and reuses session via session/load",
    () => {
      const seenCalls: Array<{
        readonly method: string;
        readonly params: unknown;
        readonly connectionId: string | undefined;
        readonly url: string;
        readonly auth: string | undefined;
      }> = [];

      const ssePromptResponse = [
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_sess_1",
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Planning edit" },
            },
          },
        })}\n\n`,
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_sess_1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "acp_tc_1",
              title: "run_tests",
              status: "completed",
              rawInput: { cmd: "vitest" },
              rawOutput: "passed",
            },
          },
        })}\n\n`,
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_sess_1",
            update: {
              sessionUpdate: "usage_update",
              inputTokens: 120,
              outputTokens: 60,
              maxTokens: 128_000,
            },
          },
        })}\n\n`,
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_sess_1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Streamed ACP reply." },
            },
          },
        })}\n\n`,
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          result: {
            stopReason: "end_turn",
            prUrl: "https://bot:pr_secret@github.com/acme/repo/pull/7",
          },
        })}\n\n`,
      ].join("");

      let promptCount = 0;
      const http = HttpClient.make((request) => {
        const payload = parseRpcPayload(request.body);
        const rpcMethod = typeof payload["method"] === "string" ? payload["method"] : "";
        seenCalls.push({
          method: rpcMethod,
          params: payload["params"],
          connectionId: request.headers["acp-connection-id"],
          url: request.url,
          auth: request.headers.authorization,
        });

        if (rpcMethod === "initialize") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  result: { protocolVersion: 1, agentCapabilities: {} },
                }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "Acp-Connection-Id": "conn_acp_42",
                  },
                },
              ),
            ),
          );
        }
        if (rpcMethod === "session/new") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                jsonrpc: "2.0",
                id: 2,
                result: {
                  sessionId: "acp_sess_1",
                  sessionUrl: "https://user:sess_secret@agent.example/sessions/acp_sess_1",
                },
              }),
            ),
          );
        }
        if (rpcMethod === "session/load") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ jsonrpc: "2.0", id: 2, result: { sessionId: "acp_sess_1" } }),
            ),
          );
        }
        if (rpcMethod === "session/set_config_option") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ jsonrpc: "2.0", result: {} })),
          );
        }
        if (rpcMethod === "session/prompt") {
          promptCount += 1;
          if (promptCount === 1) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(ssePromptResponse, {
                  status: 200,
                  headers: { "content-type": "text/event-stream" },
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                jsonrpc: "2.0",
                id: 3,
                result: { text: "JSON followup ACP reply." },
              }),
            ),
          );
        }
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
      });

      return Effect.gen(function* () {
        const adapter = yield* makeAcpRegistryCloudAdapterV2({
          instanceId: INSTANCE_ID,
          displayName: "Remote ACP",
          settings: decodeSettings({ agentId: "devin" }),
          environment: {},
        });

        const events = yield* Effect.scoped(
          Effect.gen(function* () {
            const endpoint = "https://user:acp_secret@agent.example/acp";
            const runtime = yield* adapter.openSession({
              threadId: ThreadId.make("thread:acp-http"),
              providerSessionId: ProviderSessionId.make("session:acp-http"),
              modelSelection: { instanceId: INSTANCE_ID, model: "default" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/acp-cloud-test",
                cloudExecution: { environmentId: endpoint },
              },
            });
            const pThread = yield* runtime.ensureThread({
              threadId: ThreadId.make("thread:acp-http"),
              modelSelection: { instanceId: INSTANCE_ID, model: "default" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/acp-cloud-test",
                cloudExecution: { environmentId: endpoint },
              },
            });
            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: pThread,
                prompt: "Run tests",
                model: "default",
                ordinal: 1,
                cloudExecution: { environmentId: endpoint },
                branch: "feat/acp-http",
              }),
            );
            const firstTurn = yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
            const boundThread = [...firstTurn]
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
            assert.strictEqual(boundThread?.nativeThreadRef?.nativeId, "acp_sess_1");
            assert.strictEqual(
              boundThread?.nativeMetadata?.cloudSessionUrl,
              "https://agent.example/sessions/acp_sess_1",
            );
            assert.strictEqual(boundThread?.nativeMetadata?.cloudBranch, "feat/acp-http");
            assert.strictEqual(
              boundThread?.nativeMetadata?.cloudPrUrl,
              "https://github.com/acme/repo/pull/7",
            );
            assert.strictEqual(boundThread?.contextUsage?.usedTokens, 180);
            assert.strictEqual(boundThread?.contextUsage?.maxTokens, 128_000);

            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: boundThread!,
                prompt: "Summarize",
                model: "claude-sonnet-4",
                ordinal: 2,
                cloudExecution: { environmentId: endpoint },
                options: [{ id: "thought_level", value: "high" }],
              }),
            );
            const secondTurn = yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
            return [...firstTurn, ...secondTurn];
          }),
        );

        assert.deepStrictEqual(
          seenCalls.map((call) => call.method),
          [
            "initialize",
            "session/new",
            "session/prompt",
            "initialize",
            "session/load",
            "session/set_config_option",
            "session/set_config_option",
            "session/prompt",
          ],
        );
        assert.deepStrictEqual(seenCalls[5]!.params, {
          sessionId: "acp_sess_1",
          configId: "model",
          value: "claude-sonnet-4",
        });
        assert.deepStrictEqual(seenCalls[6]!.params, {
          sessionId: "acp_sess_1",
          configId: "thought_level",
          value: "high",
        });
        assert.strictEqual(seenCalls[1]!.connectionId, "conn_acp_42");
        assert.strictEqual(seenCalls[2]!.connectionId, "conn_acp_42");
        assert.strictEqual(seenCalls[4]!.connectionId, "conn_acp_42");
        assert.strictEqual(seenCalls[7]!.connectionId, "conn_acp_42");
        assert.strictEqual(seenCalls[0]!.url, "https://agent.example/acp");
        assert.strictEqual(
          seenCalls[0]!.auth,
          `Basic ${Buffer.from("user:acp_secret", "utf8").toString("base64")}`,
        );

        const completedMessages = events.filter(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated" && !ev.message.streaming,
        );
        assert.strictEqual(completedMessages.length, 2);
        assert.strictEqual(completedMessages[0]!.message.text, "Streamed ACP reply.");
        assert.strictEqual(completedMessages[1]!.message.text, "JSON followup ACP reply.");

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
        const usageTurn = events.find(
          (
            ev,
          ): ev is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { type: "provider_turn.updated" }
          > => ev.type === "provider_turn.updated" && ev.providerTurn.tokenUsage !== undefined,
        );
        assert.strictEqual(usageTurn?.providerTurn.tokenUsage?.usedTokens, 180);
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeUnusedSpawner()),
      );
    },
  );

  it.effect("sends session/cancel with Acp-Connection-Id on interruptTurn", () => {
    const promptStarted = Deferred.makeUnsafe<void>();
    const cancelHeaders: Array<string | undefined> = [];
    const http = HttpClient.make((request) => {
      const rpcMethod = parseRpcMethod(request.body);
      if (rpcMethod === "initialize") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
              {
                status: 200,
                headers: {
                  "content-type": "application/json",
                  "Acp-Connection-Id": "conn_cancel_7",
                },
              },
            ),
          ),
        );
      }
      if (rpcMethod === "session/new") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ jsonrpc: "2.0", id: 2, result: { sessionId: "acp_cancel_sess" } }),
          ),
        );
      }
      if (rpcMethod === "session/cancel") {
        cancelHeaders.push(request.headers["acp-connection-id"]);
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ ok: true })));
      }
      if (rpcMethod === "session/prompt") {
        Deferred.doneUnsafe(promptStarted, Exit.void);
        return Effect.never;
      }
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
    });

    return Effect.gen(function* () {
      const adapter = yield* makeAcpRegistryCloudAdapterV2({
        instanceId: INSTANCE_ID,
        displayName: "Remote ACP",
        settings: decodeSettings({ agentId: "devin" }),
        environment: {},
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const endpoint = "https://agent.example/acp";
          const runtime = yield* adapter.openSession({
            threadId: ThreadId.make("thread:acp-cancel"),
            providerSessionId: ProviderSessionId.make("session:acp-cancel"),
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/acp-cloud-test",
              cloudExecution: { environmentId: endpoint },
            },
          });
          const pThread = yield* runtime.ensureThread({
            threadId: ThreadId.make("thread:acp-cancel"),
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/acp-cloud-test",
              cloudExecution: { environmentId: endpoint },
            },
          });
          yield* runtime.startTurn(
            makeTurnInput({
              providerThread: pThread,
              prompt: "Long task",
              model: "default",
              ordinal: 1,
              cloudExecution: { environmentId: endpoint },
            }),
          );
          yield* Deferred.await(promptStarted);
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

      assert.deepStrictEqual(cancelHeaders, ["conn_cancel_7"]);
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeUnusedSpawner()),
    );
  });

  it.effect(
    "streams SSH JSON-RPC lines, reports truthful SSH capabilities, cancels remote PID on interrupt, and quotes POSIX args",
    () => {
      const calls: Array<{ readonly cmd: string; readonly args: ReadonlyArray<string> }> = [];
      let mode: "stream" | "hang" = "stream";
      const hangStarted = Deferred.makeUnsafe<void>();

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args =
            command._tag === "StandardCommand"
              ? command.args.map((a) =>
                  typeof a === "string"
                    ? a
                    : Redacted.isRedacted(a)
                      ? String(Redacted.value(a))
                      : String(a),
                )
              : [];
          const cmd = command._tag === "StandardCommand" ? command.command : "";
          calls.push({ cmd, args });

          const isCancelCmd = (args.at(-1) ?? "").includes("kill -KILL");
          if (mode === "hang" && !isCancelCmd) {
            Deferred.doneUnsafe(hangStarted, Exit.void);
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(calls.length),
              exitCode: Effect.never,
              exitStatus: Effect.never,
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

          const stdout = isCancelCmd
            ? ""
            : [
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "ssh_acp_sess_9",
                    update: {
                      sessionUpdate: "agent_thought_chunk",
                      content: { type: "text", text: "Checking remote tree" },
                    },
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "ssh_acp_sess_9",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "SSH ACP " },
                    },
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "ssh_acp_sess_9",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "response" },
                    },
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "ssh_acp_sess_9",
                    update: {
                      sessionUpdate: "usage_update",
                      inputTokens: 40,
                      outputTokens: 20,
                      maxTokens: 64_000,
                    },
                  },
                }),
              ].join("\n") + "\n";
          const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(calls.length),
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
        const adapter = yield* makeAcpRegistryCloudAdapterV2({
          instanceId: INSTANCE_ID,
          displayName: "Devin",
          settings: decodeSettings({
            source: "local",
            commandPath: "/usr/local/bin/devin-acp",
            commandArgs: ["--non-interactive"],
          }),
          environment: { PATH: "/usr/bin" },
        });

        const sshTarget = "ssh://deploy@build.example.com:2222/srv/t3code";
        const sshCaps = yield* adapter.getCapabilities({
          cloudExecution: { environmentId: sshTarget },
        });
        assert.isTrue(sshCaps.streaming.streamsAssistantText);
        assert.isTrue(sshCaps.streaming.streamsReasoning);
        assert.isFalse(sshCaps.streaming.streamsToolOutput);

        const httpCaps = yield* adapter.getCapabilities({
          cloudExecution: { environmentId: "https://agent.example/acp" },
        });
        assert.isTrue(httpCaps.streaming.streamsToolOutput);

        const events = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* adapter.openSession({
              threadId: ThreadId.make("thread:acp-ssh"),
              providerSessionId: ProviderSessionId.make("session:acp-ssh"),
              modelSelection: { instanceId: INSTANCE_ID, model: "claude-sonnet-4" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/acp-cloud-test",
                cloudExecution: { environmentId: sshTarget },
              },
            });
            const pThread = yield* runtime.ensureThread({
              threadId: ThreadId.make("thread:acp-ssh"),
              modelSelection: { instanceId: INSTANCE_ID, model: "claude-sonnet-4" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/acp-cloud-test",
                cloudExecution: { environmentId: sshTarget },
              },
            });
            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: pThread,
                prompt: "Check O'Reilly docs",
                model: "claude-sonnet-4",
                ordinal: 1,
                cloudExecution: { environmentId: sshTarget },
              }),
            );
            return yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
          }),
        );

        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0]!.cmd, "ssh");
        assert.isTrue(calls[0]!.args.includes("BatchMode=yes"));
        assert.isTrue(calls[0]!.args.includes("-p"));
        assert.isTrue(calls[0]!.args.includes("2222"));
        assert.isTrue(calls[0]!.args.includes("--"));
        assert.isTrue(calls[0]!.args.includes("deploy@build.example.com"));
        const remoteCmd = calls[0]!.args.at(-1) ?? "";
        assert.isTrue(remoteCmd.includes("/srv/t3code"));
        assert.isTrue(remoteCmd.includes("/usr/local/bin/devin-acp"));
        assert.isTrue(remoteCmd.includes("--non-interactive"));
        assert.isTrue(remoteCmd.includes("O") && remoteCmd.includes("Reilly docs"));

        const streamingDeltas = events.filter(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated" && ev.message.streaming,
        );
        assert.isAtLeast(streamingDeltas.length, 2);

        const boundThread = [...events]
          .toReversed()
          .find(
            (
              ev,
            ): ev is Extract<
              ProviderAdapter.ProviderAdapterEvent,
              { type: "provider_thread.updated" }
            > =>
              ev.type === "provider_thread.updated" && ev.providerThread.nativeThreadRef !== null,
          );
        assert.strictEqual(boundThread?.providerThread.nativeThreadRef?.nativeId, "ssh_acp_sess_9");
        assert.strictEqual(boundThread?.providerThread.contextUsage?.usedTokens, 60);

        const completed = events.find(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated" && !ev.message.streaming,
        );
        assert.strictEqual(completed?.message.text, "SSH ACP response");

        // Verify SSH interrupt runs remote PID cancel over SSH.
        mode = "hang";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* adapter.openSession({
              threadId: ThreadId.make("thread:acp-ssh-int"),
              providerSessionId: ProviderSessionId.make("session:acp-ssh-int"),
              modelSelection: { instanceId: INSTANCE_ID, model: "claude-sonnet-4" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/acp-cloud-test",
                cloudExecution: { environmentId: sshTarget },
              },
            });
            const pThread = yield* runtime.ensureThread({
              threadId: ThreadId.make("thread:acp-ssh-int"),
              modelSelection: { instanceId: INSTANCE_ID, model: "claude-sonnet-4" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/acp-cloud-test",
                cloudExecution: { environmentId: sshTarget },
              },
            });
            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: pThread,
                prompt: "Run long job",
                model: "claude-sonnet-4",
                ordinal: 1,
                cloudExecution: { environmentId: sshTarget },
              }),
            );
            yield* Deferred.await(hangStarted);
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
              assert.fail("Expected provider_turn.updated before SSH interruptTurn");
            }
            yield* runtime.interruptTurn({
              providerThread: pThread,
              providerTurnId: turnUpdate.value.providerTurn.id,
            });
          }),
        );
        assert.isTrue(calls.some((call) => (call.args.at(-1) ?? "").includes("kill -KILL")));
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    },
  );

  it.effect(
    "injects HTTP mcpServers on session/new and session/load only when agentCapabilities.mcpCapabilities.http is true, supports tailnetEndpoint, and keeps SSH supportsMcpTools false",
    () =>
      Effect.gen(function* () {
        const secretToken = "acp-http-mcp-secret-999";
        const threadId = ThreadId.make("thread:acp-http-mcp");

        const runAcpMcpTurn = (options: {
          readonly httpMcpCapable: boolean;
          readonly remoteEndpoint?: string;
          readonly tailnetEndpoint?: string;
          readonly existingNativeSessionId?: string;
          readonly failPromptWithSecret?: boolean;
        }) =>
          Effect.gen(function* () {
            const payloads: Array<Record<string, unknown>> = [];
            const httpLayer = Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                const payload = parseRpcPayload(request.body);
                payloads.push(payload);
                const method = payload["method"];
                if (method === "initialize") {
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      Response.json({
                        jsonrpc: "2.0",
                        id: payload["id"],
                        result: {
                          protocolVersion: 1,
                          agentCapabilities: {
                            mcpCapabilities: { http: options.httpMcpCapable },
                          },
                        },
                      }),
                    ),
                  );
                }
                if (method === "session/new" || method === "session/load") {
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      Response.json({
                        jsonrpc: "2.0",
                        id: payload["id"],
                        result: { sessionId: options.existingNativeSessionId ?? "acp_mcp_sess_1" },
                      }),
                    ),
                  );
                }
                if (method === "session/prompt") {
                  if (options.failPromptWithSecret) {
                    return Effect.succeed(
                      HttpClientResponse.fromWeb(
                        request,
                        Response.json({
                          jsonrpc: "2.0",
                          id: payload["id"],
                          error: { message: `Agent rejected token ${secretToken}` },
                        }),
                      ),
                    );
                  }
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      Response.json({
                        jsonrpc: "2.0",
                        id: payload["id"],
                        result: { text: "ACP MCP done." },
                      }),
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
                  providerSessionId: "mcp-cred-acp",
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
                const adapter = yield* makeAcpRegistryCloudAdapterV2({
                  instanceId: INSTANCE_ID,
                  displayName: "Remote ACP",
                  settings: decodeSettings({ agentId: "devin" }),
                  environment: {},
                });
                const httpCaps = yield* adapter.getCapabilities({
                  cloudExecution: { environmentId: "https://acp.example.com/rpc" },
                });
                assert.isTrue(httpCaps.tools.supportsMcpTools);
                const sshCaps = yield* adapter.getCapabilities({
                  cloudExecution: { environmentId: "ssh://dev@vm.example/repo" },
                });
                assert.isFalse(sshCaps.tools.supportsMcpTools);

                const cloudExecution = { environmentId: "https://acp.example.com/rpc" };
                const runtime = yield* adapter.openSession({
                  threadId,
                  providerSessionId: ProviderSessionId.make("session:acp-mcp"),
                  modelSelection: { instanceId: INSTANCE_ID, model: "default" },
                  runtimePolicy: {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd: "/tmp/acp-mcp",
                    cloudExecution,
                  },
                });
                const baseThread = yield* runtime.ensureThread({
                  threadId,
                  modelSelection: { instanceId: INSTANCE_ID, model: "default" },
                  runtimePolicy: {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd: "/tmp/acp-mcp",
                    cloudExecution,
                  },
                });
                const providerThread: OrchestrationV2ProviderThread =
                  options.existingNativeSessionId === undefined
                    ? baseThread
                    : {
                        ...baseThread,
                        nativeThreadRef: {
                          driver: ProviderDriverKind.make("acpRegistry"),
                          nativeId: options.existingNativeSessionId,
                          strength: "strong",
                        },
                      };
                yield* runtime.startTurn(
                  makeTurnInput({
                    providerThread,
                    prompt: "Inspect T3 threads",
                    model: "default",
                    ordinal: options.existingNativeSessionId === undefined ? 1 : 2,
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
                return { payloads, terminal };
              }),
            ).pipe(
              Effect.provide(
                Layer.mergeAll(
                  httpLayer,
                  McpProviderSessions.layer,
                  Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, makeUnusedSpawner()),
                ),
              ),
            );
          });

        // 1) mcpCapabilities.http === true -> injects HTTP mcpServers into session/new.
        const newRun = yield* runAcpMcpTurn({
          httpMcpCapable: true,
          remoteEndpoint: "https://t3-acp.example.com/mcp",
        });
        assert.strictEqual(newRun.terminal?.status, "completed");
        const sessionNew = newRun.payloads.find((p) => p["method"] === "session/new");
        assert.deepStrictEqual(
          (sessionNew?.["params"] as Record<string, unknown>)?.["mcpServers"],
          [
            {
              type: "http",
              name: "t3-code",
              url: "https://t3-acp.example.com/mcp",
              headers: [{ name: "Authorization", value: `Bearer ${secretToken}` }],
            },
          ],
        );

        // 2) mcpCapabilities.http === true + tailnetEndpoint fallback on session/load.
        const loadRun = yield* runAcpMcpTurn({
          httpMcpCapable: true,
          tailnetEndpoint: "https://acp-host.tailnet.ts.net/mcp",
          existingNativeSessionId: "acp_mcp_sess_1",
        });
        assert.strictEqual(loadRun.terminal?.status, "completed");
        const sessionLoad = loadRun.payloads.find((p) => p["method"] === "session/load");
        assert.deepStrictEqual(
          (sessionLoad?.["params"] as Record<string, unknown>)?.["mcpServers"],
          [
            {
              type: "http",
              name: "t3-code",
              url: "https://acp-host.tailnet.ts.net/mcp",
              headers: [{ name: "Authorization", value: `Bearer ${secretToken}` }],
            },
          ],
        );

        // 3) mcpCapabilities.http === false -> omits mcpServers strictly ([]).
        const unsupportedRun = yield* runAcpMcpTurn({
          httpMcpCapable: false,
          remoteEndpoint: "https://t3-acp.example.com/mcp",
        });
        assert.strictEqual(unsupportedRun.terminal?.status, "completed");
        const unsupportedNew = unsupportedRun.payloads.find((p) => p["method"] === "session/new");
        assert.deepStrictEqual(
          (unsupportedNew?.["params"] as Record<string, unknown>)?.["mcpServers"],
          [],
        );

        // 4) Scrubs bearer token from RPC error messages.
        const errRun = yield* runAcpMcpTurn({
          httpMcpCapable: true,
          remoteEndpoint: "https://t3-acp.example.com/mcp",
          failPromptWithSecret: true,
        });
        assert.strictEqual(errRun.terminal?.status, "failed");
        if (errRun.terminal?.status === "failed") {
          assert.isFalse(errRun.terminal.failure.message.includes(secretToken));
          assert.include(errRun.terminal.failure.message, "[REDACTED]");
        }
      }),
  );
});

const ACP_CLOUD_CONTRACT_OPEN_OPTIONS = {
  runtimeMode: "full-access" as const,
  runtimePolicy: {
    runtimeMode: "full-access" as const,
    cloudExecution: { environmentId: "https://agent.example/acp" },
  },
};

function makeAcpCloudContractFixture(handler: Parameters<typeof HttpClient.make>[0]) {
  return makeAcpRegistryCloudAdapterV2({
    instanceId: ProviderInstanceId.make("acp-cloud-contract"),
    displayName: "Remote ACP",
    settings: decodeSettings({ agentId: "devin" }),
    environment: {},
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, HttpClient.make(handler)),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeUnusedSpawner()),
    Effect.map((adapter) => ({
      adapter,
      openOptions: ACP_CLOUD_CONTRACT_OPEN_OPTIONS,
    })),
  );
}

const makeAcpCloudSuccessHttp: Parameters<typeof HttpClient.make>[0] = (request) => {
  const rpcMethod = parseRpcMethod(request.body);
  if (rpcMethod === "initialize") {
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
      ),
    );
  }
  if (rpcMethod === "session/new" || rpcMethod === "session/load") {
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({ jsonrpc: "2.0", id: 2, result: { sessionId: "acp_c1" } }),
      ),
    );
  }
  if (rpcMethod === "session/prompt") {
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({ jsonrpc: "2.0", id: 3, result: { text: "ACP Cloud reply." } }),
      ),
    );
  }
  return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
};

AdapterContract.suite("AcpRegistryCloudAdapterV2", {
  driver: ProviderDriverKind.make("acpRegistry"),
  defaultModel: "default",
  idle: () => makeAcpCloudContractFixture(makeAcpCloudSuccessHttp),
  basicTurn: () => makeAcpCloudContractFixture(makeAcpCloudSuccessHttp),
  multiTurn: () => makeAcpCloudContractFixture(makeAcpCloudSuccessHttp),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fixture = yield* makeAcpCloudContractFixture((request) => {
        const rpcMethod = parseRpcMethod(request.body);
        if (rpcMethod === "initialize") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
            ),
          );
        }
        if (rpcMethod === "session/new") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ jsonrpc: "2.0", id: 2, result: { sessionId: "acp_int" } }),
            ),
          );
        }
        if (rpcMethod === "session/prompt") {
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
    makeAcpCloudContractFixture((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ jsonrpc: "2.0", error: { message: "ACP server failure" } }),
        ),
      ),
    ),
  usageLimitFailure: () =>
    makeAcpCloudContractFixture((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ jsonrpc: "2.0", error: { message: "Rate limit exceeded (429)" } }),
        ),
      ),
    ),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const crashGate = yield* Deferred.make<never, HttpClientError.HttpClientError>();
      const fixture = yield* makeAcpCloudContractFixture((request) => {
        const rpcMethod = parseRpcMethod(request.body);
        if (rpcMethod === "initialize") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
            ),
          );
        }
        if (rpcMethod === "session/new") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ jsonrpc: "2.0", id: 2, result: { sessionId: "acp_crash" } }),
            ),
          );
        }
        if (rpcMethod === "session/prompt") {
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
              request: HttpClientRequest.post("https://agent.example/acp"),
              cause: new Error("raw-secret-acp-cause"),
            }),
          }),
        ).pipe(Effect.asVoid),
        verify: (harness) =>
          Effect.sync(() => {
            const terminal = harness.events().find((ev) => ev.type === "turn.terminal");
            assert.isDefined(terminal);
            if (terminal?.type === "turn.terminal" && terminal.status === "failed") {
              assert.isFalse(terminal.failure.message.includes("raw-secret-acp-cause"));
            }
          }),
      };
    }),
  hungOpen: {
    unsupported: "Cloud adapters open sessions locally without a startup network handshake",
  },
});

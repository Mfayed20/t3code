import { assert, describe, it } from "@effect/vitest";
import {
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
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { makeProviderFailure } from "../failure.ts";
import { makeCloudRoutingAdapterV2 } from "./routing.ts";
import { makeCloudCapabilities, makeCloudSessionAdapterV2 } from "./session.ts";

describe("cloud session adapter foundation", () => {
  it.effect(
    "manages metadata redaction, open-item settlement on interrupt, usage, snapshots, and mode guards",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex_cloud_test");
          const localCaps = makeCloudCapabilities({
            threads: { canForkThread: true },
            checkpointing: { appCanCheckpointFilesystem: true },
          });
          const cloudCaps = makeCloudCapabilities({
            threads: { canReadThreadSnapshot: true },
          });
          assert.isTrue(cloudCaps.turns.supportsQueuedMessages);

          const interruptedRef = yield* Ref.make(false);
          const startedDeferred = yield* Deferred.make<void>();
          const finishDeferred = yield* Deferred.make<void>();

          const cloudAdapter = yield* makeCloudSessionAdapterV2({
            instanceId,
            driver,
            capabilities: cloudCaps,
            planSelectionTransition: ({ current, target }) =>
              current.model !== target.model
                ? { type: "create_with_handoff" }
                : { type: "apply_on_next_turn" },
            classifyError: (err) =>
              makeProviderFailure({
                class: "provider_error",
                message: String(err),
                retryable: false,
              }),
            onInterrupt: () => Ref.set(interruptedRef, true),
            readThreadSnapshot: (snapshotInput) =>
              Effect.succeed({
                providerThread: snapshotInput.providerThread,
                messages: [],
                runtimeRequests: [],
              }),
            runTurn: (ctx) =>
              Effect.gen(function* () {
                assert.strictEqual(ctx.cloudBranch, "feat/branch-a");
                yield* ctx.bindNativeThreadId("task_123", {
                  url: "https://tok:secret@chatgpt.com/codex/tasks/task_123",
                  branch: "feat/branch-b",
                  prUrl: "https://github.com/pingdotgg/t3code/pull/42",
                });
                yield* ctx.emitReasoning({ nativeItemId: "r1", text: "Thinking", streaming: true });
                yield* ctx.emitAssistantMessage({
                  nativeItemId: "m1",
                  text: "Working",
                  streaming: true,
                });
                yield* ctx.emitTurnItem({
                  nativeItemId: "cmd1",
                  nodeKind: "tool_call",
                  item: (base) => ({
                    ...base,
                    type: "command_execution",
                    status: "running",
                    title: "Run tests",
                    completedAt: null,
                    input: "pnpm test",
                  }),
                });
                yield* ctx.updateTokenUsage({
                  usedTokens: 150,
                  maxTokens: 1000,
                  inputTokens: 100,
                  outputTokens: 50,
                  updatedAt: DateTime.formatIso(yield* DateTime.now),
                });
                yield* ctx.updateContextUsage({ usedTokens: 150, maxTokens: 1000 });
                yield* Deferred.succeed(startedDeferred, undefined);
                yield* Deferred.await(finishDeferred);
              }),
          });

          const localAdapter = yield* makeCloudSessionAdapterV2({
            instanceId,
            driver,
            capabilities: localCaps,
            classifyError: (err) =>
              makeProviderFailure({
                class: "provider_error",
                message: String(err),
                retryable: false,
              }),
            runTurn: () => Effect.void,
          });

          const routed = makeCloudRoutingAdapterV2({ local: localAdapter, cloud: cloudAdapter });
          assert.isTrue((yield* routed.getCapabilities()).threads.canForkThread);
          assert.isTrue(
            (yield* routed.getCapabilities({ cloudExecution: {} })).threads.canReadThreadSnapshot,
          );

          const modelSelection = { instanceId, model: "gpt-5" };
          assert.strictEqual(
            (yield* routed.planSelectionTransition({
              current: modelSelection,
              target: { instanceId, model: "gpt-5.4" },
              sessionCapabilities: cloudCaps,
              cloudExecution: {},
            })).type,
            "create_with_handoff",
          );

          const threadId = ThreadId.make("thread_cloud_1");
          const runtimePolicy = {
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            cwd: "/repo",
            cloudExecution: { environmentId: "env_1", label: "Prod" },
          };
          const session = yield* routed.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("sess_cloud_1"),
            modelSelection,
            runtimePolicy,
          });

          const now = yield* DateTime.now;
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const appThread: OrchestrationV2AppThread = {
            id: threadId,
            createdBy: "user",
            creationSource: "web",
            projectId: ProjectId.make("project_1"),
            title: "Cloud test",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feat/branch-a",
            worktreePath: null,
            lineage: {
              rootThreadId: threadId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            activeProviderThreadId: ProviderThreadId.make(providerThread.id),
            cloudExecution: { environmentId: "env_1", label: "Prod" },
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: now,
            deletedAt: null,
          };

          const refusedModeExit = yield* Effect.exit(
            session.startTurn({
              threadId,
              appThread,
              providerThread,
              runId: RunId.make("run_0"),
              attemptId: RunAttemptId.make("att_0"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              rootNodeId: NodeId.make("node_root_0"),
              modelSelection,
              runtimePolicy: { ...runtimePolicy, runtimeMode: "approval-required" },
              message: {
                messageId: MessageId.make("msg_0"),
                text: "Blocked",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
            }),
          );
          assert.isTrue(Exit.isFailure(refusedModeExit));

          const collected: Array<ProviderAdapter.ProviderAdapterEvent> = [];
          const collector = yield* session.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runForEach((event) =>
              Effect.sync(() => {
                collected.push(event);
              }),
            ),
            Effect.forkChild,
          );

          yield* session.startTurn({
            threadId,
            appThread,
            providerThread,
            runId: RunId.make("run_1"),
            attemptId: RunAttemptId.make("att_1"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            rootNodeId: NodeId.make("node_root"),
            modelSelection,
            runtimePolicy,
            message: {
              messageId: MessageId.make("msg_1"),
              text: "Hello",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });

          yield* Deferred.await(startedDeferred);
          const turnUpdated = collected.find((e) => e.type === "provider_turn.updated");
          assert.isDefined(turnUpdated);
          yield* session.interruptTurn({
            providerThread,
            providerTurnId: turnUpdated.providerTurn.id,
          });
          yield* Fiber.join(collector);

          assert.isTrue(yield* Ref.get(interruptedRef));
          const threadUpdate = [...collected]
            .reverse()
            .find((e) => e.type === "provider_thread.updated");
          assert.strictEqual(
            threadUpdate?.providerThread.nativeMetadata?.cloudSessionUrl,
            "https://chatgpt.com/codex/tasks/task_123",
          );
          assert.strictEqual(
            threadUpdate?.providerThread.nativeMetadata?.cloudBranch,
            "feat/branch-b",
          );
          assert.strictEqual(
            threadUpdate?.providerThread.nativeMetadata?.cloudPrUrl,
            "https://github.com/pingdotgg/t3code/pull/42",
          );
          const terminal = collected.find((e) => e.type === "turn.terminal");
          assert.strictEqual(terminal?.status, "interrupted");

          const settledTool = [...collected]
            .reverse()
            .find(
              (
                e,
              ): e is Extract<
                ProviderAdapter.ProviderAdapterEvent,
                { readonly type: "turn_item.updated" }
              > => e.type === "turn_item.updated" && e.turnItem.type === "command_execution",
            );
          assert.strictEqual(settledTool?.turnItem.status, "interrupted");

          const snapshot = yield* session.readThreadSnapshot({ providerThread });
          assert.deepStrictEqual(snapshot.messages, []);
        }),
      ),
  );
});

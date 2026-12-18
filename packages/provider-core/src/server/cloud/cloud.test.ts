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
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeProviderFailure } from "../failure.ts";
import { CloudCliError, isCloudCliError } from "./cli.ts";
import { dedupeCloudEnvironments, resolveLocalGitRemoteInfo } from "./discovery.ts";
import { makeCloudRoutingAdapterV2 } from "./routing.ts";
import { makeCloudCapabilities, makeCloudSessionAdapterV2 } from "./session.ts";
import { streamSseFrames, type SseFrame } from "./sse.ts";

describe("cloud foundation modules", () => {
  it("builds safe redacted CloudCliError messages without raw stderr or detail fields", () => {
    const err = new CloudCliError({
      operation: "remote-ssh",
      provider: "pi",
      stage: "non_zero_exit",
      command: "ssh",
      exitCode: 255,
      summary: "Connection refused for https://user:secret@host.example:4096/",
    });
    assert.isTrue(isCloudCliError(err));
    assert.isFalse(err.message.includes("secret"));
    assert.isTrue(err.message.includes("pi (remote-ssh)"));
    assert.isTrue(err.message.includes("https://host.example:4096"));
  });

  it.effect(
    "streams SSE frames across split CRLF chunks, multi-line data, comments, and abort",
    () =>
      Effect.gen(function* () {
        const frames: Array<SseFrame> = [];
        const chunks = [
          ": keepalive comment\r\n",
          "event: delta\r",
          "\nid: 7\r\nretry: 1500\r\ndata: line 1\r\ndata:  indented\r\n\r\n",
          "data: trailing without newline",
        ];
        yield* streamSseFrames(Stream.encodeText(Stream.fromIterable(chunks)), (frame) =>
          Effect.sync(() => {
            frames.push(frame);
          }),
        );
        assert.deepStrictEqual(frames, [
          { event: "delta", id: "7", retry: 1500, data: "line 1\n indented" },
          { event: "message", data: "trailing without newline" },
        ]);

        // Fiber interruption stops streaming without flushing partial frames.
        const seenRef = yield* Ref.make(0);
        const fiber = yield* streamSseFrames(
          Stream.concat(
            Stream.encodeText(Stream.make("data: first\n\n")),
            Stream.never as Stream.Stream<Uint8Array>,
          ),
          () => Ref.update(seenRef, (n) => n + 1),
        ).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        assert.strictEqual(yield* Ref.get(seenRef), 1);
      }),
  );

  it.effect("dedupes cloud environments and resolves redacted lowercase git remote info", () => {
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
        const stdout = args.includes("get-url")
          ? "https://user:ghp_secret@github.com/PingDotGG/T3Code.git\n"
          : "feat/cloud-sessions\n";
        const exitCodeEffect = Effect.succeed(ChildProcessSpawner.ExitCode(0));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(401),
          exitCode: exitCodeEffect,
          exitStatus: exitCodeEffect.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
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
      const info = yield* resolveLocalGitRemoteInfo("/repo");
      assert.deepStrictEqual(info, {
        repoSlug: "pingdotgg/t3code",
        remoteUrl: "https://github.com/PingDotGG/T3Code.git",
        branch: "feat/cloud-sessions",
      });

      const deduped = dedupeCloudEnvironments([
        { id: "env_1", name: "Repo", source: "account", repo: "pingdotgg/t3code" },
        {
          id: "env_1",
          name: "Repo Override",
          source: "settings",
          isDefault: true,
          url: "https://cloud.example/env_1",
        },
      ]);
      assert.deepStrictEqual(deduped, [
        {
          id: "env_1",
          name: "Repo Override",
          source: "settings",
          isDefault: true,
          repo: "pingdotgg/t3code",
          url: "https://cloud.example/env_1",
        },
      ]);
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });

  it.effect(
    "routes getCapabilities by cloudExecution and tracks metadata, contextUsage, and model options",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex_default");
        const projectId = ProjectId.make("proj:cloud");
        const threadId = ThreadId.make("thread:cloud");
        const sessionId = ProviderSessionId.make("provider-session:cloud");
        const runId = RunId.make("run:cloud");
        const rootNodeId = NodeId.make("node:root");
        const messageId = MessageId.make("msg:user");
        const now = DateTime.makeUnsafe(0);

        const localCaps = makeCloudCapabilities({
          threads: { canRollbackThread: true, canForkThread: true },
          checkpointing: { appCanCheckpointFilesystem: true },
        });
        const cloudCaps = makeCloudCapabilities();
        assert.strictEqual(cloudCaps.turns.supportsQueuedMessages, true);

        const localAdapter = yield* makeCloudSessionAdapterV2({
          instanceId,
          driver,
          capabilities: localCaps,
          classifyError: () =>
            makeProviderFailure({ class: "provider_error", message: "fail", retryable: false }),
          runTurn: () => Effect.void,
        });

        let observedCloudBranch: string | undefined;
        let observedInteractionMode: string | undefined;
        const cloudAdapter = yield* makeCloudSessionAdapterV2({
          instanceId,
          driver,
          capabilities: cloudCaps,
          classifyError: () =>
            makeProviderFailure({ class: "provider_error", message: "fail", retryable: false }),
          runTurn: Effect.fn("CloudTest.runTurn")(function* (ctx) {
            observedCloudBranch = ctx.cloudBranch;
            observedInteractionMode = ctx.interactionMode;
            yield* ctx.bindNativeThreadId("native-1", {
              url: "https://tok:secret@chatgpt.com/codex/tasks/native-1",
              branch: "codex/fix-cloud",
              prUrl: "javascript:alert(1)",
            });
            // Subsequent bind with valid PR URL keeps sanitized URL and updates PR URL.
            yield* ctx.bindNativeThreadId("native-1", {
              prUrl: "https://user:pw@github.com/pingdotgg/t3code/pull/42",
            });
            observedCloudBranch = ctx.cloudBranch;
            yield* ctx.updateContextUsage({ usedTokens: 1200, maxTokens: 128_000 });
            yield* ctx.emitAssistantMessage({
              nativeItemId: "item-1",
              text: "Done",
              streaming: false,
            });
          }),
        });

        const routed = makeCloudRoutingAdapterV2({ local: localAdapter, cloud: cloudAdapter });
        const resolvedLocal = yield* routed.getCapabilities();
        const resolvedCloud = yield* routed.getCapabilities({ cloudExecution: {} });
        assert.strictEqual(resolvedLocal.threads.canRollbackThread, true);
        assert.strictEqual(resolvedCloud.threads.canRollbackThread, false);
        assert.strictEqual(resolvedCloud.turns.supportsQueuedMessages, true);

        const events = yield* Effect.scoped(
          Effect.gen(function* () {
            const rt = yield* routed.openSession({
              threadId,
              providerSessionId: sessionId,
              modelSelection: {
                instanceId,
                model: "gpt-5",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "plan",
                cwd: "/tmp/local",
                cloudExecution: {},
              },
            });
            const providerThread = yield* rt.ensureThread({
              threadId,
              modelSelection: {
                instanceId,
                model: "gpt-5",
                options: [{ id: "reasoningEffort", value: "low" }],
              },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "plan",
                cwd: "/tmp/local",
                cloudExecution: {},
              },
            });
            const appThread: OrchestrationV2AppThread = {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId,
              title: "Cloud session test",
              providerInstanceId: instanceId,
              modelSelection: {
                instanceId,
                model: "gpt-5",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
              runtimeMode: "full-access",
              interactionMode: "plan",
              branch: "feat/initial",
              worktreePath: null,
              cloudExecution: {},
              activeProviderThreadId: ProviderThreadId.make(providerThread.id),
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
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

            yield* rt.startTurn({
              appThread,
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt:1"),
              rootNodeId,
              providerThread,
              message: {
                messageId,
                text: "Plan changes",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: {
                instanceId,
                model: "gpt-5",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "plan",
                cwd: "/tmp/local",
                cloudExecution: {},
              },
            });
            return yield* rt.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
          }),
        );

        assert.strictEqual(observedInteractionMode, "plan");
        assert.strictEqual(observedCloudBranch, "codex/fix-cloud");

        const latestThread = events
          .filter(
            (
              ev,
            ): ev is Extract<
              ProviderAdapter.ProviderAdapterEvent,
              { type: "provider_thread.updated" }
            > => ev.type === "provider_thread.updated",
          )
          .at(-1)?.providerThread;

        assert.strictEqual(
          latestThread?.nativeMetadata?.cloudSessionUrl,
          "https://chatgpt.com/codex/tasks/native-1",
        );
        assert.strictEqual(latestThread?.nativeMetadata?.cloudBranch, "codex/fix-cloud");
        assert.strictEqual(
          latestThread?.nativeMetadata?.cloudPrUrl,
          "https://github.com/pingdotgg/t3code/pull/42",
        );
        assert.deepStrictEqual(latestThread?.nativeMetadata?.modelSelection?.options, [
          { id: "reasoningEffort", value: "high" },
        ]);
        assert.deepStrictEqual(latestThread?.contextUsage, {
          usedTokens: 1200,
          maxTokens: 128_000,
        });
      }),
  );
});

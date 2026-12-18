import { assert, describe, it } from "@effect/vitest";
import {
  GitRefName,
  MessageId,
  NodeId,
  ProjectId,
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
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { buildKiroCloudArgs, makeKiroCloudAdapterV2 } from "./cloudAdapter.ts";

const INSTANCE_ID = ProviderInstanceId.make("kiro_test");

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
  const threadId = input.providerThread.appThreadId ?? ThreadId.make("thread:kiro-cloud");
  const modelSelection: ModelSelection = {
    instanceId: INSTANCE_ID,
    model: input.model,
    ...(input.options === undefined ? {} : { options: input.options }),
  };
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:kiro"),
    title: "Kiro Cloud Test",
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
    runId: RunId.make(`run:kiro:${input.ordinal}`),
    runOrdinal: input.ordinal,
    providerTurnOrdinal: input.ordinal,
    attemptId: RunAttemptId.make(`attempt:kiro:${input.ordinal}`),
    rootNodeId: NodeId.make(`node:kiro:${input.ordinal}`),
    providerThread: input.providerThread,
    message: {
      messageId: MessageId.make(`msg:kiro:${input.ordinal}`),
      text: input.prompt,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy: {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/tmp/kiro-repo",
      ...(input.cloudExecution === undefined ? {} : { cloudExecution: input.cloudExecution }),
    },
  };
}

describe("KiroCloudAdapterV2", () => {
  it("builds V3 --cloud args with repo, branch, model, effort, agent, and resume-id", () => {
    const args = buildKiroCloudArgs({
      prompt: "Add tests",
      model: "claude-sonnet-4",
      repoSlug: "pingdotgg/t3code",
      branch: "feat/kiro-branch",
      resumeId: "sess_kiro_1",
      effort: "high",
      agent: "architect",
    });
    assert.deepStrictEqual(args, [
      "chat",
      "--v3",
      "--no-interactive",
      "--cloud",
      "--repo",
      "pingdotgg/t3code",
      "--branch",
      "feat/kiro-branch",
      "--model",
      "claude-sonnet-4",
      "--effort",
      "high",
      "--agent",
      "architect",
      "--resume-id",
      "sess_kiro_1",
      "--trust-all-tools",
      "--output-format",
      "stream-json",
      "Add tests",
    ]);
  });

  it.effect(
    "streams Kiro stream-json output, forwards cloudBranch & options, persists metadata/URLs & usage, captures stderr session ID, and resumes",
    () => {
      const calls: Array<{ readonly cmd: string; readonly args: ReadonlyArray<string> }> = [];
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

          const isGitRemote = cmd === "git" && args.includes("get-url");
          const stdoutText = isGitRemote
            ? "git@github.com:pingdotgg/t3code.git\n"
            : cmd === "git"
              ? "main\n"
              : [
                  JSON.stringify({ type: "assistant", data: { delta: "Hello from Kiro Cloud" } }),
                  JSON.stringify({
                    type: "usage",
                    data: { inputTokens: 80, outputTokens: 30, maxTokens: 100_000 },
                  }),
                ].join("\n");
          const stderrText =
            cmd === "git"
              ? ""
              : "[cloud] session kiro_cloud_42 https://user:secret@kiro.dev/sessions/kiro_cloud_42 https://bot:pr_sec@github.com/pingdotgg/t3code/pull/19\n";
          const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));

          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(calls.length),
            exitCode,
            exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(stdoutText)),
            stderr: Stream.encodeText(Stream.make(stderrText)),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );

      return Effect.gen(function* () {
        const adapter = yield* makeKiroCloudAdapterV2({
          instanceId: INSTANCE_ID,
          binaryPath: "kiro-cli",
          environment: { PATH: "/usr/bin" },
        });

        const events = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* adapter.openSession({
              threadId: ThreadId.make("thread:kiro1"),
              providerSessionId: ProviderSessionId.make("sess:kiro1"),
              modelSelection: { instanceId: INSTANCE_ID, model: "claude-sonnet-4" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/kiro-repo",
                cloudExecution: {},
              },
            });
            const pThread = yield* runtime.ensureThread({
              threadId: ThreadId.make("thread:kiro1"),
              modelSelection: { instanceId: INSTANCE_ID, model: "claude-sonnet-4" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/tmp/kiro-repo",
                cloudExecution: {},
              },
            });
            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: pThread,
                prompt: "Check repo",
                model: "claude-sonnet-4",
                ordinal: 1,
                cloudExecution: {},
                branch: "feat/kiro-worktree",
                options: [
                  { id: "reasoningEffort", value: "high" },
                  { id: "mode", value: "reviewer" },
                ],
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
            assert.strictEqual(boundThread?.nativeThreadRef?.nativeId, "kiro_cloud_42");
            assert.strictEqual(
              boundThread?.nativeMetadata?.cloudSessionUrl,
              "https://kiro.dev/sessions/kiro_cloud_42",
            );
            assert.strictEqual(boundThread?.nativeMetadata?.cloudBranch, "feat/kiro-worktree");
            assert.strictEqual(
              boundThread?.nativeMetadata?.cloudPrUrl,
              "https://github.com/pingdotgg/t3code/pull/19",
            );
            assert.strictEqual(boundThread?.contextUsage?.usedTokens, 110);
            assert.strictEqual(boundThread?.contextUsage?.maxTokens, 100_000);

            yield* runtime.startTurn(
              makeTurnInput({
                providerThread: boundThread!,
                prompt: "Follow up",
                model: "claude-sonnet-4",
                ordinal: 2,
                cloudExecution: {},
              }),
            );
            const secondTurn = yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
            return [...firstTurn, ...secondTurn];
          }),
        );

        const kiroCalls = calls.filter((c) => c.cmd === "kiro-cli");
        assert.strictEqual(kiroCalls.length, 2);
        assert.isTrue(kiroCalls[0]!.args.includes("--cloud"));
        assert.isTrue(kiroCalls[0]!.args.includes("pingdotgg/t3code"));
        assert.isTrue(kiroCalls[0]!.args.includes("--branch"));
        assert.isTrue(kiroCalls[0]!.args.includes("feat/kiro-worktree"));
        assert.isTrue(kiroCalls[0]!.args.includes("--effort"));
        assert.isTrue(kiroCalls[0]!.args.includes("high"));
        assert.isTrue(kiroCalls[0]!.args.includes("--agent"));
        assert.isTrue(kiroCalls[0]!.args.includes("reviewer"));
        assert.isFalse(kiroCalls[0]!.args.includes("--resume-id"));
        assert.isTrue(kiroCalls[1]!.args.includes("--resume-id"));
        assert.isTrue(kiroCalls[1]!.args.includes("kiro_cloud_42"));

        const usageTurn = events.find(
          (
            ev,
          ): ev is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { type: "provider_turn.updated" }
          > => ev.type === "provider_turn.updated" && ev.providerTurn.tokenUsage !== undefined,
        );
        assert.strictEqual(usageTurn?.providerTurn.tokenUsage?.usedTokens, 110);
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    },
  );

  it.effect("cancels an active Kiro Cloud CLI turn cleanly on interruptTurn", () => {
    const started = Deferred.makeUnsafe<void>();
    const spawner = ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        Deferred.doneUnsafe(started, Exit.void);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(77),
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
      }),
    );

    return Effect.gen(function* () {
      const adapter = yield* makeKiroCloudAdapterV2({
        instanceId: INSTANCE_ID,
        binaryPath: "kiro-cli",
        environment: { PATH: "/usr/bin" },
      });

      const terminal = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* adapter.openSession({
            threadId: ThreadId.make("thread:kiro-int"),
            providerSessionId: ProviderSessionId.make("sess:kiro-int"),
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/kiro-repo",
              cloudExecution: { environmentId: "acme/app" },
            },
          });
          const pThread = yield* runtime.ensureThread({
            threadId: ThreadId.make("thread:kiro-int"),
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/kiro-repo",
              cloudExecution: { environmentId: "acme/app" },
            },
          });
          yield* runtime.startTurn(
            makeTurnInput({
              providerThread: pThread,
              prompt: "Long Kiro run",
              model: "default",
              ordinal: 1,
              cloudExecution: { environmentId: "acme/app" },
            }),
          );
          yield* Deferred.await(started);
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
          const rest = yield* runtime.events.pipe(
            Stream.takeUntil((ev) => ev.type === "turn.terminal"),
            Stream.runCollect,
          );
          return rest.find(
            (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
              ev.type === "turn.terminal",
          );
        }),
      );
      assert.strictEqual(terminal?.status, "interrupted");
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });

  it.effect("classifies Kiro runError stream records cleanly as failed turns", () => {
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const cmd = command._tag === "StandardCommand" ? command.command : "";
        const stdout =
          cmd === "git"
            ? ""
            : `${JSON.stringify({ type: "runError", data: { message: "Rate limit exceeded" } })}\n`;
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
      const adapter = yield* makeKiroCloudAdapterV2({
        instanceId: INSTANCE_ID,
        binaryPath: "kiro-cli",
        environment: { PATH: "/usr/bin" },
      });
      const events = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* adapter.openSession({
            threadId: ThreadId.make("thread:kiro-err"),
            providerSessionId: ProviderSessionId.make("sess:kiro-err"),
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/kiro-repo",
              cloudExecution: { environmentId: "acme/app" },
            },
          });
          const pThread = yield* runtime.ensureThread({
            threadId: ThreadId.make("thread:kiro-err"),
            modelSelection: { instanceId: INSTANCE_ID, model: "default" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp/kiro-repo",
              cloudExecution: { environmentId: "acme/app" },
            },
          });
          yield* runtime.startTurn(
            makeTurnInput({
              providerThread: pThread,
              prompt: "Hello",
              model: "default",
              ordinal: 1,
              cloudExecution: { environmentId: "acme/app" },
            }),
          );
          return yield* runtime.events.pipe(
            Stream.takeUntil((ev) => ev.type === "turn.terminal"),
            Stream.runCollect,
          );
        }),
      );
      const terminal = events.find(
        (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
          ev.type === "turn.terminal",
      );
      assert.strictEqual(terminal?.status, "failed");
      if (terminal?.status === "failed") {
        assert.strictEqual(terminal.failure.class, "usage_limit");
      }
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });
});

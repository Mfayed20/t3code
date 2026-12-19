import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CloudCliError,
  dedupeCloudEnvironments,
  isCloudCliError,
  runCloudCommand,
  streamCloudCommandLines,
  stripTerminalEscapes,
} from "./cli.ts";
import { makeCloudRoutingAdapterV2 } from "./routing.ts";

const makeMockHandle = (stdout: string, exitCode = 0) => {
  const exitCodeEffect = Effect.succeed(ChildProcessSpawner.ExitCode(exitCode));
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
};

const makeStubCapabilities = (canForkThread: boolean): OrchestrationV2ProviderCapabilities => ({
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: false,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: false,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: false,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: false,
    emitsToolStarted: false,
    emitsToolCompleted: false,
    emitsToolOutput: false,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "none",
    nativeItemIds: "weak",
    nativeRequestIds: "none",
  },
  runtimePolicy: { enforcement: "client-boundary" },
});

describe("cloud cli and routing primitives", () => {
  it("redacts CloudCliError summaries, strips ANSI escapes, and dedupes environments", () => {
    const err = new CloudCliError({
      operation: "codex-cloud-exec",
      provider: "codex",
      stage: "non_zero_exit",
      command: "codex",
      exitCode: 1,
      summary: "Auth failed at https://user:secret@chatgpt.com/codex/tasks/1",
    });
    assert.isTrue(isCloudCliError(err));
    assert.isFalse(err.message.includes("secret"));
    assert.isTrue(err.message.includes("https://chatgpt.com/codex/tasks/1"));
    assert.strictEqual(
      stripTerminalEscapes("\u001B[32mStarting\rDone\u001B[0m\r\n\u001B]0;title\u0007ok"),
      "Done\nok",
    );

    const deduped = dedupeCloudEnvironments([
      { id: "env_1", name: "Repo", source: "settings" },
      { id: "env_1", name: "Repo", source: "settings", isDefault: true, repo: "pingdotgg/t3code" },
    ]);
    assert.deepStrictEqual(deduped, [
      { id: "env_1", name: "Repo", source: "settings", isDefault: true, repo: "pingdotgg/t3code" },
    ]);
  });

  it.effect("runs and streams cloud CLI commands", () => {
    const spawner = ChildProcessSpawner.make(() => Effect.sync(() => makeMockHandle("a\nb\n")));
    return Effect.gen(function* () {
      const cmd = yield* runCloudCommand({ command: "echo", args: ["hi"], operation: "test-run" });
      assert.strictEqual(cmd.exitCode, 0);
      assert.strictEqual(cmd.stdout, "a\nb\n");

      const lines: Array<string> = [];
      const stream = yield* streamCloudCommandLines({
        command: "echo",
        args: ["stream"],
        operation: "test-stream",
        onLine: (line) =>
          Effect.sync(() => {
            lines.push(line);
          }),
      });
      assert.strictEqual(stream.exitCode, 0);
      assert.deepStrictEqual(lines, ["a", "b"]);
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });

  it.effect(
    "routes capabilities, selection transitions, and sessions between local and cloud",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex_test");
        const localCaps = makeStubCapabilities(true);
        const cloudCaps = makeStubCapabilities(false);
        const opened: Array<string> = [];

        const makeStub = (tag: "local" | "cloud", caps: OrchestrationV2ProviderCapabilities) =>
          ProviderAdapter.ProviderAdapter.of({
            instanceId,
            driver,
            getCapabilities: () => Effect.succeed(caps),
            planSelectionTransition: () =>
              Effect.succeed(
                tag === "cloud" ? { type: "create_with_handoff" } : { type: "apply_on_next_turn" },
              ),
            openSession: () => {
              opened.push(tag);
              return Effect.fail(
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: `opened:${tag}`,
                }),
              );
            },
          });

        const routed = makeCloudRoutingAdapterV2({
          local: makeStub("local", localCaps),
          cloud: makeStub("cloud", cloudCaps),
        });

        assert.isTrue((yield* routed.getCapabilities()).threads.canForkThread);
        assert.isFalse(
          (yield* routed.getCapabilities({ cloudExecution: {} })).threads.canForkThread,
        );

        const sel = { instanceId, model: "gpt-5" };
        assert.strictEqual(
          (yield* routed.planSelectionTransition({
            current: sel,
            target: sel,
            sessionCapabilities: localCaps,
          })).type,
          "apply_on_next_turn",
        );
        assert.strictEqual(
          (yield* routed.planSelectionTransition({
            current: sel,
            target: sel,
            sessionCapabilities: cloudCaps,
            cloudExecution: {},
          })).type,
          "create_with_handoff",
        );

        yield* Effect.scoped(
          routed
            .openSession({
              threadId: ThreadId.make("t1"),
              providerSessionId: ProviderSessionId.make("s1"),
              modelSelection: sel,
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/repo",
              },
            })
            .pipe(Effect.ignore),
        );
        yield* Effect.scoped(
          routed
            .openSession({
              threadId: ThreadId.make("t1"),
              providerSessionId: ProviderSessionId.make("s2"),
              modelSelection: sel,
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/repo",
                cloudExecution: { environmentId: "env_1" },
              },
            })
            .pipe(Effect.ignore),
        );
        assert.deepStrictEqual(opened, ["local", "cloud"]);
      }),
  );
});

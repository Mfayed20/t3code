import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeCloudCapabilities } from "@t3tools/provider-core/server/cloud/session";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  type RuntimeMode,
  type ThreadCloudExecution,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderTurnStartServiceTestkit from "../../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as CommandOutputRecorder from "../../../testkit/CommandOutputRecorder.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { ClaudeProviderCapabilities } from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../../vcs/VcsProjectConfig.ts";
import { ThreadWorktreeRestore } from "../../workspace/restoreMissingWorktree.ts";

interface RecordedSessionOpen {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly runtimeMode: RuntimeMode;
  readonly cloudExecution: ThreadCloudExecution | undefined;
}

interface RecordedTurnStart {
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly text: string;
}

const makeCloudCapturingAdapter = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly defaultModel: string;
  readonly openedSessions: Ref.Ref<ReadonlyArray<RecordedSessionOpen>>;
  readonly startedTurns: Ref.Ref<ReadonlyArray<RecordedTurnStart>>;
  readonly holdFirstTurn?: Deferred.Deferred<void>;
  readonly heldTurnStarted?: Deferred.Deferred<void>;
}): ProviderAdapter.ProviderAdapter["Service"] => {
  let heldOnce = false;
  const localCapabilities =
    input.driver === "claudeAgent" ? ClaudeProviderCapabilities : CodexProviderCapabilities;
  const cloudCapabilities = makeCloudCapabilities();
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: (options) =>
      Effect.succeed(options?.cloudExecution !== undefined ? cloudCapabilities : localCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        yield* Ref.update(input.openedSessions, (entries) => [
          ...entries,
          {
            instanceId: input.instanceId,
            driver: input.driver,
            runtimeMode: sessionInput.runtimePolicy.runtimeMode,
            cloudExecution: sessionInput.runtimePolicy.cloudExecution,
          },
        ]);
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: input.defaultModel,
          capabilities:
            sessionInput.runtimePolicy.cloudExecution !== undefined
              ? cloudCapabilities
              : localCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const finishTurn = (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
          Effect.gen(function* () {
            const eventTime = yield* DateTime.now;
            const providerTurnId = ProviderTurnId.make(
              `provider-turn:${input.instanceId}:${turnInput.threadId}:${turnInput.runOrdinal}`,
            );
            yield* PubSub.publishAll(events, [
              {
                type: "provider_turn.updated",
                driver: input.driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turnInput.providerThread.id,
                  nodeId: turnInput.rootNodeId,
                  runAttemptId: turnInput.attemptId,
                  nativeTurnRef: {
                    driver: input.driver,
                    nativeId: `native:${providerTurnId}`,
                    strength: "strong",
                  },
                  ordinal: turnInput.runOrdinal,
                  status: "completed",
                  startedAt: eventTime,
                  completedAt: eventTime,
                },
              },
              {
                type: "turn_item.updated",
                driver: input.driver,
                turnItem: {
                  id: TurnItemId.make(
                    `turn-item:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                  ),
                  threadId: turnInput.threadId,
                  runId: turnInput.runId,
                  nodeId: turnInput.rootNodeId,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: turnInput.runOrdinal * 100 + 1,
                  status: "completed",
                  title: null,
                  startedAt: eventTime,
                  completedAt: eventTime,
                  updatedAt: eventTime,
                  type: "assistant_message",
                  messageId: MessageId.make(
                    `message:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                  ),
                  text: `Reply from ${input.instanceId}`,
                  streaming: false,
                },
              },
              {
                type: "turn.terminal",
                driver: input.driver,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId,
                runOrdinal: turnInput.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>);
          });
        return {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              const nativeThreadId = `${input.driver}:${threadInput.threadId}`;
              return {
                id: ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
                driver: input.driver,
                providerInstanceId: input.instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: input.driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              yield* Ref.update(input.startedTurns, (turns) => [
                ...turns,
                {
                  instanceId: input.instanceId,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  text: turnInput.message.text,
                },
              ]);
              if (input.holdFirstTurn !== undefined && !heldOnce) {
                heldOnce = true;
                yield* PubSub.publish(events, {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    id: ProviderTurnId.make(
                      `provider-turn:${input.instanceId}:${turnInput.threadId}:${turnInput.runOrdinal}`,
                    ),
                    providerThreadId: turnInput.providerThread.id,
                    nodeId: turnInput.rootNodeId,
                    runAttemptId: turnInput.attemptId,
                    nativeTurnRef: {
                      driver: input.driver,
                      nativeId: `native:${turnInput.runOrdinal}`,
                      strength: "strong",
                    },
                    ordinal: turnInput.runOrdinal,
                    status: "running",
                    startedAt: yield* DateTime.now,
                    completedAt: null,
                  },
                });
                if (input.heldTurnStarted) {
                  yield* Deferred.succeed(input.heldTurnStarted, undefined);
                }
                yield* Effect.forkDetach(
                  Deferred.await(input.holdFirstTurn).pipe(Effect.andThen(finishTurn(turnInput))),
                );
                return;
              }
              yield* finishTurn(turnInput);
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: input.driver,
                detail: "unused",
              }),
            ),
          rollbackThread: () =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: input.driver,
                detail: "unused",
              }),
            ),
          forkThread: () =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: input.driver,
                detail: "unused",
              }),
            ),
        };
      }),
  };
};

const buildTestOrchestratorLayer = (
  adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>,
  workspace: string,
) => {
  const layerServerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cloud-mid-switch-" });
      const stateDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(path.join(stateDir, "logs"), { recursive: true });
      return ServerConfig.ServerConfig.of({
        mode: "desktop",
        port: 0,
        host: "127.0.0.1",
        stateDir,
        dbPath: path.join(stateDir, "state.sqlite"),
        settingsPath: path.join(stateDir, "settings.json"),
        keybindingsPath: path.join(stateDir, "keybindings.json"),
        environmentIdPath: path.join(stateDir, "environment-id"),
        logDir: path.join(stateDir, "logs"),
        attachmentsDir: path.join(stateDir, "attachments"),
        environmentThemesDir: path.join(stateDir, "themes"),
        worktreesDir: path.join(baseDir, "worktrees"),
        providerStatusCacheDir: path.join(baseDir, "caches"),
        staticDir: undefined,
        devUrl: undefined,
        noBrowser: true,
        desktopBootstrapToken: undefined,
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
      } as unknown as ServerConfig.ServerConfig["Service"]);
    }).pipe(Effect.orDie),
  ).pipe(Layer.provide(NodeServices.layer));

  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase)),
  );
  const layerServerSettings = ServerSettings.layerTest({
    promptSuggestionsEnabled: false,
    responseStreamingMode: "turn",
  }).pipe(Layer.orDie);

  const layerRuntimePolicy = Layer.succeed(
    RuntimePolicy.RuntimePolicyV2,
    RuntimePolicy.RuntimePolicyV2.of({
      resolve: (input) =>
        Effect.succeed({
          runtimeMode:
            input.thread.cloudExecution !== undefined ? "full-access" : input.thread.runtimeMode,
          interactionMode: input.thread.interactionMode,
          cwd: input.thread.worktreePath ?? workspace,
          ...(input.thread.cloudExecution === undefined
            ? {}
            : { cloudExecution: input.thread.cloudExecution }),
        }),
    }),
  );

  const layerMcpSessions = Layer.effect(
    McpProviderSessions.McpProviderSessions,
    Effect.map(McpProviderSessions.McpProviderSessions, (sessions) => ({
      ...sessions,
      set: () => Effect.void,
    })),
  ).pipe(Layer.provide(McpProviderSessions.layer));

  const layerLeaves = Layer.mergeAll(
    ProviderAdapterRegistry.layerFromAdapters(adapters, {
      continuationKeys: Object.fromEntries(adapters.map((a) => [a.instanceId, a.driver])),
    }),
    ProviderContinuationRequests.layer,
    layerRuntimePolicy,
    ProjectionStore.layer,
    CommandOutputRecorder.layer.pipe(
      Layer.provide(Layer.merge(RuntimeLayer.layerEventSink, ProjectionStore.layer)),
    ),
    TextGeneration.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.effect(
            SourceControlProviderRegistry.SourceControlProviderRegistry,
            SourceControlProviderRegistry.makeWithProviders([]),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                VcsDriverRegistry.layer.pipe(
                  Layer.provide(VcsProjectConfig.layer),
                  Layer.provide(VcsProcess.layer),
                ),
                TestSourceControlHost.layer(),
              ),
            ),
          ),
          ProviderInstallationGate.layer,
          FetchHttpClient.layer,
        ),
      ),
    ),
    Layer.succeed(ThreadWorktreeRestore, {
      restore: () => Effect.void,
      restoreLeased: () => Effect.void,
      markSetupPending: () => Effect.void,
      pendingSetup: () => Effect.undefined,
      setupDone: () => Effect.void,
      runSetupOnce: (_worktreePath, setup) => setup,
    }),
  );

  const layerRuntime = Layer.mergeAll(
    RuntimeLayer.layerCore,
    RuntimeLayer.layerEventSink,
    EffectOutbox.layer,
    ThreadCommandExecutor.layer,
  ).pipe(
    Layer.provideMerge(layerLeaves),
    Layer.provide(
      CheckpointStore.layer.pipe(
        Layer.provide(VcsDriverRegistry.layer),
        Layer.provide(VcsProcess.layer),
      ),
    ),
    Layer.provide(
      Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
        runForThread: () => Effect.succeed({ status: "no-script" }),
      }),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.mergeAll(
        ProviderInstanceRegistry.layerEmpty,
        layerMcpSessions,
        McpSessionRegistryTestkit.layer,
        layerServerSettings,
        layerServerConfig,
      ),
    ),
    Layer.provide(layerStores),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
      return orchestrator;
    }),
  ).pipe(Layer.provideMerge(layerRuntime));
};

const waitUntilIdle = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  minRuns: number,
): Effect.Effect<OrchestrationV2ThreadProjection> =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === threadId),
    Stream.mapEffect(() => orchestrator.getThreadProjection(threadId)),
    Stream.filter(
      (projection) =>
        projection.runs.length >= minRuns &&
        projection.runs.every(
          (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
        ),
    ),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

const CODEX_ID = ProviderInstanceId.make("codex");
const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const CODEX_MODEL: ModelSelection = { instanceId: CODEX_ID, model: "gpt-6.3-astra" };
const CLAUDE_MODEL: ModelSelection = { instanceId: CLAUDE_ID, model: "claude-sonnet-5-5" };

describe("Cloud mid-thread switching", () => {
  it.live(
    "switches a thread Local -> Cloud Env A -> Cloud Env B -> Local while preserving context handoff",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cloud-switch-ws1-" });
          const openedSessions = yield* Ref.make<ReadonlyArray<RecordedSessionOpen>>([]);
          const startedTurns = yield* Ref.make<ReadonlyArray<RecordedTurnStart>>([]);
          const codexAdapter = makeCloudCapturingAdapter({
            instanceId: CODEX_ID,
            driver: ProviderDriverKind.make("codex"),
            defaultModel: "gpt-6.3-astra",
            openedSessions,
            startedTurns,
          });
          const built = yield* Layer.build(buildTestOrchestratorLayer([codexAdapter], workspace));
          const orchestrator = yield* Orchestrator.OrchestratorV2.pipe(
            Effect.provide(Layer.succeedContext(built)),
          );

          const threadId = ThreadId.make("thread:mid-switch-1");
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create:1"),
            threadId,
            projectId: ProjectId.make("proj:1"),
            title: "Switch test",
            modelSelection: CODEX_MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: "main",
            worktreePath: workspace,
          });

          // Turn 1: Local
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:turn:1"),
            threadId,
            messageId: MessageId.make("msg:1"),
            text: "First local turn",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const p1 = yield* waitUntilIdle(orchestrator, threadId, 1);
          assert.strictEqual(p1.thread.cloudExecution, undefined);

          // Turn 2: Local -> Cloud Env A
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:turn:2"),
            threadId,
            messageId: MessageId.make("msg:2"),
            text: "Second turn in Env A",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            cloudExecution: { environmentId: "env_a", label: "Repo A" },
          });
          const p2 = yield* waitUntilIdle(orchestrator, threadId, 2);
          assert.deepStrictEqual(p2.thread.cloudExecution, {
            environmentId: "env_a",
            label: "Repo A",
          });
          // Preserves thread's local runtimeMode setting while resolving full-access for the Cloud session.
          assert.strictEqual(p2.thread.runtimeMode, "approval-required");

          // Turn 3: Cloud Env A -> Cloud Env B
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:turn:3"),
            threadId,
            messageId: MessageId.make("msg:3"),
            text: "Third turn in Env B",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            cloudExecution: { environmentId: "env_b", label: "Repo B" },
          });
          const p3 = yield* waitUntilIdle(orchestrator, threadId, 3);
          assert.deepStrictEqual(p3.thread.cloudExecution, {
            environmentId: "env_b",
            label: "Repo B",
          });

          // Turn 4: Cloud Env B -> Local
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:turn:4"),
            threadId,
            messageId: MessageId.make("msg:4"),
            text: "Fourth turn back local",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            cloudExecution: null,
          });
          const p4 = yield* waitUntilIdle(orchestrator, threadId, 4);
          assert.strictEqual(p4.thread.cloudExecution, undefined);

          const sessions = yield* Ref.get(openedSessions);
          // Codex shares its Local session across local turns; each Cloud target opens an isolated Cloud session.
          assert.deepStrictEqual(
            sessions.map((s) => s.cloudExecution),
            [
              undefined,
              { environmentId: "env_a", label: "Repo A" },
              { environmentId: "env_b", label: "Repo B" },
            ],
          );
          assert.deepStrictEqual(
            sessions.map((s) => s.runtimeMode),
            ["approval-required", "full-access", "full-access"],
          );
          const turns = yield* Ref.get(startedTurns);
          assert.strictEqual(turns.length, 4);
          assert.isTrue(turns[1]!.text.includes("First local turn"));
          assert.isTrue(turns[2]!.text.includes("Second turn in Env A"));
          assert.isTrue(turns[3]!.text.includes("Third turn in Env B"));
          assert.strictEqual(new Set(p4.runs.map((run) => run.providerThreadId)).size, 4);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "strips incompatible provider-specific environmentId when switching between Codex Cloud and Claude Cloud",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cloud-switch-ws2-" });
          const openedSessions = yield* Ref.make<ReadonlyArray<RecordedSessionOpen>>([]);
          const startedTurns = yield* Ref.make<ReadonlyArray<RecordedTurnStart>>([]);
          const layer = buildTestOrchestratorLayer(
            [
              makeCloudCapturingAdapter({
                instanceId: CODEX_ID,
                driver: ProviderDriverKind.make("codex"),
                defaultModel: "gpt-6.3-astra",
                openedSessions,
                startedTurns,
              }),
              makeCloudCapturingAdapter({
                instanceId: CLAUDE_ID,
                driver: ProviderDriverKind.make("claudeAgent"),
                defaultModel: "claude-sonnet-5-5",
                openedSessions,
                startedTurns,
              }),
            ],
            workspace,
          );
          const built = yield* Layer.build(layer);
          const orchestrator = yield* Orchestrator.OrchestratorV2.pipe(
            Effect.provide(Layer.succeedContext(built)),
          );

          const threadId = ThreadId.make("thread:cross-cloud-1");
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create:cross"),
            threadId,
            projectId: ProjectId.make("proj:1"),
            title: "Cross cloud test",
            modelSelection: CODEX_MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            cloudExecution: { environmentId: "asenvcfg_codex_only", label: "Codex Repo" },
          });

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:cross:1"),
            threadId,
            messageId: MessageId.make("msg:cross:1"),
            text: "Initial codex cloud question",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* waitUntilIdle(orchestrator, threadId, 1);

          // Switch model provider to Claude without explicitly passing cloudExecution: stays in Cloud, strips Codex env ID.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:cross:2"),
            threadId,
            messageId: MessageId.make("msg:cross:2"),
            text: "Continue in Claude Cloud",
            attachments: [],
            modelSelection: CLAUDE_MODEL,
            dispatchMode: { type: "start_immediately" },
          });
          const afterSwitch = yield* waitUntilIdle(orchestrator, threadId, 2);

          assert.strictEqual(afterSwitch.thread.modelSelection.instanceId, CLAUDE_ID);
          assert.deepStrictEqual(afterSwitch.thread.cloudExecution, {});

          const sessions = yield* Ref.get(openedSessions);
          assert.strictEqual(sessions.length, 2);
          assert.deepStrictEqual(sessions[0]!.cloudExecution, {
            environmentId: "asenvcfg_codex_only",
            label: "Codex Repo",
          });
          assert.deepStrictEqual(sessions[1]!.cloudExecution, {});
          assert.strictEqual(sessions[1]!.instanceId, CLAUDE_ID);

          const turns = yield* Ref.get(startedTurns);
          assert.strictEqual(turns.length, 2);
          assert.isTrue(turns[1]!.text.includes("Initial codex cloud question"));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("queues a Cloud execution switch while a local turn is actively running", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cloud-switch-ws3-" });
        const openedSessions = yield* Ref.make<ReadonlyArray<RecordedSessionOpen>>([]);
        const startedTurns = yield* Ref.make<ReadonlyArray<RecordedTurnStart>>([]);
        const holdFirstTurn = yield* Deferred.make<void>();
        const heldTurnStarted = yield* Deferred.make<void>();

        const layer = buildTestOrchestratorLayer(
          [
            makeCloudCapturingAdapter({
              instanceId: CODEX_ID,
              driver: ProviderDriverKind.make("codex"),
              defaultModel: "gpt-6.3-astra",
              openedSessions,
              startedTurns,
              holdFirstTurn,
              heldTurnStarted,
            }),
          ],
          workspace,
        );
        const built = yield* Layer.build(layer);
        const orchestrator = yield* Orchestrator.OrchestratorV2.pipe(
          Effect.provide(Layer.succeedContext(built)),
        );

        const threadId = ThreadId.make("thread:queued-cloud-switch");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("cmd:create:q"),
          threadId,
          projectId: ProjectId.make("proj:1"),
          title: "Queued cloud switch",
          modelSelection: CODEX_MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: workspace,
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("cmd:q:1"),
          threadId,
          messageId: MessageId.make("msg:q:1"),
          text: "Running local turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* Deferred.await(heldTurnStarted);
        const activeRunId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;

        // Request switch to Cloud via steer_active -> automatically downgraded to queued run.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("cmd:q:2"),
          threadId,
          messageId: MessageId.make("msg:q:2"),
          text: "Queued cloud follow-up",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: activeRunId },
          cloudExecution: {},
        });

        const mid = yield* orchestrator.getThreadProjection(threadId);
        const queuedRun = mid.runs.find((run) => run.ordinal === 2);
        assert.strictEqual(queuedRun?.status, "queued");
        assert.deepStrictEqual(queuedRun?.targetCloudExecution, {});

        yield* Deferred.succeed(holdFirstTurn, undefined);
        const finalProjection = yield* waitUntilIdle(orchestrator, threadId, 2);
        assert.deepStrictEqual(finalProjection.thread.cloudExecution, {});
        assert.strictEqual(finalProjection.runs[1]?.status, "completed");

        const sessions = yield* Ref.get(openedSessions);
        assert.deepStrictEqual(
          sessions.map((s) => s.cloudExecution),
          [undefined, {}],
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

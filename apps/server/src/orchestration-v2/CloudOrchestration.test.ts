import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeCloudCapabilities } from "@t3tools/provider-core/server/cloud/session";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as CommandOutputRecorder from "../../testkit/CommandOutputRecorder.ts";
import * as ProviderTurnStartServiceTestkit from "../../testkit/ProviderTurnStartFixtures.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapterSupport.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const CLAUDE_ID = ProviderInstanceId.make("claude-cloud");
const CODEX_ID = ProviderInstanceId.make("codex-cloud");
const LOCAL_ONLY_ID = ProviderInstanceId.make("local-codex");

const makeTestAdapter = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly supportsCloud: boolean;
  readonly observedSessionCwds?: Ref.Ref<ReadonlyArray<string | null>>;
  readonly snapshotHandler?: (
    snapshotInput: ProviderAdapter.ProviderAdapterReadThreadSnapshotInput,
  ) => Effect.Effect<
    ProviderAdapter.ProviderAdapterThreadSnapshot,
    ProviderAdapter.ProviderAdapterError
  >;
}): ProviderAdapter.ProviderAdapter["Service"] => {
  const localCaps =
    input.driver === "claudeAgent" ? ClaudeProviderCapabilities : CodexProviderCapabilities;
  const cloudCaps = makeCloudCapabilities();
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: (options) =>
      Effect.succeed(
        input.supportsCloud && options?.cloudExecution !== undefined ? cloudCaps : localCaps,
      ),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        if (input.observedSessionCwds !== undefined) {
          yield* Ref.update(input.observedSessionCwds, (cwds) => [
            ...cwds,
            sessionInput.runtimePolicy.cwd,
          ]);
        }
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? ".",
          model: sessionInput.modelSelection.model,
          capabilities:
            input.supportsCloud && sessionInput.runtimePolicy.cloudExecution !== undefined
              ? cloudCaps
              : localCaps,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        return {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const t = yield* DateTime.now;
              return {
                id: ProviderThreadId.make(
                  `provider-thread:${input.instanceId}:${threadInput.threadId}`,
                ),
                driver: input.driver,
                providerInstanceId: input.instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: input.driver,
                  nativeId: `native:${threadInput.threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: t,
                updatedAt: t,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: () => Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: (snapshotInput) =>
            input.snapshotHandler
              ? input.snapshotHandler(snapshotInput)
              : Effect.fail(
                  new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver: input.driver,
                    providerThreadId: snapshotInput.providerThread.id,
                    cause: "Snapshot unsupported",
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
        } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      }),
  };
};

const makeHarness = (input: {
  readonly workspaceRoot: string;
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly registeredProviders?: ReadonlyArray<ServerProvider>;
}) =>
  Effect.gen(function* () {
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerStores = Layer.mergeAll(
      layerDatabase,
      EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
      ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase)),
    );
    const layerConfig = ServerConfig.layerTest(input.workspaceRoot, {
      prefix: "t3-cloud-orch-",
    });
    const layerSettings = ServerSettings.layerTest({
      promptSuggestionsEnabled: false,
      responseStreamingMode: "turn",
    }).pipe(Layer.orDie);
    const layerRuntimePolicy = Layer.succeed(
      RuntimePolicy.RuntimePolicyV2,
      RuntimePolicy.RuntimePolicyV2.of({
        resolve: (policyInput) =>
          Effect.succeed({
            runtimeMode:
              policyInput.thread.cloudExecution !== undefined
                ? "full-access"
                : policyInput.thread.runtimeMode,
            interactionMode: policyInput.thread.interactionMode,
            cwd: policyInput.thread.worktreePath ?? input.workspaceRoot,
            ...(policyInput.thread.cloudExecution === undefined
              ? {}
              : { cloudExecution: policyInput.thread.cloudExecution }),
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
    const layerProviderRegistry = input.registeredProviders
      ? Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (base) => ({
            ...base,
            getProviders: Effect.succeed(input.registeredProviders!),
          })),
        ).pipe(Layer.provide(ProviderRegistry.layerEmpty))
      : ProviderRegistry.layerEmpty;

    const layerLeaves = Layer.mergeAll(
      ProviderAdapterRegistry.layerFromAdapters(input.adapters, {
        continuationKeys: Object.fromEntries(input.adapters.map((a) => [a.instanceId, a.driver])),
      }),
      layerProviderRegistry,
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

    const layerVcs = VcsDriverRegistry.layer.pipe(
      Layer.provideMerge(VcsProjectConfig.layer),
      Layer.provideMerge(VcsProcess.layer),
    );

    const layerRuntime = Layer.mergeAll(
      RuntimeLayer.layerCore,
      RuntimeLayer.layerEventSink,
      EffectOutbox.layer,
      ThreadCommandExecutor.layer,
    ).pipe(
      Layer.provideMerge(layerLeaves),
      Layer.provideMerge(IdAllocator.layer),
      Layer.provide(CheckpointStore.layer.pipe(Layer.provide(layerVcs))),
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
          layerSettings,
          layerConfig,
          layerVcs,
          layerStores,
        ),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(NodeServices.layer),
    );

    const built = yield* Layer.build(layerRuntime);
    return {
      orchestrator: yield* Orchestrator.OrchestratorV2.pipe(Effect.provideContext(built)),
      eventSink: yield* EventSink.EventSinkV2.pipe(Effect.provideContext(built)),
      projections: yield* ProjectionStore.ProjectionStoreV2.pipe(Effect.provideContext(built)),
      sessions: yield* ProviderSessionManager.ProviderSessionManagerV2.pipe(
        Effect.provideContext(built),
      ),
      recovery: yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.pipe(
        Effect.provideContext(built),
      ),
    };
  });

describe("Cloud orchestration", () => {
  it.effect(
    "normalizes Cloud thread creation, resolves Cloud switching via capabilities, persists cloudHandoffOrigin, and drops Cloud on local-only providers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cloud-orch-switch-" });
          const defaultCloudCaps: NonNullable<ServerProvider["cloudCapabilities"]> = {
            supported: true,
            executionMode: "native_cloud",
            environmentIdKind: "environment_id",
            supportsDefaultEnvironment: true,
            supportsCancel: true,
            supportsLiveSessionUrl: true,
            requiresExplicitEnvironment: false,
          };
          const explicitCloudCaps: NonNullable<ServerProvider["cloudCapabilities"]> = {
            supported: true,
            executionMode: "native_cloud",
            environmentIdKind: "environment_id",
            supportsDefaultEnvironment: false,
            supportsCancel: true,
            supportsLiveSessionUrl: true,
            requiresExplicitEnvironment: true,
          };
          const registeredProviders: ReadonlyArray<ServerProvider> = [
            {
              instanceId: CLAUDE_ID,
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-12-19T00:00:00.000Z",
              models: [],
              slashCommands: [],
              skills: [],
              cloudCapabilities: defaultCloudCaps,
            },
            {
              instanceId: CODEX_ID,
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-12-19T00:00:00.000Z",
              models: [],
              slashCommands: [],
              skills: [],
              cloudCapabilities: explicitCloudCaps,
              cloudEnvironments: [
                {
                  id: "env_codex_default",
                  name: "Codex Main",
                  source: "settings",
                  isDefault: true,
                },
              ],
            },
            {
              instanceId: LOCAL_ONLY_ID,
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-12-19T00:00:00.000Z",
              models: [],
              slashCommands: [],
              skills: [],
            },
          ];

          const harness = yield* makeHarness({
            workspaceRoot: tmpDir,
            adapters: [
              makeTestAdapter({
                instanceId: CLAUDE_ID,
                driver: ProviderDriverKind.make("claudeAgent"),
                supportsCloud: true,
              }),
              makeTestAdapter({
                instanceId: CODEX_ID,
                driver: ProviderDriverKind.make("codex"),
                supportsCloud: true,
              }),
              makeTestAdapter({
                instanceId: LOCAL_ONLY_ID,
                driver: ProviderDriverKind.make("codex"),
                supportsCloud: false,
              }),
            ],
            registeredProviders,
          });

          const threadId = ThreadId.make("thread:cloud-orch-1");
          yield* harness.orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd:create:cloud"),
            threadId,
            projectId: ProjectId.make("project:default"),
            title: "Cloud switching test",
            modelSelection: { instanceId: CLAUDE_ID, model: "claude-sonnet-4-5" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: "feat/test",
            worktreePath: tmpDir,
            cloudExecution: { environmentId: "env_claude_only", label: "Claude Env" },
            createdBy: "user",
            creationSource: "web",
          });

          const created = yield* harness.orchestrator.getThreadProjection(threadId);
          assert.equal(created.thread.runtimeMode, "full-access");
          assert.isNull(created.thread.worktreePath);
          assert.deepEqual(created.thread.cloudExecution, {
            environmentId: "env_claude_only",
            label: "Claude Env",
          });

          // Persist and clear cloudHandoffOrigin via thread.metadata.update.
          const origin = {
            sourceThreadId: ThreadId.make("thread:local-origin"),
            skippedLocalGitSync: true,
            sourceCwd: tmpDir,
            sourceBranch: "feat/local",
          };
          yield* harness.orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("cmd:origin:set"),
            threadId,
            cloudHandoffOrigin: origin,
          });
          const withOrigin = yield* harness.orchestrator.getThreadProjection(threadId);
          assert.deepEqual(withOrigin.thread.cloudHandoffOrigin, origin);
          const shellWithOrigin = yield* harness.projections.getThreadShell(threadId);
          assert.deepEqual(shellWithOrigin?.cloudHandoffOrigin, origin);

          yield* harness.orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("cmd:origin:clear"),
            threadId,
            cloudHandoffOrigin: null,
          });
          const clearedOrigin = yield* harness.orchestrator.getThreadProjection(threadId);
          assert.isNull(clearedOrigin.thread.cloudHandoffOrigin);

          // Claude Cloud -> Codex Cloud (supportsDefaultEnvironment: false) strips stale Claude env and picks Codex default env.
          yield* harness.orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make("cmd:switch:codex"),
            threadId,
            modelSelection: { instanceId: CODEX_ID, model: "gpt-5.4" },
          });
          const afterCodex = yield* harness.orchestrator.getThreadProjection(threadId);
          assert.equal(afterCodex.thread.providerInstanceId, CODEX_ID);
          assert.deepEqual(afterCodex.thread.cloudExecution, {
            environmentId: "env_codex_default",
            label: "Codex Main",
          });

          // Codex Cloud -> Claude Cloud (supportsDefaultEnvironment: true) strips stale Codex env to {}.
          yield* harness.orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make("cmd:switch:claude-back"),
            threadId,
            modelSelection: { instanceId: CLAUDE_ID, model: "claude-sonnet-4-5" },
          });
          const backToClaude = yield* harness.orchestrator.getThreadProjection(threadId);
          assert.equal(backToClaude.thread.providerInstanceId, CLAUDE_ID);
          assert.deepEqual(backToClaude.thread.cloudExecution, {});

          // Claude Cloud -> local-only provider drops cloudExecution to undefined.
          yield* harness.orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("cmd:switch:local"),
            threadId,
            modelSelection: { instanceId: LOCAL_ONLY_ID, model: "gpt-5.4" },
          });
          const afterLocal = yield* harness.orchestrator.getThreadProjection(threadId);
          assert.equal(afterLocal.thread.providerInstanceId, LOCAL_ONLY_ID);
          assert.isUndefined(afterLocal.thread.cloudExecution);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "allows missing local cwd on Cloud sessions in ProviderSessionManager while rejecting missing cwd on Local sessions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cloud-session-cwd-" });
          const missingDir = path.join(tmpDir, "unmounted-worktree");
          const observedCwds = yield* Ref.make<ReadonlyArray<string | null>>([]);

          const harness = yield* makeHarness({
            workspaceRoot: tmpDir,
            adapters: [
              makeTestAdapter({
                instanceId: CLAUDE_ID,
                driver: ProviderDriverKind.make("claudeAgent"),
                supportsCloud: true,
                observedSessionCwds: observedCwds,
              }),
            ],
          });

          const localOpen = yield* harness.sessions
            .open({
              threadId: ThreadId.make("thread:local-missing"),
              providerSessionId: ProviderSessionId.make("session:local-missing"),
              modelSelection: { instanceId: CLAUDE_ID, model: "claude-sonnet-4-5" },
              runtimePolicy: {
                cwd: missingDir,
                runtimeMode: "full-access",
                interactionMode: "default",
                approvalPolicy: "never",
                sandboxPolicy: { type: "dangerFullAccess" },
              },
            })
            .pipe(Effect.result);
          assert.equal(localOpen._tag, "Failure");

          const cloudOpen = yield* harness.sessions.open({
            threadId: ThreadId.make("thread:cloud-missing"),
            providerSessionId: ProviderSessionId.make("session:cloud-missing"),
            modelSelection: { instanceId: CLAUDE_ID, model: "claude-sonnet-4-5" },
            runtimePolicy: {
              cwd: missingDir,
              runtimeMode: "full-access",
              interactionMode: "default",
              approvalPolicy: "never",
              sandboxPolicy: { type: "dangerFullAccess" },
              cloudExecution: { environmentId: "env_cloud_1" },
            },
          });
          assert.equal(cloudOpen.providerSession.status, "ready");
          assert.deepEqual(yield* Ref.get(observedCwds), [null]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reconciles completed remote Cloud turns on server restart via readThreadSnapshot instead of cancelling, and rejects Cloud rollback",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cloud-recovery-" });
          const threadId = ThreadId.make("thread:cloud-recover-1");
          const runId = RunId.make("run:cloud-recover-1");
          const nodeId = NodeId.make("node:cloud-recover-1");
          const attemptId = RunAttemptId.make("attempt:cloud-recover-1");
          const providerThreadId = ProviderThreadId.make("provider-thread:cloud-recover-1");
          const providerSessionId = ProviderSessionId.make("provider-session:cloud-recover-1");
          const providerTurnId = ProviderTurnId.make("provider-turn:cloud-recover-1");
          const now = yield* DateTime.now;

          const harness = yield* makeHarness({
            workspaceRoot: tmpDir,
            adapters: [
              makeTestAdapter({
                instanceId: CLAUDE_ID,
                driver: ProviderDriverKind.make("claudeAgent"),
                supportsCloud: true,
                snapshotHandler: ({ providerThread }) =>
                  Effect.succeed({
                    providerThread: {
                      ...providerThread,
                      status: "idle" as const,
                      nativeMetadata: {
                        cloudSessionUrl: "https://claude.ai/code/session_recovered_1",
                        cloudBranch: "feat/cloud-recovered",
                      },
                      updatedAt: now,
                    },
                    messages: [
                      {
                        id: MessageId.make("msg:recovered-assistant-1"),
                        threadId,
                        runId: null,
                        nodeId: null,
                        role: "assistant" as const,
                        text: "Remote Cloud job finished cleanly while T3 was restarting!",
                        attachments: [],
                        streaming: false,
                        createdBy: "agent" as const,
                        creationSource: "provider" as const,
                        createdAt: now,
                        updatedAt: now,
                      },
                    ],
                    runtimeRequests: [],
                  }),
              }),
            ],
          });

          yield* harness.eventSink.write({
            events: [
              {
                id: EventId.make("evt:rec:1"),
                type: "thread.created",
                threadId,
                providerInstanceId: CLAUDE_ID,
                occurredAt: now,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: threadId,
                  projectId: ProjectId.make("project:default"),
                  title: "Cloud recovery test",
                  providerInstanceId: CLAUDE_ID,
                  modelSelection: { instanceId: CLAUDE_ID, model: "claude-sonnet-4-5" },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  cloudExecution: { environmentId: "env_claude_1" },
                  activeProviderThreadId: providerThreadId,
                  pullRequests: [],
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
                  snoozedUntil: null,
                  snoozedAt: null,
                  lastVisitedAt: null,
                  deletedAt: null,
                },
              },
              {
                id: EventId.make("evt:rec:2"),
                type: "provider-session.updated",
                threadId,
                driver: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: CLAUDE_ID,
                occurredAt: now,
                payload: {
                  id: providerSessionId,
                  driver: ProviderDriverKind.make("claudeAgent"),
                  providerInstanceId: CLAUDE_ID,
                  status: "ready",
                  cwd: tmpDir,
                  model: "claude-sonnet-4-5",
                  capabilities: makeCloudCapabilities(),
                  createdAt: now,
                  updatedAt: now,
                  lastError: null,
                },
              },
              {
                id: EventId.make("evt:rec:3"),
                type: "provider-thread.updated",
                threadId,
                driver: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: CLAUDE_ID,
                occurredAt: now,
                payload: {
                  id: providerThreadId,
                  driver: ProviderDriverKind.make("claudeAgent"),
                  providerInstanceId: CLAUDE_ID,
                  providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    nativeId: "session_recovered_1",
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "active",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("evt:rec:4"),
                type: "message.updated",
                threadId,
                runId,
                nodeId,
                providerInstanceId: CLAUDE_ID,
                occurredAt: now,
                payload: {
                  id: MessageId.make("msg:user-1"),
                  threadId,
                  runId,
                  nodeId,
                  role: "user",
                  text: "Fix the bug in cloud",
                  attachments: [],
                  streaming: false,
                  createdBy: "user",
                  creationSource: "web",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("evt:rec:5"),
                type: "run.created",
                threadId,
                runId,
                providerInstanceId: CLAUDE_ID,
                occurredAt: now,
                payload: {
                  id: runId,
                  threadId,
                  ordinal: 1,
                  userMessageId: MessageId.make("msg:user-1"),
                  providerInstanceId: CLAUDE_ID,
                  modelSelection: { instanceId: CLAUDE_ID, model: "claude-sonnet-4-5" },
                  providerThreadId,
                  rootNodeId: nodeId,
                  activeAttemptId: attemptId,
                  status: "running",
                  queuePosition: null,
                  checkpointId: null,
                  contextHandoffId: null,
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                },
              },
              {
                id: EventId.make("evt:rec:6"),
                type: "run-attempt.updated",
                threadId,
                runId,
                nodeId,
                providerInstanceId: CLAUDE_ID,
                occurredAt: now,
                payload: {
                  id: attemptId,
                  runId,
                  attemptOrdinal: 1,
                  rootNodeId: nodeId,
                  providerInstanceId: CLAUDE_ID,
                  providerThreadId,
                  providerTurnId,
                  reason: "initial",
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
              {
                id: EventId.make("evt:rec:7"),
                type: "node.updated",
                threadId,
                runId,
                nodeId,
                providerInstanceId: CLAUDE_ID,
                occurredAt: now,
                payload: {
                  id: nodeId,
                  threadId,
                  runId,
                  rootNodeId: nodeId,
                  parentNodeId: null,
                  kind: "root_turn",
                  countsForRun: true,
                  providerThreadId,
                  providerTurnId,
                  nativeItemRef: null,
                  runtimeRequestId: null,
                  checkpointScopeId: CheckpointScopeId.make("scope:1"),
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
              {
                id: EventId.make("evt:rec:8"),
                type: "provider-turn.updated",
                threadId,
                runId,
                nodeId,
                providerInstanceId: CLAUDE_ID,
                occurredAt: now,
                payload: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
            ],
          });

          yield* harness.recovery.recover;

          const after = yield* harness.projections.getThreadProjection(threadId);
          assert.equal(after.runs[0]?.status, "completed");
          assert.isTrue(
            after.messages.some(
              (m) =>
                m.role === "assistant" &&
                m.text.includes("Remote Cloud job finished cleanly while T3 was restarting!"),
            ),
          );
          assert.equal(
            after.providerThreads[0]?.nativeMetadata?.cloudSessionUrl,
            "https://claude.ai/code/session_recovered_1",
          );
          assert.equal(
            after.providerThreads[0]?.nativeMetadata?.cloudBranch,
            "feat/cloud-recovered",
          );
          assert.isTrue(
            after.turnItems.some(
              (item) => item.type === "system_notice" && item.title === "Cloud turn recovered",
            ),
          );

          const rollbackResult = yield* harness.orchestrator
            .dispatch({
              type: "checkpoint.rollback",
              commandId: CommandId.make("cmd:rollback:cloud"),
              threadId,
              scopeId: CheckpointScopeId.make("scope:1"),
              checkpointId: CheckpointId.make("checkpoint:1"),
            })
            .pipe(Effect.result);
          assert.equal(rollbackResult._tag, "Failure");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});

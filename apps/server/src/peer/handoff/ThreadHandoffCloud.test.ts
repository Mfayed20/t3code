import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  type GitRunStackedActionInput,
  MessageId,
  type ModelSelection,
  type Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../../vcs/VcsProjectConfig.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import { descriptorOf, layerLinkingEnvironment } from "../PeerLinks.testkit.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

const LOCAL_ENV = descriptorOf("env-laptop-cloud", "Laptop");
const CODEX_ID = ProviderInstanceId.make("codex");
const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const CODEX_MODEL: ModelSelection = { instanceId: CODEX_ID, model: "gpt-6.3-astra" };

const DEFAULT_TEST_NATIVE_CLOUD_CAPS: NonNullable<ServerProvider["cloudCapabilities"]> = {
  supported: true,
  executionMode: "native_cloud",
  environmentIdKind: "environment_id",
  supportsDefaultEnvironment: true,
  supportsAccountEnvironmentSync: true,
  supportsCreateEnvironment: false,
  supportsRepoMatching: true,
  supportsLiveSessionUrl: true,
};

const testProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: CODEX_ID,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-01T00:00:00.000Z",
    models: [{ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    cloudCapabilities: DEFAULT_TEST_NATIVE_CLOUD_CAPS,
    cloudEnvironments: [
      {
        id: "env_codex_t3code",
        name: "t3code",
        repo: "pingdotgg/t3code",
        isDefault: true,
        source: "account",
      },
    ],
  },
  {
    instanceId: CLAUDE_ID,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-01T00:00:00.000Z",
    models: [
      { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
    cloudCapabilities: DEFAULT_TEST_NATIVE_CLOUD_CAPS,
    cloudEnvironments: [
      {
        id: "env_claude_app",
        name: "Claude App",
        source: "account",
      },
    ],
  },
];

const gitCmd = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ThreadHandoffCloud.test",
        command: "git",
        cwd,
        args,
        env: {
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout),
    Effect.orDie,
  );

const makeServerHarness = (input: {
  readonly repoPath: string;
  readonly defaultRuntimeMode?: "approval-required" | "auto-accept-edits" | "full-access";
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly providerInstances?: Record<
    string,
    {
      readonly driver: string;
      readonly enabled: boolean;
      readonly displayName?: string;
      readonly config: Record<string, unknown>;
    }
  >;
}) =>
  Effect.gen(function* () {
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const recordedGitActions = yield* Ref.make<ReadonlyArray<GitRunStackedActionInput>>([]);
    const activeProviders = input.providers ?? testProviders;

    const projectId = ProjectId.make("project:cloud-handoff");
    const project: Project = {
      id: projectId,
      title: "t3code",
      workspaceRoot: input.repoPath,
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      deletedAt: null,
    };

    const layerDatabase = SqlitePersistence.layerMemory;
    const layerStores = Layer.mergeAll(
      layerDatabase,
      EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
      ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase)),
    );
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      {
        name: "cloud-handoff-host",
        runtimePolicyOverride: {
          cwd: input.repoPath,
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
        },
      },
      ProviderAdapterRegistry.layerSingle(
        makeCapturingCodexAdapter(capturedTurns, {
          response: "Done.",
          modelSelection: CODEX_MODEL,
        }),
      ),
      { databaseLayer: layerDatabase },
    );

    const layerSettings = ServerSettings.layerTest({
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      providerInstances: input.providerInstances ?? {
        [CODEX_ID]: {
          driver: "codex",
          enabled: true,
          config: {
            cloudEnvironments: [
              { id: "manual_1", label: "Custom Manual", environmentId: "env_manual" },
            ],
          },
        },
        [CLAUDE_ID]: {
          driver: "claudeAgent",
          enabled: true,
          config: {},
        },
      },
    }).pipe(Layer.orDie);

    const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-handoff-cloud-",
    });

    const layerCore = yield* Layer.mergeAll(
      ThreadImportService.layer.pipe(
        Layer.provideMerge(
          ThreadManagement.layer.pipe(
            Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
            Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
            Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
            Layer.provideMerge(layerStores),
          ),
        ),
      ),
      VcsProcess.layer,
    ).pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provide(ServerSecretStore.layer.pipe(Layer.provideMerge(layerServerConfig))),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );

    const layerGitDriver = GitVcsDriver.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(NodeServices.layer),
    );

    const layerGitWorkflow = Layer.effect(
      GitWorkflowService.GitWorkflowService,
      Effect.map(GitWorkflowService.GitWorkflowService, (base) => ({
        ...base,
        runStackedAction: (actionInput) =>
          Ref.update(recordedGitActions, (entries) => [...entries, actionInput]).pipe(
            Effect.as({
              action: actionInput.action,
              branch: { status: "skipped_not_requested" as const },
              commit: { status: "skipped_not_requested" as const },
              push: { status: "pushed" as const },
              pr: { status: "skipped_not_requested" as const },
              toast: { title: "Pushed", cta: { kind: "none" as const } },
            }),
          ),
      })),
    ).pipe(
      Layer.provide(
        GitWorkflowService.layerGitOnly.pipe(
          Layer.provide(layerGitDriver),
          Layer.provide(
            VcsDriverRegistry.layer.pipe(
              Layer.provide(VcsProjectConfig.layer),
              Layer.provide(VcsProcess.layer),
            ),
          ),
          Layer.provide(layerServerConfig),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );

    const linking = yield* layerLinkingEnvironment(LOCAL_ENV).pipe(Layer.build);
    const seedProject = Layer.effectDiscard(
      Effect.gen(function* () {
        const store = yield* ProjectStore.ProjectStoreV2;
        yield* store.apply({
          sequence: 1,
          eventId: EventId.make(`seed-project:${project.id}`),
          aggregateKind: "project",
          aggregateId: project.id,
          occurredAt: project.createdAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            defaultModelSelection: project.defaultModelSelection,
            scripts: project.scripts,
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          },
        });
      }),
    ).pipe(Layer.provide(ProjectStore.layer));

    const layerProviderRegistry = Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (base) => ({
        ...base,
        getProviders: Effect.succeed(activeProviders),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty));

    const layerHandoff = ThreadHandoff.layer.pipe(
      Layer.provideMerge(PeerForwarding.layer),
      Layer.provide(HandoffGit.layer),
      Layer.provide(layerGitWorkflow),
      Layer.provide(layerProviderRegistry),
      Layer.provide(layerSettings),
      Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(seedProject),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(LOCAL_ENV.environmentId),
          getDescriptor: Effect.succeed(LOCAL_ENV),
        }),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.succeedContext(layerCore)),
      Layer.provide(VcsProcess.layer),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(layerServerConfig),
      Layer.provideMerge(NodeServices.layer),
      Layer.fresh,
    );

    const built = yield* Layer.build(layerHandoff);
    return {
      projectId,
      orch: yield* Orchestrator.OrchestratorV2.pipe(
        Effect.provide(Layer.succeedContext(layerCore)),
      ),
      handoff: yield* ThreadHandoff.ThreadHandoff.pipe(Effect.provide(Layer.succeedContext(built))),
      recordedGitActions,
    };
  });

const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === id),
    Stream.mapEffect(() => orchestrator.getThreadProjection(id)),
    Stream.filter(
      (projection) =>
        projection.runs.length > 0 &&
        projection.runs.every(
          (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
        ),
    ),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

const layerTestHost = VcsProcess.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("ThreadHandoff Cloud & Local moves", () => {
  it.live(
    "lists Cloud targets and localGitState on Local threads, and moves with commit_push when requested",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-cloud-repo-" });
          const bareRemote = path.join(root, "origin.git");
          const repoPath = path.join(root, "repo");
          yield* fs.makeDirectory(bareRemote);
          yield* gitCmd(bareRemote, ["init", "--bare", "--quiet", "--initial-branch=main"]);
          yield* fs.makeDirectory(repoPath);
          yield* gitCmd(repoPath, ["init", "--quiet", "--initial-branch=main"]);
          yield* fs.writeFileString(path.join(repoPath, "app.ts"), "export const v = 1;\n");
          yield* gitCmd(repoPath, ["add", "."]);
          yield* gitCmd(repoPath, ["commit", "--quiet", "-m", "init"]);
          yield* gitCmd(repoPath, ["remote", "add", "origin", bareRemote]);
          yield* gitCmd(repoPath, ["push", "--quiet", "-u", "origin", "main"]);
          yield* fs.writeFileString(path.join(repoPath, "app.ts"), "export const v = 2;\n");
          yield* gitCmd(repoPath, ["commit", "--quiet", "-am", "local ahead commit"]);
          yield* fs.writeFileString(path.join(repoPath, "app.ts"), "export const v = 3;\n");

          const env = yield* makeServerHarness({ repoPath });
          const threadId = ThreadId.make("thread:local-src-1");
          yield* env.orch.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create:local-1"),
            threadId,
            projectId: env.projectId,
            title: "Local feature work",
            modelSelection: CODEX_MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: "main",
            worktreePath: repoPath,
          });
          yield* env.orch.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:msg:local-1"),
            threadId,
            messageId: MessageId.make("msg:local-1"),
            text: "First message on laptop",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* idle(env.orch, threadId);

          const opts = yield* env.handoff.options(threadId);
          assert.deepStrictEqual(opts.localGitState, {
            isRepo: true,
            branch: "main",
            hasUncommittedChanges: true,
            aheadCount: 1,
            hasUpstream: true,
          });
          assert.isFalse(opts.options.some((o) => o.cloudTarget?.cloudExecution === null));
          const codexRepoOption = opts.options.find(
            (o) => o.cloudTarget?.cloudExecution?.environmentId === "env_codex_t3code",
          );
          const manualOption = opts.options.find(
            (o) => o.cloudTarget?.cloudExecution?.environmentId === "env_manual",
          );
          const claudeOption = opts.options.find(
            (o) => o.cloudTarget?.cloudExecution?.environmentId === "env_claude_app",
          );
          assert.isDefined(codexRepoOption);
          assert.isDefined(manualOption);
          assert.isDefined(claudeOption);

          const moved = yield* env.handoff.start({
            threadId,
            environmentId: EnvironmentId.make(LOCAL_ENV.environmentId),
            cloudTarget: codexRepoOption!.cloudTarget,
            gitSyncMode: "commit_push",
          });

          assert.strictEqual(moved.state, "departed");
          if (moved.state !== "departed") return;
          assert.strictEqual(moved.skippedLocalGitSync, undefined);

          const actions = yield* Ref.get(env.recordedGitActions);
          assert.strictEqual(actions.length, 1);
          assert.strictEqual(actions[0]!.action, "commit_push");
          assert.strictEqual(actions[0]!.expectedBranch, "main");

          const dest = yield* env.orch.getThreadProjection(moved.threadId);
          assert.deepStrictEqual(dest.thread.cloudExecution, {
            environmentId: "env_codex_t3code",
            label: "t3code",
          });
          assert.strictEqual(dest.thread.runtimeMode, "full-access");
          assert.strictEqual(dest.thread.worktreePath, null);
          assert.strictEqual(dest.thread.branch, "main");
          assert.strictEqual(dest.thread.linkOrigin, undefined);
          assert.isTrue(dest.messages.some((m) => m.text.includes("First message on laptop")));
        }),
      ).pipe(Effect.provide(layerTestHost)),
  );

  it.live(
    "records skippedLocalGitSync recovery metadata when user moves without pushing, and supports Cloud -> Local return",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-cloud-skip-" });
          const repoPath = path.join(root, "repo");
          yield* fs.makeDirectory(repoPath);
          yield* gitCmd(repoPath, ["init", "--quiet", "--initial-branch=main"]);
          yield* fs.writeFileString(path.join(repoPath, "app.ts"), "export const v = 1;\n");
          yield* gitCmd(repoPath, ["add", "."]);
          yield* gitCmd(repoPath, ["commit", "--quiet", "-m", "init"]);
          yield* fs.writeFileString(path.join(repoPath, "app.ts"), "export const v = 2;\n");

          const env = yield* makeServerHarness({ repoPath });
          const threadId = ThreadId.make("thread:local-skip-1");
          yield* env.orch.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create:skip-1"),
            threadId,
            projectId: env.projectId,
            title: "Unpushed branch move",
            modelSelection: CODEX_MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: "main",
            worktreePath: repoPath,
          });
          yield* env.orch.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:msg:skip-1"),
            threadId,
            messageId: MessageId.make("msg:skip-1"),
            text: "Move me to Claude Cloud without pushing",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* idle(env.orch, threadId);

          const opts = yield* env.handoff.options(threadId);
          const claudeOption = opts.options.find(
            (o) => o.cloudTarget?.cloudExecution?.environmentId === "env_claude_app",
          )!;
          const movedCloud = yield* env.handoff.start({
            threadId,
            environmentId: EnvironmentId.make(LOCAL_ENV.environmentId),
            cloudTarget: claudeOption.cloudTarget,
            gitSyncMode: "none",
          });

          assert.strictEqual(movedCloud.state, "departed");
          if (movedCloud.state !== "departed") return;
          assert.strictEqual(movedCloud.skippedLocalGitSync, true);
          assert.strictEqual(movedCloud.sourceCwd, repoPath);
          assert.strictEqual(movedCloud.sourceBranch, "main");
          assert.strictEqual((yield* Ref.get(env.recordedGitActions)).length, 0);

          const cloudThread = yield* env.orch.getThreadProjection(movedCloud.threadId);
          assert.strictEqual(cloudThread.thread.modelSelection.instanceId, CLAUDE_ID);
          assert.deepStrictEqual(cloudThread.thread.cloudExecution, {
            environmentId: "env_claude_app",
            label: "Claude App",
          });
          assert.deepStrictEqual(cloudThread.thread.cloudHandoffOrigin, {
            sourceThreadId: threadId,
            skippedLocalGitSync: true,
            sourceCwd: repoPath,
            sourceBranch: "main",
          });

          // Now check options on the Cloud thread: omits localGitState and current Claude App env, exposes cloudBranch, includes Local return!
          const cloudOpts = yield* env.handoff.options(movedCloud.threadId);
          assert.strictEqual(cloudOpts.localGitState, undefined);
          assert.strictEqual(cloudOpts.cloudBranch, "main");
          assert.isFalse(
            cloudOpts.options.some(
              (o) =>
                o.cloudTarget?.instanceId === CLAUDE_ID &&
                o.cloudTarget?.cloudExecution?.environmentId === "env_claude_app",
            ),
          );
          const backLocal = cloudOpts.options.find((o) => o.cloudTarget?.cloudExecution === null);
          assert.isDefined(backLocal);

          const movedBack = yield* env.handoff.start({
            threadId: movedCloud.threadId,
            environmentId: EnvironmentId.make(LOCAL_ENV.environmentId),
            cloudTarget: backLocal!.cloudTarget,
          });
          assert.strictEqual(movedBack.state, "departed");
          if (movedBack.state !== "departed") return;

          const restoredLocal = yield* env.orch.getThreadProjection(movedBack.threadId);
          assert.strictEqual(restoredLocal.thread.cloudExecution, undefined);
          assert.isTrue(
            restoredLocal.messages.some((m) =>
              m.text.includes("Move me to Claude Cloud without pushing"),
            ),
          );
        }),
      ).pipe(Effect.provide(layerTestHost)),
  );

  it.live(
    "drives cloud handoff options from cloudCapabilities, omitting :default for SSH/remote providers while offering configured environments",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-cloud-caps-" });
          const repoPath = path.join(root, "repo");
          yield* fs.makeDirectory(repoPath);
          yield* gitCmd(repoPath, ["init", "--quiet", "--initial-branch=main"]);
          yield* fs.writeFileString(path.join(repoPath, "app.ts"), "export const v = 1;\n");
          yield* gitCmd(repoPath, ["add", "."]);
          yield* gitCmd(repoPath, ["commit", "--quiet", "-m", "init"]);

          const makeProvider = (input: {
            readonly id: string;
            readonly driver: string;
            readonly displayName?: string;
            readonly model: string;
            readonly cloudCapabilities?: ServerProvider["cloudCapabilities"];
            readonly cloudEnvironments?: ServerProvider["cloudEnvironments"];
          }): ServerProvider => ({
            instanceId: ProviderInstanceId.make(input.id),
            driver: ProviderDriverKind.make(input.driver),
            ...(input.displayName ? { displayName: input.displayName } : {}),
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-10-01T00:00:00.000Z",
            models: [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
            ...(input.cloudCapabilities ? { cloudCapabilities: input.cloudCapabilities } : {}),
            ...(input.cloudEnvironments ? { cloudEnvironments: input.cloudEnvironments } : {}),
          });

          const sshCapabilities = {
            supported: true,
            executionMode: "remote_ssh" as const,
            environmentIdKind: "ssh_target" as const,
            supportsDefaultEnvironment: false,
            supportsAccountEnvironmentSync: false,
            supportsCreateEnvironment: false,
            supportsRepoMatching: false,
            supportsLiveSessionUrl: false,
          };

          const nativeCloudCapabilities = {
            supported: true,
            executionMode: "native_cloud" as const,
            environmentIdKind: "environment_id" as const,
            supportsDefaultEnvironment: true,
            supportsAccountEnvironmentSync: true,
            supportsCreateEnvironment: false,
            supportsRepoMatching: true,
            supportsLiveSessionUrl: true,
          };

          const remoteServerCapabilities = {
            supported: true,
            executionMode: "remote_server" as const,
            environmentIdKind: "remote_url" as const,
            supportsDefaultEnvironment: false,
            supportsAccountEnvironmentSync: false,
            supportsCreateEnvironment: false,
            supportsRepoMatching: false,
            supportsLiveSessionUrl: false,
          };

          const capabilityProviders: ReadonlyArray<ServerProvider> = [
            makeProvider({
              id: CODEX_ID,
              driver: "codex",
              model: "gpt-6.3-astra",
              cloudCapabilities: nativeCloudCapabilities,
              cloudEnvironments: [{ id: "env_codex_1", name: "Codex Repo", source: "account" }],
            }),
            makeProvider({
              id: "cursor_inst",
              driver: "cursor",
              model: "grok-build-1",
              cloudCapabilities: nativeCloudCapabilities,
            }),
            makeProvider({
              id: "kiro_inst",
              driver: "kiro",
              model: "kiro-1",
              cloudCapabilities: nativeCloudCapabilities,
            }),
            makeProvider({
              id: "opencode_inst",
              driver: "opencode",
              model: "opencode-1",
              cloudCapabilities: remoteServerCapabilities,
            }),
            makeProvider({
              id: "acp_inst",
              driver: "acpRegistry",
              model: "acp-1",
              cloudCapabilities: sshCapabilities,
            }),
            makeProvider({
              id: "pi_inst",
              driver: "pi",
              model: "anthropic/claude-sonnet-4-5",
              cloudCapabilities: sshCapabilities,
            }),
            makeProvider({
              id: "muse_inst",
              driver: "muse",
              model: "muse-wonder-1.0",
              cloudCapabilities: sshCapabilities,
              cloudEnvironments: [
                { id: "ssh://dev@muse-box/srv/app", name: "Synced Muse Box", source: "account" },
              ],
            }),
            makeProvider({
              id: "fx_inst",
              driver: "fx",
              model: "default",
              cloudCapabilities: sshCapabilities,
            }),
            makeProvider({
              id: "custom_driver_inst",
              driver: "customAgent",
              model: "custom-1",
              cloudCapabilities: sshCapabilities,
            }),
            makeProvider({
              id: "unsupported_inst",
              driver: "unsupportedAgent",
              model: "nope-1",
              cloudCapabilities: { ...sshCapabilities, supported: false },
            }),
            makeProvider({
              id: "local_only_inst",
              driver: "localOnlyAgent",
              model: "local-1",
            }),
          ];

          const env = yield* makeServerHarness({
            repoPath,
            providers: capabilityProviders,
            providerInstances: {
              [CODEX_ID]: { driver: "codex", enabled: true, config: {} },
              cursor_inst: { driver: "cursor", enabled: true, config: {} },
              kiro_inst: { driver: "kiro", enabled: true, config: {} },
              opencode_inst: {
                driver: "opencode",
                enabled: true,
                config: {
                  cloudEnvironments: [
                    {
                      id: "oc_1",
                      label: "OpenCode Server",
                      environmentId: "https://remote.example:4096",
                    },
                  ],
                },
              },
              acp_inst: {
                driver: "acpRegistry",
                enabled: true,
                config: {
                  cloudEnvironments: [
                    { id: "acp_1", label: "ACP VM", environmentId: "ssh://dev@acp.example/repo" },
                  ],
                },
              },
              pi_inst: {
                driver: "pi",
                enabled: true,
                config: {
                  cloudEnvironments: [
                    {
                      id: "pi_1",
                      label: "Pi Build Box",
                      environmentId: "ssh://dev@pi.example/repo",
                    },
                  ],
                },
              },
              muse_inst: {
                driver: "muse",
                enabled: true,
                config: {
                  cloudEnvironments: [
                    {
                      id: "muse_1",
                      label: "Muse GPU Box",
                      environmentId: "ssh://dev@gpu.example/repo",
                    },
                  ],
                },
              },
              fx_inst: {
                driver: "fx",
                enabled: true,
                config: {
                  cloudEnvironments: [
                    {
                      id: "fx_1",
                      label: "fx Dev Host",
                      environmentId: "ssh://dev@fx.example/repo",
                    },
                  ],
                },
              },
              custom_driver_inst: {
                driver: "customAgent",
                enabled: true,
                config: {
                  cloudEnvironments: [
                    {
                      id: "custom_1",
                      label: "Custom Box",
                      environmentId: "ssh://dev@custom.example/repo",
                    },
                  ],
                },
              },
              unsupported_inst: {
                driver: "unsupportedAgent",
                enabled: true,
                config: {
                  cloudEnvironments: [
                    { id: "u_1", label: "Should Not Appear", environmentId: "ssh://dev@u.example" },
                  ],
                },
              },
              local_only_inst: {
                driver: "localOnlyAgent",
                enabled: true,
                config: {
                  cloudEnvironments: [
                    { id: "l_1", label: "Should Not Appear", environmentId: "ssh://dev@l.example" },
                  ],
                },
              },
            },
          });

          const threadId = ThreadId.make("thread:caps-1");
          yield* env.orch.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create:caps-1"),
            threadId,
            projectId: env.projectId,
            title: "Capability-driven cloud handoff",
            modelSelection: CODEX_MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: "main",
            worktreePath: repoPath,
          });
          yield* env.orch.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:msg:caps-1"),
            threadId,
            messageId: MessageId.make("msg:caps-1"),
            text: "Test cloud capability handoff options",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* idle(env.orch, threadId);

          const opts = yield* env.handoff.options(threadId);
          const keys = new Set(opts.options.map((o) => o.targetKey));

          // Native cloud providers (supportsDefaultEnvironment: true) emit BOTH :default and envs.
          assert.isTrue(keys.has(`cloud:${CODEX_ID}:default`));
          assert.isTrue(keys.has(`cloud:${CODEX_ID}:env_codex_1`));
          assert.isTrue(keys.has("cloud:cursor_inst:default"));
          assert.isTrue(keys.has("cloud:kiro_inst:default"));

          // Remote SSH / remote server providers (supportsDefaultEnvironment: false) omit :default,
          // while always emitting configured manual & synced environments.
          for (const remoteId of [
            "pi_inst",
            "muse_inst",
            "fx_inst",
            "opencode_inst",
            "acp_inst",
            "custom_driver_inst",
          ]) {
            assert.isFalse(keys.has(`cloud:${remoteId}:default`));
          }

          assert.isTrue(keys.has("cloud:pi_inst:ssh://dev@pi.example/repo"));
          assert.isTrue(keys.has("cloud:muse_inst:ssh://dev@muse-box/srv/app"));
          assert.isTrue(keys.has("cloud:muse_inst:ssh://dev@gpu.example/repo"));
          assert.isTrue(keys.has("cloud:fx_inst:ssh://dev@fx.example/repo"));
          assert.isTrue(keys.has("cloud:opencode_inst:https://remote.example:4096"));
          assert.isTrue(keys.has("cloud:acp_inst:ssh://dev@acp.example/repo"));
          assert.isTrue(keys.has("cloud:custom_driver_inst:ssh://dev@custom.example/repo"));

          // Unsupported and non-cloud providers emit no options.
          assert.isFalse(
            opts.options.some(
              (o) =>
                o.cloudTarget?.instanceId === ProviderInstanceId.make("unsupported_inst") ||
                o.cloudTarget?.instanceId === ProviderInstanceId.make("local_only_inst"),
            ),
          );

          // Verify default driver display labels and fallback behavior.
          const labelByKey = new Map(opts.options.map((o) => [o.targetKey, o.label] as const));
          assert.strictEqual(
            labelByKey.get("cloud:cursor_inst:default"),
            "Grok Build Cloud (Default)",
          );
          assert.strictEqual(labelByKey.get("cloud:kiro_inst:default"), "Kiro Cloud (Default)");
          assert.strictEqual(
            labelByKey.get("cloud:opencode_inst:https://remote.example:4096"),
            "OpenCode Cloud · OpenCode Server",
          );
          assert.strictEqual(
            labelByKey.get("cloud:acp_inst:ssh://dev@acp.example/repo"),
            "ACP Registry Cloud · ACP VM",
          );
          assert.strictEqual(
            labelByKey.get("cloud:pi_inst:ssh://dev@pi.example/repo"),
            "Pi Cloud · Pi Build Box",
          );
          assert.strictEqual(
            labelByKey.get("cloud:muse_inst:ssh://dev@gpu.example/repo"),
            "Muse Code Cloud · Muse GPU Box",
          );
          assert.strictEqual(
            labelByKey.get("cloud:fx_inst:ssh://dev@fx.example/repo"),
            "fx Cloud · fx Dev Host",
          );
          assert.strictEqual(
            labelByKey.get("cloud:custom_driver_inst:ssh://dev@custom.example/repo"),
            "customAgent Cloud · Custom Box",
          );

          // Moving to a Pi SSH target works end-to-end and uses Pi's model selection.
          const piOption = opts.options.find(
            (o) => o.targetKey === "cloud:pi_inst:ssh://dev@pi.example/repo",
          )!;
          const movedToPi = yield* env.handoff.start({
            threadId,
            environmentId: EnvironmentId.make(LOCAL_ENV.environmentId),
            cloudTarget: piOption.cloudTarget,
            gitSyncMode: "none",
          });
          assert.strictEqual(movedToPi.state, "departed");
          if (movedToPi.state !== "departed") return;
          assert.strictEqual(movedToPi.label, "Pi Cloud · Pi Build Box");
          const piThread = yield* env.orch.getThreadProjection(movedToPi.threadId);
          assert.strictEqual(
            piThread.thread.modelSelection.instanceId,
            ProviderInstanceId.make("pi_inst"),
          );
          assert.deepStrictEqual(piThread.thread.cloudExecution, {
            environmentId: "ssh://dev@pi.example/repo",
            label: "Pi Build Box",
          });
        }),
      ).pipe(Effect.provide(layerTestHost)),
  );

  it.live(
    "pulls a pushed Cloud branch into a fresh local worktree on Cloud -> Local and restores configured local runtimeMode",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-pull-local-" });
          const bareRemote = path.join(root, "origin.git");
          const repoPath = path.join(root, "repo");
          const cloudClone = path.join(root, "cloud-clone");

          yield* fs.makeDirectory(bareRemote);
          yield* gitCmd(bareRemote, ["init", "--bare", "--quiet", "--initial-branch=main"]);

          yield* fs.makeDirectory(repoPath);
          yield* gitCmd(repoPath, ["init", "--quiet", "--initial-branch=main"]);
          yield* fs.writeFileString(path.join(repoPath, "app.ts"), "export const v = 1;\n");
          yield* gitCmd(repoPath, ["add", "."]);
          yield* gitCmd(repoPath, ["commit", "--quiet", "-m", "init"]);
          yield* gitCmd(repoPath, ["remote", "add", "origin", bareRemote]);
          yield* gitCmd(repoPath, ["push", "--quiet", "-u", "origin", "main"]);

          // Simulate a Cloud sandbox pushing a new branch `feat/cloud-fix` to origin.
          yield* gitCmd(root, ["clone", "--quiet", bareRemote, cloudClone]);
          yield* gitCmd(cloudClone, ["checkout", "--quiet", "-b", "feat/cloud-fix"]);
          yield* fs.writeFileString(
            path.join(cloudClone, "cloud.ts"),
            "export const fromCloud = true;\n",
          );
          yield* gitCmd(cloudClone, ["add", "."]);
          yield* gitCmd(cloudClone, ["commit", "--quiet", "-m", "cloud change"]);
          yield* gitCmd(cloudClone, ["push", "--quiet", "-u", "origin", "feat/cloud-fix"]);

          const env = yield* makeServerHarness({
            repoPath,
            defaultRuntimeMode: "approval-required",
          });
          const cloudThreadId = ThreadId.make("thread:cloud-pull-1");
          yield* env.orch.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create:cloud-pull-1"),
            threadId: cloudThreadId,
            projectId: env.projectId,
            title: "Cloud fix thread",
            modelSelection: CODEX_MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feat/cloud-fix",
            worktreePath: null,
            cloudExecution: { environmentId: "env_codex_t3code", label: "t3code" },
          });
          yield* env.orch.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:msg:cloud-pull-1"),
            threadId: cloudThreadId,
            messageId: MessageId.make("msg:cloud-pull-1"),
            text: "Finished implementing cloud fix",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* idle(env.orch, cloudThreadId);

          const opts = yield* env.handoff.options(cloudThreadId);
          assert.strictEqual(opts.cloudBranch, "feat/cloud-fix");
          const backLocal = opts.options.find((o) => o.cloudTarget?.cloudExecution === null);
          assert.isDefined(backLocal);

          const pulled = yield* env.handoff.start({
            threadId: cloudThreadId,
            environmentId: EnvironmentId.make(LOCAL_ENV.environmentId),
            cloudTarget: backLocal!.cloudTarget,
            pullCloudBranch: true,
          });
          assert.strictEqual(pulled.state, "departed");
          if (pulled.state !== "departed") return;

          const localDest = yield* env.orch.getThreadProjection(pulled.threadId);
          assert.strictEqual(localDest.thread.cloudExecution, undefined);
          // Restores user's configured local default runtimeMode rather than Cloud's forced full-access.
          assert.strictEqual(localDest.thread.runtimeMode, "approval-required");
          assert.strictEqual(localDest.thread.branch, "feat/cloud-fix");
          assert.isNotNull(localDest.thread.worktreePath);
          const pulledFileExists = yield* fs.exists(
            path.join(localDest.thread.worktreePath!, "cloud.ts"),
          );
          assert.isTrue(pulledFileExists);
        }),
      ).pipe(Effect.provide(layerTestHost)),
  );

  it.live(
    "falls back cleanly to project root when pullCloudBranch names a branch not yet pushed to origin",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-pull-missing-" });
          const bareRemote = path.join(root, "origin.git");
          const repoPath = path.join(root, "repo");

          yield* fs.makeDirectory(bareRemote);
          yield* gitCmd(bareRemote, ["init", "--bare", "--quiet", "--initial-branch=main"]);
          yield* fs.makeDirectory(repoPath);
          yield* gitCmd(repoPath, ["init", "--quiet", "--initial-branch=main"]);
          yield* fs.writeFileString(path.join(repoPath, "app.ts"), "export const v = 1;\n");
          yield* gitCmd(repoPath, ["add", "."]);
          yield* gitCmd(repoPath, ["commit", "--quiet", "-m", "init"]);
          yield* gitCmd(repoPath, ["remote", "add", "origin", bareRemote]);
          yield* gitCmd(repoPath, ["push", "--quiet", "-u", "origin", "main"]);

          const env = yield* makeServerHarness({
            repoPath,
            defaultRuntimeMode: "approval-required",
          });
          const cloudThreadId = ThreadId.make("thread:cloud-missing-branch");
          yield* env.orch.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create:cloud-missing-1"),
            threadId: cloudThreadId,
            projectId: env.projectId,
            title: "Unpushed cloud branch",
            modelSelection: CODEX_MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feat/not-pushed-yet",
            worktreePath: null,
            cloudExecution: { environmentId: "env_codex_t3code", label: "t3code" },
          });
          yield* env.orch.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:msg:cloud-missing-1"),
            threadId: cloudThreadId,
            messageId: MessageId.make("msg:cloud-missing-1"),
            text: "Working on unpushed branch",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* idle(env.orch, cloudThreadId);

          const opts = yield* env.handoff.options(cloudThreadId);
          const backLocal = opts.options.find((o) => o.cloudTarget?.cloudExecution === null)!;
          const moved = yield* env.handoff.start({
            threadId: cloudThreadId,
            environmentId: EnvironmentId.make(LOCAL_ENV.environmentId),
            cloudTarget: backLocal.cloudTarget,
            pullCloudBranch: true,
          });
          assert.strictEqual(moved.state, "departed");
          if (moved.state !== "departed") return;

          const localDest = yield* env.orch.getThreadProjection(moved.threadId);
          assert.strictEqual(localDest.thread.cloudExecution, undefined);
          assert.strictEqual(localDest.thread.runtimeMode, "approval-required");
          assert.strictEqual(localDest.thread.worktreePath, null);
          assert.isTrue(
            localDest.messages.some((m) =>
              m.text.includes('Remote branch "feat/not-pushed-yet" does not exist'),
            ),
          );
        }),
      ).pipe(Effect.provide(layerTestHost)),
  );
});

import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  type EnvironmentId,
  GitRefName,
  isProviderDriverKind,
  normalizeThreadCloudExecution,
  type OrchestrationV2AppThread,
  type OrchestrationV2CloudHandoffOrigin,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadHandoff,
  type OrchestratorMcpImportedMessage,
  type ProjectId,
  PROVIDER_DISPLAY_NAMES,
  type ProviderCloudEnvironment,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
  threadCloudExecutionsEqual,
  type ThreadHandoffCloudTarget,
  ThreadHandoffError,
  type ThreadHandoffLocalGitState,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import { redactUrlCredentials } from "@t3tools/shared/cloud";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import type * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

const decodeGitRefNameOption = Schema.decodeUnknownOption(GitRefName);

export interface CloudHandoffServices {
  readonly threadImports: ThreadImportService.ThreadImportService["Service"] | undefined;
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"] | undefined;
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"] | undefined;
  readonly gitWorkflow: GitWorkflowService.GitWorkflowService["Service"] | undefined;
  readonly gitVcsDriver: GitVcsDriver.GitVcsDriver["Service"] | undefined;
}

const handoffError = (
  reason: "failed" | "refused",
  message: string,
  cause?: unknown,
): ThreadHandoffError =>
  new ThreadHandoffError({ reason, message, ...(cause === undefined ? {} : { cause }) });

const loadProviderState = (
  deps: Pick<CloudHandoffServices, "providerRegistry" | "serverSettings">,
) =>
  Effect.all([
    deps.providerRegistry
      ? deps.providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => []))
      : Effect.succeed([] as ReadonlyArray<ServerProvider>),
    deps.serverSettings
      ? deps.serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined))
      : Effect.undefined,
  ]);

export function providerSupportsCloud(
  provider: Pick<ServerProvider, "cloudCapabilities">,
): boolean {
  return provider.cloudCapabilities?.supported === true;
}

function formatCloudProviderDisplayName(driver: string, displayName?: string | null): string {
  const custom = displayName?.trim();
  const known = isProviderDriverKind(driver) ? PROVIDER_DISPLAY_NAMES[driver] : undefined;
  const base = custom || known || driver.trim() || "Provider";
  return /cloud$/i.test(base) ? base : `${base} Cloud`;
}

function readManualCloudEnvironmentsFromConfig(
  config: unknown,
): ReadonlyArray<ProviderCloudEnvironment> {
  if (typeof config !== "object" || config === null) return [];
  const raw = (config as Record<string, unknown>).cloudEnvironments;
  if (!Array.isArray(raw)) return [];
  const out: Array<ProviderCloudEnvironment> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const label = typeof record.label === "string" ? record.label.trim() : "";
    const envId = typeof record.environmentId === "string" ? record.environmentId.trim() : "";
    if (!label || !envId || seen.has(envId)) continue;
    seen.add(envId);
    const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : envId;
    out.push({ id, label, environmentId: envId });
  }
  return out;
}

/** Resolve local RuntimeMode on Cloud -> Local pull (never copies Cloud's forced full-access). */
export function resolveLocalRuntimeModeForCloudPull(
  settings: ServerSettingsValue | undefined,
  projectId: ProjectId,
): RuntimeMode {
  return settings === undefined
    ? "approval-required"
    : resolveProjectSettings(settings, projectId).settings.defaultRuntimeMode;
}

/** Derive the remote Git branch associated with a Cloud thread from provider metadata or thread.branch. */
export function resolveThreadCloudBranch(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "activeProviderThreadId" | "branch">;
  readonly providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "id" | "ownerNodeId" | "lastRunOrdinal" | "nativeMetadata">
  >;
}): typeof GitRefName.Type | undefined {
  const active =
    input.thread.activeProviderThreadId === null
      ? undefined
      : input.providerThreads.find((c) => c.id === input.thread.activeProviderThreadId);
  const latestWithBranch =
    active?.nativeMetadata?.cloudBranch !== undefined
      ? active
      : input.providerThreads
          .filter((c) => c.ownerNodeId === null && c.nativeMetadata?.cloudBranch !== undefined)
          .toSorted((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0];
  const raw = latestWithBranch?.nativeMetadata?.cloudBranch ?? input.thread.branch ?? undefined;
  return raw == null ? undefined : Option.getOrUndefined(decodeGitRefNameOption(raw));
}

export type PullCloudBranchResult =
  | {
      readonly pulled: true;
      readonly workspace: ThreadImportService.ImportedWorkspace;
      readonly remoteName: string;
      readonly branchName: string;
    }
  | { readonly pulled: false; readonly notice: string };

/** Fetch a remote Cloud branch into a fresh local worktree, falling back cleanly if unavailable. */
export const pullCloudBranchIntoLocalWorktree = Effect.fn(
  "ThreadHandoffCloud.pullCloudBranchIntoLocalWorktree",
)(function* (input: {
  readonly gitWorkflow: GitWorkflowService.GitWorkflowService["Service"] | undefined;
  readonly repoRoot: string;
  readonly cloudBranch: string;
  readonly handoffId: string;
}): Effect.fn.Return<PullCloudBranchResult> {
  const fail = (notice: string): PullCloudBranchResult => ({ pulled: false, notice });
  const gitWorkflow = input.gitWorkflow;
  if (gitWorkflow === undefined) {
    return fail(
      "Git workflow service is unavailable to fetch the Cloud branch; continuing on the project root with conversation context.",
    );
  }
  const remoteName = yield* gitWorkflow
    .resolvePrimaryRemoteName(input.repoRoot)
    .pipe(Effect.orElseSucceed(() => "origin"));
  let normalized = input.cloudBranch.trim();
  for (const prefix of ["refs/heads/", `refs/remotes/${remoteName}/`, `${remoteName}/`]) {
    if (normalized.startsWith(prefix)) {
      normalized = normalized.slice(prefix.length);
      break;
    }
  }
  const branch = Option.getOrUndefined(decodeGitRefNameOption(normalized));
  if (branch === undefined) {
    return fail(
      `Cloud branch "${input.cloudBranch}" is not a valid Git branch name; continuing on the project root.`,
    );
  }
  const fetched = yield* gitWorkflow
    .fetchRemote({ cwd: input.repoRoot, remoteName, refName: branch })
    .pipe(
      Effect.as(true),
      Effect.catch(() =>
        gitWorkflow.fetchRemote({ cwd: input.repoRoot, remoteName }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      ),
    );
  const remoteRef = Option.getOrUndefined(decodeGitRefNameOption(`${remoteName}/${branch}`));
  if (!fetched || remoteRef === undefined) {
    return fail(
      `Could not fetch branch "${branch}" from ${remoteName}; continuing on the project root with conversation context.`,
    );
  }
  const existsOnRemote = yield* gitWorkflow
    .remoteBranchExists({ cwd: input.repoRoot, remoteName, refName: branch })
    .pipe(
      Effect.catch(() =>
        gitWorkflow
          .hasCommit({ cwd: input.repoRoot, refName: remoteRef })
          .pipe(Effect.orElseSucceed(() => false)),
      ),
    );
  if (!existsOnRemote) {
    return fail(
      `Remote branch "${branch}" does not exist on ${remoteName} yet; continuing on the project root with conversation context.`,
    );
  }
  const localExists = yield* gitWorkflow
    .hasRefNamed({ cwd: input.repoRoot, refName: `refs/heads/${branch}` })
    .pipe(Effect.orElseSucceed(() => false));
  const fallbackName =
    Option.getOrUndefined(
      decodeGitRefNameOption(`${branch}-cloud-${input.handoffId.slice(0, 8)}`),
    ) ?? branch;
  const preferred = localExists ? fallbackName : branch;
  const makeWorktree = (newRefName: typeof GitRefName.Type) =>
    gitWorkflow.createWorktree({
      cwd: input.repoRoot,
      refName: remoteRef,
      newRefName,
      baseRefName: remoteRef,
      path: null,
    });
  const created = yield* makeWorktree(preferred).pipe(
    Effect.catch(() =>
      preferred === fallbackName
        ? Effect.undefined
        : makeWorktree(fallbackName).pipe(Effect.orElseSucceed(() => undefined)),
    ),
  );
  if (created === undefined) {
    return fail(
      `Fetched "${remoteRef}" but could not create a local worktree; continuing on the project root with conversation context.`,
    );
  }
  return {
    pulled: true,
    remoteName,
    branchName: created.worktree.refName,
    workspace: {
      worktreePath: created.worktree.path,
      branch: created.worktree.refName,
      undo: gitWorkflow
        .removeWorktree({ cwd: input.repoRoot, path: created.worktree.path, force: true })
        .pipe(Effect.ignore),
    },
  };
});

export const readLocalGitState = (input: {
  readonly cwd: string | undefined;
  readonly gitVcsDriver: GitVcsDriver.GitVcsDriver["Service"] | undefined;
}): Effect.Effect<ThreadHandoffLocalGitState | undefined> =>
  input.cwd === undefined || input.gitVcsDriver === undefined
    ? Effect.undefined
    : input.gitVcsDriver.statusDetailsLocal(input.cwd, { includeNumstat: false }).pipe(
        Effect.map((details): ThreadHandoffLocalGitState => {
          const hasUpstream = details.isRepo && details.hasUpstream && details.branch !== null;
          return {
            isRepo: details.isRepo,
            branch: details.isRepo ? details.branch : null,
            hasUncommittedChanges: details.isRepo && details.hasWorkingTreeChanges,
            aheadCount: hasUpstream ? details.aheadCount : 0,
            hasUpstream,
          };
        }),
        Effect.orElseSucceed(() => undefined),
      );

/** Validate a Cloud/Local handoff target and resolve its user-facing destination label. */
export const prepareCloudStartTarget = Effect.fn("ThreadHandoffCloud.prepareCloudStartTarget")(
  function* (input: {
    readonly services: Pick<
      CloudHandoffServices,
      "threadImports" | "providerRegistry" | "serverSettings"
    >;
    readonly thread: OrchestrationV2AppThread;
    readonly target: ThreadHandoffCloudTarget;
    readonly hereLabel: string;
  }) {
    if (input.services.threadImports === undefined) {
      return yield* handoffError("failed", "Thread import service is unavailable.");
    }
    const isCurrentlyCloud =
      normalizeThreadCloudExecution(input.thread.cloudExecution) !== undefined;
    if (!isCurrentlyCloud && input.target.cloudExecution === null) {
      return yield* handoffError(
        "refused",
        "This thread is already running locally on this device.",
      );
    }
    if (
      input.target.cloudExecution !== null &&
      isCurrentlyCloud &&
      input.thread.modelSelection.instanceId === input.target.instanceId &&
      threadCloudExecutionsEqual(input.thread.cloudExecution, input.target.cloudExecution)
    ) {
      return yield* handoffError(
        "refused",
        "This thread is already running in that Cloud environment.",
      );
    }
    if (input.target.cloudExecution === null) return `${input.hereLabel} (Local)`;
    const [providers, settings] = yield* loadProviderState(input.services);
    const matched = providers.find((p) => p.instanceId === input.target.instanceId);
    const instanceConfig = settings?.providerInstances?.[input.target.instanceId];
    if ((matched !== undefined && !matched.enabled) || instanceConfig?.enabled === false) {
      return yield* handoffError("refused", "That Cloud provider is disabled.");
    }
    const normalizedCloud = normalizeThreadCloudExecution(input.target.cloudExecution);
    const providerLabel = formatCloudProviderDisplayName(
      matched?.driver ?? input.target.driver,
      instanceConfig?.displayName ?? matched?.displayName,
    );
    const envId = normalizedCloud?.environmentId;
    if (!envId) return `${providerLabel} (Default)`;
    const envLabel =
      readManualCloudEnvironmentsFromConfig(instanceConfig?.config)
        .find((e) => e.environmentId === envId)
        ?.label.trim() ||
      matched?.cloudEnvironments?.find((e) => e.id.trim() === envId)?.name.trim() ||
      normalizedCloud?.label ||
      redactUrlCredentials(envId).replace(/\/$/, "");
    return `${providerLabel} · ${envLabel}`;
  },
);

export const listCloudAndLocalOptions = Effect.fn("ThreadHandoffCloud.listCloudAndLocalOptions")(
  function* (input: {
    readonly services: Pick<
      CloudHandoffServices,
      "threadImports" | "providerRegistry" | "serverSettings"
    >;
    readonly thread: OrchestrationV2AppThread;
    readonly hereId: EnvironmentId;
    readonly hereLabel: string;
  }) {
    if (input.services.threadImports === undefined) return [] as ReadonlyArray<ThreadHandoffOption>;
    const [providers, settings] = yield* loadProviderState(input.services);
    const currentCloud = normalizeThreadCloudExecution(input.thread.cloudExecution);
    const isCurrentlyCloud = currentCloud !== undefined;
    const optionsList: Array<ThreadHandoffOption> = [];
    const addOption = (targetKey: string, label: string, cloudTarget: ThreadHandoffCloudTarget) => {
      optionsList.push({
        environmentId: input.hereId,
        targetKey,
        label,
        projectId: input.thread.projectId,
        reason: null,
        cloudTarget,
      });
    };

    if (isCurrentlyCloud) {
      const preferredLocal =
        providers.find(
          (p) => p.instanceId === input.thread.modelSelection.instanceId && p.enabled,
        ) ?? providers.find((p) => p.enabled);
      const fallbackInstanceId =
        preferredLocal?.instanceId ?? input.thread.modelSelection.instanceId;
      addOption(`local:${input.hereId}`, `${input.hereLabel} (Local)`, {
        instanceId: fallbackInstanceId,
        driver:
          preferredLocal?.driver ?? settings?.providerInstances?.[fallbackInstanceId]?.driver ?? "",
        cloudExecution: null,
      });
    }

    for (const provider of providers) {
      if (!provider.enabled || !providerSupportsCloud(provider)) continue;
      const instanceConfig = settings?.providerInstances?.[provider.instanceId];
      if (instanceConfig?.enabled === false) continue;
      const providerLabel = formatCloudProviderDisplayName(
        provider.driver,
        instanceConfig?.displayName ?? provider.displayName,
      );
      const sameProvider =
        isCurrentlyCloud && input.thread.modelSelection.instanceId === provider.instanceId;
      if (
        provider.cloudCapabilities?.supportsDefaultEnvironment === true &&
        !(sameProvider && !currentCloud.environmentId)
      ) {
        addOption(`cloud:${provider.instanceId}:default`, `${providerLabel} (Default)`, {
          instanceId: provider.instanceId,
          driver: provider.driver,
          cloudExecution: {},
        });
      }
      const manualEntries = readManualCloudEnvironmentsFromConfig(instanceConfig?.config);
      const manualByEnvId = new Map(manualEntries.map((e) => [e.environmentId, e] as const));
      const seenEnvIds = new Set<string>();
      const addEnv = (
        envId: string,
        envLabel: string,
        source: "account" | "manual",
        repo?: string,
      ) => {
        if (!envId || seenEnvIds.has(envId)) return;
        seenEnvIds.add(envId);
        if (sameProvider && currentCloud.environmentId === envId) return;
        addOption(`cloud:${provider.instanceId}:${envId}`, `${providerLabel} · ${envLabel}`, {
          instanceId: provider.instanceId,
          driver: provider.driver,
          cloudExecution: { environmentId: envId, label: envLabel },
          ...(repo ? { repo } : {}),
          source,
        });
      };
      for (const synced of provider.cloudEnvironments ?? []) {
        const envId = synced.id.trim();
        addEnv(envId, manualByEnvId.get(envId)?.label ?? synced.name, "account", synced.repo);
      }
      for (const manual of manualEntries) addEnv(manual.environmentId, manual.label, "manual");
    }
    return optionsList;
  },
);

/** Execute a same-server Local ↔ Cloud or Cloud ↔ Cloud handoff departure. */
export const departCloudOrLocalHandoff = Effect.fn("ThreadHandoffCloud.departCloudOrLocalHandoff")(
  function* (input: {
    readonly services: CloudHandoffServices;
    readonly hereId: EnvironmentId;
    readonly thread: OrchestrationV2AppThread;
    readonly handoff: Extract<OrchestrationV2ThreadHandoff, { state: "departing" }> & {
      readonly cloudTarget: ThreadHandoffCloudTarget;
    };
    readonly projectWorkspaceRoot: string | undefined;
    readonly resolveCloudBranch: Effect.Effect<typeof GitRefName.Type | undefined>;
    readonly loadMessages: Effect.Effect<
      ReadonlyArray<OrchestratorMcpImportedMessage>,
      ThreadHandoffError
    >;
    readonly markConfirmingImport: Effect.Effect<void, ThreadHandoffError>;
  }) {
    const { services, thread, handoff } = input;
    if (services.threadImports === undefined) {
      return yield* handoffError("failed", "Thread import service is unavailable.");
    }
    const cwd = thread.worktreePath ?? input.projectWorkspaceRoot;
    const target = handoff.cloudTarget;
    const isMovingFromCloud = normalizeThreadCloudExecution(thread.cloudExecution) !== undefined;
    const isMovingToCloud = target.cloudExecution !== null;
    const localGit =
      !isMovingFromCloud && isMovingToCloud
        ? yield* readLocalGitState({ cwd, gitVcsDriver: services.gitVcsDriver })
        : undefined;
    const hasPendingLocalWork = Boolean(
      localGit?.isRepo &&
      (localGit.hasUncommittedChanges || localGit.aheadCount > 0 || !localGit.hasUpstream),
    );
    const shouldPushLocal = handoff.gitSyncMode === "commit_push" || handoff.gitSyncMode === "push";
    const skippedLocalGitSync =
      !isMovingFromCloud && isMovingToCloud && hasPendingLocalWork && !shouldPushLocal;

    if (
      !isMovingFromCloud &&
      isMovingToCloud &&
      shouldPushLocal &&
      handoff.confirmingImport !== true
    ) {
      if (cwd === undefined) {
        return yield* handoffError("refused", "This thread has no local folder to push from.");
      }
      if (services.gitWorkflow === undefined) {
        return yield* handoffError("failed", "Git workflow service is unavailable.");
      }
      yield* services.gitWorkflow
        .runStackedAction({
          actionId: `handoff:${handoff.handoffId}:git-sync`,
          cwd,
          action: handoff.gitSyncMode === "commit_push" ? "commit_push" : "push",
          ...(localGit?.branch ? { expectedBranch: localGit.branch } : {}),
          threadId: thread.id,
          projectId: thread.projectId,
        })
        .pipe(Effect.mapError((error) => handoffError("failed", error.message, error)));
    }

    const [messages, [providers, settings]] = yield* Effect.all([
      input.loadMessages,
      loadProviderState(services),
    ]);
    const targetCloud = normalizeThreadCloudExecution(target.cloudExecution);
    const existingCloudBranch = isMovingFromCloud
      ? (handoff.cloudBranch ?? (yield* input.resolveCloudBranch))
      : undefined;
    const pushedOrLocalBranch = Option.getOrUndefined(
      decodeGitRefNameOption(localGit?.branch ?? thread.branch ?? undefined),
    );
    const destinationCloudBranch = isMovingToCloud
      ? (existingCloudBranch ?? pushedOrLocalBranch)
      : undefined;
    const cloudHandoffOrigin: OrchestrationV2CloudHandoffOrigin | undefined = skippedLocalGitSync
      ? {
          sourceThreadId: thread.id,
          skippedLocalGitSync: true,
          ...(cwd !== undefined ? { sourceCwd: cwd } : {}),
          ...(pushedOrLocalBranch !== undefined ? { sourceBranch: pushedOrLocalBranch } : {}),
        }
      : undefined;
    const pullResult =
      isMovingFromCloud &&
      !isMovingToCloud &&
      handoff.pullCloudBranch === true &&
      existingCloudBranch !== undefined &&
      input.projectWorkspaceRoot !== undefined &&
      handoff.confirmingImport !== true
        ? yield* pullCloudBranchIntoLocalWorktree({
            gitWorkflow: services.gitWorkflow,
            repoRoot: input.projectWorkspaceRoot,
            cloudBranch: existingCloudBranch,
            handoffId: handoff.handoffId,
          })
        : undefined;
    const pullNotice =
      pullResult !== undefined && !pullResult.pulled ? ` ${pullResult.notice}` : "";
    const defaultPrompt =
      targetCloud !== undefined
        ? skippedLocalGitSync
          ? "This thread was moved from a local workspace to Cloud execution without pushing recent local Git changes. Continue with the conversation context here."
          : destinationCloudBranch !== undefined
            ? `This thread was moved to Cloud execution with its conversation and pushed Git branch "${destinationCloudBranch}". Continue where it left off.`
            : "This thread was moved to Cloud execution with its conversation and latest pushed Git branch. Continue where it left off."
        : pullResult?.pulled === true
          ? `This thread was pulled from Cloud execution into a local worktree on branch "${pullResult.branchName}" with its conversation context. Continue where it left off.`
          : `This thread was moved from Cloud execution back to this device with its conversation context.${pullNotice} Continue where it left off.`;

    const matchedTarget = providers.find((p) => p.instanceId === target.instanceId);
    const fallbackDriver = isProviderDriverKind(target.driver) ? target.driver : undefined;
    const modelSelection =
      thread.modelSelection.instanceId === target.instanceId
        ? thread.modelSelection
        : {
            instanceId: target.instanceId,
            model:
              matchedTarget?.models.find((m) => !m.isCustom)?.slug ??
              matchedTarget?.models[0]?.slug ??
              (fallbackDriver ? DEFAULT_MODEL_BY_PROVIDER[fallbackDriver] : undefined) ??
              DEFAULT_MODEL,
          };
    const runtimeMode: RuntimeMode = isMovingToCloud
      ? "full-access"
      : isMovingFromCloud
        ? resolveLocalRuntimeModeForCloudPull(settings, thread.projectId)
        : thread.runtimeMode;
    if (handoff.confirmingImport !== true) yield* input.markConfirmingImport;

    const imported = yield* services.threadImports
      .importThread({
        source: { environmentId: input.hereId, threadId: thread.id, handoffId: handoff.handoffId },
        projectId: thread.projectId,
        title: thread.title,
        modelSelection,
        runtimeMode,
        interactionMode: thread.interactionMode,
        linkOrigin: undefined,
        ...(destinationCloudBranch ? { branch: destinationCloudBranch } : {}),
        ...(targetCloud ? { cloudExecution: targetCloud } : {}),
        ...(cloudHandoffOrigin ? { cloudHandoffOrigin } : {}),
        ...(pullResult?.pulled ? { workspace: () => Effect.succeed(pullResult.workspace) } : {}),
        ...(thread.group == null ? {} : { group: thread.group }),
        messages,
        continuationPrompt: (handoff.continuationPrompt ?? defaultPrompt).slice(0, 120_000),
      })
      .pipe(Effect.mapError((cause) => handoffError("failed", cause.message, cause)));
    return {
      ...imported,
      ...(skippedLocalGitSync ? { skippedLocalGitSync: true } : {}),
      ...(isMovingToCloud && cwd !== undefined ? { sourceCwd: cwd } : {}),
      ...(isMovingToCloud && pushedOrLocalBranch !== undefined
        ? { sourceBranch: pushedOrLocalBranch }
        : {}),
    };
  },
);

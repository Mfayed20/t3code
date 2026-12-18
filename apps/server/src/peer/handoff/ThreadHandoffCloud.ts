import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  type EnvironmentId,
  GitRefName,
  isProviderDriverKind,
  normalizeThreadCloudExecution,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type ProjectId,
  PROVIDER_DISPLAY_NAMES,
  type ProviderCloudEnvironment,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
  type ThreadHandoffCloudTarget,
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

export function providerSupportsCloud(
  provider: Pick<ServerProvider, "cloudCapabilities">,
): boolean {
  return provider.cloudCapabilities?.supported === true;
}

function providerSupportsDefaultCloudEnvironment(
  provider: Pick<ServerProvider, "cloudCapabilities">,
): boolean {
  if (provider.cloudCapabilities?.supported !== true) {
    return false;
  }
  return provider.cloudCapabilities.supportsDefaultEnvironment ?? false;
}

function formatCloudProviderDisplayName(driver: string, displayName?: string | null): string {
  const custom = displayName?.trim();
  const knownName = isProviderDriverKind(driver) ? PROVIDER_DISPLAY_NAMES[driver] : undefined;
  const base = custom && custom.length > 0 ? custom : (knownName ?? (driver.trim() || "Provider"));
  return /cloud$/i.test(base) ? base : `${base} Cloud`;
}

function sanitizeCloudEnvDisplayLabel(raw: string): string {
  return redactUrlCredentials(raw).replace(/\/$/, "");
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
    const environmentId =
      typeof record.environmentId === "string" ? record.environmentId.trim() : "";
    if (!label || !environmentId || seen.has(environmentId)) continue;
    seen.add(environmentId);
    const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : environmentId;
    out.push({ id, label, environmentId });
  }
  return out;
}

/**
 * Resolve the local `RuntimeMode` when pulling a Cloud thread back to a local device or peer.
 * Never blindly copies Cloud's forced `"full-access"` onto Local.
 */
export function resolveLocalRuntimeModeForCloudPull(
  settings: ServerSettingsValue | undefined,
  projectId: ProjectId,
): RuntimeMode {
  if (settings === undefined) {
    return "approval-required";
  }
  return resolveProjectSettings(settings, projectId).settings.defaultRuntimeMode;
}

/**
 * Derive the remote Git branch associated with a Cloud thread from its active/latest root
 * provider thread metadata (`nativeMetadata.cloudBranch`) or its persisted `thread.branch`.
 */
export function resolveThreadCloudBranch(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "activeProviderThreadId" | "branch">;
  readonly providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "id" | "ownerNodeId" | "lastRunOrdinal" | "nativeMetadata">
  >;
}): typeof GitRefName.Type | undefined {
  const active =
    input.thread.activeProviderThreadId === null
      ? undefined
      : input.providerThreads.find(
          (candidate) => candidate.id === input.thread.activeProviderThreadId,
        );
  const latestWithBranch =
    active?.nativeMetadata?.cloudBranch !== undefined
      ? active
      : input.providerThreads
          .filter(
            (candidate) =>
              candidate.ownerNodeId === null && candidate.nativeMetadata?.cloudBranch !== undefined,
          )
          .toSorted((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0];
  const raw = latestWithBranch?.nativeMetadata?.cloudBranch ?? input.thread.branch ?? undefined;
  if (raw === undefined || raw === null) return undefined;
  return Option.getOrUndefined(decodeGitRefNameOption(raw));
}

export type PullCloudBranchResult =
  | {
      readonly pulled: true;
      readonly workspace: ThreadImportService.ImportedWorkspace;
      readonly remoteName: string;
      readonly branchName: string;
    }
  | {
      readonly pulled: false;
      readonly notice: string;
    };

function normalizeRemoteBranchName(rawBranch: string, remoteName: string): string {
  let trimmed = rawBranch.trim();
  if (trimmed.startsWith("refs/heads/")) {
    trimmed = trimmed.slice("refs/heads/".length);
  } else if (trimmed.startsWith(`refs/remotes/${remoteName}/`)) {
    trimmed = trimmed.slice(`refs/remotes/${remoteName}/`.length);
  } else if (trimmed.startsWith(`${remoteName}/`)) {
    trimmed = trimmed.slice(remoteName.length + 1);
  }
  return trimmed;
}

/**
 * Fetch a remote Cloud branch in `repoRoot` and check it out into a fresh local worktree.
 * Falls back cleanly with a non-fatal notice if the branch does not exist on the remote yet
 * or cannot be fetched.
 */
export const pullCloudBranchIntoLocalWorktree = Effect.fn(
  "ThreadHandoffCloud.pullCloudBranchIntoLocalWorktree",
)(function* (input: {
  readonly gitWorkflow: GitWorkflowService.GitWorkflowService["Service"] | undefined;
  readonly repoRoot: string;
  readonly cloudBranch: string;
  readonly handoffId: string;
}): Effect.fn.Return<PullCloudBranchResult> {
  if (input.gitWorkflow === undefined) {
    return {
      pulled: false,
      notice:
        "Git workflow service is unavailable to fetch the Cloud branch; continuing on the project root with conversation context.",
    };
  }
  const gitWorkflow = input.gitWorkflow;
  const remoteName = yield* gitWorkflow
    .resolvePrimaryRemoteName(input.repoRoot)
    .pipe(Effect.orElseSucceed(() => "origin"));
  const branchName = normalizeRemoteBranchName(input.cloudBranch, remoteName);
  const validBranchName = Option.getOrUndefined(decodeGitRefNameOption(branchName));
  if (validBranchName === undefined) {
    return {
      pulled: false,
      notice: `Cloud branch "${input.cloudBranch}" is not a valid Git branch name; continuing on the project root.`,
    };
  }

  // Fetch the target branch first; if the specific refspec fails, try fetching the remote before checking existence.
  const fetchedSpecific = yield* gitWorkflow
    .fetchRemote({ cwd: input.repoRoot, remoteName, refName: validBranchName })
    .pipe(
      Effect.as(true),
      Effect.catch(() =>
        gitWorkflow.fetchRemote({ cwd: input.repoRoot, remoteName }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      ),
    );
  const remoteRef = Option.getOrUndefined(
    decodeGitRefNameOption(`${remoteName}/${validBranchName}`),
  );
  if (!fetchedSpecific || remoteRef === undefined) {
    return {
      pulled: false,
      notice: `Could not fetch branch "${validBranchName}" from ${remoteName}; continuing on the project root with conversation context.`,
    };
  }

  const existsOnRemote = yield* gitWorkflow
    .remoteBranchExists({ cwd: input.repoRoot, remoteName, refName: validBranchName })
    .pipe(
      Effect.catch(() =>
        gitWorkflow
          .hasCommit({ cwd: input.repoRoot, refName: remoteRef })
          .pipe(Effect.orElseSucceed(() => false)),
      ),
    );
  if (!existsOnRemote) {
    return {
      pulled: false,
      notice: `Remote branch "${validBranchName}" does not exist on ${remoteName} yet; continuing on the project root with conversation context.`,
    };
  }

  const localBranchExists = yield* gitWorkflow
    .hasRefNamed({ cwd: input.repoRoot, refName: `refs/heads/${validBranchName}` })
    .pipe(Effect.orElseSucceed(() => false));
  const fallbackLocalName =
    Option.getOrUndefined(
      decodeGitRefNameOption(`${validBranchName}-cloud-${input.handoffId.slice(0, 8)}`),
    ) ?? validBranchName;
  const preferredLocalBranch = localBranchExists ? fallbackLocalName : validBranchName;

  const created = yield* gitWorkflow
    .createWorktree({
      cwd: input.repoRoot,
      refName: remoteRef,
      newRefName: preferredLocalBranch,
      baseRefName: remoteRef,
      path: null,
    })
    .pipe(
      Effect.catch(() =>
        preferredLocalBranch === fallbackLocalName
          ? Effect.undefined
          : gitWorkflow
              .createWorktree({
                cwd: input.repoRoot,
                refName: remoteRef,
                newRefName: fallbackLocalName,
                baseRefName: remoteRef,
                path: null,
              })
              .pipe(Effect.orElseSucceed(() => undefined)),
      ),
    );
  if (created === undefined) {
    return {
      pulled: false,
      notice: `Fetched "${remoteRef}" but could not create a local worktree; continuing on the project root with conversation context.`,
    };
  }

  return {
    pulled: true,
    remoteName,
    branchName: created.worktree.refName,
    workspace: {
      worktreePath: created.worktree.path,
      branch: created.worktree.refName,
      undo: gitWorkflow
        .removeWorktree({
          cwd: input.repoRoot,
          path: created.worktree.path,
          force: true,
        })
        .pipe(Effect.ignore),
    },
  };
});

export const readLocalGitState = (input: {
  readonly cwd: string | undefined;
  readonly gitVcsDriver: GitVcsDriver.GitVcsDriver["Service"] | undefined;
}): Effect.Effect<ThreadHandoffLocalGitState | undefined> => {
  if (input.cwd === undefined || input.gitVcsDriver === undefined) {
    return Effect.undefined;
  }
  const { cwd, gitVcsDriver } = input;
  return gitVcsDriver.statusDetailsLocal(cwd, { includeNumstat: false }).pipe(
    Effect.map((details): ThreadHandoffLocalGitState => {
      if (!details.isRepo) {
        return {
          isRepo: false,
          branch: null,
          hasUncommittedChanges: false,
          aheadCount: 0,
          hasUpstream: false,
        };
      }
      const hasUpstream = details.hasUpstream && details.branch !== null;
      return {
        isRepo: true,
        branch: details.branch,
        hasUncommittedChanges: details.hasWorkingTreeChanges,
        aheadCount: hasUpstream ? details.aheadCount : 0,
        hasUpstream,
      };
    }),
    Effect.orElseSucceed(() => undefined),
  );
};

export const resolveCloudTargetLabel = Effect.fn("ThreadHandoffCloud.resolveCloudTargetLabel")(
  function* (input: {
    readonly target: ThreadHandoffCloudTarget;
    readonly hereLabel: string;
    readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"] | undefined;
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"] | undefined;
  }) {
    if (input.target.cloudExecution === null) {
      return `${input.hereLabel} (Local)`;
    }
    const normalizedCloud = normalizeThreadCloudExecution(input.target.cloudExecution);
    const [providers, settings] = yield* Effect.all([
      input.providerRegistry
        ? input.providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => []))
        : Effect.succeed([] as ReadonlyArray<ServerProvider>),
      input.serverSettings
        ? input.serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined))
        : Effect.undefined,
    ]);
    const matchedProvider = providers.find(
      (provider) => provider.instanceId === input.target.instanceId,
    );
    const instanceConfig = settings?.providerInstances?.[input.target.instanceId];
    const providerLabel = formatCloudProviderDisplayName(
      matchedProvider?.driver ?? input.target.driver,
      instanceConfig?.displayName ?? matchedProvider?.displayName,
    );
    const envId = normalizedCloud?.environmentId;
    if (!envId) {
      return `${providerLabel} (Default)`;
    }
    const manualLabel = readManualCloudEnvironmentsFromConfig(instanceConfig?.config)
      .find((entry) => entry.environmentId === envId)
      ?.label.trim();
    const syncedLabel = matchedProvider?.cloudEnvironments
      ?.find((entry) => entry.id.trim() === envId)
      ?.name.trim();
    const envLabel =
      manualLabel || syncedLabel || normalizedCloud?.label || sanitizeCloudEnvDisplayLabel(envId);
    return `${providerLabel} · ${envLabel}`;
  },
);

export const resolveTargetModelSelection = Effect.fn(
  "ThreadHandoffCloud.resolveTargetModelSelection",
)(function* (input: {
  readonly thread: OrchestrationV2AppThread;
  readonly target: ThreadHandoffCloudTarget;
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"] | undefined;
}) {
  if (input.thread.modelSelection.instanceId === input.target.instanceId) {
    return input.thread.modelSelection;
  }
  const providers = input.providerRegistry
    ? yield* input.providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => []))
    : [];
  const matched = providers.find((provider) => provider.instanceId === input.target.instanceId);
  const firstModel =
    matched?.models.find((model) => !model.isCustom)?.slug ?? matched?.models[0]?.slug;
  const fallbackDriver = isProviderDriverKind(input.target.driver)
    ? input.target.driver
    : undefined;
  const model =
    firstModel ??
    (fallbackDriver ? DEFAULT_MODEL_BY_PROVIDER[fallbackDriver] : undefined) ??
    DEFAULT_MODEL;
  return {
    instanceId: input.target.instanceId,
    model,
  };
});

export const listCloudAndLocalOptions = Effect.fn("ThreadHandoffCloud.listCloudAndLocalOptions")(
  function* (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly hereId: EnvironmentId;
    readonly hereLabel: string;
    readonly threadImportsAvailable: boolean;
    readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"] | undefined;
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"] | undefined;
  }) {
    if (!input.threadImportsAvailable) {
      return [] as ReadonlyArray<ThreadHandoffOption>;
    }
    const [providers, settings] = yield* Effect.all([
      input.providerRegistry
        ? input.providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => []))
        : Effect.succeed([] as ReadonlyArray<ServerProvider>),
      input.serverSettings
        ? input.serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined))
        : Effect.undefined,
    ]);
    const currentCloud = normalizeThreadCloudExecution(input.thread.cloudExecution);
    const isCurrentlyCloud = currentCloud !== undefined;
    const optionsList: Array<ThreadHandoffOption> = [];

    if (isCurrentlyCloud) {
      const preferredLocalProvider =
        providers.find(
          (provider) =>
            provider.instanceId === input.thread.modelSelection.instanceId && provider.enabled,
        ) ?? providers.find((provider) => provider.enabled);
      const fallbackInstanceId =
        preferredLocalProvider?.instanceId ?? input.thread.modelSelection.instanceId;
      const fallbackDriver =
        preferredLocalProvider?.driver ??
        settings?.providerInstances?.[fallbackInstanceId]?.driver ??
        "codex";
      optionsList.push({
        environmentId: input.hereId,
        targetKey: `local:${input.hereId}`,
        label: `${input.hereLabel} (Local)`,
        projectId: input.thread.projectId,
        reason: null,
        cloudTarget: {
          instanceId: fallbackInstanceId,
          driver: fallbackDriver,
          cloudExecution: null,
        },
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

      if (providerSupportsDefaultCloudEnvironment(provider)) {
        const isDefaultCurrent =
          isCurrentlyCloud &&
          input.thread.modelSelection.instanceId === provider.instanceId &&
          !currentCloud.environmentId;
        if (!isDefaultCurrent) {
          optionsList.push({
            environmentId: input.hereId,
            targetKey: `cloud:${provider.instanceId}:default`,
            label: `${providerLabel} (Default)`,
            projectId: input.thread.projectId,
            reason: null,
            cloudTarget: {
              instanceId: provider.instanceId,
              driver: provider.driver,
              cloudExecution: {},
            },
          });
        }
      }

      const manualEntries = readManualCloudEnvironmentsFromConfig(instanceConfig?.config);
      const manualByEnvId = new Map(
        manualEntries.map((entry) => [entry.environmentId, entry] as const),
      );
      const seenEnvIds = new Set<string>();

      for (const synced of provider.cloudEnvironments ?? []) {
        const envId = synced.id.trim();
        if (!envId || seenEnvIds.has(envId)) continue;
        seenEnvIds.add(envId);
        const manualOverride = manualByEnvId.get(envId);
        const envLabel = manualOverride?.label ?? synced.name;
        const isCurrentEnv =
          isCurrentlyCloud &&
          input.thread.modelSelection.instanceId === provider.instanceId &&
          currentCloud.environmentId === envId;
        if (isCurrentEnv) continue;
        optionsList.push({
          environmentId: input.hereId,
          targetKey: `cloud:${provider.instanceId}:${envId}`,
          label: `${providerLabel} · ${envLabel}`,
          projectId: input.thread.projectId,
          reason: null,
          cloudTarget: {
            instanceId: provider.instanceId,
            driver: provider.driver,
            cloudExecution: {
              environmentId: envId,
              label: envLabel,
            },
            ...(synced.repo ? { repo: synced.repo } : {}),
            source: "account",
          },
        });
      }

      for (const manual of manualEntries) {
        if (seenEnvIds.has(manual.environmentId)) continue;
        seenEnvIds.add(manual.environmentId);
        const isCurrentEnv =
          isCurrentlyCloud &&
          input.thread.modelSelection.instanceId === provider.instanceId &&
          currentCloud.environmentId === manual.environmentId;
        if (isCurrentEnv) continue;
        optionsList.push({
          environmentId: input.hereId,
          targetKey: `cloud:${provider.instanceId}:${manual.environmentId}`,
          label: `${providerLabel} · ${manual.label}`,
          projectId: input.thread.projectId,
          reason: null,
          cloudTarget: {
            instanceId: provider.instanceId,
            driver: provider.driver,
            cloudExecution: {
              environmentId: manual.environmentId,
              label: manual.label,
            },
            source: "manual",
          },
        });
      }
    }

    return optionsList;
  },
);

import {
  areCloudExecutionsEqual,
  cloudProviderDisplayName,
  formatCloudExecutionLabel,
  mergeProviderCloudEnvironments,
  normalizeCloudExecution,
  readProviderCloudEnvironments,
  resolveCloudSessionUrl,
  supportsCloudExecution,
  type CloudEnvironmentProjectContext,
} from "@t3tools/client-runtime/cloud-environments";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
  ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import type {
  EnvironmentId,
  ModelSelection,
  RuntimeMode,
  ServerProvider,
  ThreadCloudExecution,
  UnifiedSettings,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { useState, type Dispatch, type SetStateAction } from "react";

import {
  composerTargetKey,
  useComposerDraftStore,
  type ComposerThreadTarget,
  type DraftId,
  type DraftSessionState,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { MessageResolver } from "../../i18n/messages";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { CloudRunTarget } from "../BranchToolbar.logic";
import { cancelHeldComposerSend } from "./preparingComposerImages";

export function formatWebCloudProviderLabel(
  driver: string | null | undefined,
  displayName: string | null | undefined,
  resolve: MessageResolver,
): string {
  const baseName = cloudProviderDisplayName(driver, displayName) ?? resolve(msg("Provider"));
  return /cloud$/i.test(baseName) ? baseName : resolve(msg`${{ name: baseName }} Cloud`);
}

interface UseCloudExecutionInput {
  readonly environmentId: EnvironmentId;
  readonly providerEnvironmentId: EnvironmentId | undefined;
  readonly routeThreadKey: string;
  readonly isServerThread: boolean;
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadShell: EnvironmentThreadShell | null | undefined;
  readonly serverProjection: ThreadStructure | null;
  readonly activeProject: EnvironmentProject | null;
  readonly providerSettings: UnifiedSettings;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly selectedProviderEntry: ProviderInstanceEntry | undefined;
  readonly activeProviderStatus: ServerProvider | null;
  readonly resolvedPinnedCloudExecution: ThreadCloudExecution | null;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly composerCloudExecution: ThreadCloudExecution | null;
  readonly composerCloudExecutionExplicit: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly canOperateThread: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly machineLocked: boolean;
  readonly supportsProviderSwitchingViaHandoff: boolean;
  readonly setMultipleModelSelections: Dispatch<
    SetStateAction<ReadonlyArray<ModelSelection> | null>
  >;
  readonly scheduleComposerFocus: () => void;
}

function deriveEffectiveServerCloudExecution(
  serverProjection: ThreadStructure | null,
  activeThread: EnvironmentThreadShell | undefined,
): ThreadCloudExecution | null {
  const pendingCloudRun = serverProjection?.runs.findLast(
    (run) =>
      run.status !== "rolled_back" &&
      (run.status === "queued" || run.status === "preparing" || run.status === "starting") &&
      run.targetCloudExecution !== undefined,
  );
  if (pendingCloudRun !== undefined) {
    return normalizeCloudExecution(pendingCloudRun.targetCloudExecution ?? null);
  }
  if (serverProjection !== null) {
    return normalizeCloudExecution(serverProjection.thread.cloudExecution ?? null);
  }
  return normalizeCloudExecution(activeThread?.cloudExecution ?? null);
}

export function useCloudExecution(input: UseCloudExecutionInput) {
  const {
    environmentId,
    providerEnvironmentId,
    routeThreadKey,
    isServerThread,
    draftId,
    draftThread,
    activeThread,
    activeThreadShell,
    serverProjection,
    activeProject,
    providerSettings,
    providerInstanceEntries,
    selectedProviderEntry,
    activeProviderStatus,
    resolvedPinnedCloudExecution,
    composerDraftTarget,
    composerCloudExecution,
    composerCloudExecutionExplicit,
    runtimeMode,
    canOperateThread,
    activeEnvironmentUnavailable,
    machineLocked,
    supportsProviderSwitchingViaHandoff,
    setMultipleModelSelections,
    scheduleComposerFocus,
  } = input;

  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const setComposerCloudExecution = useComposerDraftStore(
    (store) => store.setComposerCloudExecution,
  );
  const clearComposerCloudExecution = useComposerDraftStore(
    (store) => store.clearComposerCloudExecution,
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);

  const [dispatchedCloudSwitch, setDispatchedCloudSwitch] = useState<{
    readonly threadKey: string;
    readonly target: ThreadCloudExecution | null;
  } | null>(null);

  const cloudProviderTargetEnvironmentId = providerEnvironmentId ?? environmentId;
  const rawCloudExecution = isServerThread
    ? (activeThread?.cloudExecution ?? null)
    : (draftThread?.cloudExecution ?? resolvedPinnedCloudExecution ?? null);
  const selectedSupportsCloud =
    selectedProviderEntry !== undefined &&
    supportsCloudExecution(activeProviderStatus?.cloudCapabilities);

  const activeCloudProjectContext: CloudEnvironmentProjectContext | null = activeProject
    ? {
        workspaceRoot: activeProject.workspaceRoot,
        title: activeProject.title,
        repositoryIdentity: activeProject.repositoryIdentity,
      }
    : null;

  const buildCloudRunTargetForEntry = (
    entry: ProviderInstanceEntry,
  ): CloudRunTarget | undefined => {
    const capabilities = entry.snapshot?.cloudCapabilities;
    if (!supportsCloudExecution(capabilities)) return undefined;
    const manualEnvs = Object.hasOwn(providerSettings.providerInstances, entry.instanceId)
      ? readProviderCloudEnvironments(providerSettings.providerInstances[entry.instanceId]?.config)
      : [];
    return {
      instanceId: entry.instanceId,
      driver: entry.driverKind,
      providerLabel: formatWebCloudProviderLabel(entry.driverKind, entry.displayName, messages),
      ...(capabilities ? { cloudCapabilities: capabilities } : {}),
      projectContext: activeCloudProjectContext,
      environments: mergeProviderCloudEnvironments(entry.snapshot?.cloudEnvironments, manualEnvs),
    };
  };

  const cloudRunTarget: CloudRunTarget | undefined =
    selectedProviderEntry && selectedSupportsCloud
      ? buildCloudRunTargetForEntry(selectedProviderEntry)
      : undefined;

  const additionalCloudRunTargets: ReadonlyArray<CloudRunTarget> =
    !isServerThread || supportsProviderSwitchingViaHandoff
      ? providerInstanceEntries.flatMap((entry) => {
          if (!entry.enabled || entry.instanceId === selectedProviderEntry?.instanceId) {
            return [];
          }
          const target = buildCloudRunTargetForEntry(entry);
          return target ? [target] : [];
        })
      : [];

  const projectionServerCloudExecution = deriveEffectiveServerCloudExecution(
    serverProjection,
    activeThread,
  );
  const optimisticSwitchActive =
    isServerThread &&
    dispatchedCloudSwitch !== null &&
    dispatchedCloudSwitch.threadKey === routeThreadKey &&
    !areCloudExecutionsEqual(projectionServerCloudExecution, dispatchedCloudSwitch.target);
  const serverCloudExecution = optimisticSwitchActive
    ? dispatchedCloudSwitch.target
    : projectionServerCloudExecution;

  const activeProviderThread = serverProjection?.providerThreads.find(
    (thread) => thread.id === serverProjection.thread.activeProviderThreadId,
  );
  const activeCloudNativeSessionUrl =
    activeProviderThread?.nativeMetadata?.cloudSessionUrl?.trim() || null;

  const activeCloudExecution: ThreadCloudExecution | null = isServerThread
    ? composerCloudExecutionExplicit
      ? composerCloudExecution !== null &&
        (selectedProviderEntry === undefined || selectedSupportsCloud)
        ? normalizeCloudExecution(composerCloudExecution)
        : null
      : serverCloudExecution
    : rawCloudExecution !== null && (selectedProviderEntry === undefined || selectedSupportsCloud)
      ? normalizeCloudExecution(rawCloudExecution)
      : null;

  const pendingCloudExecutionChanged =
    isServerThread && !areCloudExecutionsEqual(serverCloudExecution, activeCloudExecution);
  const isCloudExecution = activeCloudExecution !== null;
  const effectiveRuntimeMode: RuntimeMode = isCloudExecution ? "full-access" : runtimeMode;
  const activeCloudSessionUrl =
    isServerThread && isCloudExecution
      ? resolveCloudSessionUrl(
          cloudRunTarget
            ? {
                cloudCapabilities: cloudRunTarget.cloudCapabilities,
                cloudEnvironments: cloudRunTarget.environments,
              }
            : null,
          activeCloudExecution,
          activeCloudNativeSessionUrl,
        )
      : null;

  const canChangeCloudExecution = isServerThread
    ? canOperateThread &&
      !activeEnvironmentUnavailable &&
      !threadHandoffClosesComposer(activeThreadShell?.handoff) &&
      (cloudRunTarget !== undefined ||
        additionalCloudRunTargets.length > 0 ||
        serverCloudExecution !== null)
    : (cloudRunTarget !== undefined || additionalCloudRunTargets.length > 0) &&
      !machineLocked &&
      draftId !== null &&
      !draftThread?.promotedTo;

  const activeCloudTargetLabel = activeCloudExecution
    ? formatCloudExecutionLabel(
        cloudRunTarget?.providerLabel ?? gt`Cloud`,
        activeCloudExecution,
        cloudRunTarget?.environments,
      )
    : gt`Cloud`;

  const onCloudSwitchDispatched = (nextCloudExecution: ThreadCloudExecution | null) => {
    setDispatchedCloudSwitch({
      threadKey: routeThreadKey,
      target: normalizeCloudExecution(nextCloudExecution),
    });
  };
  const onCloudSwitchDispatchedStable = useStableCallback(onCloudSwitchDispatched);

  const onCloudExecutionChange = (nextCloudExecution: ThreadCloudExecution | null) => {
    if (!canChangeCloudExecution) return;
    cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
    if (isServerThread) {
      if (areCloudExecutionsEqual(serverCloudExecution, nextCloudExecution)) {
        clearComposerCloudExecution(composerDraftTarget);
      } else {
        setComposerCloudExecution(composerDraftTarget, nextCloudExecution);
      }
      scheduleComposerFocus();
      return;
    }
    if (!draftId || machineLocked || draftThread?.promotedTo) return;
    if (nextCloudExecution !== null) {
      setMultipleModelSelections(null);
      setDraftThreadContext(composerDraftTarget, {
        cloudExecution: nextCloudExecution,
        cloudExecutionExplicit: true,
        ...(draftThread?.environmentSelection === "auto"
          ? { environmentSelection: "manual", loadBalancedEnvironmentId: null }
          : {}),
      });
    } else {
      setDraftThreadContext(composerDraftTarget, {
        cloudExecution: null,
        cloudExecutionExplicit: true,
      });
    }
    scheduleComposerFocus();
  };
  const onCloudExecutionChangeStable = useStableCallback(onCloudExecutionChange);

  const onManageCloudEnvironments = () => {
    void navigate({
      to: "/settings/providers",
      search: {
        environmentId: cloudProviderTargetEnvironmentId,
        ...(cloudRunTarget ? { instanceId: cloudRunTarget.instanceId } : {}),
      },
    });
  };
  const onManageCloudEnvironmentsStable = useStableCallback(onManageCloudEnvironments);

  return {
    cloudRunTarget,
    additionalCloudRunTargets,
    serverCloudExecution,
    activeCloudExecution,
    pendingCloudExecutionChanged,
    isCloudExecution,
    effectiveRuntimeMode,
    canChangeCloudExecution,
    activeCloudSessionUrl,
    activeCloudNativeSessionUrl,
    activeCloudTargetLabel,
    onCloudExecutionChangeStable,
    onCloudSwitchDispatchedStable,
    onManageCloudEnvironmentsStable,
  };
}

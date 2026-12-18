import { useAtomValue } from "@effect/atom-react";
import {
  areCloudExecutionsEqual,
  formatCloudExecutionLabel,
  getCloudEnvironmentPortalUrl,
  getCloudProviderLabel,
  mergeProviderCloudEnvironments,
  normalizeCloudExecution,
  providerHasSettingsField,
  readProviderCloudEnvironments,
  readProviderConfigStringField,
  resolveCloudSessionUrl,
  supportsCloudExecution,
  type CloudEnvironmentProjectContext,
} from "@t3tools/client-runtime/cloud-environments";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
  ThreadStructure,
} from "@t3tools/client-runtime/state/shell";
import {
  AuthSettingsWriteScope,
  ProviderDriverKind,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceConfig,
  type RuntimeMode,
  type ServerProvider,
  type ThreadCloudExecution,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useState, type Dispatch, type SetStateAction } from "react";

import {
  composerTargetKey,
  useComposerDraftStore,
  type ComposerThreadTarget,
  type DraftId,
  type DraftSessionState,
} from "../../composerDraftStore";
import { usePersistEnvironmentProviderInstanceMutation } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { randomUUID } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import type { CloudRunTarget } from "../BranchToolbar.logic";
import { buildProviderInstanceUpdatePatch } from "../settings/SettingsPanels.logic";
import { toastManager } from "../ui/toast";
import { cancelHeldComposerSend } from "./preparingComposerImages";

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
  readonly onClearCloudGitSyncSkipped?: () => void;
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
    onClearCloudGitSyncSkipped,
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
  const [createDialogThreadKey, setCreateDialogThreadKey] = useState<string | null>(null);

  const cloudProviderTargetEnvironmentId = providerEnvironmentId ?? environmentId;
  const persistCloudProviderInstance = usePersistEnvironmentProviderInstanceMutation(
    cloudProviderTargetEnvironmentId,
  );
  const canWriteCloudProviderSettings = useEnvironmentScope(
    cloudProviderTargetEnvironmentId,
    AuthSettingsWriteScope,
  );
  const canListCloudEnvironments = useAtomValue(
    serverEnvironment.listCloudEnvironments.permissionAtom(cloudProviderTargetEnvironmentId),
  );
  const canCreateCloudEnvironmentRpc = useAtomValue(
    serverEnvironment.createCloudEnvironment.permissionAtom(cloudProviderTargetEnvironmentId),
  );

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
      providerLabel: getCloudProviderLabel(entry.driverKind, entry.displayName, messages),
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

  const selectedDefaultServerUrl =
    selectedProviderEntry !== undefined &&
    providerHasSettingsField(selectedProviderEntry.driverKind, "serverUrl") &&
    Object.hasOwn(providerSettings.providerInstances, selectedProviderEntry.instanceId)
      ? readProviderConfigStringField(
          providerSettings.providerInstances[selectedProviderEntry.instanceId]?.config,
          "serverUrl",
        )
      : "";

  const activeCloudSessionUrl =
    isServerThread && serverCloudExecution !== null
      ? resolveCloudSessionUrl(
          selectedProviderEntry
            ? {
                cloudCapabilities: activeProviderStatus?.cloudCapabilities,
                cloudEnvironments:
                  cloudRunTarget?.environments ?? activeProviderStatus?.cloudEnvironments,
                ...(selectedDefaultServerUrl ? { defaultServerUrl: selectedDefaultServerUrl } : {}),
              }
            : null,
          serverCloudExecution,
          activeCloudNativeSessionUrl,
        )
      : null;

  const activeCloudPortalUrl = getCloudEnvironmentPortalUrl({
    cloudEnvironments: activeProviderStatus?.cloudEnvironments,
    documentationUrl: activeProviderStatus?.setup?.documentationUrl,
  });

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

  const canOpenCreateCloudEnvironment =
    canChangeCloudExecution &&
    cloudRunTarget !== undefined &&
    (canCreateCloudEnvironmentRpc || canListCloudEnvironments || canWriteCloudProviderSettings);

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
    if (nextCloudExecution === null) {
      onClearCloudGitSyncSkipped?.();
    }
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

  const createCloudEnvDialogOpen = createDialogThreadKey === routeThreadKey;
  const setCreateCloudEnvDialogOpen = (open: boolean) => {
    setCreateDialogThreadKey(open ? routeThreadKey : null);
  };
  const setCreateCloudEnvDialogOpenStable = useStableCallback(setCreateCloudEnvDialogOpen);

  const onCreateCloudEnvironmentStable = useStableCallback(() => {
    if (!canOpenCreateCloudEnvironment) return;
    setCreateDialogThreadKey(routeThreadKey);
  });

  const onLinkManualCloudEnvironmentStable = useStableCallback(
    async ({
      label,
      environmentId: targetEnvId,
    }: {
      readonly label: string;
      readonly environmentId: string;
    }) => {
      if (!cloudRunTarget || !canWriteCloudProviderSettings) return false;
      const trimmedLabel = label.trim();
      const trimmedEnvId = targetEnvId.trim();
      if (!trimmedLabel || !trimmedEnvId) return false;
      const existingInstance = Object.hasOwn(
        providerSettings.providerInstances,
        cloudRunTarget.instanceId,
      )
        ? providerSettings.providerInstances[cloudRunTarget.instanceId]
        : undefined;
      const currentEnvs = readProviderCloudEnvironments(existingInstance?.config);
      const existingIndex = currentEnvs.findIndex((entry) => entry.environmentId === trimmedEnvId);
      const nextEnvs =
        existingIndex >= 0
          ? currentEnvs.map((entry, index) =>
              index === existingIndex ? { ...entry, label: trimmedLabel } : entry,
            )
          : [
              ...currentEnvs,
              { id: randomUUID(), label: trimmedLabel, environmentId: trimmedEnvId },
            ];
      const baseConfig =
        typeof existingInstance?.config === "object" &&
        existingInstance.config !== null &&
        !Array.isArray(existingInstance.config)
          ? (existingInstance.config as Record<string, unknown>)
          : {};
      const nextInstance: ProviderInstanceConfig = {
        ...(existingInstance ?? { driver: ProviderDriverKind.make(cloudRunTarget.driver) }),
        config: {
          ...baseConfig,
          cloudEnvironments: nextEnvs,
        },
      };
      const { providerInstances: _providerInstances, ...patch } = buildProviderInstanceUpdatePatch({
        settings: providerSettings,
        instanceId: cloudRunTarget.instanceId,
        instance: nextInstance,
      });
      const result = await persistCloudProviderInstance(
        { operation: "upsert", instanceId: cloudRunTarget.instanceId, instance: nextInstance },
        patch,
      );
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not link cloud environment`,
          description:
            thrownErrorMessage(error, messages) ??
            gt`Failed to save cloud environment to provider settings.`,
        });
        return false;
      }
      return result._tag === "Success";
    },
  );

  return {
    cloudProviderTargetEnvironmentId,
    cloudRunTarget,
    additionalCloudRunTargets,
    serverCloudExecution,
    activeCloudExecution,
    pendingCloudExecutionChanged,
    isCloudExecution,
    effectiveRuntimeMode,
    canChangeCloudExecution,
    canWriteCloudProviderSettings,
    canOpenCreateCloudEnvironment,
    activeCloudSessionUrl,
    activeCloudNativeSessionUrl,
    activeCloudPortalUrl,
    activeCloudTargetLabel,
    createCloudEnvDialogOpen,
    setCreateCloudEnvDialogOpenStable,
    onCloudExecutionChangeStable,
    onCloudSwitchDispatchedStable,
    onCreateCloudEnvironmentStable,
    onManageCloudEnvironmentsStable,
    onLinkManualCloudEnvironmentStable,
  };
}

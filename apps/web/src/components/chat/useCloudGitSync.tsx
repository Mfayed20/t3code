import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadCloudExecution, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CloudUploadIcon } from "lucide-react";
import { useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { randomUUID } from "../../lib/utils";
import { useGitStackedAction } from "../../state/sourceControlActions";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

interface SkippedCloudGitSyncEntry {
  readonly cwd: string;
  readonly branch: string | null;
  readonly hasUncommittedChanges: boolean;
  readonly targetLabel: string;
}

interface PendingCloudSyncConfirmation {
  readonly threadKey: string;
  readonly resolve: (proceed: boolean) => void;
}

interface UseCloudGitSyncInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly isServerThread: boolean;
  readonly activeThreadId: ThreadId | null;
  readonly activeProjectId: ProjectId | undefined;
  readonly serverCloudExecution: ThreadCloudExecution | null;
  readonly activeCloudExecution: ThreadCloudExecution | null;
  readonly activeCloudTargetLabel: string;
  readonly gitStatusCwd: string | null;
  readonly gitIsRepo: boolean;
  readonly gitBranch: string | null;
  readonly hasWorkingTreeChanges: boolean;
  readonly aheadCount: number;
  readonly hasUpstream: boolean;
  readonly onRefreshGitStatus: () => void;
  readonly onSwitchBackToLocal: () => void;
}

export function useCloudGitSync(input: UseCloudGitSyncInput) {
  const {
    environmentId,
    routeThreadKey,
    isServerThread,
    activeThreadId,
    activeProjectId,
    serverCloudExecution,
    activeCloudExecution,
    activeCloudTargetLabel,
    gitStatusCwd,
    gitIsRepo,
    gitBranch,
    hasWorkingTreeChanges,
    aheadCount,
    hasUpstream,
    onRefreshGitStatus,
    onSwitchBackToLocal,
  } = input;

  const gt = useGT();
  const [cloudGitSyncSkippedByThreadKey, setCloudGitSyncSkippedByThreadKey] = useState<
    Record<string, SkippedCloudGitSyncEntry>
  >({});
  const [pendingConfirmation, setPendingConfirmation] =
    useState<PendingCloudSyncConfirmation | null>(null);

  const skippedCloudGitSync =
    activeCloudExecution !== null ? cloudGitSyncSkippedByThreadKey[routeThreadKey] : undefined;
  const needsCloudGitSyncCheck =
    activeCloudExecution !== null && (!isServerThread || serverCloudExecution === null);
  const hasUnpushedLocalWork =
    gitIsRepo && (hasWorkingTreeChanges || aheadCount > 0 || !hasUpstream);
  const cloudSyncCwd = skippedCloudGitSync?.cwd ?? gitStatusCwd;
  const cloudBannerGitAction = useGitStackedAction({
    environmentId,
    cwd: cloudSyncCwd,
  });

  const clearSkippedForCurrentThread = () => {
    setCloudGitSyncSkippedByThreadKey((current) => {
      if (!(routeThreadKey in current)) return current;
      const next = { ...current };
      delete next[routeThreadKey];
      return next;
    });
  };
  const clearSkippedForCurrentThreadStable = useStableCallback(clearSkippedForCurrentThread);

  const handlePushCloudBannerChanges = useStableCallback(
    async (action: "commit_push" | "push", expectedBranch?: string | null) => {
      if (!cloudSyncCwd || cloudBannerGitAction.isPending) return;
      const result = await cloudBannerGitAction.run({
        actionId: `cloud-banner-git-sync:${randomUUID()}`,
        action,
        ...(expectedBranch ? { expectedBranch } : {}),
        ...(activeThreadId ? { threadId: activeThreadId } : {}),
        ...(activeProjectId ? { projectId: activeProjectId } : {}),
      });
      if (result._tag === "Success") {
        clearSkippedForCurrentThread();
        onRefreshGitStatus();
        toastManager.add({
          type: "success",
          title: gt`Pushed local changes`,
          description: gt`Your Cloud session will see the updated remote branch.`,
        });
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not push local changes`,
        description: error instanceof Error ? error.message : gt`Could not push local Git changes.`,
      });
    },
  );

  const confirmCloudGitSync = (): Promise<boolean> => {
    if (
      !needsCloudGitSyncCheck ||
      !hasUnpushedLocalWork ||
      gitStatusCwd === null ||
      skippedCloudGitSync !== undefined
    ) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      setPendingConfirmation((current) => {
        current?.resolve(false);
        return { threadKey: routeThreadKey, resolve };
      });
    });
  };
  const confirmCloudGitSyncStable = useStableCallback(confirmCloudGitSync);

  const cloudGitSyncDialogOpen = pendingConfirmation?.threadKey === routeThreadKey;

  const onDialogOpenChange = (open: boolean) => {
    if (!open) {
      setPendingConfirmation((current) => {
        if (current?.threadKey === routeThreadKey) {
          current.resolve(false);
          return null;
        }
        return current;
      });
    }
  };
  const onDialogOpenChangeStable = useStableCallback(onDialogOpenChange);

  const onPushAndSend = () => {
    const pending = pendingConfirmation?.threadKey === routeThreadKey ? pendingConfirmation : null;
    setPendingConfirmation(null);
    clearSkippedForCurrentThread();
    onRefreshGitStatus();
    pending?.resolve(true);
  };
  const onPushAndSendStable = useStableCallback(onPushAndSend);

  const onSendWithoutPush = () => {
    const pending = pendingConfirmation?.threadKey === routeThreadKey ? pendingConfirmation : null;
    setPendingConfirmation(null);
    if (gitStatusCwd !== null) {
      setCloudGitSyncSkippedByThreadKey((current) => ({
        ...current,
        [routeThreadKey]: {
          cwd: gitStatusCwd,
          branch: gitBranch,
          hasUncommittedChanges: hasWorkingTreeChanges,
          targetLabel: activeCloudTargetLabel,
        },
      }));
    }
    pending?.resolve(true);
  };
  const onSendWithoutPushStable = useStableCallback(onSendWithoutPush);

  const cloudSyncBannerItems: ComposerBannerStackItem[] = (() => {
    if (skippedCloudGitSync !== undefined) {
      return [
        {
          id: `cloud-git-sync-skipped:${routeThreadKey}`,
          variant: "warning",
          icon: <CloudUploadIcon />,
          title: gt`Local changes weren't pushed before switching to Cloud`,
          description: gt`Cloud won't see unpushed local work yet. Push now or switch back to local anytime.`,
          actions: (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                disabled={cloudBannerGitAction.isPending}
                onClick={() =>
                  void handlePushCloudBannerChanges("commit_push", skippedCloudGitSync.branch)
                }
              >
                <CloudUploadIcon />
                {cloudBannerGitAction.isPending ? gt`Pushing…` : gt`Push local changes now`}
              </Button>
              <Button size="xs" variant="ghost" onClick={onSwitchBackToLocal}>
                {gt`Switch back to local`}
              </Button>
            </div>
          ),
          dismissLabel: gt`Dismiss`,
          onDismiss: clearSkippedForCurrentThreadStable,
        },
      ];
    }
    if (needsCloudGitSyncCheck && hasUnpushedLocalWork && gitStatusCwd !== null) {
      return [
        {
          id: `cloud-git-sync-pending:${routeThreadKey}`,
          variant: "warning",
          icon: <CloudUploadIcon />,
          title: gt`Local changes haven't been pushed to remote`,
          description: isServerThread
            ? gt`Switching to Cloud starts from the remote repository. Push before sending or switch back to local.`
            : gt`Starting a Cloud thread clones from the remote repository. Push before sending or switch back to local.`,
          actions: (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                disabled={cloudBannerGitAction.isPending}
                onClick={() =>
                  void handlePushCloudBannerChanges(
                    hasWorkingTreeChanges ? "commit_push" : "push",
                    gitBranch,
                  )
                }
              >
                <CloudUploadIcon />
                {cloudBannerGitAction.isPending
                  ? gt`Pushing…`
                  : hasWorkingTreeChanges
                    ? gt`Commit & push`
                    : gt`Push now`}
              </Button>
              <Button size="xs" variant="ghost" onClick={onSwitchBackToLocal}>
                {gt`Switch back to local`}
              </Button>
            </div>
          ),
        },
      ];
    }
    return [];
  })();

  return {
    cloudGitSyncDialogOpen,
    cloudSyncBannerItems,
    confirmCloudGitSyncStable,
    clearSkippedForCurrentThreadStable,
    onDialogOpenChangeStable,
    onPushAndSendStable,
    onSendWithoutPushStable,
  };
}

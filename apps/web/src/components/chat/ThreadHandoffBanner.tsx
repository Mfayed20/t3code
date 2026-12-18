import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { environmentTurnedOff } from "@t3tools/client-runtime/state/connections";
import {
  threadAwaitsAdoption,
  threadHandoffClosesComposer,
} from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { mSource, msg, useGT } from "gt-react";
import { ArrowUpRightIcon, CloudUploadIcon, MonitorUpIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import type { MessageResolver } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { useGitStackedAction } from "~/state/sourceControlActions";
import {
  canMoveThreadsAtom,
  dismissedThreadHandoffsAtom,
  openThreadHandoffDialog,
  threadHandoffEnvironment,
} from "~/state/threadHandoff";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type HandoffShell = Pick<EnvironmentThreadShell, "environmentId" | "id" | "handoff"> & {
  readonly linkOrigin?: EnvironmentThreadShell["linkOrigin"];
  readonly cloudHandoffOrigin?: EnvironmentThreadShell["cloudHandoffOrigin"];
};

/** Why the composer is closed while a thread moves away, or null when it is open. */
export function threadHandoffSendBlockReason(
  shell: Pick<EnvironmentThreadShell, "handoff"> | null | undefined,
  resolve: MessageResolver = mSource,
): string | null {
  const handoff = shell?.handoff;
  if (!threadHandoffClosesComposer(handoff)) return null;
  return handoff.state === "departing"
    ? resolve(msg`Moving to ${{ machine: handoff.label }}`)
    : resolve(msg`Continues on ${{ machine: handoff.label }}`);
}

/**
 * Takes the client to where a moved thread continues, so the conversation reads as one thread:
 * its own connection to that machine when it has one, else a view over the link that pairs
 * with the machine by itself. A machine the user switched off is not followed: this copy stays.
 */
export function ThreadHandoffFollower({
  shell,
}: {
  readonly shell: HandoffShell | null | undefined;
}) {
  const connected = useConnectedEnvironmentIds();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const handoff = shell?.handoff;
  if (shell == null || handoff?.state !== "departed") return null;
  if (environmentTurnedOff(catalog, handoff.environmentId)) return null;
  const there = scopeThreadRef(handoff.environmentId, handoff.threadId);
  return connected.includes(handoff.environmentId) ? (
    <Navigate to="/$environmentId/$threadId" params={buildThreadRouteParams(there)} replace />
  ) : (
    <Navigate
      to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
      params={linkedThreadRouteParams({ viaEnvironmentId: shell.environmentId, ...there })}
      search={{ connect: true }}
      replace
    />
  );
}

/**
 * The notice for a thread's move to a linked machine: waiting (with a way to keep it here),
 * under way, moved (with a way to open it there), or failed (with a way to try again).
 */
export function useThreadHandoffBannerItem(
  shell: HandoffShell | null | undefined,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const navigate = useNavigate();
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const adopt = useAtomCommand(threadHandoffEnvironment.adopt, { reportFailure: false });
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const [adopting, setAdopting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const connected = useConnectedEnvironmentIds();
  const dismissed = useAtomValue(dismissedThreadHandoffsAtom);
  const canMove = useAtomValue(
    canMoveThreadsAtom(shell?.environmentId ?? ("" as HandoffShell["environmentId"])),
  );
  // Adopting is local to this machine, so it does not need linked environments switched on.
  const canAdopt = useAtomValue(
    threadHandoffEnvironment.adopt.permissionAtom(shell?.environmentId ?? null),
  );
  const handoff = shell?.handoff ?? null;
  const cloudHandoffOrigin = shell?.cloudHandoffOrigin ?? null;
  const recoverySourceCwd =
    handoff?.state === "departed"
      ? (handoff.sourceCwd ?? null)
      : handoff === null && cloudHandoffOrigin?.skippedLocalGitSync === true
        ? (cloudHandoffOrigin.sourceCwd ?? null)
        : null;
  const gitSyncAction = useGitStackedAction({
    environmentId: shell?.environmentId ?? null,
    cwd: recoverySourceCwd,
  });
  const [pushedHandoffIds, setPushedHandoffIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pushedCloudOriginThreadIds, setPushedCloudOriginThreadIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [dismissedCloudOriginThreadIds, setDismissedCloudOriginThreadIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  if (shell != null && handoff === null && threadAwaitsAdoption(shell)) {
    const origin = shell.linkOrigin?.label ?? "";
    return {
      id: `thread-handoff:${shell.id}:adopt`,
      variant: "info",
      icon: <MonitorUpIcon />,
      title: gt`This thread was moved here over a limited link`,
      description: gt`Its agent can change only what ${{ origin }} started here and cannot use this machine's links, until you make it a normal thread.`,
      ...(canAdopt
        ? {
            actions: (
              <Button
                size="xs"
                variant="ghost"
                disabled={adopting}
                onClick={() => {
                  setAdopting(true);
                  void adopt({
                    environmentId: shell.environmentId,
                    input: { threadId: shell.id },
                  }).then((result) => {
                    setAdopting(false);
                    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
                    const error = squashAtomCommandFailure(result);
                    toastManager.add(
                      stackedThreadToast({
                        type: "error",
                        title: gt`Could not make it a normal thread`,
                        ...(error instanceof Error ? { description: error.message } : {}),
                      }),
                    );
                  });
                }}
              >
                {gt`Make it a normal thread`}
              </Button>
            ),
          }
        : {}),
    };
  }
  if (
    shell != null &&
    handoff === null &&
    cloudHandoffOrigin?.skippedLocalGitSync === true &&
    Boolean(cloudHandoffOrigin.sourceCwd) &&
    !dismissedCloudOriginThreadIds.has(shell.id) &&
    !pushedCloudOriginThreadIds.has(shell.id)
  ) {
    const origin = cloudHandoffOrigin;
    const clearCloudHandoffOrigin = () => {
      void updateThreadMetadata({
        environmentId: shell.environmentId,
        input: { threadId: shell.id, cloudHandoffOrigin: null },
      });
    };
    return {
      id: `thread-handoff:${shell.id}:cloud-git-recovery`,
      variant: "warning",
      icon: <CloudUploadIcon />,
      title: gt`Local changes weren't pushed before moving to Cloud`,
      description: origin.sourceBranch
        ? gt`Cloud started from remote. Push branch ${{ branch: origin.sourceBranch }} from your local checkout so Cloud can see those changes.`
        : gt`Cloud started from remote. Push your local checkout so Cloud can see those changes.`,
      actions: (
        <Button
          size="xs"
          variant="outline"
          disabled={gitSyncAction.isPending || !gitSyncAction.isAllowed}
          onClick={() => {
            void gitSyncAction
              .run({
                actionId: `handoff-cloud-origin-git-sync:${shell.id}:${randomUUID()}`,
                action: "commit_push",
                ...(origin.sourceBranch ? { expectedBranch: origin.sourceBranch } : {}),
                threadId: origin.sourceThreadId,
              })
              .then((result) => {
                if (result._tag === "Success") {
                  setPushedCloudOriginThreadIds((current) => {
                    const next = new Set(current);
                    next.add(shell.id);
                    return next;
                  });
                  clearCloudHandoffOrigin();
                  toastManager.add(
                    stackedThreadToast({
                      type: "success",
                      title: gt`Pushed local changes`,
                      description: origin.sourceBranch
                        ? gt`Updated branch ${{ branch: origin.sourceBranch }} on remote.`
                        : gt`Updated remote repository.`,
                    }),
                  );
                  return;
                }
                if (isAtomCommandInterrupted(result)) return;
                const error = squashAtomCommandFailure(result);
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: gt`Could not push local changes`,
                    ...(error instanceof Error ? { description: error.message } : {}),
                  }),
                );
              });
          }}
        >
          <CloudUploadIcon />
          {gitSyncAction.isPending ? gt`Pushing…` : gt`Push local changes now`}
        </Button>
      ),
      dismissLabel: gt`Dismiss`,
      onDismiss: () => {
        setDismissedCloudOriginThreadIds((current) => {
          const next = new Set(current);
          next.add(shell.id);
          return next;
        });
        clearCloudHandoffOrigin();
      },
    };
  }
  if (shell == null || handoff === null) return null;
  const id = `thread-handoff:${shell.id}:${handoff.handoffId}:${handoff.state}`;
  const icon = <MonitorUpIcon />;
  const machine = handoff.label;
  switch (handoff.state) {
    case "pending":
      return {
        id,
        variant: "info",
        icon,
        title: gt`Moving to ${{ machine }} when this turn ends`,
        description: gt`Sending a message keeps it here instead.`,
        actions: (
          <Button
            size="xs"
            variant="ghost"
            disabled={cancelling || !canMove}
            onClick={() => {
              setCancelling(true);
              void cancel({
                environmentId: shell.environmentId,
                input: { threadId: shell.id },
              }).then((result) => {
                setCancelling(false);
                if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
                const error = squashAtomCommandFailure(result);
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: gt`Could not cancel the move`,
                    ...(error instanceof Error ? { description: error.message } : {}),
                  }),
                );
              });
            }}
          >
            {gt`Keep it here`}
          </Button>
        ),
      };
    case "departing":
      return { id, variant: "info", icon, title: gt`Moving to ${{ machine }}…` };
    case "departed": {
      const there = scopeThreadRef(handoff.environmentId, handoff.threadId);
      const showPushRecovery =
        handoff.skippedLocalGitSync === true &&
        Boolean(handoff.sourceCwd) &&
        !pushedHandoffIds.has(handoff.handoffId);
      const pushedThisHandoff = pushedHandoffIds.has(handoff.handoffId);
      return {
        id,
        variant: showPushRecovery ? "warning" : "info",
        icon: showPushRecovery ? <CloudUploadIcon /> : icon,
        title: gt`This thread continues on ${{ machine }}`,
        description: showPushRecovery
          ? gt`Local changes weren't pushed before moving. Cloud starts from remote until pushed.`
          : pushedThisHandoff
            ? gt`Local changes pushed. This copy is read-only.`
            : gt`This copy is read-only.`,
        actions: (
          <div className="flex flex-wrap items-center gap-1.5">
            {showPushRecovery ? (
              <Button
                size="xs"
                variant="outline"
                disabled={gitSyncAction.isPending}
                onClick={() => {
                  void gitSyncAction
                    .run({
                      actionId: `handoff-departed-git-sync:${handoff.handoffId}:${randomUUID()}`,
                      action: "commit_push",
                      ...(handoff.sourceBranch ? { expectedBranch: handoff.sourceBranch } : {}),
                      threadId: shell.id,
                    })
                    .then((result) => {
                      if (result._tag === "Success") {
                        setPushedHandoffIds((current) => {
                          const next = new Set(current);
                          next.add(handoff.handoffId);
                          return next;
                        });
                        toastManager.add(
                          stackedThreadToast({
                            type: "success",
                            title: gt`Pushed local changes`,
                            description: handoff.sourceBranch
                              ? gt`Updated branch ${{ branch: handoff.sourceBranch }} on remote.`
                              : gt`Updated remote repository.`,
                          }),
                        );
                        return;
                      }
                      if (isAtomCommandInterrupted(result)) return;
                      const error = squashAtomCommandFailure(result);
                      toastManager.add(
                        stackedThreadToast({
                          type: "error",
                          title: gt`Could not push local changes`,
                          ...(error instanceof Error ? { description: error.message } : {}),
                        }),
                      );
                    });
                }}
              >
                <CloudUploadIcon />
                {gitSyncAction.isPending ? gt`Pushing…` : gt`Push local changes now`}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                // Without a connection to that machine, this one reads the thread over its link.
                void (connected.includes(handoff.environmentId)
                  ? navigate({
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(there),
                    })
                  : navigate({
                      to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
                      params: linkedThreadRouteParams({
                        viaEnvironmentId: shell.environmentId,
                        ...there,
                      }),
                    }))
              }
            >
              {gt`Open on ${{ machine }}`}
              <ArrowUpRightIcon />
            </Button>
          </div>
        ),
      };
    }
    case "failed":
      if (dismissed.has(handoff.handoffId)) return null;
      return {
        id,
        variant: "error",
        icon: <TriangleAlertIcon />,
        title: gt`Could not move to ${{ machine }}`,
        description: handoff.lastError,
        ...(canMove
          ? {
              actions: (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    openThreadHandoffDialog(scopeThreadRef(shell.environmentId, shell.id))
                  }
                >
                  {gt`Try again`}
                </Button>
              ),
            }
          : {}),
        dismissLabel: gt`Dismiss`,
        onDismiss: () => {
          // Hidden here at once; clearing it on the environment closes it on every client.
          appAtomRegistry.set(
            dismissedThreadHandoffsAtom,
            new Set([...dismissed, handoff.handoffId]),
          );
          void cancel({
            environmentId: shell.environmentId,
            input: { threadId: shell.id, handoffId: handoff.handoffId },
          });
        },
      };
  }
}

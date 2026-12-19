import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { CloudUploadIcon, GitBranchIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { randomUUID } from "../../lib/utils";
import { useGitStackedAction } from "../../state/sourceControlActions";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";

interface CloudGitSyncDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly cwd: string;
  readonly branch: string | null;
  readonly hasUncommittedChanges: boolean;
  readonly aheadCount: number;
  readonly hasUpstream: boolean;
  readonly targetLabel: string;
  readonly onPushAndSend: () => void;
  readonly onSendWithoutPush: () => void;
}

export function CloudGitSyncDialog(props: CloudGitSyncDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {props.open ? (
        <CloudGitSyncDialogBody
          key={`${props.cwd}:${props.branch ?? ""}:${props.targetLabel}`}
          {...props}
        />
      ) : null}
    </Dialog>
  );
}

function CloudGitSyncDialogBody({
  onOpenChange,
  environmentId,
  threadId,
  projectId,
  cwd,
  branch,
  hasUncommittedChanges,
  aheadCount,
  hasUpstream,
  targetLabel,
  onPushAndSend,
  onSendWithoutPush,
}: CloudGitSyncDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const [isPushing, setIsPushing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const gitAction = useGitStackedAction({ environmentId, cwd });

  const primaryAction: "commit_push" | "push" = hasUncommittedChanges ? "commit_push" : "push";
  const branchLabel = branch ?? gt`current branch`;

  const handlePushAndSend = async () => {
    if (isPushing) return;
    setIsPushing(true);
    setErrorMessage(null);
    const result = await gitAction.run({
      actionId: `cloud-switch-git-sync:${randomUUID()}`,
      action: primaryAction,
      ...(branch ? { expectedBranch: branch } : {}),
      ...(threadId ? { threadId } : {}),
      ...(projectId ? { projectId } : {}),
    });
    setIsPushing(false);
    if (result._tag === "Success") {
      onPushAndSend();
      onOpenChange(false);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setErrorMessage(thrownErrorMessage(error, m) ?? gt`Could not push local Git changes.`);
  };

  const handleSendWithoutPush = () => {
    if (isPushing) return;
    onSendWithoutPush();
    onOpenChange(false);
  };

  return (
    <DialogPopup className="max-w-lg">
      <DialogHeader>
        <DialogTitle>
          <span className="inline-flex items-center gap-2">
            <CloudUploadIcon className="size-4 text-muted-foreground" aria-hidden="true" />
            <span>
              <T>Push local changes before switching to Cloud?</T>
            </span>
          </span>
        </DialogTitle>
        <DialogDescription>
          {gt`${{ target: targetLabel }} clones from your remote Git repository. It will not see local changes that have not been pushed until pushed.`}
        </DialogDescription>
      </DialogHeader>

      <DialogPanel>
        <div className="space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <GitBranchIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="font-medium text-foreground">{branchLabel}</span>
            {hasUncommittedChanges ? (
              <Badge variant="warning" size="sm">
                {gt`Uncommitted changes`}
              </Badge>
            ) : null}
            {aheadCount > 0 ? (
              <Badge variant="secondary" size="sm">
                {gt`${plural(
                  { count: aheadCount },
                  {
                    one: part`${{ count: aheadCount }} unpushed commit`,
                    other: part`${{ count: aheadCount }} unpushed commits`,
                  },
                )}`}
              </Badge>
            ) : null}
            {!hasUpstream ? (
              <Badge variant="secondary" size="sm">
                {gt`Unpushed branch`}
              </Badge>
            ) : null}
          </div>
          <p className="text-muted-foreground text-xs">
            <T>
              If you send without pushing, you can still push later or switch back to local from the
              composer notice.
            </T>
          </p>
          {errorMessage ? (
            <p
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive text-xs"
            >
              <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span>{errorMessage}</span>
            </p>
          ) : null}
        </div>
      </DialogPanel>

      <DialogFooter>
        <Button
          variant="outline"
          size="sm"
          disabled={isPushing}
          onClick={() => onOpenChange(false)}
        >
          <T>Cancel</T>
        </Button>
        <Button variant="secondary" size="sm" disabled={isPushing} onClick={handleSendWithoutPush}>
          <T>Send without pushing</T>
        </Button>
        <Button size="sm" disabled={isPushing} onClick={() => void handlePushAndSend()}>
          {isPushing ? <Spinner size="sm" /> : null}
          {hasUncommittedChanges ? <T>Commit &amp; push, then send</T> : <T>Push &amp; send</T>}
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
}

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

type CloudGitSyncActionResult =
  | { readonly _tag: "Success" }
  | { readonly _tag: "Interrupted" }
  | { readonly _tag: "Failure"; readonly message?: string };

type CloudGitSyncRunner = (input: {
  readonly action: "commit_push" | "push";
}) => Promise<CloudGitSyncActionResult>;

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
  readonly runGitStackedAction?: CloudGitSyncRunner | undefined;
}

export function CloudGitSyncDialog(props: CloudGitSyncDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {props.open ? (
        props.runGitStackedAction ? (
          <CloudGitSyncDialogBody
            key={`${props.cwd}:${props.branch ?? ""}:${props.targetLabel}`}
            {...props}
            runGitStackedAction={props.runGitStackedAction}
          />
        ) : (
          <DefaultCloudGitSyncDialogRunner
            key={`${props.cwd}:${props.branch ?? ""}:${props.targetLabel}`}
            {...props}
          />
        )
      ) : null}
    </Dialog>
  );
}

function DefaultCloudGitSyncDialogRunner(
  props: Omit<CloudGitSyncDialogProps, "runGitStackedAction">,
) {
  const gt = useGT();
  const m = useMessages();
  const gitAction = useGitStackedAction({
    environmentId: props.environmentId,
    cwd: props.cwd,
  });

  const runGitStackedAction: CloudGitSyncRunner = async ({ action }) => {
    const result = await gitAction.run({
      actionId: `cloud-switch-git-sync:${randomUUID()}`,
      action,
      ...(props.branch ? { expectedBranch: props.branch } : {}),
      ...(props.threadId ? { threadId: props.threadId } : {}),
      ...(props.projectId ? { projectId: props.projectId } : {}),
    });
    if (result._tag === "Success") {
      return { _tag: "Success" };
    }
    if (isAtomCommandInterrupted(result)) {
      return { _tag: "Interrupted" };
    }
    const error = squashAtomCommandFailure(result);
    return {
      _tag: "Failure",
      message: thrownErrorMessage(error, m) ?? gt`Could not push local Git changes.`,
    };
  };

  return <CloudGitSyncDialogBody {...props} runGitStackedAction={runGitStackedAction} />;
}

function CloudGitSyncDialogBody({
  onOpenChange,
  branch,
  hasUncommittedChanges,
  aheadCount,
  hasUpstream,
  targetLabel,
  onPushAndSend,
  onSendWithoutPush,
  runGitStackedAction,
}: Omit<CloudGitSyncDialogProps, "runGitStackedAction"> & {
  readonly runGitStackedAction: CloudGitSyncRunner;
}) {
  const gt = useGT();
  const [isPushing, setIsPushing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const primaryAction: "commit_push" | "push" = hasUncommittedChanges ? "commit_push" : "push";
  const branchLabel = branch ?? gt`current branch`;

  const descriptionText =
    hasUncommittedChanges && aheadCount > 0
      ? gt`${plural(
          { count: aheadCount },
          {
            one: part`${{ target: targetLabel }} clones from your remote Git repository. It will not see your uncommitted local changes or ${{ count: aheadCount }} unpushed commit until pushed.`,
            other: part`${{ target: targetLabel }} clones from your remote Git repository. It will not see your uncommitted local changes or ${{ count: aheadCount }} unpushed commits until pushed.`,
          },
        )}`
      : hasUncommittedChanges && !hasUpstream
        ? gt`${{ target: targetLabel }} clones from your remote Git repository. It will not see your uncommitted local changes on this unpushed branch until pushed.`
        : hasUncommittedChanges
          ? gt`${{ target: targetLabel }} clones from your remote Git repository. It will not see your uncommitted local changes until pushed.`
          : aheadCount > 0
            ? gt`${plural(
                { count: aheadCount },
                {
                  one: part`${{ target: targetLabel }} clones from your remote Git repository. It will not see ${{ count: aheadCount }} unpushed commit until pushed.`,
                  other: part`${{ target: targetLabel }} clones from your remote Git repository. It will not see ${{ count: aheadCount }} unpushed commits until pushed.`,
                },
              )}`
            : !hasUpstream
              ? gt`${{ target: targetLabel }} clones from your remote Git repository. It will not see this unpushed branch until pushed.`
              : gt`${{ target: targetLabel }} clones from your remote Git repository. It will not see local changes that have not been pushed until pushed.`;

  const statusSummary =
    hasUncommittedChanges && aheadCount > 0
      ? gt`${plural(
          { count: aheadCount },
          {
            one: part`Uncommitted local changes and ${{ count: aheadCount }} unpushed commit`,
            other: part`Uncommitted local changes and ${{ count: aheadCount }} unpushed commits`,
          },
        )}`
      : hasUncommittedChanges && !hasUpstream
        ? gt`Uncommitted local changes on an unpushed branch`
        : hasUncommittedChanges
          ? gt`Uncommitted local changes`
          : aheadCount > 0
            ? gt`${plural(
                { count: aheadCount },
                {
                  one: part`${{ count: aheadCount }} unpushed commit`,
                  other: part`${{ count: aheadCount }} unpushed commits`,
                },
              )}`
            : !hasUpstream
              ? gt`Unpushed branch`
              : gt`Local changes that have not been pushed`;

  const handlePushAndSend = async () => {
    if (isPushing) return;
    setIsPushing(true);
    setErrorMessage(null);
    const result = await runGitStackedAction({ action: primaryAction });
    setIsPushing(false);
    if (result._tag === "Success") {
      onPushAndSend();
      onOpenChange(false);
      return;
    }
    if (result._tag === "Interrupted") {
      return;
    }
    setErrorMessage(result.message ?? gt`Could not push local Git changes.`);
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
        <DialogDescription>{descriptionText}</DialogDescription>
      </DialogHeader>

      <DialogPanel>
        <div className="space-y-3 text-sm">
          <div className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <GitBranchIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="font-medium text-foreground">{branchLabel}</span>
            <span>·</span>
            <span>{statusSummary}</span>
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

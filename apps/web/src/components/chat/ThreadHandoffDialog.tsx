import { useAtomValue } from "@effect/atom-react";
import { defaultHandoffTarget } from "@t3tools/client-runtime/state/peerLinks";
import {
  type AtomCommand,
  type AtomCommandOptions,
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  ThreadHandoffGitSyncMode,
  ThreadHandoffLocalGitState,
  ThreadHandoffOption,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { GitBranchIcon } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { useEnvironmentMachines } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { threadHandoffDialog, threadHandoffEnvironment } from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { useHandoffProject } from "./useHandoffProject";
import { stackedThreadToast, toastManager } from "../ui/toast";

type AtomCommandRunner<C> =
  C extends AtomCommand<infer W, infer A, infer E>
    ? (value: W, call?: Pick<AtomCommandOptions, "signal">) => Promise<AtomCommandResult<A, E>>
    : never;

type MachineKind = ComponentProps<typeof EnvironmentMachineIcon>["kind"];

export interface ThreadHandoffDialogTargetsResult {
  readonly data: {
    readonly options: ReadonlyArray<ThreadHandoffOption>;
    readonly localGitState?: ThreadHandoffLocalGitState | undefined;
    readonly cloudBranch?: string | undefined;
  } | null;
  readonly error: string | null;
}

export type ThreadHandoffStartRunner = AtomCommandRunner<typeof threadHandoffEnvironment.start>;

export function ThreadHandoffDialogHost() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  const close = () => threadHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ThreadHandoffDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

const handoffOptionKey = (option: ThreadHandoffOption) => option.targetKey ?? option.environmentId;

export function ThreadHandoffDialog({
  threadRef,
  onClose,
  targetsOverride,
  startOverride,
  machinesOverride,
  open = true,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
  readonly targetsOverride?: ThreadHandoffDialogTargetsResult | undefined;
  readonly startOverride?: ThreadHandoffStartRunner | undefined;
  readonly machinesOverride?: ReadonlyMap<EnvironmentId, MachineKind> | undefined;
  readonly open?: boolean;
}) {
  if (!open) return null;
  if (targetsOverride !== undefined && startOverride !== undefined) {
    return (
      <ThreadHandoffDialogView
        threadRef={threadRef}
        onClose={onClose}
        targets={targetsOverride}
        startMove={startOverride}
        machines={machinesOverride ?? new Map()}
      />
    );
  }
  return <ConnectedThreadHandoffDialog threadRef={threadRef} onClose={onClose} />;
}

function ConnectedThreadHandoffDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const machines = useEnvironmentMachines();
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const startMove = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const [picked, setPicked] = useState<string | null>(null);
  const options = targets.data?.options ?? [];
  const chosen = defaultHandoffTarget(options, picked);
  const needsProject = chosen?.projectSelectionRequired === true;
  const project = useHandoffProject(
    threadRef,
    chosen?.environmentId,
    needsProject,
    false,
    chosen?.projectChoices,
  );

  return (
    <ThreadHandoffDialogView
      threadRef={threadRef}
      onClose={onClose}
      targets={targets}
      startMove={startMove}
      machines={machines}
      pickedState={[picked, setPicked]}
      projectPicker={project.picker}
      projectClone={project.clone}
      projectId={project.projectId}
    />
  );
}

function ThreadHandoffDialogView({
  threadRef,
  onClose,
  targets,
  startMove,
  machines,
  pickedState,
  projectPicker,
  projectClone,
  projectId: resolvedProjectId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
  readonly targets: ThreadHandoffDialogTargetsResult;
  readonly startMove: ThreadHandoffStartRunner;
  readonly machines: ReadonlyMap<EnvironmentId, MachineKind>;
  readonly pickedState?: readonly [string | null, (value: string | null) => void] | undefined;
  readonly projectPicker?: ReactNode;
  readonly projectClone?: ((move: (projectId?: ProjectId) => void) => void) | null | undefined;
  readonly projectId?: ProjectId | undefined;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const [localPicked, setLocalPicked] = useState<string | null>(null);
  const picked = pickedState ? pickedState[0] : localPicked;
  const setPicked = pickedState ? pickedState[1] : setLocalPicked;
  const [gitSyncOverride, setGitSyncOverride] = useState<ThreadHandoffGitSyncMode | null>(null);
  const [pullCloudBranch, setPullCloudBranch] = useState(true);

  const options = targets.data?.options ?? [];
  const chosen = defaultHandoffTarget(options, picked);
  const needsProject = chosen?.projectSelectionRequired === true;
  const localGitState = targets.data?.localGitState;
  const cloudBranch = targets.data?.cloudBranch;
  const isMovingToCloud = chosen?.cloudTarget?.cloudExecution != null;
  const hasPendingLocalGitWork = Boolean(
    localGitState?.isRepo &&
    (localGitState.hasUncommittedChanges ||
      localGitState.aheadCount > 0 ||
      !localGitState.hasUpstream),
  );
  const showGitSyncChoice = isMovingToCloud && hasPendingLocalGitWork;
  const showPullCloudBranchChoice =
    chosen !== undefined &&
    !isMovingToCloud &&
    cloudBranch !== undefined &&
    cloudBranch.trim().length > 0;
  const defaultGitSyncMode: ThreadHandoffGitSyncMode = localGitState?.hasUncommittedChanges
    ? "commit_push"
    : "push";
  const selectedGitSyncMode: ThreadHandoffGitSyncMode = gitSyncOverride ?? defaultGitSyncMode;

  const machineOptions = options.filter(
    (option) => !option.cloudTarget || option.cloudTarget.cloudExecution === null,
  );
  const cloudOptions = options.filter((option) => option.cloudTarget?.cloudExecution != null);

  // The move outlasts the dialog: the thread's own notice shows how it goes.
  const move = (projectId?: ProjectId) => {
    if (chosen === undefined) return;
    onClose();
    void startMove({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        environmentId: chosen.environmentId,
        ...(projectId === undefined ? {} : { projectId }),
        ...(chosen.cloudTarget === undefined ? {} : { cloudTarget: chosen.cloudTarget }),
        ...(showGitSyncChoice ? { gitSyncMode: selectedGitSyncMode } : {}),
        ...(showPullCloudBranchChoice && cloudBranch !== undefined
          ? { pullCloudBranch, cloudBranch }
          : {}),
      },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not move the thread to ${{ machine: chosen.label }}`,
          ...(error instanceof Error ? { description: error.message } : {}),
        }),
      );
    });
  };

  const revealMainAndClose = () => {
    if (view !== window) void window.desktopBridge?.revealWindow();
    onClose();
  };

  const renderOption = (option: ThreadHandoffOption) => {
    const key = handoffOptionKey(option);
    const machineKind =
      option.cloudTarget !== undefined
        ? option.cloudTarget.cloudExecution === null
          ? "server"
          : "cloud"
        : (machines.get(option.environmentId) ?? "server");
    return (
      <label
        key={key}
        className="flex items-start gap-2.5 text-sm has-data-disabled:text-muted-foreground"
      >
        <Radio
          className="mt-0.5"
          value={key}
          disabled={option.reason !== null && !option.projectSelectionRequired}
        />
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5 font-medium">
            <EnvironmentMachineIcon kind={machineKind} className="size-3.5 shrink-0" />
            <span className="truncate">
              <Var>{option.label}</Var>
            </span>
          </span>
          {option.cloudTarget?.repo ? (
            <span className="truncate font-mono text-2xs text-muted-foreground">
              {option.cloudTarget.repo}
            </span>
          ) : null}
          {option.reason === null ? null : (
            <span className="text-muted-foreground text-xs">{option.reason}</span>
          )}
        </span>
      </label>
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Continue on Cloud or another machine</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Move this thread with its conversation and code to a linked machine, a Cloud
              environment, or back to this device. This copy becomes read-only.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {targets.data === null && targets.error === null ? (
            <p className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner size="sm" />
              <T>Checking available destinations…</T>
            </p>
          ) : targets.data === null ? (
            <p role="alert" className="text-destructive text-sm">
              {targets.error}
            </p>
          ) : options.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              <T>
                No linked machines or Cloud environments are available. Configure{" "}
                <Link to="/settings/providers" className="underline" onClick={revealMainAndClose}>
                  Cloud providers
                </Link>{" "}
                or{" "}
                <Link to="/settings/connections" className="underline" onClick={revealMainAndClose}>
                  linked machines
                </Link>{" "}
                in Settings.
              </T>
            </p>
          ) : (
            <div className="space-y-4">
              <RadioGroup
                aria-label={gt`Destination to continue on`}
                value={chosen ? handoffOptionKey(chosen) : ""}
                onValueChange={(value) => setPicked(value)}
              >
                {machineOptions.length > 0 && cloudOptions.length > 0 ? (
                  <div className="text-xs font-medium text-muted-foreground">
                    <T>Machines</T>
                  </div>
                ) : null}
                {machineOptions.map(renderOption)}
                {cloudOptions.length > 0 ? (
                  <div
                    className={
                      machineOptions.length > 0
                        ? "pt-2 text-xs font-medium text-muted-foreground"
                        : "text-xs font-medium text-muted-foreground"
                    }
                  >
                    <T>Cloud environments</T>
                  </div>
                ) : null}
                {cloudOptions.map(renderOption)}
              </RadioGroup>

              {showGitSyncChoice && localGitState ? (
                <div className="space-y-2 rounded-md border bg-muted/30 p-3">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span>
                      {gt`Local Git changes on ${{ branch: localGitState.branch ?? gt`current branch` }}`}
                    </span>
                  </div>
                  <RadioGroup
                    aria-label={gt`Local Git sync before moving`}
                    value={selectedGitSyncMode}
                    onValueChange={(value) => setGitSyncOverride(value as ThreadHandoffGitSyncMode)}
                  >
                    <label className="flex items-start gap-2 text-sm">
                      <Radio className="mt-0.5" value={defaultGitSyncMode} />
                      <span className="flex flex-col gap-0.5">
                        <span className="font-medium">
                          {localGitState.hasUncommittedChanges
                            ? gt`Commit & push before moving`
                            : gt`Push commits before moving`}
                        </span>
                        <span className="text-muted-foreground text-xs">
                          <T>Makes all local work visible immediately inside the Cloud session.</T>
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2 text-sm">
                      <Radio className="mt-0.5" value="none" />
                      <span className="flex flex-col gap-0.5">
                        <span className="font-medium">
                          <T>Move without pushing</T>
                        </span>
                        <span className="text-muted-foreground text-xs">
                          <T>
                            You can still push later from the Cloud thread notice if you change your
                            mind.
                          </T>
                        </span>
                      </span>
                    </label>
                  </RadioGroup>
                </div>
              ) : null}

              {showPullCloudBranchChoice && cloudBranch ? (
                <div className="space-y-2 rounded-md border bg-muted/30 p-3">
                  <label className="flex items-start gap-2.5 text-sm">
                    <Checkbox
                      className="mt-0.5"
                      checked={pullCloudBranch}
                      onCheckedChange={(checked) => setPullCloudBranch(checked === true)}
                    />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="flex min-w-0 items-center gap-1.5 font-medium">
                        <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        <span>
                          <T>Pull remote branch into a local worktree</T>
                        </span>
                      </span>
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        {cloudBranch}
                      </span>
                    </span>
                  </label>
                </div>
              ) : null}
            </div>
          )}
          {projectPicker}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            onClick={() => {
              if (projectClone) projectClone(move);
              else move(resolvedProjectId);
            }}
            disabled={chosen === undefined || (needsProject && !resolvedProjectId && !projectClone)}
          >
            {projectClone
              ? gt`Add project and move`
              : chosen === undefined
                ? gt`Move thread`
                : gt`Move to ${{ machine: chosen.label }}`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

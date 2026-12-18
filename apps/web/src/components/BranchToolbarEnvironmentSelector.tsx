import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadCloudExecution } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ArrowRightLeftIcon, PlusIcon, ScaleIcon } from "lucide-react";
import { Fragment, memo, useState } from "react";

import { textDirection } from "~/textDirection";
import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import { shortcutLabelForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import {
  ADD_TO_MACHINE_LABEL_CLASS,
  type CloudRunTarget,
  type EnvironmentOption,
} from "./BranchToolbar.logic";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { ProjectPinButton } from "./ProjectPinButton";
import { ComposerSelectControl } from "./chat/ComposerControl";
import { useComposerMenuProps } from "./chat/composerEventScope";
import {
  buildCloudTargetSelectItems,
  CLOUD_DEFAULT_VALUE,
  cloudEnvironmentValue,
  CloudTargetMenuItems,
  CONTINUE_ELSEWHERE_VALUE,
  CREATE_CLOUD_ENVIRONMENT_VALUE,
  MANAGE_CLOUD_ENVIRONMENTS_VALUE,
  resolveCloudTargetMenuState,
  resolveCloudTargetSelectionValue,
  type CloudProviderTargetSelection,
} from "./cloud/CloudTargetMenuItems";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectValue,
} from "./ui/select";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

interface BranchToolbarEnvironmentSelectorProps {
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  environmentId: EnvironmentId;
  availableEnvironments: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  onAddToMachine?: (() => void) | undefined;
  cloudRunTarget?: CloudRunTarget | undefined;
  additionalCloudRunTargets?: ReadonlyArray<CloudRunTarget> | undefined;
  cloudExecution?: ThreadCloudExecution | null | undefined;
  onCloudExecutionChange?: ((cloudExecution: ThreadCloudExecution | null) => void) | undefined;
  onSelectCloudProviderTarget?: ((target: CloudProviderTargetSelection) => void) | undefined;
  onCreateCloudEnvironment?: (() => void) | undefined;
  onManageCloudEnvironments?: (() => void) | undefined;
  onContinueElsewhere?: (() => void) | undefined;
}

// Action and cloud values cannot collide with server-minted environment IDs.
const AUTO_VALUE = "action:auto";
const ADD_MACHINE_VALUE = "action:add-machine";
const environmentValue = (id: EnvironmentId) => `env:${id}`;

export const BranchToolbarEnvironmentSelector = memo(function BranchToolbarEnvironmentSelector({
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  environmentId,
  availableEnvironments,
  onEnvironmentChange,
  onAddToMachine,
  cloudRunTarget,
  additionalCloudRunTargets,
  cloudExecution,
  onCloudExecutionChange,
  onSelectCloudProviderTarget,
  onCreateCloudEnvironment,
  onManageCloudEnvironments,
  onContinueElsewhere,
}: BranchToolbarEnvironmentSelectorProps) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const composerFloatingLayerProps = useComposerMenuProps();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcutLabel = shortcutLabelForCommand(keybindings, "composer.host");
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedEnvironments = useOrderWhileOpen(
    availableEnvironments,
    (env) => env.environmentId,
    open,
  );
  const activeEnvironment =
    availableEnvironments.find((env) => env.environmentId === environmentId) ?? null;

  const cloudMenuState = resolveCloudTargetMenuState(
    {
      cloudRunTarget,
      additionalCloudRunTargets: onSelectCloudProviderTarget
        ? additionalCloudRunTargets
        : undefined,
      cloudExecution,
    },
    m,
  );
  const canContinueElsewhere = envLocked && onContinueElsewhere !== undefined;

  const environmentItems = [
    ...(onAutoEnvironment
      ? [{ value: AUTO_VALUE, label: autoEnvironmentLabel ?? gt`Auto balance` }]
      : []),
    ...orderedEnvironments.map((env) => ({
      value: environmentValue(env.environmentId),
      label: env.label,
    })),
    ...(onAddToMachine && !envLocked
      ? [{ value: ADD_MACHINE_VALUE, label: gt`Add to another machine` }]
      : []),
    ...buildCloudTargetSelectItems(
      {
        cloudRunTarget,
        state: cloudMenuState,
        showCreateCloudEnvironment: onCreateCloudEnvironment !== undefined,
        showManageCloudEnvironments: onManageCloudEnvironments !== undefined,
        showContinueElsewhere: canContinueElsewhere,
      },
      m,
    ),
  ];

  const triggerLabel =
    cloudMenuState.activeCloudLabel ??
    autoEnvironmentLabel ??
    activeEnvironment?.label ??
    gt`Run on`;
  const hasAdditionalCloudTargets =
    cloudMenuState.additionalTargets.length > 0 && onSelectCloudProviderTarget !== undefined;
  const canSwitchCloud =
    (onCloudExecutionChange !== undefined &&
      (cloudRunTarget !== undefined || cloudMenuState.hasCloudSelection)) ||
    hasAdditionalCloudTargets;
  const canPickTarget =
    onEnvironmentChange !== undefined ||
    onAddToMachine !== undefined ||
    canSwitchCloud ||
    canContinueElsewhere;

  // Match the xs control's height and padding: the composer strip has no min-height,
  // and its glass seam assumes that height even when this label is the only control.
  if ((envLocked && !canSwitchCloud && !canContinueElsewhere) || !canPickTarget) {
    const lockedRow = (
      <span
        className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 border border-transparent px-1.75 font-normal text-muted-foreground/70 text-sm sm:h-6 sm:text-xs"
        data-composer-context-control
      >
        <EnvironmentMachineIcon
          kind={
            cloudMenuState.hasCloudSelection ? "cloud" : (activeEnvironment?.machine ?? "server")
          }
          className="size-3 shrink-0"
        />
        <ComposerContextLabel>
          <span dir={textDirection(triggerLabel)}>{triggerLabel}</span>
        </ComposerContextLabel>
      </span>
    );
    return <SharedTooltipTrigger render={lockedRow} label={triggerLabel} />;
  }

  const selectValue = cloudMenuState.hasCloudSelection
    ? cloudMenuState.activeCloudEnvironmentId
      ? cloudEnvironmentValue(cloudMenuState.activeCloudEnvironmentId)
      : CLOUD_DEFAULT_VALUE
    : autoEnvironmentLabel
      ? AUTO_VALUE
      : environmentValue(environmentId);

  return (
    <Select
      modal={false}
      open={open}
      onOpenChange={setOpen}
      value={selectValue}
      onValueChange={(value) => {
        if (value === ADD_MACHINE_VALUE) {
          onAddToMachine?.();
        } else if (value === CONTINUE_ELSEWHERE_VALUE) {
          onContinueElsewhere?.();
        } else if (value === CREATE_CLOUD_ENVIRONMENT_VALUE) {
          onCreateCloudEnvironment?.();
        } else if (value === MANAGE_CLOUD_ENVIRONMENTS_VALUE) {
          onManageCloudEnvironments?.();
        } else if (value === AUTO_VALUE) {
          onAutoEnvironment?.();
        } else if (value?.startsWith("env:")) {
          const nextEnvironmentId = value.slice(4) as EnvironmentId;
          if (!envLocked && onEnvironmentChange) {
            onEnvironmentChange(nextEnvironmentId);
          } else if (nextEnvironmentId === environmentId) {
            onCloudExecutionChange?.(null);
          }
        } else if (value) {
          const resolved = resolveCloudTargetSelectionValue(value, cloudMenuState);
          if (resolved?.kind === "primary") {
            onCloudExecutionChange?.(resolved.cloudExecution);
          } else if (resolved?.kind === "additional") {
            onSelectCloudProviderTarget?.({
              providerInstanceId: resolved.providerInstanceId,
              cloudExecution: resolved.cloudExecution,
            });
          }
        }
      }}
      items={environmentItems}
    >
      <SharedTooltipTrigger
        render={
          <ComposerSelectControl
            size="xs"
            className="min-w-0 max-w-full"
            aria-label={gt`Run on`}
            data-composer-shortcut="composer.host"
            data-composer-context-control
          />
        }
        label={
          <>
            {triggerLabel}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        {cloudMenuState.hasCloudSelection ? (
          <EnvironmentMachineIcon kind="cloud" className="size-3 shrink-0" />
        ) : autoEnvironmentLabel ? (
          <ScaleIcon className="size-3 shrink-0" aria-hidden="true" />
        ) : (
          <EnvironmentMachineIcon
            kind={activeEnvironment?.machine ?? "server"}
            className="size-3 shrink-0"
          />
        )}
        <ComposerContextLabel>
          <span dir={triggerLabel ? textDirection(triggerLabel) : undefined}>
            <SelectValue />
          </span>
        </ComposerContextLabel>
      </SharedTooltipTrigger>
      <SelectPopup
        alignItemWithTrigger={false}
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedEnvironments,
            (env) => env.environmentId,
            (env) => setEnvironmentPinned(env.environmentId, !env.pinned),
          )
        }
        {...composerFloatingLayerProps}
      >
        <SelectGroup>
          <SelectGroupLabel>
            <T>Run on</T>
          </SelectGroupLabel>
          {onAutoEnvironment && (
            <SelectItem
              value={AUTO_VALUE}
              disabled={envLocked}
              onClick={() => {
                if (!envLocked && autoEnvironmentLabel) onAutoEnvironment?.();
              }}
            >
              <span className="inline-flex items-center gap-1.5">
                <ScaleIcon className="size-3" aria-hidden="true" />
                {autoEnvironmentLabel ?? gt`Auto balance`}
              </span>
            </SelectItem>
          )}
          {orderedEnvironments.map((env, index) => {
            const showPinnedBreak = isPinnedSectionBoundary(
              orderedEnvironments,
              index,
              (candidate) => candidate.pinned === true,
            );
            return (
              <Fragment key={env.environmentId}>
                {showPinnedBreak ? <SelectSeparator /> : null}
                <SelectItem
                  value={environmentValue(env.environmentId)}
                  data-pin-item-id={env.environmentId}
                  disabled={
                    (envLocked || onEnvironmentChange === undefined) &&
                    env.environmentId !== environmentId
                  }
                >
                  <span className="flex w-full min-w-0 items-center gap-1.5">
                    <EnvironmentMachineIcon kind={env.machine} className="size-3 shrink-0" />
                    <span className="min-w-0 flex-1 truncate" dir={textDirection(env.label)}>
                      {env.label}
                    </span>
                    <ProjectPinButton
                      name={env.label}
                      pinned={env.pinned === true}
                      shortcutLabel={pinShortcutLabel}
                      onToggle={() => setEnvironmentPinned(env.environmentId, !env.pinned)}
                    />
                  </span>
                </SelectItem>
              </Fragment>
            );
          })}
          {onAddToMachine && !envLocked ? (
            <SelectItem value={ADD_MACHINE_VALUE}>
              <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                <PlusIcon aria-hidden="true" className="size-3" />
                <T>Add to another machine</T>
              </span>
            </SelectItem>
          ) : null}
          {canContinueElsewhere ? (
            <SelectItem value={CONTINUE_ELSEWHERE_VALUE}>
              <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                <ArrowRightLeftIcon aria-hidden="true" className="size-3" />
                <T>Move to another machine…</T>
              </span>
            </SelectItem>
          ) : null}
        </SelectGroup>
        <CloudTargetMenuItems
          variant="select"
          cloudRunTarget={cloudRunTarget}
          state={cloudMenuState}
          onCloudExecutionChange={onCloudExecutionChange}
          onSelectCloudProviderTarget={onSelectCloudProviderTarget}
          onCreateCloudEnvironment={onCreateCloudEnvironment}
          onManageCloudEnvironments={onManageCloudEnvironments}
        />
      </SelectPopup>
    </Select>
  );
});

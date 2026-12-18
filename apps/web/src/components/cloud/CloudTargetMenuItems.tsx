import {
  formatCloudExecutionLabel,
  getCloudEnvironmentSetupHint,
  redactCloudTargetDisplay,
  supportsDefaultCloudEnvironment,
} from "@t3tools/client-runtime/cloud-environments";
import type { ProviderInstanceId, ThreadCloudExecution } from "@t3tools/contracts";
import { type M, msg, T, useGT, useMessages } from "gt-react";
import { PinIcon, PinOffIcon, PlusIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "~/lib/utils";
import {
  ADD_TO_MACHINE_LABEL_CLASS,
  isCloudTargetPinned,
  orderCloudRunTargetEnvironments,
  type CloudRunTarget,
  type OrderedCloudRunEnvironment,
} from "../BranchToolbar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
} from "../ui/menu";
import { SelectGroup, SelectGroupLabel, SelectItem, SelectSeparator } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// Action and cloud values cannot collide with server-minted environment IDs.
export const CLOUD_DEFAULT_VALUE = "cloud:default";
const CLOUD_ENV_PREFIX = "cloud:env:";
const CLOUD_PROVIDER_PREFIX = "cloud:provider:";
export const CREATE_CLOUD_ENVIRONMENT_VALUE = "action:create-cloud-environment";
export const MANAGE_CLOUD_ENVIRONMENTS_VALUE = "action:manage-cloud-environments";
export const CONTINUE_ELSEWHERE_VALUE = "action:continue-elsewhere";

export function cloudEnvironmentValue(environmentId: string): string {
  return `${CLOUD_ENV_PREFIX}${environmentId}`;
}

export function additionalCloudDefaultValue(instanceId: ProviderInstanceId): string {
  return `${CLOUD_PROVIDER_PREFIX}${encodeURIComponent(instanceId)}:default`;
}

export function additionalCloudEnvironmentValue(
  instanceId: ProviderInstanceId,
  environmentId: string,
): string {
  return `${CLOUD_PROVIDER_PREFIX}${encodeURIComponent(instanceId)}:env:${encodeURIComponent(environmentId)}`;
}

export interface CloudProviderTargetSelection {
  readonly providerInstanceId: ProviderInstanceId;
  readonly cloudExecution: ThreadCloudExecution;
}

export interface FallbackCloudMenuItem {
  readonly value: string;
  readonly label: string;
  readonly displayLabel: string;
  readonly environmentId: string | null;
}

export interface ResolvedCloudTargetMenuState {
  readonly showDefaultCloudEnvironment: boolean;
  readonly orderedCloudEnvironments: ReadonlyArray<OrderedCloudRunEnvironment>;
  readonly showGuidedCloudEmptyState: boolean;
  readonly hasCloudSelection: boolean;
  readonly activeCloudEnvironmentId: string | null;
  readonly activeCloudLabel: string | null;
  readonly fallbackCloudItem: FallbackCloudMenuItem | null;
  readonly additionalTargets: ReadonlyArray<{
    readonly target: CloudRunTarget;
    readonly showDefaultEnvironment: boolean;
    readonly orderedEnvironments: ReadonlyArray<OrderedCloudRunEnvironment>;
  }>;
  readonly createCloudActionLabel: string;
}

export function normalizeAdditionalCloudRunTargets(
  primary: CloudRunTarget | undefined,
  additional: ReadonlyArray<CloudRunTarget> | undefined,
): ReadonlyArray<CloudRunTarget> {
  if (!additional || additional.length === 0) return [];
  const seen = new Set<ProviderInstanceId>();
  if (primary) {
    seen.add(primary.instanceId);
  }
  const normalized: CloudRunTarget[] = [];
  for (const target of additional) {
    if (seen.has(target.instanceId)) continue;
    if (
      !supportsDefaultCloudEnvironment(target.cloudCapabilities) &&
      target.environments.length === 0
    ) {
      continue;
    }
    seen.add(target.instanceId);
    normalized.push(target);
  }
  return normalized;
}

export function resolveCloudTargetMenuState(
  input: {
    readonly cloudRunTarget: CloudRunTarget | undefined;
    readonly additionalCloudRunTargets?: ReadonlyArray<CloudRunTarget> | undefined;
    readonly cloudExecution: ThreadCloudExecution | null | undefined;
  },
  m: M,
): ResolvedCloudTargetMenuState {
  const { cloudRunTarget, cloudExecution } = input;
  const showDefaultCloudEnvironment =
    cloudRunTarget !== undefined &&
    supportsDefaultCloudEnvironment(cloudRunTarget.cloudCapabilities);
  const orderedCloudEnvironments = cloudRunTarget
    ? orderCloudRunTargetEnvironments(cloudRunTarget)
    : [];
  const showGuidedCloudEmptyState =
    cloudRunTarget !== undefined &&
    !showDefaultCloudEnvironment &&
    orderedCloudEnvironments.length === 0;
  const hasCloudSelection = cloudExecution !== null && cloudExecution !== undefined;
  const activeCloudEnvironmentId = hasCloudSelection
    ? cloudExecution.environmentId?.trim() || null
    : null;
  const activeCloudLabel = hasCloudSelection
    ? formatCloudExecutionLabel(
        cloudRunTarget?.providerLabel ?? m(msg("Cloud")),
        cloudExecution,
        orderedCloudEnvironments,
      )
    : null;
  const hasMatchingConfiguredCloudEnv =
    activeCloudEnvironmentId !== null &&
    orderedCloudEnvironments.some((entry) => entry.environmentId === activeCloudEnvironmentId);

  let fallbackCloudItem: FallbackCloudMenuItem | null = null;
  if (hasCloudSelection && !cloudRunTarget) {
    fallbackCloudItem = {
      value: activeCloudEnvironmentId
        ? cloudEnvironmentValue(activeCloudEnvironmentId)
        : CLOUD_DEFAULT_VALUE,
      label: activeCloudLabel ?? m(msg("Cloud")),
      displayLabel: activeCloudEnvironmentId
        ? redactCloudTargetDisplay(cloudExecution.label?.trim() || activeCloudEnvironmentId)
        : (activeCloudLabel ?? m(msg("Cloud"))),
      environmentId: activeCloudEnvironmentId,
    };
  } else if (activeCloudEnvironmentId && !hasMatchingConfiguredCloudEnv) {
    fallbackCloudItem = {
      value: cloudEnvironmentValue(activeCloudEnvironmentId),
      label: activeCloudLabel ?? redactCloudTargetDisplay(activeCloudEnvironmentId),
      displayLabel: redactCloudTargetDisplay(
        cloudExecution?.label?.trim() || activeCloudEnvironmentId,
      ),
      environmentId: activeCloudEnvironmentId,
    };
  } else if (hasCloudSelection && !activeCloudEnvironmentId && !showDefaultCloudEnvironment) {
    fallbackCloudItem = {
      value: CLOUD_DEFAULT_VALUE,
      label: activeCloudLabel ?? m(msg("Cloud")),
      displayLabel: m(msg("Default environment")),
      environmentId: null,
    };
  }

  const additionalTargets = normalizeAdditionalCloudRunTargets(
    cloudRunTarget,
    input.additionalCloudRunTargets,
  ).map((target) => ({
    target,
    showDefaultEnvironment: supportsDefaultCloudEnvironment(target.cloudCapabilities),
    orderedEnvironments: orderCloudRunTargetEnvironments(target),
  }));

  const createCloudActionLabel = showGuidedCloudEmptyState
    ? m(msg("Add remote environment"))
    : !showDefaultCloudEnvironment
      ? m(msg("Add remote environment…"))
      : m(msg("Create cloud environment…"));

  return {
    showDefaultCloudEnvironment,
    orderedCloudEnvironments,
    showGuidedCloudEmptyState,
    hasCloudSelection,
    activeCloudEnvironmentId,
    activeCloudLabel,
    fallbackCloudItem,
    additionalTargets,
    createCloudActionLabel,
  };
}

export function buildCloudTargetSelectItems(
  input: {
    readonly cloudRunTarget: CloudRunTarget | undefined;
    readonly state: ResolvedCloudTargetMenuState;
    readonly showCreateCloudEnvironment: boolean;
    readonly showManageCloudEnvironments: boolean;
    readonly showContinueElsewhere: boolean;
  },
  m: M,
): Array<{ readonly value: string; readonly label: string }> {
  const { cloudRunTarget, state } = input;
  const items: Array<{ readonly value: string; readonly label: string }> = [];

  if (cloudRunTarget) {
    if (state.showDefaultCloudEnvironment) {
      items.push({ value: CLOUD_DEFAULT_VALUE, label: cloudRunTarget.providerLabel });
    }
    for (const cloudEnv of state.orderedCloudEnvironments) {
      items.push({
        value: cloudEnvironmentValue(cloudEnv.environmentId),
        label: formatCloudExecutionLabel(
          cloudRunTarget.providerLabel,
          { environmentId: cloudEnv.environmentId, label: cloudEnv.label },
          state.orderedCloudEnvironments,
        ),
      });
    }
  }

  if (state.fallbackCloudItem) {
    items.push({
      value: state.fallbackCloudItem.value,
      label: state.fallbackCloudItem.label,
    });
  }

  for (const entry of state.additionalTargets) {
    if (entry.showDefaultEnvironment) {
      items.push({
        value: additionalCloudDefaultValue(entry.target.instanceId),
        label: entry.target.providerLabel,
      });
    }
    for (const cloudEnv of entry.orderedEnvironments) {
      items.push({
        value: additionalCloudEnvironmentValue(entry.target.instanceId, cloudEnv.environmentId),
        label: formatCloudExecutionLabel(
          entry.target.providerLabel,
          { environmentId: cloudEnv.environmentId, label: cloudEnv.label },
          entry.orderedEnvironments,
        ),
      });
    }
  }

  if (input.showContinueElsewhere) {
    items.push({
      value: CONTINUE_ELSEWHERE_VALUE,
      label: m(msg("Move to another machine…")),
    });
  }
  if (input.showCreateCloudEnvironment) {
    items.push({
      value: CREATE_CLOUD_ENVIRONMENT_VALUE,
      label: state.createCloudActionLabel,
    });
  }
  if (input.showManageCloudEnvironments) {
    items.push({
      value: MANAGE_CLOUD_ENVIRONMENTS_VALUE,
      label: m(msg("Manage cloud environments…")),
    });
  }

  return items;
}

export type ResolvedCloudTargetSelection =
  | { readonly kind: "primary"; readonly cloudExecution: ThreadCloudExecution }
  | ({ readonly kind: "additional" } & CloudProviderTargetSelection);

export function resolveCloudTargetSelectionValue(
  value: string,
  state: ResolvedCloudTargetMenuState,
): ResolvedCloudTargetSelection | null {
  if (value === CLOUD_DEFAULT_VALUE) {
    return { kind: "primary", cloudExecution: {} };
  }
  if (value.startsWith(CLOUD_ENV_PREFIX)) {
    const targetId = value.slice(CLOUD_ENV_PREFIX.length);
    const matched = state.orderedCloudEnvironments.find(
      (entry) => entry.environmentId === targetId,
    );
    return {
      kind: "primary",
      cloudExecution: {
        environmentId: targetId,
        label: matched?.label ?? redactCloudTargetDisplay(targetId),
      },
    };
  }
  if (value.startsWith(CLOUD_PROVIDER_PREFIX)) {
    const rest = value.slice(CLOUD_PROVIDER_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep <= 0) return null;
    const encodedInstanceId = rest.slice(0, sep);
    const tail = rest.slice(sep + 1);
    const entry = state.additionalTargets.find(
      (candidate) => encodeURIComponent(candidate.target.instanceId) === encodedInstanceId,
    );
    if (!entry) return null;
    if (tail === "default") {
      return {
        kind: "additional",
        providerInstanceId: entry.target.instanceId,
        cloudExecution: {},
      };
    }
    if (tail.startsWith("env:")) {
      const encodedEnvId = tail.slice(4);
      const matched = entry.orderedEnvironments.find(
        (candidate) => encodeURIComponent(candidate.environmentId) === encodedEnvId,
      );
      if (!matched) return null;
      return {
        kind: "additional",
        providerInstanceId: entry.target.instanceId,
        cloudExecution: {
          environmentId: matched.environmentId,
          label: matched.label,
        },
      };
    }
  }
  return null;
}

function CloudTargetPinButton({
  targetLabel,
  pinned,
  onToggle,
}: {
  readonly targetLabel: string;
  readonly pinned: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const action = pinned
    ? gt`Unpin ${{ name: targetLabel }} as default for new threads`
    : gt`Pin ${{ name: targetLabel }} as default for new threads`;
  return (
    <span
      className={cn(
        "group/pin ml-auto flex shrink-0",
        !pinned &&
          "opacity-0 pointer-coarse:opacity-100 in-data-highlighted:opacity-100 focus-within:opacity-100",
      )}
    >
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label={action}
            aria-pressed={pinned}
            data-cloud-pin-button=""
            onPointerDown={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.preventDefault()}
            onMouseUp={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onToggle();
            }}
          >
            {pinned ? (
              <>
                <PinIcon
                  className="size-3.5 text-primary group-hover/pin:hidden"
                  aria-hidden="true"
                />
                <PinOffIcon className="hidden size-3.5 group-hover/pin:block" aria-hidden="true" />
              </>
            ) : (
              <PinIcon className="size-3.5" aria-hidden="true" />
            )}
          </Button>
        }
        label={action}
      />
    </span>
  );
}

function CloudTargetDefaultRowContent({
  providerLabel,
  pinned,
  onTogglePin,
}: {
  readonly providerLabel: string;
  readonly pinned: boolean;
  readonly onTogglePin?: (() => void) | undefined;
}) {
  return (
    <span className="flex w-full min-w-0 items-center gap-1.5">
      <EnvironmentMachineIcon kind="cloud" className="size-3 shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        <T>Default environment</T>
      </span>
      {onTogglePin ? (
        <CloudTargetPinButton targetLabel={providerLabel} pinned={pinned} onToggle={onTogglePin} />
      ) : null}
    </span>
  );
}

function CloudTargetEnvironmentRowContent({
  label,
  matched,
  isDefault,
  secondaryText,
  pinTargetLabel,
  pinned,
  onTogglePin,
}: {
  readonly label: string;
  readonly matched?: boolean | undefined;
  readonly isDefault?: boolean | undefined;
  readonly secondaryText?: string | undefined;
  readonly pinTargetLabel?: string | undefined;
  readonly pinned?: boolean | undefined;
  readonly onTogglePin?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <span className="flex w-full min-w-0 items-center gap-1.5">
      <EnvironmentMachineIcon kind="cloud" className="size-3 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {matched ? (
        <Badge variant="info" size="sm">
          {gt`Matched`}
        </Badge>
      ) : null}
      {isDefault ? (
        <Badge variant="secondary" size="sm">
          {gt`Default`}
        </Badge>
      ) : null}
      {secondaryText ? (
        <span className="truncate font-mono text-2xs text-muted-foreground">{secondaryText}</span>
      ) : null}
      {pinTargetLabel && onTogglePin ? (
        <CloudTargetPinButton
          targetLabel={pinTargetLabel}
          pinned={pinned === true}
          onToggle={onTogglePin}
        />
      ) : null}
    </span>
  );
}

function CloudTargetSelectableItem({
  variant,
  value,
  disabled,
  children,
}: {
  readonly variant: "menu" | "select";
  readonly value: string;
  readonly disabled: boolean;
  readonly children: ReactNode;
}) {
  if (variant === "menu") {
    return (
      <MenuRadioItem value={value} disabled={disabled} closeOnClick>
        {children}
      </MenuRadioItem>
    );
  }
  return (
    <SelectItem value={value} disabled={disabled}>
      {children}
    </SelectItem>
  );
}

function CloudTargetActionItem({
  variant,
  value,
  onClick,
  children,
}: {
  readonly variant: "menu" | "select";
  readonly value: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  if (variant === "menu") {
    return <MenuItem onClick={onClick}>{children}</MenuItem>;
  }
  return <SelectItem value={value}>{children}</SelectItem>;
}

function CloudTargetGroup({
  variant,
  label,
  radioValue,
  onRadioValueChange,
  hasSelectableItems,
  selectableItems,
  footer,
}: {
  readonly variant: "menu" | "select";
  readonly label: string;
  readonly radioValue?: string | undefined;
  readonly onRadioValueChange?: ((value: string) => void) | undefined;
  readonly hasSelectableItems: boolean;
  readonly selectableItems: ReactNode;
  readonly footer?: ReactNode;
}) {
  if (variant === "menu") {
    return (
      <>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>{label}</MenuGroupLabel>
          {hasSelectableItems ? (
            <MenuRadioGroup value={radioValue ?? ""} onValueChange={onRadioValueChange}>
              {selectableItems}
            </MenuRadioGroup>
          ) : null}
          {footer}
        </MenuGroup>
      </>
    );
  }
  return (
    <>
      <SelectSeparator />
      <SelectGroup>
        <SelectGroupLabel>{label}</SelectGroupLabel>
        {selectableItems}
        {footer}
      </SelectGroup>
    </>
  );
}

interface CloudTargetMenuItemsProps {
  readonly variant: "menu" | "select";
  readonly cloudRunTarget: CloudRunTarget | undefined;
  readonly state: ResolvedCloudTargetMenuState;
  readonly onCloudExecutionChange?:
    | ((cloudExecution: ThreadCloudExecution | null) => void)
    | undefined;
  readonly onSelectCloudProviderTarget?:
    | ((target: CloudProviderTargetSelection) => void)
    | undefined;
  readonly onCreateCloudEnvironment?: (() => void) | undefined;
  readonly onManageCloudEnvironments?: (() => void) | undefined;
}

export function CloudTargetMenuItems({
  variant,
  cloudRunTarget,
  state,
  onCloudExecutionChange,
  onSelectCloudProviderTarget,
  onCreateCloudEnvironment,
  onManageCloudEnvironments,
}: CloudTargetMenuItemsProps) {
  const gt = useGT();
  const m = useMessages();
  const pinnedCloudDefault = useComposerDraftStore((store) => store.pinnedCloudDefault);
  const setPinnedCloudDefault = useComposerDraftStore((store) => store.setPinnedCloudDefault);
  const clearPinnedCloudDefault = useComposerDraftStore((store) => store.clearPinnedCloudDefault);

  const toggleCloudDefaultPin = (
    instanceId: ProviderInstanceId,
    target?: { readonly environmentId?: string; readonly label?: string },
  ) => {
    if (isCloudTargetPinned(pinnedCloudDefault, instanceId, target?.environmentId)) {
      clearPinnedCloudDefault();
      return;
    }
    setPinnedCloudDefault({
      providerInstanceId: instanceId,
      ...(target?.environmentId ? { environmentId: target.environmentId } : {}),
      ...(target?.label ? { label: target.label } : {}),
    });
  };

  const primaryRadioValue = state.hasCloudSelection
    ? state.activeCloudEnvironmentId
      ? cloudEnvironmentValue(state.activeCloudEnvironmentId)
      : CLOUD_DEFAULT_VALUE
    : "";

  const handlePrimaryValueChange = (value: string) => {
    const resolved = resolveCloudTargetSelectionValue(value, state);
    if (resolved?.kind === "primary") {
      onCloudExecutionChange?.(resolved.cloudExecution);
    }
  };

  const handleAdditionalValueChange = (value: string) => {
    const resolved = resolveCloudTargetSelectionValue(value, state);
    if (resolved?.kind === "additional") {
      onSelectCloudProviderTarget?.({
        providerInstanceId: resolved.providerInstanceId,
        cloudExecution: resolved.cloudExecution,
      });
    }
  };

  const fallbackSecondaryText =
    state.fallbackCloudItem?.environmentId &&
    state.fallbackCloudItem.displayLabel !==
      redactCloudTargetDisplay(state.fallbackCloudItem.environmentId)
      ? redactCloudTargetDisplay(state.fallbackCloudItem.environmentId)
      : undefined;

  const fallbackItemElement = state.fallbackCloudItem ? (
    <CloudTargetSelectableItem
      variant={variant}
      value={state.fallbackCloudItem.value}
      disabled={onCloudExecutionChange === undefined}
    >
      <CloudTargetEnvironmentRowContent
        label={state.fallbackCloudItem.displayLabel}
        secondaryText={fallbackSecondaryText}
      />
    </CloudTargetSelectableItem>
  ) : null;

  const hasPrimarySelectableItems =
    state.showDefaultCloudEnvironment ||
    state.orderedCloudEnvironments.length > 0 ||
    state.fallbackCloudItem !== null;

  return (
    <>
      {cloudRunTarget ? (
        <CloudTargetGroup
          variant={variant}
          label={cloudRunTarget.providerLabel}
          radioValue={primaryRadioValue}
          onRadioValueChange={handlePrimaryValueChange}
          hasSelectableItems={hasPrimarySelectableItems}
          selectableItems={
            <>
              {state.showDefaultCloudEnvironment ? (
                <CloudTargetSelectableItem
                  variant={variant}
                  value={CLOUD_DEFAULT_VALUE}
                  disabled={onCloudExecutionChange === undefined}
                >
                  <CloudTargetDefaultRowContent
                    providerLabel={cloudRunTarget.providerLabel}
                    pinned={isCloudTargetPinned(pinnedCloudDefault, cloudRunTarget.instanceId)}
                    onTogglePin={() => toggleCloudDefaultPin(cloudRunTarget.instanceId)}
                  />
                </CloudTargetSelectableItem>
              ) : null}
              {state.orderedCloudEnvironments.map((cloudEnv) => (
                <CloudTargetSelectableItem
                  key={cloudEnv.id}
                  variant={variant}
                  value={cloudEnvironmentValue(cloudEnv.environmentId)}
                  disabled={onCloudExecutionChange === undefined}
                >
                  <CloudTargetEnvironmentRowContent
                    label={cloudEnv.label}
                    matched={cloudEnv.matched}
                    isDefault={cloudEnv.isDefault}
                    secondaryText={redactCloudTargetDisplay(
                      cloudEnv.repo ?? cloudEnv.environmentId,
                    )}
                    pinTargetLabel={cloudEnv.label}
                    pinned={isCloudTargetPinned(
                      pinnedCloudDefault,
                      cloudRunTarget.instanceId,
                      cloudEnv.environmentId,
                    )}
                    onTogglePin={() =>
                      toggleCloudDefaultPin(cloudRunTarget.instanceId, {
                        environmentId: cloudEnv.environmentId,
                        label: cloudEnv.label,
                      })
                    }
                  />
                </CloudTargetSelectableItem>
              ))}
              {fallbackItemElement}
            </>
          }
          footer={
            <>
              {state.showGuidedCloudEmptyState ? (
                <div className="px-2 py-1 text-xs text-muted-foreground">
                  {getCloudEnvironmentSetupHint(cloudRunTarget.cloudCapabilities, m)}
                </div>
              ) : null}
              {onCreateCloudEnvironment ? (
                <CloudTargetActionItem
                  variant={variant}
                  value={CREATE_CLOUD_ENVIRONMENT_VALUE}
                  onClick={onCreateCloudEnvironment}
                >
                  <span
                    className={
                      state.showGuidedCloudEmptyState
                        ? "flex min-w-0 items-center gap-1.5 text-foreground"
                        : ADD_TO_MACHINE_LABEL_CLASS
                    }
                  >
                    <PlusIcon aria-hidden="true" className="size-3" />
                    <span className="min-w-0 truncate">{state.createCloudActionLabel}</span>
                  </span>
                </CloudTargetActionItem>
              ) : null}
              {onManageCloudEnvironments ? (
                <CloudTargetActionItem
                  variant={variant}
                  value={MANAGE_CLOUD_ENVIRONMENTS_VALUE}
                  onClick={onManageCloudEnvironments}
                >
                  <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                    <PlusIcon aria-hidden="true" className="size-3" />
                    <span className="min-w-0 truncate">
                      <T>Manage cloud environments…</T>
                    </span>
                  </span>
                </CloudTargetActionItem>
              ) : null}
            </>
          }
        />
      ) : fallbackItemElement ? (
        <CloudTargetGroup
          variant={variant}
          label={gt`Cloud`}
          radioValue={primaryRadioValue}
          onRadioValueChange={handlePrimaryValueChange}
          hasSelectableItems={true}
          selectableItems={fallbackItemElement}
        />
      ) : null}

      {onSelectCloudProviderTarget
        ? state.additionalTargets.map((entry) => (
            <Fragment key={entry.target.instanceId}>
              <CloudTargetGroup
                variant={variant}
                label={entry.target.providerLabel}
                radioValue=""
                onRadioValueChange={handleAdditionalValueChange}
                hasSelectableItems={
                  entry.showDefaultEnvironment || entry.orderedEnvironments.length > 0
                }
                selectableItems={
                  <>
                    {entry.showDefaultEnvironment ? (
                      <CloudTargetSelectableItem
                        variant={variant}
                        value={additionalCloudDefaultValue(entry.target.instanceId)}
                        disabled={false}
                      >
                        <CloudTargetDefaultRowContent
                          providerLabel={entry.target.providerLabel}
                          pinned={isCloudTargetPinned(pinnedCloudDefault, entry.target.instanceId)}
                          onTogglePin={() => toggleCloudDefaultPin(entry.target.instanceId)}
                        />
                      </CloudTargetSelectableItem>
                    ) : null}
                    {entry.orderedEnvironments.map((cloudEnv) => (
                      <CloudTargetSelectableItem
                        key={cloudEnv.id}
                        variant={variant}
                        value={additionalCloudEnvironmentValue(
                          entry.target.instanceId,
                          cloudEnv.environmentId,
                        )}
                        disabled={false}
                      >
                        <CloudTargetEnvironmentRowContent
                          label={cloudEnv.label}
                          matched={cloudEnv.matched}
                          isDefault={cloudEnv.isDefault}
                          secondaryText={redactCloudTargetDisplay(
                            cloudEnv.repo ?? cloudEnv.environmentId,
                          )}
                          pinTargetLabel={cloudEnv.label}
                          pinned={isCloudTargetPinned(
                            pinnedCloudDefault,
                            entry.target.instanceId,
                            cloudEnv.environmentId,
                          )}
                          onTogglePin={() =>
                            toggleCloudDefaultPin(entry.target.instanceId, {
                              environmentId: cloudEnv.environmentId,
                              label: cloudEnv.label,
                            })
                          }
                        />
                      </CloudTargetSelectableItem>
                    ))}
                  </>
                }
              />
            </Fragment>
          ))
        : null}
    </>
  );
}

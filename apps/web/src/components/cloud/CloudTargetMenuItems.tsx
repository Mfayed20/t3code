import {
  formatCloudExecutionLabel,
  redactCloudTargetDisplay,
  supportsDefaultCloudEnvironment,
} from "@t3tools/client-runtime/cloud-environments";
import type { ProviderInstanceId, ThreadCloudExecution } from "@t3tools/contracts";
import { type M, msg, T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import {
  ADD_TO_MACHINE_LABEL_CLASS,
  orderCloudRunTargetEnvironments,
  type CloudRunTarget,
  type OrderedCloudRunEnvironment,
} from "../BranchToolbar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Badge } from "../ui/badge";
import { SelectGroup, SelectGroupLabel, SelectItem, SelectSeparator } from "../ui/select";

// Action and cloud values cannot collide with server-minted environment IDs.
export const CLOUD_DEFAULT_VALUE = "cloud:default";
const CLOUD_ENV_PREFIX = "cloud:env:";
const CLOUD_PROVIDER_PREFIX = "cloud:provider:";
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

interface FallbackCloudMenuItem {
  readonly value: string;
  readonly label: string;
  readonly displayLabel: string;
  readonly environmentId: string | null;
}

interface ResolvedCloudTargetMenuState {
  readonly showDefaultCloudEnvironment: boolean;
  readonly orderedCloudEnvironments: ReadonlyArray<OrderedCloudRunEnvironment>;
  readonly hasCloudSelection: boolean;
  readonly activeCloudEnvironmentId: string | null;
  readonly activeCloudLabel: string | null;
  readonly fallbackCloudItem: FallbackCloudMenuItem | null;
  readonly additionalTargets: ReadonlyArray<{
    readonly target: CloudRunTarget;
    readonly showDefaultEnvironment: boolean;
    readonly orderedEnvironments: ReadonlyArray<OrderedCloudRunEnvironment>;
  }>;
}

function normalizeAdditionalCloudRunTargets(
  primary: CloudRunTarget | undefined,
  additional: ReadonlyArray<CloudRunTarget> | undefined,
): ReadonlyArray<CloudRunTarget> {
  if (!additional || additional.length === 0) return [];
  const seen = new Set<ProviderInstanceId>();
  if (primary) seen.add(primary.instanceId);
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
  const hasMatchingEnv =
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
  } else if (activeCloudEnvironmentId && !hasMatchingEnv) {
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

  return {
    showDefaultCloudEnvironment,
    orderedCloudEnvironments,
    hasCloudSelection,
    activeCloudEnvironmentId,
    activeCloudLabel,
    fallbackCloudItem,
    additionalTargets,
  };
}

export function buildCloudTargetSelectItems(
  input: {
    readonly cloudRunTarget: CloudRunTarget | undefined;
    readonly state: ResolvedCloudTargetMenuState;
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
    items.push({ value: state.fallbackCloudItem.value, label: state.fallbackCloudItem.label });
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
    items.push({ value: CONTINUE_ELSEWHERE_VALUE, label: m(msg("Move to another machine…")) });
  }
  if (input.showManageCloudEnvironments) {
    items.push({
      value: MANAGE_CLOUD_ENVIRONMENTS_VALUE,
      label: m(msg("Manage cloud environments…")),
    });
  }

  return items;
}

type ResolvedCloudTargetSelection =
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
        cloudExecution: { environmentId: matched.environmentId, label: matched.label },
      };
    }
  }
  return null;
}

function CloudTargetRowContent({
  label,
  matched,
  isDefault,
  secondaryText,
}: {
  readonly label: ReactNode;
  readonly matched?: boolean | undefined;
  readonly isDefault?: boolean | undefined;
  readonly secondaryText?: string | undefined;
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
    </span>
  );
}

function CloudTargetProviderSelectItems({
  showDefaultEnvironment,
  orderedEnvironments,
  disabled,
  defaultValue,
  envValue,
}: {
  readonly showDefaultEnvironment: boolean;
  readonly orderedEnvironments: ReadonlyArray<OrderedCloudRunEnvironment>;
  readonly disabled: boolean;
  readonly defaultValue: string;
  readonly envValue: (environmentId: string) => string;
}) {
  return (
    <>
      {showDefaultEnvironment ? (
        <SelectItem value={defaultValue} disabled={disabled}>
          <CloudTargetRowContent label={<T>Default environment</T>} />
        </SelectItem>
      ) : null}
      {orderedEnvironments.map((cloudEnv) => (
        <SelectItem key={cloudEnv.id} value={envValue(cloudEnv.environmentId)} disabled={disabled}>
          <CloudTargetRowContent
            label={cloudEnv.label}
            matched={cloudEnv.matched}
            isDefault={cloudEnv.isDefault}
            secondaryText={redactCloudTargetDisplay(cloudEnv.repo ?? cloudEnv.environmentId)}
          />
        </SelectItem>
      ))}
    </>
  );
}

interface CloudTargetMenuItemsProps {
  readonly variant: "select";
  readonly cloudRunTarget: CloudRunTarget | undefined;
  readonly state: ResolvedCloudTargetMenuState;
  readonly onCloudExecutionChange?:
    | ((cloudExecution: ThreadCloudExecution | null) => void)
    | undefined;
  readonly onSelectCloudProviderTarget?:
    | ((target: CloudProviderTargetSelection) => void)
    | undefined;
  readonly onManageCloudEnvironments?: (() => void) | undefined;
}

export function CloudTargetMenuItems({
  cloudRunTarget,
  state,
  onCloudExecutionChange,
  onSelectCloudProviderTarget,
  onManageCloudEnvironments,
}: CloudTargetMenuItemsProps) {
  const gt = useGT();
  const fallbackSecondaryText =
    state.fallbackCloudItem?.environmentId &&
    state.fallbackCloudItem.displayLabel !==
      redactCloudTargetDisplay(state.fallbackCloudItem.environmentId)
      ? redactCloudTargetDisplay(state.fallbackCloudItem.environmentId)
      : undefined;

  const fallbackItem = state.fallbackCloudItem ? (
    <SelectItem
      value={state.fallbackCloudItem.value}
      disabled={onCloudExecutionChange === undefined}
    >
      <CloudTargetRowContent
        label={state.fallbackCloudItem.displayLabel}
        secondaryText={fallbackSecondaryText}
      />
    </SelectItem>
  ) : null;

  return (
    <>
      {cloudRunTarget ? (
        <>
          <SelectSeparator />
          <SelectGroup>
            <SelectGroupLabel>{cloudRunTarget.providerLabel}</SelectGroupLabel>
            <CloudTargetProviderSelectItems
              showDefaultEnvironment={state.showDefaultCloudEnvironment}
              orderedEnvironments={state.orderedCloudEnvironments}
              disabled={onCloudExecutionChange === undefined}
              defaultValue={CLOUD_DEFAULT_VALUE}
              envValue={cloudEnvironmentValue}
            />
            {fallbackItem}
            {onManageCloudEnvironments ? (
              <SelectItem value={MANAGE_CLOUD_ENVIRONMENTS_VALUE}>
                <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                  <PlusIcon aria-hidden="true" className="size-3" />
                  <span className="min-w-0 truncate">
                    <T>Manage cloud environments…</T>
                  </span>
                </span>
              </SelectItem>
            ) : null}
          </SelectGroup>
        </>
      ) : fallbackItem ? (
        <>
          <SelectSeparator />
          <SelectGroup>
            <SelectGroupLabel>{gt`Cloud`}</SelectGroupLabel>
            {fallbackItem}
          </SelectGroup>
        </>
      ) : null}

      {onSelectCloudProviderTarget
        ? state.additionalTargets.map((entry) => (
            <Fragment key={entry.target.instanceId}>
              <SelectSeparator />
              <SelectGroup>
                <SelectGroupLabel>{entry.target.providerLabel}</SelectGroupLabel>
                <CloudTargetProviderSelectItems
                  showDefaultEnvironment={entry.showDefaultEnvironment}
                  orderedEnvironments={entry.orderedEnvironments}
                  disabled={false}
                  defaultValue={additionalCloudDefaultValue(entry.target.instanceId)}
                  envValue={(envId) =>
                    additionalCloudEnvironmentValue(entry.target.instanceId, envId)
                  }
                />
              </SelectGroup>
            </Fragment>
          ))
        : null}
    </>
  );
}

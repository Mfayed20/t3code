import { useAtomValue } from "@effect/atom-react";
import {
  getCloudEnvironmentIdFieldMeta,
  getCloudEnvironmentPortalUrl,
  getCloudEnvironmentSetupHint,
  getCloudProviderLabel,
  mergeProviderCloudEnvironments,
  providerHasSettingsField,
  readProviderCloudEnvironments,
  readProviderConfigStringField,
  redactCloudTargetDisplay,
  supportsCloudEnvironmentSync,
  supportsDefaultCloudEnvironment,
} from "@t3tools/client-runtime/cloud-environments";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProviderCloudEnvironment,
  ProviderInstanceId,
  ServerProviderCloudCapabilities,
  ServerProviderCloudEnvironment,
} from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react";
import { CloudIcon, PlusIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  CreateCloudEnvironmentDialog,
  type CreateCloudEnvironmentDialogProps,
} from "../cloud/CreateCloudEnvironmentDialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { SettingsRow, SettingsSection } from "./settingsLayout";

interface ProviderCloudEnvironmentsSectionProps {
  readonly environmentId?: EnvironmentId | undefined;
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly displayName: string;
  readonly config: unknown;
  readonly cloudCapabilities?: ServerProviderCloudCapabilities | undefined;
  readonly syncedEnvironments?: ReadonlyArray<ServerProviderCloudEnvironment> | undefined;
  readonly documentationUrl?: string | null | undefined;
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
  readonly onUpdateConfig: (nextConfig: Record<string, unknown> | undefined) => void;
  readonly listCloudEnvironments?:
    | CreateCloudEnvironmentDialogProps["listCloudEnvironments"]
    | undefined;
}

function isConfigRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ProviderCloudEnvironmentsSection({
  environmentId,
  instanceId,
  driver,
  displayName,
  config,
  cloudCapabilities,
  syncedEnvironments,
  documentationUrl,
  readOnly,
  canWriteSettings,
  onUpdateConfig,
  listCloudEnvironments,
}: ProviderCloudEnvironmentsSectionProps) {
  const gt = useGT();
  const m = useMessages();
  const [draftLabel, setDraftLabel] = useState("");
  const [draftEnvironmentId, setDraftEnvironmentId] = useState("");
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
  const [localSyncedEnvironments, setLocalSyncedEnvironments] = useState<
    ReadonlyArray<ServerProviderCloudEnvironment> | undefined
  >(undefined);

  const canListCloudEnvironments = useAtomValue(
    serverEnvironment.listCloudEnvironments.permissionAtom(environmentId ?? null),
  );
  const canCreateCloudEnvironment = useAtomValue(
    serverEnvironment.createCloudEnvironment.permissionAtom(environmentId ?? null),
  );
  const defaultListCloudEnvironmentsCommand = useAtomCommand(
    serverEnvironment.listCloudEnvironments,
    {
      reportFailure: false,
    },
  );
  const listCloudEnvironmentsCommand = listCloudEnvironments ?? defaultListCloudEnvironmentsCommand;

  const cloudProviderLabel = getCloudProviderLabel(driver, displayName, m);
  const idFieldMeta = getCloudEnvironmentIdFieldMeta(cloudCapabilities, m);
  const showDefaultEnvironment = supportsDefaultCloudEnvironment(cloudCapabilities);
  const showSync = supportsCloudEnvironmentSync(cloudCapabilities);
  const canShowSyncButton = Boolean(environmentId) && showSync && canListCloudEnvironments;
  const canShowNewEnvironmentButton =
    Boolean(environmentId) &&
    (canCreateCloudEnvironment || canListCloudEnvironments || canWriteSettings);
  const configRecord = isConfigRecord(config) ? config : undefined;
  const manualEnvironments = readProviderCloudEnvironments(configRecord);
  const effectiveSynced = localSyncedEnvironments ?? syncedEnvironments;
  const resolvedEnvironments = mergeProviderCloudEnvironments(effectiveSynced, manualEnvironments);
  const portalUrl = getCloudEnvironmentPortalUrl({
    cloudEnvironments: effectiveSynced,
    documentationUrl,
  });
  const hasCloudBinaryPathField = providerHasSettingsField(driver, "cloudBinaryPath");
  const cloudBinaryPath = hasCloudBinaryPathField
    ? readProviderConfigStringField(configRecord, "cloudBinaryPath")
    : "";
  const disabled = readOnly || !canWriteSettings;
  const canAdd = !disabled && draftLabel.trim().length > 0 && draftEnvironmentId.trim().length > 0;

  const commitCloudEnvironments = (nextEnvironments: ReadonlyArray<ProviderCloudEnvironment>) => {
    onUpdateConfig({
      ...configRecord,
      cloudEnvironments: [...nextEnvironments],
    });
  };

  const upsertManualEnvironment = ({
    label,
    environmentId: nextEnvId,
  }: {
    readonly label: string;
    readonly environmentId: string;
  }) => {
    if (disabled) return false;
    const trimmedLabel = label.trim();
    const trimmedEnvId = nextEnvId.trim();
    if (!trimmedLabel || !trimmedEnvId) return false;
    const existingIndex = manualEnvironments.findIndex(
      (entry) => entry.environmentId === trimmedEnvId,
    );
    if (existingIndex >= 0) {
      commitCloudEnvironments(
        manualEnvironments.map((entry, index) =>
          index === existingIndex ? { ...entry, label: trimmedLabel } : entry,
        ),
      );
    } else {
      commitCloudEnvironments([
        ...manualEnvironments,
        { id: randomUUID(), label: trimmedLabel, environmentId: trimmedEnvId },
      ]);
    }
    return true;
  };

  const handleAdd = (event: FormEvent) => {
    event.preventDefault();
    const label = draftLabel.trim();
    const envId = draftEnvironmentId.trim();
    if (!label || !envId || disabled) return;
    upsertManualEnvironment({ label, environmentId: envId });
    setDraftLabel("");
    setDraftEnvironmentId("");
  };

  const handleRemove = (id: string) => {
    if (disabled) return;
    commitCloudEnvironments(manualEnvironments.filter((entry) => entry.id !== id));
  };

  const handleSync = async () => {
    if (!environmentId || isSyncing || !showSync || !canListCloudEnvironments) return;
    setIsSyncing(true);
    setSyncMessage(null);
    const result = await listCloudEnvironmentsCommand({
      environmentId,
      input: { instanceId, refresh: true },
    });
    setIsSyncing(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setSyncMessage(thrownErrorMessage(error, m) ?? gt`Could not sync cloud environments.`);
      }
      return;
    }
    setLocalSyncedEnvironments(result.value.environments);
    const count = result.value.environments.length;
    if (count === 0 && result.value.note) {
      setSyncMessage(result.value.note);
    } else {
      setSyncMessage(
        gt`${plural(
          { count },
          {
            one: part`Synced ${{ count }} cloud environment.`,
            other: part`Synced ${{ count }} cloud environments.`,
          },
        )}`,
      );
    }
  };

  const handleCommitCloudBinaryPath = (value: string) => {
    if (disabled) return;
    const trimmed = value.trim();
    const nextConfig = { ...configRecord };
    if (trimmed.length > 0) {
      nextConfig.cloudBinaryPath = trimmed;
    } else {
      delete nextConfig.cloudBinaryPath;
    }
    onUpdateConfig(nextConfig);
  };

  return (
    <SettingsSection
      title={gt`Cloud environments`}
      headerAction={
        canShowSyncButton || canShowNewEnvironmentButton ? (
          <div className="flex items-center gap-1.5">
            {canShowSyncButton ? (
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                disabled={readOnly || isSyncing}
                onClick={() => void handleSync()}
              >
                <RefreshCwIcon
                  className={isSyncing ? "size-3 animate-spin" : "size-3"}
                  aria-hidden="true"
                />
                {isSyncing ? gt`Syncing…` : gt`Sync`}
              </Button>
            ) : null}
            {canShowNewEnvironmentButton ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={readOnly}
                onClick={() => setIsCreateDialogOpen(true)}
              >
                <PlusIcon className="size-3" aria-hidden="true" />
                {gt`New environment`}
              </Button>
            ) : null}
          </div>
        ) : undefined
      }
      inert={readOnly}
      aria-disabled={readOnly || undefined}
      className={readOnly ? "opacity-50 select-none" : undefined}
    >
      {showDefaultEnvironment ? (
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-1.5">
              <CloudIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span>{gt`Default environment`}</span>
            </span>
          }
          description={gt`Runs sessions in ${{ provider: cloudProviderLabel }} using the provider CLI default environment.`}
          control={
            <Badge variant="secondary" size="sm">
              {gt`Built-in`}
            </Badge>
          }
        />
      ) : resolvedEnvironments.length === 0 ? (
        <div className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {getCloudEnvironmentSetupHint(cloudCapabilities, m)}
        </div>
      ) : null}

      {resolvedEnvironments.map((environment) => {
        const manualMatch = manualEnvironments.find(
          (entry) => entry.environmentId === environment.environmentId,
        );
        return (
          <SettingsRow
            key={environment.id}
            title={
              <span className="inline-flex items-center gap-1.5">
                <CloudIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span>{redactCloudTargetDisplay(environment.label)}</span>
                {environment.source === "account" ? (
                  <Badge variant="secondary" size="sm">
                    {gt`Synced`}
                  </Badge>
                ) : null}
                {environment.isDefault ? (
                  <Badge variant="outline" size="sm">
                    {gt`Default`}
                  </Badge>
                ) : null}
              </span>
            }
            description={
              <span className="flex flex-wrap items-center gap-2">
                {environment.repo ? (
                  <span className="text-xs text-muted-foreground">{environment.repo}</span>
                ) : null}
                <code className="text-xs text-muted-foreground">
                  {redactCloudTargetDisplay(environment.environmentId)}
                </code>
              </span>
            }
            control={
              manualMatch ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  disabled={disabled}
                  onClick={() => handleRemove(manualMatch.id)}
                  aria-label={gt`Remove cloud environment ${{ name: manualMatch.label }}`}
                >
                  <Trash2Icon className="size-3.5" aria-hidden="true" />
                  {gt`Remove`}
                </Button>
              ) : undefined
            }
          />
        );
      })}

      {syncMessage ? (
        <div className="px-3 py-2 text-xs text-muted-foreground sm:px-4" role="status">
          {syncMessage}
        </div>
      ) : null}

      <form onSubmit={handleAdd} className="px-3 py-3 sm:px-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            id={`provider-instance-${instanceId}-cloud-env-label`}
            aria-label={gt`Environment label`}
            size="sm"
            className="min-w-0 flex-1"
            placeholder={gt`Label (e.g. t3code)`}
            value={draftLabel}
            onChange={(event) => setDraftLabel(event.target.value)}
            disabled={disabled}
            spellCheck={false}
          />
          <Input
            id={`provider-instance-${instanceId}-cloud-env-id`}
            aria-label={idFieldMeta.label}
            size="sm"
            font="mono"
            className="min-w-0 flex-[1.4]"
            placeholder={`${idFieldMeta.label} (${idFieldMeta.placeholder})`}
            value={draftEnvironmentId}
            onChange={(event) => setDraftEnvironmentId(event.target.value)}
            disabled={disabled}
            spellCheck={false}
          />
          <Button
            id={`provider-instance-${instanceId}-cloud-env-add`}
            type="submit"
            size="sm"
            variant="outline"
            disabled={!canAdd}
            className="shrink-0"
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
            {gt`Add environment`}
          </Button>
        </div>
      </form>

      {hasCloudBinaryPathField ? (
        <SettingsRow
          title={gt`Cloud CLI binary`}
          description={gt`Optional path or command used when launching remote-agent cloud sessions (defaults to agy).`}
          control={
            <DraftInput
              id={`provider-instance-${instanceId}-cloud-binary-path`}
              size="sm"
              font="mono"
              className="w-full @min-[32rem]/settings-row:w-56"
              value={cloudBinaryPath}
              onCommit={handleCommitCloudBinaryPath}
              disabled={disabled}
              placeholder="agy"
              spellCheck={false}
            />
          }
        />
      ) : null}

      {environmentId && canShowNewEnvironmentButton ? (
        <CreateCloudEnvironmentDialog
          open={isCreateDialogOpen}
          onOpenChange={setIsCreateDialogOpen}
          environmentId={environmentId}
          instanceId={instanceId}
          driver={driver}
          providerLabel={cloudProviderLabel}
          cloudCapabilities={cloudCapabilities}
          portalUrl={portalUrl}
          {...(disabled ? {} : { onLinkManual: upsertManualEnvironment })}
          {...(listCloudEnvironments ? { listCloudEnvironments } : {})}
          onSynced={(result) => setLocalSyncedEnvironments(result.environments)}
        />
      ) : null}
    </SettingsSection>
  );
}

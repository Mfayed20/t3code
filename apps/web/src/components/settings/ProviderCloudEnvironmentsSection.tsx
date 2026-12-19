import {
  cloudEnvironmentPlaceholder,
  cloudProviderDisplayName,
  mergeProviderCloudEnvironments,
  readProviderCloudEnvironments,
  redactCloudTargetDisplay,
  supportsDefaultCloudEnvironment,
} from "@t3tools/client-runtime/cloud-environments";
import type {
  ProviderCloudEnvironment,
  ProviderInstanceId,
  ServerProviderCloudCapabilities,
  ServerProviderCloudEnvironment,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon, CloudIcon, PencilIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { randomUUID } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow, SettingsSection } from "./settingsLayout";

interface ProviderCloudEnvironmentsSectionProps {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly displayName: string;
  readonly config: unknown;
  readonly cloudCapabilities?: ServerProviderCloudCapabilities | undefined;
  readonly syncedEnvironments?: ReadonlyArray<ServerProviderCloudEnvironment> | undefined;
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
  readonly onUpdateConfig: (nextConfig: Record<string, unknown> | undefined) => void;
}

function isConfigRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ProviderCloudEnvironmentsSection({
  instanceId,
  driver,
  displayName,
  config,
  cloudCapabilities,
  syncedEnvironments,
  readOnly,
  canWriteSettings,
  onUpdateConfig,
}: ProviderCloudEnvironmentsSectionProps) {
  const gt = useGT();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftEnvironmentId, setDraftEnvironmentId] = useState("");
  const [draftLabel, setDraftLabel] = useState("");
  const [draftRepo, setDraftRepo] = useState("");

  const providerName = cloudProviderDisplayName(driver, displayName) ?? gt`Provider`;
  const cloudProviderLabel = /cloud$/i.test(providerName)
    ? providerName
    : gt`${{ name: providerName }} Cloud`;
  const placeholder = cloudEnvironmentPlaceholder(cloudCapabilities);
  const showDefaultEnvironment = supportsDefaultCloudEnvironment(cloudCapabilities);
  const configRecord = isConfigRecord(config) ? config : undefined;
  const manualEnvironments = readProviderCloudEnvironments(configRecord);
  const resolvedEnvironments = mergeProviderCloudEnvironments(
    syncedEnvironments,
    manualEnvironments,
  );
  const disabled = readOnly || !canWriteSettings;
  const trimmedEnvironmentId = draftEnvironmentId.trim();
  const isDuplicateEditId =
    editingId !== null &&
    manualEnvironments.some(
      (entry) => entry.id !== editingId && entry.environmentId === trimmedEnvironmentId,
    );
  const canSubmit = !disabled && trimmedEnvironmentId.length > 0 && !isDuplicateEditId;

  const commitCloudEnvironments = (nextEnvironments: ReadonlyArray<ProviderCloudEnvironment>) => {
    onUpdateConfig({ ...configRecord, cloudEnvironments: [...nextEnvironments] });
  };

  const resetForm = () => {
    setEditingId(null);
    setDraftEnvironmentId("");
    setDraftLabel("");
    setDraftRepo("");
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    const label = draftLabel.trim() || trimmedEnvironmentId;
    const repo = draftRepo.trim();
    const fields = {
      label,
      environmentId: trimmedEnvironmentId,
      ...(repo ? { repo } : {}),
    };

    if (editingId !== null) {
      commitCloudEnvironments(
        manualEnvironments.map((entry) =>
          entry.id === editingId ? { id: entry.id, ...fields } : entry,
        ),
      );
      resetForm();
      return;
    }

    const existingIndex = manualEnvironments.findIndex(
      (entry) => entry.environmentId === trimmedEnvironmentId,
    );
    commitCloudEnvironments(
      existingIndex >= 0
        ? manualEnvironments.map((entry, index) =>
            index === existingIndex ? { id: entry.id, ...fields } : entry,
          )
        : [...manualEnvironments, { id: randomUUID(), ...fields }],
    );
    resetForm();
  };

  const handleEdit = (entry: ProviderCloudEnvironment) => {
    setEditingId(entry.id);
    setDraftEnvironmentId(entry.environmentId);
    setDraftLabel(entry.label);
    setDraftRepo(entry.repo ?? "");
  };

  const handleRemove = (id: string) => {
    if (disabled) return;
    if (editingId === id) resetForm();
    commitCloudEnvironments(manualEnvironments.filter((entry) => entry.id !== id));
  };

  return (
    <SettingsSection
      title={gt`Cloud environments`}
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
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    disabled={disabled}
                    onClick={() => handleEdit(manualMatch)}
                    aria-label={gt`Edit cloud environment ${{ name: manualMatch.label }}`}
                  >
                    <PencilIcon className="size-3.5" aria-hidden="true" />
                    {gt`Edit`}
                  </Button>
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
                </div>
              ) : undefined
            }
          />
        );
      })}

      <form onSubmit={handleSubmit} className="px-3 py-3 sm:px-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            id={`provider-instance-${instanceId}-cloud-env-id`}
            aria-label={gt`Environment ID`}
            size="sm"
            font="mono"
            className="min-w-0 flex-[1.3]"
            placeholder={placeholder}
            value={draftEnvironmentId}
            onChange={(event) => setDraftEnvironmentId(event.target.value)}
            disabled={disabled}
            spellCheck={false}
          />
          <Input
            id={`provider-instance-${instanceId}-cloud-env-label`}
            aria-label={gt`Environment label`}
            size="sm"
            className="min-w-0 flex-1"
            placeholder={gt`Label (optional)`}
            value={draftLabel}
            onChange={(event) => setDraftLabel(event.target.value)}
            disabled={disabled}
            spellCheck={false}
          />
          <Input
            id={`provider-instance-${instanceId}-cloud-env-repo`}
            aria-label={gt`Repository`}
            size="sm"
            font="mono"
            className="min-w-0 flex-1"
            placeholder="owner/repo"
            value={draftRepo}
            onChange={(event) => setDraftRepo(event.target.value)}
            disabled={disabled}
            spellCheck={false}
          />
          <div className="flex shrink-0 items-center gap-1">
            <Button
              id={`provider-instance-${instanceId}-cloud-env-add`}
              type="submit"
              size="sm"
              variant="outline"
              disabled={!canSubmit}
            >
              {editingId !== null ? (
                <>
                  <CheckIcon className="size-3.5" aria-hidden="true" />
                  {gt`Save`}
                </>
              ) : (
                <>
                  <PlusIcon className="size-3.5" aria-hidden="true" />
                  {gt`Add environment`}
                </>
              )}
            </Button>
            {editingId !== null ? (
              <Button type="button" size="sm" variant="ghost-muted" onClick={resetForm}>
                <XIcon className="size-3.5" aria-hidden="true" />
                {gt`Cancel`}
              </Button>
            ) : null}
          </div>
        </div>
      </form>
    </SettingsSection>
  );
}

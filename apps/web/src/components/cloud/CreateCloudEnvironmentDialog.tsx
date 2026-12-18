import { useAtomValue } from "@effect/atom-react";
import {
  getCloudEnvironmentIdFieldMeta,
  getCloudEnvironmentPortalUrl,
  getCloudEnvironmentSetupHint,
  sanitizeCloudUrl,
  supportsCloudEnvironmentCreate,
  supportsCloudEnvironmentCreateConfig,
  supportsCloudEnvironmentSync,
} from "@t3tools/client-runtime/cloud-environments";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommand,
  type AtomCommandOptions,
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  CloudEnvironmentNetworkAccess,
  EnvironmentId,
  ProviderCloudEnvironmentsListResult,
  ProviderInstanceId,
  ServerProviderCloudCapabilities,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { CloudIcon, ExternalLinkIcon, Link2Icon, PlusIcon, RefreshCwIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

type AtomCommandRunner<C> =
  C extends AtomCommand<infer W, infer A, infer E>
    ? (value: W, call?: Pick<AtomCommandOptions, "signal">) => Promise<AtomCommandResult<A, E>>
    : never;

export interface CreateCloudEnvironmentDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly driver?: string | undefined;
  readonly providerLabel: string;
  readonly cloudCapabilities?: ServerProviderCloudCapabilities | undefined;
  readonly portalUrl?: string | null | undefined;
  readonly documentationUrl?: string | null | undefined;
  readonly cloudEnvironments?: ReadonlyArray<{ readonly url?: string | undefined }> | undefined;
  readonly cwd?: string | null | undefined;
  readonly onCreatedOrLinked?: (selection: {
    readonly environmentId: string;
    readonly label: string;
  }) => void;
  readonly onLinkManual?: (entry: {
    readonly label: string;
    readonly environmentId: string;
  }) => Promise<boolean> | boolean | void;
  readonly onSynced?: (result: ProviderCloudEnvironmentsListResult) => void;
  readonly createCloudEnvironment?:
    | AtomCommandRunner<typeof serverEnvironment.createCloudEnvironment>
    | undefined;
  readonly listCloudEnvironments?:
    | AtomCommandRunner<typeof serverEnvironment.listCloudEnvironments>
    | undefined;
}

function defaultProjectNameFromCwd(cwd: string | null | undefined): string {
  const trimmed = cwd?.trim();
  if (!trimmed) return "";
  const normalized = trimmed.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/);
  return parts.at(-1)?.trim() ?? "";
}

function parseEnvironmentVariableLines(raw: string): ReadonlyArray<{
  readonly name: string;
  readonly value: string;
}> {
  const vars: Array<{ name: string; value: string }> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1);
    if (name.length > 0) {
      vars.push({ name, value });
    }
  }
  return vars;
}

export function CreateCloudEnvironmentDialog(props: CreateCloudEnvironmentDialogProps) {
  const bodyKey = `${props.environmentId}:${props.instanceId}:${props.driver ?? ""}:${props.cloudCapabilities?.environmentIdKind ?? ""}:${String(props.cloudCapabilities?.supportsCreateEnvironment ?? "")}:${props.cwd ?? ""}`;
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-h-[85dvh] max-w-md">
        {props.open ? <CreateCloudEnvironmentDialogBody key={bodyKey} {...props} /> : null}
      </DialogPopup>
    </Dialog>
  );
}

function CreateCloudEnvironmentDialogBody({
  onOpenChange,
  environmentId,
  instanceId,
  providerLabel,
  cloudCapabilities,
  portalUrl,
  documentationUrl,
  cloudEnvironments,
  cwd,
  onCreatedOrLinked,
  onLinkManual,
  onSynced,
  createCloudEnvironment,
  listCloudEnvironments,
}: CreateCloudEnvironmentDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const canListCloudEnvironments = useAtomValue(
    serverEnvironment.listCloudEnvironments.permissionAtom(environmentId),
  );
  const canCreateCloudEnvironment = useAtomValue(
    serverEnvironment.createCloudEnvironment.permissionAtom(environmentId),
  );

  const canSyncAccount =
    supportsCloudEnvironmentSync(cloudCapabilities) && canListCloudEnvironments;
  const canCreateInApp =
    supportsCloudEnvironmentCreate(cloudCapabilities) && canCreateCloudEnvironment;
  const supportsCreateConfig = supportsCloudEnvironmentCreateConfig(cloudCapabilities);
  const idKind = cloudCapabilities?.environmentIdKind ?? "environment_id";
  const isProjectIdKind = idKind === "project_id";
  const resolvedPortalUrl =
    sanitizeCloudUrl(portalUrl) ??
    getCloudEnvironmentPortalUrl({ documentationUrl, cloudEnvironments });
  const idFieldMeta = getCloudEnvironmentIdFieldMeta(cloudCapabilities, m);
  const showPortalCreationRequired =
    cloudCapabilities?.executionMode === "native_cloud" &&
    !supportsCloudEnvironmentCreate(cloudCapabilities) &&
    supportsCloudEnvironmentSync(cloudCapabilities);

  const [name, setName] = useState(() => (isProjectIdKind ? defaultProjectNameFromCwd(cwd) : ""));
  const [networkAccess, setNetworkAccess] = useState<CloudEnvironmentNetworkAccess>("limited");
  const [setupScript, setSetupScript] = useState("");
  const [envVarsText, setEnvVarsText] = useState("");
  const [manualLabel, setManualLabel] = useState("");
  const [manualEnvId, setManualEnvId] = useState("");
  const [manualLinkExpanded, setManualLinkExpanded] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isLinking, setIsLinking] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const showManualLink = !canCreateInApp || manualLinkExpanded;

  const defaultCreateCloudEnvCommand = useAtomCommand(serverEnvironment.createCloudEnvironment, {
    reportFailure: false,
  });
  const defaultListCloudEnvsCommand = useAtomCommand(serverEnvironment.listCloudEnvironments, {
    reportFailure: false,
  });
  const createCloudEnvCommand = createCloudEnvironment ?? defaultCreateCloudEnvCommand;
  const listCloudEnvsCommand = listCloudEnvironments ?? defaultListCloudEnvsCommand;

  const dialogTitle =
    idKind === "remote_url"
      ? gt`Add ${{ provider: providerLabel }} remote server`
      : idKind === "ssh_target"
        ? gt`Add ${{ provider: providerLabel }} SSH host`
        : gt`New ${{ provider: providerLabel }} environment`;

  const dialogDescription = getCloudEnvironmentSetupHint(cloudCapabilities, m);

  const manualLabelPlaceholder =
    idKind === "remote_url"
      ? gt`Label (e.g. Remote server)`
      : idKind === "ssh_target"
        ? gt`Label (e.g. Build host)`
        : gt`Label (e.g. t3code)`;

  const manualSubmitLabel =
    idKind === "remote_url"
      ? gt`Save remote server`
      : idKind === "ssh_target"
        ? gt`Save SSH host`
        : gt`Link environment`;

  const handleSync = async () => {
    if (!canSyncAccount || isSyncing) return;
    setIsSyncing(true);
    setErrorMessage(null);
    setStatusMessage(null);
    const result = await listCloudEnvsCommand({
      environmentId,
      input: { instanceId, refresh: true },
    });
    setIsSyncing(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setErrorMessage(
          thrownErrorMessage(error, m) ?? gt`Could not sync cloud environments right now.`,
        );
      }
      return;
    }
    const value = result.value;
    onSynced?.(value);
    const count = value.environments.length;
    if (count > 0) {
      setStatusMessage(
        gt`${plural(
          { count },
          {
            one: part`Synced ${{ count }} cloud environment.`,
            other: part`Synced ${{ count }} cloud environments.`,
          },
        )}`,
      );
    } else {
      setStatusMessage(value.note ?? gt`No cloud environments were found on this account yet.`);
    }
  };

  const handleCreateSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName || !canCreateInApp || isCreating) return;
    setIsCreating(true);
    setErrorMessage(null);
    setStatusMessage(null);
    const envVars = parseEnvironmentVariableLines(envVarsText);
    const result = await createCloudEnvCommand({
      environmentId,
      input: {
        instanceId,
        name: trimmedName,
        ...(supportsCreateConfig ? { networkAccess } : {}),
        ...(supportsCreateConfig && setupScript.trim() ? { setupScript: setupScript.trim() } : {}),
        ...(supportsCreateConfig && envVars.length > 0 ? { environmentVariables: envVars } : {}),
        ...(cwd?.trim() ? { cwd: cwd.trim() } : {}),
      },
    });
    setIsCreating(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setErrorMessage(thrownErrorMessage(error, m) ?? gt`Could not create cloud environment.`);
      }
      return;
    }
    const created = result.value.environment;
    if (created) {
      onCreatedOrLinked?.({
        environmentId: created.id,
        label: created.name,
      });
      onOpenChange(false);
      return;
    }
    setStatusMessage(
      result.value.note ??
        gt`Finish creating this environment in your provider portal, then click Sync.`,
    );
  };

  const handleManualSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const label = manualLabel.trim();
    const envId = manualEnvId.trim();
    if (!label || !envId || isLinking) return;
    setIsLinking(true);
    setErrorMessage(null);
    const linked = await Promise.resolve()
      .then(() => onLinkManual?.({ label, environmentId: envId }))
      .then(
        (result) => result !== false,
        () => false,
      );
    setIsLinking(false);
    if (!linked) {
      return;
    }
    onCreatedOrLinked?.({ environmentId: envId, label });
    onOpenChange(false);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <span className="flex items-center gap-2">
            <CloudIcon className="size-4 text-muted-foreground" aria-hidden="true" />
            <span>{dialogTitle}</span>
          </span>
        </DialogTitle>
        <DialogDescription>{dialogDescription}</DialogDescription>
      </DialogHeader>

      <DialogPanel>
        <div className="space-y-4">
          {resolvedPortalUrl !== null || canSyncAccount ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3 py-2">
              {resolvedPortalUrl !== null ? (
                <a
                  href={resolvedPortalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
                >
                  <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                  <span>{gt`Open ${{ provider: providerLabel }}`}</span>
                </a>
              ) : (
                <span />
              )}
              {canSyncAccount ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={isSyncing}
                  onClick={() => void handleSync()}
                >
                  <RefreshCwIcon
                    className={isSyncing ? "size-3 animate-spin" : "size-3"}
                    aria-hidden="true"
                  />
                  {isSyncing ? gt`Syncing…` : gt`Sync from account`}
                </Button>
              ) : null}
            </div>
          ) : null}

          {canCreateInApp ? (
            <form
              id="create-cloud-env-form"
              onSubmit={(e) => void handleCreateSubmit(e)}
              className="space-y-3"
            >
              <div className="space-y-1.5">
                <label
                  htmlFor="create-cloud-env-name"
                  className="text-xs font-medium text-foreground"
                >
                  {isProjectIdKind ? gt`Project name` : gt`Environment name`}
                </label>
                <Input
                  id="create-cloud-env-name"
                  size="sm"
                  placeholder={gt`e.g. t3code`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  disabled={isCreating}
                  spellCheck={false}
                />
              </div>

              {supportsCreateConfig ? (
                <>
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Network access</T>
                    </span>
                    <div
                      className="grid grid-cols-3 gap-1.5"
                      role="group"
                      aria-label={gt`Network access`}
                    >
                      {(
                        [
                          { id: "limited", label: gt`Limited` },
                          { id: "full", label: gt`Full` },
                          { id: "none", label: gt`None` },
                        ] as const
                      ).map((option) => (
                        <Button
                          key={option.id}
                          type="button"
                          size="xs"
                          variant={networkAccess === option.id ? "secondary" : "outline"}
                          aria-pressed={networkAccess === option.id}
                          onClick={() => setNetworkAccess(option.id)}
                          disabled={isCreating}
                        >
                          {option.label}
                        </Button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="create-cloud-env-setup"
                      className="text-xs font-medium text-foreground"
                    >
                      {gt`Setup script (optional)`}
                    </label>
                    <Textarea
                      id="create-cloud-env-setup"
                      size="sm"
                      rows={2}
                      placeholder={gt`pnpm install`}
                      value={setupScript}
                      onChange={(event) => setSetupScript(event.target.value)}
                      disabled={isCreating}
                      spellCheck={false}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="create-cloud-env-vars"
                      className="text-xs font-medium text-foreground"
                    >
                      {gt`Environment variables (optional)`}
                    </label>
                    <Textarea
                      id="create-cloud-env-vars"
                      size="sm"
                      rows={2}
                      placeholder={gt`NODE_ENV=development`}
                      value={envVarsText}
                      onChange={(event) => setEnvVarsText(event.target.value)}
                      disabled={isCreating}
                      spellCheck={false}
                    />
                  </div>
                </>
              ) : null}
            </form>
          ) : showPortalCreationRequired ? (
            <div className="space-y-1.5 rounded-lg border bg-card p-3 text-xs text-muted-foreground">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <Badge variant="secondary" size="sm">
                  {providerLabel}
                </Badge>
                <span>{gt`Portal creation required`}</span>
              </div>
              <p>
                {gt`Open ${{ provider: providerLabel }} to create environments, then click Sync from account above or paste an existing environment ID below.`}
              </p>
            </div>
          ) : null}

          {canCreateInApp && onLinkManual ? (
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              onClick={() => setManualLinkExpanded((prev) => !prev)}
            >
              <Link2Icon aria-hidden="true" />
              <span>
                {showManualLink
                  ? gt`Hide link existing environment ID`
                  : gt`Or link an existing environment ID`}
              </span>
            </Button>
          ) : null}

          {showManualLink && onLinkManual ? (
            <form
              id="link-cloud-env-form"
              onSubmit={(e) => void handleManualSubmit(e)}
              className="space-y-2.5 rounded-lg border bg-muted/20 p-3"
            >
              <div className="text-xs font-medium text-foreground">
                {idKind === "remote_url" ? (
                  <T>Save remote server</T>
                ) : idKind === "ssh_target" ? (
                  <T>Save remote SSH host</T>
                ) : (
                  <T>Link existing environment</T>
                )}
              </div>
              <Input
                aria-label={gt`Environment label`}
                size="sm"
                placeholder={manualLabelPlaceholder}
                value={manualLabel}
                onChange={(event) => setManualLabel(event.target.value)}
                disabled={isLinking}
                spellCheck={false}
              />
              <Input
                aria-label={idFieldMeta.label}
                size="sm"
                font="mono"
                placeholder={`${idFieldMeta.label} (${idFieldMeta.placeholder})`}
                value={manualEnvId}
                onChange={(event) => setManualEnvId(event.target.value)}
                disabled={isLinking}
                spellCheck={false}
              />
              {idKind !== "environment_id" ? (
                <p className="text-xs text-muted-foreground">{idFieldMeta.description}</p>
              ) : null}
              <Button
                type="submit"
                size="xs"
                variant="outline"
                disabled={isLinking || !manualLabel.trim() || !manualEnvId.trim()}
              >
                <Link2Icon className="size-3" aria-hidden="true" />
                {manualSubmitLabel}
              </Button>
            </form>
          ) : null}

          {statusMessage ? (
            <p className="text-xs text-muted-foreground" role="status">
              {statusMessage}
            </p>
          ) : null}

          {errorMessage ? (
            <p className="text-xs text-destructive" role="alert">
              {errorMessage}
            </p>
          ) : null}
        </div>
      </DialogPanel>

      <DialogFooter>
        <Button type="button" size="sm" variant="outline" onClick={() => onOpenChange(false)}>
          <T>Cancel</T>
        </Button>
        {canCreateInApp ? (
          <Button
            type="submit"
            form="create-cloud-env-form"
            size="sm"
            data-slot="dialog-action"
            disabled={isCreating || !name.trim()}
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
            {isCreating ? gt`Creating…` : gt`Create environment`}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}

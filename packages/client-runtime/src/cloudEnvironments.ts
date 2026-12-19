import {
  normalizeThreadCloudExecution,
  threadCloudExecutionsEqual,
  type ProviderCloudEnvironment,
  type ServerProviderCloudCapabilities,
  type ServerProviderCloudEnvironment,
  type ThreadCloudExecution,
} from "@t3tools/contracts";
import { normalizeGitRepoSlug, redactUrlCredentials } from "@t3tools/shared/cloud";

import { getProviderClient } from "./providerClients.ts";

export interface ResolvedCloudEnvironment {
  readonly id: string;
  readonly label: string;
  readonly environmentId: string;
  readonly source: "account" | "manual";
  readonly repo?: string;
  readonly networkAccess?: ServerProviderCloudEnvironment["networkAccess"];
  readonly isDefault?: boolean;
  readonly url?: string;
  readonly matched?: boolean;
}

export function supportsCloudExecution(
  cloudCapabilities?: ServerProviderCloudCapabilities | null,
): boolean {
  return cloudCapabilities?.supported === true;
}

export function supportsDefaultCloudEnvironment(
  cloudCapabilities?: ServerProviderCloudCapabilities | null,
): boolean {
  return (
    cloudCapabilities?.supported === true && cloudCapabilities.supportsDefaultEnvironment === true
  );
}

export function cloudProviderDisplayName(
  driver: string | null | undefined,
  displayName?: string | null,
): string | null {
  const customName = displayName?.trim();
  if (customName) return customName;
  const clientLabel = getProviderClient(driver)?.label?.trim();
  if (clientLabel) return clientLabel;
  const trimmedDriver = driver?.trim();
  return trimmedDriver || null;
}

export function cloudEnvironmentPlaceholder(
  cloudCapabilities?: ServerProviderCloudCapabilities | null,
): string {
  switch (cloudCapabilities?.environmentIdKind) {
    case "remote_url":
      return "https://server.example.com:4096";
    case "ssh_target":
      return "ssh://user@host/path/to/repo";
    case "project_id":
      return "my-project-id";
    case "repo_slug":
      return "owner/repo";
    case "environment_id":
    default:
      return "env_...";
  }
}

export function sanitizeCloudUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  return redactUrlCredentials(trimmed);
}

export function redactCloudTargetDisplay(value: string): string {
  return redactUrlCredentials(value.trim());
}

interface CloudSessionUrlProvider {
  readonly cloudCapabilities?: ServerProviderCloudCapabilities | null | undefined;
  readonly cloudEnvironments?:
    | ReadonlyArray<{
        readonly id?: string | undefined;
        readonly environmentId?: string | undefined;
        readonly url?: string | undefined;
      }>
    | undefined;
  readonly defaultServerUrl?: string | null | undefined;
}

export function resolveCloudSessionUrl(
  provider: CloudSessionUrlProvider | null | undefined,
  cloudExecution: ThreadCloudExecution | null | undefined,
  nativeSessionUrl?: string | null | undefined,
): string | null {
  if (!cloudExecution) {
    return null;
  }
  const liveSessionUrl = sanitizeCloudUrl(nativeSessionUrl);
  if (liveSessionUrl !== null) {
    return liveSessionUrl;
  }
  if (!provider) {
    return null;
  }
  if (
    provider.cloudCapabilities !== undefined &&
    provider.cloudCapabilities !== null &&
    (!provider.cloudCapabilities.supported || !provider.cloudCapabilities.supportsLiveSessionUrl)
  ) {
    return null;
  }

  const envId = cloudExecution.environmentId?.trim() || null;
  const matchedEnv =
    envId !== null
      ? provider.cloudEnvironments?.find(
          (entry) => (entry.environmentId ?? entry.id)?.trim() === envId,
        )
      : undefined;

  if (matchedEnv?.url !== undefined && matchedEnv.url.trim().length > 0) {
    return sanitizeCloudUrl(matchedEnv.url);
  }

  if (
    provider.cloudCapabilities?.environmentIdKind === "remote_url" ||
    provider.cloudCapabilities?.executionMode === "remote_server"
  ) {
    return sanitizeCloudUrl(envId ?? provider.defaultServerUrl ?? null);
  }

  return null;
}

export function readProviderCloudEnvironments(
  config: unknown,
): ReadonlyArray<ProviderCloudEnvironment> {
  if (typeof config !== "object" || config === null) return [];
  const raw = (config as Record<string, unknown>).cloudEnvironments;
  if (!Array.isArray(raw)) return [];
  const entries: ProviderCloudEnvironment[] = [];
  const seenIds = new Set<string>();
  const seenEnvironmentIds = new Set<string>();
  for (const candidate of raw) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const record = candidate as Record<string, unknown>;
    const environmentId =
      typeof record.environmentId === "string" ? record.environmentId.trim() : "";
    if (!environmentId) continue;
    const label =
      typeof record.label === "string" && record.label.trim().length > 0
        ? record.label.trim()
        : environmentId;
    const rawId = typeof record.id === "string" ? record.id.trim() : "";
    const id = rawId.length > 0 ? rawId : environmentId;
    if (seenIds.has(id) || seenEnvironmentIds.has(environmentId)) continue;
    seenIds.add(id);
    seenEnvironmentIds.add(environmentId);
    const repo = typeof record.repo === "string" ? record.repo.trim() : "";
    entries.push({ id, label, environmentId, ...(repo.length > 0 ? { repo } : {}) });
  }
  return entries;
}

export function mergeProviderCloudEnvironments(
  synced: ReadonlyArray<ServerProviderCloudEnvironment> | undefined,
  manual: ReadonlyArray<ProviderCloudEnvironment>,
): ReadonlyArray<ResolvedCloudEnvironment> {
  const manualByEnvId = new Map<string, ProviderCloudEnvironment>();
  for (const entry of manual) {
    manualByEnvId.set(entry.environmentId, entry);
  }
  const merged: ResolvedCloudEnvironment[] = [];
  const seenEnvIds = new Set<string>();

  for (const entry of synced ?? []) {
    const environmentId = entry.id.trim();
    if (!environmentId || seenEnvIds.has(environmentId)) continue;
    seenEnvIds.add(environmentId);
    const manualOverride = manualByEnvId.get(environmentId);
    const repo = manualOverride?.repo ?? entry.repo;
    merged.push({
      id:
        entry.source === "settings" && manualOverride
          ? manualOverride.id
          : `synced:${environmentId}`,
      label: manualOverride?.label ?? entry.name,
      environmentId,
      source: entry.source === "account" ? "account" : "manual",
      ...(repo ? { repo } : {}),
      ...(entry.networkAccess ? { networkAccess: entry.networkAccess } : {}),
      ...(entry.isDefault ? { isDefault: true } : {}),
      ...(entry.url ? { url: entry.url } : {}),
    });
  }

  for (const entry of manual) {
    if (seenEnvIds.has(entry.environmentId)) continue;
    seenEnvIds.add(entry.environmentId);
    merged.push({
      id: entry.id,
      label: entry.label,
      environmentId: entry.environmentId,
      source: "manual",
      ...(entry.repo ? { repo: entry.repo } : {}),
    });
  }

  return merged;
}

export interface CloudEnvironmentProjectContext {
  readonly repoSlug?: string | null | undefined;
  readonly gitRemoteUrl?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly repositoryIdentity?:
    | {
        readonly owner?: string | null | undefined;
        readonly name?: string | null | undefined;
        readonly canonicalKey?: string | null | undefined;
        readonly displayName?: string | null | undefined;
        readonly locator?: { readonly remoteUrl?: string | null | undefined } | null | undefined;
        readonly origin?:
          | {
              readonly canonicalKey?: string | null | undefined;
              readonly remoteUrl?: string | null | undefined;
              readonly displayName?: string | null | undefined;
            }
          | null
          | undefined;
      }
    | null
    | undefined;
}

function extractRepoBasename(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const withoutTrailing = trimmed.replace(/[\\/]+$/, "").replace(/\.git$/i, "");
  if (!withoutTrailing) return null;
  const parts = withoutTrailing.split(/[\\/:]/).filter((part) => part.length > 0);
  const last = parts.at(-1)?.trim().toLowerCase();
  return last && last.length > 0 ? last : null;
}

export function matchCloudEnvironmentsToProject<T extends { readonly repo?: string | undefined }>(
  environments: ReadonlyArray<T>,
  project: CloudEnvironmentProjectContext | null | undefined,
): {
  readonly matched: ReadonlyArray<T>;
  readonly others: ReadonlyArray<T>;
} {
  if (!project || environments.length === 0) {
    return { matched: [], others: [...environments] };
  }

  const projectSlugs = new Set<string>();
  const projectNames = new Set<string>();

  const addSlugCandidate = (candidate: string | null | undefined) => {
    const slug = normalizeGitRepoSlug(candidate);
    if (slug !== undefined) {
      projectSlugs.add(slug);
      const repoPart = slug.split("/")[1];
      if (repoPart) projectNames.add(repoPart);
    }
  };

  addSlugCandidate(project.repoSlug);
  addSlugCandidate(project.gitRemoteUrl);

  if (project.repoSlug && !project.repoSlug.includes("/")) {
    const name = extractRepoBasename(project.repoSlug);
    if (name) projectNames.add(name);
  }

  const identity = project.repositoryIdentity;
  if (identity) {
    if (identity.owner?.trim() && identity.name?.trim()) {
      addSlugCandidate(`${identity.owner.trim()}/${identity.name.trim()}`);
    }
    if (identity.name?.trim()) projectNames.add(identity.name.trim().toLowerCase());
    addSlugCandidate(identity.locator?.remoteUrl);
    addSlugCandidate(identity.origin?.remoteUrl);
    addSlugCandidate(identity.canonicalKey);
    addSlugCandidate(identity.origin?.canonicalKey);
    addSlugCandidate(identity.displayName);
    addSlugCandidate(identity.origin?.displayName);
  }

  const workspaceBasename = extractRepoBasename(project.workspaceRoot);
  if (workspaceBasename) projectNames.add(workspaceBasename);

  if (projectSlugs.size === 0 && projectNames.size === 0) {
    return { matched: [], others: [...environments] };
  }

  const matched: T[] = [];
  const others: T[] = [];
  for (const environment of environments) {
    const rawRepo = environment.repo?.trim();
    if (!rawRepo) {
      others.push(environment);
      continue;
    }
    const envSlug = normalizeGitRepoSlug(rawRepo);
    const envName = extractRepoBasename(rawRepo);
    const isMatch =
      envSlug !== undefined && projectSlugs.size > 0
        ? projectSlugs.has(envSlug)
        : envName !== null && projectNames.has(envName);
    if (isMatch) {
      matched.push(environment);
    } else {
      others.push(environment);
    }
  }
  return { matched, others };
}

export function formatCloudExecutionLabel(
  providerCloudLabel: string,
  cloudExecution: ThreadCloudExecution,
  configuredEnvironments?: ReadonlyArray<{
    readonly environmentId: string;
    readonly label: string;
  }>,
): string {
  const envId = cloudExecution.environmentId?.trim();
  if (!envId) return providerCloudLabel;
  const configuredLabel = configuredEnvironments
    ?.find((entry) => entry.environmentId === envId)
    ?.label.trim();
  const resolvedLabel = redactCloudTargetDisplay(
    configuredLabel || cloudExecution.label?.trim() || envId,
  );
  return `${providerCloudLabel} · ${resolvedLabel}`;
}

export function normalizeCloudExecution(
  cloudExecution: ThreadCloudExecution | null | undefined,
): ThreadCloudExecution | null {
  return normalizeThreadCloudExecution(cloudExecution) ?? null;
}

export const areCloudExecutionsEqual = threadCloudExecutionsEqual;

export interface ResolvedPinnedCloudDefaultTarget<TProviderInstanceId extends string = string> {
  readonly providerInstanceId: TProviderInstanceId;
  readonly cloudExecution: ThreadCloudExecution;
}

export function resolvePinnedCloudDefaultTarget<TProviderInstanceId extends string>(input: {
  readonly pinnedCloudDefault:
    | {
        readonly providerInstanceId: TProviderInstanceId;
        readonly environmentId?: string | undefined;
        readonly label?: string | undefined;
      }
    | null
    | undefined;
  readonly providers: ReadonlyArray<{
    readonly instanceId: TProviderInstanceId;
    readonly enabled: boolean;
    readonly cloudCapabilities?: ServerProviderCloudCapabilities | undefined;
  }>;
  readonly enabledInstanceIds?: ReadonlySet<TProviderInstanceId> | undefined;
}): ResolvedPinnedCloudDefaultTarget<TProviderInstanceId> | null {
  const pinned = input.pinnedCloudDefault;
  if (!pinned) return null;
  const provider = input.providers.find(
    (candidate) => candidate.instanceId === pinned.providerInstanceId,
  );
  if (!provider || !provider.enabled) return null;
  if (
    input.enabledInstanceIds !== undefined &&
    !input.enabledInstanceIds.has(provider.instanceId)
  ) {
    return null;
  }
  if (!supportsCloudExecution(provider.cloudCapabilities)) return null;
  const environmentId = pinned.environmentId?.trim();
  if (!environmentId && !supportsDefaultCloudEnvironment(provider.cloudCapabilities)) {
    return null;
  }
  const label = pinned.label?.trim();
  return {
    providerInstanceId: provider.instanceId,
    cloudExecution: {
      ...(environmentId ? { environmentId } : {}),
      ...(label ? { label } : {}),
    },
  };
}

import {
  normalizeThreadCloudExecution,
  threadCloudExecutionsEqual,
  type ProviderCloudEnvironment,
  type ServerProviderCloudCapabilities,
  type ServerProviderCloudEnvironment,
  type ThreadCloudExecution,
} from "@t3tools/contracts";
import { redactUrlCredentials } from "@t3tools/shared/cloud";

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

export function redactCloudTargetDisplay(value: string): string {
  return redactUrlCredentials(value.trim());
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

export function normalizeCloudExecution(
  cloudExecution: ThreadCloudExecution | null | undefined,
): ThreadCloudExecution | null {
  return normalizeThreadCloudExecution(cloudExecution) ?? null;
}

export const areCloudExecutionsEqual = threadCloudExecutionsEqual;

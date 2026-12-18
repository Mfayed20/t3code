import {
  type CloudEnvironmentNetworkAccess,
  type ProviderCloudEnvironmentsCreateInput,
  type ProviderCloudEnvironmentsCreateResult,
  type ProviderCloudEnvironmentsListResult,
  ProviderDriverKind,
  type ServerProviderCloudEnvironment,
} from "@t3tools/contracts";
import {
  dedupeCloudEnvironments,
  makeCloudEnvironmentDiscoveryCache,
} from "@t3tools/provider-core/server/cloud/discovery";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { normalizeGitRepoSlug, redactUrlCredentials } from "@t3tools/shared/cloud";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ProviderDriverError } from "../Errors.ts";

const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");

export const CODEX_CLOUD_PORTAL_URL = "https://chatgpt.com/settings/codex-cloud";
export const CLAUDE_CLOUD_PORTAL_URL = "https://claude.ai/code";
const ANTIGRAVITY_CLOUD_PORTAL_URL = "https://antigravity.google.com";

const DEFAULT_INTERACTIVE_TIMEOUT_MS = 12_000;
const UnknownFromJson = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownOption(UnknownFromJson);

type CloudJsonFetchResult =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly status: number };

const fetchCloudJson = Effect.fn("CloudEnvironmentDiscovery.fetchJson")(function* (
  url: string,
  headers: Record<string, string>,
): Effect.fn.Return<CloudJsonFetchResult, never, HttpClient.HttpClient> {
  const http = yield* HttpClient.HttpClient;
  return yield* Effect.gen(function* () {
    const response = yield* http.execute(
      HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(headers)),
    );
    if (response.status >= 200 && response.status < 300) {
      const body = yield* response.json;
      return { ok: true as const, body } satisfies CloudJsonFetchResult;
    }
    return { ok: false as const, status: response.status } satisfies CloudJsonFetchResult;
  }).pipe(
    Effect.timeoutOption(Duration.millis(DEFAULT_INTERACTIVE_TIMEOUT_MS)),
    Effect.map(
      Option.getOrElse(() => ({ ok: false as const, status: 0 }) satisfies CloudJsonFetchResult),
    ),
    Effect.orElseSucceed(() => ({ ok: false as const, status: 0 }) satisfies CloudJsonFetchResult),
  );
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readNonEmptyString(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function readBoolean(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

function normalizeNetworkAccess(value: unknown): CloudEnvironmentNetworkAccess | undefined {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "limited") return "limited";
    if (lower === "full" || lower === "unrestricted") return "full";
    if (lower === "none" || lower === "disabled") return "none";
    return undefined;
  }
  if (isRecord(value)) {
    return normalizeNetworkAccess(value["type"] ?? value["mode"] ?? value["level"]);
  }
  return undefined;
}

function normalizeRepoString(value: unknown): string | undefined {
  if (typeof value === "string") {
    return normalizeGitRepoSlug(value);
  }
  if (isRecord(value)) {
    const fullName = readNonEmptyString(
      value,
      "full_name",
      "fullName",
      "repo",
      "repository",
      "name",
      "url",
    );
    if (fullName) {
      return normalizeRepoString(fullName);
    }
    const owner = readNonEmptyString(value, "owner", "org", "namespace");
    const slug = readNonEmptyString(value, "slug", "project");
    if (owner && slug) return normalizeGitRepoSlug(`${owner}/${slug}`);
    for (const [key, entry] of Object.entries(value)) {
      const nested = normalizeRepoString(entry);
      if (nested) return nested;
      if (key.includes("/")) {
        const keyRepo = normalizeRepoString(key);
        if (keyRepo) return keyRepo;
      }
    }
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const nested = normalizeRepoString(entry);
      if (nested) return nested;
    }
  }
  return undefined;
}

function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim();
  return (trimmed && trimmed.length > 0 ? trimmed : fallback).replace(/\/+$/, "");
}

function decodeJson(text: string): unknown {
  return Option.getOrUndefined(decodeUnknownJson(text));
}

function extractArrayItems(payload: unknown): ReadonlyArray<unknown> {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return [];
  for (const key of ["environments", "environment_configs", "items", "data", "projects"]) {
    const candidate = payload[key];
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function readSafeEnvironmentUrl(raw: Record<string, unknown>, fallback: string): string {
  const value = readNonEmptyString(raw, "url");
  return value ? redactUrlCredentials(value) : fallback;
}

export interface PassiveCloudEnvironmentCache {
  /** Reads previously synced/created environments for `authKey` without making network requests. */
  readonly readCached: (
    authKey: string | undefined,
  ) => Effect.Effect<ReadonlyArray<ServerProviderCloudEnvironment> | undefined>;
  /** Explicitly fetches/refreshes environments and updates the passive snapshot cache. */
  readonly refresh: (input: {
    readonly authKey: string | undefined;
    readonly fetch: Effect.Effect<ProviderCloudEnvironmentsListResult>;
    readonly force?: boolean;
  }) => Effect.Effect<ProviderCloudEnvironmentsListResult>;
  /** Records a newly created environment in both the discovery cache and passive snapshot cache. */
  readonly recordCreated: (
    authKey: string | undefined,
    environment: ServerProviderCloudEnvironment,
  ) => Effect.Effect<void>;
  readonly invalidate: Effect.Effect<void>;
}

/**
 * Keeps passive provider health checks free of live account network probes while preserving
 * environments discovered by explicit `listCloudEnvironments` / `createCloudEnvironment` calls.
 */
export const makePassiveCloudEnvironmentCache = Effect.fn(
  "CloudEnvironmentDiscovery.makePassiveCache",
)(function* (ttlMs?: number): Effect.fn.Return<PassiveCloudEnvironmentCache> {
  const discoveryCache = yield* makeCloudEnvironmentDiscoveryCache(ttlMs);
  const snapshotRef = yield* Ref.make<
    | {
        readonly authKey: string;
        readonly environments: ReadonlyArray<ServerProviderCloudEnvironment>;
      }
    | undefined
  >(undefined);

  const invalidate = discoveryCache.invalidate.pipe(
    Effect.andThen(Ref.set(snapshotRef, undefined)),
  );

  const readCached: PassiveCloudEnvironmentCache["readCached"] = Effect.fn(
    "CloudEnvironmentDiscovery.readCached",
  )(function* (authKey) {
    if (!authKey) {
      yield* invalidate;
      return undefined;
    }
    const cached = yield* Ref.get(snapshotRef);
    return cached?.authKey === authKey ? cached.environments : undefined;
  });

  const refresh: PassiveCloudEnvironmentCache["refresh"] = Effect.fn(
    "CloudEnvironmentDiscovery.refresh",
  )(function* (input) {
    const result = yield* discoveryCache.refresh(input);
    if (input.authKey) {
      yield* Ref.set(snapshotRef, {
        authKey: input.authKey,
        environments: result.environments,
      });
    } else {
      yield* Ref.set(snapshotRef, undefined);
    }
    return result;
  });

  const recordCreated: PassiveCloudEnvironmentCache["recordCreated"] = Effect.fn(
    "CloudEnvironmentDiscovery.recordCreated",
  )(function* (authKey, environment) {
    yield* discoveryCache.recordCreated(authKey, environment);
    if (!authKey) return;
    yield* Ref.update(snapshotRef, (current) => ({
      authKey,
      environments: dedupeCloudEnvironments([
        environment,
        ...(current && current.authKey === authKey ? current.environments : []),
      ]),
    }));
  });

  return {
    readCached,
    refresh,
    recordCreated,
    invalidate,
  };
});

interface ClaudeCredentialContext {
  readonly oauthToken?: string;
  readonly apiKey?: string;
  readonly organizationUuid?: string;
  readonly defaultEnvironmentId?: string;
  readonly apiBase: string;
}

const readClaudeCredentialContext = Effect.fn(
  "CloudEnvironmentDiscovery.readClaudeCredentialContext",
)(function* (input: {
  readonly configDir: string;
  readonly accountConfigPath?: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const apiBase = normalizeBaseUrl(
    input.environment.CLAUDE_CLOUD_BASE_URL ?? input.environment.ANTHROPIC_BASE_URL,
    "https://api.anthropic.com",
  );

  const credentialsRaw = yield* fileSystem
    .readFileString(path.join(input.configDir, ".credentials.json"))
    .pipe(Effect.option);
  const credentialsJson = Option.isSome(credentialsRaw)
    ? decodeJson(credentialsRaw.value)
    : undefined;
  const fileOauthToken =
    isRecord(credentialsJson) && isRecord(credentialsJson["claudeAiOauth"])
      ? readNonEmptyString(credentialsJson["claudeAiOauth"], "accessToken")
      : undefined;

  const oauthToken =
    readNonEmptyString(input.environment, "CLAUDE_CODE_OAUTH_TOKEN") ?? fileOauthToken;
  const apiKey = readNonEmptyString(input.environment, "ANTHROPIC_API_KEY");

  const accountPaths = [
    ...(input.accountConfigPath ? [input.accountConfigPath] : []),
    path.join(input.configDir, ".claude.json"),
  ];
  let organizationUuid: string | undefined;
  for (const candidatePath of accountPaths) {
    const accountRaw = yield* fileSystem.readFileString(candidatePath).pipe(Effect.option);
    if (Option.isNone(accountRaw)) continue;
    const parsed = decodeJson(accountRaw.value);
    if (isRecord(parsed) && isRecord(parsed["oauthAccount"])) {
      organizationUuid = readNonEmptyString(parsed["oauthAccount"], "organizationUuid");
      if (organizationUuid) break;
    }
  }

  const settingsRaw = yield* fileSystem
    .readFileString(path.join(input.configDir, "settings.json"))
    .pipe(Effect.option);
  const settingsJson = Option.isSome(settingsRaw) ? decodeJson(settingsRaw.value) : undefined;
  const defaultEnvironmentId =
    isRecord(settingsJson) && isRecord(settingsJson["remote"])
      ? readNonEmptyString(settingsJson["remote"], "defaultEnvironmentId")
      : undefined;

  return {
    ...(oauthToken ? { oauthToken } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(organizationUuid ? { organizationUuid } : {}),
    ...(defaultEnvironmentId ? { defaultEnvironmentId } : {}),
    apiBase,
  } satisfies ClaudeCredentialContext;
});

function parseClaudeEnvironmentItem(
  raw: unknown,
  defaultEnvironmentId: string | undefined,
): ServerProviderCloudEnvironment | undefined {
  if (!isRecord(raw)) return undefined;
  const archivedAt = raw["archived_at"];
  if (typeof archivedAt === "string" && archivedAt.trim().length > 0) {
    return undefined;
  }
  const kind = readNonEmptyString(raw, "kind", "type");
  if (kind?.toLowerCase() === "bridge") {
    return undefined;
  }
  const id = readNonEmptyString(raw, "environment_id", "id");
  if (!id) return undefined;
  const name = readNonEmptyString(raw, "name", "display_name", "label") ?? id;
  const config = isRecord(raw["config"]) ? raw["config"] : undefined;
  const repo = normalizeRepoString(
    config?.["git_repo"] ??
      config?.["repository"] ??
      config?.["repo"] ??
      raw["git_repo"] ??
      raw["repository"] ??
      raw["repo"],
  );
  const networkAccess =
    normalizeNetworkAccess(config?.["network_access"]) ??
    normalizeNetworkAccess(config?.["networking"]) ??
    normalizeNetworkAccess(config?.["network_config"]) ??
    normalizeNetworkAccess(raw["network_access"]) ??
    normalizeNetworkAccess(raw["networking"]);
  const isDefault =
    id === defaultEnvironmentId || readBoolean(raw, "is_default", "isDefault") === true;
  const url = readSafeEnvironmentUrl(raw, CLAUDE_CLOUD_PORTAL_URL);
  return {
    id,
    name,
    ...(repo ? { repo } : {}),
    ...(networkAccess ? { networkAccess } : {}),
    ...(isDefault ? { isDefault: true } : {}),
    source: "account",
    url,
  };
}

export const listClaudeCloudEnvironments = Effect.fn(
  "CloudEnvironmentDiscovery.listClaudeCloudEnvironments",
)(function* (input: {
  readonly configDir: string;
  readonly accountConfigPath?: string;
  readonly environment: NodeJS.ProcessEnv;
}): Effect.fn.Return<
  ProviderCloudEnvironmentsListResult,
  never,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> {
  const context = yield* readClaudeCredentialContext(input);

  if (context.oauthToken && context.organizationUuid) {
    const orgUrl = `${context.apiBase}/v1/environment_providers/private/organizations/${encodeURIComponent(context.organizationUuid)}/environments`;
    const response = yield* fetchCloudJson(orgUrl, {
      Accept: "application/json",
      "anthropic-version": "2023-06-01",
      "User-Agent": "claude-code",
      Authorization: `Bearer ${context.oauthToken}`,
    });
    if (response.ok) {
      const parsed = dedupeCloudEnvironments(
        extractArrayItems(response.body)
          .map((item) => parseClaudeEnvironmentItem(item, context.defaultEnvironmentId))
          .filter((item): item is ServerProviderCloudEnvironment => item !== undefined),
      );
      return {
        environments: parsed,
        portalUrl: CLAUDE_CLOUD_PORTAL_URL,
        canCreateInApp: true,
      };
    }
  }

  if (context.apiKey) {
    const apiKeyUrl = `${context.apiBase}/v1/environments`;
    const response = yield* fetchCloudJson(apiKeyUrl, {
      Accept: "application/json",
      "anthropic-version": "2023-06-01",
      "User-Agent": "claude-code",
      "x-api-key": context.apiKey,
      "anthropic-beta": "managed-agents-2026-04-01",
    });
    if (response.ok) {
      const parsed = dedupeCloudEnvironments(
        extractArrayItems(response.body)
          .map((item) => parseClaudeEnvironmentItem(item, context.defaultEnvironmentId))
          .filter((item): item is ServerProviderCloudEnvironment => item !== undefined),
      );
      return {
        environments: parsed,
        portalUrl: CLAUDE_CLOUD_PORTAL_URL,
        canCreateInApp: true,
      };
    }
  }

  return {
    environments: [],
    portalUrl: CLAUDE_CLOUD_PORTAL_URL,
    canCreateInApp: true,
    ...(context.oauthToken || context.apiKey
      ? {}
      : { note: "Sign in to Claude in Settings to sync your cloud environments automatically." }),
  };
});

export const createClaudeCloudEnvironment = Effect.fn(
  "CloudEnvironmentDiscovery.createClaudeCloudEnvironment",
)(function* (input: {
  readonly instanceId: ProviderCloudEnvironmentsCreateInput["instanceId"];
  readonly configDir: string;
  readonly accountConfigPath?: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly request: Omit<ProviderCloudEnvironmentsCreateInput, "instanceId">;
}): Effect.fn.Return<
  ProviderCloudEnvironmentsCreateResult,
  ProviderDriverError,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> {
  const http = yield* HttpClient.HttpClient;
  const context = yield* readClaudeCredentialContext(input);
  const name = input.request.name.trim();
  const networkAccess = input.request.networkAccess ?? "limited";
  const setupScript = input.request.setupScript?.trim();
  const envMap =
    input.request.environmentVariables && input.request.environmentVariables.length > 0
      ? Object.fromEntries(
          input.request.environmentVariables.map((entry) => [entry.name.trim(), entry.value]),
        )
      : undefined;

  const useOAuthOrg = Boolean(context.oauthToken && context.organizationUuid);
  const useApiKey = !useOAuthOrg && Boolean(context.apiKey);
  if (!useOAuthOrg && !useApiKey) {
    return yield* new ProviderDriverError({
      driver: CLAUDE_DRIVER_KIND,
      instanceId: input.instanceId,
      detail:
        "Sign in with a claude.ai account in Claude settings (or configure ANTHROPIC_API_KEY) before creating a cloud environment.",
    });
  }

  const endpointUrl = useOAuthOrg
    ? `${context.apiBase}/v1/environment_providers/private/organizations/${encodeURIComponent(context.organizationUuid!)}/environments`
    : `${context.apiBase}/v1/environments`;

  const headers: Record<string, string> = useOAuthOrg
    ? {
        Authorization: `Bearer ${context.oauthToken}`,
        "anthropic-version": "2023-06-01",
        "User-Agent": "claude-code",
      }
    : {
        "x-api-key": context.apiKey!,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "managed-agents-2026-04-01",
      };

  const body = useOAuthOrg
    ? {
        name,
        kind: "anthropic_cloud",
        config: {
          network_access: networkAccess,
          ...(setupScript ? { setup_script: setupScript } : {}),
          ...(envMap ? { environment: envMap } : {}),
        },
      }
    : {
        name,
        config: {
          type: "cloud",
          networking: {
            type: networkAccess === "full" ? "unrestricted" : networkAccess,
          },
          ...(setupScript ? { setup_script: setupScript } : {}),
          ...(envMap ? { environment: envMap } : {}),
        },
      };

  const response = yield* http
    .execute(
      HttpClientRequest.post(endpointUrl).pipe(
        HttpClientRequest.setHeaders(headers),
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
    )
    .pipe(
      Effect.flatMap((res) =>
        Effect.gen(function* () {
          const text = yield* res.text.pipe(Effect.orElseSucceed(() => ""));
          return { status: res.status, text };
        }),
      ),
      Effect.timeout(Duration.millis(DEFAULT_INTERACTIVE_TIMEOUT_MS)),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: CLAUDE_DRIVER_KIND,
            instanceId: input.instanceId,
            detail: "Failed to contact Anthropic cloud environments API.",
            cause,
          }),
      ),
    );

  if (response.status < 200 || response.status >= 300) {
    const parsedError = decodeJson(response.text);
    const errorMessage =
      isRecord(parsedError) && isRecord(parsedError["error"])
        ? readNonEmptyString(parsedError["error"], "message")
        : isRecord(parsedError)
          ? readNonEmptyString(parsedError, "message", "detail")
          : undefined;
    return yield* new ProviderDriverError({
      driver: CLAUDE_DRIVER_KIND,
      instanceId: input.instanceId,
      detail:
        errorMessage ??
        `Claude cloud environment creation failed (HTTP ${response.status || "network error"}).`,
    });
  }

  const decoded = decodeJson(response.text);
  const rawEnvironment =
    isRecord(decoded) && isRecord(decoded["environment"]) ? decoded["environment"] : decoded;
  const environment =
    parseClaudeEnvironmentItem(rawEnvironment, context.defaultEnvironmentId) ??
    ({
      id:
        (isRecord(rawEnvironment)
          ? readNonEmptyString(rawEnvironment, "environment_id", "id")
          : undefined) ?? name,
      name,
      networkAccess,
      source: "account",
      url: CLAUDE_CLOUD_PORTAL_URL,
    } satisfies ServerProviderCloudEnvironment);

  return {
    environment,
    portalUrl: CLAUDE_CLOUD_PORTAL_URL,
  };
});

interface CodexCredentialContext {
  readonly accessToken?: string;
  readonly accountId?: string;
  readonly baseUrl: string;
}

const readCodexCredentialContext = Effect.fn(
  "CloudEnvironmentDiscovery.readCodexCredentialContext",
)(function* (input: {
  readonly codexHome?: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly accessTokenOverride?: string;
  readonly accountIdOverride?: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseUrl = normalizeBaseUrl(
    input.environment.CODEX_CLOUD_BASE_URL ?? input.environment.CHATGPT_BASE_URL,
    "https://chatgpt.com",
  );

  if (input.accessTokenOverride?.trim()) {
    return {
      accessToken: input.accessTokenOverride.trim(),
      ...(input.accountIdOverride?.trim() ? { accountId: input.accountIdOverride.trim() } : {}),
      baseUrl,
    } satisfies CodexCredentialContext;
  }

  if (!input.codexHome?.trim()) {
    return { baseUrl } satisfies CodexCredentialContext;
  }

  const authRaw = yield* fileSystem
    .readFileString(path.join(input.codexHome, "auth.json"))
    .pipe(Effect.option);
  const authJson = Option.isSome(authRaw) ? decodeJson(authRaw.value) : undefined;
  const tokens =
    isRecord(authJson) && isRecord(authJson["tokens"]) ? authJson["tokens"] : undefined;
  const accessToken =
    (tokens ? readNonEmptyString(tokens, "access_token") : undefined) ??
    (isRecord(authJson) ? readNonEmptyString(authJson, "accessToken", "access_token") : undefined);
  const accountId =
    (tokens ? readNonEmptyString(tokens, "account_id") : undefined) ??
    (isRecord(authJson) ? readNonEmptyString(authJson, "accountId", "account_id") : undefined);

  return {
    ...(accessToken ? { accessToken } : {}),
    ...(accountId ? { accountId } : {}),
    baseUrl,
  } satisfies CodexCredentialContext;
});

function parseCodexEnvironmentItem(
  raw: unknown,
  baseUrl: string,
): ServerProviderCloudEnvironment | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw["archived"] === true || typeof raw["archived_at"] === "string") {
    return undefined;
  }
  const id = readNonEmptyString(raw, "id", "environment_id", "config_id");
  if (!id) return undefined;
  const repo = normalizeRepoString(
    raw["repo"] ??
      raw["repository"] ??
      raw["github_repo"] ??
      raw["repo_name"] ??
      raw["repo_map"] ??
      raw["repositories"],
  );
  const name = readNonEmptyString(raw, "label", "name", "title", "repo_label") ?? repo ?? id;
  const isDefault = readBoolean(raw, "is_default", "isDefault", "default", "pinned") === true;
  const networkAccess = normalizeNetworkAccess(
    raw["network_access"] ?? raw["internet_access"] ?? raw["network"],
  );
  const url = readSafeEnvironmentUrl(raw, `${baseUrl}/codex/settings/environments`);
  return {
    id,
    name,
    ...(repo ? { repo } : {}),
    ...(networkAccess ? { networkAccess } : {}),
    ...(isDefault ? { isDefault: true } : {}),
    source: "account",
    url,
  };
}

export const listCodexCloudEnvironments = Effect.fn(
  "CloudEnvironmentDiscovery.listCodexCloudEnvironments",
)(function* (input: {
  readonly codexHome?: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly accessTokenOverride?: string;
  readonly accountIdOverride?: string;
}): Effect.fn.Return<
  ProviderCloudEnvironmentsListResult,
  never,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> {
  const context = yield* readCodexCredentialContext(input);
  const portalUrl =
    context.baseUrl === "https://chatgpt.com"
      ? CODEX_CLOUD_PORTAL_URL
      : `${context.baseUrl}/settings/codex-cloud`;

  if (!context.accessToken) {
    return {
      environments: [],
      portalUrl,
      canCreateInApp: false,
      note: "Sign in with ChatGPT to sync your Codex Cloud environments automatically.",
    };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${context.accessToken}`,
    Accept: "application/json",
    ...(context.accountId ? { "ChatGPT-Account-Id": context.accountId } : {}),
  };

  const primary = yield* fetchCloudJson(
    `${context.baseUrl}/api/codex-cloud/v1/environment-configs?scope=user&limit=100&omitDraft=true`,
    headers,
  );
  if (primary.ok) {
    const environments = dedupeCloudEnvironments(
      extractArrayItems(primary.body)
        .map((item) => parseCodexEnvironmentItem(item, context.baseUrl))
        .filter((item): item is ServerProviderCloudEnvironment => item !== undefined),
    );
    return {
      environments,
      portalUrl,
      canCreateInApp: false,
    };
  }

  const fallback = yield* fetchCloudJson(
    `${context.baseUrl}/backend-api/wham/environments`,
    headers,
  );
  if (fallback.ok) {
    const environments = dedupeCloudEnvironments(
      extractArrayItems(fallback.body)
        .map((item) => parseCodexEnvironmentItem(item, context.baseUrl))
        .filter((item): item is ServerProviderCloudEnvironment => item !== undefined),
    );
    return {
      environments,
      portalUrl,
      canCreateInApp: false,
    };
  }

  return {
    environments: [],
    portalUrl,
    canCreateInApp: false,
  };
});

export const createCodexCloudEnvironmentGuidance = (
  environment: NodeJS.ProcessEnv = {},
): ProviderCloudEnvironmentsCreateResult => {
  const baseUrl = normalizeBaseUrl(
    environment.CODEX_CLOUD_BASE_URL ?? environment.CHATGPT_BASE_URL,
    "https://chatgpt.com",
  );
  const portalUrl =
    baseUrl === "https://chatgpt.com" ? CODEX_CLOUD_PORTAL_URL : `${baseUrl}/settings/codex-cloud`;
  return {
    portalUrl,
    note: "OpenAI does not expose a public API to create GitHub-backed Codex Cloud environments. Create the environment in Codex Cloud, then click Sync, or paste its environment ID to link it.",
  };
};

function parseAntigravityProjectItem(raw: unknown): ServerProviderCloudEnvironment | undefined {
  if (!isRecord(raw)) return undefined;
  const id = readNonEmptyString(raw, "id", "projectId", "project_id", "environmentId", "slug");
  const name =
    readNonEmptyString(raw, "name", "displayName", "display_name", "title", "repo") ?? id;
  if (!id || !name) return undefined;
  const repo = normalizeRepoString(
    raw["repo"] ?? raw["repository"] ?? raw["gitRepo"] ?? raw["git_repo"],
  );
  const isDefault = readBoolean(raw, "isDefault", "is_default", "default") === true;
  const url = readSafeEnvironmentUrl(raw, ANTIGRAVITY_CLOUD_PORTAL_URL);
  return {
    id,
    name,
    ...(repo ? { repo } : {}),
    ...(isDefault ? { isDefault: true } : {}),
    source: "account",
    url,
  };
}

export const listAntigravityCloudEnvironments = Effect.fn(
  "CloudEnvironmentDiscovery.listAntigravityCloudEnvironments",
)(function* (input: {
  readonly userHome: string;
}): Effect.fn.Return<
  ProviderCloudEnvironmentsListResult,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cliDir = path.join(input.userHome, ".gemini", "antigravity-cli");

  const candidateFiles = [
    path.join(cliDir, "projects.json"),
    path.join(cliDir, "remote-projects.json"),
    path.join(cliDir, "remote_projects.json"),
    path.join(cliDir, "state.json"),
  ];

  const collected: ServerProviderCloudEnvironment[] = [];
  for (const filePath of candidateFiles) {
    const raw = yield* fileSystem.readFileString(filePath).pipe(Effect.option);
    if (Option.isNone(raw)) continue;
    const parsed = decodeJson(raw.value);
    for (const item of extractArrayItems(parsed)) {
      const env = parseAntigravityProjectItem(item);
      if (env) collected.push(env);
    }
    if (isRecord(parsed) && isRecord(parsed["remoteProjects"])) {
      for (const item of Object.values(parsed["remoteProjects"])) {
        const env = parseAntigravityProjectItem(item);
        if (env) collected.push(env);
      }
    }
  }

  return {
    environments: dedupeCloudEnvironments(collected),
    portalUrl: ANTIGRAVITY_CLOUD_PORTAL_URL,
    canCreateInApp: true,
  };
});

export const createAntigravityCloudEnvironment = Effect.fn(
  "CloudEnvironmentDiscovery.createAntigravityCloudEnvironment",
)(function* (input: {
  readonly instanceId: ProviderCloudEnvironmentsCreateInput["instanceId"];
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly userHome: string;
  readonly request: Omit<ProviderCloudEnvironmentsCreateInput, "instanceId">;
}): Effect.fn.Return<
  ProviderCloudEnvironmentsCreateResult,
  ProviderDriverError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const requestedName = input.request.name.trim();
  const cwd = input.request.cwd?.trim();
  if (!cwd) {
    return {
      portalUrl: ANTIGRAVITY_CLOUD_PORTAL_URL,
      note: "Open a project workspace first (or run `agy --remote-agent --new-project` inside your repository folder, then click Sync).",
    };
  }

  const command = input.binaryPath.trim() || "agy";
  const resolved = yield* resolveSpawnCommand(command, ["--remote-agent", "--new-project"], {
    env: input.environment,
  });
  const child = ChildProcess.make(resolved.command, resolved.args, {
    cwd,
    env: input.environment,
    extendEnv: false,
    shell: resolved.shell,
    forceKillAfter: "1 second",
    stdin: {
      stream: Stream.make(new TextEncoder().encode("/exit\n")),
      endOnDone: true,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  const runOutcome = yield* Effect.scoped(
    spawner.spawn(child).pipe(
      Effect.flatMap((handle) =>
        Effect.all(
          [
            collectUint8StreamText({ stream: handle.stdout, maxBytes: 1_048_576 }),
            collectUint8StreamText({ stream: handle.stderr, maxBytes: 1_048_576 }),
            handle.exitCode.pipe(Effect.map(Number)),
          ],
          { concurrency: "unbounded" },
        ),
      ),
      Effect.map(([stdout, stderr, code]) => ({
        stdout: stdout.text,
        stderr: stderr.text,
        code,
      })),
    ),
  ).pipe(
    Effect.timeoutOption(Duration.millis(20_000)),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

  const listed = yield* listAntigravityCloudEnvironments({ userHome: input.userHome });
  const baseName = path.basename(cwd);
  const matched =
    listed.environments.find((env) => env.name === requestedName) ??
    listed.environments.find((env) => env.name === baseName);
  if (matched) {
    return {
      environment: matched,
      portalUrl: ANTIGRAVITY_CLOUD_PORTAL_URL,
    };
  }

  const outputText = `${runOutcome?.stdout ?? ""}\n${runOutcome?.stderr ?? ""}`;
  const printedProjectMatch =
    /--project(?:=|\s+)([A-Za-z0-9_-]+)/i.exec(outputText) ??
    /Project(?:\s+ID)?:\s*([A-Za-z0-9_-]+)/i.exec(outputText);
  const printedId = printedProjectMatch?.[1]?.trim();
  if (printedId) {
    return {
      environment: {
        id: printedId,
        name: requestedName,
        source: "account",
        url: ANTIGRAVITY_CLOUD_PORTAL_URL,
      },
      portalUrl: ANTIGRAVITY_CLOUD_PORTAL_URL,
    };
  }

  return {
    portalUrl: ANTIGRAVITY_CLOUD_PORTAL_URL,
    note: `Create a remote project on Antigravity (or run \`${command} --remote-agent --new-project\` inside your repository) and click Sync, or paste its project ID to link it.`,
  };
});

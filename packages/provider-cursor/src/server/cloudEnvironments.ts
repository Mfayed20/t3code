import {
  type CloudEnvironmentNetworkAccess,
  type ProviderCloudEnvironmentsCreateInput,
  type ProviderCloudEnvironmentsCreateResult,
  type ProviderCloudEnvironmentsListResult,
  type ServerProviderCloudEnvironment,
} from "@t3tools/contracts";
import { resolveLocalGitRemoteInfo } from "@t3tools/provider-core/server/cloud/discovery";
import { normalizeGitRepoSlug, redactUrlCredentials } from "@t3tools/shared/cloud";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DEFAULT_CURSOR_API_ENDPOINT } from "./apiKey.ts";

export const CURSOR_CLOUD_PORTAL_URL = "https://cursor.com/agents";
const CURSOR_CLOUD_HTTP_TIMEOUT_MS = 5_000;

export function normalizeCursorApiBase(rawEndpoint?: string): string {
  const trimmed = rawEndpoint?.trim();
  const base = (trimmed && trimmed.length > 0 ? trimmed : DEFAULT_CURSOR_API_ENDPOINT).replace(
    /\/+$/,
    "",
  );
  return base.endsWith("/v1") ? base.slice(0, -3) : base;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  record: Record<string, unknown>,
  ...keys: ReadonlyArray<string>
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function normalizeNetworkAccess(raw: unknown): CloudEnvironmentNetworkAccess | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "full" || normalized === "unrestricted") return "full";
  if (normalized === "none" || normalized === "disabled" || normalized === "offline") return "none";
  if (normalized === "limited" || normalized === "restricted") return "limited";
  return undefined;
}

function looksLikeModelCatalogEntry(entry: Record<string, unknown>): boolean {
  if (Array.isArray(entry["variants"]) || Array.isArray(entry["parameters"])) {
    return true;
  }
  return (
    typeof entry["displayName"] === "string" &&
    entry["name"] === undefined &&
    entry["label"] === undefined &&
    entry["repository"] === undefined &&
    entry["repo"] === undefined
  );
}

function parseCursorEnvironmentItem(raw: unknown): ServerProviderCloudEnvironment | undefined {
  if (!isRecord(raw) || looksLikeModelCatalogEntry(raw)) {
    return undefined;
  }
  const id = readString(raw, "id", "environmentId", "environment_id");
  if (!id) {
    return undefined;
  }
  const hasEnvShape =
    readString(
      raw,
      "name",
      "label",
      "repository",
      "repo",
      "repoSlug",
      "url",
      "webUrl",
      "web_url",
      "status",
    ) !== undefined ||
    isRecord(raw["source"]) ||
    typeof raw["isDefault"] === "boolean" ||
    typeof raw["is_default"] === "boolean" ||
    raw["networkAccess"] !== undefined ||
    raw["network_access"] !== undefined;
  if (!hasEnvShape) {
    return undefined;
  }

  const repoCandidate =
    readString(raw, "repository", "repo", "repoSlug") ??
    (isRecord(raw["source"]) ? readString(raw["source"], "repository", "repo") : undefined);
  const repo = normalizeGitRepoSlug(repoCandidate);
  const name = readString(raw, "name", "label") ?? repo ?? id;
  const networkAccess = normalizeNetworkAccess(raw["networkAccess"] ?? raw["network_access"]);
  const isDefault = raw["isDefault"] === true || raw["is_default"] === true;
  const rawUrl = readString(raw, "url", "webUrl", "web_url");
  const url = rawUrl ? redactUrlCredentials(rawUrl) : CURSOR_CLOUD_PORTAL_URL;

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

export function extractCursorCloudEnvironments(
  payload: unknown,
): ReadonlyArray<ServerProviderCloudEnvironment> {
  // Never inspect `payload.items`, which Cursor uses for model catalog responses.
  const candidates = Array.isArray(payload)
    ? payload
    : isRecord(payload)
      ? Array.isArray(payload["environments"])
        ? payload["environments"]
        : Array.isArray(payload["data"])
          ? payload["data"]
          : []
      : [];

  const parsed: Array<ServerProviderCloudEnvironment> = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    const env = parseCursorEnvironmentItem(item);
    if (!env || seen.has(env.id)) continue;
    seen.add(env.id);
    parsed.push(env);
  }
  return parsed;
}

export const listCursorCloudEnvironments = Effect.fn("CursorCloudEnvironments.list")(
  function* (input: {
    readonly apiKey?: string | undefined;
    readonly apiEndpoint?: string | undefined;
  }): Effect.fn.Return<ProviderCloudEnvironmentsListResult, never, HttpClient.HttpClient> {
    const apiKey = input.apiKey?.trim();
    if (!apiKey) {
      return {
        environments: [],
        canCreateInApp: false,
        portalUrl: CURSOR_CLOUD_PORTAL_URL,
        note: "Sign in to Grok Build or configure CURSOR_API_KEY in provider settings to sync Cloud environments.",
      };
    }

    const http = yield* HttpClient.HttpClient;
    const baseUrl = normalizeCursorApiBase(input.apiEndpoint);
    const request = HttpClientRequest.get(`${baseUrl}/v1/environments`).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${apiKey}`),
      HttpClientRequest.setHeader("accept", "application/json"),
    );

    const outcome = yield* Effect.scoped(
      http.execute(request).pipe(
        Effect.flatMap((response) =>
          response.json.pipe(
            Effect.map((body) => ({ status: response.status, body })),
            Effect.orElseSucceed(() => ({ status: response.status, body: undefined })),
          ),
        ),
        Effect.timeoutOption(Duration.millis(CURSOR_CLOUD_HTTP_TIMEOUT_MS)),
      ),
    ).pipe(Effect.orElseSucceed(() => Option.none()));

    if (Option.isNone(outcome)) {
      return {
        environments: [],
        canCreateInApp: true,
        portalUrl: CURSOR_CLOUD_PORTAL_URL,
        note: "Timed out querying Cursor Cloud environments.",
      };
    }

    const { status, body } = outcome.value;
    if (status === 401 || status === 403) {
      return {
        environments: [],
        canCreateInApp: false,
        portalUrl: CURSOR_CLOUD_PORTAL_URL,
        note: "Cursor API key lacks Cloud Agents permission or has expired.",
      };
    }
    if (status === 404 || status === 405) {
      return {
        environments: [],
        canCreateInApp: false,
        portalUrl: CURSOR_CLOUD_PORTAL_URL,
        note: "Cursor Cloud Agents will run directly against your repository branch when using the default Cloud option.",
      };
    }
    if (status >= 400) {
      return {
        environments: [],
        canCreateInApp: true,
        portalUrl: CURSOR_CLOUD_PORTAL_URL,
        note: `Cursor Cloud environment listing returned HTTP ${status}.`,
      };
    }

    const environments = extractCursorCloudEnvironments(body);
    return {
      environments,
      canCreateInApp: true,
      portalUrl: CURSOR_CLOUD_PORTAL_URL,
    };
  },
);

export const createCursorCloudEnvironment = Effect.fn("CursorCloudEnvironments.create")(
  function* (input: {
    readonly apiKey?: string | undefined;
    readonly apiEndpoint?: string | undefined;
    readonly request: Omit<ProviderCloudEnvironmentsCreateInput, "instanceId">;
  }): Effect.fn.Return<ProviderCloudEnvironmentsCreateResult, never, HttpClient.HttpClient> {
    const apiKey = input.apiKey?.trim();
    if (!apiKey) {
      return {
        portalUrl: CURSOR_CLOUD_PORTAL_URL,
        note: "Sign in to Grok Build or set CURSOR_API_KEY before creating a Cloud environment.",
      };
    }

    const spawnerOption = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    let repoSlug = normalizeGitRepoSlug(input.request.cwd);
    if (!repoSlug && input.request.cwd && Option.isSome(spawnerOption)) {
      const info = yield* resolveLocalGitRemoteInfo(input.request.cwd).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerOption.value),
      );
      repoSlug = info.repoSlug;
    }

    const http = yield* HttpClient.HttpClient;
    const baseUrl = normalizeCursorApiBase(input.apiEndpoint);
    const payload: Record<string, unknown> = {
      name: input.request.name.trim(),
      ...(repoSlug ? { repository: repoSlug } : {}),
      ...(input.request.networkAccess ? { networkAccess: input.request.networkAccess } : {}),
    };

    const request = HttpClientRequest.post(`${baseUrl}/v1/environments`).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${apiKey}`),
      HttpClientRequest.setHeader("accept", "application/json"),
      HttpClientRequest.setBody(HttpBody.jsonUnsafe(payload)),
    );

    const outcome = yield* Effect.scoped(
      http.execute(request).pipe(
        Effect.flatMap((response) =>
          response.json.pipe(
            Effect.map((body) => ({ status: response.status, body })),
            Effect.orElseSucceed(() => ({ status: response.status, body: undefined })),
          ),
        ),
        Effect.timeoutOption(Duration.millis(CURSOR_CLOUD_HTTP_TIMEOUT_MS)),
      ),
    ).pipe(Effect.orElseSucceed(() => Option.none()));

    if (Option.isNone(outcome)) {
      return {
        portalUrl: CURSOR_CLOUD_PORTAL_URL,
        note: "Timed out creating a Cursor Cloud environment.",
      };
    }

    const { status, body } = outcome.value;
    if (status >= 200 && status < 300) {
      const candidate =
        isRecord(body) && isRecord(body["environment"]) ? body["environment"] : body;
      const parsed = parseCursorEnvironmentItem(candidate);
      if (parsed) {
        return {
          environment: parsed,
          portalUrl: CURSOR_CLOUD_PORTAL_URL,
        };
      }
    }

    return {
      portalUrl: CURSOR_CLOUD_PORTAL_URL,
      note: "Manage Cursor Cloud environments on cursor.com/agents, or enter an environment ID directly below.",
    };
  },
);

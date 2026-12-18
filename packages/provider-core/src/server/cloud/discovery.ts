import {
  type ProviderCloudEnvironmentsListResult,
  type ServerProviderCloudEnvironment,
} from "@t3tools/contracts";
import { normalizeGitRepoSlug, redactUrlCredentials } from "@t3tools/shared/cloud";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { runCloudCommand } from "./cli.ts";

const DEFAULT_CLOUD_DISCOVERY_TTL_MS = 60_000;
const DEFAULT_CLOUD_SNAPSHOT_TIMEOUT_MS = 3_500;
const GIT_COMMAND_TIMEOUT_MS = 2_500;

export interface LocalGitRemoteInfo {
  readonly repoSlug?: string;
  readonly remoteUrl?: string;
  readonly branch?: string;
}

export const resolveLocalGitRemoteInfo = Effect.fn("CloudDiscovery.resolveLocalGitRemoteInfo")(
  function* (
    cwd: string,
  ): Effect.fn.Return<LocalGitRemoteInfo, never, ChildProcessSpawner.ChildProcessSpawner> {
    const trimmedCwd = cwd.trim();
    if (!trimmedCwd || trimmedCwd === ".") return {};

    const [remoteResult, branchResult] = yield* Effect.all(
      [
        runCloudCommand({
          command: "git",
          args: ["remote", "get-url", "origin"],
          cwd: trimmedCwd,
          timeoutMs: GIT_COMMAND_TIMEOUT_MS,
          operation: "git-remote-origin",
        }).pipe(Effect.orElseSucceed(() => undefined)),
        runCloudCommand({
          command: "git",
          args: ["rev-parse", "--abbrev-ref", "HEAD"],
          cwd: trimmedCwd,
          timeoutMs: GIT_COMMAND_TIMEOUT_MS,
          operation: "git-rev-parse-branch",
        }).pipe(Effect.orElseSucceed(() => undefined)),
      ],
      { concurrency: "unbounded" },
    );

    const rawRemoteUrl = remoteResult?.exitCode === 0 ? remoteResult.stdout.trim() : undefined;
    const remoteUrl = rawRemoteUrl ? redactUrlCredentials(rawRemoteUrl) : undefined;
    const repoSlug = rawRemoteUrl ? normalizeGitRepoSlug(rawRemoteUrl) : undefined;
    const rawBranch = branchResult?.exitCode === 0 ? branchResult.stdout.trim() : undefined;
    const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : undefined;

    return {
      ...(repoSlug ? { repoSlug } : {}),
      ...(remoteUrl ? { remoteUrl } : {}),
      ...(branch ? { branch } : {}),
    };
  },
);

export function dedupeCloudEnvironments(
  environments: ReadonlyArray<ServerProviderCloudEnvironment>,
): ReadonlyArray<ServerProviderCloudEnvironment> {
  const byId = new Map<string, ServerProviderCloudEnvironment>();
  for (const env of environments) {
    const existing = byId.get(env.id);
    if (!existing) {
      byId.set(env.id, env);
      continue;
    }
    const repo = env.repo ?? existing.repo;
    const networkAccess = env.networkAccess ?? existing.networkAccess;
    const url = env.url ?? existing.url;
    byId.set(env.id, {
      ...existing,
      ...env,
      ...(existing.isDefault || env.isDefault ? { isDefault: true } : {}),
      ...(repo ? { repo } : {}),
      ...(networkAccess ? { networkAccess } : {}),
      ...(url ? { url } : {}),
    });
  }
  return [...byId.values()];
}

interface CachedCloudEnvironments {
  readonly authKey: string;
  readonly fetchedAtMs: number;
  readonly result: ProviderCloudEnvironmentsListResult;
}

export interface CloudEnvironmentDiscoveryController {
  readonly forSnapshot: (input: {
    readonly authKey: string | undefined;
    readonly fetch: Effect.Effect<ProviderCloudEnvironmentsListResult>;
  }) => Effect.Effect<ReadonlyArray<ServerProviderCloudEnvironment> | undefined>;
  readonly refresh: (input: {
    readonly authKey: string | undefined;
    readonly fetch: Effect.Effect<ProviderCloudEnvironmentsListResult>;
    readonly force?: boolean;
  }) => Effect.Effect<ProviderCloudEnvironmentsListResult>;
  readonly recordCreated: (
    authKey: string | undefined,
    environment: ServerProviderCloudEnvironment,
  ) => Effect.Effect<void>;
  readonly invalidate: Effect.Effect<void>;
}

export const makeCloudEnvironmentDiscoveryCache = Effect.fn("CloudDiscovery.makeCache")(function* (
  ttlMs: number = DEFAULT_CLOUD_DISCOVERY_TTL_MS,
): Effect.fn.Return<CloudEnvironmentDiscoveryController> {
  const ref = yield* Ref.make<CachedCloudEnvironments | undefined>(undefined);
  const nowMillis = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

  const forSnapshot: CloudEnvironmentDiscoveryController["forSnapshot"] = Effect.fn(
    "CloudDiscovery.forSnapshot",
  )(function* ({ authKey, fetch }) {
    if (!authKey) {
      yield* Ref.set(ref, undefined);
      return undefined;
    }
    const now = yield* nowMillis;
    const cached = yield* Ref.get(ref);
    if (cached && cached.authKey === authKey && now - cached.fetchedAtMs < ttlMs) {
      return cached.result.environments;
    }
    const fetched = yield* fetch.pipe(
      Effect.timeoutOption(Duration.millis(DEFAULT_CLOUD_SNAPSHOT_TIMEOUT_MS)),
    );
    if (Option.isSome(fetched)) {
      const next: CachedCloudEnvironments = {
        authKey,
        fetchedAtMs: yield* nowMillis,
        result: fetched.value,
      };
      yield* Ref.set(ref, next);
      return next.result.environments;
    }
    return cached?.authKey === authKey ? cached.result.environments : undefined;
  });

  const refresh: CloudEnvironmentDiscoveryController["refresh"] = Effect.fn(
    "CloudDiscovery.refresh",
  )(function* ({ authKey, fetch, force = true }) {
    if (!force && authKey) {
      const now = yield* nowMillis;
      const cached = yield* Ref.get(ref);
      if (cached && cached.authKey === authKey && now - cached.fetchedAtMs < ttlMs) {
        return cached.result;
      }
    }
    const result = yield* fetch;
    if (authKey) {
      yield* Ref.set(ref, {
        authKey,
        fetchedAtMs: yield* nowMillis,
        result,
      });
    } else {
      yield* Ref.set(ref, undefined);
    }
    return result;
  });

  const recordCreated: CloudEnvironmentDiscoveryController["recordCreated"] = Effect.fn(
    "CloudDiscovery.recordCreated",
  )(function* (authKey, environment) {
    if (!authKey) return;
    const now = yield* nowMillis;
    yield* Ref.update(ref, (current) => {
      if (!current || current.authKey !== authKey) {
        return {
          authKey,
          fetchedAtMs: now,
          result: {
            environments: [environment],
            canCreateInApp: true,
          },
        };
      }
      return {
        authKey,
        fetchedAtMs: now,
        result: {
          ...current.result,
          environments: dedupeCloudEnvironments([environment, ...current.result.environments]),
        },
      };
    });
  });

  const invalidate = Ref.set(ref, undefined);

  return {
    forSnapshot,
    refresh,
    recordCreated,
    invalidate,
  };
});

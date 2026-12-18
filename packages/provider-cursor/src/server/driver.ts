import {
  ProviderDriverKind,
  ProviderSetupError,
  type ServerProvider,
  type ServerProviderCloudEnvironment,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { CursorSettings } from "../settings.ts";
import type { SDKModel } from "@cursor/sdk";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { cursorRateModel } from "./accountUsage.ts";
import { readCursorUsageLimits } from "./usageLimits.ts";

import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  dedupeCloudEnvironments,
  makeCloudEnvironmentDiscoveryCache,
} from "@t3tools/provider-core/server/cloud/discovery";
import { makeCloudRoutingAdapterV2 } from "@t3tools/provider-core/server/cloud/routing";
import type { CursorAdapterDriverEnv } from "./adapter.ts";
import { CursorProviderCapabilities } from "./capabilities.ts";
import { makeCursorCloudAdapterV2 } from "./cloudAdapter.ts";
import { createCursorCloudEnvironment, listCursorCloudEnvironments } from "./cloudEnvironments.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { buildInitialCursorProviderSnapshot, checkCursorProviderStatus } from "./status.ts";
import * as CursorSdkCatalog from "./CursorSdkCatalog.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { probeCursorSkills } from "./skills.ts";
import { makeCursorAuth } from "./auth.ts";
import * as CursorCredentialStore from "./credentialStore.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import * as CursorSdk from "./CursorSdk.ts";
import * as CursorUsageAccounts from "./CursorUsageAccounts.ts";

const decodeCursorSettings = Schema.decodeSync(CursorSettings);
const isSdkRunnerError = Schema.is(CursorAgentSdk.CursorAgentSdkRunnerError);

const DRIVER_KIND = ProviderDriverKind.make("cursor");
const MAINTENANCE_CAPABILITIES = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});

export type CursorDriverEnv =
  | CursorAdapterDriverEnv
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | CursorSdk.CursorSdk
  | ProviderHost.ProviderHost;

export const CursorDriver: ProviderDriver<
  CursorSettings,
  CursorDriverEnv,
  CursorUsageAccounts.CursorUsageAccounts
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Grok Build",
    supportsMultipleInstances: true,
  },
  configSchema: CursorSettings,
  defaultConfig: (): CursorSettings => decodeCursorSettings({}),
  usage: {
    kind: "scan",
    provider: "cursor",
    rateModel: cursorRateModel,
    scan: ({ instances, windowStartMs, retentionCutoffMs, awaitRefresh }) =>
      CursorUsageAccounts.CursorUsageAccounts.pipe(
        Effect.flatMap((accounts) =>
          accounts.scan({
            instances,
            windowStartMs,
            retentionCutoffMs,
            awaitRefresh,
          }),
        ),
      ),
  },
  create: Effect.fn("CursorDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const host = yield* ProviderHost.ProviderHost;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const spawnerOption = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    const sdkRunner = yield* CursorAgentSdk.CursorAgentSdkRunner;
    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
    const cloudEnvsCache = yield* makeCloudEnvironmentDiscoveryCache();
    const cachedLiveCloudEnvsRef = yield* Ref.make<
      | {
          readonly authKey: string;
          readonly environments: ReadonlyArray<ServerProviderCloudEnvironment>;
        }
      | undefined
    >(undefined);
    const invalidateCloudEnvs = Effect.all(
      [cloudEnvsCache.invalidate, Ref.set(cachedLiveCloudEnvsRef, undefined)],
      { discard: true },
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName: displayName ?? "Grok Build",
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = { ...config, enabled } satisfies CursorSettings;
    const configuredCloudEnvironments: ReadonlyArray<ServerProviderCloudEnvironment> = (
      effectiveConfig.cloudEnvironments ?? []
    ).map((env) => ({
      id: env.environmentId,
      name: env.label,
      source: "settings" as const,
    }));
    const credentials = yield* CursorCredentialStore.makeCursorCredentialStore(
      instanceId,
      path.join(
        host.paths.stateDir,
        "provider-auth",
        encodeURIComponent(instanceId),
        "cursor.json",
      ),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Could not open the Grok Build credential store.",
            cause,
          }),
      ),
    );
    const auth = yield* makeCursorAuth({
      instanceId,
      displayName: displayName ?? "Grok Build",
      enabled,
      ...(processEnv.CURSOR_API_KEY ? { apiKey: processEnv.CURSOR_API_KEY } : {}),
      store: credentials.store,
      credentialBinding: credentials.binding,
      onChanged: (signedIn): Effect.Effect<void, ProviderSetupError> =>
        invalidateCloudEnvs.pipe(
          Effect.andThen(snapshot.refresh),
          Effect.flatMap((provider) =>
            !signedIn || provider.auth.status === "authenticated"
              ? Effect.void
              : Effect.fail(
                  new ProviderSetupError({
                    instanceId,
                    operation: "start",
                    detail:
                      provider.message ?? "Could not verify the Grok Build sign-in. Try again.",
                  }),
                ),
          ),
        ),
    });
    const stampSnapshot: typeof stampIdentity = (draft) =>
      stampIdentity({
        ...draft,
        setup: { canAuthenticate: !auth.usesApiKey, canInstall: false },
        auth: {
          ...draft.auth,
          canLogout: !auth.usesApiKey,
        },
      });

    const resolveCloudAuthKey = (provider: ServerProvider): string | undefined =>
      provider.auth.status === "authenticated"
        ? (provider.auth.email ?? provider.auth.label ?? (auth.usesApiKey ? "api-key" : "browser"))
        : undefined;

    const fetchCursorCloudEnvironments = auth.readApiKey.pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((apiKey) =>
        listCursorCloudEnvironments({
          ...(apiKey !== undefined ? { apiKey } : {}),
          ...(effectiveConfig.apiEndpoint !== undefined
            ? { apiEndpoint: effectiveConfig.apiEndpoint }
            : {}),
        }),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

    let catalogModels: ReadonlyArray<ServerProviderModel> = [];
    let catalogSdkModels: ReadonlyArray<SDKModel> = [];
    // The status check needs api.cursor.com, so a failure Cursor did not answer with a 4xx
    // (a network outage, timeout or 5xx) is retried soon, not after a full interval.
    let catalogRejected = false;
    const localOrchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(CursorProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeCursorAdapter }) =>
        makeCursorAdapter({
          instanceId,
          environment: processEnv,
          getModels: () => catalogModels,
          getSdkModels: () => catalogSdkModels,
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            ...sdkRunner,
            open: (input) =>
              auth.requireApiKey.pipe(
                Effect.flatMap((apiKey) =>
                  Effect.acquireRelease(
                    sdkRunner
                      .open({ ...input, options: { ...input.options, apiKey } })
                      .pipe(
                        Effect.flatMap((session) =>
                          Effect.cached(session.close).pipe(
                            Effect.map((close) => ({ ...session, close })),
                          ),
                        ),
                      ),
                    (session) => session.close.pipe(Effect.ignore),
                  ),
                ),
                auth.withAccess,
                Effect.mapError((cause) =>
                  isSdkRunnerError(cause)
                    ? cause
                    : new CursorAgentSdk.CursorAgentSdkRunnerError({ method: "open", cause }),
                ),
              ),
          }),
        ),
    });
    const cloudOrchestrationAdapter = yield* makeCursorCloudAdapterV2({
      instanceId,
      ...(effectiveConfig.apiEndpoint !== undefined
        ? { apiEndpoint: effectiveConfig.apiEndpoint }
        : {}),
      readApiKey: auth.readApiKey,
    });
    const orchestrationAdapter = makeCloudRoutingAdapterV2({
      local: localOrchestrationAdapter,
      cloud: cloudOrchestrationAdapter,
    });
    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: DRIVER_KIND,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.flatMap(({ makeCursorTextGeneration }) =>
          makeCursorTextGeneration(
            effectiveConfig,
            processEnv,
            auth.requireApiKey,
            auth.withAccess,
            () => catalogModels,
            () => catalogSdkModels,
            sdkRunner,
          ),
        ),
      ),
    });

    const checkProvider = auth.readApiKey.pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((apiKey) =>
        checkCursorProviderStatus(
          effectiveConfig,
          {
            ...processEnv,
            CURSOR_API_KEY: apiKey,
          },
          auth.usesApiKey ? "api-key" : "browser",
        ).pipe(
          Effect.filterOrElse(
            (snapshot) =>
              !(
                effectiveConfig.enabled &&
                snapshot.installed &&
                snapshot.auth.status === "authenticated"
              ),
            (snapshot) =>
              readCursorUsageLimits(effectiveConfig, {
                ...processEnv,
                CURSOR_API_KEY: apiKey,
              }).pipe(Effect.map((usageLimits) => ({ ...snapshot, usageLimits }))),
          ),
        ),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.map(stampSnapshot),
      Effect.tap((provider) =>
        Effect.sync(() => {
          // A failed check lists only custom models, so keep the last loaded catalog.
          if (provider.models.some((model) => !model.isCustom)) {
            catalogModels = provider.models;
          }
        }),
      ),
      Effect.flatMap((provider) => {
        if (!(
          effectiveConfig.enabled &&
          provider.status === "ready" &&
          provider.auth.status === "authenticated"
        )) {
          return invalidateCloudEnvs.pipe(Effect.as(provider));
        }
        const authKey = resolveCloudAuthKey(provider);
        // Passive health snapshots must never trigger live cloud network probes; read cached + configured entries only.
        return Ref.get(cachedLiveCloudEnvsRef).pipe(
          Effect.map((cached) => {
            const liveEnvs = authKey && cached?.authKey === authKey ? cached.environments : [];
            const merged = dedupeCloudEnvironments([...liveEnvs, ...configuredCloudEnvironments]);
            return merged.length > 0 ? { ...provider, cloudEnvironments: merged } : provider;
          }),
        );
      }),
      Effect.provideServiceEffect(
        CursorSdkCatalog.CursorSdkCatalog,
        Effect.map(CursorSdkCatalog.CursorSdkCatalog, (catalog) =>
          CursorSdkCatalog.CursorSdkCatalog.of({
            // Untraced: CursorSdkCatalog.read already spans this call.
            read: Effect.fnUntraced(function* (apiKey) {
              catalogRejected = false;
              const snapshot = yield* catalog.read(apiKey).pipe(
                Effect.tapError((error) =>
                  Effect.sync(() => {
                    catalogRejected = error.status !== undefined && error.status < 500;
                  }),
                ),
              );
              if (snapshot.models.length > 0) catalogSdkModels = snapshot.models;
              return snapshot;
            }),
          }),
        ),
      ),
      Effect.provide(CursorSdkCatalog.layer),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

    const checkUsageLimits = auth.readApiKey.pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((apiKey) =>
        readCursorUsageLimits(effectiveConfig, {
          ...processEnv,
          CURSOR_API_KEY: apiKey,
        }),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CursorSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE_CAPABILITIES),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialCursorProviderSnapshot(settings.provider).pipe(Effect.map(stampSnapshot)),
      checkProvider,
      checkUsageLimits,
      invalidateUsageCache: invalidateCloudEnvs,
      retryCheckSoon: (provider) =>
        provider.enabled &&
        provider.status === "error" &&
        provider.auth.status !== "unauthenticated" &&
        !catalogRejected,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Grok Build snapshot.",
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      auth: auth.controller,
      snapshot,
      snapshotForCwd: (cwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              probeCursorSkills(cwd, processEnv).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: DRIVER_KIND,
                      instanceId,
                      detail: `Failed to discover Grok Build skills for '${cwd}'`,
                      cause,
                    }),
                ),
              ),
            ]).pipe(Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills }))),
      orchestrationAdapter,
      textGeneration,
      invalidateCaches: invalidateCloudEnvs,
      cloudEnvironments: {
        list: ({ refresh = false } = {}) =>
          snapshot.getSnapshot.pipe(
            Effect.flatMap((current) => {
              const authKey = resolveCloudAuthKey(current);
              return cloudEnvsCache
                .refresh({
                  authKey,
                  force: refresh,
                  fetch: fetchCursorCloudEnvironments,
                })
                .pipe(
                  Effect.tap((result) =>
                    Ref.set(
                      cachedLiveCloudEnvsRef,
                      authKey ? { authKey, environments: result.environments } : undefined,
                    ),
                  ),
                );
            }),
          ),
        create: Effect.fn("CursorDriver.cloudEnvironmentsCreate")(function* (request) {
          const current = yield* snapshot.getSnapshot;
          const authKey = resolveCloudAuthKey(current);
          const apiKey = yield* auth.readApiKey.pipe(Effect.orElseSucceed(() => undefined));
          const createEffect = createCursorCloudEnvironment({
            ...(apiKey !== undefined ? { apiKey } : {}),
            ...(effectiveConfig.apiEndpoint !== undefined
              ? { apiEndpoint: effectiveConfig.apiEndpoint }
              : {}),
            request,
          }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
          const created = yield* Option.isSome(spawnerOption)
            ? createEffect.pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerOption.value),
              )
            : createEffect;
          if (created.environment) {
            const createdEnv = created.environment;
            yield* cloudEnvsCache.recordCreated(authKey, createdEnv);
            if (authKey) {
              yield* Ref.update(cachedLiveCloudEnvsRef, (existingCache) => {
                const existing =
                  existingCache?.authKey === authKey ? existingCache.environments : [];
                return {
                  authKey,
                  environments: dedupeCloudEnvironments([createdEnv, ...existing]),
                };
              });
            }
          }
          return created;
        }),
      },
    } satisfies ProviderInstance;
  }),
};

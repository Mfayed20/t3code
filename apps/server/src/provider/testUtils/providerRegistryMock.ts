import * as ProviderRegistry from "../ProviderRegistry.ts";
import { ProviderSetupError, type ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";

const makeProviderRegistryMock = (
  providers: ReadonlyArray<ServerProvider> = [],
): ProviderRegistry.ProviderRegistry["Service"] => ({
  getProviders: Effect.succeed(providers),
  refresh: () => Effect.succeed(providers),
  refreshInstance: () => Effect.succeed(providers),
  reloadSecretsAndRefresh: () => Effect.succeed(providers),
  rebuildMissingAndRefresh: Effect.succeed(providers),
  applySecretAndRefresh: () => Effect.succeed(providers),
  prepareUpdate: () => Effect.void,
  refreshAfterUpdate: () => Effect.succeed(providers),
  refreshWorkspaceSnapshot: () => Effect.succeed(providers),
  preloadAdapter: () => Effect.void,
  runtimeModeLimits: () => Effect.succeed([]),
  invalidateModelCaches: () => Effect.void,
  refreshModelCatalog: Effect.void,
  refreshUsageLimits: () => Effect.void,
  getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
    Effect.succeed(makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null })),
  setProviderMaintenanceActionState: () => Effect.succeed(providers),
  listCloudEnvironments: (input) =>
    Effect.fail(
      new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "cloud-environments-list",
        detail: "This provider does not support cloud environment discovery.",
      }),
    ),
  createCloudEnvironment: (input) =>
    Effect.fail(
      new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "cloud-environments-create",
        detail: "This provider does not support creating cloud environments.",
      }),
    ),
  streamChanges: Stream.empty,
});

export const layer = (providers: ReadonlyArray<ServerProvider> = []) =>
  Layer.succeed(ProviderRegistry.ProviderRegistry, makeProviderRegistryMock(providers));

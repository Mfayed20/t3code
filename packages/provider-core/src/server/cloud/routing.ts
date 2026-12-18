import type * as ProviderAdapter from "../ProviderAdapter.ts";

export interface CloudRoutingAdapterV2Input {
  readonly local: ProviderAdapter.ProviderAdapter["Service"];
  readonly cloud: ProviderAdapter.ProviderAdapter["Service"];
}

export function makeCloudRoutingAdapterV2(
  input: CloudRoutingAdapterV2Input,
): ProviderAdapter.ProviderAdapter["Service"] {
  const { local, cloud } = input;
  return {
    instanceId: local.instanceId,
    driver: local.driver,
    ...(local.checksVersionAtHandshake === undefined
      ? {}
      : { checksVersionAtHandshake: local.checksVersionAtHandshake }),
    ...(local.retired === undefined ? {} : { retired: local.retired }),
    ...(local.superseded === undefined ? {} : { superseded: local.superseded }),
    ...(local.requiresInstallationWhileRunning === undefined
      ? {}
      : { requiresInstallationWhileRunning: local.requiresInstallationWhileRunning }),
    ...(local.preload === undefined ? {} : { preload: local.preload }),
    ...(local.viewedIdlePolicy === undefined ? {} : { viewedIdlePolicy: local.viewedIdlePolicy }),
    getCapabilities: (options) =>
      options?.cloudExecution !== undefined
        ? cloud.getCapabilities(options)
        : local.getCapabilities(options),
    planSelectionTransition: (transitionInput) =>
      transitionInput.cloudExecution !== undefined
        ? cloud.planSelectionTransition(transitionInput)
        : local.planSelectionTransition(transitionInput),
    ...(local.needsOwnTurn === undefined
      ? {}
      : { needsOwnTurn: (turnInput) => local.needsOwnTurn!(turnInput) }),
    openSession: (sessionInput) =>
      sessionInput.runtimePolicy.cloudExecution !== undefined
        ? cloud.openSession(sessionInput)
        : local.openSession(sessionInput),
  };
}

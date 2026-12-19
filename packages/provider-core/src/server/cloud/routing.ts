import type * as PA from "../ProviderAdapter.ts";

export interface CloudRoutingAdapterV2Input {
  readonly local: PA.ProviderAdapter["Service"];
  readonly cloud: PA.ProviderAdapter["Service"];
}

export function makeCloudRoutingAdapterV2({
  local,
  cloud,
}: CloudRoutingAdapterV2Input): PA.ProviderAdapter["Service"] {
  return {
    ...local,
    getCapabilities: (o) => (o?.cloudExecution !== undefined ? cloud : local).getCapabilities(o),
    planSelectionTransition: (i) =>
      (i.cloudExecution !== undefined ? cloud : local).planSelectionTransition(i),
    openSession: (i) =>
      (i.runtimePolicy.cloudExecution !== undefined ? cloud : local).openSession(i),
  };
}

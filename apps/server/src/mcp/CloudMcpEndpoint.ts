import type { CloudExecutionMode } from "@t3tools/contracts";
import { isLocalLoopbackHost, isWildcardHost } from "@t3tools/shared/hostClassification";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

import type * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import type * as DirectEndpoints from "../environment/DirectEndpoints.ts";

export interface ResolvedCloudMcpEndpoints {
  readonly remoteEndpoint: string | undefined;
  readonly tailnetEndpoint: string | undefined;
}

const cloudMcpUrlConfig = Config.String("T3CODE_CLOUD_MCP_URL").pipe(Config.withDefault(""));

/**
 * Validates and normalizes an HTTPS remote `/mcp` endpoint.
 * Rejects non-HTTPS schemes, credentials/userinfo, query/hash, unexpected paths,
 * loopback hosts, and wildcard bind hosts.
 */
export function normalizeCloudMcpEndpoint(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  if (parsed.search !== "" || parsed.hash !== "") return undefined;
  if (
    parsed.pathname !== "" &&
    parsed.pathname !== "/" &&
    parsed.pathname !== "/mcp" &&
    parsed.pathname !== "/mcp/"
  ) {
    return undefined;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname.length === 0 ||
    isLocalLoopbackHost(hostname) ||
    isWildcardHost(hostname) ||
    hostname.endsWith(".localhost")
  ) {
    return undefined;
  }
  return `${parsed.origin}/mcp`;
}

/**
 * Resolves reachable HTTPS `/mcp` endpoints for a Cloud session (explicit override, live T3 Connect
 * tunnel, or Tailscale Serve for `remote_server` only). Never downgrades to plain `http://`.
 */
export const resolveCloudMcpEndpoints = Effect.fn("CloudMcpEndpoint.resolve")(function* (input: {
  readonly executionMode?: CloudExecutionMode | undefined;
  readonly cloudEndpointRuntime?:
    | CloudManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"]
    | undefined;
  readonly directEndpoints?: DirectEndpoints.DirectEndpoints["Service"] | undefined;
}): Effect.fn.Return<ResolvedCloudMcpEndpoints> {
  const configuredTrimmed = (yield* cloudMcpUrlConfig.pipe(Effect.orElseSucceed(() => ""))).trim();

  let remoteEndpoint: string | undefined;
  if (configuredTrimmed.length > 0) {
    remoteEndpoint = normalizeCloudMcpEndpoint(configuredTrimmed);
    if (remoteEndpoint === undefined) {
      yield* Effect.logWarning(
        "Ignoring invalid T3CODE_CLOUD_MCP_URL; Cloud MCP requires a non-loopback https:// origin.",
      );
    }
  } else if (input.cloudEndpointRuntime !== undefined) {
    const facts = yield* input.cloudEndpointRuntime.inspectConnector.pipe(
      Effect.orElseSucceed(() => null),
    );
    const hostname = facts?.hostname?.trim();
    if (hostname && (facts?.readyConnections ?? 0) > 0) {
      remoteEndpoint = normalizeCloudMcpEndpoint(`https://${hostname}`);
    }
  }

  let tailnetEndpoint: string | undefined;
  if (input.executionMode === "remote_server" && input.directEndpoints !== undefined) {
    const endpoints = yield* input.directEndpoints
      .resolveAvailable()
      .pipe(Effect.orElseSucceed(() => []));
    for (const candidate of endpoints) {
      if (candidate.kind !== "tailnet") continue;
      const normalized = normalizeCloudMcpEndpoint(candidate.httpBaseUrl);
      if (normalized !== undefined) {
        tailnetEndpoint = normalized;
        break;
      }
    }
  }

  return { remoteEndpoint, tailnetEndpoint };
});

export function isCloudMcpEndpointDeliverable(
  executionMode: CloudExecutionMode | undefined,
  endpoints: ResolvedCloudMcpEndpoints,
): boolean {
  if (executionMode === "remote_server") {
    return endpoints.remoteEndpoint !== undefined || endpoints.tailnetEndpoint !== undefined;
  }
  if (executionMode === "remote_ssh") {
    return true;
  }
  return endpoints.remoteEndpoint !== undefined;
}

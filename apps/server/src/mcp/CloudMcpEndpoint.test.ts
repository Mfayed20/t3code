import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import {
  isCloudMcpEndpointDeliverable,
  normalizeCloudMcpEndpoint,
  resolveCloudMcpEndpoints,
} from "./CloudMcpEndpoint.ts";

const makeRuntime = (
  facts: CloudManagedEndpointRuntime.ConnectorFacts | null,
): CloudManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"] =>
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
    applyConfig: () => Effect.succeed({ status: "disabled" }),
    inspectConnector: Effect.succeed(facts),
    readinessChanged: Stream.empty,
    recoveryRequests: Stream.empty,
    requestRecovery: () => Effect.void,
    restartConnector: () => Effect.succeed(false),
    tunnelConnected: Stream.empty,
    withLinkStateLock: (effect) => effect,
  });

const makeDirectEndpoints = (
  endpoints: ReadonlyArray<{ readonly kind: "lan" | "tailnet"; readonly httpBaseUrl: string }>,
): DirectEndpoints.DirectEndpoints["Service"] =>
  DirectEndpoints.DirectEndpoints.of({
    resolveAvailable: () => Effect.succeed(endpoints),
    resolve: () => Effect.succeed(endpoints),
  });

describe("CloudMcpEndpoint", () => {
  it("validates and normalizes HTTPS origins and rejects insecure or loopback URLs", () => {
    assert.strictEqual(
      normalizeCloudMcpEndpoint("https://connect.example.com"),
      "https://connect.example.com/mcp",
    );
    assert.strictEqual(
      normalizeCloudMcpEndpoint("https://connect.example.com:8443/mcp/"),
      "https://connect.example.com:8443/mcp",
    );
    assert.isUndefined(normalizeCloudMcpEndpoint("http://connect.example.com/mcp"));
    assert.isUndefined(normalizeCloudMcpEndpoint("https://127.0.0.1:3773/mcp"));
    assert.isUndefined(normalizeCloudMcpEndpoint("https://localhost:3773/mcp"));
    assert.isUndefined(normalizeCloudMcpEndpoint("https://foo.localhost/mcp"));
    assert.isUndefined(normalizeCloudMcpEndpoint("https://[::1]:3773/mcp"));
    assert.isUndefined(normalizeCloudMcpEndpoint("https://0.0.0.0/mcp"));
    assert.isUndefined(normalizeCloudMcpEndpoint("https://user:pass@connect.example.com/mcp"));
    assert.isUndefined(normalizeCloudMcpEndpoint("https://connect.example.com/mcp?foo=bar"));
    assert.isUndefined(normalizeCloudMcpEndpoint("https://connect.example.com/mcp#frag"));
    assert.isUndefined(normalizeCloudMcpEndpoint("https://connect.example.com/other"));
  });

  it.effect(
    "prefers explicit T3CODE_CLOUD_MCP_URL over T3 Connect and fails closed on http://",
    () =>
      Effect.gen(function* () {
        const runtime = makeRuntime({
          pid: 100,
          readyConnections: 2,
          hostname: "tunnel.t3connect.example",
          origin: "http://127.0.0.1:3773",
          protocol: "quic",
        });

        const fromOverride = yield* resolveCloudMcpEndpoints({
          executionMode: "native_cloud",
          cloudEndpointRuntime: runtime,
        }).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: { T3CODE_CLOUD_MCP_URL: "https://custom.example.com" },
              }),
            ),
          ),
        );
        assert.deepStrictEqual(fromOverride, {
          remoteEndpoint: "https://custom.example.com/mcp",
          tailnetEndpoint: undefined,
        });

        const rejectedHttpOverride = yield* resolveCloudMcpEndpoints({
          executionMode: "native_cloud",
          cloudEndpointRuntime: runtime,
        }).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: { T3CODE_CLOUD_MCP_URL: "http://custom.example.com" },
              }),
            ),
          ),
        );
        assert.deepStrictEqual(rejectedHttpOverride, {
          remoteEndpoint: undefined,
          tailnetEndpoint: undefined,
        });
      }),
  );

  it.effect("uses live T3 Connect tunnel only when readyConnections > 0", () =>
    Effect.gen(function* () {
      const ready = yield* resolveCloudMcpEndpoints({
        executionMode: "native_cloud",
        cloudEndpointRuntime: makeRuntime({
          pid: 101,
          readyConnections: 1,
          hostname: "box.t3connect.example",
          origin: "http://127.0.0.1:3773",
          protocol: "quic",
        }),
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
      assert.strictEqual(ready.remoteEndpoint, "https://box.t3connect.example/mcp");
      assert.isUndefined(ready.tailnetEndpoint);

      const notReady = yield* resolveCloudMcpEndpoints({
        executionMode: "native_cloud",
        cloudEndpointRuntime: makeRuntime({
          pid: 101,
          readyConnections: 0,
          hostname: "box.t3connect.example",
          origin: "http://127.0.0.1:3773",
          protocol: "quic",
        }),
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
      assert.isUndefined(notReady.remoteEndpoint);
    }),
  );

  it.effect("resolves Tailscale Serve HTTPS into tailnetEndpoint only for remote_server", () =>
    Effect.gen(function* () {
      const direct = makeDirectEndpoints([
        { kind: "lan", httpBaseUrl: "http://192.168.1.5:3773/" },
        { kind: "tailnet", httpBaseUrl: "http://100.64.0.10:3773/" },
        { kind: "tailnet", httpBaseUrl: "https://devbox.tailnet.ts.net/" },
      ]);

      const forNativeCloud = yield* resolveCloudMcpEndpoints({
        executionMode: "native_cloud",
        directEndpoints: direct,
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
      assert.deepStrictEqual(forNativeCloud, {
        remoteEndpoint: undefined,
        tailnetEndpoint: undefined,
      });
      assert.isFalse(isCloudMcpEndpointDeliverable("native_cloud", forNativeCloud));

      const forRemoteServer = yield* resolveCloudMcpEndpoints({
        executionMode: "remote_server",
        directEndpoints: direct,
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
      assert.deepStrictEqual(forRemoteServer, {
        remoteEndpoint: undefined,
        tailnetEndpoint: "https://devbox.tailnet.ts.net/mcp",
      });
      assert.isTrue(isCloudMcpEndpointDeliverable("remote_server", forRemoteServer));
      assert.isFalse(isCloudMcpEndpointDeliverable("native_cloud", forRemoteServer));
      assert.isTrue(
        isCloudMcpEndpointDeliverable("remote_ssh", {
          remoteEndpoint: undefined,
          tailnetEndpoint: undefined,
        }),
      );
    }),
  );
});

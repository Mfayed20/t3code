import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ExecutionEnvironmentDescriptor,
  normalizeThreadCloudExecution,
  threadCloudExecutionsEqual,
} from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("decodes old, recognized and future manual installation descriptors", () => {
    expect(decodeDescriptor(descriptor).capabilities.serverInstallation).toBeUndefined();
    for (const installation of [
      { kind: "npx" },
      { kind: "npm-global", prefix: "/opt/node" },
      { kind: "t3-launcher", launcher: "/opt/bin/t3", baseDir: "/data/t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toEqual(installation);
    }
    const spaced = { kind: "t3-launcher", launcher: "/opt/bin/t3 ", baseDir: " /data/t3 " };
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, serverInstallation: spaced },
      }).capabilities.serverInstallation,
    ).toEqual(spaced);
    for (const installation of [
      { kind: "future-manager" },
      { kind: "npm-global" },
      { kind: "t3-launcher", launcher: "t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toBeUndefined();
    }
  });
});

describe("ThreadCloudExecution helpers", () => {
  it("normalizes whitespace and compares environmentId only while ignoring label", () => {
    expect(normalizeThreadCloudExecution(null)).toBeUndefined();
    expect(normalizeThreadCloudExecution({ environmentId: " env_1 ", label: "  " })).toEqual({
      environmentId: "env_1",
    });
    expect(threadCloudExecutionsEqual(null, undefined)).toBe(true);
    expect(threadCloudExecutionsEqual({}, null)).toBe(false);
    expect(threadCloudExecutionsEqual({}, {})).toBe(true);
    expect(
      threadCloudExecutionsEqual(
        { environmentId: "env_1", label: "Old Label" },
        { environmentId: " env_1 ", label: "Renamed Label" },
      ),
    ).toBe(true);
    expect(threadCloudExecutionsEqual({ environmentId: "env_1" }, { environmentId: "env_2" })).toBe(
      false,
    );
  });
});

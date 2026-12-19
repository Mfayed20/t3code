import { describe, expect, it } from "vite-plus/test";

import {
  areCloudExecutionsEqual,
  cloudEnvironmentPlaceholder,
  cloudProviderDisplayName,
  formatCloudExecutionLabel,
  matchCloudEnvironmentsToProject,
  mergeProviderCloudEnvironments,
  normalizeCloudExecution,
  readProviderCloudEnvironments,
  redactCloudTargetDisplay,
  resolveCloudSessionUrl,
  sanitizeCloudUrl,
  supportsCloudExecution,
  supportsDefaultCloudEnvironment,
} from "./cloudEnvironments.ts";

describe("cloudEnvironments", () => {
  it("evaluates cloud execution capability flags", () => {
    expect(supportsCloudExecution(null)).toBe(false);
    expect(
      supportsCloudExecution({
        supported: true,
        executionMode: "native_cloud",
        environmentIdKind: "environment_id",
        supportsDefaultEnvironment: true,
        supportsCancel: true,
        supportsLiveSessionUrl: true,
        requiresExplicitEnvironment: false,
      }),
    ).toBe(true);
    expect(
      supportsDefaultCloudEnvironment({
        supported: true,
        executionMode: "native_cloud",
        environmentIdKind: "environment_id",
        supportsDefaultEnvironment: false,
        supportsCancel: false,
        supportsLiveSessionUrl: false,
        requiresExplicitEnvironment: true,
      }),
    ).toBe(false);
  });

  it("resolves provider display names and placeholders without hardcoded driver names", () => {
    expect(cloudProviderDisplayName("codex", "  Work Codex  ")).toBe("Work Codex");
    expect(cloudProviderDisplayName("custom-driver", null)).toBe("custom-driver");
    expect(cloudProviderDisplayName("  ", null)).toBeNull();
    expect(
      cloudEnvironmentPlaceholder({
        supported: true,
        executionMode: "native_cloud",
        environmentIdKind: "environment_id",
        supportsDefaultEnvironment: true,
        supportsCancel: true,
        supportsLiveSessionUrl: true,
        requiresExplicitEnvironment: false,
      }),
    ).toBe("env_...");
    expect(
      cloudEnvironmentPlaceholder({
        supported: true,
        executionMode: "remote_ssh",
        environmentIdKind: "ssh_target",
        supportsDefaultEnvironment: false,
        supportsCancel: false,
        supportsLiveSessionUrl: false,
        requiresExplicitEnvironment: true,
      }),
    ).toBe("ssh://user@host/path/to/repo");
  });

  it("reads, deduplicates, and merges saved cloud environments including optional repo slugs", () => {
    const manual = readProviderCloudEnvironments({
      cloudEnvironments: [
        { id: "1", label: "  T3 Code ", environmentId: " env_1 ", repo: " pingdotgg/t3code " },
        { id: "2", label: "   ", environmentId: "env_2" },
        { id: "3", label: "Duplicate", environmentId: "env_1" },
        { id: "4", label: "Missing ID", environmentId: "   " },
      ],
    });
    expect(manual).toEqual([
      { id: "1", label: "T3 Code", environmentId: "env_1", repo: "pingdotgg/t3code" },
      { id: "2", label: "env_2", environmentId: "env_2" },
    ]);

    const merged = mergeProviderCloudEnvironments(
      [
        {
          id: "env_1",
          name: "Snapshot Name",
          repo: "pingdotgg/t3code",
          source: "settings",
        },
        {
          id: "env_account",
          name: "Account Env",
          source: "account",
          isDefault: true,
        },
      ],
      manual,
    );
    expect(merged).toEqual([
      {
        id: "1",
        label: "T3 Code",
        environmentId: "env_1",
        source: "manual",
        repo: "pingdotgg/t3code",
      },
      {
        id: "synced:env_account",
        label: "Account Env",
        environmentId: "env_account",
        source: "account",
        isDefault: true,
      },
      {
        id: "2",
        label: "env_2",
        environmentId: "env_2",
        source: "manual",
      },
    ]);
  });

  it("redacts credentials in display targets and normalizes/compares cloud executions", () => {
    expect(redactCloudTargetDisplay(" https://user:secret@host.example.com/repo ")).toBe(
      "https://host.example.com/repo",
    );
    expect(normalizeCloudExecution(null)).toBeNull();
    expect(normalizeCloudExecution({ environmentId: "  env_1 ", label: " Prod " })).toEqual({
      environmentId: "env_1",
      label: "Prod",
    });
    expect(areCloudExecutionsEqual({}, { label: "Default" })).toBe(true);
    expect(areCloudExecutionsEqual({ environmentId: "env_1" }, { environmentId: "env_2" })).toBe(
      false,
    );
  });

  it("matches environments to repository context and formats execution labels", () => {
    const envs = [
      { id: "a", repo: "pingdotgg/t3code" },
      { id: "b", repo: "other/repo" },
      { id: "c" },
    ];
    const result = matchCloudEnvironmentsToProject(envs, {
      gitRemoteUrl: "git@github.com:pingdotgg/t3code.git",
    });
    expect(result.matched.map((e) => e.id)).toEqual(["a"]);
    expect(result.others.map((e) => e.id)).toEqual(["b", "c"]);

    expect(formatCloudExecutionLabel("Codex Cloud", {})).toBe("Codex Cloud");
    expect(
      formatCloudExecutionLabel("Codex Cloud", { environmentId: "env_1", label: "Fallback" }, [
        { environmentId: "env_1", label: "Configured Name" },
      ]),
    ).toBe("Codex Cloud · Configured Name");
  });

  it("sanitizes cloud URLs and resolves live session URLs", () => {
    expect(sanitizeCloudUrl("https://user:secret@claude.ai/code/session_1")).toBe(
      "https://claude.ai/code/session_1",
    );
    expect(sanitizeCloudUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeCloudUrl("   ")).toBeNull();

    expect(
      resolveCloudSessionUrl(
        {
          cloudCapabilities: {
            supported: true,
            executionMode: "native_cloud",
            environmentIdKind: "environment_id",
            supportsDefaultEnvironment: true,
            supportsCancel: true,
            supportsLiveSessionUrl: true,
            requiresExplicitEnvironment: false,
          },
          cloudEnvironments: [{ environmentId: "env_1", url: "https://chatgpt.com/codex/env_1" }],
        },
        { environmentId: "env_1" },
        "https://token@claude.ai/code/session_99",
      ),
    ).toBe("https://claude.ai/code/session_99");

    expect(
      resolveCloudSessionUrl(
        {
          cloudCapabilities: {
            supported: true,
            executionMode: "native_cloud",
            environmentIdKind: "environment_id",
            supportsDefaultEnvironment: true,
            supportsCancel: true,
            supportsLiveSessionUrl: true,
            requiresExplicitEnvironment: false,
          },
          cloudEnvironments: [{ environmentId: "env_1", url: "https://chatgpt.com/codex/env_1" }],
        },
        { environmentId: "env_1" },
        null,
      ),
    ).toBe("https://chatgpt.com/codex/env_1");

    expect(resolveCloudSessionUrl(null, null, "https://claude.ai/code/session_99")).toBeNull();
  });
});

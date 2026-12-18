import { ProviderInstanceId, type ServerProviderCloudCapabilities } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  areCloudExecutionsEqual,
  cloudEnvironmentPlaceholder,
  cloudProviderDisplayName,
  formatCloudExecutionLabel,
  getCloudEnvironmentIdFieldMeta,
  getCloudEnvironmentPortalUrl,
  getCloudEnvironmentSetupHint,
  getCloudProviderLabel,
  matchCloudEnvironmentsToProject,
  mergeProviderCloudEnvironments,
  normalizeCloudExecution,
  providerHasSettingsField,
  readProviderCloudEnvironments,
  readProviderConfigStringField,
  redactCloudTargetDisplay,
  resolveCloudSessionUrl,
  resolvePinnedCloudDefaultTarget,
  sanitizeCloudUrl,
  supportsCloudEnvironmentCreate,
  supportsCloudEnvironmentCreateConfig,
  supportsCloudEnvironmentSync,
  supportsCloudExecution,
  supportsDefaultCloudEnvironment,
} from "./cloudEnvironments.ts";

const NATIVE_CLOUD_CAPS: ServerProviderCloudCapabilities = {
  supported: true,
  executionMode: "native_cloud",
  environmentIdKind: "environment_id",
  supportsDefaultEnvironment: true,
  supportsAccountEnvironmentSync: true,
  supportsCreateEnvironment: true,
  supportsCreateConfig: true,
  supportsRepoMatching: true,
  supportsLiveSessionUrl: true,
};

const PROJECT_CLOUD_CAPS: ServerProviderCloudCapabilities = {
  supported: true,
  executionMode: "native_cloud",
  environmentIdKind: "project_id",
  supportsDefaultEnvironment: true,
  supportsAccountEnvironmentSync: true,
  supportsCreateEnvironment: true,
  supportsRepoMatching: true,
  supportsLiveSessionUrl: true,
};

const REPO_CLOUD_CAPS: ServerProviderCloudCapabilities = {
  supported: true,
  executionMode: "native_cloud",
  environmentIdKind: "repo_slug",
  supportsDefaultEnvironment: true,
  supportsAccountEnvironmentSync: false,
  supportsCreateEnvironment: false,
  supportsRepoMatching: true,
  supportsLiveSessionUrl: false,
};

const REMOTE_SSH_CAPS: ServerProviderCloudCapabilities = {
  supported: true,
  executionMode: "remote_ssh",
  environmentIdKind: "ssh_target",
  supportsDefaultEnvironment: false,
  supportsAccountEnvironmentSync: false,
  supportsCreateEnvironment: false,
  supportsRepoMatching: false,
  supportsLiveSessionUrl: false,
};

const REMOTE_URL_CAPS: ServerProviderCloudCapabilities = {
  supported: true,
  executionMode: "remote_server",
  environmentIdKind: "remote_url",
  supportsDefaultEnvironment: true,
  supportsAccountEnvironmentSync: false,
  supportsCreateEnvironment: false,
  supportsRepoMatching: false,
  supportsLiveSessionUrl: true,
};

describe("cloudEnvironments helpers", () => {
  it("drives support flags strictly from cloudCapabilities without hardcoded driver lists", () => {
    expect(supportsCloudExecution(undefined)).toBe(false);
    expect(supportsCloudExecution(null)).toBe(false);
    expect(supportsCloudExecution({ ...NATIVE_CLOUD_CAPS, supported: false })).toBe(false);
    expect(supportsCloudExecution(NATIVE_CLOUD_CAPS)).toBe(true);
    expect(supportsCloudExecution(REMOTE_SSH_CAPS)).toBe(true);
    expect(supportsCloudExecution(REMOTE_URL_CAPS)).toBe(true);

    expect(supportsDefaultCloudEnvironment(NATIVE_CLOUD_CAPS)).toBe(true);
    expect(supportsDefaultCloudEnvironment(REMOTE_SSH_CAPS)).toBe(false);
    expect(supportsDefaultCloudEnvironment(REMOTE_URL_CAPS)).toBe(true);

    expect(supportsCloudEnvironmentSync(NATIVE_CLOUD_CAPS)).toBe(true);
    expect(supportsCloudEnvironmentSync(REMOTE_URL_CAPS)).toBe(false);

    expect(supportsCloudEnvironmentCreate(NATIVE_CLOUD_CAPS)).toBe(true);
    expect(supportsCloudEnvironmentCreate(REMOTE_SSH_CAPS)).toBe(false);

    expect(supportsCloudEnvironmentCreateConfig(NATIVE_CLOUD_CAPS)).toBe(true);
    expect(supportsCloudEnvironmentCreateConfig(PROJECT_CLOUD_CAPS)).toBe(false);

    expect(providerHasSettingsField("antigravity", "cloudBinaryPath")).toBe(true);
    expect(providerHasSettingsField("codex", "cloudBinaryPath")).toBe(false);
    expect(providerHasSettingsField("opencode", "serverUrl")).toBe(true);
  });

  it("derives display names and cloud labels from providerClients without a duplicate map", () => {
    expect(cloudProviderDisplayName("codex")).toBe("Codex");
    expect(cloudProviderDisplayName("claudeAgent")).toBe("Claude");
    expect(cloudProviderDisplayName("antigravity")).toBe("Antigravity");
    expect(cloudProviderDisplayName("opencode")).toBe("OpenCode");
    expect(cloudProviderDisplayName("pi")).toBe("Pi");
    expect(cloudProviderDisplayName("codex", "Codex Work")).toBe("Codex Work");
    expect(cloudProviderDisplayName(null)).toBe("Provider");
    expect(getCloudProviderLabel("codex", "Codex Work")).toBe("Codex Work Cloud");
    expect(getCloudProviderLabel("codex", "Codex Cloud")).toBe("Codex Cloud");
  });

  it("returns capability-driven placeholders, field labels, and setup hints", () => {
    expect(cloudEnvironmentPlaceholder(NATIVE_CLOUD_CAPS)).toBe("env_...");
    expect(cloudEnvironmentPlaceholder(PROJECT_CLOUD_CAPS)).toBe("my-project-id");
    expect(cloudEnvironmentPlaceholder(REPO_CLOUD_CAPS)).toBe("owner/repo");
    expect(cloudEnvironmentPlaceholder(REMOTE_URL_CAPS)).toBe("https://server.example.com:4096");
    expect(cloudEnvironmentPlaceholder(REMOTE_SSH_CAPS)).toBe("ssh://user@host/path/to/repo");

    expect(getCloudEnvironmentIdFieldMeta(NATIVE_CLOUD_CAPS).label).toBe("Environment ID");
    expect(getCloudEnvironmentIdFieldMeta(PROJECT_CLOUD_CAPS).label).toBe("Cloud project");
    expect(getCloudEnvironmentIdFieldMeta(REPO_CLOUD_CAPS).label).toBe("Repository");
    expect(getCloudEnvironmentIdFieldMeta(REMOTE_URL_CAPS).label).toBe("Remote URL");
    expect(getCloudEnvironmentIdFieldMeta(REMOTE_SSH_CAPS).label).toBe("SSH target");

    expect(getCloudEnvironmentSetupHint(REMOTE_SSH_CAPS)).toContain("SSH");
    expect(getCloudEnvironmentSetupHint(REMOTE_URL_CAPS)).toContain("URL");
    expect(getCloudEnvironmentSetupHint(PROJECT_CLOUD_CAPS)).toContain("project");
  });

  it("resolves portal URLs from synced environment URLs or documentationUrl with redaction", () => {
    expect(
      getCloudEnvironmentPortalUrl({
        cloudEnvironments: [{ url: "https://user:pass@claude.ai/code" }],
        documentationUrl: "https://docs.example.com",
      }),
    ).toBe("https://claude.ai/code");
    expect(
      getCloudEnvironmentPortalUrl({
        cloudEnvironments: [{ url: "javascript:alert(1)" }],
        documentationUrl: "https://docs.example.com",
      }),
    ).toBe("https://docs.example.com");
    expect(getCloudEnvironmentPortalUrl(null)).toBeNull();
  });

  it("merges synced account environments with manual overrides without duplicating", () => {
    const merged = mergeProviderCloudEnvironments(
      [
        {
          id: "env_1",
          name: "t3code",
          repo: "pingdotgg/t3code",
          networkAccess: "limited",
          isDefault: true,
          source: "account",
        },
        {
          id: "env_2",
          name: "api-server",
          repo: "acme/api-server",
          source: "account",
        },
      ],
      [
        { id: "manual-1", label: "My t3code", environmentId: "env_1" },
        { id: "manual-3", label: "legacy-worker", environmentId: "env_3" },
      ],
    );
    expect(merged).toEqual([
      {
        id: "synced:env_1",
        label: "My t3code",
        environmentId: "env_1",
        source: "account",
        repo: "pingdotgg/t3code",
        networkAccess: "limited",
        isDefault: true,
      },
      {
        id: "synced:env_2",
        label: "api-server",
        environmentId: "env_2",
        source: "account",
        repo: "acme/api-server",
      },
      {
        id: "manual-3",
        label: "legacy-worker",
        environmentId: "env_3",
        source: "manual",
      },
    ]);
  });

  it("matches cloud environments to project repo slug, git remote, and workspace basename", () => {
    const envs = [
      { id: "1", repo: "acme/api-server" },
      { id: "2", repo: "PingDotGG/T3Code" },
      { id: "3", repo: "other-org/t3code" },
      { id: "4", repo: "t3code" },
      { id: "5" },
    ];

    const byRemote = matchCloudEnvironmentsToProject(envs, {
      gitRemoteUrl: "git@github.com:pingdotgg/t3code.git",
      workspaceRoot: "/home/dev/work",
    });
    expect(byRemote.matched.map((e) => e.id)).toEqual(["2", "4"]);
    expect(byRemote.others.map((e) => e.id)).toEqual(["1", "3", "5"]);

    const byWorkspaceBasename = matchCloudEnvironmentsToProject(envs, {
      workspaceRoot: "/Users/dev/repos/API-Server/",
    });
    expect(byWorkspaceBasename.matched.map((e) => e.id)).toEqual(["1"]);
  });

  it("resolves live nativeSessionUrl first, then environment URL / remote_url, redacting credentials", () => {
    expect(
      resolveCloudSessionUrl(
        { cloudCapabilities: NATIVE_CLOUD_CAPS },
        { environmentId: "env_1" },
        "https://user:secret@claude.ai/code/session_42",
      ),
    ).toBe("https://claude.ai/code/session_42");

    expect(
      resolveCloudSessionUrl(
        {
          cloudCapabilities: NATIVE_CLOUD_CAPS,
          cloudEnvironments: [{ id: "env_1", url: "https://token@claude.ai/code/env_1" }],
        },
        { environmentId: "env_1" },
        "javascript:alert(1)",
      ),
    ).toBe("https://claude.ai/code/env_1");

    expect(
      resolveCloudSessionUrl(
        {
          cloudCapabilities: REMOTE_URL_CAPS,
          defaultServerUrl: "https://opencode:secret@remote.example.com:4096",
        },
        {},
      ),
    ).toBe("https://remote.example.com:4096");

    expect(
      resolveCloudSessionUrl(
        { cloudCapabilities: REMOTE_SSH_CAPS },
        { environmentId: "ssh://dev@box/repo" },
      ),
    ).toBeNull();
  });

  it("redacts credentials and aligns cloud execution equality to environmentId only", () => {
    expect(sanitizeCloudUrl("https://user:pass@example.com/path")).toBe("https://example.com/path");
    expect(sanitizeCloudUrl("javascript:alert(1)")).toBeNull();
    expect(redactCloudTargetDisplay("https://user:pass@example.com:4096")).toBe(
      "https://example.com:4096",
    );
    expect(redactCloudTargetDisplay("ssh://dev:secret@build.internal/repo")).toBe(
      "ssh://dev@build.internal/repo",
    );
    expect(redactCloudTargetDisplay("ssh://dev@build.internal/repo")).toBe(
      "ssh://dev@build.internal/repo",
    );

    expect(normalizeCloudExecution(null)).toBeNull();
    expect(normalizeCloudExecution({ environmentId: " env_1 ", label: " Prod " })).toEqual({
      environmentId: "env_1",
      label: "Prod",
    });
    expect(
      areCloudExecutionsEqual(
        { environmentId: "env_1", label: "Old Label" },
        { environmentId: "env_1", label: "Renamed Label" },
      ),
    ).toBe(true);
    expect(areCloudExecutionsEqual({ environmentId: "env_1" }, { environmentId: "env_2" })).toBe(
      false,
    );
    expect(areCloudExecutionsEqual({}, {})).toBe(true);
    expect(areCloudExecutionsEqual({}, null)).toBe(false);
  });

  it("reads config fields and formats execution labels cleanly", () => {
    expect(
      readProviderCloudEnvironments({
        cloudEnvironments: [
          { id: "1", label: "Prod", environmentId: "env_1" },
          { id: "2", label: "Dup", environmentId: "env_1" },
          { label: " ", environmentId: "env_empty" },
        ],
      }),
    ).toEqual([{ id: "1", label: "Prod", environmentId: "env_1" }]);
    expect(readProviderConfigStringField({ serverUrl: " https://host:4096 " }, "serverUrl")).toBe(
      "https://host:4096",
    );
    expect(
      formatCloudExecutionLabel(
        "OpenCode Cloud",
        { environmentId: "https://opencode:secret@host:4096" },
        [],
      ),
    ).toBe("OpenCode Cloud · https://host:4096");
  });

  it("resolves pinnedCloudDefault strictly via cloudCapabilities", () => {
    const codexId = ProviderInstanceId.make("codex");
    const piId = ProviderInstanceId.make("pi");
    const providers = [
      { instanceId: codexId, enabled: true, cloudCapabilities: NATIVE_CLOUD_CAPS },
      { instanceId: piId, enabled: true, cloudCapabilities: REMOTE_SSH_CAPS },
    ];
    expect(
      resolvePinnedCloudDefaultTarget({
        pinnedCloudDefault: { providerInstanceId: codexId },
        providers,
      }),
    ).toEqual({ providerInstanceId: codexId, cloudExecution: {} });
    expect(
      resolvePinnedCloudDefaultTarget({
        pinnedCloudDefault: { providerInstanceId: piId },
        providers,
      }),
    ).toBeNull();
    expect(
      resolvePinnedCloudDefaultTarget({
        pinnedCloudDefault: {
          providerInstanceId: piId,
          environmentId: "ssh://dev@box/repo",
          label: "Build box",
        },
        providers,
      }),
    ).toEqual({
      providerInstanceId: piId,
      cloudExecution: { environmentId: "ssh://dev@box/repo", label: "Build box" },
    });
  });
});

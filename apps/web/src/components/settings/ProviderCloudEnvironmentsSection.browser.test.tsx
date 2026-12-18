import { RegistryContext } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  EnvironmentId,
  ProviderInstanceId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type ServerProviderCloudCapabilities,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { environmentSession } from "../../state/session";
import { ProviderCloudEnvironmentsSection } from "./ProviderCloudEnvironmentsSection";

const ENV_ID = EnvironmentId.make("env-1");
const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const ANTIGRAVITY_INSTANCE = ProviderInstanceId.make("antigravity");

const CODEX_CAPABILITIES: ServerProviderCloudCapabilities = {
  supported: true,
  executionMode: "native_cloud",
  environmentIdKind: "environment_id",
  supportsDefaultEnvironment: true,
  supportsAccountEnvironmentSync: true,
  supportsCreateEnvironment: false,
  supportsCreateConfig: false,
  supportsRepoMatching: true,
  supportsLiveSessionUrl: true,
};

const ANTIGRAVITY_CAPABILITIES: ServerProviderCloudCapabilities = {
  supported: true,
  executionMode: "native_cloud",
  environmentIdKind: "project_id",
  supportsDefaultEnvironment: true,
  supportsAccountEnvironmentSync: true,
  supportsCreateEnvironment: true,
  supportsCreateConfig: false,
  supportsRepoMatching: true,
  supportsLiveSessionUrl: true,
};

function createSessionRegistry(
  scopes: ReadonlyArray<AuthEnvironmentScope> = [AuthProvidersManageScope],
) {
  const session: AuthSessionState = {
    authenticated: true,
    scopes,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
  };
  const sessionAtom = environmentSession.sessionStateAtom(ENV_ID);
  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(sessionAtom, AsyncResult.success(session))],
  });
  registry.mount(sessionAtom);
  return registry;
}

describe("ProviderCloudEnvironmentsSection", () => {
  it("renders built-in Default environment, adds, updates labels in place, and removes named environments", async () => {
    const registry = createSessionRegistry();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const onUpdateConfig = vi.fn();

    function Harness() {
      const [config, setConfig] = useState<Record<string, unknown>>({ enabled: true });
      return (
        <RegistryContext.Provider value={registry}>
          <ProviderCloudEnvironmentsSection
            instanceId={CODEX_INSTANCE}
            driver="codex"
            displayName="Codex"
            config={config}
            cloudCapabilities={CODEX_CAPABILITIES}
            readOnly={false}
            canWriteSettings={true}
            onUpdateConfig={(nextConfig) => {
              setConfig(nextConfig ?? {});
              onUpdateConfig(nextConfig);
            }}
          />
        </RegistryContext.Provider>
      );
    }

    await using screen = await render(<Harness />);

    await expect.element(screen.getByText("Cloud environments")).toBeVisible();
    await expect.element(screen.getByText("Default environment")).toBeVisible();
    await expect.element(screen.getByText("Built-in")).toBeVisible();

    const labelInput = screen.getByLabelText("Environment label");
    const envIdInput = screen.getByLabelText("Environment ID");
    const addButton = screen.getByRole("button", { name: "Add environment" });

    await labelInput.fill("Production");
    await envIdInput.fill("env_prod");
    await addButton.click();

    await expect.element(screen.getByText("Production")).toBeVisible();
    await expect.element(screen.getByText("env_prod")).toBeVisible();
    expect(onUpdateConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cloudEnvironments: [
          expect.objectContaining({
            label: "Production",
            environmentId: "env_prod",
          }),
        ],
      }),
    );

    // Adding with the same environmentId updates label in place instead of duplicating.
    await labelInput.fill("Prod Updated");
    await envIdInput.fill("env_prod");
    await addButton.click();

    await expect.element(screen.getByText("Prod Updated")).toBeVisible();
    const lastCall = onUpdateConfig.mock.calls.at(-1)?.[0] as
      | { cloudEnvironments?: Array<{ label: string; environmentId: string }> }
      | undefined;
    expect(lastCall?.cloudEnvironments).toHaveLength(1);
    expect(lastCall?.cloudEnvironments?.[0]).toMatchObject({
      label: "Prod Updated",
      environmentId: "env_prod",
    });

    await screen.getByRole("button", { name: "Remove cloud environment Prod Updated" }).click();
    const afterRemoveCall = onUpdateConfig.mock.calls.at(-1)?.[0] as
      | { cloudEnvironments?: Array<{ label: string; environmentId: string }> }
      | undefined;
    expect(afterRemoveCall?.cloudEnvironments).toEqual([]);
  });

  it("renders synced account environments and invokes Sync and New environment actions", async () => {
    const registry = createSessionRegistry();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const listCloudEnvironments = vi.fn().mockResolvedValue({
      _tag: "Success" as const,
      value: {
        environments: [
          {
            id: "env_repo_2",
            name: "api-server",
            repo: "acme/api-server",
            source: "account",
          },
        ],
        canCreateInApp: false,
      },
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProviderCloudEnvironmentsSection
          environmentId={ENV_ID}
          instanceId={CODEX_INSTANCE}
          driver="codex"
          displayName="Codex"
          config={{ enabled: true }}
          cloudCapabilities={CODEX_CAPABILITIES}
          syncedEnvironments={[
            {
              id: "env_repo_1",
              name: "t3code",
              repo: "pingdotgg/t3code",
              isDefault: true,
              source: "account",
            },
          ]}
          readOnly={false}
          canWriteSettings={true}
          onUpdateConfig={vi.fn()}
          listCloudEnvironments={listCloudEnvironments}
        />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("t3code")).toBeVisible();
    await expect.element(screen.getByText("pingdotgg/t3code")).toBeVisible();
    await expect.element(screen.getByText("Synced")).toBeVisible();

    await screen.getByRole("button", { name: "Sync" }).click();
    expect(listCloudEnvironments).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { instanceId: CODEX_INSTANCE, refresh: true },
    });
    await expect.element(screen.getByText("api-server")).toBeVisible();
    await expect.element(screen.getByText("Synced 1 cloud environment.")).toBeVisible();

    await screen.getByRole("button", { name: "New environment" }).click();
    await expect.element(page.getByText("New Codex Cloud environment")).toBeVisible();
  });

  it("hides Sync and New environment header actions when permissionAtom denies management and settings are read-only", async () => {
    const registry = createSessionRegistry([]);
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProviderCloudEnvironmentsSection
          environmentId={ENV_ID}
          instanceId={CODEX_INSTANCE}
          driver="codex"
          displayName="Codex"
          config={{ enabled: true }}
          cloudCapabilities={CODEX_CAPABILITIES}
          readOnly={false}
          canWriteSettings={false}
          onUpdateConfig={vi.fn()}
        />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("button", { name: "Sync" })).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "New environment" }))
      .not.toBeInTheDocument();
  });

  it("shows project field and commits optional cloud binary path on Enter when driver schema supports cloudBinaryPath", async () => {
    const registry = createSessionRegistry();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const onUpdateConfig = vi.fn();

    function Harness() {
      const [config, setConfig] = useState<Record<string, unknown>>({ enabled: true });
      return (
        <RegistryContext.Provider value={registry}>
          <ProviderCloudEnvironmentsSection
            instanceId={ANTIGRAVITY_INSTANCE}
            driver="antigravity"
            displayName="Antigravity"
            config={config}
            cloudCapabilities={ANTIGRAVITY_CAPABILITIES}
            readOnly={false}
            canWriteSettings={true}
            onUpdateConfig={(nextConfig) => {
              setConfig(nextConfig ?? {});
              onUpdateConfig(nextConfig);
            }}
          />
        </RegistryContext.Provider>
      );
    }

    await using screen = await render(<Harness />);

    await expect.element(screen.getByLabelText("Cloud project")).toBeVisible();
    const binaryInput = screen.container.querySelector<HTMLInputElement>(
      `#provider-instance-${ANTIGRAVITY_INSTANCE}-cloud-binary-path`,
    );
    expect(binaryInput).not.toBeNull();
    binaryInput!.focus();
    await userEvent.type(binaryInput!, "/usr/local/bin/agy-cloud{Enter}");

    expect(onUpdateConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cloudBinaryPath: "/usr/local/bin/agy-cloud",
      }),
    );
  });

  it("hides Sync and Default environment for SSH/remote providers, adapts field labels, and redacts credentials", async () => {
    const registry = createSessionRegistry();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const piInstance = ProviderInstanceId.make("pi");
    const openCodeInstance = ProviderInstanceId.make("opencode");

    await using piScreen = await render(
      <RegistryContext.Provider value={registry}>
        <ProviderCloudEnvironmentsSection
          environmentId={ENV_ID}
          instanceId={piInstance}
          driver="pi"
          displayName="Pi"
          config={{ enabled: true }}
          cloudCapabilities={{
            supported: true,
            executionMode: "remote_ssh",
            environmentIdKind: "ssh_target",
            supportsDefaultEnvironment: false,
            supportsAccountEnvironmentSync: false,
            supportsCreateEnvironment: false,
            supportsRepoMatching: false,
            supportsLiveSessionUrl: false,
          }}
          readOnly={false}
          canWriteSettings={true}
          onUpdateConfig={vi.fn()}
        />
      </RegistryContext.Provider>,
    );

    await expect.element(piScreen.getByText("Default environment")).not.toBeInTheDocument();
    await expect.element(piScreen.getByRole("button", { name: "Sync" })).not.toBeInTheDocument();
    await expect.element(piScreen.getByLabelText("SSH target")).toBeVisible();
    await expect
      .element(
        piScreen.getByText(
          "Save a remote SSH host (ssh://user@host/path or user@host:/path) where this CLI is installed.",
        ),
      )
      .toBeVisible();

    await using ocScreen = await render(
      <RegistryContext.Provider value={registry}>
        <ProviderCloudEnvironmentsSection
          environmentId={ENV_ID}
          instanceId={openCodeInstance}
          driver="opencode"
          displayName="OpenCode"
          config={{
            enabled: true,
            cloudEnvironments: [
              {
                id: "oc-1",
                label: "Prod OpenCode",
                environmentId: "https://opencode:supersecret@remote.example.com:4096",
              },
            ],
          }}
          cloudCapabilities={{
            supported: true,
            executionMode: "remote_server",
            environmentIdKind: "remote_url",
            supportsDefaultEnvironment: false,
            supportsAccountEnvironmentSync: false,
            supportsCreateEnvironment: false,
            supportsRepoMatching: false,
            supportsLiveSessionUrl: true,
          }}
          readOnly={false}
          canWriteSettings={true}
          onUpdateConfig={vi.fn()}
        />
      </RegistryContext.Provider>,
    );

    await expect.element(ocScreen.getByLabelText("Remote URL")).toBeVisible();
    await expect.element(ocScreen.getByText("https://remote.example.com:4096")).toBeVisible();
    await expect.element(ocScreen.getByText(/supersecret/)).not.toBeInTheDocument();
  });
});

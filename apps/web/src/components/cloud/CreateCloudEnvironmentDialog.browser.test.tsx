import "~/index.css";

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
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { environmentSession } from "../../state/session";
import { CreateCloudEnvironmentDialog } from "./CreateCloudEnvironmentDialog";

const ENV_ID = EnvironmentId.make("env-1");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");
const CODEX_INSTANCE = ProviderInstanceId.make("codex");

const CLAUDE_CAPABILITIES: ServerProviderCloudCapabilities = {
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

describe("CreateCloudEnvironmentDialog", () => {
  it("creates a configurable native cloud environment via RPC and selects it", async () => {
    const registry = createSessionRegistry();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const createCloudEnvironment = vi.fn().mockResolvedValue({
      _tag: "Success" as const,
      value: {
        environment: {
          id: "env_claude_new",
          name: "t3code-cloud",
          networkAccess: "full",
          source: "account",
        },
      },
    });
    const listCloudEnvironments = vi.fn();
    const onCreatedOrLinked = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <CreateCloudEnvironmentDialog
          open={true}
          onOpenChange={onOpenChange}
          environmentId={ENV_ID}
          instanceId={CLAUDE_INSTANCE}
          driver="claudeAgent"
          providerLabel="Claude Cloud"
          cloudCapabilities={CLAUDE_CAPABILITIES}
          onCreatedOrLinked={onCreatedOrLinked}
          createCloudEnvironment={createCloudEnvironment}
          listCloudEnvironments={listCloudEnvironments}
        />
      </RegistryContext.Provider>,
      { router: false }, // Standalone modal renders without route navigation.
    );

    await page.getByLabelText("Environment name").fill("t3code-cloud");
    await page.getByRole("button", { name: "Full" }).click();
    await page.getByLabelText("Setup script (optional)").fill("pnpm install");
    await page.getByRole("button", { name: "Create environment" }).click();

    expect(createCloudEnvironment).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        instanceId: CLAUDE_INSTANCE,
        name: "t3code-cloud",
        networkAccess: "full",
        setupScript: "pnpm install",
      },
    });
    expect(onCreatedOrLinked).toHaveBeenCalledWith({
      environmentId: "env_claude_new",
      label: "t3code-cloud",
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("supports syncing and linking an environment ID for portal-created native cloud providers", async () => {
    const registry = createSessionRegistry();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const createCloudEnvironment = vi.fn();
    const listCloudEnvironments = vi.fn().mockResolvedValue({
      _tag: "Success" as const,
      value: {
        environments: [
          { id: "asenvcfg_1", name: "t3code", source: "account" },
          { id: "asenvcfg_2", name: "api-server", source: "account" },
        ],
        canCreateInApp: false,
      },
    });
    const onLinkManual = vi.fn().mockResolvedValue(true);
    const onCreatedOrLinked = vi.fn();
    const onSynced = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <CreateCloudEnvironmentDialog
          open={true}
          onOpenChange={onOpenChange}
          environmentId={ENV_ID}
          instanceId={CODEX_INSTANCE}
          driver="codex"
          providerLabel="Codex Cloud"
          cloudCapabilities={CODEX_CAPABILITIES}
          portalUrl="https://chatgpt.com/codex/settings/environments"
          onCreatedOrLinked={onCreatedOrLinked}
          onLinkManual={onLinkManual}
          onSynced={onSynced}
          createCloudEnvironment={createCloudEnvironment}
          listCloudEnvironments={listCloudEnvironments}
        />
      </RegistryContext.Provider>,
      { router: false }, // Standalone modal renders without route navigation.
    );

    await expect.element(page.getByText("Portal creation required")).toBeVisible();
    await page.getByRole("button", { name: "Sync from account" }).click();
    expect(listCloudEnvironments).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { instanceId: CODEX_INSTANCE, refresh: true },
    });
    expect(onSynced).toHaveBeenCalledTimes(1);
    await expect.element(page.getByText("Synced 2 cloud environments.")).toBeVisible();

    await page.getByLabelText("Environment label").fill("billing-service");
    await page.getByLabelText("Environment ID").fill("asenvcfg_billing");
    await page.getByRole("button", { name: "Link environment" }).click();

    expect(onLinkManual).toHaveBeenCalledWith({
      label: "billing-service",
      environmentId: "asenvcfg_billing",
    });
    expect(onCreatedOrLinked).toHaveBeenCalledWith({
      environmentId: "asenvcfg_billing",
      label: "billing-service",
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("hides account creation and sync controls when permissionAtom denies provider management", async () => {
    const registry = createSessionRegistry([]);
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const onLinkManual = vi.fn().mockResolvedValue(true);

    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <CreateCloudEnvironmentDialog
          open={true}
          onOpenChange={vi.fn()}
          environmentId={ENV_ID}
          instanceId={CLAUDE_INSTANCE}
          driver="claudeAgent"
          providerLabel="Claude Cloud"
          cloudCapabilities={CLAUDE_CAPABILITIES}
          onLinkManual={onLinkManual}
          createCloudEnvironment={vi.fn()}
          listCloudEnvironments={vi.fn()}
        />
      </RegistryContext.Provider>,
      { router: false }, // Standalone modal renders without route navigation.
    );

    await expect
      .element(page.getByRole("button", { name: "Sync from account" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Create environment" }))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("Portal creation required")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Link environment" })).toBeVisible();
  });

  it("hides account creation and sync controls for SSH target providers and saves an SSH host", async () => {
    const registry = createSessionRegistry();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const onLinkManual = vi.fn().mockResolvedValue(true);
    const onCreatedOrLinked = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <CreateCloudEnvironmentDialog
          open={true}
          onOpenChange={onOpenChange}
          environmentId={ENV_ID}
          instanceId={ProviderInstanceId.make("pi")}
          driver="pi"
          providerLabel="Pi Cloud"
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
          onCreatedOrLinked={onCreatedOrLinked}
          onLinkManual={onLinkManual}
          createCloudEnvironment={vi.fn()}
          listCloudEnvironments={vi.fn()}
        />
      </RegistryContext.Provider>,
      { router: false }, // Standalone modal renders without route navigation.
    );

    await expect.element(page.getByText("Add Pi Cloud SSH host")).toBeVisible();
    await expect.element(page.getByText("Portal creation required")).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Sync from account" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Create environment" }))
      .not.toBeInTheDocument();

    await page.getByLabelText("Environment label").fill("Build box");
    await page.getByLabelText("SSH target").fill("ssh://dev@build.internal/srv/repo");
    await page.getByRole("button", { name: "Save SSH host" }).click();

    expect(onLinkManual).toHaveBeenCalledWith({
      label: "Build box",
      environmentId: "ssh://dev@build.internal/srv/repo",
    });
    expect(onCreatedOrLinked).toHaveBeenCalledWith({
      environmentId: "ssh://dev@build.internal/srv/repo",
      label: "Build box",
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("adapts labels and submit button for remote_url providers", async () => {
    const registry = createSessionRegistry();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const onLinkManual = vi.fn().mockResolvedValue(true);

    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <CreateCloudEnvironmentDialog
          open={true}
          onOpenChange={vi.fn()}
          environmentId={ENV_ID}
          instanceId={ProviderInstanceId.make("opencode")}
          driver="opencode"
          providerLabel="OpenCode Cloud"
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
          onLinkManual={onLinkManual}
          createCloudEnvironment={vi.fn()}
          listCloudEnvironments={vi.fn()}
        />
      </RegistryContext.Provider>,
      { router: false }, // Standalone modal renders without route navigation.
    );

    await expect.element(page.getByText("Add OpenCode Cloud remote server")).toBeVisible();
    await page.getByLabelText("Environment label").fill("Staging");
    await page.getByLabelText("Remote URL").fill("https://opencode.example.com:4096");
    await page.getByRole("button", { name: "Save remote server" }).click();

    expect(onLinkManual).toHaveBeenCalledWith({
      label: "Staging",
      environmentId: "https://opencode.example.com:4096",
    });
  });
});

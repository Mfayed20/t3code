import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ServerProviderCloudCapabilities,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  setPinnedSpy: vi.fn<(input: { environmentId: EnvironmentId; pinned: boolean }) => void>(),
}));

vi.mock(import("~/state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    primaryServerKeybindingsAtom: Atom.make([
      {
        command: "thread.pin",
        shortcut: {
          key: "p",
          metaKey: false,
          ctrlKey: false,
          shiftKey: true,
          altKey: true,
          modKey: false,
        },
      },
    ]),
  } as never;
});

vi.mock(
  import("~/connection/catalog"),
  () =>
    ({
      environmentCatalog: { setPinned: {} },
    }) as never,
);

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => async (input: { environmentId: EnvironmentId; pinned: boolean }) => {
    mocks.setPinnedSpy(input);
    return { _tag: "Success" as const };
  }) as never,
}));

import "~/index.css";
import { render } from "../../test/render";
import { useComposerDraftStore } from "../composerDraftStore";
import type { EnvironmentOption } from "./BranchToolbar.logic";
import { BranchToolbarEnvironmentSelector } from "./BranchToolbarEnvironmentSelector";

const PRIMARY = EnvironmentId.make("env-primary");
const STUDIO = EnvironmentId.make("env-studio");
const VPS = EnvironmentId.make("env-vps");

const NATIVE_CLOUD_CAPABILITIES: ServerProviderCloudCapabilities = {
  supported: true,
  executionMode: "native_cloud",
  environmentIdKind: "environment_id",
  supportsDefaultEnvironment: true,
  supportsCancel: true,
  supportsLiveSessionUrl: true,
  requiresExplicitEnvironment: false,
};

function setup() {
  mocks.setPinnedSpy.mockReset();
  useComposerDraftStore.getState().clearPinnedCloudDefault();
}

function SelectorHarness({
  onEnvironmentChange,
}: {
  onEnvironmentChange: (environmentId: EnvironmentId) => void;
}) {
  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set([VPS]));
  mocks.setPinnedSpy.mockImplementation(({ environmentId, pinned }) => {
    setPinnedIds((current) => {
      const next = new Set(current);
      if (pinned) next.add(environmentId);
      else next.delete(environmentId);
      return next;
    });
  });
  const base: readonly EnvironmentOption[] = [
    {
      environmentId: PRIMARY,
      projectId: ProjectId.make("project-primary"),
      label: "This machine",
      machine: "laptop",
      isPrimary: true,
    },
    {
      environmentId: STUDIO,
      projectId: ProjectId.make("project-studio"),
      label: "Studio",
      machine: "desktop",
      isPrimary: false,
    },
    {
      environmentId: VPS,
      projectId: ProjectId.make("project-vps"),
      label: "VPS",
      machine: "server",
      isPrimary: false,
    },
  ];
  const availableEnvironments = base
    .map((env) => ({ ...env, pinned: pinnedIds.has(env.environmentId) }))
    .toSorted((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      if (left.environmentId === PRIMARY) return -1;
      if (right.environmentId === PRIMARY) return 1;
      return left.label.localeCompare(right.label);
    });

  return (
    <BranchToolbarEnvironmentSelector
      envLocked={false}
      environmentId={PRIMARY}
      availableEnvironments={availableEnvironments}
      onEnvironmentChange={onEnvironmentChange}
    />
  );
}

it("pins from an open selector without selecting or jumping rows, then reorders on reopen", async () => {
  setup();
  const onEnvironmentChange = vi.fn();

  await using screen = await render(
    <SelectorHarness onEnvironmentChange={onEnvironmentChange} />,
    // Router is not used by the standalone selector control.
    { router: false },
  );

  const trigger = screen.getByRole("combobox", { name: "Run on" });
  await trigger.click();

  const optionLabels = () =>
    page
      .getByRole("option")
      .elements()
      .map((element) => element.textContent?.trim());

  await expect.poll(optionLabels).toEqual(["VPS", "This machine", "Studio"]);
  expect(document.querySelectorAll('[data-slot="select-separator"]')).toHaveLength(1);

  const pinStudio = document.querySelector<HTMLButtonElement>('button[title^="Pin Studio"]');
  expect(pinStudio).not.toBeNull();
  await userEvent.click(pinStudio!);

  // Pinning must not select the row, close the popup, or jump rows while the menu stays open.
  expect(onEnvironmentChange).not.toHaveBeenCalled();
  expect(optionLabels()).toEqual(["VPS", "This machine", "Studio"]);

  await userEvent.keyboard("{Escape}");
  await trigger.click();

  await expect.poll(optionLabels).toEqual(["Studio", "VPS", "This machine"]);
  expect(document.querySelectorAll('[data-slot="select-separator"]')).toHaveLength(1);

  // Keyboard users can toggle pin on the highlighted row using the thread.pin shortcut.
  // Base UI focuses the highlighted row a moment after opening; keys sent before that only move focus.
  await expect.element(page.getByRole("option", { name: "This machine" })).toHaveFocus();
  await expect
    .element(page.getByRole("option", { name: "This machine" }))
    .toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{ArrowUp}");
  await expect
    .element(page.getByRole("option", { name: "VPS" }))
    .toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{Alt>}{Shift>}p{/Shift}{/Alt}");
  expect(mocks.setPinnedSpy).toHaveBeenLastCalledWith({ environmentId: VPS, pinned: false });
  expect(onEnvironmentChange).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  await trigger.click();
  await expect.poll(optionLabels).toEqual(["Studio", "This machine", "VPS"]);
});

it("allows switching between primary machine and Cloud environments and opens Manage", async () => {
  setup();
  type SelectorProps = Parameters<typeof BranchToolbarEnvironmentSelector>[0];
  type CloudTarget = NonNullable<SelectorProps["cloudRunTarget"]>;
  type CloudExecution = SelectorProps["cloudExecution"];

  const primaryEnvId = EnvironmentId.make("env-local");
  const projectId = ProjectId.make("project-cloud-selector");
  const onEnvironmentChange = vi.fn();
  const onCloudExecutionChange = vi.fn();
  const onManageCloudEnvironments = vi.fn();

  const availableEnvironments: readonly EnvironmentOption[] = [
    {
      environmentId: primaryEnvId,
      projectId,
      label: "This machine",
      machine: "laptop",
      isPrimary: true,
    },
  ];

  const cloudRunTarget: CloudTarget = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: "codex",
    providerLabel: "Codex Cloud",
    cloudCapabilities: NATIVE_CLOUD_CAPABILITIES,
    environments: [
      {
        id: "manual-1",
        label: "t3code repo",
        environmentId: "env_t3code",
        source: "manual",
        repo: "pingdotgg/t3code",
        isDefault: true,
      },
    ],
  };

  function Harness() {
    const [cloudExecution, setCloudExecution] = useState<CloudExecution>(null);
    return (
      <BranchToolbarEnvironmentSelector
        envLocked={false}
        environmentId={primaryEnvId}
        availableEnvironments={availableEnvironments}
        onEnvironmentChange={(nextEnvironmentId) => {
          setCloudExecution(null);
          onEnvironmentChange(nextEnvironmentId);
        }}
        cloudRunTarget={cloudRunTarget}
        cloudExecution={cloudExecution}
        onCloudExecutionChange={(next) => {
          setCloudExecution(next);
          onCloudExecutionChange(next);
        }}
        onManageCloudEnvironments={onManageCloudEnvironments}
      />
    );
  }

  await using screen = await render(<Harness />, { router: false });
  const selectTrigger = screen.getByRole("combobox", { name: "Run on" });

  await selectTrigger.click();
  await expect.element(page.getByText("Codex Cloud")).toBeVisible();
  await expect.element(page.getByRole("option", { name: /Default environment/i })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /t3code repo/i })).toBeVisible();
  await expect.element(page.getByText("pingdotgg/t3code")).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: /Manage cloud environments/i }))
    .toBeVisible();

  await page.getByRole("option", { name: /t3code repo/i }).click();
  expect(onCloudExecutionChange).toHaveBeenLastCalledWith({
    environmentId: "env_t3code",
    label: "t3code repo",
  });
  await expect.element(selectTrigger).toHaveTextContent("Codex Cloud · t3code repo");

  await selectTrigger.click();
  await page.getByRole("option", { name: /Default environment/i }).click();
  expect(onCloudExecutionChange).toHaveBeenLastCalledWith({});
  await expect.element(selectTrigger).toHaveTextContent("Codex Cloud");

  await selectTrigger.click();
  await page.getByRole("option", { name: /This machine/i }).click();
  expect(onEnvironmentChange).toHaveBeenCalledWith(primaryEnvId);
  await expect.element(selectTrigger).toHaveTextContent("This machine");

  await selectTrigger.click();
  await page.getByRole("option", { name: /Manage cloud environments/i }).click();
  expect(onManageCloudEnvironments).toHaveBeenCalledTimes(1);
});

it("keeps Run on interactive for locked server threads with Cloud targets, additional providers, and Move to another machine", async () => {
  setup();
  type SelectorProps = Parameters<typeof BranchToolbarEnvironmentSelector>[0];
  type CloudTarget = NonNullable<SelectorProps["cloudRunTarget"]>;
  type CloudExecution = SelectorProps["cloudExecution"];

  const primaryEnvId = EnvironmentId.make("env-local");
  const studioEnvId = EnvironmentId.make("env-studio");
  const projectId = ProjectId.make("project-server-thread");
  const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
  const onCloudExecutionChange = vi.fn();
  const onSelectCloudProviderTarget = vi.fn();
  const onContinueElsewhere = vi.fn();

  const availableEnvironments: readonly EnvironmentOption[] = [
    {
      environmentId: primaryEnvId,
      projectId,
      label: "This machine",
      machine: "laptop",
      isPrimary: true,
    },
    {
      environmentId: studioEnvId,
      projectId,
      label: "Studio",
      machine: "desktop",
      isPrimary: false,
    },
  ];

  const cloudRunTarget: CloudTarget = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: "codex",
    providerLabel: "Codex Cloud",
    cloudCapabilities: NATIVE_CLOUD_CAPABILITIES,
    environments: [
      {
        id: "manual-1",
        label: "t3code repo",
        environmentId: "env_t3code",
        source: "manual",
      },
    ],
  };

  const additionalCloudRunTargets: ReadonlyArray<CloudTarget> = [
    {
      instanceId: claudeInstanceId,
      driver: "claudeAgent",
      providerLabel: "Claude Cloud",
      cloudCapabilities: NATIVE_CLOUD_CAPABILITIES,
      environments: [
        {
          id: "manual-claude",
          label: "Claude Prod",
          environmentId: "env_claude_prod",
          source: "manual",
        },
      ],
    },
  ];

  function ServerThreadHarness() {
    const [cloudExecution, setCloudExecution] = useState<CloudExecution>(null);
    return (
      <BranchToolbarEnvironmentSelector
        envLocked={true}
        environmentId={primaryEnvId}
        availableEnvironments={availableEnvironments}
        onAddToMachine={vi.fn()}
        cloudRunTarget={cloudRunTarget}
        additionalCloudRunTargets={additionalCloudRunTargets}
        cloudExecution={cloudExecution}
        onCloudExecutionChange={(next) => {
          setCloudExecution(next);
          onCloudExecutionChange(next);
        }}
        onSelectCloudProviderTarget={onSelectCloudProviderTarget}
        onContinueElsewhere={onContinueElsewhere}
      />
    );
  }

  await using screen = await render(<ServerThreadHarness />, { router: false });
  const selectTrigger = screen.getByRole("combobox", { name: "Run on" });
  await expect.element(selectTrigger).toBeEnabled();

  await selectTrigger.click();
  await expect
    .element(page.getByRole("option", { name: /Studio/i }))
    .toHaveAttribute("aria-disabled", "true");
  await expect
    .element(page.getByRole("option", { name: /Add to another machine/i }))
    .not.toBeInTheDocument();

  await page.getByRole("option", { name: /Move to another machine/i }).click();
  expect(onContinueElsewhere).toHaveBeenCalledTimes(1);

  await selectTrigger.click();
  await page.getByRole("option", { name: /Claude Prod/i }).click();
  expect(onSelectCloudProviderTarget).toHaveBeenCalledWith({
    providerInstanceId: claudeInstanceId,
    cloudExecution: { environmentId: "env_claude_prod", label: "Claude Prod" },
  });

  await selectTrigger.click();
  await page.getByRole("option", { name: /t3code repo/i }).click();
  expect(onCloudExecutionChange).toHaveBeenLastCalledWith({
    environmentId: "env_t3code",
    label: "t3code repo",
  });
  await expect.element(selectTrigger).toHaveTextContent("Codex Cloud · t3code repo");

  await selectTrigger.click();
  await page.getByRole("option", { name: /This machine/i }).click();
  expect(onCloudExecutionChange).toHaveBeenLastCalledWith(null);
  await expect.element(selectTrigger).toHaveTextContent("This machine");
});

it("sorts repo-matched Cloud environments first with a Matched badge and toggles pinnedCloudDefault without selecting", async () => {
  setup();
  type SelectorProps = Parameters<typeof BranchToolbarEnvironmentSelector>[0];
  type CloudTarget = NonNullable<SelectorProps["cloudRunTarget"]>;

  const primaryEnvId = EnvironmentId.make("env-local");
  const projectId = ProjectId.make("project-repo-match");
  const onCloudExecutionChange = vi.fn();
  const codexInstanceId = ProviderInstanceId.make("codex");

  const availableEnvironments: readonly EnvironmentOption[] = [
    {
      environmentId: primaryEnvId,
      projectId,
      label: "This machine",
      machine: "laptop",
      isPrimary: true,
    },
  ];

  const cloudRunTarget: CloudTarget = {
    instanceId: codexInstanceId,
    driver: "codex",
    providerLabel: "Codex Cloud",
    cloudCapabilities: NATIVE_CLOUD_CAPABILITIES,
    projectContext: {
      repoSlug: "pingdotgg/t3code",
      workspaceRoot: "/work/t3code",
    },
    environments: [
      {
        id: "manual-other",
        label: "API Worker",
        environmentId: "env_other",
        source: "manual",
        repo: "acme/api-worker",
      },
      {
        id: "manual-match",
        label: "T3 Code Repo",
        environmentId: "env_match",
        source: "manual",
        repo: "PingDotGG/T3Code",
      },
    ],
  };

  await using screen = await render(
    <BranchToolbarEnvironmentSelector
      envLocked={false}
      environmentId={primaryEnvId}
      availableEnvironments={availableEnvironments}
      cloudRunTarget={cloudRunTarget}
      cloudExecution={null}
      onCloudExecutionChange={onCloudExecutionChange}
    />,
    { router: false },
  );

  await screen.getByRole("combobox", { name: "Run on" }).click();

  const cloudOptionTexts = () =>
    page
      .getByRole("option")
      .elements()
      .map((element) => element.textContent?.trim() ?? "");

  await expect
    .poll(cloudOptionTexts)
    .toEqual([
      "This machine",
      "Default environment",
      expect.stringMatching(/^T3 Code RepoMatchedPingDotGG\/T3Code$/),
      expect.stringMatching(/^API Workeracme\/api-worker$/),
    ]);
  await expect.element(page.getByText("Matched")).toBeVisible();

  const pinButton = page.getByRole("button", {
    name: "Pin T3 Code Repo as default for new threads",
  });
  await pinButton.click();

  expect(onCloudExecutionChange).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().pinnedCloudDefault).toEqual({
    providerInstanceId: codexInstanceId,
    environmentId: "env_match",
    label: "T3 Code Repo",
  });

  const unpinButton = page.getByRole("button", {
    name: "Unpin T3 Code Repo as default for new threads",
  });
  await expect.element(unpinButton).toHaveAttribute("aria-pressed", "true");
  await unpinButton.click();

  expect(useComposerDraftStore.getState().pinnedCloudDefault).toBeNull();
});

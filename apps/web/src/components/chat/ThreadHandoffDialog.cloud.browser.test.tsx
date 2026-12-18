import "~/index.css";

import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ThreadHandoffDialog, type ThreadHandoffStartRunner } from "./ThreadHandoffDialog";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_PEER = EnvironmentId.make("env-peer-box");
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

describe("ThreadHandoffDialog Cloud and Local destinations", () => {
  it("groups Machines and Cloud environments, defaults commit_push on dirty trees, and lets users toggle move without pushing", async () => {
    const options: ReadonlyArray<ThreadHandoffOption> = [
      {
        environmentId: ENV_PEER,
        targetKey: `peer:${ENV_PEER}`,
        label: "Workstation",
        projectId: PROJECT_ID,
        reason: null,
      },
      {
        environmentId: ENV_LOCAL,
        targetKey: "cloud:claudeAgent:env_claude_repo",
        label: "Claude Cloud · t3code-cloud",
        projectId: PROJECT_ID,
        reason: null,
        cloudTarget: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: "claudeAgent",
          cloudExecution: {
            environmentId: "env_claude_repo",
            label: "t3code-cloud",
          },
          repo: "pingdotgg/t3code",
          source: "account",
        },
      },
    ];
    const startSpy = vi.fn<ThreadHandoffStartRunner>(async () =>
      AsyncResult.success({
        state: "departed",
        handoffId: "handoff-1",
        environmentId: ENV_LOCAL,
        label: "Claude Cloud · t3code-cloud",
        threadId: ThreadId.make("thread-imported"),
        skippedLocalGitSync: true,
        sourceCwd: "/repo/t3code",
        sourceBranch: "feat/cloud-sessions",
      }),
    );
    const onClose = vi.fn();

    await using _screen = await render(
      <ThreadHandoffDialog
        threadRef={{ environmentId: ENV_LOCAL, threadId: THREAD_ID }}
        onClose={onClose}
        targetsOverride={{
          data: {
            options,
            localGitState: {
              isRepo: true,
              branch: "feat/cloud-sessions",
              hasUncommittedChanges: true,
              aheadCount: 1,
              hasUpstream: true,
            },
          },
          error: null,
        }}
        startOverride={startSpy}
      />,
    );

    await expect.element(page.getByText("Machines")).toBeVisible();
    await expect.element(page.getByText("Cloud environments")).toBeVisible();
    await expect.element(page.getByText("pingdotgg/t3code")).toBeVisible();

    await page.getByText("Claude Cloud · t3code-cloud").click();
    await expect.element(page.getByText("Commit & push before moving")).toBeVisible();
    await expect.element(page.getByText("Move without pushing")).toBeVisible();

    await page.getByText("Move without pushing").click();
    await page.getByRole("button", { name: /Move to Claude Cloud/i }).click();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith({
      environmentId: ENV_LOCAL,
      input: {
        threadId: THREAD_ID,
        environmentId: ENV_LOCAL,
        cloudTarget: options[1]!.cloudTarget,
        gitSyncMode: "none",
      },
    });
  });

  it("moves a Cloud thread back to Local and pulls its remote branch into a local worktree by default", async () => {
    const localOption: ThreadHandoffOption = {
      environmentId: ENV_LOCAL,
      targetKey: `local:${ENV_LOCAL}`,
      label: "Laptop (Local)",
      projectId: PROJECT_ID,
      reason: null,
      cloudTarget: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        cloudExecution: null,
      },
    };
    const cloudBranch = "feat/cloud-branch";
    const startSpy = vi.fn<ThreadHandoffStartRunner>(async () =>
      AsyncResult.success({
        state: "departed",
        handoffId: "handoff-2",
        environmentId: ENV_LOCAL,
        label: "Laptop (Local)",
        threadId: ThreadId.make("thread-back-local"),
      }),
    );
    const onClose = vi.fn();

    await using _screen = await render(
      <ThreadHandoffDialog
        threadRef={{ environmentId: ENV_LOCAL, threadId: THREAD_ID }}
        onClose={onClose}
        targetsOverride={{
          data: { options: [localOption], cloudBranch },
          error: null,
        }}
        startOverride={startSpy}
      />,
    );

    await expect.element(page.getByText("Laptop (Local)")).toBeVisible();
    await expect.element(page.getByText("Commit & push before moving")).not.toBeInTheDocument();
    await expect.element(page.getByText("Pull remote branch into a local worktree")).toBeVisible();
    await expect.element(page.getByText("feat/cloud-branch")).toBeVisible();

    await page.getByRole("button", { name: /Move to Laptop \(Local\)/i }).click();
    expect(startSpy).toHaveBeenCalledWith({
      environmentId: ENV_LOCAL,
      input: {
        threadId: THREAD_ID,
        environmentId: ENV_LOCAL,
        cloudTarget: localOption.cloudTarget,
        pullCloudBranch: true,
        cloudBranch,
      },
    });
  });

  it("defaults to push commits when working tree is clean and branch is ahead", async () => {
    const cloudOption: ThreadHandoffOption = {
      environmentId: ENV_LOCAL,
      targetKey: "cloud:codex:default",
      label: "Codex Cloud (Default)",
      projectId: PROJECT_ID,
      reason: null,
      cloudTarget: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        cloudExecution: {},
      },
    };
    const startSpy = vi.fn<ThreadHandoffStartRunner>(async () =>
      AsyncResult.success({
        state: "departed",
        handoffId: "handoff-3",
        environmentId: ENV_LOCAL,
        label: "Codex Cloud (Default)",
        threadId: ThreadId.make("thread-codex"),
      }),
    );

    await using _screen = await render(
      <ThreadHandoffDialog
        threadRef={{ environmentId: ENV_LOCAL, threadId: THREAD_ID }}
        onClose={vi.fn()}
        targetsOverride={{
          data: {
            options: [cloudOption],
            localGitState: {
              isRepo: true,
              branch: "main",
              hasUncommittedChanges: false,
              aheadCount: 2,
              hasUpstream: true,
            },
          },
          error: null,
        }}
        startOverride={startSpy}
      />,
    );

    await expect.element(page.getByText("Push commits before moving")).toBeVisible();
    await page.getByRole("button", { name: /Move to Codex Cloud/i }).click();

    expect(startSpy).toHaveBeenCalledWith({
      environmentId: ENV_LOCAL,
      input: {
        threadId: THREAD_ID,
        environmentId: ENV_LOCAL,
        cloudTarget: cloudOption.cloudTarget,
        gitSyncMode: "push",
      },
    });
  });
});

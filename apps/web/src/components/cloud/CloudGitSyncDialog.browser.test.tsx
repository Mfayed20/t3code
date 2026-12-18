import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { CloudGitSyncDialog } from "./CloudGitSyncDialog";

const ENV_ID = EnvironmentId.make("env-local");

describe("CloudGitSyncDialog", () => {
  it("commits and pushes uncommitted local work before sending when confirmed", async () => {
    const runGitStackedAction = vi.fn().mockResolvedValue({ _tag: "Success" as const });
    const onPushAndSend = vi.fn();
    const onSendWithoutPush = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <CloudGitSyncDialog
        open={true}
        onOpenChange={onOpenChange}
        environmentId={ENV_ID}
        cwd="/repo/t3code"
        branch="feat/cloud-sessions"
        hasUncommittedChanges={true}
        aheadCount={1}
        hasUpstream={true}
        targetLabel="Claude Cloud · Default"
        onPushAndSend={onPushAndSend}
        onSendWithoutPush={onSendWithoutPush}
        runGitStackedAction={runGitStackedAction}
      />,
      { router: false }, // Standalone modal renders without route navigation.
    );

    await expect
      .element(page.getByText("Push local changes before switching to Cloud?"))
      .toBeVisible();
    await expect.element(page.getByText("feat/cloud-sessions")).toBeVisible();
    await expect
      .element(page.getByText("Uncommitted local changes and 1 unpushed commit"))
      .toBeVisible();

    await page.getByRole("button", { name: "Commit & push, then send" }).click();

    expect(runGitStackedAction).toHaveBeenCalledWith({ action: "commit_push" });
    expect(onPushAndSend).toHaveBeenCalledTimes(1);
    expect(onSendWithoutPush).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("pushes ahead commits when working tree is clean", async () => {
    const runGitStackedAction = vi.fn().mockResolvedValue({ _tag: "Success" as const });
    const onPushAndSend = vi.fn();
    const onSendWithoutPush = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <CloudGitSyncDialog
        open={true}
        onOpenChange={onOpenChange}
        environmentId={ENV_ID}
        cwd="/repo/t3code"
        branch="main"
        hasUncommittedChanges={false}
        aheadCount={2}
        hasUpstream={true}
        targetLabel="Codex Cloud · t3code"
        onPushAndSend={onPushAndSend}
        onSendWithoutPush={onSendWithoutPush}
        runGitStackedAction={runGitStackedAction}
      />,
      { router: false }, // Standalone modal renders without route navigation.
    );

    await expect.element(page.getByText("2 unpushed commits")).toBeVisible();

    await page.getByRole("button", { name: "Push & send" }).click();

    expect(runGitStackedAction).toHaveBeenCalledWith({ action: "push" });
    expect(onPushAndSend).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows inline error on push failure and lets the user reconsider by retrying or skipping", async () => {
    const runGitStackedAction = vi.fn().mockResolvedValueOnce({
      _tag: "Failure" as const,
      message: "Remote rejected non-fast-forward.",
    });
    const onPushAndSend = vi.fn();
    const onSendWithoutPush = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <CloudGitSyncDialog
        open={true}
        onOpenChange={onOpenChange}
        environmentId={ENV_ID}
        cwd="/repo/t3code"
        branch="main"
        hasUncommittedChanges={true}
        aheadCount={0}
        hasUpstream={false}
        targetLabel="Antigravity Cloud"
        onPushAndSend={onPushAndSend}
        onSendWithoutPush={onSendWithoutPush}
        runGitStackedAction={runGitStackedAction}
      />,
      { router: false }, // Standalone modal renders without route navigation.
    );

    await page.getByRole("button", { name: "Commit & push, then send" }).click();

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Remote rejected non-fast-forward.");
    expect(onPushAndSend).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    // User can reconsider and choose Send without pushing instead.
    await page.getByRole("button", { name: "Send without pushing" }).click();
    expect(onSendWithoutPush).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("cancels without pushing or sending", async () => {
    const runGitStackedAction = vi.fn();
    const onPushAndSend = vi.fn();
    const onSendWithoutPush = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <CloudGitSyncDialog
        open={true}
        onOpenChange={onOpenChange}
        environmentId={ENV_ID}
        cwd="/repo/t3code"
        branch="main"
        hasUncommittedChanges={true}
        aheadCount={0}
        hasUpstream={true}
        targetLabel="Claude Cloud"
        onPushAndSend={onPushAndSend}
        onSendWithoutPush={onSendWithoutPush}
        runGitStackedAction={runGitStackedAction}
      />,
      { router: false }, // Standalone modal renders without route navigation.
    );

    await page.getByRole("button", { name: "Cancel" }).click();

    expect(runGitStackedAction).not.toHaveBeenCalled();
    expect(onPushAndSend).not.toHaveBeenCalled();
    expect(onSendWithoutPush).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { useCloudGitSync } from "./useCloudGitSync";

const ENV_ID = EnvironmentId.make("env-local");
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

describe("useCloudGitSync", () => {
  it("prompts on dirty new Cloud drafts, resolves true on Send without pushing, and auto-closes on thread switch", async () => {
    const onRefreshGitStatus = vi.fn();
    const onSwitchBackToLocal = vi.fn();
    let latestOutcome: boolean | null = null;

    function Harness() {
      const [routeThreadKey, setRouteThreadKey] = useState("env-local:draft-1");
      const sync = useCloudGitSync({
        environmentId: ENV_ID,
        routeThreadKey,
        isServerThread: false,
        activeThreadId: THREAD_ID,
        activeProjectId: PROJECT_ID,
        serverCloudExecution: null,
        activeCloudExecution: { environmentId: "env_1", label: "t3code" },
        activeCloudTargetLabel: "Claude Cloud · t3code",
        gitStatusCwd: "/work/t3code",
        gitIsRepo: true,
        gitBranch: "feat/cloud-sessions",
        hasWorkingTreeChanges: true,
        aheadCount: 1,
        hasUpstream: true,
        onRefreshGitStatus,
        onSwitchBackToLocal,
      });

      return (
        <div>
          <div data-testid="dialog-open">{sync.cloudGitSyncDialogOpen ? "open" : "closed"}</div>
          <div data-testid="banner-title">{sync.cloudSyncBannerItems[0]?.title ?? ""}</div>
          <button
            type="button"
            onClick={() => {
              void sync.confirmCloudGitSyncStable().then((proceed) => {
                latestOutcome = proceed;
              });
            }}
          >
            Trigger send
          </button>
          <button type="button" onClick={sync.onSendWithoutPushStable}>
            Skip push
          </button>
          <button type="button" onClick={() => setRouteThreadKey("env-local:draft-2")}>
            Switch thread
          </button>
        </div>
      );
    }

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Harness />
      </AppAtomRegistryProvider>,
      { router: false },
    );

    await expect
      .element(page.getByTestId("banner-title"))
      .toHaveTextContent("Local changes haven't been pushed to remote");
    await expect.element(page.getByTestId("dialog-open")).toHaveTextContent("closed");

    await page.getByRole("button", { name: "Trigger send" }).click();
    await expect.element(page.getByTestId("dialog-open")).toHaveTextContent("open");

    // Switching threads closes the dialog without leaking into another thread.
    await page.getByRole("button", { name: "Switch thread" }).click();
    await expect.element(page.getByTestId("dialog-open")).toHaveTextContent("closed");

    // On the new thread, triggering send and choosing Skip push resolves true and shows skipped banner.
    await page.getByRole("button", { name: "Trigger send" }).click();
    await expect.element(page.getByTestId("dialog-open")).toHaveTextContent("open");
    await page.getByRole("button", { name: "Skip push" }).click();
    await expect.element(page.getByTestId("dialog-open")).toHaveTextContent("closed");
    await vi.waitFor(() => expect(latestOutcome).toBe(true));
    await expect
      .element(page.getByTestId("banner-title"))
      .toHaveTextContent("Local changes weren't pushed before switching to Cloud");
  });
});

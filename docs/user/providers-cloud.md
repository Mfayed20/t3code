# Cloud Sessions

Run coding threads in provider-managed Cloud sandboxes directly from T3 Code alongside your local and linked Fleet environments, using the official **Codex** and **Claude Code** CLIs installed and signed in on your host machine.

## Supported Providers

| Provider   | Execution mode | Requirements                                                         |
| ---------- | -------------- | -------------------------------------------------------------------- |
| **Codex**  | Native Cloud   | Signed-in [Codex CLI](./providers-codex.md) with Codex Cloud access  |
| **Claude** | Native Cloud   | Signed-in [Claude Code CLI](./providers-claude.md) with Cloud access |

Both providers work out of the box with **Default environment**, and you can also save named Cloud environment IDs (with an optional repository slug such as `owner/repo` for automatic project matching) under **Settings → Providers → Cloud environments**.

## Running & Pinning Cloud Targets

1. Open **Run on** in the composer strip or **Thread details**.
2. Pick **Default environment** or a saved Cloud environment under **Codex Cloud** or **Claude Cloud** (matched environments for the current repository sort to the top with a **Matched** badge).
3. Click the pin icon beside any Cloud target to make it your sticky default for new threads. You can still switch any individual draft back to your local machine or another model without changing the pinned default.

## Local Skills & Attachments in Cloud

- **Local skills:** User and workspace skills installed on your host machine stay available through `$skill` and `/skill` autocomplete. Explicitly invoked skills (and referenced text files in the skill folder) are hydrated into the Cloud prompt automatically while respecting disabled-skill settings.
- **Command menu badges:** Synced skills display **Synced to Cloud** and local-only provider commands display **Local only**.
- **Attachments:** Images and text or code files are forwarded into Cloud turns. Local folder drops and local-only file paths are guarded on Cloud threads.

## Mid-Thread Switching & Pre-Send Git Sync

You can switch an active thread between your local checkout, **Codex Cloud**, and **Claude Cloud** without losing conversation context:

- Change execution target from **Run on** or **Thread details**, or switch models across providers mid-thread. T3 Code hands off context into the new session automatically and marks the transition in the timeline.
- Because Cloud sessions clone from your remote Git repository, sending with uncommitted edits or unpushed commits opens a confirmation dialog (**Commit & push, then send**, **Push & send**, **Send without pushing**, or **Cancel**).
- If you choose **Send without pushing**, a persistent composer notice lets you click **Push local changes now** or **Switch back to local** anytime afterward.

## Bidirectional Thread Handoff (Local ↔ Cloud ↔ Fleet)

Use **Continue on Cloud or another machine…** from the thread menu, **Run on**, or **Command Palette** (`Move thread to Cloud…` / `Pull thread to local…`) to move a thread into a continuation thread:

- **Local → Cloud:** Push local commits before moving, or move without pushing and use the **Push local changes now** recovery banner on the destination Cloud thread later.
- **Cloud → Local:** Bring a Cloud thread back to your local machine, with an optional **Pull remote branch into a local worktree** toggle that fetches and checks out the Cloud branch locally while restoring your default local permission mode.
- **Cloud ↔ Linked Fleet Machines:** Move Cloud threads to linked Fleet machines or move Fleet threads directly into Cloud, including from agent-initiated handoff requests.

## Spawning Cloud Sub-Sessions & Calling T3 from Cloud

Agents, scheduled tasks, workflows, and linked Fleet machines with unfenced `full-access` permissions can launch Cloud child threads directly by passing `cloudExecution` (`{}` for the provider default environment, or `{ environmentId }` from `orchestrator_capabilities`) to `t3_thread_launch` or `delegate_task`. Conversely, when your T3 Code host exposes an authenticated HTTPS `/mcp` endpoint (via T3 Connect or `T3CODE_CLOUD_MCP_URL`), Codex Cloud and Claude Cloud sessions receive a short-lived, least-privilege bearer token so Cloud agents can spawn or coordinate T3 threads when the Cloud sandbox permits outbound HTTPS.

## Live Links, Recovery & Browser Parity

- **Open in Cloud:** When a Cloud session provides a live web URL, **Thread details** (including compact density) and the **Command Palette** expose **Open in Cloud** with embedded URL credentials stripped.
- **Linked PRs & Issues:** Linked pull requests and issues stay visible in **Thread details** on Cloud threads.
- **Restart recovery:** If your T3 Code host restarts while a Cloud turn is running remotely, T3 Code reconciles the remote session on startup and recovers completed output and metadata automatically.
- **Browser parity & local-checkout clarity:** Cloud target selection, pinning, Git sync prompts, **Open in Cloud**, and **Open in new tab** work in both the desktop app and web browser. Opening Diff, Files, or Terminal on a Cloud thread shows a **Local checkout** or **Local terminal** banner so it is never confused with the remote sandbox.

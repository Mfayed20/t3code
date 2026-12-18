# Cloud & Remote Execution Environments

T3 Code lets you run threads remotely across all **10 built-in providers** using your existing provider instances—no duplicate provider entries or separate T3 accounts required. Depending on the provider, Cloud & Remote execution uses one of three modes:

| Execution Mode    | Providers                                                        | Target Identifier                                                     | Default Environment                                                       | Account Sync / In-App Create                                                           |
| :---------------- | :--------------------------------------------------------------- | :-------------------------------------------------------------------- | :------------------------------------------------------------------------ | :------------------------------------------------------------------------------------- |
| **Native Cloud**  | **Codex**, **Claude**, **Antigravity**, **Grok Build**, **Kiro** | Cloud environment ID, project ID, or `owner/repo`                     | Supported                                                                 | Sync: Codex, Claude, Antigravity, Grok Build · Create: Claude, Antigravity, Grok Build |
| **Remote Server** | **OpenCode**, **ACP**                                            | Remote `http(s)://` endpoint URL (or `ssh://` fallback for ACP)       | OpenCode (when Server URL is configured); ACP requires an explicit target | Manual target configuration                                                            |
| **Remote SSH**    | **Pi**, **Muse Code**, **fx**                                    | SSH host target (`ssh://user@host/path/to/repo` or `user@host:/path`) | Explicit SSH target required                                              | Manual SSH host configuration                                                          |

## Running a Thread in Cloud

Every built-in provider exposes its Cloud or remote targets directly inside the composer's **Run on** selector alongside your local device and linked Fleet machines:

1. Pick a model from any built-in provider (**Codex**, **Claude**, **Antigravity**, **Grok Build**, **Kiro**, **OpenCode**, **ACP**, **Pi**, **Muse Code**, or **fx**).
2. Open **Run on** in the composer strip (or **Thread details**).
3. Choose **Default environment** (for providers with a built-in default) or any synced or configured Cloud, remote server, or SSH target.
4. For providers that require an explicit target (**ACP**, **Pi**, **Muse Code**, **fx**, or **OpenCode** without a default server URL), the picker includes **Add remote environment** so you can save a server URL or SSH host on the spot.

Cloud threads run in Cloud execution mode automatically and show clear Cloud indicators across the **Sidebar**, thread hover cards, **Chat header**, **Thread details**, and **Command Palette** (`Move thread to Cloud…`, `Pull thread to local…`, `Continue on Cloud or another machine…`, and `Open in Cloud`). Switching back to your device clears the Cloud target so the thread runs locally again.

### Repo-Matched Auto-Sort

When a provider supports repository matching (**Codex**, **Claude**, **Antigravity**, **Grok Build**, and **Kiro**), T3 Code compares each Cloud environment's repository or name against the open project's Git remote and folder name:

- Matching Cloud environments sort automatically to the top of the provider's Cloud section in **Run on**.
- Matched entries display a **Matched** badge so you can select the right environment immediately.

### Cloud-First Sticky Pinning

You can pin any Cloud or remote target as your default for new threads:

1. Open **Run on** in the composer strip or **Thread details**.
2. Click the pin icon on **Default environment** or any named Cloud/remote environment.
3. New draft threads automatically pre-select your pinned provider and Cloud target while that provider stays enabled.
4. You can switch any individual draft back to your local machine or another model without changing your pinned default, or click the pin icon again to unpin it.

## Local Skills, Plan Mode & Attachments in Cloud Sessions

Cloud threads keep the everyday composer workflow you rely on locally:

- **Local skills work automatically:** User and workspace skills installed on your host machine remain available via `$skill` and `/skill` autocomplete in Cloud sessions. Explicitly invoked skills (along with referenced sibling files in the skill folder) are supplied to the Cloud session automatically, while respecting your disabled-skill settings.
- **Clear skill & command badges:** The composer command menu marks synced skills as **Synced to Cloud** and flags local-only provider slash commands as **Local only** so you always know what runs remotely.
- **Plan mode & model options:** Plan mode and provider model options (such as reasoning effort, thinking level, or Fast Mode where supported) carry over cleanly into Cloud turns.
- **Attachments:** Images and text or code files are forwarded into Cloud sessions. Local folder drops and local-only file paths are guarded on Cloud threads, and unsupported binary attachments display a clear notice.

## Mid-Thread Provider, Model & Execution Switching

You can change where an active thread runs—or which provider and model drive it—without losing conversation context:

1. Open **Run on** (or **Thread details**) to move a local thread to Cloud, switch between Cloud environments, or return a Cloud thread to your local device.
2. Switch models within the same provider or pick a model from another provider mid-thread. T3 Code hands off the conversation into the new Cloud or local session automatically and marks the transition in the timeline.
3. If you switch to a provider that has no configured remote target yet, T3 Code falls back cleanly to local and offers a shortcut to configure a Cloud target.

### Reversible Git Push Before Sending to Cloud

Because Cloud sessions clone from your remote Git repository, uncommitted changes and unpushed commits are not visible remotely until pushed:

- When starting a new Cloud draft or switching an active local thread to Cloud with uncommitted changes or unpushed commits, sending opens a confirmation dialog with **Commit & push, then send**, **Push & send**, **Send without pushing**, or **Cancel**.
- Choosing **Send without pushing** never locks you out: a persistent notice stays above the composer so you can click **Push local changes now** or **Switch back to local** anytime afterward.

## Live "Open in Cloud" Links & Linked PRs / Issues

- **Open in Cloud:** For providers with a web session or remote server URL (**Claude**, **Codex**, **Antigravity**, **Grok Build**, and **OpenCode**), **Thread details** and the **Command Palette** expose an **Open in Cloud** action that jumps straight to the live session (or remote server). In narrow desktop or web browser layouts, **Open in Cloud** stays accessible even in compact density. Any embedded URL credentials are stripped from displayed links and labels.
- **Linked Pull Requests & Issues:** Linked PRs and Issues remain visible in **Thread details** on Cloud threads just like local threads.
- **Browser parity & local-checkout clarity:** Cloud setup, target pinning, Git sync prompts, **Open in Cloud**, and **Open in new tab** all work in the web browser as well as the desktop app. Opening the Diff, Files, or Terminal drawer on a Cloud thread displays a clear **Local checkout** / **Local terminal** indicator so it is never confused with the remote Cloud sandbox.
- **Restart recovery:** If your T3 Code host restarts while a Cloud turn is still running remotely, T3 Code checks the remote session on startup and recovers completed output and session metadata automatically.

## Bidirectional Thread Moves (Local ↔ Cloud ↔ Fleet)

In addition to in-thread switching, you can move a thread into a dedicated continuation thread via **Continue on Cloud or another machine…** (available from the thread menu, **Run on**, and **Command Palette**):

- **Local → Cloud (Push to Cloud):** Choose any Cloud or remote target across all 10 providers. If your local checkout has uncommitted edits or unpushed commits, choose **Commit & push before moving**, **Push commits before moving**, or **Move without pushing**. If you skip pushing, a recovery notice on the destination Cloud thread lets you click **Push local changes now** at any time.
- **Cloud → Local (Pull to Local):** Bring any Cloud thread back to your local machine (or use **Pull thread to local…** in the Command Palette). When the Cloud session produced a remote branch, enable **Pull remote branch into a local worktree** to fetch and check out that branch locally while restoring your default local permission mode.
- **Cloud ↔ Linked Fleet Machines:** Move Cloud threads to any linked Fleet machine, or move a Fleet thread directly into Cloud—including through agent-initiated handoff requests.

## Spawning Cloud Sub-Sessions & Calling T3 from Cloud

T3 Code supports bidirectional orchestration between local, Fleet, workflow, and Cloud sessions:

- **Spawning Cloud child sessions (Local / Fleet / Workflows → Cloud):** Any agent, scheduled task, workflow, or linked Fleet machine with unfenced `full-access` permissions can launch Cloud child threads on any Cloud-capable provider and model by passing `cloudExecution` (`{}` for the provider's default environment, or `{ environmentId }` discovered from `orchestrator_capabilities`) to `t3_thread_launch` or `delegate_task`. Standard `t3_thread_wait`, `t3_thread_read`, `t3_thread_send`, and completion wakes work identically on Cloud children.
- **Calling T3 MCP over HTTPS (Codex, Claude, OpenCode, ACP HTTP):** When your T3 Code host exposes an authenticated `https://` `/mcp` endpoint (via T3 Connect or `T3CODE_CLOUD_MCP_URL`, plus Tailscale Serve `https://` for `remote_server` targets like OpenCode and ACP HTTP), T3 Code issues a short-lived, least-privilege Cloud MCP bearer token (`orchestration`, `pull-requests`, `issues` only—never local browser/device tools or local stdio MCP secrets) and revokes it shortly after the turn completes:
  - **Codex Cloud** receives `-c mcp_servers.t3-code.*` with the token passed only in the child environment (`T3_MCP_BEARER_TOKEN`), marked optional (`required=false`) so turns still succeed when sandbox egress is restricted.
  - **Claude Cloud** receives an ephemeral `0600` `--mcp-config` file that is unlinked immediately when each turn finishes.
  - **OpenCode Remote** registers a per-thread remote MCP server via `POST /mcp` (best-effort) and always unregisters it via `DELETE /mcp/<name>` when the turn ends.
  - **ACP HTTP** passes the HTTP MCP server in `session/new` and `session/load` strictly when the remote agent advertises `agentCapabilities.mcpCapabilities.http: true`.
- **Calling T3 MCP over a reverse SSH tunnel (Pi SSH):** **Pi** remote SSH turns open a loopback-bound reverse SSH forward (`ssh -R 127.0.0.1:<ephemeral-port>:127.0.0.1:<local-mcp-port>` with `ExitOnForwardFailure=no`), deliver the least-privilege bearer token strictly over SSH's encrypted stdin (never in CLI arguments, remote temp files, or logs), and stage T3's secret-free Pi MCP extension once into `${XDG_CACHE_HOME:-$HOME/.cache}/t3code/`. No public URL or inbound firewall rule is required.
- **Providers without ephemeral remote MCP injection:** **Grok Build (Cursor)**, **Kiro**, **Antigravity**, and one-shot SSH CLIs (**fx** `fx ask`, **Muse Code** `muse exec`, and **ACP** over SSH) do not yet expose an ephemeral per-run remote MCP configuration surface, so they honestly report `supportsMcpTools: false` in Cloud mode while still being launchable as Cloud targets from local/Fleet/workflow orchestration.

## Account Sync & Managing Cloud Environments

Providers with account sync (**Codex**, **Claude**, **Antigravity**, and **Grok Build**) discover your existing Cloud environments alongside **Default environment** using your signed-in provider account (or API key where supported). Account sync runs on demand—click **Sync** in **Settings → Providers → Cloud environments** or **Sync from account** inside the creation dialog whenever you want to refresh the list.

You can create or link targets from **Run on** (**Create cloud environment…** / **Add remote environment…**) or **Settings → Providers → Cloud environments**:

- **Claude:** Create an Anthropic Cloud environment in-app (name, network access level, optional setup script, and optional `KEY=VALUE` environment variables), sync existing environments, or link an existing environment ID.
- **Antigravity:** Create a remote project for the open workspace, open [antigravity.google.com](https://antigravity.google.com), sync projects, or link an existing project ID. You can also customize the **Cloud CLI binary** in Antigravity provider settings if needed.
- **Grok Build:** Create a Cloud environment in-app, open [cursor.com/agents](https://cursor.com/agents), sync from your account, or link an existing environment ID.
- **Codex:** Open [chatgpt.com/settings/codex-cloud](https://chatgpt.com/settings/codex-cloud) to connect a repository and create an environment, click **Sync from account**, or link an existing environment ID.
- **Kiro:** Run directly in **Default environment** using your current Git repository, or save named `owner/repo` targets.
- **OpenCode:** Save remote server `http(s)://` URLs (such as `https://opencode.example.com:4096`), or configure a default **Server URL** in **Settings → Providers → OpenCode**.
- **ACP:** Save remote `http(s)://` ACP endpoint URLs or remote SSH hosts (`ssh://user@host/path`).
- **Pi, Muse Code, and fx:** Save remote SSH targets (`ssh://user@host/path/to/repo` or `user@host:/path`) where the provider CLI is installed.

Custom labels saved in **Settings → Providers** customize display names for matching synced environment IDs without duplicating entries. Creating or syncing Cloud environments respects your environment's provider-management permissions.

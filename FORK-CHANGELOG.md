# PaseoFork changelog

Releases of this fork, newest first. Each one names the upstream release it
carries; upstream's own notes for that version are in
[CHANGELOG.md](CHANGELOG.md).

The app's What's New sheet reads this file, so keep the shape it parses: `##`
starts a release, `###` starts a section, everything else is ordinary markdown.
The version must match the tag exactly — `fork-v1.0.2` is `## 1.0.2` — or the
sheet will not mark it as the one you are running.

## 1.9.0 - 2026-12-01

Carries upstream Paseo v0.18.1. The previous fork release, 1.8.0, was based on v0.16.2. [Upstream release notes](CHANGELOG.md)

### Added

- Open a remote workspace’s `localhost` services directly in Paseo Desktop. Start work in an existing worktree or create one from a branch or pull request.
- Set notification preferences per device for agent, terminal, and plugin events. Plugins can send notifications and handle taps.
- Save a system prompt on an agent profile and set host-wide instructions for generated workspace titles, branch names, commit messages, and pull requests.
- View turn and session metrics for supported providers, along with Claude extra-usage spending and Codex individual spending limits and reset times.
- Ask an agent to watch a pull or merge request for checks, reviews, and comments. View and stop heartbeats alongside other background work.

### Improved

- Select and archive multiple workspaces from the sidebar. Choose how Desktop handles updates, and enable Tailscale from host settings or setup.
- Messages from other agents queue by default. Agents can also steer or interrupt an active turn. Schedule creation and updates support Archive on finish in the CLI and MCP tools.

### Fixed

- Android push notifications arrive promptly during Doze, Command Center results stay in order while typing, and composer slash and `@` suggestions recover after web overlays close.
- GitLab merge request checks load when the pipeline runs in a fork, and idle ACP sessions reopen on the next message after their process exits.

### Included fork commits

- `f73ea1b67` and `4b8be46c9` integrated upstream v0.18.1 with the fork’s automations, delivery channels, workspace labels, and restored session usage.
- `c6f6a5302` prevented duplicate session cost displays, let permission notices surface while follow-up messages are queued, and gave newer replies precedence when an agent finishes background work. It also updated plugin documentation for automation actions, events, and channels.
- `ebc59328d` made repeated automation deletion requests safe to retry. Project-defined automations are removed through `source forget`.

## 1.8.0 - 2026-11-23

Carries upstream v0.16.2, up from the previous fork release 1.7.0, whose upstream base was v0.15.4.

### Added

- See and stop background tasks above the composer for Claude Code, Codex and OpenCode v2.
- Browse, install and update plugins in the built-in gallery; plugins can provide sidebar views, composer controls and live panel subscriptions.
- Command Center has Workspaces, Files and Actions tabs, with archived workspaces and agent titles included in search.

### Improved

- Changes shows its file tree before diff contents finish loading, and large diffs load in batches.
- Expanding mobile chat turns and tool groups keeps your reading position; returning to an unchanged chat avoids an extra update message.

### Fixed

- Archiving a detached worktree preserves its commits, and archive Undo restores the workspace during the six-second toast.
- Desktop updates no longer leave an older daemon running when an earlier Desktop session started it.
- Collapsed turns keep the finished reply when Claude later answers a background notification, and finish notifications after a daemon restart no longer join separate replies.

### Included fork commits

- Synced upstream through PR #25 (`408c96a9e`); channel delivery, scheduled tasks, automations, app forms, `paseo workspace label` and restored session usage are retained.
- Adapted registry and storage calls from `list()` to `listAll()` and updated provider-control tests without dropping their scenarios; restored-usage tests now check the stored token counts.
- Removed the obsolete macOS signing backport, restored plugin delivery documentation and dropped a comment-only patch in `4704dc7`; the fork delta is 216 files / 18086 changed lines against a budget of 216 / 18100.

### Notes

- Update both host and app to use the new background-task and plugin features.
- Plugins reading the removed `agent.turn.after.timeline` field must fetch the timeline tail with `timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })` and filter by `event.turnId`.
- The repaired upstream desktop signing workflow has not been exercised on a macOS runner; app forms and the full background-workspace flow have not had a manual device check for this sync.

## 1.7.0 - 2026-11-16

Carries upstream v0.15.4, up from the previous fork release 1.6.2, whose upstream base was v0.15.3.

### Added

- Claude Fable 5.2 and Mythos 5.2 are available, with medium default effort. Both require Claude Code 2.1.321 or newer; Mythos 5.2 appears when Claude Code advertises access.

### Included fork commits

- `8cdb9670a` — synced the fork with upstream v0.15.4.

## 1.6.2 - 2026-11-12

Same upstream base as 1.6.1 (v0.15.3).

### Added

- Schedules are now Automations in the app and the CLI (`paseo automation` is an alias of `paseo schedule`). An automation can have several triggers: a clock (cron) and any number of event triggers registered by plugins, with optional match conditions and a per-automation hourly run limit (default 20, over the limit it pauses).
- An automation can run a plugin-registered action instead of starting an AI session. Plugins register actions and event sources with `registerAction` and `registerTriggerSource`; there is no generic run-command action. `paseo automation actions` lists them.
- Project sources: a repository's committed `paseo.json` can define automations. They are off by default; `paseo automation source ls|scan|show|enable|disable` (and the Project sources page in the app) review them. Enabling needs a direct local connection and the definition's fingerprint, and a changed definition pauses until it is approved again.
- The automation form edits triggers, plugin action parameters (generated from the action's JSON Schema) and shows plugin validation errors per field. The prompt box grows with its content on desktop.
- Translations for the new text in all nine app languages.

### Changed

- Clients that do not advertise the `automations` capability do not see action or event-only automations; older daemons simply hide the new form sections.

### Notes

- Before returning to a daemon without automation support, back up your schedules: older daemons skip files that use actions or no clock, and can drop event trigger fields when they rewrite other schedules. See `localdocs/releases.md`, "Automation downgrade".

## 1.6.1 - 2026-11-10

Same upstream base as 1.6.0 (v0.15.3).

### Added

- `paseo workspace label <workspace-id> <name> [--color <color>] [--remove]` assigns or removes a workspace label from the CLI, and `paseo workspace ls --json` lists each workspace's labels.

## 1.6.0 - 2026-11-10

Carries upstream v0.15.3; see the upstream [CHANGELOG](https://github.com/getpaseo/paseo/blob/v0.15.3/CHANGELOG.md).

### Added

- Codex sessions show cumulative tokens and estimated cost using public API prices, with provider pricing overrides. Historical sessions without a baseline show an unknown cost.
- Orchestration and affairs panels count cumulative cost snapshots without double-counting.
- Claude Fable 5.2.

## 1.5.2 - 2026-11-04

Carries upstream v0.14.0-beta.2, the same base as 1.5.1.

### Added

- Plugin panels can open a file in the workspace's file tab with `navigation.openFile({ path, workspaceId, line? })`, including files outside the workspace folder. Plugins check that it exists before calling it. Requested upstream in getpaseo/paseo discussion #7585.

## 1.5.1 - 2026-10-31

Carries upstream v0.14.0-beta.2, the same base as 1.5.0.

### Added

- `paseo send --output-schema <file|json>` asks an existing agent for JSON and prints only that, the way `paseo run --output-schema` does for a new agent. A reply that does not match the schema is sent back to the same agent. The reply must be written after the message was sent, so a turn that writes no text fails instead of returning an older answer. It cannot be combined with `--no-wait`.
- `--max-retries <n>` on `paseo send` and `paseo run` sets how many times a mismatching reply is sent back (default 2; `0` fails on the first mismatch). `paseo send --wait-timeout <duration>` replaces the fixed 10 minute wait.
- Proposed upstream in getpaseo/paseo#8334.

### Changed

- When `--output-schema` fails, `error.details` now holds both `validationErrors` and `lastResponse`. For `paseo run` it used to be a string with one of them.

## 1.5.0 - 2026-10-29

Carries upstream v0.14.0-beta.2, up from v0.12.0. This is an upstream beta. The full upstream notes are in
[CHANGELOG.md](CHANGELOG.md) under 0.13.0 through 0.14.0-beta.2.

### Before upgrading

- Back up `~/.paseo/config.json`. Going back to 1.4.x needs the old file, because the beta rewrites speech and idle-cleanup settings.
- Voice mode is now off by default; turn it on in Voice settings. OpenAI speech keys stored only under `providers.openai` move to Voice settings.
- `agent.turn_ended` hooks now get an empty `timeline` (since upstream 0.13). A plugin that reads the agent's answer from it must fetch the tail with `timeline.refetch` instead.
- A relay connection now needs the daemon password when the daemon has one. Re-add relay hosts saved without it.
- An agent idle for an hour has its runtime released. The conversation is kept and resumes on the next prompt. Turn this off per host in Settings.

### Fixed

- A parent agent now gets the real result when a child ends its turn while it still has work going on: a background command, a Monitor, a background agent, or an agent it delegated to. Before, the parent got one `finished` with the child's "waiting" text and never heard the real answer. Now:
  - The parent first gets a notice that says the turn ended with work still pending and that this is not the final reply.
  - When the child has really stopped, the parent gets the final reply, and the subscription ends.
  - The daemon decides whether the child has stopped from the provider's own report (`canStopRuntime`), the child's own pending delegations, and its queued messages. No model guesses.
  - A child that is never seen to stop is followed for at most 24 hours or 50 turns.
  - Providers that cannot report their background work, and children on other hosts, get one notification as before.
  - Proposed upstream in getpaseo/paseo#6346.

### From upstream

- Connected hosts: agents can create, prompt and watch agents on other machines (`paseo host add`).
- Plugins can give tools to specific agents, add MCP servers when a session opens, open files in their own file panels, and translate their UI.
- Completed turns can be collapsed into summaries. Local speech models, including SenseVoice and Whisper for Chinese dictation, can be downloaded from Voice settings.
- After a daemon restart, finish notifications are restored, and agents no longer show as running.
- Opening or importing large Claude histories no longer stalls the daemon. The daemon also stalls less during plugin builds, large diffs and workspace refreshes.

## 1.4.2 - 2026-10-23

Carries upstream v0.12.0, the same base as 1.4.1.

### Added

- A plugin screen can open another plugin's screen without reloading the app, with `navigation.openPluginScreen(pluginId, screenId, params?)`. It works on desktop, web, and phones. If the plugin is not enabled or has no such screen, it throws and a toast says so. Check `typeof navigation?.openPluginScreen === "function"` before using it; older hosts do not have it.

## 1.4.1 - 2026-10-22

Carries upstream v0.12.0, the same base as 1.4.0.

### Added

- Plugins can send a message through any channel another plugin registered, with `server.deliver()` and `server.listChannels()`. Channels receive `source: { kind: "plugin", pluginId, title }`; a channel plugin should use `title` as the heading and treat a source kind it does not know the same way.

## 1.4.0 - 2026-10-20

Carries upstream v0.12.0, up from v0.11.1. The full upstream notes are in
[CHANGELOG.md](CHANGELOG.md) under 0.11.2 through 0.12.0.

### Before upgrading

- `paseo run --background` is deprecated in favor of `--no-wait`.
- `paseo permit allow` and `deny` exit non-zero when the daemon does not confirm within 15 seconds.

### Added

- Background workspaces, hidden from the sidebar unless Show background is on. The schedule form's Workspace picker leaves them out.
- A Send feedback button in the diff pane, so review comments reach an agent without opening its chat.
- A fullscreen composer on phones, and messages one agent sends another carry the sender's name.
- `paseo usage` shows account quotas, balances, and reset times from the CLI.

### Changed

- Messages one agent sends another through the CLI or MCP steer its running turn instead of interrupting it.
- Replies on iOS and Android use a new Markdown renderer: selection crosses paragraphs, code blocks have a copy button, and wide tables scroll sideways.
- Phone layouts use a floating header, with New agent and New terminal in the tab switcher.
- Command Center ranks workspaces and agents by match and then recency.

### Fixed

- Plugin hosts, the CLI, and the desktop app growing to about 1 GB of memory after 30 to 75 minutes.
- A schedule never running again after one of its runs could not be recorded, and schedules sharing a cron minute running a slot twice.
- Parent agents missing the finish notification when a child finished its first turn very quickly.
- Changes showing wrong or empty diffs for renamed files, custom Git diff settings, and unusual filenames.
- A schedule whose workspace was removed staying Active, with the edit form stuck on "Loading...", when its host has no projects left.

## 1.3.2 - 2026-10-16

Carries upstream v0.11.1, the same base as 1.3.1.

### Added

- A schedule can run in one workspace you choose instead of creating a new workspace for every run. Pick it in the schedule form's Workspace field, or pass `--workspace <id>` to `paseo schedule create` and `paseo schedule update`. Each run starts a fresh agent in that workspace, and the workspace is never archived by the schedule; Archive on finish archives only that run's agent. Open the workspace from the schedule row's menu. This is also proposed upstream (getpaseo/paseo Discussion #4729).

## 1.3.1 - 2026-10-14

Carries upstream v0.11.1, the same base as 1.3.0.

### Added

- Each release now includes the CLI packages for running the daemon on a server without the desktop app. Install one with `fork-tools/install-headless.sh fork-v1.3.1`, and roll back by running it again with an older tag. The daemon and `paseo --version` report the fork version, not upstream's.

## 1.3.0 - 2026-10-08

Carries upstream v0.11.1, up from v0.10.2. The full upstream notes are in
[CHANGELOG.md](CHANGELOG.md) under 0.10.3 through 0.11.1.

### Added

- Usage, opened from the sidebar footer, shows each subscription account's quota windows, with an opt-in summary of the windows you pin.
- Muse Code and Antigravity are available as providers.
- Claude Haiku 5.5 is available with Claude Code 2.1.293 or newer.
- A Content width setting limits the width of chat and Markdown files on wide screens, and Vue files are syntax highlighted.
- Plugins can add screens and sidebar header or footer items, usage sources, and run CLIs through `spawnProcess()` and `execCommand()`.

### Changed

- `paseo plugin add owner/slug` installs from the plugin registry. Use `github:owner/repo` to install straight from GitHub and `./path` for a local directory.
- Codex Fast is now a Speed menu listing the speeds each model offers, and Explorer tabs work like workspace tabs.
- Relative timestamps in agent, schedule, and Import session rows keep advancing while on screen.

### Fixed

- Claude tool calls that run longer than 30 seconds showing up as subagents, and subagents that finish while the app is disconnected staying "working".
- Claude agent history showing "No activity to display" after a daemon restart when its transcript is in another project folder.
- Rewinding a legacy Codex chat failing with `unknown variant thread/rollback` on Codex 0.156 and newer.

## 1.2.0 - 2026-09-30

Carries upstream v0.10.2, up from v0.9.1. The full upstream notes are in
[CHANGELOG.md](CHANGELOG.md) under 0.9.2 through 0.10.2.

### Added

- OpenCode v2 sessions work in Paseo; the installed OpenCode version selects the matching integration automatically.
- Pi task, subagent, and question extensions appear in the chat and Subagents track.
- Claude Sonnet 5.5 is available with Claude Code 2.1.284 or newer. Claude sessions can also pass structured launch arguments, such as `--chrome`.
- Add host and pairing flows accept a password for protected daemons, including remote connections.

### Improved

- Settings are organized into General, Sidebar, Chat, Terminal, Browser, and Open location pages.
- Add Project searches large directories faster, and the daemon spends less time polling repositories its watcher cannot observe.

### Fixed

- OpenCode v2 long turns, question answers, edit diffs, and context usage display.
- Daemon memory growth after clients disconnect, and watcher stalls caused by ignored directories.
- Workspaces on unavailable disks or network shares disappearing, and archived agent logs failing after their worktree is removed.
- Codex rewind dropping a custom provider and Paseo tools, and Default or Read-only mode sending approval requests to Auto-review.

## 1.1.2 - 2026-09-24

Carries upstream v0.9.1, the same base as 1.1.1.

### Added

- Schedules can deliver each run's result through a channel that a plugin registers, such as a chat service. Pick the destination by name under "Deliver results" in the schedule form, or pass `--deliver channel:to` to `paseo schedule create` and `update`. Failed runs are delivered too, with the error, so the recipient knows it did not work. Every run records whether delivery succeeded, and the schedule row shows where results go and how the last delivery went.
- Plugins register outbound channels with `server.registerChannel`, and can list their destinations so people choose them by name. `paseo schedule channels` shows what the connected daemon offers.

## 1.1.1 - 2026-09-23

Carries upstream v0.9.1, the same base as 1.1.0.

### Added

- Plugin server entries receive the Paseo API as `server.paseo`. Before this, a plugin could create or message agents only from inside a hook or an RPC handler. Now it can also do so when its own work starts, such as a message arriving from a chat service or a timer firing. Hooks and handlers still receive the API as `context.paseo`.

## 1.1.0 - 2026-09-23

Carries upstream v0.9.1, up from v0.9.0-beta.2. That is two upstream releases
at once and a big one — the full list is in [CHANGELOG.md](CHANGELOG.md) under
0.9.0 and 0.9.1.

### Added

- Cmd/Ctrl+F Find in file panes (with replace in editable files), in terminal scrollback, and in chat. Chat search reaches messages outside the loaded history window.
- Opus 5.5 in the Claude catalog as the default model, with a 1M context window and Fast Mode. Needs Claude Code 2.1.280 or newer.
- Plugins install from npm, and `paseo plugin update` shows the current and proposed revision before you approve it.
- The Pull request tab opens by itself, once per workspace, when a PR is detected.

### Improved

- Cold diff generation on a 213-file workspace: 11.45s to 2.65s.
- Desktop main-process memory after loading daemon management: 290.5 MiB to 152.1 MiB.
- Time to first voice audio on a three-sentence reply: 4.80s to 0.95s.

### Fixed

- The daemon exhausting its heap in long conversations with cumulative tool output.
- A crash loop after closing the last content tab in a workspace.
- Plugin build commands failing with `spawn npm ENOENT` on Windows.
- The sidebar keeping only recently changed conversations after the app reconnects to a daemon.

## 1.0.3 - 2026-09-22

Carries upstream v0.9.0-beta.2.

### Fixed

- What's New listed upstream's releases. It reads this file now. Upstream's notes are still in the repo, and every entry here names the upstream release it carries.

## 1.0.2 - 2026-09-22

Carries upstream v0.9.0-beta.2.

### Fixed

- The About screen and the daemon both reported 0.9.0-beta.2 on a 1.0.x install. Every workspace is stamped at build time now, not just the desktop package.

## 1.0.0 - 2026-09-22

Carries upstream v0.9.0-beta.2.

The first PaseoFork build. Same application as upstream, published from this
fork so that updates, and eventually fork-only features, come from here.

### Install notes

- The installer offers `AppData/Local/Programs/Paseo` by default, which is where the official app installs. **Change the folder** if you want to keep both.
- Windows builds are unsigned, so SmartScreen warns on first run. Upstream signs macOS only; a Windows certificate needs a hardware key.

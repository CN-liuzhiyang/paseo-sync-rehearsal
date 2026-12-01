---
title: Schedules from the CLI
description: Create and manage Paseo schedules with paseo schedule.
nav: CLI
order: 27
category: Schedules
---

# Schedules from the CLI

`paseo schedule` creates and manages [schedules](/docs/schedules) from your terminal, useful for headless boxes and scripts. Agent schedules start a fresh agent on each run; plugin automations can run registered actions instead.

Run workspaces are archived when each run ends by default. Pass `--no-archive-on-finish` to `paseo schedule create` or `paseo schedule update` to [keep subsequent run workspaces](/docs/schedules#keep-run-workspaces) active; it is the **Archive on finish** option in the app.

## Project sources

Define an `automations` object in project `paseo.json`. Keys match `[a-z][a-z0-9-]*`; definitions contain `prompt`, `target`, and `triggers` (every/cron/event, at most one clock). Targets allow `action` or `new-agent`; repository new-agent config allows only `title`, with provider/model set locally. Repository delivery contains only `channel`; local delivery must use that channel. Git projects read the default branch's committed file from local refs. Startup, ten-minute intervals and manual scans discover changes.

Run `paseo automation source ls|scan`, review `source show <id>`, set local overrides with `source set <id> --deliver chat:me --param key=value`, then approve with `source enable <id> --fingerprint <sha256>`. Enable requires a direct human connection and `daemon.manage`; relay and plugin sessions cannot approve. Set also requires a direct human connection and `daemon.manage`; it preserves paused state. Other operations require `automation.manage`.

Changed definitions pause until reapproved; show displays current/approved definitions and overrides. Action parameters merge shallowly. Use `source disable <id>` to pause and `source forget <id>` to delete the local source and generated schedule. Removed definitions become orphaned and retain history. Ordinary update/resume/delete cannot change source schedules. Missing action/event plugins appear in ERROR and prevent approval. The host must advertise `features.automationSources`.

## Plugin automations

`paseo automation` aliases the same command tree as `paseo schedule`. A host must
advertise `features.automations` for these new flags; an older host is rejected.
The app edits these too, except triggers of an unknown type and project-source automations, which it shows read-only.

```bash
paseo automation actions --json
paseo automation triggers --json
paseo automation create "Echo an event" --on demo:ping,sender=alice \
  --action demo.echo --param text=hi --timeout 5m --deliver demo-results:example
paseo automation update <id> --on demo:ping --param text=updated
paseo automation update <id> --clear-on --no-clock
paseo automation run-once <id> --event-json '{"id":"test","event":"ping","data":{"text":"hello"}}'
paseo automation logs <id>
```

Repeat `--on source:event[,k=v...]` for several event triggers; `--every` or
`--cron` adds one clock trigger. Without a clock, `--on` creates `cadence:none`.
Update replaces the entire event list; `--clear-on` clears it, `--no-clock` removes
the clock. Manual execution still works with no triggers.

`--action` conflicts with agent target options (provider, mode, thinking, workspace,
cwd). Repeat `--param k=v`, or use `--params-json` for nested objects; param flags
override keys from the JSON object. Unquoted numbers and booleans keep their types.
Parameter flags replace the entire parameter object. Changing only `--action` or
`--timeout` preserves the other action fields. `--timeout` is limited to 60 minutes.
Actions, triggers and parameter schemas are discoverable through the commands above.
Lists and inspection show triggers and actions; logs identify the trigger and how
many pending events were coalesced. Manual event tests bypass deduplication.

Event runs preserve the clock cursor. Run limits and expiry apply to event runs; manual runs keep the upstream behavior
and do not complete the schedule or advance its clock. A rate-limit pause appears in inspection's PauseReason; use `resume`
after addressing the cause. See [the event contract](/docs/plugins/reference#automation-actions-and-events)
for replay, coalescing, causal loop prevention and ingress limits.

Older clients hide action targets and records without a clock; they receive legacy
projections of the remaining records. Back up state before downgrading the daemon:
an older daemon skips action/no-clock files, but can erase event triggers when it
rewrites otherwise compatible records.

## Create

Overnight refactor on Codex:

```bash
paseo schedule create \
  --every 30m \
  --name overnight-refactor \
  --provider codex/gpt-5.5 \
  --cwd ~/dev/my-app \
  --max-runs 16 \
  --expires-in 10h \
  "Continue the refactor. Run the focused checks. Leave a short status note."
```

Long build babysitter on Claude:

```bash
paseo schedule create \
  --every 5m \
  --name build-watch \
  --provider claude/opus-4.7 \
  --cwd ~/dev/my-app \
  --max-runs 24 \
  "Check the release build. If it failed, inspect logs, fix the cause, and rerun."
```

Daily GitHub triage on GLM through OpenCode:

```bash
paseo schedule create \
  --cron "0 14 * * 1-5" \
  --timezone UTC \
  --run-now \
  --name github-triage \
  --provider opencode/openrouter/glm-5.1 \
  --cwd ~/dev/my-app \
  "Triage GitHub issues, PRs, and failing checks. Summarize what needs attention."
```

Morning triage at 9 AM in New York, including daylight saving time changes:

```bash
paseo schedule create \
  --cron "0 9 * * 1-5" \
  --timezone America/New_York \
  --name morning-triage \
  --provider codex/gpt-5.5 \
  --cwd ~/dev/my-app \
  "Review overnight CI failures and summarize anything urgent."
```

## Run in a workspace

`--workspace <id>` runs every execution in a workspace you already have instead of creating one per run. The schedule uses the workspace's directory, so leave out `--cwd`; with `--host`, `--workspace` replaces it.

```bash
paseo workspace create --isolation local --path ~/dev/my-app --title "Weekly report"
paseo workspace ls
paseo schedule create \
  --cron "0 9 * * 1" \
  --name weekly-report \
  --provider codex/gpt-5.5 \
  --workspace <workspace-id> \
  "Write the weekly report and leave it in docs/reports."
```

`paseo schedule ls` shows the workspace in its own column. To change it later:

```bash
paseo schedule update <id> --workspace <other-workspace-id>
paseo schedule update <id> --no-workspace
```

`--no-workspace` goes back to a new workspace per run and keeps the schedule's current working directory, which is the old workspace's directory. Add `--cwd` to change it in the same command.

Use a regular workspace, not a background one, and see [Run in one workspace](/docs/schedules#run-in-one-workspace) for how archiving and a missing workspace behave. The host must support it; otherwise the command fails and asks you to update the host.

## Heartbeats

Inside a running Paseo agent, create a heartbeat for that same conversation:

```bash
paseo heartbeat create \
  --cron "*/20 * * * *" \
  --name heartbeat \
  "Check the current task state and continue with the next useful step."
```

The heartbeat interface is deliberately small:

```bash
paseo heartbeat update <id> --cron "*/10 * * * *"
paseo heartbeat delete <id>
```

Updating a heartbeat changes only its cron cadence and optional time zone. Its target and prompt stay fixed. Heartbeat commands require `PASEO_AGENT_ID`, which Paseo sets inside agent sessions.

Heartbeats require a raw `--cron` expression. The `--every` presets below are available only for new-agent schedules.

## Manage

```bash
paseo schedule ls
paseo schedule inspect <id>
paseo schedule logs <id>
paseo schedule pause <id>
paseo schedule resume <id>
paseo schedule run-once <id>
paseo schedule update <id> --every 10m --max-runs 6
paseo schedule update <id> --no-archive-on-finish
paseo schedule delete <id>
```

## Deliver results

A plugin can register an outbound channel, such as a chat integration. Point a schedule at it with `--deliver <channel:to>` and each run's result is posted there, failures included:

```bash
paseo schedule create --cron "0 9 * * 1-5" --name standup \
  --deliver chat:general \
  "Summarize yesterday's merged PRs."
paseo schedule update <id> --deliver chat:releases
paseo schedule update <id> --no-deliver
```

The text before the first `:` is the channel ID; the rest is an address only that channel interprets. `paseo schedule channels` lists the channels running plugins offer and, for each, the destinations it names, with the `to` to pass:

```bash
paseo schedule channels
# CHANNEL  LABEL      DESTINATION  TO
# chat     Team chat  General      general
# chat     Team chat  Releases     releases
```

A channel that could not list its destinations shows `(unavailable: <error>)`. The channel is not checked when you create the schedule. `schedule inspect` shows the target and `schedule logs` shows each run's delivery status. A failed delivery is recorded on the run and does not change the run's own status; Paseo does not retry it.

## Cadence

Use `--cron "<expr>"` for a 5-field cron expression. For common cron-compatible cadences, `--every <duration>` accepts presets such as `5m` or `1h` and compiles them to cron. It does not create a rolling interval anchored to creation time.

Schedules default to UTC. Pass `--timezone <IANA>` to interpret cron fields in a local wall-clock time zone, for example `--timezone America/New_York`. The persisted `nextRunAt` is still a UTC instant, but it is computed from that local time zone so recurring jobs stay at the same local time across daylight saving time changes.

Schedules wait for the next matching cron time by default. Pass `--run-now` to start one immediate run on creation.

Start the command with `paseo --host <target> schedule create ...` when targeting a remote daemon. Pass `--cwd`; your local working directory may not exist on the remote machine.

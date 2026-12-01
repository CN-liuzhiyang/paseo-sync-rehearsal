import type { DaemonTarget } from "../../utils/daemon-target.js";
import { connectToDaemon, getDaemonHost } from "../../utils/client.js";
import type { CommandError, CommandOptions } from "../../output/index.js";
import type {
  CreateScheduleInput,
  ScheduleCadence,
  ScheduleDaemonClient,
  ScheduleDelivery,
  ScheduleListItem,
  ScheduleRecord,
  ScheduleTarget,
  UpdateScheduleInput,
  UpdateScheduleNewAgentConfig,
} from "./types.js";
import { parseDuration } from "../../utils/duration.js";
import { resolveProviderAndModel } from "../../utils/provider-model.js";
import { everyMsToFiveFieldCron } from "@getpaseo/protocol/schedule/cadence";
import { z } from "zod";
import {
  ActionConfigSchema,
  EventTriggerSchema,
  type AutomationTrigger,
} from "@getpaseo/protocol/schedule/types";

export interface AutomationFlags {
  on?: string[];
  action?: string;
  param?: string[];
  paramsJson?: string;
  timeout?: string;
}

export function requireAutomationsSupport(
  client: Pick<ScheduleDaemonClient, "getLastServerInfoMessage">,
): void {
  // COMPAT(automations): fork-only until upstream lands its own shape.
  if (client.getLastServerInfoMessage()?.features?.automations !== true) {
    throw {
      code: "DAEMON_UPDATE_REQUIRED",
      message: "This host does not support automations. Update the host.",
    } satisfies CommandError;
  }
}

export function usesAutomationFlags(options: AutomationFlags): boolean {
  return (
    options.on !== undefined ||
    options.action !== undefined ||
    options.param !== undefined ||
    options.paramsJson !== undefined ||
    options.timeout !== undefined
  );
}

function parseFlagValue(value: string): string | number | boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "boolean" || typeof parsed === "number" || typeof parsed === "string")
      return parsed;
  } catch {
    /* Unquoted values are strings. */
  }
  return value;
}

export function parseParams(
  options: Pick<AutomationFlags, "param" | "paramsJson">,
): Record<string, unknown> {
  const params =
    options.paramsJson === undefined
      ? {}
      : z.record(z.string(), z.unknown()).parse(JSON.parse(options.paramsJson));
  for (const entry of options.param ?? []) {
    const equals = entry.indexOf("=");
    if (equals < 1) throw new Error("--param must be k=v");
    const key = entry.slice(0, equals);
    Object.defineProperty(params, key, {
      value: parseFlagValue(entry.slice(equals + 1)),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return params;
}

export function parseOn(values: string[]): AutomationTrigger[] {
  return values.map((value) => {
    const [head, ...fields] = value.split(",");
    const [source, event, extra] = head.split(":");
    if (extra !== undefined) throw new Error("--on must be source:event[,k=v...]");
    const match: Record<string, string | number | boolean> = {};
    for (const field of fields) {
      const equals = field.indexOf("=");
      if (equals < 1) throw new Error("--on match must be k=v");
      Object.defineProperty(match, field.slice(0, equals), {
        value: parseFlagValue(field.slice(equals + 1)),
        enumerable: true,
      });
    }
    return EventTriggerSchema.parse({
      type: "event",
      source,
      event,
      ...(fields.length ? { match } : {}),
    });
  });
}

export function parseActionTarget(
  options: AutomationFlags,
): Extract<ScheduleTarget, { type: "action" }> {
  if (!options.action?.trim()) throw new Error("--action is required for action parameters");
  const timeoutMs = options.timeout === undefined ? undefined : parseDuration(options.timeout);
  if (timeoutMs !== undefined && timeoutMs > 3_600_000)
    throw new Error("--timeout must not exceed 60m");
  return {
    type: "action",
    action: options.action,
    params: parseParams(options),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

export interface ScheduleCommandOptions extends CommandOptions {
  host?: string;
}

export async function connectScheduleClient(
  target: DaemonTarget,
): Promise<{ client: ScheduleDaemonClient; host: string }> {
  const resolvedHost = getDaemonHost({ target });
  try {
    const client = (await connectToDaemon({
      target,
    })) as unknown as ScheduleDaemonClient;
    return { client, host: resolvedHost };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw {
      code: "DAEMON_NOT_RUNNING",
      message: `Cannot connect to daemon at ${resolvedHost}: ${message}`,
      details: "Start the daemon with: paseo daemon start",
    } satisfies CommandError;
  }
}

export function requireScheduleWorkspaceSupport(client: ScheduleDaemonClient): void {
  // COMPAT(scheduleWorkspaceTarget): added in v0.11.3, remove gate after 2027-04-15.
  if (client.getLastServerInfoMessage()?.features?.scheduleWorkspaceTarget !== true) {
    throw {
      code: "DAEMON_UPDATE_REQUIRED",
      message: "This host does not support running automations in a workspace. Update the host.",
    } satisfies CommandError;
  }
}

export function toScheduleCommandError(code: string, action: string, error: unknown): CommandError {
  if (error && typeof error === "object" && "code" in error) {
    return error as CommandError;
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    code,
    message: `Failed to ${action}: ${message}`,
  };
}

export async function requireNewAgentSchedule(
  client: ScheduleDaemonClient,
  id: string,
): Promise<void> {
  const payload = await client.scheduleInspect({ id });
  if (payload.error || !payload.schedule || payload.schedule.target.type !== "new-agent") {
    throw new Error(payload.error ?? `Automation not found: ${id}`);
  }
}

export async function requireVisibleSchedule(
  client: ScheduleDaemonClient,
  id: string,
): Promise<void> {
  const payload = await client.scheduleInspect({ id });
  if (
    payload.error ||
    !payload.schedule ||
    (payload.schedule.target.type === "agent" && !payload.schedule.triggers?.length)
  )
    throw new Error(payload.error ?? `Automation not found: ${id}`);
}

export function formatCadence(cadence: ScheduleCadence): string {
  if (cadence.type === "none") return "none";
  if (cadence.type === "cron") {
    const timezoneSuffix = cadence.timezone ? ` (${cadence.timezone})` : "";
    return `cron:${cadence.expression}${timezoneSuffix}`;
  }
  return `every:${formatDurationMs(cadence.everyMs)}`;
}

export function formatTarget(target: ScheduleTarget | ScheduleListItem["target"]): string {
  if (target.type === "action") return `action:${target.action}`;
  if (target.type === "self") {
    return `self:${target.agentId.slice(0, 7)}`;
  }
  if (target.type === "agent") {
    return `agent:${target.agentId.slice(0, 7)}`;
  }
  const modelSuffix = target.config.model ? `/${target.config.model}` : "";
  return `new-agent:${target.config.provider}${modelSuffix}`;
}

export function formatDurationMs(durationMs: number): string {
  const parts: string[] = [];
  let remainingMs = durationMs;
  const hours = Math.floor(remainingMs / (60 * 60 * 1000));
  if (hours > 0) {
    parts.push(`${hours}h`);
    remainingMs -= hours * 60 * 60 * 1000;
  }
  const minutes = Math.floor(remainingMs / (60 * 1000));
  if (minutes > 0) {
    parts.push(`${minutes}m`);
    remainingMs -= minutes * 60 * 1000;
  }
  const seconds = Math.floor(remainingMs / 1000);
  if (seconds > 0 || parts.length === 0) {
    parts.push(`${seconds}s`);
  }
  return parts.join("");
}

function resolveScheduleTarget(args: {
  targetValue: string | undefined;
  hasExplicitNewAgentOption: boolean;
  createNewAgentTarget: () => ScheduleTarget;
}): ScheduleTarget {
  const { targetValue, hasExplicitNewAgentOption, createNewAgentTarget } = args;
  if (!targetValue) {
    return createNewAgentTarget();
  }

  if (targetValue === "new-agent") {
    return createNewAgentTarget();
  }

  if (hasExplicitNewAgentOption) {
    throw {
      code: "INVALID_TARGET",
      message:
        "--provider/--mode/--thinking/--workspace/--archive-on-finish can only be used with a new-agent target",
      details: "Use --target new-agent or omit --target to create a new agent automation",
    } satisfies CommandError;
  }

  if (targetValue === "self") {
    // COMPAT(scheduleSelfTarget): heartbeat creation moved to `paseo heartbeat create`.
    // Added in v0.2.0; remove after 2027-01-17.
    const currentAgentId = process.env.PASEO_AGENT_ID?.trim();
    if (!currentAgentId) {
      throw {
        code: "INVALID_TARGET",
        message: "--target self requires running inside a Paseo agent",
      } satisfies CommandError;
    }
    return { type: "self", agentId: currentAgentId };
  }

  return { type: "agent", agentId: targetValue };
}

export function parseScheduleCreateInput(
  options: AutomationFlags & {
    prompt: string;
    every?: string;
    cron?: string;
    timezone?: string;
    name?: string;
    target?: string;
    provider?: string;
    mode?: string;
    thinking?: string;
    cwd?: string;
    workspace?: string;
    archiveOnFinish?: boolean;
    host?: string;
    daemonTarget: import("../../utils/daemon-target.js").DaemonTarget;
    maxRuns?: string;
    expiresIn?: string;
    runNow?: boolean;
    deliver?: string;
  },
): CreateScheduleInput {
  const prompt = options.prompt.trim();
  if (!prompt) {
    throw {
      code: "INVALID_PROMPT",
      message: "Automation prompt cannot be empty",
    } satisfies CommandError;
  }

  const cadence =
    parseCadenceFromFlags(options.every, options.cron, options.timezone) ??
    (options.on?.length ? { type: "none" as const } : undefined);
  if (!cadence) {
    throw {
      code: "INVALID_CADENCE",
      message: "Specify exactly one of --every or --cron",
    } satisfies CommandError;
  }

  const runOnCreate = resolveRunOnCreate(options.runNow, cadence.type);
  const target = parseCreateTarget(options);

  const maxRuns =
    options.maxRuns === undefined ? undefined : parsePositiveInt(options.maxRuns, "--max-runs");
  const expiresAt =
    options.expiresIn === undefined
      ? undefined
      : new Date(Date.now() + parseDuration(options.expiresIn)).toISOString();
  return {
    prompt,
    ...(options.on ? { triggers: parseOn(options.on) } : {}),
    cadence,
    target,
    runOnCreate,
    ...(options.name?.trim() ? { name: options.name.trim() } : {}),
    ...(maxRuns !== undefined ? { maxRuns } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...parseCreateDelivery(options.deliver),
  };
}

function parseCreateTarget(
  options: Parameters<typeof parseScheduleCreateInput>[0],
): ScheduleTarget {
  const cwdInput = options.cwd?.trim();
  const workspaceId = parseWorkspaceFlag(options.workspace);
  // A workspace brings its own directory, so --cwd is not needed (not even with --host).
  if (!workspaceId && !options.action) {
    assertCwdForRemoteDaemon(options.daemonTarget, cwdInput);
  }

  const targetValue = options.target?.trim();
  const modeId = options.mode?.trim();
  const thinkingOptionId = options.thinking?.trim();
  if (options.thinking !== undefined && !thinkingOptionId) {
    throw {
      code: "INVALID_THINKING_OPTION",
      message: "--thinking cannot be empty",
    } satisfies CommandError;
  }
  const hasExplicitNewAgentOption =
    options.provider !== undefined ||
    options.mode !== undefined ||
    options.thinking !== undefined ||
    options.workspace !== undefined ||
    options.archiveOnFinish !== undefined;
  const createNewAgentTarget = (): ScheduleTarget =>
    buildNewAgentTarget({
      provider: options.provider,
      workspaceId,
      cwd: cwdInput,
      modeId,
      thinkingOptionId,
      archiveOnFinish: options.archiveOnFinish,
    });
  if (
    options.action &&
    (hasExplicitNewAgentOption || options.cwd !== undefined || options.target !== undefined)
  )
    throw new Error("--action conflicts with agent target options");
  if (
    !options.action &&
    [options.param, options.paramsJson, options.timeout].some((value) => value !== undefined)
  )
    throw new Error("Action parameters require --action");
  return options.action
    ? parseActionTarget(options)
    : resolveScheduleTarget({
        targetValue,
        hasExplicitNewAgentOption,
        createNewAgentTarget,
      });
}

function parseCreateDelivery(deliver: string | undefined): { delivery?: ScheduleDelivery } {
  return deliver === undefined ? {} : { delivery: parseDeliverFlag(deliver) };
}

/** `--deliver <channel:to>`: split on the first colon, so the address may contain colons. */
export function parseDeliverFlag(value: string): ScheduleDelivery {
  const separator = value.indexOf(":");
  const channel = separator === -1 ? "" : value.slice(0, separator).trim();
  const to = separator === -1 ? "" : value.slice(separator + 1).trim();
  if (!channel || !to) {
    throw {
      code: "INVALID_DELIVERY",
      message: "--deliver must be <channel:to> with a non-empty channel and address",
      details: "The channel is an ID registered by a plugin, for example: --deliver chat:general",
    } satisfies CommandError;
  }
  return { channel, to };
}

export function formatDelivery(delivery: ScheduleDelivery | undefined): string | null {
  return delivery ? `${delivery.channel}:${delivery.to}` : null;
}

function assertCwdForRemoteDaemon(
  daemonTarget: import("../../utils/daemon-target.js").DaemonTarget,
  cwd: string | undefined,
): void {
  if (daemonTarget.kind === "endpoint" && !cwd) {
    throw {
      code: "MISSING_CWD",
      message:
        "--cwd is required when --host is specified (the local working directory will not exist on the remote daemon)",
    } satisfies CommandError;
  }
}

function buildNewAgentTarget(params: {
  provider: string | undefined;
  workspaceId: string | undefined;
  cwd: string | undefined;
  modeId: string | undefined;
  thinkingOptionId: string | undefined;
  archiveOnFinish: boolean | undefined;
}): ScheduleTarget {
  const { workspaceId, cwd, modeId, thinkingOptionId, archiveOnFinish } = params;
  const resolvedProviderModel = resolveProviderAndModel({ provider: params.provider });
  return {
    type: "new-agent",
    config: {
      provider: resolvedProviderModel.provider,
      ...(workspaceId ? { workspaceId } : {}),
      // A workspace brings its own directory; without one, the current directory is the default.
      ...(cwd || !workspaceId ? { cwd: cwd ?? process.cwd() } : {}),
      ...(resolvedProviderModel.model ? { model: resolvedProviderModel.model } : {}),
      ...(modeId ? { modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(archiveOnFinish !== undefined ? { archiveOnFinish } : {}),
    },
  };
}

function parseWorkspaceFlag(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw {
      code: "INVALID_WORKSPACE",
      message: "--workspace cannot be empty",
    } satisfies CommandError;
  }
  return trimmed;
}

function resolveRunOnCreate(
  runNow: boolean | undefined,
  _cadenceType: ScheduleCadence["type"],
): boolean {
  return runNow ?? false;
}

export interface ScheduleUpdateOptionsInput extends AutomationFlags {
  clearOn?: boolean;
  clock?: boolean;
  id: string;
  every?: string;
  cron?: string;
  timezone?: string;
  name?: string;
  prompt?: string;
  provider?: string;
  model?: string;
  mode?: string;
  cwd?: string;
  workspace?: string;
  clearWorkspace?: boolean;
  archiveOnFinish?: boolean;
  maxRuns?: string;
  expiresIn?: string;
  clearMaxRuns?: boolean;
  clearExpires?: boolean;
  /** A `<channel:to>` target, or false to clear it (commander's --no-deliver). */
  deliver?: string | false;
}

export function parseScheduleUpdateInput(options: ScheduleUpdateOptionsInput): UpdateScheduleInput {
  const id = options.id.trim();
  if (!id) {
    throw {
      code: "INVALID_SCHEDULE_ID",
      message: "Automation id cannot be empty",
    } satisfies CommandError;
  }

  if (options.clearOn && options.on !== undefined) throw new Error("Use either --on or --clear-on");
  if (options.clock === false && (options.every !== undefined || options.cron !== undefined))
    throw new Error("--no-clock conflicts with --every/--cron");
  const cadence =
    options.clock === false
      ? { type: "none" as const }
      : parseCadenceFromFlags(options.every, options.cron, options.timezone);
  const triggers = parseUpdateTriggers(options);
  const actionConfig = parseActionConfig(options);
  const newAgentConfig = buildNewAgentConfigPatch(options);
  const maxRuns = parseUpdateMaxRuns(options);
  const expiresAt = parseUpdateExpiresAt(options);
  const name = parseUpdateName(options);
  const prompt = parseUpdatePrompt(options);
  const delivery = parseUpdateDelivery(options);

  const fields = [
    name,
    triggers,
    actionConfig,
    prompt,
    cadence,
    newAgentConfig,
    maxRuns,
    expiresAt,
    delivery,
  ];
  if (!fields.some((field) => field !== undefined)) {
    throw {
      code: "NO_UPDATES",
      message: "Specify at least one field to update",
    } satisfies CommandError;
  }

  return {
    id,
    ...(triggers !== undefined ? { triggers } : {}),
    ...(actionConfig !== undefined ? { actionConfig } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(cadence !== undefined ? { cadence } : {}),
    ...(newAgentConfig !== undefined ? { newAgentConfig } : {}),
    ...(maxRuns !== undefined ? { maxRuns } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
  };
}

function parseActionConfig(options: AutomationFlags) {
  if (
    options.action === undefined &&
    options.param === undefined &&
    options.paramsJson === undefined &&
    options.timeout === undefined
  )
    return undefined;
  return ActionConfigSchema.parse({
    ...(options.action !== undefined ? { action: options.action } : {}),
    ...(options.param !== undefined || options.paramsJson !== undefined
      ? { params: parseParams(options) }
      : {}),
    ...(options.timeout !== undefined ? { timeoutMs: parseDuration(options.timeout) } : {}),
  });
}

function parseUpdateTriggers(options: ScheduleUpdateOptionsInput): AutomationTrigger[] | undefined {
  if (options.clearOn) return [];
  if (options.on === undefined) return undefined;
  return parseOn(options.on);
}

function parseUpdateDelivery(
  options: ScheduleUpdateOptionsInput,
): ScheduleDelivery | null | undefined {
  if (options.deliver === undefined) {
    return undefined;
  }
  if (options.deliver === false) {
    return null;
  }
  return parseDeliverFlag(options.deliver);
}

function parseCadenceFromFlags(
  every: string | undefined,
  cron: string | undefined,
  timezone: string | undefined,
): ScheduleCadence | undefined {
  if (every !== undefined && cron !== undefined) {
    throw {
      code: "INVALID_CADENCE",
      message: "Specify at most one of --every or --cron",
    } satisfies CommandError;
  }
  const trimmedTimeZone = parseTimeZoneFlag(timezone);
  if (trimmedTimeZone !== undefined && cron === undefined) {
    throw {
      code: "INVALID_TIME_ZONE",
      message: "--timezone can only be used with --cron",
    } satisfies CommandError;
  }
  if (every !== undefined) {
    return { type: "cron", expression: compileEveryPresetToCron(every) };
  }
  if (cron !== undefined) {
    return {
      type: "cron",
      expression: cron.trim(),
      ...(trimmedTimeZone ? { timezone: trimmedTimeZone } : {}),
    };
  }
  return undefined;
}

export function compileEveryPresetToCron(value: string): string {
  const durationMs = parseDuration(value);
  const cron = everyMsToFiveFieldCron(durationMs);
  if (cron) {
    return cron;
  }

  throw {
    code: "UNREPRESENTABLE_CADENCE",
    message: `${value} cannot be represented faithfully by five-field cron`,
    details: "Use --cron for calendar schedules",
  } satisfies CommandError;
}

function parseTimeZoneFlag(timeZone: string | undefined): string | undefined {
  if (timeZone === undefined) {
    return undefined;
  }
  const trimmed = timeZone.trim();
  if (!trimmed) {
    throw {
      code: "INVALID_TIME_ZONE",
      message: "--timezone cannot be empty",
    } satisfies CommandError;
  }
  return trimmed;
}

function parseUpdateMaxRuns(options: ScheduleUpdateOptionsInput): number | null | undefined {
  if (options.maxRuns !== undefined && options.clearMaxRuns) {
    throw {
      code: "CONFLICTING_MAX_RUNS",
      message: "Use either --max-runs <n> or --no-max-runs, not both",
    } satisfies CommandError;
  }
  if (options.clearMaxRuns) {
    return null;
  }
  if (options.maxRuns !== undefined) {
    return parsePositiveInt(options.maxRuns, "--max-runs");
  }
  return undefined;
}

function parseUpdateExpiresAt(options: ScheduleUpdateOptionsInput): string | null | undefined {
  if (options.expiresIn !== undefined && options.clearExpires) {
    throw {
      code: "CONFLICTING_EXPIRES",
      message: "Use either --expires-in <duration> or --no-expires-in, not both",
    } satisfies CommandError;
  }
  if (options.clearExpires) {
    return null;
  }
  if (options.expiresIn !== undefined) {
    return new Date(Date.now() + parseDuration(options.expiresIn)).toISOString();
  }
  return undefined;
}

function parseUpdateName(options: ScheduleUpdateOptionsInput): string | null | undefined {
  if (options.name === undefined) {
    return undefined;
  }
  const trimmed = options.name.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseUpdatePrompt(options: ScheduleUpdateOptionsInput): string | undefined {
  if (options.prompt === undefined) {
    return undefined;
  }
  const trimmed = options.prompt.trim();
  if (!trimmed) {
    throw {
      code: "INVALID_PROMPT",
      message: "--prompt cannot be empty",
    } satisfies CommandError;
  }
  return trimmed;
}

function buildNewAgentConfigPatch(
  options: ScheduleUpdateOptionsInput,
): UpdateScheduleNewAgentConfig | undefined {
  const patch: UpdateScheduleNewAgentConfig = {};
  if (options.provider !== undefined || options.model !== undefined) {
    const resolved = resolveProviderAndModel({
      provider: options.provider,
      model: options.model,
    });
    patch.provider = resolved.provider;
    if (resolved.model !== undefined) {
      patch.model = resolved.model;
    }
  }
  if (options.mode !== undefined) {
    const trimmed = options.mode.trim();
    patch.modeId = trimmed.length > 0 ? trimmed : null;
  }
  if (options.cwd !== undefined) {
    const trimmed = options.cwd.trim();
    if (!trimmed) {
      throw {
        code: "INVALID_CWD",
        message: "--cwd cannot be empty",
      } satisfies CommandError;
    }
    patch.cwd = trimmed;
  }
  const workspaceId = parseUpdateWorkspace(options);
  if (workspaceId !== undefined) {
    patch.workspaceId = workspaceId;
  }
  if (options.archiveOnFinish !== undefined) {
    patch.archiveOnFinish = options.archiveOnFinish;
  }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

function parseUpdateWorkspace(options: ScheduleUpdateOptionsInput): string | null | undefined {
  if (options.workspace !== undefined && options.clearWorkspace) {
    throw {
      code: "CONFLICTING_WORKSPACE",
      message: "Use either --workspace <id> or --no-workspace, not both",
    } satisfies CommandError;
  }
  if (options.clearWorkspace) {
    return null;
  }
  return parseWorkspaceFlag(options.workspace);
}

function parsePositiveInt(value: string, flag: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw {
      code: "INVALID_INTEGER",
      message: `${flag} must be a positive integer`,
    } satisfies CommandError;
  }
  return parsed;
}

export interface ScheduleRow {
  id: string;
  name: string | null;
  cadence: string;
  target: string;
  // Only schedules that start new agents have one; heartbeats leave it out.
  workspace?: string | null;
  status: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  delivery: string | null;
  triggers?: string;
  action?: string | null;
  pauseReason?: string;
}

export function toScheduleRow(schedule: ScheduleListItem | ScheduleRecord): ScheduleRow {
  return {
    id: schedule.id,
    name: schedule.name,
    cadence: formatCadence(schedule.cadence),
    target: formatTarget(schedule.target),
    ...(schedule.target.type === "new-agent"
      ? { workspace: schedule.target.config.workspaceId ?? null }
      : {}),
    status: schedule.status,
    nextRunAt: schedule.nextRunAt,
    lastRunAt: schedule.lastRunAt,
    delivery: formatDelivery(schedule.delivery),
    triggers: (schedule.triggers ?? [])
      .map((trigger) =>
        trigger.type === "event"
          ? `${String(trigger.source)}:${String(trigger.event)}`
          : trigger.type,
      )
      .join(", "),
    action: schedule.target.type === "action" ? schedule.target.action : null,
    pauseReason: schedule.pauseReason,
  };
}

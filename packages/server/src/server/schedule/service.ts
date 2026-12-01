import type { AutomationSources } from "./automation-sources.js";
import { formatSystemNotificationPrompt } from "../agent/agent-messages/index.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentSessionConfig } from "../agent/agent-sdk-types.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { curateAgentActivity } from "../agent/activity-curator.js";
import { ensureAgentLoaded } from "../agent/agent-loading.js";
import { startAgentRun, type AgentRunController } from "../agent/agent-prompt.js";
import { resolveCreateAgentTitles } from "../agent/create-agent-title.js";
import { type BoundCreateAgentCommand, formatProviderModel } from "../agent/create-agent/create.js";
import { areEquivalentPaths } from "../../utils/path.js";
import { expandUserPath } from "../path-utils.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import { assertWorkspaceAutomationAllowed } from "../workspace-automation-gate.js";
import type { CreatePaseoWorktreeWorkflowResult } from "../worktree-session.js";
import { ScheduleStore } from "./store.js";
import { computeNextRunAt, validateScheduleCadence } from "./cron.js";
import { promptForRun } from "./automation-actions.js";
import { validateAutomationTriggers } from "./automation-triggers.js";
import { ScheduleTargetSchema, TriggerEventSchema } from "@getpaseo/protocol/schedule/types";
import type {
  RunTrigger,
  TriggerEvent,
  ScheduleAction,
  ScheduleTriggerSource,
} from "@getpaseo/protocol/schedule/types";
import { foldFeatureValues } from "../agent/option-controls.js";
import type {
  CreateScheduleInput,
  ScheduleChannel,
  ScheduleDelivery,
  CreateScheduleTarget,
  ScheduleExecutionResult,
  ScheduleNewAgentConfig,
  ScheduleRun,
  ScheduleRunDelivery,
  ScheduleTarget,
  StoredSchedule,
  UpdateScheduleInput,
  UpdateScheduleNewAgentConfig,
} from "@getpaseo/protocol/schedule/types";
import type { FirstAgentContext } from "@getpaseo/protocol/messages";
import type { ChannelDelivery } from "@getpaseo/plugin/server";

const SCHEDULE_TICK_INTERVAL_MS = 1000;

// A run failed because its target no longer exists: the agent was deleted or
// archived, a new-agent cwd was removed, or the workspace the schedule runs in was
// deleted or archived. These are permanent, so the schedule is completed instead of
// retried until it burns down to its expiry.
export class ScheduleTargetGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleTargetGoneError";
  }
}

export class ScheduleNotFoundError extends Error {
  constructor(id: string) {
    super(`Schedule not found: ${id}`);
    this.name = "ScheduleNotFoundError";
  }
}

export class ScheduleStateConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleStateConflictError";
  }
}

function advanceNextRunAtPast(
  cadence: Exclude<StoredSchedule["cadence"], { type: "none" }>,
  nextRunAt: Date,
  now: Date,
): Date {
  let next = nextRunAt;
  while (next.getTime() <= now.getTime()) {
    next = computeNextRunAt(cadence, next);
  }
  return next;
}

function firstRunAt(
  cadence: StoredSchedule["cadence"],
  now: Date,
  runOnCreate: boolean,
): Date | null {
  if (cadence.type === "none") return null;
  return runOnCreate ? now : computeNextRunAt(cadence, now);
}

function trimOptionalName(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildScheduleFireBody(schedule: StoredSchedule, runId: string): string {
  const heading = schedule.name
    ? `Schedule "${schedule.name}" fired (id=${schedule.id}, run=${runId}).`
    : `Schedule fired (id=${schedule.id}, run=${runId}).`;
  return `${heading}\n${promptForRun(schedule, runId)}`;
}

function normalizePrompt(prompt: string): string {
  const trimmed = prompt.trim();
  if (!trimmed) {
    throw new Error("Schedule prompt is required");
  }
  return trimmed;
}

function normalizeDelivery(delivery: ScheduleDelivery): ScheduleDelivery {
  const channel = delivery.channel.trim();
  const to = delivery.to.trim();
  if (!channel) {
    throw new Error("delivery channel cannot be empty");
  }
  if (!to) {
    throw new Error("delivery address cannot be empty");
  }
  return { channel, to };
}

function withDelivery(
  schedule: StoredSchedule,
  delivery: ScheduleDelivery | null | undefined,
): StoredSchedule {
  const { delivery: previous, lastDelivery, ...rest } = schedule;
  const next = delivery ? normalizeDelivery(delivery) : null;
  // The last outcome describes the old target; keep it only while the target is unchanged.
  const unchanged = next !== null && previous?.channel === next.channel && previous.to === next.to;
  return {
    ...rest,
    ...(next ? { delivery: next } : {}),
    ...(unchanged && lastDelivery ? { lastDelivery } : {}),
  };
}

function buildChannelDelivery(
  schedule: StoredSchedule,
  target: ScheduleDelivery,
  run: ScheduleRun,
): ChannelDelivery {
  const succeeded = run.status === "succeeded";
  return {
    to: target.to,
    idempotencyKey: run.id,
    source: {
      kind: "schedule",
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      runId: run.id,
    },
    status: succeeded ? "succeeded" : "failed",
    text: succeeded ? (run.output ?? "") : (run.error ?? "Scheduled run failed"),
    agentId: run.agentId,
  };
}

function applyNewAgentConfig(
  target: Extract<ScheduleTarget, { type: "new-agent" }>,
  patch: UpdateScheduleNewAgentConfig,
): Extract<ScheduleTarget, { type: "new-agent" }> {
  const config = { ...target.config };
  if (patch.provider !== undefined) {
    const trimmed = patch.provider.trim();
    if (!trimmed) {
      throw new Error("provider cannot be empty");
    }
    config.provider = trimmed;
  }
  if (patch.cwd !== undefined) {
    const trimmed = patch.cwd.trim();
    if (!trimmed) {
      throw new Error("cwd cannot be empty");
    }
    config.cwd = trimmed;
  }
  if (patch.model !== undefined) {
    const trimmed = patch.model?.trim();
    if (trimmed) {
      config.model = trimmed;
    } else {
      delete config.model;
    }
  }
  if (patch.modeId !== undefined) {
    const trimmed = patch.modeId?.trim();
    if (trimmed) {
      config.modeId = trimmed;
    } else {
      delete config.modeId;
    }
  }
  if (patch.thinkingOptionId !== undefined) {
    const trimmed = patch.thinkingOptionId?.trim();
    if (trimmed) {
      config.thinkingOptionId = trimmed;
    } else {
      delete config.thinkingOptionId;
    }
  }
  if (patch.archiveOnFinish !== undefined) {
    config.archiveOnFinish = patch.archiveOnFinish;
  }
  if (patch.isolation !== undefined) {
    config.isolation = patch.isolation;
  }
  if (patch.workspaceId === null) {
    delete config.workspaceId;
  } else if (patch.workspaceId !== undefined) {
    const trimmed = patch.workspaceId.trim();
    if (!trimmed) {
      throw new Error("workspaceId cannot be empty");
    }
    config.workspaceId = trimmed;
  }
  return { ...target, config };
}

function assertWorkspaceAllowsIsolation(
  workspaceId: string,
  isolation: ScheduleNewAgentConfig["isolation"],
): void {
  if (isolation === "worktree") {
    throw new Error(
      `A schedule that runs in workspace ${workspaceId} cannot use worktree isolation`,
    );
  }
}

function normalizeMaxRuns(value: number | null | undefined): number | null {
  if (value == null) {
    return null;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("maxRuns must be a positive integer");
  }
  return value;
}

function countCompletedRuns(schedule: StoredSchedule): number {
  return schedule.runs.filter((run) => run.status !== "running").length;
}

function shouldArchiveScheduleRunWorkspace(input: {
  agentId: string | null;
  archiveOnFinish?: boolean;
}): boolean {
  return input.agentId === null || (input.archiveOnFinish ?? true);
}

function shouldCompleteSchedule(schedule: StoredSchedule, now: Date): boolean {
  if (schedule.expiresAt && new Date(schedule.expiresAt).getTime() <= now.getTime()) {
    return true;
  }
  if (schedule.maxRuns == null) {
    return false;
  }
  return countCompletedRuns(schedule) >= schedule.maxRuns;
}

function requireSchedule(schedule: StoredSchedule | null, id: string): StoredSchedule {
  if (!schedule) {
    throw new ScheduleNotFoundError(id);
  }
  return schedule;
}

function completeSchedule(schedule: StoredSchedule, now: Date): StoredSchedule {
  return {
    ...schedule,
    status: "completed",
    nextRunAt: null,
    pausedAt: null,
    updatedAt: now.toISOString(),
  };
}

function mergeScheduleCadenceTimezone(
  current: StoredSchedule["cadence"],
  next: StoredSchedule["cadence"],
): StoredSchedule["cadence"] {
  if (
    current.type === "cron" &&
    next.type === "cron" &&
    next.timezone === undefined &&
    current.timezone !== undefined
  ) {
    return {
      ...next,
      timezone: current.timezone,
    };
  }
  return next;
}

// A repeated create that omits Archive on finish keeps the value saved on the
// schedule, so re-registering it does not undo a choice made in the app.
function mergeArchiveOnFinish(current: ScheduleTarget, next: ScheduleTarget): ScheduleTarget {
  if (
    current.type === "new-agent" &&
    next.type === "new-agent" &&
    next.config.archiveOnFinish === undefined &&
    current.config.archiveOnFinish !== undefined
  ) {
    return {
      ...next,
      config: { ...next.config, archiveOnFinish: current.config.archiveOnFinish },
    };
  }
  return next;
}

function buildRunOutput(params: {
  output: string | null;
  timelineText: string;
  finalText: string;
}): string | null {
  if (params.output && params.output.trim().length > 0) {
    return params.output;
  }
  if (params.finalText.trim().length > 0) {
    return params.finalText.trim();
  }
  if (params.timelineText.trim().length > 0) {
    return params.timelineText.trim();
  }
  return null;
}

type ScheduleAgentManager = Pick<
  AgentRunController,
  | "getAgent"
  | "reloadAgentSession"
  | "reloadStalePluginSession"
  | "tryRunOutOfBand"
  | "hasInFlightRun"
  | "replaceAgentRun"
  | "steerOrReplaceActiveTurn"
  | "streamAgent"
> &
  Pick<
    AgentManager,
    | "createAgentFromRecord"
    | "getRegisteredProviderIds"
    | "hydrateTimelineFromProvider"
    | "resumeAgentFromPersistence"
    | "runAgent"
    | "waitForAgentEvent"
    | "waitForAgentClose"
    | "setDaemonBackgroundWork"
    | "removeDaemonBackgroundWork"
  >;

interface ScheduleWorkspaceCreateInput {
  cwd: string;
  firstAgentContext: FirstAgentContext;
}

export interface ScheduleServiceOptions {
  runAction?: (schedule: StoredSchedule, runId: string) => Promise<ScheduleExecutionResult>;
  validateAction?: (id: string, params: Record<string, unknown>) => Promise<void>;
  listActions?: () => ScheduleAction[];
  listTriggerSources?: () => ScheduleTriggerSource[];
  paseoHome: string;
  logger: Logger;
  agentManager: ScheduleAgentManager;
  agentStorage: AgentStorage;
  createAgent: BoundCreateAgentCommand;
  createDirectoryWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<PersistedWorkspaceRecord>;
  createPaseoWorktreeWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<CreatePaseoWorktreeWorkflowResult>;
  archiveWorkspace: (workspaceId: string) => Promise<void>;
  /** Hands a finished run to the plugin channel named by the schedule; rejects if it failed. */
  deliverToChannel: (channelId: string, delivery: ChannelDelivery) => Promise<void>;
  /** The outbound channels plugins currently offer, for clients choosing a delivery target. */
  listChannels: () => Promise<ScheduleChannel[]>;
  getWorkspace: (workspaceId: string) => Promise<PersistedWorkspaceRecord | null>;
  archiveAgent: (agentId: string) => Promise<void>;
  now?: () => Date;
  runner?: (schedule: StoredSchedule, runId: string) => Promise<ScheduleExecutionResult>;
}

export class ScheduleService {
  sources?: AutomationSources;
  async applySource(
    id: string | undefined,
    input: CreateScheduleInput,
    source: NonNullable<StoredSchedule["source"]>,
    preserveState = false,
  ): Promise<StoredSchedule> {
    validateAutomationTriggers(input.triggers ?? []);
    validateScheduleCadence(input.cadence);
    const fields = {
      name: trimOptionalName(input.name),
      prompt: normalizePrompt(input.prompt),
      target: await this.resolveCreateTarget(input.target),
    };
    const record = { ...this.buildScheduleRecord(input, fields), source, pauseReason: undefined };
    if (!id) {
      id = (await this.list()).find(
        (s) =>
          s.source?.projectKey === source.projectKey &&
          s.source.automationId === source.automationId,
      )?.id;
    }
    if (!id) return this.store.create(record);
    return requireSchedule(
      await this.store.update(id, (current) => {
        const next = {
          ...current,
          ...record,
          runs: current.runs,
          createdAt: current.createdAt,
          lastRunAt: current.lastRunAt,
          lastDelivery: current.lastDelivery,
        };
        if (preserveState)
          Object.assign(next, {
            status: current.status,
            pausedAt: current.pausedAt,
            pauseReason: current.pauseReason,
            nextRunAt: current.nextRunAt,
          });
        else if (current.pauseReason === "rate-limit")
          next.eventRateLimitRunOffset = current.runs.length;
        return next;
      }),
      id,
    );
  }

  private readonly automationOptions: Pick<
    ScheduleServiceOptions,
    "runAction" | "validateAction" | "listActions" | "listTriggerSources"
  >;
  private readonly runFinished = new Set<(id: string) => void>();
  private readonly store: ScheduleStore;
  private readonly logger: Logger;
  private readonly agentManager: ScheduleAgentManager;
  private readonly agentStorage: AgentStorage;
  private readonly createAgent: BoundCreateAgentCommand;
  private readonly createDirectoryWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<PersistedWorkspaceRecord>;
  private readonly createPaseoWorktreeWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<CreatePaseoWorktreeWorkflowResult>;
  private readonly archiveWorkspace: (workspaceId: string) => Promise<void>;
  private readonly deliverToChannel: (
    channelId: string,
    delivery: ChannelDelivery,
  ) => Promise<void>;
  private readonly listChannelsFromPlugins: () => Promise<ScheduleChannel[]>;
  private readonly getWorkspace: (workspaceId: string) => Promise<PersistedWorkspaceRecord | null>;
  private readonly archiveAgent: (agentId: string) => Promise<void>;
  private readonly now: () => Date;
  private readonly runner: (
    schedule: StoredSchedule,
    runId: string,
  ) => Promise<ScheduleExecutionResult>;
  private readonly runningScheduleIds = new Set<string>();
  private readonly heartbeatStops = new Map<string, () => Promise<void>>();
  private recovering = false;
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ScheduleServiceOptions) {
    this.automationOptions = options;
    this.logger = options.logger.child({ module: "schedule-service" });
    this.agentManager = options.agentManager;
    this.store = new ScheduleStore(
      join(options.paseoHome, "schedules"),
      this.logger,
      (schedule, change) => this.syncHeartbeat(schedule, change),
    );
    this.agentStorage = options.agentStorage;
    this.createAgent = options.createAgent;
    this.createDirectoryWorkspace = options.createDirectoryWorkspace;
    this.createPaseoWorktreeWorkspace = options.createPaseoWorktreeWorkspace;
    this.archiveWorkspace = options.archiveWorkspace;
    this.deliverToChannel = options.deliverToChannel;
    this.listChannelsFromPlugins = options.listChannels;
    this.getWorkspace = options.getWorkspace;
    this.archiveAgent = options.archiveAgent;
    this.now = options.now ?? (() => new Date());
    this.runner = options.runner ?? ((schedule, runId) => this.executeSchedule(schedule, runId));
  }

  async start(): Promise<void> {
    if (this.tickTimer) {
      return;
    }
    this.recovering = true;
    try {
      await this.recoverInterruptedRuns();
      await this.sweepOrphanedSchedules();
    } finally {
      this.recovering = false;
    }
    for (const schedule of await this.store.list()) {
      this.syncHeartbeat(schedule, "write");
    }
    const timer = setInterval(() => {
      void this.tick().catch((error) => {
        this.logger.error({ err: error }, "Failed to process schedule tick");
      });
    }, SCHEDULE_TICK_INTERVAL_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.tickTimer = timer;
  }

  async stop(): Promise<void> {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  async create(input: CreateScheduleInput): Promise<StoredSchedule> {
    validateAutomationTriggers(input.triggers ?? []);
    const prompt = normalizePrompt(input.prompt);
    validateScheduleCadence(input.cadence);
    return this.createScheduleRecord(input, {
      name: trimOptionalName(input.name),
      prompt,
      target: await this.resolveCreateTarget(input.target),
    });
  }

  private async createScheduleRecord(
    input: CreateScheduleInput,
    fields: { name: string | null; prompt: string; target: ScheduleTarget },
  ): Promise<StoredSchedule> {
    return this.store.create(this.buildScheduleRecord(input, fields));
  }

  private buildScheduleRecord(
    input: CreateScheduleInput,
    fields: { name: string | null; prompt: string; target: ScheduleTarget },
  ): Omit<StoredSchedule, "id"> {
    const now = this.now();
    const runOnCreate = input.runOnCreate ?? input.cadence.type === "every";
    const nextRunAt = firstRunAt(input.cadence, now, runOnCreate);
    return {
      ...(input.triggers ? { triggers: input.triggers } : {}),
      ...(input.eventRateLimit ? { eventRateLimit: input.eventRateLimit } : {}),
      ...(input.delivery ? { delivery: normalizeDelivery(input.delivery) } : {}),
      name: fields.name,
      prompt: fields.prompt,
      cadence: input.cadence,
      target: fields.target,
      status: "active",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      nextRunAt: nextRunAt?.toISOString() ?? null,
      lastRunAt: null,
      pausedAt: null,
      expiresAt: input.expiresAt ?? null,
      maxRuns: normalizeMaxRuns(input.maxRuns),
      runs: [],
    };
  }

  // Idempotent create for the MCP write path: repeating a create with the same
  // name and target (e.g. babysit-pr re-registering its heartbeat) refreshes the
  // existing non-completed schedule in place instead of minting a duplicate.
  async createOrReplace(input: CreateScheduleInput): Promise<StoredSchedule> {
    validateAutomationTriggers(input.triggers ?? []);
    const name = trimOptionalName(input.name);
    const prompt = normalizePrompt(input.prompt);
    validateScheduleCadence(input.cadence);
    // Resolve before matching: the identity compares the stored form of the target.
    const inputTarget = await this.resolveCreateTarget(input.target);
    if (name === null) {
      return this.createScheduleRecord(input, { name, prompt, target: inputTarget });
    }

    return this.store.upsertByNameAndTarget(name, inputTarget, {
      create: async () => {
        return this.buildScheduleRecord(input, { name, prompt, target: inputTarget });
      },
      update: async (current) => {
        const now = this.now();
        const cadence = mergeScheduleCadenceTimezone(current.cadence, input.cadence);
        const runOnCreate = input.runOnCreate ?? cadence.type === "every";
        const nextRunAt = firstRunAt(cadence, now, runOnCreate);
        return {
          ...withDelivery(current, input.delivery),
          triggers: input.triggers,
          pauseReason: undefined,
          name,
          prompt,
          cadence,
          target: mergeArchiveOnFinish(current.target, inputTarget),
          status: "active",
          pausedAt: null,
          nextRunAt: nextRunAt?.toISOString() ?? null,
          expiresAt: input.expiresAt ?? null,
          maxRuns: normalizeMaxRuns(input.maxRuns),
          updatedAt: now.toISOString(),
        };
      },
    });
  }

  async list(): Promise<StoredSchedule[]> {
    return this.store.list();
  }

  async inspect(id: string): Promise<StoredSchedule> {
    const schedule = await this.store.get(id);
    return requireSchedule(schedule, id);
  }

  async listChannels(): Promise<ScheduleChannel[]> {
    return this.listChannelsFromPlugins();
  }

  listActions(): ScheduleAction[] {
    return this.automationOptions.listActions?.() ?? [];
  }
  listTriggerSources(): ScheduleTriggerSource[] {
    return this.automationOptions.listTriggerSources?.() ?? [];
  }
  isRunning(id: string): boolean {
    return this.runningScheduleIds.has(id);
  }
  subscribeRunFinished(listener: (id: string) => void): () => void {
    this.runFinished.add(listener);
    return () => this.runFinished.delete(listener);
  }

  async runForTrigger(id: string, trigger: RunTrigger): Promise<void> {
    if (this.isRunning(id))
      throw new ScheduleStateConflictError(`Schedule ${id} is already running`);
    this.runningScheduleIds.add(id);
    try {
      const schedule = await this.inspect(id);
      if (schedule.status !== "active") return;
      if (shouldCompleteSchedule(schedule, this.now())) {
        await this.store.update(id, (current) => completeSchedule(current, this.now()));
        return;
      }
      await this.runSchedule(schedule, this.now(), { manual: true, trigger });
    } finally {
      this.runningScheduleIds.delete(id);
    }
  }

  async logs(id: string): Promise<ScheduleRun[]> {
    const schedule = await this.inspect(id);
    return [...schedule.runs].sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  }

  async pause(id: string, reason?: string, overwriteReason = false): Promise<StoredSchedule> {
    const paused = await this.store.update(id, (schedule) => {
      if (schedule.status === "completed") {
        if (reason?.startsWith("source-")) return schedule;
        throw new ScheduleStateConflictError(`Schedule ${id} is already completed`);
      }
      if (schedule.status === "paused" && !overwriteReason) {
        return schedule;
      }
      const now = this.now();
      return {
        ...schedule,
        status: "paused" as const,
        pauseReason: reason,
        nextRunAt: null,
        pausedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
    });
    return requireSchedule(paused, id);
  }

  async resume(id: string, approvedSource = false): Promise<StoredSchedule> {
    if (!approvedSource && (await this.inspect(id)).source)
      throw new Error("Use source enable --fingerprint to resume a project automation");
    const resumed = await this.store.update(id, (schedule) => {
      if (schedule.status === "completed") {
        throw new ScheduleStateConflictError(`Schedule ${id} is already completed`);
      }
      if (schedule.status === "active") {
        return schedule;
      }
      const now = this.now();
      return {
        ...schedule,
        status: "active" as const,
        pauseReason: undefined,
        ...(schedule.pauseReason === "rate-limit"
          ? { eventRateLimitRunOffset: schedule.runs.length }
          : {}),
        pausedAt: null,
        nextRunAt: computeNextRunAt(schedule.cadence, now)?.toISOString() ?? null,
        updatedAt: now.toISOString(),
      };
    });
    return requireSchedule(resumed, id);
  }

  async update(input: UpdateScheduleInput): Promise<StoredSchedule> {
    if ((await this.inspect(input.id)).source) throw new Error("Edit paseo.json or use source set");
    if (input.triggers !== undefined) validateAutomationTriggers(input.triggers);
    if (input.actionConfig === undefined) return this.updateRecord(input);
    // Validate outside the store lock; retry if another action patch wins meanwhile.
    for (;;) {
      const previous = (await this.inspect(input.id)).target;
      const target = this.mergeActionConfig(previous, input.actionConfig);
      if (!isDeepStrictEqual(previous, target)) await this.resolveCreateTarget(target);
      const updated = await this.updateRecord(input, { previous, target });
      if (updated) return updated;
    }
  }

  private mergeActionConfig(
    target: ScheduleTarget,
    patch: NonNullable<UpdateScheduleInput["actionConfig"]>,
  ): ScheduleTarget {
    if (target.type !== "action") throw new Error("Action parameters require an action target");
    const merged = { ...target, ...patch };
    if (merged.timeoutMs === null) delete merged.timeoutMs;
    return ScheduleTargetSchema.parse(merged);
  }

  private async updateRecord(input: UpdateScheduleInput): Promise<StoredSchedule>;
  private async updateRecord(
    input: UpdateScheduleInput,
    action: { previous: ScheduleTarget; target: ScheduleTarget },
  ): Promise<StoredSchedule | null>;
  private async updateRecord(
    input: UpdateScheduleInput,
    action?: { previous: ScheduleTarget; target: ScheduleTarget },
  ): Promise<StoredSchedule | null> {
    let retry = false;
    const next = await this.store.update(input.id, async (schedule) => {
      if (action && !isDeepStrictEqual(schedule.target, action.previous)) {
        retry = true;
        return schedule;
      }
      const now = this.now();
      let updated: StoredSchedule = schedule;
      if (input.triggers !== undefined) updated = { ...updated, triggers: input.triggers };
      if (input.eventRateLimit !== undefined)
        updated = { ...updated, eventRateLimit: input.eventRateLimit ?? undefined };
      if (action) updated = { ...updated, target: action.target };

      if (input.prompt !== undefined) {
        updated = { ...updated, prompt: normalizePrompt(input.prompt) };
      }

      if (input.name !== undefined) {
        updated = { ...updated, name: trimOptionalName(input.name) };
      }

      if (input.cadence !== undefined) {
        const cadence = mergeScheduleCadenceTimezone(updated.cadence, input.cadence);
        validateScheduleCadence(cadence);
        const nextRunAt =
          updated.status === "active"
            ? (computeNextRunAt(cadence, now)?.toISOString() ?? null)
            : null;
        updated = { ...updated, cadence, nextRunAt };
      }

      if (input.newAgentConfig !== undefined) {
        if (updated.target.type !== "new-agent") {
          throw new Error("new-agent config updates are only valid for new-agent target schedules");
        }
        const patchedTarget = await this.applyNewAgentConfigPatch(
          updated.target,
          input.newAgentConfig,
        );
        updated = {
          ...updated,
          target: patchedTarget,
        };
      }

      if (input.maxRuns !== undefined) {
        updated = { ...updated, maxRuns: normalizeMaxRuns(input.maxRuns) };
      }

      if (input.expiresAt !== undefined) {
        updated = { ...updated, expiresAt: input.expiresAt };
      }

      if (input.delivery !== undefined) {
        updated = withDelivery(updated, input.delivery);
      }

      return { ...updated, updatedAt: now.toISOString() };
    });
    return retry ? null : requireSchedule(next, input.id);
  }

  async delete(id: string, fromSource = false): Promise<void> {
    await this.store.delete(id, (schedule) => {
      if (!fromSource && schedule?.source) {
        throw new Error("Use source forget to delete a project automation");
      }
    });
  }

  private syncHeartbeat(schedule: StoredSchedule, change: "write" | "delete"): void {
    if (schedule.target.type !== "agent") {
      return;
    }
    const { agentId } = schedule.target;
    const { id, name, createdAt } = schedule;
    if (change === "delete" || schedule.status !== "active") {
      this.heartbeatStops.delete(id);
      this.agentManager.removeDaemonBackgroundWork({ agentId, namespace: "heartbeat", id });
      return;
    }
    if (this.recovering) {
      return;
    }
    let stop = this.heartbeatStops.get(id);
    if (!stop) {
      const stopHeartbeat = () =>
        this.store.delete(id, (current) => {
          // A queued Stop can reach the store after a pause and resume replaced its row.
          if (
            current?.status !== "active" ||
            current.target.type !== "agent" ||
            current.target.agentId !== agentId ||
            this.heartbeatStops.get(id) !== stopHeartbeat
          ) {
            throw new ScheduleStateConflictError("Background work is no longer available to stop");
          }
        });
      this.heartbeatStops.set(id, stopHeartbeat);
      stop = stopHeartbeat;
    }
    this.agentManager.setDaemonBackgroundWork({
      agentId,
      namespace: "heartbeat",
      id,
      kind: "heartbeat",
      countsAsRunning: false,
      description: name,
      startedAt: createdAt,
      stop,
    });
  }

  async completeForAgent(agentId: string): Promise<number> {
    const now = this.now();
    const schedules = await this.store.list();
    const matches = schedules.filter(
      (schedule) =>
        schedule.target.type === "agent" &&
        schedule.target.agentId === agentId &&
        schedule.status !== "completed",
    );
    const results = await Promise.allSettled(
      matches.map((schedule) => this.completeScheduleForAgent(schedule.id, agentId, now)),
    );
    let completed = 0;
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled" && result.value) {
        completed += 1;
      } else if (result.status === "rejected") {
        this.logger.warn(
          {
            err: result.reason,
            scheduleId: matches[index].id,
            agentId,
          },
          "Failed to complete schedule for archived agent; continuing",
        );
      }
    }
    return completed;
  }

  private async completeScheduleForAgent(
    scheduleId: string,
    agentId: string,
    now: Date,
  ): Promise<boolean> {
    let completed = false;
    const updated = await this.store.update(scheduleId, (schedule) => {
      if (
        schedule.target.type !== "agent" ||
        schedule.target.agentId !== agentId ||
        schedule.status === "completed"
      ) {
        return schedule;
      }
      completed = true;
      return completeSchedule(schedule, now);
    });
    requireSchedule(updated, scheduleId);
    return completed;
  }

  async runOnce(id: string, event?: TriggerEvent): Promise<StoredSchedule> {
    if (event) {
      TriggerEventSchema.parse(event);
      if (Buffer.byteLength(JSON.stringify(event.data ?? {})) > 16_384)
        throw new Error("Event data exceeds 16KB");
    }
    const schedule = await this.inspect(id);
    if (schedule.source && schedule.status !== "active")
      throw new Error("Use source enable --fingerprint before running this automation");
    if (schedule.status === "completed") {
      throw new ScheduleStateConflictError(`Schedule ${id} is already completed`);
    }
    if (this.runningScheduleIds.has(id)) {
      throw new ScheduleStateConflictError(`Schedule ${id} is already running`);
    }
    await this.runSchedule(schedule, this.now(), {
      manual: true,
      trigger: { type: "manual", ...(event ? { event } : {}) },
    });
    return this.inspect(id);
  }

  async tick(): Promise<void> {
    const now = this.now();
    const schedules = await this.store.list();
    for (const schedule of schedules) {
      if (schedule.status !== "active") {
        continue;
      }
      if (this.runningScheduleIds.has(schedule.id)) {
        continue;
      }
      if (shouldCompleteSchedule(schedule, now)) {
        await this.completeScheduleIfDue(schedule.id, now);
        continue;
      }
      if (!schedule.nextRunAt || new Date(schedule.nextRunAt).getTime() > now.getTime()) {
        continue;
      }
      await this.runSchedule(schedule, now);
    }
  }

  private async completeScheduleIfDue(scheduleId: string, now: Date): Promise<void> {
    await this.store.update(scheduleId, (schedule) => {
      if (schedule.status !== "active" || !shouldCompleteSchedule(schedule, now)) {
        return schedule;
      }
      return completeSchedule(schedule, now);
    });
  }

  private async recoverInterruptedRuns(): Promise<void> {
    const schedules = await this.store.list();
    const now = this.now();
    await Promise.all(
      schedules.map((schedule) => this.recoverInterruptedSchedule(schedule.id, now)),
    );
  }

  private async recoverInterruptedSchedule(scheduleId: string, now: Date): Promise<void> {
    // A run that created its own workspace archives that workspace. A run inside the
    // schedule's workspaceId only has an agent to archive: run.workspaceId is set exactly
    // when the run created the workspace, so recovery never reads the config's workspaceId
    // (it may have been rebound since the run started).
    const interruptedRuns: Array<{
      workspaceId: string | null;
      agentId: string | null;
      runId: string;
    }> = [];
    await this.store.update(scheduleId, (current) => {
      let updated = { ...current };
      let dirty = false;

      const runningIndex = updated.runs.findIndex((run) => run.status === "running");
      if (runningIndex !== -1) {
        const runs = [...updated.runs];
        const runningRun = runs[runningIndex];
        if (updated.target.type === "new-agent") {
          const archiveOnFinish = updated.target.config.archiveOnFinish;
          if (
            runningRun.workspaceId &&
            shouldArchiveScheduleRunWorkspace({ agentId: runningRun.agentId, archiveOnFinish })
          ) {
            interruptedRuns.push({
              workspaceId: runningRun.workspaceId,
              agentId: runningRun.agentId,
              runId: runningRun.id,
            });
          } else if (!runningRun.workspaceId && runningRun.agentId && (archiveOnFinish ?? true)) {
            interruptedRuns.push({
              workspaceId: null,
              agentId: runningRun.agentId,
              runId: runningRun.id,
            });
          }
        }
        runs[runningIndex] = {
          ...runningRun,
          status: "failed",
          endedAt: now.toISOString(),
          error: "Daemon restarted before the scheduled run completed",
        };
        updated = { ...updated, runs };
        dirty = true;
      }

      if (
        (updated.status === "active" || runningIndex !== -1) &&
        shouldCompleteSchedule(updated, now)
      ) {
        return completeSchedule(updated, now);
      }

      if (
        updated.status === "active" &&
        updated.nextRunAt &&
        new Date(updated.nextRunAt).getTime() <= now.getTime()
      ) {
        if (updated.cadence.type === "none") return { ...updated, nextRunAt: null };
        let nextRunAt = computeNextRunAt(updated.cadence, new Date(updated.nextRunAt));
        while (nextRunAt.getTime() <= now.getTime()) {
          nextRunAt = computeNextRunAt(updated.cadence, nextRunAt);
        }
        updated = { ...updated, nextRunAt: nextRunAt?.toISOString() ?? null };
        dirty = true;
      }

      if (dirty) {
        return { ...updated, updatedAt: now.toISOString() };
      }
      return current;
    });
    const interrupted = interruptedRuns[0];
    if (!interrupted) {
      return;
    }
    try {
      if (interrupted.workspaceId) {
        await this.archiveWorkspace(interrupted.workspaceId);
      } else if (interrupted.agentId) {
        await this.archiveAgent(interrupted.agentId);
      }
    } catch (error) {
      this.logger.warn(
        {
          err: error,
          agentId: interrupted.agentId,
          workspaceId: interrupted.workspaceId,
          scheduleId,
          runId: interrupted.runId,
        },
        "Failed to archive interrupted scheduled run after daemon restart",
      );
    }
  }

  // Orphaned agent-target schedules (agent deleted while the daemon was down, or
  // archived before completeForAgent existed) can never fire successfully. Complete
  // them on startup so they stop ticking and surface as ended in the UI.
  private async sweepOrphanedSchedules(): Promise<void> {
    const now = this.now();
    const schedules = await this.store.list();
    await Promise.all(schedules.map((schedule) => this.sweepOrphanedSchedule(schedule.id, now)));
  }

  private async sweepOrphanedSchedule(scheduleId: string, now: Date): Promise<void> {
    await this.store.update(scheduleId, async (schedule) => {
      if (schedule.target.type !== "agent" || schedule.status === "completed") {
        return schedule;
      }
      const record = await this.agentStorage.get(schedule.target.agentId);
      if (record && !record.archivedAt) {
        return schedule;
      }
      return completeSchedule(schedule, now);
    });
  }

  private async runSchedule(
    schedule: StoredSchedule,
    now: Date,
    options?: { manual?: boolean; trigger?: RunTrigger },
  ): Promise<void> {
    const manual = options?.manual === true;
    // Reserve before store I/O; persisted history cannot prove a run is still alive.
    this.runningScheduleIds.add(schedule.id);
    try {
      let runId: string;
      let scheduleWithRun: StoredSchedule;
      if (manual) {
        runId = randomUUID();
        const runningRun: ScheduleRun = {
          id: runId,
          trigger: options?.trigger ?? { type: "manual" },
          scheduledFor: now.toISOString(),
          startedAt: now.toISOString(),
          endedAt: null,
          status: "running",
          agentId: null,
          output: null,
          error: null,
        };
        scheduleWithRun = await this.appendRunningRun(schedule.id, runningRun);
      } else {
        const claimed = await this.claimDueRun(schedule.id, now);
        if (!claimed) {
          return;
        }
        ({ schedule: scheduleWithRun, runId } = claimed);
      }

      let finished: StoredSchedule | null;
      try {
        const result = await this.runner(scheduleWithRun, runId);
        finished = await this.finishRun({
          scheduleId: schedule.id,
          runId,
          status: "succeeded",
          agentId: result.agentId,
          output: result.output,
          error: null,
          targetGone: false,
          manual,
        });
      } catch (error) {
        finished = await this.finishRun({
          scheduleId: schedule.id,
          runId,
          status: "failed",
          agentId: null,
          output: null,
          error: error instanceof Error ? error.message : String(error),
          targetGone: error instanceof ScheduleTargetGoneError,
          manual,
        });
      }
      if (finished) {
        await this.deliverRun(finished, runId);
      }
    } finally {
      this.runningScheduleIds.delete(schedule.id);
      for (const listener of this.runFinished) listener(schedule.id);
    }
  }

  // Runs after the outcome is stored, so a delivery failure can only mark the run's delivery
  // record, never its status. No retries: the channel gets one attempt per run.
  private async deliverRun(schedule: StoredSchedule, runId: string): Promise<void> {
    const target = schedule.delivery;
    const run = schedule.runs.find((candidate) => candidate.id === runId);
    if (!target || !run) {
      return;
    }
    let record: ScheduleRunDelivery;
    try {
      await this.deliverToChannel(target.channel, buildChannelDelivery(schedule, target, run));
      record = { status: "delivered", at: this.now().toISOString() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        { err: error, scheduleId: schedule.id, runId, channel: target.channel },
        "Failed to deliver scheduled run result",
      );
      record = { status: "failed", at: this.now().toISOString(), error: message };
    }
    try {
      await this.store.update(schedule.id, (current) => ({
        ...current,
        ...(current.delivery ? { lastDelivery: { ...record, runId } } : {}),
        runs: current.runs.map((candidate) =>
          candidate.id === runId ? { ...candidate, delivery: record } : candidate,
        ),
      }));
    } catch (error) {
      this.logger.warn(
        { err: error, scheduleId: schedule.id, runId },
        "Failed to record scheduled run delivery",
      );
    }
  }

  private async claimDueRun(
    scheduleId: string,
    now: Date,
  ): Promise<{ schedule: StoredSchedule; runId: string } | null> {
    let claimed: { schedule: StoredSchedule; runId: string } | null = null;
    await this.store.update(scheduleId, (schedule) => {
      if (
        schedule.status !== "active" ||
        schedule.cadence.type === "none" ||
        !schedule.nextRunAt ||
        shouldCompleteSchedule(schedule, now) ||
        new Date(schedule.nextRunAt).getTime() > now.getTime()
      ) {
        return schedule;
      }

      const scheduledFor = schedule.nextRunAt;
      const isFinalRun =
        schedule.maxRuns !== null && countCompletedRuns(schedule) + 1 >= schedule.maxRuns;
      const nextRunAt = isFinalRun
        ? null
        : advanceNextRunAtPast(
            schedule.cadence,
            computeNextRunAt(schedule.cadence, new Date(scheduledFor)),
            now,
          ).toISOString();

      // Claim the due slot and advance its cursor in the same serialized update.
      // A tick can hold a stale list while another tick finishes this schedule.
      const runId = randomUUID();
      const runningRun: ScheduleRun = {
        id: runId,
        scheduledFor,
        trigger: { type: "clock" },
        startedAt: now.toISOString(),
        endedAt: null,
        status: "running",
        agentId: null,
        output: null,
        error: null,
      };
      const updated: StoredSchedule = {
        ...schedule,
        nextRunAt,
        updatedAt: now.toISOString(),
        runs: [...schedule.runs, runningRun],
      };
      claimed = { schedule: updated, runId };
      return updated;
    });
    return claimed;
  }

  private async appendRunningRun(
    scheduleId: string,
    runningRun: ScheduleRun,
  ): Promise<StoredSchedule> {
    const updated = await this.store.update(scheduleId, (schedule) => ({
      ...schedule,
      updatedAt: runningRun.startedAt,
      runs: [...schedule.runs, runningRun],
    }));
    return requireSchedule(updated, scheduleId);
  }

  private async finishRun(params: {
    scheduleId: string;
    runId: string;
    status: "succeeded" | "failed";
    agentId: string | null;
    output: string | null;
    error: string | null;
    targetGone: boolean;
    manual: boolean;
  }): Promise<StoredSchedule | null> {
    // A Stop can delete the schedule while its already launched turn is still running.
    return this.store.update(params.scheduleId, (schedule) => {
      const now = this.now();
      const completedRuns = schedule.runs.map((run) =>
        run.id === params.runId
          ? {
              ...run,
              status: params.status,
              endedAt: now.toISOString(),
              agentId: params.agentId ?? run.agentId,
              output: params.output,
              error: params.error,
            }
          : run,
      );
      let updated: StoredSchedule = {
        ...schedule,
        runs: completedRuns,
        lastRunAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };

      if (params.targetGone) {
        // The target is permanently gone; retrying only burns the schedule down to
        // its expiry, so complete it now regardless of manual/scheduled origin.
        updated = completeSchedule(updated, now);
      } else if (updated.status === "completed") {
        // Completed concurrently (e.g. the target agent was archived mid-run);
        // record the run outcome but leave the schedule terminal — don't advance.
      } else if (
        params.manual &&
        completedRuns.find((run) => run.id === params.runId)?.trigger?.type !== "event"
      ) {
        // Manual one-shot runs do not advance the cadence or recompute completion.
      } else if (shouldCompleteSchedule(updated, now)) {
        updated = completeSchedule(updated, now);
      } else if (updated.status === "paused") {
        updated = {
          ...updated,
          nextRunAt: null,
        };
      } else if (updated.cadence.type !== "none") {
        // A final slot has no successor until its run limit is raised or cleared.
        // Every runner invocation has a recorded run with this id.
        const finishedRun = completedRuns.find((run) => run.id === params.runId)!;
        const nextRunAt = updated.nextRunAt
          ? new Date(updated.nextRunAt)
          : computeNextRunAt(updated.cadence, new Date(finishedRun.scheduledFor));
        // Move an overdue cursor past a long run without advancing a future one twice.
        updated = {
          ...updated,
          nextRunAt: advanceNextRunAtPast(updated.cadence, nextRunAt, now).toISOString(),
        };
      }

      return updated;
    });
  }

  // workspaceId is the workspace the run created; null when the run uses the schedule's
  // own workspaceId.
  private async recordRunWorkspace(params: {
    scheduleId: string;
    runId: string;
    workspaceId: string | null;
    agentId: string | null;
  }): Promise<void> {
    const updatedSchedule = await this.store.update(params.scheduleId, (schedule) => ({
      ...schedule,
      updatedAt: this.now().toISOString(),
      runs: schedule.runs.map((run) =>
        run.id === params.runId && run.status === "running"
          ? {
              ...run,
              workspaceId: params.workspaceId,
              agentId: params.agentId,
            }
          : run,
      ),
    }));
    requireSchedule(updatedSchedule, params.scheduleId);
  }

  private runAction(schedule: StoredSchedule, runId: string): Promise<ScheduleExecutionResult> {
    if (!this.automationOptions.runAction) throw new Error("Action execution is unavailable");
    return this.automationOptions.runAction(schedule, runId);
  }

  private async executeSchedule(
    schedule: StoredSchedule,
    runId: string,
  ): Promise<ScheduleExecutionResult> {
    if (schedule.target.type === "action") return this.runAction(schedule, runId);
    if (schedule.target.type === "agent") {
      const wrappedPrompt = formatSystemNotificationPrompt(buildScheduleFireBody(schedule, runId));
      const record = await this.agentStorage.get(schedule.target.agentId);
      if (!record) {
        throw new ScheduleTargetGoneError(`Agent ${schedule.target.agentId} no longer exists`);
      }
      if (record.archivedAt) {
        throw new ScheduleTargetGoneError(`Agent ${schedule.target.agentId} is archived`);
      }

      const agent = await ensureAgentLoaded(schedule.target.agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.logger,
      });
      if (this.agentManager.hasInFlightRun(agent.id)) {
        throw new Error(`Agent ${agent.id} already has an active run`);
      }
      await startAgentRun(this.agentManager, agent.id, wrappedPrompt, this.logger, {
        replaceRunning: true,
        activeTurnBehavior: "steer",
      });
      const waitResult = await this.agentManager.waitForAgentEvent(agent.id, {
        waitForActive: true,
      });
      if (waitResult.permission) {
        throw new Error(`Scheduled agent ${agent.id} is waiting for permission`);
      }
      if (waitResult.status === "error") {
        throw new Error(waitResult.lastMessage ?? `Scheduled agent ${agent.id} failed`);
      }
      return {
        agentId: agent.id,
        output: buildRunOutput({
          output: null,
          timelineText: "",
          finalText: waitResult.lastMessage ?? "",
        }),
      };
    }

    const config = schedule.target.type === "new-agent" ? schedule.target.config : null;
    if (!config) {
      throw new Error(`Schedule ${schedule.id} target changed during execution`);
    }
    const boundWorkspace = config.workspaceId
      ? await this.requireBoundWorkspace(config.workspaceId)
      : null;
    await this.assertNewAgentCwdDirectory(boundWorkspace?.cwd ?? config.cwd);
    let ownedWorkspace: PersistedWorkspaceRecord | null = null;
    let agentId: string | null = null;
    try {
      if (!boundWorkspace) {
        ownedWorkspace = await this.createScheduleRunWorkspace(config, schedule.prompt);
        await this.recordRunWorkspace({
          scheduleId: schedule.id,
          runId,
          workspaceId: ownedWorkspace.workspaceId,
          agentId: null,
        });
      }
      const workspace = boundWorkspace ?? ownedWorkspace!;
      const runConfig = { ...config, cwd: workspace.cwd };
      const created = await this.createAgent({
        kind: "mcp",
        provider: formatScheduleProviderModel(runConfig),
        config: buildScheduleAgentConfig(runConfig),
        cwd: workspace.cwd,
        workspaceId: workspace.workspaceId,
        title: resolveScheduleAgentTitle(config, schedule.prompt),
        labels: {
          "paseo.schedule-id": schedule.id,
          "paseo.schedule-run": runId,
        },
        mode: config.modeId,
        thinking: config.thinkingOptionId,
        unattended: true,
        promptFailure: "return-error",
        notifyOnFinish: false,
      });
      const agent = created.snapshot;
      agentId = agent.id;
      await this.recordRunWorkspace({
        scheduleId: schedule.id,
        runId,
        workspaceId: ownedWorkspace?.workspaceId ?? null,
        agentId,
      });
      if (created.initialPromptError) {
        throw created.initialPromptError;
      }
      return await this.runScheduledAgent(agent.id, promptForRun(schedule, runId));
    } finally {
      await this.archiveFinishedRun({
        scheduleId: schedule.id,
        runId,
        agentId,
        archiveOnFinish: config.archiveOnFinish,
        ownedWorkspace,
        boundWorkspace,
      });
    }
  }

  private async runScheduledAgent(
    agentId: string,
    prompt: string,
  ): Promise<ScheduleExecutionResult> {
    const result = await this.agentManager.runAgent(agentId, prompt);
    const waitResult = await this.agentManager.waitForAgentEvent(agentId, {
      waitForActive: true,
    });
    if (result.canceled) {
      throw new Error(`Scheduled agent ${agentId} was canceled`);
    }
    if (waitResult.permission) {
      throw new Error(`Scheduled agent ${agentId} is waiting for permission`);
    }
    if (waitResult.status === "error") {
      throw new Error(waitResult.lastMessage ?? `Scheduled agent ${agentId} failed`);
    }
    const timelineText = curateAgentActivity(result.timeline);
    return {
      agentId,
      output: buildRunOutput({
        output: waitResult.lastMessage ?? null,
        timelineText,
        finalText: result.finalText,
      }),
    };
  }

  private async archiveFinishedRun(params: {
    scheduleId: string;
    runId: string;
    agentId: string | null;
    archiveOnFinish: boolean | undefined;
    ownedWorkspace: PersistedWorkspaceRecord | null;
    boundWorkspace: PersistedWorkspaceRecord | null;
  }): Promise<void> {
    const { scheduleId, runId, agentId, archiveOnFinish, ownedWorkspace, boundWorkspace } = params;
    if (ownedWorkspace && shouldArchiveScheduleRunWorkspace({ agentId, archiveOnFinish })) {
      try {
        await this.archiveWorkspace(ownedWorkspace.workspaceId);
      } catch (error) {
        this.logger.warn(
          { err: error, agentId, workspaceId: ownedWorkspace.workspaceId, scheduleId, runId },
          "Failed to archive scheduled workspace after run",
        );
      }
    } else if (boundWorkspace && agentId !== null && (archiveOnFinish ?? true)) {
      // The schedule's workspace outlives every run; only this run's agent is archived.
      try {
        await this.archiveAgent(agentId);
      } catch (error) {
        this.logger.warn(
          { err: error, agentId, workspaceId: boundWorkspace.workspaceId, scheduleId, runId },
          "Failed to archive scheduled agent after run",
        );
      }
    }
  }

  private async resolveCreateTarget(target: CreateScheduleTarget): Promise<ScheduleTarget> {
    if (target.type === "action") {
      ScheduleTargetSchema.parse(target);
      if (!this.automationOptions.validateAction)
        throw new Error(`No running plugin provides action "${target.action}"`);
      await this.automationOptions.validateAction(target.action, target.params);
      return target;
    }
    if (target.type === "agent") {
      return target;
    }
    const { config } = target;
    if (config.workspaceId) {
      return {
        type: "new-agent",
        config: await this.bindWorkspaceConfig({
          config,
          workspaceId: config.workspaceId,
          requestedCwd: config.cwd,
          requestedIsolation: config.isolation,
        }),
      };
    }
    if (!config.cwd) {
      throw new Error("cwd or workspaceId is required");
    }
    return { type: "new-agent", config: { ...config, cwd: config.cwd } };
  }

  private async applyNewAgentConfigPatch(
    target: Extract<ScheduleTarget, { type: "new-agent" }>,
    patch: UpdateScheduleNewAgentConfig,
  ): Promise<Extract<ScheduleTarget, { type: "new-agent" }>> {
    const patched = applyNewAgentConfig(target, patch);
    const workspaceId = patched.config.workspaceId;
    if (!workspaceId) {
      return patched;
    }
    if (patch.workspaceId === undefined) {
      // Still bound to the same workspace: its directory is the schedule's cwd.
      if (
        patch.cwd !== undefined &&
        !areEquivalentPaths(expandUserPath(patch.cwd), target.config.cwd)
      ) {
        throw new Error(
          `This schedule runs in workspace ${workspaceId}; its working directory follows the workspace. Clear the workspace to change cwd.`,
        );
      }
      assertWorkspaceAllowsIsolation(workspaceId, patch.isolation);
      const { isolation: _isolation, ...config } = patched.config;
      return { ...patched, config: { ...config, cwd: target.config.cwd } };
    }
    return {
      ...patched,
      config: await this.bindWorkspaceConfig({
        config: patched.config,
        workspaceId,
        requestedCwd: patch.cwd,
        requestedIsolation: patch.isolation,
      }),
    };
  }

  // Validates a config that runs in an existing workspace and returns its stored form: cwd
  // is the workspace's directory and isolation is dropped, so there is one representation.
  private async bindWorkspaceConfig(params: {
    config: Omit<ScheduleNewAgentConfig, "cwd"> & { cwd?: string };
    workspaceId: string;
    requestedCwd: string | undefined;
    requestedIsolation: ScheduleNewAgentConfig["isolation"];
  }): Promise<ScheduleNewAgentConfig> {
    const { config, workspaceId, requestedCwd, requestedIsolation } = params;
    assertWorkspaceAllowsIsolation(workspaceId, requestedIsolation);
    const workspace = await this.getWorkspace(workspaceId);
    if (!workspace) {
      throw new Error(`Workspace ${workspaceId} not found`);
    }
    if (workspace.archivedAt) {
      throw new Error(`Workspace ${workspaceId} is archived`);
    }
    assertWorkspaceAutomationAllowed(workspace.untrustedSource);
    if (requestedCwd && !areEquivalentPaths(expandUserPath(requestedCwd), workspace.cwd)) {
      throw new Error(
        `cwd ${requestedCwd} is not workspace ${workspaceId}'s directory (${workspace.cwd}). Omit cwd to use the workspace directory.`,
      );
    }
    const { isolation: _isolation, ...rest } = config;
    return { ...rest, workspaceId, cwd: workspace.cwd };
  }

  // The workspace a schedule runs in can disappear between runs. That is permanent, like a
  // deleted cwd, so the schedule ends; a run never falls back to creating a workspace.
  private async requireBoundWorkspace(workspaceId: string): Promise<PersistedWorkspaceRecord> {
    const workspace = await this.getWorkspace(workspaceId);
    if (!workspace) {
      throw new ScheduleTargetGoneError(
        `Workspace ${workspaceId} no longer exists. Create a new schedule that runs in another workspace.`,
      );
    }
    if (workspace.archivedAt) {
      throw new ScheduleTargetGoneError(
        `Workspace ${workspaceId} is archived, so this schedule has ended. Restore the workspace and create the schedule again.`,
      );
    }
    // Binding already refuses an untrusted workspace; this guards against the record being
    // marked untrusted afterwards. It is the user's pending decision, not an intent to stop,
    // so the run fails like any other error and the schedule stays active.
    assertWorkspaceAutomationAllowed(workspace.untrustedSource);
    return workspace;
  }

  private async createScheduleRunWorkspace(
    config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
    prompt: string,
  ): Promise<PersistedWorkspaceRecord> {
    const firstAgentContext = { prompt };
    switch (config.isolation ?? "local") {
      case "local":
        return this.createDirectoryWorkspace({ cwd: config.cwd, firstAgentContext });
      case "worktree":
        return (await this.createPaseoWorktreeWorkspace({ cwd: config.cwd, firstAgentContext }))
          .workspace;
    }
  }

  private async assertNewAgentCwdDirectory(cwd: string): Promise<void> {
    try {
      const stats = await stat(cwd);
      if (!stats.isDirectory()) {
        throw new ScheduleTargetGoneError(`Working directory ${cwd} is not a directory`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ScheduleTargetGoneError(`Working directory ${cwd} no longer exists`);
      }
      throw error;
    }
  }
}

function buildScheduleAgentConfig(
  config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
): AgentSessionConfig {
  return {
    provider: config.provider,
    cwd: config.cwd,
    modeId: config.modeId,
    model: config.model,
    thinkingOptionId: config.thinkingOptionId,
    title: config.title,
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01.
    providerOptions: foldFeatureValues(config).providerOptions,
    systemPrompt: config.systemPrompt,
    mcpServers: config.mcpServers as AgentSessionConfig["mcpServers"],
  };
}

function resolveScheduleAgentTitle(
  config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
  prompt: string,
): string {
  return (
    resolveCreateAgentTitles({
      configTitle: config.title,
      initialPrompt: prompt,
    }).provisionalTitle ?? ""
  );
}

function formatScheduleProviderModel(
  config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
): string {
  return formatProviderModel(config.provider, config.model);
}

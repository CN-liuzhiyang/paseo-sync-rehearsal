import type {
  AutomationTrigger,
  ActionConfig,
  RunTrigger,
  TriggerEvent,
  ScheduleAction,
  ScheduleTriggerSource,
} from "@getpaseo/protocol/schedule/types";
export type ScheduleStatus = "active" | "paused" | "completed";

export type ScheduleCadence =
  | { type: "none" }
  | {
      type: "every";
      everyMs: number;
    }
  | {
      type: "cron";
      expression: string;
      timezone?: string;
    };

export type ScheduleTarget =
  | { type: "action"; action: string; params: Record<string, unknown>; timeoutMs?: number }
  | {
      type: "self";
      agentId: string;
    }
  | {
      type: "agent";
      agentId: string;
    }
  | {
      type: "new-agent";
      config: {
        provider: string;
        cwd?: string;
        workspaceId?: string;
        modeId?: string;
        model?: string;
        thinkingOptionId?: string;
        archiveOnFinish?: boolean;
        title?: string | null;
        providerOptions?: Record<string, unknown>;
      };
    };

export interface ScheduleDelivery {
  channel: string;
  to: string;
}

export interface ScheduleRunDelivery {
  status: "delivered" | "failed";
  at: string;
  error?: string;
}

export interface ScheduleChannelRecord {
  id: string;
  label: string | null;
  pluginId: string;
  destinations: Array<{ to: string; label: string }> | null;
  error?: string;
}

export interface ScheduleChannelsPayload {
  requestId: string;
  channels: ScheduleChannelRecord[];
  error: string | null;
}

export interface ScheduleRunRecord {
  id: string;
  scheduledFor: string;
  startedAt: string;
  endedAt: string | null;
  status: "running" | "succeeded" | "failed";
  agentId: string | null;
  output: string | null;
  error: string | null;
  delivery?: ScheduleRunDelivery;
  trigger?: RunTrigger;
}

export interface ScheduleRecord {
  id: string;
  name: string | null;
  prompt: string;
  cadence: ScheduleCadence;
  triggers?: AutomationTrigger[];
  target: Exclude<ScheduleTarget, { type: "self" }>;
  status: ScheduleStatus;
  pauseReason?: string;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  pausedAt: string | null;
  expiresAt: string | null;
  maxRuns: number | null;
  delivery?: ScheduleDelivery;
  runs: ScheduleRunRecord[];
}

export interface ScheduleListItem {
  pauseReason?: string;
  id: string;
  name: string | null;
  cadence: ScheduleCadence;
  triggers?: AutomationTrigger[];
  target: Exclude<ScheduleTarget, { type: "self" }>;
  status: ScheduleStatus;
  nextRunAt: string | null;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  pausedAt: string | null;
  expiresAt: string | null;
  maxRuns: number | null;
  delivery?: ScheduleDelivery;
}

export interface CreateScheduleInput {
  prompt: string;
  name?: string;
  cadence: ScheduleCadence;
  triggers?: AutomationTrigger[];
  target: ScheduleTarget;
  maxRuns?: number;
  expiresAt?: string;
  runOnCreate?: boolean;
  delivery?: ScheduleDelivery;
}

export interface ScheduleCreatePayload {
  requestId: string;
  schedule: ScheduleListItem | null;
  error: string | null;
}

export interface ScheduleListPayload {
  requestId: string;
  schedules: ScheduleListItem[];
  error: string | null;
}

export interface ScheduleInspectPayload {
  requestId: string;
  schedule: ScheduleRecord | null;
  error: string | null;
}

export interface ScheduleLogsPayload {
  requestId: string;
  runs: ScheduleRunRecord[];
  error: string | null;
}

export interface SchedulePausePayload {
  requestId: string;
  schedule: ScheduleListItem | null;
  error: string | null;
}

export interface ScheduleResumePayload {
  requestId: string;
  schedule: ScheduleListItem | null;
  error: string | null;
}

export interface ScheduleDeletePayload {
  requestId: string;
  scheduleId: string;
  error: string | null;
}

export interface ScheduleRunOncePayload {
  requestId: string;
  schedule: ScheduleRecord | null;
  error: string | null;
}

export interface UpdateScheduleNewAgentConfig {
  provider?: string;
  model?: string | null;
  modeId?: string | null;
  cwd?: string;
  workspaceId?: string | null;
  archiveOnFinish?: boolean;
}

export interface UpdateScheduleInput {
  id: string;
  name?: string | null;
  prompt?: string;
  cadence?: ScheduleCadence;
  triggers?: AutomationTrigger[];
  actionConfig?: ActionConfig;
  newAgentConfig?: UpdateScheduleNewAgentConfig;
  maxRuns?: number | null;
  expiresAt?: string | null;
  delivery?: ScheduleDelivery | null;
}

export interface ScheduleUpdatePayload {
  requestId: string;
  schedule: ScheduleRecord | null;
  error: string | null;
}

export interface ScheduleDaemonClient {
  scheduleSources?: import("@getpaseo/client/internal/daemon-client").DaemonClient["scheduleSources"];
  getLastServerInfoMessage(): {
    features?: {
      scheduleWorkspaceTarget?: boolean;
      automations?: boolean;
      automationSources?: boolean;
    };
  } | null;
  scheduleCreate(input: CreateScheduleInput): Promise<ScheduleCreatePayload>;
  scheduleList(): Promise<ScheduleListPayload>;
  scheduleInspect(input: { id: string }): Promise<ScheduleInspectPayload>;
  scheduleLogs(input: { id: string }): Promise<ScheduleLogsPayload>;
  schedulePause(input: { id: string }): Promise<SchedulePausePayload>;
  scheduleResume(input: { id: string }): Promise<ScheduleResumePayload>;
  scheduleDelete(input: { id: string }): Promise<ScheduleDeletePayload>;
  scheduleRunOnce(input: { id: string; event?: TriggerEvent }): Promise<ScheduleRunOncePayload>;
  scheduleUpdate(input: UpdateScheduleInput): Promise<ScheduleUpdatePayload>;
  scheduleActions?(): Promise<{
    requestId: string;
    actions: ScheduleAction[];
    error: string | null;
  }>;
  scheduleTriggers?(): Promise<{
    requestId: string;
    triggers: ScheduleTriggerSource[];
    error: string | null;
  }>;
  scheduleChannels(): Promise<ScheduleChannelsPayload>;
  close(): Promise<void>;
}

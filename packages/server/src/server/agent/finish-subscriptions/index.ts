import { setImmediate as turn, setTimeout as pause } from "node:timers/promises";
import { HostObservationError } from "../host-operations/index.js";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import type { FinishObservationResult } from "./internal/observation-buffer.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  endsSubscription,
  formatFinishNotificationBody,
  finishNotificationEvents,
  type FinishNotificationReason,
} from "./internal/notification.js";
import {
  createFollowing,
  FOLLOW_LIMIT,
  type FollowOutcome,
  type Notice,
} from "./internal/following.js";
import { createFailureLog } from "./internal/failure-log.js";
export { createJsonFinishSubscriptionStore } from "./internal/json-store.js";

export interface FinishSubscription {
  id: string;
  callerAgentId: string;
  childAgentId: string;
  serverId?: string;
  /** Creation subscriptions stop reporting after the child is detached. */
  requireParentOwnership?: boolean;
  /**
   * Set once the child ended a turn while it was still working and the caller was told so.
   * The subscription then follows the child until it settles or the follow limit passes.
   */
  followingSince?: string;
  /** Additional turns that ended while there was still pending work. */
  followedTurns?: number;
}
/** What an idle child may still do on its own, as far as this daemon can tell. */
export interface ChildActivity {
  /** It started another turn since the one that just ended. */
  running: boolean;
  /** Its provider reports background work, or a completion it has not yet been told about. */
  providerBackgroundWork: boolean;
  /** Messages addressed to it that have not started a turn yet. */
  queuedMessages: boolean;
  /**
   * The answer above cannot be trusted: its provider has the probe but did not answer it, or the
   * runtime that answered is no longer the child's. Not knowing counts as not settled. The text
   * goes into the notification to the caller.
   */
  uncertain?:
    | "its background state could not be read"
    | "its runtime was replaced while being checked";
}
/**
 * Work that will start the child's next turn without a new prompt from the caller.
 * Recurring triggers such as heartbeats are not pending work: they never settle.
 */
export type PendingWork = "turn" | "background work" | "queued messages" | "delegated agents";
export interface FinishSubscriptionStore {
  list(): Promise<FinishSubscription[]>;
  put(subscription: FinishSubscription): Promise<void>;
  remove(id: string): Promise<void>;
}
export interface FinishObservationSession {
  next(): Promise<FinishObservationResult>;
  close(): Promise<void>;
}
export interface FinishObservation {
  open(subscription: FinishSubscription, signal: AbortSignal): Promise<FinishObservationSession>;
  /** The child's own pending work. Empty when its host cannot tell, as for remote children. */
  pendingWork(subscription: FinishSubscription): readonly PendingWork[];
}
interface Dependencies extends FinishObservation {
  store: FinishSubscriptionStore;
  messages(): AgentMessageDelivery;
  callerIsActive(agentId: string): Promise<boolean>;
  serverId: string;
  logger: Logger;
  retryDelayMs?: number;
  /** How long a child that is still working is followed before the subscription gives up. */
  followLimitMs?: number;
  /** Local provider work that may finish without emitting an observation event. */
  childActivity?(childAgentId: string): Promise<ChildActivity>;
  recheckIntervalMs?: number;
  now?: () => number;
}
export interface FinishRegistration {
  /** The prompt was accepted. Replaces preceding registrations for this pair. */
  accept(): void;
  /** Rejected dispatch preserves preceding registrations. */
  reject(): Promise<void>;
}
export interface FinishSubscriptions {
  start(): Promise<void>;
  /** Pending notification intent, including registration, recovery and unacknowledged delivery. */
  hasPendingForCaller(agentId: string): boolean;
  register(
    input: Omit<FinishSubscription, "id">,
    pendingDispatch?: boolean,
  ): Promise<FinishRegistration>;
  close(): Promise<void>;
}
interface Watch {
  records: FinishSubscription[];
  controller: AbortController;
  decision: Promise<boolean>;
  decide(accepted: boolean): void;
  pending: boolean;
  task?: Promise<void>;
  /** Decides a followed child's state again; see `createFollowing`. */
  recheck?(): void;
}
function key(record: FinishSubscription): string {
  return JSON.stringify([record.callerAgentId, record.childAgentId, record.serverId]);
}
export const FOLLOW_LIMIT_MS = 24 * 60 * 60_000;
export const FOLLOW_LIMIT_TURNS = 50;
const RECHECK_INTERVAL_MS = 10_000;
const ACTIVITY_RECHECK = Symbol("activity recheck");
const UNREADABLE: NonNullable<ChildActivity["uncertain"]> =
  "its background state could not be read";

interface Notification extends Notice {
  activityDetails?: Partial<Record<PendingWork, string>>;
  limit?: string;
  settledQuietly?: "same reply" | "later reply";
  subscriptionEnds?: boolean;
}

/** Owns durable intent, live observation, supersession, and dispatch acknowledgment. */
export function createFinishSubscriptions(deps: Dependencies): FinishSubscriptions {
  const tasks = new Set<Promise<void>>();
  const watches = new Map<string, Set<Watch>>();
  let closed = false;
  let recovering = true;
  const registering = new Map<string, number>();
  let mutations = Promise.resolve();
  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = mutations.then(action);
    mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  function attach(records: FinishSubscription[], pending: boolean): Watch {
    let decide!: Watch["decide"];
    const decision = new Promise<boolean>((resolve) => {
      decide = resolve;
    });
    const watch: Watch = { records, controller: new AbortController(), pending, decision, decide };
    const group = watches.get(key(records[0]!)) ?? new Set<Watch>();
    group.add(watch);
    watches.set(key(records[0]!), group);
    if (!pending) decide(true);
    watch.task = run(watch, group).catch((error) =>
      deps.logger.error({ err: error }, "Finish subscription failed"),
    );
    tasks.add(watch.task);
    void watch.task.then(() => tasks.delete(watch.task!));
    return watch;
  }
  function stop(watch: Watch, group: Set<Watch>): void {
    watch.controller.abort();
    watch.decide(false);
    group.delete(watch);
    if (!group.size && watches.get(key(watch.records[0]!)) === group)
      watches.delete(key(watch.records[0]!));
  }
  /**
   * A watch that ends without telling its caller leaves that caller's own watchers with no event:
   * the caller may have no work left now.
   */
  function recheckCallerOf(watch: Watch): void {
    const { callerAgentId } = watch.records[0]!;
    for (const group of watches.values())
      for (const watcher of group) {
        const record = watcher.records[0]!;
        if (record.childAgentId === callerAgentId && !record.serverId) watcher.recheck?.();
      }
  }
  async function remove(watch: Watch): Promise<void> {
    // Only IDs captured by this observer are eligible; newer registrations survive.
    for (const record of watch.records) await deps.store.remove(record.id);
  }
  async function delay(signal: AbortSignal, attempt: number): Promise<void> {
    try {
      await pause(
        Math.min((deps.retryDelayMs ?? 1000) * 2 ** Math.min(attempt, 3), 5000),
        undefined,
        { signal },
      );
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort!: () => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([operation, cancellation]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  async function decisions(group: Set<Watch>): Promise<void> {
    // New candidates may arrive while an older dispatch decision is pending.
    while (true) {
      if (closed) return;
      const pending = [...group].filter((watch) => watch.pending);
      if (!pending.length) return;
      await Promise.all(pending.map((watch) => watch.decision));
    }
  }
  async function suppressed(
    record: FinishSubscription,
    result?: WaitForFinishResult,
  ): Promise<boolean> {
    if (!(await deps.callerIsActive(record.callerAgentId))) return true;
    if (!record.requireParentOwnership || !result?.final) return false;
    const parent = getParentAddressFromLabels(
      result.final.labels,
      record.serverId ?? deps.serverId,
    );
    return parent?.agentId !== record.callerAgentId || parent.serverId !== deps.serverId;
  }
  function reasonFor(result: FinishObservationResult): FinishNotificationReason {
    if (result.reason === "host unreachable" || result.reason === "host removed")
      return result.reason;
    if (!result.final) return "is unavailable";
    if (result.final.status === "closed") return "was closed";
    if (result.status === "error") return "errored";
    if (result.status === "permission") return "needs permission";
    return result.reason ?? "finished";
  }
  async function deliver(
    record: FinishSubscription,
    notice: Notification,
    permissions: Set<string>,
    signal: AbortSignal,
  ): Promise<void> {
    const { reason, result } = notice;
    const requests = result?.final?.pendingPermissions ?? [];
    for (const id of permissions)
      if (!requests.some((request) => request.id === id)) permissions.delete(id);
    const acknowledgments: Promise<unknown>[] = [];
    for (const request of reason === "needs permission" ? requests : [undefined]) {
      if (signal.aborted) return;
      if (request && permissions.has(request.id)) continue;
      const title = result?.final?.title ?? record.childAgentId;
      const receipt = deps.messages().enqueue({
        recipientId: record.callerAgentId,
        prompt: formatFinishNotificationBody({
          childAgentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          title,
          reason,
          lastAssistantMessage: result?.lastMessage ?? null,
          permissionRequest: request,
          pendingWork: notice.work,
          activityDetails: notice.activityDetails,
          limit: notice.limit,
          settledQuietly: notice.settledQuietly,
          subscriptionEnds: notice.subscriptionEnds,
        }),
        source: {
          kind: "agent-notification",
          agentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          title,
          event: finishNotificationEvents[reason],
        },
        // A finish report never enters a running turn.
        activeTurnBehavior: "queue",
        unarchive: false,
      });
      acknowledgments.push(
        receipt.dispatched.then(() => {
          if (request) permissions.add(request.id);
          return undefined;
        }),
      );
    }
    await abortable(Promise.all(acknowledgments), signal);
  }
  function delegations(agentId: string): FinishSubscription[] {
    const records: FinishSubscription[] = [];
    for (const group of watches.values())
      for (const watch of group)
        if (watch.records[0]!.callerAgentId === agentId) records.push(watch.records[0]!);
    return records;
  }
  function delegates(agentId: string): boolean {
    return registering.has(agentId) || delegations(agentId).length > 0;
  }
  /**
   * Whether one of the agent's delegations can still bring it a notice. A delegate that has settled
   * is about to report; a delegate that only waits on agents in `chain` never will, so agents that
   * wait on each other settle together.
   */
  function awaitsDelegates(agentId: string, chain: Set<string>): boolean {
    if (registering.has(agentId)) return true;
    chain.add(agentId);
    return delegations(agentId).some((delegation) => {
      // A remote delegate's work is known only to its host.
      if (delegation.serverId) return true;
      const delegate = delegation.childAgentId;
      if (chain.has(delegate)) return false;
      if (deps.pendingWork(delegation).length > 0 || delegations(delegate).length === 0)
        return true;
      return awaitsDelegates(delegate, chain);
    });
  }
  /** Everything that will start the child's next turn by itself. */
  function pendingWork(record: FinishSubscription): PendingWork[] {
    const work = [...deps.pendingWork(record)];
    // A remote child's own subscriptions live on its host.
    if (!record.serverId && awaitsDelegates(record.childAgentId, new Set()))
      work.push("delegated agents");
    return work;
  }
  async function run(watch: Watch, group: Set<Watch>): Promise<void> {
    const signal = watch.controller.signal;
    if (!(await watch.decision) || signal.aborted) return;
    const record = {
      ...watch.records[0]!,
      requireParentOwnership: watch.records.every(
        (intent) => intent.requireParentOwnership === true,
      ),
    };
    const probe = record.serverId ? undefined : deps.childActivity;
    const now = deps.now ?? Date.now;
    const limitMs = deps.followLimitMs ?? FOLLOW_LIMIT_MS;
    // A fresh intent can coexist with a followed predecessor after a restart.
    const records =
      probe && watch.records.some((intent) => !intent.followingSince)
        ? watch.records.map((intent) => ({
            ...intent,
            followingSince: undefined,
            followedTurns: undefined,
          }))
        : watch.records.slice();
    let followingSince: string | undefined = records
      .flatMap((intent) => intent.followingSince ?? [])
      .sort()[0];
    let followedTurns = Math.max(0, ...records.map((intent) => intent.followedTurns ?? 0));
    let firstMark: string | undefined;
    let work: PendingWork[] = [];
    async function putFollowRecord(intent: FinishSubscription): Promise<void> {
      await serialize(async () => {
        signal.throwIfAborted();
        await deps.store.put(intent);
        const index = watch.records.findIndex((entry) => entry.id === intent.id);
        watch.records[index] = intent;
      });
    }
    const following = createFollowing({
      records,
      store: {
        put: (intent) => {
          firstMark ??= deps.now ? new Date(now()).toISOString() : intent.followingSince;
          return putFollowRecord({ ...intent, followingSince: firstMark, followedTurns: 0 });
        },
      },
      limitMs,
      pendingWork: () => work,
      reasonFor,
    });
    watch.recheck = following.recheck;
    const permissions = new Set<string>();
    const activityLog = createFailureLog(deps.logger);
    let observation: FinishObservationSession | undefined;
    // A recheck can win the race while the observation is still reading the next result.
    let inflight: Promise<FinishObservationResult> | undefined;
    let observed: FinishObservationResult | undefined;
    let latest: FinishObservationResult | undefined;
    let lastReply: string | null = null;
    let toldReply: string | null = null;
    /** One outcome and how far it got. Retries resume it: nothing is lost or sent twice. */
    let current:
      | { outcome: FollowOutcome; decided: boolean; notice?: Notification; sent: boolean }
      | undefined;
    let remoteFailures = 0;
    let retries = 0;
    let warned = false;

    const timeLimit = limitMs === FOLLOW_LIMIT_MS ? "24 hours" : "the follow time limit";
    function timeLimitReached(): boolean {
      return followingSince !== undefined && now() - Date.parse(followingSince) >= limitMs;
    }
    async function nextOutcome(): Promise<FollowOutcome | undefined> {
      observation ??= await deps.open(record, signal);
      if (!inflight) {
        observed = undefined;
        inflight = abortable(observation.next(), signal).then((result) => (observed = result));
      }
      const timer = new AbortController();
      const waitSignal = AbortSignal.any([signal, timer.signal]);
      const next = following.next(inflight, waitSignal);
      try {
        if (!probe || !followingSince) return await next;
        if (timeLimitReached()) return FOLLOW_LIMIT;
        const outcome = await Promise.race([
          next,
          pause<typeof ACTIVITY_RECHECK>(
            Math.min(
              deps.recheckIntervalMs ?? RECHECK_INTERVAL_MS,
              Math.max(0, Date.parse(followingSince) + limitMs - now()),
            ),
            ACTIVITY_RECHECK,
            { signal: waitSignal },
          ),
        ]);
        if (outcome !== ACTIVITY_RECHECK) return outcome;
        if (timeLimitReached()) return FOLLOW_LIMIT;
        return latest?.status === "idle" ? { ...latest, workChanged: true } : undefined;
      } finally {
        timer.abort();
        if (probe && followingSince) await next.catch(() => undefined);
      }
    }
    async function observeNext(): Promise<FollowOutcome | undefined> {
      try {
        const result = await nextOutcome();
        if (result && result === observed) {
          inflight = undefined;
          observed = undefined;
        }
        remoteFailures = 0;
        return result;
      } catch (error) {
        await observation?.close();
        observation = undefined;
        inflight = undefined;
        observed = undefined;
        signal.throwIfAborted();
        if (!(error instanceof HostObservationError) || !record.serverId) throw error;
        if (error.reason === "connecting") return undefined;
        if (error.reason === "unreachable" && ++remoteFailures < 3) return undefined;
        // Host visibility ends this subscription; it says nothing about child completion.
        return {
          status: "error",
          final: null,
          lastMessage: null,
          error: null,
          reason: error.reason === "removed" ? "host removed" : "host unreachable",
        };
      }
    }
    async function end(notified: boolean): Promise<true> {
      await remove(watch);
      stop(watch, group);
      if (!notified) recheckCallerOf(watch);
      return true;
    }
    async function readActivity(): Promise<ChildActivity | undefined> {
      if (!probe) return undefined;
      try {
        const activity = await abortable(probe(record.childAgentId), signal);
        activityLog.recovered(
          record.childAgentId,
          { childAgentId: record.childAgentId },
          "Can tell whether the child settled again",
        );
        return activity;
      } catch (error) {
        signal.throwIfAborted();
        activityLog.failed(
          record.childAgentId,
          { err: error, childAgentId: record.childAgentId },
          "Could not tell whether the child settled",
        );
        return {
          running: false,
          providerBackgroundWork: false,
          queuedMessages: false,
          uncertain: UNREADABLE,
        };
      }
    }
    function stoppedFollowing(limit: string, result: FinishObservationResult | null): Notification {
      return {
        reason: "stopped following",
        result: result && { ...result, lastMessage: result.lastMessage ?? lastReply },
        work,
        limit,
      };
    }
    async function decide(
      outcome: FollowOutcome,
    ): Promise<Notification | undefined | "suppressed"> {
      // An undispatched follow-up must not hold the permission that lets the current turn finish.
      if (outcome === FOLLOW_LIMIT || outcome.status !== "permission" || watch.pending)
        await decisions(group);
      signal.throwIfAborted();
      if (await suppressed(record, outcome === FOLLOW_LIMIT ? latest : outcome))
        return "suppressed";

      if (outcome === FOLLOW_LIMIT) {
        work = pendingWork(record);
        if (probe) return stoppedFollowing(timeLimit, latest ?? null);
        return following.decide(outcome);
      }

      if (reasonFor(outcome) !== "finished") {
        latest = outcome;
        return following.decide(outcome);
      }
      return decideFinished(outcome);
    }

    function workForActivity(activity: ChildActivity | undefined): PendingWork[] {
      const pending = new Set(pendingWork(record));
      if (activity?.running) pending.add("turn");
      if (activity?.providerBackgroundWork || activity?.uncertain) pending.add("background work");
      if (activity?.queuedMessages) pending.add("queued messages");
      return [...pending];
    }

    function checkForNewResult(outcome: FinishObservationResult): Promise<boolean> | undefined {
      if (!probe || !outcome.workChanged || work.length || !inflight) return undefined;
      // A real result can arrive while the provider probe is outstanding.
      const hasNews = inflight.then(
        () => true,
        () => true,
      );
      return Promise.race([hasNews, turn().then(() => false)]);
    }

    async function decideFinished(
      outcome: FinishObservationResult,
    ): Promise<Notification | undefined> {
      if (outcome.workChanged && !followingSince) return undefined;

      const activity = await readActivity();
      work = workForActivity(activity);
      const newResult = checkForNewResult(outcome);
      if (newResult && (await newResult)) return undefined;

      latest = outcome;
      lastReply = outcome.lastMessage ?? lastReply;
      if (probe && timeLimitReached() && work.length) return stoppedFollowing(timeLimit, outcome);
      if (followingSince && work.length && !outcome.workChanged) {
        const turns = followedTurns + 1;
        if (turns >= FOLLOW_LIMIT_TURNS)
          return stoppedFollowing(`${FOLLOW_LIMIT_TURNS} more turns`, outcome);
        for (const intent of watch.records)
          await putFollowRecord({ ...intent, followingSince, followedTurns: turns });
        followedTurns = turns;
      }
      const result =
        outcome.workChanged && !work.length
          ? { ...outcome, lastMessage: outcome.lastMessage ?? lastReply }
          : outcome;
      const notice = await following.decide(result);
      return describeFinishNotice(notice, outcome, result, activity);
    }

    function describeFinishNotice(
      notice: Notice | undefined,
      outcome: FinishObservationResult,
      result: FinishObservationResult,
      activity: ChildActivity | undefined,
    ): Notification | undefined {
      if (notice?.reason === "ended its turn but is still working") {
        followingSince = firstMark;
        followedTurns = 0;
        toldReply = outcome.lastMessage;
        const activityDetails: Notification["activityDetails"] = {
          "background work":
            activity?.uncertain ??
            (activity?.providerBackgroundWork
              ? "provider reports unfinished background tasks"
              : undefined),
          "queued messages": activity?.queuedMessages ? "has queued messages" : undefined,
          turn: activity?.running ? "started another turn" : undefined,
        };
        return { ...notice, activityDetails };
      }
      if (notice?.reason === "finished") {
        const sameReply = result.lastMessage && result.lastMessage === toldReply;
        const settledReply = sameReply ? "same reply" : "later reply";
        return {
          ...notice,
          subscriptionEnds: Boolean(probe || followingSince),
          settledQuietly: outcome.workChanged ? settledReply : undefined,
        };
      }
      return notice;
    }
    /** Handles one outcome. Returns true once the subscription has ended. */
    async function step(): Promise<boolean> {
      if (await suppressed(record)) return end(false);
      if (!current) {
        const outcome = await observeNext();
        if (!outcome) {
          await delay(signal, retries++);
          return false;
        }
        current = { outcome, decided: false, sent: false };
      }
      signal.throwIfAborted();
      if (!current.decided) {
        const notice = await decide(current.outcome);
        if (notice === "suppressed") return end(false);
        current = { ...current, decided: true, notice };
      }
      const { notice } = current;
      if (notice && !current.sent) {
        await deliver(record, notice, permissions, signal);
        signal.throwIfAborted();
        current.sent = true;
      }
      // A removal failure retries only the commit, never the already accepted callback.
      if (notice && endsSubscription(notice.reason)) return end(true);
      current = undefined;
      retries = 0;
      warned = false;
      return false;
    }
    try {
      while (!signal.aborted) {
        try {
          if (await step()) return;
        } catch (error) {
          if (signal.aborted) return;
          // Delivery and storage failures retain the captured outcome and durable intent.
          // They do not spend the remote-observation budget or change the child's outcome.
          if (!warned) {
            deps.logger.warn(
              { err: error, subscription: record.id },
              "Retrying finish subscription",
            );
            warned = true;
          }
          await delay(signal, retries++);
        }
      }
    } finally {
      await observation?.close();
    }
  }

  return {
    hasPendingForCaller(agentId) {
      return recovering || delegates(agentId);
    },
    start: () =>
      serialize(async () => {
        const groups = new Map<string, FinishSubscription[]>();
        for (const record of await deps.store.list()) {
          const records = groups.get(key(record)) ?? [];
          records.push(record);
          groups.set(key(record), records);
        }
        for (const records of groups.values()) attach(records, false);
        recovering = false;
      }),
    register: (input, pendingDispatch = false) => {
      registering.set(input.callerAgentId, (registering.get(input.callerAgentId) ?? 0) + 1);
      return serialize(async () => {
        if (closed) throw new Error("Finish subscriptions are closed");
        const record: FinishSubscription = {
          ...input,
          serverId: input.serverId === deps.serverId ? undefined : input.serverId,
          id: randomUUID(),
        };
        await deps.store.put(record);
        const group = watches.get(key(record)) ?? new Set<Watch>();
        const predecessors = [...group];
        const watch = attach([record], true);
        const actualGroup = watches.get(key(record))!;
        const registration: FinishRegistration = {
          accept() {
            if (!watch.pending || closed) return;
            watch.pending = false;
            for (const prior of predecessors) stop(prior, actualGroup);
            watch.decide(true);
            void serialize(async () => {
              for (const prior of predecessors) await remove(prior);
            }).catch((error) =>
              deps.logger.error({ err: error }, "Failed to remove superseded finish subscriptions"),
            );
          },
          reject: () =>
            serialize(async () => {
              await remove(watch);
              stop(watch, actualGroup);
            }),
        };
        if (!pendingDispatch) registration.accept();
        return registration;
      }).finally(() => {
        const remaining = registering.get(input.callerAgentId)! - 1;
        if (remaining) registering.set(input.callerAgentId, remaining);
        else registering.delete(input.callerAgentId);
      });
    },
    async close() {
      closed = true;
      await mutations;
      for (const group of watches.values())
        for (const watch of group) {
          watch.controller.abort();
          watch.decide(false);
        }
      await mutations;
      await Promise.all(tasks);
      await deps.store.list();
      // Dispatch may still be pending. The delivery owner drains it after observers stop.
    },
  };
}

export { createFinishObservation } from "./internal/observation.js";
export { createChildActivity } from "./internal/child-activity.js";

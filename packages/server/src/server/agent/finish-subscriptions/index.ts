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
  type FinishNotificationDetails,
  type FinishNotificationReason,
} from "./internal/notification.js";
import {
  createFollowing,
  FOLLOW_LIMIT,
  type FollowOutcome,
  type Notice,
} from "./internal/following.js";
import { createFailureLog } from "./internal/failure-log.js";
export { createChildActivity } from "./internal/child-activity.js";
export { createJsonFinishSubscriptionStore } from "./internal/json-store.js";

export const FOLLOW_LIMIT_MS = 24 * 60 * 60_000;
export const FOLLOW_LIMIT_TURNS = 50;
const RECHECK_INTERVAL_MS = 10_000;
const RECHECK: FinishObservationResult = {
  status: "idle",
  final: null,
  lastMessage: null,
  error: null,
  workChanged: true,
};

type FinishNotice = Notice & FinishNotificationDetails;

export interface ChildActivity {
  running: boolean;
  providerBackgroundWork: boolean;
  queuedMessages: boolean;
  uncertain?:
    | "its background state could not be read"
    | "its runtime was replaced while being checked";
}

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
  /** Unsettled turns after the interim notice, carried across daemon restarts. */
  followedTurns?: number;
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
function restoreFollowingSince(records: readonly FinishSubscription[]): string | undefined {
  // An unmarked registration for this pair may be a newer prompt.
  const marks = records.map((record) => Date.parse(record.followingSince ?? ""));
  const since = Math.min(...marks);
  return Number.isFinite(since) ? new Date(since).toISOString() : undefined;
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
    notice: FinishNotice,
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
          workDetails: notice.workDetails,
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
    const next = new Set(chain).add(agentId);
    return delegations(agentId).some((delegation) => {
      // A remote delegate's work is known only to its host.
      if (delegation.serverId) return true;
      const delegate = delegation.childAgentId;
      if (next.has(delegate)) return false;
      if (deps.pendingWork(delegation).length > 0 || delegations(delegate).length === 0)
        return true;
      return awaitsDelegates(delegate, next);
    });
  }
  /** Everything that will start the child's next turn by itself. */
  function pendingWork(record: FinishSubscription): PendingWork[] {
    // A remote child's own subscriptions and pending work live on its host.
    if (record.serverId) return [];
    const work = [...deps.pendingWork(record)];
    if (awaitsDelegates(record.childAgentId, new Set())) work.push("delegated agents");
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
    const now = deps.now ?? Date.now;
    const limitMs = deps.followLimitMs ?? FOLLOW_LIMIT_MS;
    const timeLimit = limitMs === FOLLOW_LIMIT_MS ? "24 hours" : `${limitMs} ms`;
    const probe = record.serverId ? undefined : deps.childActivity;
    const activityLog = createFailureLog(deps.logger);
    let followingSince = record.serverId ? undefined : restoreFollowingSince(watch.records);
    let followedTurns = followingSince
      ? Math.max(...watch.records.map((intent) => intent.followedTurns ?? 0))
      : 0;
    let work: readonly PendingWork[] = [];
    let workDetails: FinishNotificationDetails["workDetails"];
    let workChecked = false;
    let lastObserved: FinishObservationResult | undefined;
    let lastEnded: FinishObservationResult | undefined;
    let told: string | null = null;

    function saveProgress(
      records: readonly FinishSubscription[],
      since: string,
      turns: number,
    ): Promise<void> {
      return serialize(async () => {
        // Superseded watches must not write back records removed by a newer registration.
        signal.throwIfAborted();
        for (const { id } of records) {
          const index = watch.records.findIndex((intent) => intent.id === id);
          const updated = { ...watch.records[index]!, followingSince: since, followedTurns: turns };
          await deps.store.put(updated);
          watch.records[index] = updated;
        }
      });
    }

    async function refreshWork(): Promise<void> {
      let activity: ChildActivity | undefined;
      let uncertainty: ChildActivity["uncertain"];
      if (probe) {
        const childAgentId = record.childAgentId;
        try {
          activity = await abortable(probe(childAgentId), signal);
          activityLog.recovered(
            childAgentId,
            { childAgentId },
            "Can tell whether the child settled again",
          );
        } catch (error) {
          signal.throwIfAborted();
          activityLog.failed(
            childAgentId,
            { err: error, childAgentId },
            "Could not tell whether the child settled",
          );
          uncertainty = "its background state could not be read";
        }
      }
      const pending = new Set(pendingWork(record));
      const details: NonNullable<typeof workDetails> = {};
      uncertainty ??= activity?.uncertain;
      if (activity?.providerBackgroundWork || uncertainty) {
        pending.add("background work");
        details["background work"] = uncertainty ?? "provider reports unfinished background tasks";
      }
      if (activity?.running) {
        pending.add("turn");
        details.turn = "started another turn";
      }
      if (activity?.queuedMessages) {
        pending.add("queued messages");
        details["queued messages"] = "has queued messages";
      }
      if (probe && pending.has("delegated agents")) {
        const count = Math.max(1, delegations(record.childAgentId).length);
        details["delegated agents"] =
          `waiting on ${count} delegated agent${count === 1 ? "" : "s"}`;
      }
      work = [...pending];
      workDetails = probe ? details : undefined;
    }

    // The upstream timer uses wall time. Preserve the recovered age with an injected clock.
    const recoveredMark =
      deps.now && followingSince
        ? new Date(Date.now() + Date.parse(followingSince) - now()).toISOString()
        : followingSince;
    let newMark: string | undefined;
    const following = createFollowing({
      records: watch.records.map((intent) => ({ ...intent, followingSince: recoveredMark })),
      store: {
        async put(intent) {
          newMark ??= deps.now ? new Date(now()).toISOString() : intent.followingSince!;
          await saveProgress([intent], newMark, 0);
        },
      },
      limitMs,
      pendingWork: () => work,
      reasonFor,
    });
    watch.recheck = following.recheck;
    const permissions = new Set<string>();
    let observation: FinishObservationSession | undefined;
    // A recheck can win the race without consuming the outstanding read.
    let inflight: Promise<FinishObservationResult> | undefined;
    let observedResult: FinishObservationResult | undefined;
    /** One outcome and how far it got. Retries resume it: nothing is lost or sent twice. */
    let current:
      | { outcome: FollowOutcome; decided: boolean; notice?: FinishNotice; sent: boolean }
      | undefined;
    let remoteFailures = 0;
    let retries = 0;
    let warned = false;
    function readObservation(session: FinishObservationSession): Promise<FinishObservationResult> {
      inflight ??= abortable(session.next(), signal).then((result) => {
        observedResult = result;
        return result;
      });
      return inflight;
    }
    async function observeNext(): Promise<FollowOutcome | undefined> {
      try {
        observation ??= await deps.open(record, signal);
        const reading = readObservation(observation);
        const timer = new AbortController();
        try {
          const observed =
            followingSince && (probe || deps.now)
              ? Promise.race([
                  reading,
                  pause(deps.recheckIntervalMs ?? RECHECK_INTERVAL_MS, RECHECK, {
                    signal: AbortSignal.any([signal, timer.signal]),
                  }),
                ])
              : reading;
          const result = await following.next(observed, signal);
          if (result === observedResult) {
            inflight = undefined;
            observedResult = undefined;
          }
          remoteFailures = 0;
          return result;
        } finally {
          timer.abort();
        }
      } catch (error) {
        inflight = undefined;
        observedResult = undefined;
        await observation?.close();
        observation = undefined;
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
    function followTimeElapsed(since: string): boolean {
      return now() - Date.parse(since) >= limitMs;
    }
    function latestMessage(result: FinishObservationResult): string | null {
      return result.lastMessage ?? lastEnded?.lastMessage ?? null;
    }
    async function newerResultAfterWorkCheck(result: FinishObservationResult): Promise<boolean> {
      if (!workChecked) {
        if (result.workChanged && observation)
          void readObservation(observation).catch(() => undefined);
        await refreshWork();
        workChecked = true;
      }
      if (!result.workChanged || work.length || !inflight) return false;
      // Give a newer turn result already arriving during the probe precedence.
      return Promise.race([
        inflight.then(
          () => true,
          () => true,
        ),
        turn().then(() => false),
      ]);
    }
    async function advanceFollow(
      result: FinishObservationResult,
    ): Promise<FinishNotice | undefined> {
      if (!followingSince || !work.length || result.workChanged) return undefined;
      const turns = followedTurns + 1;
      let limit: string | undefined;
      if (followTimeElapsed(followingSince)) limit = timeLimit;
      else if (turns >= FOLLOW_LIMIT_TURNS) limit = `${FOLLOW_LIMIT_TURNS} more turns`;
      if (limit) {
        return {
          reason: "is still working",
          result: { ...result, lastMessage: latestMessage(result) },
          work,
          limit,
          workDetails,
        };
      }
      await saveProgress(watch.records, followingSince, turns);
      followedTurns = turns;
      return undefined;
    }
    async function finishNotice(
      result: FinishObservationResult,
      reason: FinishNotificationReason,
      rechecked: boolean,
    ): Promise<FinishNotice | undefined> {
      if (reason === "finished") {
        if (await newerResultAfterWorkCheck(result)) return undefined;
        const limitNotice = await advanceFollow(result);
        if (limitNotice) return limitNotice;
      }
      let notice: Notice | undefined;
      if (rechecked && !lastObserved) {
        if (!work.length) notice = { reason: "finished", result, work };
      } else {
        notice = await following.decide(result);
      }
      if (!rechecked) lastObserved = result;
      if (reason === "finished" && !result.workChanged) {
        lastEnded = { ...result, lastMessage: latestMessage(result) };
      }
      if (!notice) return undefined;
      if (notice.reason === "ended its turn but is still working") {
        followingSince = newMark;
        return { ...notice, workDetails };
      }
      if (notice.reason !== "finished") return notice;
      const subscriptionEnds = Boolean(probe || followingSince);
      if (!result.workChanged) return { ...notice, subscriptionEnds };
      const lastMessage = latestMessage(result);
      return {
        ...notice,
        result: { ...result, lastMessage },
        subscriptionEnds,
        settledQuietly: lastMessage !== null && lastMessage === told ? "same reply" : "later reply",
      };
    }
    async function decide(
      outcome: FollowOutcome,
    ): Promise<FinishNotice | undefined | "suppressed"> {
      // A queued follow-up cannot start until the current permission is answered.
      // Its pending registration must not hold the running turn's checkpoint.
      if (outcome === FOLLOW_LIMIT || outcome.status !== "permission" || watch.pending)
        await decisions(group);
      signal.throwIfAborted();

      const rechecked = outcome === RECHECK;
      const result = rechecked
        ? { ...(lastObserved ?? RECHECK), workChanged: true as const }
        : outcome;
      if (await suppressed(record, result === FOLLOW_LIMIT ? lastObserved : result))
        return "suppressed";

      if (
        result === FOLLOW_LIMIT ||
        (rechecked && followingSince && followTimeElapsed(followingSince))
      ) {
        return {
          reason: "is still working",
          result: lastEnded ?? null,
          work: pendingWork(record),
          limit: timeLimit,
        };
      }
      if (rechecked && lastObserved?.status === "permission") return undefined;
      if (result.workChanged && !followingSince) return undefined;

      const reason = rechecked && !lastObserved ? "finished" : reasonFor(result);
      return finishNotice(result, reason, rechecked);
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
        if (notice.reason === "ended its turn but is still working")
          told = notice.result?.lastMessage ?? null;
      }
      // A removal failure retries only the commit, never the already accepted callback.
      if (notice && endsSubscription(notice.reason)) return end(true);
      current = undefined;
      workChecked = false;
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

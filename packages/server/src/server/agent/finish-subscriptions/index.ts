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
  type FinishNotificationBodyInput,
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
  /** Unsettled turns observed since following began. */
  followedTurns?: number;
}

/** The local runtime's assessment of work that can outlast an idle turn. */
export interface ChildActivity {
  running: boolean;
  providerBackgroundWork: boolean;
  queuedMessages: boolean;
  uncertain?:
    | "its background state could not be read"
    | "its runtime was replaced while being checked";
}
/**
 * Work that will start the child's next turn without a new prompt from the caller.
 * Recurring triggers such as heartbeats are not pending work: they never settle.
 */
export type PendingWork =
  | "turn"
  | "background work"
  | "possible background work"
  | "queued messages"
  | "delegated agents";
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
export const FOLLOW_LIMIT_MS = 24 * 60 * 60_000;
export const FOLLOW_LIMIT_TURNS = 50;
const RECHECK_INTERVAL_MS = 10_000;
const RECHECK = Symbol("recheck");

interface ObservationRead {
  result: Promise<FinishObservationResult>;
  ready: boolean;
  value?: FinishObservationResult;
}

interface FollowNotice extends Notice {
  unsettled?: readonly string[];
  limit?: string;
  settledQuietly?: FinishNotificationBodyInput["settledQuietly"];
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
    notice: FollowNotice,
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
          unsettled: notice.unsettled,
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
    const activityLog = createFailureLog(deps.logger);
    const now = deps.now ?? Date.now;
    const limitMs = deps.followLimitMs ?? FOLLOW_LIMIT_MS;
    // An unmarked record is a newer dispatch intent for this pair.
    let followingSince =
      !record.serverId && watch.records.every((intent) => intent.followingSince)
        ? watch.records.map((intent) => intent.followingSince!).sort()[0]
        : undefined;
    let followedTurns = followingSince
      ? Math.max(...watch.records.map((intent) => intent.followedTurns ?? 0))
      : 0;

    function persistFollowing(since: string, turns: number): Promise<void> {
      return serialize(async () => {
        // Superseded watches must never restore a removed record.
        if (signal.aborted) return;
        for (const [index, intent] of watch.records.entries()) {
          const next = { ...intent, followingSince: since, followedTurns: turns };
          await deps.store.put(next);
          watch.records[index] = next;
        }
        followingSince = since;
        followedTurns = turns;
      });
    }
    let work: readonly PendingWork[] = [];
    // The upstream timer uses the system clock. Translate a recovered timestamp when a
    // caller supplies a different clock for the fork's time-limit checks.
    const initialFollowingSince =
      followingSince && deps.now
        ? new Date(Date.now() + Date.parse(followingSince) - now()).toISOString()
        : followingSince;
    const following = createFollowing({
      records: [{ ...record, followingSince: initialFollowingSince }],
      store: {
        put: (intent) =>
          persistFollowing(deps.now ? new Date(now()).toISOString() : intent.followingSince!, 0),
      },
      limitMs,
      pendingWork: () => work,
      reasonFor,
    });
    watch.recheck = following.recheck;

    const permissions = new Set<string>();
    let observation: FinishObservationSession | undefined;
    let inflight: ObservationRead | undefined;
    let lastEnded: FinishObservationResult | undefined;
    let told: string | null | undefined;
    let waitingForPermission = false;
    /** One outcome and how far it got. Retries resume it: nothing is lost or sent twice. */
    let current:
      | { outcome: FollowOutcome; decided: boolean; notice?: FollowNotice; sent: boolean }
      | undefined;
    let remoteFailures = 0;
    let retries = 0;
    let warned = false;

    function timeLimitReached(): boolean {
      return followingSince !== undefined && now() - Date.parse(followingSince) >= limitMs;
    }
    function readObservation(session: FinishObservationSession): ObservationRead {
      if (inflight) return inflight;
      const observed: ObservationRead = {
        result: abortable(session.next(), signal),
        ready: false,
      };
      void observed.result.then(
        (result) => {
          observed.value = result;
          observed.ready = true;
          return result;
        },
        () => {
          observed.ready = true;
        },
      );
      inflight = observed;
      return observed;
    }
    async function observeNext(): Promise<FollowOutcome | undefined> {
      const timer = new AbortController();
      const nextSignal = AbortSignal.any([signal, timer.signal]);
      try {
        observation ??= await deps.open(record, signal);
        // Rechecks race a single observation read. The next call takes any result that arrived
        // during the probe or delivery instead of starting a competing read.
        const observed = readObservation(observation);
        if (timeLimitReached()) return FOLLOW_LIMIT;
        const outcome = await Promise.race([
          following.next(observed.result, nextSignal),
          ...(probe && followingSince
            ? [
                pause<typeof RECHECK>(deps.recheckIntervalMs ?? RECHECK_INTERVAL_MS, RECHECK, {
                  signal: nextSignal,
                }),
              ]
            : []),
        ]);
        if (outcome === RECHECK) {
          if (timeLimitReached()) return FOLLOW_LIMIT;
          return lastEnded && !waitingForPermission
            ? { ...lastEnded, workChanged: true }
            : undefined;
        }
        if (outcome === observed.value) inflight = undefined;
        remoteFailures = 0;
        return outcome;
      } catch (error) {
        inflight = undefined;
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
      } finally {
        timer.abort();
      }
    }
    async function readActivity(): Promise<ChildActivity | undefined> {
      if (!probe) return undefined;
      const childAgentId = record.childAgentId;
      try {
        const activity = await abortable(probe(childAgentId), signal);
        activityLog.recovered(
          childAgentId,
          { childAgentId },
          "Can tell whether the child settled again",
        );
        return activity;
      } catch (error) {
        signal.throwIfAborted();
        activityLog.failed(
          childAgentId,
          { err: error, childAgentId },
          "Could not tell whether the child settled",
        );
        return {
          running: false,
          providerBackgroundWork: false,
          queuedMessages: false,
          uncertain: "its background state could not be read",
        };
      }
    }
    async function end(notified: boolean): Promise<true> {
      await remove(watch);
      stop(watch, group);
      if (!notified) recheckCallerOf(watch);
      return true;
    }
    function updatePendingWork(activity: ChildActivity | undefined): string[] {
      const pending = new Set(pendingWork(record));
      const unsettled: string[] = [];
      if (activity?.running) {
        pending.add("turn");
        unsettled.push("started another turn");
      }
      if (activity?.queuedMessages) {
        pending.add("queued messages");
        unsettled.push("has queued messages");
      }
      if (activity?.providerBackgroundWork)
        unsettled.push("provider reports unfinished background tasks");
      if (activity?.uncertain) unsettled.push(activity.uncertain);
      if (
        (activity?.providerBackgroundWork || activity?.uncertain) &&
        !pending.has("background work")
      )
        pending.add("possible background work");
      work = [...pending];
      return unsettled;
    }

    async function decideAfterActivity(
      outcome: FinishObservationResult,
      unsettled: string[],
    ): Promise<FollowNotice | undefined> {
      const wasFollowing = followingSince !== undefined;
      if (!outcome.workChanged || outcome.lastMessage !== null) {
        lastEnded = {
          ...outcome,
          lastMessage: outcome.lastMessage ?? lastEnded?.lastMessage ?? null,
        };
      }
      if (wasFollowing && work.length && !outcome.workChanged) {
        const turns = followedTurns + 1;
        if (turns >= FOLLOW_LIMIT_TURNS) {
          return {
            reason: "is still working",
            result: lastEnded ?? outcome,
            work,
            limit: `${FOLLOW_LIMIT_TURNS} more turns`,
          };
        }
        await persistFollowing(followingSince!, turns);
      }
      const decidedOutcome =
        outcome.workChanged && outcome.lastMessage === null && lastEnded
          ? { ...outcome, lastMessage: lastEnded.lastMessage }
          : outcome;
      const notice = await following.decide(decidedOutcome);
      if (notice?.reason === "ended its turn but is still working") {
        told = outcome.lastMessage;
        return { ...notice, unsettled };
      }
      return finishNotice(notice, decidedOutcome, wasFollowing);
    }

    function finishNotice(
      notice: FollowNotice | undefined,
      outcome: FinishObservationResult,
      wasFollowing: boolean,
    ): FollowNotice | undefined {
      if (notice?.reason === "finished" && (wasFollowing || probe)) {
        let settledQuietly: FollowNotice["settledQuietly"];
        if (outcome.workChanged) {
          const reply = outcome.lastMessage;
          settledQuietly = reply && reply === told ? "same reply" : "later reply";
        }
        return { ...notice, settledQuietly, subscriptionEnds: true };
      }
      return notice;
    }

    async function decideFinished(
      outcome: FinishObservationResult,
    ): Promise<FollowNotice | undefined> {
      if (outcome.workChanged && (!followingSince || waitingForPermission)) return undefined;
      waitingForPermission = false;
      const recheckRead =
        outcome.workChanged && probe && observation ? readObservation(observation) : undefined;
      const activity = await readActivity();
      signal.throwIfAborted();

      // A real turn or permission that arrived during a probe takes precedence over a recheck.
      if (recheckRead) {
        const hasNews =
          recheckRead.ready ||
          (await Promise.race([
            recheckRead.result.then(
              () => true,
              () => true,
            ),
            turn().then(() => false),
          ]));
        if (hasNews) return undefined;
      }
      return decideAfterActivity(outcome, updatePendingWork(activity));
    }

    async function decide(
      outcome: FollowOutcome,
    ): Promise<FollowNotice | undefined | "suppressed"> {
      // A queued follow-up cannot start until the current permission is answered.
      // Its pending registration must not hold the running turn's checkpoint.
      if (outcome === FOLLOW_LIMIT || outcome.status !== "permission" || watch.pending)
        await decisions(group);
      signal.throwIfAborted();
      if (await suppressed(record, outcome === FOLLOW_LIMIT ? lastEnded : outcome))
        return "suppressed";
      if (outcome === FOLLOW_LIMIT) {
        work = pendingWork(record);
        const notice = await following.decide(outcome);
        const limit = limitMs === FOLLOW_LIMIT_MS ? "24 hours" : undefined;
        return notice && { ...notice, result: lastEnded ?? notice.result, limit };
      }

      const reason = reasonFor(outcome);
      if (reason === "finished") return decideFinished(outcome);
      waitingForPermission = reason === "needs permission";
      return following.decide(outcome);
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

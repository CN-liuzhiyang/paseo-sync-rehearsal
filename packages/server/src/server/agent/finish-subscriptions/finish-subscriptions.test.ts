import { createIdleRuntimeCleanup } from "../idle-runtime-cleanup/index.js";
import { HostObservationError } from "../host-operations/index.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { formatAgentMessage, parseAgentMessage } from "../agent-messages/envelope.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import { buildStoredAgentPayload } from "../agent-projections.js";
import pino from "pino";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  createChildActivity,
  createFinishSubscriptions,
  createJsonFinishSubscriptionStore,
  FOLLOW_LIMIT_MS,
  FOLLOW_LIMIT_TURNS,
  type ChildActivity,
  type FinishObservation,
  type FinishSubscription,
  type FinishSubscriptions,
  type PendingWork,
} from "./index.js";
import type { FinishObservationResult } from "./internal/observation-buffer.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
class Observation implements FinishObservation {
  waits: Array<{
    signal: AbortSignal;
    childAgentId: string;
    result: ReturnType<typeof deferred<FinishObservationResult>>;
  }> = [];
  permission = deferred<void>();
  opening: Promise<void> = Promise.resolve();
  openedSignals: AbortSignal[] = [];
  /** Work that will start each child's next turn by itself, as the local host reports it. */
  work = new Map<string, PendingWork[]>();
  async open(record: FinishSubscription, signal: AbortSignal) {
    this.openedSignals.push(signal);
    await this.opening;
    return { next: () => this.wait(record.childAgentId, signal), close: async () => {} };
  }
  pendingWork(record: FinishSubscription): readonly PendingWork[] {
    return record.serverId ? [] : (this.work.get(record.childAgentId) ?? []);
  }
  waitsFor(childAgentId: string) {
    return this.waits.filter((entry) => entry.childAgentId === childAgentId);
  }
  async wait(childAgentId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const result = deferred<FinishObservationResult>();
    signal.addEventListener("abort", () => result.reject(new Error("Stopped")), { once: true });
    this.waits.push({ signal, childAgentId, result });
    return result.promise;
  }
  afterPermission() {
    return this.permission.promise;
  }
}
class Delivery implements AgentMessageDelivery {
  prompts: string[] = [];
  /** Prompts as the recipient's provider receives them, inside their envelope. */
  enqueued: string[] = [];
  recipients: string[] = [];
  acknowledgments: Array<ReturnType<typeof deferred<"steered">>> = [];
  enqueue(message: Parameters<AgentMessageDelivery["enqueue"]>[0]) {
    this.prompts.push(String(message.prompt));
    this.recipients.push(message.recipientId);
    this.enqueued.push(
      formatAgentMessage({
        id: "notification",
        source: message.source ?? null,
        text: String(message.prompt),
      }),
    );
    const acknowledgment = deferred<"steered">();
    this.acknowledgments.push(acknowledgment);
    return {
      status: "queued" as const,
      messageId: "notification",
      dispatched: acknowledgment.promise,
    };
  }
  async close() {}
  async waitForDispatch() {}
}
const homes: string[] = [];
const services: FinishSubscriptions[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
type ExtraDependencies = Partial<
  Pick<
    Parameters<typeof createFinishSubscriptions>[0],
    "childActivity" | "followLimitMs" | "logger" | "now" | "recheckIntervalMs"
  >
>;
async function scenario(
  directory?: string,
  removalFailures = 0,
  retryDelayMs = 1,
  extra: ExtraDependencies = {},
) {
  const home = directory ?? (await mkdtemp(join(tmpdir(), "finish-recovery-")));
  if (!directory) homes.push(home);
  const durableStore = createJsonFinishSubscriptionStore(home);
  const store = {
    ...durableStore,
    async remove(id: string) {
      if (removalFailures > 0) {
        removalFailures--;
        throw new Error("Subscription removal unavailable");
      }
      await durableStore.remove(id);
    },
  };
  const observation = new Observation();
  const delivery = new Delivery();
  let active = true;
  const service = createFinishSubscriptions({
    store,
    messages: () => delivery,
    open: observation.open.bind(observation),
    pendingWork: observation.pendingWork.bind(observation),
    callerIsActive: async () => active,
    serverId: "origin",
    logger: createTestLogger(),
    retryDelayMs,
    ...extra,
  });
  services.push(service);
  await service.start();
  return {
    home,
    store,
    observation,
    delivery,
    service,
    archive: () => {
      active = false;
    },
  };
}
const intent = { callerAgentId: "parent", childAgentId: "child" };
function outcome(
  status: "idle" | "running" | "closed" | "error" = "closed",
  childAgentId = "child",
  lastMessage = "Partial work saved",
): FinishObservationResult {
  return {
    status: status === "error" ? "error" : "idle",
    final: buildStoredAgentPayload(
      {
        id: childAgentId,
        provider: "codex",
        cwd: "/tmp",
        title: "Child",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        labels: { "paseo.parent-agent-id": "parent" },
        lastStatus: status,
      },
      ["codex"],
      (_provider, own) => own ?? {},
    ),
    lastMessage,
    error: null,
  };
}
// Follow state is persisted between turns, so each poll allows time for disk writes.
const EVENTUALLY = { interval: 5, timeout: 15_000 } as const;
async function until(check: () => boolean) {
  await expect.poll(check, EVENTUALLY).toBe(true);
}

test("retains intent until parent dispatch acknowledgment, then restart sends nothing", async () => {
  const first = await scenario();
  await first.service.register(intent);
  await until(() => first.observation.waits.length === 1);
  first.observation.waits[0]!.result.resolve(outcome());
  await until(() => first.delivery.prompts.length === 1);
  expect(first.delivery.prompts[0]).toContain("was closed");
  expect(first.delivery.prompts[0]).toContain("Partial work saved");
  expect(await first.store.list()).toHaveLength(1);
  first.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await first.store.list()).length).toBe(0);
  await first.service.close();
  const restarted = await scenario(first.home);
  expect(restarted.observation.waits).toHaveLength(0);
});

test("restart coalesces predecessor and queued candidate into one settled notification", async () => {
  const first = await scenario();
  await first.service.register(intent);
  await first.service.register(intent, true);
  expect(await first.store.list()).toHaveLength(2);
  await first.service.close();
  const restarted = await scenario(first.home);
  await until(() => restarted.observation.waits.length === 1);
  restarted.observation.waits[0]!.result.resolve(outcome());
  await until(() => restarted.delivery.prompts.length === 1);
  restarted.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await restarted.store.list()).length).toBe(0);
  expect(restarted.delivery.prompts).toHaveLength(1);
});

test("rejected queued follow-up preserves the predecessor and its buffered finish", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const pending = await state.service.register(intent, true);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await Promise.resolve();
  expect(state.delivery.prompts).toHaveLength(0);
  await pending.reject();
  await until(() => state.delivery.prompts.length === 1);
  expect(await state.store.list()).toHaveLength(1);
});

test("accepted replacement ignores old idle and stale acknowledgment cannot delete new intent", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  const next = await state.service.register(intent, true);
  next.accept();
  await until(() => state.observation.waits.length === 2);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(1);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 2);
});

test("shutdown before dispatch acknowledgment leaves intent for recovery", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome());
  await until(() => state.delivery.prompts.length === 1);
  await state.service.close();
  state.delivery.acknowledgments[0]!.resolve("steered");
  const restarted = await scenario(state.home);
  await until(() => restarted.observation.waits.length === 1);
  restarted.observation.waits[0]!.result.resolve(outcome());
  await until(() => restarted.delivery.prompts.length === 1);
});

test("remote recovery before three failed observations still reports child completion", async () => {
  const first = await scenario();
  await first.service.register({ ...intent, serverId: "remote" });
  await first.service.close();
  const state = await scenario(first.home);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.reject(new HostObservationError("unreachable"));
  await until(() => state.observation.waits.length === 2);
  expect(await state.store.list()).toHaveLength(1);
  expect(state.delivery.prompts).toHaveLength(0);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("Server: remote");
});

test("archived parent suppresses delivery and removes obsolete intent", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.archive();
  state.observation.waits[0]!.result.resolve(outcome());
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  expect(state.delivery.prompts).toHaveLength(0);
});

test("permission checkpoint retains intent and completion reports after permission clears", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const result = outcome("running");
  result.status = "permission";
  result.final!.pendingPermissions = [
    {
      id: "permission",
      name: "Write",
      input: { path: "file" },
      kind: "tool",
    } as (typeof result.final.pendingPermissions)[number],
  ];
  state.observation.waits[0]!.result.resolve(result);
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("respond_to_permission");
  expect(await state.store.list()).toHaveLength(1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  state.observation.permission.resolve();
  await until(() => state.observation.waits.length === 2);
  state.observation.waits[1]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 2);
});

test("coalesced unconditional follow-up survives detachment of a parent-owned creation", async () => {
  const first = await scenario();
  await first.service.register({ ...intent, requireParentOwnership: true });
  await first.service.register(intent, true);
  await first.service.close();
  const restarted = await scenario(first.home);
  await until(() => restarted.observation.waits.length === 1);
  const detached = outcome();
  detached.final!.labels = {};
  restarted.observation.waits[0]!.result.resolve(detached);
  await until(() => restarted.delivery.prompts.length === 1);
});

test("detached child suppresses a parent-owned creation subscription", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, requireParentOwnership: true });
  await until(() => state.observation.waits.length === 1);
  const detached = outcome();
  detached.final!.labels = {};
  state.observation.waits[0]!.result.resolve(detached);
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  expect(state.delivery.prompts).toHaveLength(0);
});

test("dispatch failure retains intent and retries the ordinary finish notification", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome());
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.reject(new Error("Provider unavailable"));
  await until(() => state.delivery.prompts.length === 2);
  expect(await state.store.list()).toHaveLength(1);
  expect(state.observation.waits).toHaveLength(1);
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
});

test("error and missing-child notifications never claim successful completion", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("error"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("errored");
  await state.service.register({ ...intent, childAgentId: "missing-child" });
  await until(() => state.observation.waits.length === 2);
  state.observation.waits[1]!.result.resolve({
    status: "error",
    final: null,
    error: "Agent not found: missing-child",
    lastMessage: null,
  });
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toContain("is unavailable");
  expect(state.delivery.prompts[1]).not.toContain("finished");
});

test("finish notification limits a long last response and points to activity for the remainder", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  const result = outcome("idle");
  result.lastMessage = "x".repeat(4100);
  state.observation.waits[0]!.result.resolve(result);
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("x".repeat(4000));
  expect(state.delivery.prompts[0]).not.toContain("x".repeat(4001));
  expect(state.delivery.prompts[0]).toContain("get_agent_activity");
});

test("three failed remote observations consume intent only after unavailable-notification acknowledgment", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  for (let attempt = 0; attempt < 3; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("unreachable"));
  }
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain(
    "Could not observe child agent child on host remote after three failed attempts.",
  );
  expect(state.delivery.prompts[0]).toContain("Status of child agent child (child) is unknown.");
  expect(state.delivery.prompts[0]).not.toContain("finished.");
  expect(await state.store.list()).toHaveLength(1);
  expect(state.observation.waits).toHaveLength(3);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
  await state.service.close();
  const restarted = await scenario(state.home);
  expect(restarted.observation.waits).toEqual([]);
  expect(restarted.delivery.prompts).toEqual([]);
});

test("connecting does not spend the remote failure budget and recovery before three failures still completes", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  for (let attempt = 0; attempt < 4; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("connecting"));
  }
  for (let attempt = 4; attempt < 6; attempt++) {
    await until(() => state.observation.waits.length === attempt + 1);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[attempt]!.result.reject(new HostObservationError("unreachable"));
  }
  await until(() => state.observation.waits.length === 7);
  expect(state.delivery.prompts).toEqual([]);
  state.observation.waits[6]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("finished.");
});

test("removed-host notice retries parent dispatch without observing again or deleting unacknowledged intent", async () => {
  const state = await scenario();
  await state.service.register({ ...intent, serverId: "remote" });
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.reject(new HostObservationError("removed"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("Host remote was removed or is unavailable.");
  expect(state.delivery.prompts[0]).toContain("Status of child agent child (child) is unknown.");
  state.delivery.acknowledgments[0]!.reject(new Error("Parent provider unavailable"));
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toBe(state.delivery.prompts[0]);
  expect(state.observation.waits).toHaveLength(1);
  expect(await state.store.list()).toHaveLength(1);
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length).toBe(0);
});

test("failed removal after dispatch acknowledgment retries only storage, preserving the accepted outcome", async () => {
  const state = await scenario(undefined, 2, 1000);
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("idle"));
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, { timeout: 10000 }).toBe(0);
  expect(state.delivery.prompts).toHaveLength(1);
  expect(state.delivery.prompts[0]).toContain("finished.");
  expect(state.observation.waits).toHaveLength(1);
});

test("shutdown during observation setup owns rejection of the already-canceled next result", async () => {
  const state = await scenario();
  const opening = deferred<void>();
  state.observation.opening = opening.promise;
  await state.service.register(intent);
  await until(() => state.observation.openedSignals.length === 1);
  const closing = state.service.close();
  await until(() => state.observation.openedSignals[0]!.aborted);
  opening.resolve();
  await closing;
  expect(await state.store.list()).toHaveLength(1);
  expect(state.delivery.prompts).toEqual([]);
});

test("remote finish intent protects its caller through registration, observation and delivery", async () => {
  const s = await scenario();
  let time = 61 * 60_000;
  let collected = false;
  const runtime = {
    identity: {},
    agentId: "parent",
    parentAgentId: undefined,
    provider: "test",
    sessionId: "parent",
    lastActivityAt: 0,
    isEligible: () => !collected,
    closeIfEligible: async (revalidate: () => boolean) => {
      if (!revalidate()) return false;
      collected = true;
      return true;
    },
  };
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    logger: createTestLogger(),
    now: () => time,
    runtimes: () => (collected ? [] : [runtime]),
    isProtected: (agentId) => s.service.hasPendingForCaller(agentId),
    schedule: () => () => {},
  });
  const savedPut = s.store.put.bind(s.store);
  const writing = deferred<void>();
  s.store.put = async (record) => {
    await writing.promise;
    await savedPut(record);
  };
  const registration = s.service.register({ ...intent, serverId: "remote" }, true);
  const protectedDuringRegistration = s.service.hasPendingForCaller?.("parent") ?? false;
  writing.resolve();
  const accepted = await registration;
  expect(protectedDuringRegistration).toBe(true);
  expect((await cleanup.sweep()).collected).toEqual([]);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  accepted.accept();
  await until(() => s.observation.waits.length === 1);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  s.observation.waits[0]!.result.resolve(outcome());
  await until(() => s.delivery.prompts.length === 1);
  expect(s.service.hasPendingForCaller("parent")).toBe(true);
  s.delivery.acknowledgments[0]!.resolve("steered");
  await until(() => !s.service.hasPendingForCaller("parent"));
  expect(await s.store.list()).toEqual([]);
  time = 62 * 60_000;
  expect((await cleanup.sweep()).collected).toEqual([]);
  time = 122 * 60_000;
  expect((await cleanup.sweep()).collected).toHaveLength(1);
  await cleanup.close();
});

test("finish recovery protects callers before durable intent has loaded", async () => {
  const s = await scenario();
  await s.service.register({ ...intent, serverId: "remote" });
  await s.service.close();
  const loading = deferred<void>();
  const recovered = createFinishSubscriptions({
    store: {
      ...s.store,
      list: async () => {
        await loading.promise;
        return s.store.list();
      },
    },
    messages: () => s.delivery,
    open: s.observation.open.bind(s.observation),
    pendingWork: s.observation.pendingWork.bind(s.observation),
    callerIsActive: async () => true,
    serverId: "origin",
    logger: createTestLogger(),
  });
  services.push(recovered);
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  const starting = recovered.start();
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  loading.resolve();
  await starting;
  expect(recovered.hasPendingForCaller("parent")).toBe(true);
  expect(recovered.hasPendingForCaller("unrelated")).toBe(false);
});

const SETTLED: ChildActivity = {
  running: false,
  providerBackgroundWork: false,
  queuedMessages: false,
};
/** A child whose provider activity the test flips between busy and settled. */
function childWithActivity() {
  const activity = { ...SETTLED };
  let activityChecks = 0;
  return {
    activity,
    activityChecks: () => activityChecks,
    childActivity: async () => {
      activityChecks++;
      return { ...activity };
    },
  };
}
function reply(lastMessage: string, childAgentId = "child"): FinishObservationResult {
  return outcome("idle", childAgentId, lastMessage);
}
// Recheck is off unless a test is about it: the observation double never ends a wait by itself.
const NO_RECHECK = 3_600_000;

test("a turn that ends with background work notifies once as not final, then the settled turn delivers the real reply", async () => {
  const child = childWithActivity();
  const state = await scenario(undefined, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: NO_RECHECK,
  });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  child.activity.providerBackgroundWork = true;
  state.observation.waits[0]!.result.resolve(reply("Tests are running, I will report when done"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("ended its turn");
  expect(state.delivery.prompts[0]).toContain("provider reports unfinished background tasks");
  expect(state.delivery.prompts[0]).toContain("This is not its final reply");
  expect(state.delivery.prompts[0]).toContain("Tests are running, I will report when done");
  state.delivery.acknowledgments[0]!.resolve("steered");
  // The subscription stays, and the record says it is following.
  await until(() => state.observation.waits.length === 2);
  const [record] = await state.store.list();
  expect(record?.followingSince).toEqual(expect.any(String));
  expect(state.delivery.prompts).toHaveLength(1);

  child.activity.providerBackgroundWork = false;
  state.observation.waits[1]!.result.resolve(reply("All 412 tests passed"));
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toContain("finished.");
  expect(state.delivery.prompts[1]).toContain("All 412 tests passed");
  expect(state.delivery.prompts[1]).toContain("This finish subscription has ended.");
  expect(state.delivery.prompts[1]).not.toContain("not its final reply");
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, EVENTUALLY).toBe(0);
  expect(state.delivery.prompts).toHaveLength(2);
});

test("a child that stays idle after its background work ended gets a final notice from the recheck", async () => {
  const child = childWithActivity();
  const state = await scenario(undefined, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: 5,
  });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  child.activity.providerBackgroundWork = true;
  state.observation.waits[0]!.result.resolve(reply("Waiting for the long job"));
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await until(() => state.observation.waits.length === 2);
  // The job ends without waking the child: no further turn ever comes.
  child.activity.providerBackgroundWork = false;
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toContain("background work has ended");
  expect(state.delivery.prompts[1]).toContain("did not start a new turn");
  expect(state.delivery.prompts[1]).toContain("Waiting for the long job");
  expect(state.delivery.prompts[1]).toContain("This finish subscription has ended.");
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, EVENTUALLY).toBe(0);
  // Polling settled the subscription while its next observation remained pending.
  expect(state.observation.waits).toHaveLength(2);
});

test("a recheck stays quiet while the child still has queued messages or is mid-turn", async () => {
  const child = childWithActivity();
  const state = await scenario(undefined, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: 5,
  });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  child.activity.queuedMessages = true;
  state.observation.waits[0]!.result.resolve(reply("Queued work ahead"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("queued messages");
  state.delivery.acknowledgments[0]!.resolve("steered");
  await until(() => state.observation.waits.length === 2);
  const queuedChecks = child.activityChecks();
  await until(() => child.activityChecks() > queuedChecks);
  expect(state.delivery.prompts).toHaveLength(1);

  const runningChecks = child.activityChecks();
  child.activity.queuedMessages = false;
  child.activity.running = true;
  await until(() => child.activityChecks() > runningChecks);
  expect(state.delivery.prompts).toHaveLength(1);
  expect(await state.store.list()).toHaveLength(1);
});

test("turns that end while still working are silent after the first not-final notice", async () => {
  const child = childWithActivity();
  const state = await scenario(undefined, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: NO_RECHECK,
  });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  child.activity.providerBackgroundWork = true;
  state.observation.waits[0]!.result.resolve(reply("Started"));
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  for (let turn = 1; turn <= 3; turn++) {
    await until(() => state.observation.waits.length === turn + 1);
    state.observation.waits[turn]!.result.resolve(reply(`Still going, turn ${turn}`));
  }
  await until(() => state.observation.waits.length === 5);
  expect(state.delivery.prompts).toHaveLength(1);
  expect(await state.store.list()).toHaveLength(1);

  child.activity.providerBackgroundWork = false;
  state.observation.waits[4]!.result.resolve(reply("Done at last"));
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toContain("Done at last");
});

test("mutual delegations with real background work stop following a child at the turn limit", async () => {
  const state = await scenario(undefined, 0, 1, {
    childActivity: async (childAgentId) => ({
      ...SETTLED,
      providerBackgroundWork: childAgentId === "b",
    }),
    recheckIntervalMs: NO_RECHECK,
  });
  // b has work of its own, so this cycle can still make progress.
  state.observation.work.set("b", ["background work"]);
  await state.service.register({ callerAgentId: "a", childAgentId: "b" });
  await state.service.register({ callerAgentId: "b", childAgentId: "a" });
  await until(() => state.observation.waits.length === 2);
  const waitsOf = state.observation.waitsFor.bind(state.observation);
  waitsOf("b")[0]!.result.resolve(reply("b is waiting on a", "b"));
  waitsOf("a")[0]!.result.resolve(reply("a is waiting on b", "a"));
  await until(() => state.delivery.prompts.length === 2);
  const toB = state.delivery.recipients.indexOf("b");
  expect(state.delivery.prompts[toB]).toContain("This is not its final reply");
  expect(state.delivery.prompts[toB]).toMatch(/delegated agent|agents it is waiting on/);
  expect(state.delivery.recipients.slice().sort()).toEqual(["a", "b"]);
  state.delivery.acknowledgments[0]!.resolve("steered");
  state.delivery.acknowledgments[1]!.resolve("steered");

  // b keeps ending turns without settling; a's subscription on b gives up at the limit.
  for (let turn = 1; turn <= FOLLOW_LIMIT_TURNS; turn++) {
    await until(() => waitsOf("b").length === turn + 1);
    waitsOf("b")[turn]!.result.resolve(reply(`b turn ${turn}`, "b"));
  }
  await until(() => state.delivery.prompts.length === 3);
  expect(state.delivery.prompts[2]).toContain("stopped following");
  expect(state.delivery.prompts[2]).toContain("b turn " + FOLLOW_LIMIT_TURNS);
  expect(state.delivery.recipients[2]).toBe("a");
  state.delivery.acknowledgments[2]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, EVENTUALLY).toBe(1);

  // With a's subscription gone, b no longer waits on anyone, and a's next turn settles for real.
  await until(() => waitsOf("a").length === 2);
  waitsOf("a")[1]!.result.resolve(reply("a is done", "a"));
  await until(() => state.delivery.prompts.length === 4);
  expect(state.delivery.recipients[3]).toBe("b");
  expect(state.delivery.prompts[3]).toContain("This finish subscription has ended.");
  state.delivery.acknowledgments[3]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, EVENTUALLY).toBe(0);
  expect(state.delivery.prompts).toHaveLength(4);
});

test("a child still working after the time limit gets a stopped-following notice", async () => {
  const child = childWithActivity();
  let now = Date.parse("2026-10-29T00:00:00Z");
  const state = await scenario(undefined, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: 5,
    now: () => now,
  });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  child.activity.providerBackgroundWork = true;
  state.observation.waits[0]!.result.resolve(reply("Long job started"));
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await until(() => state.observation.waits.length === 2);
  now += FOLLOW_LIMIT_MS + 1;
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toContain("stopped following");
  expect(state.delivery.prompts[1]).toContain("Long job started");
  state.delivery.acknowledgments[1]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, EVENTUALLY).toBe(0);
});

test("restart keeps following without repeating the not-final notice, and the settled turn reports", async () => {
  const child = childWithActivity();
  const first = await scenario(undefined, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: NO_RECHECK,
  });
  await first.service.register(intent);
  await until(() => first.observation.waits.length === 1);
  child.activity.providerBackgroundWork = true;
  first.observation.waits[0]!.result.resolve(reply("Started the job"));
  await until(() => first.delivery.prompts.length === 1);
  first.delivery.acknowledgments[0]!.resolve("steered");
  await expect
    .poll(async () => (await first.store.list())[0]?.followingSince, EVENTUALLY)
    .toEqual(expect.any(String));
  await first.service.close();

  const restarted = await scenario(first.home, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: NO_RECHECK,
  });
  await until(() => restarted.observation.waits.length === 1);
  // The initial snapshot of an idle child that still has work: nothing new to say.
  restarted.observation.waits[0]!.result.resolve(reply("Started the job"));
  await until(() => restarted.observation.waits.length === 2);
  expect(restarted.delivery.prompts).toEqual([]);

  child.activity.providerBackgroundWork = false;
  restarted.observation.waits[1]!.result.resolve(reply("Job finished"));
  await until(() => restarted.delivery.prompts.length === 1);
  expect(restarted.delivery.prompts[0]).toContain("Job finished");
  expect(restarted.delivery.prompts[0]).toContain("This finish subscription has ended.");
});

test("restart reports a settled child straight away when it was being followed", async () => {
  const child = childWithActivity();
  const first = await scenario(undefined, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: NO_RECHECK,
  });
  await first.service.register(intent);
  await until(() => first.observation.waits.length === 1);
  child.activity.providerBackgroundWork = true;
  first.observation.waits[0]!.result.resolve(reply("Started the job"));
  await until(() => first.delivery.prompts.length === 1);
  first.delivery.acknowledgments[0]!.resolve("steered");
  await expect
    .poll(async () => (await first.store.list())[0]?.followingSince, EVENTUALLY)
    .toEqual(expect.any(String));
  await first.service.close();

  child.activity.providerBackgroundWork = false;
  const restarted = await scenario(first.home, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: NO_RECHECK,
  });
  await until(() => restarted.observation.waits.length === 1);
  restarted.observation.waits[0]!.result.resolve(reply("Job finished while the daemon was down"));
  await until(() => restarted.delivery.prompts.length === 1);
  expect(restarted.delivery.prompts[0]).toContain("Job finished while the daemon was down");
  expect(restarted.delivery.prompts[0]).not.toContain("not its final reply");
});

test("a new prompt to the child replaces a subscription that is already following it", async () => {
  const child = childWithActivity();
  const state = await scenario(undefined, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: NO_RECHECK,
  });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  child.activity.providerBackgroundWork = true;
  state.observation.waits[0]!.result.resolve(reply("Started"));
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await until(() => state.observation.waits.length === 2);

  const next = await state.service.register(intent, true);
  next.accept();
  await until(() => state.observation.waits.length === 3);
  expect(state.observation.waits[1]!.signal.aborted).toBe(true);
  await expect.poll(async () => (await state.store.list()).length, EVENTUALLY).toBe(1);
  expect((await state.store.list())[0]?.followingSince).toBeUndefined();

  child.activity.providerBackgroundWork = false;
  state.observation.waits[2]!.result.resolve(reply("Second job done"));
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toContain("Second job done");
  expect(state.delivery.prompts[1]).toContain("This finish subscription has ended.");
});

test("without a way to tell, a finished turn is final exactly as before", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(reply("Done, or so I say"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("finished.");
  expect(state.delivery.prompts[0]).not.toContain("This is not its final reply");
  expect(state.delivery.prompts[0]).not.toContain("This finish subscription has ended.");
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, EVENTUALLY).toBe(0);
});

test("a child on another host is never followed, whatever the local activity says", async () => {
  const child = childWithActivity();
  child.activity.providerBackgroundWork = true;
  const state = await scenario(undefined, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: NO_RECHECK,
  });
  state.observation.work.set("child", ["background work"]);
  await state.service.register({ ...intent, serverId: "remote" });
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(reply("Remote result"));
  await until(() => state.delivery.prompts.length === 1);
  expect(child.activityChecks()).toBe(0);
  expect(state.delivery.prompts[0]).toContain("finished.");
  expect(state.delivery.prompts[0]).not.toContain("This is not its final reply");
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, EVENTUALLY).toBe(0);
});

test("errors end the subscription even while background work is reported", async () => {
  const child = childWithActivity();
  child.activity.providerBackgroundWork = true;
  const state = await scenario(undefined, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: NO_RECHECK,
  });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(outcome("error"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("errored");
  expect(state.delivery.prompts[0]).not.toContain("This is not its final reply");
  state.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await state.store.list()).length, EVENTUALLY).toBe(0);
});

// --- What the review of the first round found ---

test("a terminal result that arrives while a recheck is probing supplies the final reply", async () => {
  const probe = deferred<ChildActivity>();
  let calls = 0;
  const state = await scenario(undefined, 0, 1, {
    childActivity: async () => {
      calls++;
      return calls === 1 ? { ...SETTLED, providerBackgroundWork: true } : probe.promise;
    },
    recheckIntervalMs: 5,
  });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(reply("INTERMEDIATE: tests running"));
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  await until(() => calls === 2);
  // The child ends its real turn while the recheck is still asking, and then the probe says settled.
  state.observation.waits[1]!.result.resolve(reply("FINAL: all tests passed"));
  probe.resolve({ ...SETTLED });
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toContain("finished.");
  expect(state.delivery.prompts[1]).toContain("FINAL: all tests passed");
  expect(state.delivery.prompts[1]).not.toContain("INTERMEDIATE");
  expect(state.delivery.prompts[1]).not.toContain("did not start a new turn");
});

test("a background probe that fails keeps the subscription alive instead of calling the child settled", async () => {
  const idleChild = {
    lifecycle: "idle",
    session: {
      canStopRuntime: async () => {
        throw new Error("background inventory temporarily unavailable");
      },
    },
  };
  const childActivity = createChildActivity({
    agentManager: { getAgent: () => idleChild as never },
    messages: () => ({ hasPending: () => false }) as unknown as AgentMessageDelivery,
    logger: createTestLogger(),
  });
  const state = await scenario(undefined, 0, 1, { childActivity, recheckIntervalMs: NO_RECHECK });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(reply("INTERMEDIATE: background job pending"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("This is not its final reply");
  expect(state.delivery.prompts[0]).toContain("its background state could not be read");
  expect(state.delivery.prompts[0]).not.toContain("This finish subscription has ended.");
});

test("an activity check that throws outright is not read as a settled child", async () => {
  const state = await scenario(undefined, 0, 1, {
    childActivity: async () => {
      throw new Error("activity unavailable");
    },
    recheckIntervalMs: NO_RECHECK,
  });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(reply("Partial"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("This is not its final reply");
  expect(state.delivery.prompts[0]).toContain("its background state could not be read");
});

test("an activity check that keeps throwing is logged once, and once more when it answers again", async () => {
  const lines: Array<{ level: number; msg: string }> = [];
  const logger = pino({ level: "info" }, { write: (line: string) => lines.push(JSON.parse(line)) });
  let throwing = true;
  let calls = 0;
  const state = await scenario(undefined, 0, 1, {
    childActivity: async () => {
      calls++;
      if (throwing) throw new Error("activity unavailable");
      return { ...SETTLED, providerBackgroundWork: true };
    },
    recheckIntervalMs: 5,
    logger,
  });
  const fromActivity = (level: number) =>
    lines.filter((line) => line.level === level && /settled/.test(line.msg));
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  state.observation.waits[0]!.result.resolve(reply("Partial"));
  await until(() => state.delivery.prompts.length === 1);
  state.delivery.acknowledgments[0]!.resolve("steered");
  // Several failed rechecks still produce a single warning.
  await until(() => calls >= 6);
  expect(fromActivity(40)).toHaveLength(1);
  throwing = false;
  await until(() => fromActivity(30).length === 1);
  const answered = calls;
  await until(() => calls >= answered + 3);
  expect(fromActivity(30)).toHaveLength(1);
  throwing = true;
  await until(() => fromActivity(40).length === 2);
});

test("a recovered follow enforces its time limit without waiting for another terminal event", async () => {
  const now = Date.parse("2026-10-29T00:00:00Z");
  const first = await scenario();
  await first.store.put({
    ...intent,
    id: "expired",
    followingSince: new Date(now - FOLLOW_LIMIT_MS - 1).toISOString(),
    followedTurns: 12,
  });
  await first.service.close();
  const restarted = await scenario(first.home, 0, 1, {
    childActivity: async () => ({ ...SETTLED, running: true }),
    recheckIntervalMs: 5,
    now: () => now,
  });
  // The child never reports anything: only the clock can end this.
  await until(() => restarted.observation.waits.length === 1);
  await until(() => restarted.delivery.prompts.length === 1);
  expect(restarted.delivery.prompts[0]).toContain("stopped following");
  expect(restarted.delivery.prompts[0]).toContain("No reply was recorded");
  expect(restarted.delivery.prompts[0]).toContain("get_agent_activity");
  expect(restarted.delivery.prompts[0]).not.toContain("<agent-response>");
  restarted.delivery.acknowledgments[0]!.resolve("steered");
  await expect.poll(async () => (await restarted.store.list()).length, EVENTUALLY).toBe(0);
});

test("a restart after the not-final notice went out neither repeats it nor restarts the time limit", async () => {
  const extra = {
    childActivity: async () => ({ ...SETTLED, providerBackgroundWork: true }),
    recheckIntervalMs: NO_RECHECK,
  };
  const first = await scenario(undefined, 0, 5000, extra);
  const put = first.store.put.bind(first.store);
  const marking = deferred<void>();
  let marks = 0;
  first.store.put = async (record) => {
    if (record.followingSince) {
      marks++;
      await marking.promise;
    }
    return put(record);
  };
  await first.service.register(intent);
  await until(() => first.observation.waits.length === 1);
  first.observation.waits[0]!.result.resolve(reply("INTERMEDIATE"));
  // The mark goes to disk before the caller is told anything.
  await until(() => marks === 1 || first.delivery.prompts.length > 0);
  expect(first.delivery.prompts).toHaveLength(0);
  marking.resolve();
  await until(() => first.delivery.prompts.length === 1);
  const [marked] = await first.store.list();
  expect(marked?.followingSince).toEqual(expect.any(String));
  // Shut down before the caller's acknowledgment arrives.
  await first.service.close();

  const restarted = await scenario(first.home, 0, 1, extra);
  await until(() => restarted.observation.waits.length === 1);
  restarted.observation.waits[0]!.result.resolve(reply("INTERMEDIATE"));
  await until(() => restarted.observation.waits.length === 2);
  expect(restarted.delivery.prompts).toEqual([]);
  await expect
    .poll(async () => (await restarted.store.list())[0]?.followedTurns, EVENTUALLY)
    .toBe(1);
  expect((await restarted.store.list())[0]?.followingSince).toBe(marked?.followingSince);
});

test('a recheck final does not call a reply "already received" when the caller never got it', async () => {
  const child = childWithActivity();
  const state = await scenario(undefined, 0, 1, {
    childActivity: child.childActivity,
    recheckIntervalMs: 5,
  });
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  child.activity.providerBackgroundWork = true;
  state.observation.waits[0]!.result.resolve(reply("Reply A"));
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("Reply A");
  state.delivery.acknowledgments[0]!.resolve("steered");
  await until(() => state.observation.waits.length === 2);
  // Another turn ends while the job still runs: silent, so the caller never sees B.
  state.observation.waits[1]!.result.resolve(reply("Reply B"));
  await until(() => state.observation.waits.length === 3);
  expect(state.delivery.prompts).toHaveLength(1);
  child.activity.providerBackgroundWork = false;
  await until(() => state.delivery.prompts.length === 2);
  expect(state.delivery.prompts[1]).toContain("background work has ended");
  expect(state.delivery.prompts[1]).toContain("Reply B");
  expect(state.delivery.prompts[1]).not.toContain("you already received");
  expect(state.delivery.prompts[1]).toContain("This finish subscription has ended.");
});

test("an undispatched follow-up does not block the running child's permission notification", async () => {
  const state = await scenario();
  await state.service.register(intent);
  await until(() => state.observation.waits.length === 1);
  await state.service.register(intent, true);
  const result = outcome("running");
  result.status = "permission";
  result.final!.pendingPermissions = [
    {
      id: "approval",
      provider: "codex",
      name: "Bash",
      kind: "tool",
      input: { command: "run tests" },
    } as NonNullable<typeof result.final>["pendingPermissions"][number],
  ];
  state.observation.waits[0]!.result.resolve(result);
  await until(() => state.delivery.prompts.length === 1);
  expect(state.delivery.prompts[0]).toContain("needs permission");
  expect(state.delivery.prompts[0]).toContain("approval");
  expect(await state.store.list()).toHaveLength(2);
});

describe("a child that ends its turn while it is still working", () => {
  async function following(state: Awaited<ReturnType<typeof scenario>>) {
    await state.service.register(intent);
    await until(() => state.observation.waits.length === 1);
    state.observation.work.set("child", ["background work"]);
    state.observation.waits[0]!.result.resolve(outcome("idle", "child", "Waiting for the build"));
    await until(() => state.delivery.prompts.length === 1);
    state.delivery.acknowledgments[0]!.resolve("steered");
    await until(() => state.observation.waits.length === 2);
  }

  test("reports one interim notice, then finished with the reply of the turn that settles it", async () => {
    const state = await scenario();
    await following(state);
    const interim = state.delivery.prompts[0]!;
    expect(interim).toContain("Agent child (Child) ended its turn");
    expect(interim).toContain("background work");
    expect(interim).toContain("This is not its final reply");
    expect(interim).toContain("Waiting for the build");
    expect(interim).not.toContain("Child) finished.");
    expect(parseAgentMessage(state.delivery.enqueued[0]!)).toMatchObject({
      source: { kind: "agent-notification", event: "message" },
    });
    expect(await state.store.list()).toEqual([
      expect.objectContaining({ followingSince: expect.any(String) }),
    ]);

    state.observation.work.set("child", []);
    state.observation.waits[1]!.result.resolve(outcome("idle", "child", "FINAL: done"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent child (Child) finished.");
    expect(state.delivery.prompts[1]).toContain("FINAL: done");
    expect(parseAgentMessage(state.delivery.enqueued[1]!)).toMatchObject({
      source: { event: "finished" },
    });
    state.delivery.acknowledgments[1]!.resolve("steered");
    await expect.poll(async () => (await state.store.list()).length).toBe(0);
    // A turn a person starts after the child settled has no observer left to report it.
    expect(state.observation.waits).toHaveLength(2);
    expect(state.service.hasPendingForCaller("parent")).toBe(false);
  });

  test("stays silent for turns that end while work is still pending", async () => {
    const state = await scenario();
    await following(state);
    state.observation.waits[1]!.result.resolve(outcome("idle", "child", "Still waiting"));
    await until(() => state.observation.waits.length === 3);
    expect(state.delivery.prompts).toHaveLength(1);
    state.observation.work.set("child", []);
    state.observation.waits[2]!.result.resolve(outcome("idle", "child", "FINAL"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("finished.");
  });

  test("sends finished when its work drains while it is idle, without another turn", async () => {
    const state = await scenario();
    await following(state);
    state.observation.work.set("child", []);
    state.observation.waits[1]!.result.resolve({
      ...outcome("idle", "child", "Waiting for the build"),
      workChanged: true,
    });
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent child (Child) finished.");
  });

  test("ignores a work change before the child's first turn ends", async () => {
    const state = await scenario();
    await state.service.register(intent);
    await until(() => state.observation.waits.length === 1);
    state.observation.waits[0]!.result.resolve({ ...outcome("idle"), workChanged: true });
    await until(() => state.observation.waits.length === 2);
    expect(state.delivery.prompts).toEqual([]);
    state.observation.waits[1]!.result.resolve(outcome("idle"));
    await until(() => state.delivery.prompts.length === 1);
    expect(state.delivery.prompts[0]).toContain("finished.");
  });

  test("restart while following neither repeats the notice nor loses the final finish", async () => {
    const first = await scenario();
    await following(first);
    await first.service.close();
    const restarted = await scenario(first.home);
    await until(() => restarted.observation.waits.length === 1);
    restarted.observation.work.set("child", ["queued messages"]);
    restarted.observation.waits[0]!.result.resolve(outcome("idle", "child", "Still waiting"));
    await until(() => restarted.observation.waits.length === 2);
    expect(restarted.delivery.prompts).toEqual([]);
    restarted.observation.work.set("child", []);
    restarted.observation.waits[1]!.result.resolve(outcome("idle", "child", "FINAL"));
    await until(() => restarted.delivery.prompts.length === 1);
    expect(restarted.delivery.prompts[0]).toContain("finished.");
    expect(restarted.delivery.prompts[0]).toContain("FINAL");
  });

  test("a permission request raised after waking up reaches the parent", async () => {
    const state = await scenario();
    await following(state);
    const result = outcome("running");
    result.status = "permission";
    result.final!.pendingPermissions = [
      { id: "plan", name: "ExitPlanMode", input: {}, kind: "plan" } as NonNullable<
        typeof result.final
      >["pendingPermissions"][number],
    ];
    state.observation.waits[1]!.result.resolve(result);
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("needs permission");
    expect(state.delivery.prompts[1]).toContain("respond_to_permission");
    state.delivery.acknowledgments[1]!.resolve("steered");
    await until(() => state.observation.waits.length === 3);
    state.observation.work.set("child", []);
    state.observation.waits[2]!.result.resolve(outcome("idle", "child", "Plan approved and done"));
    await until(() => state.delivery.prompts.length === 3);
    expect(state.delivery.prompts[2]).toContain("finished.");
    expect(state.delivery.prompts[2]).toContain("Plan approved and done");
  });

  test("a helper waiting on its own delegated agent is followed until that delegation settles", async () => {
    const state = await scenario();
    await state.service.register({ callerAgentId: "parent", childAgentId: "helper" });
    await state.service.register({ callerAgentId: "helper", childAgentId: "sub" });
    await until(() => state.observation.waits.length === 2);
    const wait = (child: string, index = 0) => state.observation.waitsFor(child)[index]!;

    wait("helper").result.resolve(outcome("idle", "helper", "Waiting for my helper"));
    await until(() => state.delivery.prompts.length === 1);
    expect(state.delivery.prompts[0]).toContain("ended its turn");
    expect(state.delivery.prompts[0]).toMatch(/delegated agent|agents it is waiting on/);
    state.delivery.acknowledgments[0]!.resolve("steered");

    wait("sub").result.resolve(outcome("idle", "sub", "Sub result"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent sub (Child) finished.");
    state.delivery.acknowledgments[1]!.resolve("steered");
    await until(() => !state.service.hasPendingForCaller("helper"));

    await until(() => state.observation.waitsFor("helper").length === 2);
    wait("helper", 1).result.resolve(outcome("idle", "helper", "Helper final"));
    await until(() => state.delivery.prompts.length === 3);
    expect(state.delivery.prompts[2]).toContain("Agent helper (Child) finished.");
    expect(state.delivery.prompts[2]).toContain("Helper final");
  });

  test("a followed helper settles when its last delegation ends without reporting to it", async () => {
    const state = await scenario();
    await state.service.register({ callerAgentId: "parent", childAgentId: "helper" });
    await state.service.register({
      callerAgentId: "helper",
      childAgentId: "sub",
      requireParentOwnership: true,
    });
    await until(() => state.observation.waits.length === 2);
    const wait = (child: string, index = 0) => state.observation.waitsFor(child)[index]!;

    wait("helper").result.resolve(outcome("idle", "helper", "Waiting for my helper"));
    await until(() => state.delivery.prompts.length === 1);
    expect(state.delivery.prompts[0]).toContain("ended its turn");
    state.delivery.acknowledgments[0]!.resolve("steered");

    // The sub was detached from the helper, so its result is not reported to the helper.
    wait("sub").result.resolve(outcome("idle", "sub", "Sub result"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent helper (Child) finished.");
    expect(state.delivery.prompts[1]).toContain("Waiting for my helper");
    expect(state.delivery.prompts[1]).not.toContain("Sub result");
  });

  test("agents that only wait on each other settle and both callers hear finished", async () => {
    const state = await scenario();
    await state.service.register({ callerAgentId: "parent", childAgentId: "helper" });
    await until(() => state.observation.waits.length === 1);
    // The helper asks its parent a question and waits for the answer.
    await state.service.register({ callerAgentId: "helper", childAgentId: "parent" });
    await until(() => state.observation.waits.length === 2);
    const wait = (child: string, index = 0) => state.observation.waitsFor(child)[index]!;

    state.observation.work.set("parent", ["turn"]);
    wait("helper").result.resolve(outcome("idle", "helper", "Asked my parent"));
    await until(() => state.delivery.prompts.length === 1);
    expect(state.delivery.prompts[0]).toContain("Agent helper (Child) ended its turn");
    state.delivery.acknowledgments[0]!.resolve("steered");

    // The parent answers. It waits on the helper, and the helper waits only on it.
    state.observation.work.set("parent", []);
    wait("parent").result.resolve(outcome("idle", "parent", "The answer"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent parent (Child) finished.");
    expect(state.delivery.prompts[1]).toContain("The answer");
    state.delivery.acknowledgments[1]!.resolve("steered");
    await until(() => !state.service.hasPendingForCaller("helper"));

    await until(() => state.observation.waitsFor("helper").length === 2);
    wait("helper", 1).result.resolve(outcome("idle", "helper", "Helper final"));
    await until(() => state.delivery.prompts.length === 3);
    expect(state.delivery.prompts[2]).toContain("Agent helper (Child) finished.");
    expect(state.delivery.prompts[2]).toContain("Helper final");
  });

  test("stops following at the follow limit and says the child is still working", async () => {
    const state = await scenario(undefined, 0, 1, { followLimitMs: 500 });
    await following(state);
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("Agent child (Child)");
    expect(state.delivery.prompts[1]).toContain("This finish subscription has ended");
    expect(state.delivery.prompts[1]).not.toContain("finished.");
    state.delivery.acknowledgments[1]!.resolve("steered");
    await expect.poll(async () => (await state.store.list()).length).toBe(0);
  });

  test("errors while following end the subscription as they do today", async () => {
    const state = await scenario();
    await following(state);
    state.observation.waits[1]!.result.resolve(outcome("error"));
    await until(() => state.delivery.prompts.length === 2);
    expect(state.delivery.prompts[1]).toContain("errored");
    state.delivery.acknowledgments[1]!.resolve("steered");
    await expect.poll(async () => (await state.store.list()).length).toBe(0);
  });
});

import type { AgentPermissionRequest } from "../../agent-sdk-types.js";
import type { PendingWork } from "../index.js";
export type FinishNotificationReason =
  /** The turn ended while work that will wake the child is pending. The subscription stays. */
  | "ended its turn but is still working"
  /** The follow limit passed while the child was still working. The subscription ends. */
  | "is still working"
  | "host unreachable"
  | "host removed"
  | "finished"
  | "errored"
  | "needs permission"
  | "is unavailable"
  | "was closed"
  | "was canceled";

export const finishNotificationEvents = {
  "host unreachable": "errored",
  "host removed": "errored",
  finished: "finished",
  errored: "errored",
  "needs permission": "permission-required",
  "was closed": "closed",
  "is unavailable": "closed",
  // Use the existing failure event so older clients still parse agent-message metadata.
  "was canceled": "errored",
  // Not a finish: the existing neutral event keeps older clients parsing the metadata.
  "ended its turn but is still working": "message",
  "is still working": "message",
} as const;

/** Permission requests and the still-working notice leave the subscription in place. */
export function endsSubscription(reason: FinishNotificationReason): boolean {
  return reason !== "needs permission" && reason !== "ended its turn but is still working";
}

const PENDING_WORK_DESCRIPTIONS: Record<PendingWork, string> = {
  turn: "a turn in progress",
  "background work": "background work that will wake it",
  "possible background work": "possible background work",
  "queued messages": "queued messages",
  "delegated agents": "agents it is waiting on",
};

const FINISH_NOTIFICATION_MESSAGE_LIMIT = 4000;

export interface FinishNotificationBodyInput {
  childAgentId: string;
  serverId?: string;
  title: string;
  reason: FinishNotificationReason;
  lastAssistantMessage: string | null;
  permissionRequest?: AgentPermissionRequest;
  pendingWork?: readonly PendingWork[];
  unsettled?: readonly string[];
  limit?: string;
  settledQuietly?: "same reply" | "later reply";
  subscriptionEnds?: boolean;
}

function appendFollowDetails(sections: string[], params: FinishNotificationBodyInput): void {
  if (params.reason === "is still working") {
    const limit = params.limit
      ? `The subscription stopped following the child after ${params.limit}. `
      : "";
    const reply = params.lastAssistantMessage?.trim()
      ? "Its last recorded reply is below."
      : "No reply was recorded for it.";
    sections.push(
      `${limit}This finish subscription has ended without a final reply. ${reply} Use \`get_agent_status\` or \`get_agent_activity\` to check on it.`,
    );
  }
  if (!params.settledQuietly) return;

  const settled = "Its background work has ended and it did not start a new turn.";
  if (!params.lastAssistantMessage?.trim()) {
    sections.push(
      `${settled} No reply was recorded for it. Use get_agent_activity to see what it did.`,
    );
    return;
  }
  const reply =
    params.settledQuietly === "same reply"
      ? 'The reply you already received (marked "not its final reply") is its last reply. It is repeated below.'
      : "Its last reply, which you have not received yet, is below.";
  sections.push(`${settled} ${reply}`);
}

export function formatFinishNotificationBody(params: FinishNotificationBodyInput): string {
  if (params.reason === "host unreachable" || params.reason === "host removed") {
    const host =
      params.reason === "host removed"
        ? `Host ${params.serverId} was removed or is unavailable.`
        : `Could not observe child agent ${params.childAgentId} on host ${params.serverId} after three failed attempts.`;
    return `${host}\n\nStatus of child agent ${params.childAgentId} (${params.title}) is unknown.\n\nServer: ${params.serverId}\n\nThis finish subscription has ended. Reassess the delegated work; reconnecting will not resume notifications.`;
  }
  const work = params.pendingWork?.length
    ? `: ${params.pendingWork.map((item) => PENDING_WORK_DESCRIPTIONS[item]).join(", ")}`
    : "";
  const statusLine = `Agent ${params.childAgentId} (${params.title}) ${params.reason}${work}.`;
  const sections = [statusLine];
  if (params.serverId) sections.push(`Server: ${params.serverId}`);
  if (params.reason === "ended its turn but is still working") {
    sections.push(
      "This is not its final reply. You will be notified when it finishes, errors, or needs permission.",
    );
    if (params.unsettled?.length)
      sections.push(`The runtime reported: ${params.unsettled.join(", ")}.`);
  }
  appendFollowDetails(sections, params);
  if (params.reason === "needs permission" && params.permissionRequest) {
    sections.push(
      "Respond with `respond_to_permission` using the `agentId` and `requestId` below.",
      `<permission-request>\n${JSON.stringify(
        {
          agentId: params.childAgentId,
          ...(params.serverId ? { serverId: params.serverId } : {}),
          requestId: params.permissionRequest.id,
          request: params.permissionRequest,
        },
        null,
        2,
      )}\n</permission-request>`,
    );
  }
  let lastAssistantMessage = params.lastAssistantMessage?.trim();
  if (lastAssistantMessage) {
    if (lastAssistantMessage.length > FINISH_NOTIFICATION_MESSAGE_LIMIT) {
      const omitted = lastAssistantMessage.length - FINISH_NOTIFICATION_MESSAGE_LIMIT;
      lastAssistantMessage = `${lastAssistantMessage.slice(0, FINISH_NOTIFICATION_MESSAGE_LIMIT)}\n[truncated ${omitted} chars; use get_agent_activity for the full response]`;
    }
    sections.push(`<agent-response>\n${lastAssistantMessage}\n</agent-response>`);
  }
  if (params.subscriptionEnds) sections.push("This finish subscription has ended.");
  return sections.join("\n\n");
}

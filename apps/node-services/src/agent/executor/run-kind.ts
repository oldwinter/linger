import { isRecord } from "@linger/service-kit";
import { runPriorities, type RunKind } from "../../model-tasks.js";
import type { ExecutionContextRef } from "./context-ref.js";
import type { Message } from "./types.js";

/** The fields of one queued Inbox Message that say what it is. */
interface QueuedMessageOrigin {
  readonly authorType?: string;
  readonly messageKind?: string;
  readonly firedRoutine?: boolean;
  /** A Human acted through this hidden Message and waits for the answer. */
  readonly humanWaiting?: boolean;
  /** Delivery mode requested for a conversation Message ('queue' default, 'steer' explicit). */
  readonly deliveryMode?: "queue" | "steer";
}

function messageRunKind(origin: QueuedMessageOrigin): RunKind {
  if (origin.messageKind === "agent_runtime") {
    if (origin.humanWaiting) return "chat";
    return origin.firedRoutine ? "routine" : "proactive";
  }
  if (origin.messageKind === "task_terminal_notice") return "task_callback";
  return origin.authorType === "agent" ? "agent_message" : "chat";
}

/**
 * Whether TeamHub queued this input from a Task's callback Inbox: the Task's
 * private report to the Agent that created it.
 */
export function isTaskCallbackInput(message: Message): boolean {
  const notification = (message as unknown as Record<string, unknown>)
    .acceptedNotification;
  return (
    isRecord(notification) &&
    typeof notification.inboxId === "string" &&
    notification.inboxId.startsWith("taskmeta:")
  );
}

function inputRunKinds(message: Message): readonly RunKind[] {
  const notification = (message as unknown as Record<string, unknown>)
    .acceptedNotification;
  // Only a feature's follow-up turn has no Inbox notification in a Meta Context.
  if (!isRecord(notification)) return ["follow_up"];
  if (isTaskCallbackInput(message)) return ["task_callback"];
  return Array.isArray(notification.messages)
    ? (notification.messages as readonly QueuedMessageOrigin[]).map(
        messageRunKind,
      )
    : ["chat"];
}

const kindOrder = Object.keys(runPriorities) as RunKind[];

function highestKind(kinds: readonly RunKind[]): RunKind {
  return kinds.length
    ? kinds.reduce((best, kind) =>
        (runPriorities[kind] - runPriorities[best] ||
          kindOrder.indexOf(kind) - kindOrder.indexOf(best)) < 0
          ? kind
          : best,
      )
    : "follow_up";
}

export function runKind(
  ref: ExecutionContextRef | undefined,
  messages: readonly Message[],
): RunKind {
  if (ref?.kind === "document") return "document";
  if (ref?.kind === "alter_ego") return "task";
  return highestKind(messages.flatMap(inputRunKinds));
}

/**
 * Whether an Inbox notification may preempt a waiting Meta Run or steer into an
 * active Run. Conversation Messages default to `"queue"` and steer only when
 * explicitly marked `deliveryMode: "steer"`. Non-conversation inputs (hidden
 * `agent_runtime` card answers with `humanWaiting`, `taskmeta:` callbacks, and
 * internal trusted notifications) preserve immediate steering semantics.
 */
export function allowsSteerDelivery(messages: readonly Message[]): boolean {
  let sawConversation = false;
  let explicitSteer = false;
  for (const message of messages) {
    const notification = (message as unknown as Record<string, unknown>)
      .acceptedNotification;
    if (!isRecord(notification) || !Array.isArray(notification.messages)) {
      continue;
    }
    for (const origin of notification.messages as readonly QueuedMessageOrigin[]) {
      if (origin.messageKind === "conversation") {
        sawConversation = true;
        if (origin.deliveryMode === "steer") {
          explicitSteer = true;
        }
      }
    }
  }
  return !sawConversation || explicitSteer;
}

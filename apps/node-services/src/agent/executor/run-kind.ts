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
  /** Delivery mode requested for a Message ('queue' default, 'steer' explicit). */
  readonly deliveryMode?: "queue" | "steer";
  /** Message originated from an external channel bridge or inbound webhook. */
  readonly externalTrigger?: boolean;
  /** Message originated from a non-Owner external asker and must never steer an untainted Run. */
  readonly externalNonOwner?: boolean;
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

function originAllowsSteer(origin: QueuedMessageOrigin): boolean {
  if (origin.externalNonOwner === true || origin.externalTrigger === true) {
    return false;
  }
  if (origin.deliveryMode === "queue") {
    return false;
  }
  if (origin.messageKind === "conversation") {
    return origin.deliveryMode === "steer";
  }
  if (origin.messageKind === "agent_runtime") {
    return origin.humanWaiting === true || origin.deliveryMode === "steer";
  }
  if (origin.messageKind === "task_terminal_notice") {
    return true;
  }
  return origin.deliveryMode === "steer";
}

/**
 * Whether an Inbox notification may preempt a waiting Meta Run or steer into an
 * active Run. External channel triggers, external non-Owner inputs, and any
 * `deliveryMode: "queue"` input always fail closed (`false`). Conversation
 * Messages steer only when explicitly marked `deliveryMode: "steer"`. Internal
 * system callbacks (`taskmeta:`, `task_terminal_notice`, `agent_runtime` card
 * answers with `humanWaiting: true`, and non-notification internal inputs)
 * keep immediate steering semantics.
 */
export function allowsSteerDelivery(messages: readonly Message[]): boolean {
  if (messages.length === 0) return false;
  for (const message of messages) {
    const record = message as unknown as Record<string, unknown>;
    const notification = record.acceptedNotification;
    if (!isRecord(notification)) {
      if (
        record.externalNonOwner === true ||
        record.externalTrigger === true ||
        record.deliveryMode === "queue"
      ) {
        return false;
      }
      continue;
    }
    if (isTaskCallbackInput(message)) {
      if (Array.isArray(notification.messages)) {
        for (const origin of notification.messages as readonly QueuedMessageOrigin[]) {
          if (
            origin.externalNonOwner === true ||
            origin.externalTrigger === true ||
            origin.deliveryMode === "queue"
          ) {
            return false;
          }
        }
      }
      continue;
    }
    if (
      !Array.isArray(notification.messages) ||
      notification.messages.length === 0
    ) {
      return false;
    }
    for (const origin of notification.messages as readonly QueuedMessageOrigin[]) {
      if (!originAllowsSteer(origin)) {
        return false;
      }
    }
  }
  return true;
}

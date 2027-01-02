import { isRecord } from "@linger/service-kit";
import type { RunEvent, RuntimeStopHookEvent } from "./provider.js";
import type { Message } from "./types.js";

/**
 * The Run's TeamHub message calls, as the Computer classifies them: a
 * `message` activity is a message write (`teamhub message send` and its
 * siblings), `message_read` any other `teamhub message` call, and a command
 * that exits non-zero finishes as failed. An emoji Reaction is a message
 * write too.
 */
export class ReplyDelivery {
  readonly #started = new Map<string, "message" | "message_read">();
  #awaitingHuman = false;
  #draftBlocked = false;
  #messageWriteDeclined = false;
  #nativeWrite = false;
  #failedWrites = 0;
  #deliveredWrites = 0;
  #failedReads = 0;

  /** Records the inputs the Run took up, at its start or as steers. */
  observeInputs(messages: readonly Message[]): void {
    if (messages.some(awaitsReply)) this.#awaitingHuman = true;
  }

  observe(event: RunEvent): void {
    if (event.type === "tool.called") {
      this.#draftBlocked = true;
      // The Daemon publishes only a typed action. A native write owns its
      // receipt even if the HTTP response is lost. A command exit code and
      // a receipt lookup are never evidence that a write was attempted.
      if (isRecord(event.input)) {
        const action = event.input.run_communication_action;
        if (
          (action === "reply" ||
            action === "progress" ||
            action === "decision") &&
          event.toolName === `teamhub_run_${action}`
        ) {
          this.#nativeWrite = true;
        }
      }
      return;
    }
    if (event.type === "activity.started") {
      // A question-only draft has no visibility into tool executions, workspace
      // reads, delegated Tasks, or prior message attempts. Lifecycle activities
      // that only track model response generation or runtime recovery do not
      // perform side effects, so they must not suppress a first-chat draft.
      if (event.kind !== "response" && event.kind !== "recovery") {
        this.#draftBlocked = true;
      }
      if (event.kind === "message" || event.kind === "message_read")
        this.#started.set(event.activityId, event.kind);
      return;
    }
    if (event.type !== "activity.finished") return;
    const kind = this.#started.get(event.activityId);
    if (!kind) return;
    this.#started.delete(event.activityId);
    if (kind === "message_read") {
      if (event.outcome === "failed") this.#failedReads += 1;
    } else if (event.outcome === "succeeded") {
      this.#deliveredWrites += 1;
    } else if (event.outcome === "failed") {
      this.#failedWrites += 1;
    } else if (event.outcome === "declined") {
      this.#messageWriteDeclined = true;
    }
  }

  /** A refused write must not prompt another send or count as a failed command. */
  get messageWriteDeclined(): boolean {
    return this.#messageWriteDeclined;
  }

  /** Only TeamHub can confirm delivery. Do not request another send. */
  get requiresReplyConfirmation(): boolean {
    return this.#nativeWrite;
  }

  /**
   * A Human who mentioned the Agent is waiting, every write attempt failed,
   * and no write reached the Room.
   */
  get replyUndelivered(): boolean {
    return (
      this.#awaitingHuman &&
      this.#failedWrites > 0 &&
      this.#deliveredWrites === 0
    );
  }

  /**
   * A Human who mentioned the Agent is waiting and no write reached the Room
   * without any failed write attempt (the Agent never posted, or a write
   * activity did not finish as delivered or failed). Its Runtime ended the
   * turn in text nobody sees; small models do this when they answer without
   * calling the message command.
   */
  get replyNotSent(): boolean {
    return (
      this.#awaitingHuman &&
      this.#deliveredWrites === 0 &&
      this.#failedWrites === 0
    );
  }

  get draftBlocked(): boolean {
    return this.#draftBlocked;
  }

  /** A Human who mentioned the Agent is waiting for its reply. */
  get awaitingHuman(): boolean {
    return this.#awaitingHuman;
  }

  get hasFailures(): boolean {
    return this.#failedWrites > 0 || this.#failedReads > 0;
  }

  counts(): {
    readonly failedMessageWrites: number;
    readonly deliveredMessageWrites: number;
    readonly failedMessageReads: number;
  } {
    return {
      failedMessageWrites: this.#failedWrites,
      deliveredMessageWrites: this.#deliveredWrites,
      failedMessageReads: this.#failedReads,
    };
  }
}

/**
 * Whether TeamHub queued this input for a Human's Message that mentioned this
 * Agent. TeamHub counts a Human's Message in a direct chat as mentioning its
 * Agent, with or without an @. Room talk the Agent only reads
 * along with, a Routine wake, a Task callback and another Agent's Message may
 * rightly go unanswered.
 */
export function awaitsReply(message: Message): boolean {
  const notification = (message as unknown as Record<string, unknown>)
    .acceptedNotification;
  if (!isRecord(notification) || !Array.isArray(notification.messages))
    return false;
  return notification.messages.some(
    (queued) =>
      isRecord(queued) &&
      queued.mentioned === true &&
      queued.authorType === "user" &&
      queued.messageKind === "conversation",
  );
}

/** The Inboxes in which these inputs await a reply, in input order. */
export function awaitedReplyInboxIds(
  messages: readonly Message[],
): readonly string[] {
  const inboxIds = messages
    .filter(awaitsReply)
    .map(
      (message) =>
        (message as unknown as { acceptedNotification: { inboxId?: unknown } })
          .acceptedNotification.inboxId,
    );
  return [
    ...new Set(
      inboxIds.filter(
        (inboxId): inboxId is string => typeof inboxId === "string",
      ),
    ),
  ];
}

/**
 * A fresh direct chat can also include a hidden onboarding notice. Only the
 * one public Human message may be used to compose a visible answer. Never
 * move content across Inboxes, or include runtime instructions or tool data.
 */
export function firstRoomQuestion(
  messages: readonly Message[],
  roomId: string,
) {
  let question: { messageId: string; body: string } | undefined;
  for (const message of messages) {
    const notification = (message as unknown as Record<string, unknown>)
      .acceptedNotification;
    if (
      !isRecord(notification) ||
      notification.inboxId !== "room:" + roomId ||
      !Array.isArray(notification.messages)
    )
      return;
    for (const entry of notification.messages) {
      if (
        !isRecord(entry) ||
        entry.externalTrigger ||
        entry.externalNonOwner ||
        entry.authorType !== "user"
      )
        return;
      if (entry.messageKind === "agent_runtime" && entry.humanWaiting === true)
        continue;
      if (
        question ||
        entry.messageKind !== "conversation" ||
        entry.mentioned !== true ||
        typeof entry.id !== "string" ||
        !entry.id ||
        typeof entry.body !== "string" ||
        !hasVisibleText(entry.body) ||
        (entry.contextMessageIds !== undefined &&
          (!Array.isArray(entry.contextMessageIds) ||
            entry.contextMessageIds.length)) ||
        (entry.resourceReferences !== undefined &&
          (!Array.isArray(entry.resourceReferences) ||
            entry.resourceReferences.length))
      )
        return;
      // Direct Rooms can prefix the Human's text with the addressee. Use
      // the display name frozen with this input, never a guessed @handle.
      const name = message.notificationRender?.agentName;
      const address = name && `@${name}`;
      const body =
        address &&
        (entry.body === address || entry.body.startsWith(address + " "))
          ? entry.body.slice(address.length).trimStart()
          : entry.body;
      if (!hasVisibleText(body)) return;
      question = { messageId: entry.id, body };
    }
  }
  return question;
}

function hasVisibleText(text: string): boolean {
  return /[^\s\p{Cf}]/u.test(text);
}

/**
 * Selects the first unanswered Human conversation message in the bound Room
 * (or one of its Threads) that may receive a single reviewed partial Room
 * reply when the turn hit stopReason=length before calling `teamhub message`.
 */
export function firstTruncatedReplyTarget(
  messages: readonly Message[],
  roomId: string,
  unansweredInboxIds?: readonly string[],
):
  | {
      readonly messageId: string;
      readonly threadId?: string;
      readonly allInputsMatchRoomInbox: boolean;
    }
  | undefined {
  const roomInboxId = `room:${roomId}`;
  let allInputsMatchRoomInbox = messages.length > 0;
  let target: { messageId: string; threadId?: string } | undefined;
  for (const message of messages) {
    const notification = (message as unknown as Record<string, unknown>)
      .acceptedNotification;
    if (
      !isRecord(notification) ||
      typeof notification.inboxId !== "string" ||
      !Array.isArray(notification.messages)
    ) {
      allInputsMatchRoomInbox = false;
      continue;
    }
    const inboxId = notification.inboxId;
    if (inboxId !== roomInboxId) {
      allInputsMatchRoomInbox = false;
    }
    if (target) continue;
    if (unansweredInboxIds && !unansweredInboxIds.includes(inboxId)) {
      continue;
    }
    let threadId: string | undefined;
    if (inboxId === roomInboxId) {
      threadId = undefined;
    } else if (inboxId.startsWith("thread:")) {
      const candidate = inboxId.slice("thread:".length);
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(candidate)) {
        continue;
      }
      threadId = candidate;
    } else {
      continue;
    }
    for (const entry of notification.messages) {
      if (
        !isRecord(entry) ||
        entry.externalTrigger ||
        entry.externalNonOwner ||
        entry.authorType !== "user" ||
        entry.messageKind !== "conversation" ||
        entry.mentioned !== true ||
        typeof entry.id !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(entry.id)
      ) {
        continue;
      }
      target = threadId
        ? { messageId: entry.id, threadId }
        : { messageId: entry.id };
      break;
    }
  }
  if (!target) return undefined;
  return { ...target, allInputsMatchRoomInbox };
}

/** Only the first, uninterrupted Pi chat may request a fresh public draft.
 * In particular, a declined or unresolved write is not permission to retry.
 */
export function stopHookInput(
  event: RuntimeStopHookEvent,
  execution: {
    readonly runId: string;
    readonly kind: string;
    readonly startedFreshSession: boolean;
    readonly attemptCount: number;
    readonly priorAttemptInterrupted: boolean;
    readonly resumesAttempt: boolean;
    readonly hasYielded: boolean;
    readonly observedMessages: readonly Message[];
    readonly messages: readonly Message[];
  },
  active: {
    readonly runId: string;
    readonly steerOperations: ReadonlySet<Promise<void>>;
    readonly replyDelivery: ReplyDelivery;
  } | null,
  runtime: string | undefined,
) {
  const canDraftRoomReply =
    event.canDraftRoomReply &&
    event.runtime === "pi" &&
    runtime === "pi" &&
    execution.startedFreshSession &&
    execution.kind === "chat" &&
    execution.attemptCount === 1 &&
    !execution.hasYielded &&
    !execution.resumesAttempt &&
    !execution.priorAttemptInterrupted &&
    active?.runId === execution.runId &&
    !active.steerOperations.size &&
    !active.replyDelivery.draftBlocked &&
    execution.observedMessages.length === execution.messages.length;
  const messageWriteDeclined =
    active?.runId === execution.runId &&
    active.replyDelivery.messageWriteDeclined;
  const requiresReplyConfirmation =
    active?.runId === execution.runId &&
    active.replyDelivery.requiresReplyConfirmation;
  const truncatedPartialReply =
    event.truncatedPartialReply &&
    event.runtime === "pi" &&
    runtime === "pi" &&
    execution.kind === "chat" &&
    active?.runId === execution.runId &&
    !active.steerOperations.size &&
    !messageWriteDeclined &&
    !requiresReplyConfirmation;
  const canUseIfUnanswered =
    truncatedPartialReply &&
    execution.attemptCount === 1 &&
    !execution.hasYielded &&
    !execution.resumesAttempt &&
    !execution.priorAttemptInterrupted &&
    execution.observedMessages.length === execution.messages.length;
  return {
    runId: execution.runId,
    attempt: event.attempt,
    stopHookActive: event.stopHookActive,
    ...(event.backgroundWait ? { backgroundWait: true } : {}),
    inputs: execution.observedMessages,
    ...(messageWriteDeclined ? { messageWriteDeclined: true as const } : {}),
    ...(requiresReplyConfirmation
      ? { requiresReplyConfirmation: true as const }
      : {}),
    ...(canDraftRoomReply ? { canDraftRoomReply: true as const } : {}),
    ...(truncatedPartialReply ? { truncatedPartialReply: true as const } : {}),
    ...(canUseIfUnanswered ? { canUseIfUnanswered: true as const } : {}),
  };
}

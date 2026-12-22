import { describe, expect, it } from "vitest";
import type {
  RunActivityOutcome,
  RunEvent,
} from "../../../src/agent/executor/provider.js";
import {
  awaitedReplyInboxIds,
  firstRoomQuestion,
  firstTruncatedReplyTarget,
  awaitsReply,
  ReplyDelivery,
  stopHookInput,
} from "../../../src/agent/executor/reply-delivery.js";
import type { Message } from "../../../src/agent/executor/types.js";

function inboxMessage(
  id: string,
  queued?: {
    readonly authorType: "agent" | "user";
    readonly messageKind: string;
    readonly mentioned: boolean;
    readonly body?: string;
  },
  inboxId = "room:room-1",
): Message {
  return {
    messageId: id,
    rawMessage: id,
    segments: [{ type: "text", content: id }],
    ...(queued
      ? {
          acceptedNotification: {
            inboxId,
            messages: [
              {
                id: `${id}-msg`,
                body: "hello",
                author: "Leo",
                ...queued,
              },
            ],
          },
        }
      : {}),
  } as unknown as Message;
}

const humanMention = (id = "mention", inboxId = "room:room-1") =>
  inboxMessage(
    id,
    {
      authorType: "user",
      messageKind: "conversation",
      mentioned: true,
    },
    inboxId,
  );

const writeEvents = (id: string, outcome?: RunActivityOutcome): RunEvent[] => [
  {
    type: "activity.started",
    activityId: id,
    kind: "message",
    title: "bash",
  },
  ...(outcome
    ? [{ type: "activity.finished" as const, activityId: id, outcome }]
    : []),
];

describe("ReplyDelivery", () => {
  it.each([
    ["teamhub_run_status", "status", false],
    ["teamhub_run_reply", "progress", false],
    ["exec_command", "reply", false],
    ["teamhub_run_decision", "decision", true],
    ["teamhub_run_progress", "progress", true],
    ["teamhub_run_reply", "reply", true],
  ] as const)(
    "requires a terminal check only for matching native writes (%s, %s)",
    (toolName, action, expected) => {
      const delivery = new ReplyDelivery();
      delivery.observe({
        type: "tool.called",
        callId: "call",
        toolName,
        input: { run_communication_action: action },
      });
      expect(delivery.requiresReplyConfirmation).toBe(expected);
      expect(delivery.counts().deliveredMessageWrites).toBe(0);
    },
  );

  it("only offers a draft on an active fresh Pi chat without steers, writes or delegations", () => {
    const messages = [humanMention()];
    const event = {
      runtime: "pi",
      attempt: 0,
      stopHookActive: false,
      canDraftRoomReply: true,
    } as const;
    const execution = {
      runId: "first",
      kind: "chat",
      startedFreshSession: true,
      attemptCount: 1,
      hasYielded: false,
      resumesAttempt: false,
      priorAttemptInterrupted: false,
      observedMessages: messages,
      messages,
    };
    const active = {
      runId: "first",
      steerOperations: new Set<Promise<void>>(),
      replyDelivery: new ReplyDelivery(),
    };
    expect(
      stopHookInput(event, execution, active, "pi").canDraftRoomReply,
    ).toBe(true);
    for (const changes of [
      { kind: "task" },
      { startedFreshSession: false },
      { attemptCount: 2 },
      { hasYielded: true },
      { priorAttemptInterrupted: true },
      { observedMessages: [...messages, humanMention("new")] },
    ])
      expect(
        stopHookInput(event, { ...execution, ...changes }, active, "pi"),
      ).not.toHaveProperty("canDraftRoomReply");
    expect(stopHookInput(event, execution, null, "pi")).not.toHaveProperty(
      "canDraftRoomReply",
    );
    expect(stopHookInput(event, execution, active, "codex")).not.toHaveProperty(
      "canDraftRoomReply",
    );
    active.steerOperations.add(Promise.resolve());
    expect(stopHookInput(event, execution, active, "pi")).not.toHaveProperty(
      "canDraftRoomReply",
    );
    active.steerOperations.clear();
    const delegated = new ReplyDelivery();
    delegated.observeInputs(messages);
    delegated.observe({
      type: "activity.started",
      activityId: "task-1",
      kind: "delegation",
      title: "bash",
    });
    const handingOff = { ...active, replyDelivery: delegated };
    expect(
      stopHookInput(event, execution, handingOff, "pi"),
    ).not.toHaveProperty("canDraftRoomReply");
    delegated.observe({
      type: "activity.finished",
      activityId: "task-1",
      outcome: "succeeded",
    });
    expect(delegated.replyNotSent).toBe(true);
    expect(
      stopHookInput(event, execution, handingOff, "pi"),
    ).not.toHaveProperty("canDraftRoomReply");
    for (const e of writeEvents("id", "failed"))
      active.replyDelivery.observe(e);
    expect(stopHookInput(event, execution, active, "pi")).not.toHaveProperty(
      "canDraftRoomReply",
    );
  });

  it.each([undefined, "declined", "failed", "succeeded"] as const)(
    "remembers any message attempt, including %s",
    (outcome) => {
      const delivery = new ReplyDelivery();
      expect(delivery.draftBlocked).toBe(false);
      for (const event of writeEvents("send", outcome)) delivery.observe(event);
      expect(delivery.draftBlocked).toBe(true);
      expect(delivery.messageWriteDeclined).toBe(outcome === "declined");
    },
  );

  it.each([
    "command",
    "tool",
    "file_change",
    "search",
    "read",
    "browse",
    "message_read",
    "image",
    "delegation",
    "interaction",
    "review",
  ] as const)(
    "blocks tool-free room reply draft after %s activity executes",
    (kind) => {
      const messages = [humanMention()];
      const delivery = new ReplyDelivery();
      delivery.observeInputs(messages);
      delivery.observe({
        type: "activity.started",
        activityId: `act-${kind}`,
        kind,
        title: kind,
      });
      delivery.observe({
        type: "activity.finished",
        activityId: `act-${kind}`,
        outcome: "succeeded",
      });

      expect(delivery.draftBlocked).toBe(true);
      expect(
        stopHookInput(
          {
            runtime: "pi",
            attempt: 0,
            stopHookActive: false,
            canDraftRoomReply: true,
          },
          {
            runId: "first",
            kind: "chat",
            startedFreshSession: true,
            attemptCount: 1,
            hasYielded: false,
            resumesAttempt: false,
            priorAttemptInterrupted: false,
            observedMessages: messages,
            messages,
          },
          {
            runId: "first",
            steerOperations: new Set<Promise<void>>(),
            replyDelivery: delivery,
          },
          "pi",
        ),
      ).not.toHaveProperty("canDraftRoomReply");
    },
  );

  it.each(["response", "recovery"] as const)(
    "does not block tool-free room reply draft on non-tool %s activity",
    (kind) => {
      const messages = [humanMention()];
      const delivery = new ReplyDelivery();
      delivery.observeInputs(messages);
      delivery.observe({
        type: "activity.started",
        activityId: `act-${kind}`,
        kind,
        title: kind === "recovery" ? "kv_cache_degraded" : "response",
      });
      delivery.observe({
        type: "activity.finished",
        activityId: `act-${kind}`,
        outcome: "succeeded",
      });

      expect(delivery.draftBlocked).toBe(false);
      expect(
        stopHookInput(
          {
            runtime: "pi",
            attempt: 0,
            stopHookActive: false,
            canDraftRoomReply: true,
          },
          {
            runId: "first",
            kind: "chat",
            startedFreshSession: true,
            attemptCount: 1,
            hasYielded: false,
            resumesAttempt: false,
            priorAttemptInterrupted: false,
            observedMessages: messages,
            messages,
          },
          {
            runId: "first",
            steerOperations: new Set<Promise<void>>(),
            replyDelivery: delivery,
          },
          "pi",
        ).canDraftRoomReply,
      ).toBe(true);
    },
  );

  it("blocks tool-free room reply draft when tool.called fires without activity.started", () => {
    const delivery = new ReplyDelivery();
    delivery.observe({
      type: "tool.called",
      callId: "call-1",
      toolName: "tool_search",
      input: { query: "calendar" },
    });
    expect(delivery.draftBlocked).toBe(true);
  });

  it.each([
    ["@My Agent Reformat @Other's paragraph", "Reformat @Other's paragraph"],
    ["@My Agent @My Agent quoted", "@My Agent quoted"],
    ["@My AgentSmith hello", "@My AgentSmith hello"],
    ["@Other hello", "@Other hello"],
    ["Ask @My Agent tomorrow", "Ask @My Agent tomorrow"],
    ["@My Agent   ", undefined],
    ["@My Agent", undefined],
    ["@My Agent \u200b\ufeff\u2060", undefined],
    ["\u200b", undefined],
    ["?", "?"],
    ["👍", "👍"],
  ])("removes only the direct Agent's address in %s", (body, expected) => {
    const input = inboxMessage("input", {
      authorType: "user",
      messageKind: "conversation",
      mentioned: true,
      body,
    });
    const addressed = {
      ...input,
      notificationRender: { agentName: "My Agent", triggeredAt: "" },
    };
    expect(firstRoomQuestion([addressed], "room-1")?.body).toBe(expected);
    if (body === "\u200b") {
      expect(firstRoomQuestion([input], "room-1")?.body).toBeUndefined();
    } else {
      expect(firstRoomQuestion([input], "room-1")?.body).toBe(body);
    }
  });

  it("requires exactly one public Human question in the current Room", () => {
    expect(firstRoomQuestion([humanMention()], "room-1")).toEqual({
      messageId: "mention-msg",
      body: "hello",
    });
    for (const messages of [
      [humanMention("one", "thread:room-1")],
      [humanMention("one", "room:other")],
      [humanMention(), humanMention("two")],
      [humanMention(), inboxMessage("task")],
      [
        inboxMessage("unmentioned", {
          authorType: "user",
          messageKind: "conversation",
          mentioned: false,
        }),
      ],
      [
        inboxMessage("agent", {
          authorType: "agent",
          messageKind: "conversation",
          mentioned: true,
        }),
      ],
    ])
      expect(firstRoomQuestion(messages, "room-1")).toBeUndefined();
  });

  it("classifies an awaiting-human run with zero message writes as replyNotSent and not replyUndelivered", () => {
    const delivery = new ReplyDelivery();
    delivery.observeInputs([humanMention()]);
    delivery.observe({
      type: "activity.started",
      activityId: "read-1",
      kind: "message_read",
      title: "bash",
    });
    delivery.observe({
      type: "activity.finished",
      activityId: "read-1",
      outcome: "failed",
    });

    expect(delivery.replyNotSent).toBe(true);
    expect(delivery.replyUndelivered).toBe(false);
    expect(delivery.hasFailures).toBe(true);
    expect(delivery.counts()).toEqual({
      failedMessageWrites: 0,
      deliveredMessageWrites: 0,
      failedMessageReads: 1,
    });
  });

  it.each([undefined, "declined"] as const)(
    "classifies an awaiting-human run with an uncompleted or %s message write as replyNotSent",
    (outcome) => {
      const delivery = new ReplyDelivery();
      delivery.observeInputs([humanMention()]);
      for (const event of writeEvents("send-1", outcome)) {
        delivery.observe(event);
      }

      expect(delivery.replyNotSent).toBe(true);
      expect(delivery.replyUndelivered).toBe(false);
      expect(delivery.hasFailures).toBe(false);
      expect(delivery.counts()).toEqual({
        failedMessageWrites: 0,
        deliveredMessageWrites: 0,
        failedMessageReads: 0,
      });
    },
  );

  it("keeps the ordinary reply guard after a declined message read", () => {
    const delivery = new ReplyDelivery();
    delivery.observe({
      type: "activity.started",
      activityId: "read",
      kind: "message_read",
      title: "exec_command",
    });
    delivery.observe({
      type: "activity.finished",
      activityId: "read",
      outcome: "declined",
    });
    expect(delivery.messageWriteDeclined).toBe(false);
  });

  it("leaves an awaiting-human reply unsent when its message write is canceled", () => {
    const delivery = new ReplyDelivery();
    delivery.observeInputs([humanMention()]);
    for (const event of writeEvents("send-1", "canceled")) {
      delivery.observe(event);
    }

    expect(delivery.awaitingHuman).toBe(true);
    expect(delivery.replyNotSent).toBe(true);
    expect(delivery.replyUndelivered).toBe(false);
    expect(delivery.counts()).toMatchObject({
      failedMessageWrites: 0,
      deliveredMessageWrites: 0,
    });

    delivery.observe({
      type: "activity.finished",
      activityId: "send-1",
      outcome: "succeeded",
    });
    expect(delivery.counts().deliveredMessageWrites).toBe(0);
  });

  it("classifies an awaiting-human run whose message writes all failed as replyUndelivered and not replyNotSent", () => {
    const delivery = new ReplyDelivery();
    delivery.observeInputs([humanMention()]);
    for (const event of [
      ...writeEvents("send-1", "failed"),
      ...writeEvents("send-2", "failed"),
    ]) {
      delivery.observe(event);
    }

    expect(delivery.replyUndelivered).toBe(true);
    expect(delivery.replyNotSent).toBe(false);
    expect(delivery.hasFailures).toBe(true);
    expect(delivery.counts()).toEqual({
      failedMessageWrites: 2,
      deliveredMessageWrites: 0,
      failedMessageReads: 0,
    });
  });

  it("clears both replyUndelivered and replyNotSent once any message write succeeds", () => {
    const delivery = new ReplyDelivery();
    delivery.observeInputs([humanMention()]);
    for (const event of [
      ...writeEvents("send-1", "failed"),
      ...writeEvents("send-2", "succeeded"),
    ]) {
      delivery.observe(event);
    }

    expect(delivery.replyUndelivered).toBe(false);
    expect(delivery.replyNotSent).toBe(false);
    expect(delivery.hasFailures).toBe(true);
    expect(delivery.counts()).toEqual({
      failedMessageWrites: 1,
      deliveredMessageWrites: 1,
      failedMessageReads: 0,
    });
  });

  it.each([
    ["bare input without notification", inboxMessage("bare")],
    [
      "Room talk that did not mention the Agent",
      inboxMessage("talk", {
        authorType: "user",
        messageKind: "conversation",
        mentioned: false,
      }),
    ],
    [
      "routine wake that mentions the Agent",
      inboxMessage("wake", {
        authorType: "user",
        messageKind: "agent_runtime",
        mentioned: true,
      }),
    ],
    [
      "another Agent's mention",
      inboxMessage("agent", {
        authorType: "agent",
        messageKind: "conversation",
        mentioned: true,
      }),
    ],
  ] as const)(
    "does not classify %s as replyUndelivered or replyNotSent even when writes fail",
    (_label, input) => {
      const delivery = new ReplyDelivery();
      delivery.observeInputs([input]);
      for (const event of writeEvents("send-1", "failed")) {
        delivery.observe(event);
      }

      expect(delivery.replyUndelivered).toBe(false);
      expect(delivery.replyNotSent).toBe(false);
      expect(delivery.hasFailures).toBe(true);
      expect(delivery.counts()).toEqual({
        failedMessageWrites: 1,
        deliveredMessageWrites: 0,
        failedMessageReads: 0,
      });
    },
  );

  it("recognizes awaitingHuman when a steered input mentions the Agent", () => {
    const delivery = new ReplyDelivery();
    delivery.observeInputs([
      inboxMessage("talk", {
        authorType: "user",
        messageKind: "conversation",
        mentioned: false,
      }),
    ]);
    for (const event of writeEvents("send-1", "failed")) {
      delivery.observe(event);
    }
    expect(delivery.replyUndelivered).toBe(false);

    delivery.observeInputs([humanMention("steer-mention")]);
    expect(delivery.replyUndelivered).toBe(true);
    expect(delivery.replyNotSent).toBe(false);
  });

  it("extracts distinct awaitedReplyInboxIds in input order", () => {
    const inputs = [
      inboxMessage(
        "talk",
        {
          authorType: "user",
          messageKind: "conversation",
          mentioned: false,
        },
        "thread:ignored",
      ),
      humanMention("m1", "room:room-1"),
      humanMention("m2", "thread:t1"),
      humanMention("m3", "room:room-1"),
    ];

    expect(inputs.map(awaitsReply)).toEqual([false, true, true, true]);
    expect(awaitedReplyInboxIds(inputs)).toEqual(["room:room-1", "thread:t1"]);
  });

  it("extracts firstTruncatedReplyTarget for Room/Thread Human mentions and gates truncatedPartialReply on eligible Pi chat turns", () => {
    expect(
      firstTruncatedReplyTarget([humanMention("m1", "room:room-1")], "room-1"),
    ).toEqual({
      messageId: "m1-msg",
      allInputsMatchRoomInbox: true,
    });
    expect(
      firstTruncatedReplyTarget([humanMention("m2", "thread:th-9")], "room-1", [
        "thread:th-9",
      ]),
    ).toEqual({
      messageId: "m2-msg",
      threadId: "th-9",
      allInputsMatchRoomInbox: false,
    });
    expect(
      firstTruncatedReplyTarget(
        [
          {
            messageId: "ext",
            rawMessage: "external",
            segments: [{ type: "text", content: "external" }],
            acceptedNotification: {
              inboxId: "room:room-1",
              messages: [
                {
                  id: "ext-msg",
                  authorType: "user",
                  messageKind: "conversation",
                  mentioned: true,
                  externalTrigger: true,
                },
              ],
            },
          } as unknown as Message,
        ],
        "room-1",
      ),
    ).toBeUndefined();

    const messages = [humanMention()];
    const active = {
      runId: "run-trunc",
      steerOperations: new Set<Promise<void>>(),
      replyDelivery: new ReplyDelivery(),
    };
    const execution = {
      runId: "run-trunc",
      kind: "chat",
      startedFreshSession: false,
      attemptCount: 1,
      priorAttemptInterrupted: false,
      resumesAttempt: false,
      hasYielded: false,
      observedMessages: messages,
      messages,
    };
    const event = {
      runtime: "pi",
      attempt: 0,
      stopHookActive: false,
      truncatedPartialReply: true as const,
    };
    expect(stopHookInput(event, execution, active, "pi")).toMatchObject({
      truncatedPartialReply: true,
      canUseIfUnanswered: true,
    });
    expect(
      stopHookInput(event, { ...execution, kind: "task" }, active, "pi"),
    ).not.toHaveProperty("truncatedPartialReply");
    expect(
      stopHookInput(event, { ...execution, attemptCount: 2 }, active, "pi"),
    ).toMatchObject({ truncatedPartialReply: true });
    expect(
      stopHookInput(event, { ...execution, attemptCount: 2 }, active, "pi"),
    ).not.toHaveProperty("canUseIfUnanswered");
  });
});

// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import type {
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { writeQuietUntil } from "./another-me-quiet";
import {
  anotherMeNotice,
  anotherMeSideChatMessages,
  anotherMeSideChatNotices,
  useAnotherMeNotifications,
} from "./another-me-notifications";
import { cardPromptsMessages } from "./cards/card-prompts.messages";
import {
  clearDesktopNotificationPause,
  setDesktopNotificationPause,
} from "./desktop-notification-pause";

const agent = {
  id: "actor_agent",
  tenant_id: "tenant_1",
  kind: "agent",
  display_name: "Another Me",
} as const;
const human = {
  ...agent,
  id: "actor_human",
  kind: "human",
  display_name: "Bo",
} as const;

function room(
  latest?: Partial<NonNullable<TeamHubRoomListItem["latest_message"]>>,
): TeamHubRoomListItem {
  return {
    id: "room_1",
    tenant_id: "tenant_1",
    kind: "direct",
    name: "Another Me",
    created_by: human,
    created_at: "2026-11-11T00:00:00Z",
    updated_at: "2026-11-11T00:00:00Z",
    latest_room_seq: 2,
    read_through_room_seq: 1,
    unread_message_count: 1,
    unread_mention_count: 0,
    latest_message: latest
      ? {
          id: "msg_2",
          room_seq: 2,
          author: agent,
          raw_message: "**Sam's birthday** is in 12 days.",
          created_at: "2026-11-11T00:00:00Z",
          ...latest,
        }
      : undefined,
  };
}

describe("anotherMeNotice", () => {
  afterEach(() => resetLanguageForTest());
  it("announces a new Message from the Another Me as plain text", () => {
    expect(anotherMeNotice(room({}), agent.id, "msg_1")).toEqual({
      messageId: "msg_2",
      title: "Another Me",
      body: "Sam's birthday is in 12 days.",
    });
  });

  it("stays quiet on the first reading, a seen Message, or the Human's own", () => {
    expect(anotherMeNotice(room({}), agent.id, undefined)).toBeUndefined();
    expect(anotherMeNotice(room({}), agent.id, "msg_2")).toBeUndefined();
    expect(
      anotherMeNotice(room({ author: human }), agent.id, "msg_1"),
    ).toBeUndefined();
    expect(anotherMeNotice(room(), agent.id, null)).toBeUndefined();
  });

  it("announces the first Message of an empty Chat", () => {
    expect(anotherMeNotice(room({}), agent.id, null)?.messageId).toBe("msg_2");
  });

  it("shortens a long Message", () => {
    const notice = anotherMeNotice(
      room({ raw_message: "a".repeat(400) }),
      agent.id,
      "msg_1",
    );
    expect(notice?.body).toHaveLength(161);
  });

  it("localizes built-in profile setup prompts in zh-CN", async () => {
    await setLanguage("zh-CN");
    expect(
      anotherMeNotice(
        room({ raw_message: cardPromptsMessages.profileSetupSources.source }),
        agent.id,
        "msg_1",
      )?.body,
    ).toBe(zhCN.cardPrompts.profileSetupSources);
  });
});

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static shown: FakeNotification[] = [];

  readonly body: string;
  closed = false;
  onclick: (() => void) | null = null;

  constructor(
    readonly title: string,
    options?: { body?: string },
  ) {
    this.body = options?.body ?? "";
    FakeNotification.shown.push(this);
  }

  close(): void {
    this.closed = true;
  }
}

function renderAnotherMe(
  rooms: TeamHubRoomListItem[],
  open: (roomId: string) => void,
  accountId?: string,
) {
  return renderHook(
    (props: { rooms: TeamHubRoomListItem[] }) =>
      useAnotherMeNotifications({
        accountId,
        agentActorId: agent.id,
        open,
        roomId: "room_1",
        rooms: props.rooms,
      }),
    { initialProps: { rooms } },
  );
}

describe("useAnotherMeNotifications", () => {
  beforeEach(() => {
    FakeNotification.permission = "granted";
    FakeNotification.shown = [];
    vi.stubGlobal("Notification", FakeNotification);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("shows a new Another Me Message while unfocused", () => {
    const open = vi.fn();
    const { rerender } = renderAnotherMe(
      [room({ id: "msg_1", raw_message: "hello" })],
      open,
    );
    expect(FakeNotification.shown).toEqual([]);

    rerender({
      rooms: [room({ id: "msg_2", raw_message: "**Birthday** soon" })],
    });

    expect(FakeNotification.shown).toHaveLength(1);
    expect(FakeNotification.shown[0]?.title).toBe("Another Me");
    expect(FakeNotification.shown[0]?.body).toBe("Birthday soon");
  });

  it("keeps the notice back while paused and shows it after resuming", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-15T10:00:00"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    setDesktopNotificationPause("account-a", new Date("2026-11-15T10:30:00"));
    const open = vi.fn();
    const { rerender } = renderAnotherMe(
      [room({ id: "msg_1", raw_message: "hello" })],
      open,
      "account-a",
    );
    const reminder = [room({ id: "msg_2", raw_message: "Take a break" })];

    rerender({ rooms: reminder });
    expect(FakeNotification.shown).toEqual([]);

    act(() => clearDesktopNotificationPause("account-a"));

    expect(FakeNotification.shown).toHaveLength(1);
    expect(FakeNotification.shown[0]?.body).toBe("Take a break");
  });

  it("holds the system reminder while this computer is quiet", () => {
    writeQuietUntil("account-jenny", Date.now() + 60_000);
    const { rerender } = renderAnotherMe(
      [room({ id: "msg_1", raw_message: "hello" })],
      () => undefined,
      "account-jenny",
    );

    rerender({
      rooms: [room({ id: "msg_2", raw_message: "Take a break" })],
    });

    expect(FakeNotification.shown).toEqual([]);
  });

  it("raises the Desktop window via showAndFocus when an Another Me notification is clicked", () => {
    const showAndFocus = vi.fn(async () => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      window: { showAndFocus },
    };
    const open = vi.fn();
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    const { rerender } = renderAnotherMe(
      [room({ id: "msg_1", raw_message: "hello" })],
      open,
    );

    rerender({
      rooms: [room({ id: "msg_2", raw_message: "Dinner in 30 minutes" })],
    });

    act(() => FakeNotification.shown[0]?.onclick?.());
    expect(showAndFocus).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith("room_1");
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

  it("enforces quiet default, opt-in, approval bypass, and unknown fail-open for Another Me side chats", () => {
    const makeSideChat = (
      id: string,
      messageId: string,
      origin?: TeamHubSideChatSummary["subsession_origin"],
    ): TeamHubSideChatSummary => ({
      created_at: "2026-12-26T08:00:00Z",
      id,
      latest_message: {
        author: agent,
        created_at: "2026-12-26T09:00:00Z",
        id: messageId,
        raw_message: `Update from ${id}`,
        room_seq: 2,
      },
      run_state: "idle",
      side_chat_of_room_id: "room_1",
      ...(origin ? { subsession_origin: origin } : {}),
      tenant_id: "tenant_1",
      title: `Side ${id}`,
      unread_message_count: 1,
      updated_at: "2026-12-26T09:00:00Z",
    });

    const baseline = [
      makeSideChat("sc_agent", "m1", "agent_spawned"),
      makeSideChat("sc_human", "m2", "user_initiated"),
      makeSideChat("sc_unknown", "m3"),
    ];
    const seen = anotherMeSideChatMessages(baseline);
    const updated = [
      makeSideChat("sc_agent", "m4", "agent_spawned"),
      makeSideChat("sc_human", "m5", "user_initiated"),
      makeSideChat("sc_unknown", "m6"),
    ];

    // Default OFF: agent_spawned ordinary completion is silenced; user_initiated & unknown notify.
    expect(
      anotherMeSideChatNotices(updated, "room_1", undefined, seen, {
        subsessionCompletionNotifications: false,
      }).map((item) => item.roomId),
    ).toEqual(["sc_human", "sc_unknown"]);

    // Opt-in ON: agent_spawned completion resumes notifying.
    expect(
      anotherMeSideChatNotices(updated, "room_1", undefined, seen, {
        subsessionCompletionNotifications: true,
      }).map((item) => item.roomId),
    ).toEqual(["sc_agent", "sc_human", "sc_unknown"]);

    // Default OFF + pending approval in sc_agent: approval ALWAYS penetrates.
    const approvalInbox: TeamHubNeedsYouInbox = {
      counts: { needs_you: 1, snoozed: 0, waiting: 0 },
      decisions: [
        {
          card: {
            card_type: "personal_notice",
            decision_id: "dec_sc_1",
            decision_owner: human,
            intent: "decision_requested",
            kind: "connector_write",
            requester: agent,
            status: "pending",
            title: "Approve deploy",
            version: 1,
          },
          created_at: "2026-12-26T09:00:00Z",
          decision_id: "dec_sc_1",
          message_id: "m4",
          room_id: "sc_agent",
          room_kind: "direct",
          room_member_decision_allowed: false,
          room_name: "Side sc_agent",
          snoozed: false,
        },
      ],
      due_tracking_items: [],
      generated_at: "2026-12-26T09:01:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    };
    expect(
      anotherMeSideChatNotices(updated, "room_1", undefined, seen, {
        needsYouInbox: approvalInbox,
        subsessionCompletionNotifications: false,
      }).map((item) => item.roomId),
    ).toEqual(["sc_agent", "sc_human", "sc_unknown"]);

    // Hook integration: emits OS notifications for allowed side chats and opens them on click.
    const open = vi.fn();
    const { rerender } = renderHook(
      (props: {
        sideChats: TeamHubSideChatSummary[];
        subsessionCompletionNotifications: boolean;
      }) =>
        useAnotherMeNotifications({
          agentActorId: agent.id,
          open,
          roomId: "room_1",
          rooms: [room({ id: "msg_1", raw_message: "hi" })],
          sideChats: props.sideChats,
          subsessionCompletionNotifications:
            props.subsessionCompletionNotifications,
        }),
      {
        initialProps: {
          sideChats: baseline,
          subsessionCompletionNotifications: false,
        },
      },
    );
    expect(FakeNotification.shown).toEqual([]);

    rerender({
      sideChats: updated,
      subsessionCompletionNotifications: false,
    });
    expect(FakeNotification.shown.map((n) => n.title)).toEqual([
      "Side sc_human",
      "Side sc_unknown",
    ]);
    act(() => FakeNotification.shown[0]?.onclick?.());
    expect(open).toHaveBeenCalledWith("sc_human");
  });
});

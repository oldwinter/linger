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
} from "@/features/teamhub/teamhub-types";

import {
  clearDesktopNotificationPause,
  setDesktopNotificationPause,
} from "./desktop-notification-pause";
import {
  filterSubsessionActivityNotices,
  needsYouInboxCount,
  needsYouNoticeKeys,
  needsYouNotices,
  roomMentionMessages,
  roomMentionNotices,
  useRoomMentionNotifications,
} from "./room-mention-notifications";
import {
  unmuteRoomMention,
  withRoomMentionMute,
  withRoomMentionSnooze,
  writeRoomMentionMute,
  writeRoomMentionSnooze,
} from "./room-mention-snooze";

const human = {
  id: "actor_human",
  tenant_id: "tenant_1",
  kind: "human",
  display_name: "Bo",
} as const;
const agent = {
  id: "actor_agent",
  tenant_id: "tenant_1",
  kind: "agent",
  display_name: "Ada",
} as const;

function room(
  id: string,
  input: {
    kind?: TeamHubRoomListItem["kind"];
    mentions?: number;
    message?: { id: string; text: string };
  } = {},
): TeamHubRoomListItem {
  return {
    id,
    tenant_id: "tenant_1",
    kind: input.kind ?? "room",
    name: `Room ${id}`,
    created_by: human,
    created_at: "2026-11-11T00:00:00Z",
    updated_at: "2026-11-11T00:00:00Z",
    latest_room_seq: 2,
    read_through_room_seq: 1,
    unread_message_count: 2,
    unread_mention_count: input.mentions ?? 0,
    latest_message: input.message
      ? {
          id: input.message.id,
          room_seq: 2,
          author: agent,
          raw_message: input.message.text,
          created_at: "2026-11-11T00:00:00Z",
        }
      : undefined,
  };
}

describe("roomMentionNotices", () => {
  it("waits for the first reading to be recorded", () => {
    expect(
      roomMentionNotices(
        [
          room("a", {
            mentions: 1,
            message: { id: "msg_1", text: "@Bo look" },
          }),
        ],
        undefined,
        undefined,
      ),
    ).toEqual([]);
  });

  it("announces a new unread mention with the Room and an excerpt", () => {
    const seen = roomMentionMessages([
      room("a", { message: { id: "msg_1", text: "older" } }),
    ]);
    expect(
      roomMentionNotices(
        [
          room("a", {
            mentions: 1,
            message: { id: "msg_2", text: "**@Bo** please review" },
          }),
        ],
        undefined,
        seen,
      ),
    ).toEqual([
      {
        body: "@Bo please review",
        messageId: "msg_2",
        roomId: "a",
        title: "Room a",
      },
    ]);
  });

  it("announces each Message once and skips Rooms without new mentions", () => {
    const seen = roomMentionMessages([
      room("a", { message: { id: "msg_2", text: "@Bo look" } }),
      room("b", { message: { id: "msg_3", text: "@Bo too" } }),
    ]);
    expect(
      roomMentionNotices(
        [
          room("a", {
            mentions: 1,
            message: { id: "msg_2", text: "@Bo look" },
          }),
          room("b", { message: { id: "msg_3", text: "@Bo too" } }),
        ],
        undefined,
        seen,
      ),
    ).toEqual([]);
  });

  it("skips the open Room and Threads", () => {
    const seen = roomMentionMessages([room("open"), room("thread")]);
    expect(
      roomMentionNotices(
        [
          room("open", {
            mentions: 1,
            message: { id: "msg_1", text: "@Bo here" },
          }),
          room("thread", {
            kind: "thread",
            mentions: 1,
            message: { id: "msg_2", text: "@Bo there" },
          }),
        ],
        "open",
        seen,
      ),
    ).toEqual([]);
  });

  it("records a Room read for the first time instead of replaying it", () => {
    const seen = roomMentionMessages([room("a")]);
    const joined = room("joined", {
      mentions: 3,
      message: { id: "msg_9", text: "@Bo old mention" },
    });
    expect(roomMentionNotices([joined], undefined, seen)).toEqual([]);

    const recorded = roomMentionMessages([joined]);
    expect(
      roomMentionNotices(
        [
          room("joined", {
            mentions: 1,
            message: { id: "msg_10", text: "@Bo new mention" },
          }),
        ],
        undefined,
        recorded,
      ),
    ).toHaveLength(1);
  });

  it("shortens a long Message to an excerpt", () => {
    const seen = roomMentionMessages([room("a")]);
    const [notice] = roomMentionNotices(
      [
        room("a", {
          mentions: 1,
          message: { id: "msg_1", text: "a".repeat(400) },
        }),
      ],
      undefined,
      seen,
    );
    expect(notice?.body).toHaveLength(161);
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

function renderNotifications(
  rooms: TeamHubRoomListItem[],
  open: (roomId: string, messageId?: string) => void,
  accountId?: string,
) {
  return renderHook(
    (props: { rooms: TeamHubRoomListItem[] }) =>
      useRoomMentionNotifications({
        accountId,
        open,
        roomId: undefined,
        rooms: props.rooms,
      }),
    { initialProps: { rooms } },
  );
}

describe("useRoomMentionNotifications", () => {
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
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

  it("shows a mention read while unfocused and opens its Room on click", () => {
    const open = vi.fn();
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    const baseline = [room("a", { message: { id: "msg_1", text: "hello" } })];
    const { rerender } = renderNotifications(baseline, open);
    expect(FakeNotification.shown).toEqual([]);

    rerender({
      rooms: [
        room("a", {
          mentions: 2,
          message: { id: "msg_2", text: "@Bo can you check this?" },
        }),
      ],
    });

    expect(FakeNotification.shown).toHaveLength(1);
    const [notification] = FakeNotification.shown;
    expect(notification?.title).toBe("Room a");
    expect(notification?.body).toBe("@Bo can you check this?");

    act(() => notification?.onclick?.());
    expect(focus).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith("a", "msg_2");
    expect(notification?.closed).toBe(true);

    rerender({
      rooms: [
        room("a", {
          mentions: 2,
          message: { id: "msg_2", text: "@Bo can you check this?" },
        }),
      ],
    });
    expect(FakeNotification.shown).toHaveLength(1);
  });

  it("never shows anything while the window is focused", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const open = vi.fn();
    const { rerender } = renderNotifications(
      [room("a", { message: { id: "msg_1", text: "hello" } })],
      open,
    );
    rerender({
      rooms: [
        room("a", {
          mentions: 1,
          message: { id: "msg_2", text: "@Bo look" },
        }),
      ],
    });
    expect(FakeNotification.shown).toEqual([]);

    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    rerender({
      rooms: [
        room("a", {
          mentions: 1,
          message: { id: "msg_2", text: "@Bo look" },
        }),
      ],
    });
    expect(FakeNotification.shown).toEqual([]);
  });

  it("keeps a snoozed Room quiet and out of the badge until its expiry", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-15T10:00:00"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const setBadgeCount = vi.fn(async () => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      notifications: { setBadgeCount },
    };
    const open = vi.fn();
    writeRoomMentionSnooze(
      "account-a",
      withRoomMentionSnooze({}, "a", new Date("2026-11-15T10:30:00")),
    );
    const { rerender } = renderNotifications(
      [
        room("a", { message: { id: "msg_1", text: "hello" } }),
        room("b", { message: { id: "msg_9", text: "hi" } }),
      ],
      open,
      "account-a",
    );
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);

    rerender({
      rooms: [
        room("a", { mentions: 2, message: { id: "msg_2", text: "@Bo look" } }),
        room("b", { mentions: 1, message: { id: "msg_10", text: "@Bo too" } }),
      ],
    });
    expect(FakeNotification.shown.map((notice) => notice.title)).toEqual([
      "Room b",
    ]);
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);

    // The snooze expires on its own; the next reading sees the Room again.
    vi.setSystemTime(new Date("2026-11-15T10:31:00"));
    rerender({
      rooms: [
        room("a", { mentions: 2, message: { id: "msg_3", text: "@Bo again" } }),
        room("b", { mentions: 1, message: { id: "msg_10", text: "@Bo too" } }),
      ],
    });
    expect(FakeNotification.shown.map((notice) => notice.title)).toEqual([
      "Room b",
      "Room a",
    ]);
    expect(setBadgeCount).toHaveBeenLastCalledWith(3);
  });

  it("keeps a muted Room quiet and out of the badge until it is unmuted", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-15T10:00:00"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const setBadgeCount = vi.fn(async () => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      notifications: { setBadgeCount },
    };
    const open = vi.fn();
    writeRoomMentionMute("account-a", withRoomMentionMute(new Set(), "a"));
    const { rerender } = renderNotifications(
      [
        room("a", { message: { id: "msg_1", text: "hello" } }),
        room("b", { message: { id: "msg_9", text: "hi" } }),
      ],
      open,
      "account-a",
    );
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);

    rerender({
      rooms: [
        room("a", { mentions: 2, message: { id: "msg_2", text: "@Bo look" } }),
        room("b", { mentions: 1, message: { id: "msg_10", text: "@Bo too" } }),
      ],
    });
    expect(FakeNotification.shown.map((notice) => notice.title)).toEqual([
      "Room b",
    ]);
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);

    act(() => unmuteRoomMention("account-a", "a"));
    rerender({
      rooms: [
        room("a", { mentions: 2, message: { id: "msg_3", text: "@Bo again" } }),
        room("b", { mentions: 1, message: { id: "msg_10", text: "@Bo too" } }),
      ],
    });
    expect(FakeNotification.shown.map((notice) => notice.title)).toEqual([
      "Room b",
      "Room a",
    ]);
    expect(setBadgeCount).toHaveBeenLastCalledWith(3);
  });

  it("keeps every notification and the badge quiet while paused", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-15T10:00:00"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const setBadgeCount = vi.fn(async () => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      notifications: { setBadgeCount },
    };
    const open = vi.fn();
    setDesktopNotificationPause("account-a", new Date("2026-11-15T10:30:00"));
    const { rerender } = renderNotifications(
      [room("a", { message: { id: "msg_1", text: "hello" } })],
      open,
      "account-a",
    );
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);

    rerender({
      rooms: [
        room("a", { mentions: 1, message: { id: "msg_2", text: "@Bo look" } }),
      ],
    });
    expect(FakeNotification.shown).toEqual([]);
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
  });

  it("announces the mention that arrived during the pause once it ends", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-15T10:00:00"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const setBadgeCount = vi.fn(async () => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      notifications: { setBadgeCount },
    };
    const open = vi.fn();
    setDesktopNotificationPause("account-a", new Date("2026-11-15T10:30:00"));
    const { rerender } = renderNotifications(
      [room("a", { message: { id: "msg_1", text: "hello" } })],
      open,
      "account-a",
    );
    const mentioned = [
      room("a", { mentions: 1, message: { id: "msg_2", text: "@Bo look" } }),
    ];
    rerender({ rooms: mentioned });
    expect(FakeNotification.shown).toEqual([]);

    act(() => clearDesktopNotificationPause("account-a"));

    expect(FakeNotification.shown.map((notice) => notice.title)).toEqual([
      "Room a",
    ]);
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
  });

  it("keeps the app badge on the total unread mentions", () => {
    const setBadgeCount = vi.fn(async () => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      notifications: { setBadgeCount },
    };
    const open = vi.fn();
    const { rerender } = renderNotifications(
      [
        room("a", { mentions: 2 }),
        room("b", { mentions: 1 }),
        room("c", { mentions: 0 }),
      ],
      open,
    );
    expect(setBadgeCount).toHaveBeenCalledWith(3);

    rerender({ rooms: [room("a"), room("b"), room("c")] });
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(setBadgeCount).toHaveBeenCalledTimes(2);
  });

  it("raises a tray-hidden Desktop window via showAndFocus on notification click", () => {
    const showAndFocus = vi.fn(async () => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      window: { showAndFocus },
    };
    const open = vi.fn();
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    const { rerender } = renderNotifications(
      [room("a", { message: { id: "msg_1", text: "hello" } })],
      open,
    );

    rerender({
      rooms: [
        room("a", {
          mentions: 1,
          message: { id: "msg_2", text: "@Bo wake up" },
        }),
      ],
    });

    const [notification] = FakeNotification.shown;
    act(() => notification?.onclick?.());
    expect(showAndFocus).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith("a", "msg_2");
  });

  it("includes Needs You counts in the Desktop badge and notifies on new pending decisions and blocked terminals while unfocused", () => {
    const setBadgeCount = vi.fn(async () => {});
    const showAndFocus = vi.fn(async () => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      notifications: { setBadgeCount },
      window: { showAndFocus },
    };
    const open = vi.fn();
    const openActionCenter = vi.fn();
    const emptyInbox: TeamHubNeedsYouInbox = {
      counts: { needs_you: 0, snoozed: 0, waiting: 0 },
      decisions: [],
      generated_at: "2026-11-15T10:00:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    };
    const { rerender } = renderHook(
      (props: {
        needsYouInbox: TeamHubNeedsYouInbox;
        rooms: TeamHubRoomListItem[];
      }) =>
        useRoomMentionNotifications({
          needsYouInbox: props.needsYouInbox,
          open,
          openActionCenter,
          roomId: undefined,
          rooms: props.rooms,
        }),
      {
        initialProps: {
          needsYouInbox: emptyInbox,
          rooms: [room("a", { mentions: 1 })],
        },
      },
    );

    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    expect(FakeNotification.shown).toEqual([]);

    const populatedInbox: TeamHubNeedsYouInbox = {
      counts: { needs_you: 2, snoozed: 0, waiting: 0 },
      decisions: [
        {
          card: {
            card_type: "personal_notice",
            decision_id: "dec_1",
            decision_owner: human,
            intent: "decision_requested",
            kind: "computer_permission",
            requester: agent,
            status: "pending",
            title: "Approve production deploy?",
            version: 1,
          },
          created_at: "2026-11-15T10:01:00Z",
          decision_id: "dec_1",
          message_id: "msg_dec_1",
          room_id: "room_deploy",
          room_kind: "room",
          room_member_decision_allowed: false,
          room_name: "Deployments",
          snoozed: false,
        },
      ],
      generated_at: "2026-11-15T10:01:00Z",
      herdr_terminals: [
        {
          address: "main:0.0",
          block_reason: "Waiting for SSH passphrase",
          computer_id: "comp_1",
          computer_name: "MacBook Pro",
          computer_online: true,
          id: "term_1",
          name: "build-worker",
          snoozed: false,
          status_ms: 1000,
          turn: 3,
          updated_at: "2026-11-15T10:01:00Z",
        },
      ],
      waiting_work_items: [],
    };

    rerender({
      needsYouInbox: populatedInbox,
      rooms: [room("a", { mentions: 1 })],
    });

    // Badge combines 1 mention + 2 Needs You items = 3.
    expect(setBadgeCount).toHaveBeenLastCalledWith(3);
    expect(FakeNotification.shown).toHaveLength(2);
    expect(FakeNotification.shown[0]?.title).toBe("Deployments");
    expect(FakeNotification.shown[0]?.body).toBe("Approve production deploy?");
    expect(FakeNotification.shown[1]?.title).toBe("build-worker");
    expect(FakeNotification.shown[1]?.body).toBe("Waiting for SSH passphrase");

    act(() => FakeNotification.shown[0]?.onclick?.());
    expect(showAndFocus).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("room_deploy", "msg_dec_1");

    act(() => FakeNotification.shown[1]?.onclick?.());
    expect(showAndFocus).toHaveBeenCalledTimes(2);
    expect(openActionCenter).toHaveBeenCalledOnce();
  });

  it("handles malformed Needs You inbox payloads without crashing and falls back to zero", () => {
    const setBadgeCount = vi.fn(async () => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      notifications: { setBadgeCount },
    };
    const open = vi.fn();

    const missingCountsInbox = {
      decisions: [],
      herdr_terminals: [],
      waiting_work_items: [],
    } as unknown as TeamHubNeedsYouInbox;

    const { rerender } = renderHook(
      (props: {
        needsYouInbox?: TeamHubNeedsYouInbox;
        rooms: TeamHubRoomListItem[];
      }) =>
        useRoomMentionNotifications({
          needsYouInbox: props.needsYouInbox,
          open,
          roomId: undefined,
          rooms: props.rooms,
        }),
      {
        initialProps: {
          needsYouInbox: missingCountsInbox,
          rooms: [room("a", { mentions: 2 })],
        },
      },
    );

    expect(setBadgeCount).toHaveBeenLastCalledWith(2);
    expect(FakeNotification.shown).toEqual([]);

    const malformedPayloads: unknown[] = [
      {
        counts: null,
        decisions: null,
        generated_at: "2026-11-15T10:01:00Z",
        herdr_terminals: null,
        waiting_work_items: [],
      },
      {
        counts: "invalid",
        decisions: "not-an-array",
        generated_at: "2026-11-15T10:02:00Z",
        herdr_terminals: 42,
      },
      {
        counts: [1, 2],
        generated_at: "2026-11-15T10:03:00Z",
      },
      {
        counts: { needs_you: Number.NaN, snoozed: 0, waiting: 0 },
        decisions: [null, { decision_id: "dec_missing_card", snoozed: false }],
        generated_at: "2026-11-15T10:04:00Z",
        herdr_terminals: [null, { id: "term_missing_body", snoozed: false }],
      },
      null,
      "corrupt-payload",
    ];

    for (const payload of malformedPayloads) {
      expect(() => {
        rerender({
          needsYouInbox: payload as TeamHubNeedsYouInbox,
          rooms: [room("a", { mentions: 2 })],
        });
      }).not.toThrow();
    }

    expect(setBadgeCount).toHaveBeenLastCalledWith(2);
    expect(FakeNotification.shown).toEqual([]);

    // Recovers cleanly when a subsequent valid inbox arrives.
    const validInbox: TeamHubNeedsYouInbox = {
      counts: { needs_you: 3, snoozed: 0, waiting: 0 },
      decisions: [],
      generated_at: "2026-11-15T10:05:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    };
    rerender({
      needsYouInbox: validInbox,
      rooms: [room("a", { mentions: 2 })],
    });
    expect(setBadgeCount).toHaveBeenLastCalledWith(5);
  });
});

describe("needsYouInbox helpers defensive guards", () => {
  it("falls back to 0 when counts is missing, null, non-object, or non-finite", () => {
    const cases: unknown[] = [
      undefined,
      null,
      "string-inbox",
      [],
      { decisions: [], herdr_terminals: [], waiting_work_items: [] },
      { counts: null },
      { counts: "3" },
      { counts: 3 },
      { counts: true },
      { counts: [] },
      { counts: {} },
      { counts: { needs_you: null } },
      { counts: { needs_you: "2" } },
      { counts: { needs_you: Number.NaN } },
      { counts: { needs_you: Number.POSITIVE_INFINITY } },
      { counts: { needs_you: -5 } },
    ];
    for (const input of cases) {
      expect(needsYouInboxCount(input as TeamHubNeedsYouInbox)).toBe(0);
    }
    expect(
      needsYouInboxCount({
        counts: { needs_you: 4, snoozed: 1, waiting: 2 },
        decisions: [],
        generated_at: "2026-11-15T10:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }),
    ).toBe(4);
  });

  it("ignores malformed collections and entries in needsYouNoticeKeys and needsYouNotices", () => {
    expect(needsYouNoticeKeys(undefined)).toEqual(new Set());
    expect(needsYouNoticeKeys(null)).toEqual(new Set());
    expect(
      needsYouNoticeKeys({
        decisions: null,
        herdr_terminals: "invalid",
      } as unknown as TeamHubNeedsYouInbox),
    ).toEqual(new Set());

    const partialInbox = {
      decisions: [
        null,
        { decision_id: "dec_no_card", snoozed: false },
        {
          card: { status: "pending", title: "Approve access" },
          decision_id: "dec_valid",
          room_id: "room_1",
          snoozed: false,
        },
      ],
      generated_at: "2026-11-15T10:00:00Z",
      herdr_terminals: [
        null,
        { snoozed: false },
        { id: "term_empty", snoozed: false },
        {
          block_reason: "Needs sudo password",
          computer_name: "Studio",
          id: "term_valid",
          snoozed: false,
        },
      ],
    } as unknown as TeamHubNeedsYouInbox;

    expect(needsYouNoticeKeys(partialInbox)).toEqual(
      new Set([
        "decision:dec_valid",
        "terminal:term_empty",
        "terminal:term_valid",
      ]),
    );
    expect(needsYouNotices(partialInbox, new Set())).toEqual([
      {
        body: "Approve access",
        key: "decision:dec_valid",
        kind: "decision",
        messageId: undefined,
        roomId: "room_1",
        title: "",
      },
      {
        body: "Needs sudo password",
        key: "terminal:term_valid",
        kind: "herdr_terminal",
        roomId: undefined,
        title: "Studio",
      },
    ]);
  });

  it("survives an older desktop preload whose notifications bridge omits setBadgeCount or rejects", async () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      notifications: {},
    };
    const open = vi.fn();
    expect(() =>
      renderNotifications([room("a", { mentions: 2 })], open),
    ).not.toThrow();

    const setBadgeCount = vi.fn(() => Promise.reject(new Error("ipc closed")));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      notifications: { setBadgeCount },
    };
    renderNotifications([room("a", { mentions: 3 })], open);
    expect(setBadgeCount).toHaveBeenCalledWith(3);
    await Promise.resolve();
  });

  it("silences agent_spawned sub-session completion mentions by default while failing open for user_initiated and unknown origins and bypassing approvals", () => {
    const seen = roomMentionMessages([
      room("bg_agent", { message: { id: "m1", text: "started" } }),
      room("user_chat", { message: { id: "m2", text: "started" } }),
      room("unknown_room", { message: { id: "m3", text: "started" } }),
    ]);
    const origins = new Map([
      ["bg_agent", "agent_spawned" as const],
      ["user_chat", "user_initiated" as const],
      ["unknown_room", "unknown" as const],
    ]);
    const updatedRooms = [
      room("bg_agent", {
        mentions: 1,
        message: { id: "m4", text: "@Bo background task finished" },
      }),
      room("user_chat", {
        mentions: 1,
        message: { id: "m5", text: "@Bo user side chat update" },
      }),
      room("unknown_room", {
        mentions: 1,
        message: { id: "m6", text: "@Bo unknown origin update" },
      }),
    ];

    const quietDefault = roomMentionNotices(
      updatedRooms,
      undefined,
      seen,
      undefined,
      {
        subsessionCompletionNotifications: false,
        subsessionOriginsByRoomId: origins,
      },
    );
    expect(quietDefault.map((notice) => notice.roomId)).toEqual([
      "user_chat",
      "unknown_room",
    ]);

    const optedIn = roomMentionNotices(
      updatedRooms,
      undefined,
      seen,
      undefined,
      {
        subsessionCompletionNotifications: true,
        subsessionOriginsByRoomId: origins,
      },
    );
    expect(optedIn.map((notice) => notice.roomId)).toEqual([
      "bg_agent",
      "user_chat",
      "unknown_room",
    ]);

    const activityFiltered = filterSubsessionActivityNotices(
      [
        {
          body: "Done",
          eventKind: "completion",
          id: "n1",
          origin: "agent_spawned",
          title: "Background worker",
        },
        {
          body: "Timed out",
          eventKind: "failure",
          id: "n2",
          origin: "agent_spawned",
          title: "Background worker",
        },
        {
          body: "Approve external write",
          eventKind: "approval",
          id: "n3",
          origin: "agent_spawned",
          title: "Background worker",
        },
        {
          body: "Which account?",
          eventKind: "question_card",
          id: "n4",
          origin: "agent_spawned",
          title: "Background worker",
        },
        {
          body: "Finished",
          eventKind: "completion",
          id: "n5",
          origin: "unknown",
          title: "Unknown worker",
        },
      ],
      false,
    );
    expect(activityFiltered.map((item) => item.id)).toEqual(["n3", "n4", "n5"]);

    // When an agent_spawned room has a pending approval or waiting_for_approval
    // task, roomMentionNotices MUST NOT hardcode "completion" or suppress it!
    const approvalPenetration = roomMentionNotices(
      updatedRooms,
      undefined,
      seen,
      undefined,
      {
        needsYouInbox: {
          counts: { needs_you: 1, snoozed: 0, waiting: 0 },
          decisions: [
            {
              card: {
                card_type: "personal_notice",
                decision_id: "dec_bg_1",
                decision_owner: human,
                intent: "decision_requested",
                kind: "connector_write",
                requester: agent,
                status: "pending",
                title: "Approve external write",
                version: 1,
              },
              created_at: "2026-11-11T00:01:00Z",
              decision_id: "dec_bg_1",
              message_id: "m4",
              room_id: "bg_agent",
              room_kind: "direct",
              room_member_decision_allowed: false,
              room_name: "Room bg_agent",
              snoozed: false,
            },
          ],
          due_tracking_items: [],
          generated_at: "2026-11-11T00:02:00Z",
          herdr_terminals: [],
          waiting_work_items: [],
        },
        subsessionCompletionNotifications: false,
        subsessionOriginsByRoomId: origins,
      },
    );
    expect(approvalPenetration.map((notice) => notice.roomId)).toEqual([
      "bg_agent",
      "user_chat",
      "unknown_room",
    ]);

    // Waiting-for-approval sub-task on an agent_spawned room also penetrates.
    const waitingTaskPenetration = roomMentionNotices(
      updatedRooms,
      undefined,
      seen,
      undefined,
      {
        runningTasks: [
          {
            assignee_agent_id: agent.id,
            origin_room_id: "bg_agent",
            started_at: "2026-11-11T00:01:00Z",
            status: "waiting_for_approval",
            task_id: "task_bg_wait",
            title: "Approve deploy",
            work_item_id: "wi_bg_wait",
          },
        ],
        subsessionCompletionNotifications: false,
        subsessionOriginsByRoomId: origins,
      },
    );
    expect(waitingTaskPenetration.map((notice) => notice.roomId)).toEqual([
      "bg_agent",
      "user_chat",
      "unknown_room",
    ]);

    // needsYouNotices on an agent_spawned room ALWAYS bypasses quiet mode.
    const bypassNeedsYou = needsYouNotices(
      {
        counts: { needs_you: 1, snoozed: 0, waiting: 0 },
        decisions: [
          {
            card: {
              card_type: "personal_notice",
              decision_id: "dec_bg_2",
              decision_owner: human,
              intent: "decision_requested",
              kind: "question",
              requester: agent,
              status: "pending",
              title: "Pick target environment",
              version: 1,
            },
            created_at: "2026-11-11T00:01:00Z",
            decision_id: "dec_bg_2",
            message_id: "m_dec_2",
            room_id: "bg_agent",
            room_kind: "direct",
            room_member_decision_allowed: false,
            room_name: "Background Sub-session",
            snoozed: false,
          },
        ],
        due_tracking_items: [],
        generated_at: "2026-11-11T00:02:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      },
      new Set(),
      {
        subsessionCompletionNotifications: false,
        subsessionOriginsByRoomId: origins,
      },
    );
    expect(bypassNeedsYou.map((item) => item.key)).toEqual([
      "decision:dec_bg_2",
    ]);
  });
});

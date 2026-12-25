// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dispatchRevealCurrent } from "@/features/rooms/primary-navigation/shell-navigation-bridge";
import { RoomHeaderMenu } from "@/features/rooms/room-header-menu";
import { RoomSecondaryNavigation } from "@/features/rooms/room-secondary-navigation";
import { ChannelBrandIcon } from "@/features/rooms/channel-icon";
import { ChannelViewOnlyBanner } from "@/features/rooms/chat/room-chat-composer-section";
import { RecentChats } from "@/features/rooms/interface-mode/mode-controls";
import { isArchivableRoom } from "@/features/rooms/use-room-archive";
import { ResultRow } from "@/features/search/global-search-rows";
import { useSearchGroups } from "@/features/search/use-global-search-results";
import { ChannelsSettingsPage } from "@/features/settings/channels-settings-page";
import type { DesktopIMessageStatus } from "@/features/local-computer/desktop-imessage";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { setLanguage, translate } from "@/i18n/language";

import {
  KNOWN_CHANNEL_PROVIDERS,
  channelDisplayName,
  channelSettingsHref,
  normalizeChannelProvider,
  type KnownChannelProvider,
} from "./channel-registry";
import {
  ChannelRoomHeaderBreadcrumb,
  resolveChannelBannerPresentation,
} from "./channel-room-header-breadcrumb";
import {
  buildAnotherMeTreeModel,
  HISTORY_CHANNELS_COLLAPSE_THRESHOLD,
  resolveChannelRoomUnreadCount,
} from "./another-me-tree-model";
import {
  IM_CHANNELS_QUERY_KEY,
  resolveChannelVisualStatus,
  type ChannelVisualStatus,
} from "./use-channel-runtime-status";

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-20T09:00:00Z",
    created_by: {
      display_name: "Owner",
      id: "actor-owner",
      kind: "human",
      tenant_id: "tenant-a",
    },
    id,
    kind: "room",
    latest_room_seq: 3,
    latest_message: {
      author: {
        display_name: "Owner",
        id: "actor-owner",
        kind: "human",
        tenant_id: "tenant-a",
      },
      created_at: "2026-12-20T09:00:00Z",
      id: `msg-${id}`,
      raw_message: "hello",
      room_seq: 3,
    },
    name: id,
    participation: "joined",
    read_through_room_seq: 0,
    tenant_id: "tenant-a",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-20T09:00:00Z",
    ...overrides,
  };
}

function makeSideChat(
  id: string,
  overrides: Partial<TeamHubSideChatSummary> = {},
): TeamHubSideChatSummary {
  return {
    created_at: "2026-12-20T09:00:00Z",
    id,
    latest_message: {
      author: {
        display_name: "Owner",
        id: "actor-owner",
        kind: "human",
        tenant_id: "tenant-a",
      },
      created_at: "2026-12-20T09:00:00Z",
      id: `msg-${id}`,
      raw_message: "Investigate flaky webhook retry",
      room_seq: 1,
    },
    run_state: "idle",
    side_chat_kind: "standard",
    side_chat_of_room_id: "room-another-me",
    tenant_id: "tenant-a",
    title: "Side Chat",
    unread_message_count: 0,
    updated_at: "2026-12-20T09:00:00Z",
    ...overrides,
  };
}

function makeAnotherMeRoom(): TeamHubRoomListItem {
  return makeRoom("room-another-me", {
    direct_peer: {
      display_name: "Linger",
      id: "actor-another-me",
      kind: "agent",
      tenant_id: "tenant-a",
    },
    kind: "direct",
    name: "Linger",
  });
}

function makeRuntime(
  overrides: {
    getHandler?: (path: string, init?: unknown) => Promise<unknown>;
    postHandler?: (path: string, init?: unknown) => Promise<unknown>;
    putHandler?: (path: string, init?: unknown) => Promise<unknown>;
  } = {},
): TeamHubRuntime {
  const api = {
    GET: vi.fn(async (path: string, init?: unknown) => {
      if (overrides.getHandler) return overrides.getHandler(path, init);
      if (path === "/v0/channels") {
        return {
          data: {
            available: true,
            supported_providers: [...KNOWN_CHANNEL_PROVIDERS].filter(
              (p) => p !== "imessage",
            ),
            bindings: [],
          },
        };
      }
      if (path === "/v0/rooms/{roomId}/side-chats") {
        return { data: { items: [] } };
      }
      return { data: { items: [] } };
    }),
    PUT: vi.fn(async (path: string, init?: unknown) => {
      if (overrides.putHandler) return overrides.putHandler(path, init);
      return { data: {} };
    }),
    POST: vi.fn(async (path: string, init?: unknown) => {
      if (overrides.postHandler) return overrides.postHandler(path, init);
      return { data: {} };
    }),
    PATCH: vi.fn(async () => ({ data: {} })),
    DELETE: vi.fn(async () => ({
      response: new Response(null, { status: 204 }),
    })),
  };
  return {
    client: { api },
  } as unknown as TeamHubRuntime;
}

function LocationProbe() {
  const location = useLocation();
  return (
    <>
      <output data-testid="location-probe">
        {`${location.pathname}${location.search}`}
      </output>
      <output data-testid="location-state-probe">
        {JSON.stringify(location.state ?? null)}
      </output>
    </>
  );
}

describe("9-channel brand registry & localization", () => {
  afterEach(async () => {
    await setLanguage("en");
  });

  it("renders crisp brand SVGs, localized names, and deep-links for all 9 providers", async () => {
    expect(KNOWN_CHANNEL_PROVIDERS).toHaveLength(9);

    const expectedZh: Record<KnownChannelProvider, string> = {
      wechat: "\u5fae\u4fe1",
      imessage: "iMessage",
      telegram: "Telegram",
      discord: "Discord",
      feishu: "\u98de\u4e66",
      slack: "Slack",
      dingtalk: "\u9489\u9489",
      matrix: "Matrix",
      mattermost: "Mattermost",
    };

    for (const provider of KNOWN_CHANNEL_PROVIDERS) {
      expect(normalizeChannelProvider(provider.toUpperCase())).toBe(provider);
      expect(channelSettingsHref("tenant-a", provider)).toBe(
        `/t/tenant-a/settings/channels?open=${provider}`,
      );

      await setLanguage("en");
      const enName = channelDisplayName(provider, translate);
      expect(enName.length).toBeGreaterThan(0);

      await setLanguage("zh-CN");
      expect(channelDisplayName(provider, translate)).toBe(
        expectedZh[provider],
      );

      const { container, unmount } = render(
        <ChannelBrandIcon channel={provider} size={16} />,
      );
      const svg = container.querySelector("svg");
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
      expect(svg?.querySelector("rect")).not.toBeNull();
      unmount();
    }
  });
});

describe("Channel visual status & banner presentation", () => {
  it("maps healthy, degraded, airgap, and disconnected states with zero error codes", () => {
    const connected = resolveChannelVisualStatus({
      airgapEnabled: false,
      binding: {
        created_at: "2026-12-20T09:00:00Z",
        enabled: true,
        id: "b1",
        provider: "wechat",
        remote_user_id: "wx-1",
        runtime_status: "connected",
        updated_at: "2026-12-20T09:00:00Z",
      },
      channel: "wechat",
      queryLoaded: true,
    });
    expect(connected.health).toBe("connected");
    expect(connected.showSidebarDot).toBe(false);
    expect(connected.isHistoricalDisconnected).toBe(false);

    const airgap = resolveChannelVisualStatus({
      airgapEnabled: true,
      binding: {
        created_at: "2026-12-20T09:00:00Z",
        enabled: true,
        id: "b2",
        provider: "telegram",
        remote_user_id: "tg-1",
        runtime_error_code: "AIRGAP_BLOCKED",
        runtime_status: "error",
        updated_at: "2026-12-20T09:00:00Z",
      },
      channel: "telegram",
      queryLoaded: true,
    });
    expect(airgap.health).toBe("warning");
    expect(airgap.reason).toBe("airgap_paused");
    expect(airgap.showSidebarDot).toBe(true);
    expect(translate(airgap.tooltipMessage!)).not.toContain("AIRGAP_BLOCKED");

    const expired = resolveChannelVisualStatus({
      airgapEnabled: false,
      binding: {
        created_at: "2026-12-20T09:00:00Z",
        enabled: true,
        id: "b3",
        provider: "dingtalk",
        remote_user_id: "dt-1",
        runtime_status: "auth_expired",
        updated_at: "2026-12-20T09:00:00Z",
      },
      channel: "dingtalk",
      queryLoaded: true,
    });
    expect(expired.health).toBe("danger");
    expect(expired.reason).toBe("auth_expired");
    expect(expired.showSidebarDot).toBe(true);

    const banner = resolveChannelBannerPresentation({
      channelLabel: "DingTalk",
      status: expired,
      t: translate,
    });
    expect(banner?.tone).toBe("danger");
    expect(banner?.title).toContain("DingTalk");
    expect(banner?.description).not.toContain("auth_expired");

    const disconnected = resolveChannelVisualStatus({
      airgapEnabled: false,
      binding: undefined,
      channel: "slack",
      queryLoaded: true,
    });
    expect(disconnected.health).toBe("disconnected");
    expect(disconnected.isHistoricalDisconnected).toBe(true);
    expect(disconnected.showSidebarDot).toBe(false);
  });
});

describe("buildAnotherMeTreeModel", () => {
  const connectedStatus: ChannelVisualStatus = {
    health: "connected",
    isHistoricalDisconnected: false,
    labelMessage: null,
    reason: "connected",
    showSidebarDot: false,
    tone: "success",
    tooltipMessage: null,
  };
  const disconnectedStatus: ChannelVisualStatus = {
    health: "disconnected",
    isHistoricalDisconnected: true,
    labelMessage: null,
    reason: "disconnected_history",
    showSidebarDot: false,
    tone: "neutral",
    tooltipMessage: null,
  };
  const dangerStatus: ChannelVisualStatus = {
    health: "danger",
    isHistoricalDisconnected: false,
    labelMessage: null,
    reason: "auth_expired",
    showSidebarDot: true,
    tone: "danger",
    tooltipMessage: null,
  };

  it("interleaves side chats and active channels by recency and sinks disconnected history", () => {
    const scOlder = makeSideChat("sc-old", {
      latest_message: {
        ...makeSideChat("sc-old").latest_message!,
        created_at: "2026-12-20T09:00:00Z",
      },
    });
    const scNewest = makeSideChat("sc-new", {
      latest_message: {
        ...makeSideChat("sc-new").latest_message!,
        created_at: "2026-12-20T12:00:00Z",
      },
    });
    const wechat = makeRoom("room-wechat", {
      channel: "wechat",
      name: "WeChat",
      latest_message: {
        ...makeRoom("room-wechat").latest_message!,
        created_at: "2026-12-20T11:00:00Z",
      },
    });
    const feishu = makeRoom("room-feishu", {
      channel: "feishu",
      name: "Feishu",
      latest_message: {
        ...makeRoom("room-feishu").latest_message!,
        created_at: "2026-12-20T10:00:00Z",
      },
    });
    const slackDisconnected = makeRoom("room-slack", {
      channel: "slack",
      name: "Slack",
      latest_message: {
        ...makeRoom("room-slack").latest_message!,
        created_at: "2026-12-20T13:00:00Z",
      },
    });
    const matrixDisconnectedUnread = makeRoom("room-matrix", {
      channel: "matrix",
      name: "Matrix",
      unread_message_count: 2,
      latest_message: {
        ...makeRoom("room-matrix").latest_message!,
        created_at: "2026-12-20T10:30:00Z",
      },
    });

    const statusMap = new Map<KnownChannelProvider, ChannelVisualStatus>([
      ["wechat", connectedStatus],
      ["feishu", dangerStatus],
      ["slack", disconnectedStatus],
      ["matrix", disconnectedStatus],
    ]);

    const model = buildAnotherMeTreeModel({
      channelRooms: [
        wechat,
        feishu,
        slackDisconnected,
        matrixDisconnectedUnread,
      ],
      channelStatusByProvider: statusMap,
      failedRoomIds: new Set(),
      filterMode: "all",
      runningRoomIds: new Set(),
      runningTasks: [],
      sideChats: [scOlder, scNewest],
      threads: [],
    });

    // Primary items strictly sorted by recency; disconnected channel with unread stays visible.
    expect(model.primaryItems.map((e) => e.id)).toEqual([
      "sc-new",
      "room-wechat",
      "room-matrix",
      "room-feishu",
      "sc-old",
    ]);
    // Zero-unread disconnected channel sinks to history and auto-collapses because total (6) > 4.
    expect(model.historyChannels.map((e) => e.id)).toEqual(["room-slack"]);
    expect(model.totalSubItems).toBe(6);
    expect(model.totalSubItems).toBeGreaterThan(
      HISTORY_CHANNELS_COLLAPSE_THRESHOLD,
    );
    expect(model.collapseHistoryByDefault).toBe(true);
    expect(model.rollup.unreadCount).toBe(2);
    expect(model.rollup.hasDangerChild).toBe(true);
  });

  it("does not collapse history channels when total <= 4 or when activeRoomId is inside history", () => {
    const slackDisconnected = makeRoom("room-slack", {
      channel: "slack",
      name: "Slack",
    });
    const statusMap = new Map<KnownChannelProvider, ChannelVisualStatus>([
      ["slack", disconnectedStatus],
    ]);

    const smallModel = buildAnotherMeTreeModel({
      channelRooms: [slackDisconnected],
      channelStatusByProvider: statusMap,
      failedRoomIds: new Set(),
      filterMode: "all",
      runningRoomIds: new Set(),
      runningTasks: [],
      sideChats: [makeSideChat("sc-1")],
      threads: [],
    });
    expect(smallModel.collapseHistoryByDefault).toBe(false);

    const activeHistoryModel = buildAnotherMeTreeModel({
      activeRoomId: "room-slack",
      channelRooms: [slackDisconnected],
      channelStatusByProvider: statusMap,
      failedRoomIds: new Set(),
      filterMode: "all",
      runningRoomIds: new Set(),
      runningTasks: [],
      sideChats: [
        makeSideChat("sc-1"),
        makeSideChat("sc-2"),
        makeSideChat("sc-3"),
        makeSideChat("sc-4"),
      ],
      threads: [],
    });
    expect(activeHistoryModel.collapseHistoryByDefault).toBe(false);
    expect(activeHistoryModel.rollup.hasActiveChild).toBe(true);
  });
});

describe("RoomSecondaryNavigation unified Another Me channel tree", () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it("offers zero-channel '+' menu & right-click menu with zero resting placeholder", async () => {
    const runtime = makeRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-another-me/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId="room-another-me"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[makeAnotherMeRoom(), makeRoom("room-general")]}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
            <LocationProbe />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(screen.queryByRole("button", { name: "Channels" })).toBeNull();
    expect(screen.queryByTestId("another-me-subitems-list")).toBeNull();

    // '+' trigger menu
    fireEvent.click(screen.getByTestId("another-me-add-menu-trigger"));
    const connectItem = await screen.findByTestId(
      "another-me-menu-connect-channel",
    );
    expect(connectItem).toHaveTextContent("Connect external channel…");
    fireEvent.click(connectItem);
    expect(screen.getByTestId("location-probe")).toHaveTextContent(
      "/t/tenant-a/settings/channels",
    );
  });

  it("folds >4 historical channels, enforces safe channel context menu, and includes channels in filters & mark-all-read", async () => {
    const putSpy = vi.fn(async () => ({ data: {} }));
    const runtime = makeRuntime({
      getHandler: async (path) => {
        if (path === "/v0/channels") {
          return {
            data: {
              available: true,
              supported_providers: [
                "wechat",
                "telegram",
                "feishu",
                "slack",
                "dingtalk",
                "matrix",
              ],
              bindings: [
                {
                  enabled: true,
                  id: "b-wechat",
                  provider: "wechat",
                  remote_user_id: "wx-1",
                  runtime_status: "connected",
                },
                {
                  enabled: true,
                  id: "b-dingtalk",
                  provider: "dingtalk",
                  remote_user_id: "dt-1",
                  runtime_status: "auth_expired",
                },
                {
                  enabled: false,
                  id: "b-slack",
                  provider: "slack",
                  remote_user_id: "sl-1",
                  runtime_status: "disconnected",
                },
              ],
            },
          };
        }
        return { data: { items: [] } };
      },
      putHandler: putSpy,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Seed side chats and channels query cache so tree renders deterministically.
    queryClient.setQueryData(IM_CHANNELS_QUERY_KEY, {
      available: true,
      supported_providers: [
        "wechat",
        "telegram",
        "feishu",
        "slack",
        "dingtalk",
        "matrix",
      ],
      bindings: [
        {
          enabled: true,
          id: "b-wechat",
          provider: "wechat",
          remote_user_id: "wx-1",
          runtime_status: "connected",
        },
        {
          enabled: true,
          id: "b-dingtalk",
          provider: "dingtalk",
          remote_user_id: "dt-1",
          runtime_status: "auth_expired",
        },
        {
          enabled: false,
          id: "b-slack",
          provider: "slack",
          remote_user_id: "sl-1",
          runtime_status: "disconnected",
        },
      ],
    });

    const anotherMe = makeAnotherMeRoom();
    const wechatRoom = makeRoom("room-wechat", {
      channel: "wechat",
      name: "WeChat",
      unread_message_count: 3,
      latest_message: {
        ...makeRoom("room-wechat").latest_message!,
        created_at: "2026-12-20T12:00:00Z",
        room_seq: 9,
      },
    });
    const dingtalkRoom = makeRoom("room-dingtalk", {
      channel: "dingtalk",
      name: "DingTalk",
      latest_message: {
        ...makeRoom("room-dingtalk").latest_message!,
        created_at: "2026-12-20T11:30:00Z",
      },
    });
    const feishuRoom = makeRoom("room-feishu", {
      channel: "feishu",
      name: "Feishu",
      latest_message: {
        ...makeRoom("room-feishu").latest_message!,
        created_at: "2026-12-20T11:00:00Z",
      },
    });
    const slackRoom = makeRoom("room-slack", {
      channel: "slack",
      name: "Slack",
      latest_message: {
        ...makeRoom("room-slack").latest_message!,
        created_at: "2026-12-20T10:00:00Z",
      },
    });
    const matrixRoom = makeRoom("room-matrix", {
      channel: "matrix",
      name: "Matrix",
      latest_message: {
        ...makeRoom("room-matrix").latest_message!,
        created_at: "2026-12-20T09:00:00Z",
      },
    });

    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-another-me/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId="room-another-me"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[
                anotherMe,
                wechatRoom,
                dingtalkRoom,
                feishuRoom,
                slackRoom,
                matrixRoom,
              ]}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
            <LocationProbe />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    // Active/error channels are visible; 3 disconnected channels (feishu, slack, matrix) fold into "Past channels (3)"
    const subItems = await screen.findByTestId("another-me-subitems-list");
    expect(
      within(subItems).getByTestId("sidebar-channel-row-room-wechat"),
    ).toBeVisible();
    expect(
      within(subItems).getByTestId("sidebar-channel-row-room-dingtalk"),
    ).toBeVisible();

    const historyToggle = await screen.findByTestId(
      "another-me-history-channels-toggle",
    );
    expect(historyToggle).toHaveTextContent("Past channels (3)");
    expect(screen.queryByTestId("sidebar-channel-row-room-slack")).toBeNull();

    // Expanding history toggle reveals dimmed historical rows
    fireEvent.click(historyToggle);
    const slackRow = await screen.findByTestId(
      "sidebar-channel-row-room-slack",
    );
    expect(slackRow).toHaveAttribute("data-channel-historical", "true");

    // Safe context menu on WeChat channel row
    fireEvent.click(screen.getByTestId("sidebar-channel-menu-room-wechat"));
    const channelMenu = await screen.findByTestId(
      "channel-context-menu-room-wechat",
    );
    expect(
      within(channelMenu).getByTestId("channel-menu-mark-read-room-wechat"),
    ).toBeVisible();
    expect(
      within(channelMenu).getByTestId("channel-menu-copy-link-room-wechat"),
    ).toBeVisible();
    expect(
      within(channelMenu).getByTestId("channel-menu-settings-room-wechat"),
    ).toBeVisible();
    expect(within(channelMenu).queryByText(/Rename/i)).toBeNull();
    expect(within(channelMenu).queryByText(/Archive/i)).toBeNull();
    expect(within(channelMenu).queryByText(/Delete/i)).toBeNull();
    expect(within(channelMenu).queryByText(/Pin/i)).toBeNull();

    // Clicking "Channel settings" navigates to ?open=wechat
    fireEvent.click(
      within(channelMenu).getByTestId("channel-menu-settings-room-wechat"),
    );
    expect(screen.getByTestId("location-probe")).toHaveTextContent(
      "/t/tenant-a/settings/channels?open=wechat",
    );

    // Collapsing Another Me card shows right-side rollup toggle with single highest-priority calm signal (danger > unread > running)
    const toggle = screen.getByTestId("another-me-subitems-toggle");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("5");
    expect(screen.getByTestId("another-me-collapsed-signal")).toHaveAttribute(
      "data-signal-tone",
      "error",
    );
    expect(toggle.getAttribute("aria-label")).toContain("3 unread");
    expect(toggle.getAttribute("aria-label")).toContain("1 needs attention");

    // Unread filter counts the unread channel and auto-expands only unread children
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    const filterPopover = await screen.findByTestId(
      "sidebar-filter-sort-popover",
    );
    expect(
      within(filterPopover).getByTestId("filter-option-unread-count"),
    ).toHaveTextContent("1");
    const unreadOption = filterPopover.querySelector(
      '[data-filter-mode="unread"]',
    );
    expect(unreadOption).not.toBeNull();
    fireEvent.click(unreadOption!);
    await waitFor(() => {
      expect(
        screen.getByTestId("sidebar-channel-row-room-wechat"),
      ).toBeVisible();
    });
    expect(
      screen.queryByTestId("sidebar-channel-row-room-dingtalk"),
    ).toBeNull();

    // Mark all as read marks the unread channel room as read
    fireEvent.click(screen.getByTitle("Mark all as read"));
    await waitFor(() => {
      expect(putSpy).toHaveBeenCalledWith(
        "/v0/rooms/{roomId}/read-state",
        expect.objectContaining({
          params: { path: { roomId: "room-wechat" } },
        }),
      );
    });
  });
});

describe("Channel chat header, menu guardrails & banner", () => {
  it("blocks archiving channel Rooms in isArchivableRoom", () => {
    expect(
      isArchivableRoom({
        channel: "wechat",
        direct_peer_active: true,
        kind: "room",
      }),
    ).toBe(false);
    expect(
      isArchivableRoom({
        channel: "feishu",
        direct_peer_active: false,
        kind: "direct",
      }),
    ).toBe(false);
    expect(
      isArchivableRoom({
        direct_peer_active: true,
        kind: "room",
      }),
    ).toBe(true);
  });

  it("renders Another Me breadcrumb, status pill, and settings link on ChannelRoomHeaderBreadcrumb", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(IM_CHANNELS_QUERY_KEY, {
      available: true,
      supported_providers: ["wechat"],
      bindings: [
        {
          enabled: true,
          id: "b-wechat",
          provider: "wechat",
          remote_user_id: "wx-1",
          runtime_status: "connected",
        },
      ],
    });
    const runtime = makeRuntime();

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ChannelRoomHeaderBreadcrumb
              anotherMeActor={{
                display_name: "Linger",
                id: "actor-another-me",
                kind: "agent",
                tenant_id: "tenant-a",
              }}
              anotherMeRoomId="room-another-me"
              channel="wechat"
              roomName="WeChat"
              tenantId="tenant-a"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("channel-header-parent-link")).toHaveAttribute(
      "href",
      "/t/tenant-a/rooms/room-another-me/chat",
    );
    expect(screen.getByTestId("channel-header-name")).toHaveTextContent(
      "WeChat",
    );
    expect(screen.getByTestId("channel-header-status-pill")).toHaveTextContent(
      "Connected",
    );
    expect(screen.getByTestId("channel-header-settings-link")).toHaveAttribute(
      "href",
      "/t/tenant-a/settings/channels?open=wechat",
    );
  });

  it("suppresses lifecycle and teach actions on channel RoomHeaderMenu", async () => {
    render(
      <MemoryRouter>
        <RoomHeaderMenu
          isChannelRoom
          lifecycleActions={[]}
          name="WeChat"
          roomId="room-wechat"
          tenantId="tenant-a"
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("room-header-more-trigger"));
    expect(await screen.findByText("Copy Room link")).toBeVisible();
    expect(screen.queryByText(/Archive/i)).toBeNull();
    expect(screen.queryByText(/Delete/i)).toBeNull();
    expect(screen.queryByText(/Who can manage/i)).toBeNull();
  });

  it("renders upgraded ChannelViewOnlyBanner for Feishu healthy and DingTalk degraded states", () => {
    const { rerender } = render(
      <MemoryRouter>
        <ChannelViewOnlyBanner
          channel="feishu"
          roomName="Feishu"
          settingsHref="/t/tenant-a/settings/channels?open=feishu"
        />
      </MemoryRouter>,
    );

    expect(screen.getByTestId("channel-view-only-banner")).toHaveTextContent(
      "Messages are synced from Feishu. Continue this conversation in Feishu.",
    );
    expect(screen.getByTestId("channel-banner-settings-link")).toHaveAttribute(
      "href",
      "/t/tenant-a/settings/channels?open=feishu",
    );

    const expiredStatus = resolveChannelVisualStatus({
      airgapEnabled: false,
      binding: {
        created_at: "2026-12-20T09:00:00Z",
        enabled: true,
        id: "b-dt",
        provider: "dingtalk",
        remote_user_id: "dt-1",
        runtime_status: "auth_expired",
        updated_at: "2026-12-20T09:00:00Z",
      },
      channel: "dingtalk",
      queryLoaded: true,
    });

    rerender(
      <MemoryRouter>
        <ChannelViewOnlyBanner
          channel="dingtalk"
          roomName="DingTalk"
          settingsHref="/t/tenant-a/settings/channels?open=dingtalk"
          status={expiredStatus}
        />
      </MemoryRouter>,
    );

    const banner = screen.getByTestId("channel-view-only-banner");
    expect(banner).toHaveAttribute("data-channel-banner-tone", "danger");
    expect(banner).toHaveTextContent("DingTalk sign-in expired");
    expect(
      screen.getByTestId("channel-banner-settings-link"),
    ).toHaveTextContent("Open Channel settings");
  });
});

describe("Settings > Channels ?open= deep-link & View chat back-link", () => {
  it("expands Feishu on ?open=feishu even when configured and shows View chat links", async () => {
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    try {
      const runtime = makeRuntime({
        getHandler: async (path) => {
          if (path === "/v0/channels") {
            return {
              data: {
                available: true,
                supported_providers: ["wechat", "feishu", "slack"],
                bindings: [
                  {
                    enabled: true,
                    id: "b-wechat",
                    provider: "wechat",
                    remote_user_id: "wx-1",
                    runtime_status: "connected",
                  },
                  {
                    enabled: true,
                    id: "b-feishu",
                    provider: "feishu",
                    remote_user_id: "fs-1",
                    runtime_status: "connected",
                  },
                ],
              },
            };
          }
          if (path === "/v0/tenants/{tenantId}/rooms") {
            return {
              data: {
                items: [
                  makeRoom("room-wechat", {
                    channel: "wechat",
                    name: "WeChat",
                  }),
                  makeRoom("room-feishu", {
                    channel: "feishu",
                    name: "Feishu",
                  }),
                ],
              },
            };
          }
          return { data: { items: [] } };
        },
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <MemoryRouter
          initialEntries={["/t/tenant-a/settings/channels?open=feishu"]}
        >
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <Routes>
                <Route
                  element={<ChannelsSettingsPage />}
                  path="/t/:tenantId/settings/channels"
                />
              </Routes>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const viewFeishu = await screen.findByTestId(
        "channel-settings-view-chat-feishu",
      );
      expect(viewFeishu).toHaveAttribute(
        "href",
        "/t/tenant-a/rooms/room-feishu/chat",
      );
      expect(
        screen.getByTestId("channel-settings-view-chat-wechat"),
      ).toHaveAttribute("href", "/t/tenant-a/rooms/room-wechat/chat");

      // Feishu card expanded via ?open=feishu despite already having a binding
      const feishuSection = document.querySelector(
        '[data-channel-settings-provider="feishu"]',
      );
      expect(feishuSection).not.toBeNull();
      const expandButton = within(feishuSection as HTMLElement).getAllByRole(
        "button",
        { name: /Feishu/i },
      )[0]!;
      expect(expandButton).toHaveAttribute("aria-expanded", "true");
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    } finally {
      scrollIntoView.mockRestore();
    }
  });
});

describe("Simple mode RecentChats & Cmd+K Global Search channel rows", () => {
  it("renders localized channel name & brand icon in Simple mode RecentChats", async () => {
    const feishuRoom = makeRoom("room-feishu", {
      channel: "feishu",
      name: "Feishu",
    });
    render(
      <MemoryRouter>
        <RecentChats
          activity={
            {
              failedRoomIds: [],
              runningRoomIds: [],
              runningTasksByRoom: new Map(),
            } as unknown as Parameters<typeof RecentChats>[0]["activity"]
          }
          onActions={() => undefined}
          onSearch={() => undefined}
          pending={0}
          rooms={[feishuRoom]}
          tenantId="tenant-a"
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Recent/i }));
    const item = await screen.findByRole("menuitem", { name: "Feishu" });
    expect(item.querySelector("svg rect")).not.toBeNull();
  });

  it("renders brand icon and external channel subtitle in Global Search ResultRow", () => {
    const wechatRoom = makeRoom("room-wechat", {
      channel: "wechat",
      name: "WeChat",
    });

    render(
      <ResultRow
        active={false}
        context={{
          directRoomIdByPeer: new Map(),
          roomNames: new Map([["room-wechat", "WeChat"]]),
          tenantId: "tenant-a",
        }}
        enterIndex={0}
        highlighted={false}
        index={0}
        onActivate={() => undefined}
        onOpen={() => undefined}
        onRemoveRecent={() => undefined}
        query="WeChat"
        result={{ id: "room:room-wechat", kind: "room", room: wechatRoom }}
      />,
    );

    const option = screen.getByRole("option");
    expect(option).toHaveTextContent("WeChat");
    expect(option).not.toHaveTextContent("#WeChat");
    expect(option).toHaveTextContent("Another Me external channel");
    expect(option.querySelector("svg rect")).not.toBeNull();
  });
});

describe("Round 2 P1 & P2 regression coverage", () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  afterEach(async () => {
    await setLanguage("en");
  });

  it("enforces exact 4 (expanded) vs 5 (collapsed) historical channel threshold", () => {
    const disconnectedStatus: ChannelVisualStatus = {
      health: "disconnected",
      isHistoricalDisconnected: true,
      labelMessage: null,
      reason: "disconnected_history",
      showSidebarDot: false,
      tone: "neutral",
      tooltipMessage: null,
    };
    const slack = makeRoom("room-slack", { channel: "slack", name: "Slack" });
    const statusMap = new Map<KnownChannelProvider, ChannelVisualStatus>([
      ["slack", disconnectedStatus],
    ]);

    const atFour = buildAnotherMeTreeModel({
      channelRooms: [slack],
      channelStatusByProvider: statusMap,
      failedRoomIds: new Set(),
      filterMode: "all",
      runningRoomIds: new Set(),
      runningTasks: [],
      sideChats: [
        makeSideChat("sc-1"),
        makeSideChat("sc-2"),
        makeSideChat("sc-3"),
      ],
      threads: [],
    });
    expect(atFour.totalSubItems).toBe(4);
    expect(atFour.collapseHistoryByDefault).toBe(false);

    const atFive = buildAnotherMeTreeModel({
      channelRooms: [slack],
      channelStatusByProvider: statusMap,
      failedRoomIds: new Set(),
      filterMode: "all",
      runningRoomIds: new Set(),
      runningTasks: [],
      sideChats: [
        makeSideChat("sc-1"),
        makeSideChat("sc-2"),
        makeSideChat("sc-3"),
        makeSideChat("sc-4"),
      ],
      threads: [],
    });
    expect(atFive.totalSubItems).toBe(5);
    expect(atFive.collapseHistoryByDefault).toBe(true);
  });

  it("maps all iMessage states (P1-2) and treats enabled+disconnected network binding as danger (P2-4)", () => {
    const baseIMessage: DesktopIMessageStatus = {
      bridge: "running",
      enabled: true,
      fullDisk: "granted",
      handles: ["+15550109988"],
      iMessageAccount: "alex@example.com",
      iMessageSignedIn: "yes",
      messagesAutomation: "granted",
      ready: true,
      runtime: "ready",
    };

    expect(
      resolveChannelVisualStatus({
        channel: "imessage",
        desktopIMessage: undefined,
      }).health,
    ).toBe("unknown");

    expect(
      resolveChannelVisualStatus({
        channel: "imessage",
        desktopIMessage: { ...baseIMessage, enabled: false },
      }).isHistoricalDisconnected,
    ).toBe(true);

    expect(
      resolveChannelVisualStatus({
        airgapEnabled: true,
        channel: "imessage",
        desktopIMessage: baseIMessage,
      }).reason,
    ).toBe("airgap_paused");

    expect(
      resolveChannelVisualStatus({
        channel: "imessage",
        desktopIMessage: { ...baseIMessage, bridge: "no_another_me" },
      }).reason,
    ).toBe("no_another_me");

    expect(
      resolveChannelVisualStatus({
        channel: "imessage",
        desktopIMessage: { ...baseIMessage, bridge: "stopped" },
      }).reason,
    ).toBe("needs_setup");

    expect(
      resolveChannelVisualStatus({
        channel: "imessage",
        desktopIMessage: {
          ...baseIMessage,
          handles: [],
          pairing: { code: "ABC123", expiresAt: "2026-12-21T20:00:00Z" },
        },
      }).reason,
    ).toBe("waiting_pairing");

    expect(
      resolveChannelVisualStatus({
        channel: "imessage",
        desktopIMessage: baseIMessage,
      }).health,
    ).toBe("connected");

    const droppedWhileEnabled = resolveChannelVisualStatus({
      binding: {
        created_at: "2026-12-20T09:00:00Z",
        enabled: true,
        id: "b-tg",
        provider: "telegram",
        remote_user_id: "tg-1",
        runtime_status: "disconnected",
        updated_at: "2026-12-20T09:00:00Z",
      },
      channel: "telegram",
      queryLoaded: true,
    });
    expect(droppedWhileEnabled.health).toBe("danger");
    expect(droppedWhileEnabled.isHistoricalDisconnected).toBe(false);
  });

  it("skips /v0/channels when only an iMessage channel Room exists (P2-4)", async () => {
    const getSpy = vi.fn(async (_path: string) => ({ data: { items: [] } }));
    const runtime = makeRuntime({ getHandler: getSpy });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-another-me/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId="room-another-me"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[
                makeAnotherMeRoom(),
                makeRoom("room-imessage", {
                  channel: "imessage",
                  name: "iMessage",
                }),
              ]}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByTestId("sidebar-channel-row-room-imessage"),
    ).toBeVisible();
    expect(getSpy.mock.calls.some((call) => call[0] === "/v0/channels")).toBe(
      false,
    );
  });

  it("creates a Side Chat once via '+' menu and navigates with focusComposer (P2-6)", async () => {
    const postSpy = vi.fn(async () => ({
      data: {
        created_at: "2026-12-21T10:00:00Z",
        id: "sc-created-1",
        run_state: "idle",
        side_chat_kind: "standard",
        side_chat_of_room_id: "room-another-me",
        tenant_id: "tenant-a",
        title: "Side Chat",
        unread_message_count: 0,
        updated_at: "2026-12-21T10:00:00Z",
      },
    }));
    const runtime = makeRuntime({ postHandler: postSpy });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-another-me/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId="room-another-me"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[makeAnotherMeRoom(), makeRoom("room-general")]}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
            <LocationProbe />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("another-me-add-menu-trigger"));
    fireEvent.click(await screen.findByTestId("another-me-menu-new-side-chat"));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledTimes(1);
    });
    expect(postSpy).toHaveBeenCalledWith(
      "/v0/rooms/{roomId}/side-chats",
      expect.objectContaining({
        params: { path: { roomId: "room-another-me" } },
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("location-probe")).toHaveTextContent(
        "/t/tenant-a/rooms/sc-created-1/chat",
      );
    });
    expect(screen.getByTestId("location-state-probe")).toHaveTextContent(
      '"focusComposer":true',
    );
  });

  it("returns empty tree on 0 filter hits, hides No unread Rooms when channel matches, and never mutates sessionStorage when toggling under filter (P1-3)", async () => {
    const runtime = makeRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const anotherMe = makeAnotherMeRoom();
    const readWeChat = makeRoom("room-wechat", {
      channel: "wechat",
      name: "WeChat",
      unread_message_count: 0,
    });
    const readGeneral = makeRoom("room-general", { unread_message_count: 0 });

    const { rerender } = render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-another-me/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId="room-another-me"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[anotherMe, readWeChat, readGeneral]}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    // Select Unread filter with 0 unread anywhere -> tree is empty (no fallback full list)
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    const popover = await screen.findByTestId("sidebar-filter-sort-popover");
    fireEvent.click(popover.querySelector('[data-filter-mode="unread"]')!);
    await waitFor(() => {
      expect(screen.queryByTestId("another-me-subitems")).toBeNull();
    });
    expect(screen.getByText("No unread Rooms")).toBeVisible();

    // Now make WeChat unread while regular rooms remain read -> WeChat shows and No unread Rooms disappears
    const unreadWeChat = makeRoom("room-wechat", {
      channel: "wechat",
      name: "WeChat",
      unread_message_count: 2,
    });
    rerender(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-another-me/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId="room-another-me"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[anotherMe, unreadWeChat, readGeneral]}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByTestId("sidebar-channel-row-room-wechat"),
    ).toBeVisible();
    expect(screen.queryByText("No unread Rooms")).toBeNull();

    // Toggling while filtered actually collapses visually and does NOT write sessionStorage
    const toggle = screen.getByTestId("another-me-subitems-toggle");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("sidebar-channel-row-room-wechat")).toBeNull();
    expect(
      sessionStorage.getItem("linger:another-me-subitems:tenant-a"),
    ).toBeNull();
  });

  it("keeps Running filter count and visible tree in sync for waiting_for_approval tasks (P1-4)", async () => {
    const runtime = makeRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const anotherMe = makeAnotherMeRoom();
    const wechat = makeRoom("room-wechat", {
      channel: "wechat",
      name: "WeChat",
    });
    const telegram = makeRoom("room-telegram", {
      channel: "telegram",
      name: "Telegram",
    });

    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-another-me/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId="room-another-me"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[anotherMe, wechat, telegram]}
              runningRoomIds={["room-wechat"]}
              runningTasks={[
                {
                  assignee_agent_id: "actor-another-me",
                  origin_room_id: "room-telegram",
                  started_at: "2026-12-21T10:00:00Z",
                  status: "waiting_for_approval",
                  task_id: "task-tg-wait",
                  title: "Confirm Telegram action",
                  work_item_id: "wi-tg-1",
                },
              ]}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    const popover = await screen.findByTestId("sidebar-filter-sort-popover");
    expect(
      within(popover).getByTestId("filter-option-running-count"),
    ).toHaveTextContent("2");
    fireEvent.click(popover.querySelector('[data-filter-mode="running"]')!);

    await waitFor(() => {
      expect(
        screen.getByTestId("sidebar-channel-row-room-wechat"),
      ).toBeVisible();
      expect(
        screen.getByTestId("sidebar-channel-row-room-telegram"),
      ).toBeVisible();
    });
    expect(screen.queryByText("No running Rooms")).toBeNull();
  });

  it("auto-expands on mount & re-entry to the same historical channel even when sessionStorage is collapsed (P1-5)", async () => {
    sessionStorage.setItem("linger:another-me-subitems:tenant-a", "collapsed");
    const runtime = makeRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(IM_CHANNELS_QUERY_KEY, {
      available: true,
      supported_providers: [
        "wechat",
        "telegram",
        "feishu",
        "dingtalk",
        "slack",
      ],
      bindings: [
        {
          created_at: "2026-12-20T09:00:00Z",
          enabled: true,
          id: "b-wx",
          provider: "wechat",
          remote_user_id: "wx-1",
          runtime_status: "connected",
          updated_at: "2026-12-20T09:00:00Z",
        },
        {
          created_at: "2026-12-20T09:00:00Z",
          enabled: false,
          id: "b-sl",
          provider: "slack",
          remote_user_id: "sl-1",
          runtime_status: "disconnected",
          updated_at: "2026-12-20T09:00:00Z",
        },
      ],
    });
    const rooms = [
      makeAnotherMeRoom(),
      makeRoom("room-wechat", { channel: "wechat", name: "WeChat" }),
      makeRoom("room-telegram", { channel: "telegram", name: "Telegram" }),
      makeRoom("room-feishu", { channel: "feishu", name: "Feishu" }),
      makeRoom("room-dingtalk", { channel: "dingtalk", name: "DingTalk" }),
      makeRoom("room-slack", { channel: "slack", name: "Slack" }),
    ];

    const renderNav = (activeId: string) => (
      <MemoryRouter initialEntries={[`/t/tenant-a/rooms/${activeId}/chat`]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId={activeId}
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={rooms}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );

    // Mount directly on historical channel Slack -> auto-expands despite saved collapsed pref
    const { rerender } = render(renderNav("room-slack"));
    expect(
      await screen.findByTestId("sidebar-channel-row-room-slack"),
    ).toBeVisible();
    const toggle = screen.getByTestId("another-me-subitems-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    // Manual collapse works during current visit
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("sidebar-channel-row-room-slack")).toBeNull();

    // Navigate away to main chat, then re-enter the SAME historical channel -> auto-expands again!
    rerender(renderNav("room-another-me"));
    rerender(renderNav("room-slack"));
    expect(
      await screen.findByTestId("sidebar-channel-row-room-slack"),
    ).toBeVisible();
    expect(screen.getByTestId("another-me-subitems-toggle")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("shows running + unread + danger simultaneously on collapsed rollup capsule (P1-8)", async () => {
    const runtime = makeRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(IM_CHANNELS_QUERY_KEY, {
      available: true,
      supported_providers: ["wechat", "dingtalk"],
      bindings: [
        {
          created_at: "2026-12-20T09:00:00Z",
          enabled: true,
          id: "b-wx",
          provider: "wechat",
          remote_user_id: "wx-1",
          runtime_status: "connected",
          updated_at: "2026-12-20T09:00:00Z",
        },
        {
          created_at: "2026-12-20T09:00:00Z",
          enabled: true,
          id: "b-dt",
          provider: "dingtalk",
          remote_user_id: "dt-1",
          runtime_status: "auth_expired",
          updated_at: "2026-12-20T09:00:00Z",
        },
      ],
    });

    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-another-me/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId="room-another-me"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[
                makeAnotherMeRoom(),
                makeRoom("room-wechat", {
                  channel: "wechat",
                  name: "WeChat",
                  unread_message_count: 5,
                }),
                makeRoom("room-dingtalk", {
                  channel: "dingtalk",
                  name: "DingTalk",
                }),
              ]}
              runningRoomIds={["room-wechat"]}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const toggle = await screen.findByTestId("another-me-subitems-toggle");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const collapsedSignal = screen.getByTestId("another-me-collapsed-signal");
    expect(collapsedSignal).toHaveAttribute("data-signal-tone", "error");
    expect(
      screen.queryByTestId("another-me-collapsed-running-spinner"),
    ).toBeNull();
    expect(screen.queryByTestId("another-me-collapsed-unread-dot")).toBeNull();
    const label = toggle.getAttribute("aria-label") ?? "";
    expect(label).toContain("2 items");
    expect(label).toContain("5 unread");
    expect(label).toContain("running");
    expect(label).toContain("1 needs attention");
  });

  it("compacts status pill and settings trigger on 375px compact ChannelRoomHeaderBreadcrumb (P1-6)", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(IM_CHANNELS_QUERY_KEY, {
      available: true,
      supported_providers: ["mattermost"],
      bindings: [
        {
          created_at: "2026-12-20T09:00:00Z",
          enabled: true,
          id: "b-mm",
          pairing_locked: true,
          provider: "mattermost",
          runtime_status: "connected",
          updated_at: "2026-12-20T09:00:00Z",
        },
      ],
    });
    const runtime = makeRuntime();

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ChannelRoomHeaderBreadcrumb
              anotherMeRoomId="room-another-me"
              channel="mattermost"
              compact
              roomName="Mattermost"
              tenantId="tenant-a"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    // Even without anotherMeActor, compact back link renders an icon
    expect(
      screen.getByTestId("channel-header-parent-link").querySelector("svg"),
    ).not.toBeNull();
    expect(screen.getByTestId("channel-header-name")).toHaveTextContent(
      "Mattermost",
    );
    const pill = screen.getByTestId("channel-header-status-pill");
    expect(pill).toHaveAttribute(
      "aria-label",
      "Pairing paused after failed attempts",
    );
    expect(pill.className).toContain("size-5");
    const settingsLink = screen.getByTestId("channel-header-settings-link");
    expect(settingsLink.className).toContain("w-7");
    expect(settingsLink).toHaveAttribute(
      "href",
      "/t/tenant-a/settings/channels?open=mattermost",
    );
  });

  it("never calls start_pairing on ?open=imessage, scrolls once across imessageStatus updates, and shows desktop guidance on pure Web (P1-1 & P1-7)", async () => {
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    const win = window as unknown as { lingerDesktop?: unknown };
    const previous = win.lingerDesktop;
    let statusListener: ((next: DesktopIMessageStatus) => void) | undefined;
    const actSpy = vi.fn(async (_action: string) => ({}));
    const baseStatus: DesktopIMessageStatus = {
      bridge: "running",
      enabled: true,
      fullDisk: "granted",
      handles: ["me@icloud.com"],
      iMessageAccount: "mac@icloud.com",
      iMessageSignedIn: "yes",
      messagesAutomation: "granted",
      ready: true,
      runtime: "ready",
    };

    try {
      win.lingerDesktop = {
        imessage: {
          act: actSpy,
          getStatus: vi.fn(async () => ({ ...baseStatus })),
          onStatus: vi.fn((cb: (next: DesktopIMessageStatus) => void) => {
            statusListener = cb;
            return () => undefined;
          }),
          set: vi.fn(),
        },
      };
      const runtime = makeRuntime({
        getHandler: async (path) => {
          if (path === "/v0/channels") {
            return {
              data: {
                available: true,
                supported_providers: ["wechat"],
                bindings: [],
              },
            };
          }
          if (path === "/v0/tenants/{tenantId}/rooms") {
            return {
              data: {
                items: [
                  makeRoom("room-imessage", {
                    channel: "imessage",
                    name: "iMessage",
                  }),
                ],
              },
            };
          }
          return { data: { items: [] } };
        },
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      const { unmount } = render(
        <MemoryRouter
          initialEntries={["/t/tenant-a/settings/channels?open=imessage"]}
        >
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <Routes>
                <Route
                  element={<ChannelsSettingsPage />}
                  path="/t/:tenantId/settings/channels"
                />
              </Routes>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      expect(
        await screen.findByTestId("channel-settings-view-chat-imessage"),
      ).toBeVisible();
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
      expect(
        actSpy.mock.calls.some((call) => call[0] === "start_pairing"),
      ).toBe(false);

      // Push fresh imessageStatus object references (e.g. window focus refresh) -> must NOT re-scroll!
      await act(async () => {
        statusListener?.({ ...baseStatus });
        statusListener?.({ ...baseStatus });
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      unmount();

      // Pure Web (no desktop bridge): ?open=imessage shows helpful desktop guidance card
      win.lingerDesktop = undefined;
      const webQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <MemoryRouter
          initialEntries={["/t/tenant-a/settings/channels?open=imessage"]}
        >
          <QueryClientProvider client={webQueryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <Routes>
                <Route
                  element={<ChannelsSettingsPage />}
                  path="/t/:tenantId/settings/channels"
                />
              </Routes>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );
      expect(
        await screen.findByTestId("imessage-desktop-only-notice"),
      ).toBeVisible();
    } finally {
      win.lingerDesktop = previous;
      scrollIntoView.mockRestore();
    }
  });

  it("ignores accidental lifecycleActions in RoomHeaderMenu when isChannelRoom is true (P2-1)", async () => {
    render(
      <MemoryRouter>
        <RoomHeaderMenu
          isChannelRoom
          lifecycleActions={[
            {
              danger: true,
              id: "room-delete",
              label: "Delete this Room",
              onSelect: () => undefined,
            },
          ]}
          name="WeChat"
          roomId="room-wechat"
          tenantId="tenant-a"
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("room-header-more-trigger"));
    expect(await screen.findByText("Copy Room link")).toBeVisible();
    expect(screen.queryByText("Delete this Room")).toBeNull();
  });

  it("localizes Mark all as read report in Simplified Chinese (P2-2)", async () => {
    await setLanguage("zh-CN");
    const putSpy = vi.fn(async () => ({
      data: { read_through_room_seq: 9, room_id: "room-wechat" },
    }));
    const runtime = makeRuntime({ putHandler: putSpy });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-another-me/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId="room-another-me"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[
                makeAnotherMeRoom(),
                makeRoom("room-wechat", {
                  channel: "wechat",
                  latest_room_seq: 9,
                  name: "WeChat",
                  unread_message_count: 2,
                }),
              ]}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTitle("\u5168\u90e8\u6807\u4e3a\u5df2\u8bfb"));
    expect(
      await screen.findByText(
        "\u5df2\u5c06 1 \u4e2a\u5bf9\u8bdd\u6807\u4e3a\u5df2\u8bfb\u3002",
      ),
    ).toBeVisible();
  });

  it("matches Chinese channel queries in Cmd+K search against English Room names (P2-3)", async () => {
    await setLanguage("zh-CN");
    const wechatRoom = makeRoom("room-wechat", {
      channel: "wechat",
      name: "WeChat",
    });
    const feishuRoom = makeRoom("room-feishu", {
      channel: "feishu",
      name: "Feishu",
    });
    const runtime = makeRuntime({
      getHandler: async (path) => {
        if (path === "/v0/tenants/{tenantId}/rooms") {
          return { data: { items: [wechatRoom, feishuRoom] } };
        }
        return { data: { items: [] } };
      },
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function SearchProbe({ query }: { query: string }) {
      const { groups } = useSearchGroups({
        client: runtime.client,
        debouncedQuery: query,
        tab: "rooms",
        tenantId: "tenant-a",
      });
      const roomGroup = groups.find((group) => group.tab === "rooms");
      return (
        <output data-testid="search-room-ids">
          {(roomGroup?.items ?? []).map((item) => item.id).join(",")}
        </output>
      );
    }

    const { rerender } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <SearchProbe query={"\u5fae\u4fe1"} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("search-room-ids")).toHaveTextContent(
        "room-wechat",
      );
    });

    rerender(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <SearchProbe query={"\u98de\u4e66"} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("search-room-ids")).toHaveTextContent(
        "room-feishu",
      );
    });
  });
});

describe("Round 3 closure regression coverage", () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  afterEach(async () => {
    await setLanguage("en");
  });

  it("clears filterOverride when re-entering a historical channel or revealing current across unread, running, and mentions filters (P1-5)", async () => {
    const scrollTargets: HTMLElement[] = [];
    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        scrollTargets.push(this);
      });

    try {
      const filterModes: readonly ("unread" | "running" | "mentions")[] = [
        "unread",
        "running",
        "mentions",
      ];

      for (const filterName of filterModes) {
        sessionStorage.clear();
        scrollTargets.length = 0;
        const runtime = makeRuntime({
          getHandler: async (path) => {
            if (path === "/v0/channels") {
              return {
                data: {
                  available: true,
                  supported_providers: ["slack"],
                  bindings: [
                    {
                      created_at: "2026-12-20T09:00:00Z",
                      enabled: false,
                      id: "b-slack",
                      provider: "slack",
                      runtime_status: "disconnected",
                      updated_at: "2026-12-20T09:00:00Z",
                    },
                  ],
                },
              };
            }
            return { data: { items: [] } };
          },
        });
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        const rooms = [
          makeAnotherMeRoom(),
          makeRoom("room-slack", { channel: "slack", name: "Slack" }),
          makeRoom("room-general", {
            unread_mention_count: 1,
            unread_message_count: 1,
          }),
        ];

        function RoutedSidebar() {
          const location = useLocation();
          const navigate = useNavigate();
          const match = location.pathname.match(/\/rooms\/([^/]+)\/chat/);
          const activeRoomId = match?.[1] ?? "room-slack";
          return (
            <>
              <button
                data-testid="nav-to-linger"
                onClick={() =>
                  void navigate("/t/tenant-a/rooms/room-another-me/chat")
                }
                type="button"
              >
                Go Linger
              </button>
              <button
                data-testid="nav-to-slack"
                onClick={() =>
                  void navigate("/t/tenant-a/rooms/room-slack/chat")
                }
                type="button"
              >
                Go Slack
              </button>
              <RoomSecondaryNavigation
                activeRoomId={activeRoomId}
                anotherMeRoomId="room-another-me"
                onCloseMobile={() => undefined}
                onCreateRoom={() => undefined}
                rooms={rooms}
                runningRoomIds={
                  filterName === "running" ? ["room-general"] : []
                }
                tenant={{
                  created_at: "2026-12-20T09:00:00Z",
                  id: "tenant-a",
                  name: "Northstar",
                }}
              />
            </>
          );
        }

        const { unmount } = render(
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-slack/chat"]}>
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <RoutedSidebar />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </MemoryRouter>,
        );

        await waitFor(() => {
          expect(
            screen.getByTestId("sidebar-channel-row-room-slack"),
          ).toHaveAttribute("data-channel-historical", "true");
        });

        // Enter filter mode
        fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
        const popover = await screen.findByTestId(
          "sidebar-filter-sort-popover",
        );
        const filterBtn = popover.querySelector<HTMLElement>(
          `[data-filter-mode="${filterName}"]`,
        );
        expect(filterBtn).not.toBeNull();
        if (filterBtn) fireEvent.click(filterBtn);
        expect(
          screen.getByTestId("sidebar-channel-row-room-slack"),
        ).toBeVisible();

        // Manual collapse during filter stay works and must not write sessionStorage
        const toggle = screen.getByTestId("another-me-subitems-toggle");
        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute("aria-expanded", "false");
        expect(
          screen.queryByTestId("sidebar-channel-row-room-slack"),
        ).toBeNull();
        expect(
          sessionStorage.getItem("linger:another-me-subitems:tenant-a"),
        ).toBeNull();

        // Leave Slack -> Linger -> re-enter Slack: filterOverride must clear & expand
        fireEvent.click(screen.getByTestId("nav-to-linger"));
        fireEvent.click(screen.getByTestId("nav-to-slack"));
        await waitFor(() => {
          expect(
            screen.getByTestId("sidebar-channel-row-room-slack"),
          ).toHaveAttribute("data-channel-historical", "true");
        });
        expect(
          screen.getByTestId("another-me-subitems-toggle"),
        ).toHaveAttribute("aria-expanded", "true");

        // Collapse again, then dispatchRevealCurrent("messages") must expand & scroll mounted row
        fireEvent.click(screen.getByTestId("another-me-subitems-toggle"));
        expect(
          screen.queryByTestId("sidebar-channel-row-room-slack"),
        ).toBeNull();
        act(() => {
          dispatchRevealCurrent("messages");
        });
        const revealedSlack = await screen.findByTestId(
          "sidebar-channel-row-room-slack",
        );
        expect(revealedSlack).toBeVisible();
        expect(
          screen.getByTestId("another-me-subitems-toggle"),
        ).toHaveAttribute("aria-expanded", "true");
        expect(
          scrollTargets.some(
            (target) => target === revealedSlack && target.isConnected,
          ),
        ).toBe(true);
        expect(
          sessionStorage.getItem("linger:another-me-subitems:tenant-a"),
        ).toBeNull();

        unmount();
      }
    } finally {
      scrollSpy.mockRestore();
    }
  });

  it("suppresses auto start_pairing on ?open=imessage with 0 paired handles until explicit click (P1-1)", async () => {
    const win = window as unknown as { lingerDesktop?: unknown };
    const previous = win.lingerDesktop;
    const zeroHandleStatus: DesktopIMessageStatus = {
      bridge: "stopped",
      enabled: true,
      fullDisk: "granted",
      handles: [],
      iMessageAccount: "mac@icloud.com",
      iMessageSignedIn: "yes",
      messagesAutomation: "granted",
      ready: false,
      runtime: "ready",
    };
    const actSpy = vi.fn(async (_action: string) => ({ ...zeroHandleStatus }));

    try {
      win.lingerDesktop = {
        imessage: {
          act: actSpy,
          getStatus: vi.fn(async () => ({ ...zeroHandleStatus })),
          onStatus: vi.fn(() => () => undefined),
          set: vi.fn(),
        },
      };
      const runtime = makeRuntime({
        getHandler: async (path) => {
          if (path === "/v0/channels") {
            return {
              data: {
                available: true,
                supported_providers: ["wechat"],
                bindings: [],
              },
            };
          }
          return { data: { items: [] } };
        },
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <MemoryRouter
          initialEntries={["/t/tenant-a/settings/channels?open=imessage"]}
        >
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <Routes>
                <Route
                  element={<ChannelsSettingsPage />}
                  path="/t/:tenantId/settings/channels"
                />
              </Routes>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const startBtn = await screen.findByTestId(
        "imessage-start-pairing-button",
      );
      expect(startBtn).toBeVisible();
      expect(
        actSpy.mock.calls.filter((call) => call[0] === "start_pairing"),
      ).toHaveLength(0);

      // Explicit user click enters pairing and invokes start_pairing once
      fireEvent.click(startBtn);
      await waitFor(() => {
        expect(
          actSpy.mock.calls.filter((call) => call[0] === "start_pairing"),
        ).toHaveLength(1);
      });
    } finally {
      win.lingerDesktop = previous;
    }
  });

  it("excludes non-active external channels with unread_mention_count under Mentions filter to match filter counts (P1-3)", async () => {
    const runtime = makeRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const slackRoom = makeRoom("room-slack", {
      channel: "slack",
      name: "Slack",
    });
    const wechatMentionRoom = makeRoom("room-wechat", {
      channel: "wechat",
      name: "WeChat",
      unread_mention_count: 1,
      unread_message_count: 0,
    });

    const treeModel = buildAnotherMeTreeModel({
      activeRoomId: "room-slack",
      channelRooms: [slackRoom, wechatMentionRoom],
      failedRoomIds: new Set(),
      filterMode: "mentions",
      runningRoomIds: new Set(),
      runningTasks: [],
      sideChats: [],
      threads: [],
    });
    expect(treeModel.primaryItems.map((entry) => entry.id)).toEqual([
      "room-slack",
    ]);

    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-slack/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId="room-slack"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[
                makeAnotherMeRoom(),
                slackRoom,
                wechatMentionRoom,
                makeRoom("room-general"),
              ]}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    const popover = await screen.findByTestId("sidebar-filter-sort-popover");
    const mentionsBtn = popover.querySelector<HTMLElement>(
      '[data-filter-mode="mentions"]',
    );
    expect(mentionsBtn).not.toBeNull();
    // Count excludes external channels -> no count in accessible name (0 mentions)
    expect(mentionsBtn).not.toHaveAttribute("aria-label");
    expect(
      within(popover).queryByRole("menuitemradio", {
        name: /Mentions \(\d+\)/i,
      }),
    ).toBeNull();
    if (mentionsBtn) fireEvent.click(mentionsBtn);

    expect(screen.getByTestId("sidebar-channel-row-room-slack")).toBeVisible();
    expect(screen.queryByTestId("sidebar-channel-row-room-wechat")).toBeNull();
  });

  it("waits for async desktop imessageStatus without flashing Web notice and scrolls to connected DesktopIMessageCard once (P2-A)", async () => {
    const scrollTargets: HTMLElement[] = [];
    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        scrollTargets.push(this);
      });
    const win = window as unknown as { lingerDesktop?: unknown };
    const previous = win.lingerDesktop;
    let resolveStatus!: (status: DesktopIMessageStatus) => void;
    let statusListener: ((next: DesktopIMessageStatus) => void) | undefined;
    const readyStatus: DesktopIMessageStatus = {
      bridge: "running",
      enabled: true,
      fullDisk: "granted",
      handles: ["me@icloud.com"],
      iMessageAccount: "mac@icloud.com",
      iMessageSignedIn: "yes",
      messagesAutomation: "granted",
      ready: true,
      runtime: "ready",
    };

    try {
      win.lingerDesktop = {
        imessage: {
          act: vi.fn(async () => readyStatus),
          getStatus: vi.fn(
            () =>
              new Promise<DesktopIMessageStatus>((resolve) => {
                resolveStatus = resolve;
              }),
          ),
          onStatus: vi.fn((cb: (next: DesktopIMessageStatus) => void) => {
            statusListener = cb;
            return () => undefined;
          }),
          set: vi.fn(),
        },
      };
      const runtime = makeRuntime({
        getHandler: async (path) => {
          if (path === "/v0/channels") {
            return {
              data: {
                available: true,
                supported_providers: ["wechat"],
                bindings: [],
              },
            };
          }
          return { data: { items: [] } };
        },
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <MemoryRouter
          initialEntries={["/t/tenant-a/settings/channels?open=imessage"]}
        >
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <Routes>
                <Route
                  element={<ChannelsSettingsPage />}
                  path="/t/:tenantId/settings/channels"
                />
              </Routes>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      // While getStatus() is still pending, never render Web-only notice or consume scroll
      expect(screen.queryByTestId("imessage-desktop-only-notice")).toBeNull();
      expect(scrollTargets).toHaveLength(0);

      // Resolve desktop bridge status -> scrolls once onto real connected DesktopIMessageCard
      await act(async () => {
        resolveStatus(readyStatus);
      });
      await waitFor(() => expect(scrollTargets).toHaveLength(1));
      const target = scrollTargets[0];
      expect(target).toBeDefined();
      if (!target) throw new Error("Expected scroll target element");
      expect(target.isConnected).toBe(true);
      expect(target.getAttribute("data-channel-settings-provider")).toBe(
        "imessage",
      );
      expect(target.getAttribute("data-testid")).not.toBe(
        "imessage-desktop-only-notice",
      );
      expect(screen.queryByTestId("imessage-desktop-only-notice")).toBeNull();

      // Subsequent status refreshes must NOT re-scroll
      await act(async () => {
        statusListener?.({ ...readyStatus });
        statusListener?.({ ...readyStatus });
      });
      expect(scrollTargets).toHaveLength(1);
    } finally {
      win.lingerDesktop = previous;
      scrollSpy.mockRestore();
    }
  });

  it("syncs mention-only channel unread count (unread_message_count: 0, unread_mention_count: 1) between row and collapsed rollup capsule without double counting (P2-B)", async () => {
    expect(
      resolveChannelRoomUnreadCount({
        unread_mention_count: 1,
        unread_message_count: 0,
      }),
    ).toBe(1);
    expect(
      resolveChannelRoomUnreadCount({
        unread_mention_count: 1,
        unread_message_count: 2,
      }),
    ).toBe(2);

    const runtime = makeRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-another-me/chat"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomSecondaryNavigation
              activeRoomId="room-another-me"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[
                makeAnotherMeRoom(),
                makeRoom("room-wechat", {
                  channel: "wechat",
                  name: "WeChat",
                  unread_mention_count: 1,
                  unread_message_count: 0,
                }),
              ]}
              tenant={{
                created_at: "2026-12-20T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const row = await screen.findByTestId("sidebar-channel-row-room-wechat");
    expect(within(row).getByText("1")).toBeVisible();

    const toggle = screen.getByTestId("another-me-subitems-toggle");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const signal = screen.getByTestId("another-me-collapsed-signal");
    expect(signal).toHaveAttribute("data-signal-tone", "attention");
    expect(signal).toHaveTextContent("1");
    expect(toggle.getAttribute("aria-label")).toContain("1 unread");
    expect(toggle.getAttribute("title")).toContain("1 unread");
  });
});

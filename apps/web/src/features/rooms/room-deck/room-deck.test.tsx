import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { domAnimation, LazyMotion } from "motion/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  enableBotFm,
  resetBotFmForTest,
  setBotFmAudioEngineLoaderForTest,
} from "@/features/bot-fm/store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { roomMessagesQueryKey } from "../room-queries";
import { roomDeckMessages } from "./room-deck.messages";
import { RoomDeckToolbar } from "./room-deck-chrome";
import {
  clearRoomDeckPreferences,
  DEFAULT_ROOM_DECK_PREFERENCES,
  hasRoomDeckPreferences,
  readRoomDeckPreferences,
  useRoomDeckPreferences,
  writeRoomDeckPreferences,
} from "./room-deck-preferences";
import {
  cleanRoomMessagePreview,
  DAY_MS,
  resolveRoomPulse,
  resolveSurpriseReason,
  roomNatureTint,
  timeOfDayBand,
  type RoomDeckContextData,
} from "./room-deck-reasons";
import { createRoomDeckSoundController } from "./room-deck-sound";
import {
  buildPlottedOrbitalCandidates,
  OrbitalSurpriseDial,
} from "./room-deck-visuals";
import { RoomQuickPeek } from "./room-quick-peek";
import { RoomSpotlightCard } from "./room-spotlight-card";

function makeRoom(
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-11-01T00:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    id: "room-alpha",
    kind: "room",
    latest_room_seq: 12,
    name: "Alpha Space",
    read_through_room_seq: 12,
    tenant_id: "tenant-northstar",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-11-01T00:00:00Z",
    ...overrides,
  };
}

function emptyContext(
  overrides: Partial<RoomDeckContextData> = {},
): RoomDeckContextData {
  return {
    agentByActorId: new Map(),
    availabilityByActorId: new Map(),
    failedRoomsByRoomId: new Map(),
    runningRoomIds: new Set(),
    runningTasksByRoom: new Map(),
    ...overrides,
  };
}

it("labels the awake filter by computer placement", () => {
  expect(translate(roomDeckMessages.awakeFilterLocal)).toBe("Local computer");
});

describe("room-deck preferences", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: {
        clear: () => store.clear(),
        getItem: (key: string) => store.get(key) ?? null,
        key: (index: number) => [...store.keys()][index] ?? null,
        get length() {
          return store.size;
        },
        removeItem: (key: string) => store.delete(key),
        setItem: (key: string, value: string) => store.set(key, value),
      } satisfies Storage,
    });
  });

  afterEach(() => {
    clearRoomDeckPreferences();
  });

  it("reads defaults, persists valid choices, rejects corrupt JSON, and clears cleanly", () => {
    expect(hasRoomDeckPreferences()).toBe(false);
    expect(readRoomDeckPreferences("account-jenny")).toEqual(
      DEFAULT_ROOM_DECK_PREFERENCES,
    );

    writeRoomDeckPreferences("account-jenny", {
      excludeAnotherMe: false,
      excludeChannels: true,
      soundEnabled: true,
      style: "orbital-dial",
    });

    expect(hasRoomDeckPreferences()).toBe(true);
    expect(readRoomDeckPreferences("account-jenny")).toEqual({
      excludeAnotherMe: false,
      excludeChannels: true,
      soundEnabled: true,
      style: "orbital-dial",
    });

    window.localStorage.setItem(
      "room-deck-preferences.v1:account-jenny",
      "{not-json",
    );
    expect(readRoomDeckPreferences("account-jenny")).toEqual(
      DEFAULT_ROOM_DECK_PREFERENCES,
    );

    clearRoomDeckPreferences();
    expect(hasRoomDeckPreferences()).toBe(false);
  });

  it("preserves prior in-memory updates when localStorage throws QuotaExceededError (#1000)", () => {
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: {
        clear: () => undefined,
        getItem: () => null,
        key: () => null,
        length: 0,
        removeItem: () => undefined,
        setItem: () => {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        },
      } satisfies Storage,
    });

    function PreferencesHarness() {
      const { preferences, updatePreferences } =
        useRoomDeckPreferences("account-quota");
      return (
        <div>
          <span data-testid="pref-style">{preferences.style}</span>
          <span data-testid="pref-sound">
            {String(preferences.soundEnabled)}
          </span>
          <button
            onClick={() => updatePreferences({ style: "orbital-dial" })}
            type="button"
          >
            Set orbital
          </button>
          <button
            onClick={() =>
              updatePreferences((current) => ({
                ...current,
                soundEnabled: !current.soundEnabled,
              }))
            }
            type="button"
          >
            Toggle sound
          </button>
        </div>
      );
    }

    render(<PreferencesHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Set orbital" }));
    expect(screen.getByTestId("pref-style")).toHaveTextContent("orbital-dial");

    // Second update must NOT roll back style to index-deck when localStorage writes fail.
    fireEvent.click(screen.getByRole("button", { name: "Toggle sound" }));
    expect(screen.getByTestId("pref-style")).toHaveTextContent("orbital-dial");
    expect(screen.getByTestId("pref-sound")).toHaveTextContent("true");
  });
});

describe("room-deck reasons and helpers", () => {
  it("classifies pulse badges in strict urgency order", () => {
    const room = makeRoom({ unread_message_count: 3, unread_mention_count: 1 });
    expect(
      resolveRoomPulse(
        room,
        emptyContext({
          runningTasksByRoom: new Map([
            [
              room.id,
              [
                {
                  assignee_agent_id: "actor-codex",
                  origin_room_id: room.id,
                  started_at: "2026-12-13T09:00:00Z",
                  status: "waiting_for_approval",
                  task_id: "task-1",
                  title: "Approve deploy",
                  work_item_id: "wi-1",
                },
              ],
            ],
          ]),
        }),
        translate,
      ).kind,
    ).toBe("waiting_approval");

    expect(
      resolveRoomPulse(
        room,
        emptyContext({ runningRoomIds: new Set([room.id]) }),
        translate,
      ).kind,
    ).toBe("working");

    expect(resolveRoomPulse(room, emptyContext(), translate).kind).toBe(
      "unread",
    );
  });

  it("explains quiet rooms eligible for Dust Off and trims markdown previews cleanly", () => {
    const now = Date.parse("2026-12-13T10:00:00Z");
    const quietOld = makeRoom({
      latest_room_seq: 18,
      updated_at: new Date(now - 14 * DAY_MS).toISOString(),
    });
    expect(
      resolveSurpriseReason(quietOld, emptyContext(), translate, now),
    ).toBe("Quiet for 14 days · 18 messages in history");

    expect(cleanRoomMessagePreview("**Ship** the _brief_\n\nToday", 40)).toBe(
      "Ship the brief Today",
    );
    expect(roomNatureTint(quietOld)).toMatch(/^#[0-9A-F]{6}$/i);
    expect(timeOfDayBand(new Date("2026-12-13T09:00:00"))).toBe("morning");
    expect(timeOfDayBand(new Date("2026-12-13T15:00:00"))).toBe("afternoon");
    expect(timeOfDayBand(new Date("2026-12-13T20:00:00"))).toBe("evening");
    expect(timeOfDayBand(new Date("2026-12-13T01:00:00"))).toBe("lateNight");
  });
});

describe("room-deck sound controller", () => {
  afterEach(() => {
    resetBotFmForTest();
    vi.restoreAllMocks();
  });

  it("synthesizes audio only when enabled and yields when Bot FM starts", async () => {
    const startOsc = vi.fn();
    const stopOsc = vi.fn();
    const closeCtx = vi.fn(async () => undefined);
    class FakeAudioContext {
      currentTime = 1;
      state = "running";
      destination = {};
      close = closeCtx;
      resume = vi.fn(async () => undefined);
      suspend = vi.fn(async () => undefined);
      createOscillator = () => ({
        connect: vi.fn(),
        frequency: {
          exponentialRampToValueAtTime: vi.fn(),
          setValueAtTime: vi.fn(),
        },
        start: startOsc,
        stop: stopOsc,
        type: "sine",
      });
      createGain = () => ({
        connect: vi.fn(),
        gain: {
          exponentialRampToValueAtTime: vi.fn(),
          setValueAtTime: vi.fn(),
        },
      });
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);

    const onForcedMute = vi.fn();
    const controller = createRoomDeckSoundController(onForcedMute);

    // Muted by default: produces no oscillators.
    controller.playTick(0.5);
    expect(startOsc).not.toHaveBeenCalled();

    controller.setEnabled(true);
    controller.playTick(0.5);
    controller.playLand();
    controller.playMarkRead();
    controller.playStep();
    controller.playInboxZero();
    expect(startOsc).toHaveBeenCalled();

    // Starting Bot FM forcibly mutes the deck sound controller.
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine: () => ({
        getStatus: () => "playing" as const,
        playEarcon: vi.fn(async () => "playing" as const),
        playVoiceDrop: vi.fn(async () => true),
        resume: vi.fn(async () => "playing" as const),
        start: vi.fn(async () => "playing" as const),
        stop: vi.fn(),
        updateConfig: vi.fn(),
      }),
    }));
    await enableBotFm();
    expect(onForcedMute).toHaveBeenCalledOnce();

    controller.dispose();
    expect(closeCtx).toHaveBeenCalledOnce();
  });
});

describe("OrbitalSurpriseDial, RoomSpotlightCard, RoomQuickPeek & chrome (#999, #1000)", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("rotates pointer on view-box origin (0px 0px) and displays the exact selected Room & angle when >24 rooms exist (#1000)", () => {
    const candidates = Array.from({ length: 39 }, (_, index) =>
      makeRoom({
        id: `room-${index + 1}`,
        name:
          index === 0
            ? "WeChat Ops"
            : `Scale Room #${String(index + 1).padStart(3, "0")}`,
      }),
    );

    const planned = buildPlottedOrbitalCandidates(candidates, "room-30");
    expect(planned.plotted).toHaveLength(24);
    expect(planned.activeRoom?.id).toBe("room-30");
    expect(planned.plotted[planned.activePlottedIndex]?.id).toBe("room-30");
    expect(planned.activePlottedIndex).toBeGreaterThan(0);

    render(
      <LazyMotion features={domAnimation}>
        <OrbitalSurpriseDial
          activeRoomId="room-30"
          candidates={candidates}
          phase="landed"
          reducedMotion
          runningRoomIds={new Set()}
          spinCycle={1}
        />
      </LazyMotion>,
    );

    expect(screen.getByText("Dial key")).toBeVisible();
    expect(screen.getByTestId("orbital-dial-title")).toHaveTextContent(
      "Scale Room #030",
    );
    expect(screen.getByTestId("orbital-dial-title")).not.toHaveTextContent(
      "WeChat Ops",
    );

    const selectedDot = document.querySelector(
      '[data-orbital-room-id="room-30"][data-orbital-selected="true"]',
    );
    expect(selectedDot).not.toBeNull();

    const pointer = screen.getByTestId("orbital-dial-pointer");
    expect(pointer.style.transformBox).toBe("view-box");
    expect(pointer.style.transformOrigin).toMatch(/^0px 0px/);
    expect(Number(pointer.getAttribute("data-orbital-target-angle"))).toBe(
      (planned.activePlottedIndex / 24) * 360 - 90,
    );
  });

  it("handles null latest_message.author / raw_message and avoids mislabeling unknown channels as iMessage (#999, #1000)", async () => {
    const runtime = createTestTeamHubRuntime();
    const unknownChannelRoom = makeRoom({
      channel:
        "feishu_unknown_v99" as unknown as TeamHubRoomListItem["channel"],
      id: "room-feishu",
      latest_message: {
        author: null as unknown as NonNullable<
          TeamHubRoomListItem["latest_message"]
        >["author"],
        created_at: null as unknown as string,
        id: "msg-null-author",
        raw_message: "Message with null author",
        room_seq: 12,
      },
      member_preview: [
        {
          display_name: null as unknown as string,
          id: "actor-null-member",
          kind: "human",
          tenant_id: "tenant-northstar",
        },
      ],
      name: "Feishu Bridge",
    });

    const { rerender } = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <LazyMotion features={domAnimation}>
            <RoomSpotlightCard
              context={emptyContext()}
              reducedMotion
              room={unknownChannelRoom}
              style="index-deck"
              tenantId="tenant-northstar"
            />
          </LazyMotion>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("External Channel")).toBeVisible();
    expect(screen.queryByText("iMessage")).toBeNull();
    expect(screen.getByText("Unknown member")).toBeVisible();
    expect(screen.getByText("Message with null author")).toBeVisible();

    await setLanguage("zh-CN");
    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <LazyMotion features={domAnimation}>
            <RoomSpotlightCard
              context={emptyContext()}
              reducedMotion
              room={unknownChannelRoom}
              style="index-deck"
              tenantId="tenant-northstar"
            />
          </LazyMotion>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText(zhCN.roomDeck.kindChannelExternal)).toBeVisible();
    expect(screen.queryByText("iMessage")).toBeNull();
  });

  it("renders RoomQuickPeek safely when messages have null author.display_name or null author and null raw_message (#999)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: [
        {
          author: {
            display_name: null,
            id: "actor-nameless",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          created_at: "2026-12-13T10:00:00Z",
          id: "msg-peek-null-name",
          message_kind: "conversation",
          raw_message: null,
          room_id: "room-alpha",
          room_seq: 1,
          tenant_id: "tenant-northstar",
        },
      ],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LazyMotion features={domAnimation}>
            <RoomQuickPeek
              open
              reducedMotion
              roomId="room-alpha"
              simpleMode
              tenantId="tenant-northstar"
            />
          </LazyMotion>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Unknown member")).toBeVisible();
    expect(screen.getByText("—")).toBeVisible();

    // Also verify cached page with literal author: null does not crash.
    act(() => {
      queryClient.setQueryData(
        roomMessagesQueryKey("tenant-northstar", "room-alpha"),
        {
          pageParams: [undefined],
          pages: [
            {
              items: [
                {
                  author: null,
                  created_at: null,
                  id: "msg-peek-null-author",
                  message_kind: "conversation",
                  raw_message: "Body survives null author",
                  room_id: "room-alpha",
                  room_seq: 2,
                  tenant_id: "tenant-northstar",
                },
              ],
              page: { has_more: false },
            },
          ],
        },
      );
    });
    expect(await screen.findByText("Body survives null author")).toBeVisible();
  });

  it("provides >=40px mobile touch targets on RoomDeckToolbar controls (#1000)", () => {
    render(
      <MemoryRouter>
        <RoomDeckToolbar
          active="surprise"
          onChangeStyle={vi.fn()}
          onToggleSound={vi.fn()}
          soundEnabled={false}
          style="index-deck"
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    for (const link of screen.getAllByRole("link")) {
      expect(link.className).toContain("min-h-10");
    }
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio.className).toContain("min-h-10");
    }
    const soundToggle = screen.getByTestId("room-deck-sound-toggle");
    expect(soundToggle.className).toContain("min-h-10");
    expect(soundToggle.className).toContain("min-w-10");
  });
});

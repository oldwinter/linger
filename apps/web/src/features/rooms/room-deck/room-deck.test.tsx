import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  enableBotFm,
  resetBotFmForTest,
  setBotFmAudioEngineLoaderForTest,
} from "@/features/bot-fm/store";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  clearRoomDeckPreferences,
  DEFAULT_ROOM_DECK_PREFERENCES,
  hasRoomDeckPreferences,
  readRoomDeckPreferences,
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

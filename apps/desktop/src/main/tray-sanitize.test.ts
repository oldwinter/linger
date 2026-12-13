import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { translator } from "../i18n/language.js";
import {
  buildLiveTrayActivity,
  summarizeLocalModelCheckup,
  summarizeNetworkPrivacy,
  type LiveTrayActivitySnapshot,
} from "./live-tray-activity.js";
import { renderTrayIcon, type TrayArtwork } from "./tray-icon.js";
import {
  resolveTrayCounts,
  trayMenu,
  trayTitle,
  trayToolTip,
} from "./tray-menu.js";
import {
  addNonNegativeBytes,
  sanitizeFiniteTimestamp,
  sanitizeFrameIndex,
  sanitizeNonNegativeInt,
  sanitizeNonNegativeNumber,
} from "./tray-sanitize.js";

const t = translator("en");

const baseActivity = (
  overrides: Partial<LiveTrayActivitySnapshot> = {},
): LiveTrayActivitySnapshot => ({
  needsYouCount: 0,
  runningCount: 0,
  waitingWorkItemsCount: 0,
  needsYouItems: [],
  runningItems: [],
  terminals: [],
  herdrAvailable: false,
  networkPrivacy: {
    available: false,
    localOnly: false,
    pendingApprovals: 0,
    offDeviceBytes: 0,
  },
  ...overrides,
});

const resource = (name: string): Buffer =>
  readFileSync(new URL(`../../resources/tray/${name}`, import.meta.url));

const artwork = (size: number): TrayArtwork => ({
  mark: resource(`mark-${size}.png`),
  tile: resource(`tile-${size}.png`),
});

const pngPixels = (png: Buffer): Buffer => {
  const length = png.readUInt32BE(33);
  return inflateSync(png.subarray(41, 41 + length));
};

describe("tray-sanitize helpers", () => {
  it("normalizes non-finite, negative, and fractional numbers safely", () => {
    expect(sanitizeNonNegativeInt(undefined)).toBe(0);
    expect(sanitizeNonNegativeInt(Number.NaN)).toBe(0);
    expect(sanitizeNonNegativeInt(Number.POSITIVE_INFINITY)).toBe(0);
    expect(sanitizeNonNegativeInt(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(sanitizeNonNegativeInt(-5)).toBe(0);
    expect(Object.is(sanitizeNonNegativeInt(-0), 0)).toBe(true);
    expect(sanitizeNonNegativeInt(0.9)).toBe(0);
    expect(sanitizeNonNegativeInt(3.9)).toBe(3);
    expect(sanitizeNonNegativeInt(Number.MAX_VALUE)).toBe(
      Number.MAX_SAFE_INTEGER,
    );

    expect(sanitizeNonNegativeNumber(Number.NaN)).toBe(0);
    expect(sanitizeNonNegativeNumber(Number.POSITIVE_INFINITY)).toBe(0);
    expect(sanitizeNonNegativeNumber(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(sanitizeNonNegativeNumber(-12)).toBe(0);
    expect(sanitizeNonNegativeNumber(12.5)).toBe(12.5);

    expect(addNonNegativeBytes(500, Number.POSITIVE_INFINITY)).toBe(500);
    expect(addNonNegativeBytes(500, Number.NaN)).toBe(500);
    expect(addNonNegativeBytes(500, -100)).toBe(500);
    expect(addNonNegativeBytes(Number.MAX_VALUE, Number.MAX_VALUE)).toBe(
      Number.MAX_SAFE_INTEGER,
    );

    expect(sanitizeFiniteTimestamp(1_700_000_000_000, 123)).toBe(
      1_700_000_000_000,
    );
    expect(sanitizeFiniteTimestamp(Number.NaN, 123)).toBe(123);
    expect(sanitizeFiniteTimestamp(Number.POSITIVE_INFINITY, 123)).toBe(123);
    expect(sanitizeFiniteTimestamp(Number.NEGATIVE_INFINITY, 123)).toBe(123);

    expect(sanitizeFrameIndex(undefined, 3)).toBe(0);
    expect(sanitizeFrameIndex(-1, 3)).toBe(0);
    expect(sanitizeFrameIndex(0.5, 3)).toBe(0);
    expect(sanitizeFrameIndex(1.9, 3)).toBe(1);
    expect(sanitizeFrameIndex(2.9, 3)).toBe(2);
    expect(sanitizeFrameIndex(3, 3)).toBe(0);
    expect(sanitizeFrameIndex(Number.NaN, 3)).toBe(0);
    expect(sanitizeFrameIndex(Number.POSITIVE_INFINITY, 3)).toBe(0);
    expect(sanitizeFrameIndex(Number.NEGATIVE_INFINITY, 3)).toBe(0);
    expect(sanitizeFrameIndex(1, 0)).toBe(0);
  });
});

describe("Chaos QA #995 PoC 1: numeric boundary sanitization", () => {
  it("keeps valid localRunning when activity.runningCount is NaN and never leaks Infinity into trayTitle", () => {
    expect(
      resolveTrayCounts(
        { tone: "online", label: "Online", running: 3 },
        baseActivity({ runningCount: Number.NaN }),
      ),
    ).toEqual({ needsYouCount: 0, runningCount: 3 });

    expect(
      resolveTrayCounts(
        { tone: "online", label: "Online", running: Number.POSITIVE_INFINITY },
        baseActivity({
          needsYouCount: Number.POSITIVE_INFINITY,
          runningCount: Number.NEGATIVE_INFINITY,
        }),
      ),
    ).toEqual({ needsYouCount: 0, runningCount: 0 });

    expect(
      resolveTrayCounts(
        { tone: "busy", label: "Busy", running: -4 },
        baseActivity({ needsYouCount: -2, runningCount: 2.8 }),
      ),
    ).toEqual({ needsYouCount: 0, runningCount: 2 });

    expect(
      trayTitle({
        status: {
          tone: "online",
          label: "Online",
          running: Number.POSITIVE_INFINITY,
        },
      }),
    ).toBe("");

    expect(
      trayTitle({
        status: { tone: "online", label: "Online", running: 3 },
        activity: baseActivity({
          needsYouCount: Number.NaN,
          runningCount: Number.NaN,
        }),
      }),
    ).toBe("3");

    const tooltip = trayToolTip(
      {
        status: { tone: "online", label: "Online", running: 0 },
        unreadCount: Number.POSITIVE_INFINITY,
      },
      t,
    );
    expect(tooltip).not.toContain("Infinity");
    expect(tooltip).not.toContain("NaN");
  });

  it("clamps negative and non-finite inputs in buildLiveTrayActivity", () => {
    const snap = buildLiveTrayActivity({
      needsYouItems: [],
      dueTrackingItems: [],
      failedRooms: [],
      runningTasks: [],
      runningRoomIds: [],
      runningTaskRoomCoverage: new Set(),
      roomDisplayNames: new Map(),
      mergedTerminals: [],
      inboxBlockedTerminalsCount: Number.NaN,
      herdrBlockedCount: -3,
      herdrWorkingCount: -5,
      herdrAvailable: true,
      localDaemonRunning: 2,
      waitingWorkItemsCount: Number.NEGATIVE_INFINITY,
      networkPrivacy: {
        available: true,
        localOnly: false,
        pendingApprovals: Number.POSITIVE_INFINITY,
        offDeviceBytes: Number.NaN,
      },
    });

    expect(snap.runningCount).toBe(2);
    expect(snap.needsYouCount).toBe(0);
    expect(snap.waitingWorkItemsCount).toBe(0);
    expect(snap.networkPrivacy).toEqual({
      available: true,
      localOnly: false,
      pendingApprovals: 0,
      offDeviceBytes: 0,
    });
  });

  it("drops non-finite timestamps and sanitizes non-finite/negative bytes in summarizeNetworkPrivacy", () => {
    const now = 1_700_000_120_000;

    const poisoned = summarizeNetworkPrivacy(
      {
        events: [
          {
            at: Number.NaN,
            sent: Number.POSITIVE_INFINITY,
            boundary: "internet",
          } as never,
          {
            at: Number.NaN,
            sent: 500,
            received: 200,
            boundary: "internet",
          } as never,
          {
            at: Number.POSITIVE_INFINITY,
            sent: 900,
            boundary: "lan",
          } as never,
          {
            at: Number.NEGATIVE_INFINITY,
            sent: 900,
            boundary: "internet",
          } as never,
        ],
      },
      null,
      now,
    );
    expect(poisoned).toEqual({
      available: true,
      localOnly: true,
      pendingApprovals: 0,
      offDeviceBytes: 0,
    });

    const mixed = summarizeNetworkPrivacy(
      {
        events: [
          {
            at: now - 10_000,
            sent: Number.POSITIVE_INFINITY,
            received: 256,
            boundary: "internet",
          } as never,
          {
            at: now - 5_000,
            sent: -500,
            received: Number.NaN,
            boundary: "lan",
          } as never,
          {
            at: now - 120_000,
            sent: 9_999,
            received: 0,
            boundary: "internet",
          } as never,
        ],
      },
      null,
      now,
    );
    expect(mixed).toEqual({
      available: true,
      localOnly: false,
      pendingApprovals: 0,
      offDeviceBytes: 256,
    });

    const badNow = summarizeNetworkPrivacy(
      {
        events: [
          {
            at: 1_000,
            sent: 1024,
            received: 0,
            boundary: "internet",
          } as never,
        ],
      },
      null,
      Number.NaN,
    );
    expect(badNow.offDeviceBytes).toBe(0);
    expect(badNow.localOnly).toBe(true);

    const overflowed = summarizeNetworkPrivacy(
      {
        events: [
          {
            at: now - 1_000,
            sent: Number.MAX_VALUE,
            received: Number.MAX_VALUE,
            boundary: "internet",
          } as never,
        ],
      },
      null,
      now,
    );
    expect(Number.isFinite(overflowed.offDeviceBytes)).toBe(true);
    expect(overflowed.offDeviceBytes).toBeGreaterThan(0);
  });

  it("sanitizes non-finite counts across trayMenu extensions (airgap, pinned cards, checkup, deferred upgrade, elapsed)", () => {
    const items = trayMenu(
      {
        status: {
          tone: "online",
          label: "Online",
          running: Number.POSITIVE_INFINITY,
        },
        preventSleep: false,
        enrolled: true,
        platform: "linux",
        now: Number.NaN,
        airgapEnabled: true,
        airgapBlockedCount: Number.POSITIVE_INFINITY,
        pinnedCardCount: Number.POSITIVE_INFINITY,
        deferredUpgrade: {
          phase: "pending",
          mode: "natural_idle",
          targetVersion: "1.0.0",
          activeOperations: Number.NaN,
          activeModelInvokes: Number.POSITIVE_INFINITY,
          pendingComponents: ["backend"],
        },
        activity: baseActivity({
          needsYouCount: Number.NaN,
          runningCount: 1,
          runningItems: [
            {
              id: "task:1",
              kind: "task",
              title: "Build",
              startedAt: "2026-12-14T00:00:00.000Z",
              status: "running",
              roomId: "room-1",
            },
          ],
          networkPrivacy: {
            available: true,
            localOnly: false,
            pendingApprovals: Number.POSITIVE_INFINITY,
            offDeviceBytes: Number.POSITIVE_INFINITY,
          },
          localModelCheckup: {
            severity: "critical",
            actionableCount: Number.POSITIVE_INFINITY,
            regressedCount: Number.NaN,
          },
        }),
      },
      t,
    );

    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain("Infinity");
    expect(serialized).not.toContain("NaN");

    const checkup = summarizeLocalModelCheckup(
      {
        highest_severity: "critical",
        actionable_count: Number.POSITIVE_INFINITY,
        regressed_count: Number.NaN,
        computers: [
          {
            computer_id: "cmp-1",
            supported: true,
            viewer_is_owner: true,
            status: "critical",
            rollback_recommended: false,
            actionable_finding_count: Number.NaN,
            snoozed_until_ms: Number.POSITIVE_INFINITY,
          } as never,
          {
            computer_id: "cmp-2",
            supported: true,
            viewer_is_owner: true,
            status: "advisory",
            rollback_recommended: false,
            actionable_finding_count: 2.9,
            snoozed_until_ms: Number.NaN,
          } as never,
        ],
      },
      Number.NaN,
    );
    expect(checkup).toEqual({
      severity: "critical",
      actionableCount: 2,
      regressedCount: 0,
      computerId: "cmp-1",
    });
  });

  it("normalizes negative, fractional, and non-finite animation frames in renderTrayIcon", () => {
    const renderBusy = (frame?: number) =>
      renderTrayIcon({
        tone: "busy",
        ...(frame !== undefined ? { frame } : {}),
        size: 32,
        template: false,
        artwork: artwork(32),
      });

    const frame0 = renderBusy(0);
    const frame1 = renderBusy(1);
    const frame2 = renderBusy(2);

    expect(renderBusy(-1).equals(frame0)).toBe(true);
    expect(renderBusy(-7.5).equals(frame0)).toBe(true);
    expect(renderBusy(0.5).equals(frame0)).toBe(true);
    expect(renderBusy(1.7).equals(frame1)).toBe(true);
    expect(renderBusy(2.9).equals(frame2)).toBe(true);
    expect(renderBusy(Number.NaN).equals(frame0)).toBe(true);
    expect(renderBusy(Number.POSITIVE_INFINITY).equals(frame0)).toBe(true);
    expect(renderBusy(Number.NEGATIVE_INFINITY).equals(frame0)).toBe(true);

    // Confirm the busy orange dot center pixel (12.8 * 2 = 26) is still painted
    // rather than disappearing from an undefined/NaN dot radius.
    const rows = pngPixels(renderBusy(-1));
    const idx = 26 * (32 * 4 + 1) + 1 + 26 * 4;
    expect([rows[idx], rows[idx + 1], rows[idx + 2]]).toEqual([238, 110, 40]);
  });
});

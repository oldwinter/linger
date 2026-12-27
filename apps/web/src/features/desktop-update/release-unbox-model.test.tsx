import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopChangelogFeed,
  DesktopUpdateGuardReport,
  DesktopUpdateState,
  DesktopVersionInfo,
} from "@/features/auth/desktop-update";
import { setLanguage } from "@/i18n/language";

import { DesktopUpdateEntry } from "./desktop-update-entry";
import {
  MODULE_ACTIVITY_STORAGE_KEY,
  classifyHighlightModule,
  mergeReleaseHighlights,
  rankHighlightsForUser,
  recordModuleVisit,
  selectGuardReportSummary,
} from "./release-unbox-model";

const desktopWindow = window as { lingerDesktop?: Record<string, unknown> };

function makeGuardReport(
  overrides: Partial<DesktopUpdateGuardReport>,
): DesktopUpdateGuardReport {
  return {
    currentVersion: "0.10.2",
    shellVersion: "0.10.2",
    channel: "latest",
    upgradedFrom: "0.8.0",
    lastSeenChangelogVersion: "0.8.0",
    lastInstall: {
      version: "0.10.2",
      previousVersion: "0.8.0",
      installedAt: "2026-12-20T05:00:00Z",
      forced: false,
      interruptedRuns: 0,
      mode: "shell",
    },
    daemonTelemetry: {
      attached: false,
      detachedDaemonsKept: 0,
      keptActiveOperations: 0,
      pendingBinaryRotation: false,
      autoResumedTasks: 0,
    },
    rollback: {
      available: false,
      rollbackSafe: false,
      bundleVerified: false,
      reason: "no_previous_release",
    },
    history: [],
    ...overrides,
  };
}

function installDesktopMock(options: {
  readonly info: DesktopVersionInfo;
  readonly guardReport: DesktopUpdateGuardReport;
  readonly changelog: DesktopChangelogFeed;
}) {
  const state: DesktopUpdateState = { kind: "idle" };
  let currentInfo = { ...options.info };
  const markChangelogSeen = vi.fn(async (version: string) => {
    currentInfo = { ...currentInfo, lastSeenChangelogVersion: version };
    return currentInfo;
  });

  desktopWindow.lingerDesktop = {
    version: options.info.appVersion,
    platform: "darwin",
    update: {
      getState: vi.fn(async () => state),
      onState: vi.fn(() => () => {}),
      check: vi.fn(async () => {}),
      install: vi.fn(async () => {}),
      getInfo: vi.fn(async () => currentInfo),
      getGuardReport: vi.fn(async () => options.guardReport),
      getChangelog: vi.fn(async () => options.changelog),
      markChangelogSeen,
    },
  };
  return { markChangelogSeen };
}

beforeEach(async () => {
  window.localStorage.removeItem(MODULE_ACTIVITY_STORAGE_KEY);
  await setLanguage("en");
});

afterEach(async () => {
  cleanup();
  delete desktopWindow.lingerDesktop;
  window.localStorage.removeItem(MODULE_ACTIVITY_STORAGE_KEY);
  await setLanguage("en");
});

describe("release-unbox highlight classification, ranking, and patch-watermark semantics", () => {
  it("prevents legacy 0.9.0 #3 security highlight from jumping ahead of 0.10.0 highlights when models activity is highest", () => {
    // Reproduces the exact 0.8.0 -> 0.10.2 screenshot scenario on a legacy feed
    // that lacks explicit `module` tags: 0.9.0 #3 mentions a local small review
    // model in its summary while carrying `icon: "shield"`.
    const legacyFeed: DesktopChangelogFeed = {
      schema: 1,
      generatedAt: "2026-12-20T00:00:00Z",
      releases: [
        {
          version: "0.10.0",
          publishedAt: "2026-12-19",
          zh: {
            headline: "0.10.0",
            highlights: [
              {
                icon: "cpu",
                title:
                  "\u56db\u7ea7\u8fdb\u7a0b\u5f52\u56e0\u8d44\u6e90\u7ba1\u7406\u5668\u4e0e\u6e10\u8fdb\u5f0f\u5de5\u4f5c\u533a",
                summary: "CPU and memory attribution under Settings > System.",
              },
              {
                icon: "sparkles",
                title:
                  "\u539f\u751f\u4e94\u5e55\u5267\u573a\u5e74\u5ea6\u56de\u987e\u3001Discord \u6e20\u9053\u4e0e\u81ea\u52a8\u5316 P2",
                summary: "OAuth Webhook and Discord personal IM channel.",
              },
              {
                icon: "shield",
                title:
                  "\u5185\u7f6e\u641c\u7d22\u4e0e\u8bed\u97f3\u4f53\u9a8c\u5347\u7ea7\uff0c\u9065\u6d4b\u7cbe\u5ea6\u4e0e\u7eb5\u6df1\u5b89\u5168\u5168\u9762\u52a0\u56fa",
                summary:
                  "Local web search, voice resilience, and silent localmodels updates.",
              },
            ],
            fixes: [],
          },
          en: {
            headline: "0.10.0",
            highlights: [
              {
                icon: "cpu",
                title:
                  "4-tier Resource Manager and progressive workspace disclosure",
                summary: "CPU and memory attribution under Settings > System.",
              },
              {
                icon: "sparkles",
                title:
                  "Native 5-act Wrapped, Discord IM channel, and Automation P2",
                summary: "OAuth webhooks and Discord personal IM channel.",
              },
              {
                icon: "shield",
                title:
                  "Built-in local web search, voice resilience, and telemetry & security hardening",
                summary:
                  "Local web search, voice resilience, and silent localmodels updates.",
              },
            ],
            fixes: [],
          },
        },
        {
          version: "0.9.0",
          publishedAt: "2026-12-15",
          zh: {
            headline: "0.9.0",
            highlights: [
              {
                icon: "sparkles",
                title:
                  "\u5168\u5957\u4e2a\u4eba\u534f\u4f5c\u4f53\u9a8c\u4e0e\u4f01\u4e1a\u53ef\u4fe1\u534f\u4f5c\u7f51\u7edc",
                summary: "Live Panels and hands-free voice chat.",
              },
              {
                icon: "plug",
                title:
                  "\u591a\u5e73\u53f0 IM \u6e20\u9053\u3001\u65b0\u4e00\u4ee3\u96c6\u6210\u7ec8\u7aef\u4e0e\u672c\u5730\u8bed\u97f3\u5e73\u6743",
                summary: "Telegram channel, terminal upgrades, and local TTS.",
              },
              {
                icon: "shield",
                title:
                  "\u7eb5\u6df1\u5b89\u5168\u9632\u7ebf\u4e0e Plan A \u7cbe\u7b80\u53d1\u5e03\u4f53\u7cfb",
                summary:
                  "\u5f15\u5165\u672c\u5730\u5c0f\u6a21\u578b\u81ea\u52a8\u8bc4\u5ba1\u4e0e Plan A \u7cbe\u7b80\u53d1\u5e03\u5305\u3002",
              },
            ],
            fixes: [],
          },
          en: {
            headline: "0.9.0",
            highlights: [
              {
                icon: "sparkles",
                title: "Personal collaboration suite and E2EE trusted network",
                summary: "Live Panels and hands-free voice chat.",
              },
              {
                icon: "plug",
                title:
                  "Pluggable IM channels, upgraded Terminal, and local voice CLI parity",
                summary: "Telegram channel, terminal upgrades, and local TTS.",
              },
              {
                icon: "shield",
                title:
                  "Defense-in-depth security and Plan A streamlined packaging",
                summary:
                  "Adds local small-model Auto-Review and Plan A companion packs.",
              },
            ],
            fixes: [],
          },
        },
      ],
    };

    const zhMerged = mergeReleaseHighlights({
      feed: legacyFeed,
      baselineVersion: "0.8.0",
      currentVersion: "0.10.2",
      isZh: true,
    });
    const securityItemZh = zhMerged.highlights.find((item) =>
      item.title.includes("Plan A"),
    );
    expect(securityItemZh?.module).toBe("settings");

    const now = Date.now();
    const rankedZh = rankHighlightsForUser(
      zhMerged.highlights,
      { models: { count: 12, lastVisitedAt: now } },
      "/t/tenant-1/settings/models",
      now,
    );
    const orderedVersions = [
      rankedZh.topHighlight,
      ...rankedZh.foldedHighlights,
    ].map((item) => item?.version);
    expect(orderedVersions.slice(0, 3)).toEqual(["0.10.0", "0.10.0", "0.10.0"]);
    expect(rankedZh.foldedHighlights.map((item) => item.title)).not.toContain(
      securityItemZh!.title,
    );

    // Explicit `module` metadata always overrides heuristics.
    expect(
      classifyHighlightModule({
        icon: "cpu",
        module: "settings",
        title: "Local model governance",
        summary: "Managed under settings.",
      }),
    ).toBe("settings");
  });

  it("silently advances lastSeenChangelogVersion when upgrading from seen 0.10.0 to a recorded bug-fix patch 0.10.2", async () => {
    const patchOnlyFeed: DesktopChangelogFeed = {
      schema: 1,
      generatedAt: "2026-12-20T08:00:00Z",
      releases: [
        {
          version: "0.10.2",
          publishedAt: "2026-12-20",
          zh: {
            headline: "Stability patch",
            highlights: [],
            fixes: ["Fixed updater fallback on latest and daily channels."],
          },
          en: {
            headline: "Stability patch",
            highlights: [],
            fixes: ["Fixed updater fallback on latest and daily channels."],
          },
        },
        {
          version: "0.10.1",
          publishedAt: "2026-12-20",
          zh: {
            headline: "Patch fixes",
            highlights: [],
            fixes: ["Fixed comment scroll preservation."],
          },
          en: {
            headline: "Patch fixes",
            highlights: [],
            fixes: ["Fixed comment scroll preservation."],
          },
        },
        {
          version: "0.10.0",
          publishedAt: "2026-12-19",
          zh: {
            headline: "0.10.0",
            highlights: [
              {
                icon: "cpu",
                module: "settings",
                title: "Resource Manager",
                summary: "Process attribution.",
              },
            ],
            fixes: [],
          },
          en: {
            headline: "0.10.0",
            highlights: [
              {
                icon: "cpu",
                module: "settings",
                title: "Resource Manager",
                summary: "Process attribution.",
              },
            ],
            fixes: [],
          },
        },
      ],
    };

    const { markChangelogSeen } = installDesktopMock({
      info: {
        appVersion: "0.10.2",
        shellVersion: "0.10.2",
        channel: "latest",
        lastSeenChangelogVersion: "0.10.0",
      },
      guardReport: makeGuardReport({
        upgradedFrom: "0.10.0",
        lastSeenChangelogVersion: "0.10.0",
      }),
      changelog: patchOnlyFeed,
    });

    render(<DesktopUpdateEntry />);

    await waitFor(() =>
      expect(markChangelogSeen).toHaveBeenCalledExactlyOnceWith("0.10.2"),
    );
    expect(screen.queryByTestId("desktop-whats-new-card")).toBeNull();
    expect(screen.queryByTestId("desktop-whats-new-orb")).toBeNull();
  });

  it("merges feature releases and pure-fix patch releases cleanly across 0.8.0 -> 0.10.2 with explicit module ranking", async () => {
    window.history.replaceState({}, "", "/t/tenant-42/settings/models");
    recordModuleVisit("/t/tenant-42/settings/models", Date.now());
    recordModuleVisit("/t/tenant-42/settings/models", Date.now());

    const feed: DesktopChangelogFeed = {
      schema: 1,
      generatedAt: "2026-12-20T08:00:00Z",
      releases: [
        {
          version: "0.10.2",
          publishedAt: "2026-12-20",
          zh: {
            headline: "Updater fallback fixes",
            highlights: [],
            fixes: ["Fixed shell update fallback."],
          },
          en: {
            headline: "Updater fallback fixes",
            highlights: [],
            fixes: ["Fixed shell update fallback."],
          },
        },
        {
          version: "0.10.1",
          publishedAt: "2026-12-20",
          zh: {
            headline: "0.10.1",
            highlights: [
              {
                icon: "message",
                module: "rooms",
                title: "Direct chat branching",
                summary: "Compare alternatives before drafting.",
              },
              {
                icon: "cpu",
                module: "models",
                title: "Configurable local model concurrency",
                summary: "Tune concurrent local model slots.",
              },
            ],
            fixes: [],
          },
          en: {
            headline: "0.10.1",
            highlights: [
              {
                icon: "message",
                module: "rooms",
                title: "Direct chat branching",
                summary: "Compare alternatives before drafting.",
              },
              {
                icon: "cpu",
                module: "models",
                title: "Configurable local model concurrency",
                summary: "Tune concurrent local model slots.",
              },
            ],
            fixes: [],
          },
        },
        {
          version: "0.10.0",
          publishedAt: "2026-12-19",
          zh: {
            headline: "0.10.0",
            highlights: [
              {
                icon: "cpu",
                module: "settings",
                actionPath: "settings/system",
                title: "4-tier Resource Manager",
                summary: "CPU and memory attribution.",
              },
            ],
            fixes: [],
          },
          en: {
            headline: "0.10.0",
            highlights: [
              {
                icon: "cpu",
                module: "settings",
                actionPath: "settings/system",
                title: "4-tier Resource Manager",
                summary: "CPU and memory attribution.",
              },
            ],
            fixes: [],
          },
        },
        {
          version: "0.9.0",
          publishedAt: "2026-12-15",
          zh: {
            headline: "0.9.0",
            highlights: [
              {
                icon: "shield",
                module: "settings",
                title: "Defense-in-depth security and Plan A packaging",
                summary: "Adds local small-model Auto-Review.",
              },
            ],
            fixes: [],
          },
          en: {
            headline: "0.9.0",
            highlights: [
              {
                icon: "shield",
                module: "settings",
                title: "Defense-in-depth security and Plan A packaging",
                summary: "Adds local small-model Auto-Review.",
              },
            ],
            fixes: [],
          },
        },
      ],
    };

    installDesktopMock({
      info: {
        appVersion: "0.10.2",
        shellVersion: "0.10.2",
        channel: "latest",
        lastSeenChangelogVersion: "0.8.0",
      },
      guardReport: makeGuardReport({
        upgradedFrom: "0.8.0",
        lastSeenChangelogVersion: "0.8.0",
      }),
      changelog: feed,
    });

    render(<DesktopUpdateEntry />);

    const card = await screen.findByTestId("desktop-whats-new-card");
    expect(within(card).getByText("0.8.0 \u2192 0.10.2")).toBeVisible();
    expect(
      within(card).getByTestId("desktop-whats-new-top-highlight"),
    ).toHaveTextContent("Configurable local model concurrency");
    expect(
      within(card).getByTestId("desktop-whats-new-for-you"),
    ).toHaveTextContent("For you");

    const foldedButtons = within(
      within(card).getByTestId("desktop-whats-new-folded-list"),
    ).getAllByTestId("desktop-whats-new-folded-btn");
    expect(foldedButtons.map((btn) => btn.textContent?.trim())).toEqual([
      "Direct chat branching",
      "4-tier Resource Manager",
      "Defense-in-depth security and Plan A packaging",
    ]);
  });

  it("rejects unparseable, bare numeric, and calendar-rollover lastInstall timestamps in selectGuardReportSummary while accepting valid ISO dates", () => {
    for (const invalidTimestamp of [
      "not-a-valid-date",
      "0",
      "2026-02-31T08:00:00Z",
      "2026-02-29T08:00:00Z",
      "2026-13-01T08:00:00Z",
      "2026-12-20",
    ]) {
      expect(
        selectGuardReportSummary(
          makeGuardReport({
            lastInstall: {
              version: "0.10.2",
              previousVersion: "0.8.0",
              installedAt: invalidTimestamp,
              forced: false,
              interruptedRuns: 0,
            },
          }),
        ),
      ).toEqual({ kind: "none" });
    }

    for (const validTimestamp of [
      "2026-12-20T08:00:00Z",
      "2024-02-29T08:00:00.123Z",
      "2026-12-20T23:30:00-05:00",
    ]) {
      expect(
        selectGuardReportSummary(
          makeGuardReport({
            lastInstall: {
              version: "0.10.2",
              previousVersion: "0.8.0",
              installedAt: validTimestamp,
              forced: false,
              interruptedRuns: 0,
            },
          }),
        ),
      ).toEqual({ kind: "clean_upgrade" });
    }
  });
});

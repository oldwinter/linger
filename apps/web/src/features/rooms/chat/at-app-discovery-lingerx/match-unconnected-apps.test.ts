import { describe, expect, it } from "vitest";

import type {
  TeamHubExternalApp,
  TeamHubExternalConnection,
} from "@/features/teamhub/teamhub-types";

import {
  connectExternalAppPath,
  filterUnconnectedApps,
  isEstablishedExternalConnection,
  matchesKnownAppKeyword,
  matchUnconnectedApps,
} from "./match-unconnected-apps";

function makeApp(
  key: TeamHubExternalApp["key"],
  displayName: string,
  description = "External app",
): TeamHubExternalApp {
  return {
    allows_multiple_connections: false,
    availability: "available",
    capabilities: ["connect", "agent_tools"],
    description,
    display_name: displayName,
    key,
  };
}

function makeConnection(
  provider: TeamHubExternalConnection["provider"],
  status: TeamHubExternalConnection["status"],
): TeamHubExternalConnection {
  return {
    auto_reminders: false,
    created_at: "2026-12-01T00:00:00Z",
    id: `conn-${provider}-${status}`,
    provider,
    revision: 1,
    status,
    updated_at: "2026-12-01T00:00:00Z",
  };
}

describe("match-unconnected-apps", () => {
  const catalog: TeamHubExternalApp[] = [
    makeApp("slack", "Slack", "Workspaces and channels"),
    makeApp("github", "GitHub", "Repositories, issues, and PRs"),
    makeApp("notion", "Notion", "Pages and databases"),
    makeApp("linear", "Linear", "Issues and projects"),
    makeApp("google_calendar", "Google Calendar", "Calendars and events"),
    makeApp("feishu_mail", "Feishu Mail", "AnotherMe only mail"),
  ];

  it("filters out established connections and AnotherMe-only apps while ordering canonically", () => {
    const unconnected = filterUnconnectedApps(catalog, [
      makeConnection("slack", "active"),
      makeConnection("notion", "expired"),
      makeConnection("linear", "failed"),
      makeConnection("google_calendar", "revoke_pending"),
    ]);

    expect(unconnected.map((app) => app.key)).toEqual([
      "github",
      "notion",
      "linear",
    ]);
    expect(
      isEstablishedExternalConnection(makeConnection("slack", "active")),
    ).toBe(true);
    expect(
      isEstablishedExternalConnection(makeConnection("notion", "expired")),
    ).toBe(false);
  });

  it("matches English prefixes, slugs, compact identifiers, and Chinese keywords in O(n)", () => {
    const unconnected = filterUnconnectedApps(catalog, []);

    expect(
      matchUnconnectedApps(unconnected, "git").map((app) => app.key),
    ).toEqual(["github"]);
    expect(
      matchUnconnectedApps(unconnected, "not").map((app) => app.key),
    ).toEqual(["notion"]);
    expect(
      matchUnconnectedApps(unconnected, "lin").map((app) => app.key),
    ).toEqual(["linear"]);
    expect(
      matchUnconnectedApps(unconnected, "googlecal").map((app) => app.key),
    ).toEqual(["google_calendar"]);

    // Chinese keywords: code/repo -> GitHub, notes/wiki -> Notion, task -> Linear, calendar -> Google Calendar.
    expect(
      matchUnconnectedApps(unconnected, "\u4ee3\u7801").map((app) => app.key),
    ).toEqual(["github"]);
    expect(
      matchUnconnectedApps(unconnected, "\u7b14\u8bb0").map((app) => app.key),
    ).toEqual(["notion"]);
    expect(
      matchUnconnectedApps(unconnected, "\u5de5\u5355").map((app) => app.key),
    ).toEqual(["linear"]);
    expect(
      matchUnconnectedApps(unconnected, "\u65e5\u5386").map((app) => app.key),
    ).toEqual(["google_calendar"]);
  });

  it("ranks prefix hits before substring hits and handles empty/unknown queries cleanly", () => {
    const unconnected = filterUnconnectedApps(
      [
        makeApp("canva", "Canva", "Git-inspired design templates"),
        makeApp("github", "GitHub", "Repositories"),
      ],
      [],
    );

    expect(
      matchUnconnectedApps(unconnected, "git").map((app) => app.key),
    ).toEqual(["github", "canva"]);
    expect(matchUnconnectedApps(unconnected, "   ")).toHaveLength(2);
    expect(matchUnconnectedApps(unconnected, "zzzz-no-match")).toEqual([]);
  });

  it("builds encoded Connectors deep links and recognizes known app keywords offline", () => {
    expect(connectExternalAppPath("tenant/1", "github")).toBe(
      "/t/tenant%2F1/apps?app=github",
    );
    expect(matchesKnownAppKeyword("git")).toBe(true);
    expect(matchesKnownAppKeyword("\u7b14\u8bb0")).toBe(true);
    expect(matchesKnownAppKeyword("zzzz-unknown")).toBe(false);
  });
});

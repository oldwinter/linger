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
  summaryMessageForApp,
} from "./match-unconnected-apps";

function makeApp(
  key: TeamHubExternalApp["key"],
  displayName: string,
  description = "External app",
  availability: TeamHubExternalApp["availability"] = "available",
): TeamHubExternalApp {
  return {
    allows_multiple_connections: false,
    availability,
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

  it("excludes unavailable apps when providerConfigured is true and excludes non-catalog apps", () => {
    const appsWithUnavailableAndNonCatalog: TeamHubExternalApp[] = [
      ...catalog,
      makeApp(
        "google_meet",
        "Google Meet",
        "Video call records",
        "unavailable",
      ),
      makeApp("facebook", "Facebook", "Connect supported Facebook content"),
      makeApp("googledrive", "Google Drive", "Drive files"),
    ];

    const configuredResult = filterUnconnectedApps(
      appsWithUnavailableAndNonCatalog,
      [],
      { providerConfigured: true },
    );
    expect(configuredResult.map((app) => app.key)).not.toContain("google_meet");
    expect(configuredResult.map((app) => app.key)).not.toContain("facebook");
    expect(configuredResult.map((app) => app.key)).not.toContain("googledrive");
    expect(configuredResult.map((app) => app.key)).not.toContain("feishu_mail");
    expect(configuredResult.map((app) => app.key)).toContain("github");

    // When provider is not yet configured, public catalog apps remain discoverable
    // so users can jump to Connectors to set up the provider key, while non-catalog
    // apps stay excluded.
    const unconfiguredResult = filterUnconnectedApps(
      appsWithUnavailableAndNonCatalog,
      [],
      { providerConfigured: false },
    );
    expect(unconfiguredResult.map((app) => app.key)).toContain("google_meet");
    expect(unconfiguredResult.map((app) => app.key)).not.toContain("facebook");
  });

  it("defends against prototype-key lookups like toString, constructor, and __proto__", () => {
    for (const protoKey of [
      "toString",
      "constructor",
      "__proto__",
      "valueOf",
    ]) {
      expect(summaryMessageForApp(protoKey)).toBeUndefined();
    }

    const protoApps = [
      {
        description: "Safe custom app",
        displayName: "Safe",
        key: "toString" as TeamHubExternalApp["key"],
      },
      {
        description: "Constructor app",
        displayName: "Builder",
        key: "constructor" as TeamHubExternalApp["key"],
      },
      {
        description: "Proto app",
        displayName: "Proto",
        key: "__proto__" as TeamHubExternalApp["key"],
      },
    ];
    expect(() => matchUnconnectedApps(protoApps, "function")).not.toThrow();
    expect(matchUnconnectedApps(protoApps, "function")).toEqual([]);
    expect(
      matchUnconnectedApps(protoApps, "builder").map((a) => a.key),
    ).toEqual(["constructor"]);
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

import { describe, expect, it } from "vitest";

import type { DesktopChangelogFeed } from "@/features/auth/desktop-update";

import {
  loadBundledChangelogFeed,
  normalizeChangelogFeed,
  resolveAboutChangelog,
} from "./about-changelog-model";

const SAMPLE_FEED: DesktopChangelogFeed = {
  schema: 1,
  generatedAt: "2026-12-21T00:00:00Z",
  releases: [
    {
      version: "0.10.3",
      publishedAt: "2026-12-20",
      zh: {
        headline: "ZH 0.10.3 headline",
        highlights: [],
        fixes: ["ZH 0.10.3 fix 1"],
      },
      en: {
        headline: "EN 0.10.3 headline",
        highlights: [],
        fixes: ["EN 0.10.3 fix 1"],
      },
    },
    {
      version: "0.11.0",
      publishedAt: "2026-12-21",
      zh: {
        headline: "ZH 0.11.0 headline",
        summary: "ZH 0.11.0 summary",
        highlights: [
          {
            title: "ZH highlight",
            summary: "ZH highlight summary",
          },
        ],
        fixes: ["ZH 0.11.0 fix 1"],
      },
      en: {
        headline: "EN 0.11.0 headline",
        summary: "EN 0.11.0 summary",
        highlights: [
          {
            title: "EN highlight",
            summary: "EN highlight summary",
          },
        ],
        fixes: ["EN 0.11.0 fix 1"],
      },
    },
    {
      version: "0.10.4",
      publishedAt: "2026-12-20",
      zh: {
        headline: "ZH 0.10.4 maintenance release",
        highlights: [],
        fixes: ["ZH sandbox fix A", "ZH sandbox fix B"],
      },
      en: {
        headline: "EN 0.10.4 maintenance release",
        highlights: [],
        fixes: ["EN sandbox fix A", "EN sandbox fix B"],
      },
    },
  ],
};

describe("about-changelog-model", () => {
  it("sorts releases descending by SemVer and expands the matched current version by default", () => {
    const resolved = resolveAboutChangelog({
      feed: SAMPLE_FEED,
      currentVersion: "v0.10.4",
      isZh: false,
    });

    expect(resolved.releases.map((r) => r.version)).toEqual([
      "0.11.0",
      "0.10.4",
      "0.10.3",
    ]);
    expect(resolved.currentVersion).toBe("0.10.4");
    expect(resolved.matchedCurrentVersion).toBe("0.10.4");
    expect(resolved.fallbackVersion).toBeUndefined();
    expect(resolved.latestVersion).toBe("0.11.0");
    expect(resolved.defaultExpandedVersion).toBe("0.10.4");
    expect(resolved.releases[1]?.fixes).toEqual([
      "EN sandbox fix A",
      "EN sandbox fix B",
    ]);
  });

  it("falls back gracefully to the latest release at or below an unlisted patch version", () => {
    const feedWithout011: DesktopChangelogFeed = {
      ...SAMPLE_FEED,
      releases: SAMPLE_FEED.releases.filter((r) => r.version !== "0.11.0"),
    };
    const resolved = resolveAboutChangelog({
      feed: feedWithout011,
      currentVersion: "0.10.5",
      isZh: true,
    });

    expect(resolved.currentVersion).toBe("0.10.5");
    expect(resolved.matchedCurrentVersion).toBeUndefined();
    expect(resolved.fallbackVersion).toBe("0.10.4");
    expect(resolved.defaultExpandedVersion).toBe("0.10.4");
    expect(resolved.releases[0]?.headline).toBe(
      "ZH 0.10.4 maintenance release",
    );
  });

  it("falls back to the newest available release when currentVersion is older than all entries", () => {
    const resolved = resolveAboutChangelog({
      feed: SAMPLE_FEED,
      currentVersion: "0.1.0",
      isZh: false,
    });

    expect(resolved.matchedCurrentVersion).toBeUndefined();
    expect(resolved.fallbackVersion).toBe("0.11.0");
    expect(resolved.defaultExpandedVersion).toBe("0.11.0");
  });

  it("expands the latest release in Web mode when no currentVersion is supplied", () => {
    const resolved = resolveAboutChangelog({
      feed: SAMPLE_FEED,
      isZh: false,
    });

    expect(resolved.currentVersion).toBeUndefined();
    expect(resolved.matchedCurrentVersion).toBeUndefined();
    expect(resolved.fallbackVersion).toBeUndefined();
    expect(resolved.defaultExpandedVersion).toBe("0.11.0");
  });

  it("sanitizes unsafe markup and URI schemes and falls back across locales", () => {
    const dirtyFeed: DesktopChangelogFeed = {
      schema: 1,
      generatedAt: "2026-12-21T00:00:00Z",
      releases: [
        {
          version: "0.10.4",
          publishedAt: "2026-12-20",
          zh: { headline: "", highlights: [], fixes: [] },
          en: {
            headline: "<b>Safe</b> release javascript:alert(1)",
            highlights: [
              {
                title: "<script>bad()</script>Clean title",
                summary: "See data:text/html,foo for details",
              },
            ],
            fixes: ["Fixed <i>edge</i> case"],
          },
        },
      ],
    };

    const resolved = resolveAboutChangelog({
      feed: dirtyFeed,
      currentVersion: "0.10.4",
      isZh: true,
    });

    expect(resolved.releases).toHaveLength(1);
    expect(resolved.releases[0]?.headline).not.toContain("<b>");
    expect(resolved.releases[0]?.headline).not.toContain("javascript:");
    expect(resolved.releases[0]?.headline).toContain("Safe release");
    expect(resolved.releases[0]?.highlights[0]).toEqual({
      title: "bad()Clean title",
      summary: "See for details",
    });
    expect(resolved.releases[0]?.fixes).toEqual(["Fixed edge case"]);
  });

  it("rejects malformed feeds cleanly and loads the repository bundled releases.json", async () => {
    expect(normalizeChangelogFeed(null)).toBeNull();
    expect(normalizeChangelogFeed({ releases: [] })).toBeNull();

    const bundled = await loadBundledChangelogFeed();
    expect(bundled).not.toBeNull();
    expect(bundled!.releases.length).toBeGreaterThan(0);
    expect(bundled!.releases.some((r) => r.version === "0.10.4")).toBe(true);
  });
});

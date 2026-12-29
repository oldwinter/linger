import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildChangelogFeed,
  compareSemver,
  type ChangelogSourceFile,
} from "../../../../scripts/ci/changelog.mjs";
import { loadBundledChangelog } from "../../scripts/build-steps.mjs";
import type {
  DesktopChangelogEntry,
  DesktopChangelogFeed,
} from "../shared/api.js";
import { ChangelogClient, parseChangelogFeed } from "./changelog.js";
import { changelogFeedUrls, DEFAULT_FEED_URL } from "./update-manifest.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_FEED: DesktopChangelogFeed = {
  schema: 1,
  generatedAt: "2026-12-01T10:00:00Z",
  releases: [
    {
      version: "0.1.17",
      publishedAt: "2026-12-01",
      zh: {
        headline: "Web UI & Service Refresh",
        highlights: [
          {
            icon: "sparkles",
            title: "Faster startup",
            summary: "Reduced cold start latency.",
          },
        ],
        fixes: ["Fixed reconnect flicker"],
      },
      en: {
        headline: "Web UI & Service Refresh",
        highlights: [
          {
            icon: "sparkles",
            title: "Faster startup",
            summary: "Reduced cold start latency.",
          },
        ],
        fixes: ["Fixed reconnect flicker"],
      },
    },
  ],
};

describe("ChangelogClient", () => {
  it("resolves GitHub Releases and CDN changelog candidate URLs in priority order", () => {
    const ghStable = changelogFeedUrls(DEFAULT_FEED_URL, "stable");
    expect(ghStable.map((u) => u.toString())).toEqual([
      `${DEFAULT_FEED_URL}/latest/download/changelog.json`,
    ]);

    const gh = changelogFeedUrls(DEFAULT_FEED_URL, "beta");
    expect(gh.map((u) => u.toString())).toEqual([
      `${DEFAULT_FEED_URL}/download/channel-beta/changelog.json`,
      `${DEFAULT_FEED_URL}/latest/download/changelog.json`,
    ]);

    const cdn = changelogFeedUrls("https://cdn.example.com/linger", "stable");
    expect(cdn.map((u) => u.toString())).toEqual([
      "https://cdn.example.com/linger/channels/stable/changelog.json",
      "https://cdn.example.com/linger/changelog.json",
    ]);
  });

  it("parses the real repository docs/changelog/releases.json via buildChangelogFeed and loadBundledChangelog", async () => {
    const desktopDir = path.resolve(import.meta.dirname, "../..");
    const sourcePath = path.resolve(
      desktopDir,
      "../../docs/changelog/releases.json",
    );
    const raw = JSON.parse(
      await readFile(sourcePath, "utf8"),
    ) as ChangelogSourceFile;
    const built = buildChangelogFeed(raw);
    expect(built.releases.length).toBeGreaterThan(0);
    const parsed = parseChangelogFeed(built);
    expect(parsed).not.toBeNull();
    const versions = raw.releases
      .map((entry) => entry.version)
      .sort((a, b) => compareSemver(b, a));
    const windowSize = 20;
    expect(parsed?.releases.map((entry) => entry.version)).toEqual(
      versions.slice(0, windowSize),
    );

    // Check each 20-release bundle so older entries stay covered when a new
    // release pushes them out of the latest feed.
    const history = new Map<string, DesktopChangelogEntry>();
    for (let i = 0; i < versions.length; i += windowSize) {
      const bundled = parseChangelogFeed(
        loadBundledChangelog(desktopDir, versions[i]!),
      );
      expect(bundled?.releases.map((entry) => entry.version)).toEqual(
        versions.slice(i, i + windowSize),
      );
      if (i === 0) expect(bundled?.releases).toEqual(parsed?.releases);
      for (const entry of bundled!.releases) history.set(entry.version, entry);
    }

    // Ensure recent shipped releases remain present in releases.json
    // so About > Changelog and What's New are never blank (#1572).
    for (const requiredVersion of [
      "0.10.1",
      "0.10.0",
      "0.9.0",
      "0.8.0",
      "0.7.1",
      "0.7.0",
      "0.6.0",
    ]) {
      const entry = history.get(requiredVersion);
      expect(
        entry,
        `missing ${requiredVersion} in releases.json`,
      ).toBeDefined();
      expect(entry!.zh.highlights.length).toBeGreaterThan(0);
      expect(entry!.en.highlights.length).toBeGreaterThan(0);
    }

    // 0.10.2 is a pure bug-fix patch entry (highlights: [] with fixes) and
    // explicit module / actionPath metadata survives build -> bundle -> parse.
    const entry0102 = history.get("0.10.2");
    expect(entry0102).toBeDefined();
    expect(entry0102!.zh.highlights).toEqual([]);
    expect(entry0102!.zh.fixes.length).toBeGreaterThan(0);
    expect(entry0102!.en.highlights).toEqual([]);
    expect(entry0102!.en.fixes.length).toBeGreaterThan(0);

    const entry0100 = history.get("0.10.0");
    expect(entry0100?.zh.highlights[0]?.module).toBe("settings");
    expect(entry0100?.zh.highlights[0]?.actionPath).toBe("settings/system");
    const entry090 = history.get("0.9.0");
    expect(entry090?.zh.highlights[2]?.module).toBe("settings");
    expect(entry090?.en.highlights[2]?.module).toBe("settings");

    const bundled080 = parseChangelogFeed(
      loadBundledChangelog(desktopDir, "0.8.0"),
    );
    expect(bundled080?.releases.some((r) => r.version === "0.8.0")).toBe(true);
  });

  it("rejects feeds with unknown icons or non-https highlight image URLs", () => {
    expect(parseChangelogFeed(SAMPLE_FEED)).toEqual(SAMPLE_FEED);
    const badIcon = structuredClone(SAMPLE_FEED);
    (badIcon.releases[0]!.en.highlights[0] as { icon: string }).icon =
      "invalid-icon";
    expect(parseChangelogFeed(badIcon)).toBeNull();

    const badImage = structuredClone(SAMPLE_FEED);
    (badImage.releases[0]!.en.highlights[0] as { image?: string }).image =
      "javascript:alert(1)";
    expect(parseChangelogFeed(badImage)).toBeNull();

    const credImage = structuredClone(SAMPLE_FEED);
    (credImage.releases[0]!.en.highlights[0] as { image?: string }).image =
      "https://user:pass@cdn.example.com/img.png";
    expect(parseChangelogFeed(credImage)).toBeNull();

    const unsafeActionPath = structuredClone(SAMPLE_FEED);
    (
      unsafeActionPath.releases[0]!.en.highlights[0] as { actionPath?: string }
    ).actionPath = "../etc/passwd";
    expect(parseChangelogFeed(unsafeActionPath)).toBeNull();

    const invalidModule = structuredClone(SAMPLE_FEED);
    (
      invalidModule.releases[0]!.en.highlights[0] as { module?: string }
    ).module = "unknown-module";
    expect(parseChangelogFeed(invalidModule)).toBeNull();

    const bugfixOnlyFeed: DesktopChangelogFeed = {
      ...SAMPLE_FEED,
      releases: [
        {
          ...SAMPLE_FEED.releases[0]!,
          zh: {
            headline: "Stability fixes",
            highlights: [],
            fixes: ["Fixed crash"],
          },
          en: {
            headline: "Stability fixes",
            highlights: [],
            fixes: ["Fixed crash"],
          },
        },
      ],
    };
    expect(parseChangelogFeed(bugfixOnlyFeed)).toEqual(bugfixOnlyFeed);
  });

  it("fetches from primary channel URL, falls back to latest, and caches to disk", async () => {
    const dir = await makeTempDir("linger-changelog-");
    const cacheFile = path.join(dir, "changelog-cache.json");
    const calls: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      calls.push(url);
      if (url.includes("channel-beta")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(JSON.stringify(SAMPLE_FEED), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = new ChangelogClient({
      cacheFile,
      fetch: mockFetch,
    });
    const feed = await client.getChangelog({
      feedUrl: DEFAULT_FEED_URL,
      channel: "beta",
    });
    expect(feed).toEqual(SAMPLE_FEED);
    expect(calls).toEqual([
      `${DEFAULT_FEED_URL}/download/channel-beta/changelog.json`,
      `${DEFAULT_FEED_URL}/latest/download/changelog.json`,
    ]);

    const cached = JSON.parse(
      await readFile(cacheFile, "utf8"),
    ) as DesktopChangelogFeed;
    expect(cached.releases[0]?.version).toBe("0.1.17");
  });

  it("falls back to whichever offline source (disk cache vs bundled) has the newer release", async () => {
    const dir = await makeTempDir("linger-changelog-offline-");
    const cacheFile = path.join(dir, "changelog-cache.json");
    const failingFetch = vi.fn(async () => {
      throw new Error("network offline");
    }) as unknown as typeof fetch;

    const bundledClient = new ChangelogClient({
      cacheFile,
      bundled: SAMPLE_FEED,
      fetch: failingFetch,
    });
    expect(
      await bundledClient.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "stable",
      }),
    ).toEqual(SAMPLE_FEED);

    // When disk cache is newer than bundled snapshot, prefers disk cache.
    const newerCachedFeed: DesktopChangelogFeed = {
      ...SAMPLE_FEED,
      releases: [{ ...SAMPLE_FEED.releases[0]!, version: "0.1.18" }],
    };
    await writeFile(cacheFile, JSON.stringify(newerCachedFeed), "utf8");
    expect(
      await bundledClient.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "stable",
      }),
    ).toEqual(newerCachedFeed);

    // After upgrading Desktop, a newer bundled snapshot wins over a stale disk cache.
    const staleCachedFeed: DesktopChangelogFeed = {
      ...SAMPLE_FEED,
      releases: [{ ...SAMPLE_FEED.releases[0]!, version: "0.1.16" }],
    };
    await writeFile(cacheFile, JSON.stringify(staleCachedFeed), "utf8");
    expect(
      await bundledClient.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "stable",
      }),
    ).toEqual(SAMPLE_FEED);
  });

  it("rejects oversized remote responses and post-redirect HTTP downgrades", async () => {
    const dir = await makeTempDir("linger-changelog-guards-");
    const cacheFile = path.join(dir, "changelog-cache.json");

    // 1. Oversized payload exceeding maxBytes is rejected and falls back cleanly.
    const hugeFetch = vi.fn(async () => {
      return new Response(JSON.stringify(SAMPLE_FEED), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const cappedClient = new ChangelogClient({
      cacheFile,
      bundled: SAMPLE_FEED,
      fetch: hugeFetch,
      maxBytes: 64,
      allowLoopback: () => false,
    });
    expect(
      await cappedClient.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "stable",
      }),
    ).toEqual(SAMPLE_FEED);

    // 2. Redirect to plain HTTP is rejected even if body is valid JSON.
    const downgradedFetch = vi.fn(async () => {
      const res = new Response(JSON.stringify(SAMPLE_FEED), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      Object.defineProperty(res, "url", {
        value: "http://evil.example.com/changelog.json",
      });
      return res;
    }) as unknown as typeof fetch;
    const strictClient = new ChangelogClient({
      cacheFile,
      fetch: downgradedFetch,
      allowLoopback: () => false,
    });
    expect(
      await strictClient.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "stable",
      }),
    ).toBeNull();
  });

  it("does not let a stale remote channel feed override a newer bundled snapshot", async () => {
    const dir = await makeTempDir("linger-changelog-stale-remote-");
    const cacheFile = path.join(dir, "changelog-cache.json");
    const staleChannelFeed: DesktopChangelogFeed = {
      ...SAMPLE_FEED,
      releases: [{ ...SAMPLE_FEED.releases[0]!, version: "0.1.16" }],
    };
    const latestDesktopFeed: DesktopChangelogFeed = {
      ...SAMPLE_FEED,
      releases: [{ ...SAMPLE_FEED.releases[0]!, version: "0.1.18" }],
    };

    // 1. Primary prerelease channel returns older 0.1.16 while bundled is 0.1.17 -> falls
    //    through to latest/download/changelog.json and caches the newer 0.1.18.
    const calls: string[] = [];
    const fallbackFetch = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      calls.push(url);
      const body = url.includes("channel-beta")
        ? staleChannelFeed
        : latestDesktopFeed;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const clientWithFallback = new ChangelogClient({
      cacheFile,
      bundled: SAMPLE_FEED,
      fetch: fallbackFetch,
    });
    expect(
      await clientWithFallback.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "beta",
      }),
    ).toEqual(latestDesktopFeed);
    expect(calls).toHaveLength(2);
    expect(
      (JSON.parse(await readFile(cacheFile, "utf8")) as DesktopChangelogFeed)
        .releases[0]?.version,
    ).toBe("0.1.18");

    // 2. If fallback also fails (404), keeps newer bundled snapshot without
    //    overwriting disk cache with the stale 0.1.16 channel feed.
    const cacheFile2 = path.join(dir, "changelog-cache-2.json");
    const staleOnlyFetch = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("channel-beta")) {
        return new Response(JSON.stringify(staleChannelFeed), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const clientBundledWins = new ChangelogClient({
      cacheFile: cacheFile2,
      bundled: SAMPLE_FEED,
      fetch: staleOnlyFetch,
    });
    expect(
      await clientBundledWins.getChangelog({
        feedUrl: DEFAULT_FEED_URL,
        channel: "beta",
      }),
    ).toEqual(SAMPLE_FEED);
    await expect(readFile(cacheFile2, "utf8")).rejects.toThrow();
  });

  it("validates redirects hop-by-hop under redirect: manual and blocks SSRF/downgrade targets before issuing a second fetch", async () => {
    const dir = await makeTempDir("linger-changelog-redirects-");
    const feedUrl = "https://cdn.example.com/linger";
    const blockedTargets = [
      "http://127.0.0.1:8080/changelog.json",
      "http://169.254.169.254/latest/meta-data/",
      "http://cdn.example.com/downgrade.json",
      "https://user:pass@cdn.example.com/changelog.json",
    ];

    for (const target of blockedTargets) {
      const requested: string[] = [];
      const mockFetch = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          expect(init?.redirect).toBe("manual");
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          requested.push(url);
          return new Response(null, {
            status: 302,
            headers: { location: target },
          });
        },
      ) as unknown as typeof fetch;

      const client = new ChangelogClient({
        cacheFile: path.join(dir, `cache-${requested.length}.json`),
        fetch: mockFetch,
      });
      const result = await client.getChangelog({ feedUrl, channel: "stable" });
      expect(result).toBeNull();
      // Only the initial channel candidate URLs were requested; NEVER the redirected SSRF/downgrade target.
      expect(requested.every((u) => !u.includes("127.0.0.1"))).toBe(true);
      expect(requested.every((u) => !u.includes("169.254.169.254"))).toBe(true);
      expect(requested.every((u) => !u.includes("downgrade.json"))).toBe(true);
      expect(requested.every((u) => !u.includes("user:pass"))).toBe(true);
    }

    // Valid bounded HTTPS redirect succeeds cleanly.
    const validRequested: string[] = [];
    const validFetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        expect(init?.redirect).toBe("manual");
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        validRequested.push(url);
        if (url.endsWith("/channels/stable/changelog.json")) {
          return new Response(null, {
            status: 302,
            headers: {
              location: "https://objects.cdn.example.com/v0.4.0/changelog.json",
            },
          });
        }
        return new Response(JSON.stringify(SAMPLE_FEED), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    ) as unknown as typeof fetch;

    const okClient = new ChangelogClient({
      cacheFile: path.join(dir, "cache-valid.json"),
      fetch: validFetch,
    });
    expect(await okClient.getChangelog({ feedUrl, channel: "stable" })).toEqual(
      SAMPLE_FEED,
    );
    expect(validRequested).toEqual([
      "https://cdn.example.com/linger/channels/stable/changelog.json",
      "https://objects.cdn.example.com/v0.4.0/changelog.json",
    ]);
  });
});

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CHANGELOG_ICONS,
  CHANGELOG_MODULES,
  DEFAULT_CHANGELOG_SOURCE,
  buildChangelogFeed,
  compareSemver,
  renderLingerXReleaseNotes,
  renderPacksReleaseNotes,
  renderReleaseNotes,
  validateChangelogData,
  type ChangelogSourceFile,
} from "./changelog.mjs";

const tempDirs: string[] = [];
const scriptPath = path.join(process.cwd(), "scripts/ci/changelog.mjs");

function makeTempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "linger-changelog-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const sampleData: ChangelogSourceFile = {
  schema: 1,
  releases: [
    {
      version: "0.2.2",
      publishedAt: "2026-12-05",
      zh: {
        headline: "v0.2.2 headline",
        highlights: [
          {
            icon: "sparkles",
            title: "Highlight A",
            summary: "Summary A",
          },
        ],
        fixes: ["Fix A"],
      },
      en: {
        headline: "Faster page refresh",
        highlights: [
          {
            icon: "sparkles",
            title: "Instant web refresh",
            summary: "Web updates apply without restarting local services.",
          },
        ],
        fixes: ["Fixed copy button feedback"],
      },
    },
    {
      version: "0.2.1",
      publishedAt: "2026-12-03",
      zh: {
        headline: "v0.2.1 headline",
        highlights: [
          {
            icon: "zap",
            title: "Highlight B",
            summary: "Summary B",
            image: "https://cdn.example.com/linger/0.2.1.png",
          },
        ],
        fixes: [],
      },
      en: {
        headline: "Incremental service updates",
        highlights: [
          {
            icon: "zap",
            title: "Modular backend updates",
            summary: "Only changed service modules are downloaded.",
            image: "https://cdn.example.com/linger/0.2.1.png",
          },
        ],
        fixes: [],
      },
    },
  ],
};

describe("scripts/ci/changelog.mjs", () => {
  it("validates the repository docs/changelog/releases.json", () => {
    const raw = JSON.parse(readFileSync(DEFAULT_CHANGELOG_SOURCE, "utf8"));
    const result = validateChangelogData(raw);
    expect(result).toEqual({ valid: true, errors: [] });
  });

  it("rejects unknown icons, duplicate versions, non-https images, and missing required versions", () => {
    expect(CHANGELOG_ICONS).toContain("sparkles");
    const broken = structuredClone(sampleData) as unknown as {
      schema: number;
      releases: Array<Record<string, unknown>>;
    };
    broken.releases[0]!.version = "0.2.1";
    broken.releases[0]!.publishedAt = "2026-02-30";
    (
      broken.releases[0]!.en as { highlights: Array<Record<string, unknown>> }
    ).highlights[0]!.icon = "unknown-icon";
    (
      broken.releases[0]!.en as { highlights: Array<Record<string, unknown>> }
    ).highlights[0]!.image = "http://insecure.example.com/x.png";

    const result = validateChangelogData(broken, { requireVersion: "0.9.0" });
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toContain("duplicate version");
    expect(result.errors.join("\n")).toContain("YYYY-MM-DD");
    expect(result.errors.join("\n")).toContain("icon must be one of");
    expect(result.errors.join("\n")).toContain("https://");
    expect(result.errors.join("\n")).toContain("missing changelog entry");
  });

  it("supports prerelease base-version matching when allowBaseVersion is enabled", () => {
    expect(
      validateChangelogData(sampleData, {
        requireVersion: "0.2.2-beta.1",
        allowBaseVersion: false,
      }).valid,
    ).toBe(false);
    expect(
      validateChangelogData(sampleData, {
        requireVersion: "0.2.2-beta.1",
        allowBaseVersion: true,
      }).valid,
    ).toBe(true);
  });

  it("orders SemVer cleanly and filters future entries during feed build", () => {
    expect(compareSemver("0.2.2", "0.2.1")).toBeGreaterThan(0);
    expect(compareSemver("0.2.2", "0.2.2-rc.1")).toBeGreaterThan(0);
    expect(compareSemver("0.2.2-rc.2", "0.2.2-rc.1")).toBeGreaterThan(0);

    const feed = buildChangelogFeed(sampleData, {
      version: "0.2.1",
      maxEntries: 10,
      generatedAt: "2026-12-03T00:00:00.000Z",
    });
    expect(feed.schema).toBe(1);
    expect(feed.releases.map((r) => r.version)).toEqual(["0.2.1"]);
  });

  it("renders markdown release notes and runs CLI subcommands cleanly", () => {
    const dir = makeTempDir();
    const src = path.join(dir, "releases.json");
    const outFeed = path.join(dir, "changelog.json");
    const outNotes = path.join(dir, "notes.md");
    writeFileSync(src, JSON.stringify(sampleData, null, 2));

    const validateRun = spawnSync(
      process.execPath,
      [scriptPath, "validate", "--file", src, "--require-version", "0.2.2"],
      { encoding: "utf8" },
    );
    expect(validateRun.status).toBe(0);

    const buildRun = spawnSync(
      process.execPath,
      [
        scriptPath,
        "build",
        "--file",
        src,
        "--version",
        "0.2.2",
        "--out",
        outFeed,
      ],
      { encoding: "utf8" },
    );
    expect(buildRun.status).toBe(0);
    const built = JSON.parse(readFileSync(outFeed, "utf8")) as {
      releases: Array<{ version: string }>;
    };
    expect(built.releases.map((r) => r.version)).toEqual(["0.2.2", "0.2.1"]);

    const notesRun = spawnSync(
      process.execPath,
      [
        scriptPath,
        "render-notes",
        "--file",
        src,
        "--version",
        "0.2.2",
        "--out",
        outNotes,
      ],
      { encoding: "utf8" },
    );
    expect(notesRun.status).toBe(0);
    const notes = readFileSync(outNotes, "utf8");
    expect(notes).toContain("Faster page refresh");
    expect(notes).toContain("Instant web refresh");
    expect(notes).toContain("Fixed copy button feedback");
    expect(notes).toContain("https://testflight.apple.com/join/vgz851MA");
    expect(notes).toContain(
      "https://github.com/simplexai-labs/linger/releases/download/mobile-latest/Linger-android-latest.apk",
    );
    expect(notes).toContain("SHA256SUMS.txt");

    const preNotes = renderReleaseNotes(sampleData, {
      version: "0.2.2-beta.1",
      prerelease: true,
    });
    expect(preNotes).toContain("Prerelease");
    expect(preNotes).toContain("Faster page refresh");
  });

  it("renders LingerX Plan A hybrid release notes and companion packs notes with split download URLs", () => {
    const dir = makeTempDir();
    const src = path.join(dir, "releases.json");
    const prList = path.join(dir, "prs.txt");
    const outNotes = path.join(dir, "RELEASE_NOTES.md");
    const outPacks = path.join(dir, "PACKS_NOTES.md");
    writeFileSync(src, JSON.stringify(sampleData, null, 2));
    writeFileSync(
      prList,
      "- feat(web): instant refresh (#1501)\n- fix(desktop): copy feedback (#1502)\n",
    );

    const cliNotes = spawnSync(
      process.execPath,
      [
        scriptPath,
        "render-notes",
        "--file",
        src,
        "--version",
        "0.2.2",
        "--format",
        "lingerx",
        "--repo",
        "oldwinter/linger",
        "--tag",
        "v0.2.2",
        "--packs-tag",
        "packs-v0.2.2",
        "--previous-tag",
        "v0.2.1",
        "--sha",
        "a98bf48746973357ea84b351d56b9c36eef55431",
        "--pr-list-file",
        prList,
        "--out",
        outNotes,
      ],
      { encoding: "utf8" },
    );
    expect(cliNotes.status).toBe(0);
    const notes = readFileSync(outNotes, "utf8");

    // Core 4-platform download links point exclusively to main v0.2.2 release.
    expect(notes).toContain(
      "https://github.com/oldwinter/linger/releases/download/v0.2.2/LingerX-0.2.2-macos-arm64.dmg",
    );
    expect(notes).toContain(
      "https://github.com/oldwinter/linger/releases/download/v0.2.2/LingerX-0.2.2-windows-x64-setup.exe",
    );
    expect(notes).toContain(
      "https://github.com/oldwinter/linger/releases/download/v0.2.2/LingerX-0.2.2-windows-x64-portable.zip",
    );
    expect(notes).toContain(
      "https://github.com/oldwinter/linger/releases/download/v0.2.2/LingerX-0.2.2-linux-x64.tar.gz",
    );
    expect(notes).toContain(
      "https://github.com/oldwinter/linger/releases/download/v0.2.2/LingerX-0.2.2-android-arm64.apk",
    );
    expect(notes).toContain(
      "https://github.com/oldwinter/linger/releases/download/v0.2.2/SHA256SUMS.txt",
    );

    // Web installers & offline-full links live inside <details> and point to packs-v0.2.2.
    expect(notes).toContain(
      "https://github.com/oldwinter/linger/releases/download/packs-v0.2.2/LingerX-Installer-0.2.2-macos-arm64.dmg",
    );
    expect(notes).toContain(
      "https://github.com/oldwinter/linger/releases/download/packs-v0.2.2/LingerX-0.2.2-macos-arm64-offline-full.dmg",
    );
    expect(notes).toContain(
      "https://github.com/oldwinter/linger/releases/download/packs-v0.2.2/LingerX-0.2.2-android-arm64-offline-full.apk",
    );
    expect(notes).toContain(
      "https://github.com/oldwinter/linger/releases/download/packs-v0.2.2/SHA256SUMS.txt",
    );

    // English notes and PR list are collapsed inside <details>, never uncollapsed at top.
    expect(notes).toContain("<summary>English Release Notes</summary>");
    expect(notes).toContain("Faster page refresh");
    expect(notes).toContain("Full PR List (2)</summary>");
    expect(notes).toContain("feat(web): instant refresh (#1501)");
    expect(notes).toContain(
      "**Full Changelog**: https://github.com/oldwinter/linger/compare/v0.2.1...v0.2.2",
    );
    expect(notes).toContain("`a98bf487`");
    expect(notes).not.toContain("simplexai-labs/linger");

    // Fallback rendering when version has no entry in releases.json yields clean single-release layout by default.
    const fallback = renderLingerXReleaseNotes(sampleData, {
      version: "0.9.0",
      prerelease: false,
      fallbackSha: "deadbeef12345678",
    });
    expect(fallback).toContain("## \u2728 LingerX 0.9.0");
    expect(fallback).toContain(
      "/download/v0.9.0/LingerX-0.9.0-macos-arm64.dmg",
    );
    expect(fallback).not.toContain("/download/packs-v0.9.0/");
    expect(fallback).not.toContain("LingerX-Installer-");
    expect(fallback).not.toContain("-offline-full");
    expect(fallback).toContain("<summary>English Release Notes</summary>");

    // Opt-in packsTag still renders legacy companion packs links when requested.
    const fallbackWithPacks = renderLingerXReleaseNotes(sampleData, {
      version: "0.9.0",
      packsTag: "packs-v0.9.0",
      prerelease: false,
      fallbackSha: "deadbeef12345678",
    });
    expect(fallbackWithPacks).toContain(
      "/download/packs-v0.9.0/LingerX-Installer-0.9.0-macos-arm64.dmg",
    );

    // Companion packs prerelease notes CLI.
    const cliPacks = spawnSync(
      process.execPath,
      [
        scriptPath,
        "render-packs-notes",
        "--version",
        "0.9.0",
        "--repo",
        "oldwinter/linger",
        "--tag",
        "v0.9.0",
        "--packs-tag",
        "packs-v0.9.0",
        "--sha",
        "a98bf48746973357ea84b351d56b9c36eef55431",
        "--out",
        outPacks,
      ],
      { encoding: "utf8" },
    );
    expect(cliPacks.status).toBe(0);
    const packsNotes = readFileSync(outPacks, "utf8");
    expect(packsNotes).toContain(
      "https://github.com/oldwinter/linger/releases/tag/v0.9.0",
    );
    expect(packsNotes).toContain(
      "https://github.com/oldwinter/linger/releases/download/packs-v0.9.0/SHA256SUMS.txt",
    );
    expect(packsNotes).toContain("not marked as `Latest`");
    expect(renderPacksReleaseNotes({ version: "0.9.0" })).toContain(
      "LingerX-0.9.0-android-arm64-voice-pack.apk",
    );
  });

  it("supports pure bug-fix patch entries with empty highlights and preserves highlight module metadata", () => {
    expect(CHANGELOG_MODULES).toContain("settings");
    expect(CHANGELOG_MODULES).toContain("models");

    const patchData: ChangelogSourceFile = {
      schema: 1,
      releases: [
        {
          version: "0.10.2",
          publishedAt: "2026-12-20",
          zh: {
            headline: "Updater fallback and stability fixes",
            highlights: [],
            fixes: ["Fixed shell update fallback on latest and daily channels"],
          },
          en: {
            headline: "Updater fallback and stability fixes",
            highlights: [],
            fixes: ["Fixed shell update fallback on latest and daily channels"],
          },
        },
        {
          version: "0.10.0",
          publishedAt: "2026-12-19",
          zh: {
            headline: "Resource Manager release",
            highlights: [
              {
                icon: "cpu",
                module: "settings",
                actionPath: "settings/system",
                title: "Resource Manager",
                summary: "CPU and memory attribution under Settings > System.",
              },
            ],
            fixes: [],
          },
          en: {
            headline: "Resource Manager release",
            highlights: [
              {
                icon: "cpu",
                module: "settings",
                actionPath: "settings/system",
                title: "Resource Manager",
                summary: "CPU and memory attribution under Settings > System.",
              },
            ],
            fixes: [],
          },
        },
      ],
    };

    expect(
      validateChangelogData(patchData, { requireVersion: "0.10.2" }),
    ).toEqual({ valid: true, errors: [] });

    // Empty highlights with no fixes must still fail validation.
    const emptyPatch = structuredClone(patchData);
    emptyPatch.releases[0]!.en.fixes = [];
    const emptyCheck = validateChangelogData(emptyPatch);
    expect(emptyCheck.valid).toBe(false);
    expect(emptyCheck.errors.join("\n")).toContain(
      "at least 1 highlight or 1 fix",
    );

    // Invalid module or unsafe actionPath must fail validation.
    const badMetadata = structuredClone(patchData) as unknown as {
      schema: number;
      releases: Array<{
        en: {
          highlights: Array<{ module?: string; actionPath?: string }>;
        };
      }>;
    };
    badMetadata.releases[1]!.en.highlights[0]!.module = "invalid-module";
    badMetadata.releases[1]!.en.highlights[0]!.actionPath = "../secret";
    const metaCheck = validateChangelogData(badMetadata);
    expect(metaCheck.valid).toBe(false);
    expect(metaCheck.errors.join("\n")).toContain("module must be one of");
    expect(metaCheck.errors.join("\n")).toContain("safe in-app relative path");

    // buildChangelogFeed preserves module and actionPath and keeps empty highlights arrays.
    const built = buildChangelogFeed(patchData, { version: "0.10.2" });
    expect(built.releases[0]!.version).toBe("0.10.2");
    expect(built.releases[0]!.zh.highlights).toEqual([]);
    expect(built.releases[1]!.zh.highlights[0]).toMatchObject({
      module: "settings",
      actionPath: "settings/system",
    });

    // Single-release notes omit empty Highlights headings for pure-fix releases.
    const lingerxNotes = renderLingerXReleaseNotes(patchData, {
      version: "0.10.2",
      tag: "v0.10.2",
    });
    expect(lingerxNotes).toContain("## \u{1f6e0}\ufe0f Updater fallback");
    expect(lingerxNotes).not.toContain("### \u672c\u7248\u4eae\u70b9");
    expect(lingerxNotes).not.toContain("### Highlights");
    expect(lingerxNotes).toContain("### \u4fee\u590d\u4e0e\u4f18\u5316");
    expect(lingerxNotes).toContain("### Fixes");
    expect(lingerxNotes).toContain("### \u6700\u8fd1\u7248\u672c");
    expect(lingerxNotes).toContain("[`v0.10.0`]");
    expect(lingerxNotes).toContain("### \u4e0b\u8f7d\u5b89\u88c5");
    expect(lingerxNotes).not.toContain("packs-v0.10.2");
    expect(lingerxNotes).not.toContain("Full PR List");

    const upstreamNotes = renderReleaseNotes(patchData, {
      version: "0.10.2",
      format: "upstream",
    });
    expect(upstreamNotes).not.toContain("### Highlights");
    expect(upstreamNotes).toContain("### Fixes");

    // Repository releases.json contains 0.10.2 and 0.10.1 with explicit module tags.
    const repoRaw = JSON.parse(
      readFileSync(DEFAULT_CHANGELOG_SOURCE, "utf8"),
    ) as ChangelogSourceFile;
    expect(
      validateChangelogData(repoRaw, { requireVersion: "0.10.2" }),
    ).toEqual({ valid: true, errors: [] });
    expect(
      validateChangelogData(repoRaw, { requireVersion: "0.10.1" }),
    ).toEqual({ valid: true, errors: [] });
    const entry090 = repoRaw.releases.find((r) => r.version === "0.9.0");
    expect(entry090?.zh.highlights[2]?.module).toBe("settings");
    expect(entry090?.en.highlights[2]?.module).toBe("settings");
  });

  it("renders Orca + upstream Linger hybrid notes without duplicate intro paragraphs, groups domain-prefixed fixes, and includes recent releases", () => {
    const hybridData: ChangelogSourceFile = {
      schema: 1,
      releases: [
        {
          version: "0.11.0",
          publishedAt: "2026-12-21",
          zh: {
            headline: "Feature release without summary",
            highlights: [
              {
                icon: "sparkles",
                title: "First feature",
                summary: "Unique highlight copy that must appear once.",
              },
            ],
            fixes: [
              "\u684c\u9762\u7aef\uff1aFix one",
              "\u684c\u9762\u7aef\uff1aFix two",
              "\u79fb\u52a8\u7aef\uff1aSingle mobile fix",
              "Plain ungrouped fix",
            ],
          },
          en: {
            headline: "Feature release without summary",
            highlights: [
              {
                icon: "sparkles",
                title: "First feature",
                summary: "Unique EN highlight copy.",
              },
            ],
            fixes: [
              "Desktop: Fix one",
              "Desktop: Fix two",
              "Mobile: Single mobile fix",
              "Plain ungrouped EN fix",
            ],
          },
        },
        {
          version: "0.10.4",
          publishedAt: "2026-12-20",
          zh: {
            headline: "Prev 1 headline",
            highlights: [],
            fixes: ["Fix 1"],
          },
          en: {
            headline: "Prev 1 EN headline",
            highlights: [],
            fixes: ["Fix 1"],
          },
        },
        {
          version: "0.10.3",
          publishedAt: "2026-12-19",
          zh: {
            headline: "Prev 2 headline",
            highlights: [],
            fixes: ["Fix 2"],
          },
          en: {
            headline: "Prev 2 EN headline",
            highlights: [],
            fixes: ["Fix 2"],
          },
        },
        {
          version: "0.10.2",
          publishedAt: "2026-12-18",
          zh: {
            headline: "Older 3 headline",
            highlights: [],
            fixes: ["Fix 3"],
          },
          en: {
            headline: "Older 3 EN headline",
            highlights: [],
            fixes: ["Fix 3"],
          },
        },
      ],
    };

    const notes = renderLingerXReleaseNotes(hybridData, {
      version: "0.11.0",
      tag: "v0.11.0",
      previousTag: "v0.10.4",
      fallbackSha: "1234567890abcdef",
    });

    // Highlight summary must not be duplicated into an intro paragraph.
    expect(
      notes.split("Unique highlight copy that must appear once.").length - 1,
    ).toBe(1);

    // Multi-item domain group nests sub-bullets; single-item group stays inline.
    expect(notes).toContain(
      "- **\u684c\u9762\u7aef**\n  - Fix one\n  - Fix two",
    );
    expect(notes).toContain("- **\u79fb\u52a8\u7aef**\uff1aSingle mobile fix");
    expect(notes).toContain("- Plain ungrouped fix");
    expect(notes).toContain("- **Desktop**\n  - Fix one\n  - Fix two");
    expect(notes).toContain("- **Mobile**: Single mobile fix");
    expect(notes).toContain("- Plain ungrouped EN fix");

    // Recent releases section lists at most 2 previous stable versions.
    expect(notes).toContain("[`v0.10.4`]");
    expect(notes).toContain("[`v0.10.3`]");
    expect(notes).not.toContain("[`v0.10.2`]");

    // Changes appear before downloads; no packs/installer/PR-list noise.
    expect(notes.indexOf("### \u672c\u7248\u4eae\u70b9")).toBeLessThan(
      notes.indexOf("### \u4e0b\u8f7d\u5b89\u88c5"),
    );
    expect(notes).not.toContain("packs-v0.11.0");
    expect(notes).not.toContain("LingerX-Installer-");
    expect(notes).not.toContain("Full PR List");
  });
});

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  compareShardPaths,
  isZhCnShardFilename,
} from "../apps/web/src/i18n/zh-cn-shards.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_ZH_SHARDS_DIR = "apps/web/src/i18n/locales/lingerx";

type NestedCatalog = Record<
  string,
  Record<string, string | Record<string, string>>
>;
type FlatCatalog = Record<string, string>;

function readJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(path.join(ROOT, relativePath), "utf8")) as T;
}

function flattenNested(catalog: NestedCatalog): [string, string][] {
  const entries: [string, string][] = [];
  for (const [namespace, messages] of Object.entries(catalog)) {
    for (const [name, value] of Object.entries(messages)) {
      if (typeof value === "string") {
        entries.push([`${namespace}.${name}`, value]);
      } else {
        for (const [form, text] of Object.entries(value)) {
          entries.push([`${namespace}.${name}[${form}]`, text]);
        }
      }
    }
  }
  return entries;
}

function readWebZhShardsDir(dirPath: string): {
  files: string[];
  entries: [string, string][];
} {
  if (!existsSync(dirPath)) {
    return { files: [], entries: [] };
  }
  const files = readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isZhCnShardFilename(entry.name))
    .map((entry) => entry.name)
    .sort(compareShardPaths);
  const entries: [string, string][] = [];
  for (const file of files) {
    const catalog = JSON.parse(
      readFileSync(path.join(dirPath, file), "utf8"),
    ) as NestedCatalog;
    for (const [id, text] of flattenNested(catalog)) {
      entries.push([`${file}:${id}`, text]);
    }
  }
  return { files, entries };
}

function collectWebZhShardViolations(dirPath: string): string[] {
  const { entries } = readWebZhShardsDir(dirPath);
  return collectViolations(
    entries,
    [...UNIVERSAL_ZH_DISALLOWED, ...WEB_DESKTOP_ZH_DOMAIN_DISALLOWED],
    (id) => {
      const key = id.includes(":") ? id.slice(id.indexOf(":") + 1) : id;
      return key.startsWith("pocketNotes.");
    },
  );
}

function flattenMobile(catalog: FlatCatalog): [string, string][] {
  return Object.entries(catalog).filter(([key]) => key !== "@@locale");
}

function unescapeAndroidXmlString(raw: string): string {
  return raw
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&")
    .replaceAll("\\'", "'")
    .replaceAll('\\"', '"');
}

function parseAndroidStringsXml(
  xml: string,
  fileLabel: string,
): {
  entries: [string, string][];
  byKey: Record<string, string>;
} {
  const entries: [string, string][] = [];
  const byKey: Record<string, string> = {};
  const stripped = xml.replace(/<!--[\s\S]*?-->/gu, "");
  const tagPattern =
    /<string\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/string>/gu;
  for (const match of stripped.matchAll(tagPattern)) {
    const key = match[1];
    const text = unescapeAndroidXmlString(match[2]);
    entries.push([`${fileLabel}:${key}`, text]);
    byKey[key] = text;
  }
  return { entries, byKey };
}

function readAndroidStringsDir(relativeDir: string): {
  files: string[];
  entries: [string, string][];
  byKey: Record<string, string>;
} {
  const dir = path.join(ROOT, relativeDir);
  const files = readdirSync(dir)
    .filter((name) => name.startsWith("strings") && name.endsWith(".xml"))
    .sort();
  const entries: [string, string][] = [];
  const byKey: Record<string, string> = {};
  for (const file of files) {
    const xml = readFileSync(path.join(dir, file), "utf8");
    const parsed = parseAndroidStringsXml(xml, file);
    entries.push(...parsed.entries);
    Object.assign(byKey, parsed.byKey);
  }
  return { files, entries, byKey };
}

type GlossaryRule = readonly [
  rule: string,
  pattern: RegExp,
  options?: { readonly ignoreTechnicalTokens?: boolean },
];

const TECHNICAL_PATH_PATTERN =
  /(?:https?:\/\/(?:[A-Za-z0-9._~:/?#@$&*+=%-]|\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\})+|(?<![A-Za-z0-9])\/(?:[a-z0-9_.:~-]+|\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\})(?:\/(?:[A-Za-z0-9_.:~-]+|\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\}))+|(?<=^|[\s"'`([\u3001\u3002\uff08\uff0c\uff1a\uff1b])\/[a-z0-9_.:~-]+(?![A-Za-z0-9_.:~/-]))/gu;
const TEMPLATE_PLACEHOLDER_PATTERN =
  /\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\}/gu;
const LEGACY_ROUTINE_WORD_PATTERN = /\bRoutines?\b/iu;
const LEGACY_ZH_LI_CHENG_PATTERN =
  /(?:(?<![\u793a\u7528\u8303\u5b9e\u6848])\u4f8b\u7a0b|\u4f8b\u7a0b(?![\u5e8f\u5f0f]))/u;

const ANDROID_EN_ROUTINE_ADJECTIVE_KEYS = new Set([
  // Ordinary English adjective ("routine answers"), not the Automation feature.
  "strings.xml:local_health_rule_r06_simple_cost",
]);

function stripTechnicalTokens(text: string): string {
  return text
    .replace(TECHNICAL_PATH_PATTERN, " ")
    .replace(TEMPLATE_PLACEHOLDER_PATTERN, " ");
}

// Universal cross-platform brand & Simplified Chinese rules shared across
// Web (zh-CN), Desktop (zh-CN), and Mobile (zh-Hans).
const UNIVERSAL_BRAND_DISALLOWED: readonly GlossaryRule[] = [
  ["bare legacy Linger brand", /\bLinger\b/u],
  ["Anotherme typo", /\bAnotherme\b/iu],
  ["legacy linger://pair URI", /linger:\/\/pair/iu],
];

const ENGLISH_AUTOMATION_DISALLOWED: readonly GlossaryRule[] = [
  ...UNIVERSAL_BRAND_DISALLOWED,
  [
    "legacy Routine label in English copy",
    LEGACY_ROUTINE_WORD_PATTERN,
    { ignoreTechnicalTokens: true },
  ],
];

const UNIVERSAL_ZH_DISALLOWED: readonly GlossaryRule[] = [
  ...UNIVERSAL_BRAND_DISALLOWED,
  ["untranslated Quick Note", /\bQuick\s+Note\b/iu],
  ["untranslated Pocket Notes", /\bPocket\s+Notes?\b/iu],
  [
    "legacy Pocket Notes variant",
    /\u4fbf\u7b3a|\u4eca\u5929\u7684\u7b14\u8bb0/u,
  ],
  ["untranslated Daily/Weekly report", /\b(?:Daily|Weekly)\s+report\b/iu],
  ["untranslated Voice Mode", /\bVoice\s+Mode\b/iu],
  ["untranslated Quick Install", /\bQuick\s+Install\b/iu],
  ["untranslated API key", /\b(?:API\s+[Kk]ey|xAI\s+Key)\b/u],
  ["polite second-person pronoun", /\u60a8/u],
  ["non-standard Revoke translation", /\u540a\u9500/u],
  ["non-standard Mobile Companion label", /\u624b\u673a\u4f34\u4fa3/u],
  ["non-standard Open Pairing label", /\u6253\u5f00\u914d\u5bf9/u],
  ["raw TLS pinning badge", /TLS\s*\u5df2\u56fa\u5b9a/u],
  ["non-standard Computer Use label", /\u684c\u9762\u64cd\u4f5c/u],
  ["non-standard Another Me translation", /\u53e6\u4e00\u4e2a\u6211/u],
  [
    "legacy Routine label in Simplified Chinese copy",
    LEGACY_ROUTINE_WORD_PATTERN,
    { ignoreTechnicalTokens: true },
  ],
  ["non-standard Routine translation (li-cheng)", LEGACY_ZH_LI_CHENG_PATTERN],
  [
    "non-standard Routine translation (ding-shi-ren-wu)",
    /\u5b9a\u65f6\u4efb\u52a1/u,
  ],
  ["ASCII ellipsis in Simplified Chinese copy", /(?<![/:\-[=])\.{3}/u],
];

const WEB_DESKTOP_ZH_DOMAIN_DISALLOWED: readonly GlossaryRule[] = [
  [
    "non-standard Agent translation in Web/Desktop zh-CN",
    /\u667a\u80fd\u4f53/u,
  ],
  ["non-standard Room translation in Web/Desktop zh-CN", /\u623f\u95f4/u],
];

const MOBILE_ZH_DOMAIN_DISALLOWED: readonly GlossaryRule[] = [
  ["mixed English Agent in Mobile zh-Hans", /\bAgents?\b/u],
  ["mixed English Room in Mobile zh-Hans", /\bRooms?\b/u],
];

function collectViolations(
  entries: readonly [string, string][],
  rules: readonly GlossaryRule[],
  pocketNamespaceMatcher?: (key: string) => boolean,
  allowRuleForKey?: (id: string, rule: string) => boolean,
): string[] {
  const offenders: string[] = [];
  for (const [id, text] of entries) {
    const keyWithoutFile = id.includes(":")
      ? id.slice(id.indexOf(":") + 1)
      : id;
    const isUpstreamAttributionKey = keyWithoutFile.startsWith(
      "upstreamAttribution.",
    );
    for (const [rule, pattern, options] of rules) {
      if (isUpstreamAttributionKey && rule === "bare legacy Linger brand") {
        continue;
      }
      if (allowRuleForKey?.(id, rule)) {
        continue;
      }
      const subject = options?.ignoreTechnicalTokens
        ? stripTechnicalTokens(text)
        : text;
      if (pattern.test(subject)) {
        offenders.push(`${id} (${rule}): ${text}`);
      }
    }
    if (pocketNamespaceMatcher?.(id) && /\u7b14\u8bb0/u.test(text)) {
      offenders.push(`${id} (bare note in Pocket Notes copy): ${text}`);
    }
  }
  return offenders;
}

describe("cross-platform zh-CN / zh-Hans glossary governance", () => {
  const glossaryDoc = readFileSync(
    path.join(ROOT, "apps/web/src/i18n/locales/zh-CN.glossary.md"),
    "utf8",
  );
  const webZh = readJson<NestedCatalog>("apps/web/src/i18n/locales/zh-CN.json");
  const desktopZh = readJson<NestedCatalog>(
    "apps/desktop/src/i18n/locales/zh-CN.json",
  );
  const mobileZh = readJson<FlatCatalog>(
    "mobile/internal/i18n/locales/zh-Hans.json",
  );
  const mobileEn = readJson<FlatCatalog>(
    "mobile/internal/i18n/locales/en.json",
  );

  it("documents canonical cross-platform and platform-specific rules in zh-CN.glossary.md", () => {
    const requiredDocTokens = [
      "LingerX",
      "Another Me",
      "Automation",
      "\u81ea\u52a8\u5316",
      "\u4f8b\u7a0b",
      "\u968f\u624b\u8bb0",
      "\u79fb\u52a8\u7aef\u4f34\u4fa3",
      "\u5f00\u542f\u914d\u5bf9",
      "\u64a4\u9500",
      "\u6267\u884c Agent",
      "\u6267\u884c\u667a\u80fd\u4f53",
      "\u667a\u80fd\u4f53",
      "\u623f\u95f4",
      "\u64cd\u4f5c\u83dc\u5355",
      "\u83dc\u5355\u5206\u7ec4",
      "\u5feb\u6377\u952e",
      "\u5371\u9669\u64cd\u4f5c",
      "\u5f52\u6863\u6b64\u52a9\u624b",
      "\u5f52\u6863\u6b64\u65c1\u804a",
      "\u67e5\u770b\u5df2\u5f52\u6863\u65c1\u804a",
      "\u514d\u6253\u6270\u8bbe\u7f6e",
      "\u67e5\u770b\u52a9\u624b\u8d44\u6599\u2026",
      "\u52a9\u624b\u5206\u7ec4",
      "\u4e0d\u5206\u7ec4",
      "\u5173\u95ed\u7a97\u683c\uff08\u4fdd\u6301\u540e\u53f0\u8fd0\u884c\uff09",
      "\u7ec8\u6b62\u8fdb\u7a0b",
      "\u9690\u85cf\u6b64\u4f1a\u8bae\u8bb0\u5f55",
      "mobile/internal/i18n/locales/zh-Hans.json",
    ];
    for (const token of requiredDocTokens) {
      expect(glossaryDoc).toContain(token);
    }
  });

  it("enforces universal and Web/Desktop domain rules across Web zh-CN.json", () => {
    const entries = flattenNested(webZh);
    expect(entries.length).toBeGreaterThan(0);
    const offenders = collectViolations(
      entries,
      [...UNIVERSAL_ZH_DISALLOWED, ...WEB_DESKTOP_ZH_DOMAIN_DISALLOWED],
      (key) => key.startsWith("pocketNotes."),
    );
    expect(offenders).toEqual([]);
    expect(webZh.workItems?.executingAgent).toBe(
      "\u6267\u884c Agent\uff1a{name}",
    );
    expect(webZh.navigation?.routines).toBe("\u81ea\u52a8\u5316");
    expect(webZh.routinesHub?.title).toBe("\u81ea\u52a8\u5316");
    expect(webZh.routinesHub?.newRoutine).toBe(
      "\u65b0\u5efa\u81ea\u52a8\u5316",
    );
    expect(webZh.agentTaskSidebar?.newRoutine).toBe(
      "\u65b0\u5efa\u81ea\u52a8\u5316",
    );
    expect(webZh.interfaceMode?.routines).toBe("\u81ea\u52a8\u5316");
    expect(webZh.routines?.newRoutine).toBe("\u65b0\u5efa\u81ea\u52a8\u5316");
    expect(webZh.chat?.routinesAction).toBe("\u81ea\u52a8\u5316");
    expect(webZh.chat?.archivedBannerOwner).toContain("\u81ea\u52a8\u5316");
    expect(webZh.cliActionCards?.roomArchiveImpact).toContain(
      "\u81ea\u52a8\u5316",
    );
    expect(webZh.chat?.archiveThisAssistant).toBe(
      "\u5f52\u6863\u6b64\u52a9\u624b\u2026",
    );
    expect(webZh.chat?.archiveThisRoom).toBe("\u5f52\u6863\u6b64 Room");
    expect(webZh.chat?.doNotDisturbSettings).toBe(
      "\u514d\u6253\u6270\u8bbe\u7f6e",
    );
    expect(webZh.sideChat?.viewArchivedSideChats).toBe(
      "\u67e5\u770b\u5df2\u5f52\u6863\u65c1\u804a\uff08{count}\uff09",
    );
    expect(webZh.sideChat?.closeAction).toBe("\u5f52\u6863\u6b64\u65c1\u804a");
    expect(webZh.sideChat?.closeOtherSideChats).toBe(
      "\u5f52\u6863\u5176\u4ed6\u65c1\u804a",
    );
    expect(webZh.sideChat?.closeAllSideChats).toBe(
      "\u5f52\u6863\u5168\u90e8\u65c1\u804a",
    );
    expect(webZh.chat?.viewAssistantProfile).toBe(
      "\u67e5\u770b\u52a9\u624b\u8d44\u6599\u2026",
    );
    expect(webZh.helpers?.viewGroupingLabel).toBe("\u52a9\u624b\u5206\u7ec4");
    expect(webZh.helpers?.groupByDefault).toBe("\u4e0d\u5206\u7ec4");
    expect(webZh.herdrCore?.contextClosePaneKeepRunning).toBe(
      "\u5173\u95ed\u7a97\u683c\uff08\u4fdd\u6301\u540e\u53f0\u8fd0\u884c\uff09",
    );
    expect(webZh.herdrCore?.terminateProcessAction).toBe(
      "\u7ec8\u6b62\u8fdb\u7a0b",
    );
    expect(webZh.meetings?.hideThisMeeting).toBe(
      "\u9690\u85cf\u6b64\u4f1a\u8bae\u8bb0\u5f55",
    );
  });

  it("enforces universal and Web/Desktop domain rules across Web lingerx zh-CN shards when present", () => {
    expect(
      collectWebZhShardViolations(path.join(ROOT, WEB_ZH_SHARDS_DIR)),
    ).toEqual([]);
  });

  it("scans Web lingerx zh-CN shards deterministically and catches glossary violations", () => {
    const tempRoot = mkdtempSync(
      path.join(os.tmpdir(), "lingerx-zh-glossary-"),
    );
    try {
      const missingDir = path.join(tempRoot, "missing-lingerx");
      expect(readWebZhShardsDir(missingDir)).toEqual({
        files: [],
        entries: [],
      });
      expect(collectWebZhShardViolations(missingDir)).toEqual([]);

      writeFileSync(
        path.join(tempRoot, "ignored.json"),
        JSON.stringify({ ignored: { bad: "\u667a\u80fd\u4f53" } }),
        "utf8",
      );
      writeFileSync(
        path.join(tempRoot, ".zh-CN.json"),
        JSON.stringify({ dotRoot: { bad: "\u667a\u80fd\u4f53" } }),
        "utf8",
      );
      writeFileSync(
        path.join(tempRoot, ".hidden.zh-CN.json"),
        JSON.stringify({ dotHidden: { bad: "\u623f\u95f4" } }),
        "utf8",
      );
      writeFileSync(
        path.join(tempRoot, "b-clean.zh-CN.json"),
        JSON.stringify({
          cleanFeature: {
            title: "LingerX Agent Room \u52a0\u8f7d\u4e2d\u2026",
          },
        }),
        "utf8",
      );
      writeFileSync(
        path.join(tempRoot, "a-bad.zh-CN.json"),
        JSON.stringify({
          badFeature: {
            agentWord: "\u9009\u62e9\u667a\u80fd\u4f53",
            roomWord: "\u8fdb\u5165\u623f\u95f4",
            politePronoun: "\u6b22\u8fce\u60a8",
            asciiEllipsis: "\u52a0\u8f7d\u4e2d...",
            legacyBrand: "\u6b22\u8fce\u4f7f\u7528 Linger",
            pluralRoom: { other: "{count} \u4e2a\u623f\u95f4" },
          },
        }),
        "utf8",
      );

      const loaded = readWebZhShardsDir(tempRoot);
      expect(loaded.files).toEqual(["a-bad.zh-CN.json", "b-clean.zh-CN.json"]);

      expect(collectWebZhShardViolations(tempRoot)).toEqual([
        "a-bad.zh-CN.json:badFeature.agentWord (non-standard Agent translation in Web/Desktop zh-CN): \u9009\u62e9\u667a\u80fd\u4f53",
        "a-bad.zh-CN.json:badFeature.roomWord (non-standard Room translation in Web/Desktop zh-CN): \u8fdb\u5165\u623f\u95f4",
        "a-bad.zh-CN.json:badFeature.politePronoun (polite second-person pronoun): \u6b22\u8fce\u60a8",
        "a-bad.zh-CN.json:badFeature.asciiEllipsis (ASCII ellipsis in Simplified Chinese copy): \u52a0\u8f7d\u4e2d...",
        "a-bad.zh-CN.json:badFeature.legacyBrand (bare legacy Linger brand): \u6b22\u8fce\u4f7f\u7528 Linger",
        "a-bad.zh-CN.json:badFeature.pluralRoom[other] (non-standard Room translation in Web/Desktop zh-CN): {count} \u4e2a\u623f\u95f4",
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("enforces universal and Web/Desktop domain rules across Desktop zh-CN.json", () => {
    const entries = flattenNested(desktopZh);
    expect(entries.length).toBeGreaterThan(0);
    const offenders = collectViolations(
      entries,
      [...UNIVERSAL_ZH_DISALLOWED, ...WEB_DESKTOP_ZH_DOMAIN_DISALLOWED],
      (key) => key.startsWith("quickNote."),
    );
    expect(offenders).toEqual([]);
    expect(desktopZh.mobileCompanion?.title).toBe(
      "\u79fb\u52a8\u7aef\u4f34\u4fa3",
    );
    expect(desktopZh.mobileCompanion?.openPairing).toBe(
      "\u5f00\u542f\u914d\u5bf9",
    );
    expect(desktopZh.mobileCompanion?.revoke).toBe("\u64a4\u9500");
    expect(desktopZh.quickNote?.pageTitle).toContain("\u968f\u624b\u8bb0");
  });

  it("enforces universal and Mobile domain rules across Mobile zh-Hans.json and en.json", () => {
    const zhEntries = flattenMobile(mobileZh);
    const enEntries = flattenMobile(mobileEn);
    expect(zhEntries.length).toBeGreaterThan(0);
    expect(enEntries.length).toBe(zhEntries.length);

    expect(collectViolations(enEntries, ENGLISH_AUTOMATION_DISALLOWED)).toEqual(
      [],
    );
    expect(
      collectViolations(
        zhEntries,
        [...UNIVERSAL_ZH_DISALLOWED, ...MOBILE_ZH_DOMAIN_DISALLOWED],
        (key) => key.startsWith("work.pocket."),
      ),
    ).toEqual([]);

    expect(mobileZh["tab.rooms"]).toBe("\u623f\u95f4");
    expect(mobileZh["live.tab.agents"]).toBe("\u667a\u80fd\u4f53");
    expect(mobileZh["work.tab.pocket"]).toBe("\u968f\u624b\u8bb0");
    expect(mobileZh["work.pocket.send_another_me"]).toContain("Another Me");
    expect(mobileZh["connect.zero_config_hint"]).toContain(
      "\u79fb\u52a8\u7aef\u4f34\u4fa3",
    );
    expect(mobileZh["connect.zero_config_hint"]).toContain(
      "\u5f00\u542f\u914d\u5bf9",
    );
    expect(mobileZh["live.runs.delegated_by"]).toContain(
      "\u6267\u884c\u667a\u80fd\u4f53",
    );
    expect(mobileZh["work.issues.executing_agent"]).toContain(
      "\u6267\u884c\u667a\u80fd\u4f53",
    );
    expect(mobileZh["switcher.revoke_btn"]).toBe("\u64a4\u9500");
    expect(mobileZh["status.revoked"]).toBe("\u5df2\u64a4\u9500");
    expect(mobileEn["work.tab.routines"]).toBe("Automations");
    expect(mobileEn["work.routines.create_btn"]).toBe("Create Automation");
    expect(mobileEn["work.routines.edit_btn"]).toBe("Edit Automation");
    expect(mobileZh["work.tab.routines"]).toBe("\u81ea\u52a8\u5316");
    expect(mobileZh["work.routines.create_btn"]).toBe(
      "\u521b\u5efa\u81ea\u52a8\u5316",
    );
    expect(mobileZh["work.routines.edit_btn"]).toBe(
      "\u7f16\u8f91\u81ea\u52a8\u5316",
    );
  });

  it("enforces universal and Mobile domain rules across Android Compose values/ and values-zh-rCN/ strings*.xml", () => {
    const androidEn = readAndroidStringsDir(
      "mobile/android/app/src/main/res/values",
    );
    const androidZh = readAndroidStringsDir(
      "mobile/android/app/src/main/res/values-zh-rCN",
    );
    expect(androidEn.files.length).toBeGreaterThan(0);
    expect(androidZh.files).toEqual(androidEn.files);
    expect(androidZh.entries.length).toBe(androidEn.entries.length);

    const androidEnIds = new Set(androidEn.entries.map(([id]) => id));
    for (const key of ANDROID_EN_ROUTINE_ADJECTIVE_KEYS) {
      expect(androidEnIds.has(key)).toBe(true);
    }

    expect(
      collectViolations(
        androidEn.entries,
        ENGLISH_AUTOMATION_DISALLOWED,
        undefined,
        (id, rule) =>
          rule === "legacy Routine label in English copy" &&
          ANDROID_EN_ROUTINE_ADJECTIVE_KEYS.has(id),
      ),
    ).toEqual([]);
    expect(
      collectViolations(
        androidZh.entries,
        [...UNIVERSAL_ZH_DISALLOWED, ...MOBILE_ZH_DOMAIN_DISALLOWED],
        (id) => {
          const key = id.split(":")[1] ?? "";
          return key.startsWith("work_pocket_");
        },
      ),
    ).toEqual([]);

    expect(androidZh.byKey.work_pocket_send_another_me).toContain("Another Me");
    expect(androidZh.byKey.decisions_kind_cli_action_confirmation).toBe(
      "\u9ad8\u5371 CLI \u786e\u8ba4",
    );
    expect(androidZh.byKey.decisions_cli_act_models_magpie_takeover_title).toBe(
      "\u542f\u7528 Magpie \u7f51\u5173\u63a5\u7ba1",
    );
    expect(androidZh.byKey.decisions_cli_act_models_magpie_restore_title).toBe(
      "\u6062\u590d\u539f\u6709\u76f4\u8fde\u8def\u7531",
    );
    expect(androidZh.byKey.decisions_cli_arm_confirm_btn).toBe(
      "\u786e\u8ba4\u6267\u884c",
    );
    expect(androidZh.byKey.decisions_cli_act_widgets_desktop_pin_deny).toBe(
      "\u6682\u4e0d\u7f6e\u9876",
    );
    expect(androidEn.byKey.work_tab_routines).toBe("Automations");
    expect(androidEn.byKey.work_seg_routines).toBe("Automations");
    expect(androidEn.byKey.work_routines_create_btn).toBe("New Automation");
    expect(androidEn.byKey.work_routines_edit_btn).toBe("Edit Automation");
    expect(androidZh.byKey.work_tab_routines).toBe("\u81ea\u52a8\u5316");
    expect(androidZh.byKey.work_seg_routines).toBe("\u81ea\u52a8\u5316");
    expect(androidZh.byKey.work_routines_create_btn).toBe(
      "\u65b0\u5efa\u81ea\u52a8\u5316",
    );
    expect(androidZh.byKey.work_routines_edit_btn).toBe(
      "\u7f16\u8f91\u81ea\u52a8\u5316",
    );
    expect(androidZh.byKey.mode_work).toBe(
      "\u4efb\u52a1\u4e0e\u81ea\u52a8\u5316",
    );
  });

  it("parses Android string tags with arbitrary attributes while ignoring XML comments", () => {
    const sampleXml = `
      <resources>
        <!-- <string name="commented_out">\u53e6\u4e00\u4e2a\u6211</string> -->
        <string formatted="false" name="attr_before">\u52a0\u8f7d\u4e2d...</string>
        <string name="attr_after" translatable="false">Another Me</string>
      </resources>
    `;
    const parsed = parseAndroidStringsXml(sampleXml, "sample.xml");
    expect(Object.keys(parsed.byKey)).toEqual(["attr_before", "attr_after"]);
    expect(parsed.byKey.commented_out).toBeUndefined();
    const offenders = collectViolations(
      parsed.entries,
      UNIVERSAL_ZH_DISALLOWED,
    );
    expect(offenders).toEqual([
      "sample.xml:attr_before (ASCII ellipsis in Simplified Chinese copy): \u52a0\u8f7d\u4e2d...",
    ]);
  });

  it("blocks Routine regressions across Mobile English and zh copy while allowing example-program words and API paths", () => {
    expect(
      collectViolations(
        [
          ["work.routines.edit_btn", "Edit Routine"],
          ["strings_work.xml:work_routines_edit_btn", "Edit Routine"],
          [
            "sample.technicalPath",
            "Calls /v0/routines/{routineId} for {{routines}}",
          ],
        ],
        ENGLISH_AUTOMATION_DISALLOWED,
      ),
    ).toEqual([
      "work.routines.edit_btn (legacy Routine label in English copy): Edit Routine",
      "strings_work.xml:work_routines_edit_btn (legacy Routine label in English copy): Edit Routine",
    ]);

    expect(
      collectViolations(
        [
          // Real regressions that must be caught.
          ["zh.create", "\u65b0\u5efa\u4f8b\u7a0b"],
          ["zh.edit", "\u7f16\u8f91\u4f8b\u7a0b"],
          ["zh.showList", "\u663e\u793a\u4f8b\u7a0b\u5217\u8868"],
          ["zh.scheduled", "\u5b9a\u65f6\u4efb\u52a1"],
          ["zh.englishLeak", "\u6253\u5f00 Routines \u9875\u9762"],
          ["zh.slashLeak", "\u4efb\u52a1/Routines"],
          [
            "zh.mixedPathAndLeak",
            "\u8c03\u7528 /v0/routines/{routineId} \u5931\u8d25\uff0c\u8bf7\u91cd\u8bd5 Routine",
          ],
          [
            "zh.urlPunctuationLeak",
            "https://example.com/v0/routines/1\uff0c\u7136\u540e\u6253\u5f00\u300cRoutines\u300d",
          ],
          // Legitimate technical words, paths, and placeholders that must be allowed.
          ["ok.exampleProgram", "\u8fd0\u884c\u793a\u4f8b\u7a0b\u5e8f"],
          [
            "ok.useCaseProgram",
            "\u7528\u4f8b\u7a0b\u5e8f\u6d4b\u8bd5\u901a\u8fc7",
          ],
          ["ok.apiPath", "/v0/routines/{routineId}"],
          ["ok.apiUrl", "https://example.com/v0/routines/{routineId}"],
          [
            "ok.apiPathProse",
            "\u8c03\u7528 /v0/routines/{routineId} \u63a5\u53e3",
          ],
          ["ok.roomApiPath", "/v0/rooms/{roomId}/routines"],
          [
            "ok.placeholders",
            "\u67e5\u770b {{routineId}} \u4e0e {routines} \u81ea\u52a8\u5316",
          ],
        ],
        UNIVERSAL_ZH_DISALLOWED,
      ),
    ).toEqual([
      "zh.create (non-standard Routine translation (li-cheng)): \u65b0\u5efa\u4f8b\u7a0b",
      "zh.edit (non-standard Routine translation (li-cheng)): \u7f16\u8f91\u4f8b\u7a0b",
      "zh.showList (non-standard Routine translation (li-cheng)): \u663e\u793a\u4f8b\u7a0b\u5217\u8868",
      "zh.scheduled (non-standard Routine translation (ding-shi-ren-wu)): \u5b9a\u65f6\u4efb\u52a1",
      "zh.englishLeak (legacy Routine label in Simplified Chinese copy): \u6253\u5f00 Routines \u9875\u9762",
      "zh.slashLeak (legacy Routine label in Simplified Chinese copy): \u4efb\u52a1/Routines",
      "zh.mixedPathAndLeak (legacy Routine label in Simplified Chinese copy): \u8c03\u7528 /v0/routines/{routineId} \u5931\u8d25\uff0c\u8bf7\u91cd\u8bd5 Routine",
      "zh.urlPunctuationLeak (legacy Routine label in Simplified Chinese copy): https://example.com/v0/routines/1\uff0c\u7136\u540e\u6253\u5f00\u300cRoutines\u300d",
    ]);
  });
});

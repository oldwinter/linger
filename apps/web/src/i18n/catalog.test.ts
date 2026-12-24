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

import { LANGUAGES, SOURCE_LANGUAGE } from "./language";
import zhCN from "./locales/zh-CN.json";
import type { Catalog, Message, MessageSource } from "./messages";
import {
  compareShardPaths,
  isZhCnShardFilename,
  mergeZhCnCatalogShards,
  type NamedZhCnShard,
} from "./zh-cn-shards";

// Every namespace of the client, found by file name so that a new
// `*.messages.ts` is checked without being listed here.
const modules = import.meta.glob<Record<string, Record<string, Message>>>(
  "../**/*.messages.ts",
  { eager: true },
);

const source = new Map<string, MessageSource>();
for (const exports of Object.values(modules)) {
  for (const messages of Object.values(exports)) {
    for (const message of Object.values(messages)) {
      if (source.has(message.id)) {
        throw new Error(`Two messages are named ${message.id}`);
      }
      source.set(message.id, message.source);
    }
  }
}

function readZhCnShardFiles(shardsDir: string): NamedZhCnShard[] {
  if (!existsSync(shardsDir)) {
    return [];
  }
  const files = readdirSync(shardsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isZhCnShardFilename(entry.name))
    .map((entry) => entry.name)
    .sort(compareShardPaths);
  return files.map((file) => {
    const catalog = JSON.parse(
      readFileSync(path.join(shardsDir, file), "utf8"),
    ) as Catalog;
    return {
      path: `apps/web/src/i18n/locales/lingerx/${file}`,
      catalog,
    };
  });
}

const i18nDir = path.dirname(fileURLToPath(import.meta.url));
const zhCnShardsDir = path.join(i18nDir, "locales", "lingerx");
const mergedZhCN = mergeZhCnCatalogShards(
  zhCN,
  readZhCnShardFiles(zhCnShardsDir),
);
const catalogs: Record<string, Catalog> = { "zh-CN": mergedZhCN };

/**
 * English messages a catalog may still lack, as `namespace.name`. A message
 * listed here shows in English until it is translated; keep the list empty
 * unless a translation is knowingly postponed.
 */
const untranslated: Record<string, readonly string[]> = { "zh-CN": [] };

function forms(text: MessageSource): string[] {
  return typeof text === "string" ? [text] : Object.values(text);
}

function names(text: MessageSource, pattern: RegExp): string[] {
  return [
    ...new Set(
      forms(text).flatMap((form) =>
        [...form.matchAll(pattern)].map((match) => match[1]!),
      ),
    ),
  ].sort();
}

const placeholder = /\{(\w+)\}/gu;
const openingTag = /<(\w+)>/gu;
const span = /<(\w+)>.*?<\/\1>/gsu;

const TECHNICAL_PATH_PATTERN =
  /(?:https?:\/\/(?:[A-Za-z0-9._~:/?#@$&*+=%-]|\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\})+|(?<![A-Za-z0-9])\/(?:[a-z0-9_.:~-]+|\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\})(?:\/(?:[A-Za-z0-9_.:~-]+|\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\}))+|(?<=^|[\s"'`([\u3001\u3002\uff08\uff0c\uff1a\uff1b])\/[a-z0-9_.:~-]+(?![A-Za-z0-9_.:~/-]))/gu;
const TEMPLATE_PLACEHOLDER_PATTERN =
  /\{\{[A-Za-z0-9_.:-]+\}\}|\{[A-Za-z0-9_.:-]+\}/gu;
const LEGACY_ROUTINE_WORD_PATTERN = /\bRoutines?\b/iu;
const LEGACY_ZH_LI_CHENG_PATTERN =
  /(?:(?<![\u793a\u7528\u8303\u5b9e\u6848])\u4f8b\u7a0b|\u4f8b\u7a0b(?![\u5e8f\u5f0f]))/u;

// Ordinary English adjective uses ("routine workspace writes", "routine tasks",
// "routine updates") that do not refer to the Automation feature.
const ENGLISH_ROUTINE_ADJECTIVE_KEYS = new Set([
  "cards.alwaysAllowRoutineWrites",
  "cards.connectorRememberScopeForAgent",
  "cards.connectorRememberScope",
  "localModelCheckup.expertRuleR06Summary",
  "connectors.defaultWritePolicyHint",
  "connectors.applyPolicyAlwaysAllowConfirmDescription",
  "personalPulse.ideaStarterDeepWorkSummary",
  "personalPulse.templateDeepWorkOutcome",
]);

function stripTechnicalTokens(text: string): string {
  return text
    .replace(TECHNICAL_PATH_PATTERN, " ")
    .replace(TEMPLATE_PLACEHOLDER_PATTERN, " ");
}

type GlossaryRule = readonly [
  rule: string,
  pattern: RegExp,
  options?: { readonly ignoreTechnicalTokens?: boolean },
];

const DISALLOWED_ZH_PATTERNS: readonly GlossaryRule[] = [
  ["legacy pairing scheme", /linger:\/\/pair/iu],
  ["Quick Note", /\bQuick\s+Note\b/iu],
  ["Pocket Notes", /\bPocket\s+Notes?\b/iu],
  [
    "legacy Pocket Notes variant",
    /\u4fbf\u7b3a|\u4eca\u5929\u7684\u7b14\u8bb0|\u65b0\u5efa\u7b14\u8bb0/u,
  ],
  ["untranslated Daily/Weekly report", /\b(?:Daily|Weekly)\s+report\b/iu],
  ["untranslated Voice Mode", /\bVoice\s+Mode\b/iu],
  ["untranslated Quick Install", /\bQuick\s+Install\b/iu],
  ["untranslated Model label", /\bModel\s+\u4e0e\s+Runtime\b/u],
  ["untranslated API key", /\b(?:API\s+[Kk]ey|xAI\s+Key)\b/u],
  ["non-standard Room translation", /\u623f\u95f4/u],
  ["non-standard Agent translation", /\u667a\u80fd\u4f53/u],
  ["polite second-person pronoun", /\u60a8/u],
  ["non-standard Revoke translation", /\u540a\u9500/u],
  ["non-standard Mobile Companion label", /\u624b\u673a\u4f34\u4fa3/u],
  ["non-standard Open Pairing label", /\u6253\u5f00\u914d\u5bf9/u],
  ["raw TLS pinning badge", /TLS\s*\u5df2\u56fa\u5b9a/u],
  ["non-standard Computer Use label", /\u684c\u9762\u64cd\u4f5c/u],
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
];

function collectZhGlossaryViolations(
  entries: Iterable<readonly [string, MessageSource]>,
): string[] {
  const offenders: string[] = [];
  for (const [id, text] of entries) {
    const namespace = id.split(".")[0] ?? "";
    for (const form of forms(text)) {
      for (const [rule, pattern, options] of DISALLOWED_ZH_PATTERNS) {
        const subject = options?.ignoreTechnicalTokens
          ? stripTechnicalTokens(form)
          : form;
        if (pattern.test(subject)) {
          offenders.push(`${id} (${rule}): ${form}`);
        }
      }
      if (namespace === "pocketNotes" && /\u7b14\u8bb0/u.test(form)) {
        offenders.push(`${id} (bare note in pocketNotes): ${form}`);
      }
    }
  }
  return offenders;
}

function collectEnglishRoutineViolations(
  entries: Iterable<readonly [string, MessageSource]>,
): string[] {
  const offenders: string[] = [];
  for (const [id, text] of entries) {
    if (ENGLISH_ROUTINE_ADJECTIVE_KEYS.has(id)) continue;
    if (
      forms(text).some((form) =>
        LEGACY_ROUTINE_WORD_PATTERN.test(stripTechnicalTokens(form)),
      )
    ) {
      offenders.push(id);
    }
  }
  return offenders;
}

describe("message catalogs", () => {
  it("finds the message modules of the client", () => {
    expect(source.size).toBeGreaterThan(0);
    for (const id of source.keys()) {
      // The catalog is addressed as namespace, then name.
      expect(id.split(".")).toHaveLength(2);
    }
  });

  it("has a catalog for every language except the source", () => {
    expect(Object.keys(catalogs).sort()).toEqual(
      LANGUAGES.map((language) => language.tag)
        .filter((tag) => tag !== SOURCE_LANGUAGE)
        .sort(),
    );
  });

  describe.each(Object.entries(catalogs))("%s", (language, catalog) => {
    const translated = new Map<string, MessageSource>(
      Object.entries(catalog).flatMap(([namespace, messages]) =>
        Object.entries(messages).map(
          ([name, text]) => [`${namespace}.${name}`, text] as const,
        ),
      ),
    );

    it("translates every English message", () => {
      const missing = [...source.keys()].filter((id) => !translated.has(id));
      expect(missing.sort()).toEqual([...untranslated[language]!].sort());
    });

    it("has no translation without an English message", () => {
      expect([...translated.keys()].filter((id) => !source.has(id))).toEqual(
        [],
      );
    });

    it("keeps the placeholders and tags of each message", () => {
      const different = [...translated]
        .filter(([id]) => source.has(id))
        .filter(([id, text]) => {
          const english = source.get(id)!;
          return (
            names(text, placeholder).join() !==
              names(english, placeholder).join() ||
            names(text, openingTag).join() !==
              names(english, openingTag).join() ||
            // Every tag of a translation is closed, so none shows as text.
            forms(text).some(
              (form) =>
                (form.match(openingTag) ?? []).length !==
                (form.match(span) ?? []).length,
            )
          );
        })
        .map(([id]) => id);
      expect(different).toEqual([]);
    });

    it("gives plural messages the forms the language uses", () => {
      const categories = [
        ...new Intl.PluralRules(language).resolvedOptions().pluralCategories,
      ].sort();
      const wrong = [...translated]
        .filter(([id]) => source.has(id))
        .filter(([id, text]) => {
          const plural = typeof source.get(id) !== "string";
          if (typeof text === "string") return plural;
          return (
            !plural || Object.keys(text).sort().join() !== categories.join()
          );
        })
        .map(([id]) => id);
      expect(wrong).toEqual([]);
    });

    if (language === "zh-CN") {
      it("follows mechanical zh-CN register and punctuation rules", () => {
        const violations: string[] = [];
        for (const [id, text] of translated) {
          for (const form of forms(text)) {
            if (form.includes("\u60a8")) {
              violations.push(`${id}: avoid formal second-person pronoun`);
            }
            if (form.includes("...")) {
              violations.push(
                `${id}: use Unicode ellipsis (\\u2026) instead of ASCII '...'`,
              );
            }
          }
        }
        expect(violations).toEqual([]);
      });
    }
  });

  it("uses canonical LingerX branding and Another Me spelling across English and zh-CN catalogs", () => {
    const legacyBrand = /\bLinger\b/u;
    const anotherMeTypo = /\bAnotherme\b/iu;
    // Only the dedicated Modified Apache 2.0 Section 1(b) legal attribution
    // namespace may explicitly name upstream "Linger".
    const isUpstreamAttributionKey = (id: string) =>
      id.startsWith("upstreamAttribution.");

    const englishBrandOffenders = [...source.entries()]
      .filter(
        ([id, text]) =>
          !isUpstreamAttributionKey(id) &&
          forms(text).some((form) => legacyBrand.test(form)),
      )
      .map(([id]) => id);
    expect(englishBrandOffenders).toEqual([]);

    const englishAnotherMeOffenders = [...source.entries()]
      .filter(([, text]) =>
        forms(text).some((form) => anotherMeTypo.test(form)),
      )
      .map(([id]) => id);
    expect(englishAnotherMeOffenders).toEqual([]);

    const zhEntries = Object.entries(mergedZhCN).flatMap(
      ([namespace, messages]) =>
        Object.entries(messages).map(
          ([name, text]) => [`${namespace}.${name}`, text] as const,
        ),
    );
    const zhBrandOffenders = zhEntries
      .filter(
        ([id, text]) =>
          !isUpstreamAttributionKey(id) &&
          forms(text).some((form) => legacyBrand.test(form)),
      )
      .map(([id]) => id);
    expect(zhBrandOffenders).toEqual([]);

    const zhAnotherMeOffenders = zhEntries
      .filter(([, text]) =>
        forms(text).some((form) => anotherMeTypo.test(form)),
      )
      .map(([id]) => id);
    expect(zhAnotherMeOffenders).toEqual([]);

    const webIndexHtml = readFileSync(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../index.html",
      ),
      "utf8",
    );
    expect(webIndexHtml).toContain("<title>LingerX</title>");
    expect(webIndexHtml).not.toMatch(/\bLinger\b/u);
  });

  it("enforces cross-platform zh-CN glossary terminology and blocks English copy leaks", () => {
    const zhEntries = Object.entries(mergedZhCN).flatMap(
      ([namespace, messages]) =>
        Object.entries(messages).map(
          ([name, text]) => [`${namespace}.${name}`, text] as const,
        ),
    );
    expect(collectZhGlossaryViolations(zhEntries)).toEqual([]);

    // Anchor canonical cross-platform and Web zh-CN domain terms.
    expect(zhCN.workItems.executingAgent).toContain("\u6267\u884c Agent");
    expect(zhCN.phones.companionOpenPairing).toContain(
      "\u5f00\u542f\u914d\u5bf9",
    );
    expect(zhCN.phones.companionGatewayToggle).toContain(
      "\u79fb\u52a8\u7aef\u4f34\u4fa3",
    );
    expect(zhCN.navigation.routines).toBe("\u81ea\u52a8\u5316");
    expect(zhCN.routinesHub.title).toBe("\u81ea\u52a8\u5316");
    expect(zhCN.routinesHub.newRoutine).toBe("\u65b0\u5efa\u81ea\u52a8\u5316");
    expect(zhCN.agentTaskSidebar.newRoutine).toBe(
      "\u65b0\u5efa\u81ea\u52a8\u5316",
    );
    expect(zhCN.interfaceMode.routines).toBe("\u81ea\u52a8\u5316");
    expect(zhCN.chat.routinesAction).toBe("\u81ea\u52a8\u5316");
    expect(zhCN.chat.archivedBannerOwner).toContain("\u81ea\u52a8\u5316");
    expect(zhCN.cliActionCards.roomArchiveImpact).toContain(
      "\u81ea\u52a8\u5316",
    );

    // Ensure every allowlisted English adjective key still exists in the source catalog.
    for (const key of ENGLISH_ROUTINE_ADJECTIVE_KEYS) {
      expect(source.has(key)).toBe(true);
    }

    // Ensure English feature copy across all namespaces does not reintroduce "Routine(s)".
    expect(collectEnglishRoutineViolations(source.entries())).toEqual([]);
    expect(source.get("chat.routinesAction")).toBe("Automations");
    expect(source.get("chat.archivedBannerOwner")).toContain("Automations");
    expect(source.get("cliActionCards.roomArchiveImpact")).toContain(
      "Automations",
    );
    expect(source.get("routines.editRoutine")).toBe("Edit automation");
    expect(source.get("routinesHub.editAction")).toBe("Edit automation");
  });

  it("blocks legacy Routine regressions while allowing technical paths, placeholders, and Chinese example-program terms", () => {
    expect(
      collectEnglishRoutineViolations([
        ["chat.routinesAction", "Routines"],
        [
          "chat.archivedBannerOwner",
          "This Room is archived. Messages and files stay readable, and Routines are paused.",
        ],
        [
          "cliActionCards.roomArchiveImpact",
          "Pauses active Routines in this Room until restored.",
        ],
        [
          "sample.technicalPathAllowed",
          "GET /v0/routines/{routineId} updates {{routines}}",
        ],
      ]),
    ).toEqual([
      "chat.routinesAction",
      "chat.archivedBannerOwner",
      "cliActionCards.roomArchiveImpact",
    ]);

    expect(
      collectZhGlossaryViolations([
        ["chat.routinesAction", "\u4f8b\u7a0b"],
        ["routines.create", "\u65b0\u5efa\u4f8b\u7a0b"],
        ["routines.edit", "\u7f16\u8f91\u4f8b\u7a0b"],
        ["routines.showList", "\u663e\u793a\u4f8b\u7a0b\u5217\u8868"],
        ["routines.englishLeak", "\u6253\u5f00 Routines \u9875\u9762"],
        ["routines.slashLeak", "\u4efb\u52a1/Routines"],
        [
          "routines.mixedPathAndLeak",
          "\u8c03\u7528 /v0/routines/{routineId} \u5931\u8d25\uff0c\u8bf7\u91cd\u8bd5 Routine",
        ],
        [
          "routines.urlPunctuationLeak",
          "https://example.com/v0/routines/1\uff0c\u7136\u540e\u6253\u5f00\u300cRoutines\u300d",
        ],
        // Legitimate technical Chinese compounds and paths must not be falsely flagged.
        ["docs.exampleProgram", "\u8fd0\u884c\u793a\u4f8b\u7a0b\u5e8f"],
        [
          "docs.useCaseProgram",
          "\u7528\u4f8b\u7a0b\u5e8f\u6d4b\u8bd5\u901a\u8fc7",
        ],
        ["docs.apiPath", "\u8c03\u7528 /v0/routines/{routineId} \u63a5\u53e3"],
        ["docs.apiUrl", "https://example.com/v0/routines/{routineId}"],
        ["docs.roomApiPath", "/v0/rooms/{roomId}/routines"],
        [
          "docs.placeholders",
          "\u67e5\u770b {{routineId}} \u4e0e {routines} \u81ea\u52a8\u5316",
        ],
      ]),
    ).toEqual([
      "chat.routinesAction (non-standard Routine translation (li-cheng)): \u4f8b\u7a0b",
      "routines.create (non-standard Routine translation (li-cheng)): \u65b0\u5efa\u4f8b\u7a0b",
      "routines.edit (non-standard Routine translation (li-cheng)): \u7f16\u8f91\u4f8b\u7a0b",
      "routines.showList (non-standard Routine translation (li-cheng)): \u663e\u793a\u4f8b\u7a0b\u5217\u8868",
      "routines.englishLeak (legacy Routine label in Simplified Chinese copy): \u6253\u5f00 Routines \u9875\u9762",
      "routines.slashLeak (legacy Routine label in Simplified Chinese copy): \u4efb\u52a1/Routines",
      "routines.mixedPathAndLeak (legacy Routine label in Simplified Chinese copy): \u8c03\u7528 /v0/routines/{routineId} \u5931\u8d25\uff0c\u8bf7\u91cd\u8bd5 Routine",
      "routines.urlPunctuationLeak (legacy Routine label in Simplified Chinese copy): https://example.com/v0/routines/1\uff0c\u7136\u540e\u6253\u5f00\u300cRoutines\u300d",
    ]);
  });

  it("discovers and merges zh-CN shard directories deterministically and fails fast on duplicate namespaces", () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "lingerx-zh-catalog-"));
    try {
      const missingDir = path.join(tempRoot, "missing-lingerx");
      const base: Catalog = {
        baseNs: { title: "\u8bbe\u7f6e" },
      };

      expect(readZhCnShardFiles(missingDir)).toEqual([]);
      const fallbackMerged = mergeZhCnCatalogShards(
        base,
        readZhCnShardFiles(missingDir),
      );
      expect(Object.getPrototypeOf(fallbackMerged)).toBeNull();
      expect(fallbackMerged.baseNs?.title).toBe("\u8bbe\u7f6e");

      writeFileSync(path.join(tempRoot, "README.md"), "ignored\n", "utf8");
      writeFileSync(
        path.join(tempRoot, ".zh-CN.json"),
        JSON.stringify({ dotRoot: { title: "\u6807\u9898" } }),
        "utf8",
      );
      writeFileSync(
        path.join(tempRoot, ".hidden.zh-CN.json"),
        JSON.stringify({ dotHidden: { title: "\u6807\u9898" } }),
        "utf8",
      );
      writeFileSync(
        path.join(tempRoot, "z-shard.zh-CN.json"),
        JSON.stringify({ zShard: { done: "\u5b8c\u6210" } }),
        "utf8",
      );
      writeFileSync(
        path.join(tempRoot, "a-shard.zh-CN.json"),
        JSON.stringify({ aShard: { start: "\u5f00\u59cb" } }),
        "utf8",
      );

      const loadedShards = readZhCnShardFiles(tempRoot);
      expect(loadedShards.map((shard) => shard.path)).toEqual([
        "apps/web/src/i18n/locales/lingerx/a-shard.zh-CN.json",
        "apps/web/src/i18n/locales/lingerx/z-shard.zh-CN.json",
      ]);

      const merged = mergeZhCnCatalogShards(base, loadedShards);
      expect(Object.getPrototypeOf(merged)).toBeNull();
      expect(Object.keys(merged)).toEqual(["baseNs", "aShard", "zShard"]);

      writeFileSync(
        path.join(tempRoot, "dup-base.zh-CN.json"),
        JSON.stringify({ baseNs: { title: "\u6807\u9898" } }),
        "utf8",
      );
      expect(() =>
        mergeZhCnCatalogShards(base, readZhCnShardFiles(tempRoot)),
      ).toThrowError(
        /Duplicate zh-CN i18n top-level namespace "baseNs" in "apps\/web\/src\/i18n\/locales\/lingerx\/dup-base\.zh-CN\.json"/,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

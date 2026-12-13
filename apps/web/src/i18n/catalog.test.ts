import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { LANGUAGES, SOURCE_LANGUAGE } from "./language";
import zhCN from "./locales/zh-CN.json";
import type { Catalog, Message, MessageSource } from "./messages";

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

const catalogs: Record<string, Catalog> = { "zh-CN": zhCN };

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

    const zhEntries = Object.entries(zhCN).flatMap(([namespace, messages]) =>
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
    const disallowedZhPatterns: readonly [string, RegExp][] = [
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
        /(?<!\{)\bRoutines?\b(?!\})/iu,
      ],
      ["non-standard Routine translation (li-cheng)", /\u4f8b\u7a0b/u],
      [
        "non-standard Routine translation (ding-shi-ren-wu)",
        /\u5b9a\u65f6\u4efb\u52a1/u,
      ],
    ];

    const offenders: string[] = [];
    for (const [namespace, messages] of Object.entries(zhCN)) {
      for (const [name, text] of Object.entries(messages)) {
        const id = `${namespace}.${name}`;
        for (const form of forms(text)) {
          for (const [rule, pattern] of disallowedZhPatterns) {
            if (pattern.test(form)) {
              offenders.push(`${id} (${rule}): ${form}`);
            }
          }
          if (namespace === "pocketNotes" && /\u7b14\u8bb0/u.test(form)) {
            offenders.push(`${id} (bare note in pocketNotes): ${form}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);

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

    // Ensure English Automation feature copy does not reintroduce "Routine(s)".
    const englishAutomationNamespaces = new Set([
      "routines",
      "routinesHub",
      "navigation",
      "agentTaskSidebar",
      "actionCenter",
      "interfaceMode",
      "agentInfo",
      "agentPackage",
      "coreModules",
      "roomSettings",
      "roomDeck",
      "liveStudio",
      "onboardingLx",
      "systemModels",
      "localAiTopology",
      "usageTelemetry",
      "vaultRecovery",
      "webhooks",
      "runtimeStatus",
      "evolutionAtlas",
    ]);
    const englishRoutineOffenders = [...source.entries()]
      .filter(([id, text]) => {
        const namespace = id.split(".")[0] ?? "";
        return (
          englishAutomationNamespaces.has(namespace) &&
          forms(text).some((form) => /\bRoutines?\b/iu.test(form))
        );
      })
      .map(([id]) => id);
    expect(englishRoutineOffenders).toEqual([]);
  });
});

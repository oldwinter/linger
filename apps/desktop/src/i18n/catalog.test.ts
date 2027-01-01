import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { Message, MessageSource } from "@linger/service-kit/messages";
import { describe, expect, it } from "vitest";

import { dialogMessages } from "../main/dialogs.messages.js";
import { gatewayMessages } from "../shell/gateway.messages.js";
import { globalDictationCapsuleMessages } from "../shell/global-dictation-capsule-lingerx.messages.js";
import { hudIslandMessages } from "../shell/hud-island.messages.js";
import { mobileCompanionMessages } from "../shell/mobile-companion.messages.js";
import { offlineMessages } from "../shell/offline.messages.js";
import { pointChatMessages } from "../shell/point-chat.messages.js";
import { quickNoteMessages } from "../shell/quick-note.messages.js";
import { setupMessages } from "../shell/setup.messages.js";
import { startupRecoveryMessages } from "../shell/startup-recovery-lingerx.messages.js";
import { titlebarMessages } from "../shell/titlebar.messages.js";
import { watchPipMessages } from "../shell/watch-pip-lingerx.messages.js";
import { LANGUAGES, SOURCE_LANGUAGE, catalogFor } from "./language.js";
import pointChatCard from "./locales/point-chat-card.json" with { type: "json" };
import quickPanelDisplay from "./locales/quick-panel-display.json" with { type: "json" };

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// Every namespace of the shell, found by file name so that a new
// `*.messages.ts` is checked without being listed here.
const messageFiles = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return messageFiles(file);
    return entry.name.endsWith(".messages.ts") ? [file] : [];
  });

const source = new Map<string, MessageSource>();
for (const file of messageFiles(SRC)) {
  const exports = (await import(pathToFileURL(file).href)) as Record<
    string,
    Record<string, Message>
  >;
  for (const messages of Object.values(exports))
    for (const message of Object.values(messages)) {
      if (source.has(message.id))
        throw new Error(`Two messages are named ${message.id}`);
      source.set(message.id, message.source);
    }
}

const forms = (text: MessageSource): string[] =>
  typeof text === "string" ? [text] : Object.values(text);

const names = (text: MessageSource, pattern: RegExp): string =>
  [
    ...new Set(
      forms(text).flatMap((form) =>
        [...form.matchAll(pattern)].map((match) => match[1]!),
      ),
    ),
  ]
    .sort()
    .join();

const placeholder = /\{(\w+)\}/gu;
const openingTag = /<(\w+)>/gu;
const span = /<(\w+)>.*?<\/\1>/gsu;

describe("desktop message catalogs", () => {
  it.each([pointChatCard, quickPanelDisplay])(
    "keeps dedicated card and panel labels complete for each language",
    (dict) => {
      for (const language of LANGUAGES) {
        expect(Object.keys(dict[language]).sort()).toEqual(
          Object.keys(dict.en).sort(),
        );
        for (const label of Object.values(dict[language])) {
          expect(label.trim()).not.toBe("");
          expect(label).not.toMatch(/\bLinger\b|\bAnotherme\b|linger:\/\//u);
        }
      }
    },
  );

  it("finds the message modules of the shell", () => {
    expect(source.size).toBeGreaterThan(0);
    for (const id of source.keys()) expect(id.split(".")).toHaveLength(2);
  });

  it("keeps quit confirmation copy truthful about stopping local web and mobile services", () => {
    const enDetail = String(dialogMessages.quitConfirmDetail.source);
    expect(enDetail).toMatch(/stops local/i);
    expect(enDetail).not.toMatch(/will keep running/i);

    const zhCatalog = catalogFor("zh-CN") as
      | { dialogs?: { quitConfirmDetail?: string } }
      | undefined;
    expect(zhCatalog?.dialogs?.quitConfirmDetail).toBeTruthy();
    expect(zhCatalog?.dialogs?.quitConfirmDetail).not.toContain(
      "\u4f1a\u7ee7\u7eed\u5728\u540e\u53f0\u8fd0\u884c",
    );
  });

  it("uses the canonical LingerX brand name and Another Me spelling across all desktop messages", () => {
    const legacyBrand = /\bLinger\b/u;
    const anotherMeTypo = /\bAnotherme\b/iu;
    const legacyPairUri = /linger:\/\/pair/iu;

    const englishOffenders = [...source.entries()]
      .filter(([, text]) =>
        forms(text).some(
          (form) =>
            legacyBrand.test(form) ||
            anotherMeTypo.test(form) ||
            legacyPairUri.test(form),
        ),
      )
      .map(([id]) => id);
    expect(englishOffenders).toEqual([]);

    for (const language of LANGUAGES.filter((l) => l !== SOURCE_LANGUAGE)) {
      const translatedOffenders = Object.entries(catalogFor(language) ?? {})
        .flatMap(([namespace, messages]) =>
          Object.entries(messages).map(
            ([name, text]) => [`${namespace}.${name}`, text] as const,
          ),
        )
        .filter(([, text]) =>
          forms(text).some(
            (form) =>
              legacyBrand.test(form) ||
              anotherMeTypo.test(form) ||
              legacyPairUri.test(form),
          ),
        )
        .map(([id]) => id);
      expect(translatedOffenders).toEqual([]);
    }
  });

  it("enforces cross-platform zh-CN glossary terminology across desktop messages", () => {
    const zhCatalog = catalogFor("zh-CN") ?? {};
    const disallowedZhPatterns: readonly [string, RegExp][] = [
      ["Quick Note", /\bQuick\s+Note\b/iu],
      ["Pocket Notes", /\bPocket\s+Notes?\b/iu],
      ["legacy Pocket Notes variant", /\u4fbf\u7b3a|\u7b14\u8bb0/u],
      ["untranslated Daily/Weekly report", /\b(?:Daily|Weekly)\s+report\b/iu],
      ["untranslated Voice Mode", /\bVoice\s+Mode\b/iu],
      ["untranslated Quick Install", /\bQuick\s+Install\b/iu],
      ["untranslated API key", /\b(?:API\s+[Kk]ey|xAI\s+Key)\b/u],
      ["non-standard Room translation", /\u623f\u95f4/u],
      ["non-standard Agent translation", /\u667a\u80fd\u4f53/u],
      ["polite second-person pronoun", /\u60a8/u],
      ["non-standard Revoke translation", /\u540a\u9500/u],
      ["non-standard Mobile Companion label", /\u624b\u673a\u4f34\u4fa3/u],
      ["non-standard Open Pairing label", /\u6253\u5f00\u914d\u5bf9/u],
      ["raw TLS pinning badge", /TLS\s*\u5df2\u56fa\u5b9a/u],
      ["non-standard Computer Use label", /\u684c\u9762\u64cd\u4f5c/u],
      ["non-standard Account label", /\u8d26\u6237/u],
    ];

    const offenders: string[] = [];
    for (const [namespace, messages] of Object.entries(zhCatalog)) {
      for (const [name, text] of Object.entries(messages)) {
        const id = `${namespace}.${name}`;
        for (const form of forms(text)) {
          for (const [rule, pattern] of disallowedZhPatterns) {
            if (pattern.test(form)) {
              offenders.push(`${id} (${rule}): ${form}`);
            }
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  describe.each(LANGUAGES.filter((language) => language !== SOURCE_LANGUAGE))(
    "%s",
    (language) => {
      const translated = new Map<string, MessageSource>(
        Object.entries(catalogFor(language) ?? {}).flatMap(
          ([namespace, messages]) =>
            Object.entries(messages).map(
              ([name, text]) => [`${namespace}.${name}`, text] as const,
            ),
        ),
      );

      it("translates every English message", () => {
        expect([...source.keys()].filter((id) => !translated.has(id))).toEqual(
          [],
        );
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
              names(text, placeholder) !== names(english, placeholder) ||
              names(text, openingTag) !== names(english, openingTag) ||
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
        ]
          .sort()
          .join();
        const wrong = [...translated]
          .filter(([id]) => source.has(id))
          .filter(([id, text]) => {
            const plural = typeof source.get(id) !== "string";
            if (typeof text === "string") return plural;
            return !plural || Object.keys(text).sort().join() !== categories;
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
    },
  );
});

// A page names its messages in markup and script; a name the page's
// namespace lacks would show as the bare name.
describe.each([
  ["gateway.html", gatewayMessages],
  ["global-dictation-capsule-lingerx.html", globalDictationCapsuleMessages],
  ["hud-island.html", hudIslandMessages],
  ["mobile-companion.html", mobileCompanionMessages],
  ["setup.html", setupMessages],
  ["startup-recovery-lingerx.html", startupRecoveryMessages],
  ["offline.html", offlineMessages],
  ["point-chat-overlay.html", pointChatMessages],
  ["point-chat-card.html", pointChatMessages],
  ["quick-note.html", quickNoteMessages],
  ["titlebar.html", titlebarMessages],
  ["watch-pip-lingerx.html", watchPipMessages],
] as const)("%s", (file, messages) => {
  const page = readFileSync(path.join(SRC, "shell", file), "utf8");
  const named = [
    ...page.matchAll(/\bdata-t(?:-[\w-]+)?="(\w+)"/gu),
    ...page.matchAll(/\b(?:t|tSpans|tHtml)\(\s*"(\w+)"/gu),
  ].map((match) => match[1]!);

  it("names only messages of its namespace", () => {
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((name) => !(name in messages))).toEqual([]);
  });
});

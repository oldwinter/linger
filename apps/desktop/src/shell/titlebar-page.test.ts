// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { localizePage, resolvePageMessages } from "../i18n/page.js";
import { titlebarMessages } from "./titlebar.messages.js";

const shellDir = path.dirname(new URL(import.meta.url).pathname);
const rawPage = readFileSync(path.join(shellDir, "titlebar.html"), "utf8");
const messagesRuntime = readFileSync(
  path.join(shellDir, "messages.html"),
  "utf8",
);

const mountTitlebar = (language: "en" | "zh-CN") => {
  let listener: ((state: unknown) => void) | undefined;
  const command = vi.fn();
  Object.defineProperty(window, "lingerShell", {
    configurable: true,
    value: {
      onState: (cb: (state: unknown) => void) => {
        listener = cb;
        return () => undefined;
      },
      getState: vi.fn(async () => null),
      command,
    },
  });
  const page = localizePage(
    rawPage,
    messagesRuntime,
    titlebarMessages,
    language,
  );
  document.documentElement.lang = language;
  document.documentElement.innerHTML = page;
  for (const script of [...document.querySelectorAll("script")]) {
    if (!script.type || script.type === "text/javascript") {
      new Function(script.textContent ?? "")();
    }
  }
  return { listener: (state: unknown) => listener?.(state), command };
};

afterEach(() => {
  document.documentElement.innerHTML = "";
  Reflect.deleteProperty(window, "lingerShell");
  vi.restoreAllMocks();
});

describe("titlebar.html malformed state handling", () => {
  it.each(["en", "zh-CN"] as const)(
    "ignores null and undefined state while keeping the titlebar alive (%s)",
    async (language) => {
      const page = mountTitlebar(language);
      expect(() => page.listener(null)).not.toThrow();
      expect(() => page.listener(undefined)).not.toThrow();
      await Promise.resolve();
      await Promise.resolve();
      expect(document.querySelector(".title strong")?.textContent).toBe(
        "LingerX",
      );
      expect(document.body.dataset.platform).toBe("linux");
      expect(page.command).not.toHaveBeenCalled();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "guards non-object and incomplete locale payloads without corrupting MESSAGES (%s)",
    async (language) => {
      const page = mountTitlebar(language);
      const expectedMaximize =
        language === "zh-CN" ? "\u6700\u5927\u5316" : "Maximize";
      const expectedRestore = language === "zh-CN" ? "\u8fd8\u539f" : "Restore";

      page.listener({
        platform: "linux",
        focused: true,
        maximized: false,
      });
      expect(document.getElementById("maximize")?.getAttribute("title")).toBe(
        expectedMaximize,
      );

      const otherLanguage = language === "zh-CN" ? "en" : "zh-CN";
      const malformedLocales = [
        123,
        "en",
        {},
        [],
        { language: otherLanguage, messages: null },
        { language: otherLanguage, messages: [] },
        { language: 42, messages: [] },
        { language: otherLanguage, messages: "bad" },
        { language: "", messages: {} },
        { language: "   ", messages: {} },
      ];
      for (const locale of malformedLocales) {
        expect(() =>
          page.listener({
            platform: "linux",
            focused: true,
            maximized: false,
            locale,
          }),
        ).not.toThrow();
        expect(document.documentElement.lang).toBe(language);
      }

      expect(() =>
        page.listener({
          platform: "linux",
          focused: true,
          maximized: true,
        }),
      ).not.toThrow();

      const maxBtn = document.getElementById("maximize");
      expect(maxBtn?.getAttribute("title")).toBe(expectedRestore);
      expect(maxBtn?.getAttribute("aria-label")).toBe(expectedRestore);
      expect(document.getElementById("maximize-icon")?.innerHTML).toContain(
        "<path",
      );
    },
  );

  it.each(["zh-CN", "en"] as const)(
    "hardens messages.html renderStaticMessages and pickMessage against malformed payloads (%s)",
    (initialLanguage) => {
      const otherLanguage = initialLanguage === "zh-CN" ? "en" : "zh-CN";
      const page = localizePage(
        rawPage,
        messagesRuntime,
        titlebarMessages,
        initialLanguage,
      );
      document.documentElement.lang = initialLanguage;
      document.documentElement.innerHTML = page;
      const msgScript = document.getElementById("linger-messages");
      expect(msgScript).not.toBeNull();
      const lookupMatch = /<script>([\s\S]*?)<\/script>/u.exec(messagesRuntime);
      expect(lookupMatch).not.toBeNull();
      const harness = new Function(
        `${lookupMatch![1]}; return { MESSAGES, pickMessage, renderStaticMessages, t };`,
      )() as {
        MESSAGES: { language: unknown; messages: unknown };
        pickMessage: (
          name: string,
          values?: Record<string, unknown>,
        ) => unknown;
        renderStaticMessages: (payload?: unknown) => boolean;
        t: (name: string) => string;
      };

      const originalMessages = harness.MESSAGES.messages;
      for (const bad of [
        null,
        123,
        otherLanguage,
        [],
        {},
        { language: 99, messages: null },
        { language: otherLanguage, messages: [] },
        { language: otherLanguage, messages: null },
        { language: otherLanguage, messages: "bad" },
        { language: "", messages: {} },
        { language: "   ", messages: {} },
      ]) {
        expect(harness.renderStaticMessages(bad)).toBe(false);
        expect(harness.MESSAGES.messages).toBe(originalMessages);
        expect(harness.MESSAGES.language).toBe(initialLanguage);
        expect(document.documentElement.lang).toBe(initialLanguage);
      }
      expect(harness.t("restore")).toBe(
        initialLanguage === "zh-CN" ? "\u8fd8\u539f" : "Restore",
      );

      harness.MESSAGES.messages = null;
      expect(() => harness.pickMessage("restore")).not.toThrow();
      expect(harness.t("restore")).toBe("restore");
    },
  );

  it.each(["zh-CN", "en"] as const)(
    "rejects non-BCP-47 language tags and empty or invalid message catalogs atomically in titlebar.html (%s)",
    (initialLanguage) => {
      const page = mountTitlebar(initialLanguage);
      const otherLanguage = initialLanguage === "zh-CN" ? "en" : "zh-CN";
      const otherMessages = resolvePageMessages(
        titlebarMessages,
        otherLanguage,
      ).messages;

      const expected =
        initialLanguage === "zh-CN"
          ? {
              restore: "\u8fd8\u539f",
              minimize: "\u6700\u5c0f\u5316",
              close: "\u5173\u95ed",
              companion: "\u79fb\u52a8\u7aef\u4f34\u4fa3",
            }
          : {
              restore: "Restore",
              minimize: "Minimize",
              close: "Close",
              companion: "Mobile Companion",
            };

      page.listener({
        platform: "linux",
        focused: true,
        maximized: true,
      });

      const badLocales: unknown[] = [
        // P1-2: non-BCP-47 POSIX tags
        { language: "zh_CN", messages: otherMessages },
        { language: "en_US", messages: otherMessages },
        { language: "not_a_locale", messages: otherMessages },
        // P1-3: empty, null-proto empty, and invalid-entry catalogs
        { language: otherLanguage, messages: {} },
        { language: otherLanguage, messages: Object.create(null) },
        { language: otherLanguage, messages: { bogus: 123 } },
        {
          language: otherLanguage,
          messages: { restore: ["zh_CN", "Restore"] },
        },
        {
          language: otherLanguage,
          messages: { restore: [otherLanguage, 42] },
        },
      ];

      for (const locale of badLocales) {
        expect(() =>
          page.listener({
            platform: "linux",
            focused: true,
            maximized: true,
            locale,
          }),
        ).not.toThrow();
        expect(document.documentElement.lang).toBe(initialLanguage);
        expect(document.getElementById("maximize")?.getAttribute("title")).toBe(
          expected.restore,
        );
        expect(
          document.getElementById("maximize")?.getAttribute("aria-label"),
        ).toBe(expected.restore);
        expect(document.getElementById("minimize")?.getAttribute("title")).toBe(
          expected.minimize,
        );
        expect(
          document.getElementById("minimize")?.getAttribute("aria-label"),
        ).toBe(expected.minimize);
        expect(document.getElementById("close")?.getAttribute("title")).toBe(
          expected.close,
        );
        expect(
          document.getElementById("close")?.getAttribute("aria-label"),
        ).toBe(expected.close);
        expect(
          document.getElementById("mobile-companion")?.getAttribute("title"),
        ).toBe(expected.companion);
        expect(
          document
            .getElementById("mobile-companion")
            ?.getAttribute("aria-label"),
        ).toBe(expected.companion);
      }

      // Valid BCP-47 tag with valid catalog still switches cleanly (and canonicalizes).
      page.listener({
        platform: "linux",
        focused: true,
        maximized: true,
        locale: {
          language: otherLanguage === "zh-CN" ? "zh-cn" : "EN",
          messages: otherMessages,
        },
      });
      expect(document.documentElement.lang).toBe(otherLanguage);
      expect(document.getElementById("maximize")?.getAttribute("title")).toBe(
        otherLanguage === "zh-CN" ? "\u8fd8\u539f" : "Restore",
      );
    },
  );

  it.each(["zh-CN", "en"] as const)(
    "guards messages.html BCP-47 tags, empty catalogs, and Intl.PluralRules/NumberFormat fallbacks (%s)",
    (initialLanguage) => {
      const otherLanguage = initialLanguage === "zh-CN" ? "en" : "zh-CN";
      const page = localizePage(
        rawPage,
        messagesRuntime,
        titlebarMessages,
        initialLanguage,
      );
      document.documentElement.lang = initialLanguage;
      document.documentElement.innerHTML = page;
      const lookupMatch = /<script>([\s\S]*?)<\/script>/u.exec(messagesRuntime);
      expect(lookupMatch).not.toBeNull();
      const harness = new Function(
        `${lookupMatch![1]}; return { MESSAGES, isValidBcp47Tag, isValidMessageCatalog, pickMessage, fillMessage, renderStaticMessages, t };`,
      )() as {
        MESSAGES: { language: unknown; messages: Record<string, unknown> };
        isValidBcp47Tag: (tag: unknown) => boolean;
        isValidMessageCatalog: (catalog: unknown) => boolean;
        pickMessage: (
          name: string,
          values?: Record<string, unknown>,
        ) => { language: string; text: string };
        fillMessage: (
          picked: { language: string; text: string },
          values?: Record<string, unknown>,
        ) => string;
        renderStaticMessages: (payload?: unknown) => boolean;
        t: (name: string, values?: Record<string, unknown>) => string;
      };

      expect(harness.isValidBcp47Tag("en")).toBe(true);
      expect(harness.isValidBcp47Tag("zh-CN")).toBe(true);
      expect(harness.isValidBcp47Tag("zh_CN")).toBe(false);
      expect(harness.isValidBcp47Tag("")).toBe(false);
      expect(harness.isValidMessageCatalog({})).toBe(false);
      expect(harness.isValidMessageCatalog(Object.create(null))).toBe(false);
      expect(harness.isValidMessageCatalog({ bogus: 123 })).toBe(false);
      expect(
        harness.isValidMessageCatalog({ restore: ["zh_CN", "Restore"] }),
      ).toBe(false);

      const originalMessages = harness.MESSAGES.messages;
      const validOther = resolvePageMessages(
        titlebarMessages,
        otherLanguage,
      ).messages;
      for (const badPayload of [
        undefined,
        { language: "zh_CN", messages: validOther },
        { language: otherLanguage, messages: {} },
        { language: otherLanguage, messages: Object.create(null) },
        { language: otherLanguage, messages: { bogus: 123 } },
      ]) {
        expect(harness.renderStaticMessages(badPayload)).toBe(false);
        expect(harness.MESSAGES.messages).toBe(originalMessages);
        expect(harness.MESSAGES.language).toBe(initialLanguage);
        expect(document.documentElement.lang).toBe(initialLanguage);
      }
      expect(
        harness.renderStaticMessages({
          language: otherLanguage === "zh-CN" ? "zh-cn" : "EN",
          messages: validOther,
        }),
      ).toBe(true);
      expect(harness.MESSAGES.language).toBe(otherLanguage);
      expect(document.documentElement.lang).toBe(otherLanguage);

      // Invalid POSIX entry language tags fall back safely in Intl.PluralRules and Intl.NumberFormat.
      harness.MESSAGES.messages = {
        items: ["zh_CN", { one: "{count} item", other: "{count} items" }],
        blocked: ["zh_CN", "{count} blocked"],
      };
      expect(() => harness.t("items", { count: 1 })).not.toThrow();
      expect(harness.t("items", { count: 1 })).toBe("1 item");
      expect(harness.t("items", { count: 5 })).toBe("5 items");
      expect(harness.t("blocked", { count: 5 })).toBe("5 blocked");
      expect(
        harness.fillMessage(
          { language: "zh_CN", text: "{count} blocked" },
          { count: 1000 },
        ),
      ).toBe("1,000 blocked");
    },
  );

  it.each(["zh-CN", "en"] as const)(
    "rejects sparse, partial, and prototype-key catalogs and hardens fillMessage interpolation (%s)",
    (initialLanguage) => {
      const otherLanguage = initialLanguage === "zh-CN" ? "en" : "zh-CN";
      const page = localizePage(
        rawPage,
        messagesRuntime,
        titlebarMessages,
        initialLanguage,
      );
      document.documentElement.lang = initialLanguage;
      document.documentElement.innerHTML = page;
      const lookupMatch = /<script>([\s\S]*?)<\/script>/u.exec(messagesRuntime);
      expect(lookupMatch).not.toBeNull();
      const harness = new Function(
        `${lookupMatch![1]}; return { MESSAGES, isValidMessageCatalog, fillMessage, renderStaticMessages, t };`,
      )() as {
        MESSAGES: { language: unknown; messages: Record<string, unknown> };
        isValidMessageCatalog: (catalog: unknown) => boolean;
        fillMessage: (
          picked: { language: string; text: string },
          values?: Record<string, unknown>,
        ) => string;
        renderStaticMessages: (payload?: unknown) => boolean;
        t: (name: string, values?: Record<string, unknown>) => string;
      };

      const validOther = resolvePageMessages(
        titlebarMessages,
        otherLanguage,
      ).messages;
      const partialMissingOne = { ...validOther } as Record<string, unknown>;
      delete partialMissingOne.restore;

      const protoOnly = JSON.parse(
        `{"__proto__":["${otherLanguage}","x"],"constructor":["${otherLanguage}","x"]}`,
      ) as Record<string, unknown>;
      const fullWithProto = JSON.parse(
        JSON.stringify(validOther).replace(
          /^\{/u,
          `{"__proto__":["${otherLanguage}","x"],`,
        ),
      ) as Record<string, unknown>;
      const fullWithConstructor = { ...validOther } as Record<string, unknown>;
      Object.defineProperty(fullWithConstructor, "constructor", {
        value: [otherLanguage, "x"],
        enumerable: true,
      });
      const fullWithPrototype = {
        ...validOther,
        prototype: [otherLanguage, "x"],
      };

      const originalMessages = harness.MESSAGES.messages;
      const badCatalogs: unknown[] = [
        { bogusKey: [otherLanguage, "x"] },
        partialMissingOne,
        protoOnly,
        fullWithProto,
        fullWithConstructor,
        fullWithPrototype,
      ];

      for (const catalog of badCatalogs) {
        expect(harness.isValidMessageCatalog(catalog)).toBe(false);
        expect(
          harness.renderStaticMessages({
            language: otherLanguage,
            messages: catalog,
          }),
        ).toBe(false);
        expect(harness.MESSAGES.messages).toBe(originalMessages);
        expect(harness.MESSAGES.language).toBe(initialLanguage);
        expect(document.documentElement.lang).toBe(initialLanguage);
      }

      // Valid full catalog switches cleanly and installs a clean null-prototype copy.
      expect(
        harness.renderStaticMessages({
          language: otherLanguage,
          messages: validOther,
        }),
      ).toBe(true);
      expect(harness.MESSAGES.language).toBe(otherLanguage);
      expect(document.documentElement.lang).toBe(otherLanguage);
      expect(Object.getPrototypeOf(harness.MESSAGES.messages)).toBeNull();
      expect(harness.t("restore")).toBe(
        otherLanguage === "zh-CN" ? "\u8fd8\u539f" : "Restore",
      );

      // fillMessage uses own-property lookup and safely stringifies hostile objects / Symbols.
      expect(
        harness.fillMessage(
          { language: "en", text: "{toString} {constructor} {__proto__}" },
          {},
        ),
      ).toBe("{toString} {constructor} {__proto__}");
      const noToString = { toString: null };
      const nullPrimitive = { toString: null, valueOf: null };
      const nullProto = Object.create(null) as Record<string, unknown>;
      for (const hostile of [
        noToString,
        nullPrimitive,
        nullProto,
        Symbol("token"),
      ]) {
        expect(() =>
          harness.fillMessage(
            { language: "en", text: "Value: {val}" },
            { val: hostile },
          ),
        ).not.toThrow();
      }

      // Hostile TOCTOU getters that pass first read and throw or mutate on second read
      // must leave MESSAGES.language, MESSAGES.messages, and <html lang> completely unchanged.
      const prevLanguage = harness.MESSAGES.language;
      const prevMessages = harness.MESSAGES.messages;
      const prevDocLang = document.documentElement.lang;
      const targetLanguage = prevLanguage === "zh-CN" ? "en" : "zh-CN";
      const targetCatalog = resolvePageMessages(
        titlebarMessages,
        targetLanguage,
      ).messages;

      let payloadMessagesReads = 0;
      const throwingPayload: Record<string, unknown> = {
        language: targetLanguage,
      };
      Object.defineProperty(throwingPayload, "messages", {
        enumerable: true,
        get() {
          payloadMessagesReads += 1;
          if (payloadMessagesReads === 1) return targetCatalog;
          throw new Error("getter exploded on clone");
        },
      });
      expect(harness.renderStaticMessages(throwingPayload)).toBe(false);
      expect(harness.MESSAGES.language).toBe(prevLanguage);
      expect(harness.MESSAGES.messages).toBe(prevMessages);
      expect(document.documentElement.lang).toBe(prevDocLang);

      let entryReads = 0;
      const throwingEntryCatalog = { ...targetCatalog } as Record<
        string,
        unknown
      >;
      Object.defineProperty(throwingEntryCatalog, "restore", {
        enumerable: true,
        get() {
          entryReads += 1;
          if (entryReads <= 2) return targetCatalog.restore;
          throw new Error("entry getter exploded on clone");
        },
      });
      expect(
        harness.renderStaticMessages({
          language: targetLanguage,
          messages: throwingEntryCatalog,
        }),
      ).toBe(false);
      expect(harness.MESSAGES.language).toBe(prevLanguage);
      expect(harness.MESSAGES.messages).toBe(prevMessages);
      expect(document.documentElement.lang).toBe(prevDocLang);

      let mutatingEntryReads = 0;
      const mutatingEntryCatalog = { ...targetCatalog } as Record<
        string,
        unknown
      >;
      Object.defineProperty(mutatingEntryCatalog, "restore", {
        enumerable: true,
        get() {
          mutatingEntryReads += 1;
          if (mutatingEntryReads <= 2) return targetCatalog.restore;
          return [targetLanguage, 12345];
        },
      });
      expect(
        harness.renderStaticMessages({
          language: targetLanguage,
          messages: mutatingEntryCatalog,
        }),
      ).toBe(false);
      expect(harness.MESSAGES.language).toBe(prevLanguage);
      expect(harness.MESSAGES.messages).toBe(prevMessages);
      expect(document.documentElement.lang).toBe(prevDocLang);
    },
  );
});

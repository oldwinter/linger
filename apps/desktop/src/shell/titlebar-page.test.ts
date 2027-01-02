// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { localizePage } from "../i18n/page.js";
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
        renderStaticMessages: (payload?: unknown) => void;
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
        expect(() => harness.renderStaticMessages(bad)).not.toThrow();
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
});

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
});

// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { localizePage } from "../i18n/page.js";
import {
  buildColdStartRecoveryState,
  embedColdStartRecoveryPayload,
  type ColdStartRecoveryState,
  type RecoveryShellTheme,
} from "../main/cold-start-recovery-lingerx.js";
import { startupRecoveryMessages } from "./startup-recovery-lingerx.messages.js";

const shellDir = path.dirname(fileURLToPath(import.meta.url));
const rawHtml = readFileSync(
  path.join(shellDir, "startup-recovery-lingerx.html"),
  "utf8",
);
const runtimeHtml = readFileSync(path.join(shellDir, "messages.html"), "utf8");

const FORBIDDEN_PRIMARY_JARGON = [
  /postgresql/i,
  /\bmigrations?\b/i,
  /installer_resume/i,
  /\bstdout\b/i,
  /\bstderr\b/i,
  /\blocalhost\b/i,
  /127\.0\.0\.1/,
  /\bteamhub\b/i,
  /\bdaemon\b/i,
];

function mountRecoveryPage(options: {
  readonly language: "en" | "zh-CN";
  readonly state: ColdStartRecoveryState;
  readonly theme?: RecoveryShellTheme;
}) {
  const token = "a".repeat(64);
  const localized = localizePage(
    rawHtml,
    runtimeHtml,
    startupRecoveryMessages,
    options.language,
  );
  const fullHtml = embedColdStartRecoveryPayload(localized, {
    token,
    state: options.state,
    theme: options.theme ?? "dark",
    platform: "darwin",
  });

  document.documentElement.innerHTML = fullHtml;
  document.documentElement.lang = options.language;
  if (options.theme && options.theme !== "system") {
    document.documentElement.setAttribute("data-theme", options.theme);
  } else {
    document.documentElement.removeAttribute("data-theme");
  }

  const submitted: Array<{ action: string; fields: Record<string, string> }> =
    [];
  const formProto = window.HTMLFormElement.prototype;
  const submitSpy = vi.spyOn(formProto, "submit").mockImplementation(function (
    this: HTMLFormElement,
  ) {
    const fields: Record<string, string> = {};
    for (const input of this.querySelectorAll("input")) {
      fields[input.name] = input.value;
    }
    submitted.push({ action: this.action, fields });
  });

  const scripts = [...document.querySelectorAll("script:not([type])")];
  for (const script of scripts) {
    new Function(script.textContent ?? "")();
  }

  return {
    token,
    submitted,
    cleanup: () => {
      submitSpy.mockRestore();
    },
  };
}

describe("startup-recovery-lingerx.html (standalone recovery shell page)", () => {
  it.each(["zh-CN", "en"] as const)(
    "renders %s timeout failure with zero developer jargon in primary copy and keeps diagnostics collapsed by default",
    (language) => {
      const state = buildColdStartRecoveryState({
        phase: "failed",
        metadata: {
          stage: "services",
          substep: "postgres_isready",
          elapsedMs: 15_004,
          timeoutMs: 15_000,
          causeCode: "COMMAND_TIMEOUT",
          retryable: true,
        },
        attempt: 1,
        maxAutoAttempts: 3,
        now: new Date("2026-12-22T06:51:49.000Z"),
      });

      const page = mountRecoveryPage({ language, state, theme: "light" });
      try {
        const primaryCopy = [
          document.getElementById("status-badge")?.textContent ?? "",
          document.getElementById("title")?.textContent ?? "",
          document.getElementById("desc")?.textContent ?? "",
          document.getElementById("safe-strip")?.textContent ?? "",
          document.getElementById("retry-btn")?.textContent ?? "",
        ].join("\n");

        expect(primaryCopy.trim().length).toBeGreaterThan(20);
        for (const pattern of FORBIDDEN_PRIMARY_JARGON) {
          expect(primaryCopy).not.toMatch(pattern);
        }

        // Diagnostics drawer starts collapsed and expands on click to reveal sanitized summary.
        const disclosure = document.getElementById("disclosure")!;
        const toggleBtn = document.getElementById("disclosure-btn")!;
        expect(disclosure.dataset.open).toBe("false");
        expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

        toggleBtn.click();
        expect(disclosure.dataset.open).toBe("true");
        expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
        expect(document.getElementById("kv-stage")?.textContent).toBe(
          "services",
        );
        expect(document.getElementById("kv-substep")?.textContent).toBe(
          "postgres_isready",
        );
        expect(document.getElementById("kv-code")?.textContent).toBe(
          "COMMAND_TIMEOUT",
        );
        expect(document.getElementById("diag-pre")?.textContent).toContain(
          "substep=postgres_isready",
        );
      } finally {
        page.cleanup();
      }
    },
  );

  it("deduplicates rapid Retry clicks client-side and supports live state updates to exhausted and retrying", () => {
    const state = buildColdStartRecoveryState({
      phase: "failed",
      metadata: {
        stage: "services",
        substep: "postgres_isready",
        causeCode: "COMMAND_TIMEOUT",
        retryable: true,
      },
      attempt: 1,
      maxAutoAttempts: 3,
    });

    const page = mountRecoveryPage({ language: "zh-CN", state, theme: "dark" });
    try {
      const retryBtn = document.getElementById(
        "retry-btn",
      ) as HTMLButtonElement;
      expect(retryBtn.disabled).toBe(false);

      // Click 5 times rapidly -> strictly 1 POST to /startup-recovery/retry with valid token.
      for (let i = 0; i < 5; i += 1) retryBtn.click();
      expect(page.submitted).toHaveLength(1);
      expect(page.submitted[0]).toEqual({
        action: "app://shell/startup-recovery/retry",
        fields: { token: page.token },
      });
      expect(retryBtn.disabled).toBe(true);
      expect(retryBtn.getAttribute("aria-busy")).toBe("true");
      expect(
        document.getElementById("emblem-clock")?.hasAttribute("hidden"),
      ).toBe(true);
      expect(
        document.getElementById("emblem-alert")?.hasAttribute("hidden"),
      ).toBe(true);
      expect(
        document.getElementById("emblem-spinner")?.hasAttribute("hidden"),
      ).toBe(false);

      // Main process pushes exhausted state -> re-enables manual retry cleanly.
      const exhausted = buildColdStartRecoveryState({
        phase: "exhausted",
        metadata: {
          stage: "services",
          substep: "postgres_isready",
          causeCode: "COMMAND_TIMEOUT",
          retryable: true,
        },
        attempt: 3,
        maxAutoAttempts: 3,
      });
      (
        window as unknown as {
          __lingerUpdateColdStartRecovery: (s: ColdStartRecoveryState) => void;
        }
      ).__lingerUpdateColdStartRecovery(exhausted);

      expect(retryBtn.disabled).toBe(false);
      expect(document.getElementById("card")?.dataset.phase).toBe("exhausted");
      expect(document.getElementById("card")?.dataset.tone).toBe("danger");
      expect(
        document.getElementById("emblem-clock")?.hasAttribute("hidden"),
      ).toBe(true);
      expect(
        document.getElementById("emblem-alert")?.hasAttribute("hidden"),
      ).toBe(false);
      expect(
        document.getElementById("emblem-spinner")?.hasAttribute("hidden"),
      ).toBe(true);
      expect(document.getElementById("kv-attempt")?.textContent).toBe("3 / 3");

      // Theme updates live without reload.
      (
        window as unknown as {
          __lingerSetColdStartTheme: (t: RecoveryShellTheme) => void;
        }
      ).__lingerSetColdStartTheme("black");
      expect(document.documentElement.getAttribute("data-theme")).toBe("black");
    } finally {
      page.cleanup();
    }
  });

  it("has zero external network references and works completely offline via app://shell", () => {
    expect(rawHtml).toContain("default-src 'none'");
    expect(rawHtml).not.toMatch(/https?:\/\//i);
    expect(rawHtml).not.toContain("127.0.0.1");
    expect(rawHtml).not.toContain("localhost");
  });
});

import { describe, expect, it } from "vitest";

import { evaluatePrivacyGuard } from "./privacy-exclusions.js";
import type { ActiveWindowInfo } from "./types.js";

function win(overrides: Partial<ActiveWindowInfo> = {}): ActiveWindowInfo {
  return {
    windowId: "w-1",
    appName: "Visual Studio Code",
    windowTitle: "architecture.md — linger",
    ...overrides,
  };
}

const activeGuard = {
  enabled: true,
  paused: false,
  exclusions: {
    blockedApps: ["Signal", "Obsidian"],
    blockedTitlePatterns: ["confidential", "/HR-[0-9]{4}/"],
  },
};

describe("privacy-exclusions", () => {
  it("blocks capture whenever disabled or paused", () => {
    expect(
      evaluatePrivacyGuard(win(), { ...activeGuard, enabled: false }),
    ).toMatchObject({ allowed: false, reason: "disabled" });

    expect(
      evaluatePrivacyGuard(win(), { ...activeGuard, paused: true }),
    ).toMatchObject({ allowed: false, reason: "paused" });
  });

  it("hard-blocks password managers by app name or bundle ID", () => {
    expect(
      evaluatePrivacyGuard(
        win({ appName: "1Password", windowTitle: "All Vaults" }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_app" });

    expect(
      evaluatePrivacyGuard(
        win({ appName: "Bitwarden", windowTitle: "Vault" }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_app" });

    expect(
      evaluatePrivacyGuard(
        win({
          appName: "System Tool",
          bundleId: "com.apple.keychainaccess",
          windowTitle: "login",
        }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_app" });
  });

  it("hard-blocks incognito/private browser windows and banking/auth titles", () => {
    expect(
      evaluatePrivacyGuard(
        win({
          appName: "Google Chrome",
          windowTitle: "New Tab - Incognito",
        }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_private_window" });

    expect(
      evaluatePrivacyGuard(
        win({
          appName: "Safari",
          windowTitle: "Research",
          isPrivate: true,
        }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_private_window" });

    expect(
      evaluatePrivacyGuard(
        win({
          appName: "Google Chrome",
          windowTitle: "Chase Online Banking — Checking Account",
        }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_sensitive_title" });

    expect(
      evaluatePrivacyGuard(
        win({
          appName: "Safari",
          windowTitle: "Sign In — Enter Password",
        }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_sensitive_title" });
  });

  it("enforces user-editable blocked apps and substring/regex title patterns", () => {
    expect(
      evaluatePrivacyGuard(
        win({ appName: "Signal", windowTitle: "Direct Message" }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "user_blocked_app" });

    expect(
      evaluatePrivacyGuard(
        win({
          appName: "Preview",
          windowTitle: "Q4 Confidential Roadmap.pdf",
        }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "user_blocked_title" });

    expect(
      evaluatePrivacyGuard(
        win({
          appName: "Google Chrome",
          windowTitle: "Ticket HR-2048 Review",
        }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "user_blocked_title" });

    expect(evaluatePrivacyGuard(win(), activeGuard)).toEqual({ allowed: true });
  });
});

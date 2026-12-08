import { describe, expect, it } from "vitest";

import { evaluatePrivacyGuard, isSafeUserRegex } from "./privacy-exclusions.js";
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

  it("fails closed on missing metadata and blocks Unicode/zero-width/CJK/SSH/secret/banking bypasses", () => {
    // Missing app identity fails closed instead of silently allowing capture.
    expect(
      evaluatePrivacyGuard(
        win({ appName: "   ", bundleId: undefined, windowTitle: "Untitled" }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "missing_metadata" });

    // Fullwidth NFKC and zero-width/bidi obfuscation cannot bypass password-manager or private blocks.
    expect(
      evaluatePrivacyGuard(
        win({ appName: "１Ｐａｓｓｗｏｒｄ", windowTitle: "Vault" }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_app" });

    expect(
      evaluatePrivacyGuard(
        win({ appName: "1\u200bPass\u202eword", windowTitle: "Vault" }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_app" });

    expect(
      evaluatePrivacyGuard(
        win({
          appName: "\u94a5\u5319\u4e32\u8bbf\u95ee", // zh-Hans: Keychain Access
          windowTitle: "\u767b\u5f55", // zh-Hans: login
        }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_app" });

    expect(
      evaluatePrivacyGuard(
        win({ appName: "Google Chrome", windowTitle: "Tab - In\u200bcognito" }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_private_window" });

    expect(
      evaluatePrivacyGuard(
        win({
          appName: "Safari",
          windowTitle: "\u65b0\u6807\u7b7e\u9875 - \u65e0\u75d5\u6d4f\u89c8", // zh-Hans: New Tab - Incognito
        }),
        activeGuard,
      ),
    ).toMatchObject({ allowed: false, reason: "builtin_private_window" });

    // Terminal .env / SSH key / secret & localized banking titles are hard-blocked.
    for (const sensitiveTitle of [
      "vim .env.production — zsh",
      "ssh ops@prod-bastion — cat ~/.ssh/id_ed25519",
      "KUBECONFIG=/tmp/prod — iTerm2",
      "\u62db\u5546\u94f6\u884c \u7f51\u4e0a\u94f6\u884c \u652f\u4ed8\u5bc6\u7801", // zh-Hans: Online banking payment password
    ]) {
      expect(
        evaluatePrivacyGuard(
          win({ appName: "Terminal", windowTitle: sensitiveTitle }),
          activeGuard,
        ),
        sensitiveTitle,
      ).toMatchObject({ allowed: false, reason: "builtin_sensitive_title" });
    }
  });

  it("rejects catastrophic ReDoS user regex patterns cleanly without hanging", () => {
    const evilPatterns = [
      "/((a+))+$/",
      "/(a|aa)+$/",
      "/(a{1,5})+$/",
      "/(a+)\\1+$/",
      "/(a+)(a+)b/",
      "/.*a.*a.*b/",
      "/.*a.*a.*a.*a.*b/",
      "/a{0,32}a{0,32}a{0,32}a{0,32}a{0,32}b/",
      "/a{0,100}b/",
      `/${"a?".repeat(32)}${"a".repeat(32)}b/`,
      `/${"a{0,32}".repeat(4)}${"a?".repeat(6)}b/`,
      `/((a)?){32}b/`,
      `/((a{0,1})){32}b/`,
      `/${"(a|a)".repeat(20)}b/`,
      "/a.*a.*b/",
      "/a.*a{0,15}b/",
      "/(((a{32}){32}){32})/",
      "/foo/g",
    ];
    for (const raw of evilPatterns) {
      const m = /^\/(.+)\/[gimsuy]*$/.exec(raw)!;
      if (raw !== "/foo/g") {
        expect(isSafeUserRegex(m[1]!), raw).toBe(false);
      }
    }
    // Common legitimate regexes remain accepted.
    for (const safe of [
      "HR-[0-9]{4}",
      "(ERR|FATAL)_[0-9]{3}",
      "v?\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}",
      "(?:err|fatal).*timeout",
      "(?<kind>WARN|ERR)_\\d{2}",
    ]) {
      expect(isSafeUserRegex(safe), safe).toBe(true);
    }
    const startMs = Date.now();
    const verdict = evaluatePrivacyGuard(
      win({
        appName: "Notes",
        windowTitle: `${"a".repeat(200)}!`,
      }),
      {
        enabled: true,
        paused: false,
        exclusions: {
          blockedApps: [],
          blockedTitlePatterns: evilPatterns,
        },
      },
    );
    expect(verdict).toEqual({ allowed: true });
    expect(Date.now() - startMs).toBeLessThan(200);
  });
});

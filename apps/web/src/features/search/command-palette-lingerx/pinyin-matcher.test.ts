import { describe, expect, it } from "vitest";

import { buildSearchCommands, buildSearchPlaces } from "../global-search-model";
import { buildDerivedSettingsPlaces } from "./derived-settings-places";
import {
  containsCjkHan,
  matchesMultiTokenQuery,
  meetsBackendQueryLength,
  tokenizeSearchQuery,
  toPinyinInitials,
} from "./pinyin-matcher";

const TENANT = "tenant-test";

describe("command-palette-lingerx pinyin and multi-token matcher", () => {
  it("matches space-separated multi-token queries across bilingual fields", () => {
    expect(
      matchesMultiTokenQuery("dark \u4e3b\u9898", [
        "Toggle appearance (Dark / Light / Black)",
        "\u5207\u6362\u5916\u89c2",
        "\u4e3b\u9898",
      ]),
    ).toBe(true);

    expect(
      matchesMultiTokenQuery("\u8bed\u97f3 \u8bbe\u7f6e", [
        "Voice",
        "Settings",
        "\u8bed\u97f3",
        "\u8bbe\u7f6e",
      ]),
    ).toBe(true);

    // Full-width ideographic space separator also splits tokens.
    expect(
      matchesMultiTokenQuery("dark\u3000\u4e3b\u9898", [
        "Dark mode",
        "\u4e3b\u9898",
      ]),
    ).toBe(true);

    // Fails when any token is missing.
    expect(
      matchesMultiTokenQuery("dark \u97f3\u9891", [
        "Toggle appearance (Dark / Light / Black)",
        "\u4e3b\u9898",
      ]),
    ).toBe(false);
  });

  it("extracts pinyin initials for dynamic Chinese room, helper, and settings names", () => {
    expect(toPinyinInitials("\u98de\u884c\u6a21\u5f0f")).toBe("fxms");
    expect(toPinyinInitials("\u7edf\u4e00\u7f51\u5173")).toBe("tywg");
    expect(toPinyinInitials("\u4ea7\u54c1\u7814\u53d1\u7fa4")).toBe("cpyfq");
    expect(toPinyinInitials("\u8d22\u52a1\u62a5\u9500\u52a9\u624b")).toBe(
      "cwbxzs",
    );

    expect(matchesMultiTokenQuery("fxms", ["\u98de\u884c\u6a21\u5f0f"])).toBe(
      true,
    );
    expect(
      matchesMultiTokenQuery("cpyfq", ["\u4ea7\u54c1\u7814\u53d1\u7fa4"]),
    ).toBe(true);
    expect(
      matchesMultiTokenQuery("cwbxzs", [
        "\u8d22\u52a1\u62a5\u9500\u52a9\u624b",
      ]),
    ).toBe(true);
  });

  it("allows 1-character CJK Han backend queries while keeping ASCII gated at >= 2 chars", () => {
    for (const han of ["\u7a0e", "\u62a5", "\u836f", "\u4f1a"]) {
      expect(containsCjkHan(han)).toBe(true);
      expect(meetsBackendQueryLength(han, 2)).toBe(true);
    }

    for (const shortAscii of ["", " ", "a", "j", "9"]) {
      expect(containsCjkHan(shortAscii)).toBe(false);
      expect(meetsBackendQueryLength(shortAscii, 2)).toBe(false);
    }

    expect(meetsBackendQueryLength("je", 2)).toBe(true);
    expect(meetsBackendQueryLength("ai", 2)).toBe(true);
  });

  it("handles UTF-16 non-BMP emoji surrogate pairs safely", () => {
    const emojiText =
      "\ud83d\ude80 \ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67\u200d\ud83d\udc66 \u4ea7\u54c1\u7814\u53d1\u7fa4 \ud840\udc00";
    expect(toPinyinInitials(emojiText)).toBe("cpyfq");
    expect(matchesMultiTokenQuery("cpyfq", [emojiText])).toBe(true);
    expect(matchesMultiTokenQuery("\ud83d\ude80", [emojiText])).toBe(true);
    expect(containsCjkHan("\ud840\udc00")).toBe(true);
    expect(containsCjkHan("\ud83d\ude80")).toBe(false);
  });

  it("stays strictly O(n) under 50ms on 50,000-character adversarial inputs", () => {
    const hugeRepeatedTokens = "a ".repeat(25_000);
    const hugeCjkCandidate = "\u4ea7\u54c1\u7814\u53d1\u7fa4".repeat(10_000);
    const hugeAsciiQuery = `${"x".repeat(49_990)} needle`;

    const started = performance.now();
    expect(tokenizeSearchQuery(hugeRepeatedTokens)).toEqual(["a"]);
    expect(matchesMultiTokenQuery(hugeRepeatedTokens, ["alpha"])).toBe(true);
    expect(matchesMultiTokenQuery("cpyfq", [hugeCjkCandidate])).toBe(true);
    expect(matchesMultiTokenQuery(hugeAsciiQuery, [hugeCjkCandidate])).toBe(
      false,
    );
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(50);
  });
});

describe("command-palette-lingerx dynamic settings derivation", () => {
  it("derives all missing settings pages with zero duplicates and respects desktop, mode, module, and RBAC gates", () => {
    const existingPlaces = buildSearchPlaces(TENANT);
    const existingCommands = buildSearchCommands(TENANT);
    const existingCommandPaths = new Set(
      existingCommands.flatMap((c) => (c.path ? [c.path] : [])),
    );

    const desktopExpert = buildDerivedSettingsPlaces({
      existingCommandPaths,
      existingPlaces,
      isDesktop: true,
      isSimpleMode: false,
      showEnterprise: true,
      tenantId: TENANT,
    });
    const desktopPaths = desktopExpert.map((place) => place.path);
    expect(new Set(desktopPaths).size).toBe(desktopPaths.length);

    // Must not duplicate already indexed settings paths.
    for (const existing of existingPlaces) {
      expect(desktopPaths).not.toContain(existing.path);
    }
    for (const cmdPath of existingCommandPaths) {
      expect(desktopPaths).not.toContain(cmdPath);
    }

    // Must include consolidated settings pages & sub-routes.
    const expectedDerivedPaths = [
      `/t/${TENANT}/settings/models?tab=gateway`,
      `/t/${TENANT}/settings/skills`,
      `/t/${TENANT}/settings/tools`,
      `/t/${TENANT}/settings/channels`,
      `/t/${TENANT}/settings/companion`,
      `/t/${TENANT}/settings/trust-network`,
      `/t/${TENANT}/settings/point-chat`,
      `/t/${TENANT}/settings/enterprise?tab=team-bots`,
      `/t/${TENANT}/settings/enterprise`,
      `/t/${TENANT}/settings/system?tab=network`,
      `/t/${TENANT}/settings/system?tab=network#action-receipts`,
    ];
    for (const path of expectedDerivedPaths) {
      expect(desktopPaths).toContain(path);
    }

    // Combined places include MCP and active Tools sub-pages without duplicating them.
    const combinedPaths = [
      ...existingPlaces.map((p) => p.path),
      ...desktopPaths,
    ];
    expect(combinedPaths).toContain(`/t/${TENANT}/settings/mcp`);
    expect(combinedPaths).toContain(
      `/t/${TENANT}/settings/tools/knowledge-vaults`,
    );
    expect(combinedPaths).not.toContain(`/t/${TENANT}/settings/tools/browser`);
    expect(
      combinedPaths.filter((p) => p === `/t/${TENANT}/settings/mcp`),
    ).toHaveLength(1);

    // Web hides desktopOnly point-chat; non-enterprise hides enterprise and team-bots.
    const webExpert = buildDerivedSettingsPlaces({
      existingCommandPaths,
      existingPlaces,
      isDesktop: false,
      isSimpleMode: false,
      showEnterprise: false,
      tenantId: TENANT,
    });
    expect(webExpert.map((p) => p.path)).not.toContain(
      `/t/${TENANT}/settings/point-chat`,
    );
    expect(webExpert.map((p) => p.path)).not.toContain(
      `/t/${TENANT}/settings/enterprise`,
    );
    expect(webExpert.map((p) => p.path)).not.toContain(
      `/t/${TENANT}/settings/enterprise?tab=team-bots`,
    );

    // Active tools sub-pages remain derived cleanly and retired panels never appear.
    const activeToolsOnly = buildDerivedSettingsPlaces({
      existingPlaces: [],
      isDesktop: true,
      isSimpleMode: false,
      tenantId: TENANT,
    });
    expect(activeToolsOnly.map((p) => p.path)).not.toContain(
      `/t/${TENANT}/settings/tools/connectors`,
    );
    expect(activeToolsOnly.map((p) => p.path)).toContain(
      `/t/${TENANT}/settings/tools/knowledge-vaults`,
    );
    expect(activeToolsOnly.map((p) => p.path)).toContain(
      `/t/${TENANT}/settings/tools/cli-tools`,
    );
    expect(activeToolsOnly.map((p) => p.path)).toContain(
      `/t/${TENANT}/apps?tab=web-search`,
    );

    // When external-connectors is disabled, Web Search falls back to /settings/tools/web-search.
    const connectorsDisabled = buildDerivedSettingsPlaces({
      existingPlaces: [],
      isCoreModuleEnabled: (id) => id !== "external-connectors",
      isDesktop: true,
      isSimpleMode: false,
      tenantId: TENANT,
    });
    expect(connectorsDisabled.map((p) => p.path)).toContain(
      `/t/${TENANT}/settings/tools/web-search`,
    );
    expect(connectorsDisabled.map((p) => p.path)).not.toContain(
      `/t/${TENANT}/apps?tab=web-search`,
    );

    // Simple Mode retains Channels essential and suppresses expert settings.
    const simpleMode = buildDerivedSettingsPlaces({
      existingCommandPaths,
      existingPlaces,
      isDesktop: true,
      isSimpleMode: true,
      showEnterprise: true,
      tenantId: TENANT,
    });
    expect(simpleMode.map((p) => p.path)).toEqual([
      `/t/${TENANT}/settings/channels`,
    ]);
  });
});

import { describe, expect, it } from "vitest";

import {
  assertValidChannelBinding,
  buildPairedChannelTargets,
  hasRenderablePairingChallenge,
  isRejectedPairingLink,
  isRenderableQrValue,
  isValidChannelBinding,
  isValidChannelConfigureResponse,
  isValidChannelPairingSession,
  normalizeCapabilities,
  normalizeChannelBindings,
  normalizeChannelPlugins,
  normalizeSupportedProviders,
  normalizeTrimmedString,
  safePairingLink,
  safePairingOptions,
} from "./channel-payload-guards";

describe("channel-payload-guards", () => {
  it("normalizes arbitrary wire values to trimmed strings safely", () => {
    expect(normalizeTrimmedString("  bot_user  ")).toBe("bot_user");
    expect(normalizeTrimmedString("   ")).toBe("");
    expect(normalizeTrimmedString("")).toBe("");
    expect(normalizeTrimmedString(null)).toBe("");
    expect(normalizeTrimmedString(undefined)).toBe("");
    expect(normalizeTrimmedString(42)).toBe("");
    expect(normalizeTrimmedString({ bad: 1 })).toBe("");
    expect(normalizeTrimmedString({ toString: null })).toBe("");
    expect(normalizeTrimmedString(Object.create(null))).toBe("");
  });

  it("normalizes capabilities only from arrays of non-empty strings", () => {
    expect(normalizeCapabilities(["text", "", null, 42, "image"])).toEqual([
      "text",
      "image",
    ]);
    expect(normalizeCapabilities("text")).toBeUndefined();
    expect(normalizeCapabilities({})).toBeUndefined();
    expect(normalizeCapabilities(null)).toBeUndefined();
  });

  it("filters non-string supported providers", () => {
    expect(
      normalizeSupportedProviders([null, 123, "", "  ", "wechat", "telegram"]),
    ).toEqual(["wechat", "telegram"]);
    expect(normalizeSupportedProviders({})).toEqual([]);
  });

  it("filters malformed plugins and normalizes non-array capabilities", () => {
    expect(normalizeChannelPlugins({})).toEqual([]);
    expect(
      normalizeChannelPlugins([
        null,
        123,
        {},
        { id: "wechat", name: "WeChat", capabilities: "text" },
        { id: "sample", capabilities: ["text", null, "file"] },
      ]),
    ).toEqual([
      { id: "wechat", name: "WeChat", capabilities: undefined },
      { id: "sample", name: "sample", capabilities: ["text", "file"] },
    ]);
  });

  it("filters malformed bindings lacking a string provider", () => {
    expect(normalizeChannelBindings({})).toEqual([]);
    expect(
      normalizeChannelBindings([
        null,
        {},
        { provider: 123 },
        { id: "b1", provider: "wechat", enabled: true },
      ]),
    ).toEqual([{ id: "b1", provider: "wechat", enabled: true }]);
  });

  it("builds targets without throwing on null computers, plugins, or channels", () => {
    const targets = buildPairedChannelTargets({
      dataPresent: true,
      isPending: false,
      supportedProviders: ["wechat"],
      plugins: [{ id: "wechat", name: "WeChat", capabilities: undefined }],
      bindings: [
        {
          id: "b_offline",
          provider: "plugin.local.offline",
          enabled: false,
          runtime_status: "disconnected",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
      computers: [
        null,
        "bad",
        {
          computer_id: "comp_1",
          status: "online",
          local_plugins: [
            null,
            { id: "p_bad", fingerprint: "fp1", enabled: true, channels: "bad" },
            {
              id: "p_ok",
              fingerprint: "fp2",
              enabled: true,
              channels: [
                null,
                {
                  id: "chat",
                  name: "Demo Chat",
                  status: "pairable",
                  capabilities: "text",
                },
              ],
            },
          ],
        },
      ],
      dedicatedProviders: new Set(["telegram"]),
      openParam: undefined,
      pinnedComputerId: null,
      resolveChannelName: (_provider, fallback) => fallback,
      canPairLocalChannel: (_plugin, channel) => channel.status === "pairable",
    });

    expect(Array.from(targets.keys())).toEqual([
      "wechat",
      "plugin.p_ok.chat",
      "plugin.local.offline",
    ]);
    expect(targets.get("plugin.p_ok.chat")?.capabilities).toEqual(["text"]);
  });

  it("applies per-package local execution exceptions when unverified plugins are globally disabled", () => {
    const targets = buildPairedChannelTargets({
      dataPresent: true,
      isPending: false,
      supportedProviders: [],
      plugins: [],
      bindings: [],
      computers: [
        {
          computer_id: "comp_1",
          status: "online",
          allow_unverified_plugins: false,
          local_plugins: [
            {
              id: "blocked_local",
              source: "local",
              fingerprint: "fp_blocked",
              enabled: true,
              channels: [{ id: "chat", name: "Blocked", status: "pairable" }],
            },
            {
              id: "approved_marketplace",
              source: "local",
              allow_unverified: true,
              fingerprint: "fp_approved",
              enabled: true,
              channels: [{ id: "chat", name: "Approved", status: "pairable" }],
            },
          ],
        },
      ],
      dedicatedProviders: new Set(),
      openParam: undefined,
      pinnedComputerId: null,
      resolveChannelName: (_provider, fallback) => fallback,
      canPairLocalChannel: (_plugin, channel) => channel.status === "pairable",
    });

    expect(Array.from(targets.keys())).toEqual([
      "plugin.approved_marketplace.chat",
    ]);
  });

  it("requires valid binding.id on /config responses when no existing binding is present", () => {
    expect(
      isValidChannelConfigureResponse({ pairing_code: "ABC123" }, false),
    ).toBe(false);
    expect(
      isValidChannelConfigureResponse(
        { binding: { id: "   " }, pairing_code: "ABC123" },
        false,
      ),
    ).toBe(false);
    expect(
      isValidChannelConfigureResponse(
        { binding: { id: "imc_1" }, pairing_code: null },
        false,
      ),
    ).toBe(true);
    expect(
      isValidChannelConfigureResponse({ pairing_code: "ABC123" }, true),
    ).toBe(true);
    expect(
      isValidChannelConfigureResponse(
        { binding: { id: "" }, pairing_code: "ABC123" },
        true,
      ),
    ).toBe(false);
  });

  it("validates PATCH IMChannelBinding payloads strictly", () => {
    const valid = {
      id: "imc_1",
      provider: "discord",
      enabled: false,
      runtime_status: "disconnected",
    };
    expect(isValidChannelBinding(valid)).toBe(true);
    expect(assertValidChannelBinding(valid)).toEqual(valid);
    expect(
      isValidChannelBinding(valid, {
        expectedProvider: "discord",
        expectedEnabled: false,
      }),
    ).toBe(true);
    expect(
      assertValidChannelBinding(
        { ...valid, provider: "  discord  " },
        { expectedProvider: "discord", expectedEnabled: false },
      ),
    ).toEqual({ ...valid, provider: "  discord  " });
    expect(
      isValidChannelBinding({ id: "imc_2", provider: "wechat", enabled: true }),
    ).toBe(true);

    // Wrong provider or wrong enabled state must fail expectation checks.
    expect(
      isValidChannelBinding(
        { id: "imc_1", provider: "slack", enabled: false },
        { expectedProvider: "discord", expectedEnabled: false },
      ),
    ).toBe(false);
    expect(() =>
      assertValidChannelBinding(
        { id: "imc_1", provider: "slack", enabled: false },
        { expectedProvider: "discord", expectedEnabled: false },
      ),
    ).toThrow("Invalid channel binding response");
    expect(
      isValidChannelBinding(
        { id: "imc_1", provider: "discord", enabled: true },
        { expectedProvider: "discord", expectedEnabled: false },
      ),
    ).toBe(false);
    expect(() =>
      assertValidChannelBinding(
        { id: "imc_1", provider: "discord", enabled: true },
        { expectedProvider: "discord", expectedEnabled: false },
      ),
    ).toThrow("Invalid channel binding response");

    for (const invalid of [
      null,
      undefined,
      {},
      [],
      "imc_1",
      { id: "   ", provider: "discord", enabled: false },
      { id: "imc_1", provider: "   ", enabled: false },
      { id: "imc_1", provider: "discord" },
      { id: "imc_1", provider: "discord", enabled: "false" },
      { id: "imc_1", provider: "discord", enabled: 0 },
      {
        id: "imc_1",
        provider: "discord",
        enabled: true,
        runtime_status: 12345,
      },
      { id: "imc_1", provider: "discord", enabled: true, runtime_status: null },
      { id: "imc_1", provider: "discord", enabled: true, created_at: {} },
      { id: "imc_1", provider: "discord", enabled: true, updated_at: 42 },
    ]) {
      expect(isValidChannelBinding(invalid)).toBe(false);
      expect(() => assertValidChannelBinding(invalid)).toThrow(
        "Invalid channel binding response",
      );
    }

    expect(
      isValidChannelBinding({
        id: "imc_3",
        provider: "discord",
        enabled: true,
        runtime_status: "connected",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
      }),
    ).toBe(true);
  });

  it("rejects waiting pairing sessions lacking renderable challenge content while accepting valid sessions", () => {
    for (const malformed of [
      { pairing_id: "p1", provider: "wechat", status: "waiting_action" },
      {
        pairing_id: "p1",
        provider: "wechat",
        status: "waiting_action",
        challenge: null,
      },
      {
        pairing_id: "p1",
        provider: "wechat",
        status: "waiting_action",
        challenge: {},
      },
      {
        pairing_id: "p1",
        provider: "wechat",
        status: "waiting_action",
        challenge: { type: "view", components: [] },
      },
      {
        pairing_id: "p1",
        provider: "wechat",
        status: "waiting_action",
        challenge: {
          type: "view",
          components: [
            null,
            { type: "qr", value: "   " },
            { type: "notice" },
            { type: "select", options: [] },
            { type: "unknown" },
          ],
        },
      },
      {
        pairing_id: "p1",
        provider: "wechat",
        status: "waiting_browser",
        challenge: null,
      },
      {
        pairing_id: "p1",
        provider: "wechat",
        status: "waiting_browser",
        challenge: { type: "url", value: "   " },
      },
      { pairing_id: "p1", provider: "wechat", status: "waiting" },
      { pairing_id: "p1", provider: "wechat", status: "waiting_scan" },
      {
        pairing_id: "p1",
        provider: "wechat",
        status: "waiting_scan",
        qr_code_url: "   ",
      },
      {
        pairing_id: "p1",
        provider: "wechat",
        status: "need_verify_code",
        challenge: { type: "view", components: [] },
      },
    ]) {
      expect(isValidChannelPairingSession(malformed)).toBe(false);
    }

    for (const valid of [
      {
        pairing_id: "p_qr",
        provider: "wechat",
        status: "waiting_scan",
        qr_code_url: "https://example.org/qr",
      },
      {
        pairing_id: "p_url",
        provider: "sample",
        status: "waiting_browser",
        challenge: { type: "url", value: "https://example.org/login" },
      },
      {
        pairing_id: "p_view",
        provider: "sample",
        status: "waiting_action",
        challenge: {
          type: "view",
          components: [{ type: "input", label: "Code" }],
        },
      },
      {
        pairing_id: "p_notice",
        provider: "sample",
        status: "waiting",
        challenge: {
          type: "view",
          components: [{ type: "notice", label: "Waiting" }],
        },
      },
      {
        pairing_id: "p_notice_unmatched_locale",
        provider: "sample",
        status: "waiting_action",
        challenge: {
          type: "view",
          components: [
            {
              type: "notice",
              translations: { de: "Bitte auf dem Geraet bestaetigen" },
            },
          ],
        },
      },
      {
        pairing_id: "p_verify_legacy",
        provider: "wechat",
        status: "need_verify_code",
      },
      { pairing_id: "p_scanned", provider: "wechat", status: "scanned" },
      { pairing_id: "p_confirmed", provider: "wechat", status: "confirmed" },
      { pairing_id: "p_expired", provider: "wechat", status: "expired" },
      { pairing_id: "p_failed", provider: "wechat", status: "failed" },
      {
        pairing_id: "p_blocked",
        provider: "wechat",
        status: "verify_code_blocked",
      },
    ]) {
      expect(isValidChannelPairingSession(valid)).toBe(true);
    }

    expect(
      hasRenderablePairingChallenge({
        pairing_id: "p_ok",
        provider: "wechat",
        status: "waiting_action",
        challenge: {
          type: "view",
          components: [
            {
              type: "confirm",
              options: [{ label: "Allow", value: "allow" }],
            },
          ],
        },
      } as never),
    ).toBe(true);
  });

  it("rejects unsafe pairing URLs in legacy url challenges and view components (P1-A)", () => {
    const currentHost = "app.linger.example";
    const unsafeLinks: unknown[] = [
      "javascript:alert(1)",
      "http://example.com/auth",
      "data:text/html,<script>alert(1)</script>",
      "//evil.example/auth",
      "https://user:pass@evil.example/auth",
      "https://good.example\\@evil.example/auth",
      "https://evil.example/auth\n",
      `https://${currentHost}/auth`,
      123,
      { href: "https://example.org/login" },
    ];

    for (const badLink of unsafeLinks) {
      expect(safePairingLink(badLink, currentHost)).toBeUndefined();
      expect(isRejectedPairingLink(badLink, undefined)).toBe(true);

      // Legacy challenge.type === "url"
      expect(
        isValidChannelPairingSession(
          {
            pairing_id: "p_legacy_bad_url",
            provider: "sample",
            status: "waiting_browser",
            challenge: { type: "url", value: badLink },
          },
          currentHost,
        ),
      ).toBe(false);

      // Standalone link inside view.components
      expect(
        isValidChannelPairingSession(
          {
            pairing_id: "p_view_bad_url",
            provider: "sample",
            status: "waiting_action",
            challenge: {
              type: "view",
              components: [{ type: "link", value: badLink }],
            },
          },
          currentHost,
        ),
      ).toBe(false);

      // Poisoned link bundled alongside a valid notice inside view.components
      expect(
        isValidChannelPairingSession(
          {
            pairing_id: "p_view_notice_and_bad_url",
            provider: "sample",
            status: "waiting_action",
            challenge: {
              type: "view",
              components: [
                { type: "notice", label: "Open the browser to continue" },
                { type: "link", value: badLink },
              ],
            },
          },
          currentHost,
        ),
      ).toBe(false);
    }

    // Valid external HTTPS URLs (including surrounding whitespace) pass.
    for (const validUrl of [
      "https://example.org/login",
      "  https://example.org/login?step=2  ",
    ]) {
      const parsed = safePairingLink(validUrl, currentHost);
      expect(parsed?.hostname).toBe("example.org");
      expect(isRejectedPairingLink(validUrl, parsed)).toBe(false);
      expect(
        isValidChannelPairingSession(
          {
            pairing_id: "p_ok_url",
            provider: "sample",
            status: "waiting_browser",
            challenge: { type: "url", value: validUrl },
          },
          currentHost,
        ),
      ).toBe(true);
      expect(
        isValidChannelPairingSession(
          {
            pairing_id: "p_ok_view_url",
            provider: "sample",
            status: "waiting_action",
            challenge: {
              type: "view",
              components: [
                { type: "notice", label: "Continue in browser" },
                { type: "link", value: validUrl },
              ],
            },
          },
          currentHost,
        ),
      ).toBe(true);
    }
  });

  it("requires a submittable control for need_verify_code view challenges (P1-B)", () => {
    for (const nonSubmittableView of [
      [{ type: "notice", label: "Check your device" }],
      [{ type: "qr", value: "https://example.org/qr" }],
      [{ type: "link", value: "https://example.org/login" }],
      [
        { type: "notice", label: "Pick one" },
        { type: "select", options: [{ value: "   ", label: "Blank" }] },
      ],
      [
        { type: "notice", label: "Confirm" },
        { type: "confirm", label: "Approve?", options: [] },
      ],
    ]) {
      expect(
        isValidChannelPairingSession({
          pairing_id: "p_verify_dead_end",
          provider: "wechat",
          status: "need_verify_code",
          challenge: { type: "view", components: nonSubmittableView },
        }),
      ).toBe(false);
    }

    for (const submittableSession of [
      {
        pairing_id: "p_verify_legacy",
        provider: "wechat",
        status: "need_verify_code",
      },
      {
        pairing_id: "p_verify_input",
        provider: "wechat",
        status: "need_verify_code",
        challenge: {
          type: "view",
          components: [{ type: "input", label: "Code" }],
        },
      },
      {
        pairing_id: "p_verify_select",
        provider: "wechat",
        status: "need_verify_code",
        challenge: {
          type: "view",
          components: [
            {
              type: "select",
              label: "Account",
              options: [{ value: "acc_1", label: "Primary" }],
            },
          ],
        },
      },
      {
        pairing_id: "p_verify_confirm",
        provider: "wechat",
        status: "need_verify_code",
        challenge: {
          type: "view",
          components: [
            {
              type: "confirm",
              label: "Trust this device?",
              options: [{ value: "yes", label: "Approve" }],
            },
          ],
        },
      },
    ]) {
      expect(isValidChannelPairingSession(submittableSession)).toBe(true);
    }
  });

  it("rejects whitespace or unlabeled select/confirm options and actionless confirms (P1-C)", () => {
    expect(
      safePairingOptions([
        null,
        { value: "   ", label: "Blank" },
        { value: "", label: "Empty" },
        { value: "   " },
        { value: "ok" },
        { value: "ok", label: "   " },
        { value: "valid_label", label: "Allow" },
        { value: "valid_i18n", translations: { de: "Bestaetigen" } },
      ]),
    ).toEqual([
      { value: "valid_label", label: "Allow" },
      { value: "valid_i18n", translations: { de: "Bestaetigen" } },
    ]);

    expect(
      safePairingOptions([
        { value: "dup" },
        { value: "dup", label: "   " },
        { value: "dup", label: "First valid" },
        { value: "dup", label: "Second duplicate" },
        { value: "  dup  ", label: "Padded opaque" },
        { value: "  dup  ", label: "Padded duplicate" },
      ]),
    ).toEqual([
      { value: "dup", label: "First valid" },
      { value: "  dup  ", label: "Padded opaque" },
    ]);

    for (const invalidComponents of [
      [{ type: "select", options: [{ value: "   ", label: "Blank" }] }],
      [{ type: "select", options: [{ value: "", label: "Empty" }] }],
      [{ type: "select", options: [{ value: "   " }] }],
      [{ type: "select", options: [{ value: "ok" }] }],
      [{ type: "select", options: [{ value: "ok", label: "   " }] }],
      [{ type: "confirm", label: "Approve?", options: [] }],
      [{ type: "confirm", label: "Approve?", options: [{ value: "   " }] }],
      [
        {
          type: "confirm",
          label: "Approve?",
          options: [{ value: "ok", label: "   " }],
        },
      ],
      [
        { type: "notice", label: "Select a workspace" },
        { type: "select", options: [{ value: "   ", label: "Blank" }] },
      ],
      [
        { type: "notice", label: "Confirm login" },
        { type: "confirm", label: "Approve?", options: [{ value: "   " }] },
      ],
    ]) {
      expect(
        isValidChannelPairingSession({
          pairing_id: "p_invalid_choice",
          provider: "sample",
          status: "waiting_action",
          challenge: { type: "view", components: invalidComponents },
        }),
      ).toBe(false);
    }

    for (const validComponents of [
      [
        {
          type: "select",
          label: "Workspace",
          options: [{ value: "ws_1", label: "Design" }],
        },
      ],
      [
        {
          type: "confirm",
          label: "Continue?",
          options: [{ value: "ok", translations: { de: "Bestaetigen" } }],
        },
      ],
    ]) {
      expect(
        isValidChannelPairingSession({
          pairing_id: "p_valid_choice",
          provider: "sample",
          status: "waiting_action",
          challenge: { type: "view", components: validComponents },
        }),
      ).toBe(true);
    }
  });

  it("enforces the Version 40-M 2331 UTF-8 byte boundary for QR payloads (P2-2)", () => {
    const ascii2331 = "a".repeat(2331);
    const ascii2332 = "a".repeat(2332);
    const utf8Bytes2331 = "\u4e2d".repeat(777);
    const utf8Bytes2332 = `${"\u4e2d".repeat(777)}a`;

    expect(isRenderableQrValue(ascii2331)).toBe(true);
    expect(isRenderableQrValue(utf8Bytes2331)).toBe(true);
    expect(isRenderableQrValue(ascii2332)).toBe(false);
    expect(isRenderableQrValue(utf8Bytes2332)).toBe(false);
    expect(isRenderableQrValue("x".repeat(3000))).toBe(false);
    expect(isRenderableQrValue("   ")).toBe(false);

    expect(
      isValidChannelPairingSession({
        pairing_id: "p_qr_max_ok",
        provider: "wechat",
        status: "waiting_scan",
        qr_code_url: ascii2331,
      }),
    ).toBe(true);
    expect(
      isValidChannelPairingSession({
        pairing_id: "p_qr_overflow",
        provider: "wechat",
        status: "waiting_scan",
        qr_code_url: ascii2332,
      }),
    ).toBe(false);
    expect(
      isValidChannelPairingSession({
        pairing_id: "p_qr_view_overflow",
        provider: "wechat",
        status: "waiting_action",
        challenge: {
          type: "view",
          components: [{ type: "qr", value: "x".repeat(3000) }],
        },
      }),
    ).toBe(false);
    expect(
      hasRenderablePairingChallenge({
        pairing_id: "p_qr_mixed_overflow",
        provider: "wechat",
        status: "waiting_action",
        challenge: {
          type: "view",
          components: [
            { type: "notice", label: "Scan" },
            { type: "qr", value: ascii2332 },
          ],
        },
      } as never),
    ).toBe(false);
    expect(
      hasRenderablePairingChallenge({
        pairing_id: "p_qr_mixed_ok",
        provider: "wechat",
        status: "waiting_action",
        challenge: {
          type: "view",
          components: [
            { type: "notice", label: "Scan" },
            { type: "qr", value: ascii2331 },
          ],
        },
      } as never),
    ).toBe(true);
  });
});

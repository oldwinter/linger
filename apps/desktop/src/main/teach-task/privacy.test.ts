import vm from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { TEACH_TASK_MASK_PLACEHOLDER } from "../../shared/teach-task.js";
import {
  buildBrowserDomObserverScript,
  parseBrowserDomHookMessage,
} from "./browser-dom-hook.js";
import {
  classifyFieldMaskReason,
  containsSecretValuePattern,
  sanitizeTeachTaskStep,
  scrubTeachTaskUrl,
} from "./privacy.js";

describe("Local Teach-a-Task hard privacy masking", () => {
  it("masks password inputs and blocks screenshot anchors", () => {
    const result = sanitizeTeachTaskStep({
      kind: "input",
      appName: "Isolated Browser",
      url: "https://portal.example.com/login",
      targetLabel: "Account Password",
      inputType: "password",
      rawValue: "MySuperSecretPassword!123",
    });

    expect(result.masked).toBe(true);
    expect(result.maskReason).toBe("password_field");
    expect(result.inputKind).toBe("secret_masked");
    expect(result.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
    expect(result.allowScreenshotAnchor).toBe(false);
    expect(result.riskFlags).toContain("credential_use");
    expect(JSON.stringify(result)).not.toContain("MySuperSecretPassword!123");
  });

  it("masks verification code, OTP, and CAPTCHA fields including localized labels", () => {
    const englishOtp = sanitizeTeachTaskStep({
      kind: "input",
      appName: "Isolated Browser",
      targetLabel: "SMS Verification Code",
      autocomplete: "one-time-code",
      rawValue: "482910",
    });
    expect(englishOtp.masked).toBe(true);
    expect(englishOtp.maskReason).toBe("verification_code");
    expect(englishOtp.inputKind).toBe("otp_masked");
    expect(englishOtp.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
    expect(englishOtp.allowScreenshotAnchor).toBe(false);
    expect(JSON.stringify(englishOtp)).not.toContain("482910");

    const localizedOtp = sanitizeTeachTaskStep({
      kind: "input",
      appName: "Isolated Browser",
      targetLabel: "\u77ed\u4fe1\u9a8c\u8bc1\u7801",
      rawValue: "931204",
    });
    expect(localizedOtp.masked).toBe(true);
    expect(localizedOtp.maskReason).toBe("verification_code");
    expect(localizedOtp.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
    expect(JSON.stringify(localizedOtp)).not.toContain("931204");
  });

  it("masks native accessibility secure text roles and isSecure flag fail-closed", () => {
    const axSecure = sanitizeTeachTaskStep({
      kind: "input",
      appName: "Safari",
      targetLabel: "Passcode",
      targetRole: "AXSecureTextField",
      isSecure: true,
      rawValue: "top-secret-pin",
    });

    expect(axSecure.masked).toBe(true);
    expect(axSecure.maskReason).toBe("secure_ax_role");
    expect(axSecure.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
    expect(axSecure.allowScreenshotAnchor).toBe(false);
    expect(JSON.stringify(axSecure)).not.toContain("top-secret-pin");
  });

  it("masks common secret value patterns even inside ordinary text fields", () => {
    const secrets = [
      "sk-proj-abc1234567890XYZ123456",
      "ghp_1234567890abcdefghij1234567890",
      "AKIAIOSFODNN7EXAMPLE",
      "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc1234567890",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQE",
      "postgres://admin:hunter2@db.internal:5432/prod",
    ];

    for (const secret of secrets) {
      expect(containsSecretValuePattern(secret)).toBe(true);
      const res = sanitizeTeachTaskStep({
        kind: "input",
        appName: "Isolated Browser",
        targetLabel: "Notes",
        rawValue: secret,
      });
      expect(res.masked).toBe(true);
      expect(res.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
      expect(res.allowScreenshotAnchor).toBe(false);
      expect(JSON.stringify(res)).not.toContain(secret);
    }
  });

  it("fail-closes sensitive password manager apps and strips metadata", () => {
    const res = sanitizeTeachTaskStep({
      kind: "click",
      appName: "1Password",
      bundleId: "com.1password.1password",
      windowTitle: "Corporate Vault - AWS Root",
      targetLabel: "Copy Password",
      rawValue: "secret-vault-value",
    });

    expect(res.masked).toBe(true);
    expect(res.maskReason).toBe("sensitive_app");
    expect(res.windowTitle).toBeUndefined();
    expect(res.url).toBeUndefined();
    expect(res.allowScreenshotAnchor).toBe(false);
    expect(res.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
    expect(JSON.stringify(res)).not.toContain("Corporate Vault");
  });

  it("scrubs URL userinfo and sensitive query params while preserving benign params", () => {
    const scrubbed = scrubTeachTaskUrl(
      "https://alice:s3cr3t@app.example.com/reports?token=xyz999&code=123456&range=week#access_token=abc",
    );
    expect(scrubbed).toBeDefined();
    expect(scrubbed).not.toContain("alice");
    expect(scrubbed).not.toContain("s3cr3t");
    expect(scrubbed).not.toContain("xyz999");
    expect(scrubbed).not.toContain("123456");
    expect(scrubbed).not.toContain("access_token=abc");
    expect(scrubbed).toContain("range=week");
  });

  it("detects outbound send, submit, payment, and destructive risk flags", () => {
    const res = sanitizeTeachTaskStep({
      kind: "submit",
      appName: "Isolated Browser",
      url: "https://shop.example.com/checkout",
      targetLabel: "Pay & Send Receipt",
    });

    expect(res.riskFlags).toEqual(
      expect.arrayContaining(["form_submit", "payment", "outbound_send"]),
    );
    expect(
      classifyFieldMaskReason({
        appName: "Isolated Browser",
        targetLabel: "Search Orders",
        rawValue: "INV-2026-04",
      }),
    ).toBeUndefined();
  });

  it("masks CSS text-security, data-testid, contenteditable, Shadow DOM, and 200+ char JWT in DOM hook (#1518)", () => {
    const nonce = "a1b2c3d4e5f60718";
    const script = buildBrowserDomObserverScript(nonce);
    const listeners = new Map<string, (event: unknown) => void>();
    const emitted: string[] = [];

    const mockDocument = {
      title: "Vault Demo",
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.set(type, fn);
      },
      removeEventListener: vi.fn(),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const mockWindow: Record<string, unknown> = {
      getComputedStyle: (el: { computedStyle?: Record<string, string> }) => ({
        webkitTextSecurity: el.computedStyle?.webkitTextSecurity ?? "none",
        getPropertyValue: (prop: string) => el.computedStyle?.[prop] ?? "",
      }),
    };
    const sandbox = {
      window: mockWindow,
      document: mockDocument,
      location: { href: "https://portal.example.com/settings" },
      console: {
        debug: (msg: string) => emitted.push(msg),
      },
      setTimeout,
      clearTimeout,
      WeakMap,
      Set,
      CSS: { escape: (s: string) => s },
    };

    vm.runInNewContext(script, sandbox);
    const onChange = listeners.get("change");
    expect(onChange).toBeTypeOf("function");

    const makeEl = (opts: {
      tagName: string;
      attrs?: Record<string, string>;
      value?: string;
      textContent?: string;
      isContentEditable?: boolean;
      computedStyle?: Record<string, string>;
    }) => {
      const attrs = opts.attrs ?? {};
      return {
        nodeType: 1,
        tagName: opts.tagName.toUpperCase(),
        id: attrs.id ?? "",
        value: opts.value,
        textContent: opts.textContent,
        isContentEditable: opts.isContentEditable ?? false,
        computedStyle: opts.computedStyle,
        getAttribute: (name: string) => attrs[name] ?? null,
        closest: () => null,
      };
    };

    // 1) CSS -webkit-text-security: disc masked text input.
    onChange!({
      target: makeEl({
        tagName: "input",
        attrs: { type: "text", name: "fieldA" },
        value: "SuperSecretViaCssMask",
        computedStyle: { "-webkit-text-security": "disc" },
      }),
    });

    // 2) data-testid="password-input" on plain input.
    onChange!({
      target: makeEl({
        tagName: "input",
        attrs: { type: "text", "data-testid": "password-input" },
        value: "SuperSecretViaTestId",
      }),
    });

    // 3) contenteditable secret input.
    onChange!({
      target: makeEl({
        tagName: "div",
        attrs: { contenteditable: "true", "aria-label": "API Secret" },
        textContent: "SuperSecretViaContentEditable",
        isContentEditable: true,
      }),
    });

    // 4) Open Shadow DOM <input type="password"> resolved via composedPath()[0].
    const shadowHost = makeEl({ tagName: "custom-login-card" });
    const shadowPassword = makeEl({
      tagName: "input",
      attrs: { type: "password", name: "shadowPass" },
      value: "SuperSecretInsideShadowDom",
    });
    onChange!({
      target: shadowHost,
      composedPath: () => [shadowPassword, shadowHost],
    });

    // 5) 220+ char JWT in plain text input must be masked BEFORE 160-char truncation.
    const longJwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." +
      "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIiwic2NvcGUiOiJhZG1pbiB3cml0ZSBkZWxldGUiLCJpc3MiOiJodHRwczovL2F1dGguZXhhbXBsZS5jb20iLCJhdWQiOiJsaW5nZXIifQ." +
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    expect(longJwt.length).toBeGreaterThan(200);
    onChange!({
      target: makeEl({
        tagName: "input",
        attrs: { type: "text", name: "notes" },
        value: longJwt,
      }),
    });

    expect(emitted).toHaveLength(5);
    for (const rawMsg of emitted) {
      const parsed = parseBrowserDomHookMessage(rawMsg, nonce);
      expect(parsed).not.toBeNull();
      expect(parsed!.preMasked).toBe(true);
      expect(parsed!.value).toBe(TEACH_TASK_MASK_PLACEHOLDER);
      expect(rawMsg).not.toContain("SuperSecret");
      expect(rawMsg).not.toContain("eyJhbGciOiJIUzI1Ni");
    }

    // 6) Mixed-separator card number in ordinary text input is pre-masked by DOM hook.
    onChange!({
      target: makeEl({
        tagName: "input",
        attrs: { type: "text", name: "notes" },
        value: "4111 1111-1111 1111",
      }),
    });
    expect(emitted).toHaveLength(6);
    const mixedCardMsg = emitted[5]!;
    const mixedCardParsed = parseBrowserDomHookMessage(mixedCardMsg, nonce);
    expect(mixedCardParsed?.preMasked).toBe(true);
    expect(mixedCardParsed?.value).toBe(TEACH_TASK_MASK_PLACEHOLDER);
    expect(mixedCardMsg).not.toContain("4111");
  });

  it("scrubs bracket-nested params, slash hash params, numeric-suffixed fields, and mixed cards via desktop adapter (#1518)", () => {
    const scrubbedBracket = scrubTeachTaskUrl(
      "https://app.example.com/login?user[password]=BracketPass123&auth[token]=BracketTok999",
    );
    expect(scrubbedBracket).toBeDefined();
    expect(scrubbedBracket).not.toContain("BracketPass123");
    expect(scrubbedBracket).not.toContain("BracketTok999");

    const scrubbedHash = scrubTeachTaskUrl(
      "https://app.example.com/#/code=HASH_CODE_LEAK_999",
    );
    expect(scrubbedHash).toBe("https://app.example.com/");
    expect(scrubbedHash).not.toContain("HASH_CODE_LEAK_999");

    expect(classifyFieldMaskReason({ fieldName: "password2" })).toBe(
      "password_field",
    );
    expect(classifyFieldMaskReason({ fieldName: "otp1" })).toBe(
      "verification_code",
    );
    expect(classifyFieldMaskReason({ fieldName: "apiKey2" })).toBe(
      "password_field",
    );
    expect(classifyFieldMaskReason({ fieldName: "token2" })).toBe(
      "password_field",
    );
    expect(containsSecretValuePattern("4111 1111-1111 1111")).toBe(true);
  });
});

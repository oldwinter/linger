import { describe, expect, it } from "vitest";

import {
  classifyTeachTaskMaskReason,
  containsTeachTaskSecretPattern,
  isSensitiveAuthPage,
  isSensitiveAuthUrl,
  redactTeachTaskInlineSecrets,
  sanitizeTeachTaskStepShared,
  scrubTeachTaskUrlShared,
  TEACH_TASK_MASK_PLACEHOLDER,
} from "./teach-task-privacy.js";

describe("teach-task-privacy shared core (#1518)", () => {
  it("scrubs SPA hash-route first param, camelCase query params, and path/webhook tokens", () => {
    const hashOauth = scrubTeachTaskUrlShared(
      "https://app.example.com/#/oauth/callback?code=SECRET_OAUTH_123&tab=home",
    );
    expect(hashOauth).toBe("https://app.example.com/");
    expect(hashOauth).not.toContain("SECRET_OAUTH_123");

    const hashCamel = scrubTeachTaskUrlShared(
      "https://app.example.com/#/settings?sessionKey=TOPSECRET_SESSION_99",
    );
    expect(hashCamel).toBe("https://app.example.com/");
    expect(hashCamel).not.toContain("TOPSECRET_SESSION_99");

    const benignHash = scrubTeachTaskUrlShared(
      "https://app.example.com/#/dashboard?tab=overview",
    );
    expect(benignHash).toBe("https://app.example.com/#/dashboard?tab=overview");

    const camelParams = scrubTeachTaskUrlShared(
      "https://app.example.com/auth?userPassword=pw1&authCode=ac2&csrfToken=ct3&apiSecret=as4&sessionKey=sk5&view=list",
    );
    expect(camelParams).toBeDefined();
    for (const leaked of ["pw1", "ac2", "ct3", "as4", "sk5"]) {
      expect(camelParams).not.toContain(leaked);
    }
    expect(camelParams).toContain("view=list");

    const slackWebhookUrl = [
      "https://hooks.slack.com/services",
      "T01234567",
      "B89012345",
      "abcdefghijklmnopqrstuvwx",
    ].join("/");
    const slackWebhook = scrubTeachTaskUrlShared(slackWebhookUrl);
    expect(slackWebhook).toBe("https://hooks.slack.com/services/REDACTED");
    expect(slackWebhook).not.toContain("T01234567");
    expect(slackWebhook).not.toContain("abcdefghijklmnopqrstuvwx");

    const syntheticGhToken = ["ghp", "1234567890abcdefghij1234567890"].join(
      "_",
    );
    const pathToken = scrubTeachTaskUrlShared(
      `https://api.example.com/token/${syntheticGhToken}/profile`,
    );
    expect(pathToken).toBe("https://api.example.com/token/REDACTED/profile");
    expect(pathToken).not.toContain("1234567890");
  });

  it("masks camelCase password/OTP/card field names without false positives", () => {
    const passwordCases = [
      "userPassword",
      "confirmPasswd",
      "cardCvv",
      "passcode",
      "secretKey",
      "loginPin",
    ];
    for (const fieldName of passwordCases) {
      const reason = classifyTeachTaskMaskReason({ fieldName });
      expect(reason, `expected password_field for ${fieldName}`).toBe(
        "password_field",
      );
    }

    for (const fieldName of ["otpCode", "mfaCode"]) {
      const reason = classifyTeachTaskMaskReason({ fieldName });
      expect(reason, `expected verification_code for ${fieldName}`).toBe(
        "verification_code",
      );
    }

    expect(
      classifyTeachTaskMaskReason({
        targetSelectorHint: '[data-testid="password-input"]',
      }),
    ).toBe("password_field");

    expect(
      classifyTeachTaskMaskReason({
        fieldName: "searchQuery",
        targetLabel: "Search Orders",
        rawValue: "INV-2026-04",
      }),
    ).toBeUndefined();
  });

  it("detects PII, web token prefixes, NUL-split keys, and truncated 2-segment JWTs", () => {
    const nulSplitKey = ["sk-\x00proj", "abc1234567890XYZ123456"].join("-");
    const secretSamples = [
      "Basic dXNlcjpwYXNz",
      ["glpat", "abcdef1234567890"].join("-"),
      ["npm", "1234567890abcdefghij1234567890"].join("_"),
      ["hf", "1234567890abcdefghij1234567890"].join("_"),
      nulSplitKey,
      // 2-segment truncated JWT (signature cut off after 160-char trim).
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIiwicm9sZSI6ImFkbWluIn0\u2026",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc\u2026",
      // Credit cards (Visa, Mastercard, Amex).
      "4111-1111-1111-1111",
      "4242 4242 4242 4242",
      "5500000000000004",
      "378282246310005",
      // US SSN.
      "123-45-6789",
      // Mainland China 18-digit ID.
      "11010119900101123X",
      // Mainland China and US phone numbers.
      "13800138000",
      "+86 138-0013-8000",
      "(415) 555-0199",
      "415-555-0199",
    ];

    for (const sample of secretSamples) {
      expect(
        containsTeachTaskSecretPattern(sample),
        `expected secret pattern match for ${JSON.stringify(sample)}`,
      ).toBe(true);
      const step = sanitizeTeachTaskStepShared({
        kind: "input",
        appName: "Isolated Browser",
        targetLabel: "Notes",
        rawValue: sample,
      });
      expect(step.masked).toBe(true);
      expect(step.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
      expect(step.allowScreenshotAnchor).toBe(false);
      expect(JSON.stringify(step)).not.toContain(sample.replace(/\0/gu, ""));
    }

    // Inline redaction strips NUL bytes and masks split secrets.
    expect(redactTeachTaskInlineSecrets(`key is ${nulSplitKey}`)).toBe(
      `key is ${TEACH_TASK_MASK_PLACEHOLDER}`,
    );

    // Benign UI text must not false-positive on Basic auth or PII rules.
    for (const benign of [
      "Basic Settings",
      "Basic authentication overview",
      "INV-2026-04",
      "Order 482910 shipped on 2026-12-15",
    ]) {
      expect(
        containsTeachTaskSecretPattern(benign),
        `unexpected match for benign text ${JSON.stringify(benign)}`,
      ).toBe(false);
    }
  });

  it("identifies sensitive login/auth/2FA URLs and disables screenshot anchors", () => {
    expect(isSensitiveAuthUrl("https://portal.example.com/login")).toBe(true);
    expect(
      isSensitiveAuthUrl("https://portal.example.com/oauth/authorize"),
    ).toBe(true);
    expect(isSensitiveAuthUrl("https://portal.example.com/#/2fa/verify")).toBe(
      true,
    );
    expect(isSensitiveAuthUrl("https://login.example.com/step")).toBe(true);
    expect(isSensitiveAuthUrl("https://portal.example.com/dashboard")).toBe(
      false,
    );

    expect(
      isSensitiveAuthPage({
        url: "https://portal.example.com/account",
        windowTitle: "Sign in to Portal",
      }),
    ).toBe(true);
    expect(
      isSensitiveAuthPage({
        url: "https://portal.example.com/dashboard",
        windowTitle: "Weekly Reports",
      }),
    ).toBe(false);

    const navStep = sanitizeTeachTaskStepShared({
      kind: "navigate",
      appName: "Isolated Browser",
      url: "https://portal.example.com/login",
      targetLabel: "https://portal.example.com/login",
    });
    expect(navStep.allowScreenshotAnchor).toBe(false);
  });

  it("blocks camelCase, PascalCase, and hash auth routes in isSensitiveAuthUrl (#1519)", () => {
    const sensitiveAuthUrls = [
      "https://example.com/loginPage",
      "https://example.com/userLogin",
      "https://example.com/oauthCallback",
      "https://example.com/#/loginPage",
      "https://example.com/#/oauthCallback",
      "https://example.com/ssoLogin",
      "https://example.com/signIn",
      "https://example.com/signUp",
      "https://example.com/resetPassword",
      "https://example.com/twoFactor",
      "https://example.com/verifyOtp",
      "https://example.com/oauth2Callback",
      "https://example.com/UserLogin",
      "https://example.com/login_page",
      "https://example.com/user-login",
    ];
    for (const url of sensitiveAuthUrls) {
      expect(
        isSensitiveAuthUrl(url),
        `expected sensitive auth URL: ${url}`,
      ).toBe(true);
      const step = sanitizeTeachTaskStepShared({
        kind: "navigate",
        appName: "Isolated Browser",
        url,
        targetLabel: url,
      });
      expect(
        step.allowScreenshotAnchor,
        `expected allowScreenshotAnchor=false for ${url}`,
      ).toBe(false);
    }

    for (const benignUrl of [
      "https://example.com/dashboard",
      "https://example.com/authors/42",
      "https://example.com/reports",
      "https://example.com/account",
      "https://example.com/#/dashboard?tab=overview",
    ]) {
      expect(
        isSensitiveAuthUrl(benignUrl),
        `unexpected sensitive auth URL: ${benignUrl}`,
      ).toBe(false);
    }
  });

  it("scrubs bracket-nested params, leading-slash SPA hash params, numeric-suffixed fields, and mixed-separator cards (#1518)", () => {
    const bracketUrl = scrubTeachTaskUrlShared(
      "https://app.example.com/login?user[password]=BracketPass123&auth[token]=BracketTok999&a[b][secret]=DeepSecret77&filter[status]=open",
    );
    expect(bracketUrl).toBeDefined();
    expect(bracketUrl).not.toContain("BracketPass123");
    expect(bracketUrl).not.toContain("BracketTok999");
    expect(bracketUrl).not.toContain("DeepSecret77");
    expect(bracketUrl).toContain("filter%5Bstatus%5D=open");

    const slashHashCode = scrubTeachTaskUrlShared(
      "https://app.example.com/#/code=HASH_CODE_LEAK_999",
    );
    expect(slashHashCode).toBe("https://app.example.com/");
    expect(slashHashCode).not.toContain("HASH_CODE_LEAK_999");

    const slashHashToken = scrubTeachTaskUrlShared(
      "https://app.example.com/#/access_token=HASH_TOK_LEAK_888&tab=home",
    );
    expect(slashHashToken).toBe("https://app.example.com/");
    expect(slashHashToken).not.toContain("HASH_TOK_LEAK_888");

    // Benign hash route without query/assignment remains intact.
    expect(
      scrubTeachTaskUrlShared("https://app.example.com/#/code-review"),
    ).toBe("https://app.example.com/#/code-review");

    for (const fieldName of [
      "password2",
      "apiKey2",
      "secret1",
      "passcode2",
      "pin1",
      "pin2",
      "token2",
      "cvv2",
      "password2Confirm",
    ]) {
      expect(
        classifyTeachTaskMaskReason({ fieldName }),
        `expected password_field for ${fieldName}`,
      ).toBe("password_field");
    }

    for (const fieldName of ["otp1", "otp6", "mfa2", "2fa1", "totp1"]) {
      expect(
        classifyTeachTaskMaskReason({ fieldName }),
        `expected verification_code for ${fieldName}`,
      ).toBe("verification_code");
    }

    for (const benignField of [
      "spin",
      "opinion",
      "pineapple",
      "tokenizer",
      "searchQuery",
    ]) {
      expect(
        classifyTeachTaskMaskReason({ fieldName: benignField }),
        `unexpected maskReason for benign field ${benignField}`,
      ).toBeUndefined();
    }

    for (const mixedCard of [
      "4111 1111-1111 1111",
      "4111-1111 1111-1111",
      "5500 0000-0000 0004",
    ]) {
      expect(
        containsTeachTaskSecretPattern(mixedCard),
        `expected card secret match for ${mixedCard}`,
      ).toBe(true);
      const step = sanitizeTeachTaskStepShared({
        kind: "input",
        appName: "Isolated Browser",
        targetLabel: "Notes",
        rawValue: mixedCard,
      });
      expect(step.masked).toBe(true);
      expect(step.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
      expect(JSON.stringify(step)).not.toContain(mixedCard);
    }
  });
});

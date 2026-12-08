import { describe, expect, it } from "vitest";

import { previewAirlockRedaction } from "./redaction-preview";

describe("previewAirlockRedaction", () => {
  it("returns original text unmasked when policy mode is off", () => {
    const res = previewAirlockRedaction("Reach me at alice@example.com", {
      policyMode: "off",
    });
    expect(res.totalMasked).toBe(0);
    expect(res.blockedCount).toBe(0);
    expect(res.redactedText).toBe("Reach me at alice@example.com");
  });

  it("masks secrets, emails, private IPs, phones, and glossary entries while reusing placeholders", () => {
    const fakeKey = "sk" + "-proj-abcdefghijklmnop123456";
    const input = [
      `Key ${fakeKey} and again ${fakeKey}`,
      "Email alice@example.com or host 192.168.1.42 (not 8.8.8.8).",
      "Project Northstar launch, call 13800138000.",
    ].join("\n");

    const res = previewAirlockRedaction(input, {
      policyMode: "standard",
      glossary: [{ term: "Northstar", category: "COMPANY", whole_word: true }],
    });

    expect(res.totalMasked).toBe(6);
    expect(res.blockedCount).toBe(0);
    expect(res.entityCounts.API_KEY).toBe(2);
    expect(res.entityCounts.EMAIL).toBe(1);
    expect(res.entityCounts.INTERNAL_IP).toBe(1);
    expect(res.entityCounts.COMPANY).toBe(1);
    expect(res.entityCounts.PHONE).toBe(1);
    expect(res.redactedText).toContain("[API_KEY_1] and again [API_KEY_1]");
    expect(res.redactedText).toContain("[EMAIL_1]");
    expect(res.redactedText).toContain("[INTERNAL_IP_1]");
    expect(res.redactedText).toContain("8.8.8.8");
    expect(res.redactedText).toContain("[COMPANY_1]");
    expect(res.redactedText).toContain("[PHONE_1]");
  });

  it("flags PEM private keys as blocked in standard mode and API keys as blocked in strict mode", () => {
    const pem =
      "-----BEGIN " +
      "RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest\n-----END " +
      "RSA PRIVATE KEY-----";
    const standard = previewAirlockRedaction(pem, { policyMode: "standard" });
    expect(standard.entityCounts.PRIVATE_KEY).toBe(1);
    expect(standard.blockedCount).toBe(1);

    const ghToken = "gh" + "p_1234567890abcdefghijklmnop";
    const strict = previewAirlockRedaction(`token=${ghToken}`, {
      policyMode: "strict",
    });
    expect(strict.entityCounts.API_KEY).toBe(1);
    expect(strict.blockedCount).toBe(1);
  });

  it("enforces whole-word matching for ASCII glossary entries and truncates scans over 32k chars", () => {
    const res = previewAirlockRedaction("AcmeCorp vs Acme", {
      policyMode: "standard",
      glossary: [{ term: "Acme", category: "COMPANY", whole_word: true }],
    });
    expect(res.totalMasked).toBe(1);
    expect(res.redactedText).toBe("AcmeCorp vs [COMPANY_1]");

    const giant = `${"a".repeat(32_100)} bob@example.com`;
    const bigRes = previewAirlockRedaction(giant, { policyMode: "standard" });
    expect(bigRes.truncatedScan).toBe(true);
    expect(bigRes.redactedText.length).toBe(giant.length);
  });
});

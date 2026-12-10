import { describe, expect, it } from "vitest";

import { previewAirlockRedaction } from "./redaction-preview";

describe("previewAirlockRedaction", () => {
  it("returns original text unmasked when policy mode is off unless forceScan is set", () => {
    const res = previewAirlockRedaction("Reach me at alice@example.com", {
      policyMode: "off",
    });
    expect(res.totalMasked).toBe(0);
    expect(res.blockedCount).toBe(0);
    expect(res.redactedText).toBe("Reach me at alice@example.com");

    const forced = previewAirlockRedaction("Reach me at alice@example.com", {
      policyMode: "off",
      forceScan: true,
    });
    expect(forced.totalMasked).toBe(1);
    expect(forced.redactedText).toBe("Reach me at {{EMAIL_1}}");
  });

  it("masks secrets, emails, private IPs, phones, and glossary entries with daemon-aligned {{CATEGORY_N}} placeholders", () => {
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
    expect(res.redactedText).toContain("{{API_KEY_1}} and again {{API_KEY_1}}");
    expect(res.redactedText).toContain("{{EMAIL_1}}");
    expect(res.redactedText).toContain("{{INTERNAL_IP_1}}");
    expect(res.redactedText).toContain("8.8.8.8");
    expect(res.redactedText).toContain("{{COMPANY_1}}");
    expect(res.redactedText).toContain("{{PHONE_1}}");
  });

  it("detects Chinese resident IDs with checksum, +86 mobiles, domestic cloud keys, and credential assignments", () => {
    const validCnId = "11010519491231002X";
    const invalidCnId = "110105194912310021";
    const aliKey = ["LTAI5t", "AbCdEfGhIjKl", "MnOpQr"].join("");
    const tencentKey = ["AKID", "1234567890abcdef", "1234567890abcdef"].join(
      "",
    );
    const input = [
      `id ${validCnId} bad ${invalidCnId}`,
      "mobile +86 13900139000 order 1381234567890",
      `ali ${aliKey} tencent ${tencentKey}`,
      "DB postgres://admin:s3cr3tp4ss@10.0.0.8:5432/app",
      "password=mySuperSecretValue99",
    ].join("\n");

    const res = previewAirlockRedaction(input, { policyMode: "standard" });
    expect(res.entityCounts.SSN).toBe(1);
    expect(res.entityCounts.PHONE).toBe(1);
    expect(res.entityCounts.API_KEY).toBe(2);
    expect(res.entityCounts.SECRET).toBe(2);
    expect(res.redactedText).toContain("{{SSN_1}}");
    expect(res.redactedText).toContain(invalidCnId);
    expect(res.redactedText).toContain("1381234567890");
    expect(res.redactedText).toContain("{{PHONE_1}}");
    expect(res.redactedText).toContain("{{API_KEY_1}}");
    expect(res.redactedText).toContain("{{API_KEY_2}}");
    expect(res.redactedText).toContain("{{SECRET_1}}");
    expect(res.redactedText).toContain("{{SECRET_2}}");

    // Re-scanning an already masked draft must be idempotent.
    const secondPass = previewAirlockRedaction(res.redactedText, {
      policyMode: "standard",
    });
    expect(secondPass.totalMasked).toBe(0);
    expect(secondPass.redactedText).toBe(res.redactedText);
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

  it("redacts instead of blocking in permissive mode even when blockCategories includes PRIVATE_KEY, CONTRACT, or SOURCE_CODE", () => {
    const pem =
      "-----BEGIN " +
      "RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest\n-----END " +
      "RSA PRIVATE KEY-----";
    const input = `${pem}\nMasterAgreement and KernelSource`;
    const glossary = [
      { term: "MasterAgreement", category: "CONTRACT" as const },
      { term: "KernelSource", category: "SOURCE_CODE" as const },
    ];
    const blockCategories = ["PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"] as const;

    const permissive = previewAirlockRedaction(input, {
      policyMode: "permissive",
      glossary,
      blockCategories,
    });
    expect(permissive.totalMasked).toBe(3);
    expect(permissive.blockedCount).toBe(0);
    expect(permissive.entityCounts.PRIVATE_KEY).toBe(1);
    expect(permissive.entityCounts.CONTRACT).toBe(1);
    expect(permissive.entityCounts.SOURCE_CODE).toBe(1);
    expect(permissive.redactedText).toContain("{{PRIVATE_KEY_1}}");
    expect(permissive.redactedText).toContain("{{CONTRACT_1}}");
    expect(permissive.redactedText).toContain("{{SOURCE_CODE_1}}");
    expect(
      permissive.segments.every(
        (segment) => segment.kind === "text" || !segment.blocked,
      ),
    ).toBe(true);

    // Standard and strict modes continue honoring explicit blockCategories.
    const standard = previewAirlockRedaction(input, {
      policyMode: "standard",
      glossary,
      blockCategories,
    });
    expect(standard.blockedCount).toBe(3);

    const strict = previewAirlockRedaction(input, {
      policyMode: "strict",
      glossary,
      blockCategories,
    });
    expect(strict.blockedCount).toBe(3);
  });

  it("enforces whole-word matching for ASCII glossary entries and truncates scans over 32k chars", () => {
    const res = previewAirlockRedaction("AcmeCorp vs Acme", {
      policyMode: "standard",
      glossary: [{ term: "Acme", category: "COMPANY", whole_word: true }],
    });
    expect(res.totalMasked).toBe(1);
    expect(res.redactedText).toBe("AcmeCorp vs {{COMPANY_1}}");

    const giant = `${"a".repeat(32_100)} bob@example.com`;
    const bigRes = previewAirlockRedaction(giant, { policyMode: "standard" });
    expect(bigRes.truncatedScan).toBe(true);
    expect(bigRes.redactedText.length).toBe(giant.length);
  });
});

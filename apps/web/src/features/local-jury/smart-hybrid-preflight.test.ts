import { describe, expect, it } from "vitest";

import { evaluateSmartHybridPreflight } from "./smart-hybrid-preflight";

const enabledPolicy = {
  enabled: true,
  cloud_partner_runtime: "claude",
  cloud_partner_model: "claude-sonnet-4-5",
  auto_escalate_complex: true,
  silent_level1: true,
} as const;

describe("evaluateSmartHybridPreflight", () => {
  it("keeps routine short prompts strictly local when on a local runtime", () => {
    const verdict = evaluateSmartHybridPreflight({
      body: "Summarize my notes from today.",
      policy: enabledPolicy,
      isLocalRuntime: true,
    });
    expect(verdict.shouldEscalate).toBe(false);
    expect(verdict.cleanedBrief).toBe("Summarize my notes from today.");
  });

  it("escalates explicit /cloud prefix and strips the command cleanly", () => {
    const verdict = evaluateSmartHybridPreflight({
      body: "/cloud Review this distributed lock design for race conditions.",
      policy: enabledPolicy,
      isLocalRuntime: true,
    });
    expect(verdict.shouldEscalate).toBe(true);
    expect(verdict.reason).toBe("user_requested");
    expect(verdict.targetRuntime).toBe("claude");
    expect(verdict.cleanedBrief).toBe(
      "Review this distributed lock design for race conditions.",
    );
  });

  it("escalates multi-block code payloads and multi-document tasks structurally", () => {
    const codeVerdict = evaluateSmartHybridPreflight({
      body: "Compare:\n```ts\nconst a = 1;\n```\nvs\n```ts\nconst b = 2;\n```",
      policy: enabledPolicy,
      isLocalRuntime: true,
    });
    expect(codeVerdict.shouldEscalate).toBe(true);
    expect(codeVerdict.reason).toBe("deep_coding");

    const docVerdict = evaluateSmartHybridPreflight({
      body: "Cross-check both specs.",
      policy: enabledPolicy,
      isLocalRuntime: true,
      documentRefCount: 2,
    });
    expect(docVerdict.shouldEscalate).toBe(true);
    expect(docVerdict.reason).toBe("multi_document_synthesis");
  });

  it("never auto-escalates when Smart Hybrid is disabled or already on cloud", () => {
    const disabled = evaluateSmartHybridPreflight({
      body: "x".repeat(2000),
      policy: { ...enabledPolicy, enabled: false },
      isLocalRuntime: true,
    });
    expect(disabled.shouldEscalate).toBe(false);

    const alreadyCloud = evaluateSmartHybridPreflight({
      body: "x".repeat(2000),
      policy: enabledPolicy,
      isLocalRuntime: false,
    });
    expect(alreadyCloud.shouldEscalate).toBe(false);
  });
});

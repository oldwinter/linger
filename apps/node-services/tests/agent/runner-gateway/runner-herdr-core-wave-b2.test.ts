import { describe, expect, it } from "vitest";

import {
  isHerdrCoreToolName,
  HERDR_CORE_TOOL_NAMES,
} from "../../../src/agent/runner-gateway/runner-herdr-core.js";
import {
  signHerdrCoreAttachToken,
  verifyHerdrCoreAttachToken,
  type HerdrCoreAttachTokenClaims,
} from "../../../src/agent/runner-gateway/runner-herdr-core-stream.js";

describe("herdr-core Wave B2 runner gateway contracts", () => {
  it("allowlists conversation, conversation_subagent, and image tools", () => {
    for (const tool of [
      "conversation",
      "conversation_subagent",
      "image",
    ] as const) {
      expect(isHerdrCoreToolName(tool)).toBe(true);
      expect(HERDR_CORE_TOOL_NAMES).toContain(tool);
    }
  });

  it("signs and verifies conversation stream attach token claims", () => {
    const now = Math.floor(Date.now() / 1_000);
    const claims: HerdrCoreAttachTokenClaims = {
      v: 1,
      conversation: true,
      from_offset: 1024,
      session_id: "hcc_12345",
      computer_id: "comp_1",
      tenant_id: "tenant_1",
      owner_actor_id: "actor_1",
      address: "t1",
      cols: 1,
      rows: 1,
      observe: true,
      history: 0,
      exp: now + 60,
    };
    const token = signHerdrCoreAttachToken(claims, "test-signing-key");
    const verified = verifyHerdrCoreAttachToken(token, "test-signing-key", now);
    expect(verified).toEqual(claims);

    // Reject invalid negative from_offset or missing address on conversation stream.
    const badOffset = signHerdrCoreAttachToken(
      { ...claims, from_offset: -1 },
      "test-signing-key",
    );
    expect(
      verifyHerdrCoreAttachToken(badOffset, "test-signing-key", now),
    ).toBeNull();

    const missingAddr = signHerdrCoreAttachToken(
      { ...claims, address: "" },
      "test-signing-key",
    );
    expect(
      verifyHerdrCoreAttachToken(missingAddr, "test-signing-key", now),
    ).toBeNull();

    // Reject simultaneous events + conversation flags.
    const conflicting = signHerdrCoreAttachToken(
      { ...claims, events: true },
      "test-signing-key",
    );
    expect(
      verifyHerdrCoreAttachToken(conflicting, "test-signing-key", now),
    ).toBeNull();
  });
});

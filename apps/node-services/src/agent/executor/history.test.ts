import { describe, expect, it } from "vitest";

import {
  redactRuntimeHistoryPage,
  type RuntimeHistoryPage,
} from "./history.js";

describe("redactRuntimeHistoryPage (P0-3)", () => {
  it("redacts th_svc tokens, Basic auth, short/standard JWTs, PEM blocks, and multi-item Cookie headers in instructions and records", () => {
    const rawSecretText = [
      "service token: th_svc_liveSecretToken12345.part99",
      "auth header: Basic dXNlcjpzZWNyZXQ=",
      "short jwt: eyJhbGc.eyJzdWI.c2lnMTIz",
      "std jwt: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "Cookie: sid=alpha123; csrf=beta456; remember=gamma789",
      "Set-Cookie: session=topsecret; HttpOnly; Path=/",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA123456\n-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const page: RuntimeHistoryPage = {
      status: "available",
      providerKind: "codex",
      source: "codex_rollout",
      snapshot: {
        id: "snap-1",
        threadId: "thread-1",
        capturedAt: "2026-12-21T09:00:00Z",
        recordCount: 1,
        tailState: "clean",
      },
      instructions: {
        status: "available",
        source: "codex_rollout",
        blocks: [
          {
            recordOrdinal: 0,
            recordType: "session_meta",
            field: "base_instructions",
            text: rawSecretText,
          },
        ],
      },
      records: [
        {
          ordinal: 1,
          category: "tool_result",
          nativeType: "tool_result",
          nativeRecord: {
            output: rawSecretText,
          },
          redactedFields: [],
        },
      ],
    };

    const redacted = redactRuntimeHistoryPage(page);
    expect(redacted.instructions.status).toBe("available");
    if (redacted.instructions.status !== "available") return;
    const instructionText = redacted.instructions.blocks[0]!.text;
    const serialized = JSON.stringify(redacted);

    for (const forbidden of [
      "th_svc_liveSecretToken12345",
      "dXNlcjpzZWNyZXQ=",
      "eyJhbGc.eyJzdWI.c2lnMTIz",
      "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "alpha123",
      "beta456",
      "gamma789",
      "topsecret",
      "MIIEpAIBAAKCAQEA123456",
    ]) {
      expect(instructionText).not.toContain(forbidden);
      expect(serialized).not.toContain(forbidden);
    }
    expect(instructionText).toContain("[REDACTED_PRIVATE_KEY]");
    expect(instructionText).toContain("Basic [REDACTED]");
    expect(instructionText).toMatch(/Cookie[:=]\s*\[REDACTED\]/);
    expect(instructionText).toMatch(/Set-Cookie[:=]\s*\[REDACTED\]/);
  });
});

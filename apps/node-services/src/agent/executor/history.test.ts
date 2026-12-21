import { describe, expect, it } from "vitest";

import {
  redactRuntimeHistoryPage,
  type RuntimeHistoryPage,
} from "./history.js";

describe("redactRuntimeHistoryPage (P0-3)", () => {
  it("redacts th_svc tokens, Basic auth, short/standard JWTs, PEM blocks, and multi-item Cookie headers in instructions and records", () => {
    const rawSecretText = [
      "service token: th_svc_liveSecretToken12345.part99",
      'API_KEY="DEMO_NODE_QUOTED"',
      "SECRET='DEMO_NODE_SINGLE'",
      "Authorization: Basic dXNlcjpzZWNyZXQ=",
      "proxy token: Basic cHJveHk6c2VjcmV0",
      "Authorization=[REDACTED] legacyTailSecret44",
      "short jwt: eyJhbGc.eyJzdWI.c2lnMTIz",
      "std jwt: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "Cookie: sid=alpha123; csrf=beta456; remember=gamma789",
      "Cookie=[REDACTED]; b=legacyCookieTail55",
      "Set-Cookie: session=topsecret; HttpOnly; Path=/",
      'prefix {"set-cookie":["a=nodeMultiA; HttpOnly","b=nodeMultiB"],"safe":"preserve-node"}',
      'embedded: {"authorization":"Bearer jsonBearer99","cookie":"c1=v1; c2=jsonCookie88","api_key":"jsonKey77","th_svc_embeddedDynKey":"embeddedDynVal"}',
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA123456\n-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const rawJsonPayload = JSON.stringify({
      authorization: "Basic c3RhbmRhbG9uZTpzZWNyZXQ=",
      cookie: "k1=v1; k2=standaloneCookie66",
      secret: "standaloneSecret33",
      th_svc_standaloneDynKey: "standaloneDynVal",
      safe: "keep-me",
    });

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
          {
            recordOrdinal: 1,
            recordType: "response_item",
            field: "developer_message",
            text: rawJsonPayload,
          },
          {
            recordOrdinal: 2,
            recordType: "response_item",
            field: "developer_message",
            text: 'truncated-cookie {"cookie": "sid=unclosedNodeCookie',
          },
          {
            recordOrdinal: 3,
            recordType: "response_item",
            field: "developer_message",
            text: 'truncated-tokens {"tokens": ["unclosedNodeTok1", "unclosedNodeTok2',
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
            jsonString: rawJsonPayload,
            th_svc_nativeRecordDynKey: "nativeRecordDynVal",
          },
          redactedFields: [],
        },
      ],
    };

    const redacted = redactRuntimeHistoryPage(page);
    expect(redacted.instructions.status).toBe("available");
    if (redacted.instructions.status !== "available") return;
    const instructionText = redacted.instructions.blocks[0]!.text;
    const jsonInstructionText = redacted.instructions.blocks[1]!.text;
    const serialized = JSON.stringify(redacted);

    for (const forbidden of [
      "th_svc_liveSecretToken12345",
      "DEMO_NODE_QUOTED",
      "DEMO_NODE_SINGLE",
      "dXNlcjpzZWNyZXQ=",
      "cHJveHk6c2VjcmV0",
      "legacyTailSecret44",
      "eyJhbGc.eyJzdWI.c2lnMTIz",
      "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "alpha123",
      "beta456",
      "gamma789",
      "legacyCookieTail55",
      "topsecret",
      "nodeMultiA",
      "nodeMultiB",
      "jsonBearer99",
      "jsonCookie88",
      "jsonKey77",
      "th_svc_embeddedDynKey",
      "embeddedDynVal",
      "unclosedNodeCookie",
      "unclosedNodeTok1",
      "unclosedNodeTok2",
      "c3RhbmRhbG9uZTpzZWNyZXQ=",
      "standaloneCookie66",
      "standaloneSecret33",
      "th_svc_standaloneDynKey",
      "standaloneDynVal",
      "th_svc_nativeRecordDynKey",
      "nativeRecordDynVal",
      "MIIEpAIBAAKCAQEA123456",
    ]) {
      expect(instructionText).not.toContain(forbidden);
      expect(jsonInstructionText).not.toContain(forbidden);
      expect(serialized).not.toContain(forbidden);
    }
    expect(instructionText).toContain("[REDACTED_PRIVATE_KEY]");
    expect(instructionText).toContain("Authorization: [REDACTED]");
    expect(instructionText).toContain("Basic [REDACTED]");
    expect(instructionText).toContain('"safe":"preserve-node"');
    expect(instructionText).toMatch(/Cookie[:=]\s*\[REDACTED\]/);
    expect(instructionText).toMatch(/Set-Cookie[:=]\s*\[REDACTED\]/);
    expect(jsonInstructionText).toContain('"safe":"keep-me"');
  });
});

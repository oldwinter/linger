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

  it("sanitizes legacy Daemon redacted_fields[].path segment by segment as JSON Pointer (P0-1)", () => {
    const page: RuntimeHistoryPage = {
      status: "available",
      providerKind: "codex",
      source: "codex_rollout",
      snapshot: {
        id: "snap-legacy",
        threadId: "thread-legacy",
        capturedAt: "2026-12-21T09:00:00Z",
        recordCount: 1,
        tailState: "clean",
      },
      instructions: {
        status: "unavailable",
        source: "codex_rollout",
        reason: "none",
        blocks: [],
      },
      records: [
        {
          ordinal: 1,
          category: "tool_call",
          nativeType: "function_call",
          nativeRecord: { payload: { ok: true } },
          redactedFields: [
            { path: "/arguments/th_svc_legacyDynKey99", reason: "secret" },
            {
              path: "/headers/x~1th_svc_escapedDyn88~01",
              reason: "secret",
            },
            {
              path: "/headers/th_svc_a~1b",
              reason: "secret",
            },
            {
              path: "/files/~1Users~1alice~1private~1key.pem",
              reason: "physical_path",
            },
            { path: "/payload/a~1b/api_key", reason: "secret" },
            { path: `/${"a".repeat(4_094)}é`, reason: "secret" },
            { path: `/${"b".repeat(5_000)}`, reason: "secret" },
          ],
        },
      ],
    };

    const redacted = redactRuntimeHistoryPage(page);
    const paths = redacted.records[0]!.redactedFields.map((f) => f.path);
    const serialized = JSON.stringify(paths);
    for (const forbidden of [
      "th_svc_legacyDynKey99",
      "th_svc_escapedDyn88",
      "th_svc_a",
      "alice",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(paths).toContain("/arguments/[REDACTED]");
    expect(paths).toContain("/headers/[REDACTED]");
    expect(paths).toContain("/files/[REDACTED_PATH]");
    expect(paths).toContain("/payload/a~1b/api_key");
    for (const p of paths) {
      expect(Buffer.byteLength(p, "utf8")).toBeLessThanOrEqual(4_096);
    }
    const multiByteTruncated = paths.find((p) => p.startsWith("/aaaa"));
    expect(multiByteTruncated).toBeDefined();
    expect(Buffer.byteLength(multiByteTruncated!, "utf8")).toBe(4_095);
    const asciiTruncated = paths.find((p) => p.startsWith("/bbbb"));
    expect(asciiTruncated).toBeDefined();
    expect(Buffer.byteLength(asciiTruncated!, "utf8")).toBe(4_096);
  });

  it("scans 64 KiB deeply nested arrays linearly without O(n^2) copying or leakage (P1-4)", () => {
    const bareDeepEmpty = "[".repeat(32_768) + "]".repeat(32_768);
    const prefixedDeepEmpty = "log: " + "[".repeat(32_768) + "]".repeat(32_768);
    const prefixedDeepWithJson =
      "log: " +
      "[".repeat(16_384) +
      '{"cookie":"deepNodeCookie99","safe":"ok"}' +
      "]".repeat(16_384);
    const brokenOuterWrapper =
      'log: {"outer": unquoted_broken, "nested": {"cookie":"nestedNodeCookie77","th_svc_innerDyn77":"secret77","safe":"kept"}}';

    const startedAt = performance.now();
    const page: RuntimeHistoryPage = {
      status: "available",
      providerKind: "codex",
      source: "codex_rollout",
      snapshot: {
        id: "snap-deep",
        threadId: "thread-deep",
        capturedAt: "2026-12-21T09:00:00Z",
        recordCount: 1,
        tailState: "clean",
      },
      instructions: {
        status: "unavailable",
        source: "codex_rollout",
        reason: "none",
        blocks: [],
      },
      records: [
        {
          ordinal: 1,
          category: "tool_result",
          nativeType: "tool_result",
          nativeRecord: {
            bareDeepEmpty,
            prefixedDeepEmpty,
            prefixedDeepWithJson,
            brokenOuterWrapper,
          },
          redactedFields: [],
        },
      ],
    };
    const redacted = redactRuntimeHistoryPage(page);
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(2_000);
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("deepNodeCookie99");
    expect(serialized).not.toContain("nestedNodeCookie77");
    expect(serialized).not.toContain("th_svc_innerDyn77");
    expect(serialized).not.toContain("secret77");
    expect(serialized).toContain('\\"safe\\":\\"ok\\"');
    expect(serialized).toContain('\\"safe\\":\\"kept\\"');
  });
});

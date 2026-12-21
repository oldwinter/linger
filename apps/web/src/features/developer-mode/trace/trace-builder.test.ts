import { describe, expect, it } from "vitest";

import {
  MAX_SPAN_PAYLOAD_BYTES,
  buildExportableDebugSnapshot,
  buildExportableTraceJson,
  buildRunTraceView,
  redactTracePayload,
} from "./trace-builder";

describe("trace-builder", () => {
  it("merges instructions, model steps, MCP tool spans, delivery, and fully redacts/anonymizes exports (P1-3, P1-4)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const trace = buildRunTraceView({
      traceId: "run-secret-123",
      roomId: "room-secret-1",
      messageId: "msg-secret-1",
      agentName: "Research Analyst",
      clientId: "client-uuid-999",
      runCreatedAt: new Date(start).toISOString(),
      runUpdatedAt: new Date(start + 2_000).toISOString(),
      runStatus: "completed",
      presentationEvents: [
        {
          event_ordinal: "1",
          segment_id: "seg-1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "usage.updated",
            model: "omlx:qwen3-32b-q4_k",
            granularity: "delta",
            started_at_unix_ms: start + 100,
            first_item_at_unix_ms: start + 350,
            responded_at_unix_ms: start + 1_900,
            last_usage: {
              input: 500,
              cache_read: 1_500,
              cache_write: 0,
              output: 220,
            },
            cumulative_usage: {
              input: 500,
              cache_read: 1_500,
              cache_write: 0,
              output: 220,
            },
            request_count: 1,
            tool_count: 1,
            tool_error_count: 0,
            tool_total_ms: 400,
            kv_hit_ratio: 0.75,
            steps: [
              {
                sequence: 1,
                model: "omlx:qwen3-32b-q4_k",
                granularity: "delta",
                started_at_unix_ms: start + 100,
                first_item_at_unix_ms: start + 350,
                responded_at_unix_ms: start + 1_900,
                usage: {
                  input: 500,
                  cache_read: 1_500,
                  cache_write: 0,
                  output: 220,
                },
                kv_hit_ratio: 0.75,
              },
            ],
          },
        },
        {
          event_ordinal: "2",
          segment_id: "seg-1",
          created_at: new Date(start + 1_950).toISOString(),
          event: {
            type: "presentation.output_created",
            output_id: "msg-secret-1",
            output_kind: "message",
            surface: "room",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "claude",
        has_native_turn: true,
        truncated: false,
        instructions: {
          status: "available",
          source: "claude_transcript",
          blocks: [
            {
              record_ordinal: 0,
              record_type: "system_prompt",
              field: "system",
              text: [
                "Bearer super-secret-tok-1234",
                "Basic dXNlcjpzZWNyZXQ=",
                "th_svc_liveToken998877.part2",
                "eyJhbGc.eyJzdWI.c2lnMTIz",
                "Cookie: a=1; session=cookieSecret99; b=2",
                "Set-Cookie: sid=setCookieSecret88; HttpOnly",
                "-----BEGIN RSA PRIVATE KEY-----\nPEM_SECRET_LINES\n-----END RSA PRIVATE KEY-----",
              ].join("\n"),
            },
          ],
        },
        records: [
          {
            ordinal: 1,
            timestamp: new Date(start + 450).toISOString(),
            turn_id: "turn-secret-1",
            category: "tool_call",
            native_type: "event_msg.mcp_tool_call_begin",
            tool_call_id: "call-secret-1",
            tool_name: "github.list_checks",
            native_record: {
              payload: {
                invocation: {
                  server: "github",
                  tool: "list_checks",
                  arguments: {
                    repo: "oldwinter/linger",
                    api_key: "sk-live-secret-999999",
                  },
                },
              },
            },
            redacted_fields: [
              {
                path: "payload.invocation.arguments.api_key",
                reason: "secret",
                byte_count: 21,
              },
            ],
          },
          {
            ordinal: 2,
            timestamp: new Date(start + 850).toISOString(),
            turn_id: "turn-secret-1",
            category: "tool_result",
            native_type: "event_msg.mcp_tool_call_end",
            tool_call_id: "call-secret-1",
            tool_name: "github.list_checks",
            native_record: {
              payload: {
                status: "completed",
                output: "All checks green for room-secret-1",
              },
            },
            redacted_fields: [],
          },
        ],
      },
    });

    expect(trace.instructionsStatus).toBe("available");
    expect(trace.totals.estimatedCostUsd).toBe("local_free");
    expect(trace.ttftMs).toBe(250);
    expect(trace.totals.requestCount).toBe(1);
    expect(trace.totals.toolCount).toBe(1);

    // Default export must preserve boolean safety.credentials_redacted === true,
    // renumber spans deterministically, and strip every secret and identifier.
    const exportedDefault = buildExportableTraceJson(trace, {
      includeIdentifiers: false,
    });
    expect(exportedDefault.safety.credentials_redacted).toBe(true);
    expect(typeof exportedDefault.safety.credentials_redacted).toBe("boolean");
    expect(exportedDefault.trace.root_span.id).toBe("span-1");
    expect(exportedDefault.trace.root_span.children[0]?.id).toBe("span-2");
    expect(exportedDefault.trace.root_span.children[0]?.parentId).toBe(
      "span-1",
    );

    const serializedDefault = JSON.stringify(exportedDefault);
    for (const forbidden of [
      "run-secret-123",
      "room-secret-1",
      "msg-secret-1",
      "client-uuid-999",
      "call-secret-1",
      "turn-secret-1",
      "super-secret-tok-1234",
      "dXNlcjpzZWNyZXQ=",
      "th_svc_liveToken998877",
      "eyJhbGc.eyJzdWI.c2lnMTIz",
      "cookieSecret99",
      "setCookieSecret88",
      "PEM_SECRET_LINES",
      "sk-live-secret-999999",
    ]) {
      expect(serializedDefault).not.toContain(forbidden);
    }

    const exportedWithIds = buildExportableTraceJson(trace, {
      includeIdentifiers: true,
    });
    expect(exportedWithIds.safety.credentials_redacted).toBe(true);
    expect(exportedWithIds.trace).toMatchObject({
      trace_id: "run-secret-123",
      room_id: "room-secret-1",
      client_id: "client-uuid-999",
    });
  });

  it("allowlists Debug Snapshot about metadata and scrubs secrets/IDs while keeping credentials_redacted boolean (P1-3, P1-4)", () => {
    const snapshot = buildExportableDebugSnapshot({
      includeIdentifiers: false,
      clientId: "desktop-client-id-secret",
      developerMode: {
        enabled: true,
        isDesktop: true,
        cdpEnabled: true,
        cdpPort: 9222,
        cdpRuntime: {
          active: true,
          host: "127.0.0.1",
          port: 9222,
          source: "config",
          bindState: "listening",
        },
      },
      airgapEnabled: false,
      about: {
        appVersion: "0.16.20",
        shellVersion: "0.16.20",
        platform: "darwin",
        arch: "arm64",
        // Extra fields simulating full Desktop about object must NOT leak.
        ...({
          installId: "install-secret-xyz",
          computerId: "computer-secret-xyz",
          serverUrl: "https://internal.corp.local/secret",
          paths: { userData: "/Users/alice/Library/LingerX" },
        } as Record<string, unknown>),
      },
      recentTraceCount: 2,
      failedRuns: [
        {
          run_id: "run-fail-999",
          agent: { display_name: "Builder" },
          status: "aborted",
          failure: {
            code: "AUTH_ERROR",
            detail: "Bearer leak123456 with th_svc_secret999",
          },
        },
      ],
    });

    expect(snapshot.safety.credentials_redacted).toBe(true);
    const json = JSON.stringify(snapshot);
    for (const forbidden of [
      "desktop-client-id-secret",
      "install-secret-xyz",
      "computer-secret-xyz",
      "internal.corp.local",
      "/Users/alice",
      "run-fail-999",
      "leak123456",
      "th_svc_secret999",
    ]) {
      expect(json).not.toContain(forbidden);
    }
    expect(snapshot.about).toEqual({
      app_version: "0.16.20",
      shell_version: "0.16.20",
      platform: "darwin",
      arch: "arm64",
    });
  });

  it("handles repeated toolCallId unique span IDs, missing results, terminal reconciliation, and turn-scoped duration excluding session_meta (P1-7, P1-8, P2-2)", () => {
    const dayBefore = Date.parse("2026-12-20T09:00:00.000Z");
    const turnStart = Date.parse("2026-12-21T09:00:00.000Z");
    const hugeOutput = "A".repeat(MAX_SPAN_PAYLOAD_BYTES + 20_000);

    const trace = buildRunTraceView({
      traceId: "run-reconcile-1",
      roomId: "room-1",
      agentName: "Builder",
      runCreatedAt: new Date(turnStart).toISOString(),
      runUpdatedAt: new Date(turnStart + 2_000).toISOString(),
      presentationEvents: [
        {
          event_ordinal: "1",
          segment_id: "seg-1",
          created_at: new Date(turnStart + 100).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "opaque-hash-1",
            kind: "tool",
            title: "Run tests",
          },
        },
        {
          event_ordinal: "2",
          segment_id: "seg-1",
          created_at: new Date(turnStart + 1_900).toISOString(),
          event: {
            type: "status.changed",
            status: "stopped",
            outcome: "canceled",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        instructions: {
          status: "available",
          source: "codex_rollout",
          blocks: [
            {
              record_ordinal: 0,
              record_type: "session_meta",
              field: "base_instructions",
              timestamp: new Date(dayBefore).toISOString(),
              text: "Session base from yesterday",
            },
          ],
        },
        records: [
          {
            ordinal: 10,
            timestamp: new Date(turnStart + 200).toISOString(),
            turn_id: "turn-2",
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "dup-call-id",
            tool_name: "shell",
            native_record: { payload: { command: "echo 1" } },
            redacted_fields: [],
          },
          {
            ordinal: 11,
            timestamp: new Date(turnStart + 400).toISOString(),
            turn_id: "turn-2",
            category: "tool_result",
            native_type: "function_call_output",
            tool_call_id: "dup-call-id",
            tool_name: "shell",
            native_record: { payload: { output: hugeOutput } },
            redacted_fields: [],
          },
          {
            ordinal: 12,
            timestamp: new Date(turnStart + 600).toISOString(),
            turn_id: "turn-2",
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "dup-call-id",
            tool_name: "shell",
            native_record: { payload: { command: "echo 2" } },
            redacted_fields: [],
          },
        ],
      },
    });

    // Turn duration MUST exclude yesterday's session_meta timestamp (2s, not 86402s!).
    expect(trace.totalDurationMs).toBe(2_000);
    expect(trace.status).toBe("canceled");

    // Repeated tool_call_id produces distinct unique span IDs (no React duplicate keys).
    const toolSpans = trace.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    expect(toolSpans).toHaveLength(2);
    expect(new Set(toolSpans.map((s) => s.id)).size).toBe(2);

    // First tool call with oversized output is clipped with truncated=true (P2-2).
    expect(toolSpans[0]?.status).toBe("ok");
    expect(toolSpans[0]?.truncated).toBe(true);

    // Second tool call without result is NOT marked "ok" (incomplete!).
    expect(toolSpans[1]?.status).not.toBe("ok");
    expect(toolSpans[1]?.status).toBe("incomplete");

    // No double counting from opaque-hash-1 live tool activity when native tools exist.
    expect(trace.totals.toolCount).toBe(2);
  });

  it("never fabricates completed status when data failed to load or is empty (P1-7)", () => {
    const failedLoad = buildRunTraceView({
      traceId: "run-err",
      roomId: "room-1",
      agentName: "Analyst",
      activityLoadError: true,
    });
    expect(failedLoad.status).toBe("unavailable");

    const emptyUnknown = buildRunTraceView({
      traceId: "run-empty",
      roomId: "room-1",
      agentName: "Analyst",
    });
    expect(emptyUnknown.status).toBe("unknown");
  });

  it("recursively scrubs secret JSON keys while preserving token counts and credentials_redacted boolean", () => {
    const redacted = redactTracePayload({
      authorization: "Bearer abcdef123456",
      credentials_redacted: true,
      nested: {
        client_secret: "shhh",
        input: 1200,
        output: 340,
        note: "token=lmc_abcdef1234567890",
      },
    }) as Record<string, unknown>;

    expect(redacted.authorization).toBe("[REDACTED]");
    expect(redacted.credentials_redacted).toBe(true);
    expect(redacted.nested).toEqual({
      client_secret: "[REDACTED]",
      input: 1200,
      output: 340,
      note: "token=[REDACTED]",
    });
  });
});

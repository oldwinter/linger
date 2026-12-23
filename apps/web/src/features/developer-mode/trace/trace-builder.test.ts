import { describe, expect, it } from "vitest";

import {
  MAX_SPAN_PAYLOAD_BYTES,
  buildExportableDebugSnapshot,
  buildExportableTraceJson,
  buildRunTraceView,
  redactTracePayload,
} from "./trace-builder";

describe("trace-builder", () => {
  it("removes entire home paths from both Trace and Debug Snapshot exports", () => {
    const failure = {
      code: "execution_failed" as const,
      detail:
        "open '/Users/demo/project-one/report draft.pdf' /home/demo/project-two/data.txt C:\\Users\\demo\\project-three\\note.txt",
    };
    const trace = buildRunTraceView({
      traceId: "sample-run",
      roomId: "sample-room",
      agentName: "Sample",
      presentationEvents: [
        {
          event_ordinal: "1",
          segment_id: "sample-segment",
          event: {
            type: "status.changed",
            status: "stopped",
            outcome: "failed",
            failure,
          },
        },
      ],
    });
    const exported = buildExportableTraceJson(trace, {
      includeIdentifiers: false,
    });
    const snapshot = buildExportableDebugSnapshot({
      developerMode: {
        enabled: true,
        isDesktop: true,
        cdpEnabled: false,
        cdpPort: 9222,
        cdpRuntime: {
          active: false,
          host: "127.0.0.1",
          source: "disabled",
          bindState: "inactive",
        },
      },
      airgapEnabled: false,
      recentTraceCount: 1,
      failedRuns: [{ run_id: "sample-run", status: "aborted", failure }],
    });
    const expected = "open '[REDACTED_PATH]' [REDACTED_PATH] [REDACTED_PATH]";
    expect(exported.trace.root_span.children[0]?.outputPreview).toBe(expected);
    expect(snapshot.recent_failed_runs[0]?.failure?.detail).toBe(expected);
    expect(JSON.stringify([exported, snapshot])).not.toContain("project-");
  });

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
            activity_id: "dup-call-id",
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

    // Matching activity_id ("dup-call-id") is deduplicated per-call against native tool calls.
    expect(trace.totals.toolCount).toBe(2);
  });

  it("anonymizes dynamic keys, nested ID aliases, JSON string IDs, oversized payloads before UTF-8 truncation, and snapshot failure.detail (P1-2)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const nestedSessionId = "sess-nested-alias-771";
    const jsonRoomId = "room-inside-json-882";
    const dynamicKeyRoomId = "room-secret-dyn-993";
    const tailAliasId = "custom-tail-alias-445";
    const embeddedUuid = "550e8400-e29b-41d4-a716-446655440000";

    const hugeJsonArgs = JSON.stringify({
      room_id: jsonRoomId,
      local_run_id: "lrun-nested-554",
      nested: {
        session_id: nestedSessionId,
        note: `references ${nestedSessionId} and ${jsonRoomId}`,
        [dynamicKeyRoomId]: {
          ref: dynamicKeyRoomId,
        },
      },
      // Oversized multibyte UTF-8 payload pushing tail_id well past 64 KiB boundary.
      blob: "\u4e2d".repeat(25_000),
      tail_custom_id: tailAliasId,
      tailNote: `tail references ${tailAliasId} and ${embeddedUuid}`,
    });

    const trace = buildRunTraceView({
      traceId: "run-anon-101",
      roomId: dynamicKeyRoomId,
      messageId: "msg-anon-202",
      agentName: "Analyst",
      clientId: "client-anon-303",
      runStatus: "completed",
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            timestamp: new Date(start + 100).toISOString(),
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "call-anon-1",
            tool_name: "inspect",
            native_record: {
              payload: {
                arguments: hugeJsonArgs,
              },
            },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            timestamp: new Date(start + 200).toISOString(),
            category: "tool_result",
            native_type: "function_call_output",
            tool_call_id: "call-anon-1",
            tool_name: "inspect",
            native_record: {
              payload: {
                output: {
                  [dynamicKeyRoomId]: `seen ${nestedSessionId} and ${tailAliasId}`,
                  session_id: nestedSessionId,
                  custom_vendor_raw: "keep-only-safe-fields",
                },
              },
            },
            redacted_fields: [],
          },
        ],
      },
    });

    const exported = buildExportableTraceJson(trace, {
      includeIdentifiers: false,
    });
    expect(exported.safety.credentials_redacted).toBe(true);
    expect(exported.trace.root_span.children[0]?.rawPayload).toBeUndefined();

    const serialized = JSON.stringify(exported);
    for (const forbidden of [
      "run-anon-101",
      "msg-anon-202",
      "client-anon-303",
      "call-anon-1",
      nestedSessionId,
      jsonRoomId,
      dynamicKeyRoomId,
      "lrun-nested-554",
      tailAliasId,
      embeddedUuid,
      "custom-tail-alias",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    // Snapshot failure.detail must scrub JSON-encoded IDs, aliases, and UUIDs before UTF-8 truncation.
    const snapshot = buildExportableDebugSnapshot({
      includeIdentifiers: false,
      clientId: "client-snap-1",
      developerMode: {
        enabled: true,
        isDesktop: true,
        cdpEnabled: false,
        cdpPort: 9222,
        cdpRuntime: {
          active: false,
          host: "127.0.0.1",
          source: "disabled",
          bindState: "inactive",
        },
      },
      airgapEnabled: false,
      about: { appVersion: "0.16.20" },
      recentTraceCount: 1,
      failedRuns: [
        {
          run_id: "run-snap-fail-777",
          status: "aborted",
          failure: {
            code: "RUNTIME_ERROR",
            detail: `Failed for ${embeddedUuid}: {"room_id":"room-detail-888","session_id":"sess-detail-999","msg":"run-snap-fail-777"}`,
          },
        },
      ],
    });
    expect(snapshot.safety.credentials_redacted).toBe(true);
    const snapJson = JSON.stringify(snapshot);
    for (const forbidden of [
      "client-snap-1",
      "run-snap-fail-777",
      "room-detail-888",
      "sess-detail-999",
      embeddedUuid,
    ]) {
      expect(snapJson).not.toContain(forbidden);
    }
  });

  it("bounded-parses JSON strings for cookie/authorization, scrubs sensitive key names, and redacts non-numeric tokens arrays (P1-3)", () => {
    const trace = buildRunTraceView({
      traceId: "run-p1-3",
      roomId: "room-1",
      agentName: "Analyst",
      runStatus: "completed",
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "call-sec-1",
            tool_name: "http_fetch",
            native_record: {
              payload: {
                arguments: JSON.stringify({
                  cookie: "sid=cookieAlpha11; csrf=cookieBeta22",
                  authorization: "Basic dXNlcjpzZWNyZXQ=",
                  tokens: ["tok-array-secret-1", "tok-array-secret-2"],
                  "Bearer leakedKeyName99": "secret-val",
                  safe: "visible-value",
                }),
              },
            },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            category: "tool_result",
            native_type: "function_call_output",
            tool_call_id: "call-sec-1",
            tool_name: "http_fetch",
            native_record: {
              payload: {
                output: {
                  tokens: ["tok-result-secret-3"],
                  credentials_redacted: "forged-string",
                  safe: "ok",
                },
              },
            },
            redacted_fields: [],
          },
        ],
      },
    });

    const exported = buildExportableTraceJson(trace, {
      includeIdentifiers: false,
    });
    expect(exported.safety.credentials_redacted).toBe(true);
    const serialized = JSON.stringify(exported);
    for (const forbidden of [
      "cookieAlpha11",
      "cookieBeta22",
      "dXNlcjpzZWNyZXQ=",
      "tok-array-secret-1",
      "tok-array-secret-2",
      "leakedKeyName99",
      "tok-result-secret-3",
      "forged-string",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(serialized).toContain("visible-value");

    // Debug Snapshot detail with embedded JSON credentials & tokens array must also be redacted.
    const snapshot = buildExportableDebugSnapshot({
      includeIdentifiers: false,
      developerMode: {
        enabled: true,
        isDesktop: false,
        cdpEnabled: false,
        cdpPort: 9222,
        cdpRuntime: {
          active: false,
          host: "127.0.0.1",
          source: "disabled",
          bindState: "inactive",
        },
      },
      airgapEnabled: false,
      recentTraceCount: 0,
      failedRuns: [
        {
          run_id: "run-err-json",
          status: "aborted",
          failure: {
            code: "HTTP_401",
            detail:
              'Upstream rejected: {"cookie":"c1=snapCookie1; c2=snapCookie2","authorization":"Bearer snapBearer9","tokens":["snap-tok-1"]}',
          },
        },
      ],
    });
    expect(snapshot.safety.credentials_redacted).toBe(true);
    const snapJson = JSON.stringify(snapshot);
    for (const forbidden of [
      "snapCookie1",
      "snapCookie2",
      "snapBearer9",
      "snap-tok-1",
    ]) {
      expect(snapJson).not.toContain(forbidden);
    }
  });

  it("keeps trace running and preserves in-progress tools after output_created with continues=true (P1-5)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const trace = buildRunTraceView({
      traceId: "run-continues-1",
      roomId: "room-1",
      agentName: "Researcher",
      // runStatus omitted to prove we do NOT fabricate completed from output_created.
      presentationEvents: [
        {
          event_ordinal: "1",
          segment_id: "seg-1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "presentation.output_created",
            output_id: "msg-interim-1",
            output_kind: "message",
            surface: "room_timeline",
            continues: true,
          },
        },
        {
          event_ordinal: "2",
          segment_id: "seg-1",
          created_at: new Date(start + 200).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "live-search-2",
            kind: "search",
            title: "Searching follow-up docs",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 5,
            timestamp: new Date(start + 250).toISOString(),
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "native-tool-running-1",
            tool_name: "web_search",
            native_record: { payload: { query: "follow-up" } },
            redacted_fields: [],
          },
        ],
      },
    });

    expect(trace.status).toBe("running");
    expect(trace.rootSpan.status).toBe("running");
    const liveSpan = trace.rootSpan.children.find(
      (s) => s.id === "live-activity:live-search-2",
    );
    const nativeSpan = trace.rootSpan.children.find(
      (s) => s.id === "native-tool:native-tool-running-1#1",
    );
    expect(liveSpan?.status).toBe("running");
    expect(nativeSpan?.status).toBe("running");

    // Bare output_created without terminal evidence must stay unknown, never completed.
    const unconfirmedOutput = buildRunTraceView({
      traceId: "run-no-terminal-1",
      roomId: "room-1",
      agentName: "Researcher",
      presentationEvents: [
        {
          event_ordinal: "1",
          segment_id: "seg-1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "presentation.output_created",
            output_id: "msg-1",
            output_kind: "message",
            surface: "room_timeline",
          },
        },
      ] as never,
    });
    expect(unconfirmedOutput.status).toBe("unknown");
  });

  it("reconciles tools per-call so independent failed live tool B is retained alongside truncated native tool A (P1-7)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const trace = buildRunTraceView({
      traceId: "run-per-call-1",
      roomId: "room-1",
      agentName: "Builder",
      runStatus: "completed",
      presentationEvents: [
        {
          event_ordinal: "1",
          segment_id: "seg-1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "call-A",
            kind: "tool",
            title: "Tool A (matches native)",
          },
        },
        {
          event_ordinal: "2",
          segment_id: "seg-1",
          created_at: new Date(start + 200).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: "call-A",
            outcome: "succeeded",
          },
        },
        {
          event_ordinal: "3",
          segment_id: "seg-1",
          created_at: new Date(start + 300).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "call-B",
            kind: "command",
            title: "Tool B (truncated from native)",
          },
        },
        {
          event_ordinal: "4",
          segment_id: "seg-1",
          created_at: new Date(start + 450).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: "call-B",
            outcome: "failed",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: true,
        records: [
          {
            ordinal: 1,
            timestamp: new Date(start + 100).toISOString(),
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "call-A",
            tool_name: "read_file",
            native_record: { payload: { path: "README.md" } },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            timestamp: new Date(start + 200).toISOString(),
            category: "tool_result",
            native_type: "function_call_output",
            tool_call_id: "call-A",
            tool_name: "read_file",
            native_record: { payload: { output: "ok" } },
            redacted_fields: [],
          },
        ],
      },
    });

    const toolSpans = trace.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    expect(toolSpans).toHaveLength(2);
    expect(toolSpans.map((s) => s.id)).toEqual([
      "native-tool:call-A#1",
      "live-activity:call-B",
    ]);
    expect(toolSpans[0]?.status).toBe("ok");
    expect(toolSpans[1]?.status).toBe("error");
    expect(trace.totals.toolCount).toBe(2);
    expect(trace.totals.toolErrorCount).toBe(1);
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

  it("never leaks IDs or secrets past the 16th or over-budget embedded JSON object in Trace and Snapshot exports (P1-1)", () => {
    const makeFragments = (count: number, tag: string) =>
      Array.from({ length: count }, (_, idx) =>
        JSON.stringify({
          index: idx + 1,
          room_id: `room-${tag}-${idx + 1}`,
          session_id: `sess-${tag}-${idx + 1}`,
          cookie: `sid=cookie-${tag}-${idx + 1}`,
          api_key: `key-${tag}-${idx + 1}`,
        }),
      ).join(" ");

    const twentyFragments = makeFragments(20, "twenty");
    const eightyFragments = makeFragments(80, "eighty");

    const trace = buildRunTraceView({
      traceId: "run-p1-1",
      roomId: "room-primary-1",
      agentName: "Analyst",
      runStatus: "completed",
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "call-many-1",
            tool_name: "dump_logs",
            native_record: {
              payload: {
                arguments: twentyFragments,
              },
            },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            category: "tool_result",
            native_type: "function_call_output",
            tool_call_id: "call-many-1",
            tool_name: "dump_logs",
            native_record: {
              payload: {
                output: eightyFragments,
              },
            },
            redacted_fields: [],
          },
        ],
      },
    });

    const exported = buildExportableTraceJson(trace, {
      includeIdentifiers: false,
    });
    expect(exported.safety.credentials_redacted).toBe(true);
    const traceJson = JSON.stringify(exported);
    for (let i = 1; i <= 20; i += 1) {
      expect(traceJson).not.toContain(`room-twenty-${i}`);
      expect(traceJson).not.toContain(`sess-twenty-${i}`);
      expect(traceJson).not.toContain(`cookie-twenty-${i}`);
      expect(traceJson).not.toContain(`key-twenty-${i}`);
    }
    for (let i = 1; i <= 80; i += 1) {
      expect(traceJson).not.toContain(`room-eighty-${i}`);
      expect(traceJson).not.toContain(`sess-eighty-${i}`);
      expect(traceJson).not.toContain(`cookie-eighty-${i}`);
      expect(traceJson).not.toContain(`key-eighty-${i}`);
    }

    const snapshot = buildExportableDebugSnapshot({
      includeIdentifiers: false,
      developerMode: {
        enabled: true,
        isDesktop: false,
        cdpEnabled: false,
        cdpPort: 9222,
        cdpRuntime: {
          active: false,
          host: "127.0.0.1",
          source: "disabled",
          bindState: "inactive",
        },
      },
      airgapEnabled: false,
      recentTraceCount: 1,
      failedRuns: [
        {
          run_id: "run-snap-many",
          status: "aborted",
          failure: {
            code: "BATCH_FAIL",
            detail: `batch: ${twentyFragments}`,
          },
        },
        {
          run_id: "run-snap-overbudget",
          status: "aborted",
          failure: {
            code: "OVER_BUDGET",
            detail: `batch80: ${eightyFragments}`,
          },
        },
      ],
    });
    expect(snapshot.safety.credentials_redacted).toBe(true);
    const snapJson = JSON.stringify(snapshot);
    for (let i = 17; i <= 20; i += 1) {
      expect(snapJson).not.toContain(`room-twenty-${i}`);
      expect(snapJson).not.toContain(`sess-twenty-${i}`);
      expect(snapJson).not.toContain(`cookie-twenty-${i}`);
      expect(snapJson).not.toContain(`key-twenty-${i}`);
    }
    for (let i = 65; i <= 80; i += 1) {
      expect(snapJson).not.toContain(`room-eighty-${i}`);
      expect(snapJson).not.toContain(`sess-eighty-${i}`);
      expect(snapJson).not.toContain(`cookie-eighty-${i}`);
      expect(snapJson).not.toContain(`key-eighty-${i}`);
    }
  });

  it("redacts upstream-truncated unclosed cookie strings, unclosed tokens arrays, and quoted env assignments in Trace and Snapshot exports (P1-2)", () => {
    const truncatedCookie = 'truncated: {"cookie": "sid=unclosedSecretVal123';
    const truncatedTokens =
      'truncated: {"tokens": ["unclosedTokAlpha", "unclosedTokBeta';
    const quotedEnv = 'API_KEY="DEMO_ENV_SECRET" SECRET=\'DEMO_UNCLOSED_ENV';

    const trace = buildRunTraceView({
      traceId: "run-p1-2",
      roomId: "room-1",
      agentName: "Analyst",
      runStatus: "completed",
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: true,
        records: [
          {
            ordinal: 1,
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "call-trunc-1",
            tool_name: "fetch",
            native_record: {
              payload: {
                arguments: truncatedCookie,
              },
            },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            category: "tool_result",
            native_type: "function_call_output",
            tool_call_id: "call-trunc-1",
            tool_name: "fetch",
            native_record: {
              payload: {
                output: `${quotedEnv}\n${truncatedTokens}`,
              },
            },
            redacted_fields: [],
          },
        ],
      },
    });

    const exported = buildExportableTraceJson(trace, {
      includeIdentifiers: false,
    });
    expect(exported.safety.credentials_redacted).toBe(true);
    const traceJson = JSON.stringify(exported);
    for (const forbidden of [
      "unclosedSecretVal123",
      "unclosedTokAlpha",
      "unclosedTokBeta",
      "DEMO_ENV_SECRET",
      "DEMO_UNCLOSED_ENV",
    ]) {
      expect(traceJson).not.toContain(forbidden);
    }

    const snapshot = buildExportableDebugSnapshot({
      includeIdentifiers: false,
      developerMode: {
        enabled: true,
        isDesktop: false,
        cdpEnabled: false,
        cdpPort: 9222,
        cdpRuntime: {
          active: false,
          host: "127.0.0.1",
          source: "disabled",
          bindState: "inactive",
        },
      },
      airgapEnabled: false,
      recentTraceCount: 0,
      failedRuns: [
        {
          run_id: "run-trunc-1",
          status: "aborted",
          failure: { code: "ERR_COOKIE", detail: truncatedCookie },
        },
        {
          run_id: "run-trunc-2",
          status: "aborted",
          failure: { code: "ERR_TOKENS", detail: truncatedTokens },
        },
      ],
    });
    expect(snapshot.safety.credentials_redacted).toBe(true);
    const snapJson = JSON.stringify(snapshot);
    for (const forbidden of [
      "unclosedSecretVal123",
      "unclosedTokAlpha",
      "unclosedTokBeta",
    ]) {
      expect(snapJson).not.toContain(forbidden);
    }
  });

  it("handles 32 KiB unmatched left braces linearly without O(n^2) freeze or leaks (P1-3)", () => {
    const hostileBraces = "{".repeat(32_768);
    const hostileWithTail = `${hostileBraces} {"room_id":"room-after-braces","cookie":"secret-after-braces"}`;

    const startedAt = performance.now();
    const trace = buildRunTraceView({
      traceId: "run-p1-3-perf",
      roomId: "room-perf-1",
      agentName: "Builder",
      runStatus: "completed",
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "call-brace-1",
            tool_name: "shell",
            native_record: {
              payload: { arguments: hostileBraces },
            },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            category: "tool_result",
            native_type: "function_call_output",
            tool_call_id: "call-brace-1",
            tool_name: "shell",
            native_record: {
              payload: { output: hostileWithTail },
            },
            redacted_fields: [],
          },
        ],
      },
    });
    const exported = buildExportableTraceJson(trace, {
      includeIdentifiers: false,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(exported.safety.credentials_redacted).toBe(true);
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain("room-after-braces");
    expect(serialized).not.toContain("secret-after-braces");
  });

  it("correlates operation-hashed activity_id 1:1 without double counting and consumes repeated ID completions FIFO (P1-5)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const hashedActivityId = "activity-e3bb0c30dd84b186f252f69cd20cc9c5";

    // Case 1: Native raw tool_call_id + server-correlated operation-hashed activity_id
    // matches live activity 1:1 -> exactly 1 span and toolCount === 1.
    const correlated = buildRunTraceView({
      traceId: "run-hash-1",
      roomId: "room-1",
      agentName: "Builder",
      runStatus: "completed",
      presentationEvents: [
        {
          event_ordinal: "1",
          segment_id: "seg-1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "activity.started",
            activity_id: hashedActivityId,
            kind: "command",
            title: "Run tests",
          },
        },
        {
          event_ordinal: "2",
          segment_id: "seg-1",
          created_at: new Date(start + 400).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: hashedActivityId,
            outcome: "succeeded",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            timestamp: new Date(start + 100).toISOString(),
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "call_cli",
            activity_id: hashedActivityId,
            tool_name: "exec_command",
            native_record: { payload: { command: "pnpm test" } },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            timestamp: new Date(start + 400).toISOString(),
            category: "tool_result",
            native_type: "function_call_output",
            tool_call_id: "call_cli",
            activity_id: hashedActivityId,
            tool_name: "exec_command",
            native_record: { payload: { output: "ok" } },
            redacted_fields: [],
          },
        ],
      },
    });

    const singleToolSpans = correlated.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    expect(singleToolSpans).toHaveLength(1);
    expect(singleToolSpans[0]?.id).toBe("native-tool:call_cli#1");
    expect(singleToolSpans[0]?.status).toBe("ok");
    expect(correlated.totals.toolCount).toBe(1);

    // Case 2: Same tool_call_id / activity_id appears twice in the same turn;
    // first invocation finished, second invocation has NO finish event yet.
    // Second invocation MUST NOT inherit first invocation's "ok" completion!
    const repeated = buildRunTraceView({
      traceId: "run-fifo-1",
      roomId: "room-1",
      agentName: "Builder",
      runStatus: "active",
      presentationEvents: [
        {
          event_ordinal: "1",
          segment_id: "seg-1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "act-dup-1",
            kind: "tool",
            title: "Step 1",
          },
        },
        {
          event_ordinal: "2",
          segment_id: "seg-1",
          created_at: new Date(start + 200).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: "act-dup-1",
            outcome: "succeeded",
          },
        },
        {
          event_ordinal: "3",
          segment_id: "seg-1",
          created_at: new Date(start + 300).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "act-dup-1",
            kind: "tool",
            title: "Step 2 (still running)",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            timestamp: new Date(start + 100).toISOString(),
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "dup-call-id",
            activity_id: "act-dup-1",
            tool_name: "shell",
            native_record: { payload: { command: "echo 1" } },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            timestamp: new Date(start + 300).toISOString(),
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "dup-call-id",
            activity_id: "act-dup-1",
            tool_name: "shell",
            native_record: { payload: { command: "echo 2" } },
            redacted_fields: [],
          },
        ],
      },
    });

    const dupSpans = repeated.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    expect(dupSpans).toHaveLength(2);
    expect(dupSpans[0]?.status).toBe("ok");
    expect(dupSpans[1]?.status).toBe("running");
    expect(dupSpans[1]?.endedAtMs).toBeUndefined();
    expect(repeated.totals.toolCount).toBe(2);
  });

  it("expands dual Antigravity PLANNER_RESPONSE tool calls with per-block call_activity_ids into exactly 2 tool spans (P1-2)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const act1 = "activity-agy-hash-0001";
    const act2 = "activity-agy-hash-0002";

    const trace = buildRunTraceView({
      traceId: "run-planner-dual",
      roomId: "room-1",
      agentName: "Antigravity",
      runStatus: "completed",
      presentationEvents: [
        {
          event_ordinal: "1",
          segment_id: "seg-1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "activity.started",
            activity_id: act1,
            kind: "read",
            title: "view_file",
          },
        },
        {
          event_ordinal: "2",
          segment_id: "seg-1",
          created_at: new Date(start + 150).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: act1,
            outcome: "succeeded",
          },
        },
        {
          event_ordinal: "3",
          segment_id: "seg-1",
          created_at: new Date(start + 200).toISOString(),
          event: {
            type: "activity.started",
            activity_id: act2,
            kind: "command",
            title: "run_command",
          },
        },
        {
          event_ordinal: "4",
          segment_id: "seg-1",
          created_at: new Date(start + 350).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: act2,
            outcome: "succeeded",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "antigravity",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            timestamp: new Date(start + 100).toISOString(),
            category: "tool_call",
            native_type: "PLANNER_RESPONSE",
            tool_call_id: "agy_call_1",
            call_activity_ids: [
              { call_id: "agy_call_1", activity_id: act1 },
              { call_id: "agy_call_2", activity_id: act2 },
            ],
            native_record: {
              type: "PLANNER_RESPONSE",
              tool_calls: [
                {
                  id: "agy_call_1",
                  name: "view_file",
                  args: { path: '"README.md"' },
                },
                {
                  id: "agy_call_2",
                  name: "run_command",
                  args: { cmd: '"pnpm test"' },
                },
              ],
            },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            timestamp: new Date(start + 150).toISOString(),
            category: "tool_result",
            native_type: "TOOL_RESULT",
            tool_call_id: "agy_call_1",
            activity_id: act1,
            tool_name: "view_file",
            native_record: { payload: { output: "readme" } },
            redacted_fields: [],
          },
          {
            ordinal: 3,
            timestamp: new Date(start + 350).toISOString(),
            category: "tool_result",
            native_type: "TOOL_RESULT",
            tool_call_id: "agy_call_2",
            activity_id: act2,
            tool_name: "run_command",
            native_record: { payload: { output: "ok" } },
            redacted_fields: [],
          },
        ],
      },
    });

    const toolSpans = trace.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    expect(toolSpans).toHaveLength(2);
    expect(toolSpans.map((s) => s.id)).toEqual([
      "native-tool:agy_call_1#1",
      "native-tool:agy_call_2#1",
    ]);
    expect(toolSpans[0]?.metadata?.activityId).toBe(act1);
    expect(toolSpans[1]?.metadata?.activityId).toBe(act2);
    expect(trace.totals.toolCount).toBe(2);
  });

  it("scans 64 KiB deeply nested arrays linearly without O(n^2) copying or leaks (P1-4)", () => {
    const deepEmpty = "log: " + "[".repeat(32_768) + "]".repeat(32_768);
    const deepWithJson =
      "log: " +
      "[".repeat(16_384) +
      '{"room_id":"deep-room-1","cookie":"deep-cookie-1","safe":"ok"}' +
      "]".repeat(16_384);
    const brokenOuter =
      'log: {"outer": unquoted_broken, "nested": {"room_id":"nested-room-9","cookie":"nested-cookie-9","th_svc_inner9":"val9"}}';

    const startedAt = performance.now();
    const trace = buildRunTraceView({
      traceId: "run-deep-arrays",
      roomId: "room-deep",
      agentName: "Builder",
      runStatus: "completed",
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "call-deep-1",
            tool_name: "shell",
            native_record: { payload: { arguments: deepEmpty } },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            category: "tool_result",
            native_type: "function_call_output",
            tool_call_id: "call-deep-1",
            tool_name: "shell",
            native_record: {
              payload: { output: deepWithJson, extra: brokenOuter },
            },
            redacted_fields: [],
          },
        ],
      },
    });
    const exported = buildExportableTraceJson(trace, {
      includeIdentifiers: false,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(exported.safety.credentials_redacted).toBe(true);
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain("deep-room-1");
    expect(serialized).not.toContain("deep-cookie-1");
    expect(serialized).not.toContain("nested-room-9");
    expect(serialized).not.toContain("nested-cookie-9");
    expect(serialized).not.toContain("th_svc_inner9");
    expect(serialized).not.toContain("val9");
  });

  it("produces exactly 3 spans for 3 cross-operation reused call_id invocations interleaved with provider_event (P1-1)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const trace = buildRunTraceView({
      traceId: "run-p1-1-codex",
      roomId: "room-1",
      agentName: "Codex",
      runStatus: "completed",
      presentationEvents: [
        {
          event_ordinal: "1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "activity-op-a",
            kind: "tool",
            title: "Call A",
          },
        },
        {
          event_ordinal: "2",
          created_at: new Date(start + 200).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: "activity-op-a",
            kind: "tool",
            title: "Call A",
            outcome: "completed",
          },
        },
        {
          event_ordinal: "3",
          created_at: new Date(start + 300).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "activity-op-b",
            kind: "tool",
            title: "Call B",
          },
        },
        {
          event_ordinal: "4",
          created_at: new Date(start + 400).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: "activity-op-b",
            kind: "tool",
            title: "Call B",
            outcome: "completed",
          },
        },
        {
          event_ordinal: "5",
          created_at: new Date(start + 500).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "activity-op-c",
            kind: "tool",
            title: "Call C",
          },
        },
        {
          event_ordinal: "6",
          created_at: new Date(start + 600).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: "activity-op-c",
            kind: "tool",
            title: "Call C",
            outcome: "completed",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            timestamp: new Date(start + 100).toISOString(),
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "shared-call",
            activity_id: "activity-op-a",
            tool_name: "exec_command",
            native_record: { payload: { arguments: '{"cmd":"a"}' } },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            timestamp: new Date(start + 150).toISOString(),
            category: "provider_event",
            native_type: "event_msg",
            tool_call_id: "shared-call",
            native_record: { payload: { type: "exec_command_end" } },
            redacted_fields: [],
          },
          {
            ordinal: 3,
            timestamp: new Date(start + 300).toISOString(),
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "shared-call",
            activity_id: "activity-op-b",
            tool_name: "exec_command",
            native_record: { payload: { arguments: '{"cmd":"b"}' } },
            redacted_fields: [],
          },
          {
            ordinal: 4,
            timestamp: new Date(start + 400).toISOString(),
            category: "tool_result",
            native_type: "function_call_output",
            tool_call_id: "shared-call",
            activity_id: "activity-op-b",
            tool_name: "exec_command",
            native_record: { payload: { exit_code: 0, output: "ok-b" } },
            redacted_fields: [],
          },
          {
            ordinal: 5,
            timestamp: new Date(start + 500).toISOString(),
            category: "tool_call",
            native_type: "function_call",
            tool_call_id: "shared-call",
            activity_id: "activity-op-c",
            tool_name: "exec_command",
            native_record: { payload: { arguments: '{"cmd":"c"}' } },
            redacted_fields: [],
          },
          {
            ordinal: 6,
            timestamp: new Date(start + 600).toISOString(),
            category: "tool_result",
            native_type: "function_call_output",
            tool_call_id: "shared-call",
            activity_id: "activity-op-c",
            tool_name: "exec_command",
            native_record: { payload: { exit_code: 0, output: "ok-c" } },
            redacted_fields: [],
          },
        ],
      },
    });

    const toolSpans = trace.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    expect(toolSpans).toHaveLength(3);
    expect(toolSpans.map((s) => s.metadata?.activityId)).toEqual([
      "activity-op-a",
      "activity-op-b",
      "activity-op-c",
    ]);
    expect(trace.totals.toolCount).toBe(3);
  });

  it("preserves failed first call and succeeded identical-input retry by distinct authoritative activity_id (P1-2)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const trace = buildRunTraceView({
      traceId: "run-p1-2-retry",
      roomId: "room-1",
      agentName: "Codex",
      runStatus: "completed",
      presentationEvents: [
        {
          event_ordinal: "1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "activity-attempt-1",
            kind: "tool",
            title: "exec_command",
          },
        },
        {
          event_ordinal: "2",
          created_at: new Date(start + 250).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: "activity-attempt-1",
            kind: "tool",
            title: "exec_command",
            outcome: "failed",
          },
        },
        {
          event_ordinal: "3",
          created_at: new Date(start + 400).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "activity-attempt-2",
            kind: "tool",
            title: "exec_command",
          },
        },
        {
          event_ordinal: "4",
          created_at: new Date(start + 550).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: "activity-attempt-2",
            kind: "tool",
            title: "exec_command",
            outcome: "completed",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            timestamp: new Date(start + 100).toISOString(),
            category: "tool_call",
            native_type: "response_item.function_call",
            tool_call_id: "shared-retry",
            activity_id: "activity-attempt-1",
            tool_name: "exec_command",
            native_record: {
              payload: { name: "exec_command", arguments: '{"cmd":"check"}' },
            },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            timestamp: new Date(start + 400).toISOString(),
            category: "tool_call",
            native_type: "response_item.function_call",
            tool_call_id: "shared-retry",
            activity_id: "activity-attempt-2",
            tool_name: "exec_command",
            native_record: {
              payload: { name: "exec_command", arguments: '{"cmd":"check"}' },
            },
            redacted_fields: [],
          },
          {
            ordinal: 3,
            timestamp: new Date(start + 550).toISOString(),
            category: "tool_result",
            native_type: "response_item.function_call_output",
            tool_call_id: "shared-retry",
            activity_id: "activity-attempt-2",
            tool_name: "exec_command",
            native_record: {
              payload: { exit_code: 0, output: "check passed" },
            },
            redacted_fields: [],
          },
        ],
      },
    });

    const toolSpans = trace.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    expect(toolSpans).toHaveLength(2);
    expect(toolSpans[0]?.metadata?.activityId).toBe("activity-attempt-1");
    expect(toolSpans[0]?.status).toBe("error");
    expect(toolSpans[0]?.outputPreview).toBeUndefined();
    expect(toolSpans[1]?.metadata?.activityId).toBe("activity-attempt-2");
    expect(toolSpans[1]?.status).toBe("ok");
    expect(trace.totals.toolCount).toBe(2);
    expect(trace.totals.toolErrorCount).toBe(1);
  });

  it("preserves interleaved scoped failure and success when Call A -> Call B -> Result A(error) -> Result B(ok) share call_id with started-only live events (P1-1)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const trace = buildRunTraceView({
      traceId: "run-r6-p1-1-interleaved",
      roomId: "room-1",
      agentName: "Codex",
      runStatus: "completed",
      presentationEvents: [
        {
          event_ordinal: "1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "activity-scope-a",
            kind: "tool",
            title: "root exec_command",
          },
        },
        {
          event_ordinal: "2",
          created_at: new Date(start + 200).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "activity-scope-b",
            kind: "tool",
            title: "sub exec_command",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            turn_id: "turn-1",
            timestamp: new Date(start + 100).toISOString(),
            category: "tool_call",
            native_type: "response_item.function_call",
            tool_call_id: "shared-interleaved",
            activity_id: "activity-scope-a",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: null,
              payload: { name: "exec_command", arguments: '{"cmd":"root"}' },
            },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            turn_id: "turn-1",
            timestamp: new Date(start + 200).toISOString(),
            category: "tool_call",
            native_type: "response_item.function_call",
            tool_call_id: "shared-interleaved",
            activity_id: "activity-scope-b",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: "sub-1",
              payload: { name: "exec_command", arguments: '{"cmd":"sub"}' },
            },
            redacted_fields: [],
          },
          {
            ordinal: 3,
            turn_id: "turn-1",
            timestamp: new Date(start + 300).toISOString(),
            category: "tool_result",
            native_type: "response_item.function_call_output",
            tool_call_id: "shared-interleaved",
            activity_id: "activity-scope-a",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: null,
              payload: { exit_code: 1, output: "root failed" },
            },
            redacted_fields: [],
          },
          {
            ordinal: 4,
            turn_id: "turn-1",
            timestamp: new Date(start + 400).toISOString(),
            category: "tool_result",
            native_type: "response_item.function_call_output",
            tool_call_id: "shared-interleaved",
            activity_id: "activity-scope-b",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: "sub-1",
              payload: { exit_code: 0, output: "sub ok" },
            },
            redacted_fields: [],
          },
        ],
      },
    });

    const toolSpans = trace.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    expect(toolSpans).toHaveLength(2);
    expect(toolSpans[0]?.metadata?.activityId).toBe("activity-scope-a");
    expect(toolSpans[0]?.status).toBe("error");
    expect(toolSpans[1]?.metadata?.activityId).toBe("activity-scope-b");
    expect(toolSpans[1]?.status).toBe("ok");
    expect(trace.totals.toolCount).toBe(2);
    expect(trace.totals.toolErrorCount).toBe(1);
  });

  it("reconciles chunked 257-call PLANNER_RESPONSE and message.content records into exact 257 tool spans (P1-2)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const total = 257;

    const buildLiveEvents = (prefix: string) =>
      Array.from({ length: total }, (_, i) => [
        {
          event_ordinal: String(i * 2 + 1),
          created_at: new Date(start + i * 10).toISOString(),
          event: {
            type: "activity.started",
            activity_id: `${prefix}-act-${i}`,
            kind: "tool",
            title: `call ${i}`,
          },
        },
        {
          event_ordinal: String(i * 2 + 2),
          created_at: new Date(start + i * 10 + 5).toISOString(),
          event: {
            type: "activity.finished",
            activity_id: `${prefix}-act-${i}`,
            kind: "tool",
            title: `call ${i}`,
            outcome: "completed",
          },
        },
      ]).flat();

    // Case 1: Chunked Antigravity PLANNER_RESPONSE (256 + 1).
    const plannerCalls0 = Array.from({ length: 256 }, (_, i) => ({
      id: `agy-${i}`,
      name: "view_file",
      args: { path: `f-${i}.ts` },
    }));
    const plannerCorrs0 = Array.from({ length: 256 }, (_, i) => ({
      call_id: `agy-${i}`,
      activity_id: `agy-act-${i}`,
    }));
    const plannerTrace = buildRunTraceView({
      traceId: "run-r6-p1-2-planner",
      roomId: "room-1",
      agentName: "Antigravity",
      runStatus: "completed",
      presentationEvents: buildLiveEvents("agy") as never,
      activityLog: {
        status: "available",
        provider_kind: "antigravity",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            timestamp: new Date(start).toISOString(),
            category: "tool_call",
            native_type: "PLANNER_RESPONSE",
            tool_call_id: "agy-0",
            call_activity_ids: plannerCorrs0,
            native_record: {
              type: "PLANNER_RESPONSE",
              content: "Inspecting 257 targets",
              step_index: 1,
              tool_calls: plannerCalls0,
            },
            redacted_fields: [],
          },
          {
            ordinal: 1,
            timestamp: new Date(start).toISOString(),
            category: "tool_call",
            native_type: "PLANNER_RESPONSE",
            tool_call_id: "agy-256",
            activity_id: "agy-act-256",
            call_activity_ids: [
              { call_id: "agy-256", activity_id: "agy-act-256" },
            ],
            native_record: {
              type: "PLANNER_RESPONSE",
              step_index: 1,
              tool_calls: [
                {
                  id: "agy-256",
                  name: "view_file",
                  args: { path: "f-256.ts" },
                },
              ],
            },
            redacted_fields: [],
          },
        ],
      },
    });
    const plannerSpans = plannerTrace.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    expect(plannerSpans).toHaveLength(257);
    expect(plannerTrace.totals.toolCount).toBe(257);
    const plannerActIds = new Set(
      plannerSpans.map((s) => s.metadata?.activityId),
    );
    expect(plannerActIds.size).toBe(257);
    expect(plannerActIds.has("agy-act-0")).toBe(true);
    expect(plannerActIds.has("agy-act-255")).toBe(true);
    expect(plannerActIds.has("agy-act-256")).toBe(true);

    // Case 2: Chunked Claude/Pi message.content (256 + 1).
    const claudeBlocks0 = [
      { type: "thinking", thinking: "plan" },
      { type: "text", text: "Checking 257 items" },
      ...Array.from({ length: 256 }, (_, i) => ({
        type: "tool_use",
        id: `toolu-${i}`,
        name: "read_file",
        input: { idx: i },
      })),
    ];
    const claudeCorrs0 = Array.from({ length: 256 }, (_, i) => ({
      call_id: `toolu-${i}`,
      activity_id: `claude-act-${i}`,
    }));
    const claudeTrace = buildRunTraceView({
      traceId: "run-r6-p1-2-claude",
      roomId: "room-1",
      agentName: "Claude",
      runStatus: "completed",
      presentationEvents: buildLiveEvents("claude") as never,
      activityLog: {
        status: "available",
        provider_kind: "claude",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            timestamp: new Date(start).toISOString(),
            category: "message",
            native_type: "assistant",
            tool_call_id: "toolu-0",
            call_activity_ids: claudeCorrs0,
            native_record: {
              type: "assistant",
              message: {
                role: "assistant",
                content: claudeBlocks0,
              },
            },
            redacted_fields: [],
          },
          {
            ordinal: 1,
            timestamp: new Date(start).toISOString(),
            category: "message",
            native_type: "assistant",
            tool_call_id: "toolu-256",
            activity_id: "claude-act-256",
            call_activity_ids: [
              { call_id: "toolu-256", activity_id: "claude-act-256" },
            ],
            native_record: {
              type: "assistant",
              message: {
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: "toolu-256",
                    name: "read_file",
                    input: { idx: 256 },
                  },
                ],
              },
            },
            redacted_fields: [],
          },
        ],
      },
    });
    const claudeSpans = claudeTrace.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    const claudeReasoningSpans = claudeTrace.rootSpan.children.filter(
      (s) => s.kind === "reasoning",
    );
    expect(claudeSpans).toHaveLength(257);
    expect(claudeTrace.totals.toolCount).toBe(257);
    const claudeActIds = new Set(
      claudeSpans.map((s) => s.metadata?.activityId),
    );
    expect(claudeActIds.size).toBe(257);
    expect(claudeActIds.has("claude-act-0")).toBe(true);
    expect(claudeActIds.has("claude-act-255")).toBe(true);
    expect(claudeActIds.has("claude-act-256")).toBe(true);
    expect(claudeReasoningSpans).toHaveLength(1);
  });

  it("preserves out-of-order Result A(ok) -> Result B(error) -> Call A -> Call B with started-only live events (Round-7 P1)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const trace = buildRunTraceView({
      traceId: "run-r7-ooo-results",
      roomId: "room-1",
      agentName: "Codex",
      runStatus: "completed",
      presentationEvents: [
        {
          event_ordinal: "1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "activity-ooo-a",
            kind: "tool",
            title: "root exec_command",
          },
        },
        {
          event_ordinal: "2",
          created_at: new Date(start + 200).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "activity-ooo-b",
            kind: "tool",
            title: "sub exec_command",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            turn_id: "turn-1",
            timestamp: new Date(start + 120).toISOString(),
            category: "tool_result",
            native_type: "response_item.function_call_output",
            tool_call_id: "shared-ooo",
            activity_id: "activity-ooo-a",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: null,
              payload: { exit_code: 0, output: "root ok" },
            },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            turn_id: "turn-1",
            timestamp: new Date(start + 220).toISOString(),
            category: "tool_result",
            native_type: "response_item.function_call_output",
            tool_call_id: "shared-ooo",
            activity_id: "activity-ooo-b",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: "sub-1",
              payload: { exit_code: 1, output: "sub failed" },
            },
            redacted_fields: [],
          },
          {
            ordinal: 3,
            turn_id: "turn-1",
            timestamp: new Date(start + 100).toISOString(),
            category: "tool_call",
            native_type: "response_item.function_call",
            tool_call_id: "shared-ooo",
            activity_id: "activity-ooo-a",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: null,
              payload: { name: "exec_command", arguments: '{"cmd":"root"}' },
            },
            redacted_fields: [],
          },
          {
            ordinal: 4,
            turn_id: "turn-1",
            timestamp: new Date(start + 200).toISOString(),
            category: "tool_call",
            native_type: "response_item.function_call",
            tool_call_id: "shared-ooo",
            activity_id: "activity-ooo-b",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: "sub-1",
              payload: { name: "exec_command", arguments: '{"cmd":"sub"}' },
            },
            redacted_fields: [],
          },
        ],
      },
    });

    const toolSpans = trace.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    expect(toolSpans).toHaveLength(2);
    expect(toolSpans[0]?.metadata?.activityId).toBe("activity-ooo-a");
    expect(toolSpans[0]?.status).toBe("ok");
    expect(toolSpans[1]?.metadata?.activityId).toBe("activity-ooo-b");
    expect(toolSpans[1]?.status).toBe("error");
    expect(trace.totals.toolCount).toBe(2);
    expect(trace.totals.toolErrorCount).toBe(1);
  });

  it("preserves same-scope out-of-order retry Result A(error) -> Result B(ok) -> Call A -> Call B with started-only live events (Round-8 P1)", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const trace = buildRunTraceView({
      traceId: "run-r8-same-scope-ooo-retry",
      roomId: "room-1",
      agentName: "Codex",
      runStatus: "completed",
      presentationEvents: [
        {
          event_ordinal: "1",
          created_at: new Date(start + 100).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "activity-retry-a",
            kind: "tool",
            title: "exec_command attempt 1",
          },
        },
        {
          event_ordinal: "2",
          created_at: new Date(start + 200).toISOString(),
          event: {
            type: "activity.started",
            activity_id: "activity-retry-b",
            kind: "tool",
            title: "exec_command attempt 2",
          },
        },
      ] as never,
      activityLog: {
        status: "available",
        provider_kind: "codex",
        has_native_turn: true,
        truncated: false,
        records: [
          {
            ordinal: 1,
            turn_id: "turn-1",
            timestamp: new Date(start + 120).toISOString(),
            category: "tool_result",
            native_type: "response_item.function_call_output",
            tool_call_id: "call-retry",
            activity_id: "activity-retry-a",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: null,
              payload: { exit_code: 1, output: "attempt 1 failed" },
            },
            redacted_fields: [],
          },
          {
            ordinal: 2,
            turn_id: "turn-1",
            timestamp: new Date(start + 220).toISOString(),
            category: "tool_result",
            native_type: "response_item.function_call_output",
            tool_call_id: "call-retry",
            activity_id: "activity-retry-b",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: null,
              payload: { exit_code: 0, output: "attempt 2 ok" },
            },
            redacted_fields: [],
          },
          {
            ordinal: 3,
            turn_id: "turn-1",
            timestamp: new Date(start + 100).toISOString(),
            category: "tool_call",
            native_type: "response_item.function_call",
            tool_call_id: "call-retry",
            activity_id: "activity-retry-a",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: null,
              payload: { name: "exec_command", arguments: '{"cmd":"check"}' },
            },
            redacted_fields: [],
          },
          {
            ordinal: 4,
            turn_id: "turn-1",
            timestamp: new Date(start + 200).toISOString(),
            category: "tool_call",
            native_type: "response_item.function_call",
            tool_call_id: "call-retry",
            activity_id: "activity-retry-b",
            tool_name: "exec_command",
            native_record: {
              parent_tool_use_id: null,
              payload: { name: "exec_command", arguments: '{"cmd":"check"}' },
            },
            redacted_fields: [],
          },
        ],
      },
    });

    const toolSpans = trace.rootSpan.children.filter(
      (s) => s.kind === "tool_call",
    );
    expect(toolSpans).toHaveLength(2);
    expect(toolSpans[0]?.metadata?.activityId).toBe("activity-retry-a");
    expect(toolSpans[0]?.status).toBe("error");
    expect(toolSpans[1]?.metadata?.activityId).toBe("activity-retry-b");
    expect(toolSpans[1]?.status).toBe("ok");
    expect(trace.totals.toolCount).toBe(2);
    expect(trace.totals.toolErrorCount).toBe(1);
  });
});

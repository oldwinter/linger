import { describe, expect, it } from "vitest";

import {
  buildExportableTraceJson,
  buildRunTraceView,
  redactTracePayload,
} from "./trace-builder";

describe("trace-builder", () => {
  it("merges instructions, model steps, MCP tool spans, delivery, and redacts secrets", () => {
    const start = Date.parse("2026-12-21T09:00:00.000Z");
    const trace = buildRunTraceView({
      traceId: "run-123",
      roomId: "room-1",
      messageId: "msg-1",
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
            output_id: "msg-1",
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
              text: "System prompt with leaked Bearer super-secret-tok-1234",
            },
          ],
        },
        records: [
          {
            ordinal: 1,
            timestamp: new Date(start + 450).toISOString(),
            turn_id: "turn-1",
            category: "tool_call",
            native_type: "event_msg.mcp_tool_call_begin",
            tool_call_id: "call-1",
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
            turn_id: "turn-1",
            category: "tool_result",
            native_type: "event_msg.mcp_tool_call_end",
            tool_call_id: "call-1",
            tool_name: "github.list_checks",
            native_record: {
              payload: {
                status: "completed",
                output: "All checks green",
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

    const promptSpan = trace.rootSpan.children.find(
      (span) => span.kind === "prompt_assembly",
    );
    expect(promptSpan).toBeDefined();
    expect(JSON.stringify(promptSpan?.inputPreview)).not.toContain(
      "super-secret-tok-1234",
    );

    const mcpSpan = trace.rootSpan.children.find(
      (span) => span.kind === "mcp_call",
    );
    expect(mcpSpan?.name).toBe("github.list_checks");
    expect(mcpSpan?.durationMs).toBe(400);
    expect(mcpSpan?.redactedFields).toHaveLength(1);
    expect(JSON.stringify(mcpSpan?.inputPreview)).not.toContain(
      "sk-live-secret-999999",
    );

    // Export omits local IDs by default and includes them only when opted in.
    const exportedDefault = buildExportableTraceJson(trace, {
      includeIdentifiers: false,
    });
    expect(exportedDefault.safety.credentials_redacted).toBe(true);
    expect(exportedDefault.trace).not.toHaveProperty("client_id");
    expect(exportedDefault.trace).not.toHaveProperty("room_id");

    const exportedWithIds = buildExportableTraceJson(trace, {
      includeIdentifiers: true,
    });
    expect(exportedWithIds.trace).toMatchObject({
      trace_id: "run-123",
      room_id: "room-1",
      client_id: "client-uuid-999",
    });
  });

  it("recursively scrubs secret JSON keys while preserving token count fields", () => {
    const redacted = redactTracePayload({
      authorization: "Bearer abcdef123456",
      nested: {
        client_secret: "shhh",
        input: 1200,
        output: 340,
        note: "token=lmc_abcdef1234567890",
      },
    }) as Record<string, unknown>;

    expect(redacted.authorization).toBe("[REDACTED]");
    expect(redacted.nested).toEqual({
      client_secret: "[REDACTED]",
      input: 1200,
      output: 340,
      note: "token=[REDACTED]",
    });
  });
});

import { describe, expect, it } from "vitest";

import type { TeamHubRuntimePresentationEventRecord } from "@/features/teamhub/teamhub-types";

import {
  buildFailureDiagnosticPackage,
  buildFailureDiagnosticTimeline,
  redactDiagnosticText,
} from "./failure-diagnostics-package";

function record(
  ordinal: number,
  event: TeamHubRuntimePresentationEventRecord["event"],
): TeamHubRuntimePresentationEventRecord {
  return {
    event,
    event_ordinal: String(ordinal),
    segment_id: "segment-1",
  };
}

describe("failure diagnostics package", () => {
  it("projects committed requests, tools, approvals, failures and delivery in ordinal order", () => {
    const rows = buildFailureDiagnosticTimeline([
      record(1, { type: "status.changed", status: "working" }),
      record(2, {
        type: "activity.started",
        activity_id: "tool-1",
        kind: "tool",
        title: "Search workspace",
      }),
      record(3, {
        type: "activity.finished",
        activity_id: "tool-1",
        outcome: "succeeded",
      }),
      record(4, {
        type: "activity.started",
        activity_id: "approval-1",
        kind: "review",
        title: "Permission review",
      }),
      record(5, {
        type: "activity.finished",
        activity_id: "approval-1",
        outcome: "declined",
      }),
      record(6, {
        type: "presentation.output_created",
        output_id: "output-1",
        output_kind: "message",
        surface: "room_timeline",
      }),
      record(7, {
        type: "status.changed",
        status: "stopped",
        outcome: "failed",
        failure: { code: "execution_failed", detail: "provider failed" },
      }),
    ]);

    expect(rows.map((row) => [row.ordinal, row.kind])).toEqual([
      ["1", "request"],
      ["2", "tool"],
      ["4", "approval"],
      ["5", "failure"],
      ["6", "delivery"],
      ["7", "failure"],
    ]);
    expect(rows[1]).toMatchObject({ outcome: "succeeded" });
    expect(rows[3]).toMatchObject({
      label: "review · Permission review declined",
    });
  });

  it("states unknown impact and never includes identifiers unless selected", () => {
    const diagnostic = buildFailureDiagnosticPackage(
      [
        record(1, {
          type: "activity.started",
          activity_id: "tool-1",
          kind: "command",
          title: "Run command",
        }),
      ],
      {
        failure: { code: "interrupted", detail: "stopped before completion" },
        roomId: "room-secret",
        runId: "run-secret",
      },
    );

    expect(diagnostic.earliest_provable_failure).toBeNull();
    expect(diagnostic.unknowns).toContain(
      "No recorded event proves where the failure began.",
    );
    expect(diagnostic.unknowns).toContain(
      "1 operation(s) have no committed outcome.",
    );
    expect(diagnostic.run).not.toHaveProperty("run_id");
    expect(diagnostic.safety).toEqual({
      read_only: true,
      replayed_actions: false,
      credentials_redacted: true,
    });

    const minimal = buildFailureDiagnosticPackage(
      [],
      { runId: "run-secret", roomId: "room-secret" },
      {
        includeFailure: false,
        includeIdentifiers: false,
        includeTimeline: false,
      },
    );
    expect(minimal).not.toHaveProperty("failure");
    expect(minimal).not.toHaveProperty("timeline");
    expect(minimal.run).not.toHaveProperty("run_id");

    const identified = buildFailureDiagnosticPackage(
      [],
      { runId: "run-secret", roomId: "room-secret", stopReason: "interrupted" },
      { includeFailure: true, includeIdentifiers: true, includeTimeline: true },
    );
    expect(identified.run).toMatchObject({
      run_id: "run-secret",
      room_id: "room-secret",
      stop_reason: "interrupted",
    });
  });

  it("redacts labels and content before joining activity blocks for preview and export", () => {
    const records = [
      record(1, {
        type: "activity.started",
        activity_id: "sample-blocks",
        kind: "tool",
        title: "Read sample",
        content: [
          { format: "text", label: "Output", content: "api_key: sample-one" },
          { format: "text", label: "Input", content: "- api_key: sample-two" },
          { format: "text", content: "step 1" },
          { format: "text", content: "password: sample-three" },
          { format: "text", label: "token: sample-four", content: "done" },
          { format: "text", label: "api_key", content: "sample-five" },
        ],
      }),
    ];
    const expected = [
      "Output: api_key: [REDACTED]",
      "Input: - api_key: [REDACTED]",
      "step 1",
      "password: [REDACTED]",
      "token: [REDACTED]: done",
      "api_key: [REDACTED]",
    ].join(" · ");
    expect(buildFailureDiagnosticTimeline(records)[0]?.detail).toBe(expected);
    expect(
      buildFailureDiagnosticPackage(records, {}).timeline?.[0]?.detail,
    ).toBe(expected);
  });

  it("keeps quoted headers and dotted fields masked through repeated export passes", () => {
    const rows = [
      record(1, {
        type: "activity.started",
        activity_id: "sample-request",
        kind: "command",
        title: 'curl -H "X-API-Key: sample-header" https://api.example.test',
        content: [
          {
            format: "json",
            label: "Input",
            content: '{"auth.token":"sample-json"}',
          },
          { format: "text", content: "db.password: sample-text" },
        ],
      }),
    ];
    const diagnostic = buildFailureDiagnosticPackage(rows, {
      failure: {
        code: "execution_failed",
        detail: "Request failed: api_key: sample-inline",
      },
    });
    expect(diagnostic.timeline?.[0]).toMatchObject({
      label:
        'command · curl -H "X-API-Key: [REDACTED]" https://api.example.test',
      detail: 'Input: {"auth.token":"[REDACTED]"} · db.password: [REDACTED]',
    });
    expect(diagnostic.failure?.detail).toBe(
      "Request failed: api_key: [REDACTED]",
    );
  });

  it("keeps masked timeline entries stable in the final package and covers incomplete fields", () => {
    const records = [
      record(1, {
        type: "activity.started",
        activity_id: "sample-tool",
        kind: "command",
        title: "curl -H 'Authorization: Bearer sample-header'",
      }),
      record(2, {
        type: "activity.updated",
        activity_id: "sample-tool",
        detail: '- api_key: sample-list\n{"userPassword": 12345678}',
      }),
      record(3, {
        type: "activity.started",
        activity_id: "sample-list",
        kind: "tool",
        title: "- api_key: sample-title",
      }),
    ];
    const diagnostic = buildFailureDiagnosticPackage(records, {
      failure: {
        code: "execution_failed",
        detail: '{"openaiApiKey":"sample-truncated',
      },
    });
    expect(diagnostic.timeline?.[0]).toMatchObject({
      label: "command · curl -H 'Authorization: Bearer [REDACTED]'",
      detail: '- api_key: [REDACTED]\n{"userPassword": "[REDACTED]"}',
    });
    expect(diagnostic.failure?.detail).toBe('{"openaiApiKey":"[REDACTED]');
    expect(diagnostic.timeline?.[1]?.label).toBe(
      "tool · - api_key: [REDACTED]",
    );
    expect(JSON.stringify(diagnostic)).not.toContain("[REDACTED]]");
  });

  it("redacts credential-shaped values in exported details and timeline labels", () => {
    const join = (...parts: readonly string[]) => parts.join("");
    expect(
      redactDiagnosticText(
        join(
          "Bearer super-secret https://example.test/?api_key=key-value ",
          "sk-",
          "proj-1234567890",
        ),
      ),
    ).toBe(
      "Bearer [REDACTED] https://example.test/?api_key=[REDACTED] [REDACTED]",
    );
    expect(redactDiagnosticText('{"api_key":"secret","password":"pw"}')).toBe(
      '{"api_key":"[REDACTED]","password":"[REDACTED]"}',
    );
    expect(
      redactDiagnosticText(
        join(
          "-----BEGIN ",
          "PRIVATE KEY-----\n",
          "FAKE_TEST_KEY_PAYLOAD\n",
          "-----END ",
          "PRIVATE KEY-----",
        ),
      ),
    ).toBe("[REDACTED]");
    expect(
      redactDiagnosticText(
        join("-----BEGIN ", "PRIVATE KEY-----\n", "FAKE_TEST_KEY_PAYLOAD"),
      ),
    ).toBe("[REDACTED]");
    expect(
      redactDiagnosticText(
        join(
          "https://",
          "alice:topsecret",
          "@git.example.com/org/repo Authorization: Basic ",
          "dXNlcjpw",
          "YXNz ",
          "th_run",
          "_abcdef1234567890 /Users/alice/linger/file.ts",
        ),
      ),
    ).toBe(
      "https://[REDACTED]@git.example.com/org/repo Authorization: Basic [REDACTED] [REDACTED] ~/linger/file.ts",
    );

    const rows = buildFailureDiagnosticTimeline([
      record(1, {
        type: "activity.started",
        activity_id: "cmd-1",
        kind: "command",
        title: "curl -H 'Authorization: Bearer secret-xyz' https://api.test",
      }),
    ]);
    expect(rows[0]?.label).toBe(
      "command · curl -H 'Authorization: Bearer [REDACTED]' https://api.test",
    );
  });
});

import { describe, expect, it } from "vitest";
import {
  isNullablePlaceholderString,
  normalizeNullableStringField,
  sanitizeStructuredOutput,
  sanitizeToolCallLeakText,
} from "../src/structured-output-sanitize.js";

describe("structured-output-sanitize", () => {
  it("strips the real Spark-X2.6-4B consolidate XML tail leak while preserving the Markdown link", () => {
    const raw =
      "Web chaos should use synthetic stateful mock API/SSE with a write delay (e.g. 260 ms) to surface same-tick double-click races; capture screenshots across 1440x900 / 1280x800 / 390x844. [session](session_summaries/c4b2cb0d70af15557531d50a79f8562a9df2bf15d9ba7f55840a8319c3f4c7c0.md)}]}</arg_value></tool_call><tool_call>{";
    const result = sanitizeToolCallLeakText(raw);
    expect(result.stripped).toBe(true);
    expect(result.removedBytes).toBeGreaterThan(0);
    expect(result.matchedTag).toBe("</arg_value>");
    expect(result.text).toBe(
      "Web chaos should use synthetic stateful mock API/SSE with a write delay (e.g. 260 ms) to surface same-tick double-click races; capture screenshots across 1440x900 / 1280x800 / 390x844. [session](session_summaries/c4b2cb0d70af15557531d50a79f8562a9df2bf15d9ba7f55840a8319c3f4c7c0.md)",
    );
  });

  it("strips the real Spark-X2.6-4B extract XML tail leak and stray unmatched JSON closers", () => {
    const raw =
      'Omit transient progress only; keep durable facts above. Retain session_summary and raw_memory as the cumulative R64 state."}</arg_value></tool_call>{';
    const result = sanitizeToolCallLeakText(raw);
    expect(result.stripped).toBe(true);
    expect(result.text).toBe(
      "Omit transient progress only; keep durable facts above. Retain session_summary and raw_memory as the cumulative R64 state.",
    );
  });

  it("strips additional small-model tool-call tail variants including trailing JSON payloads", () => {
    expect(
      sanitizeToolCallLeakText(
        'Keep strict mode enabled."}</arg_value></tool_call><tool_call>{"name":"read_file","arguments":{"path":"a.ts"',
      ).text,
    ).toBe("Keep strict mode enabled.");

    expect(
      sanitizeToolCallLeakText(
        'Completed audit.\\"}</arg_value></tool_call>{"\n',
      ).text,
    ).toBe("Completed audit.");

    expect(
      sanitizeToolCallLeakText('No follow-up needed.<tool_call>{"x":1}').text,
    ).toBe("No follow-up needed.");

    expect(sanitizeToolCallLeakText("Done.\n</tool_call>").text).toBe("Done.");

    expect(
      sanitizeToolCallLeakText('Done.<|tool_call|>{"name":"ping"}').text,
    ).toBe("Done.");
  });

  it("preserves balanced JSON, normal HTML/Markdown tags, fenced code, inline backticks, and mid-sentence prose", () => {
    // Balanced JSON right before a leaked closing tag keeps its closing brace.
    const balancedJsonWithLeak =
      'Example response: {"ok": true}</arg_value></tool_call>{';
    expect(sanitizeToolCallLeakText(balancedJsonWithLeak).text).toBe(
      'Example response: {"ok": true}',
    );

    const untouchedCases = [
      "Parser handles </tool_call> tags cleanly without dropping prose.",
      "Documented `</arg_value></tool_call><tool_call>{` in the postmortem.",
      "```xml\n</arg_value></tool_call><tool_call>{\n```",
      '~~~xml\n<tool_call>{"name":"demo"}</tool_call>\n~~~',
      "<details><summary>Details</summary>Body text</details>",
      'Use <tool_call>{"a":1}</tool_call> only in protocol fixtures.',
      'He said "keep it concise" and closed the ticket.',
    ];
    for (const sample of untouchedCases) {
      const result = sanitizeToolCallLeakText(sample);
      expect(result.stripped).toBe(false);
      expect(result.removedBytes).toBe(0);
      expect(result.text).toBe(sample);
    }
  });

  it("recursively sanitizes nested structured objects without mutating inputs and records diagnostics", () => {
    const original = {
      summary: "Index updated</tool_call>",
      edits: [
        {
          op: "replace",
          heading: "QA",
          content:
            "- Keep mock write delay at 260ms.}]}</arg_value></tool_call><tool_call>{",
        },
      ],
      ops: [],
    };
    const snapshot = structuredClone(original);
    const result = sanitizeStructuredOutput(original);

    expect(original).toEqual(snapshot);
    expect(result.strippedCount).toBe(2);
    expect(result.removedBytes).toBeGreaterThan(20);
    expect(result.affectedFields).toEqual(["summary", "edits[0].content"]);
    expect(result.matchedTags).toEqual(["</tool_call>", "</arg_value>"]);
    expect(result.value).toEqual({
      summary: "Index updated",
      edits: [
        {
          op: "replace",
          heading: "QA",
          content: "- Keep mock write delay at 260ms.",
        },
      ],
      ops: [],
    });
  });

  it("normalizes common nullable placeholder strings to null while preserving real values", () => {
    for (const placeholder of [
      "N/A",
      "n/a",
      " NA ",
      "none",
      "None",
      "null",
      "NULL",
      "unknown",
      "undefined",
      "-",
      "",
      "   ",
    ]) {
      expect(isNullablePlaceholderString(placeholder)).toBe(true);
      expect(normalizeNullableStringField(placeholder)).toBeNull();
    }
    expect(normalizeNullableStringField(" 2026-12-21T19:22:00+08:00 ")).toBe(
      "2026-12-21T19:22:00+08:00",
    );
    expect(normalizeNullableStringField("next Tuesday")).toBe("next Tuesday");
    expect(normalizeNullableStringField(null)).toBeNull();
    expect(normalizeNullableStringField(42)).toBe(42);
  });
});

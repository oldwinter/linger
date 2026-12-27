import { performance } from "node:perf_hooks";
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
    expect(result.matchedTag).toBe("arg_value");
    expect(result.text).toBe(
      "Web chaos should use synthetic stateful mock API/SSE with a write delay (e.g. 260 ms) to surface same-tick double-click races; capture screenshots across 1440x900 / 1280x800 / 390x844. [session](session_summaries/c4b2cb0d70af15557531d50a79f8562a9df2bf15d9ba7f55840a8319c3f4c7c0.md)",
    );
  });

  it("strips the real Spark-X2.6-4B extract XML tail leak and stray unmatched JSON closers", () => {
    const raw =
      'Omit transient progress only; keep durable facts above. Retain session_summary and raw_memory as the cumulative R64 state."}</arg_value></tool_call>{';
    const result = sanitizeToolCallLeakText(raw);
    expect(result.stripped).toBe(true);
    expect(result.matchedTag).toBe("arg_value");
    expect(result.text).toBe(
      "Omit transient progress only; keep durable facts above. Retain session_summary and raw_memory as the cumulative R64 state.",
    );
  });

  it("strips high-confidence unclosed or chained protocol tails at EOF", () => {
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

    expect(sanitizeToolCallLeakText('Done."}</tool_call>').text).toBe("Done.");
    expect(sanitizeToolCallLeakText("Done.</arg_value></tool_call>").text).toBe(
      "Done.",
    );

    expect(
      sanitizeToolCallLeakText('Done.<|tool_call|>{"name":"ping"}').text,
    ).toBe("Done.");
  });

  it("preserves isolated literal tags, paired XML examples, 4-space indented code, trailing prose/rules, and valid JSON braces", () => {
    // Balanced JSON (including string-embedded `}` and multi-line objects) keeps its closing brace.
    expect(
      sanitizeToolCallLeakText(
        'Example response: {"ok": true}</arg_value></tool_call>{',
      ).text,
    ).toBe('Example response: {"ok": true}');

    expect(
      sanitizeToolCallLeakText('{"marker":"}"}</arg_value></tool_call>{').text,
    ).toBe('{"marker":"}"}');

    const multilineJson = '{\n  "ok": true\n}';
    expect(
      sanitizeToolCallLeakText(`${multilineJson}</arg_value></tool_call>{`)
        .text,
    ).toBe(multilineJson);
    expect(
      sanitizeToolCallLeakText(`${multilineJson}}]}</arg_value></tool_call>{`)
        .text,
    ).toBe(multilineJson);

    const untouchedCases = [
      // Isolated literal closing or opening tags in prose must never be stripped.
      "- Required closing token is </tool_call>",
      "- Required closing token is </arg_value>",
      "- Opening token is <tool_call>",
      "Done.\n</tool_call>",
      // Paired XML tags at end of line or inside prose must never be truncated.
      'Example: <tool_call>{"x":1}</tool_call>',
      '* <tool_call>{"x":1}</tool_call>',
      'Use <tool_call>{"a":1}</tool_call> only in protocol fixtures.',
      // Unclosed tag followed by natural language continuation and subsequent rule lines.
      'Compare <tool_call>{"x":1} with v2.\n- Permanent rule: always run make check.',
      'Compare <tool_call>{"x":1\n- Permanent rule: always run make check.',
      'Compare <tool_call>{"x":"open\n- Permanent rule: always run make check.',
      // 4-space and tab indented Markdown code blocks.
      '    <tool_call>{"name":"demo"}',
      "    </arg_value></tool_call><tool_call>{",
      '\t<tool_call>{"x":1}',
      // Valid JSON string literals and paired quotes/brackets containing literal tags.
      '- Example JSON {"token":"</tool_call>"}',
      '- Example JSON {"token":"</arg_value></tool_call>"}',
      '- Example JSON {"token":"<tool_call>{\\"x\\":1}"}',
      '{\n  "token": "</arg_value></tool_call>"\n}',
      'Required literal "</tool_call>"',
      "Required literal '</tool_call>'",
      'Required literal "</arg_value></tool_call>"',
      "Required literal (</tool_call>)",
      "Required literal [</tool_call>]",
      "Required literal {</tool_call>}",
      'Required literal ("</tool_call>")',
      'Compare (<tool_call>{"x":1}) with v2',
      // Fenced code blocks, inline backticks, mid-sentence prose, normal HTML.
      "Parser handles </tool_call> tags cleanly without dropping prose.",
      "Documented `</arg_value></tool_call><tool_call>{` in the postmortem.",
      "```xml\n</arg_value></tool_call><tool_call>{\n```",
      '~~~xml\n<tool_call>{"name":"demo"}</tool_call>\n~~~',
      "<details><summary>Details</summary>Body text</details>",
      'He said "keep it concise" and closed the ticket.',
    ];
    for (const sample of untouchedCases) {
      const result = sanitizeToolCallLeakText(sample);
      expect(result.stripped, `sample should stay untouched: ${sample}`).toBe(
        false,
      );
      expect(result.removedBytes).toBe(0);
      expect(result.text).toBe(sample);
    }

    // Real outer leaks appended AFTER valid JSON strings, contractions, or
    // unclosed quotes must still be stripped cleanly without eating the JSON.
    expect(
      sanitizeToolCallLeakText(
        '- Example JSON {"token":"</tool_call>"}</arg_value></tool_call><tool_call>{"',
      ).text,
    ).toBe('- Example JSON {"token":"</tool_call>"}');
    expect(
      sanitizeToolCallLeakText(
        "Don't use eval</arg_value></tool_call><tool_call>{\"",
      ).text,
    ).toBe("Don't use eval");
    expect(
      sanitizeToolCallLeakText(
        'Note: "unclosed quote </arg_value></tool_call><tool_call>{"name":"x"}',
      ).text,
    ).toBe('Note: "unclosed quote');
    expect(
      sanitizeToolCallLeakText(
        'Note: "unclosed quote </arg_value></tool_call><tool_call>{"',
      ).text,
    ).toBe('Note: "unclosed quote');
  });

  it("runs in linear O(n) time on 650+ repeated protocol tags, 32k spaces, unclosed attributes, and mismatched close tags", () => {
    const buildRepeatedCase = (
      tag: string,
      jsonVal: number,
    ): {
      readonly samples: readonly string[];
      readonly expectedStrippedText: string;
    } => {
      const expectedStrippedText = `Done ${tag}.`;
      return {
        samples: [
          `${"<tool_call>".repeat(700)} trailing prose ${tag}`,
          `${"</tool_call>".repeat(700)} trailing prose ${tag}`,
          `${'<tool_call>{"a":"'.repeat(700)}\ntrailing prose ${tag}`,
          `${expectedStrippedText}${"<tool_call>".repeat(700)}{"x":${jsonVal}}`,
        ],
        expectedStrippedText,
      };
    };
    const buildWideSpacesCase = (
      tag: string,
    ): { readonly prefix: string; readonly input: string } => {
      const prefix = `x_${tag}${" ".repeat(32_768)}x_${tag}`;
      return {
        prefix,
        input: `${prefix}</arg_value></tool_call>`,
      };
    };
    const buildUnclosedAttrsCase = (tag: string): string =>
      `${`<tool_call attr="${tag}" `.repeat(1_000)}tail_${tag}`;
    const buildMismatchedTagsCase = (tag: string): string =>
      `${"<tool_call>".repeat(1_000)}${"</arg_value>".repeat(1_000)} tail_${tag}`;

    const assertRepeatedResults = (
      results: readonly ReturnType<typeof sanitizeToolCallLeakText>[],
      input: ReturnType<typeof buildRepeatedCase>,
    ): void => {
      expect(results[0]!.stripped).toBe(false);
      expect(results[1]!.stripped).toBe(false);
      expect(results[2]!.stripped).toBe(false);
      expect(results[3]!.stripped).toBe(true);
      expect(results[3]!.text).toBe(input.expectedStrippedText);
    };
    const assertWideSpacesResult = (
      result: ReturnType<typeof sanitizeToolCallLeakText>,
      input: ReturnType<typeof buildWideSpacesCase>,
    ): void => {
      expect(result.stripped).toBe(true);
      expect(result.text).toBe(input.prefix);
    };
    const assertUnchangedResult = (
      result: ReturnType<typeof sanitizeToolCallLeakText>,
      input: string,
    ): void => {
      expect(result.stripped).toBe(false);
      expect(result.text).toBe(input);
    };

    // Warm up V8 JIT with dedicated inputs distinct from every measured sample
    // so cold first-tier compilation does not cause flakes while per-input
    // caching or first-seen quadratic regressions cannot hide behind warm-up.
    const warmupRepeated = buildRepeatedCase("warmup", 0);
    assertRepeatedResults(
      warmupRepeated.samples.map((sample) => sanitizeToolCallLeakText(sample)),
      warmupRepeated,
    );
    const warmupSpaces = buildWideSpacesCase("warmup");
    assertWideSpacesResult(
      sanitizeToolCallLeakText(warmupSpaces.input),
      warmupSpaces,
    );
    const warmupAttrs = buildUnclosedAttrsCase("warmup");
    assertUnchangedResult(sanitizeToolCallLeakText(warmupAttrs), warmupAttrs);
    const warmupMismatch = buildMismatchedTagsCase("warmup");
    assertUnchangedResult(
      sanitizeToolCallLeakText(warmupMismatch),
      warmupMismatch,
    );

    const measureWarmedMedianMs = <TInput, TResult>(
      inputs: readonly TInput[],
      run: (input: TInput) => TResult,
      assertResult: (result: TResult, input: TInput) => void,
    ): number => {
      const durations: number[] = [];
      for (const input of inputs) {
        const start = performance.now();
        const result = run(input);
        const elapsed = performance.now() - start;
        assertResult(result, input);
        durations.push(elapsed);
      }
      durations.sort((a, b) => a - b);
      // Median of 3 distinct validated runs requires at least 2/3 runs to meet
      // the latency bound, filtering a single GC/scheduler spike without
      // letting a min-of-N outlier mask slow or incorrect iterations.
      return durations[Math.floor(durations.length / 2)]!;
    };

    const repeatedRuns = [
      buildRepeatedCase("run0", 1),
      buildRepeatedCase("run1", 2),
      buildRepeatedCase("run2", 3),
    ];
    const repeatedMedianMs = measureWarmedMedianMs(
      repeatedRuns,
      (input) =>
        input.samples.map((sample) => sanitizeToolCallLeakText(sample)),
      assertRepeatedResults,
    );
    expect(repeatedMedianMs).toBeLessThan(50);

    // P2-2: 32k interior spaces before a leak must not trigger O(n^2) trailing-space regex backtracking.
    const wideSpacesRuns = [
      buildWideSpacesCase("run0"),
      buildWideSpacesCase("run1"),
      buildWideSpacesCase("run2"),
    ];
    const wideSpacesMedianMs = measureWarmedMedianMs(
      wideSpacesRuns,
      (input) => sanitizeToolCallLeakText(input.input),
      assertWideSpacesResult,
    );
    expect(wideSpacesMedianMs).toBeLessThan(30);

    // P2-2: 1,000+ unclosed attributes must scan each character at most once.
    const unclosedAttrsRuns = [
      buildUnclosedAttrsCase("run0"),
      buildUnclosedAttrsCase("run1"),
      buildUnclosedAttrsCase("run2"),
    ];
    const unclosedAttrsMedianMs = measureWarmedMedianMs(
      unclosedAttrsRuns,
      (input) => sanitizeToolCallLeakText(input),
      assertUnchangedResult,
    );
    expect(unclosedAttrsMedianMs).toBeLessThan(30);

    // P2-2: 1,000+ mismatched open/close tag names must use O(1) per-pairKey counts.
    const mismatchedRuns = [
      buildMismatchedTagsCase("run0"),
      buildMismatchedTagsCase("run1"),
      buildMismatchedTagsCase("run2"),
    ];
    const mismatchedMedianMs = measureWarmedMedianMs(
      mismatchedRuns,
      (input) => sanitizeToolCallLeakText(input),
      assertUnchangedResult,
    );
    expect(mismatchedMedianMs).toBeLessThan(30);
  });

  it("redacts tag attributes from matchedTags diagnostics (recording only fixed tag names and counts)", () => {
    const secretPayload =
      'Done.<tool_call api_key="sk-secret-value-999" user="alice">{"x":1}';
    const single = sanitizeToolCallLeakText(secretPayload);
    expect(single.stripped).toBe(true);
    expect(single.text).toBe("Done.");
    expect(single.matchedTag).toBe("tool_call");

    const structured = sanitizeStructuredOutput({
      a: secretPayload,
      b: 'Note.<arg_value secret="token-xyz">{',
      c: "Tail.</arg_value></tool_call>{",
    });
    expect(structured.matchedTags).toEqual(["tool_call", "arg_value"]);
    expect(structured.matchedTagCounts).toEqual({
      tool_call: 1,
      arg_value: 2,
    });
    expect(JSON.stringify(structured.matchedTags)).not.toContain("sk-secret");
    expect(JSON.stringify(structured.matchedTags)).not.toContain("token-xyz");
    expect(JSON.stringify(structured.matchedTagCounts)).not.toContain(
      "sk-secret",
    );
  });

  it("supports selective display-field allowlisting without mutating inputs or touching control/target fields", () => {
    const original = {
      summary: "Index updated</arg_value></tool_call>",
      action: "NO_REPLY</arg_value></tool_call>",
      edits: [
        {
          op: "replace",
          heading: "QA",
          content:
            "- Keep mock write delay at 260ms.}]}</arg_value></tool_call><tool_call>{",
        },
        {
          op: "forget",
          heading: "QA",
          content: "* </arg_value></tool_call>",
        },
      ],
      ops: [],
    };
    const snapshot = structuredClone(original);
    const result = sanitizeStructuredOutput(original, {
      shouldSanitize: ({ fieldPath, parent }) =>
        fieldPath === "summary" ||
        (fieldPath.endsWith(".content") &&
          (parent?.op === "add" || parent?.op === "replace")),
    });

    expect(original).toEqual(snapshot);
    expect(result.strippedCount).toBe(2);
    expect(result.removedBytes).toBeGreaterThan(20);
    expect(result.affectedFields).toEqual(["summary", "edits[0].content"]);
    expect(result.matchedTags).toEqual(["arg_value"]);
    expect(result.matchedTagCounts).toEqual({
      arg_value: 2,
    });
    expect(result.value).toEqual({
      summary: "Index updated",
      // Control and forget target fields stay untouched.
      action: "NO_REPLY</arg_value></tool_call>",
      edits: [
        {
          op: "replace",
          heading: "QA",
          content: "- Keep mock write delay at 260ms.",
        },
        {
          op: "forget",
          heading: "QA",
          content: "* </arg_value></tool_call>",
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

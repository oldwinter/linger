import { describe, expect, it } from "vitest";

import {
  createInitialDecisionDraft,
  decisionLabel,
  evaluateDecisionDraft,
  truncateCodePoints,
  type DecisionDraft,
} from "./decision-draft-model";

function draftWithValues(
  values: readonly [number | null, number | null][],
  patch: Partial<DecisionDraft> = {},
): DecisionDraft {
  const initial = createInitialDecisionDraft({
    content: "The team prefers a reversible pilot with measurable benefit.",
    sourceLabel: "Redacted discussion",
    sourceMessageId: "message-redacted",
    sourceRoomId: "room-redacted",
  });
  const [cost, benefit] = initial.criteria;
  return {
    ...initial,
    ...patch,
    options: initial.options.map((option, index) => ({
      ...option,
      cells: {
        [cost!.id]: {
          evidence: values[index]?.[0] === null ? "unknown" : "measured",
          sourceId: initial.sources[0]!.id,
          value: values[index]?.[0] ?? null,
        },
        [benefit!.id]: {
          evidence: values[index]?.[1] === null ? "unknown" : "subjective",
          sourceId: initial.sources[0]!.id,
          value: values[index]?.[1] ?? null,
        },
      },
    })),
  };
}

describe("decision draft evaluation", () => {
  it("keeps unknown values out of the weighted average and retains evidence kind", () => {
    const draft = draftWithValues([
      [20, 80],
      [null, 60],
    ]);
    const result = evaluateDecisionDraft(draft);

    expect(result.status).toBe("ready");
    expect(result.evaluations[0]).toMatchObject({ score: 80, gate: "pass" });
    expect(result.evaluations[1]).toMatchObject({ score: 60, gate: "unknown" });
    expect(draft.options[1]!.cells[draft.criteria[0]!.id]).toMatchObject({
      evidence: "unknown",
      value: null,
    });
  });

  it("does not choose a winner when all weights are zero", () => {
    const draft = draftWithValues(
      [
        [20, 80],
        [10, 70],
      ],
      {
        criteria: draftWithValues([
          [20, 80],
          [10, 70],
        ]).criteria.map((criterion) => ({
          ...criterion,
          weight: 0,
        })),
      },
    );
    const result = evaluateDecisionDraft(draft);

    expect(result.status).toBe("weights_missing");
    expect(result.recommendedOptionId).toBeUndefined();
    expect(decisionLabel(draft, result)).toContain("positive weight");
  });

  it("blocks a recommendation on a hard constraint and a failed minimum score", () => {
    const initial = draftWithValues([
      [80, 55],
      [20, 95],
    ]);
    const [cost, benefit] = initial.criteria;
    const draft: DecisionDraft = {
      ...initial,
      criteria: [
        { ...cost!, hardConstraint: true, threshold: 40 },
        { ...benefit!, threshold: 70 },
      ],
      minimumScore: 75,
    };
    const result = evaluateDecisionDraft(draft);

    expect(result.evaluations[0]).toMatchObject({
      gate: "hard_constraint",
      hardConstraintFailures: [cost!.id],
    });
    expect(result.evaluations[1]).toMatchObject({ gate: "pass" });
    expect(result.recommendedOptionId).toBe(draft.options[1]!.id);
  });

  it("keeps equal passing scores unresolved", () => {
    const draft = draftWithValues([
      [20, 80],
      [20, 80],
    ]);
    const result = evaluateDecisionDraft(draft);

    expect(result.hasTie).toBe(true);
    expect(result.recommendedOptionId).toBeUndefined();
    expect(decisionLabel(draft, result)).toContain("Tie");
  });

  it("reports missing sources per cell without treating them as zero", () => {
    const initial = draftWithValues([
      [10, 90],
      [20, 80],
    ]);
    const cost = initial.criteria[0]!;
    const option = initial.options[0]!;
    const draft = {
      ...initial,
      options: [
        {
          ...option,
          cells: {
            ...option.cells,
            [cost.id]: { ...option.cells[cost.id]!, sourceId: "" },
          },
        },
        initial.options[1]!,
      ],
    };
    const result = evaluateDecisionDraft(draft);

    expect(result.evaluations[0]).toMatchObject({
      missingSources: 1,
      score: 90,
    });
  });

  it("keeps a numeric value unknown until its evidence kind is measured or subjective", () => {
    const initial = draftWithValues([
      [10, 90],
      [20, 80],
    ]);
    const cost = initial.criteria[0]!;
    const option = initial.options[0]!;
    const draft = {
      ...initial,
      options: [
        {
          ...option,
          cells: {
            ...option.cells,
            [cost.id]: {
              ...option.cells[cost.id]!,
              evidence: "unknown" as const,
            },
          },
        },
        initial.options[1]!,
      ],
    };
    const result = evaluateDecisionDraft(draft);

    expect(result.evaluations[0]).toMatchObject({ score: 90, gate: "unknown" });
    expect(result.evaluations[0]?.unknownCriteria).toContain(cost.id);
  });

  it("counts a revoked source ID as missing evidence", () => {
    const initial = draftWithValues([
      [10, 90],
      [20, 80],
    ]);
    const cost = initial.criteria[0]!;
    const option = initial.options[0]!;
    const draft = {
      ...initial,
      sources: [],
      options: [
        {
          ...option,
          cells: {
            ...option.cells,
            [cost.id]: {
              ...option.cells[cost.id]!,
              sourceId: initial.sources[0]!.id,
            },
          },
        },
        initial.options[1]!,
      ],
    };
    const result = evaluateDecisionDraft(draft);

    expect(result.evaluations[0]?.missingSources).toBe(2);
  });

  it("truncates non-BMP emoji titles by Unicode code points without splitting surrogate pairs", () => {
    const emojiTitle = `${"🚀📌✅🛡️".repeat(20)}tail`;
    const truncated = truncateCodePoints(emojiTitle, 64);

    expect([...truncated]).toHaveLength(64);
    expect(() => encodeURIComponent(truncated)).not.toThrow();
    expect(truncated).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(truncated).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);

    const draft = createInitialDecisionDraft({
      content: `${"🚀".repeat(63)}📌✅🛡️`,
      sourceLabel: "Mobile audit",
    });
    expect([...draft.title]).toHaveLength(64);
    expect(draft.title.endsWith("📌")).toBe(true);
    expect(() => encodeURIComponent(draft.title)).not.toThrow();
  });
});

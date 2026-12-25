export type DecisionEvidenceKind = "measured" | "subjective" | "unknown";
export type DecisionMetricDirection = "higher" | "lower";
export type DecisionGate = "pass" | "hard_constraint" | "threshold" | "unknown";

export interface DecisionDraftSource {
  readonly documentId?: string;
  readonly id: string;
  readonly label: string;
  readonly quote: string;
  readonly roomId?: string;
  readonly messageId?: string;
}

export interface DecisionCell {
  readonly value: number | null;
  readonly evidence: DecisionEvidenceKind;
  readonly sourceId: string;
}

export interface DecisionCriterion {
  readonly id: string;
  readonly label: string;
  readonly direction: DecisionMetricDirection;
  readonly weight: number;
  readonly threshold: number | null;
  readonly hardConstraint: boolean;
}

export interface DecisionOption {
  readonly id: string;
  readonly label: string;
  readonly cells: Readonly<Record<string, DecisionCell>>;
}

export interface DecisionEvaluation {
  readonly optionId: string;
  readonly score: number | null;
  readonly gate: DecisionGate;
  readonly unknownCriteria: readonly string[];
  readonly hardConstraintFailures: readonly string[];
  readonly missingSources: number;
}

export interface DecisionSnapshot {
  readonly id: string;
  readonly createdAt: string;
  readonly decisionLabel: string;
  readonly evaluations: readonly DecisionEvaluation[];
  readonly unresolvedItems: string;
}

export interface DecisionDraft {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly title: string;
  readonly question: string;
  readonly minimumScore: number | null;
  readonly sources: readonly DecisionDraftSource[];
  readonly criteria: readonly DecisionCriterion[];
  readonly options: readonly DecisionOption[];
  readonly unresolvedItems: string;
  readonly snapshots: readonly DecisionSnapshot[];
  readonly updatedAt: string;
}

export interface DecisionSelectionInput {
  readonly content: string;
  readonly sourceDocumentId?: string;
  readonly sourceLabel: string;
  readonly sourceMessageId?: string;
  readonly sourceRoomId?: string;
}

export interface DecisionEvaluationResult {
  readonly evaluations: readonly DecisionEvaluation[];
  readonly orderedOptionIds: readonly string[];
  readonly status: "ready" | "weights_missing" | "no_options";
  readonly hasTie: boolean;
  readonly recommendedOptionId?: string;
}

const MAX_SCORE = 100;

export interface DecisionDraftDefaultLabels {
  readonly benefitMetric: string;
  readonly costMetric: string;
  readonly defaultTitle: string;
  readonly optionA: string;
  readonly optionB: string;
  readonly question: string;
  readonly sourceLabel: string;
}

export interface DecisionVerdictLabels {
  readonly nonePassing: string;
  readonly noOptions: string;
  readonly recommended: (optionLabel: string) => string;
  readonly tie: string;
  readonly weightsMissing: string;
}

const DEFAULT_DRAFT_LABELS: DecisionDraftDefaultLabels = {
  benefitMetric: "Benefit",
  costMetric: "Cost",
  defaultTitle: "Decision draft",
  optionA: "Option A",
  optionB: "Option B",
  question: "What should we choose?",
  sourceLabel: "Room discussion",
};

const DEFAULT_VERDICT_LABELS: DecisionVerdictLabels = {
  nonePassing: "No option clears every gate yet",
  noOptions: "Add an option to compare choices",
  recommended: (optionLabel) => `Recommended · ${optionLabel}`,
  tie: "Tie · review the unresolved items",
  weightsMissing: "Add a positive weight to compare options",
};

const GRAPHEME_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function stripLoneSurrogates(value: string): string {
  let result = "";
  let sliceStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      result += value.slice(sliceStart, i);
      sliceStart = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += value.slice(sliceStart, i);
      sliceStart = i + 1;
    }
  }
  return sliceStart === 0 ? value : result + value.slice(sliceStart);
}

/**
 * Single-pass O(n) fail-closed Unicode truncation: strips unpaired UTF-16
 * surrogates and slices on full grapheme clusters (falling back to code points
 * when `Intl.Segmenter` is unavailable) so ZWJ sequences, variation-selector
 * emoji, and regional flags are never split.
 */
export function truncateCodePoints(
  text: string,
  maxCodePoints: number,
): string {
  if (!text || Number.isNaN(maxCodePoints)) return "";
  const limit = Math.floor(maxCodePoints);
  if (limit <= 0) return "";
  const sanitized = stripLoneSurrogates(text);
  if (!Number.isFinite(limit)) return sanitized;
  let count = 0;
  let endIndex = 0;
  if (GRAPHEME_SEGMENTER) {
    for (const { segment } of GRAPHEME_SEGMENTER.segment(sanitized)) {
      if (count >= limit) break;
      count += 1;
      endIndex += segment.length;
    }
  } else {
    for (const ch of sanitized) {
      if (count >= limit) break;
      count += 1;
      endIndex += ch.length;
    }
  }
  return endIndex >= sanitized.length
    ? sanitized
    : sanitized.slice(0, endIndex);
}

export function createLocalId(prefix: string): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return `${prefix}-${cryptoApi.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(MAX_SCORE, value));
}

export function createInitialDecisionDraft(
  input: DecisionSelectionInput,
  now = new Date().toISOString(),
  labels?: Partial<DecisionDraftDefaultLabels>,
): DecisionDraft {
  const resolvedLabels: DecisionDraftDefaultLabels = {
    ...DEFAULT_DRAFT_LABELS,
    ...labels,
  };
  const sourceId = createLocalId("source");
  const sourceLabel = input.sourceLabel.trim() || resolvedLabels.sourceLabel;
  const quote = input.content.trim();
  const cell = (): DecisionCell => ({
    evidence: "unknown",
    sourceId,
    value: null,
  });
  const criteria: readonly DecisionCriterion[] = [
    {
      direction: "lower",
      hardConstraint: false,
      id: createLocalId("metric"),
      label: resolvedLabels.costMetric,
      threshold: null,
      weight: 35,
    },
    {
      direction: "higher",
      hardConstraint: false,
      id: createLocalId("metric"),
      label: resolvedLabels.benefitMetric,
      threshold: null,
      weight: 65,
    },
  ];
  return {
    criteria,
    id: createLocalId("decision"),
    minimumScore: 60,
    options: [resolvedLabels.optionA, resolvedLabels.optionB].map((label) => ({
      cells: Object.fromEntries(
        criteria.map((criterion) => [criterion.id, cell()]),
      ),
      id: createLocalId("option"),
      label,
    })),
    question: resolvedLabels.question,
    schemaVersion: 1,
    snapshots: [],
    sources: [
      {
        id: sourceId,
        label: sourceLabel,
        ...(input.sourceDocumentId
          ? { documentId: input.sourceDocumentId }
          : {}),
        ...(input.sourceMessageId ? { messageId: input.sourceMessageId } : {}),
        ...(input.sourceRoomId ? { roomId: input.sourceRoomId } : {}),
        quote,
      },
    ],
    title: truncateCodePoints(quote, 64) || resolvedLabels.defaultTitle,
    unresolvedItems: "",
    updatedAt: now,
  };
}

export function ensureDecisionCell(
  option: DecisionOption,
  criterionId: string,
  sourceId = "",
): DecisionCell {
  return (
    option.cells[criterionId] ?? {
      evidence: "unknown",
      sourceId,
      value: null,
    }
  );
}

function compareScores(
  left: DecisionEvaluation,
  right: DecisionEvaluation,
): number {
  if (left.score === null && right.score === null) return 0;
  if (left.score === null) return 1;
  if (right.score === null) return -1;
  return right.score - left.score;
}

export function evaluateDecisionDraft(
  draft: Pick<
    DecisionDraft,
    "criteria" | "minimumScore" | "options" | "sources"
  >,
): DecisionEvaluationResult {
  if (draft.options.length === 0) {
    return {
      evaluations: [],
      hasTie: false,
      orderedOptionIds: [],
      status: "no_options",
    };
  }
  const totalWeight = draft.criteria.reduce(
    (sum, criterion) =>
      sum +
      (Number.isFinite(criterion.weight) ? Math.max(0, criterion.weight) : 0),
    0,
  );
  if (draft.criteria.length === 0 || totalWeight <= 0) {
    const evaluations = draft.options.map<DecisionEvaluation>((option) => ({
      optionId: option.id,
      score: null,
      gate: "unknown",
      hardConstraintFailures: [],
      missingSources: 0,
      unknownCriteria: draft.criteria.map((criterion) => criterion.id),
    }));
    return {
      evaluations,
      hasTie: false,
      orderedOptionIds: draft.options.map((option) => option.id),
      status: "weights_missing",
    };
  }

  const evaluations = draft.options.map<DecisionEvaluation>((option) => {
    let weightedTotal = 0;
    let knownWeight = 0;
    const unknownCriteria: string[] = [];
    const hardConstraintFailures: string[] = [];
    let missingSources = 0;
    const sourceIds = new Set(draft.sources.map((source) => source.id));

    for (const criterion of draft.criteria) {
      const cell = ensureDecisionCell(option, criterion.id);
      if (!cell.sourceId.trim() || !sourceIds.has(cell.sourceId)) {
        missingSources += 1;
      }
      if (
        cell.evidence === "unknown" ||
        cell.value === null ||
        !Number.isFinite(cell.value)
      ) {
        unknownCriteria.push(criterion.id);
        if (criterion.hardConstraint) hardConstraintFailures.push(criterion.id);
        continue;
      }
      const value = clampScore(cell.value);
      const weight = Math.max(0, criterion.weight);
      const normalized =
        criterion.direction === "lower" ? MAX_SCORE - value : value;
      weightedTotal += normalized * weight;
      knownWeight += weight;
      if (
        criterion.hardConstraint &&
        criterion.threshold !== null &&
        (criterion.direction === "lower"
          ? value > criterion.threshold
          : value < criterion.threshold)
      ) {
        hardConstraintFailures.push(criterion.id);
      }
    }

    const score =
      knownWeight > 0
        ? Math.round((weightedTotal / knownWeight) * 10) / 10
        : null;
    let gate: DecisionGate = "pass";
    if (hardConstraintFailures.length > 0) gate = "hard_constraint";
    else if (score === null || unknownCriteria.length > 0) gate = "unknown";
    else if (draft.minimumScore !== null && score < draft.minimumScore)
      gate = "threshold";

    return {
      optionId: option.id,
      score,
      gate,
      hardConstraintFailures,
      missingSources,
      unknownCriteria,
    };
  });

  const ordered = [...evaluations].sort((left, right) => {
    const gateRank = (gate: DecisionGate) => (gate === "pass" ? 0 : 1);
    return (
      gateRank(left.gate) - gateRank(right.gate) || compareScores(left, right)
    );
  });
  const passing = ordered.filter((evaluation) => evaluation.gate === "pass");
  const best = passing[0];
  const hasTie = Boolean(
    best &&
    passing[1] &&
    best.score !== null &&
    passing[1].score === best.score,
  );
  return {
    evaluations,
    hasTie,
    orderedOptionIds: ordered.map((evaluation) => evaluation.optionId),
    ...(best && !hasTie ? { recommendedOptionId: best.optionId } : {}),
    status: "ready",
  };
}

export function decisionLabel(
  draft: Pick<DecisionDraft, "options">,
  result: DecisionEvaluationResult,
  labels?: Partial<DecisionVerdictLabels>,
): string {
  const resolved: DecisionVerdictLabels = {
    ...DEFAULT_VERDICT_LABELS,
    ...labels,
  };
  if (result.status === "weights_missing") return resolved.weightsMissing;
  if (result.status === "no_options") return resolved.noOptions;
  if (result.hasTie) return resolved.tie;
  const option = draft.options.find(
    (candidate) => candidate.id === result.recommendedOptionId,
  );
  if (option) return resolved.recommended(option.label);
  return resolved.nonePassing;
}

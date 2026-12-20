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
): DecisionDraft {
  const sourceId = createLocalId("source");
  const sourceLabel = input.sourceLabel.trim() || "Room discussion";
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
      label: "Cost",
      threshold: null,
      weight: 35,
    },
    {
      direction: "higher",
      hardConstraint: false,
      id: createLocalId("metric"),
      label: "Benefit",
      threshold: null,
      weight: 65,
    },
  ];
  return {
    criteria,
    id: createLocalId("decision"),
    minimumScore: 60,
    options: ["Option A", "Option B"].map((label) => ({
      cells: Object.fromEntries(
        criteria.map((criterion) => [criterion.id, cell()]),
      ),
      id: createLocalId("option"),
      label,
    })),
    question: "What should we choose?",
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
    title: quote.slice(0, 64) || "Decision draft",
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
): string {
  if (result.status === "weights_missing")
    return "Add a positive weight to compare options";
  if (result.status === "no_options") return "Add an option to compare choices";
  if (result.hasTie) return "Tie · review the unresolved items";
  const option = draft.options.find(
    (candidate) => candidate.id === result.recommendedOptionId,
  );
  if (option) return `Recommended · ${option.label}`;
  return "No option clears every gate yet";
}

import type {
  OpsCanvasWorkflowDiffChange,
  OpsCanvasWorkflowDiffResponse,
} from "../ops-canvas-types";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Normalizes a numeric diff/import count safely so missing fields never leak raw placeholders. */
export function safeWorkflowCount(value: unknown): number {
  return isFiniteNonNegativeNumber(value) ? Math.round(value) : 0;
}

/** Safely normalizes workflow diff changes (guards against Go `null` slices and fails closed on riskImpact). */
export function safeWorkflowDiffChanges(
  raw: unknown,
): OpsCanvasWorkflowDiffChange[] {
  if (!Array.isArray(raw)) return [];
  const out: OpsCanvasWorkflowDiffChange[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const change = entry as Partial<OpsCanvasWorkflowDiffChange>;
    if (typeof change.kind !== "string" || !change.kind.trim()) continue;
    out.push({
      ...(typeof change.afterValue === "string"
        ? { afterValue: change.afterValue }
        : {}),
      ...(typeof change.beforeValue === "string"
        ? { beforeValue: change.beforeValue }
        : {}),
      ...(typeof change.field === "string" ? { field: change.field } : {}),
      ...(typeof change.handoffKey === "string"
        ? { handoffKey: change.handoffKey }
        : {}),
      kind: change.kind.trim(),
      message: typeof change.message === "string" ? change.message : "",
      // Fail-closed: only an explicit "low" stays low; unknown/higher/missing values escalate.
      riskImpact: change.riskImpact === "low" ? "low" : "elevated",
      ...(typeof change.stepId === "string" ? { stepId: change.stepId } : {}),
    });
  }
  return out;
}

/**
 * Validates that a workflow diff payload has the minimum required structure.
 * Malformed or empty responses (such as `200 {}`, missing `riskLevel`, non-array
 * `changes`/`reasons`, missing `summary`, or non-object list items) fail closed.
 * Explicit JSON `null` for `changes`/`reasons` is tolerated only for Go nil slices
 * when `riskLevel` and `summary` are valid.
 */
export function isValidWorkflowDiffResponse(
  diff: unknown,
): diff is OpsCanvasWorkflowDiffResponse {
  if (!isPlainRecord(diff)) return false;
  if (typeof diff.riskLevel !== "string" || !diff.riskLevel.trim()) {
    return false;
  }
  const { changes, reasons, summary } = diff;
  if (changes !== null && !Array.isArray(changes)) return false;
  if (reasons !== null && !Array.isArray(reasons)) return false;
  if (
    Array.isArray(changes) &&
    changes.some((entry) => !isPlainRecord(entry))
  ) {
    return false;
  }
  if (
    Array.isArray(reasons) &&
    reasons.some((entry) => !isPlainRecord(entry))
  ) {
    return false;
  }
  if (!isPlainRecord(summary)) return false;
  if (!isFiniteNonNegativeNumber(summary.elevatedReasonCount)) return false;
  return true;
}

/**
 * Fail-closed risk classifier for workflow template diffs:
 * Returns `false` (low risk) ONLY when the diff is structurally valid AND
 * strictly satisfies `riskLevel === "low"`, `summary.elevatedReasonCount === 0`,
 * zero `reasons`, and every `changes` entry has `riskImpact === "low"`.
 */
export function isElevatedWorkflowDiff(
  diff: OpsCanvasWorkflowDiffResponse | null | undefined,
): boolean {
  if (!isValidWorkflowDiffResponse(diff)) return true;
  if (diff.riskLevel !== "low") return true;
  if (diff.summary.elevatedReasonCount !== 0) return true;
  const rawReasons = Array.isArray(diff.reasons) ? diff.reasons : [];
  if (rawReasons.length > 0) return true;
  const rawChanges = Array.isArray(diff.changes) ? diff.changes : [];
  if (
    rawChanges.some(
      (entry) => !isPlainRecord(entry) || entry.riskImpact !== "low",
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Hard fail-closed UI gate for applying a workflow template:
 * - Unconditionally blocks `null`, `undefined`, or malformed/empty diffs (even if confirmed).
 * - Requires explicit human confirmation (`elevatedConfirmed === true`) for any elevated/unknown risk diff.
 */
export function canApplyWorkflowDiff(
  diff: OpsCanvasWorkflowDiffResponse | null | undefined,
  elevatedConfirmed: boolean,
): boolean {
  if (!isValidWorkflowDiffResponse(diff)) return false;
  if (isElevatedWorkflowDiff(diff)) {
    return elevatedConfirmed === true;
  }
  return true;
}

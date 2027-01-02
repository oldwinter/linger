import { nodeToHandoffSource } from "../ops-canvas-handoff-model";
import { truncateCodePoints } from "../ops-canvas-model";
import type {
  OpsCanvasHandoffSource,
  OpsCanvasNode,
  OpsCanvasProjectedNode,
  OpsCanvasWorkflowExportResponse,
  OpsCanvasWorkflowImportResponse,
  OpsCanvasWorkflowValidateResponse,
} from "../ops-canvas-types";
import {
  formatBindingSourceKind,
  type Phase3Translator,
} from "./ops-canvas-workflow-model";

export interface BindableCanvasOption {
  readonly key: string;
  readonly label: string;
  readonly source: OpsCanvasHandoffSource;
}

export function serializeBindingValue(source: OpsCanvasHandoffSource): string {
  return `${source.kind}:${source.id}`;
}

export function buildBindableCanvasOptions(
  nodes: readonly OpsCanvasNode[],
  projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>,
  simple: boolean,
  t: Phase3Translator,
): BindableCanvasOption[] {
  const out: BindableCanvasOption[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    const source = nodeToHandoffSource(node);
    if (!source) continue;
    const key = serializeBindingValue(source);
    if (seen.has(key)) continue;
    seen.add(key);
    const title = truncateCodePoints(
      projectedById.get(node.id)?.title ?? node.title ?? source.id,
      28,
    );
    const label = simple
      ? title
      : `${title} · ${formatBindingSourceKind(source.kind, t)}`;
    out.push({ key, label, source });
  }
  return out;
}

const NESTED_OVERLAY_POPUP_SELECTOR =
  '[role="listbox"], [role="menu"], [data-radix-popper-content-wrapper], [aria-expanded="true"][aria-haspopup="listbox"], [aria-expanded="true"][aria-haspopup="menu"]';

export function createEmptyStepBindings(): Record<
  string,
  OpsCanvasHandoffSource
> {
  return Object.create(null) as Record<string, OpsCanvasHandoffSource>;
}

export function isValidStepBindingSource(
  value: unknown,
): value is OpsCanvasHandoffSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as { kind?: unknown; id?: unknown };
  return (
    typeof candidate.kind === "string" &&
    candidate.kind.trim().length > 0 &&
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0
  );
}

export function getStepBinding(
  stepBindings:
    | Readonly<Record<string, OpsCanvasHandoffSource>>
    | null
    | undefined,
  stepId: string,
): OpsCanvasHandoffSource | undefined {
  if (!stepBindings || typeof stepBindings !== "object") return undefined;
  if (!Object.hasOwn(stepBindings, stepId)) return undefined;
  const candidate = stepBindings[stepId];
  return isValidStepBindingSource(candidate) ? candidate : undefined;
}

export function cloneStepBindings(
  bindings: Readonly<Record<string, OpsCanvasHandoffSource>>,
): Record<string, OpsCanvasHandoffSource> {
  const next = createEmptyStepBindings();
  for (const key of Object.keys(bindings)) {
    const value = getStepBinding(bindings, key);
    if (!value) continue;
    Object.defineProperty(next, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  }
  return next;
}

export function setStepBindingEntry(
  bindings: Readonly<Record<string, OpsCanvasHandoffSource>>,
  stepId: string,
  source: OpsCanvasHandoffSource | null,
): Record<string, OpsCanvasHandoffSource> {
  const next = cloneStepBindings(bindings);
  if (source && isValidStepBindingSource(source)) {
    Object.defineProperty(next, stepId, {
      configurable: true,
      enumerable: true,
      value: source,
      writable: true,
    });
  } else {
    delete next[stepId];
  }
  return next;
}

/**
 * Defense-in-depth: returns only own-property bindings for steps in the
 * currently validated template that actually require binding.
 */
export function filterImportStepBindings(
  rawSteps: unknown,
  bindableOptionSet: ReadonlySet<string>,
  stepBindings: Readonly<Record<string, OpsCanvasHandoffSource>>,
): {
  readonly hasBindings: boolean;
  readonly stepBindings: Record<string, OpsCanvasHandoffSource>;
} {
  const steps = Array.isArray(rawSteps) ? rawSteps : [];
  const unboundStepIds = new Set<string>();
  for (const step of steps) {
    if (!step || typeof step !== "object" || Array.isArray(step)) continue;
    const candidate = step as { id?: unknown; assigneeHint?: unknown };
    if (typeof candidate.id !== "string" || !candidate.id) continue;
    const hint =
      typeof candidate.assigneeHint === "string"
        ? candidate.assigneeHint.trim()
        : "";
    if (!hint || !bindableOptionSet.has(hint)) {
      unboundStepIds.add(candidate.id);
    }
  }
  const filtered = createEmptyStepBindings();
  let hasBindings = false;
  for (const stepId of Object.keys(stepBindings)) {
    if (!unboundStepIds.has(stepId)) continue;
    const binding = getStepBinding(stepBindings, stepId);
    if (!binding) continue;
    Object.defineProperty(filtered, stepId, {
      configurable: true,
      enumerable: true,
      value: binding,
      writable: true,
    });
    hasBindings = true;
  }
  return { hasBindings, stepBindings: filtered };
}

/** True when a nested Select listbox, menu, or popover is open and should consume Escape first. */
export function hasOpenNestedOverlayPopup(): boolean {
  return (
    typeof document !== "undefined" &&
    Boolean(document.querySelector(NESTED_OVERLAY_POPUP_SELECTOR))
  );
}

export function isValidWorkflowExportResponse(
  res: unknown,
): res is OpsCanvasWorkflowExportResponse {
  if (!res || typeof res !== "object") return false;
  const candidate = res as { yaml?: unknown };
  return typeof candidate.yaml === "string" && candidate.yaml.trim().length > 0;
}

export function isValidWorkflowValidateResponse(
  res: unknown,
): res is OpsCanvasWorkflowValidateResponse {
  if (!res || typeof res !== "object") return false;
  const candidate = res as { valid?: unknown };
  return typeof candidate.valid === "boolean";
}

export function isValidWorkflowImportResponse(
  res: unknown,
): res is OpsCanvasWorkflowImportResponse {
  if (!res || typeof res !== "object") return false;
  const candidate = res as {
    createdWireCount?: unknown;
    removedWireCount?: unknown;
    updatedWireCount?: unknown;
  };
  return (
    typeof candidate.createdWireCount === "number" &&
    Number.isFinite(candidate.createdWireCount) &&
    typeof candidate.updatedWireCount === "number" &&
    Number.isFinite(candidate.updatedWireCount) &&
    typeof candidate.removedWireCount === "number" &&
    Number.isFinite(candidate.removedWireCount)
  );
}

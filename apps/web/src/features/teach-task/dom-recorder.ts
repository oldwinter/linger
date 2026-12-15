// Browser DOM semantic event recorder for isolated preview/sandbox surfaces.
// Captures clicks, typed input categories (with immediate fail-closed masking
// of passwords, verification codes, and secret patterns), select changes,
// form submissions, and page transitions.
import {
  classifyClientMaskReason,
  sanitizeClientTeachStep,
} from "./privacy-mask";
import {
  TEACH_TASK_MASK_PLACEHOLDER,
  TEACH_TASK_MAX_DURATION_MS,
  TEACH_TASK_MAX_STEPS,
  type TeachTaskRecordedStep,
  type TeachTaskScreenshotAnchor,
  type TeachTaskStepKind,
  type TeachTaskStepSource,
} from "./types";

const INPUT_COALESCE_WINDOW_MS = 2_500;

function trimText(value: string | null | undefined, max: number): string {
  if (!value) return "";
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized.length > max
    ? `${normalized.slice(0, max - 1)}\u2026`
    : normalized;
}

export function resolveSemanticElementLabel(element: Element): string {
  const ariaLabel = trimText(element.getAttribute("aria-label"), 120);
  if (ariaLabel) return ariaLabel;

  const htmlEl = element as HTMLElement;
  const doc = element.ownerDocument;
  if (htmlEl.id && doc) {
    const byFor = doc.querySelector(
      `label[for="${typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(htmlEl.id) : htmlEl.id.replace(/"/gu, '\\"')}"]`,
    );
    const labelText = trimText(byFor?.textContent, 120);
    if (labelText) return labelText;
  }

  const wrappingLabel = element.closest("label");
  if (wrappingLabel) {
    const labelText = trimText(wrappingLabel.textContent, 120);
    if (labelText) return labelText;
  }

  const placeholder = trimText(element.getAttribute("placeholder"), 120);
  if (placeholder) return placeholder;

  const title = trimText(element.getAttribute("title"), 120);
  if (title) return title;

  const tag = element.tagName.toLowerCase();
  if (tag !== "input" && tag !== "textarea" && tag !== "select") {
    const text = trimText(element.textContent, 100);
    if (text) return text;
  }

  const name = trimText(element.getAttribute("name"), 80);
  if (name) return name;

  return tag || "Element";
}

export function resolveSemanticSelectorHint(
  element: Element,
): string | undefined {
  const testId = trimText(element.getAttribute("data-testid"), 80);
  if (testId) return `[data-testid="${testId}"]`;
  const tag = element.tagName.toLowerCase();
  const name = trimText(element.getAttribute("name"), 80);
  if (name) return `${tag}[name="${name}"]`;
  const role = trimText(element.getAttribute("role"), 40);
  if (role) return `${tag}[role="${role}"]`;
  if (element.id) return `#${trimText(element.id, 80)}`;
  return tag || undefined;
}

function findInteractiveElement(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null;
  return (
    target.closest(
      'button, a, [role="button"], [role="link"], [role="menuitem"], [role="tab"], input, select, textarea, summary',
    ) ?? target
  );
}

export interface AppendLocalRecordedStepInput {
  readonly kind: TeachTaskStepKind;
  readonly source: TeachTaskStepSource;
  readonly appName: string;
  readonly windowTitle?: string;
  readonly url?: string;
  readonly targetLabel: string;
  readonly targetRole?: string;
  readonly targetSelectorHint?: string;
  readonly fieldName?: string;
  readonly fieldId?: string;
  readonly placeholder?: string;
  readonly inputType?: string;
  readonly autocomplete?: string;
  readonly rawValue?: string;
  readonly isSecure?: boolean;
  readonly preMasked?: boolean;
  readonly screenshotAnchor?: TeachTaskScreenshotAnchor;
}

export function appendSanitizedRecordedStep(
  existing: readonly TeachTaskRecordedStep[],
  input: AppendLocalRecordedStepInput,
  options: {
    readonly nowMs: number;
    readonly elapsedMs: number;
    readonly createId: () => string;
  },
): readonly TeachTaskRecordedStep[] {
  const sanitized = sanitizeClientTeachStep(input);
  const last = existing[existing.length - 1];

  if (
    input.kind === "navigate" &&
    last?.kind === "navigate" &&
    last.url &&
    last.url === sanitized.url
  ) {
    return existing;
  }

  if (
    input.kind === "input" &&
    last?.kind === "input" &&
    last.source === input.source &&
    last.appName === sanitized.appName &&
    last.url === sanitized.url &&
    last.targetLabel === sanitized.targetLabel &&
    last.targetSelectorHint === sanitized.targetSelectorHint &&
    options.nowMs - last.timestampMs <= INPUT_COALESCE_WINDOW_MS
  ) {
    const mergedMasked = last.masked || sanitized.masked;
    const mergedFlags = [
      ...new Set([...last.riskFlags, ...sanitized.riskFlags]),
    ];
    const updated: TeachTaskRecordedStep = {
      ...last,
      timestampMs: options.nowMs,
      elapsedMs: options.elapsedMs,
      inputKind: sanitized.inputKind ?? last.inputKind,
      valueSummary: mergedMasked
        ? TEACH_TASK_MASK_PLACEHOLDER
        : sanitized.valueSummary,
      masked: mergedMasked,
      maskReason: sanitized.maskReason ?? last.maskReason,
      screenshotAnchor: mergedMasked ? undefined : last.screenshotAnchor,
      riskFlags: mergedFlags,
    };
    return [...existing.slice(0, -1), updated];
  }

  if (existing.length >= TEACH_TASK_MAX_STEPS) {
    return existing;
  }

  const nextStep: TeachTaskRecordedStep = {
    id: options.createId(),
    sequence: existing.length + 1,
    kind: input.kind,
    source: input.source,
    timestampMs: options.nowMs,
    elapsedMs: options.elapsedMs,
    appName: sanitized.appName,
    ...(sanitized.bundleId ? { bundleId: sanitized.bundleId } : {}),
    ...(sanitized.windowTitle ? { windowTitle: sanitized.windowTitle } : {}),
    ...(sanitized.url ? { url: sanitized.url } : {}),
    targetLabel: sanitized.targetLabel,
    ...(sanitized.targetRole ? { targetRole: sanitized.targetRole } : {}),
    ...(sanitized.targetSelectorHint
      ? { targetSelectorHint: sanitized.targetSelectorHint }
      : {}),
    ...(sanitized.inputKind ? { inputKind: sanitized.inputKind } : {}),
    ...(sanitized.valueSummary !== undefined
      ? { valueSummary: sanitized.valueSummary }
      : {}),
    masked: sanitized.masked,
    ...(sanitized.maskReason ? { maskReason: sanitized.maskReason } : {}),
    ...(sanitized.allowScreenshotAnchor && input.screenshotAnchor
      ? { screenshotAnchor: input.screenshotAnchor }
      : {}),
    riskFlags: sanitized.riskFlags,
  };

  return [...existing, nextStep];
}

export interface AttachDomRecorderOptions {
  readonly root: HTMLElement;
  readonly appName?: string;
  readonly getCurrentUrl: () => string;
  readonly getPageTitle?: () => string;
  readonly onStep: (step: AppendLocalRecordedStepInput) => void;
}

/**
 * Attaches capture-phase semantic DOM listeners to an isolated browser or
 * practice workspace container. Sensitive inputs (`type="password"`, OTP,
 * secret names/values) are replaced with `{{vault_or_user_input}}` before
 * `onStep` is invoked.
 */
export function attachIsolatedDomRecorder(
  options: AttachDomRecorderOptions,
): () => void {
  const { root, getCurrentUrl, getPageTitle, onStep } = options;
  const appName = options.appName ?? "Isolated Browser";

  const emitInputLike = (
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    kind: "input" | "select",
  ) => {
    const inputType = (element.getAttribute("type") ?? "").toLowerCase();
    const targetLabel = resolveSemanticElementLabel(element);
    const targetSelectorHint = resolveSemanticSelectorHint(element);
    const maskReason = classifyClientMaskReason({
      appName,
      targetLabel,
      targetRole: element.getAttribute("role") ?? element.tagName.toLowerCase(),
      targetSelectorHint,
      fieldName: element.getAttribute("name") ?? undefined,
      fieldId: element.id || undefined,
      placeholder: element.getAttribute("placeholder") ?? undefined,
      inputType,
      autocomplete: element.getAttribute("autocomplete") ?? undefined,
    });

    // Fail-closed: never read `.value` of password / OTP / sensitive fields.
    let rawValue: string | undefined;
    if (maskReason) {
      rawValue = TEACH_TASK_MASK_PLACEHOLDER;
    } else if (kind === "select" && element instanceof HTMLSelectElement) {
      rawValue = trimText(
        element.selectedOptions[0]?.textContent ?? element.value,
        160,
      );
    } else if (
      element instanceof HTMLInputElement &&
      (inputType === "checkbox" || inputType === "radio")
    ) {
      rawValue = element.checked ? "checked" : "unchecked";
    } else {
      rawValue = trimText(element.value, 160);
    }

    onStep({
      kind,
      source: "browser_dom",
      appName,
      windowTitle: getPageTitle?.(),
      url: getCurrentUrl(),
      targetLabel,
      targetRole: element.getAttribute("role") ?? element.tagName.toLowerCase(),
      targetSelectorHint,
      fieldName: element.getAttribute("name") ?? undefined,
      fieldId: element.id || undefined,
      placeholder: element.getAttribute("placeholder") ?? undefined,
      inputType: inputType || undefined,
      autocomplete: element.getAttribute("autocomplete") ?? undefined,
      rawValue,
      preMasked: Boolean(maskReason),
    });
  };

  const onClick = (event: MouseEvent) => {
    const element = findInteractiveElement(event.target);
    if (!element || !root.contains(element)) return;
    const tag = element.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") {
      const type = (element.getAttribute("type") ?? "").toLowerCase();
      if (
        type !== "submit" &&
        type !== "button" &&
        type !== "checkbox" &&
        type !== "radio"
      ) {
        return;
      }
    }
    onStep({
      kind: "click",
      source: "browser_dom",
      appName,
      windowTitle: getPageTitle?.(),
      url: getCurrentUrl(),
      targetLabel: resolveSemanticElementLabel(element),
      targetRole: element.getAttribute("role") ?? tag,
      targetSelectorHint: resolveSemanticSelectorHint(element),
      inputType:
        (element.getAttribute("type") ?? "").toLowerCase() || undefined,
    });
  };

  const onChange = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element) || !root.contains(target)) return;
    if (target instanceof HTMLSelectElement) {
      emitInputLike(target, "select");
      return;
    }
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement
    ) {
      emitInputLike(target, "input");
    }
  };

  const onSubmit = (event: SubmitEvent) => {
    const target = event.target;
    if (!(target instanceof HTMLFormElement) || !root.contains(target)) return;
    onStep({
      kind: "submit",
      source: "browser_dom",
      appName,
      windowTitle: getPageTitle?.(),
      url: getCurrentUrl(),
      targetLabel: resolveSemanticElementLabel(target) || "Form submission",
      targetRole: "form",
      targetSelectorHint: resolveSemanticSelectorHint(target),
    });
  };

  root.addEventListener("click", onClick, true);
  root.addEventListener("change", onChange, true);
  root.addEventListener("submit", onSubmit, true);

  return () => {
    root.removeEventListener("click", onClick, true);
    root.removeEventListener("change", onChange, true);
    root.removeEventListener("submit", onSubmit, true);
  };
}

export function formatTeachElapsedClock(
  elapsedMs: number,
  maxDurationMs: number = TEACH_TASK_MAX_DURATION_MS,
): string {
  const clamped = Math.max(0, Math.min(elapsedMs, maxDurationMs));
  const totalSeconds = Math.floor(clamped / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

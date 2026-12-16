import type { KeyboardEvent as ReactKeyboardEvent } from "react";

export type WrappedKeyboardEvent =
  | KeyboardEvent
  | ReactKeyboardEvent<HTMLElement>;

function isComposingEvent(event: WrappedKeyboardEvent): boolean {
  if ("nativeEvent" in event) {
    return event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
  }
  return event.isComposing || event.keyCode === 229;
}

export function isWrappedEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    (target instanceof HTMLElement && target.isContentEditable) ||
    target.closest('[contenteditable="true"], [contenteditable=""]') !== null
  );
}

export function isWrappedInteractiveTarget(
  target: EventTarget | null,
  allowSelfTarget: EventTarget | null = null,
): boolean {
  if (!(target instanceof Element)) return false;
  if (isWrappedEditableTarget(target)) return true;
  const interactive = target.closest(
    'button, a, input, select, textarea, [role="button"], [role="switch"], [role="region"][tabindex="0"]',
  );
  return interactive !== null && interactive !== allowSelfTarget;
}

export function shouldIgnoreWrappedKeyboardEvent(
  event: WrappedKeyboardEvent,
  options?: {
    readonly allowSelfTarget?: EventTarget | null;
    readonly ignoreInteractiveControls?: boolean;
  },
): boolean {
  if (isComposingEvent(event)) {
    return true;
  }

  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
    return true;
  }

  const target = event.target;
  if (isWrappedEditableTarget(target)) {
    return true;
  }

  const ignoreInteractiveControls = options?.ignoreInteractiveControls ?? true;
  if (
    ignoreInteractiveControls &&
    isWrappedInteractiveTarget(target, options?.allowSelfTarget ?? null)
  ) {
    return true;
  }

  return false;
}

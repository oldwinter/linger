import type { KeyboardEvent } from "react";

export interface RovingKeyEventLike {
  readonly defaultPrevented?: boolean;
  readonly altKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly nativeEvent?: {
    readonly defaultPrevented?: boolean;
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  };
}

/**
 * Returns true when a keyboard event should not be hijacked by roving
 * navigation (already handled, modified OS/browser shortcut, or active IME
 * composition).
 */
export function isRovingKeyEventIgnored(event: RovingKeyEventLike): boolean {
  return Boolean(
    event.defaultPrevented ||
    event.nativeEvent?.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.nativeEvent?.isComposing ||
    event.nativeEvent?.keyCode === 229,
  );
}

/**
 * Computes the single enabled roving tab-stop index for WAI-ARIA tablist and
 * radiogroup widgets. Returns the selected index when enabled, otherwise the
 * first enabled item, or -1 if every item is disabled.
 */
export function resolveRovingTabStopIndex<T>(
  items: readonly T[],
  selectedIndex: number,
  isDisabled: (item: T, index: number) => boolean = () => false,
): number {
  if (
    Number.isInteger(selectedIndex) &&
    selectedIndex >= 0 &&
    selectedIndex < items.length &&
    !isDisabled(items[selectedIndex]!, selectedIndex)
  ) {
    return selectedIndex;
  }
  for (let index = 0; index < items.length; index += 1) {
    if (!isDisabled(items[index]!, index)) {
      return index;
    }
  }
  return -1;
}

/**
 * Computes the next enabled item index for WAI-ARIA roving tabindex navigation
 * (ArrowLeft / ArrowRight, optional ArrowUp / ArrowDown, Home, End), wrapping
 * across enabled items while skipping disabled ones. Returns `null` when the
 * key is unhandled or every item is disabled.
 */
export function resolveNextRovingIndex<T>(
  items: readonly T[],
  currentIndex: number,
  key: string,
  isDisabled: (item: T, index: number) => boolean = () => false,
  options?: { readonly vertical?: boolean },
): number | null {
  const count = items.length;
  if (count === 0) return null;
  const normalizedCurrent = Number.isFinite(currentIndex)
    ? ((Math.trunc(currentIndex) % count) + count) % count
    : 0;
  const allowVertical = Boolean(options?.vertical);

  const findEnabledFrom = (start: number, step: 1 | -1): number | null => {
    for (let offset = 0; offset < count; offset += 1) {
      const candidate = (((start + step * offset) % count) + count) % count;
      if (!isDisabled(items[candidate]!, candidate)) {
        return candidate;
      }
    }
    return null;
  };

  if (key === "ArrowRight" || (allowVertical && key === "ArrowDown")) {
    return findEnabledFrom((normalizedCurrent + 1) % count, 1);
  }
  if (key === "ArrowLeft" || (allowVertical && key === "ArrowUp")) {
    return findEnabledFrom((normalizedCurrent - 1 + count) % count, -1);
  }
  if (key === "Home") {
    return findEnabledFrom(0, 1);
  }
  if (key === "End") {
    return findEnabledFrom(count - 1, -1);
  }
  return null;
}

/**
 * Moves DOM focus to the target roving item within the closest ARIA group
 * container (`[role="tablist"]` or `[role="radiogroup"]`).
 */
export function focusRovingElement(
  event: KeyboardEvent<HTMLElement>,
  containerSelector: string,
  itemSelector: string,
  targetIndex: number,
): void {
  const container = event.currentTarget.closest(containerSelector);
  const candidates = container?.querySelectorAll<HTMLElement>(itemSelector);
  candidates?.[targetIndex]?.focus();
}

/**
 * Handles WAI-ARIA roving keyboard navigation for tablist and radiogroup
 * items while ignoring modified shortcuts, IME composition, and already
 * prevented events.
 */
export function handleRovingKeyDown<T>(
  event: KeyboardEvent<HTMLElement>,
  options: {
    readonly items: readonly T[];
    readonly currentIndex: number;
    readonly containerSelector: string;
    readonly itemSelector: string;
    readonly onSelect: (item: T, index: number) => void;
    readonly isDisabled?: (item: T, index: number) => boolean;
    readonly vertical?: boolean;
  },
): boolean {
  if (isRovingKeyEventIgnored(event)) return false;
  const nextIndex = resolveNextRovingIndex(
    options.items,
    options.currentIndex,
    event.key,
    options.isDisabled,
    options.vertical ? { vertical: true } : undefined,
  );
  if (nextIndex === null) return false;
  const nextItem = options.items[nextIndex];
  if (nextItem === undefined) return false;
  event.preventDefault();
  options.onSelect(nextItem, nextIndex);
  focusRovingElement(
    event,
    options.containerSelector,
    options.itemSelector,
    nextIndex,
  );
  return true;
}

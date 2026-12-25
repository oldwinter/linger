import type { KeyboardEvent } from "react";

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
 * across enabled items while skipping disabled ones.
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
  const allowVertical = Boolean(options?.vertical);

  const findEnabledFrom = (start: number, step: 1 | -1): number | null => {
    for (let offset = 0; offset < count; offset += 1) {
      const candidate = (start + step * offset + count) % count;
      if (!isDisabled(items[candidate]!, candidate)) {
        return candidate;
      }
    }
    return null;
  };

  if (key === "ArrowRight" || (allowVertical && key === "ArrowDown")) {
    return findEnabledFrom((currentIndex + 1) % count, 1);
  }
  if (key === "ArrowLeft" || (allowVertical && key === "ArrowUp")) {
    return findEnabledFrom((currentIndex - 1 + count) % count, -1);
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

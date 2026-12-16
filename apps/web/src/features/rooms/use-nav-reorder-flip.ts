import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * FLIP-animates the Room list rows when pinning reorders them: each row glides
 * from where it was to where it lands instead of jumping, so the eye follows a
 * pinned room to the top. Rows are keyed by their link, positions are recorded
 * every layout, and pure reorders (identical visible key set) animate the
 * delta. Adding or removing rows (such as expanding or collapsing a sidebar
 * section) refreshes the baseline without animating so lower sections never
 * translate over newly mounted rows. Honors reduced motion.
 */
export function useNavReorderFlip(
  listRef: RefObject<HTMLElement | null>,
  orderKey: string,
) {
  const positions = useRef(new Map<string, number>());
  const activeAnimations = useRef<Animation[]>([]);
  useLayoutEffect(() => {
    const cancelActiveAnimations = () => {
      for (const animation of activeAnimations.current) {
        animation.cancel();
      }
      activeAnimations.current = [];
    };

    const list = listRef.current;
    if (!list) {
      cancelActiveAnimations();
      return;
    }

    cancelActiveAnimations();

    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const rows = list.querySelectorAll<HTMLElement>(".group");
    // Record positions in the list's own content space (viewport offset minus
    // the list's, plus scroll), so a scroll between pins never leaks into the
    // measured delta.
    const listTop = list.getBoundingClientRect().top;
    const next = new Map<string, number>();
    const measured: Array<{ key: string; row: HTMLElement; top: number }> = [];
    for (const row of rows) {
      const key = row.querySelector("a[href]")?.getAttribute("href");
      if (!key) continue;
      const top = row.getBoundingClientRect().top - listTop + list.scrollTop;
      next.set(key, top);
      measured.push({ key, row, top });
    }

    const previousPositions = positions.current;
    const sameVisibleKeySet =
      previousPositions.size > 0 &&
      next.size === previousPositions.size &&
      measured.every(({ key }) => previousPositions.has(key));

    if (sameVisibleKeySet && !reduced) {
      const started: Animation[] = [];
      for (const { key, row, top } of measured) {
        const previous = previousPositions.get(key);
        if (previous === undefined || typeof row.animate !== "function") {
          continue;
        }
        const delta = previous - top;
        if (Math.abs(delta) < 1) continue;
        const animation = row.animate(
          [
            { transform: `translateY(${delta}px)` },
            { transform: "translateY(0)" },
          ],
          { duration: 450, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
        );
        if (animation && typeof animation.cancel === "function") {
          started.push(animation);
        }
      }
      activeAnimations.current = started;
    }

    positions.current = next;
    return cancelActiveAnimations;
  }, [listRef, orderKey]);
}

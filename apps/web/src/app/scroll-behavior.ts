import { getPowerSavingMode } from "./power-saving";

/** Read at the time of navigation, including after a system preference change. */
export function navigationScrollBehavior(
  view: Window | null = typeof window === "undefined" ? null : window,
): ScrollBehavior {
  return getPowerSavingMode() ||
    view?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
    ? "auto"
    : "smooth";
}

import { isImeComposition } from "@/lib/ime";

/** Leave browser shortcuts, handled keys and IME navigation to their owners. */
export function canHandleRovingKey(event: KeyboardEvent): boolean {
  return !(
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    isImeComposition(event)
  );
}

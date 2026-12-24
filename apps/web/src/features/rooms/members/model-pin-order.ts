import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

// Keep the complete source-qualified runtime ID distinct from labels, aliases
// and normalized display IDs. Neither the scope nor model paths go on disk.
export function modelPinKey(id: string) {
  return bytesToHex(sha256(utf8ToBytes(id)));
}

export function modelPinScope(parts: readonly (string | undefined)[]) {
  if (parts.length !== 5 || !parts.every((id) => id && id.trim() === id))
    return undefined;
  return "linger.chat.model-pins.v1:" + modelPinKey(JSON.stringify(parts));
}

export function readModelPins(scope: string): string[] | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(scope);
  } catch {
    return null;
  }
  if (!raw) return [];
  try {
    const ids: unknown = JSON.parse(raw);
    if (Array.isArray(ids))
      return [
        ...new Set(
          ids.filter(
            (id): id is string =>
              typeof id === "string" && /^[a-f0-9]{64}$/u.test(id),
          ),
        ),
      ];
  } catch {
    // Ignore a corrupted preference without touching other scopes.
  }
  return [];
}

export function writeModelPins(scope: string, pins: readonly string[]) {
  try {
    if (pins.length) localStorage.setItem(scope, JSON.stringify(pins));
    else localStorage.removeItem(scope);
    return true;
  } catch {
    return false;
  }
}

// Permute only the slots represented by the current authorized catalog.
export function movePinnedModel(
  order: string[],
  visible: string[],
  from: string,
  to: string,
) {
  const source = visible.indexOf(from);
  const target = visible.indexOf(to);
  if (source < 0 || target < 0 || source === target) return order;
  const slots = new Set(visible);
  const next = visible.slice();
  next.splice(source, 1);
  next.splice(target, 0, from);
  let index = 0;
  return order.map((id) => (slots.has(id) ? next[index++]! : id));
}

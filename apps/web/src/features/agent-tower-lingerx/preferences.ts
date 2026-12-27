import { outfits, type Outfit } from "./wardrobe";

export type Clothes = Record<string, Outfit>;
function key(tenant: string) {
  return "lingerx:tower:outfits:" + tenant;
}
export function readOutfits(tenant: string): Clothes {
  try {
    const values: unknown = JSON.parse(
      localStorage.getItem(key(tenant)) ?? "{}",
    );
    if (values && typeof values === "object")
      return Object.fromEntries(
        Object.entries(values).filter(
          ([, value]) =>
            typeof value === "string" && Object.hasOwn(outfits, value),
        ),
      );
  } catch {
    /* Storage can be unavailable. */
  }
  return {};
}
export function saveOutfits(tenant: string, values: Clothes) {
  try {
    localStorage.setItem(key(tenant), JSON.stringify(values));
  } catch {
    /* Keep the session selection. */
  }
}

function stowedKey(tenant: string) {
  return "lingerx:tower:stowed:" + tenant;
}

export function readStowed(tenant: string): Set<string> {
  try {
    const ids: unknown = JSON.parse(
      localStorage.getItem(stowedKey(tenant)) ?? "[]",
    );
    if (Array.isArray(ids))
      return new Set(ids.filter((id) => typeof id === "string" && id));
  } catch {
    // Denied storage still allows session-only choices.
  }
  return new Set();
}

export function saveStowed(tenant: string, ids: ReadonlySet<string>) {
  try {
    if (ids.size)
      localStorage.setItem(stowedKey(tenant), JSON.stringify([...ids]));
    else localStorage.removeItem(stowedKey(tenant));
  } catch {
    // Keep the session selection.
  }
}

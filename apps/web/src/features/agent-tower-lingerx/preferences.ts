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

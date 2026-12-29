/**
 * Normalizes an untrusted, nullable, or omitted count from a storage payload
 * into a non-negative finite integer so i18n interpolation never leaks raw
 * `{count}` placeholders, `"null"`, `"NaN"`, or `"-0"`.
 */
export function toSafeStorageCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

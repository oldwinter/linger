import type {
  JsonValue,
  OpaqueObject,
} from "@linger/wire-contracts/runner-gateway/types";

export const requireOpaqueObject = (
  value: unknown,
  label: string,
): OpaqueObject => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`Local Runtime ${label} must be an object`);
  }
  toJsonValue(value, label);
  return value as OpaqueObject;
};

export const replaceOpaqueObject = (
  target: OpaqueObject,
  source: OpaqueObject,
): void => {
  for (const key of Object.keys(target)) {
    delete target[key];
  }
  Object.assign(target, source);
};

const toJsonValue = (
  value: unknown,
  label: string,
  ancestors = new Set<object>(),
): JsonValue => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new TypeError(`Local Runtime ${label} must not contain cycles`);
    }
    ancestors.add(value);
    const result = value.map((item) => toJsonValue(item, label, ancestors));
    ancestors.delete(value);
    return result;
  }
  if (typeof value === "object") {
    if (ancestors.has(value)) {
      throw new TypeError(`Local Runtime ${label} must not contain cycles`);
    }
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`Local Runtime ${label} must use plain objects`);
    }
    ancestors.add(value);
    const result = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        toJsonValue(item, label, ancestors),
      ]),
    );
    ancestors.delete(value);
    return result;
  }
  throw new TypeError(`Local Runtime ${label} must be JSON-compatible`);
};

import { isLocalManagedModel, isPlainRecord } from "./pi-ui-obs-meta.mjs";

const STRICT_PRIVACY_KEYS = [
  "localOnly",
  "local_only",
  "memoryExcluded",
  "memory_excluded",
  "privacyAirlockStrict",
  "privacy_airlock_strict",
  "privacyAirlockLocked",
  "privacy_airlock_locked",
  "airlockActive",
  "airlock_active",
  "offline",
  "flightMode",
  "flight_mode",
  "airgap",
];
const QUOTA_CODES = new Set([
  "rate_limit",
  "rate_limit_exceeded",
  "rate_limit_error",
  "quota_exceeded",
]);

const LOCAL_OR_BYOK_KEYS = [
  "localOnly",
  "local_only",
  "offline",
  "flightMode",
  "flight_mode",
  "airgap",
  "byok",
  "localmodelsByok",
  "localmodels-byok",
];

function hasStrictPrivacyBoundary(value, depth = 0) {
  if (!isPlainRecord(value) || depth > 3) return false;
  if (STRICT_PRIVACY_KEYS.some((key) => value[key] === true)) return true;
  const mode = typeof value.mode === "string" ? value.mode.toLowerCase() : "";
  if (
    ["local", "local-only", "offline", "flight", "airgap", "strict"].includes(
      mode,
    )
  )
    return true;
  return [value.airlock, value.privacyAirlock, value.privacy_airlock].some(
    (nested) =>
      nested === true ||
      (isPlainRecord(nested) &&
        (nested.active === true ||
          nested.strict === true ||
          nested.mode === "strict")) ||
      hasStrictPrivacyBoundary(nested, depth + 1),
  );
}

function hasPrivacySignal(value, depth = 0) {
  if (!isPlainRecord(value) || depth > 3) return false;
  if (
    STRICT_PRIVACY_KEYS.some((key) => key in value) ||
    LOCAL_OR_BYOK_KEYS.some((key) => key in value) ||
    ["boundary", "mode", "level"].some((key) => key in value)
  ) {
    return true;
  }
  return [value.airlock, value.privacyAirlock, value.privacy_airlock].some(
    (nested) => hasPrivacySignal(nested, depth + 1),
  );
}

export function compactionPrivacyBoundary(ctx = {}) {
  const candidates = [
    ctx.compactionPrivacy,
    ctx.privacy,
    ctx.session?.privacy,
    ctx.room?.privacy,
    ctx.roomPrivacy,
  ];
  const supplied = candidates.find((candidate) => candidate !== undefined);
  const strict = candidates.some(hasStrictPrivacyBoundary);
  const signal = candidates.some(hasPrivacySignal);
  const boundary =
    supplied && typeof supplied.boundary === "string"
      ? supplied.boundary.trim().toLowerCase()
      : "";
  const unknown =
    !supplied ||
    Boolean(supplied && !signal) ||
    (signal && !boundary && !strict);
  return { strict, unknown, supplied: supplied !== undefined };
}

function modelKey(model) {
  if (!model || typeof model !== "object") return "";
  const provider =
    typeof model.provider === "string" ? model.provider.trim() : "";
  const id = typeof model.id === "string" ? model.id.trim() : "";
  return provider && id ? `${provider}/${id}` : "";
}

export function compactionModelName(model) {
  return modelKey(model) || "configured fallback model";
}

function collectQuotaFields(value, state, depth = 0) {
  if (depth > 5 || value === null || value === undefined) return;
  if (typeof value === "number" && Number.isInteger(value)) {
    state.statuses.add(value);
    return;
  }
  if (typeof value === "string") {
    state.codes.add(value.trim().toLowerCase());
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectQuotaFields(item, state, depth + 1);
    return;
  }
  if (!isPlainRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (
      key === "status" ||
      key === "statusCode" ||
      key === "httpStatus" ||
      key === "code" ||
      key === "errorCode" ||
      key === "error_code" ||
      key === "type" ||
      key === "reason"
    ) {
      collectQuotaFields(item, state, depth + 1);
    } else if (key === "error" || key === "diagnostics" || key === "cause") {
      collectQuotaFields(item, state, depth + 1);
    }
  }
}

export function isQuotaCompactionFailure(outcome) {
  const state = { statuses: new Set(), codes: new Set() };
  collectQuotaFields(outcome, state);
  return (
    state.statuses.has(429) ||
    [...state.codes].some((code) => QUOTA_CODES.has(code))
  );
}

/**
 * Chooses one configured candidate within the active privacy boundary. The
 * caller must supply registry.available models, so this never invents auth.
 */
export function selectCompactionFallbackModel({
  currentModel,
  candidates,
  privacy,
}) {
  if (!currentModel || !Array.isArray(candidates)) return undefined;
  const currentKey = modelKey(currentModel);
  const currentLocal = isLocalManagedModel(currentModel);
  const currentByok =
    typeof currentModel.provider === "string" &&
    currentModel.provider.trim().toLowerCase().includes("byok");
  // Same-provider fallback preserves account-level quota isolation while
  // avoiding a privacy-boundary jump to a different provider.
  const strictLocal =
    Boolean(privacy?.strict || privacy?.unknown) || currentLocal || currentByok;
  const currentProvider =
    typeof currentModel.provider === "string"
      ? currentModel.provider.trim().toLowerCase()
      : "";
  return candidates.find((candidate) => {
    const key = modelKey(candidate);
    if (!key || key === currentKey) return false;
    if (strictLocal && !isLocalManagedModel(candidate)) return false;
    if (!strictLocal) {
      const provider =
        typeof candidate?.provider === "string"
          ? candidate.provider.trim().toLowerCase()
          : "";
      if (!provider || provider !== currentProvider) return false;
    }
    return true;
  });
}

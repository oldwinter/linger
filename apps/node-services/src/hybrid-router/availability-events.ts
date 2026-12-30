import { isRecord } from "@linger/service-kit";
import { hasBearerToken } from "@linger/service-kit/node";

import { assertLoopbackUrl } from "../local-arena/types.js";
import {
  AvailabilityOrderingGuard,
  DEFAULT_YIELD_LEASE_TTL_MS,
  MAX_AVAILABILITY_EVENT_SEQ,
  MAX_AVAILABILITY_EVENT_SEQ_JUMP,
  MAX_AVAILABILITY_GENERATION,
  MAX_AVAILABILITY_GENERATION_JUMP,
  MAX_FUTURE_CLOCK_SKEW_MS,
  MAX_YIELD_LEASE_TTL_MS,
  MIN_YIELD_LEASE_TTL_MS,
  type AvailabilityOrderingGuardOptions,
  type AvailabilityOrderingSnapshot,
  type AvailabilityStaleReason,
  type EvaluatePollParams,
  type EvaluatePollResult,
} from "./availability-ordering-guard.js";
import { hasAsciiControlChars, isDangerousKey } from "./types.js";

export {
  AvailabilityOrderingGuard,
  DEFAULT_YIELD_LEASE_TTL_MS,
  MAX_AVAILABILITY_EVENT_SEQ,
  MAX_AVAILABILITY_EVENT_SEQ_JUMP,
  MAX_AVAILABILITY_GENERATION,
  MAX_AVAILABILITY_GENERATION_JUMP,
  MAX_FUTURE_CLOCK_SKEW_MS,
  MAX_YIELD_LEASE_TTL_MS,
  MIN_YIELD_LEASE_TTL_MS,
  type AvailabilityOrderingGuardOptions,
  type AvailabilityOrderingSnapshot,
  type AvailabilityStaleReason,
  type EvaluatePollParams,
  type EvaluatePollResult,
};

export const AVAILABILITY_EVENT_KINDS = [
  "memory_arbiter_yield",
  "memory_arbiter_resume",
  "availability_sync",
] as const;

export type AvailabilityEventKind = (typeof AVAILABILITY_EVENT_KINDS)[number];

export type AvailabilityEventSource =
  | "event_push"
  | "in_process"
  | "fs_signal"
  | "poll";

export const PRIVACY_AIRLOCK_ROUTING_MODES = [
  "off",
  "standard",
  "strict",
] as const;

export type PrivacyAirlockRoutingMode =
  (typeof PRIVACY_AIRLOCK_ROUTING_MODES)[number];

const PRIVACY_AIRLOCK_MODE_RANK: Readonly<
  Record<PrivacyAirlockRoutingMode, number>
> = {
  off: 0,
  standard: 1,
  strict: 2,
};

export interface LocalRuntimeAvailabilitySnapshot {
  readonly localModelAvailable: boolean;
  readonly memoryArbiterYielded: boolean;
  readonly effectiveLocalAvailable: boolean;
  readonly privacyAirlockEnabled: boolean;
  readonly activeLocalModelId: string | null;
  readonly activeLocalModelBytes: number;
  readonly updatedAt: string;
}

export interface LocalRuntimeAvailabilityPatch {
  readonly localModelAvailable?: boolean;
  readonly memoryArbiterYielded?: boolean;
  readonly privacyAirlockEnabled?: boolean;
  readonly privacyAirlockMode?: PrivacyAirlockRoutingMode;
  readonly airGapped?: boolean;
  readonly activeLocalModelId?: string | null;
  readonly activeLocalModelBytes?: number | null;
}

export const MAX_AVAILABILITY_EVENT_BODY_BYTES = 8 * 1024;

const MAX_MODEL_ID_LENGTH = 128;
const MAX_REASON_LENGTH = 128;
const MAX_REPORTED_MODEL_BYTES = 2 * 1024 ** 4;
const MAX_EVENT_OBJECT_KEYS = 13;

const ALLOWED_EVENT_KEYS = new Set([
  "kind",
  "memoryArbiterYielded",
  "localModelAvailable",
  "privacyAirlockEnabled",
  "privacyAirlockMode",
  "airGapped",
  "activeLocalModelId",
  "activeLocalModelBytes",
  "eventSeq",
  "updatedAtMs",
  "generation",
  "ttlMs",
  "reason",
]);

export interface AvailabilityPushEventInput {
  readonly kind?: AvailabilityEventKind;
  readonly memoryArbiterYielded?: boolean;
  readonly localModelAvailable?: boolean;
  readonly privacyAirlockEnabled?: boolean;
  readonly privacyAirlockMode?: PrivacyAirlockRoutingMode;
  readonly airGapped?: boolean;
  readonly activeLocalModelId?: string | null;
  readonly activeLocalModelBytes?: number | null;
  readonly eventSeq?: number;
  readonly updatedAtMs?: number;
  readonly generation?: number;
  readonly ttlMs?: number;
  readonly reason?: string;
}

export interface ValidatedAvailabilityPushEvent extends AvailabilityPushEventInput {
  readonly kind: AvailabilityEventKind;
}

export interface AvailabilityEventApplyResult {
  readonly applied: boolean;
  readonly source: AvailabilityEventSource;
  readonly staleReason?: AvailabilityStaleReason;
  readonly event: ValidatedAvailabilityPushEvent;
  readonly ordering: AvailabilityOrderingSnapshot;
  readonly availability: LocalRuntimeAvailabilitySnapshot;
}

export type AvailabilityEventListener = (
  result: AvailabilityEventApplyResult,
) => void;

export function isAvailabilityEventKind(
  value: unknown,
): value is AvailabilityEventKind {
  return (
    typeof value === "string" &&
    (AVAILABILITY_EVENT_KINDS as readonly string[]).includes(value)
  );
}

export function isPrivacyAirlockRoutingMode(
  value: unknown,
): value is PrivacyAirlockRoutingMode {
  return (
    typeof value === "string" &&
    (PRIVACY_AIRLOCK_ROUTING_MODES as readonly string[]).includes(value)
  );
}

/**
 * Returns the stricter of host and caller Privacy Airlock routing modes.
 * Unrecognized non-undefined mode values fail closed to `"strict"`.
 */
export function maxPrivacyAirlockRoutingMode(
  hostMode: PrivacyAirlockRoutingMode,
  callerMode?: PrivacyAirlockRoutingMode,
): PrivacyAirlockRoutingMode {
  const safeHost: PrivacyAirlockRoutingMode = isPrivacyAirlockRoutingMode(
    hostMode,
  )
    ? hostMode
    : "strict";
  if (callerMode === undefined) {
    return safeHost;
  }
  const safeCaller: PrivacyAirlockRoutingMode = isPrivacyAirlockRoutingMode(
    callerMode,
  )
    ? callerMode
    : "strict";
  return PRIVACY_AIRLOCK_MODE_RANK[safeCaller] >
    PRIVACY_AIRLOCK_MODE_RANK[safeHost]
    ? safeCaller
    : safeHost;
}

/**
 * Enforces a monotonic host security posture floor for per-request routing
 * evaluation: caller parameters may tighten posture, never weaken host
 * `airGapped`, `privacyAirlockMode`, or `privacyAirlockEnabled`.
 */
export function enforceMonotonicPrivacyPosture(
  host: {
    readonly airGapped: boolean;
    readonly privacyAirlockMode: PrivacyAirlockRoutingMode;
    readonly privacyAirlockEnabled: boolean;
  },
  caller: {
    readonly airGapped?: boolean;
    readonly privacyAirlockMode?: PrivacyAirlockRoutingMode;
    readonly privacyAirlockEnabled?: boolean;
  },
): {
  readonly airGapped: boolean;
  readonly privacyAirlockMode: PrivacyAirlockRoutingMode;
  readonly privacyAirlockEnabled: boolean;
} {
  const airGapped = Boolean(host.airGapped) || Boolean(caller.airGapped);
  const callerRequestedMode: PrivacyAirlockRoutingMode | undefined =
    caller.privacyAirlockMode !== undefined
      ? caller.privacyAirlockMode
      : caller.privacyAirlockEnabled === true
        ? "standard"
        : undefined;
  const privacyAirlockMode = maxPrivacyAirlockRoutingMode(
    host.privacyAirlockMode,
    callerRequestedMode,
  );
  const privacyAirlockEnabled =
    Boolean(host.privacyAirlockEnabled) ||
    Boolean(caller.privacyAirlockEnabled) ||
    privacyAirlockMode !== "off";
  return {
    airGapped,
    privacyAirlockMode,
    privacyAirlockEnabled,
  };
}

export function resolvePrivacyModePair(
  currentEnabled: boolean,
  currentMode: PrivacyAirlockRoutingMode,
  nextEnabled?: boolean,
  nextMode?: PrivacyAirlockRoutingMode,
): {
  readonly enabled: boolean;
  readonly mode: PrivacyAirlockRoutingMode;
} {
  if (nextMode !== undefined && !isPrivacyAirlockRoutingMode(nextMode)) {
    throw new Error("privacyAirlockMode must be off, standard, or strict");
  }
  if (nextEnabled === false && nextMode !== undefined && nextMode !== "off") {
    throw new Error(
      "privacyAirlockEnabled=false conflicts with active privacyAirlockMode",
    );
  }
  if (nextMode !== undefined) {
    return {
      mode: nextMode,
      enabled: nextMode !== "off" && (nextEnabled ?? true),
    };
  }
  if (nextEnabled !== undefined) {
    return {
      enabled: nextEnabled,
      mode: !nextEnabled
        ? "off"
        : currentMode === "off"
          ? "standard"
          : currentMode,
    };
  }
  return { enabled: currentEnabled, mode: currentMode };
}

/**
 * Maps a validated push availability event to a runtime availability patch.
 * When `hostPosture` is provided, privacy posture fields are clamped via
 * `enforceMonotonicPrivacyPosture` so pushed availability telemetry can tighten
 * but never weaken the host's security floor.
 */
export function eventToAvailabilityPatch(
  event: ValidatedAvailabilityPushEvent,
  hostPosture?: {
    readonly airGapped: boolean;
    readonly privacyAirlockMode: PrivacyAirlockRoutingMode;
    readonly privacyAirlockEnabled: boolean;
  },
): LocalRuntimeAvailabilityPatch {
  const hasPrivacyField =
    event.privacyAirlockEnabled !== undefined ||
    event.privacyAirlockMode !== undefined ||
    event.airGapped !== undefined;
  const effectivePrivacy =
    hasPrivacyField && hostPosture !== undefined
      ? enforceMonotonicPrivacyPosture(hostPosture, event)
      : undefined;
  return {
    ...(event.localModelAvailable !== undefined
      ? { localModelAvailable: event.localModelAvailable }
      : {}),
    ...(event.memoryArbiterYielded !== undefined
      ? { memoryArbiterYielded: event.memoryArbiterYielded }
      : {}),
    ...(effectivePrivacy !== undefined
      ? {
          privacyAirlockEnabled: effectivePrivacy.privacyAirlockEnabled,
          privacyAirlockMode: effectivePrivacy.privacyAirlockMode,
          airGapped: effectivePrivacy.airGapped,
        }
      : {
          ...(event.privacyAirlockEnabled !== undefined
            ? { privacyAirlockEnabled: event.privacyAirlockEnabled }
            : {}),
          ...(event.privacyAirlockMode !== undefined
            ? { privacyAirlockMode: event.privacyAirlockMode }
            : {}),
          ...(event.airGapped !== undefined
            ? { airGapped: event.airGapped }
            : {}),
        }),
    ...(event.activeLocalModelId !== undefined
      ? { activeLocalModelId: event.activeLocalModelId }
      : {}),
    ...(event.activeLocalModelBytes !== undefined
      ? { activeLocalModelBytes: event.activeLocalModelBytes }
      : {}),
  };
}

type ParseEventOutcome =
  | { readonly ok: true; readonly event: ValidatedAvailabilityPushEvent }
  | { readonly ok: false; readonly code: string; readonly message: string };

const invalidEvent = (message: string): ParseEventOutcome => ({
  ok: false,
  code: "invalid_request",
  message,
});

function readOptionalSafeNonNegInt(
  value: unknown,
  field: string,
  max?: number,
):
  | { readonly ok: true; readonly value?: number }
  | { readonly ok: false; readonly message: string } {
  if (value === undefined) return { ok: true };
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return {
      ok: false,
      message: `${field} must be a non-negative safe integer`,
    };
  }
  if (max !== undefined && value > max) {
    return {
      ok: false,
      message: `${field} must be an integer between 0 and ${String(max)}`,
    };
  }
  return { ok: true, value };
}

/**
 * Validates an untrusted availability event payload at the HTTP, file, or
 * in-process boundary before any runtime availability state is touched.
 */
export function parseAvailabilityPushEvent(raw: unknown): ParseEventOutcome {
  if (!isRecord(raw)) {
    return invalidEvent("Availability event payload must be a JSON object");
  }
  const ownKeys = Object.keys(raw);
  if (ownKeys.length === 0 || ownKeys.length > MAX_EVENT_OBJECT_KEYS) {
    return invalidEvent("Availability event payload has invalid field count");
  }
  for (const key of ownKeys) {
    if (isDangerousKey(key) || !ALLOWED_EVENT_KEYS.has(key)) {
      return invalidEvent("Availability event contains unsupported field");
    }
  }
  if (raw.kind !== undefined && !isAvailabilityEventKind(raw.kind)) {
    return invalidEvent("kind must be a supported availability event kind");
  }
  for (const boolField of [
    "memoryArbiterYielded",
    "localModelAvailable",
    "privacyAirlockEnabled",
    "airGapped",
  ] as const) {
    if (raw[boolField] !== undefined && typeof raw[boolField] !== "boolean") {
      return invalidEvent(`${boolField} must be a boolean`);
    }
  }

  let memoryArbiterYielded =
    typeof raw.memoryArbiterYielded === "boolean"
      ? raw.memoryArbiterYielded
      : undefined;
  if (raw.kind === "memory_arbiter_yield") {
    if (memoryArbiterYielded === false) {
      return invalidEvent(
        "memory_arbiter_yield requires memoryArbiterYielded=true",
      );
    }
    memoryArbiterYielded = true;
  } else if (raw.kind === "memory_arbiter_resume") {
    if (memoryArbiterYielded === true) {
      return invalidEvent(
        "memory_arbiter_resume requires memoryArbiterYielded=false",
      );
    }
    memoryArbiterYielded = false;
  }

  let privacyAirlockMode: PrivacyAirlockRoutingMode | undefined;
  if (raw.privacyAirlockMode !== undefined) {
    if (!isPrivacyAirlockRoutingMode(raw.privacyAirlockMode)) {
      return invalidEvent(
        "privacyAirlockMode must be off, standard, or strict",
      );
    }
    privacyAirlockMode = raw.privacyAirlockMode;
  }
  if (
    raw.privacyAirlockEnabled === false &&
    privacyAirlockMode !== undefined &&
    privacyAirlockMode !== "off"
  ) {
    return invalidEvent(
      "privacyAirlockEnabled=false conflicts with active privacyAirlockMode",
    );
  }

  let activeLocalModelId: string | null | undefined;
  if (raw.activeLocalModelId !== undefined) {
    if (raw.activeLocalModelId === null) {
      activeLocalModelId = null;
    } else if (typeof raw.activeLocalModelId === "string") {
      const trimmed = raw.activeLocalModelId.trim();
      if (
        trimmed.length === 0 ||
        trimmed.length > MAX_MODEL_ID_LENGTH ||
        hasAsciiControlChars(raw.activeLocalModelId) ||
        isDangerousKey(trimmed)
      ) {
        return invalidEvent(
          "activeLocalModelId must be a valid model identifier or null",
        );
      }
      activeLocalModelId = trimmed;
    } else {
      return invalidEvent("activeLocalModelId must be a string or null");
    }
  }

  let activeLocalModelBytes: number | null | undefined;
  if (raw.activeLocalModelBytes !== undefined) {
    if (raw.activeLocalModelBytes === null) {
      activeLocalModelBytes = null;
    } else if (
      typeof raw.activeLocalModelBytes === "number" &&
      Number.isFinite(raw.activeLocalModelBytes) &&
      raw.activeLocalModelBytes >= 0 &&
      raw.activeLocalModelBytes <= MAX_REPORTED_MODEL_BYTES
    ) {
      activeLocalModelBytes = Math.floor(raw.activeLocalModelBytes);
    } else {
      return invalidEvent(
        "activeLocalModelBytes must be a finite non-negative byte count or null",
      );
    }
  }

  const eventSeq = readOptionalSafeNonNegInt(
    raw.eventSeq,
    "eventSeq",
    MAX_AVAILABILITY_EVENT_SEQ,
  );
  if (!eventSeq.ok) return invalidEvent(eventSeq.message);
  const updatedAtMs = readOptionalSafeNonNegInt(raw.updatedAtMs, "updatedAtMs");
  if (!updatedAtMs.ok) return invalidEvent(updatedAtMs.message);
  const generation = readOptionalSafeNonNegInt(
    raw.generation,
    "generation",
    MAX_AVAILABILITY_GENERATION,
  );
  if (!generation.ok) return invalidEvent(generation.message);

  let ttlMs: number | undefined;
  if (raw.ttlMs !== undefined) {
    if (
      typeof raw.ttlMs !== "number" ||
      !Number.isSafeInteger(raw.ttlMs) ||
      raw.ttlMs < MIN_YIELD_LEASE_TTL_MS ||
      raw.ttlMs > MAX_YIELD_LEASE_TTL_MS
    ) {
      return invalidEvent(
        `ttlMs must be an integer between ${String(MIN_YIELD_LEASE_TTL_MS)} and ${String(MAX_YIELD_LEASE_TTL_MS)}`,
      );
    }
    ttlMs = raw.ttlMs;
  }

  let reason: string | undefined;
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== "string") {
      return invalidEvent("reason must be a string");
    }
    const trimmed = raw.reason.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_REASON_LENGTH ||
      hasAsciiControlChars(raw.reason) ||
      isDangerousKey(trimmed)
    ) {
      return invalidEvent("reason must be a valid bounded identifier");
    }
    reason = trimmed;
  }

  const hasMutation =
    memoryArbiterYielded !== undefined ||
    raw.localModelAvailable !== undefined ||
    raw.privacyAirlockEnabled !== undefined ||
    privacyAirlockMode !== undefined ||
    raw.airGapped !== undefined ||
    activeLocalModelId !== undefined ||
    activeLocalModelBytes !== undefined;
  if (!hasMutation) {
    return invalidEvent(
      "Availability event must include at least one availability field",
    );
  }

  const resolvedKind: AvailabilityEventKind =
    raw.kind ??
    (memoryArbiterYielded === true
      ? "memory_arbiter_yield"
      : memoryArbiterYielded === false
        ? "memory_arbiter_resume"
        : "availability_sync");

  return {
    ok: true,
    event: {
      kind: resolvedKind,
      ...(memoryArbiterYielded !== undefined ? { memoryArbiterYielded } : {}),
      ...(typeof raw.localModelAvailable === "boolean"
        ? { localModelAvailable: raw.localModelAvailable }
        : {}),
      ...(typeof raw.privacyAirlockEnabled === "boolean"
        ? { privacyAirlockEnabled: raw.privacyAirlockEnabled }
        : {}),
      ...(privacyAirlockMode !== undefined ? { privacyAirlockMode } : {}),
      ...(typeof raw.airGapped === "boolean"
        ? { airGapped: raw.airGapped }
        : {}),
      ...(activeLocalModelId !== undefined ? { activeLocalModelId } : {}),
      ...(activeLocalModelBytes !== undefined ? { activeLocalModelBytes } : {}),
      ...(eventSeq.value !== undefined ? { eventSeq: eventSeq.value } : {}),
      ...(updatedAtMs.value !== undefined
        ? { updatedAtMs: updatedAtMs.value }
        : {}),
      ...(generation.value !== undefined
        ? { generation: generation.value }
        : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(reason !== undefined ? { reason } : {}),
    },
  };
}

export interface AvailabilityEventAuthOptions {
  readonly expectedBearerToken?: string;
}

type AuthOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
      readonly code: string;
      readonly message: string;
    };

const denyAuth = (
  status: 401 | 403,
  code: string,
  message: string,
): AuthOutcome => ({ ok: false, status, code, message });

function isLoopbackHostOrIp(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || hasAsciiControlChars(trimmed)) return false;
  const firstColon = trimmed.indexOf(":");
  const isBareIpv6 =
    firstColon >= 0 &&
    firstColon !== trimmed.lastIndexOf(":") &&
    !trimmed.startsWith("[");
  const host = isBareIpv6 ? `[${trimmed}]` : trimmed;
  try {
    assertLoopbackUrl(`http://${host}/`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Enforces loopback caller origin and optional constant-time bearer-token
 * authentication before accepting availability push events over HTTP.
 */
export function authorizeAvailabilityEventRequest(
  request: Request,
  options?: AvailabilityEventAuthOptions,
): AuthOutcome {
  try {
    assertLoopbackUrl(request.url);
  } catch {
    return denyAuth(
      403,
      "forbidden_origin",
      "Availability events are restricted to loopback callers",
    );
  }
  const hostHeader = request.headers.get("host");
  if (hostHeader !== null && !isLoopbackHostOrIp(hostHeader)) {
    return denyAuth(
      403,
      "forbidden_origin",
      "Availability events require a loopback Host header",
    );
  }
  const originHeader = request.headers.get("origin");
  if (originHeader !== null) {
    try {
      assertLoopbackUrl(originHeader);
    } catch {
      return denyAuth(
        403,
        "forbidden_origin",
        "Availability events reject non-loopback Origin headers",
      );
    }
  }
  for (const header of ["x-forwarded-for", "x-real-ip"] as const) {
    const raw = request.headers.get(header);
    if (raw === null) continue;
    const hops = raw.split(",");
    if (hops.length === 0 || !hops.every((hop) => isLoopbackHostOrIp(hop))) {
      return denyAuth(
        403,
        "forbidden_origin",
        "Availability events reject non-loopback forwarded requests",
      );
    }
  }
  if (request.headers.get("forwarded") !== null) {
    return denyAuth(
      403,
      "forbidden_origin",
      "Availability events reject proxied Forwarded headers",
    );
  }

  const authHeader = request.headers.get("authorization");
  if (options?.expectedBearerToken !== undefined) {
    const expected = options.expectedBearerToken.trim();
    if (expected.length === 0 || hasAsciiControlChars(expected)) {
      return denyAuth(
        403,
        "forbidden",
        "Availability event bearer credential is not configured",
      );
    }
    if (
      authHeader === null ||
      hasAsciiControlChars(authHeader) ||
      !/^Bearer\s+\S+$/iu.test(authHeader.trim())
    ) {
      return denyAuth(401, "unauthorized", "Bearer token is required");
    }
    if (!hasBearerToken(authHeader, expected)) {
      return denyAuth(403, "forbidden", "Invalid bearer token");
    }
    return { ok: true };
  }
  if (
    authHeader !== null &&
    (hasAsciiControlChars(authHeader) ||
      !/^Bearer\s+\S+$/iu.test(authHeader.trim()))
  ) {
    return denyAuth(401, "unauthorized", "Malformed Authorization header");
  }
  return { ok: true };
}

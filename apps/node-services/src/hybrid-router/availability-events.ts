import { isRecord } from "@linger/service-kit";
import { hasBearerToken } from "@linger/service-kit/node";

import { assertLoopbackUrl } from "../local-arena/types.js";
import { hasAsciiControlChars, isDangerousKey } from "./types.js";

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

export type AvailabilityStaleReason =
  | "stale_generation"
  | "stale_event_seq"
  | "stale_timestamp";

export const PRIVACY_AIRLOCK_ROUTING_MODES = [
  "off",
  "standard",
  "strict",
] as const;

export type PrivacyAirlockRoutingMode =
  (typeof PRIVACY_AIRLOCK_ROUTING_MODES)[number];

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

export const DEFAULT_YIELD_LEASE_TTL_MS = 30_000;
export const MIN_YIELD_LEASE_TTL_MS = 50;
export const MAX_YIELD_LEASE_TTL_MS = 300_000;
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

export interface AvailabilityOrderingSnapshot {
  readonly generation: number;
  readonly arbiterGeneration: number;
  readonly localModelGeneration: number;
  readonly pushedGeneration: number | null;
  readonly lastEventSeq: number | null;
  readonly lastEventUpdatedAtMs: number | null;
  readonly yieldLeaseExpiresAtMs: number | null;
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

export function eventToAvailabilityPatch(
  event: ValidatedAvailabilityPushEvent,
): LocalRuntimeAvailabilityPatch {
  return {
    ...(event.localModelAvailable !== undefined
      ? { localModelAvailable: event.localModelAvailable }
      : {}),
    ...(event.memoryArbiterYielded !== undefined
      ? { memoryArbiterYielded: event.memoryArbiterYielded }
      : {}),
    ...(event.privacyAirlockEnabled !== undefined
      ? { privacyAirlockEnabled: event.privacyAirlockEnabled }
      : {}),
    ...(event.privacyAirlockMode !== undefined
      ? { privacyAirlockMode: event.privacyAirlockMode }
      : {}),
    ...(event.airGapped !== undefined ? { airGapped: event.airGapped } : {}),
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

  const eventSeq = readOptionalSafeNonNegInt(raw.eventSeq, "eventSeq");
  if (!eventSeq.ok) return invalidEvent(eventSeq.message);
  const updatedAtMs = readOptionalSafeNonNegInt(raw.updatedAtMs, "updatedAtMs");
  if (!updatedAtMs.ok) return invalidEvent(updatedAtMs.message);
  const generation = readOptionalSafeNonNegInt(raw.generation, "generation");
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

/**
 * Monotonic ordering and yield-lease guard preventing out-of-order push events
 * or older in-flight polls from clobbering newer MemoryArbiter transitions.
 */
export class AvailabilityOrderingGuard {
  readonly #defaultYieldLeaseTtlMs: number;
  #generation = 0;
  #arbiterGeneration = 0;
  #localModelGeneration = 0;
  #pushedGeneration: number | null = null;
  #lastEventSeq: number | null = null;
  #lastEventUpdatedAtMs: number | null = null;
  #yieldLeaseExpiresAtMs: number | null = null;

  constructor(defaultYieldLeaseTtlMs: number = DEFAULT_YIELD_LEASE_TTL_MS) {
    this.#defaultYieldLeaseTtlMs =
      Number.isSafeInteger(defaultYieldLeaseTtlMs) &&
      defaultYieldLeaseTtlMs >= MIN_YIELD_LEASE_TTL_MS
        ? Math.min(MAX_YIELD_LEASE_TTL_MS, defaultYieldLeaseTtlMs)
        : DEFAULT_YIELD_LEASE_TTL_MS;
  }

  getSnapshot(): AvailabilityOrderingSnapshot {
    return {
      generation: this.#generation,
      arbiterGeneration: this.#arbiterGeneration,
      localModelGeneration: this.#localModelGeneration,
      pushedGeneration: this.#pushedGeneration,
      lastEventSeq: this.#lastEventSeq,
      lastEventUpdatedAtMs: this.#lastEventUpdatedAtMs,
      yieldLeaseExpiresAtMs: this.#yieldLeaseExpiresAtMs,
    };
  }

  recordDirectUpdate(patch: LocalRuntimeAvailabilityPatch): void {
    this.#generation += 1;
    if (patch.memoryArbiterYielded !== undefined) {
      this.#arbiterGeneration += 1;
      this.#yieldLeaseExpiresAtMs = null;
    }
    if (
      patch.localModelAvailable !== undefined ||
      patch.activeLocalModelId !== undefined ||
      patch.activeLocalModelBytes !== undefined
    ) {
      this.#localModelGeneration += 1;
    }
  }

  acceptEvent(
    event: ValidatedAvailabilityPushEvent,
    nowMs: number,
  ):
    | { readonly accept: true }
    | {
        readonly accept: false;
        readonly staleReason: AvailabilityStaleReason;
      } {
    const restartedEpoch =
      event.generation !== undefined &&
      (this.#pushedGeneration === null ||
        event.generation > this.#pushedGeneration);

    if (
      event.generation !== undefined &&
      this.#pushedGeneration !== null &&
      event.generation < this.#pushedGeneration
    ) {
      return { accept: false, staleReason: "stale_generation" };
    }
    if (!restartedEpoch) {
      if (
        event.eventSeq !== undefined &&
        this.#lastEventSeq !== null &&
        event.eventSeq <= this.#lastEventSeq
      ) {
        return { accept: false, staleReason: "stale_event_seq" };
      }
      if (
        (event.eventSeq === undefined || this.#lastEventSeq === null) &&
        event.updatedAtMs !== undefined &&
        this.#lastEventUpdatedAtMs !== null &&
        event.updatedAtMs < this.#lastEventUpdatedAtMs
      ) {
        return { accept: false, staleReason: "stale_timestamp" };
      }
    }

    this.#generation += 1;
    if (event.memoryArbiterYielded !== undefined) {
      this.#arbiterGeneration += 1;
    }
    if (
      event.localModelAvailable !== undefined ||
      event.activeLocalModelId !== undefined ||
      event.activeLocalModelBytes !== undefined
    ) {
      this.#localModelGeneration += 1;
    }
    if (event.generation !== undefined) {
      this.#pushedGeneration = event.generation;
    }
    if (restartedEpoch) {
      this.#lastEventSeq = event.eventSeq ?? null;
      this.#lastEventUpdatedAtMs = event.updatedAtMs ?? nowMs;
    } else {
      if (event.eventSeq !== undefined) {
        this.#lastEventSeq = event.eventSeq;
      }
      this.#lastEventUpdatedAtMs = Math.max(
        this.#lastEventUpdatedAtMs ?? 0,
        event.updatedAtMs ?? nowMs,
      );
    }

    if (event.memoryArbiterYielded === true) {
      this.#yieldLeaseExpiresAtMs =
        nowMs + (event.ttlMs ?? this.#defaultYieldLeaseTtlMs);
    } else if (event.memoryArbiterYielded === false) {
      this.#yieldLeaseExpiresAtMs = null;
    }
    return { accept: true };
  }

  evaluatePoll(params: {
    readonly pollStartedArbiterGeneration: number;
    readonly pollStartedLocalGeneration: number;
    readonly pollStartedAtMs: number;
    readonly nowMs: number;
    readonly currentMemoryArbiterYielded: boolean;
    readonly probedLocalModelAvailable: boolean;
    readonly probedMemoryArbiterYielded?: boolean;
  }): {
    readonly allowLocalModelUpdate: boolean;
    readonly nextMemoryArbiterYielded?: boolean;
  } {
    const allowLocalModelUpdate =
      params.pollStartedLocalGeneration === this.#localModelGeneration;
    const arbiterChangedMidPoll =
      params.pollStartedArbiterGeneration < this.#arbiterGeneration ||
      (this.#lastEventUpdatedAtMs !== null &&
        params.pollStartedAtMs < this.#lastEventUpdatedAtMs);
    if (arbiterChangedMidPoll) {
      return { allowLocalModelUpdate };
    }

    const leaseActive =
      this.#yieldLeaseExpiresAtMs !== null &&
      params.nowMs < this.#yieldLeaseExpiresAtMs;
    if (params.currentMemoryArbiterYielded) {
      if (leaseActive || params.probedMemoryArbiterYielded === true) {
        return { allowLocalModelUpdate };
      }
      if (
        params.probedMemoryArbiterYielded === false ||
        params.probedLocalModelAvailable
      ) {
        this.#yieldLeaseExpiresAtMs = null;
        this.#arbiterGeneration += 1;
        return { allowLocalModelUpdate, nextMemoryArbiterYielded: false };
      }
      return { allowLocalModelUpdate };
    }
    if (params.probedMemoryArbiterYielded === true) {
      this.#yieldLeaseExpiresAtMs = params.nowMs + this.#defaultYieldLeaseTtlMs;
      this.#arbiterGeneration += 1;
      return { allowLocalModelUpdate, nextMemoryArbiterYielded: true };
    }
    return { allowLocalModelUpdate };
  }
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

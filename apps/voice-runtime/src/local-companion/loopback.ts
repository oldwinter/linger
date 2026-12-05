import { isIP } from "node:net";

import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

export type VoiceCompanionErrorCode =
  | "invalid_input"
  | "not_found"
  | "conflict"
  | "path_traversal_rejected"
  | "privacy_non_loopback_endpoint"
  | "reference_audio_invalid_wav"
  | "reference_audio_duration_out_of_range"
  | "reference_audio_too_quiet"
  | "reference_audio_clipped"
  | "reference_audio_low_snr"
  | "local_asr_failed"
  | "local_tts_failed"
  | "local_llm_failed"
  | "invalid_playback_transition";

export interface VoiceCompanionErrorOptions {
  readonly code: VoiceCompanionErrorCode;
  readonly message: string;
  readonly statusCode?: number;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

const defaultStatusByCode: Readonly<Record<VoiceCompanionErrorCode, number>> = {
  invalid_input: 400,
  not_found: 404,
  conflict: 409,
  path_traversal_rejected: 400,
  privacy_non_loopback_endpoint: 403,
  reference_audio_invalid_wav: 400,
  reference_audio_duration_out_of_range: 400,
  reference_audio_too_quiet: 400,
  reference_audio_clipped: 400,
  reference_audio_low_snr: 400,
  local_asr_failed: 503,
  local_tts_failed: 502,
  local_llm_failed: 502,
  invalid_playback_transition: 409,
};

/**
 * Structured domain error raised by local voice companion modules.
 * Codes are lower snake_case so HTTP facades can emit Linger's standard error envelope.
 */
export class VoiceCompanionError extends Error {
  readonly code: VoiceCompanionErrorCode;
  readonly statusCode: number;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(options: VoiceCompanionErrorOptions) {
    super(
      options.message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "VoiceCompanionError";
    this.code = options.code;
    this.statusCode = options.statusCode ?? defaultStatusByCode[options.code];
    this.details = options.details;
  }
}

export interface LoopbackValidationOptions {
  readonly label?: string;
  readonly allowedProtocols?: readonly string[];
}

const DEFAULT_HTTP_PROTOCOLS: readonly string[] = ["http:", "https:"];

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function isIpv4Loopback(host: string): boolean {
  if (isIP(host) !== 4) return false;
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  return Number(parts[0]) === 127;
}

function isIpv6Loopback(host: string): boolean {
  const unbracketed = stripIpv6Brackets(host).toLowerCase();
  if (isIP(unbracketed) !== 6) return false;
  // Standard loopback ::1 or its fully expanded 0:...:1 form.
  if (unbracketed === "::1") return true;
  const normalizedGroups = expandIpv6(unbracketed);
  if (!normalizedGroups) return false;
  for (let i = 0; i < 7; i += 1) {
    if (normalizedGroups[i] !== 0) return false;
  }
  return normalizedGroups[7] === 1;
}

function expandIpv6(address: string): number[] | null {
  if (address.includes(".")) {
    // Reject IPv4-mapped IPv6 variants like ::ffff:192.168.1.1; callers
    // should address loopback directly as 127.0.0.1 or ::1.
    return null;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const full = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => "0"),
    ...right,
  ];
  if (full.length !== 8) return null;
  const parsed: number[] = [];
  for (const group of full) {
    if (!/^[0-9a-f]{1,4}$/u.test(group)) return null;
    parsed.push(Number.parseInt(group, 16));
  }
  return parsed;
}

/**
 * Returns true strictly when `hostname` addresses the local loopback interface
 * (`localhost`, `127.0.0.0/8`, or `::1`). Wildcard binds (`0.0.0.0`), RFC1918
 * LAN addresses, link-local hosts, and public domains all return false.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const lowered = hostname.trim().toLowerCase();
  if (!lowered) return false;
  if (lowered === "localhost") return true;
  return isIpv4Loopback(lowered) || isIpv6Loopback(lowered);
}

/**
 * Validates that an endpoint URL targets a loopback address over an allowed
 * protocol, rejecting any remote or LAN destination before network I/O occurs.
 */
export function assertLoopbackEndpoint(
  endpointUrl: string,
  options: LoopbackValidationOptions = {},
): URL {
  const label = options.label ?? "local endpoint";
  const allowedProtocols = options.allowedProtocols ?? DEFAULT_HTTP_PROTOCOLS;
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch (cause) {
    throw new VoiceCompanionError({
      code: "privacy_non_loopback_endpoint",
      message: `${label} must be a valid loopback URL.`,
      details: { label },
      cause,
    });
  }

  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new VoiceCompanionError({
      code: "privacy_non_loopback_endpoint",
      message: `${label} protocol "${parsed.protocol}" is not permitted for local companion traffic.`,
      details: { label, protocol: parsed.protocol },
    });
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new VoiceCompanionError({
      code: "privacy_non_loopback_endpoint",
      message: `${label} must not embed credentials in the URL.`,
      details: { label },
    });
  }

  if (!isLoopbackHostname(parsed.hostname)) {
    throw new VoiceCompanionError({
      code: "privacy_non_loopback_endpoint",
      message: `${label} must target a loopback address (localhost, 127.0.0.1, or ::1); remote host "${parsed.hostname}" is blocked.`,
      details: { label, hostname: parsed.hostname },
    });
  }

  return parsed;
}

/** Reports whether `endpointUrl` passes loopback-only endpoint validation. */
export function isLoopbackEndpoint(
  endpointUrl: string,
  options?: LoopbackValidationOptions,
): boolean {
  try {
    assertLoopbackEndpoint(endpointUrl, options);
    return true;
  } catch {
    return false;
  }
}

/** Creates the default silent/structured logger used when callers omit one. */
export function createVoiceCompanionLogger(
  service = "voice-companion",
): JsonLogger {
  return createJsonLogger({ service });
}

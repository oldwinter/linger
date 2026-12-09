import { randomBytes, timingSafeEqual } from "node:crypto";

import type { TailscaleMeshInviteState } from "../../shared/tailscale-mesh.js";
import { hasControlChars, parseServerUrl } from "../navigation.js";

export const MESH_INVITE_PREFIX = "linger-mesh-v1.";
export const DEFAULT_INVITE_TTL_MS = 5 * 60_000;
const INVITE_CODE_BYTES = 32;
const MAX_INVITE_TOKEN_LENGTH = 2048;

export interface ParsedMeshInvite {
  readonly hubUrl: string;
  readonly code: string;
  readonly hostName?: string;
  readonly expiresAt?: number;
}

export type ParsedMeshTarget =
  | { readonly kind: "invite"; readonly invite: ParsedMeshInvite }
  | { readonly kind: "url"; readonly hubUrl: string };

export function encodeMeshInvite(payload: {
  readonly hubUrl: string;
  readonly code: string;
  readonly hostName?: string;
  readonly expiresAt: number;
}): string {
  const body = JSON.stringify({
    v: 1,
    url: payload.hubUrl,
    code: payload.code,
    ...(payload.hostName ? { host_name: payload.hostName } : {}),
    expires_at: payload.expiresAt,
  });
  return `${MESH_INVITE_PREFIX}${Buffer.from(body, "utf8").toString("base64url")}`;
}

export function parseMeshInvite(raw: string): ParsedMeshInvite | undefined {
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith(MESH_INVITE_PREFIX) ||
    trimmed.length > MAX_INVITE_TOKEN_LENGTH ||
    hasControlChars(trimmed)
  ) {
    return undefined;
  }
  const encoded = trimmed.slice(MESH_INVITE_PREFIX.length);
  if (!encoded || !/^[A-Za-z0-9_-]+$/u.test(encoded)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) return undefined;
  if (typeof record.url !== "string" || typeof record.code !== "string") {
    return undefined;
  }
  const hubUrl = parseServerUrl(record.url);
  if (!hubUrl) return undefined;
  const code = record.code.trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(code)) return undefined;
  const hostName =
    typeof record.host_name === "string" &&
    record.host_name.trim() &&
    !hasControlChars(record.host_name)
      ? record.host_name.trim().slice(0, 120)
      : undefined;
  const expiresAt =
    typeof record.expires_at === "number" && Number.isFinite(record.expires_at)
      ? Math.trunc(record.expires_at)
      : undefined;
  return {
    hubUrl,
    code,
    ...(hostName ? { hostName } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/**
 * Accepts either a `linger-mesh-v1.<base64url>` invite token or a direct
 * Tailscale/HTTPS hub URL (optionally missing the `http://` scheme for raw
 * Tailscale IP/host:port inputs such as `100.64.0.10:48220`).
 */
export function parseMeshJoinTarget(raw: string): ParsedMeshTarget | undefined {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) return undefined;
  if (trimmed.startsWith(MESH_INVITE_PREFIX)) {
    const invite = parseMeshInvite(trimmed);
    return invite ? { kind: "invite", invite } : undefined;
  }
  const direct = parseServerUrl(trimmed);
  if (direct) return { kind: "url", hubUrl: direct };
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed)) {
    const withHttp = parseServerUrl(`http://${trimmed}`);
    if (withHttp) return { kind: "url", hubUrl: withHttp };
  }
  return undefined;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

interface ActiveInviteRecord {
  readonly code: string;
  readonly inviteToken: string;
  readonly hubUrl: string;
  readonly expiresAt: number;
}

export class MeshInviteManager {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #onChanged?: () => void;
  #active: ActiveInviteRecord | undefined;

  constructor(
    options: {
      readonly ttlMs?: number;
      readonly now?: () => number;
      readonly onChanged?: () => void;
    } = {},
  ) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_INVITE_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#onChanged = options.onChanged;
  }

  create(input: {
    readonly hubUrl: string;
    readonly hostName?: string;
  }): TailscaleMeshInviteState {
    const code = randomBytes(INVITE_CODE_BYTES).toString("base64url");
    const expiresAt = this.#now() + this.#ttlMs;
    const inviteToken = encodeMeshInvite({
      hubUrl: input.hubUrl,
      code,
      ...(input.hostName ? { hostName: input.hostName } : {}),
      expiresAt,
    });
    this.#active = {
      code,
      inviteToken,
      hubUrl: input.hubUrl,
      expiresAt,
    };
    this.#onChanged?.();
    return {
      inviteToken,
      hubUrl: input.hubUrl,
      expiresAt,
    };
  }

  current(): TailscaleMeshInviteState | undefined {
    const active = this.#active;
    if (!active) return undefined;
    if (this.#now() >= active.expiresAt) {
      this.#active = undefined;
      this.#onChanged?.();
      return undefined;
    }
    return {
      inviteToken: active.inviteToken,
      hubUrl: active.hubUrl,
      expiresAt: active.expiresAt,
    };
  }

  revoke(): void {
    if (!this.#active) return;
    this.#active = undefined;
    this.#onChanged?.();
  }

  /**
   * Validates and consumes the active single-use invite code in constant time.
   * Returns true only once per generated invite while unexpired.
   */
  consume(candidateCode: string): boolean {
    const active = this.#active;
    if (!active) return false;
    if (this.#now() >= active.expiresAt) {
      this.#active = undefined;
      this.#onChanged?.();
      return false;
    }
    if (!candidateCode || !constantTimeEquals(candidateCode, active.code)) {
      return false;
    }
    this.#active = undefined;
    this.#onChanged?.();
    return true;
  }
}

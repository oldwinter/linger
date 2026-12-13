import { randomUUID } from "node:crypto";
import { isIP } from "node:net";

import {
  AirgapBlockedError,
  isAirgapPermittedUrl,
} from "@linger/service-kit/airgap";
import {
  isDesktopAirgapEnabled,
  onDesktopAirgapBlocked,
  recordDesktopAirgapBlocked,
  resetDesktopAirgapBlockedCount,
} from "./airgap-guard.js";

interface DesktopEvent {
  id: string;
  at: number;
  target: string;
  boundary: string;
  source: string;
  kind: string;
  state: string;
  reason?: string;
  sent: number;
  received: number;
  estimated: boolean;
  reason?: string;
}
const events: DesktopEvent[] = [];
onDesktopAirgapBlocked((blockedEvent) => {
  prune();
  if (events.length >= 2000) events.shift();
  events.push({ ...blockedEvent });
});
const peers = new WeakMap<Response, string>();
// Only the direct Node transport can establish the peer. Never infer a
// successful remote connection from a hostname or a CONNECT tunnel.
export function withUpdatePeer(response: Response, peer: string | undefined) {
  if (peer && isIP(peer)) peers.set(response, peer);
  return response;
}
export function classifyUrlBoundary(rawUrl: string): string {
  try {
    const host = new URL(rawUrl).hostname
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.$/, "");
    if (!host) return "unknown";
    if (host === "localhost" || host === "::1" || host.startsWith("127.")) {
      return "local";
    }
    if (
      /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|169\.254\.|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(
        host,
      )
    ) {
      return "lan";
    }
    return "internet";
  } catch {
    return "unknown";
  }
}

export interface OptionalPackActivityInput {
  readonly id: string;
  readonly target: string;
  readonly boundary?: string;
  readonly state: string;
  readonly sent?: number;
  readonly received?: number;
  readonly estimated?: boolean;
}

/**
 * Records an on-demand optional capability pack transfer into the Desktop
 * Network Activity feed so users see every pack download in real time.
 */
export function recordOptionalPackActivity(
  input: OptionalPackActivityInput,
): void {
  const now = Date.now();
  const last = events.at(-1);
  const received = input.received ?? 0;
  if (
    last?.id === input.id &&
    input.state === "receiving" &&
    last.state === "receiving" &&
    now - last.at < 200
  ) {
    last.received += received;
    return;
  }
  prune();
  if (events.length >= 2000) events.shift();
  events.push({
    id: input.id,
    at: now,
    target: input.target || "…",
    boundary: input.boundary ?? "internet",
    kind: "pack",
    source: "download",
    state: input.state,
    sent: input.sent ?? 0,
    received,
    estimated: input.estimated ?? false,
  });
}

export type CompanionActivityKind =
  | "metadata"
  | "sync"
  | "entitlement"
  | "vault";

export type CompanionActivityState =
  | "active"
  | "sent"
  | "receiving"
  | "complete"
  | "redirect"
  | "failed"
  | "cancelled"
  | "blocked";

export type CompanionActivityBlockReason =
  | "air_gapped"
  | "disabled"
  | "unconfigured"
  | "policy";

export interface CompanionActivityInput {
  readonly id?: string;
  /** Companion endpoint URL or hostname; path, query, and userinfo are stripped. */
  readonly target: string;
  readonly boundary?: string;
  readonly kind?: CompanionActivityKind;
  readonly state: CompanionActivityState;
  readonly reason?: CompanionActivityBlockReason;
  readonly sent?: number;
  readonly received?: number;
  readonly estimated?: boolean;
}

export class CompanionNetworkBlockedError extends Error {
  readonly code = "COMPANION_NETWORK_BLOCKED" as const;

  constructor(readonly reason: CompanionActivityBlockReason) {
    super(`Companion outbound request blocked (${reason})`);
    this.name = "CompanionNetworkBlockedError";
  }
}

function sanitizeCompanionTarget(rawTarget: string): string {
  const trimmed = rawTarget.trim();
  if (!trimmed) return "…";
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.$/, "");
    return host || "…";
  } catch {
    if (
      /[\s/?#@]/.test(trimmed) ||
      [...trimmed].some((ch) => {
        const code = ch.charCodeAt(0);
        return code < 0x20 || code === 0x7f;
      })
    ) {
      return "…";
    }
    return trimmed.toLowerCase().slice(0, 255) || "…";
  }
}

function pushEvent(event: DesktopEvent): void {
  const last = events.at(-1);
  if (
    last?.id === event.id &&
    event.state === "receiving" &&
    last.state === "receiving" &&
    event.at - last.at < 200
  ) {
    last.received += event.received;
    return;
  }
  prune();
  if (events.length >= 2000) events.shift();
  events.push(event);
}

/**
 * Records a Desktop-side LingerX Companion metadata check, outbound request,
 * or blocked attempt into the transparent Network Activity feed without ever
 * retaining paths, query parameters, or credentials.
 */
export function recordCompanionActivity(input: CompanionActivityInput): void {
  const target = sanitizeCompanionTarget(input.target);
  const boundary =
    input.boundary ??
    (input.target.includes("://")
      ? classifyUrlBoundary(input.target)
      : "unknown");
  const blocked = input.state === "blocked";
  pushEvent({
    id: input.id ?? randomUUID(),
    at: Date.now(),
    target,
    boundary,
    kind: input.kind ?? "metadata",
    source: "companion",
    state: input.state,
    ...(input.reason ? { reason: input.reason } : {}),
    sent: blocked ? 0 : (input.sent ?? 0),
    received: blocked ? 0 : (input.received ?? 0),
    estimated: blocked ? false : (input.estimated ?? false),
  });
}

export interface ObserveCompanionFetchOptions {
  readonly kind?: CompanionActivityKind;
  /** Returns a structured block reason to refuse the outbound call before connecting. */
  readonly isBlocked?: () => CompanionActivityBlockReason | undefined;
}

/**
 * Wraps a Desktop fetch transport for Companion Cloud metadata/sync calls so
 * every outbound request and every air-gap/policy block is recorded with safe
 * metadata only.
 */
export function observeCompanionFetch(
  request: typeof fetch,
  options: ObserveCompanionFetchOptions = {},
): typeof fetch {
  const kind: CompanionActivityKind = options.kind ?? "metadata";
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const id = randomUUID();
    const epoch = generation;
    const target = sanitizeCompanionTarget(url.toString());

    const blockReason = options.isBlocked?.();
    if (blockReason) {
      if (epoch === generation) {
        recordCompanionActivity({
          id,
          target,
          boundary: classifyUrlBoundary(url.toString()),
          kind,
          state: "blocked",
          reason: blockReason,
        });
      }
      throw new CompanionNetworkBlockedError(blockReason);
    }

    let boundary = "unknown";
    const record = (state: CompanionActivityState, sent = 0, received = 0) => {
      if (epoch !== generation) return;
      recordCompanionActivity({
        id,
        target,
        boundary,
        kind,
        state,
        sent,
        received,
        estimated: sent > 0,
      });
    };

    record("active");
    try {
      const response = await request(input, init);
      boundary = peerBoundary(response, url);
      const opening = events.find((e) => e.id === id && e.state === "active");
      if (opening) opening.boundary = boundary;
      record("sent", Buffer.byteLength(url.pathname + url.search));
      const result: CompanionActivityState =
        response.redirected || (response.status >= 300 && response.status < 400)
          ? "redirect"
          : response.ok
            ? "complete"
            : "failed";
      if (!response.body) {
        record(result);
        return response;
      }
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const part = await reader.read();
              if (part.done) {
                record(result);
                controller.close();
              } else {
                record("receiving", 0, part.value.byteLength);
                controller.enqueue(part.value);
              }
            } catch (error) {
              record(init?.signal?.aborted ? "cancelled" : "failed");
              controller.error(error);
            }
          },
          cancel(reason) {
            record(result === "redirect" ? result : "cancelled");
            return reader.cancel(reason);
          },
        },
        { highWaterMark: 0 },
      );
      const observed = new Response(body, response);
      for (const key of ["url", "redirected", "type"] as const)
        Object.defineProperty(observed, key, { value: response[key] });
      return observed;
    } catch (error) {
      record(init?.signal?.aborted ? "cancelled" : "failed");
      throw error;
    }
  };
}
function peerBoundary(response: Response, url: URL) {
  const peer = peers.get(response)?.replace(/^::ffff:/, "");
  if (!peer) return "unknown";
  if (peer === "::1" || peer.startsWith("127."))
    return ["localhost", "[::1]", peer].includes(url.hostname)
      ? "local"
      : "proxy";
  if (
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|169\.254\.|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(
      peer,
    )
  )
    return "lan";
  return "internet";
}
let generation = 0;

function prune() {
  const cutoff = Date.now() - 900_000;
  while (events.length && events[0]!.at < cutoff) events.shift();
}
export function desktopActivity(clear: boolean) {
  if (clear) {
    generation++;
    events.length = 0;
    resetDesktopAirgapBlockedCount();
  }
  prune();
  return events.map((event) => ({ ...event }));
}

// Update transports may use PAC, a system proxy or native redirects. The URL
// is evidence of the intended destination only, never proof of the next hop.
export function observeDesktop(
  request: typeof fetch,
  source: "update" | "download" | "sync" | "companion" = "update",
): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (isDesktopAirgapEnabled() && !isAirgapPermittedUrl(url.toString())) {
      recordDesktopAirgapBlocked(
        source,
        source === "sync" ? "unknown" : "metadata",
        url.toString(),
      );
      throw new AirgapBlockedError();
    }
    const { hostname } = url;
    const id = randomUUID();
    let boundary = "unknown";
    const epoch = generation;
    const target =
      isIP(hostname) ||
      [
        "localhost",
        "github.com",
        "api.github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
      ].includes(hostname)
        ? hostname
        : "…";
    function record(state: string, sent = 0, received = 0) {
      if (epoch !== generation) return;
      const now = Date.now();
      const last = events.at(-1);
      if (
        last?.id === id &&
        state === "receiving" &&
        last.state === state &&
        now - last.at < 200
      ) {
        last.received += received;
        return;
      }
      prune();
      if (events.length >= 2000) events.shift();
      events.push({
        id,
        at: now,
        target,
        boundary,
        kind: source === "sync" ? "unknown" : "metadata",
        source,
        state,
        sent,
        received,
        estimated: sent > 0,
      });
    }
    record("active");
    try {
      const response = await request(input, init);
      boundary = peerBoundary(response, url);
      const opening = events.find((e) => e.id === id && e.state === "active");
      if (opening) opening.boundary = boundary;
      if (source !== "sync")
        record("sent", Buffer.byteLength(url.pathname + url.search));
      const result =
        response.redirected || (response.status >= 300 && response.status < 400)
          ? "redirect"
          : response.ok
            ? "complete"
            : "failed";
      if (!response.body) {
        record(result);
        return response;
      }
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const part = await reader.read();
              if (part.done) {
                record(result);
                controller.close();
              } else {
                record("receiving", 0, part.value.byteLength);
                controller.enqueue(part.value);
              }
            } catch (error) {
              record(init?.signal?.aborted ? "cancelled" : "failed");
              controller.error(error);
            }
          },
          cancel(reason) {
            record(result === "redirect" ? result : "cancelled");
            return reader.cancel(reason);
          },
        },
        { highWaterMark: 0 },
      );
      const observed = new Response(body, response);
      for (const key of ["url", "redirected", "type"] as const)
        Object.defineProperty(observed, key, { value: response[key] });
      return observed;
    } catch (error) {
      record(init?.signal?.aborted ? "cancelled" : "failed");
      throw error;
    }
  };
}

// Snapshot requests only use the existing authenticated Desktop channel.
// Old Daemons ignore the request and are reported as unavailable.
export class NetworkActivityBridge {
  readonly #pending = new Map<string, (events: unknown[] | null) => void>();
  readonly #send: (message: object) => boolean;
  constructor(send: (message: object) => boolean) {
    this.#send = send;
  }
  receive(status: { type?: unknown; id?: unknown; events?: unknown }): boolean {
    if (status.type !== "network.snapshot" || typeof status.id !== "string")
      return false;
    this.#pending.get(status.id)?.(
      Array.isArray(status.events) ? status.events : null,
    );
    return true;
  }
  async read(clear: unknown, owns: () => Promise<boolean>) {
    if (typeof clear !== "boolean" || !(await owns())) return null;
    return {
      updates: desktopActivity(clear),
      daemon: await this.snapshot(clear),
    };
  }
  snapshot(clear: boolean): Promise<unknown[] | null> {
    if (this.#pending.size >= 4) return Promise.resolve(null);
    const id = randomUUID();
    return new Promise((resolve) => {
      const finish = (events: unknown[] | null) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        resolve(events);
      };
      const timer = setTimeout(() => finish(null), 750);
      this.#pending.set(id, finish);
      if (
        !this.#send({ type: clear ? "network.clear" : "network.snapshot", id })
      )
        finish(null);
    });
  }
}

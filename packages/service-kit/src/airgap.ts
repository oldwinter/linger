/**
 * Shared isomorphic Air-Gapped Mode contracts, URL classification, and bounded
 * blocked-event ring buffer kept in exact parity with `packages/secguard-go/airgap`.
 */

import { isStrictLoopbackUrl } from "./netaddr.js";

export const AIRGAP_STATE_FILENAME = "airgap-state.json";
export const AIRGAP_ENV_VAR = "LINGER_AIRGAP_MODE";
export const AIRGAP_REASON_BLOCKED = "blocked_by_airgap";
export const AIRGAP_ERROR_CODE = "AIRGAP_BLOCKED";
export const AIRGAP_CLOUD_MODEL_ERROR_CODE = "AIRGAP_CLOUD_MODEL_BLOCKED";

export type AirgapEnforcementStatus = "active" | "inactive" | "unreachable";

export interface AirgapStateFile {
  readonly version: 1;
  readonly enabled: boolean;
  readonly updatedAt?: string;
  readonly source?: string;
}

export interface AirgapBlockEvent {
  readonly id: string;
  readonly at: number;
  readonly source: string;
  readonly kind: string;
  readonly target: string;
  readonly boundary: "blocked";
  readonly sent: 0;
  readonly received: 0;
  readonly estimated: false;
  readonly state: "blocked";
  readonly reason: typeof AIRGAP_REASON_BLOCKED;
}

export class AirgapBlockedError extends Error {
  readonly code: string;
  readonly suggestedAction?: string;

  constructor(
    message = "Outbound request blocked by Air-Gapped Mode (local loopback only).",
    code: string = AIRGAP_ERROR_CODE,
    suggestedAction?: string,
  ) {
    super(message);
    this.name = "AirgapBlockedError";
    this.code = code;
    if (suggestedAction !== undefined) {
      this.suggestedAction = suggestedAction;
    }
  }
}

const KNOWN_DISPLAY_HOSTS = new Set([
  "localhost",
  "api.tavily.com",
  "api.search.brave.com",
  "api.firecrawl.dev",
  "api.you.com",
  "ydc-index.io",
  "html.duckduckgo.com",
  "api.exa.ai",
  "api.openai.com",
  "api.anthropic.com",
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "huggingface.co",
  "ilinkai.weixin.qq.com",
  "novac2c.cdn.weixin.qq.com",
  "api.telegram.org",
  "discord.com",
  "gateway.discord.gg",
  "cdn.discordapp.com",
  "media.discordapp.net",
  "slack.com",
  "files.slack.com",
  "wss-primary.slack.com",
  "wss-backup.slack.com",
  "api.soniox.com",
  "stt-rt.soniox.com",
  "backend.composio.dev",
  "api.dingtalk.com",
  "oapi.dingtalk.com",
  "wss-open-connection.dingtalk.com",
]);

const DISCORD_GATEWAY_RESUME_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.gateway)?\.discord\.gg$/u;
const SLACK_SOCKET_HOSTS = new Set([
  "wss-primary.slack.com",
  "wss-backup.slack.com",
]);

const IPV4_LITERAL_RE =
  /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/u;

export function sanitizeAirgapTarget(rawUrlOrHost: string): string {
  const trimmed = rawUrlOrHost.trim();
  if (!trimmed) return "…";
  let host: string;
  try {
    host = new URL(trimmed).hostname;
  } catch {
    host = trimmed;
  }
  const clean = host.replace(/^\[|\]$/gu, "").toLowerCase();
  if (
    KNOWN_DISPLAY_HOSTS.has(clean) ||
    DISCORD_GATEWAY_RESUME_HOST_RE.test(clean) ||
    SLACK_SOCKET_HOSTS.has(clean)
  ) {
    return clean;
  }
  if (IPV4_LITERAL_RE.test(clean) || clean === "::1") return clean;
  return "…";
}

export function isAirgapEnvEnabled(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env[AIRGAP_ENV_VAR]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function parseAirgapStateFile(raw: string): AirgapStateFile | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const enabled = Reflect.get(parsed, "enabled");
    if (typeof enabled !== "boolean") return undefined;
    const updatedAt = Reflect.get(parsed, "updatedAt");
    const source = Reflect.get(parsed, "source");
    return {
      version: 1,
      enabled,
      ...(typeof updatedAt === "string" && updatedAt.trim()
        ? { updatedAt: updatedAt.trim() }
        : {}),
      ...(typeof source === "string" && source.trim()
        ? { source: source.trim() }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export interface AirgapUrlPolicyOptions {
  /** Allow Electron internal app://, data:, blob:, devtools:, about:blank schemes. */
  readonly allowRendererLocalSchemes?: boolean;
  /** Allow file:// URLs (only for explicit local document views). */
  readonly allowFileScheme?: boolean;
}

/**
 * Evaluates whether `rawUrl` may proceed while Air-Gapped Mode is enabled.
 * Rejects non-canonical IPs, subdomains of localhost, LAN/private IPs,
 * cloud metadata, and all public internet hosts before any socket dial.
 */
export function isAirgapPermittedUrl(
  rawUrl: string,
  options: AirgapUrlPolicyOptions = {},
): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (options.allowRendererLocalSchemes) {
    const lower = trimmed.toLowerCase();
    if (
      lower === "about:blank" ||
      lower === "about:srcdoc" ||
      lower.startsWith("app://") ||
      lower.startsWith("data:") ||
      lower.startsWith("blob:") ||
      lower.startsWith("devtools://") ||
      lower.startsWith("chrome-extension://")
    ) {
      return true;
    }
  }
  if (options.allowFileScheme && trimmed.toLowerCase().startsWith("file://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "file:") return false;
      const host = parsed.hostname.toLowerCase();
      // Reject remote UNC hosts (file://server/share) and double-slash UNC paths.
      if (host !== "" && host !== "localhost") return false;
      if (parsed.pathname.startsWith("//")) return false;
      return true;
    } catch {
      return false;
    }
  }
  return isStrictLoopbackUrl(trimmed);
}

const MAX_BLOCK_EVENTS = 2000;
const BLOCK_RETENTION_MS = 15 * 60_000;

export class AirgapBlockLedger {
  readonly #events: AirgapBlockEvent[] = [];
  #count = 0;
  #seq = 0;

  get count(): number {
    return this.#count;
  }

  record(
    source: string,
    kind: string,
    rawUrlOrHost: string,
    now = Date.now(),
  ): AirgapBlockEvent {
    this.#prune(now);
    this.#count += 1;
    this.#seq += 1;
    const event: AirgapBlockEvent = {
      id: `airgap-${now.toString(36)}-${this.#seq.toString(36)}`,
      at: now,
      source: source || "sync",
      kind: kind || "unknown",
      target: sanitizeAirgapTarget(rawUrlOrHost),
      boundary: "blocked",
      sent: 0,
      received: 0,
      estimated: false,
      state: "blocked",
      reason: AIRGAP_REASON_BLOCKED,
    };
    if (this.#events.length >= MAX_BLOCK_EVENTS) {
      this.#events.shift();
    }
    this.#events.push(event);
    return event;
  }

  snapshot(now = Date.now()): readonly AirgapBlockEvent[] {
    this.#prune(now);
    return this.#events.slice();
  }

  clear(): void {
    this.#events.length = 0;
    this.#count = 0;
  }

  #prune(now: number): void {
    const cutoff = now - BLOCK_RETENTION_MS;
    while (this.#events.length > 0 && this.#events[0]!.at < cutoff) {
      this.#events.shift();
    }
  }
}

/**
 * Wraps a Fetch implementation so non-loopback requests fail closed with
 * `AirgapBlockedError` (0 bytes sent) whenever `isEnabled()` returns true.
 */
export function createAirgapFetch(
  baseFetch: typeof fetch,
  options: {
    readonly isEnabled: () => boolean;
    readonly source: string;
    readonly kind?: string;
    readonly onBlocked?: (url: string, event: AirgapBlockEvent) => void;
    readonly ledger?: AirgapBlockLedger;
  },
): typeof fetch {
  const ledger = options.ledger ?? new AirgapBlockLedger();
  return async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (options.isEnabled() && !isAirgapPermittedUrl(rawUrl)) {
      const event = ledger.record(
        options.source,
        options.kind ?? "unknown",
        rawUrl,
      );
      options.onBlocked?.(rawUrl, event);
      throw new AirgapBlockedError();
    }
    return baseFetch(input, init);
  };
}

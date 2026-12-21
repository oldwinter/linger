import { randomUUID } from "node:crypto";

import type {
  DesktopDeepLinkEvent,
  DesktopDeepLinkSettingsSection,
} from "../shared/api.js";

export const DEEP_LINK_SCHEMES = ["lingerx", "linger"] as const;
export type DeepLinkScheme = (typeof DEEP_LINK_SCHEMES)[number];

export const MAX_DEEP_LINK_LENGTH = 4096;
const MAX_ASK_PROMPT_LENGTH = 2000;
const MAX_AGENT_REF_LENGTH = 128;
const MAX_VAULT_REF_LENGTH = 200;
const MAX_FILE_REF_LENGTH = 512;
const MAX_PAIR_URI_LENGTH = 1024;

// Reject ASCII C0/DEL control characters plus Unicode Bidi spoofing/override code points.
const UNSAFE_DEEP_LINK_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
// For decoded ask prompt text (`q=`), allow normal whitespace (\t, \n, \r) so
// multi-line prompts passed via `%0A` work while still rejecting NUL, other C0/DEL
// control chars, and Unicode Bidi spoofing/override code points.
const UNSAFE_PROMPT_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

const SAFE_ID_SEGMENT_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const VAULT_ID_RE = /^lvlt_[A-Za-z0-9_-]{8,64}$/;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const AUTO_SEND_PARAM_NAMES = new Set([
  "autosend",
  "auto_send",
  "auto-send",
  "send",
  "submit",
  "confirm",
  "execute",
  "run",
]);

export const ALLOWED_SETTINGS_SECTIONS: ReadonlySet<DesktopDeepLinkSettingsSection> =
  new Set<DesktopDeepLinkSettingsSection>([
    "general",
    "models",
    "privacy-router",
    "modules",
    "airgap",
    "recovery",
    "knowledge-vaults",
    "appearance",
    "language",
    "about",
    "shortcuts",
    "mobile",
    "voice",
    "computers",
    "workspaces",
    "mcp",
    "tools",
  ]);

const ALLOWED_AIRGAP_ACTIONS = new Set(["status", "on", "off", "toggle"]);

export type ParsedDeepLink =
  | { readonly scheme: DeepLinkScheme; readonly kind: "open" }
  | {
      readonly scheme: DeepLinkScheme;
      readonly kind: "agent";
      readonly agentRef: string;
    }
  | {
      readonly scheme: DeepLinkScheme;
      readonly kind: "ask";
      readonly agentRef?: string;
      readonly prompt?: string;
      readonly vaultRef?: string;
      readonly fileRef?: string;
      readonly prefillOnly: true;
      readonly ignoredAutoSend: boolean;
    }
  | {
      readonly scheme: DeepLinkScheme;
      readonly kind: "vault";
      readonly vaultId: string;
    }
  | {
      readonly scheme: DeepLinkScheme;
      readonly kind: "settings";
      readonly section: DesktopDeepLinkSettingsSection;
    }
  | {
      readonly scheme: DeepLinkScheme;
      readonly kind: "airgap";
      readonly action: "status" | "on" | "off" | "toggle";
      readonly requiresConfirmation: boolean;
    }
  | {
      readonly scheme: DeepLinkScheme;
      readonly kind: "room";
      readonly roomId: string;
      readonly messageId?: string;
    }
  | {
      readonly scheme: DeepLinkScheme;
      readonly kind: "pair";
      readonly rawUri: string;
    };

export type DeepLinkParseResult =
  | { readonly ok: true; readonly parsed: ParsedDeepLink }
  | { readonly ok: false; readonly reason: string };

function hasUnsafeChars(value: string): boolean {
  return UNSAFE_DEEP_LINK_CHARS_RE.test(value);
}

function decodeSingleSegment(raw: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  const trimmed = decoded.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    hasUnsafeChars(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

/**
 * Strictly parses an incoming `linger://` or `lingerx://` URI.
 *
 * Security invariants enforced fail-closed:
 * - Rejects overlong URIs, control chars, Unicode Bidi spoofing chars, userinfo,
 *   ports, fragments, and non-linger schemes.
 * - `ask` ALWAYS returns `prefillOnly: true`; any `autosend`/`send`/`execute`
 *   query parameter is stripped and flagged without ever enabling auto-send.
 * - `airgap` with `action=off` or `action=toggle` ALWAYS sets
 *   `requiresConfirmation: true` so external links can never silently unlock air-gap.
 */
export function parseDeepLinkUri(rawUrl: string): DeepLinkParseResult {
  if (typeof rawUrl !== "string") {
    return { ok: false, reason: "non_string_uri" };
  }
  if (rawUrl.length === 0 || rawUrl.length > MAX_DEEP_LINK_LENGTH) {
    return { ok: false, reason: "invalid_length" };
  }
  if (hasUnsafeChars(rawUrl)) {
    return { ok: false, reason: "unsafe_characters" };
  }
  const trimmed = rawUrl.trim();
  // Inspect the raw authority+path before WHATWG URL dot-segment normalization
  // so traversal attempts like `linger://agent/../admin` or `%2e%2e` fail closed.
  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd > 0) {
    const afterScheme = trimmed.slice(schemeEnd + 3);
    const queryIdx = afterScheme.search(/[?#]/);
    const authorityAndPath =
      queryIdx >= 0 ? afterScheme.slice(0, queryIdx) : afterScheme;
    const slashIdx = authorityAndPath.indexOf("/");
    if (slashIdx >= 0) {
      const rawPath = authorityAndPath.slice(slashIdx);
      const rawParts = rawPath.split("/");
      for (const part of rawParts) {
        let decodedPart: string;
        try {
          decodedPart = decodeURIComponent(part);
        } catch {
          return { ok: false, reason: "malformed_path_encoding" };
        }
        if (
          decodedPart === "." ||
          decodedPart === ".." ||
          decodedPart.includes("/") ||
          decodedPart.includes("\\")
        ) {
          return { ok: false, reason: "path_traversal_segment" };
        }
      }
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "malformed_url" };
  }
  const schemeRaw = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (schemeRaw !== "linger" && schemeRaw !== "lingerx") {
    return { ok: false, reason: "unsupported_scheme" };
  }
  const scheme: DeepLinkScheme = schemeRaw;

  if (parsed.username || parsed.password || parsed.port || parsed.hash) {
    return { ok: false, reason: "disallowed_url_components" };
  }

  const host = parsed.hostname.toLowerCase();
  const rawSegments = parsed.pathname
    .split("/")
    .filter((seg) => seg.length > 0);

  switch (host) {
    case "open":
    case "": {
      if (rawSegments.length > 0) {
        return { ok: false, reason: "unexpected_path_segments" };
      }
      return { ok: true, parsed: { scheme, kind: "open" } };
    }

    case "agent": {
      if (rawSegments.length !== 1) {
        return { ok: false, reason: "invalid_agent_path" };
      }
      const agentRef = decodeSingleSegment(rawSegments[0]!);
      if (!agentRef || agentRef.length > MAX_AGENT_REF_LENGTH) {
        return { ok: false, reason: "invalid_agent_ref" };
      }
      return { ok: true, parsed: { scheme, kind: "agent", agentRef } };
    }

    case "ask": {
      if (rawSegments.length > 0) {
        return { ok: false, reason: "unexpected_ask_path" };
      }
      let ignoredAutoSend = false;
      for (const [k] of parsed.searchParams.entries()) {
        if (AUTO_SEND_PARAM_NAMES.has(k.toLowerCase())) {
          ignoredAutoSend = true;
        }
      }
      const rawAgent = parsed.searchParams.get("agent")?.trim() ?? "";
      const rawPrompt = parsed.searchParams.get("q") ?? "";
      const rawVault = parsed.searchParams.get("vault")?.trim() ?? "";
      const rawFile = parsed.searchParams.get("file")?.trim() ?? "";

      if (
        hasUnsafeChars(rawAgent) ||
        UNSAFE_PROMPT_CHARS_RE.test(rawPrompt) ||
        hasUnsafeChars(rawVault) ||
        hasUnsafeChars(rawFile)
      ) {
        return { ok: false, reason: "unsafe_query_characters" };
      }
      if (
        rawAgent.length > MAX_AGENT_REF_LENGTH ||
        rawPrompt.length > MAX_ASK_PROMPT_LENGTH ||
        rawVault.length > MAX_VAULT_REF_LENGTH ||
        rawFile.length > MAX_FILE_REF_LENGTH
      ) {
        return { ok: false, reason: "query_param_too_long" };
      }
      const prompt = rawPrompt.replace(/\r\n?/g, "\n").trim();
      return {
        ok: true,
        parsed: {
          scheme,
          kind: "ask",
          ...(rawAgent ? { agentRef: rawAgent } : {}),
          ...(prompt ? { prompt } : {}),
          ...(rawVault ? { vaultRef: rawVault } : {}),
          ...(rawFile ? { fileRef: rawFile } : {}),
          prefillOnly: true,
          ignoredAutoSend,
        },
      };
    }

    case "vault": {
      if (rawSegments.length !== 1) {
        return { ok: false, reason: "invalid_vault_path" };
      }
      const vaultId = decodeSingleSegment(rawSegments[0]!);
      if (
        !vaultId ||
        (!VAULT_ID_RE.test(vaultId) && !SAFE_ID_SEGMENT_RE.test(vaultId))
      ) {
        return { ok: false, reason: "invalid_vault_id" };
      }
      return { ok: true, parsed: { scheme, kind: "vault", vaultId } };
    }

    case "settings": {
      if (rawSegments.length !== 1) {
        return { ok: false, reason: "invalid_settings_path" };
      }
      const section = decodeSingleSegment(rawSegments[0]!)?.toLowerCase();
      if (
        !section ||
        !ALLOWED_SETTINGS_SECTIONS.has(
          section as DesktopDeepLinkSettingsSection,
        )
      ) {
        return { ok: false, reason: "disallowed_settings_section" };
      }
      return {
        ok: true,
        parsed: {
          scheme,
          kind: "settings",
          section: section as DesktopDeepLinkSettingsSection,
        },
      };
    }

    case "airgap": {
      if (rawSegments.length > 0) {
        return { ok: false, reason: "unexpected_airgap_path" };
      }
      const actionRaw = (
        parsed.searchParams.get("action") ?? "status"
      ).toLowerCase();
      if (!ALLOWED_AIRGAP_ACTIONS.has(actionRaw)) {
        return { ok: false, reason: "invalid_airgap_action" };
      }
      const action = actionRaw as "status" | "on" | "off" | "toggle";
      return {
        ok: true,
        parsed: {
          scheme,
          kind: "airgap",
          action,
          // Never allow an external link to silently disable Air-Gap mode.
          requiresConfirmation: action === "off" || action === "toggle",
        },
      };
    }

    case "room": {
      if (rawSegments.length !== 1) {
        return { ok: false, reason: "invalid_room_path" };
      }
      const roomId = decodeSingleSegment(rawSegments[0]!);
      if (!roomId || !ROOM_ID_RE.test(roomId)) {
        return { ok: false, reason: "invalid_room_id" };
      }
      const messageRaw = parsed.searchParams.get("message")?.trim() ?? "";
      for (const key of parsed.searchParams.keys()) {
        if (key !== "message") {
          return { ok: false, reason: "unexpected_room_query_param" };
        }
      }
      if (messageRaw && !ROOM_ID_RE.test(messageRaw)) {
        return { ok: false, reason: "invalid_message_id" };
      }
      return {
        ok: true,
        parsed: {
          scheme,
          kind: "room",
          roomId,
          ...(messageRaw ? { messageId: messageRaw } : {}),
        },
      };
    }

    case "pair": {
      if (rawSegments.length > 0 || trimmed.length > MAX_PAIR_URI_LENGTH) {
        return { ok: false, reason: "invalid_pair_uri" };
      }
      return { ok: true, parsed: { scheme, kind: "pair", rawUri: trimmed } };
    }

    default:
      return { ok: false, reason: "unknown_route" };
  }
}

/**
 * Extracts the first `linger://` or `lingerx://` argument from process argv
 * (used on Windows / Linux cold start and `second-instance` launches).
 */
export function extractDeepLinkFromArgv(
  argv: readonly string[],
): string | undefined {
  for (const arg of argv) {
    if (typeof arg !== "string") continue;
    const lower = arg.trim().toLowerCase();
    if (lower.startsWith("linger://") || lower.startsWith("lingerx://")) {
      return arg.trim();
    }
  }
  return undefined;
}

export interface VaultFileResolution {
  readonly vault_id: string;
  readonly vault_name: string;
  readonly label?: string;
  readonly is_obsidian_vault: boolean;
  readonly rel_path: string;
  readonly real_path: string;
}

export interface DeepLinkRouterOptions {
  readonly resolveVaultFile?: (
    vaultRef: string,
    relativePath: string,
  ) => Promise<VaultFileResolution | null>;
  readonly onFocusWindow?: () => void;
  readonly onDeliver?: (event: DesktopDeepLinkEvent) => boolean;
  readonly onRejected?: (info: {
    readonly reason: string;
    readonly source: string;
  }) => void;
  readonly now?: () => Date;
  readonly deferDrainUntilReady?: boolean;
}

const MAX_PENDING_EVENTS = 16;

/**
 * Buffers incoming `linger://` / `lingerx://` URIs from macOS `open-url`,
 * Windows/Linux `process.argv`, and `second-instance` until the Local Daemon
 * and Web renderer are ready, validates any `file=` parameter against mounted
 * vaults fail-closed, and delivers structured events to the main window.
 */
export class DeepLinkRouter {
  readonly #options: DeepLinkRouterOptions;
  readonly #pending: DesktopDeepLinkEvent[] = [];
  readonly #rawQueue: Array<{
    readonly rawUrl: string;
    readonly source: string;
  }> = [];
  #daemonReady: boolean;
  #drainPromise: Promise<void> | null = null;

  constructor(options: DeepLinkRouterOptions = {}) {
    this.#options = options;
    this.#daemonReady = !options.deferDrainUntilReady;
  }

  markDaemonReady(): void {
    if (this.#daemonReady) return;
    this.#daemonReady = true;
    if (this.#rawQueue.length > 0) {
      void this.#drain();
    }
  }

  enqueueRaw(
    rawUrl: string,
    source: "open-url" | "argv" | "second-instance",
  ): void {
    if (this.#rawQueue.length >= MAX_PENDING_EVENTS) {
      this.#rawQueue.shift();
    }
    this.#rawQueue.push({ rawUrl, source });
    if (this.#daemonReady) {
      void this.#drain();
    }
  }

  async flushNow(): Promise<void> {
    if (!this.#daemonReady) return;
    await this.#drain();
  }

  async consumePending(): Promise<readonly DesktopDeepLinkEvent[]> {
    if (
      this.#daemonReady &&
      (this.#drainPromise || this.#rawQueue.length > 0)
    ) {
      await this.#drain();
    }
    return this.#pending.splice(0, this.#pending.length);
  }

  #drain(): Promise<void> {
    if (this.#drainPromise) return this.#drainPromise;
    this.#drainPromise = (async () => {
      try {
        while (this.#rawQueue.length > 0) {
          const next = this.#rawQueue.shift()!;
          const event = await this.#processOne(next.rawUrl, next.source);
          if (!event) continue;
          this.#options.onFocusWindow?.();
          const delivered = this.#options.onDeliver?.(event) ?? false;
          if (!delivered) {
            if (this.#pending.length >= MAX_PENDING_EVENTS) {
              this.#pending.shift();
            }
            this.#pending.push(event);
          }
        }
      } finally {
        this.#drainPromise = null;
      }
    })();
    return this.#drainPromise;
  }

  async #processOne(
    rawUrl: string,
    source: string,
  ): Promise<DesktopDeepLinkEvent | null> {
    const result = parseDeepLinkUri(rawUrl);
    if (!result.ok) {
      this.#options.onRejected?.({ reason: result.reason, source });
      return null;
    }
    const nowIso = (this.#options.now?.() ?? new Date()).toISOString();
    const id = `dl_${randomUUID()}`;
    const parsed = result.parsed;

    if (parsed.kind !== "ask") {
      return { ...parsed, id, receivedAt: nowIso };
    }

    // Security invariant: `file=` in linger://ask?... is ONLY allowed if it
    // resolves cleanly inside a currently mounted local vault. Otherwise it is
    // stripped fail-closed and surfaced as a warning in the prefill banner.
    let vaultId: string | undefined;
    let vaultName: string | undefined;
    let vaultLabel: string | undefined;
    let relativePath: string | undefined;
    let isObsidianVault: boolean | undefined;
    let blockedFileReason: string | undefined;
    let blockedFileRaw: string | undefined;

    if (parsed.fileRef) {
      if (!parsed.vaultRef) {
        blockedFileReason = "missing_vault_for_file";
        blockedFileRaw = parsed.fileRef;
      } else if (!this.#options.resolveVaultFile) {
        blockedFileReason = "vault_resolver_unavailable";
        blockedFileRaw = parsed.fileRef;
      } else {
        try {
          const resolved = await this.#options.resolveVaultFile(
            parsed.vaultRef,
            parsed.fileRef,
          );
          if (resolved) {
            vaultId = resolved.vault_id;
            vaultName = resolved.vault_name;
            vaultLabel = resolved.label?.trim();
            relativePath = resolved.rel_path;
            isObsidianVault = resolved.is_obsidian_vault;
          } else {
            blockedFileReason = "file_not_in_mounted_vault";
            blockedFileRaw = parsed.fileRef;
          }
        } catch {
          blockedFileReason = "file_validation_rejected";
          blockedFileRaw = parsed.fileRef;
        }
      }
    } else if (parsed.vaultRef) {
      vaultId = VAULT_ID_RE.test(parsed.vaultRef) ? parsed.vaultRef : undefined;
      vaultName = parsed.vaultRef;
    }

    return {
      id,
      scheme: parsed.scheme,
      kind: "ask",
      ...(parsed.agentRef ? { agentRef: parsed.agentRef } : {}),
      ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
      ...(vaultId ? { vaultId } : {}),
      ...(vaultName ? { vaultName } : {}),
      ...(vaultLabel ? { vaultLabel } : {}),
      ...(relativePath ? { relativePath } : {}),
      ...(isObsidianVault !== undefined ? { isObsidianVault } : {}),
      prefillOnly: true,
      ...(parsed.ignoredAutoSend ? { ignoredAutoSend: true } : {}),
      ...(blockedFileReason ? { blockedFileReason } : {}),
      ...(blockedFileRaw ? { blockedFileRaw } : {}),
      receivedAt: nowIso,
    };
  }
}

// Pure navigation and permission policy for the remote SPA window,
// kept free of Electron imports so it is unit tested.

import { isIP } from "node:net";

import { isDesktopBrowserUrlBlocked } from "./airgap-guard.js";
import {
  isColdStartRecoveryActionPath,
  isColdStartRecoveryUrl,
} from "./cold-start-recovery-lingerx.js";

import {
  isIpv6LinkLocal,
  isIpv6Loopback,
  isIpv6Ula,
  isLocalMdnsName,
  isTailscaleDnsName,
  isTailscaleIpv4,
} from "./companion/network.js";

export const OFFLINE_ORIGIN = "app://offline";
// The local title bar page.
export const SHELL_ORIGIN = "app://shell";
// Sandboxed Chat Card / HTML fragment iframes set a frame name with this prefix.
export const HTML_FRAGMENT_FRAME_PREFIX = "linger-html-fragment:";

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export const hasControlChars = (value: string): boolean =>
  CONTROL_CHAR_RE.test(value);

export const sameOrigin = (url: string, serverUrl: string): boolean => {
  if (hasControlChars(url) || hasControlChars(serverUrl)) return false;
  try {
    const a = new URL(url);
    const b = new URL(serverUrl);
    return a.origin !== "null" && a.origin === b.origin;
  } catch {
    return false;
  }
};

/**
 * Validates and normalizes an external http(s) URL for OS/browser opening.
 * Rejects control characters, embedded credentials (userinfo), and any
 * non-http(s) scheme such as file:, javascript:, vbscript:, or data:.
 */
export const sanitizeExternalHttpUrl = (rawUrl: string): string | undefined => {
  if (typeof rawUrl !== "string" || hasControlChars(rawUrl)) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 8192) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
      return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
};

const isAboutPathUrl = (
  rawUrl: string | undefined,
  target: "blank" | "srcdoc",
): boolean => {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === "about:" &&
      parsed.hostname === "" &&
      parsed.pathname.toLowerCase() === target
    );
  } catch {
    return false;
  }
};

/**
 * Reports whether a subframe navigation or redirect URL is safe inside the
 * main window: allows normal web pages and sandboxed blank/srcdoc/blob/data
 * documents, while blocking privileged `app:`, `file:`, `javascript:`,
 * `vbscript:`, and custom OS protocol handlers.
 */
export const isSafeSubframeUrl = (rawUrl: string): boolean => {
  if (typeof rawUrl !== "string" || hasControlChars(rawUrl)) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (isAboutPathUrl(trimmed, "blank") || isAboutPathUrl(trimmed, "srcdoc")) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return !parsed.username && !parsed.password;
    }
    if (parsed.protocol === "data:") return true;
    if (parsed.protocol === "blob:") {
      const inner = trimmed.slice("blob:".length).toLowerCase();
      return inner.startsWith("https://") || inner.startsWith("http://");
    }
    return false;
  } catch {
    return false;
  }
};

export const isAboutSrcdocUrl = (url: string | undefined): boolean =>
  isAboutPathUrl(url, "srcdoc");

export const isSandboxedFragmentFrame = (
  frame?: { readonly url?: string; readonly name?: string } | null,
): boolean => {
  if (!frame) return false;
  if (isAboutSrcdocUrl(frame.url)) return true;
  return (
    typeof frame.name === "string" &&
    frame.name.startsWith(HTML_FRAGMENT_FRAME_PREFIX)
  );
};

export const isAllowedSrcdocNavigationTarget = (rawUrl: string): boolean => {
  if (typeof rawUrl !== "string" || hasControlChars(rawUrl)) return false;
  return isAboutPathUrl(rawUrl, "srcdoc") || isAboutPathUrl(rawUrl, "blank");
};

export interface SubframeNavigationDetails {
  readonly url: string;
  readonly frameUrl?: string;
  readonly frameName?: string;
  readonly initiatorUrl?: string;
  readonly initiatorName?: string;
}

/**
 * Decides whether a subframe navigation or redirect may proceed.
 * Blocks unsafe schemes for all subframes AND strictly prevents any
 * `about:srcdoc` or Chat Card fragment iframe from navigating away from
 * `about:srcdoc` / `about:blank` (stopping `window.location.replace(...)`
 * and `<meta http-equiv="refresh">` CSP escapes).
 */
export const allowSubframeNavigation = (
  details: SubframeNavigationDetails,
): boolean => {
  if (!isSafeSubframeUrl(details.url)) return false;
  if (
    isSandboxedFragmentFrame({
      ...(details.frameUrl !== undefined ? { url: details.frameUrl } : {}),
      ...(details.frameName !== undefined ? { name: details.frameName } : {}),
    }) ||
    isSandboxedFragmentFrame({
      ...(details.initiatorUrl !== undefined
        ? { url: details.initiatorUrl }
        : {}),
      ...(details.initiatorName !== undefined
        ? { name: details.initiatorName }
        : {}),
    })
  ) {
    return isAllowedSrcdocNavigationTarget(details.url);
  }
  return true;
};

export interface ServerSwitch {
  // The same server answers at another origin; its enrollments follow it.
  readonly moved: boolean;
  // The app leaves the server it used for another one, which drops this
  // computer's enrollment.
  readonly changed: boolean;
}

// What pointing the app from `previous` at `serverUrl` means. `movedFrom` is
// the origin the server at `serverUrl` answered at before it moved.
export function serverSwitch(
  previous: string | undefined,
  serverUrl: string,
  movedFrom?: string,
): ServerSwitch {
  const moved = movedFrom !== undefined && movedFrom !== serverUrl;
  return {
    moved,
    changed: serverUrl !== previous && !(moved && previous === movedFrom),
  };
}

export type WindowLoadReason =
  | "boot"
  | "local_ready"
  | "resume_ready"
  | "resume_revived"
  | "server_changed"
  | "port_moved"
  | "retry"
  | "prewarm";

export interface WindowLoadState {
  readonly currentUrl?: string;
  readonly pendingTargetOrigin?: string;
  readonly showingShellPage: "none" | "starting" | "offline" | "start-failed";
  readonly loadFailed: boolean;
}

export interface WindowLoadDecision {
  readonly action: "load" | "noop";
  readonly targetUrl?: string;
  readonly reason: WindowLoadReason;
}

// Decides whether the main window should load `nextOrigin` or treat it as a
// no-op, avoiding duplicate reloads on hot start while recovering from shell
// pages or failed loads.
export function windowLoadDecision(
  state: WindowLoadState,
  currentServerUrl: string | undefined,
  nextOrigin: string,
  options: { movedFrom?: string; reason: WindowLoadReason },
): WindowLoadDecision {
  const targetOrigin = parseServerUrl(nextOrigin);
  const sw = targetOrigin
    ? serverSwitch(currentServerUrl, targetOrigin, options.movedFrom)
    : undefined;
  const { reason } = options;
  if (!targetOrigin) return { action: "noop", reason };

  // Keep the current server when a non-explicit load targets another server,
  // such as a background local resume while the user is on a remote server.
  if (
    currentServerUrl !== undefined &&
    !sameOrigin(currentServerUrl, targetOrigin) &&
    reason !== "server_changed" &&
    reason !== "local_ready" &&
    !(
      sw?.moved &&
      options.movedFrom !== undefined &&
      sameOrigin(currentServerUrl, options.movedFrom)
    )
  ) {
    return { action: "noop", reason };
  }

  if (
    reason !== "retry" &&
    reason !== "resume_revived" &&
    !state.loadFailed &&
    state.showingShellPage === "none" &&
    ((state.currentUrl !== undefined &&
      sameOrigin(state.currentUrl, targetOrigin)) ||
      (state.pendingTargetOrigin !== undefined &&
        sameOrigin(state.pendingTargetOrigin, targetOrigin)))
  ) {
    return { action: "noop", reason };
  }

  return { action: "load", targetUrl: targetOrigin, reason };
}
// The page names the floating voice window it opens with this `window.open`
// target prefix (a suffix keeps a closing window from being reused). Voice
// Mode asks for a frameless capsule under the `-island` prefix (and adds
// `-inset` when it renders the transparent outer shadow buffer); Recording and
// older pages keep the framed window.
export const VOICE_WINDOW_TARGET = "linger-voice-window";
export const VOICE_ISLAND_TARGET = `${VOICE_WINDOW_TARGET}-island`;
export const VOICE_ISLAND_INSET_TARGET = `${VOICE_ISLAND_TARGET}-inset`;

export const isVoiceIslandFrameName = (frameName: string): boolean =>
  frameName.startsWith(VOICE_ISLAND_TARGET);

export const isVoiceIslandInsetFrameName = (frameName: string): boolean =>
  frameName.startsWith(VOICE_ISLAND_INSET_TARGET);

// Whether a `window.open` is the voice window: an empty page the server's own
// page fills in itself. Anything else the page opens is denied.
export const voiceWindowRequest = (
  details: { url: string; frameName: string },
  serverUrl: string | undefined,
  fromUrl: string,
): boolean =>
  details.url === "about:blank" &&
  details.frameName.startsWith(VOICE_WINDOW_TARGET) &&
  serverUrl !== undefined &&
  sameOrigin(fromUrl, serverUrl);

export type NavigationDecision = "allow" | "external" | "deny";

// App pages are reachable only from app pages: the server's pages must not
// open app://offline/connect, which repoints the app to another server.
export const navigationDecision = (
  url: string,
  serverUrl: string | undefined,
  fromUrl?: string,
): NavigationDecision => {
  if (hasControlChars(url)) return "deny";
  if (isOfflineOrigin(url))
    return fromUrl !== undefined && isOfflineOrigin(fromUrl) ? "allow" : "deny";
  try {
    const parsedApp = new URL(url);
    if (
      parsedApp.protocol === "app:" &&
      parsedApp.hostname === "shell" &&
      isColdStartRecoveryActionPath(parsedApp.pathname)
    ) {
      return isColdStartRecoveryUrl(fromUrl) ? "allow" : "deny";
    }
  } catch {
    return "deny";
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "deny";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    return "deny";
  if (parsed.username || parsed.password) return "deny";
  if (serverUrl && sameOrigin(url, serverUrl)) return "allow";
  return "external";
};

const appHost = (url: string): string | undefined => {
  if (hasControlChars(url)) return undefined;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol === "app:" &&
      parsed.hostname !== "" &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === ""
    ) {
      return parsed.hostname.toLowerCase();
    }
    return undefined;
  } catch {
    return undefined;
  }
};

export const isAppOrigin = (url: string): boolean => appHost(url) !== undefined;

export interface AppRequestDetails {
  readonly url: string;
  readonly resourceType?: string;
  readonly initiatorOrigin?: string;
  readonly referrer?: string;
  readonly frameUrl?: string;
}

/**
 * Reports whether a request to an `app://` URL in the default session may
 * proceed. Only browser-initiated top-level loads (main process `loadURL`) and
 * requests initiated from the matching `app://` host are permitted; any
 * request from http(s), opaque (`null`), file, or other origins is rejected.
 */
export const allowAppSchemeRequest = (details: AppRequestDetails): boolean => {
  const targetHost = appHost(details.url);
  if (!targetHost) return false;
  const initiator = details.initiatorOrigin;
  const referrer = details.referrer;

  if (initiator !== undefined && initiator !== "") {
    if (appHost(initiator) !== targetHost) {
      return false;
    }
  }
  if (referrer !== undefined && referrer !== "") {
    if (appHost(referrer) !== targetHost) {
      return false;
    }
  }
  if (details.resourceType === "mainFrame") {
    return true;
  }
  if (details.resourceType === "subFrame") {
    return false;
  }
  if (initiator !== undefined && initiator !== "") {
    return true;
  }
  if (referrer !== undefined && referrer !== "") {
    return true;
  }
  if (details.frameUrl && appHost(details.frameUrl) === targetHost) {
    return true;
  }
  return false;
};

export interface DefaultSessionRequestDetails extends AppRequestDetails {
  readonly frameName?: string;
  readonly serverUrl?: string;
}

/**
 * Network-layer request guard for the default Electron session.
 * Enforces `allowAppSchemeRequest` for all `app://` URLs and cancels
 * outbound navigations or network exfiltration requests originating from
 * `about:srcdoc` or Chat Card fragment frames.
 */
export const allowDefaultSessionRequest = (
  details: DefaultSessionRequestDetails,
): boolean => {
  if (typeof details.url !== "string" || hasControlChars(details.url)) {
    return false;
  }
  const trimmedUrl = details.url.trim();
  if (isDesktopBrowserUrlBlocked(trimmedUrl)) {
    return false;
  }
  if (/^app:/i.test(trimmedUrl)) {
    return allowAppSchemeRequest(details);
  }

  const isNamedFragment =
    typeof details.frameName === "string" &&
    details.frameName.startsWith(HTML_FRAGMENT_FRAME_PREFIX);
  const fromSrcdoc = isAboutSrcdocUrl(details.frameUrl);
  if (!isNamedFragment && !fromSrcdoc) {
    return true;
  }

  if (
    details.resourceType === "subFrame" ||
    details.resourceType === "mainFrame"
  ) {
    return isAllowedSrcdocNavigationTarget(trimmedUrl);
  }

  const lower = trimmedUrl.toLowerCase();
  if (lower.startsWith("data:") || lower.startsWith("blob:")) {
    return true;
  }
  // Named Chat Card fragments never issue network subresource requests.
  if (isNamedFragment) {
    return false;
  }
  // Allow same-origin module scripts loaded by internal srcdoc previews (e.g.
  // office-preview-adapter in Vite dev mode), while blocking external egress.
  if (
    details.resourceType === "script" &&
    details.serverUrl &&
    sameOrigin(trimmedUrl, details.serverUrl)
  ) {
    return true;
  }
  return false;
};

export const isOfflineOrigin = (url: string): boolean => {
  if (hasControlChars(url)) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "app:" &&
      parsed.hostname === "offline" &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
};

export const permissionAllowed = (
  permission: string,
  details: { mediaTypes?: readonly string[]; requestingUrl?: string },
  serverUrl: string | undefined,
): boolean => {
  if (!details.requestingUrl) return false;
  // The start failure and cold-start recovery pages copy sanitized diagnostic text.
  if (
    permission === "clipboard-sanitized-write" &&
    (isOfflineOrigin(details.requestingUrl) ||
      isColdStartRecoveryUrl(details.requestingUrl))
  )
    return true;
  if (!serverUrl || !sameOrigin(details.requestingUrl, serverUrl)) return false;
  // clipboard-sanitized-write backs navigator.clipboard.writeText, which the
  // SPA's copy buttons (such as the phone pairing link) use.
  // fullscreen backs HTML5 video/media Element.requestFullscreen() on the
  // trusted server origin.
  if (
    permission === "notifications" ||
    permission === "clipboard-sanitized-write" ||
    permission === "fullscreen"
  )
    return true;
  if (permission === "media") {
    const types = details.mediaTypes ?? [];
    return types.length > 0 && types.every((t) => t === "audio");
  }
  return false;
};

// Hosts where plain HTTP is tolerated: loopback, private networks, and
// WireGuard-encrypted Tailscale overlay hosts.
export const isLocalNetworkHost = (hostname: string): boolean => {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isLocalMdnsName(host)) return true;
  if (isTailscaleDnsName(host)) return true;
  if (isIP(host) === 4) {
    if (isTailscaleIpv4(host)) return true;
    const [a, b] = host.split(".").map(Number) as [number, number];
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  if (isIP(host) === 6) {
    return isIpv6Loopback(host) || isIpv6Ula(host) || isIpv6LinkLocal(host);
  }
  return false;
};

// Only https servers, or http on loopback and private networks: enrollment sends the session cookie and receives the
// computer credential from this address. It comes from the user on
// app://offline.
export const parseServerUrl = (value: string): string | undefined => {
  if (hasControlChars(value)) return undefined;
  try {
    const url = new URL(value.trim());
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && isLocalNetworkHost(url.hostname))
    )
      return undefined;
    if (url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
};

// The Web link preview panel names its frame with this prefix. For such a
// frame the window keeps the site's framing rules and, when they refuse the
// frame, tells the page so it can offer the system browser instead; a site
// that refuses frames usually needs a sign-in the frame does not have.
// Frames without the name, from Web builds before it, keep framableHeaders.
export const PREVIEW_FRAME_PREFIX = "linger-url-preview:";

const frameAncestorSources = (policy: string): string[] | undefined => {
  for (const directive of policy.split(";")) {
    const [name, ...sources] = directive.trim().split(/\s+/);
    if (name?.toLowerCase() === "frame-ancestors") return sources;
  }
  return undefined;
};

// Whether a response refuses to be framed by the app's page at
// ancestorProtocol. CSP frame-ancestors, when present, overrides
// X-Frame-Options, as in Chromium. Only * or a scheme source matching the
// app's scheme (http: also matches https:) allows the frame; a host source
// never names the Linger server.
export const refusesFraming = (
  headers: Record<string, string[]>,
  ancestorProtocol: string,
): boolean => {
  const values = (wanted: string): string[] =>
    Object.entries(headers).flatMap(([name, value]) =>
      name.toLowerCase() === wanted ? value : [],
    );
  const allowing = new Set([
    "*",
    ancestorProtocol,
    ...(ancestorProtocol === "https:" ? ["http:"] : []),
  ]);
  const ancestors = values("content-security-policy").flatMap((policy) => {
    const sources = frameAncestorSources(policy);
    return sources ? [sources] : [];
  });
  if (ancestors.length)
    return ancestors.some(
      (sources) =>
        !sources.some((source) => allowing.has(source.toLowerCase())),
    );
  return values("x-frame-options").some((value) =>
    value
      .split(",")
      .some((option) =>
        ["deny", "sameorigin"].includes(option.trim().toLowerCase()),
      ),
  );
};

// Frames of the app without the PREVIEW_FRAME_PREFIX name, such as a preview
// panel from an older Web build or a frame nested in a previewed page, would
// stay blank where a site refuses every frame (X-Frame-Options, CSP
// frame-ancestors), so the window drops those two rules for them. The
// panel's frame is sandboxed and cannot navigate or script the app.
export const framableHeaders = (
  headers: Record<string, string[]>,
): Record<string, string[]> =>
  Object.fromEntries(
    Object.entries(headers).flatMap(([name, values]) => {
      const lower = name.toLowerCase();
      if (lower === "x-frame-options") return [];
      if (lower !== "content-security-policy") return [[name, values]];
      const policies = values
        .map((value) =>
          value
            .split(";")
            .filter(
              (directive) =>
                directive.trim().split(/\s+/)[0]?.toLowerCase() !==
                "frame-ancestors",
            )
            .join(";")
            .trim(),
        )
        .filter((value) => value.replace(/;/g, "").trim());
      return policies.length ? [[name, policies]] : [];
    }),
  );

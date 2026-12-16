const BLOCKED_CDP_METHODS: ReadonlySet<string> = new Set([
  // Browser-wide and cross-origin cookie/cache access or mutation.
  "Network.getCookies",
  "Network.getAllCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  // Browser-process fetches that bypass tab CORS and origin isolation.
  "Network.loadNetworkResource",
  "Network.setRequestInterception",
  "Network.continueInterceptedRequest",
  "Network.getResponseBodyForInterception",
  "Network.takeResponseBodyForInterceptionAsStream",
  // Disables page Content-Security-Policy enforcement in the owned tab.
  "Page.setBypassCSP",
  // Deprecated Page alias for browser-wide download path redirection.
  "Page.setDownloadBehavior",
  // Browser-wide TLS certificate validation bypasses.
  "Security.setIgnoreCertificateErrors",
  "Security.setOverrideCertificateErrors",
  "Security.handleCertificateError",
]);

// Allowlist for Browser.*: every other Browser.* method inspects or mutates
// global browser state (permissions, downloads, windows, histograms, lifecycle).
const ALLOWED_BROWSER_METHODS: ReadonlySet<string> = new Set([
  "Browser.getVersion",
]);

// Allowlist for Target.*: blocks cross-target escape primitives such as
// Target.sendMessageToTarget (arbitrary CDP tunnel), Target.getBrowserContexts,
// Target.createTarget, Target.attachToTarget, and Target.getTargets while
// preserving owned-tab target info and child-frame/worker auto-attach.
const ALLOWED_TARGET_METHODS: ReadonlySet<string> = new Set([
  "Target.getTargetInfo",
  "Target.setAutoAttach",
  "Target.detachFromTarget",
]);

// Cross-origin, profile-wide, or host-scoped CDP domains that read or mutate
// browser state outside the owned tab's active origin/session.
const BLOCKED_CDP_DOMAINS: readonly string[] = [
  "Autofill.",
  "BackgroundService.",
  "BluetoothEmulation.",
  "CacheStorage.",
  "Cast.",
  "DOMStorage.",
  "Database.",
  "DeviceAccess.",
  "Extensions.",
  "FedCm.",
  // Request interception exposes credentials and permits rewriting CSP.
  "Fetch.",
  "FileSystem.",
  "IndexedDB.",
  "PWA.",
  "ServiceWorker.",
  "Storage.",
  "SystemInfo.",
  "Tethering.",
  "Tracing.",
  "WebAuthn.",
];

const BLOCKED_CDP_METHODS_LOWER: ReadonlySet<string> = new Set(
  [...BLOCKED_CDP_METHODS].map((method) => method.toLowerCase()),
);

const BLOCKED_CDP_DOMAINS_LOWER: readonly string[] = BLOCKED_CDP_DOMAINS.map(
  (prefix) => prefix.toLowerCase(),
);

const ALLOWED_NAVIGATION_PROTOCOLS: ReadonlySet<string> = new Set([
  "http:",
  "https:",
]);

const CDP_METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;
const MAX_RELAY_URL_LENGTH = 4_096;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates that a tab navigation or tab-creation URL targets a normal web
 * page (`http:`, `https:`, or `about:blank`) and never navigates into
 * privileged browser, extension, or local `file:` URLs.
 */
export function assertAllowedNavigationUrl(rawUrl: unknown): void {
  if (rawUrl === undefined || rawUrl === "") return;
  if (typeof rawUrl !== "string") {
    throw new Error("Navigation URL must be a string");
  }
  if (hasControlChars(rawUrl)) {
    throw new Error("Navigation URL with control characters is not allowed");
  }
  const trimmed = rawUrl.trim();
  if (trimmed === "" || trimmed === "about:blank") {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Navigation to invalid URL is not allowed: ${trimmed}`);
  }
  if (!ALLOWED_NAVIGATION_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Navigation to ${parsed.protocol} URLs is not allowed inside an Agent tab`,
    );
  }
}

/**
 * Refuses browser-wide, cross-origin, and CSP-bypass CDP methods that read or
 * mutate global profile state outside the owned tab, and validates navigation
 * URLs.
 */
export function assertAllowedCdpMethod(
  method: string,
  params?: Record<string, unknown>,
): void {
  const normalizedMethod =
    typeof method === "string" ? method.toLowerCase() : "";
  if (
    typeof method !== "string" ||
    !CDP_METHOD_PATTERN.test(method) ||
    BLOCKED_CDP_METHODS_LOWER.has(normalizedMethod) ||
    BLOCKED_CDP_DOMAINS_LOWER.some((prefix) =>
      normalizedMethod.startsWith(prefix),
    ) ||
    (normalizedMethod.startsWith("browser.") &&
      !ALLOWED_BROWSER_METHODS.has(method)) ||
    (normalizedMethod.startsWith("target.") &&
      !ALLOWED_TARGET_METHODS.has(method))
  ) {
    throw new Error(
      `${String(method)} is not allowed: it changes or reads browser-wide state outside the owned tab`,
    );
  }
  if (
    (method === "Target.getTargetInfo" ||
      method === "Target.detachFromTarget") &&
    params?.["targetId"] !== undefined
  ) {
    throw new Error(
      `${method} with an explicit targetId is not allowed outside the owned tab`,
    );
  }
  if (method === "Target.setAutoAttach") {
    const filter = params?.["filter"];
    if (
      filter !== undefined &&
      (!Array.isArray(filter) ||
        !filter.every((entry: unknown) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry))
            return false;
          const { type, exclude } = entry as Record<string, unknown>;
          return (
            exclude === true ||
            ((exclude === undefined || exclude === false) &&
              (type === "iframe" || type === "worker"))
          );
        }))
    )
      throw new Error(
        "Target.setAutoAttach filter outside the owned tab is not allowed",
      );
    const autoAttach = params?.["autoAttach"];
    if (typeof autoAttach !== "boolean") {
      throw new Error(
        "Target.setAutoAttach requires a boolean autoAttach parameter",
      );
    }
    if (autoAttach && params?.["flatten"] !== true) {
      throw new Error(
        "Target.setAutoAttach requires flatten: true so child targets remain subject to CDP policy",
      );
    }
  }
  if (normalizedMethod === "page.createisolatedworld") {
    const grantLegacy = params?.["grantUniveralAccess"];
    const grantModern = params?.["grantUniversalAccess"];
    if (
      (grantLegacy !== undefined && grantLegacy !== false) ||
      (grantModern !== undefined && grantModern !== false)
    ) {
      throw new Error(
        "Page.createIsolatedWorld with universal access is not allowed: it bypasses same-origin isolation",
      );
    }
  }
  if (normalizedMethod === "page.navigate") {
    assertAllowedNavigationUrl(params?.["url"]);
  }
}

/**
 * Validates that a Playwright MCP relay URL targets a local loopback WebSocket
 * endpoint and never dials an external host.
 */
export function validateLoopbackRelayUrl(
  relayUrl: string | null,
): string | null {
  if (!relayUrl) {
    return "Missing mcpRelayUrl parameter.";
  }
  if (relayUrl.length > MAX_RELAY_URL_LENGTH) {
    return "Invalid mcpRelayUrl: exceeds maximum length.";
  }
  if (hasControlChars(relayUrl)) {
    return "Invalid mcpRelayUrl: contains control characters.";
  }
  try {
    const parsed = new URL(relayUrl);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return `Unsupported relay protocol: ${parsed.protocol}`;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return "Invalid mcpRelayUrl: embedded credentials are not allowed.";
    }
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") {
      return `Only loopback relay connections are allowed (received ${parsed.hostname}).`;
    }
    return null;
  } catch (error) {
    return `Invalid mcpRelayUrl: ${String(error)}`;
  }
}

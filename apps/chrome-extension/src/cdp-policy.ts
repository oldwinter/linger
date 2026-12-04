const BLOCKED_CDP_METHODS: ReadonlySet<string> = new Set([
  // Browser-wide and cross-origin cookie/cache access or mutation.
  "Network.getCookies",
  "Network.getAllCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  // Browser-wide permissions, downloads, and lifecycle control.
  "Browser.close",
  "Browser.crash",
  "Browser.crashGpuProcess",
  "Browser.executeBrowserCommand",
  "Browser.getBrowserCommandLine",
  "Browser.getWindowBounds",
  "Browser.getWindowForTarget",
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Browser.setPermission",
  "Browser.setDownloadBehavior",
  "Browser.cancelDownload",
  "Browser.setWindowBounds",
  "Browser.setDockTile",
  "Browser.addPrivacySandboxEnrollmentOverride",
  // Deprecated Page alias for browser-wide download path redirection.
  "Page.setDownloadBehavior",
  // Cross-target / browser-context escape primitives.
  "Target.createTarget",
  "Target.closeTarget",
  "Target.attachToTarget",
  "Target.attachToBrowserTarget",
  "Target.activateTarget",
  "Target.createBrowserContext",
  "Target.disposeBrowserContext",
  "Target.exposeDevToolsProtocol",
  "Target.getTargets",
  "Target.setDiscoverTargets",
  "Target.setRemoteLocations",
]);

const BLOCKED_CDP_DOMAINS: readonly string[] = [
  "Extensions.",
  "Storage.",
  "SystemInfo.",
  "Tracing.",
];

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
 * Refuses browser-wide CDP methods that read or mutate global browser state
 * (cookies, permissions, targets, extensions) and validates navigation URLs.
 */
export function assertAllowedCdpMethod(
  method: string,
  params?: Record<string, unknown>,
): void {
  if (
    typeof method !== "string" ||
    !CDP_METHOD_PATTERN.test(method) ||
    BLOCKED_CDP_METHODS.has(method) ||
    BLOCKED_CDP_DOMAINS.some((prefix) => method.startsWith(prefix))
  ) {
    throw new Error(
      `${String(method)} is not allowed: it changes or reads browser-wide state outside the owned tab`,
    );
  }
  if (method === "Target.getTargetInfo" && params?.["targetId"] !== undefined) {
    throw new Error(
      "Target.getTargetInfo with an explicit targetId is not allowed outside the owned tab",
    );
  }
  if (method === "Page.navigate") {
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

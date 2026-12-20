import {
  isCanonicalIpLiteral,
  isLocalOrInternalHostname,
  isMetadataHostname,
  isPrivateIpAddress,
  normalizeHost,
  validateHostSyntax,
  validatePublicHostSyntax,
} from "@linger/service-kit/netaddr";

const MAX_SELF_HOSTED_URL_BYTES = 2048;

export class SelfHostedUrlError extends Error {
  readonly errorCode: string;

  constructor(errorCode: string, message: string) {
    super(message);
    this.name = "SelfHostedUrlError";
    this.errorCode = errorCode;
  }
}

function isNeverAllowedHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return (
    isMetadataHostname(host) ||
    host === "169.254.169.254" ||
    host === "169.254.170.2" ||
    host === "fd00:ec2::254"
  );
}

/** Validates a Matrix/Mattermost server URL before any network operation. */
export function assertSafeSelfHostedUrl(
  raw: string,
  allowPrivateNetwork = false,
): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new SelfHostedUrlError("INVALID_URL", "Server URL is required.");
  }
  if (
    new TextEncoder().encode(raw.trim()).byteLength > MAX_SELF_HOSTED_URL_BYTES
  ) {
    throw new SelfHostedUrlError("INVALID_URL", "Server URL is too long.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new SelfHostedUrlError("INVALID_URL", "Server URL is invalid.");
  }
  if (parsed.username || parsed.password) {
    throw new SelfHostedUrlError(
      "SSRF_BLOCKED",
      "Server URL must not contain username or password.",
    );
  }
  if (
    parsed.protocol !== "https:" &&
    !(allowPrivateNetwork && parsed.protocol === "http:")
  ) {
    throw new SelfHostedUrlError(
      "INVALID_URL",
      "Use HTTPS. HTTP is available only for explicitly enabled private networks.",
    );
  }
  const host = normalizeHost(parsed.hostname);
  if (isNeverAllowedHost(host)) {
    throw new SelfHostedUrlError(
      "SSRF_BLOCKED",
      "Cloud metadata endpoints are never allowed.",
    );
  }
  const syntaxError = validateHostSyntax(host);
  if (syntaxError) {
    throw new SelfHostedUrlError("SSRF_BLOCKED", "Server host is not allowed.");
  }
  if (!allowPrivateNetwork) {
    if (validatePublicHostSyntax(host) || isLocalOrInternalHostname(host)) {
      throw new SelfHostedUrlError(
        "SSRF_BLOCKED",
        "Private, loopback, and local server addresses require explicit approval.",
      );
    }
  } else if (isCanonicalIpLiteral(host) && isPrivateIpAddress(host)) {
    // Private addresses are permitted only by the explicit switch. Special
    // ranges have already been rejected by validateHostSyntax above.
  }
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/u, "") || "/";
  return parsed.toString().replace(/\/$/u, "");
}

export function assertSafeSelfHostedWsUrl(
  serverUrl: string,
  allowPrivateNetwork = false,
): string {
  const normalized = assertSafeSelfHostedUrl(serverUrl, allowPrivateNetwork);
  const parsed = new URL(normalized);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  return parsed.toString();
}

export function redactSelfHostedSecret(value: string, secret: string): string {
  return value.split(secret).join("<redacted>");
}

export function selfHostedPath(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/u, "");
  return `${base}/${path.replace(/^\/+/, "")}`;
}

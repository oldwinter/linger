import { desktopConnectorOAuth } from "@/lib/desktop-connector-oauth";

const OAUTH_POPUP_NAME = "linger_composio_oauth";
const OAUTH_POPUP_WIDTH = 560;
const OAUTH_POPUP_HEIGHT = 720;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and normalizes an external OAuth Connect URL to an absolute,
 * credential-free HTTP(S) URL without ASCII or C0/C1 control characters.
 */
export function sanitizeOAuthConnectUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  if (hasControlCharacter(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  if (!parsed.hostname) return null;
  return parsed.toString();
}

export function openOAuthPopup(connectUrl: string): Window | null {
  const safeUrl = sanitizeOAuthConnectUrl(connectUrl);
  if (!safeUrl) return null;
  const left = Math.max(
    0,
    Math.round(window.screenX + (window.outerWidth - OAUTH_POPUP_WIDTH) / 2),
  );
  const top = Math.max(
    0,
    Math.round(window.screenY + (window.outerHeight - OAUTH_POPUP_HEIGHT) / 2),
  );
  const popup = window.open(
    safeUrl,
    OAUTH_POPUP_NAME,
    [
      "popup=yes",
      `width=${OAUTH_POPUP_WIDTH}`,
      `height=${OAUTH_POPUP_HEIGHT}`,
      `left=${left}`,
      `top=${top}`,
      "resizable=yes",
      "scrollbars=yes",
      "noopener",
      "noreferrer",
    ].join(","),
  );
  if (popup) {
    try {
      popup.opener = null;
    } catch {
      // Ignore read-only or cross-origin opener properties.
    }
  }
  return popup;
}

export function openOAuthUrl(connectUrl: string): boolean {
  const safeUrl = sanitizeOAuthConnectUrl(connectUrl);
  if (!safeUrl) return false;
  const popup = openOAuthPopup(safeUrl);
  // Electron sends the URL to the browser and denies the in-app popup.
  if (popup) return true;
  return Boolean(desktopConnectorOAuth());
}

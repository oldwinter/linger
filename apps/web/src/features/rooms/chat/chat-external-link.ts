import { shouldOpenUrlExternally } from "../url-preview-policy";

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const MAX_EXTERNAL_URL_LENGTH = 8192;

interface DesktopWindowBridge {
  lingerDesktop?: {
    openExternal?: (url: string) => unknown;
    preview?: {
      view?: {
        open?: unknown;
      };
    };
  };
}

function defaultPageUrl(): URL {
  return new URL(window.location.href);
}

/**
 * Resolves a valid external `http:`/`https:` chat URL, rejecting invalid input,
 * control characters, embedded credentials, non-HTTP(S) schemes, and same-origin
 * internal app links.
 */
export function resolveChatExternalUrl(
  href: string | undefined,
  page: URL = defaultPageUrl(),
): URL | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_EXTERNAL_URL_LENGTH ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    return null;
  }
  let target: URL;
  try {
    target = new URL(trimmed, page.origin);
  } catch {
    return null;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return null;
  if (target.username || target.password) return null;
  if (target.origin === page.origin) return null;
  if (
    target.href.length > MAX_EXTERNAL_URL_LENGTH ||
    CONTROL_CHAR_PATTERN.test(target.href)
  ) {
    return null;
  }
  return target;
}

/**
 * Reports whether the Electron desktop shell exposes a native WebContentsView
 * URL preview surface (not limited by iframe framing or mixed-content rules).
 */
export function hasDesktopNativePreview(): boolean {
  if (typeof window === "undefined") return false;
  const view = (window as DesktopWindowBridge).lingerDesktop?.preview?.view;
  return typeof view?.open === "function";
}

/**
 * Reports whether `UrlPreviewPanel` can open this external URL without hitting
 * a framing/mixed-content dead end.
 */
export function canPreviewChatUrl(
  target: URL,
  page: URL = defaultPageUrl(),
  nativePreview: boolean = hasDesktopNativePreview(),
): boolean {
  if (target.protocol !== "http:" && target.protocol !== "https:") return false;
  if (target.username || target.password) return false;
  if (target.origin === page.origin) return false;
  if (
    target.href.length > MAX_EXTERNAL_URL_LENGTH ||
    CONTROL_CHAR_PATTERN.test(target.href)
  ) {
    return false;
  }
  if (nativePreview) return true;
  return !shouldOpenUrlExternally(target, page);
}

/**
 * Opens an external chat URL in the system default browser (on Electron Desktop
 * via `lingerDesktop.openExternal` when present, or `window.open` intercepted by
 * `setWindowOpenHandler`) or a new browser tab on Web.
 */
export function openChatExternalUrl(
  href: string,
  page: URL = defaultPageUrl(),
): boolean {
  const target = resolveChatExternalUrl(href, page);
  if (!target) return false;
  const desktopOpenExternal = (window as DesktopWindowBridge).lingerDesktop
    ?.openExternal;
  if (typeof desktopOpenExternal === "function") {
    void Promise.resolve(desktopOpenExternal(target.href)).catch(
      () => undefined,
    );
    return true;
  }
  window.open(target.href, "_blank", "noopener,noreferrer");
  return true;
}

/**
 * Returns `true` when the user currently has a non-empty text selection that
 * extends outside `anchor`, so right-clicking keeps the native copy menu.
 */
export function hasNonLinkTextSelection(anchor: HTMLAnchorElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.toString().trim()) {
    return false;
  }
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index);
    if (!anchor.contains(range.commonAncestorContainer)) {
      return true;
    }
  }
  return false;
}

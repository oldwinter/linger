// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
// Clean-room LingerX Electron partition manager for multi-environment isolated
// preview containers and zero-permission single-domain manual cookie import.
//
// Dual-layer isolation boundary:
// - Go-managed Chromium (native_browser.go) launches per-env Chromium processes
//   with --use-mock-keychain (macOS) / --password-store=basic (Linux) and
//   Flight Mode network fencing.
// - Electron PreviewViews isolate storage via dedicated persistent partitions
//   (`persist:linger-preview-env-<id>`), minimal permissions, and
//   `checkDesktopSessionUrl` request guards. The Electron main process MUST NOT
//   set global --use-mock-keychain (which would break the existing safeStorage
//   credential vault), never probes safeStorage passively, never reads system
//   browsers, never executes /usr/bin/security, and requests no extra TCC.

import type { CookiesSetDetails, Session } from "electron";

import {
  hasSecureRequiredCookiePrefix,
  hostMatchesManagedDomain,
  normalizeManageableDomain,
  parseManualCookiesForDomain,
} from "./browser-environments-cookies-lingerx.js";

export {
  type ManualCookieParseResult,
  type ParsedManualCookie,
  hostMatchesManagedDomain,
  normalizeManageableDomain,
  parseManualCookiesForDomain,
} from "./browser-environments-cookies-lingerx.js";

// Previews in the built-in default environment keep their legacy partition name
// so existing user sign-ins survive upgrade with zero migration.
export const DEFAULT_BROWSER_ENV_ID = "default";
export const PREVIEW_PARTITION = "persist:linger-preview";
export const PREVIEW_ENV_PARTITION_PREFIX = "persist:linger-preview-env-";

export const BROWSER_ENV_COLORS = [
  "blue",
  "green",
  "orange",
  "red",
  "purple",
  "pink",
  "teal",
  "yellow",
] as const;

export type BrowserEnvColor = (typeof BROWSER_ENV_COLORS)[number];

const BROWSER_ENV_COLOR_SET: ReadonlySet<string> = new Set(BROWSER_ENV_COLORS);
export const FORBIDDEN_BROWSER_ENV_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "tostring",
  "valueof",
  "hasownproperty",
]);
const RESERVED_BROWSER_ENV_NAMES: ReadonlySet<string> = new Set([
  "default",
  "default environment",
  "\u9ed8\u8ba4",
  "\u9ed8\u8ba4\u73af\u5883",
]);
const BROWSER_ENV_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

// Permissions a previewed site gets without asking: none that reach the
// camera, microphone, location or notifications.
const PREVIEW_PERMISSIONS = new Set(["clipboard-sanitized-write"]);

export function isReservedBrowserEnvName(value: string): boolean {
  return RESERVED_BROWSER_ENV_NAMES.has(value.trim().toLowerCase());
}

export function countUnicodeCodePoints(value: string): number {
  return Array.from(value).length;
}

export function isValidBrowserEnvColor(
  value: unknown,
): value is BrowserEnvColor {
  if (typeof value !== "string") return false;
  const lower = value.trim().toLowerCase();
  if (FORBIDDEN_BROWSER_ENV_KEYS.has(lower)) return false;
  return BROWSER_ENV_COLOR_SET.has(lower);
}

export function normalizeBrowserEnvId(
  value: unknown,
  allowDefault = true,
): string | undefined {
  if (value === undefined || value === null || value === "") {
    return allowDefault ? DEFAULT_BROWSER_ENV_ID : undefined;
  }
  if (typeof value !== "string") return undefined;
  const lower = value.trim().toLowerCase();
  if (!lower) return allowDefault ? DEFAULT_BROWSER_ENV_ID : undefined;
  if (FORBIDDEN_BROWSER_ENV_KEYS.has(lower)) return undefined;
  if (lower === DEFAULT_BROWSER_ENV_ID) {
    return allowDefault ? DEFAULT_BROWSER_ENV_ID : undefined;
  }
  return BROWSER_ENV_ID_RE.test(lower) ? lower : undefined;
}

export function previewPartitionForEnv(rawEnvId?: unknown): string {
  const envId = normalizeBrowserEnvId(rawEnvId, true);
  if (!envId) {
    throw new Error("Invalid browser environment ID");
  }
  if (envId === DEFAULT_BROWSER_ENV_ID) {
    return PREVIEW_PARTITION;
  }
  return `${PREVIEW_ENV_PARTITION_PREFIX}${envId}`;
}

/**
 * Applies LingerX's minimal permissions and Flight Mode network guard onto an
 * isolated preview Electron Session instance provided by the thin Electron
 * host adapter (`preview-views.ts`).
 */
export function configurePreviewSessionSecurity(
  target: Session,
  isAllowedUrl: (url: string) => boolean,
): Session {
  target.setPermissionRequestHandler((_contents, permission, done) =>
    done(PREVIEW_PERMISSIONS.has(permission)),
  );
  target.setPermissionCheckHandler((_contents, permission) =>
    PREVIEW_PERMISSIONS.has(permission),
  );
  target.setDevicePermissionHandler?.(() => false);
  target.setUSBProtectedClassesHandler?.(() => []);
  target.setDisplayMediaRequestHandler?.((_request, callback) => callback({}));
  target.webRequest?.onBeforeRequest?.((details, callback) => {
    if (!isAllowedUrl(details.url)) {
      callback({ cancel: true });
      return;
    }
    callback({});
  });
  return target;
}

const sessionCookieMutationQueues = new WeakMap<Session, Promise<void>>();

async function withSessionCookieLock<T>(
  ses: Session,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = sessionCookieMutationQueues.get(ses) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(
    () => gate,
    () => gate,
  );
  sessionCookieMutationQueues.set(ses, tail);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (sessionCookieMutationQueues.get(ses) === tail) {
      sessionCookieMutationQueues.delete(ses);
    }
  }
}

interface SnapshotPriorCookie {
  readonly details: CookiesSetDetails;
  readonly hostOnly: boolean;
}

/**
 * Writes validated single-domain cookies into the provided Electron preview
 * Session without touching any other partition. Serializes mutations per
 * Session, fails closed if pre-import snapshotting fails, rolls back applied
 * cookies on mid-batch failure, and aggregates any rollback errors.
 */
export async function importManualCookiesToSession(
  ses: Session,
  targetDomain: string,
  rawText: string,
): Promise<number> {
  const parsed = parseManualCookiesForDomain(targetDomain, rawText);
  if (!parsed.ok) {
    throw new Error(parsed.errorMessage ?? "Invalid cookies");
  }
  if (!ses.cookies?.set) return 0;

  return withSessionCookieLock(ses, async () => {
    if (typeof ses.cookies.get !== "function") {
      throw new Error(
        "Failed to snapshot existing cookies before import: cookies.get unavailable",
      );
    }
    const priorByKey = new Map<string, SnapshotPriorCookie[]>();
    let existing: Awaited<ReturnType<typeof ses.cookies.get>>;
    try {
      existing = await ses.cookies.get({});
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `Failed to snapshot existing cookies before import: ${msg}`,
        { cause },
      );
    }
    if (!Array.isArray(existing)) {
      throw new Error(
        "Failed to snapshot existing cookies before import: invalid cookie snapshot",
      );
    }
    for (const c of existing) {
      const existingHost = (c.domain ?? "").replace(/^\./, "").toLowerCase();
      if (!hostMatchesManagedDomain(existingHost, parsed.domain)) continue;
      const existingPath = c.path?.startsWith("/") ? c.path : "/";
      const existingScheme =
        c.secure || hasSecureRequiredCookiePrefix(c.name) ? "https" : "http";
      const key = `${c.name}\0${existingHost}\0${existingPath}`;
      const isHostOnly =
        typeof c.hostOnly === "boolean"
          ? c.hostOnly
          : !(c.domain ?? "").startsWith(".");
      const priorDetails: CookiesSetDetails = {
        url: `${existingScheme}://${existingHost}${existingPath}`,
        name: c.name,
        value: c.value,
        ...(isHostOnly || !c.domain ? {} : { domain: c.domain }),
        path: existingPath,
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        ...(c.sameSite && c.sameSite !== "unspecified"
          ? { sameSite: c.sameSite }
          : {}),
        ...(typeof c.expirationDate === "number" &&
        Number.isFinite(c.expirationDate) &&
        c.expirationDate > 0
          ? { expirationDate: c.expirationDate }
          : {}),
      };
      const list = priorByKey.get(key) ?? [];
      list.push({ details: priorDetails, hostOnly: isHostOnly });
      priorByKey.set(key, list);
    }

    const applied: Array<{
      readonly url: string;
      readonly name: string;
      readonly hostOnly: boolean;
      readonly priors: readonly SnapshotPriorCookie[];
    }> = [];
    const appliedKeys = new Set<string>();
    let written = 0;

    try {
      for (const cookie of parsed.cookies) {
        const cleanHost = cookie.domain.replace(/^\./, "");
        const scheme =
          cookie.secure || hasSecureRequiredCookiePrefix(cookie.name)
            ? "https"
            : "http";
        const url = `${scheme}://${cleanHost}${cookie.path}`;
        const details: CookiesSetDetails = {
          url,
          name: cookie.name,
          value: cookie.value,
          ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
          path: cookie.path,
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
          ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
          ...(cookie.expirationDate !== undefined
            ? { expirationDate: cookie.expirationDate }
            : {}),
        };
        await ses.cookies.set(details);
        const key = `${cookie.name}\0${cleanHost}\0${cookie.path}`;
        const appliedKey = `${key}\0${cookie.hostOnly ? "1" : "0"}`;
        if (!appliedKeys.has(appliedKey)) {
          appliedKeys.add(appliedKey);
          applied.push({
            url,
            name: cookie.name,
            hostOnly: cookie.hostOnly,
            priors: priorByKey.get(key) ?? [],
          });
        }
        written += 1;
      }
    } catch (cause) {
      const rollbackErrors: unknown[] = [];
      for (let i = applied.length - 1; i >= 0; i -= 1) {
        const item = applied[i]!;
        try {
          if (item.priors.length > 0) {
            const hasMatchingScope = item.priors.some(
              (p) => p.hostOnly === item.hostOnly,
            );
            if (!hasMatchingScope && ses.cookies.remove) {
              await ses.cookies.remove(item.url, item.name);
            }
            for (const prior of item.priors) {
              await ses.cookies.set(prior.details);
            }
          } else if (ses.cookies.remove) {
            await ses.cookies.remove(item.url, item.name);
          }
        } catch (rbErr) {
          rollbackErrors.push(rbErr);
        }
      }
      if (rollbackErrors.length > 0) {
        const primaryMsg =
          cause instanceof Error ? cause.message : String(cause);
        const rollbackSummary = rollbackErrors
          .map((err) => (err instanceof Error ? err.message : String(err)))
          .join("; ");
        throw new AggregateError(
          [cause, ...rollbackErrors],
          `Cookie import failed (${primaryMsg}); rollback also failed (${rollbackSummary})`,
          { cause },
        );
      }
      throw cause;
    }
    return written;
  });
}

/**
 * Clears cookies and origin storage for one website domain inside the provided
 * Electron preview Session without affecting other sites or environments.
 *
 * Electron's `clearStorageData({ origin })` clears one explicit origin at a
 * time (no wildcard suffix deletion), so this clears apex + `www`, every
 * subdomain discovered from stored cookies, and any extra active preview/popup
 * origins matching `domain` supplied by the caller. Full environment reset
 * (`clearAllInPreviewSession`) wipes any opaque cookie-less subdomain storage.
 */
export async function clearSiteInPreviewSession(
  ses: Session,
  rawDomain: string,
  extraOrigins?: readonly string[],
): Promise<void> {
  const domain = normalizeManageableDomain(rawDomain);
  if (!domain) return;
  return withSessionCookieLock(ses, async () => {
    const origins = new Set<string>([
      `https://${domain}`,
      `https://www.${domain}`,
      `http://${domain}`,
      `http://www.${domain}`,
    ]);
    if (extraOrigins) {
      for (const rawOrigin of extraOrigins) {
        try {
          const parsed = new URL(rawOrigin);
          if (
            (parsed.protocol === "http:" || parsed.protocol === "https:") &&
            hostMatchesManagedDomain(parsed.hostname, domain)
          ) {
            origins.add(parsed.origin);
          }
        } catch {
          // Ignore malformed origin hints.
        }
      }
    }
    if (ses.cookies?.get && ses.cookies?.remove) {
      const allCookies = await ses.cookies.get({});
      for (const cookie of allCookies) {
        const host = (cookie.domain ?? "").replace(/^\./, "").toLowerCase();
        if (!hostMatchesManagedDomain(host, domain)) continue;
        origins.add(`https://${host}`);
        origins.add(`http://${host}`);
        const scheme = cookie.secure ? "https" : "http";
        const cookiePath = cookie.path?.startsWith("/") ? cookie.path : "/";
        await ses.cookies.remove(
          `${scheme}://${host}${cookiePath}`,
          cookie.name,
        );
      }
    }
    if (ses.clearStorageData) {
      for (const origin of origins) {
        await ses.clearStorageData({ origin });
      }
    }
  });
}

/**
 * Wipes all storage and HTTP cache on the provided Electron preview Session.
 */
export async function clearAllInPreviewSession(ses: Session): Promise<void> {
  return withSessionCookieLock(ses, async () => {
    if (ses.clearStorageData) {
      await ses.clearStorageData();
    }
    if (ses.clearCache) {
      await ses.clearCache();
    }
  });
}

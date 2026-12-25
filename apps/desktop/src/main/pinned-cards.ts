import {
  BrowserWindow,
  screen,
  session,
  type BrowserWindowConstructorOptions,
  type Session,
} from "electron";

import {
  MAX_PINNED_CARD_HTML_BYTES,
  MAX_PINNED_CARD_OPACITY,
  MAX_PINNED_CARD_TITLE_CHARS,
  MAX_PINNED_CARD_WINDOWS,
  MIN_PINNED_CARD_OPACITY,
  PINNED_CARD_DIMENSIONS,
  type DesktopPinnedCardOpenRequest,
  type DesktopPinnedCardOpenResult,
  type DesktopPinnedCardState,
  type DesktopPinnedCardUpdatePatch,
  type DesktopPinnedCardWindowView,
  type PinnedCardSizePreset,
} from "../shared/pinned-cards.js";
import {
  SOURCE_LANGUAGE,
  translator,
  type Language,
} from "../i18n/language.js";
import { headlessDisplay } from "./headless.js";
import type { LanguageModule } from "./language.js";
import type { Module, ModuleContext } from "./modules.js";
import { hasControlChars } from "./navigation.js";
import { checkDesktopSessionUrl } from "./airgap-guard.js";
import { markTransientOverlayWindow } from "./dock-visibility-lingerx.js";
import { pinnedCardMessages } from "./pinned-cards.messages.js";
import { currentShellColors, onShellThemeChange } from "./shell-theme.js";
import type { WindowManagerModule } from "./window-manager.js";

// Non-persistent in-memory Electron partition: zero cookies, storage, or auth
// state shared with the primary LingerX webview session.
export const PINNED_CARD_PARTITION = "linger-pinned-cards";
export const PINNED_CARD_ORIGIN = "app://pinned-card";

// Enforced both via session webRequest.onHeadersReceived and <meta> tag so
// embedded widget scripts can never initiate network requests or subframes.
export const PINNED_CARD_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const STRICT_DEEP_LINK_PATTERN =
  /^lingerx:\/\/room\/([A-Za-z0-9_-]{1,128})\?message=([A-Za-z0-9_-]{1,128})$/;
const STRICT_CARD_URL_PATTERN = /^app:\/\/pinned-card\/([A-Za-z0-9_-]{1,128})$/;
const CASCADE_STEP_PX = 28;
const WINDOW_MARGIN_PX = 24;

export interface PinnedCardSourceTarget {
  readonly roomId: string;
  readonly messageId: string;
}

export interface PinnedCardWindowHandle {
  loadURL(url: string): Promise<void>;
  show(): void;
  focus(): void;
  setTitle(title: string): void;
  setSize(width: number, height: number): void;
  setOpacity(opacity: number): void;
  setAlwaysOnTop(flag: boolean): void;
  setBackgroundColor(color: string): void;
  isDestroyed(): boolean;
  destroy(): void;
  once(event: "ready-to-show", listener: () => void): void;
  on(event: "closed", listener: () => void): void;
  readonly webContents: {
    on(
      event: "will-navigate" | "will-redirect",
      listener: (event: { preventDefault(): void }, url: string) => void,
    ): void;
    on(
      event: "will-attach-webview",
      listener: (event: { preventDefault(): void }) => void,
    ): void;
    setWindowOpenHandler(
      handler: (details: { readonly url: string }) => { action: "deny" },
    ): void;
  };
}

export interface PinnedCardSessionLike {
  readonly protocol: {
    handle(
      scheme: string,
      handler: (request: Request) => Response | Promise<Response>,
    ): void;
    unhandle(scheme: string): void;
  };
  readonly webRequest: {
    onBeforeRequest(
      listener:
        | ((
            details: { readonly url: string },
            callback: (response: { cancel?: boolean }) => void,
          ) => void)
        | null,
    ): void;
    onHeadersReceived(
      listener:
        | ((
            details: {
              readonly url: string;
              readonly responseHeaders?: Record<string, string[]>;
            },
            callback: (response: {
              responseHeaders?: Record<string, string[]>;
            }) => void,
          ) => void)
        | null,
    ): void;
  };
  setPermissionRequestHandler(
    handler:
      | ((
          webContents: unknown,
          permission: string,
          callback: (permissionGranted: boolean) => void,
        ) => void)
      | null,
  ): void;
  setPermissionCheckHandler(
    handler: ((webContents: unknown, permission: string) => boolean) | null,
  ): void;
}

export interface PinnedCardWindowManagerOptions {
  readonly headless?: boolean;
  readonly maxWindows?: number;
  readonly getSession?: () => PinnedCardSessionLike;
  readonly createWindow?: (
    options: BrowserWindowConstructorOptions,
  ) => PinnedCardWindowHandle;
  readonly getWorkArea?: () => {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly onOpenSource?: (target: PinnedCardSourceTarget) => void;
  readonly onChange?: (state: DesktopPinnedCardState) => void;
  readonly getBackgroundColor?: () => string;
  readonly getLanguage?: () => Language;
}

interface ManagedPinnedCard {
  widgetId: string;
  sourceRoomId: string;
  sourceMessageId: string;
  title: string;
  htmlFragment: string;
  sizePreset: PinnedCardSizePreset;
  opacity: number;
  alwaysOnTop: boolean;
  readonly window: PinnedCardWindowHandle;
}

export function isValidPinnedCardId(value: string): boolean {
  return SAFE_ID_PATTERN.test(value);
}

export function clampPinnedCardOpacity(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return MAX_PINNED_CARD_OPACITY;
  }
  return Math.min(
    MAX_PINNED_CARD_OPACITY,
    Math.max(MIN_PINNED_CARD_OPACITY, Math.round(value * 100) / 100),
  );
}

// Accepts only `lingerx://room/<roomId>?message=<messageId>` with safe ASCII
// identifiers and no extra path segments, credentials, ports, fragments, or
// unrelated query parameters.
export function parsePinnedCardDeepLink(
  rawUrl: string,
): PinnedCardSourceTarget | null {
  if (!rawUrl || hasControlChars(rawUrl) || rawUrl.length > 512) return null;
  const match = STRICT_DEEP_LINK_PATTERN.exec(rawUrl);
  if (!match) return null;
  return { roomId: match[1]!, messageId: match[2]! };
}

export function isAllowedPinnedCardRequestUrl(rawUrl: string): boolean {
  if (!rawUrl || hasControlChars(rawUrl)) return false;
  if (STRICT_CARD_URL_PATTERN.test(rawUrl)) return true;
  if (/^data:(?:image|font)\//i.test(rawUrl)) return true;
  return rawUrl.startsWith("blob:");
}

export function applyPinnedCardSecurityHeaders(
  responseHeaders: Record<string, string[]> | undefined,
): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  if (responseHeaders) {
    for (const [key, values] of Object.entries(responseHeaders)) {
      const lower = key.toLowerCase();
      if (
        lower === "content-security-policy" ||
        lower === "x-content-type-options" ||
        lower === "referrer-policy" ||
        lower === "cache-control"
      ) {
        continue;
      }
      next[key] = values;
    }
  }
  next["Content-Security-Policy"] = [PINNED_CARD_CSP];
  next["X-Content-Type-Options"] = ["nosniff"];
  next["Referrer-Policy"] = ["no-referrer"];
  next["Cache-Control"] = ["no-store"];
  return next;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeCardTitle(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_PINNED_CARD_TITLE_CHARS ||
    hasControlChars(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function isValidSizePreset(value: unknown): value is PinnedCardSizePreset {
  return value === "compact" || value === "medium" || value === "wide";
}

function validateHtmlFragment(raw: string):
  | { readonly ok: true; readonly html: string }
  | {
      readonly ok: false;
      readonly code: "INVALID_PINNED_CARD" | "PAYLOAD_TOO_LARGE";
      readonly message: string;
    } {
  if (typeof raw !== "string" || raw.includes("\u0000")) {
    return {
      ok: false,
      code: "INVALID_PINNED_CARD",
      message: "htmlFragment must be a valid string without NUL bytes",
    };
  }
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes === 0 || !raw.trim()) {
    return {
      ok: false,
      code: "INVALID_PINNED_CARD",
      message: "htmlFragment must not be empty",
    };
  }
  if (bytes > MAX_PINNED_CARD_HTML_BYTES) {
    return {
      ok: false,
      code: "PAYLOAD_TOO_LARGE",
      message: `htmlFragment exceeds maximum size of ${MAX_PINNED_CARD_HTML_BYTES} bytes`,
    };
  }
  return { ok: true, html: raw };
}

export function buildPinnedCardDocument(
  card: {
    readonly title: string;
    readonly sourceRoomId: string;
    readonly sourceMessageId: string;
    readonly htmlFragment: string;
  },
  language: Language = SOURCE_LANGUAGE,
): string {
  const safeTitle = escapeHtml(card.title);
  const safeLang = escapeHtml(language);
  const openInRoomLabel = escapeHtml(
    translator(language)(pinnedCardMessages.openInRoom),
  );
  const hasSource = Boolean(card.sourceRoomId && card.sourceMessageId);
  const deepLink = hasSource
    ? `lingerx://room/${encodeURIComponent(card.sourceRoomId)}?message=${encodeURIComponent(card.sourceMessageId)}`
    : "";
  const jumpMarkup = hasSource
    ? `<a class="linger-pinned-jump" href="${escapeHtml(deepLink)}">${openInRoomLabel}</a>`
    : "";
  return `<!DOCTYPE html>
<html lang="${safeLang}">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="${PINNED_CARD_CSP}" />
  <meta name="referrer" content="no-referrer" />
  <title>${safeTitle}</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: Canvas;
      color: CanvasText;
      overflow: hidden;
    }
    .linger-pinned-shell {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
    }
    .linger-pinned-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 10px;
      border-bottom: 1px solid color-mix(in srgb, currentColor 14%, transparent);
      font-size: 12px;
      line-height: 1.2;
      -webkit-app-region: drag;
      user-select: none;
    }
    .linger-pinned-title {
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .linger-pinned-jump {
      -webkit-app-region: no-drag;
      flex-shrink: 0;
      color: LinkText;
      text-decoration: none;
      font-size: 11px;
    }
    .linger-pinned-jump:hover { text-decoration: underline; }
    .linger-pinned-body {
      flex: 1;
      overflow: auto;
      padding: 10px;
    }
  </style>
</head>
<body>
  <div class="linger-pinned-shell">
    <header class="linger-pinned-bar">
      <span class="linger-pinned-title">${safeTitle}</span>
      ${jumpMarkup}
    </header>
    <main class="linger-pinned-body">${card.htmlFragment}</main>
  </div>
</body>
</html>`;
}

// Manages up to 3 isolated, zero-preload floating Desktop windows for pinned
// live HTML cards. Every window executes inside an ephemeral partition with
// connect-src 'none' CSP, outbound request cancellation, zero browser
// permissions, denied popups, and a source-bound lingerx:// jump-back link.
export class PinnedCardWindowManager {
  readonly #cards = new Map<string, ManagedPinnedCard>();
  readonly #options: PinnedCardWindowManagerOptions;
  readonly #maxWindows: number;
  #session: PinnedCardSessionLike | undefined;
  #started = false;
  #stopping = false;

  constructor(options: PinnedCardWindowManagerOptions = {}) {
    this.#options = options;
    this.#maxWindows = Math.max(
      1,
      Math.min(
        MAX_PINNED_CARD_WINDOWS,
        options.maxWindows ?? MAX_PINNED_CARD_WINDOWS,
      ),
    );
  }

  start(): void {
    if (this.#started) return;
    this.#stopping = false;
    const ses = this.#resolveSession();
    ses.protocol.handle("app", (request) => this.#serve(request));
    ses.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
    ses.setPermissionCheckHandler(() => false);
    ses.webRequest.onBeforeRequest((details, callback) => {
      if (
        !checkDesktopSessionUrl(details.url, {
          source: "browser",
          kind: "pinned_card",
        })
      ) {
        callback({ cancel: true });
        return;
      }
      callback({ cancel: !isAllowedPinnedCardRequestUrl(details.url) });
    });
    ses.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: applyPinnedCardSecurityHeaders(
          details.responseHeaders,
        ),
      });
    });
    this.#started = true;
  }

  stop(): void {
    this.#stopping = true;
    this.closeAll();
    if (this.#started && this.#session) {
      this.#session.webRequest.onBeforeRequest(null);
      this.#session.webRequest.onHeadersReceived(null);
      this.#session.setPermissionRequestHandler(null);
      this.#session.setPermissionCheckHandler(null);
      this.#session.protocol.unhandle("app");
    }
    this.#started = false;
  }

  list(): DesktopPinnedCardState {
    return {
      maxWindows: this.#maxWindows,
      items: Array.from(this.#cards.values(), (card) => this.#toView(card)),
    };
  }

  setBackgroundColor(color: string): void {
    for (const card of this.#cards.values()) {
      if (!card.window.isDestroyed()) {
        card.window.setBackgroundColor(color);
      }
    }
  }

  async open(
    request: DesktopPinnedCardOpenRequest,
  ): Promise<DesktopPinnedCardOpenResult> {
    if (this.#stopping || !this.#started || this.#options.headless) {
      return this.#reject(
        "UNAVAILABLE",
        "Pinned card windows are unavailable in the current session",
      );
    }
    const hasStandaloneSource =
      request.sourceRoomId === "" && request.sourceMessageId === "";
    const hasLinkedSource =
      isValidPinnedCardId(request.sourceRoomId) &&
      isValidPinnedCardId(request.sourceMessageId);
    if (
      !isValidPinnedCardId(request.widgetId) ||
      (!hasStandaloneSource && !hasLinkedSource)
    ) {
      return this.#reject(
        "INVALID_PINNED_CARD",
        "widgetId must be a safe identifier and sourceRoomId/sourceMessageId must both be empty or safe identifiers",
      );
    }
    const title = sanitizeCardTitle(request.title);
    if (!title) {
      return this.#reject(
        "INVALID_PINNED_CARD",
        `title must be 1 to ${MAX_PINNED_CARD_TITLE_CHARS} characters without control characters`,
      );
    }
    const htmlCheck = validateHtmlFragment(request.htmlFragment);
    if (!htmlCheck.ok) {
      return this.#reject(htmlCheck.code, htmlCheck.message);
    }
    const sizePreset: PinnedCardSizePreset =
      request.sizePreset === undefined ? "compact" : request.sizePreset;
    if (!isValidSizePreset(sizePreset)) {
      return this.#reject(
        "INVALID_PINNED_CARD",
        "sizePreset must be compact, medium, or wide",
      );
    }
    const opacity = clampPinnedCardOpacity(request.opacity);
    const alwaysOnTop = request.alwaysOnTop ?? true;

    const existing = this.#cards.get(request.widgetId);
    if (existing && !existing.window.isDestroyed()) {
      existing.sourceRoomId = request.sourceRoomId;
      existing.sourceMessageId = request.sourceMessageId;
      existing.title = title;
      existing.htmlFragment = htmlCheck.html;
      existing.sizePreset = sizePreset;
      existing.opacity = opacity;
      existing.alwaysOnTop = alwaysOnTop;
      const dims = PINNED_CARD_DIMENSIONS[sizePreset];
      existing.window.setTitle(title);
      existing.window.setSize(dims.width, dims.height);
      existing.window.setOpacity(opacity);
      existing.window.setAlwaysOnTop(alwaysOnTop);
      await existing.window
        .loadURL(this.#cardUrl(request.widgetId))
        .catch(() => undefined);
      if (existing.window.isDestroyed() || this.#stopping) {
        if (this.#cards.get(request.widgetId)?.window === existing.window) {
          this.#cards.delete(request.widgetId);
          this.#notifyChanged();
        }
        return this.#reject(
          "UNAVAILABLE",
          "Pinned card window was closed before reload completed",
        );
      }
      existing.window.show();
      existing.window.focus();
      this.#notifyChanged();
      return {
        ok: true,
        card: this.#toView(existing),
        activeCount: this.#cards.size,
      };
    }
    if (existing) {
      this.#cards.delete(request.widgetId);
    }

    if (request.replaceWidgetId !== undefined) {
      if (
        !isValidPinnedCardId(request.replaceWidgetId) ||
        !this.#cards.has(request.replaceWidgetId)
      ) {
        return this.#reject(
          "REPLACE_TARGET_NOT_FOUND",
          "replaceWidgetId does not match an active pinned card window",
        );
      }
      this.#destroyCard(request.replaceWidgetId);
    } else if (this.#cards.size >= this.#maxWindows) {
      return this.#reject(
        "PINNED_CARD_LIMIT_REACHED",
        `At most ${this.#maxWindows} pinned card windows can be open at once`,
      );
    }

    const dims = PINNED_CARD_DIMENSIONS[sizePreset];
    const position = this.#nextPosition(dims.width, dims.height);
    const backgroundColor =
      this.#options.getBackgroundColor?.() ?? currentShellColors().content;
    const ses = this.#resolveSession();

    // Intentionally omit `preload` so untrusted widget markup has zero IPC
    // bridge or Node/Electron surface.
    const windowOptions: BrowserWindowConstructorOptions = {
      width: dims.width,
      height: dims.height,
      x: position.x,
      y: position.y,
      resizable: true,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop,
      show: false,
      title,
      backgroundColor,
      ...(process.platform === "darwin" ? {} : { autoHideMenuBar: true }),
      webPreferences: {
        session: ses as Session,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        spellcheck: false,
        disableBlinkFeatures: "Auxclick",
      },
    };
    const win = this.#createWindow(windowOptions);
    markTransientOverlayWindow(win);
    win.setOpacity(opacity);

    const managed: ManagedPinnedCard = {
      widgetId: request.widgetId,
      sourceRoomId: request.sourceRoomId,
      sourceMessageId: request.sourceMessageId,
      title,
      htmlFragment: htmlCheck.html,
      sizePreset,
      opacity,
      alwaysOnTop,
      window: win,
    };
    this.#cards.set(request.widgetId, managed);

    const contents = win.webContents;
    contents.on("will-navigate", (event, url) => {
      event.preventDefault();
      this.#handleDeepLink(request.widgetId, url);
    });
    contents.on("will-redirect", (event) => {
      event.preventDefault();
    });
    contents.on("will-attach-webview", (event) => {
      event.preventDefault();
    });
    contents.setWindowOpenHandler(({ url }) => {
      this.#handleDeepLink(request.widgetId, url);
      return { action: "deny" };
    });

    win.once("ready-to-show", () => {
      if (!win.isDestroyed()) {
        win.show();
      }
    });
    win.on("closed", () => {
      const current = this.#cards.get(request.widgetId);
      if (current?.window === win) {
        this.#cards.delete(request.widgetId);
        this.#notifyChanged();
      }
    });

    await win.loadURL(this.#cardUrl(request.widgetId)).catch(() => undefined);
    if (win.isDestroyed() || this.#stopping) {
      if (this.#cards.get(request.widgetId)?.window === win) {
        this.#cards.delete(request.widgetId);
        this.#notifyChanged();
      }
      return this.#reject(
        "UNAVAILABLE",
        "Pinned card window was closed before load completed",
      );
    }
    this.#notifyChanged();
    return {
      ok: true,
      card: this.#toView(managed),
      activeCount: this.#cards.size,
    };
  }

  async update(
    widgetId: string,
    patch: DesktopPinnedCardUpdatePatch,
  ): Promise<DesktopPinnedCardWindowView | null> {
    if (!isValidPinnedCardId(widgetId)) return null;
    const card = this.#cards.get(widgetId);
    if (!card || card.window.isDestroyed()) {
      this.#cards.delete(widgetId);
      return null;
    }
    let reload = false;
    if (patch.title !== undefined) {
      const title = sanitizeCardTitle(patch.title);
      if (!title) {
        throw new Error("Invalid pinned card title");
      }
      card.title = title;
      card.window.setTitle(title);
      reload = true;
    }
    if (patch.htmlFragment !== undefined) {
      const check = validateHtmlFragment(patch.htmlFragment);
      if (!check.ok) {
        throw new Error(check.message);
      }
      card.htmlFragment = check.html;
      reload = true;
    }
    if (patch.sizePreset !== undefined) {
      if (!isValidSizePreset(patch.sizePreset)) {
        throw new Error("Invalid pinned card sizePreset");
      }
      card.sizePreset = patch.sizePreset;
      const dims = PINNED_CARD_DIMENSIONS[patch.sizePreset];
      card.window.setSize(dims.width, dims.height);
    }
    if (patch.opacity !== undefined) {
      card.opacity = clampPinnedCardOpacity(patch.opacity);
      card.window.setOpacity(card.opacity);
    }
    if (patch.alwaysOnTop !== undefined) {
      card.alwaysOnTop = Boolean(patch.alwaysOnTop);
      card.window.setAlwaysOnTop(card.alwaysOnTop);
    }
    if (reload) {
      await card.window
        .loadURL(this.#cardUrl(card.widgetId))
        .catch(() => undefined);
      if (card.window.isDestroyed() || this.#stopping) {
        if (this.#cards.get(widgetId)?.window === card.window) {
          this.#cards.delete(widgetId);
          this.#notifyChanged();
        }
        return null;
      }
    }
    this.#notifyChanged();
    return this.#toView(card);
  }

  close(widgetId: string): boolean {
    if (!isValidPinnedCardId(widgetId)) return false;
    const removed = this.#destroyCard(widgetId);
    if (removed) this.#notifyChanged();
    return removed;
  }

  closeAll(): number {
    const ids = Array.from(this.#cards.keys());
    let closed = 0;
    for (const id of ids) {
      if (this.#destroyCard(id)) closed += 1;
    }
    if (closed > 0 && !this.#stopping) {
      this.#notifyChanged();
    }
    return closed;
  }

  #destroyCard(widgetId: string): boolean {
    const card = this.#cards.get(widgetId);
    if (!card) return false;
    this.#cards.delete(widgetId);
    if (!card.window.isDestroyed()) {
      card.window.destroy();
    }
    return true;
  }

  #serve(request: Request): Response {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: this.#baseHeaders("text/plain; charset=utf-8"),
      });
    }
    if (!isAllowedPinnedCardRequestUrl(request.url)) {
      return new Response("Not Found", {
        status: 404,
        headers: this.#baseHeaders("text/plain; charset=utf-8"),
      });
    }
    const parsed = new URL(request.url);
    const widgetId = parsed.pathname.split("/").filter(Boolean)[0] ?? "";
    const card = this.#cards.get(widgetId);
    if (!card) {
      return new Response("Not Found", {
        status: 404,
        headers: this.#baseHeaders("text/plain; charset=utf-8"),
      });
    }
    const language = this.#options.getLanguage?.() ?? SOURCE_LANGUAGE;
    return new Response(buildPinnedCardDocument(card, language), {
      status: 200,
      headers: this.#baseHeaders("text/html; charset=utf-8"),
    });
  }

  #baseHeaders(contentType: string): Record<string, string> {
    return {
      "Content-Type": contentType,
      "Content-Security-Policy": PINNED_CARD_CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    };
  }

  #handleDeepLink(widgetId: string, rawUrl: string): void {
    const card = this.#cards.get(widgetId);
    if (!card || !card.sourceRoomId || !card.sourceMessageId) return;
    const target = parsePinnedCardDeepLink(rawUrl);
    if (!target) return;
    // Bind jump-back strictly to the widget's own pinned Room & Message so
    // untrusted fragment markup cannot redirect the user elsewhere.
    if (
      target.roomId !== card.sourceRoomId ||
      target.messageId !== card.sourceMessageId
    ) {
      return;
    }
    this.#options.onOpenSource?.(target);
  }

  #cardUrl(widgetId: string): string {
    return `${PINNED_CARD_ORIGIN}/${encodeURIComponent(widgetId)}`;
  }

  #nextPosition(
    width: number,
    height: number,
  ): { readonly x: number; readonly y: number } {
    const area = this.#options.getWorkArea?.() ??
      screen.getPrimaryDisplay().workArea ?? {
        x: 0,
        y: 0,
        width: 1280,
        height: 800,
      };
    const slot = this.#cards.size;
    const x = Math.max(
      area.x + WINDOW_MARGIN_PX,
      area.x + area.width - width - WINDOW_MARGIN_PX - slot * CASCADE_STEP_PX,
    );
    const y = Math.min(
      Math.max(area.y + WINDOW_MARGIN_PX, area.y + area.height - height),
      area.y + WINDOW_MARGIN_PX + slot * CASCADE_STEP_PX,
    );
    return { x, y };
  }

  #resolveSession(): PinnedCardSessionLike {
    if (!this.#session) {
      this.#session =
        this.#options.getSession?.() ??
        session.fromPartition(PINNED_CARD_PARTITION, { cache: false });
    }
    return this.#session;
  }

  #createWindow(
    options: BrowserWindowConstructorOptions,
  ): PinnedCardWindowHandle {
    if (this.#options.createWindow) {
      return this.#options.createWindow(options);
    }
    return new BrowserWindow(options);
  }

  #toView(card: ManagedPinnedCard): DesktopPinnedCardWindowView {
    return {
      widgetId: card.widgetId,
      sourceRoomId: card.sourceRoomId,
      sourceMessageId: card.sourceMessageId,
      title: card.title,
      sizePreset: card.sizePreset,
      opacity: card.opacity,
      alwaysOnTop: card.alwaysOnTop,
    };
  }

  #notifyChanged(): void {
    this.#options.onChange?.(this.list());
  }

  #reject(
    code: Extract<DesktopPinnedCardOpenResult, { ok: false }>["code"],
    message: string,
  ): DesktopPinnedCardOpenResult {
    return {
      ok: false,
      code,
      message,
      maxWindows: this.#maxWindows,
      activeIds: Array.from(this.#cards.keys()),
    };
  }
}

export interface DesktopPinnedCardsHost {
  list(): DesktopPinnedCardState;
  open(
    request: DesktopPinnedCardOpenRequest,
  ): Promise<DesktopPinnedCardOpenResult>;
  update(
    widgetId: string,
    patch: DesktopPinnedCardUpdatePatch,
  ): Promise<DesktopPinnedCardWindowView | null>;
  close(widgetId: string): boolean;
  closeAll(): number;
}

// Desktop ModuleHost wrapper owning the PinnedCardWindowManager lifecycle and
// routing verified source jump-back links back to the primary app window.
export class PinnedCardsModule implements Module, DesktopPinnedCardsHost {
  readonly name = "PinnedCards";
  readonly dependsOn = ["Config", "Language", "WindowManager"];
  #manager: PinnedCardWindowManager | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  async start(ctx: ModuleContext): Promise<void> {
    const language = ctx.get<LanguageModule>("Language");
    const windows = ctx.get<WindowManagerModule>("WindowManager");
    const manager = new PinnedCardWindowManager({
      headless: headlessDisplay(),
      getLanguage: () => language.current(),
      onOpenSource: ({ roomId, messageId }) => {
        const tenantId = ctx.config.get().tenantId;
        if (!tenantId) return;
        const targetPath = `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}?message=${encodeURIComponent(messageId)}`;
        windows.show();
        windows.navigate(targetPath);
      },
      onChange: () => {
        ctx.bus.emit("pinned-cards.changed");
      },
    });
    manager.start();
    this.#manager = manager;
    this.#unsubscribe.push(
      onShellThemeChange((colors) => {
        manager.setBackgroundColor(colors.content);
      }),
    );
  }

  async stop(): Promise<void> {
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#manager?.stop();
    this.#manager = undefined;
  }

  list(): DesktopPinnedCardState {
    return (
      this.#manager?.list() ?? {
        maxWindows: MAX_PINNED_CARD_WINDOWS,
        items: [],
      }
    );
  }

  open(
    request: DesktopPinnedCardOpenRequest,
  ): Promise<DesktopPinnedCardOpenResult> {
    if (!this.#manager) {
      return Promise.resolve({
        ok: false,
        code: "UNAVAILABLE",
        message: "Pinned card manager is not running",
        maxWindows: MAX_PINNED_CARD_WINDOWS,
        activeIds: [],
      });
    }
    return this.#manager.open(request);
  }

  update(
    widgetId: string,
    patch: DesktopPinnedCardUpdatePatch,
  ): Promise<DesktopPinnedCardWindowView | null> {
    if (!this.#manager) return Promise.resolve(null);
    return this.#manager.update(widgetId, patch);
  }

  close(widgetId: string): boolean {
    return this.#manager?.close(widgetId) ?? false;
  }

  closeAll(): number {
    return this.#manager?.closeAll() ?? 0;
  }
}

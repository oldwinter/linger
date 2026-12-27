import {
  WebContentsView,
  app,
  ipcMain,
  nativeImage,
  session,
  type BaseWindow,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type Session,
  type WebContents,
} from "electron";

import {
  IPC,
  type PreviewCommand,
  type PreviewLoadError,
  type PreviewLoadErrorKind,
  type PreviewViewState,
} from "../shared/api.js";
import {
  DEFAULT_BROWSER_ENV_ID,
  PREVIEW_PARTITION,
  clearAllInPreviewSession,
  clearSiteInPreviewSession,
  configurePreviewSessionSecurity,
  hostMatchesManagedDomain,
  importManualCookiesToSession,
  normalizeBrowserEnvId,
  previewPartitionForEnv,
} from "./browser-environments-lingerx.js";
import {
  LocalImageQueue,
  previewLocalImage,
} from "./local-image-preview-lingerx.js";
import { hasControlChars, sameOrigin } from "./navigation.js";
import { checkDesktopSessionUrl } from "./airgap-guard.js";

export { PREVIEW_PARTITION };
// A page asks for at most this many views; each is a renderer process.
const MAX_VIEWS = 8;
// Script popups, such as a sign-in window, one view may have open at once.
const MAX_POPUPS = 2;
// A view whose renderer died reloads once in this window, not in a loop.
const CRASH_RELOAD_MS = 10_000;
// Safe native compositor rectangle bounds for preview views.
const MAX_BOUND_SIZE = 16_384;
const MIN_BOUND_COORD = -16_384;
const MAX_BOUND_COORD = 32_768;
const COMMANDS = new Set<PreviewCommand>(["back", "forward", "reload"]);

export interface PreviewViewsHost {
  window(): BaseWindow | undefined;
  // The view holding the Linger page.
  content(): WebContentsView | undefined;
  serverUrl(): string | undefined;
  workspaceRoots?(): readonly string[];
  warn(event: string, fields: Record<string, unknown>): void;
}

interface Preview {
  readonly envId: string;
  readonly view: WebContentsView;
  readonly webContents: WebContents;
  readonly popups: Map<BrowserWindow, WebContents>;
  readonly cleanup: (() => void)[];
  destroyed: boolean;
  requestedUrl?: string;
  loading: boolean;
  error: PreviewLoadError | null;
  crashedAt?: number;
}

/**
 * Removes Electron and Linger/LingerX app product tokens from the preview
 * session's User-Agent so external sites see a standard desktop Chrome signature.
 */
export function sanitizePreviewUserAgent(userAgent: string): string {
  return userAgent
    .replace(
      /\s+(?:@linger\/desktop|LingerX?(?:(?:\s|%20|-)[A-Za-z0-9._-]+)?|Electron)\/[^\s]+/gi,
      "",
    )
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Classifies Chromium net error codes from `did-fail-load` for friendly UI copy. */
export function classifyPreviewLoadError(
  code: number,
  description = "",
): PreviewLoadErrorKind {
  const upper = description.toUpperCase();
  if (
    code === -105 ||
    code === -137 ||
    upper.includes("NAME_NOT_RESOLVED") ||
    upper.includes("NAME_RESOLUTION_FAILED")
  ) {
    return "dns";
  }
  if (
    (code <= -200 && code >= -299) ||
    code === -107 ||
    code === -113 ||
    code === -117 ||
    code === -126 ||
    upper.includes("CERT_") ||
    upper.includes("SSL_")
  ) {
    return "certificate";
  }
  if (code === -7 || code === -118 || upper.includes("TIMED_OUT")) {
    return "timeout";
  }
  if (
    code === -21 ||
    code === -100 ||
    code === -101 ||
    code === -102 ||
    code === -106 ||
    code === -109 ||
    code === -111 ||
    code === -130 ||
    upper.includes("INTERNET_DISCONNECTED") ||
    upper.includes("CONNECTION_") ||
    upper.includes("ADDRESS_UNREACHABLE") ||
    upper.includes("NETWORK_")
  ) {
    return "network";
  }
  return "unknown";
}

/** An http or https URL without credentials or control chars, as a view may load. */
export function previewUrl(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 8192 ||
    hasControlChars(value)
  )
    return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

let decoderSession: Session | undefined;
let decoderBusy = false;

function ensureDecoderSession(): Session {
  if (decoderSession) return decoderSession;
  const target = session.fromPartition("glance-decoder");
  target.setPermissionRequestHandler((_contents, _permission, done) =>
    done(false),
  );
  target.setPermissionCheckHandler(() => false);
  target.setDevicePermissionHandler(() => false);
  target.setDisplayMediaRequestHandler((_request, done) => done({}));
  target.webRequest.onBeforeRequest(({ url }, done) => {
    done({ cancel: !url.startsWith("data:") });
  });
  decoderSession = target;
  return target;
}

// Page scripts are disabled. Only this fixed isolated-world operation receives
// the verified GIF/WebP bytes. NativeImage handles PNG and JPEG directly.
async function decodePreviewImage(
  signal: AbortSignal,
  data: Buffer,
  type: "png" | "jpeg" | "webp" | "gif",
  maxEdge: number,
) {
  signal.throwIfAborted();
  if (type === "png" || type === "jpeg")
    return nativeImage.createFromBuffer(data);
  // Electron close() is asynchronous. Never overlap a previous view that's
  // still tearing down, even if its owner was unregistered and replaced.
  if (decoderBusy) throw new Error("Decoder closing");
  const { webContents } = new WebContentsView({
    webPreferences: {
      session: ensureDecoderSession(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
      webviewTag: false,
    },
  });
  decoderBusy = true;
  const closed = new Promise<void>((resolve) => {
    webContents.once("destroyed", () => {
      decoderBusy = false;
      resolve();
    });
  });
  const prevent = (event: Electron.Event) => event.preventDefault();
  let cancel!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error("Decoder stopped"));
  });
  const deadline = setTimeout(cancel, 5000);
  signal.addEventListener("abort", cancel, { once: true });
  webContents.on("will-navigate", prevent);
  webContents.once("destroyed", cancel);
  webContents.once("render-process-gone", cancel);
  try {
    webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const document =
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; base-uri 'none'; form-action 'none'\">";
    await Promise.race([
      webContents.loadURL("data:text/html," + encodeURIComponent(document)),
      stopped,
    ]);
    signal.throwIfAborted();
    const code = `(async () => {
      const image = await createImageBitmap(new Blob([Uint8Array.fromBase64("${data.toString("base64")}")],{type:"image/${type}"}));
      try {
        const canvas = document.createElement("canvas");
        const ratio = Math.min(1, ${maxEdge} / Math.max(image.width, image.height));
        canvas.width = Math.max(1, Math.round(image.width * ratio));
        canvas.height = Math.max(1, Math.round(image.height * ratio));
        canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL();
      } finally {
        image.close();
      }
    })()`;
    const png: string = await Promise.race([
      webContents.executeJavaScriptInIsolatedWorld(1001, [{ code }]),
      stopped,
    ]);
    return nativeImage.createFromDataURL(png);
  } finally {
    try {
      webContents.removeListener("destroyed", cancel);
      if (!webContents.isDestroyed()) webContents.close();
      await Promise.race([closed, stopped]);
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener("abort", cancel);
      webContents.removeListener("will-navigate", prevent);
      webContents.removeListener("render-process-gone", cancel);
    }
  }
}

function previewId(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !hasControlChars(value)
    ? value
    : undefined;
}

/**
 * The page's CSS pixel rectangle in the window's coordinates: offset by where
 * the page's view sits and scaled by its zoom.
 */
export function windowBounds(
  value: unknown,
  page: { x: number; y: number },
  zoom: number,
): Electron.Rectangle | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { x, y, width, height } = value as Record<string, unknown>;
  const numbers = [x, y, width, height];
  if (!numbers.every((n) => typeof n === "number" && Number.isFinite(n)))
    return undefined;
  const [left, top, w, h] = numbers as [number, number, number, number];
  if (w < 0 || h < 0 || w > MAX_BOUND_SIZE || h > MAX_BOUND_SIZE)
    return undefined;
  if (
    left < MIN_BOUND_COORD ||
    left > MAX_BOUND_COORD ||
    top < MIN_BOUND_COORD ||
    top > MAX_BOUND_COORD
  ) {
    return undefined;
  }
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const scaled = {
    x: Math.round(page.x + left * scale),
    y: Math.round(page.y + top * scale),
    width: Math.round(w * scale),
    height: Math.round(h * scale),
  };
  if (
    scaled.width < 0 ||
    scaled.height < 0 ||
    scaled.width > MAX_BOUND_SIZE ||
    scaled.height > MAX_BOUND_SIZE ||
    scaled.x < MIN_BOUND_COORD ||
    scaled.x > MAX_BOUND_COORD ||
    scaled.y < MIN_BOUND_COORD ||
    scaled.y > MAX_BOUND_COORD
  ) {
    return undefined;
  }
  return scaled;
}

const previewSessions = new Map<string, Session>();

/**
 * Thin Electron host adapter returning the hardened Session for an isolated
 * preview environment partition (`persist:linger-preview` for default,
 * `persist:linger-preview-env-<id>` for custom environments). Never probes
 * `safeStorage`, never reads external browsers, and does not rely on a global
 * `--use-mock-keychain` flag on the Electron main process.
 */
export function ensurePreviewSessionForEnv(rawEnvId?: unknown): Session {
  const partition = previewPartitionForEnv(rawEnvId);
  const cached = previewSessions.get(partition);
  if (cached) return cached;
  const target = configurePreviewSessionSecurity(
    session.fromPartition(partition),
    (url) =>
      checkDesktopSessionUrl(url, { source: "browser", kind: "preview" }),
  );
  if (
    typeof target.getUserAgent === "function" &&
    typeof target.setUserAgent === "function"
  ) {
    const cleaned = sanitizePreviewUserAgent(target.getUserAgent());
    if (cleaned) target.setUserAgent(cleaned);
  }
  previewSessions.set(partition, target);
  return target;
}

/** Clears the in-process preview partition cache (used by unit tests). */
export function resetPreviewSessionsForTests(): void {
  previewSessions.clear();
}

/**
 * Writes validated single-domain cookies into the Electron preview partition
 * belonging strictly to rawEnvId.
 */
export async function importManualCookiesToPreviewPartition(
  rawEnvId: string,
  targetDomain: string,
  rawText: string,
): Promise<number> {
  if (typeof session?.fromPartition !== "function") return 0;
  return importManualCookiesToSession(
    ensurePreviewSessionForEnv(rawEnvId),
    targetDomain,
    rawText,
  );
}

/**
 * Clears cookies and origin storage for one website domain inside the target
 * isolated preview partition without affecting other sites or environments,
 * also covering active preview/popup subdomain origins loaded in that env.
 */
export async function clearPreviewSiteInEnv(
  rawEnvId: string | undefined,
  rawDomain: string,
): Promise<void> {
  if (typeof session?.fromPartition !== "function") return;
  const envId = normalizeBrowserEnvId(rawEnvId, true) ?? DEFAULT_BROWSER_ENV_ID;
  const activeOrigins: string[] = [];
  for (const registry of activePreviewRegistries) {
    activeOrigins.push(...registry.getActiveOriginsForEnv(envId, rawDomain));
  }
  return clearSiteInPreviewSession(
    ensurePreviewSessionForEnv(envId),
    rawDomain,
    activeOrigins,
  );
}

/**
 * Wipes all storage and HTTP cache for an isolated preview partition. Hard
 * refuses clearing the built-in default partition unless allowDefault is set.
 */
export async function clearPreviewPartitionForEnv(
  rawEnvId: string,
  options?: { readonly allowDefault?: boolean },
): Promise<void> {
  const envId = normalizeBrowserEnvId(rawEnvId, Boolean(options?.allowDefault));
  if (!envId) {
    throw new Error("Cannot clear the protected default preview partition");
  }
  if (typeof session?.fromPartition !== "function") return;
  return clearAllInPreviewSession(ensurePreviewSessionForEnv(envId));
}

function applyPreviewUserAgent(contents: WebContents, target: Session): void {
  if (typeof contents.setUserAgent !== "function") return;
  const raw =
    typeof contents.getUserAgent === "function"
      ? contents.getUserAgent()
      : typeof target.getUserAgent === "function"
        ? target.getUserAgent()
        : "";
  const cleaned = sanitizePreviewUserAgent(raw);
  if (cleaned) contents.setUserAgent(cleaned);
}

function previewWebPreferences(
  targetSession: Session = ensurePreviewSessionForEnv(DEFAULT_BROWSER_ENV_ID),
): Electron.WebPreferences {
  return {
    session: targetSession,
    zoomMode: "isolated",
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    safeDialogs: true,
    webviewTag: false,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
  };
}

function isAllowedPreviewSubframeUrl(value: unknown): boolean {
  if (typeof value !== "string" || hasControlChars(value)) return false;
  const lower = value.trim().toLowerCase();
  if (lower === "about:blank" || lower === "about:srcdoc") return true;
  return previewUrl(value) !== undefined;
}

/** A page, view or popup may load only http and https and cannot block unload. */
function keepToWeb(contents: WebContents): () => void {
  const allowWeb = (event: { preventDefault(): void }, url: string) => {
    if (
      !previewUrl(url) ||
      !checkDesktopSessionUrl(url, { source: "browser", kind: "preview" })
    ) {
      event.preventDefault();
    }
  };
  const onWillNavigate = (
    event: Electron.Event & { url?: string },
    url: string,
  ) => allowWeb(event, typeof url === "string" ? url : (event.url ?? ""));
  const onWillRedirect = (event: Electron.Event & { url: string }) =>
    allowWeb(event, event.url);
  const onWillFrameNavigate = (
    event: Electron.Event & { isMainFrame: boolean; url: string },
  ) => {
    if (event.isMainFrame) {
      allowWeb(event, event.url);
    } else if (!isAllowedPreviewSubframeUrl(event.url)) {
      event.preventDefault();
    }
  };
  const onWillAttachWebview = (event: Electron.Event) => event.preventDefault();
  const onWillPreventUnload = (event: Electron.Event) => event.preventDefault();

  contents.on("will-navigate", onWillNavigate);
  contents.on("will-redirect", onWillRedirect);
  contents.on("will-frame-navigate", onWillFrameNavigate);
  contents.on("will-attach-webview", onWillAttachWebview);
  contents.on("will-prevent-unload", onWillPreventUnload);

  return () => {
    if (contents.isDestroyed()) return;
    contents.removeListener("will-navigate", onWillNavigate);
    contents.removeListener("will-redirect", onWillRedirect);
    contents.removeListener("will-frame-navigate", onWillFrameNavigate);
    contents.removeListener("will-attach-webview", onWillAttachWebview);
    contents.removeListener("will-prevent-unload", onWillPreventUnload);
  };
}

const activePreviewRegistries = new Set<PreviewViews>();

/** Returns an active isolated preview WebContents across open windows. */
export function getActivePreviewWebContents(
  id?: string,
): { readonly id: string; readonly webContents: WebContents } | null {
  const list = [...activePreviewRegistries];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const found = list[i]!.getWebContents(id);
    if (found) return found;
  }
  return null;
}

/** Closes all open preview views and popups belonging to a deleted environment. */
export function closePreviewViewsForEnv(envId: string): void {
  for (const registry of activePreviewRegistries) {
    registry.closeByEnv(envId);
  }
}

/**
 * The link preview panel's native views. The Linger page lays each one over
 * its panel and hides it while a menu or dialog covers the panel. The page
 * learns each view's address and history, never its content.
 */
export class PreviewViews {
  readonly #host: PreviewViewsHost;
  readonly #images = new LocalImageQueue();
  readonly #previews = new Map<string, Preview>();
  readonly #watchedWindows = new WeakSet<BaseWindow>();

  constructor(host: PreviewViewsHost) {
    this.#host = host;
  }

  /** Registers the preload API handlers; returns their removal. */
  register(): () => void {
    activePreviewRegistries.add(this);
    const handle = (
      channel: string,
      run: (id: string, ...args: unknown[]) => unknown,
    ): void => {
      ipcMain.handle(channel, (event, id: unknown, ...args: unknown[]) => {
        const valid = previewId(id);
        if (!valid || !this.#fromPage(event)) throw new Error("Not allowed");
        return run(valid, ...args);
      });
    };
    ipcMain.handle(IPC.previewLocalImage, (event, rawPath: unknown) => {
      if (!this.#fromPage(event)) return { ok: false };
      if (typeof rawPath !== "string" || rawPath.length > 4096)
        return { ok: false };
      return this.#images.request(async (signal) => {
        app.once("before-quit", this.#images.cancel);
        try {
          return await previewLocalImage(
            rawPath,
            this.#host.workspaceRoots?.() ?? [],
            (data, type, edge) => decodePreviewImage(signal, data, type, edge),
          );
        } finally {
          app.removeListener("before-quit", this.#images.cancel);
        }
      });
    });
    handle(IPC.previewSetZoom, (id, factor) => this.#setZoom(id, factor));
    handle(IPC.previewOpen, (id, url, envId) => this.#open(id, url, envId));
    handle(IPC.previewPlace, (id, bounds) => this.#place(id, bounds));
    handle(IPC.previewHide, (id) => this.#hide(id));
    handle(IPC.previewCommand, (id, command) => this.#command(id, command));
    handle(IPC.previewClose, (id) => this.#close(id));
    return () => {
      for (const channel of [
        IPC.previewLocalImage,
        IPC.previewSetZoom,
        IPC.previewOpen,
        IPC.previewPlace,
        IPC.previewHide,
        IPC.previewCommand,
        IPC.previewClose,
      ])
        ipcMain.removeHandler(channel);
      activePreviewRegistries.delete(this);
      this.closeAll();
    };
  }

  /** The page that owns the views navigated away or its window closed. */
  closeAll(): void {
    this.#images.cancel();
    for (const id of [...this.#previews.keys()]) this.#close(id);
  }

  /** Closes every open preview view bound to the given environment ID. */
  closeByEnv(rawEnvId: string): void {
    const envId = normalizeBrowserEnvId(rawEnvId, true);
    if (!envId) return;
    for (const [id, preview] of [...this.#previews.entries()]) {
      if (preview.envId === envId) {
        this.#close(id);
      }
    }
  }

  /** Collects active preview and popup origins matching domain inside envId. */
  getActiveOriginsForEnv(rawEnvId: string, rawDomain: string): string[] {
    const envId = normalizeBrowserEnvId(rawEnvId, true);
    if (!envId) return [];
    const origins = new Set<string>();
    const collect = (contents: WebContents | undefined) => {
      if (!contents || contents.isDestroyed()) return;
      const url = previewUrl(contents.getURL());
      if (!url) return;
      try {
        const parsed = new URL(url);
        if (hostMatchesManagedDomain(parsed.hostname, rawDomain)) {
          origins.add(parsed.origin);
        }
      } catch {
        // Ignore unparseable URLs.
      }
    };
    for (const preview of this.#previews.values()) {
      if (preview.envId !== envId) continue;
      if (!preview.destroyed) collect(preview.webContents);
      for (const [popup, popupContents] of preview.popups) {
        if (!popup.isDestroyed()) collect(popupContents);
      }
    }
    return [...origins];
  }

  /** Returns the active preview WebContents (matching id when given, or most recent). */
  getWebContents(
    id?: string,
  ): { readonly id: string; readonly webContents: WebContents } | null {
    if (id) {
      const matched = this.#previews.get(id);
      if (matched && !this.#isPreviewDestroyed(matched)) {
        return { id, webContents: matched.webContents };
      }
      return null;
    }
    const entries = [...this.#previews.entries()];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [entryId, preview] = entries[i]!;
      if (!this.#isPreviewDestroyed(preview)) {
        return { id: entryId, webContents: preview.webContents };
      }
    }
    return null;
  }

  #isPreviewDestroyed(preview: Preview): boolean {
    return preview.destroyed || preview.webContents.isDestroyed();
  }

  #fromPage(event: IpcMainInvokeEvent): boolean {
    const contents = this.#host.content()?.webContents;
    const server = this.#host.serverUrl();
    const frameOrigin = event.senderFrame?.origin;
    return Boolean(
      contents &&
      server &&
      !contents.isDestroyed() &&
      contents.mainFrame &&
      event.sender === contents &&
      event.senderFrame === contents.mainFrame &&
      sameOrigin(contents.getURL(), server) &&
      (typeof frameOrigin !== "string" || sameOrigin(frameOrigin, server)),
    );
  }

  #watchWindowClose(window: BaseWindow): void {
    if (this.#watchedWindows.has(window)) return;
    if (typeof window.once === "function") {
      this.#watchedWindows.add(window);
      window.once("closed", () => this.closeAll());
    }
  }

  #open(id: string, value: unknown, rawEnvId?: unknown): void {
    const url = previewUrl(value);
    if (!url) throw new Error("Invalid preview URL");
    const envId = normalizeBrowserEnvId(rawEnvId, true);
    if (!envId) throw new Error("Invalid browser environment ID");
    let preview = this.#previews.get(id);
    if (preview) {
      const destroyed = this.#isPreviewDestroyed(preview);
      if (destroyed || preview.envId !== envId) {
        this.#close(id, destroyed);
        preview = undefined;
      }
    }
    if (!preview) {
      const window = this.#host.window();
      if (!window || window.isDestroyed()) throw new Error("No window");
      if (this.#previews.size >= MAX_VIEWS)
        throw new Error("Too many previews");
      const targetSession = ensurePreviewSessionForEnv(envId);
      const view = new WebContentsView({
        webPreferences: previewWebPreferences(targetSession),
      });
      // Capture WebContents once at creation time so destroyed-path teardown
      // never re-reads the native `view.webContents` getter after destruction.
      const viewContents = view.webContents;
      try {
        applyPreviewUserAgent(viewContents, targetSession);
        view.setBackgroundColor("#ffffff");
        view.setVisible(false);
        window.contentView.addChildView(view);
      } catch (error) {
        if (!viewContents.isDestroyed()) viewContents.close();
        throw error;
      }
      this.#watchWindowClose(window);
      preview = {
        envId,
        view,
        webContents: viewContents,
        popups: new Map(),
        cleanup: [],
        destroyed: false,
        loading: false,
        error: null,
      };
      this.#previews.set(id, preview);
      this.#guard(id, preview);
    }
    this.#load(id, preview, url);
  }

  #place(id: string, value: unknown): void {
    const preview = this.#previews.get(id);
    const page = this.#host.content();
    if (!preview || !page || this.#isPreviewDestroyed(preview)) return;
    const view = preview.view;
    if (preview.error) {
      view.setVisible(false);
      return;
    }
    const bounds = windowBounds(
      value,
      page.getBounds(),
      page.webContents.getZoomFactor(),
    );
    if (!bounds) throw new Error("Invalid bounds");
    view.setBounds(bounds);
    view.setVisible(true);
  }

  #hide(id: string): void {
    const preview = this.#previews.get(id);
    if (!preview || this.#isPreviewDestroyed(preview)) return;
    preview.view.setVisible(false);
  }

  #setZoom(id: string, factor: unknown): void {
    if (typeof factor !== "number" || !Number.isFinite(factor))
      throw new Error("Invalid zoom factor");
    const preview = this.#previews.get(id);
    if (!preview || this.#isPreviewDestroyed(preview)) return;
    preview.webContents.setZoomFactor(Math.min(3, Math.max(0.5, factor)));
    this.#report(id, preview);
  }

  #command(id: string, value: unknown): void {
    const preview = this.#previews.get(id);
    if (
      !preview ||
      this.#isPreviewDestroyed(preview) ||
      !COMMANDS.has(value as PreviewCommand)
    )
      return;
    const contents = preview.webContents;
    const history = contents.navigationHistory;
    switch (value as PreviewCommand) {
      case "back":
        if (history.canGoBack()) history.goBack();
        break;
      case "forward":
        if (history.canGoForward()) history.goForward();
        break;
      case "reload": {
        const retryUrl =
          preview.error?.url ||
          (!previewUrl(contents.getURL()) ? preview.requestedUrl : undefined);
        if (retryUrl) {
          this.#load(id, preview, retryUrl);
          return;
        }
        preview.error = null;
        preview.loading = true;
        this.#report(id, preview);
        contents.reload();
        break;
      }
    }
  }

  #close(id: string, alreadyDestroyed = false): void {
    const preview = this.#previews.get(id);
    if (!preview) return;
    if (alreadyDestroyed) {
      preview.destroyed = true;
    }
    this.#previews.delete(id);
    for (const off of preview.cleanup.splice(0)) off();
    const popups = [...preview.popups.keys()];
    preview.popups.clear();
    for (const popup of popups) if (!popup.isDestroyed()) popup.close();
    const window = this.#host.window();
    if (window && !window.isDestroyed())
      window.contentView.removeChildView(preview.view);
    if (!preview.destroyed && !preview.webContents.isDestroyed())
      preview.webContents.close();
  }

  #load(id: string, preview: Preview, url: string): void {
    if (this.#isPreviewDestroyed(preview)) return;
    preview.requestedUrl = url;
    preview.error = null;
    preview.loading = true;
    this.#report(id, preview);
    preview.webContents.loadURL(url).catch(() => {
      // did-fail-load reports non-aborted load failures to the page.
    });
  }

  // Links that ask for a new tab load in place. Only script popups, such as
  // a sign-in window, open a window: at most MAX_POPUPS, titled with their
  // site so a page cannot pass one off as Linger, and closed with the view.
  #guard(id: string, preview: Preview): void {
    const contents = preview.webContents;
    const cleanupWeb = keepToWeb(contents);
    preview.cleanup.push(() => {
      if (!preview.destroyed) cleanupWeb();
    });
    void contents.setVisualZoomLevelLimits?.(1, 3).catch(() => {
      this.#host.warn("preview.visual_zoom_unavailable", {});
    });
    const onInput = (event: Electron.Event, input: Electron.Input) => {
      if (
        input.type !== "keyDown" ||
        !(input.control || input.meta) ||
        input.alt
      )
        return;
      const delta =
        input.key === "-" ? -1 : input.key === "+" || input.key === "=" ? 1 : 0;
      if (!delta && input.key !== "0") return;
      event.preventDefault();
      this.#setZoom(
        id,
        delta ? Math.round(contents.getZoomFactor() * 10 + delta) / 10 : 1,
      );
    };
    contents.on("before-input-event", onInput);
    preview.cleanup.push(() => {
      if (!preview.destroyed && !contents.isDestroyed()) {
        contents.removeListener("before-input-event", onInput);
      }
    });
    contents.setWindowOpenHandler((details) => {
      if (this.#previews.get(id) !== preview) return { action: "deny" };
      const url = previewUrl(details.url);
      if (!url) return { action: "deny" };
      if (details.disposition !== "new-window") {
        this.#load(id, preview, url);
        return { action: "deny" };
      }
      const window = this.#host.window();
      if (preview.popups.size >= MAX_POPUPS || !window || window.isDestroyed())
        return { action: "deny" };
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 520,
          height: 720,
          autoHideMenuBar: true,
          parent: window,
          title: new URL(url).host,
          webPreferences: previewWebPreferences(
            ensurePreviewSessionForEnv(preview.envId),
          ),
        },
      };
    });
    // Kept attached even after close/destroy so late orphaned popups created in
    // the same tick are closed immediately rather than leaking.
    contents.on("did-create-window", (popup) => {
      if (
        popup.isDestroyed() ||
        this.#previews.get(id) !== preview ||
        preview.popups.size >= MAX_POPUPS
      ) {
        if (!popup.isDestroyed()) popup.close();
        return;
      }
      // Capture WebContents before `closed` fires: Electron throws
      // `TypeError: Object has been destroyed` if `popup.webContents` is read
      // after the BrowserWindow closes.
      const popupContents = popup.webContents;
      preview.popups.set(popup, popupContents);
      applyPreviewUserAgent(
        popupContents,
        ensurePreviewSessionForEnv(preview.envId),
      );
      const cleanupPopupWeb = keepToWeb(popupContents);
      popupContents.setWindowOpenHandler(() => ({ action: "deny" }));
      const titleWithHost = () => {
        if (popup.isDestroyed() || popupContents.isDestroyed()) return;
        const host = previewUrl(popupContents.getURL());
        if (host) popup.setTitle(new URL(host).host);
      };
      const preventTitle = (event: Electron.Event) => event.preventDefault();
      popup.on("page-title-updated", preventTitle);
      popupContents.on("did-navigate", titleWithHost);
      popupContents.on("did-redirect-navigation", titleWithHost);
      popup.once("closed", () => {
        preview.popups.delete(popup);
        if (!popup.isDestroyed()) {
          popup.removeListener("page-title-updated", preventTitle);
        }
        if (!popupContents.isDestroyed()) {
          cleanupPopupWeb();
          popupContents.removeListener("did-navigate", titleWithHost);
          popupContents.removeListener(
            "did-redirect-navigation",
            titleWithHost,
          );
        }
      });
    });
    const onDestroyed = () => {
      preview.destroyed = true;
      if (this.#previews.get(id) === preview) {
        this.#close(id, true);
      }
    };
    contents.once("destroyed", onDestroyed);
    const onDidStartNavigation = (
      _event: Electron.Event,
      url: string,
      _isInPlace: boolean,
      isMainFrame: boolean,
    ) => {
      if (this.#previews.get(id) !== preview || !isMainFrame) return;
      const nextUrl = previewUrl(url);
      if (!nextUrl) return;
      preview.requestedUrl = nextUrl;
      preview.error = null;
      preview.loading = true;
      this.#report(id, preview);
    };
    const onDidStartLoading = () => {
      if (this.#previews.get(id) !== preview || preview.error) return;
      if (!preview.loading) {
        preview.loading = true;
        this.#report(id, preview);
      }
    };
    const onDidStopLoading = () => {
      if (this.#previews.get(id) !== preview) return;
      if (preview.loading) {
        preview.loading = false;
        this.#report(id, preview);
      }
    };
    const onNavigate = () => {
      if (this.#previews.get(id) !== preview) return;
      const nextUrl = previewUrl(contents.getURL());
      if (!nextUrl) return;
      preview.requestedUrl = nextUrl;
      preview.error = null;
      this.#report(id, preview);
    };
    const onDidFailLoad = (
      _event: Electron.Event,
      errorCode: number,
      errorDescription: string,
      validatedURL: string,
      isMainFrame: boolean,
    ) => {
      // ERR_ABORTED (-3) occurs on normal redirects and superseded navigations.
      if (
        this.#previews.get(id) !== preview ||
        !isMainFrame ||
        errorCode === -3
      )
        return;
      const failedUrl =
        previewUrl(validatedURL) ??
        preview.requestedUrl ??
        previewUrl(contents.getURL()) ??
        "";
      const description =
        typeof errorDescription === "string" ? errorDescription : "";
      preview.error = {
        code: errorCode,
        description,
        kind: classifyPreviewLoadError(errorCode, description),
        url: failedUrl,
      };
      preview.loading = false;
      preview.view.setVisible(false);
      this.#report(id, preview);
    };
    const onRenderProcessGone = (
      _event: Electron.Event,
      details: { reason: string },
    ) => {
      if (this.#previews.get(id) !== preview) return;
      this.#host.warn("preview.render_process_gone", {
        reason: details.reason,
      });
      const now = Date.now();
      if (
        details.reason === "clean-exit" ||
        (preview.crashedAt !== undefined &&
          now - preview.crashedAt < CRASH_RELOAD_MS)
      )
        return;
      preview.crashedAt = now;
      if (!contents.isDestroyed()) contents.reload();
    };
    contents.on("did-start-navigation", onDidStartNavigation);
    contents.on("did-start-loading", onDidStartLoading);
    contents.on("did-stop-loading", onDidStopLoading);
    contents.on("did-navigate", onNavigate);
    contents.on("did-navigate-in-page", onNavigate);
    contents.on("did-fail-load", onDidFailLoad);
    contents.on("render-process-gone", onRenderProcessGone);
    preview.cleanup.push(() => {
      if (preview.destroyed || contents.isDestroyed()) return;
      contents.removeListener("destroyed", onDestroyed);
      contents.removeListener("did-start-navigation", onDidStartNavigation);
      contents.removeListener("did-start-loading", onDidStartLoading);
      contents.removeListener("did-stop-loading", onDidStopLoading);
      contents.removeListener("did-navigate", onNavigate);
      contents.removeListener("did-navigate-in-page", onNavigate);
      contents.removeListener("did-fail-load", onDidFailLoad);
      contents.removeListener("render-process-gone", onRenderProcessGone);
    });
  }

  #report(id: string, preview: Preview): void {
    const contents = preview.webContents;
    const page = this.#host.content()?.webContents;
    const server = this.#host.serverUrl();
    if (
      !page ||
      !server ||
      page.isDestroyed() ||
      this.#isPreviewDestroyed(preview) ||
      !sameOrigin(page.getURL(), server)
    )
      return;
    const liveUrl = previewUrl(contents.getURL());
    const url = preview.error?.url
      ? preview.error.url
      : preview.loading && preview.requestedUrl
        ? preview.requestedUrl
        : liveUrl || preview.requestedUrl || "";
    const state: PreviewViewState = {
      url,
      zoomFactor: contents.getZoomFactor(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      loading: preview.loading,
      error: preview.error,
    };
    page.send(IPC.previewState, id, state);
  }
}

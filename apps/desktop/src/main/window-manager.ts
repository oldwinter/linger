import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  BaseWindow,
  Menu,
  WebContentsView,
  app,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  net,
  protocol,
  screen,
  session,
  shell,
  type BaseWindowConstructorOptions,
  type BrowserWindow,
  type IpcMainEvent,
  type MessageBoxOptions,
  type WebContents,
} from "electron";

import { readBoundedBytes } from "@linger/service-kit/channel-bridge";
import { parseDocumentPreviewUrl } from "@linger/service-kit/document-preview-url";

import { shellGeistFontResponse } from "./shell-font.js";

import iconPng from "../../resources/icon.png";
import { localizePage, resolvePageMessages } from "../i18n/page.js";
import gatewayHtml from "../shell/gateway.html";
import { gatewayMessages } from "../shell/gateway.messages.js";
import messagesHtml from "../shell/messages.html";
import offlineHtml from "../shell/offline.html";
import { offlineMessages } from "../shell/offline.messages.js";
import startupRecoveryHtml from "../shell/startup-recovery-lingerx.html";
import { startupRecoveryMessages } from "../shell/startup-recovery-lingerx.messages.js";
import titlebarHtml from "../shell/titlebar.html";
import { titlebarMessages } from "../shell/titlebar.messages.js";
import {
  SHELL_IPC,
  type ShellCommand,
  type ShellPlatform,
  type TitlebarState,
} from "../shared/shell.js";
import {
  GATEWAY_MODE_IPC,
  IPC,
  POWER_AWAKE_IPC,
  type DesktopInterfaceMode,
  type GatewayConsoleNavigateTarget,
  type VoiceWindowBoundsResult,
} from "../shared/api.js";
import {
  COLD_START_RECOVERY_PATH,
  COLD_START_RECOVERY_URL,
  type ColdStartRecoveryState,
  type RecoveryShellTheme,
  buildColdStartRecoveryState,
  embedColdStartRecoveryPayload,
  isBlankOrErrorDocumentUrl,
  isColdStartRecoveryActionPath,
  isColdStartRecoveryBusyPhase,
  isColdStartRecoveryUrl,
  normalizeRecoveryShellTheme,
} from "./cold-start-recovery-lingerx.js";
import { attachContentContextMenu } from "./context-menu.js";
import {
  ArtifactPreviewViews,
  type ArtifactPreviewViewsHost,
} from "./artifact-preview-views.js";
import {
  ArtifactScreenPickerController,
  formatArtifactDisplaySourceLabels,
} from "./artifact-screen-picker.js";
export { formatArtifactDisplaySourceLabels };
import type { ArtifactPermissionScope } from "./artifact-preview-policy.js";
import { isLoopbackProxyHost } from "./artifact-preview-upstream.js";
import { dialogMessages } from "./dialogs.messages.js";
import type { DiagnosticsModule } from "./diagnostics.js";
import { markTransientOverlayWindow } from "./dock-visibility-lingerx.js";
import { diagnosticsDialogs } from "./diagnostics-dialogs.js";
import { sendWithPrompts } from "./diagnostics-upload.js";
import type { LanguageModule } from "./language.js";
import type { Module, ModuleContext } from "./modules.js";
import { floatingWindow } from "./floating-window.js";
import { PreviewViews } from "./preview-views.js";
import {
  applyShellTheme,
  currentShellColors,
  onShellThemeApplied,
  onShellThemeChange,
  type ShellColors,
} from "./shell-theme.js";
import {
  CAMERA_SETTINGS_URL,
  SYSTEM_SETTINGS_URL,
} from "./system-permissions.js";
import {
  OFFLINE_ORIGIN,
  PREVIEW_FRAME_PREFIX,
  SHELL_ORIGIN,
  type WindowLoadReason,
  type WindowLoadState,
  allowDefaultSessionRequest,
  allowSubframeNavigation,
  framableHeaders,
  isOfflineOrigin,
  isSandboxedFragmentFrame,
  navigationDecision,
  parseServerUrl,
  permissionAllowed,
  refusesFraming,
  sameOrigin,
  sanitizeExternalHttpUrl,
  serverSwitch,
  windowLoadDecision,
  isVoiceIslandFrameName,
  isVoiceIslandInsetFrameName,
} from "./navigation.js";
import {
  type VoiceWindowArea,
  type VoiceWindowKind,
  showVoiceWindowInactive,
  voiceIslandBounds,
  voiceIslandInset,
  voiceIslandMinSize,
  voiceIslandSupported,
  acceptVoiceWindow,
  voiceWindowPosition,
} from "./voice-window.js";

// Must run before app "ready".
export const registerAppScheme = (): void => {
  protocol.registerSchemesAsPrivileged([
    { scheme: "app", privileges: { standard: true, secure: true } },
  ]);
};

export interface MicrophoneAccessApi {
  readonly getStatus: () => string;
  readonly ask: () => Promise<boolean>;
}

export type WindowCloseDecision = boolean | "hide" | "quit" | "keep-open";

export interface WindowManagerOptions {
  readonly preload: string;
  readonly shellPreload: string;
  readonly gatewayPreload?: string;
  readonly initialGatewayMode?: () => boolean;
  readonly background: boolean;
  readonly localServerManaged?: (serverUrl: string) => Promise<boolean>;
  readonly localServerResumable?: (serverUrl: string) => Promise<boolean>;
  // macOS system microphone permission gate so getUserMedia asks or denies
  // instead of silently receiving zero-filled PCM buffers from CoreAudio.
  readonly microphoneAccess?: MicrophoneAccessApi;
  // macOS system camera permission gate for approved HTML artifact previews.
  readonly cameraAccess?: MicrophoneAccessApi;
  // Resolves approved isolated document preview origin(s) for local installs.
  readonly approvedPreviewOrigins?: () => Promise<ReadonlySet<string>>;
  // Resolves a remote deployment's isolated DocumentPreviewPublicOrigin directly
  // from the trusted serverUrl (defaults to main-process session.fetch).
  readonly resolveRemotePreviewOrigin?: ArtifactPreviewViewsHost["resolveRemotePreviewOrigin"];
  // Resolves the OS Downloads directory for artifact <a download> exports.
  readonly downloadsDir?: () => string;
  // Launches external http(s) links from artifact previews and dialogs.
  readonly openExternal?: (url: string) => Promise<void>;
  // Resolves the OS/PAC system proxy for isolated artifact preview outbound traffic.
  readonly resolveProxy?: (url: string) => Promise<string>;
  // Optional login-shell environment for Dock/Finder proxy env inheritance.
  readonly loginShellEnv?: Promise<
    Readonly<Record<string, string>> | undefined
  >;
  // Whether closing the main window should hide it to the tray (default: true).
  // When false/"quit" (for example on Linux without a system tray), closing
  // quits. When "keep-open", closing leaves the window visible so the user
  // never loses their last entry point.
  readonly hideOnClose?: () =>
    | WindowCloseDecision
    | Promise<WindowCloseDecision>;
  // Invoked right before showing or revealing the main or gateway window.
  readonly onBeforeShow?: () => void;
  // Invoked after the main window is hidden by closing it (not on quit).
  readonly onHiddenOnClose?: () => void;
  // Requests app quit when the main window closes without a tray to hide to.
  readonly requestQuit?: () => void | Promise<void>;
  // Opens the Mobile Companion pairing window from the non-macOS title bar.
  readonly openMobileCompanion?: () => void;
  // Optional sidecar file storing the Web SPA's explicit theme variant
  // (including pure black OLED) so standalone recovery pages honor it across
  // restarts without modifying DesktopConfig schema.
  readonly themeVariantFile?: string;
}

export interface UpdatingProgressState {
  readonly title: string;
  readonly detail: string;
  readonly percent: number;
  readonly tone?: "normal" | "rollback";
}

export interface WindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DisplayWorkArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const TITLEBAR_HEIGHT = 40;
const MIN_VISIBLE_TITLEBAR_WIDTH = 300;
const DEFAULT_WINDOW_WIDTH = 1280;
const DEFAULT_WINDOW_HEIGHT = 820;
const REVEAL_FALLBACK_MS = 1_500;
const RENDERER_CRASH_WINDOW_MS = 10_000;
const RENDERER_CRASH_MAX_RELOADS = 3;
const ERROR_SURFACE_PROBE_TIMEOUT_MS = 250;
// Matches both current Web builds (`data-route-error-surface`) and older Web
// builds rendering the unreachable surface before the attribute existed.
const ROUTE_ERROR_SURFACE_PROBE = `Boolean(document.querySelector('[data-route-error-surface], main.unreachable-stage[data-state]:not([data-state="recovered"])'))`;
const COMMANDS = new Set<ShellCommand>([
  "minimize",
  "maximize",
  "close",
  "mobile-companion",
]);

const titleBarOverlayOptions = (colors: ShellColors) => ({
  color: "#00000000",
  symbolColor: colors.titleBarSymbol,
  height: 44, // Match the desktop toolbar in CSS pixels at default zoom.
});

function toInt(value: number): number {
  const rounded = Math.round(value);
  return rounded === 0 ? 0 : rounded;
}

function isValidRect(rect: WindowBounds | DisplayWorkArea): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

function isTitlebarReachableOnArea(
  bounds: WindowBounds,
  area: DisplayWorkArea,
): boolean {
  const overlapX =
    Math.min(bounds.x + bounds.width, area.x + area.width) -
    Math.max(bounds.x, area.x);
  return (
    overlapX >= Math.min(bounds.width, MIN_VISIBLE_TITLEBAR_WIDTH) &&
    bounds.y >= area.y &&
    bounds.y + Math.min(bounds.height, TITLEBAR_HEIGHT) <= area.y + area.height
  );
}

function intersectionArea(bounds: WindowBounds, area: DisplayWorkArea): number {
  const overlapX =
    Math.min(bounds.x + bounds.width, area.x + area.width) -
    Math.max(bounds.x, area.x);
  const overlapY =
    Math.min(bounds.y + bounds.height, area.y + area.height) -
    Math.max(bounds.y, area.y);
  return overlapX > 0 && overlapY > 0 ? overlapX * overlapY : 0;
}

// Keeps the window reachable when saved bounds point at an unplugged or
// resized display while preserving deliberate off-edge and multi-monitor positions.
export function clampWindowBounds(
  bounds: WindowBounds,
  workAreas: readonly DisplayWorkArea[],
  primaryWorkArea?: DisplayWorkArea,
): WindowBounds {
  const validAreas = workAreas.filter(isValidRect);
  if (validAreas.length === 0) return bounds;
  const validPrimary =
    primaryWorkArea && isValidRect(primaryWorkArea)
      ? primaryWorkArea
      : undefined;
  const boundsValid = isValidRect(bounds);
  if (boundsValid) {
    const preserved =
      validAreas.length === 1
        ? bounds.width <= validAreas[0]!.width &&
          bounds.height <= validAreas[0]!.height &&
          isTitlebarReachableOnArea(bounds, validAreas[0]!)
        : validAreas.some((area) => isTitlebarReachableOnArea(bounds, area));
    if (preserved) return bounds;
  }
  let target: DisplayWorkArea | undefined;
  if (boundsValid) {
    let bestArea = 0;
    for (const area of validAreas) {
      const areaOverlap = intersectionArea(bounds, area);
      if (areaOverlap > bestArea) {
        bestArea = areaOverlap;
        target = area;
      }
    }
  }
  target ??= validPrimary ?? validAreas[0]!;
  const source = boundsValid
    ? bounds
    : {
        x: target.x,
        y: target.y,
        width: DEFAULT_WINDOW_WIDTH,
        height: DEFAULT_WINDOW_HEIGHT,
      };
  const width = Math.max(1, toInt(Math.min(source.width, target.width)));
  const height = Math.max(1, toInt(Math.min(source.height, target.height)));
  const x = toInt(
    Math.min(Math.max(source.x, target.x), target.x + target.width - width),
  );
  const y = toInt(
    Math.min(Math.max(source.y, target.y), target.y + target.height - height),
  );
  return { x, y, width, height };
}

const chrome = (
  platform: NodeJS.Platform,
  colors: ShellColors,
): BaseWindowConstructorOptions => {
  if (platform === "darwin")
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 14, y: 13 },
    };
  if (platform === "win32")
    return {
      titleBarStyle: "hidden",
      titleBarOverlay: titleBarOverlayOptions(colors),
    };
  return { frame: false };
};

// The offline page's code for an address it shows its own message for.
const INVALID_SERVER = "invalid-server";
const OFFLINE_TOKEN_PLACEHOLDER = "__LINGER_OFFLINE_TOKEN__";
const MAX_OFFLINE_ACTION_BODY_BYTES = 16_384;

const timingSafeTokenMatch = (expected: string, actual: string): boolean => {
  if (!expected || !actual) return false;
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  return (
    expectedBuf.length === actualBuf.length &&
    timingSafeEqual(expectedBuf, actualBuf)
  );
};

const embedOfflineToken = (pageHtml: string, token: string): string => {
  if (pageHtml.includes(OFFLINE_TOKEN_PLACEHOLDER)) {
    return pageHtml.replaceAll(OFFLINE_TOKEN_PLACEHOLDER, token);
  }
  const metaTag = `<meta name="linger-offline-token" content="${token}" />`;
  if (/<\/head>/iu.test(pageHtml)) {
    return pageHtml.replace(/<\/head>/iu, `${metaTag}</head>`);
  }
  return `${metaTag}${pageHtml}`;
};

const html = (body: string): Response =>
  new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });

interface FrameLike {
  readonly url?: string;
  readonly name?: string;
  readonly parent?: FrameLike | null;
}

const readSingleFrameInfo = (
  frame: FrameLike | null | undefined,
): { readonly url?: string; readonly name?: string } => {
  if (!frame) return {};
  let url: string | undefined;
  let name: string | undefined;
  try {
    url = typeof frame.url === "string" ? frame.url : undefined;
  } catch {
    url = undefined;
  }
  try {
    name = typeof frame.name === "string" ? frame.name : undefined;
  } catch {
    name = undefined;
  }
  return {
    ...(url !== undefined ? { url } : {}),
    ...(name !== undefined ? { name } : {}),
  };
};

// Reads frame metadata and walks ancestors so a sandboxed child frame cannot
// shed its `linger-html-fragment:` / `about:srcdoc` identity via `window.name = ""`.
const readFrameInfo = (
  frame: FrameLike | null | undefined,
): { readonly url?: string; readonly name?: string } => {
  const own = readSingleFrameInfo(frame);
  let effectiveUrl = own.url;
  let effectiveName = own.name;
  let current = frame;
  for (let depth = 0; depth < 8 && current; depth += 1) {
    let parent: FrameLike | null | undefined;
    try {
      parent = current.parent;
    } catch {
      break;
    }
    if (!parent || parent === current) break;
    const ancestor = readSingleFrameInfo(parent);
    if (
      !isSandboxedFragmentFrame({
        ...(effectiveUrl !== undefined ? { url: effectiveUrl } : {}),
      }) &&
      isSandboxedFragmentFrame({
        ...(ancestor.url !== undefined ? { url: ancestor.url } : {}),
      })
    ) {
      effectiveUrl = ancestor.url;
    }
    if (
      !isSandboxedFragmentFrame({
        ...(effectiveName !== undefined ? { name: effectiveName } : {}),
      }) &&
      isSandboxedFragmentFrame({
        ...(ancestor.name !== undefined ? { name: ancestor.name } : {}),
      })
    ) {
      effectiveName = ancestor.name;
    }
    current = parent;
  }
  return {
    ...(effectiveUrl !== undefined ? { url: effectiveUrl } : {}),
    ...(effectiveName !== undefined ? { name: effectiveName } : {}),
  };
};

// Strip query and hash so tokens or room fragments never reach logs.
const sanitizeTargetUrl = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
};

const ASSET_SCRIPT_RE = /<script\b[^>]*\bsrc=["'](\/assets\/[^"']+)["']/gi;
const ASSET_LINK_RE = /<link\b[^>]*>/gi;
const LINK_REL_RE = /\brel=["'](?:modulepreload|stylesheet)["']/i;
const LINK_HREF_RE = /\bhref=["'](\/assets\/[^"']+)["']/i;

const extractAssetPaths = (documentHtml: string): string[] => {
  const paths = new Set<string>();
  for (const match of documentHtml.matchAll(ASSET_SCRIPT_RE)) {
    if (match[1]) paths.add(match[1]);
  }
  for (const match of documentHtml.matchAll(ASSET_LINK_RE)) {
    const tag = match[0];
    if (!LINK_REL_RE.test(tag)) continue;
    const href = LINK_HREF_RE.exec(tag)?.[1];
    if (href) paths.add(href);
  }
  return [...paths];
};

// The main window. Native window controls stay native (macOS
// traffic lights, the Windows caption overlay); Linux gets drawn controls.
// Closing hides to the tray when available, or quits when no tray can reopen it.
export class WindowManagerModule implements Module {
  readonly name = "WindowManager";
  readonly dependsOn = ["Config", "Language"];
  // Wait for DesktopIpc to register preload IPC handlers before loading the
  // SPA URL when both are hosted together, without requiring DesktopIpc in
  // isolated unit tests or reversing stop order.
  readonly startAfter = ["DesktopIpc"];
  readonly #options: WindowManagerOptions;
  #ctx: ModuleContext | undefined;
  #window: BaseWindow | undefined;
  #titlebar: WebContentsView | undefined;
  #content: WebContentsView | undefined;
  #gatewayView: WebContentsView | undefined;
  #gatewayModeActive = false;
  #gatewayLoaded = false;
  #pendingGatewayNavigate: GatewayConsoleNavigateTarget | undefined;
  #gatewayModeExplicitlySet = false;
  #pendingPreferredInterfaceMode: DesktopInterfaceMode | undefined;
  #relayout: (() => void) | undefined;
  #setHtmlFullScreen: ((active: boolean) => void) | undefined;
  #quitting = false;
  #handlingClose = false;
  #openFromSetupAt: number | undefined;
  #pendingTargetOrigin: string | undefined;
  #showingShellPage: WindowLoadState["showingShellPage"] = "none";
  #shellPageMode:
    | "none"
    | "starting"
    | "updating"
    | "updating-progress"
    | "start-failed"
    | "offline" = "none";
  #shellPageContent: WebContents | undefined;
  #loadFailed = false;
  #awaitingFailedLoadCommit = false;
  #loadFailureSeq = 0;
  #loadStartedAt: number | undefined;
  #lastLoadReason: WindowLoadReason | undefined;
  #pendingShow = false;
  #pendingShowBeforeStart = false;
  #pendingNavigatePath: string | undefined;
  #revealTimer: NodeJS.Timeout | undefined;
  #pendingNavigationTimer: NodeJS.Immediate | undefined;
  readonly backendUpgrade = {
    currentOrigin: () => (this.#quitting ? undefined : this.#serverUrl()),
    repaint: new WeakSet<WebContents>(),
  };
  deferBackendNavigation?: (url: string, reason: WindowLoadReason) => boolean;
  #cleanupWindow: (() => void) | undefined;
  #updatingProgress: UpdatingProgressState | undefined;
  #updatingPageLoaded = false;
  #offlineActionToken: string | undefined;
  #coldStartRecoveryState: ColdStartRecoveryState | undefined;
  #coldStartRecoveryRevision = 0;
  #coldStartRecoveryLoaded = false;
  #recoveryActionToken: string | undefined;
  #pendingStartFailure: string | undefined;
  #recoveryReloadAttempted = false;
  #pendingWorkspaceNavigationUrl: string | undefined;
  #workspaceNavigationSeq = 0;
  #rendererCrashLoadTimes: number[] = [];
  #rendererCrashLimitWarned = false;
  #rendererCrashTargetKey: string | undefined;
  #persistedShellThemeVariant: RecoveryShellTheme | undefined;
  #persistedShellThemeLoaded = false;
  // Tracks the active floating voice window, when there is one.
  #closeBriefing?: () => void;
  #voiceWindow:
    | {
        readonly child: BrowserWindow;
        readonly close: () => void;
        readonly frameName: string;
        readonly inset: number;
        readonly kind: VoiceWindowKind;
      }
    | undefined;
  #microphonePrompt: Promise<boolean> | undefined;
  #cameraPrompt: Promise<boolean> | undefined;
  readonly #previews = new PreviewViews({
    window: () => this.#window,
    content: () => this.#content,
    workspaceRoots: () =>
      this.#ctx?.config.get().workspaceGrants.map((grant) => grant.path) ?? [],
    serverUrl: () => this.#serverUrl(),
    warn: (event, fields) => this.#ctx?.log.warn(event, fields),
  });
  readonly #artifactPreviews: ArtifactPreviewViews;
  readonly #screenPicker: ArtifactScreenPickerController;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: WindowManagerOptions) {
    this.#options = options;
    this.#screenPicker = new ArtifactScreenPickerController({
      window: () => this.#window,
      canShow: () =>
        Boolean(
          !this.#quitting &&
          this.#window &&
          !this.#window.isDestroyed() &&
          !this.#isWindowHidden(this.#window),
        ),
      strings: (filename) => {
        const t = this.#language().t;
        return {
          title: t(dialogMessages.artifactScreenPickerTitle, { filename }),
          detail: t(dialogMessages.artifactScreenPickerDetail, { filename }),
          cancelLabel: t(dialogMessages.cancel),
          format: {
            screen: (index, name) =>
              t(dialogMessages.artifactScreenPickerScreenOption, {
                index,
                name,
              }),
            window: (index, name) =>
              t(dialogMessages.artifactScreenPickerWindowOption, {
                index,
                name,
              }),
            untitled: t(dialogMessages.artifactScreenPickerUntitled),
          },
        };
      },
      warn: (event, fields) => this.#ctx?.log.warn(event, fields),
    });
    this.#artifactPreviews = new ArtifactPreviewViews({
      window: () => this.#window,
      content: () => this.#content,
      serverUrl: () => this.#serverUrl(),
      downloadsDir: () => {
        if (this.#options.downloadsDir) return this.#options.downloadsDir();
        try {
          return app.getPath("downloads");
        } catch {
          return "";
        }
      },
      approvedPreviewOrigins: () =>
        this.#options.approvedPreviewOrigins
          ? this.#options.approvedPreviewOrigins()
          : Promise.resolve(new Set<string>()),
      resolveRemotePreviewOrigin: (request) =>
        this.#options.resolveRemotePreviewOrigin
          ? this.#options.resolveRemotePreviewOrigin(request)
          : this.#resolveRemotePreviewOrigin(request),
      openExternal: (url) =>
        this.#options.openExternal
          ? this.#options.openExternal(url)
          : shell.openExternal(url),
      resolveProxy: (url) =>
        this.#options.resolveProxy
          ? this.#options.resolveProxy(url)
          : typeof session.defaultSession?.resolveProxy === "function"
            ? session.defaultSession.resolveProxy(url)
            : Promise.resolve("DIRECT"),
      ...(this.#options.loginShellEnv
        ? { loginShellEnv: this.#options.loginShellEnv }
        : {}),
      confirmPermission: (request) => this.#confirmArtifactPermission(request),
      ensureSystemMediaAccess: (kind) => this.#ensureArtifactSystemMedia(kind),
      pickDisplayMediaSource: ({ id, filename }) =>
        this.#screenPicker.pick(filename, id),
      dismissDisplayMediaPicker: (previewId) =>
        this.#screenPicker.dismiss(previewId),
      createOverlayView: (options) => new WebContentsView(options),
      cursorPoint: () => screen?.getCursorScreenPoint?.(),
      warn: (event, fields) => this.#ctx?.log.warn(event, fields),
    });
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#quitting = false;
    const releaseSession = this.#secureSession();
    protocol.handle("app", (request) => this.#serveApp(request));
    const onState = (event: IpcMainEvent | Electron.IpcMainInvokeEvent) =>
      this.#fromTitlebar(event);
    const onCommand = (event: IpcMainEvent, name: unknown): void => {
      if (!onState(event) || !COMMANDS.has(name as ShellCommand)) return;
      this.#command(name as ShellCommand);
    };
    ipcMain.handle(SHELL_IPC.state, (event) => {
      if (!onState(event)) throw new Error("Not allowed");
      return this.#titlebarState();
    });
    ipcMain.on(SHELL_IPC.command, onCommand);
    const onDisplayChange = (): void => this.#ensureWindowOnScreen();
    screen?.on?.("display-removed", onDisplayChange);
    screen?.on?.("display-metrics-changed", onDisplayChange);
    this.#unsubscribe.push(
      releaseSession,
      () => screen?.off?.("display-removed", onDisplayChange),
      () => screen?.off?.("display-metrics-changed", onDisplayChange),
      this.#previews.register(),
      this.#artifactPreviews.register(ipcMain),
      () => ipcMain.removeHandler(SHELL_IPC.state),
      () => {
        if (typeof ipcMain.removeListener === "function") {
          ipcMain.removeListener(SHELL_IPC.command, onCommand);
        } else {
          ipcMain.removeAllListeners(SHELL_IPC.command);
        }
      },
      onShellThemeChange((colors) => this.#applyThemeColors(colors)),
      onShellThemeApplied(() => this.#onShellThemeApplied()),
      ctx.bus.on("language.changed", (language) => {
        const gateway = this.gatewayWebContents();
        if (gateway) {
          // Reloading even the sibling title bar takes focus from the gateway.
          gateway.send(
            GATEWAY_MODE_IPC.consoleLanguageChanged,
            resolvePageMessages(gatewayMessages, language),
          );
          this.#pushState(resolvePageMessages(titlebarMessages, language));
        } else if (
          this.#titlebar &&
          !this.#titlebar.webContents.isDestroyed()
        ) {
          this.#titlebar.webContents.reload();
        }
        if (
          this.#coldStartRecoveryState &&
          this.#content &&
          !this.#content.webContents.isDestroyed() &&
          isColdStartRecoveryUrl(this.#content.webContents.getURL())
        ) {
          this.#coldStartRecoveryLoaded = false;
          void this.#content.webContents
            .loadURL(COLD_START_RECOVERY_URL)
            .catch(() => undefined);
        }
      }),
    );
    if (
      !this.#gatewayModeExplicitlySet &&
      this.#options.initialGatewayMode?.()
    ) {
      this.#gatewayModeActive = true;
    }
    const shouldShow =
      !this.#options.background || this.#pendingShowBeforeStart;
    this.#pendingShowBeforeStart = false;
    if (shouldShow) this.show();
  }

  setArtifactPreviewsAirgapSuspended(suspended: boolean): void {
    this.#artifactPreviews.setAirgapSuspended(suspended);
  }

  async stop(): Promise<void> {
    this.#quitting = true;
    this.#pendingShowBeforeStart = false;
    this.#pendingNavigatePath = undefined;
    this.#offlineActionToken = undefined;
    this.#recoveryActionToken = undefined;
    this.#coldStartRecoveryState = undefined;
    this.#coldStartRecoveryLoaded = false;
    this.#pendingStartFailure = undefined;
    this.#recoveryReloadAttempted = false;
    this.#pendingWorkspaceNavigationUrl = undefined;
    this.#workspaceNavigationSeq += 1;
    this.#resetRendererCrashWindow();
    this.#screenPicker.dismiss();
    this.#clearRevealTimer();
    if (this.#pendingNavigationTimer !== undefined) {
      clearImmediate(this.#pendingNavigationTimer);
      this.#pendingNavigationTimer = undefined;
    }
    for (const off of this.#unsubscribe.splice(0)) off();
    protocol.unhandle("app");
    const win = this.#window;
    const cleanup = this.#cleanupWindow;
    // Run window cleanup before destroy() because Electron's BaseWindow.destroy()
    // tears down the native object before synchronously emitting "closed", making
    // getters like window.contentView throw "Object has been destroyed".
    cleanup?.();
    if (win && !win.isDestroyed()) win.destroy();
    this.#window = undefined;
    this.#titlebar = undefined;
    this.#content = undefined;
    this.#gatewayView = undefined;
    this.#relayout = undefined;
    this.#setHtmlFullScreen = undefined;
    this.#cleanupWindow = undefined;
  }

  // Lets the next close really close the window and hides it immediately so
  // explicit quit feels instant while local services finish shutting down.
  prepareQuit(): void {
    this.#quitting = true;
    this.#pendingShowBeforeStart = false;
    this.#screenPicker.dismiss();
    this.hide();
    this.#voiceWindow?.close();
  }

  window(): BaseWindow | undefined {
    return this.#window;
  }

  webContents(): WebContents | undefined {
    return this.#content?.webContents;
  }

  gatewayWebContents(): WebContents | undefined {
    const wc = this.#gatewayView?.webContents;
    return wc && !wc.isDestroyed() ? wc : undefined;
  }

  isGatewayConsoleActive(): boolean {
    return this.#gatewayModeActive;
  }

  showGatewayConsole(options?: {
    readonly respectBackground?: boolean;
    readonly navigate?: GatewayConsoleNavigateTarget;
  }): void {
    if (this.#quitting) return;
    this.#gatewayModeActive = true;
    this.#gatewayModeExplicitlySet = true;
    if (options?.navigate) {
      this.#pendingGatewayNavigate = options.navigate;
    }
    if (!this.#ctx) {
      if (!options?.respectBackground || !this.#options.background) {
        this.#pendingShowBeforeStart = true;
      }
      return;
    }
    if (
      options?.respectBackground &&
      this.#options.background &&
      !this.#window &&
      !this.#pendingShowBeforeStart
    ) {
      return;
    }
    // The gateway and workspace remember different themes. Set the native
    // appearance before creating the title bar or painting the new view.
    if (!this.gatewayWebContents()) {
      applyShellTheme(this.#ctx.config.get().gatewayConsole?.theme ?? "system");
    }
    const createdNow = !this.#window;
    this.#ensureWindow();
    const window = this.#window;
    if (!window || window.isDestroyed()) return;
    this.#options.onBeforeShow?.();

    this.#voiceWindow?.close();
    this.#previews.closeAll();

    // Immediately destroy the full Web SPA WebContentsView to reclaim Chromium renderer RAM.
    if (this.#content) {
      const oldContent = this.#content;
      this.#content = undefined;
      try {
        window.contentView.removeChildView(oldContent);
      } catch {
        // Best-effort detach if already removed.
      }
      if (!oldContent.webContents.isDestroyed()) {
        oldContent.webContents.close();
      }
    }
    this.#pendingTargetOrigin = undefined;
    this.#showingShellPage = "none";
    this.#shellPageMode = "none";
    this.#shellPageContent = undefined;
    this.#offlineActionToken = undefined;
    this.#loadFailed = false;
    this.#awaitingFailedLoadCommit = false;

    if (!this.#gatewayView || this.#gatewayView.webContents.isDestroyed()) {
      const colors = currentShellColors();
      const gatewayView = new WebContentsView({
        webPreferences: {
          ...(this.#options.gatewayPreload
            ? { preload: this.#options.gatewayPreload }
            : {}),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webSecurity: true,
          spellcheck: false,
          backgroundThrottling: false,
        },
      });
      gatewayView.setBackgroundColor(colors.content);
      window.contentView.addChildView(gatewayView);
      this.#gatewayView = gatewayView;
      this.#gatewayLoaded = false;
      this.#guardGatewayView(gatewayView.webContents);
      this.#relayout?.();
      this.#pendingShow = createdNow || this.#isWindowHidden(window);
      if (this.#pendingShow) this.#scheduleRevealFallback();
      void gatewayView.webContents
        .loadURL(`${SHELL_ORIGIN}/gateway.html`)
        .catch(() => undefined);
    } else {
      this.#relayout?.();
      this.#flushPendingGatewayNavigate();
    }

    if (!this.#pendingShow) {
      const wasMinimized = window.isMinimized();
      if (wasMinimized) window.restore();
      this.#ensureWindowOnScreen({ allowWhileMinimized: wasMinimized });
      if (process.env.LINGER_NO_FOCUS === "1") {
        window.showInactive();
      } else {
        window.show();
        window.focus();
      }
    }
    if (
      process.env.LINGER_NO_FOCUS !== "1" &&
      this.#gatewayView &&
      !this.#gatewayView.webContents.isDestroyed()
    ) {
      this.#gatewayView.webContents.focus();
    }
  }

  exitGatewayConsole(options?: {
    readonly preferredInterfaceMode?: DesktopInterfaceMode;
  }): void {
    if (options?.preferredInterfaceMode) {
      this.#pendingPreferredInterfaceMode = options.preferredInterfaceMode;
    }
    const wasGateway = this.#gatewayModeActive;
    this.#gatewayModeActive = false;
    this.#gatewayModeExplicitlySet = true;
    if (this.#quitting || !this.#ctx) return;
    if (wasGateway) applyShellTheme(this.#ctx.config.get().theme ?? "system");

    const window = this.#window;
    this.#gatewayLoaded = false;
    this.#pendingGatewayNavigate = undefined;
    if (window && !window.isDestroyed() && this.#gatewayView) {
      const oldGateway = this.#gatewayView;
      this.#gatewayView = undefined;
      try {
        window.contentView.removeChildView(oldGateway);
      } catch {
        // Best-effort detach.
      }
      if (!oldGateway.webContents.isDestroyed()) {
        oldGateway.webContents.close();
      }
    }

    if (window && !window.isDestroyed()) {
      if (!this.#content || this.#content.webContents.isDestroyed()) {
        this.#attachFullContentView(window);
        this.#relayout?.();
      }
      if (wasGateway) {
        this.#loadConfiguredServer("retry");
      } else {
        const contents = this.#content?.webContents;
        if (
          this.#pendingPreferredInterfaceMode &&
          this.#canDeliverNavigation(contents)
        ) {
          contents.send(
            IPC.interfaceModeSetEvent,
            this.#pendingPreferredInterfaceMode,
          );
        }
      }
      this.show();
      return;
    }
    this.show();
  }

  openDevTools(): boolean {
    const contents = this.#content?.webContents;
    if (!contents || contents.isDestroyed()) return false;
    if (contents.isDevToolsOpened()) {
      contents.devToolsWebContents?.focus();
      return true;
    }
    contents.openDevTools({ mode: "detach" });
    return true;
  }

  // Reports whether a floating Voice Mode or Recording window is currently open.
  hasVoiceWindow(): boolean {
    return Boolean(this.#voiceWindow && !this.#voiceWindow.child.isDestroyed());
  }
  // Reports whether a floating meeting Recording window is currently active.
  hasActiveMeetingRecording(): boolean {
    return Boolean(
      this.#voiceWindow &&
      !this.#voiceWindow.child.isDestroyed() &&
      this.#voiceWindow.kind === "recording",
    );
  }
  closeFloatingVoiceWindow(): void {
    this.#voiceWindow?.close();
  }
  nudgeFloatingVoiceWindow(): boolean {
    const active = this.#voiceWindow;
    if (!active || active.child.isDestroyed()) return false;
    return showVoiceWindowInactive(active.child, process.platform, {
      resolveWorkArea: (bounds: VoiceWindowArea) =>
        screen.getDisplayMatching(bounds).workArea,
    });
  }

  // Delivers an in-app navigation intent to the SPA, queueing it until the
  // configured server document finishes loading during cold start or recovery.
  navigate(targetPath: string): void {
    if (this.#quitting) return;
    const contents = this.#content?.webContents;
    if (this.#canDeliverNavigation(contents)) {
      this.#pendingNavigatePath = undefined;
      contents.send(IPC.windowNavigate, targetPath);
      return;
    }
    this.#pendingNavigatePath = targetPath;
  }

  #canDeliverNavigation(
    contents: WebContents | undefined,
  ): contents is WebContents {
    if (!contents || contents.isDestroyed() || contents.isLoading()) {
      return false;
    }
    const currentUrl = contents.getURL();
    if (!currentUrl || isOfflineOrigin(currentUrl)) return false;
    const serverUrl = this.#serverUrl();
    return Boolean(serverUrl && sameOrigin(currentUrl, serverUrl));
  }

  peekPendingPreferredInterfaceMode(): DesktopInterfaceMode | null {
    return this.#pendingPreferredInterfaceMode ?? null;
  }

  ackPendingPreferredInterfaceMode(mode: DesktopInterfaceMode): void {
    if (this.#pendingPreferredInterfaceMode === mode) {
      this.#pendingPreferredInterfaceMode = undefined;
    }
  }

  consumePendingPreferredInterfaceMode(): DesktopInterfaceMode | null {
    const mode = this.#pendingPreferredInterfaceMode;
    this.#pendingPreferredInterfaceMode = undefined;
    return mode ?? null;
  }

  #flushPendingNavigation(contents: WebContents, loadedUrl: string): void {
    if (contents.isDestroyed()) return;
    const serverUrl = this.#serverUrl();
    if (!serverUrl || !sameOrigin(loadedUrl, serverUrl)) return;
    if (!this.#pendingNavigatePath) return;
    const targetPath = this.#pendingNavigatePath;
    this.#pendingNavigatePath = undefined;
    contents.send(IPC.windowNavigate, targetPath);
  }

  // Programmatically resizes the frameless Voice Mode capsule without toggling
  // native user resizability (transparent Electron windows stay resizable: false).
  // Returns whether the OS applied the requested bounds together with the
  // window's measured dimensions so the SPA never assumes a silent resize.
  setVoiceWindowBounds(
    frameName: string,
    bounds: {
      readonly expanded: boolean;
      readonly height: number;
      readonly width: number;
    },
  ): VoiceWindowBoundsResult {
    const active = this.#voiceWindow;
    if (
      !active ||
      active.frameName !== frameName ||
      active.kind !== "island" ||
      active.child.isDestroyed()
    )
      return { applied: false };
    const current = active.child.getBounds();
    const { workArea } = screen.getDisplayMatching(current);
    const next = voiceIslandBounds(current, bounds, workArea, active.inset);
    const min = voiceIslandMinSize(bounds.expanded, workArea, active.inset);
    active.child.setMinimumSize(min.width, min.height);
    active.child.setBounds(next);
    const actual =
      typeof active.child.getContentBounds === "function"
        ? active.child.getContentBounds()
        : active.child.getBounds();
    // Allow small physical-pixel DPI rounding variance (e.g. 125%/150% on Windows).
    const applied =
      Math.abs(actual.width - next.width) <= 4 &&
      Math.abs(actual.height - next.height) <= 4;
    return {
      applied,
      bounds: { width: actual.width, height: actual.height },
    };
  }

  markOpenFromSetup(): void {
    const contents = this.#content?.webContents;
    const target = this.#serverUrl();
    if (
      target &&
      contents &&
      !contents.isDestroyed() &&
      !contents.isLoading() &&
      !this.#loadFailed &&
      this.#showingShellPage === "none" &&
      sameOrigin(contents.getURL(), target)
    ) {
      this.#openFromSetupAt = undefined;
      this.#ctx?.log.info("local_server.timing", {
        step: "open_linger_to_load",
        ms: 0,
      });
      return;
    }
    this.#openFromSetupAt = Date.now();
  }

  // Transitions from the Setup completion screen into the main window. If a
  // background preloaded window failed to load or landed on a Web route error
  // surface while hidden, reloads it before revealing instead of exposing a
  // dead error screen.
  async openFromSetup(): Promise<void> {
    if (!this.#ctx || this.#quitting) return;
    const window = this.#window;
    const contents = this.#content?.webContents;
    const target = this.#serverUrl();
    if (
      !window ||
      window.isDestroyed() ||
      !contents ||
      contents.isDestroyed()
    ) {
      this.markOpenFromSetup();
      this.show();
      return;
    }
    const hidden = this.#isWindowHidden(window);
    const loadedTarget =
      Boolean(target) &&
      !this.#loadFailed &&
      this.#showingShellPage === "none" &&
      !contents.isLoading() &&
      sameOrigin(contents.getURL(), target!);
    const loadingTarget =
      Boolean(target) &&
      !this.#loadFailed &&
      this.#showingShellPage === "none" &&
      contents.isLoading() &&
      ((this.#pendingTargetOrigin !== undefined &&
        sameOrigin(this.#pendingTargetOrigin, target!)) ||
        sameOrigin(contents.getURL(), target!));

    if (loadingTarget) {
      this.#openFromSetupAt = Date.now();
      if (hidden) {
        this.#pendingShow = true;
        this.#scheduleRevealFallback();
        if (process.env.LINGER_NO_FOCUS !== "1") {
          contents.focus();
        }
        return;
      }
      this.show();
      return;
    }

    if (target && !loadedTarget) {
      this.#openFromSetupAt = Date.now();
      this.#reloadForShow(hidden);
      return;
    }

    if (loadedTarget && (await this.#isShowingRouteErrorSurface(contents))) {
      if (
        !this.#ctx ||
        this.#quitting ||
        this.#window !== window ||
        window.isDestroyed()
      ) {
        return;
      }
      this.#ctx.log.info("window.preloaded_error_surface_reloaded", {
        target: sanitizeTargetUrl(contents.getURL()),
      });
      this.#openFromSetupAt = Date.now();
      this.#reloadForShow(this.#isWindowHidden(window));
      return;
    }

    if (
      !this.#ctx ||
      this.#quitting ||
      this.#window !== window ||
      window.isDestroyed()
    ) {
      return;
    }
    this.markOpenFromSetup();
    this.show();
  }

  show(): void {
    if (this.#quitting) return;
    if (!this.#ctx) {
      this.#pendingShowBeforeStart = true;
      return;
    }
    if (this.#gatewayModeActive) {
      this.showGatewayConsole();
      return;
    }
    this.#options.onBeforeShow?.();
    if (this.#window) {
      if (!this.#content || this.#content.webContents.isDestroyed()) {
        this.#attachFullContentView(this.#window);
        this.#relayout?.();
        if (this.#coldStartRecoveryState) {
          this.showColdStartRecovery(this.#coldStartRecoveryState);
          if (!this.#isWindowHidden(this.#window)) {
            this.#window.show();
            this.#window.focus();
          } else {
            this.#pendingShow = true;
            this.#scheduleRevealFallback();
          }
          return;
        }
        if (this.#pendingStartFailure !== undefined) {
          this.#loadLocal("failed", this.#pendingStartFailure);
          if (!this.#isWindowHidden(this.#window)) {
            this.#window.show();
            this.#window.focus();
          } else {
            this.#pendingShow = true;
            this.#scheduleRevealFallback();
          }
          return;
        }
        this.#reloadForShow(this.#isWindowHidden(this.#window));
        return;
      }
      if (
        this.#coldStartRecoveryState &&
        (!isColdStartRecoveryUrl(this.#content.webContents.getURL()) ||
          isBlankOrErrorDocumentUrl(this.#content.webContents.getURL()))
      ) {
        this.#loadColdStartRecoveryPage();
      } else if (
        this.#pendingStartFailure !== undefined &&
        this.#showingShellPage === "start-failed" &&
        isBlankOrErrorDocumentUrl(this.#content.webContents.getURL())
      ) {
        this.#loadLocal("failed", this.#pendingStartFailure);
      } else if (
        this.#pendingWorkspaceNavigationUrl &&
        !this.#content.webContents.isLoading() &&
        isBlankOrErrorDocumentUrl(this.#content.webContents.getURL())
      ) {
        this.#reloadPendingWorkspaceIfAllowed(this.#content.webContents);
      }
      if (
        this.#isWindowHidden(this.#window) &&
        this.#serverUrl() &&
        !this.#coldStartRecoveryState &&
        (this.#showingShellPage === "offline" ||
          (this.#showingShellPage === "none" && this.#loadFailed))
      ) {
        this.#reloadForShow(true);
        return;
      }
      this.#pendingShow = false;
      this.#clearRevealTimer();
      const wasMinimized = this.#window.isMinimized();
      if (wasMinimized) this.#window.restore();
      this.#ensureWindowOnScreen({ allowWhileMinimized: wasMinimized });
      if (process.env.LINGER_NO_FOCUS === "1") {
        this.#window.showInactive();
      } else {
        this.#window.show();
        this.#window.focus();
      }
      return;
    }
    this.#pendingShow = true;
    this.#ensureWindow();
    this.#scheduleRevealFallback();
    if (this.#coldStartRecoveryState) {
      this.#loadColdStartRecoveryPage();
    } else if (this.#pendingStartFailure !== undefined) {
      this.#loadLocal("failed", this.#pendingStartFailure);
    } else {
      this.#loadConfiguredServer("boot");
    }
    if (process.env.LINGER_NO_FOCUS !== "1") {
      this.#content?.webContents.focus();
    }
  }

  #isWindowHidden(window: BaseWindow): boolean {
    return typeof window.isVisible === "function" ? !window.isVisible() : false;
  }

  #reloadForShow(hidden: boolean): void {
    if (hidden) {
      this.#pendingShow = true;
      this.#scheduleRevealFallback();
      this.#loadConfiguredServer("retry");
      if (process.env.LINGER_NO_FOCUS !== "1") {
        this.#content?.webContents.focus();
      }
      return;
    }
    this.#loadConfiguredServer("retry");
    this.show();
  }

  async #isShowingRouteErrorSurface(contents: WebContents): Promise<boolean> {
    if (contents.isDestroyed()) return false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const probe = Promise.resolve(
        contents.executeJavaScript(ROUTE_ERROR_SURFACE_PROBE),
      )
        .then((result) => result === true)
        .catch(() => false);
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => resolve(false),
          ERROR_SURFACE_PROBE_TIMEOUT_MS,
        );
        timer.unref?.();
      });
      return await Promise.race([probe, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  hide(): void {
    this.#pendingShow = false;
    this.#clearRevealTimer();
    if (this.#content) {
      this.#syncShellThemeVariantFromWorkspace(this.#content.webContents);
    }
    this.#screenPicker.dismiss();
    if (this.#window && !this.#window.isDestroyed()) this.#window.hide();
  }

  // Warms the default session HTTP cache with `/` HTML and `/assets/*` bundles
  // without mutating cookies or mounting a DOM.
  async prewarmAssets(origin: string): Promise<void> {
    const base = parseServerUrl(origin);
    if (!base) return;
    try {
      const response = await net.fetch(`${base}/`, {
        credentials: "omit",
      });
      if (!response.ok) return;
      const assets = extractAssetPaths(await response.text());
      await Promise.allSettled(
        assets.map(async (assetPath) => {
          const assetResponse = await net.fetch(
            new URL(assetPath, base).toString(),
            {
              credentials: "omit",
            },
          );
          await assetResponse.arrayBuffer();
        }),
      );
    } catch {
      // Best-effort cache warming; failures do not affect window loading.
    }
  }

  // Creates the hidden window and loads the enrolled server in the background
  // so opening the main window reveals an already-rendered SPA immediately.
  preloadAuthenticated(origin: string): void {
    if (this.#gatewayModeActive) return;
    const serverUrl = this.#serverUrl();
    if (
      !serverUrl ||
      !sameOrigin(serverUrl, origin) ||
      !this.#ctx?.config.get().computerId
    )
      return;
    if (!this.#window) {
      this.#pendingShow = false;
      this.#ensureWindow();
    }
    this.#navigateToServer(origin, { reason: "prewarm" });
  }

  #clampBounds(bounds: WindowBounds): WindowBounds {
    const displays = screen?.getAllDisplays?.() ?? [];
    const workAreas = displays
      .map((display) => display?.workArea)
      .filter((area): area is DisplayWorkArea => Boolean(area));
    const primaryWorkArea = screen?.getPrimaryDisplay?.()?.workArea;
    return clampWindowBounds(bounds, workAreas, primaryWorkArea);
  }

  #ensureWindowOnScreen(options?: {
    readonly allowWhileMinimized?: boolean;
  }): void {
    const window = this.#window;
    if (
      !window ||
      window.isDestroyed() ||
      (!options?.allowWhileMinimized && window.isMinimized()) ||
      window.isMaximized() ||
      window.isFullScreen?.()
    ) {
      return;
    }
    const current = window.getNormalBounds();
    const clamped = this.#clampBounds(current);
    if (!isValidRect(clamped)) return;
    if (
      clamped.x === current.x &&
      clamped.y === current.y &&
      clamped.width === current.width &&
      clamped.height === current.height
    ) {
      return;
    }
    window.setBounds(clamped);
    this.#ctx!.config.update({ window: clamped });
  }

  #ensureWindow(): void {
    if (this.#window) return;
    const saved = this.#ctx!.config.get().window;
    const bounds = saved ? this.#clampBounds(saved) : undefined;
    const colors = currentShellColors();
    const windowChrome = chrome(process.platform, colors);
    const window = new BaseWindow({
      ...(bounds ?? {
        width: DEFAULT_WINDOW_WIDTH,
        height: DEFAULT_WINDOW_HEIGHT,
      }),
      minWidth: 800,
      minHeight: 560,
      show: false,
      title: "LingerX",
      backgroundColor: colors.canvas,
      icon: nativeImage.createFromBuffer(Buffer.from(iconPng)),
      ...windowChrome,
    });
    const titlebar =
      windowChrome.frame === false
        ? new WebContentsView({
            webPreferences: {
              preload: this.#options.shellPreload,
              contextIsolation: true,
              sandbox: true,
              nodeIntegration: false,
              spellcheck: false,
            },
          })
        : undefined;
    titlebar?.setBackgroundColor(colors.canvas);
    if (titlebar) window.contentView.addChildView(titlebar);
    this.#window = window;
    this.#titlebar = titlebar;

    let lastLayoutWidth = -1;
    let lastLayoutHeight = -1;
    let htmlFullScreen = false;
    let lastLayoutHtmlFullScreen = false;
    const activeView = (): WebContentsView | undefined =>
      this.#gatewayModeActive ? this.#gatewayView : this.#content;
    const layout = (): void => {
      if (window.isDestroyed()) return;
      const viewBounds =
        typeof window.contentView.getBounds === "function"
          ? window.contentView.getBounds()
          : undefined;
      const contentBounds = window.getContentBounds();
      let width =
        viewBounds && viewBounds.width > 0
          ? viewBounds.width
          : contentBounds.width;
      let height =
        viewBounds && viewBounds.height > 0
          ? viewBounds.height
          : contentBounds.height;
      // On Linux X11 with frameless CSD windows, GNOME can briefly include
      // _GTK_FRAME_EXTENTS in window/content bounds while maximizing before
      // clearing the extents; cap maximized layout to the display's workArea.
      if (
        process.platform === "linux" &&
        window.isMaximized() &&
        !window.isFullScreen?.()
      ) {
        const workArea = screen?.getDisplayMatching?.(
          window.getBounds(),
        )?.workArea;
        if (workArea && workArea.width > 0 && workArea.height > 0) {
          width = Math.min(width, workArea.width);
          height = Math.min(height, workArea.height);
        }
      }
      if (width <= 0 || height <= 0) return;
      if (
        width === lastLayoutWidth &&
        height === lastLayoutHeight &&
        htmlFullScreen === lastLayoutHtmlFullScreen
      )
        return;
      lastLayoutWidth = width;
      lastLayoutHeight = height;
      lastLayoutHtmlFullScreen = htmlFullScreen;
      const top =
        titlebar && !htmlFullScreen ? Math.min(TITLEBAR_HEIGHT, height) : 0;
      titlebar?.setVisible?.(!htmlFullScreen);
      titlebar?.setBounds(
        htmlFullScreen
          ? { x: 0, y: 0, width: 0, height: 0 }
          : { x: 0, y: 0, width, height: top },
      );
      activeView()?.setBounds({
        x: 0,
        y: top,
        width,
        height: Math.max(0, height - top),
      });
    };
    const setHtmlFullScreen = (active: boolean): void => {
      if (htmlFullScreen === active) return;
      htmlFullScreen = active;
      if (
        process.platform === "darwin" &&
        !window.isDestroyed() &&
        typeof window.setWindowButtonVisibility === "function"
      ) {
        window.setWindowButtonVisibility(!active);
      }
      scheduleLayout();
    };
    const layoutTimers = new Set<ReturnType<typeof setTimeout>>();
    const clearLayoutTimers = (): void => {
      for (const timer of layoutTimers) clearTimeout(timer);
      layoutTimers.clear();
    };
    // GNOME X11 can emit `resize` before CSD frame extents update and settle
    // the final window size after `maximize`/`unmaximize` without a second
    // `resize`; re-check on `contentView` bounds-changed and after WM settle.
    const scheduleLayout = (): void => {
      layout();
      clearLayoutTimers();
      for (const delayMs of [50, 150, 300]) {
        const timer = setTimeout(() => {
          layoutTimers.delete(timer);
          layout();
        }, delayMs);
        timer.unref?.();
        layoutTimers.add(timer);
      }
    };
    this.#relayout = () => {
      lastLayoutWidth = -1;
      layout();
    };
    this.#setHtmlFullScreen = setHtmlFullScreen;
    if (!this.#gatewayModeActive) {
      this.#attachFullContentView(window);
    }
    layout();
    window.contentView.on?.("bounds-changed", layout);
    window.on("leave-full-screen", () => {
      // BaseWindow + WebContentsView does not automatically exit DOM fullscreen
      // when OS fullscreen is exited via Ctrl+Cmd+F / F11 / menu bar.
      const currentContents = this.#content?.webContents;
      if (htmlFullScreen && currentContents && !currentContents.isDestroyed()) {
        void currentContents
          .executeJavaScript(
            "if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});",
          )
          .catch(() => undefined);
      }
      setHtmlFullScreen(false);
    });
    for (const event of [
      "maximize",
      "unmaximize",
      "enter-full-screen",
      "leave-full-screen",
      "focus",
      "blur",
    ] as const)
      window.on(event as "focus", () => {
        this.#pushState();
        if (event === "blur" && this.#content) {
          this.#syncShellThemeVariantFromWorkspace(this.#content.webContents);
        }
      });
    for (const event of ["unmaximize", "leave-full-screen", "restore"] as const)
      window.on(event as "restore", () => this.#ensureWindowOnScreen());
    for (const event of [
      "resize",
      "resized",
      "maximize",
      "unmaximize",
      "enter-full-screen",
      "leave-full-screen",
      "restore",
      "show",
    ] as const)
      window.on(event as "resize", scheduleLayout);
    // Keyboard focus belongs to the page, not the title bar: only hand it over
    // when the title bar holds focus so other child views (such as link
    // previews) keep their keyboard focus across window switches.
    if (titlebar) {
      const focusContent = (): void => {
        const target = activeView()?.webContents;
        if (target && !target.isDestroyed()) target.focus();
      };
      window.on("focus", () => {
        if (
          !titlebar.webContents.isDestroyed() &&
          titlebar.webContents.isFocused()
        )
          focusContent();
      });
      titlebar.webContents.on("focus", focusContent);
    }

    if (titlebar) this.#guardTitlebar(titlebar.webContents);
    window.on("show", () => {
      this.#artifactPreviews.resumeSuspended();
    });
    window.on("close", (event) => {
      this.#pendingShow = false;
      this.#clearRevealTimer();
      const { x, y, width, height } = window.getNormalBounds();
      this.#ctx!.config.update({ window: { x, y, width, height } });
      if (this.#quitting) return;
      event.preventDefault();
      if (this.#handlingClose) return;
      const hideDecision = this.#options.hideOnClose?.() ?? true;
      if (
        typeof hideDecision === "boolean" ||
        typeof hideDecision === "string"
      ) {
        if (hideDecision === "keep-open") return;
        if (hideDecision === true || hideDecision === "hide") {
          this.#artifactPreviews.suspendAll();
          window.hide();
          this.#options.onHiddenOnClose?.();
          return;
        }
        this.#quitFromClose(window);
        return;
      }
      this.#handlingClose = true;
      void hideDecision
        .catch((): WindowCloseDecision => false)
        .then(async (decision) => {
          if (this.#quitting || window.isDestroyed()) return;
          if (decision === "keep-open") return;
          if (decision === true || decision === "hide") {
            this.#artifactPreviews.suspendAll();
            window.hide();
            this.#options.onHiddenOnClose?.();
            return;
          }
          await this.#quitFromCloseInner(window);
        })
        .finally(() => {
          this.#handlingClose = false;
        });
    });
    let cleanedUp = false;
    const cleanupWindow = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearLayoutTimers();
      if (!window.isDestroyed())
        window.contentView.off?.("bounds-changed", layout);
      this.#voiceWindow?.close();
      this.#previews.closeAll();
      this.#artifactPreviews.closeAll();
      if (titlebar && !titlebar.webContents.isDestroyed())
        titlebar.webContents.close();
      if (this.#content && !this.#content.webContents.isDestroyed())
        this.#content.webContents.close();
      if (this.#gatewayView && !this.#gatewayView.webContents.isDestroyed())
        this.#gatewayView.webContents.close();
      if (this.#window === window) {
        this.#clearRevealTimer();
        this.#window = undefined;
        this.#titlebar = undefined;
        this.#content = undefined;
        this.#gatewayView = undefined;
        this.#relayout = undefined;
        this.#setHtmlFullScreen = undefined;
        this.#cleanupWindow = undefined;
        this.#pendingTargetOrigin = undefined;
        this.#showingShellPage = "none";
        this.#shellPageMode = "none";
        this.#shellPageContent = undefined;
        this.#offlineActionToken = undefined;
        this.#loadFailed = false;
        this.#awaitingFailedLoadCommit = false;
        this.#loadFailureSeq += 1;
        this.#pendingShow = false;
        this.#pendingNavigatePath = undefined;
        this.#handlingClose = false;
      }
    };
    this.#cleanupWindow = cleanupWindow;
    window.on("closed", cleanupWindow);

    void titlebar?.webContents
      .loadURL(`${SHELL_ORIGIN}/titlebar`)
      .catch(() => undefined);
  }

  #attachFullContentView(window: BaseWindow): void {
    const colors = currentShellColors();
    const content = new WebContentsView({
      webPreferences: {
        preload: this.#options.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        // Keep Room SSE updates, unread badges, and local model progress
        // flowing while the window is hidden in the tray or occluded.
        backgroundThrottling: false,
      },
    });
    content.setBackgroundColor(colors.content);
    window.contentView.addChildView(content);
    this.#content = content;
    content.webContents.on("did-finish-load", () => {
      if (!this.backendUpgrade.repaint.delete(content.webContents)) return;
      this.#relayout?.();
      content.webContents.invalidate?.();
    });
    content.webContents.on("enter-html-full-screen", () =>
      this.#setHtmlFullScreen?.(true),
    );
    content.webContents.on("leave-html-full-screen", () =>
      this.#setHtmlFullScreen?.(false),
    );
    content.webContents.on("did-navigate", () =>
      this.#setHtmlFullScreen?.(false),
    );
    content.webContents.on("render-process-gone", () =>
      this.#setHtmlFullScreen?.(false),
    );
    this.#guardContent(content.webContents);
  }

  #guardGatewayView(contents: WebContents): void {
    const isGatewayUrl = (url: string): boolean =>
      url === `${SHELL_ORIGIN}/gateway.html` ||
      url === `${SHELL_ORIGIN}/gateway`;
    contents.on("will-navigate", (event, url) => {
      if (!isGatewayUrl(url)) event.preventDefault();
    });
    contents.on("will-redirect", (event, url) => {
      if (!isGatewayUrl(url)) event.preventDefault();
    });
    contents.on("will-frame-navigate", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("did-finish-load", () => {
      if (this.#gatewayView?.webContents === contents) {
        this.#gatewayLoaded = true;
        this.#flushPendingGatewayNavigate();
      }
      this.#revealIfPending();
    });
  }

  #flushPendingGatewayNavigate(): void {
    const target = this.#pendingGatewayNavigate;
    const wc = this.#gatewayView?.webContents;
    if (!target || !wc || wc.isDestroyed() || !this.#gatewayLoaded) return;
    this.#pendingGatewayNavigate = undefined;
    try {
      wc.send(POWER_AWAKE_IPC.gatewayConsoleNavigate, target);
    } catch {
      // Best-effort navigation push.
    }
  }

  #applyThemeColors(colors: ShellColors): void {
    const window = this.#window;
    if (!window || window.isDestroyed()) return;
    window.setBackgroundColor(colors.canvas);
    this.#titlebar?.setBackgroundColor(colors.canvas);
    this.#content?.setBackgroundColor(colors.content);
    this.#gatewayView?.setBackgroundColor(colors.content);
    if (process.platform === "win32") {
      window.setTitleBarOverlay?.(titleBarOverlayOptions(colors));
    }
    if (
      this.#coldStartRecoveryLoaded &&
      this.#content &&
      !this.#content.webContents.isDestroyed() &&
      isColdStartRecoveryUrl(this.#content.webContents.getURL())
    ) {
      const theme = this.#resolveRecoveryShellTheme();
      void this.#content.webContents
        .executeJavaScript(
          `window.__lingerSetColdStartTheme?.(${JSON.stringify(theme)})`,
        )
        .catch(() => undefined);
    } else if (this.#content) {
      this.#syncShellThemeVariantFromWorkspace(this.#content.webContents);
    }
  }

  #onShellThemeApplied(): void {
    const contents = this.#content?.webContents;
    if (!contents || contents.isDestroyed()) return;
    if (
      this.#coldStartRecoveryLoaded &&
      isColdStartRecoveryUrl(contents.getURL())
    ) {
      const theme = this.#resolveRecoveryShellTheme();
      void contents
        .executeJavaScript(
          `window.__lingerSetColdStartTheme?.(${JSON.stringify(theme)})`,
        )
        .catch(() => undefined);
      return;
    }
    this.#syncShellThemeVariantFromWorkspace(contents);
  }

  #quitFromClose(window: BaseWindow): void {
    const pending = this.#quitFromCloseInner(window);
    if (pending) {
      this.#handlingClose = true;
      void pending.finally(() => {
        this.#handlingClose = false;
      });
    }
  }

  #quitFromCloseInner(window: BaseWindow): Promise<void> | undefined {
    if (this.#options.requestQuit) {
      const result = this.#options.requestQuit();
      return result instanceof Promise ? result : undefined;
    }
    if (!window.isDestroyed()) {
      this.#quitting = true;
      window.close();
    }
    return undefined;
  }

  #scheduleRevealFallback(): void {
    this.#clearRevealTimer();
    const timer = setTimeout(() => {
      this.#revealTimer = undefined;
      this.#revealIfPending();
    }, REVEAL_FALLBACK_MS);
    timer.unref?.();
    this.#revealTimer = timer;
  }

  #clearRevealTimer(): void {
    if (!this.#revealTimer) return;
    clearTimeout(this.#revealTimer);
    this.#revealTimer = undefined;
  }

  #revealIfPending(): void {
    this.#clearRevealTimer();
    if (!this.#pendingShow || !this.#window || this.#window.isDestroyed())
      return;
    this.#pendingShow = false;
    this.#options.onBeforeShow?.();
    const wasMinimized = this.#window.isMinimized();
    if (wasMinimized) this.#window.restore();
    this.#ensureWindowOnScreen({ allowWhileMinimized: wasMinimized });
    if (process.env.LINGER_NO_FOCUS === "1") {
      this.#window.showInactive();
    } else {
      this.#window.show();
      this.#window.focus();
    }
  }

  // Points the app at another server; false when the address is invalid.
  // `movedFrom` names the origin the same server answered at before (the
  // installer moved this computer's server off a taken port): the window
  // follows it as `server.moved`, which keeps this computer's enrollment,
  // instead of `server.changed`, which drops it.
  setServer(
    value: string,
    movedFrom?: string,
    options?: { reason?: WindowLoadReason },
  ): boolean {
    const serverUrl = parseServerUrl(value);
    if (!serverUrl) return false;
    const ctx = this.#ctx!;
    const previous = ctx.config.get().serverUrl;
    const { moved, changed } = serverSwitch(previous, serverUrl, movedFrom);
    const reason: WindowLoadReason =
      options?.reason ?? (moved ? "port_moved" : "server_changed");
    const navigation = { movedFrom, reason };
    const state = this.#loadState();
    const decision = windowLoadDecision(state, previous, serverUrl, navigation);
    if (
      decision.action === "noop" &&
      previous !== undefined &&
      !sameOrigin(previous, serverUrl)
    ) {
      return true;
    }
    if (serverUrl !== previous) ctx.config.update({ serverUrl });
    if (moved) ctx.bus.emit("server.moved", movedFrom!, serverUrl);
    if (changed) ctx.bus.emit("server.changed", serverUrl);
    this.#loadFailureSeq += 1;
    if (this.#pendingNavigationTimer !== undefined) {
      clearImmediate(this.#pendingNavigationTimer);
      this.#pendingNavigationTimer = undefined;
    }
    if (this.deferBackendNavigation?.(serverUrl, reason)) return true;
    // During re-setup ("Set Up Again" / "Back to Setup"), the existing main
    // window stays hidden until enroll() and awaitAgents() finish; defer
    // hidden `local_ready` navigation so `preloadAuthenticated()` owns it.
    const deferHiddenLocalReady =
      reason === "local_ready" &&
      this.#window !== undefined &&
      !this.#window.isDestroyed() &&
      this.#isWindowHidden(this.#window) &&
      !this.#pendingShow;
    if (!deferHiddenLocalReady) {
      this.#pendingNavigationTimer = setImmediate(() => {
        this.#pendingNavigationTimer = undefined;
        if (this.#quitting) return;
        this.#navigateToServer(serverUrl, navigation);
      });
    }
    return true;
  }

  loadServer(reason: WindowLoadReason = "retry"): void {
    this.#loadConfiguredServer(reason);
  }

  #loadConfiguredServer(reason: WindowLoadReason): void {
    const serverUrl = this.#serverUrl();
    if (!serverUrl) {
      this.#loadOffline();
      return;
    }
    if (reason === "boot" && this.#options.localServerResumable) {
      const seq = ++this.#loadFailureSeq;
      void this.#options
        .localServerResumable(serverUrl)
        .catch(() => false)
        .then((resumable) => {
          if (
            this.#quitting ||
            seq !== this.#loadFailureSeq ||
            this.#pendingTargetOrigin !== undefined ||
            this.#serverUrl() !== serverUrl
          ) {
            return;
          }
          if (resumable) {
            this.showStarting();
          } else {
            this.#navigateToServer(serverUrl, { reason });
          }
        });
      return;
    }
    this.#navigateToServer(serverUrl, { reason });
  }

  #loadState(): WindowLoadState {
    const contents = this.#content?.webContents;
    return {
      currentUrl:
        contents && !contents.isDestroyed() ? contents.getURL() : undefined,
      pendingTargetOrigin: this.#pendingTargetOrigin,
      showingShellPage: this.#showingShellPage,
      loadFailed: this.#loadFailed,
    };
  }

  #navigateToServer(
    targetOrigin: string,
    options: { movedFrom?: string; reason: WindowLoadReason },
  ): void {
    const contents = this.#content?.webContents;
    if (!contents || contents.isDestroyed()) return;
    const decision = windowLoadDecision(
      this.#loadState(),
      this.#serverUrl(),
      targetOrigin,
      options,
    );
    if (decision.action === "noop" || !decision.targetUrl) return;
    this.#loadFailureSeq += 1;
    this.#workspaceNavigationSeq += 1;
    this.#pendingTargetOrigin = new URL(decision.targetUrl).origin;
    this.#pendingWorkspaceNavigationUrl = decision.targetUrl;
    const workspaceTargetKey = `workspace:${decision.targetUrl}`;
    if (this.#rendererCrashTargetKey !== workspaceTargetKey) {
      this.#resetRendererCrashWindow(workspaceTargetKey);
    }
    this.#showingShellPage = "none";
    this.#shellPageMode = "none";
    this.#shellPageContent = undefined;
    this.#offlineActionToken = undefined;
    this.#recoveryActionToken = undefined;
    this.#coldStartRecoveryState = undefined;
    this.#coldStartRecoveryLoaded = false;
    this.#pendingStartFailure = undefined;
    this.#recoveryReloadAttempted = false;
    this.#updatingProgress = undefined;
    this.#updatingPageLoaded = false;
    this.#loadFailed = false;
    this.#awaitingFailedLoadCommit = false;
    this.#loadStartedAt = Date.now();
    this.#lastLoadReason = decision.reason;
    void contents.loadURL(decision.targetUrl).catch(() => undefined);
  }

  // While the services on this computer restart on a new version; the
  // server's own pages would fail until they are back.
  showUpdating(): void {
    this.#loadLocal("updating", "1");
  }

  // Shows `app://offline/?updating=1` and pushes subsequent progress in-place.
  showUpdatingProgress(progress: UpdatingProgressState): void {
    if (this.deferBackendNavigation) return;
    const normalized: UpdatingProgressState = {
      title: progress.title,
      detail: progress.detail,
      percent: Math.max(0, Math.min(100, Math.round(progress.percent))),
      tone: progress.tone === "rollback" ? "rollback" : "normal",
    };
    this.#updatingProgress = normalized;
    const contents = this.#content?.webContents;
    if (!contents || contents.isDestroyed()) return;
    if (
      this.#updatingPageLoaded &&
      this.#showingShellPage === "starting" &&
      contents.getURL().startsWith(OFFLINE_ORIGIN)
    ) {
      this.#pushUpdatingProgress(contents, normalized);
      return;
    }
    this.#updatingPageLoaded = false;
    this.#loadFailureSeq += 1;
    this.#workspaceNavigationSeq += 1;
    this.#pendingTargetOrigin = undefined;
    this.#showingShellPage = "starting";
    this.#shellPageMode = "updating-progress";
    this.#loadFailed = false;
    this.#awaitingFailedLoadCommit = false;
    const url = new URL(`${OFFLINE_ORIGIN}/`);
    url.searchParams.set("updating", "1");
    url.searchParams.set("title", normalized.title);
    url.searchParams.set("detail", normalized.detail);
    url.searchParams.set("percent", String(normalized.percent));
    url.searchParams.set("tone", normalized.tone ?? "normal");
    void contents.loadURL(url.toString()).catch(() => undefined);
  }

  #pushUpdatingProgress(
    contents: WebContents,
    progress: UpdatingProgressState,
  ): void {
    if (contents.isDestroyed()) return;
    const script = `window.__lingerSetUpdateProgress?.(${JSON.stringify(progress)})`;
    void contents.executeJavaScript(script).catch(() => undefined);
  }

  // While the services on this computer start again after the app or the
  // computer restarted.
  showStarting(): void {
    this.#loadLocal("starting", "1");
  }

  // The services on this computer did not start; Try Again starts them again.
  showStartFailed(reason: string): void {
    this.#coldStartRecoveryState = undefined;
    this.#coldStartRecoveryLoaded = false;
    this.#recoveryActionToken = undefined;
    this.#pendingStartFailure = reason;
    this.#loadLocal("failed", reason);
  }

  // Shows the standalone cold-start recovery shell page (app://shell/startup-recovery-lingerx.html),
  // completely independent of the local Web/TeamHub server. Persists recovery state
  // even if the window has not been created yet (e.g. --background boot) so opening
  // the window later never lands on a blank white screen.
  showColdStartRecovery(state: ColdStartRecoveryState): void {
    const canSend = this.#canSendDiagnostics();
    const revision = ++this.#coldStartRecoveryRevision;
    const enriched: ColdStartRecoveryState = {
      ...state,
      revision,
      canSendDiagnostics: canSend || state.canSendDiagnostics,
    };
    this.#coldStartRecoveryState = enriched;
    this.#workspaceNavigationSeq += 1;
    this.#pendingStartFailure = undefined;
    this.#pendingWorkspaceNavigationUrl = undefined;
    this.#updatingProgress = undefined;
    this.#updatingPageLoaded = false;
    this.#recoveryReloadAttempted = false;
    if (this.#rendererCrashTargetKey !== "recovery") {
      this.#resetRendererCrashWindow("recovery");
    }
    const busy =
      enriched.phase === "starting" ||
      enriched.phase === "auto-retrying" ||
      enriched.phase === "retrying";
    this.#pendingTargetOrigin = undefined;
    this.#showingShellPage = busy ? "starting" : "start-failed";
    this.#shellPageMode = busy ? "starting" : "start-failed";
    this.#loadFailed = !busy;
    this.#awaitingFailedLoadCommit = false;
    const contents = this.#content?.webContents;
    if (!contents || contents.isDestroyed()) {
      this.#shellPageContent = undefined;
      this.#coldStartRecoveryLoaded = false;
      return;
    }
    this.#shellPageContent = contents;
    if (
      this.#coldStartRecoveryLoaded &&
      isColdStartRecoveryUrl(contents.getURL())
    ) {
      this.#pushColdStartRecoveryState(contents, enriched);
      return;
    }
    this.#loadColdStartRecoveryPage();
  }

  clearColdStartRecovery(): void {
    this.#coldStartRecoveryState = undefined;
    this.#coldStartRecoveryLoaded = false;
    this.#recoveryActionToken = undefined;
    this.#pendingStartFailure = undefined;
    this.#recoveryReloadAttempted = false;
  }

  coldStartRecoveryState(): ColdStartRecoveryState | undefined {
    return this.#coldStartRecoveryState;
  }

  #canSendDiagnostics(): boolean {
    try {
      return Boolean(
        this.#ctx?.get<DiagnosticsModule>("Diagnostics").uploadUrl(),
      );
    } catch {
      return false;
    }
  }

  #themeVariantFilePath(): string | undefined {
    if (this.#options.themeVariantFile) return this.#options.themeVariantFile;
    try {
      const dir = app?.getPath?.("userData");
      if (!dir) return undefined;
      return path.join(dir, "cold-start-theme-variant.json");
    } catch {
      return undefined;
    }
  }

  #readPersistedShellThemeVariant(): RecoveryShellTheme | undefined {
    if (this.#persistedShellThemeLoaded) {
      return this.#persistedShellThemeVariant;
    }
    this.#persistedShellThemeLoaded = true;
    const file = this.#themeVariantFilePath();
    if (!file) return undefined;
    try {
      const info = lstatSync(file);
      if (info.isSymbolicLink() || !info.isFile() || info.size > 1024) {
        this.#ctx?.log.warn("window.theme_variant_read_rejected", {
          reason: info.isSymbolicLink() ? "symlink" : "invalid_file",
        });
        this.#persistedShellThemeVariant = undefined;
        return undefined;
      }
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        theme?: unknown;
      };
      this.#persistedShellThemeVariant = normalizeRecoveryShellTheme(
        parsed?.theme,
      );
    } catch {
      this.#persistedShellThemeVariant = undefined;
    }
    return this.#persistedShellThemeVariant;
  }

  #writePersistedShellThemeVariant(theme: RecoveryShellTheme): void {
    const file = this.#themeVariantFilePath();
    if (!file) {
      this.#persistedShellThemeLoaded = true;
      this.#persistedShellThemeVariant = theme;
      return;
    }
    const dir = path.dirname(file);
    let tmpFile: string | undefined;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const dirInfo = lstatSync(dir);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
        this.#ctx?.log.warn("window.theme_variant_write_rejected", {
          reason: "invalid_dir",
        });
        return;
      }
      try {
        const targetInfo = lstatSync(file);
        if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
          this.#ctx?.log.warn("window.theme_variant_write_rejected", {
            reason: targetInfo.isSymbolicLink() ? "symlink" : "invalid_target",
          });
          return;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          return;
        }
      }
      tmpFile = path.join(
        dir,
        `.cold-start-theme-variant.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
      );
      writeFileSync(tmpFile, `${JSON.stringify({ theme })}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      try {
        const recheck = lstatSync(file);
        if (recheck.isSymbolicLink() || !recheck.isFile()) {
          this.#ctx?.log.warn("window.theme_variant_write_rejected", {
            reason: recheck.isSymbolicLink() ? "symlink" : "invalid_target",
          });
          try {
            unlinkSync(tmpFile);
          } catch {
            // Best-effort temp cleanup.
          }
          return;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          try {
            unlinkSync(tmpFile);
          } catch {
            // Best-effort temp cleanup.
          }
          return;
        }
      }
      renameSync(tmpFile, file);
      tmpFile = undefined;
      this.#persistedShellThemeLoaded = true;
      this.#persistedShellThemeVariant = theme;
    } catch {
      if (tmpFile) {
        try {
          unlinkSync(tmpFile);
        } catch {
          // Best-effort temp cleanup.
        }
      }
      // Best-effort sidecar persistence; never disrupt navigation.
    }
  }

  #isManagedLocalWorkspaceContent(contents: WebContents): boolean {
    if (contents.isDestroyed() || this.#content?.webContents !== contents) {
      return false;
    }
    if (this.#showingShellPage !== "none") return false;
    const config = this.#ctx?.config.get();
    if (!config || config.localServer !== true || !config.serverUrl) {
      return false;
    }
    const currentUrl = contents.getURL();
    return Boolean(currentUrl && sameOrigin(currentUrl, config.serverUrl));
  }

  #syncShellThemeVariantFromWorkspace(contents: WebContents): void {
    if (
      typeof contents.executeJavaScript !== "function" ||
      !this.#isManagedLocalWorkspaceContent(contents)
    ) {
      return;
    }
    const expectedSeq = this.#workspaceNavigationSeq;
    let expectedOrigin = "";
    try {
      expectedOrigin = new URL(contents.getURL()).origin;
    } catch {
      return;
    }
    void Promise.resolve(
      contents.executeJavaScript(
        '(() => { try { return localStorage.getItem("linger.theme"); } catch { return null; } })()',
      ),
    )
      .then((value: unknown) => {
        if (
          expectedSeq !== this.#workspaceNavigationSeq ||
          !this.#isManagedLocalWorkspaceContent(contents)
        ) {
          return;
        }
        let currentOrigin: string;
        try {
          currentOrigin = new URL(contents.getURL()).origin;
        } catch {
          return;
        }
        if (currentOrigin !== expectedOrigin) return;
        const normalized = normalizeRecoveryShellTheme(value);
        if (normalized) this.#writePersistedShellThemeVariant(normalized);
      })
      .catch(() => undefined);
  }

  #pruneRendererCrashWindow(now: number): void {
    const cutoff = now - RENDERER_CRASH_WINDOW_MS;
    while (
      this.#rendererCrashLoadTimes.length > 0 &&
      this.#rendererCrashLoadTimes[0]! <= cutoff
    ) {
      this.#rendererCrashLoadTimes.shift();
    }
    if (this.#rendererCrashLoadTimes.length < RENDERER_CRASH_MAX_RELOADS) {
      this.#rendererCrashLimitWarned = false;
    }
  }

  #resetRendererCrashWindow(targetKey?: string): void {
    this.#rendererCrashLoadTimes = [];
    this.#rendererCrashLimitWarned = false;
    this.#rendererCrashTargetKey = targetKey;
  }

  #resolveRecoveryShellTheme(): RecoveryShellTheme {
    const configTheme = normalizeRecoveryShellTheme(
      this.#ctx?.config.get().theme,
    );
    if (configTheme === "black" || configTheme === "light") {
      return configTheme;
    }
    const persisted = this.#readPersistedShellThemeVariant();
    if (configTheme === "dark") {
      return persisted === "black" ? "black" : "dark";
    }
    if (configTheme === "system") {
      return "system";
    }
    return persisted ?? "system";
  }

  #recordRendererCrash(
    reason: string,
    targetKey: string,
  ): "reload" | "fallback" | "suppressed" {
    const now = Date.now();
    if (this.#rendererCrashTargetKey !== targetKey) {
      this.#resetRendererCrashWindow(targetKey);
    } else {
      this.#pruneRendererCrashWindow(now);
    }
    const activeCount = this.#rendererCrashLoadTimes.length;
    if (activeCount >= RENDERER_CRASH_MAX_RELOADS) {
      if (!this.#rendererCrashLimitWarned) {
        this.#rendererCrashLimitWarned = true;
        this.#ctx?.log.warn("window.render_process_gone", {
          reason,
          crash_count: activeCount,
          limit_reached: true,
        });
      }
      return "suppressed";
    }
    this.#rendererCrashLoadTimes.push(now);
    const nextCount = this.#rendererCrashLoadTimes.length;
    if (nextCount < RENDERER_CRASH_MAX_RELOADS) {
      this.#ctx?.log.warn("window.render_process_gone", {
        reason,
        crash_count: nextCount,
      });
      return "reload";
    }
    this.#rendererCrashLimitWarned = true;
    this.#ctx?.log.warn("window.render_process_gone", {
      reason,
      crash_count: nextCount,
      limit_reached: true,
    });
    return "fallback";
  }

  #reloadPendingWorkspaceIfAllowed(contents: WebContents): void {
    if (!this.#pendingWorkspaceNavigationUrl || contents.isDestroyed()) return;
    this.#pruneRendererCrashWindow(Date.now());
    if (this.#rendererCrashLoadTimes.length >= RENDERER_CRASH_MAX_RELOADS) {
      return;
    }
    void contents
      .loadURL(this.#pendingWorkspaceNavigationUrl)
      .catch(() => undefined);
  }

  #loadColdStartRecoveryPage(): void {
    const contents = this.#content?.webContents;
    if (!contents || contents.isDestroyed()) return;
    this.#loadFailureSeq += 1;
    this.#coldStartRecoveryLoaded = false;
    this.#shellPageContent = contents;
    void contents.loadURL(COLD_START_RECOVERY_URL).catch(() => undefined);
  }

  #pushColdStartRecoveryState(
    contents: WebContents,
    state: ColdStartRecoveryState,
  ): void {
    if (contents.isDestroyed()) return;
    const script = `window.__lingerUpdateColdStartRecovery?.(${JSON.stringify(state)})`;
    void contents.executeJavaScript(script).catch(() => undefined);
  }

  #loadLocal(mode: "updating" | "starting" | "failed", value: string): void {
    if (this.deferBackendNavigation && mode !== "failed") return;
    if (mode !== "failed") {
      this.#pendingStartFailure = undefined;
    }
    this.#updatingProgress = undefined;
    this.#updatingPageLoaded = false;
    const contents = this.#content?.webContents;
    if (
      mode === "starting" &&
      contents &&
      !contents.isDestroyed() &&
      this.#showingShellPage === "starting" &&
      this.#shellPageMode === "starting" &&
      this.#shellPageContent === contents
    ) {
      return;
    }
    this.#loadFailureSeq += 1;
    this.#workspaceNavigationSeq += 1;
    this.#pendingTargetOrigin = undefined;
    this.#showingShellPage = mode === "failed" ? "start-failed" : "starting";
    this.#shellPageMode = mode === "failed" ? "start-failed" : mode;
    this.#shellPageContent =
      contents && !contents.isDestroyed() ? contents : undefined;
    this.#loadFailed = mode === "failed";
    this.#awaitingFailedLoadCommit = false;
    const url = new URL(`${OFFLINE_ORIGIN}/`);
    url.searchParams.set(mode, value);
    // Send Diagnostics shows only while a diagnostics server is set up.
    if (
      mode === "failed" &&
      this.#ctx!.get<DiagnosticsModule>("Diagnostics").uploadUrl()
    )
      url.searchParams.set("send", "1");
    void contents?.loadURL(url.toString()).catch(() => undefined);
  }

  #serverUrl(): string | undefined {
    return this.#ctx!.config.get().serverUrl;
  }

  #loadOffline(error?: string, managed = false): void {
    this.#loadFailureSeq += 1;
    this.#workspaceNavigationSeq += 1;
    this.#pendingTargetOrigin = undefined;
    this.#showingShellPage = "offline";
    this.#shellPageMode = "offline";
    this.#shellPageContent = undefined;
    this.#loadFailed = Boolean(error);
    this.#awaitingFailedLoadCommit = false;
    const url = new URL(`${OFFLINE_ORIGIN}/`);
    const serverUrl = this.#serverUrl();
    if (serverUrl) {
      url.searchParams.set("server", serverUrl);
      url.searchParams.set("managed", managed ? "1" : "0");
    }
    if (error) url.searchParams.set("error", error);
    void this.#content?.webContents
      .loadURL(url.toString())
      .catch(() => undefined);
  }

  #titlebarState(): TitlebarState {
    const window = this.#window;
    return {
      platform: process.platform as ShellPlatform,
      maximized: window?.isMaximized() ?? false,
      focused: window?.isFocused() ?? false,
    };
  }

  #pushState(locale?: TitlebarState["locale"]): void {
    const contents = this.#titlebar?.webContents;
    if (contents && !contents.isDestroyed()) {
      const state = this.#titlebarState();
      contents.send(
        SHELL_IPC.stateEvent,
        locale ? { ...state, locale } : state,
      );
    }
  }

  #fromTitlebar(event: { sender: WebContents }): boolean {
    return (
      event.sender === this.#titlebar?.webContents &&
      event.sender.getURL().startsWith(`${SHELL_ORIGIN}/`)
    );
  }

  #command(name: ShellCommand): void {
    const window = this.#window;
    if (!window) return;
    switch (name) {
      case "minimize":
        window.minimize();
        break;
      case "maximize":
        if (window.isMaximized()) window.unmaximize();
        else window.maximize();
        break;
      case "close":
        window.close();
        break;
      case "mobile-companion":
        this.#options.openMobileCompanion?.();
        break;
    }
  }

  // The title bar is a fixed local page: it never navigates or opens windows.
  #guardTitlebar(contents: WebContents): void {
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-frame-navigate", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("did-finish-load", () => this.#pushState());
  }

  #guardContent(contents: WebContents): void {
    contents.on("will-navigate", (event, url) =>
      this.#guard(event, url, contents.getURL()),
    );
    // Redirects inside frames, such as a site in the link preview panel, stay
    // in their frame only when targeting a safe web URL (never app:// or file://)
    // and never when escaping an about:srcdoc / Chat Card sandbox iframe.
    contents.on("will-redirect", (event, url) => {
      const targetUrl = event.url || url;
      if (event.isMainFrame) {
        this.#guard(event, targetUrl, contents.getURL());
        return;
      }
      const frameInfo = readFrameInfo(event.frame);
      const initiatorInfo = readFrameInfo(event.initiator);
      if (
        !allowSubframeNavigation({
          url: targetUrl,
          ...(frameInfo.url !== undefined ? { frameUrl: frameInfo.url } : {}),
          ...(frameInfo.name !== undefined
            ? { frameName: frameInfo.name }
            : {}),
          ...(initiatorInfo.url !== undefined
            ? { initiatorUrl: initiatorInfo.url }
            : {}),
          ...(initiatorInfo.name !== undefined
            ? { initiatorName: initiatorInfo.name }
            : {}),
        })
      ) {
        this.#ctx?.log.warn("window.subframe_redirect_blocked", {
          target: sanitizeTargetUrl(targetUrl),
          fromSrcdoc:
            isSandboxedFragmentFrame(frameInfo) ||
            isSandboxedFragmentFrame(initiatorInfo),
        });
        event.preventDefault();
      }
    });
    // Guard subframe navigations against privileged app:// or file:// schemes
    // and strictly block about:srcdoc / Chat Card iframes from navigating away
    // via window.location.replace(...) or meta-refresh escapes.
    contents.on("will-frame-navigate", (event) => {
      if (event.isMainFrame) return;
      const frameInfo = readFrameInfo(event.frame);
      const initiatorInfo = readFrameInfo(event.initiator);
      if (
        !allowSubframeNavigation({
          url: event.url,
          ...(frameInfo.url !== undefined ? { frameUrl: frameInfo.url } : {}),
          ...(frameInfo.name !== undefined
            ? { frameName: frameInfo.name }
            : {}),
          ...(initiatorInfo.url !== undefined
            ? { initiatorUrl: initiatorInfo.url }
            : {}),
          ...(initiatorInfo.name !== undefined
            ? { initiatorName: initiatorInfo.name }
            : {}),
        })
      ) {
        this.#ctx?.log.warn("window.subframe_navigation_blocked", {
          target: sanitizeTargetUrl(event.url),
          fromSrcdoc:
            isSandboxedFragmentFrame(frameInfo) ||
            isSandboxedFragmentFrame(initiatorInfo),
        });
        event.preventDefault();
      }
    });
    // The trusted page fills blank voice and briefing windows itself.
    contents.setWindowOpenHandler((details) => {
      if (
        isSandboxedFragmentFrame({
          ...(details.referrer?.url !== undefined
            ? { url: details.referrer.url }
            : {}),
          name: details.frameName,
        })
      ) {
        return { action: "deny" };
      }
      const floating = floatingWindow(
        details,
        this.#serverUrl(),
        contents.getURL(),
        this.#window,
      );
      if (floating) return floating;
      if (navigationDecision(details.url, this.#serverUrl()) !== "deny")
        this.#openExternal(details.url);
      return { action: "deny" };
    });
    contents.on("did-create-window", (child, details) => {
      const main = this.#window;
      const frameName = details?.frameName ?? "";
      const resolveWorkArea = (bounds: VoiceWindowArea): VoiceWindowArea =>
        screen.getDisplayMatching(bounds).workArea;
      const displayReboundSources = [
        [
          screen,
          ["display-added", "display-removed", "display-metrics-changed"],
        ] as const,
      ];
      markTransientOverlayWindow(child);
      if (frameName === "linger-commute-card") {
        this.#closeBriefing = acceptVoiceWindow(
          child,
          contents,
          this.#closeBriefing,
          process.platform,
          [],
          undefined,
          {
            resolveWorkArea,
            reboundOn: displayReboundSources,
            revealOnAdopt: true,
          },
        );
        return;
      }
      const kind: VoiceWindowKind =
        isVoiceIslandFrameName(frameName) &&
        voiceIslandSupported(process.platform)
          ? "island"
          : "recording";
      const inset =
        kind === "island" && isVoiceIslandInsetFrameName(frameName)
          ? voiceIslandInset(process.platform)
          : 0;
      const close = acceptVoiceWindow(
        child,
        contents,
        this.#voiceWindow?.close,
        process.platform,
        [
          ...(main && !main.isDestroyed()
            ? [[main, ["show", "restore", "focus"]] as const]
            : []),
          ...displayReboundSources,
        ],
        () => {
          if (!contents.isDestroyed())
            contents.send(IPC.voiceWindowClosed, frameName);
        },
        {
          resolveWorkArea,
          reboundOn: displayReboundSources,
        },
      );
      if (!close) return;
      const tracked = { child, close, frameName, inset, kind };
      this.#voiceWindow = tracked;
      if (kind === "recording") {
        this.#ctx?.bus.emit("meeting-recording.changed", true);
      }
      const targetWorkArea =
        main && !main.isDestroyed()
          ? screen.getDisplayMatching(main.getBounds()).workArea
          : typeof child.getBounds === "function"
            ? screen.getDisplayMatching(child.getBounds()).workArea
            : undefined;
      if (targetWorkArea && typeof child.getBounds === "function") {
        const current = child.getBounds();
        const clampedSize =
          kind === "island"
            ? {
                width: Math.min(targetWorkArea.width, current.width),
                height: Math.min(targetWorkArea.height, current.height),
              }
            : current;
        const { x, y } = voiceWindowPosition(
          clampedSize,
          targetWorkArea,
          inset,
        );
        if (
          kind === "island" &&
          (clampedSize.width !== current.width ||
            clampedSize.height !== current.height)
        ) {
          const min = voiceIslandMinSize(false, targetWorkArea, inset);
          child.setMinimumSize(min.width, min.height);
          child.setBounds({ x, y, ...clampedSize });
        } else {
          child.setPosition(x, y);
        }
      }
      // Reveal non-activatingly via `showInactive()` so opening the floating
      // recording bar or island never steals focus from Zoom/Teams/Lark or main.
      showVoiceWindowInactive(child, process.platform, { resolveWorkArea });
      child.on("closed", () => {
        if (this.#voiceWindow === tracked) {
          this.#voiceWindow = undefined;
          if (tracked.kind === "recording") {
            this.#ctx?.bus.emit("meeting-recording.changed", false);
          }
        }
      });
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on(
      "did-start-navigation",
      (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) {
          this.#awaitingFailedLoadCommit = false;
          this.#workspaceNavigationSeq += 1;
        }
      },
    );
    contents.on("did-fail-load", (_event, code, description, url, isMain) => {
      // -3 is an aborted load, usually a navigation replacing another.
      if (!isMain || code === -3) return;
      if (isColdStartRecoveryUrl(url)) {
        this.#revealIfPending();
        this.#ctx?.log.warn("window.recovery_page_load_failed", {
          code,
          description,
        });
        if (!this.#recoveryReloadAttempted && !this.#quitting) {
          this.#recoveryReloadAttempted = true;
          this.#loadColdStartRecoveryPage();
        } else if (this.#coldStartRecoveryState) {
          this.#loadLocal(
            "failed",
            this.#coldStartRecoveryState.diagnosticsText || description,
          );
        }
        return;
      }
      if (url.startsWith(OFFLINE_ORIGIN)) return;
      if (this.#coldStartRecoveryState) {
        this.#revealIfPending();
        this.#loadColdStartRecoveryPage();
        return;
      }
      const serverUrl = this.#serverUrl();
      // Ignore late failures from an older origin after the server moved or
      // changed, so they never clobber the active navigation with Starting.
      if (serverUrl && !sameOrigin(url, serverUrl)) return;
      this.#revealIfPending();
      this.#loadFailed = true;
      this.#awaitingFailedLoadCommit = true;
      this.#pendingTargetOrigin = undefined;
      this.#ctx!.log.warn("window.load_failed", {
        code,
        description,
        ...(this.#lastLoadReason ? { reason: this.#lastLoadReason } : {}),
      });
      const seq = ++this.#loadFailureSeq;
      const check =
        serverUrl && this.#options.localServerResumable
          ? this.#options.localServerResumable(serverUrl).catch(() => false)
          : Promise.resolve(false);
      const ownership =
        this.#ctx!.config.get().localServer ??
        (serverUrl && this.#options.localServerManaged
          ? this.#options.localServerManaged(serverUrl).catch(() => false)
          : false);
      void Promise.all([check, ownership]).then(([resumable, managed]) => {
        if (
          this.#quitting ||
          seq !== this.#loadFailureSeq ||
          this.#showingShellPage !== "none" ||
          !this.#loadFailed ||
          this.#serverUrl() !== serverUrl
        )
          return;
        if (this.#coldStartRecoveryState) {
          this.#loadColdStartRecoveryPage();
          return;
        }
        if (resumable) this.showStarting();
        else {
          this.#loadOffline(description, managed);
          if (managed) this.#ctx!.bus.emit("local-server.unreachable");
        }
      });
    });
    contents.on("did-finish-load", () => {
      this.#revealIfPending();
      const loadedUrl = contents.getURL();
      if (isColdStartRecoveryUrl(loadedUrl)) {
        this.#coldStartRecoveryLoaded = true;
        this.#recoveryReloadAttempted = false;
        if (this.#coldStartRecoveryState) {
          this.#pushColdStartRecoveryState(
            contents,
            this.#coldStartRecoveryState,
          );
        }
        return;
      }
      const isOffline = loadedUrl.startsWith(OFFLINE_ORIGIN);
      if (isOffline && this.#updatingProgress) {
        this.#updatingPageLoaded = true;
        this.#pushUpdatingProgress(contents, this.#updatingProgress);
      }
      if (!isOffline) {
        // Chromium may finish its error document after loadURL has already
        // selected the offline shell. Keep that page's actions available.
        if (this.#showingShellPage !== "none") return;
        if (this.#awaitingFailedLoadCommit) {
          this.#awaitingFailedLoadCommit = false;
          return;
        }
        this.#pendingTargetOrigin = undefined;
        this.#pendingWorkspaceNavigationUrl = undefined;
        this.#showingShellPage = "none";
        this.#shellPageMode = "none";
        this.#shellPageContent = undefined;
        this.#offlineActionToken = undefined;
        this.#recoveryActionToken = undefined;
        this.#coldStartRecoveryState = undefined;
        this.#coldStartRecoveryLoaded = false;
        this.#pendingStartFailure = undefined;
        this.#loadFailed = false;
        this.#syncShellThemeVariantFromWorkspace(contents);
        if (this.#lastLoadReason !== undefined) {
          const durationMs =
            this.#loadStartedAt !== undefined
              ? Date.now() - this.#loadStartedAt
              : 0;
          const reason = this.#lastLoadReason;
          this.#loadStartedAt = undefined;
          this.#lastLoadReason = undefined;
          this.#ctx?.log.info("window.did_finish_load", {
            reason,
            duration_ms: durationMs,
            target: sanitizeTargetUrl(loadedUrl),
          });
        }
        this.#flushPendingNavigation(contents, loadedUrl);
      }
      if (this.#openFromSetupAt === undefined) return;
      const target = this.#serverUrl();
      if (!target || !sameOrigin(loadedUrl, target)) return;
      const startedAt = this.#openFromSetupAt;
      this.#openFromSetupAt = undefined;
      this.#ctx?.log.info("local_server.timing", {
        step: "open_linger_to_load",
        ms: Date.now() - startedAt,
      });
    });
    // Intercept Cmd+R / Ctrl+R / F5 while cold-start recovery is active or the
    // view is blank/errored so manual refresh never leaves a white screen and
    // routes safely through single-flight local-server recovery.
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const key = input.key.toLowerCase();
      const isReloadKey =
        key === "f5" ||
        (key === "r" &&
          (process.platform === "darwin"
            ? input.meta && !input.control && !input.alt
            : input.control && !input.meta && !input.alt));
      if (!isReloadKey) return;
      const currentUrl = contents.getURL();
      const recovery = this.#coldStartRecoveryState;
      if (recovery) {
        event.preventDefault();
        if (!isColdStartRecoveryUrl(currentUrl)) {
          this.#loadColdStartRecoveryPage();
        }
        if (recovery.phase === "failed" || recovery.phase === "exhausted") {
          this.#resetRendererCrashWindow("recovery");
          this.#ctx?.bus.emit("local-server.retry");
        }
        return;
      }
      if (isColdStartRecoveryUrl(currentUrl)) {
        event.preventDefault();
        return;
      }
      if (
        this.#pendingStartFailure !== undefined &&
        (this.#showingShellPage === "start-failed" ||
          isBlankOrErrorDocumentUrl(currentUrl))
      ) {
        event.preventDefault();
        this.#loadLocal("failed", this.#pendingStartFailure);
        return;
      }
      if (isBlankOrErrorDocumentUrl(currentUrl) && this.#serverUrl()) {
        event.preventDefault();
        this.#loadConfiguredServer("retry");
      }
    });
    // A new page in the window no longer knows the previews of the last one.
    contents.on("did-navigate", () => {
      this.#previews.closeAll();
      this.#artifactPreviews.closeAll();
    });
    contents.on("render-process-gone", (_event, details) => {
      this.#previews.closeAll();
      this.#artifactPreviews.closeAll();
      this.#coldStartRecoveryLoaded = false;
      const reason = details?.reason ?? "unknown";
      const targetKey = this.#pendingWorkspaceNavigationUrl
        ? `workspace:${this.#pendingWorkspaceNavigationUrl}`
        : this.#coldStartRecoveryState
          ? "recovery"
          : this.#pendingStartFailure !== undefined
            ? "start-failed"
            : this.#showingShellPage === "starting"
              ? "starting"
              : "other";
      const decision = this.#recordRendererCrash(reason, targetKey);
      if (this.#quitting || contents.isDestroyed() || decision === "suppressed")
        return;
      if (this.#pendingWorkspaceNavigationUrl) {
        if (decision === "reload") {
          void contents
            .loadURL(this.#pendingWorkspaceNavigationUrl)
            .catch(() => undefined);
        } else {
          this.#pendingWorkspaceNavigationUrl = undefined;
          this.#loadOffline(
            "The workspace view stopped responding. Reload or reopen the window to try again.",
            true,
          );
        }
        return;
      }
      if (this.#coldStartRecoveryState) {
        if (decision === "reload") {
          this.#loadColdStartRecoveryPage();
        } else {
          this.#loadLocal(
            "failed",
            this.#coldStartRecoveryState.diagnosticsText ||
              "Local service startup failed.",
          );
        }
      } else if (this.#pendingStartFailure !== undefined) {
        if (decision === "reload") {
          this.#loadLocal("failed", this.#pendingStartFailure);
        }
      } else if (this.#showingShellPage === "starting") {
        if (decision === "reload") {
          this.showStarting();
        }
      }
    });
    attachContentContextMenu({
      contents,
      getWindow: () => this.#window,
      getT: () => this.#language().t,
      popupMenu: (template, window) => {
        Menu.buildFromTemplate(template).popup({
          ...(window ? { window } : {}),
        });
      },
      writeClipboardText: (text) => {
        void clipboard.writeText(text);
      },
      getDownloadsDir: () => {
        try {
          return app.getPath("downloads");
        } catch {
          return undefined;
        }
      },
    });
  }

  #guard(
    event: { preventDefault(): void },
    url: string,
    fromUrl: string,
  ): void {
    const decision = navigationDecision(url, this.#serverUrl(), fromUrl);
    if (decision === "allow") return;
    event.preventDefault();
    if (decision === "external") this.#openExternal(url);
  }

  // A link the system browser cannot take otherwise fails silently, so the
  // failure is logged with the link's origin.
  #openExternal(url: string): void {
    const safeUrl = sanitizeExternalHttpUrl(url);
    if (!safeUrl) {
      this.#ctx?.log.warn("window.open_external_blocked", {});
      return;
    }
    shell.openExternal(safeUrl).catch((error: unknown) => {
      this.#ctx?.log.warn("window.open_external_failed", {
        origin: new URL(safeUrl).origin,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  #checkMicrophoneAccess(access: MicrophoneAccessApi): boolean {
    try {
      return access.getStatus() === "granted";
    } catch (error) {
      this.#ctx?.log.warn("window.microphone_permission_check_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async #authorizeMicrophone(access: MicrophoneAccessApi): Promise<boolean> {
    let status: string;
    try {
      status = access.getStatus();
    } catch (error) {
      this.#ctx?.log.warn("window.microphone_permission_check_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    if (status === "granted") return true;
    if (status !== "not-determined") {
      this.#ctx?.log.warn("window.microphone_permission_denied", { status });
      return false;
    }
    // Share one in-flight OS prompt so concurrent getUserMedia calls wait on
    // the same dialog instead of queuing duplicate TCC requests.
    if (!this.#microphonePrompt) {
      const request = Promise.resolve()
        .then(() => access.ask())
        .catch((error: unknown) => {
          this.#ctx?.log.warn("window.microphone_permission_prompt_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        })
        .finally(() => {
          if (this.#microphonePrompt === request)
            this.#microphonePrompt = undefined;
        });
      this.#microphonePrompt = request;
    }
    const granted = await this.#microphonePrompt;
    if (!granted)
      this.#ctx?.log.warn("window.microphone_permission_denied", {
        status: "not-determined",
      });
    return granted;
  }

  async #confirmArtifactPermission(request: {
    readonly filename: string;
    readonly scopes: readonly ArtifactPermissionScope[];
  }): Promise<boolean> {
    const t = this.#language().t;
    const permissionLabel = this.#formatArtifactPermissionLabel(request.scopes);
    const options: MessageBoxOptions = {
      type: "question",
      message: t(dialogMessages.artifactPermissionTitle, {
        filename: request.filename,
        permission: permissionLabel,
      }),
      detail: t(dialogMessages.artifactPermissionDetail, {
        filename: request.filename,
      }),
      buttons: [
        t(dialogMessages.artifactPermissionAllow),
        t(dialogMessages.artifactPermissionDeny),
      ],
      defaultId: 1,
      cancelId: 1,
    };
    const parent = this.#window;
    const { response } = await (parent && !parent.isDestroyed()
      ? dialog.showMessageBox(parent, options)
      : dialog.showMessageBox(options));
    return response === 0;
  }

  #formatArtifactPermissionLabel(
    scopes: readonly ArtifactPermissionScope[],
  ): string {
    const t = this.#language().t;
    const hasCamera = scopes.includes("camera");
    const hasMic = scopes.includes("microphone");
    if (hasCamera && hasMic) {
      return t(dialogMessages.artifactPermissionCameraAndMicrophone);
    }
    const labels: string[] = [];
    for (const scope of scopes) {
      switch (scope) {
        case "camera":
          labels.push(t(dialogMessages.artifactPermissionCamera));
          break;
        case "microphone":
          labels.push(t(dialogMessages.artifactPermissionMicrophone));
          break;
        case "screen":
          labels.push(t(dialogMessages.artifactPermissionScreen));
          break;
        case "geolocation":
          labels.push(t(dialogMessages.artifactPermissionGeolocation));
          break;
        case "notifications":
          labels.push(t(dialogMessages.artifactPermissionNotifications));
          break;
        case "clipboard_read":
          labels.push(t(dialogMessages.artifactPermissionClipboardRead));
          break;
        case "midi":
          labels.push(t(dialogMessages.artifactPermissionMidi));
          break;
      }
    }
    return labels.join(", ");
  }

  async #ensureArtifactSystemMedia(
    kind: "camera" | "microphone",
  ): Promise<boolean> {
    const access =
      kind === "camera"
        ? this.#options.cameraAccess
        : this.#options.microphoneAccess;
    if (!access) return true;
    const status = access.getStatus();
    if (status === "granted") return true;
    if (status === "denied" || status === "restricted") {
      this.#ctx?.log.warn(`window.${kind}_permission_denied`, { status });
      const t = this.#language().t;
      const permissionLabel = t(
        kind === "camera"
          ? dialogMessages.artifactPermissionCamera
          : dialogMessages.artifactPermissionMicrophone,
      );
      const options: MessageBoxOptions = {
        type: "warning",
        message: t(dialogMessages.artifactSystemPermissionBlockedTitle, {
          permission: permissionLabel,
        }),
        detail: t(dialogMessages.artifactSystemPermissionBlockedDetail, {
          permission: permissionLabel,
        }),
        buttons: [
          t(dialogMessages.openSystemSettings),
          t(dialogMessages.cancel),
        ],
        defaultId: 0,
        cancelId: 1,
      };
      const parent = this.#window;
      const { response } = await (parent && !parent.isDestroyed()
        ? dialog.showMessageBox(parent, options)
        : dialog.showMessageBox(options));
      if (response === 0) {
        const settingsUrl =
          kind === "camera"
            ? CAMERA_SETTINGS_URL
            : SYSTEM_SETTINGS_URL.microphone;
        const open =
          this.#options.openExternal ?? ((u) => shell.openExternal(u));
        void open(settingsUrl).catch(() => undefined);
      }
      return false;
    }
    if (status === "not-determined") {
      if (kind === "microphone") {
        return this.#authorizeMicrophone(access);
      }
      if (!this.#cameraPrompt) {
        this.#cameraPrompt = access
          .ask()
          .catch((error: unknown) => {
            this.#ctx?.log.warn("window.camera_permission_prompt_failed", {
              error: String(error),
            });
            return false;
          })
          .finally(() => {
            this.#cameraPrompt = undefined;
          });
      }
      const granted = await this.#cameraPrompt;
      if (!granted) {
        this.#ctx?.log.warn("window.camera_permission_denied", {
          status: "not-determined",
        });
      }
      return granted;
    }
    return true;
  }

  async #resolveRemotePreviewOrigin(request: {
    readonly serverUrl: string;
    readonly documentVersionId: string;
  }): Promise<string | undefined> {
    const targetSession =
      this.#content?.webContents.session ?? session.defaultSession;
    if (typeof targetSession?.fetch !== "function") {
      return undefined;
    }
    return resolveRemoteDocumentPreviewOrigin({
      serverUrl: request.serverUrl,
      documentVersionId: request.documentVersionId,
      fetchFn: (url, init) => targetSession.fetch(url, init),
    });
  }

  #secureSession(): () => void {
    const target = session.defaultSession;
    target.setPermissionRequestHandler(
      (_contents, permission, done, details) => {
        const allowed = permissionAllowed(
          permission,
          {
            requestingUrl: details.requestingUrl,
            ...("mediaTypes" in details
              ? { mediaTypes: details.mediaTypes ?? [] }
              : {}),
          },
          this.#serverUrl(),
        );
        if (!allowed) {
          done(false);
          return;
        }
        if (permission === "media" && this.#options.microphoneAccess) {
          void this.#authorizeMicrophone(this.#options.microphoneAccess).then(
            done,
          );
          return;
        }
        done(true);
      },
    );
    target.setPermissionCheckHandler(
      (_contents, permission, origin, details) => {
        const allowed = permissionAllowed(
          permission,
          {
            requestingUrl: origin,
            ...(details.mediaType ? { mediaTypes: [details.mediaType] } : {}),
          },
          this.#serverUrl(),
        );
        if (!allowed) return false;
        if (permission === "media" && this.#options.microphoneAccess)
          return this.#checkMicrophoneAccess(this.#options.microphoneAccess);
        return true;
      },
    );
    // Block any non-app:// origin from requesting privileged app:// URLs AND
    // cancel outbound navigations or network exfiltration requests originating
    // from about:srcdoc / Chat Card sandbox iframes.
    target.webRequest.onBeforeRequest((details, done) => {
      const frameInfo = readFrameInfo(details.frame);
      const serverUrl = this.#serverUrl();
      const allowed = allowDefaultSessionRequest({
        url: details.url,
        resourceType: details.resourceType,
        ...(details.initiatorOrigin !== undefined
          ? { initiatorOrigin: details.initiatorOrigin }
          : {}),
        ...(details.referrer !== undefined
          ? { referrer: details.referrer }
          : {}),
        ...(frameInfo.url !== undefined ? { frameUrl: frameInfo.url } : {}),
        ...(frameInfo.name !== undefined ? { frameName: frameInfo.name } : {}),
        ...(serverUrl !== undefined ? { serverUrl } : {}),
      });
      if (!allowed) {
        const isApp = /^app:/i.test(details.url.trim());
        this.#ctx?.log.warn(
          isApp
            ? "window.app_scheme_request_blocked"
            : "window.srcdoc_request_blocked",
          {
            resourceType: details.resourceType,
            target: sanitizeTargetUrl(details.url),
          },
        );
        done({ cancel: true });
        return;
      }
      done({});
    });
    // Frames in the app's own page, such as the link preview panel.
    target.webRequest.onHeadersReceived((details, done) => {
      const contents = this.#content?.webContents;
      const server = this.#serverUrl();
      if (
        details.resourceType !== "subFrame" ||
        !details.responseHeaders ||
        !contents ||
        contents.isDestroyed() ||
        details.webContentsId !== contents.id ||
        !server ||
        !sameOrigin(contents.getURL(), server)
      ) {
        done({});
        return;
      }
      const name = details.frame?.name ?? "";
      if (!name.startsWith(PREVIEW_FRAME_PREFIX)) {
        done({ responseHeaders: framableHeaders(details.responseHeaders) });
        return;
      }
      // Chromium applies framing rules to the final response only.
      const redirect = details.statusCode >= 300 && details.statusCode < 400;
      if (
        !redirect &&
        refusesFraming(details.responseHeaders, new URL(server).protocol)
      )
        contents.send(IPC.previewFrameRefused, name, details.url);
      done({});
    });
    return () => {
      target.setPermissionRequestHandler(null);
      target.setPermissionCheckHandler(null);
      target.webRequest.onBeforeRequest(null);
      target.webRequest.onHeadersReceived(null);
    };
  }

  #isTrustedOfflineAction(
    request: Request,
    formParams: URLSearchParams,
  ): boolean {
    if (request.method !== "POST") return false;
    if (this.#showingShellPage === "none") return false;
    const expectedToken = this.#offlineActionToken;
    if (!expectedToken) return false;
    const contents = this.#content?.webContents;
    if (contents && !contents.isDestroyed?.()) {
      const currentUrl = contents.getURL();
      if (!isOfflineOrigin(currentUrl)) return false;
    }
    const fetchDest = request.headers.get("sec-fetch-dest");
    if (fetchDest && fetchDest !== "document") return false;
    const fetchMode = request.headers.get("sec-fetch-mode");
    if (fetchMode && fetchMode !== "navigate") return false;
    const originHeader = request.headers.get("origin");
    if (originHeader && !isOfflineOrigin(originHeader)) return false;
    const referrer = request.headers.get("referer") || request.referrer;
    if (referrer && !isOfflineOrigin(referrer)) return false;
    return timingSafeTokenMatch(expectedToken, formParams.get("token") ?? "");
  }

  async #parseOfflineActionForm(
    request: Request,
  ): Promise<URLSearchParams | undefined> {
    try {
      const body = await request.text();
      if (Buffer.byteLength(body, "utf8") > MAX_OFFLINE_ACTION_BODY_BYTES) {
        return undefined;
      }
      return new URLSearchParams(body);
    } catch {
      return undefined;
    }
  }

  #isTrustedRecoveryAction(
    request: Request,
    formParams: URLSearchParams,
  ): boolean {
    if (request.method !== "POST") return false;
    if (this.#showingShellPage === "none") return false;
    const expectedToken = this.#recoveryActionToken;
    if (!expectedToken) return false;
    const contents = this.#content?.webContents;
    if (contents && !contents.isDestroyed?.()) {
      if (!isColdStartRecoveryUrl(contents.getURL())) return false;
    }
    const fetchDest = request.headers.get("sec-fetch-dest");
    if (fetchDest && fetchDest !== "document") return false;
    const fetchMode = request.headers.get("sec-fetch-mode");
    if (fetchMode && fetchMode !== "navigate") return false;
    const originHeader = request.headers.get("origin");
    if (originHeader && originHeader !== SHELL_ORIGIN) return false;
    const referrer = request.headers.get("referer") || request.referrer;
    if (referrer && !isColdStartRecoveryUrl(referrer)) return false;
    return timingSafeTokenMatch(expectedToken, formParams.get("token") ?? "");
  }

  async #serveApp(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.host === "shell") {
      if (url.pathname === "/titlebar")
        return html(this.#localize(titlebarHtml, titlebarMessages));
      if (url.pathname === "/gateway.html" || url.pathname === "/gateway") {
        // Paint the saved palette before the first status read. Electron's
        // native dark appearance alone can't distinguish Dark from Black.
        const page = this.#localize(gatewayHtml, gatewayMessages);
        const theme = this.#ctx?.config.get().gatewayConsole?.theme;
        if (theme === "light" || theme === "dark" || theme === "black") {
          return html(page.replace("<html ", `<html data-theme="${theme}" `));
        }
        return html(page);
      }
      if (url.pathname === COLD_START_RECOVERY_PATH) {
        if (request.method !== "GET")
          return new Response(null, { status: 405 });
        const token = randomBytes(32).toString("hex");
        this.#recoveryActionToken = token;
        const recoveryState = this.#coldStartRecoveryState ?? {
          ...buildColdStartRecoveryState({
            phase: "failed",
            attempt: 1,
            maxAutoAttempts: 3,
            canSendDiagnostics: this.#canSendDiagnostics(),
          }),
          revision: ++this.#coldStartRecoveryRevision,
        };
        return html(
          embedColdStartRecoveryPayload(
            this.#localize(startupRecoveryHtml, startupRecoveryMessages),
            {
              token,
              state: recoveryState,
              theme: this.#resolveRecoveryShellTheme(),
              platform: process.platform,
            },
          ),
        );
      }
      if (isColdStartRecoveryActionPath(url.pathname)) {
        const formParams =
          request.method === "POST"
            ? await this.#parseOfflineActionForm(request)
            : undefined;
        if (
          !formParams ||
          !this.#isTrustedRecoveryAction(request, formParams)
        ) {
          this.#ctx?.log.warn("window.recovery_action_rejected", {
            pathname: url.pathname,
            method: request.method,
          });
          return new Response(null, { status: 403 });
        }
        if (url.pathname === "/startup-recovery/retry") {
          this.#resetRendererCrashWindow("recovery");
          this.#ctx!.bus.emit("local-server.retry");
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/startup-recovery/sync") {
          const contents = this.#content?.webContents;
          if (
            this.#coldStartRecoveryState &&
            contents &&
            !contents.isDestroyed()
          ) {
            const rawSyncSeq = formParams.get("syncSeq");
            const parsedSyncSeq =
              rawSyncSeq && /^\d{1,12}$/u.test(rawSyncSeq)
                ? Number(rawSyncSeq)
                : undefined;
            this.#pushColdStartRecoveryState(contents, {
              ...this.#coldStartRecoveryState,
              syncAck: true,
              ...(parsedSyncSeq !== undefined
                ? { syncSeq: parsedSyncSeq }
                : {}),
            });
          }
          return new Response(null, { status: 204 });
        }
        if (
          url.pathname === "/startup-recovery/logs" ||
          url.pathname === "/startup-recovery/diagnostics"
        ) {
          const diagnostics = this.#ctx!.get<DiagnosticsModule>("Diagnostics");
          void (
            url.pathname === "/startup-recovery/logs"
              ? diagnostics.openLogs()
              : diagnostics.save()
          ).catch((error: unknown) =>
            this.#ctx?.log.warn("window.diagnostics_failed", {
              error: String(error),
            }),
          );
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/startup-recovery/send") {
          void sendWithPrompts(
            this.#ctx!.get<DiagnosticsModule>("Diagnostics").sender,
            diagnosticsDialogs(() => this.#window, this.#language().t),
          );
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/startup-recovery/copy-diagnostics") {
          const text = this.#coldStartRecoveryState?.diagnosticsText;
          if (text) void clipboard.writeText(text);
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/startup-recovery/reset") {
          type ResetArbiter = Module & {
            requestRecoveryReset?: () => Promise<boolean>;
          };
          let arbiter: ResetArbiter | undefined;
          try {
            arbiter = this.#ctx?.get<ResetArbiter>("LocalServer");
          } catch {
            arbiter = undefined;
          }
          if (typeof arbiter?.requestRecoveryReset === "function") {
            const accepted = await arbiter.requestRecoveryReset();
            if (!accepted) {
              return new Response(null, { status: 409 });
            }
            return new Response(null, { status: 204 });
          }
          if (
            isColdStartRecoveryBusyPhase(this.#coldStartRecoveryState?.phase)
          ) {
            return new Response(null, { status: 409 });
          }
          this.#recoveryActionToken = undefined;
          this.#coldStartRecoveryState = undefined;
          this.#coldStartRecoveryLoaded = false;
          this.hide();
          this.#ctx!.bus.emit("local-server.reset");
          return new Response(null, { status: 204 });
        }
      }
      if (url.pathname === "/logo.png")
        return new Response(Buffer.from(iconPng), {
          headers: { "content-type": "image/png" },
        });
      if (url.pathname === "/geist.woff2") return shellGeistFontResponse();
      return new Response(null, { status: 404 });
    }
    if (url.host !== "offline") return new Response(null, { status: 404 });
    if (url.pathname === "/logo.png")
      return new Response(Buffer.from(iconPng), {
        headers: { "content-type": "image/png" },
      });
    if (url.pathname === "/geist.woff2") return shellGeistFontResponse();
    const isOfflineAction =
      url.pathname === "/logs" ||
      url.pathname === "/diagnostics" ||
      url.pathname === "/send" ||
      url.pathname === "/restart" ||
      url.pathname === "/setup" ||
      url.pathname === "/reset" ||
      url.pathname === "/connect";
    if (isOfflineAction) {
      const formParams =
        request.method === "POST"
          ? await this.#parseOfflineActionForm(request)
          : undefined;
      if (!formParams || !this.#isTrustedOfflineAction(request, formParams)) {
        this.#ctx?.log.warn("window.offline_action_rejected", {
          pathname: url.pathname,
          method: request.method,
        });
        return new Response(null, { status: 403 });
      }
      // The start failure page's Show Logs and Save Diagnostics.
      if (url.pathname === "/logs" || url.pathname === "/diagnostics") {
        const diagnostics = this.#ctx!.get<DiagnosticsModule>("Diagnostics");
        void (
          url.pathname === "/logs" ? diagnostics.openLogs() : diagnostics.save()
        ).catch((error: unknown) =>
          this.#ctx?.log.warn("window.diagnostics_failed", {
            error: String(error),
          }),
        );
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/send") {
        void sendWithPrompts(
          this.#ctx!.get<DiagnosticsModule>("Diagnostics").sender,
          diagnosticsDialogs(() => this.#window, this.#language().t),
        );
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/restart") {
        this.#ctx!.bus.emit("local-server.retry");
        return new Response(null, { status: 204 });
      }
      // Back to setup from the server address form, or, from the start failure
      // page, setting this computer up again.
      if (url.pathname === "/setup" || url.pathname === "/reset") {
        this.#offlineActionToken = undefined;
        this.hide();
        if (url.pathname === "/reset")
          this.#ctx!.bus.emit("local-server.reset");
        else this.#ctx!.bus.emit("setup.open");
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/connect") {
        const server = formParams.get("server") ?? "";
        if (!this.setServer(server)) {
          this.#loadOffline(INVALID_SERVER);
        } else {
          this.#offlineActionToken = undefined;
        }
        return new Response(null, { status: 204 });
      }
    }
    if (request.method !== "GET" || url.pathname !== "/") {
      return new Response(null, { status: 404 });
    }
    const token = randomBytes(32).toString("hex");
    this.#offlineActionToken = token;
    return html(
      embedOfflineToken(this.#localize(offlineHtml, offlineMessages), token),
    );
  }

  #language(): LanguageModule {
    return this.#ctx!.get<LanguageModule>("Language");
  }

  #localize(page: string, messages: Parameters<typeof localizePage>[2]) {
    return localizePage(
      page,
      messagesHtml,
      messages,
      this.#language().current(),
    );
  }
}

const MAX_REMOTE_PREVIEW_METADATA_BYTES = 64 * 1024;
const REMOTE_PREVIEW_DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * Authoritatively discovers a TeamHub server's isolated
 * `DocumentPreviewPublicOrigin` by requesting a preview session directly from
 * `serverUrl` in the main process. Rejects non-OK responses, oversized
 * payloads, invalid preview URLs, HTTPS->HTTP downgrades, and loopback preview
 * origins advertised by non-loopback servers.
 */
export async function resolveRemoteDocumentPreviewOrigin(options: {
  readonly serverUrl: string;
  readonly documentVersionId: string;
  readonly fetchFn: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<string | undefined> {
  let serverParsed: URL;
  try {
    serverParsed = new URL(options.serverUrl);
  } catch {
    return undefined;
  }
  if (serverParsed.protocol !== "http:" && serverParsed.protocol !== "https:") {
    return undefined;
  }
  const endpoint = new URL(
    `/v0/document-versions/${encodeURIComponent(options.documentVersionId)}/preview-sessions`,
    serverParsed.origin,
  );
  const response = await options.fetchFn(endpoint.href, {
    method: "POST",
    credentials: "include",
    redirect: "error",
    signal: AbortSignal.timeout(REMOTE_PREVIEW_DISCOVERY_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const bytes = await readBoundedBytes(
    response,
    MAX_REMOTE_PREVIEW_METADATA_BYTES,
  );
  if (!bytes) return undefined;
  let payload: { preview_url?: unknown };
  try {
    payload = JSON.parse(Buffer.from(bytes).toString("utf8")) as {
      preview_url?: unknown;
    };
  } catch {
    return undefined;
  }
  const parsedPreview = parseDocumentPreviewUrl(payload?.preview_url);
  if (!parsedPreview) return undefined;
  if (
    serverParsed.protocol === "https:" &&
    !parsedPreview.origin.startsWith("https://")
  ) {
    return undefined;
  }
  const previewParsed = new URL(parsedPreview.href);
  if (
    !isLoopbackProxyHost(serverParsed.hostname) &&
    isLoopbackProxyHost(previewParsed.hostname)
  ) {
    return undefined;
  }
  return parsedPreview.origin;
}

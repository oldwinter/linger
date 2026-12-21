import { isAirgapPermittedUrl } from "@linger/service-kit/airgap";
import {
  app,
  BrowserWindow,
  nativeTheme,
  screen,
  shell,
  type Display,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type Session,
  type WebContents,
} from "electron";

import {
  DEFAULT_POINT_CHAT_QUICK_ACTIONS,
  DEFAULT_POINT_CHAT_SETTINGS,
  POINT_CHAT_DEFAULT_SHORTCUT,
  POINT_CHAT_IPC,
  clampPointChatOpacity,
  orderPointChatQuickActions,
  strictestPointChatPrivacyPolicy,
  type PointChatAgentOption,
  type PointChatBounds,
  type PointChatCaptureMode,
  type PointChatCardSize,
  type PointChatCardState,
  type PointChatEnvelopeV1,
  type PointChatHoverPayload,
  type PointChatLocalePayload,
  type PointChatOverlayState,
  type PointChatPlatform,
  type PointChatPrivacyExclusion,
  type PointChatPrivacyExclusionPolicy,
  type PointChatQuickAction,
  type PointChatReasoningEffort,
  type PointChatSettings,
  type PointChatSettingsPatch,
  type PointChatStage,
  type PointChatTargetCapture,
  type PointChatTurnMessage,
} from "../../shared/point-chat.js";
import { isValidGlobalAccelerator } from "../global-shortcut.js";
import type { Module, ModuleContext } from "../modules.js";
import { sanitizeExternalHttpUrl } from "../navigation.js";
import { openWithXdg } from "../open-url.js";
import { currentShellColors } from "../shell-theme.js";
import type { DesktopPermissionHost } from "../system-permissions.js";
import type { WindowManagerModule } from "../window-manager.js";
import {
  POINT_CHAT_BLOCKED_LABEL,
  POINT_CHAT_SECURE_LABEL,
  buildPointChatEnvelope,
  buildTargetCaptureRecord,
  isSecureFieldIndicator,
  matchCustomPrivacyExclusion,
  projectCaptureForCardState,
  sanitizePointChatCapture,
  type SanitizedPointChatCaptureFields,
} from "./context-envelope.js";
import type {
  NativePointHit,
  NativePointInspectResult,
  NativeVisibleWindowsResult,
  NativeWindowCaptureInput,
  NativeWindowCaptureResult,
} from "./native-bridge-types.js";
import {
  POINT_CHAT_JPEG_QUALITY,
  POINT_CHAT_MAX_PNG_BYTES,
  POINT_CHAT_MAX_SCREENSHOT_EDGE,
  captureScreenRegionHidingWindows,
  type CroppedScreenshot,
  type ScreenCropDeps,
} from "./screen-crop.js";
import {
  PointChatService,
  type PointChatActiveRunInfo,
  type PointChatAttachmentPayload,
  type PointChatWatchSnapshot,
} from "./service.js";
import {
  FALLBACK_POINT_CHAT_WORK_AREA,
  POINT_CHAT_CARD_COMPACT_BAR_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_COMPACT_WIDTH,
  POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_EXPANDED_WIDTH,
  POINT_CHAT_MAX_DISPLAYS,
  buildPointCardWindowOptions,
  buildPointOverlayWindowOptions,
  clampResizableChatCardSize,
  computeAnchoredCardBounds,
  computeMorphedCardBounds,
  computeStage2WindowSizeBounds,
  pointChatCardShadowInset,
  pointChatCardSurface,
  selectTargetDisplay,
  type PointChatAnchorPlacement,
} from "./geometry.js";
import { POINT_CHAT_CARD_URL, POINT_CHAT_OVERLAY_URL } from "./ipc.js";
import {
  configurePointChatPanelLayer,
  hardenPointChatWebContents,
} from "./panel-helpers.js";

const QUICK_PANEL_URL_PREFIX = "app://quick-note/";

export type DisplaySummary = Pick<
  Display,
  "id" | "bounds" | "workArea" | "scaleFactor"
>;

export interface OverlayEntry {
  readonly displayId: string;
  readonly displayBounds: PointChatBounds;
  readonly workArea: PointChatBounds;
  readonly scaleFactor: number;
  readonly window: BrowserWindow;
  state: PointChatOverlayState;
}

export interface PermissionSnapshot {
  readonly accessibilityGranted: boolean;
  readonly screenRecordingGranted: boolean;
  readonly screenRecordingRelaunchRequired: boolean;
}

export interface LocalCapturePreview {
  messageId?: string;
  readonly appName: string;
  readonly label?: string;
  readonly prompt: string;
  readonly appIconDataUrl?: string;
  readonly screenshotDataUrl?: string;
}

export function currentThemeKind(): "light" | "dark" {
  return nativeTheme?.shouldUseDarkColors ? "dark" : "light";
}

export function isExactPointChatFrameUrl(
  rawUrl: string | undefined,
  expectedPath: "/overlay" | "/chat",
): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "app:" &&
      parsed.host === "point-chat" &&
      parsed.pathname === expectedPath
    );
  } catch {
    return false;
  }
}

export function pickTargetDisplay(
  bounds: PointChatBounds,
  displays: readonly DisplaySummary[],
): DisplaySummary {
  const matched = selectTargetDisplay(bounds, displays);
  if (matched) return matched;
  return {
    id: 0,
    bounds: FALLBACK_POINT_CHAT_WORK_AREA,
    workArea: FALLBACK_POINT_CHAT_WORK_AREA,
    scaleFactor: 1,
  };
}

export function probeDesktopPermissions(
  platform: PointChatPlatform,
  permissions?: DesktopPermissionHost,
): PermissionSnapshot {
  if (platform !== "darwin") {
    return {
      accessibilityGranted: true,
      screenRecordingGranted: true,
      screenRecordingRelaunchRequired: false,
    };
  }
  const entries = permissions?.permissions.status() ?? [];
  const ax = entries.find((e) => e.id === "accessibility");
  const sr = entries.find((e) => e.id === "screen_recording");
  return {
    accessibilityGranted: ax?.state === "granted",
    screenRecordingGranted: sr?.state === "granted",
    screenRecordingRelaunchRequired: sr?.relaunch_required ?? false,
  };
}

export async function openDesktopPermission(
  platform: PointChatPlatform,
  permissions: DesktopPermissionHost | undefined,
  kind: "accessibility" | "screen_recording" | "microphone",
): Promise<void> {
  if (platform !== "darwin") return;
  const host = permissions?.permissions;
  if (!host) return;
  if (kind === "accessibility") {
    await host.prompt("accessibility");
    await host.openSettings("accessibility");
  } else if (kind === "screen_recording") {
    await host.openSettings("screen_recording");
  } else {
    const mic = host.status().find((e) => e.id === "microphone");
    if (mic?.state === "not_determined") {
      await host.prompt("microphone");
    } else {
      await host.openSettings("microphone");
    }
  }
}

export function hideQuickPanelWindows(ctx?: ModuleContext): void {
  try {
    const quickNote = ctx?.get<Module & { hide?: () => void }>("QuickNote");
    quickNote?.hide?.();
  } catch {
    // QuickNote module may be absent in isolated tests.
  }
  try {
    for (const win of BrowserWindow.getAllWindows?.() ?? []) {
      if (win.isDestroyed?.()) continue;
      const url = win.webContents?.getURL?.() ?? "";
      if (url.startsWith(QUICK_PANEL_URL_PREFIX) && win.isVisible?.()) {
        win.hide?.();
      }
    }
  } catch {
    // Ignore if BrowserWindow.getAllWindows is unavailable in test mocks.
  }
}

export async function openExternalPointChatUrl(
  rawUrl: string,
  airgapEnabled: boolean,
): Promise<boolean> {
  const href = sanitizeExternalHttpUrl(rawUrl);
  if (!href || (airgapEnabled && !isAirgapPermittedUrl(href))) return false;
  try {
    if (process.platform === "linux") await openWithXdg(href);
    else await shell.openExternal(href);
    return true;
  } catch {
    return false;
  }
}

export function enrichMessagesWithLocalPreviews(
  messages: readonly PointChatTurnMessage[],
  previews: readonly LocalCapturePreview[],
): readonly PointChatTurnMessage[] {
  if (previews.length === 0) return messages;
  return messages.map((msg) => {
    if (msg.role !== "human" || !msg.captureSummary) return msg;
    if (
      msg.captureSummary.appIconDataUrl &&
      (!msg.captureSummary.screenshotAttached ||
        msg.captureSummary.screenshotDataUrl)
    ) {
      return msg;
    }
    const matched =
      previews.find((p) => p.messageId === msg.id) ??
      previews.find(
        (p) =>
          p.appName === msg.captureSummary?.appName &&
          (!p.label ||
            !msg.captureSummary?.label ||
            p.label === msg.captureSummary.label) &&
          p.prompt === msg.body.trim(),
      );
    if (!matched) return msg;
    return {
      ...msg,
      captureSummary: {
        ...msg.captureSummary,
        ...(!msg.captureSummary.appIconDataUrl && matched.appIconDataUrl
          ? { appIconDataUrl: matched.appIconDataUrl }
          : {}),
        ...(msg.captureSummary.screenshotAttached &&
        !msg.captureSummary.screenshotDataUrl &&
        matched.screenshotDataUrl
          ? { screenshotDataUrl: matched.screenshotDataUrl }
          : {}),
      },
    };
  });
}

export function createPickingOverlayWindows(params: {
  readonly platform: PointChatPlatform;
  readonly preload: string;
  readonly session: Session;
  readonly perms: PermissionSnapshot;
  readonly overlays: Map<string, OverlayEntry>;
  readonly isStopping: () => boolean;
}): void {
  const listed = (screen.getAllDisplays?.() ?? []).slice(
    0,
    POINT_CHAT_MAX_DISPLAYS,
  );
  const displays: readonly DisplaySummary[] =
    listed.length > 0
      ? listed
      : [
          {
            id: 0,
            bounds: FALLBACK_POINT_CHAT_WORK_AREA,
            workArea: FALLBACK_POINT_CHAT_WORK_AREA,
            scaleFactor: 1,
          },
        ];

  let cursorDisplayId = String(displays[0]!.id);
  try {
    const cursor = screen.getCursorScreenPoint?.();
    if (cursor) {
      cursorDisplayId = String(
        screen.getDisplayNearestPoint?.(cursor)?.id ?? displays[0]!.id,
      );
    }
  } catch {
    // Default to first display.
  }

  const theme = currentThemeKind();
  for (const display of displays) {
    const displayId = String(display.id);
    const win = new BrowserWindow({
      ...buildPointOverlayWindowOptions(params.platform, display.bounds),
      webPreferences: {
        preload: params.preload,
        session: params.session,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    configurePointChatPanelLayer(win, params.platform, "screen-saver");
    hardenPointChatWebContents(win);

    const entry: OverlayEntry = {
      displayId,
      displayBounds: { ...display.bounds },
      workArea: { ...display.workArea },
      scaleFactor: display.scaleFactor || 1,
      window: win,
      state: {
        active: true,
        stage: "picking",
        theme,
        platform: params.platform,
        displayId,
        displayBounds: { ...display.bounds },
        scaleFactor: display.scaleFactor || 1,
        accessibilityGranted: params.perms.accessibilityGranted,
        screenRecordingGranted: params.perms.screenRecordingGranted,
        lockedBounds: null,
        lockedMode: null,
        hover: null,
      },
    };
    params.overlays.set(displayId, entry);

    win.webContents.on("did-finish-load", () => {
      if (!win.isDestroyed()) {
        win.webContents.send(POINT_CHAT_IPC.overlayState, entry.state);
      }
    });
    win.once("ready-to-show", () => {
      if (params.isStopping() || win.isDestroyed()) return;
      if (
        displayId === cursorDisplayId ||
        typeof win.showInactive !== "function"
      ) {
        win.show();
      } else {
        win.showInactive();
      }
    });
    win.on("closed", () => {
      if (params.overlays.get(displayId)?.window === win) {
        params.overlays.delete(displayId);
      }
    });
    void win.loadURL(POINT_CHAT_OVERLAY_URL).catch(() => undefined);
  }
}

export function createPointChatCardWindow(params: {
  readonly platform: PointChatPlatform;
  readonly bounds: PointChatBounds;
  readonly workArea: PointChatBounds;
  readonly preload: string;
  readonly session: Session;
  readonly alwaysOnTop: boolean;
  readonly resizable: boolean;
  readonly initialOpacity: number;
  readonly isCurrent: (win: BrowserWindow) => boolean;
  readonly isStopping: () => boolean;
  readonly getCardState: () => PointChatCardState;
  readonly onShown?: (win: BrowserWindow) => void;
  readonly onBlur?: (win: BrowserWindow) => void;
  readonly onMove?: (win: BrowserWindow) => void;
  readonly onResize?: (win: BrowserWindow) => void;
  readonly onClosed: (win: BrowserWindow) => void;
}): BrowserWindow {
  const win = new BrowserWindow({
    ...buildPointCardWindowOptions(
      params.platform,
      params.bounds,
      currentShellColors().content,
      {
        resizable: params.resizable,
        alwaysOnTop: params.alwaysOnTop,
      },
    ),
    webPreferences: {
      preload: params.preload,
      session: params.session,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });
  configurePointChatPanelLayer(
    win,
    params.platform,
    "floating",
    params.alwaysOnTop,
  );
  if (params.resizable) {
    const limits = computeStage2WindowSizeBounds(
      params.workArea,
      pointChatCardShadowInset(params.platform),
    );
    win.setMinimumSize?.(limits.minWidth, limits.minHeight);
    win.setMaximumSize?.(limits.maxWidth, limits.maxHeight);
  }
  try {
    win.setOpacity?.(clampPointChatOpacity(params.initialOpacity));
  } catch {
    // Graceful degradation on platforms/WMs without opacity support.
  }
  hardenPointChatWebContents(win);
  win.webContents.on("did-finish-load", () => {
    if (params.isCurrent(win) && !win.isDestroyed()) {
      win.webContents.send(POINT_CHAT_IPC.cardState, params.getCardState());
    }
  });
  win.once("ready-to-show", () => {
    if (params.isStopping() || !params.isCurrent(win) || win.isDestroyed()) {
      return;
    }
    params.onShown?.(win);
    win.show();
    win.focus();
  });
  if (params.onBlur) {
    win.on("blur", () => params.onBlur?.(win));
  }
  if (params.onMove) {
    win.on("move", () => params.onMove?.(win));
  }
  if (params.onResize) {
    win.on("resize", () => params.onResize?.(win));
  }
  win.on("closed", () => params.onClosed(win));
  void win.loadURL(POINT_CHAT_CARD_URL).catch(() => undefined);
  return win;
}

export function reconcileActiveCardDisplays(params: {
  readonly platform: PointChatPlatform;
  readonly stage: PointChatStage;
  readonly overlays: Map<string, OverlayEntry>;
  readonly cardWindow: BrowserWindow | undefined;
  readonly capture: PointChatTargetCapture | null;
  readonly placement: PointChatAnchorPlacement;
  readonly onWorkAreaUpdated: (workArea: PointChatBounds) => void;
}): void {
  const displays = (screen.getAllDisplays?.() ?? []).slice(
    0,
    POINT_CHAT_MAX_DISPLAYS,
  );
  if (displays.length === 0) return;

  const byId = new Map(displays.map((d) => [String(d.id), d]));
  for (const [displayId, entry] of [...params.overlays.entries()]) {
    const updated = byId.get(displayId);
    if (!updated) {
      if (!entry.window.isDestroyed()) entry.window.destroy();
      params.overlays.delete(displayId);
      continue;
    }
    entry.state = {
      ...entry.state,
      displayBounds: { ...updated.bounds },
      scaleFactor: updated.scaleFactor || 1,
    };
    if (!entry.window.isDestroyed()) {
      entry.window.setBounds?.({ ...updated.bounds });
      entry.window.webContents.send(POINT_CHAT_IPC.overlayState, entry.state);
    }
  }

  const win = params.cardWindow;
  if (!win || win.isDestroyed() || typeof win.getBounds !== "function") return;
  const currentBounds = win.getBounds();
  // Use the card's current display when already open so cross-monitor drags
  // stay clamped to the active monitor rather than snapping back to capture display.
  const targetDisplay = pickTargetDisplay(
    params.stage === "chat"
      ? currentBounds
      : (params.capture?.bounds ?? currentBounds),
    displays,
  );
  const nextWorkArea = { ...targetDisplay.workArea };
  params.onWorkAreaUpdated(nextWorkArea);
  const stage = params.stage === "chat" ? "chat" : "composer";
  const inset = pointChatCardShadowInset(params.platform);
  const morphed = computeMorphedCardBounds({
    currentBounds,
    placement: params.placement,
    targetWidth: Math.max(240, currentBounds.width - inset * 2),
    targetHeight: Math.max(112, currentBounds.height - inset * 2),
    stage,
    workArea: nextWorkArea,
    shadowInset: inset,
    allowUserResize: stage === "chat",
  });
  win.setBounds?.(morphed.bounds);
}

export function attachScreenTopologyListeners(
  onChange: () => void,
): () => void {
  if (typeof screen.on !== "function") return () => undefined;
  screen.on("display-added", onChange);
  screen.on("display-removed", onChange);
  screen.on("display-metrics-changed", onChange);
  return () => {
    const remove =
      typeof screen.off === "function"
        ? screen.off.bind(screen)
        : typeof screen.removeListener === "function"
          ? screen.removeListener.bind(screen)
          : null;
    remove?.("display-added", onChange);
    remove?.("display-removed", onChange);
    remove?.("display-metrics-changed", onChange);
  };
}

export function collectLingerExcludePids(): readonly number[] {
  const pids = new Set<number>();
  if (Number.isFinite(process.pid) && process.pid > 0) {
    pids.add(Math.trunc(process.pid));
  }
  try {
    const metrics = app?.getAppMetrics?.();
    if (Array.isArray(metrics)) {
      for (const metric of metrics) {
        const pid = metric?.pid;
        if (typeof pid === "number" && Number.isFinite(pid) && pid > 0) {
          pids.add(Math.trunc(pid));
        }
      }
    }
  } catch {
    // Ignore when app.getAppMetrics is unavailable in isolated unit tests.
  }
  return [...pids];
}

export function readCurrentCursorScreenPoint(): {
  readonly x: number;
  readonly y: number;
} | null {
  try {
    const pt = screen.getCursorScreenPoint?.();
    if (
      pt &&
      typeof pt.x === "number" &&
      typeof pt.y === "number" &&
      Number.isFinite(pt.x) &&
      Number.isFinite(pt.y)
    ) {
      return { x: pt.x, y: pt.y };
    }
  } catch {
    // Ignore when screen cursor coordinates are unavailable.
  }
  return null;
}

export function buildHoverPayload(
  hit: NativePointHit,
  appIconDataUrl?: string,
  privacyExclusions?: readonly PointChatPrivacyExclusion[],
): PointChatHoverPayload {
  const excludedPolicy = matchCustomPrivacyExclusion(
    {
      appName: hit.appName,
      ...(hit.bundleId ? { bundleId: hit.bundleId } : {}),
      ...(hit.appPath ? { appPath: hit.appPath } : {}),
    },
    privacyExclusions,
  );
  const isBlockedAll = excludedPolicy === "block_all";
  const isSecure =
    isBlockedAll ||
    isSecureFieldIndicator({
      isSecure: hit.isSecure,
      ...(hit.role ? { role: hit.role } : {}),
      ...(hit.subrole ? { subrole: hit.subrole } : {}),
      appName: hit.appName,
      ...(hit.bundleId ? { bundleId: hit.bundleId } : {}),
      ...(hit.windowTitle ? { windowTitle: hit.windowTitle } : {}),
    });
  return {
    found: hit.found,
    mode: hit.mode ?? "element",
    ...(hit.token ? { token: hit.token } : {}),
    ...(hit.windowId !== undefined ? { windowId: hit.windowId } : {}),
    bounds: hit.bounds,
    ...(hit.windowBounds ? { windowBounds: hit.windowBounds } : {}),
    ...(hit.matchQuality ? { matchQuality: hit.matchQuality } : {}),
    appName: hit.appName || "Screen",
    ...(hit.bundleId ? { bundleId: hit.bundleId } : {}),
    ...(appIconDataUrl ? { appIconDataUrl } : {}),
    ...(!isSecure && hit.windowTitle ? { windowTitle: hit.windowTitle } : {}),
    ...(!isBlockedAll && hit.role ? { role: hit.role } : {}),
    label: isBlockedAll
      ? POINT_CHAT_BLOCKED_LABEL
      : isSecure
        ? POINT_CHAT_SECURE_LABEL
        : hit.label || hit.appName || "Selected item",
    isSecure,
    scopeDepth: hit.scopeDepth,
    maxScopeDepth: hit.maxScopeDepth,
  };
}

export interface HoverIdentityRecord {
  readonly appName: string;
  readonly bundleId?: string;
  readonly appPath?: string;
  readonly windowTitle?: string;
  readonly role?: string;
  readonly subrole?: string;
  readonly windowId?: number;
  readonly pid?: number;
  readonly isSecure: boolean;
  readonly exclusionPolicy: PointChatPrivacyExclusionPolicy | null;
}

export function buildHoverIdentityRecord(
  hit: NativePointHit,
  privacyExclusions?: readonly PointChatPrivacyExclusion[],
): HoverIdentityRecord {
  const exclusionPolicy = matchCustomPrivacyExclusion(
    {
      appName: hit.appName,
      ...(hit.bundleId ? { bundleId: hit.bundleId } : {}),
      ...(hit.appPath ? { appPath: hit.appPath } : {}),
    },
    privacyExclusions,
  );
  const isSecure =
    exclusionPolicy === "block_all" ||
    isSecureFieldIndicator({
      isSecure: hit.isSecure,
      ...(hit.role ? { role: hit.role } : {}),
      ...(hit.subrole ? { subrole: hit.subrole } : {}),
      appName: hit.appName,
      ...(hit.bundleId ? { bundleId: hit.bundleId } : {}),
      ...(hit.windowTitle ? { windowTitle: hit.windowTitle } : {}),
    });
  return {
    appName: hit.appName || "Screen",
    ...(hit.bundleId ? { bundleId: hit.bundleId } : {}),
    ...(hit.appPath ? { appPath: hit.appPath } : {}),
    ...(hit.windowTitle ? { windowTitle: hit.windowTitle } : {}),
    ...(hit.role ? { role: hit.role } : {}),
    ...(hit.subrole ? { subrole: hit.subrole } : {}),
    ...(hit.windowId !== undefined ? { windowId: hit.windowId } : {}),
    ...(hit.pid !== undefined ? { pid: hit.pid } : {}),
    isSecure,
    exclusionPolicy,
  };
}

function rectsIntersect(a: PointChatBounds, b: PointChatBounds): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function rectContainsPoint(
  rect: PointChatBounds,
  x: number,
  y: number,
): boolean {
  return (
    x >= rect.x &&
    x < rect.x + rect.width &&
    y >= rect.y &&
    y < rect.y + rect.height
  );
}

export interface RegionPrivacyProbeResult {
  readonly primaryHit: NativePointHit | null;
  readonly intersectingIdentities: readonly HoverIdentityRecord[];
  readonly snapshotFingerprint: string | null;
  readonly anySecure: boolean;
  readonly strictestPolicy: PointChatPrivacyExclusionPolicy | null;
  readonly unverified: boolean;
}

/**
 * Shared fail-closed same-frame visible-window privacy verifier for marquee
 * regions, on-demand screenshot retries, and desktop-crop fallbacks.
 *
 * Requires a complete atomic visible-window list (`listVisibleWindows`) and
 * inspects EVERY window intersecting `bounds` against both built-in sensitive
 * app / private-window rules and custom privacy exclusions. Never falls back
 * to sparse point sampling to authorize a desktop crop: whenever complete
 * visible-window coverage is unavailable, any intersecting window lacks
 * verifiable owner identity, or exclusion config is corrupted, `unverified`
 * is `true` so callers fail closed regardless of custom rules.
 */
export async function probeRegionWindowPrivacy(params: {
  readonly bounds: PointChatBounds;
  readonly listVisibleWindows?: (
    bounds: PointChatBounds,
    opts?: {
      readonly excludePid?: number;
      readonly excludePids?: readonly number[];
    },
  ) => Promise<NativeVisibleWindowsResult | null>;
  readonly windowAt?: (
    x: number,
    y: number,
    opts?: {
      readonly excludePid?: number;
      readonly excludePids?: readonly number[];
    },
  ) => Promise<NativePointHit | null>;
  readonly privacyExclusions?: readonly PointChatPrivacyExclusion[];
  readonly exclusionsCorrupted?: boolean;
  readonly excludePid?: number;
  readonly excludePids?: readonly number[];
}): Promise<RegionPrivacyProbeResult> {
  const opts = {
    ...(params.excludePid !== undefined
      ? { excludePid: params.excludePid }
      : {}),
    ...(params.excludePids ? { excludePids: params.excludePids } : {}),
  };

  if (params.exclusionsCorrupted) {
    return {
      primaryHit: null,
      intersectingIdentities: [],
      snapshotFingerprint: null,
      anySecure: false,
      strictestPolicy: "no_screenshot",
      unverified: true,
    };
  }

  if (!params.listVisibleWindows) {
    // Without complete visible-window enumeration we MUST fail closed on
    // desktop crops (`unverified: true`), but still probe center via windowAt
    // strictly to label/block_all if a restricted window is directly targeted.
    let centerHit: NativePointHit | null = null;
    if (params.windowAt) {
      const cx = Math.round(params.bounds.x + params.bounds.width / 2);
      const cy = Math.round(params.bounds.y + params.bounds.height / 2);
      try {
        centerHit = await params.windowAt(cx, cy, opts);
      } catch {
        centerHit = null;
      }
    }
    if (!centerHit?.found) {
      return {
        primaryHit: null,
        intersectingIdentities: [],
        snapshotFingerprint: null,
        anySecure: false,
        strictestPolicy: null,
        unverified: true,
      };
    }
    const id = buildHoverIdentityRecord(centerHit, params.privacyExclusions);
    return {
      primaryHit: centerHit,
      intersectingIdentities: [id],
      snapshotFingerprint: null,
      anySecure: id.isSecure,
      strictestPolicy: id.exclusionPolicy,
      unverified: true,
    };
  }

  let listed: NativeVisibleWindowsResult | null;
  try {
    listed = await params.listVisibleWindows(params.bounds, opts);
  } catch {
    listed = null;
  }

  if (!listed || !Array.isArray(listed.windows)) {
    return {
      primaryHit: null,
      intersectingIdentities: [],
      snapshotFingerprint: null,
      anySecure: false,
      strictestPolicy: null,
      unverified: true,
    };
  }

  let unverified = listed.complete !== true;
  const cx = params.bounds.x + params.bounds.width / 2;
  const cy = params.bounds.y + params.bounds.height / 2;
  let primaryHit: NativePointHit | null = null;
  let primaryCoversCenter = false;
  let anySecure = false;
  let strictestPolicy: PointChatPrivacyExclusionPolicy | null = null;
  const intersectingIdentities: HoverIdentityRecord[] = [];
  const fingerprintParts: string[] = [];

  for (const win of listed.windows) {
    if (!rectsIntersect(win.bounds, params.bounds)) continue;
    const hasIdentity = Boolean(
      win.appName.trim() || win.bundleId?.trim() || win.appPath?.trim(),
    );
    if (!hasIdentity) {
      unverified = true;
    }
    const hitPolicy = matchCustomPrivacyExclusion(
      {
        appName: win.appName,
        ...(win.bundleId ? { bundleId: win.bundleId } : {}),
        ...(win.appPath ? { appPath: win.appPath } : {}),
      },
      params.privacyExclusions,
    );
    strictestPolicy = strictestPointChatPrivacyPolicy(
      strictestPolicy,
      hitPolicy,
    );
    const hitSecure =
      hitPolicy === "block_all" ||
      isSecureFieldIndicator({
        isSecure: win.isSecure,
        appName: win.appName,
        ...(win.bundleId ? { bundleId: win.bundleId } : {}),
        ...(win.windowTitle ? { windowTitle: win.windowTitle } : {}),
      });
    const identity: HoverIdentityRecord = {
      appName: win.appName || "Screen",
      ...(win.bundleId ? { bundleId: win.bundleId } : {}),
      ...(win.appPath ? { appPath: win.appPath } : {}),
      ...(win.windowTitle ? { windowTitle: win.windowTitle } : {}),
      ...(win.windowId !== undefined ? { windowId: win.windowId } : {}),
      ...(win.pid !== undefined ? { pid: win.pid } : {}),
      isSecure: hitSecure,
      exclusionPolicy: hitPolicy,
    };
    intersectingIdentities.push(identity);
    fingerprintParts.push(
      [
        win.windowId ?? "",
        win.pid ?? "",
        win.appName,
        win.bundleId ?? "",
        Math.round(win.bounds.x),
        Math.round(win.bounds.y),
        Math.round(win.bounds.width),
        Math.round(win.bounds.height),
      ].join(":"),
    );

    const hit: NativePointHit = {
      found: true,
      mode: "window",
      ...(win.windowId !== undefined ? { windowId: win.windowId } : {}),
      ...(win.pid !== undefined ? { pid: win.pid } : {}),
      bounds: win.bounds,
      appName: win.appName || "Screen",
      ...(win.bundleId ? { bundleId: win.bundleId } : {}),
      ...(win.appPath ? { appPath: win.appPath } : {}),
      ...(win.windowTitle ? { windowTitle: win.windowTitle } : {}),
      label: win.windowTitle || win.appName || "Window",
      isSecure: hitSecure,
      scopeDepth: 0,
      maxScopeDepth: 0,
    };

    if (hitSecure) {
      anySecure = true;
      if (hitPolicy === "block_all") {
        primaryHit = hit;
      } else if (!primaryHit || !primaryHit.isSecure) {
        primaryHit = hit;
      }
    } else if (hitPolicy === "no_screenshot" && !anySecure) {
      primaryHit = hit;
    } else if (!anySecure && strictestPolicy !== "no_screenshot") {
      const coversCenter = rectContainsPoint(win.bounds, cx, cy);
      if (!primaryHit || (coversCenter && !primaryCoversCenter)) {
        primaryHit = hit;
        primaryCoversCenter = coversCenter;
      }
    }
  }

  return {
    primaryHit,
    intersectingIdentities,
    snapshotFingerprint: unverified ? null : fingerprintParts.join("|"),
    anySecure,
    strictestPolicy,
    unverified,
  };
}

export function focusOverlayAtPoint(
  overlays: ReadonlyMap<string, OverlayEntry>,
  activeDisplayId: string | null,
  x: number,
  y: number,
): string | null {
  for (const entry of overlays.values()) {
    const db = entry.displayBounds;
    if (x >= db.x && x < db.x + db.width && y >= db.y && y < db.y + db.height) {
      if (activeDisplayId !== entry.displayId && !entry.window.isDestroyed()) {
        entry.window.focus?.();
      }
      return entry.displayId;
    }
  }
  return activeDisplayId;
}

export function sanitizeInspectedElement(params: {
  readonly inspected: NativePointInspectResult | null | undefined;
  readonly matchedHover: PointChatHoverPayload | null | undefined;
  readonly matchedHoverIdentity?: HoverIdentityRecord | null | undefined;
  readonly mode: PointChatCaptureMode;
  readonly isSecure: boolean;
  readonly privacyExclusions?: readonly PointChatPrivacyExclusion[];
}): SanitizedPointChatCaptureFields {
  const { inspected, matchedHover, matchedHoverIdentity, mode, isSecure } =
    params;
  const bundleId =
    inspected?.bundleId ??
    matchedHoverIdentity?.bundleId ??
    matchedHover?.bundleId;
  const appPath = inspected?.appPath ?? matchedHoverIdentity?.appPath;
  const windowTitle =
    inspected?.windowTitle ??
    matchedHoverIdentity?.windowTitle ??
    matchedHover?.windowTitle;
  const role =
    inspected?.role ?? matchedHoverIdentity?.role ?? matchedHover?.role;
  const subrole = inspected?.subrole ?? matchedHoverIdentity?.subrole;
  const inheritedExclusionPolicy = strictestPointChatPrivacyPolicy(
    matchedHoverIdentity?.exclusionPolicy,
    matchedHoverIdentity
      ? matchCustomPrivacyExclusion(
          matchedHoverIdentity,
          params.privacyExclusions,
        )
      : null,
  );
  return sanitizePointChatCapture(
    {
      mode,
      appName:
        inspected?.appName ??
        matchedHoverIdentity?.appName ??
        matchedHover?.appName ??
        "Screen",
      ...(appPath ? { appPath } : {}),
      ...(bundleId ? { bundleId } : {}),
      ...(windowTitle ? { windowTitle } : {}),
      ...(inspected?.browserUrl ? { browserUrl: inspected.browserUrl } : {}),
      ...(role ? { role } : {}),
      ...(subrole ? { subrole } : {}),
      label:
        inspected?.label ??
        inspected?.appName ??
        matchedHover?.label ??
        "Selected element",
      ...(inspected?.text ? { text: inspected.text } : {}),
      ...(inspected?.selectedText
        ? { selectedText: inspected.selectedText }
        : {}),
      ...(inspected?.surrounding ? { surrounding: inspected.surrounding } : {}),
      isSecure: isSecure || matchedHoverIdentity?.isSecure === true,
    },
    {
      privacyExclusions: params.privacyExclusions,
      inheritedExclusionPolicy,
    },
  );
}

export function sanitizeRegionCaptureHint(
  hint: NativePointHit | null | undefined,
  bounds: PointChatBounds,
  privacyExclusions?: readonly PointChatPrivacyExclusion[],
  inherited?: {
    readonly anySecure?: boolean;
    readonly strictestPolicy?: PointChatPrivacyExclusionPolicy | null;
  },
): SanitizedPointChatCaptureFields {
  return sanitizePointChatCapture(
    {
      mode: "region",
      appName: hint?.appName ?? "Screen Region",
      ...(hint?.appPath ? { appPath: hint.appPath } : {}),
      ...(hint?.bundleId ? { bundleId: hint.bundleId } : {}),
      ...(hint?.windowTitle ? { windowTitle: hint.windowTitle } : {}),
      ...(hint?.role ? { role: hint.role } : {}),
      ...(hint?.subrole ? { subrole: hint.subrole } : {}),
      label: `${Math.round(bounds.width)} \u00D7 ${Math.round(bounds.height)} region`,
      isSecure: hint?.isSecure === true || inherited?.anySecure === true,
    },
    {
      privacyExclusions,
      inheritedExclusionPolicy: inherited?.strictestPolicy,
    },
  );
}

export function createPendingSubmitRun(): PointChatActiveRunInfo {
  return {
    runId: "pending",
    status: "queued",
    activityKind: "thinking",
    activityLabel: "Thinking\u2026",
  };
}

export function lockTargetOverlayWindow(
  targetOverlay: OverlayEntry | undefined,
  perms: PermissionSnapshot,
  bounds: PointChatBounds,
  mode: PointChatCaptureMode,
): void {
  if (!targetOverlay || targetOverlay.window.isDestroyed()) return;
  targetOverlay.state = {
    ...targetOverlay.state,
    active: true,
    stage: "locked",
    theme: currentThemeKind(),
    accessibilityGranted: perms.accessibilityGranted,
    screenRecordingGranted: perms.screenRecordingGranted,
    lockedBounds: { ...bounds },
    lockedMode: mode,
    hover: null,
  };
  targetOverlay.window.setIgnoreMouseEvents?.(true);
  targetOverlay.window.setOpacity?.(1);
  if (typeof targetOverlay.window.showInactive === "function") {
    targetOverlay.window.showInactive();
  } else {
    targetOverlay.window.show();
  }
  targetOverlay.window.webContents.send(
    POINT_CHAT_IPC.overlayState,
    targetOverlay.state,
  );
}

export function resolveSelectedAgentOption(
  agents: readonly PointChatAgentOption[],
  actorId: string,
): PointChatAgentOption | undefined {
  if (actorId === "another-me") {
    return agents.find((a) => a.isAnotherMe) ?? agents[0];
  }
  return agents.find((a) => a.actorId === actorId);
}

export function resolveCanonicalAgentActorId(
  agents: readonly PointChatAgentOption[],
  actorId: string,
): string {
  if (actorId === "another-me") {
    return (
      agents.find((a) => a.isAnotherMe)?.actorId ??
      agents[0]?.actorId ??
      actorId
    );
  }
  return actorId;
}

export function buildLocalCapturePreviewEntry(params: {
  readonly capture: PointChatTargetCapture;
  readonly prompt: string;
  readonly screenshotPreviewUrl?: string;
  readonly messageId?: string;
}): LocalCapturePreview {
  return {
    ...(params.messageId ? { messageId: params.messageId } : {}),
    appName: params.capture.appName,
    label: params.capture.label,
    prompt: params.prompt,
    ...(params.capture.appIconDataUrl
      ? { appIconDataUrl: params.capture.appIconDataUrl }
      : {}),
    ...(params.screenshotPreviewUrl
      ? { screenshotDataUrl: params.screenshotPreviewUrl }
      : {}),
  };
}

export function broadcastLanguageToPointChatWindows(
  overlays: ReadonlyMap<string, OverlayEntry>,
  cardWindow: BrowserWindow | undefined,
  payload: PointChatLocalePayload,
): void {
  for (const entry of overlays.values()) {
    if (!entry.window.isDestroyed()) {
      entry.window.webContents.send(
        POINT_CHAT_IPC.overlayLanguageChanged,
        payload,
      );
    }
  }
  if (cardWindow && !cardWindow.isDestroyed()) {
    cardWindow.webContents.send(POINT_CHAT_IPC.cardLanguageChanged, payload);
  }
}

export function reconcileWatchRunState(params: {
  readonly snapshot: PointChatWatchSnapshot;
  readonly currentActiveRun: PointChatActiveRunInfo | null;
  readonly currentError: {
    readonly code: string;
    readonly message: string;
  } | null;
  readonly pendingRunSinceMs: number | null;
  readonly pendingRunMinAgentMsgs: number;
  readonly agentMsgCount: number;
  readonly nowMs: number;
  readonly graceMs: number;
}): {
  readonly activeRun: PointChatActiveRunInfo | null;
  readonly pendingRunSinceMs: number | null;
  readonly error: { readonly code: string; readonly message: string } | null;
} {
  const { snapshot, currentActiveRun, pendingRunMinAgentMsgs, agentMsgCount } =
    params;
  let activeRun: PointChatActiveRunInfo | null = null;
  let pendingRunSinceMs: number | null = null;

  if (snapshot.activeRun !== null) {
    activeRun = snapshot.activeRun;
  } else if (
    snapshot.error === null &&
    agentMsgCount <= pendingRunMinAgentMsgs &&
    currentActiveRun?.runId === "pending" &&
    params.pendingRunSinceMs !== null &&
    params.nowMs - params.pendingRunSinceMs < params.graceMs
  ) {
    activeRun = currentActiveRun;
    pendingRunSinceMs = params.pendingRunSinceMs;
  }

  let error = params.currentError;
  if (snapshot.error) {
    error = snapshot.error;
  } else if (
    (snapshot.activeRun !== null || agentMsgCount > pendingRunMinAgentMsgs) &&
    error?.code === "RUN_FAILED"
  ) {
    error = null;
  }

  return { activeRun, pendingRunSinceMs, error };
}

export function readPointChatSettingsFromContext(
  ctx?: ModuleContext,
): PointChatSettings {
  const s = ctx?.config.get().pointChat;
  const d = DEFAULT_POINT_CHAT_SETTINGS;
  const quickActions =
    Array.isArray(s?.quickActions) && s.quickActions.length > 0
      ? s.quickActions
      : DEFAULT_POINT_CHAT_QUICK_ACTIONS;
  return {
    enabled: s?.enabled ?? d.enabled,
    shortcut: s?.shortcut ?? POINT_CHAT_DEFAULT_SHORTCUT,
    includeScreenshot: s?.includeScreenshot ?? d.includeScreenshot,
    includeSurroundingContext:
      s?.includeSurroundingContext ?? d.includeSurroundingContext,
    defaultAgentActorId: s?.defaultAgentActorId ?? d.defaultAgentActorId,
    compactMode: s?.compactMode ?? d.compactMode,
    rememberWindowSize: s?.rememberWindowSize ?? d.rememberWindowSize,
    ...(s?.cardSize ? { cardSize: { ...s.cardSize } } : {}),
    autoPin: s?.autoPin ?? d.autoPin,
    autoCloseOnBlur: s?.autoCloseOnBlur ?? d.autoCloseOnBlur,
    opacity: clampPointChatOpacity(s?.opacity ?? d.opacity),
    opaqueOnHover: s?.opaqueOnHover ?? d.opaqueOnHover,
    reasoningEffort: s?.reasoningEffort ?? d.reasoningEffort,
    quickActions: quickActions.map((item) => ({ ...item })),
    smartActionOrdering: s?.smartActionOrdering ?? d.smartActionOrdering,
    privacyExclusions: Array.isArray(s?.privacyExclusions)
      ? s.privacyExclusions.map((item) => ({ ...item }))
      : [],
  };
}

export function mergePointChatSettingsPatch(
  prev: PointChatSettings,
  patch: PointChatSettingsPatch,
): PointChatSettings {
  let nextShortcut = prev.shortcut;
  if (patch.shortcut !== undefined) {
    const trimmed = patch.shortcut.trim();
    if (!isValidGlobalAccelerator(trimmed)) {
      throw new Error("Invalid Point & Chat shortcut accelerator");
    }
    nextShortcut = trimmed;
  }
  const nextRememberWindowSize =
    patch.rememberWindowSize ?? prev.rememberWindowSize;
  let nextCardSize: PointChatCardSize | undefined = prev.cardSize;
  if (patch.cardSize === null || !nextRememberWindowSize) {
    nextCardSize = undefined;
  } else if (patch.cardSize !== undefined) {
    nextCardSize = {
      width: Math.round(patch.cardSize.width),
      height: Math.round(patch.cardSize.height),
    };
  }
  return {
    enabled: patch.enabled ?? prev.enabled,
    shortcut: nextShortcut,
    includeScreenshot: patch.includeScreenshot ?? prev.includeScreenshot,
    includeSurroundingContext:
      patch.includeSurroundingContext ?? prev.includeSurroundingContext,
    defaultAgentActorId: patch.defaultAgentActorId ?? prev.defaultAgentActorId,
    compactMode: patch.compactMode ?? prev.compactMode,
    rememberWindowSize: nextRememberWindowSize,
    ...(nextCardSize ? { cardSize: nextCardSize } : {}),
    autoPin: patch.autoPin ?? prev.autoPin,
    autoCloseOnBlur: patch.autoCloseOnBlur ?? prev.autoCloseOnBlur,
    opacity: clampPointChatOpacity(patch.opacity ?? prev.opacity),
    opaqueOnHover: patch.opaqueOnHover ?? prev.opaqueOnHover,
    reasoningEffort: patch.reasoningEffort ?? prev.reasoningEffort,
    quickActions:
      patch.quickActions !== undefined
        ? patch.quickActions.map((item) => ({ ...item }))
        : prev.quickActions.map((item) => ({ ...item })),
    smartActionOrdering: patch.smartActionOrdering ?? prev.smartActionOrdering,
    privacyExclusions:
      patch.privacyExclusions !== undefined
        ? patch.privacyExclusions.map((item) => ({ ...item }))
        : prev.privacyExclusions.map((item) => ({ ...item })),
  };
}

export interface NativeWindowCaptureTarget {
  readonly windowId?: number;
  readonly pid?: number;
  readonly captureWindow?: (
    input: NativeWindowCaptureInput,
  ) => Promise<NativeWindowCaptureResult | null>;
}

async function tryNativeMacWindowCapture(params: {
  readonly platform: PointChatPlatform;
  readonly mode: PointChatCaptureMode;
  readonly bounds: PointChatBounds;
  readonly target?: NativeWindowCaptureTarget;
}): Promise<CroppedScreenshot | null> {
  if (params.platform !== "darwin") return null;
  if (params.mode !== "window" && params.mode !== "element") return null;
  const target = params.target;
  if (
    !target?.captureWindow ||
    typeof target.windowId !== "number" ||
    !Number.isFinite(target.windowId) ||
    target.windowId <= 0 ||
    typeof target.pid !== "number" ||
    !Number.isFinite(target.pid) ||
    target.pid <= 0
  ) {
    return null;
  }
  try {
    return await target.captureWindow({
      windowId: target.windowId,
      pid: target.pid,
      ...(params.mode === "element" ? { cropBounds: params.bounds } : {}),
      maxEdge: POINT_CHAT_MAX_SCREENSHOT_EDGE,
      maxPngBytes: POINT_CHAT_MAX_PNG_BYTES,
      jpegQuality: POINT_CHAT_JPEG_QUALITY,
    });
  } catch {
    return null;
  }
}

export async function captureCommitScreenshot(params: {
  readonly platform: PointChatPlatform;
  readonly bounds: PointChatBounds;
  readonly mode: PointChatCaptureMode;
  readonly isSecure: boolean;
  readonly privacyExclusionPolicy?: PointChatPrivacyExclusionPolicy;
  readonly suppressReason?: PointChatTargetCapture["screenshotUnavailableReason"];
  readonly includeScreenshot: boolean;
  readonly isTextOnly: boolean;
  readonly perms: PermissionSnapshot;
  readonly hideDelayMs: number;
  readonly targetOverlay?: OverlayEntry;
  readonly deps?: ScreenCropDeps;
  readonly nativeWindowTarget?: NativeWindowCaptureTarget;
  readonly verifyDesktopFallback?: () => Promise<
    | { readonly safe: true; readonly fingerprint: string }
    | {
        readonly safe: false;
        readonly reason:
          | "secure_field"
          | "privacy_exclusion"
          | "capture_failed";
      }
  >;
  readonly isAborted: () => boolean;
}): Promise<{
  readonly screenshot: CroppedScreenshot | null;
  readonly unavailableReason?: PointChatTargetCapture["screenshotUnavailableReason"];
}> {
  if (params.isSecure || params.privacyExclusionPolicy === "block_all") {
    return { screenshot: null, unavailableReason: "secure_field" };
  }
  if (params.privacyExclusionPolicy === "no_screenshot") {
    return { screenshot: null, unavailableReason: "privacy_exclusion" };
  }
  if (params.suppressReason) {
    return { screenshot: null, unavailableReason: params.suppressReason };
  }
  if (!params.includeScreenshot) {
    return { screenshot: null, unavailableReason: "disabled_by_user" };
  }
  if (params.isTextOnly) {
    return { screenshot: null, unavailableReason: "text_only_model" };
  }
  if (params.platform === "darwin" && !params.perms.screenRecordingGranted) {
    return { screenshot: null, unavailableReason: "permission_denied" };
  }
  const nativeShot = await tryNativeMacWindowCapture({
    platform: params.platform,
    mode: params.mode,
    bounds: params.bounds,
    target: params.nativeWindowTarget,
  });
  if (params.isAborted()) {
    return { screenshot: null, unavailableReason: "capture_failed" };
  }
  if (nativeShot) {
    return { screenshot: nativeShot };
  }
  let preFingerprint: string | undefined;
  if (params.verifyDesktopFallback) {
    const verdict = await params.verifyDesktopFallback();
    if (params.isAborted()) {
      return { screenshot: null, unavailableReason: "capture_failed" };
    }
    if (!verdict.safe) {
      return { screenshot: null, unavailableReason: verdict.reason };
    }
    preFingerprint = verdict.fingerprint;
  }
  const screenshot = await captureScreenRegionHidingWindows({
    bounds: params.bounds,
    hideDelayMs: params.hideDelayMs,
    overlays: params.targetOverlay ? [params.targetOverlay.window] : [],
    deps: params.deps,
    isAborted: params.isAborted,
  });
  if (!screenshot) {
    return { screenshot: null, unavailableReason: "capture_failed" };
  }
  if (params.verifyDesktopFallback) {
    const postVerdict = await params.verifyDesktopFallback();
    if (params.isAborted()) {
      return { screenshot: null, unavailableReason: "capture_failed" };
    }
    if (!postVerdict.safe) {
      return { screenshot: null, unavailableReason: postVerdict.reason };
    }
    if (
      preFingerprint !== undefined &&
      postVerdict.fingerprint !== preFingerprint
    ) {
      return { screenshot: null, unavailableReason: "capture_failed" };
    }
  }
  return { screenshot };
}

export function prepareSubmitPayload(params: {
  readonly capture: PointChatTargetCapture | null;
  readonly includeScreenshot: boolean;
  readonly includeSurrounding: boolean;
  readonly selectedAgent: PointChatAgentOption | undefined;
  readonly pendingScreenshot: CroppedScreenshot | null;
}): {
  readonly attachment?: PointChatAttachmentPayload;
  readonly screenshotPreviewUrl?: string;
  readonly envelope?: PointChatEnvelopeV1;
} {
  const shot = params.pendingScreenshot;
  const screenshotBlockedByPolicy =
    params.capture?.privacyExclusionPolicy === "no_screenshot" ||
    params.capture?.privacyExclusionPolicy === "block_all";
  const attachable =
    params.includeScreenshot &&
    params.selectedAgent?.supportsVision !== false &&
    shot !== null &&
    !params.capture?.isSecure &&
    !screenshotBlockedByPolicy;
  const attachment: PointChatAttachmentPayload | undefined =
    attachable && shot
      ? {
          bytes: shot.bytes,
          filename: shot.filename,
          mediaType: shot.mediaType,
        }
      : undefined;
  const screenshotPreviewUrl = attachable && shot ? shot.dataUrl : undefined;
  const envelope = params.capture
    ? buildPointChatEnvelope(params.capture, {
        includeSurrounding: params.includeSurrounding,
        screenshotAttached: Boolean(attachment),
      })
    : undefined;
  return {
    ...(attachment ? { attachment } : {}),
    ...(screenshotPreviewUrl ? { screenshotPreviewUrl } : {}),
    ...(envelope ? { envelope } : {}),
  };
}

export function sendOverlayStatesToAll(
  overlays: ReadonlyMap<string, OverlayEntry>,
  updater: (state: PointChatOverlayState) => PointChatOverlayState,
): void {
  for (const entry of overlays.values()) {
    entry.state = updater(entry.state);
    if (!entry.window.isDestroyed()) {
      entry.window.webContents.send(POINT_CHAT_IPC.overlayState, entry.state);
    }
  }
}

export function applyMorphBoundsToWindow(params: {
  readonly win: BrowserWindow | undefined;
  readonly platform: PointChatPlatform;
  readonly placement: PointChatAnchorPlacement;
  readonly workArea: PointChatBounds;
  readonly stage: "composer" | "chat";
  readonly targetHeight: number;
  readonly targetWidth?: number;
  readonly allowUserResize?: boolean;
  readonly compactMode?: boolean;
}): void {
  const { win } = params;
  if (!win || win.isDestroyed() || typeof win.getBounds !== "function") return;
  const morphed = computeMorphedCardBounds({
    currentBounds: win.getBounds(),
    placement: params.placement,
    ...(params.targetWidth !== undefined
      ? { targetWidth: params.targetWidth }
      : {}),
    targetHeight: params.targetHeight,
    stage: params.stage,
    workArea: params.workArea,
    shadowInset: pointChatCardShadowInset(params.platform),
    ...(params.allowUserResize !== undefined
      ? { allowUserResize: params.allowUserResize }
      : {}),
    ...(params.compactMode !== undefined
      ? { compactMode: params.compactMode }
      : {}),
  });
  win.setBounds?.(morphed.bounds);
}

export function createPointChatServiceForModule(params: {
  readonly ctx: ModuleContext;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly isAirgapEnabled: () => boolean;
  readonly fetcher?: typeof fetch;
  readonly now: () => number;
  readonly uuid: () => string;
}): PointChatService {
  return new PointChatService({
    resolveConfig: () => {
      const cfg = params.ctx.config.get();
      return {
        ...(cfg.serverUrl ? { serverUrl: cfg.serverUrl } : {}),
        ...(cfg.tenantId ? { tenantId: cfg.tenantId } : {}),
      };
    },
    sessionCookie: params.sessionCookie,
    isAirgapEnabled: params.isAirgapEnabled,
    ...(params.fetcher ? { fetcher: params.fetcher } : {}),
    log: params.ctx.log,
    now: params.now,
    uuid: params.uuid,
  });
}

export function isVerifiedPointChatSender(
  contents: WebContents | undefined,
  event: IpcMainEvent | IpcMainInvokeEvent,
  expectedPath: "/overlay" | "/chat",
): boolean {
  if (!contents || event.sender !== contents) return false;
  return Boolean(
    event.senderFrame &&
    event.senderFrame === contents.mainFrame &&
    isExactPointChatFrameUrl(event.senderFrame.url, expectedPath),
  );
}

export function openRoomInDesktopMainWindow(params: {
  readonly ctx?: ModuleContext;
  readonly roomId?: string;
  readonly openInMainWindow?: (roomId: string) => void;
  readonly showMainWindowForSignIn?: () => void;
}): void {
  const optionalWindowManager = (): WindowManagerModule | undefined => {
    try {
      return params.ctx?.get<WindowManagerModule>("WindowManager");
    } catch {
      return undefined;
    }
  };
  if (params.roomId) {
    if (params.openInMainWindow) {
      params.openInMainWindow(params.roomId);
      return;
    }
    const windows = optionalWindowManager();
    windows?.show();
    const tenantId = params.ctx?.config.get().tenantId;
    if (tenantId) {
      windows?.navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(params.roomId)}/chat`,
      );
    }
    return;
  }
  if (params.showMainWindowForSignIn) {
    params.showMainWindowForSignIn();
    return;
  }
  optionalWindowManager()?.show();
}

export function openPointChatSettingsInMainWindow(params: {
  readonly ctx?: ModuleContext;
  readonly openSettingsInMainWindow?: () => void;
}): void {
  if (params.openSettingsInMainWindow) {
    params.openSettingsInMainWindow();
    return;
  }
  let windows: WindowManagerModule | undefined;
  try {
    windows = params.ctx?.get<WindowManagerModule>("WindowManager");
  } catch {
    windows = undefined;
  }
  windows?.show();
  const tenantId = params.ctx?.config.get().tenantId;
  if (tenantId) {
    windows?.navigate(`/t/${encodeURIComponent(tenantId)}/settings/point-chat`);
  } else {
    windows?.navigate("/settings/point-chat");
  }
}

export function syncGlobalPointChatShortcut(ctx?: ModuleContext): void {
  try {
    const shortcuts = ctx?.get<Module & { syncPointChatShortcut?: () => void }>(
      "GlobalShortcut",
    );
    shortcuts?.syncPointChatShortcut?.();
  } catch {
    // GlobalShortcut module may be absent in isolated tests.
  }
}

export function pruneOverlaysOutsideTargetDisplay(
  overlays: Map<string, OverlayEntry>,
  bounds: PointChatBounds,
): {
  readonly targetDisplay: DisplaySummary;
  readonly targetDisplayId: string;
} {
  const displays = [...overlays.values()].map((e) => ({
    id: Number(e.displayId) || 0,
    bounds: e.displayBounds,
    workArea: e.workArea,
    scaleFactor: e.scaleFactor,
  }));
  const targetDisplay = pickTargetDisplay(bounds, displays);
  const targetDisplayId = String(targetDisplay.id);
  for (const [displayId, entry] of [...overlays.entries()]) {
    if (displayId !== targetDisplayId) {
      if (!entry.window.isDestroyed()) entry.window.destroy();
      overlays.delete(displayId);
    }
  }
  return { targetDisplay, targetDisplayId };
}

export function buildPointChatCardState(params: {
  readonly stage: PointChatStage;
  readonly platform: PointChatPlatform;
  readonly connected: boolean;
  readonly signedIn: boolean;
  readonly airgapEnabled: boolean;
  readonly perms: PermissionSnapshot;
  readonly compactMode: boolean;
  readonly pinned: boolean;
  readonly opacity: number;
  readonly opaqueOnHover: boolean;
  readonly opacitySupported: boolean;
  readonly reasoningEffort: PointChatReasoningEffort;
  readonly quickActions: readonly PointChatQuickAction[];
  readonly smartActionOrdering: boolean;
  readonly privacyRulesVersion?: number;
  readonly capture: PointChatTargetCapture | null;
  readonly isTextOnly: boolean;
  readonly includeScreenshot: boolean;
  readonly includeSurrounding: boolean;
  readonly pendingScreenshot: CroppedScreenshot | null;
  readonly agents: readonly PointChatAgentOption[];
  readonly selectedAgentActorId: string;
  readonly sideChatId: string | null;
  readonly sideChatAgentActorId?: string | null;
  readonly sideChatReasoningEffort?: PointChatReasoningEffort | null;
  readonly pendingTurnCapture?: boolean;
  readonly messages: readonly PointChatTurnMessage[];
  readonly activeRun: PointChatActiveRunInfo | null;
  readonly error: { readonly code: string; readonly message: string } | null;
}): PointChatCardState {
  const capture = projectCaptureForCardState({
    capture: params.capture,
    isTextOnly: params.isTextOnly,
    includeScreenshot: params.includeScreenshot,
    screenshot: params.pendingScreenshot,
  });
  const screenshotBlockedByPolicy =
    capture?.isSecure === true ||
    capture?.privacyExclusionPolicy === "no_screenshot" ||
    capture?.privacyExclusionPolicy === "block_all";
  const orderedActions = orderPointChatQuickActions(
    params.quickActions,
    capture,
    params.smartActionOrdering,
  );
  return {
    stage: params.stage,
    theme: currentThemeKind(),
    platform: params.platform,
    surface: pointChatCardSurface(params.platform),
    shadowInset: pointChatCardShadowInset(params.platform),
    connected: params.connected,
    signedIn: params.signedIn,
    airgapEnabled: params.airgapEnabled,
    accessibilityGranted: params.perms.accessibilityGranted,
    screenRecordingGranted: params.perms.screenRecordingGranted,
    screenRecordingRelaunchRequired:
      params.perms.screenRecordingRelaunchRequired,
    voiceAvailable: params.connected && params.signedIn,
    compactMode: params.compactMode,
    pinned: params.pinned,
    opacity: clampPointChatOpacity(params.opacity),
    opaqueOnHover: params.opaqueOnHover,
    opacitySupported: params.opacitySupported,
    reasoningEffort: params.reasoningEffort,
    quickActions: orderedActions,
    smartActionOrdering: params.smartActionOrdering,
    ...(params.privacyRulesVersion !== undefined
      ? { privacyRulesVersion: params.privacyRulesVersion }
      : {}),
    capture,
    includeScreenshot:
      params.isTextOnly || screenshotBlockedByPolicy
        ? false
        : params.includeScreenshot,
    includeSurrounding: params.includeSurrounding,
    agents: params.agents,
    selectedAgentActorId: params.selectedAgentActorId,
    sideChatId: params.sideChatId,
    ...(params.sideChatAgentActorId !== undefined
      ? { sideChatAgentActorId: params.sideChatAgentActorId }
      : {}),
    ...(params.sideChatReasoningEffort !== undefined
      ? { sideChatReasoningEffort: params.sideChatReasoningEffort }
      : {}),
    ...(params.pendingTurnCapture !== undefined
      ? { pendingTurnCapture: params.pendingTurnCapture }
      : {}),
    messages: params.messages,
    activeRun: params.activeRun,
    error: params.error,
  };
}

export function resolveAnchoredCardLayout(params: {
  readonly target: PointChatBounds;
  readonly workArea: PointChatBounds;
  readonly stage: "composer" | "chat";
  readonly platform: PointChatPlatform;
  readonly compactMode?: boolean;
  readonly rememberedChatSize?: PointChatCardSize;
}): {
  readonly bounds: PointChatBounds;
  readonly placement: PointChatAnchorPlacement;
} {
  const shadowInset = pointChatCardShadowInset(params.platform);
  const chatSize =
    params.stage === "chat" && params.rememberedChatSize
      ? clampResizableChatCardSize(
          params.rememberedChatSize,
          params.workArea,
          shadowInset,
        )
      : undefined;
  return computeAnchoredCardBounds({
    target: params.target,
    workArea: params.workArea,
    stage: params.stage,
    cardWidth:
      params.stage === "chat"
        ? (chatSize?.width ?? POINT_CHAT_CARD_EXPANDED_WIDTH)
        : POINT_CHAT_CARD_COMPACT_WIDTH,
    cardHeight:
      params.stage === "chat"
        ? (chatSize?.height ?? POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT)
        : params.compactMode
          ? POINT_CHAT_CARD_COMPACT_BAR_DEFAULT_HEIGHT
          : POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT,
    shadowInset: pointChatCardShadowInset(params.platform),
    ...(params.stage === "chat" && chatSize ? { allowUserResize: true } : {}),
    ...(params.compactMode ? { compactMode: true } : {}),
  });
}

export function buildNativeWindowCaptureTarget(params: {
  readonly captureWindow?: (
    input: NativeWindowCaptureInput,
  ) => Promise<NativeWindowCaptureResult | null>;
  readonly windowId?: number;
  readonly pid?: number;
}): NativeWindowCaptureTarget | undefined {
  if (
    !params.captureWindow ||
    params.windowId === undefined ||
    params.pid === undefined
  ) {
    return undefined;
  }
  return {
    windowId: params.windowId,
    pid: params.pid,
    captureWindow: params.captureWindow,
  };
}

export function resolveCommitElementFields(params: {
  readonly inspected: NativePointInspectResult | null | undefined;
  readonly matchedHover: PointChatHoverPayload | null | undefined;
  readonly matchedHoverIdentity?: HoverIdentityRecord | null | undefined;
  readonly inputMode: "element" | "window";
  readonly inputBounds: PointChatBounds;
  readonly hoverWasSecure: boolean;
  readonly privacyExclusions?: readonly PointChatPrivacyExclusion[];
}): {
  readonly mode: PointChatCaptureMode;
  readonly bounds: PointChatBounds;
  readonly sanitized: SanitizedPointChatCaptureFields;
  readonly scopeDepth: number;
  readonly maxScopeDepth: number;
  readonly windowId?: number;
  readonly pid?: number;
  readonly suppressScreenshotReason?: PointChatTargetCapture["screenshotUnavailableReason"];
} {
  const { inspected, matchedHover, matchedHoverIdentity } = params;
  const mode: PointChatCaptureMode = inspected?.mode ?? params.inputMode;
  const isSecure = inspected
    ? inspected.isSecure ||
      params.hoverWasSecure ||
      matchedHoverIdentity?.isSecure === true
    : params.hoverWasSecure || matchedHoverIdentity?.isSecure === true;
  const sanitized = sanitizeInspectedElement({
    inspected,
    matchedHover,
    matchedHoverIdentity,
    mode,
    isSecure,
    privacyExclusions: params.privacyExclusions,
  });
  let suppressScreenshotReason:
    | PointChatTargetCapture["screenshotUnavailableReason"]
    | undefined;
  if (sanitized.isSecure || sanitized.privacyExclusionPolicy === "block_all") {
    suppressScreenshotReason = "secure_field";
  } else if (sanitized.privacyExclusionPolicy === "no_screenshot") {
    suppressScreenshotReason = "privacy_exclusion";
  } else if (!inspected) {
    // Fail-closed for BOTH element and window modes whenever inspect() fails/times out
    // so an unverified window can never be fallback-cropped into a screenshot.
    suppressScreenshotReason = "capture_failed";
  }
  const windowId =
    inspected?.windowId ??
    matchedHoverIdentity?.windowId ??
    matchedHover?.windowId;
  const pid = inspected?.pid ?? matchedHoverIdentity?.pid;
  return {
    mode,
    bounds: inspected?.bounds ?? params.inputBounds,
    sanitized,
    scopeDepth: inspected?.scopeDepth ?? matchedHover?.scopeDepth ?? 0,
    maxScopeDepth: inspected?.maxScopeDepth ?? matchedHover?.maxScopeDepth ?? 0,
    ...(windowId !== undefined ? { windowId } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(suppressScreenshotReason ? { suppressScreenshotReason } : {}),
  };
}

export function reconcileSelectedAgentActorId(
  agents: readonly PointChatAgentOption[],
  currentActorId: string,
): string {
  if (agents.length === 0) return currentActorId;
  const anotherMe = agents.find((a) => a.isAnotherMe) ?? agents[0]!;
  if (
    currentActorId === "another-me" ||
    !agents.some((a) => a.actorId === currentActorId)
  ) {
    return anotherMe.actorId;
  }
  return currentActorId;
}

export function buildCommittedCapture(params: {
  readonly captureId: string;
  readonly capturedAt: string;
  readonly mode: PointChatCaptureMode;
  readonly bounds: PointChatBounds;
  readonly displayId: string;
  readonly displayBounds: PointChatBounds;
  readonly sanitized: SanitizedPointChatCaptureFields;
  readonly appIconDataUrl?: string;
  readonly scopeDepth: number;
  readonly maxScopeDepth: number;
  readonly screenshot: CroppedScreenshot | null;
  readonly screenshotUnavailableReason?: PointChatTargetCapture["screenshotUnavailableReason"];
}): PointChatTargetCapture {
  return buildTargetCaptureRecord({
    captureId: params.captureId,
    capturedAt: params.capturedAt,
    mode: params.mode,
    bounds: params.bounds,
    displayId: params.displayId,
    displayBounds: params.displayBounds,
    sanitized: params.sanitized,
    ...(params.appIconDataUrl ? { appIconDataUrl: params.appIconDataUrl } : {}),
    scopeDepth: params.scopeDepth,
    maxScopeDepth: params.maxScopeDepth,
    ...(params.screenshot
      ? {
          screenshotDataUrl: params.screenshot.dataUrl,
          screenshotByteLength: params.screenshot.byteLength,
        }
      : {}),
    ...(params.screenshotUnavailableReason
      ? { screenshotUnavailableReason: params.screenshotUnavailableReason }
      : {}),
  });
}

export function destroyOverlayMap(overlays: Map<string, OverlayEntry>): void {
  for (const entry of overlays.values()) {
    if (!entry.window.isDestroyed()) entry.window.destroy();
  }
  overlays.clear();
}

export function findOverlayBySender(
  overlays: ReadonlyMap<string, OverlayEntry>,
  sender: WebContents,
): OverlayEntry | undefined {
  return [...overlays.values()].find(
    (e) => !e.window.isDestroyed() && e.window.webContents === sender,
  );
}

export async function captureScreenshotOnDemandForCard(params: {
  readonly capture: PointChatTargetCapture;
  readonly platform: PointChatPlatform;
  readonly screenRecordingGranted: boolean;
  readonly hideDelayMs: number;
  readonly overlays: ReadonlyMap<string, OverlayEntry>;
  readonly cardWindow: BrowserWindow | undefined;
  readonly cardRestoreOpacity?: number;
  readonly deps?: ScreenCropDeps;
  readonly nativeWindowTarget?: NativeWindowCaptureTarget;
  readonly verifyDesktopFallback?: () => Promise<
    | { readonly safe: true; readonly fingerprint: string }
    | {
        readonly safe: false;
        readonly reason:
          | "secure_field"
          | "privacy_exclusion"
          | "capture_failed";
      }
  >;
  readonly isAborted: () => boolean;
}): Promise<
  | { readonly kind: "permission_denied" }
  | {
      readonly kind: "blocked_by_policy";
      readonly reason?: "secure_field" | "privacy_exclusion" | "capture_failed";
    }
  | { readonly kind: "captured"; readonly shot: CroppedScreenshot | null }
> {
  if (
    params.capture.isSecure ||
    params.capture.privacyExclusionPolicy === "block_all" ||
    params.capture.privacyExclusionPolicy === "no_screenshot"
  ) {
    return {
      kind: "blocked_by_policy",
      reason:
        params.capture.privacyExclusionPolicy === "no_screenshot"
          ? "privacy_exclusion"
          : "secure_field",
    };
  }
  if (params.platform === "darwin" && !params.screenRecordingGranted) {
    return { kind: "permission_denied" };
  }
  const nativeShot = await tryNativeMacWindowCapture({
    platform: params.platform,
    mode: params.capture.mode,
    bounds: params.capture.bounds,
    target: params.nativeWindowTarget,
  });
  if (nativeShot) {
    return { kind: "captured", shot: nativeShot };
  }
  let preFingerprint: string | undefined;
  if (params.verifyDesktopFallback) {
    const verdict = await params.verifyDesktopFallback();
    if (params.isAborted()) {
      return { kind: "captured", shot: null };
    }
    if (!verdict.safe) {
      return { kind: "blocked_by_policy", reason: verdict.reason };
    }
    preFingerprint = verdict.fingerprint;
  }
  const shot = await captureScreenRegionHidingWindows({
    bounds: params.capture.bounds,
    hideDelayMs: params.hideDelayMs,
    overlays: [...params.overlays.values()].map((e) => e.window),
    card: params.cardWindow,
    ...(params.cardRestoreOpacity !== undefined
      ? { cardRestoreOpacity: params.cardRestoreOpacity }
      : {}),
    deps: params.deps,
    isAborted: params.isAborted,
    restoreAfter: true,
  });
  if (!shot) {
    return { kind: "captured", shot: null };
  }
  if (params.verifyDesktopFallback) {
    const postVerdict = await params.verifyDesktopFallback();
    if (params.isAborted()) {
      return { kind: "captured", shot: null };
    }
    if (!postVerdict.safe) {
      return { kind: "blocked_by_policy", reason: postVerdict.reason };
    }
    if (
      preFingerprint !== undefined &&
      postVerdict.fingerprint !== preFingerprint
    ) {
      return { kind: "blocked_by_policy", reason: "capture_failed" };
    }
  }
  return { kind: "captured", shot };
}

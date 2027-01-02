import { useCallback, useEffect, useState } from "react";

export type DesktopPlatform = "darwin" | "win32" | "linux";

/**
 * The desktop app (its preload exposes `window.lingerDesktop`) lays the
 * window out as a fixed module rail, a collapsible list and content cards on
 * a grey frame. Browsers keep the web layout. Styles key off
 * html[data-desktop-shell], set here rather than by the preload so desktop
 * builds that predate it get the same layout.
 */
export function isDesktopShell(): boolean {
  return typeof window !== "undefined" && "lingerDesktop" in window;
}

/** Operating system reported by the running Linger Desktop shell, if any. */
export function desktopPlatform(): DesktopPlatform | undefined {
  if (typeof window === "undefined") return undefined;
  const platform = (window as { lingerDesktop?: { platform?: unknown } })
    .lingerDesktop?.platform;
  return platform === "darwin" || platform === "win32" || platform === "linux"
    ? platform
    : undefined;
}

/**
 * The desktop app's Save Diagnostics… (`window.lingerDesktop.diagnostics`);
 * absent in a browser, which cannot read the app's logs, and in desktop
 * builds that predate it.
 */
export interface DesktopDiagnostics {
  save(): Promise<void>;
}

export function desktopDiagnostics(): DesktopDiagnostics | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { diagnostics?: DesktopDiagnostics } }
  ).lingerDesktop?.diagnostics;
  return typeof candidate?.save === "function" ? candidate : undefined;
}

export type DesktopCdpRuntimeSource = "cli" | "config" | "disabled";

export type DesktopCdpBindState =
  | "inactive"
  | "pending"
  | "listening"
  | "port_in_use"
  | "not_listening"
  | "probe_failed";

export type DesktopCdpCliOverrideExitHint =
  | "restart_clears_cli"
  | "relaunch_without_cli";

export interface DesktopCdpRuntimeStatus {
  readonly active: boolean;
  readonly host: "127.0.0.1";
  readonly port?: number;
  readonly address?: string;
  readonly source: DesktopCdpRuntimeSource;
  readonly bindState: DesktopCdpBindState;
  readonly cliPort?: number;
  readonly cliOverrideExitHint?: DesktopCdpCliOverrideExitHint;
}

export interface DesktopDeveloperModeState {
  readonly enabled: boolean;
  readonly cdpEnabled: boolean;
  readonly cdpPort: number;
  readonly savedCdpAddress: string;
  readonly clientId: string;
  readonly cdpRuntime: DesktopCdpRuntimeStatus;
  readonly restartRequired: boolean;
  readonly devToolsAvailable: boolean;
}

export interface DesktopDeveloperModePatch {
  readonly enabled?: boolean;
  readonly cdpEnabled?: boolean;
  readonly cdpPort?: number;
}

export type DesktopOpenDevToolsResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "window_unavailable" | "unsupported";
    };

export interface DesktopDeveloperModeBridge {
  getState(): Promise<DesktopDeveloperModeState>;
  update(patch: DesktopDeveloperModePatch): Promise<DesktopDeveloperModeState>;
  onState(callback: (state: DesktopDeveloperModeState) => void): () => void;
  openDevTools(): Promise<DesktopOpenDevToolsResult>;
}

/**
 * Desktop Developer Mode bridge (`window.lingerDesktop.developerMode`),
 * exposing persisted developer toggle, opt-in loopback CDP port status,
 * stable local Client ID, and native DevTools opening. Absent in pure Web
 * browsers and older Desktop builds.
 */
export function desktopDeveloperMode(): DesktopDeveloperModeBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { developerMode?: DesktopDeveloperModeBridge } }
  ).lingerDesktop?.developerMode;
  if (
    typeof candidate?.getState === "function" &&
    typeof candidate?.update === "function" &&
    typeof candidate?.onState === "function" &&
    typeof candidate?.openDevTools === "function"
  ) {
    return candidate;
  }
  return undefined;
}

export type DesktopAgentPackageSaveResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly filename: string;
      readonly sizeBytes: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | "CANCELLED"
        | "INVALID_REQUEST"
        | "FILE_TOO_LARGE"
        | "SAVE_FAILED";
      readonly message?: string;
    };

export type DesktopAgentPackageRevealResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "NOT_ALLOWED" | "NOT_FOUND" | "OPEN_FAILED";
      readonly message?: string;
    };

export interface DesktopAgentPackagesApi {
  savePackage(request: {
    readonly filename: string;
    readonly bytes: Uint8Array;
  }): Promise<DesktopAgentPackageSaveResult>;
  revealSavedPackage(
    savedPath: string,
  ): Promise<DesktopAgentPackageRevealResult>;
}

/**
 * Native Save As and Reveal in Finder / Explorer bridge for exported Agent
 * packages when running in LingerX Desktop. Absent in browsers and older
 * desktop builds, where Web falls back to a standard file download.
 */
export function desktopAgentPackages(): DesktopAgentPackagesApi | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { agentPackages?: DesktopAgentPackagesApi } }
  ).lingerDesktop?.agentPackages;
  return typeof candidate?.savePackage === "function" &&
    typeof candidate?.revealSavedPackage === "function"
    ? candidate
    : undefined;
}

export type DesktopVaultMirrorActionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | "NOT_AVAILABLE"
        | "NOT_FOUND"
        | "OUTSIDE_ROOT"
        | "INVALID_PATH"
        | "OPEN_FAILED";
      readonly message?: string;
    };

export interface DesktopVaultMirrorBridge {
  openFolder(targetDir?: string): Promise<DesktopVaultMirrorActionResult>;
  revealPath(targetPath: string): Promise<DesktopVaultMirrorActionResult>;
  openInObsidian(targetDir: string): Promise<DesktopVaultMirrorActionResult>;
}

/**
 * The desktop app's scoped Agent Vault Mirror bridge (`window.lingerDesktop.vaultMirror`);
 * absent in Web-only browsers and desktop builds that predate it.
 */
export function desktopVaultMirror(): DesktopVaultMirrorBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { vaultMirror?: DesktopVaultMirrorBridge } }
  ).lingerDesktop?.vaultMirror;
  if (
    typeof candidate?.openFolder === "function" &&
    typeof candidate?.revealPath === "function" &&
    typeof candidate?.openInObsidian === "function"
  ) {
    return candidate;
  }
  return undefined;
}

interface DesktopLocalServerProbe {
  owned?(): Promise<boolean>;
}

interface DesktopLocalAccountProbe {
  available?(): Promise<boolean>;
}

/**
 * Probes whether the running desktop shell owns the TeamHub server this window
 * is talking to (falling back to `localAccount.available()` on older desktop
 * builds). Returns `undefined` outside Electron.
 */
export function desktopLocalServerCheck():
  | (() => Promise<boolean>)
  | undefined {
  if (typeof window === "undefined") return undefined;
  const desktop = (
    window as {
      lingerDesktop?: {
        localServer?: DesktopLocalServerProbe;
        localAccount?: DesktopLocalAccountProbe;
      };
    }
  ).lingerDesktop;
  if (typeof desktop?.localServer?.owned === "function") {
    return () => desktop.localServer!.owned!();
  }
  if (typeof desktop?.localAccount?.available === "function") {
    return () => desktop.localAccount!.available!();
  }
  return undefined;
}

type DesktopWindowNavigateSubscribe = (
  callback: (path: string) => void,
) => () => void;

const desktopNavigateListeners = new Set<(path: string) => void>();
let desktopNavigateBridgeSource: DesktopWindowNavigateSubscribe | undefined;
let desktopNavigateBridgeUnsubscribe: (() => void) | undefined;
let desktopNavigateBridgePinned = false;
let pendingDesktopNavigatePath: string | undefined;

function desktopWindowNavigateSubscribe():
  | DesktopWindowNavigateSubscribe
  | undefined {
  if (typeof window === "undefined") return undefined;
  const subscribe = (
    window as {
      lingerDesktop?: {
        window?: { onNavigate?: DesktopWindowNavigateSubscribe };
      };
    }
  ).lingerDesktop?.window?.onNavigate;
  return typeof subscribe === "function" ? subscribe : undefined;
}

function attachDesktopNavigateBridge(pin: boolean): boolean {
  const subscribe = desktopWindowNavigateSubscribe();
  if (!subscribe) {
    desktopNavigateBridgeUnsubscribe?.();
    desktopNavigateBridgeUnsubscribe = undefined;
    desktopNavigateBridgeSource = undefined;
    desktopNavigateBridgePinned = false;
    pendingDesktopNavigatePath = undefined;
    return false;
  }
  if (desktopNavigateBridgeSource !== subscribe) {
    desktopNavigateBridgeUnsubscribe?.();
    desktopNavigateBridgeSource = subscribe;
    desktopNavigateBridgePinned = pin;
    pendingDesktopNavigatePath = undefined;
    desktopNavigateBridgeUnsubscribe = subscribe((path) => {
      if (desktopNavigateListeners.size === 0) {
        pendingDesktopNavigatePath = path;
        return;
      }
      for (const listener of [...desktopNavigateListeners]) {
        listener(path);
      }
    });
  } else if (pin) {
    desktopNavigateBridgePinned = true;
  }
  return true;
}

export type DesktopLocalWorkspaceState = "pending" | "local" | "remote";

const localWorkspaceCache = new WeakMap<object, boolean>();

function desktopHostRef(): object | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (window as { lingerDesktop?: unknown }).lingerDesktop;
  return candidate && typeof candidate === "object" ? candidate : undefined;
}

/**
 * Probes whether this window talks to the local server owned by Linger Desktop
 * (`"local"`), a remote server / browser (`"remote"`), or is still resolving
 * the preload check (`"pending"`). Cached per `window.lingerDesktop` reference.
 */
export function useDesktopLocalWorkspaceState(): DesktopLocalWorkspaceState {
  const [state, setState] = useState<DesktopLocalWorkspaceState>(() => {
    const check = desktopLocalServerCheck();
    if (!check) return "remote";
    const ref = desktopHostRef();
    const cached = ref ? localWorkspaceCache.get(ref) : undefined;
    if (cached !== undefined) return cached ? "local" : "remote";
    return "pending";
  });

  useEffect(() => {
    const check = desktopLocalServerCheck();
    const ref = desktopHostRef();
    if (!check || !ref) {
      setState("remote");
      return;
    }
    let active = true;
    void check()
      .catch(() => false)
      .then((owned) => {
        localWorkspaceCache.set(ref, Boolean(owned));
        if (active) setState(owned ? "local" : "remote");
      });
    return () => {
      active = false;
    };
  }, []);

  return state;
}

export function markDesktopShell(root: HTMLElement = document.documentElement) {
  if (isDesktopShell()) {
    root.dataset.desktopShell = "";
    attachDesktopNavigateBridge(true);
  }
}

export interface DesktopGlobalShortcutBindingState {
  readonly enabled: boolean;
  readonly accelerator: string;
  readonly defaultAccelerator: string;
  readonly registered: boolean;
  readonly conflict: boolean;
}

export interface DesktopGlobalShortcutBindingPatch {
  readonly enabled?: boolean;
  readonly accelerator?: string | null;
}

export interface DesktopQuickNoteShortcutState extends DesktopGlobalShortcutBindingState {
  readonly quickPanel?: DesktopGlobalShortcutBindingState;
  readonly quickAskReasoningEffort?: string;
}

export interface DesktopQuickNoteShortcutPatch extends DesktopGlobalShortcutBindingPatch {
  readonly quickPanel?: DesktopGlobalShortcutBindingPatch;
  readonly quickAskReasoningEffort?: string | null;
}

export interface DesktopShortcutsApi {
  get(): Promise<DesktopQuickNoteShortcutState>;
  set(
    patch: DesktopQuickNoteShortcutPatch,
  ): Promise<DesktopQuickNoteShortcutState>;
  onChange?(
    callback: (state: DesktopQuickNoteShortcutState) => void,
  ): () => void;
}

export interface DesktopPocketNoteUpdateEvent {
  readonly tenantId: string;
  readonly date: string;
  readonly updatedAt?: string;
}

/**
 * Raises and focuses the Electron main window (even when hidden to the tray)
 * alongside `window.focus()`. Falls back cleanly in browsers and older desktop
 * builds.
 */
export function focusDesktopWindow(): void {
  if (typeof window === "undefined") return;
  const desktop = (
    window as {
      lingerDesktop?: {
        window?: { showAndFocus?: () => Promise<void> };
        voiceWindow?: { showMainWindow?: () => Promise<void> };
      };
    }
  ).lingerDesktop;
  const wake =
    desktop?.window?.showAndFocus ?? desktop?.voiceWindow?.showMainWindow;
  if (typeof wake === "function") {
    try {
      void Promise.resolve(wake()).catch(() => undefined);
    } catch {
      // Ignore synchronous preload bridge failures so callers still complete.
    }
  }
  try {
    window.focus();
  } catch {
    // Ignore focus restrictions from embedded webviews or browsers.
  }
}

/** Configurable global desktop shortcuts bridge when running in LingerX Desktop. */
export function desktopShortcuts(): DesktopShortcutsApi | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { shortcuts?: DesktopShortcutsApi } }
  ).lingerDesktop?.shortcuts;
  return typeof candidate?.get === "function" &&
    typeof candidate?.set === "function"
    ? candidate
    : undefined;
}

export type DesktopPointChatAutoCloseOnBlur =
  | "off"
  | "idle-stage1"
  | "idle-all";

export type DesktopPointChatReasoningEffort =
  | "default"
  | "low"
  | "medium"
  | "high";

export type DesktopPointChatQuickActionIcon =
  | "sparkles"
  | "list"
  | "translate"
  | "wrench"
  | "copy"
  | "note"
  | "code"
  | "search"
  | "shield"
  | "bolt";

export type DesktopPointChatQuickActionKind =
  | "prompt"
  | "local_copy"
  | "local_note";

export type DesktopPointChatQuickActionSubmitMode = "send" | "fill";

export type DesktopPointChatPrivacyExclusionPolicy =
  | "no_screenshot"
  | "block_all";

export interface DesktopPointChatCardSize {
  readonly width: number;
  readonly height: number;
}

export interface DesktopPointChatQuickAction {
  readonly id: string;
  readonly kind: DesktopPointChatQuickActionKind;
  readonly label: string;
  readonly icon: DesktopPointChatQuickActionIcon;
  readonly enabled: boolean;
  readonly builtIn?: boolean;
  readonly prompt?: string;
  readonly submitMode?: DesktopPointChatQuickActionSubmitMode;
  readonly targetAgentActorId?: string;
  readonly reasoningEffort?: DesktopPointChatReasoningEffort;
}

export interface DesktopPointChatPrivacyExclusion {
  readonly id: string;
  readonly pattern: string;
  readonly policy: DesktopPointChatPrivacyExclusionPolicy;
}

export interface DesktopPointChatSettings {
  readonly enabled: boolean;
  readonly shortcut: string;
  readonly includeScreenshot: boolean;
  readonly includeSurroundingContext: boolean;
  readonly defaultAgentActorId: string;
  readonly compactMode?: boolean;
  readonly rememberWindowSize?: boolean;
  readonly cardSize?: DesktopPointChatCardSize;
  readonly autoPin?: boolean;
  readonly autoCloseOnBlur?: DesktopPointChatAutoCloseOnBlur;
  readonly opacity?: number;
  readonly opaqueOnHover?: boolean;
  readonly reasoningEffort?: DesktopPointChatReasoningEffort;
  readonly quickActions?: readonly DesktopPointChatQuickAction[];
  readonly smartActionOrdering?: boolean;
  readonly privacyExclusions?: readonly DesktopPointChatPrivacyExclusion[];
}

export interface DesktopPointChatSettingsState {
  readonly settings: DesktopPointChatSettings;
  readonly shortcutRegistered: boolean;
  readonly shortcutError?: string;
  readonly coreModuleSuspended: boolean;
}

export interface DesktopPointChatSettingsPatch {
  readonly enabled?: boolean;
  readonly shortcut?: string;
  readonly includeScreenshot?: boolean;
  readonly includeSurroundingContext?: boolean;
  readonly defaultAgentActorId?: string;
  readonly compactMode?: boolean;
  readonly rememberWindowSize?: boolean;
  readonly cardSize?: DesktopPointChatCardSize | null;
  readonly autoPin?: boolean;
  readonly autoCloseOnBlur?: DesktopPointChatAutoCloseOnBlur;
  readonly opacity?: number;
  readonly opaqueOnHover?: boolean;
  readonly reasoningEffort?: DesktopPointChatReasoningEffort;
  readonly quickActions?: readonly DesktopPointChatQuickAction[];
  readonly smartActionOrdering?: boolean;
  readonly privacyExclusions?: readonly DesktopPointChatPrivacyExclusion[];
}

export interface DesktopPointChatApi {
  getSettings(): Promise<DesktopPointChatSettingsState>;
  updateSettings(
    patch: DesktopPointChatSettingsPatch,
  ): Promise<DesktopPointChatSettingsState>;
  startSession?(): Promise<void | {
    readonly ok: boolean;
    readonly error?: string;
  }>;
  onSettingsChanged?(
    callback: (state: DesktopPointChatSettingsState) => void,
  ): () => void;
}

export interface DesktopTeachTaskScreenshotAnchor {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly capturedAtMs: number;
}

export interface DesktopTeachTaskRecordedStep {
  readonly id: string;
  readonly sequence: number;
  readonly kind:
    | "navigate"
    | "click"
    | "input"
    | "select"
    | "submit"
    | "shortcut"
    | "checkpoint";
  readonly source: "browser_dom" | "native_ax" | "manual";
  readonly timestampMs: number;
  readonly elapsedMs: number;
  readonly appName: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
  readonly url?: string;
  readonly targetLabel: string;
  readonly targetRole?: string;
  readonly targetSelectorHint?: string;
  readonly inputKind?:
    | "text"
    | "secret_masked"
    | "otp_masked"
    | "search"
    | "select"
    | "checkbox"
    | "date"
    | "file";
  readonly valueSummary?: string;
  readonly masked: boolean;
  readonly maskReason?:
    | "password_field"
    | "verification_code"
    | "secret_pattern"
    | "sensitive_app"
    | "secure_ax_role";
  readonly screenshotAnchor?: DesktopTeachTaskScreenshotAnchor;
  readonly riskFlags: readonly (
    | "outbound_send"
    | "form_submit"
    | "payment"
    | "destructive"
    | "credential_use"
  )[];
}

export interface DesktopTeachTaskSessionSnapshot {
  readonly sessionId: string | null;
  readonly status: "idle" | "recording" | "paused" | "stopped";
  readonly mode: "isolated_browser" | "native_ax" | "hybrid";
  readonly recordMicrophone: false;
  readonly startedAtMs: number | null;
  readonly elapsedMs: number;
  readonly maxDurationMs: number;
  readonly attachedPreviewId: string | null;
  readonly attachedUrl: string | null;
  readonly maskedFieldCount: number;
  readonly stopReason?: "user" | "max_duration" | "error";
  readonly steps: readonly DesktopTeachTaskRecordedStep[];
}

export interface DesktopTeachTaskActionResult {
  readonly ok: boolean;
  readonly snapshot: DesktopTeachTaskSessionSnapshot;
  readonly error?: string;
}

export interface DesktopTeachTaskApi {
  getState(): Promise<DesktopTeachTaskSessionSnapshot>;
  startSession(options?: {
    readonly mode?: "isolated_browser" | "native_ax" | "hybrid";
    readonly previewId?: string;
    readonly initialUrl?: string;
  }): Promise<DesktopTeachTaskActionResult>;
  pauseSession(): Promise<DesktopTeachTaskActionResult>;
  resumeSession(): Promise<DesktopTeachTaskActionResult>;
  stopSession(): Promise<DesktopTeachTaskActionResult>;
  discardSession(): Promise<DesktopTeachTaskActionResult>;
  attachPreviewView(
    previewId: string | null,
  ): Promise<DesktopTeachTaskActionResult>;
  captureNativePoint(point: {
    readonly x: number;
    readonly y: number;
    readonly kind?: "click" | "checkpoint";
  }): Promise<DesktopTeachTaskActionResult>;
  recordManualStep(step: {
    readonly kind:
      | "navigate"
      | "click"
      | "input"
      | "select"
      | "submit"
      | "shortcut"
      | "checkpoint";
    readonly appName?: string;
    readonly windowTitle?: string;
    readonly url?: string;
    readonly targetLabel: string;
    readonly targetRole?: string;
    readonly targetSelectorHint?: string;
    readonly inputType?: string;
    readonly inputKind?:
      | "text"
      | "secret_masked"
      | "otp_masked"
      | "search"
      | "select"
      | "checkbox"
      | "date"
      | "file";
    readonly value?: string;
    readonly isSecure?: boolean;
  }): Promise<DesktopTeachTaskActionResult>;
  onState(
    callback: (snapshot: DesktopTeachTaskSessionSnapshot) => void,
  ): () => void;
}

export interface DesktopShellApi {
  readonly pointChat?: DesktopPointChatApi;
  readonly teachTask?: DesktopTeachTaskApi;
}

/** Local Teach-a-Task demonstration recorder bridge when running in LingerX Desktop. */
export function desktopTeachTask(): DesktopTeachTaskApi | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (window as { lingerDesktop?: DesktopShellApi })
    .lingerDesktop?.teachTask;
  return typeof candidate?.getState === "function" &&
    typeof candidate?.startSession === "function" &&
    typeof candidate?.stopSession === "function"
    ? candidate
    : undefined;
}

/** Configurable global Point & Chat bridge when running in LingerX Desktop. */
export function desktopPointChat(): DesktopPointChatApi | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (window as { lingerDesktop?: DesktopShellApi })
    .lingerDesktop?.pointChat;
  return typeof candidate?.getSettings === "function" &&
    typeof candidate?.updateSettings === "function"
    ? candidate
    : undefined;
}

export type DesktopPinnedCardSizePreset = "compact" | "medium" | "wide";

export const MAX_DESKTOP_PINNED_CARD_WINDOWS = 3;
export const MIN_DESKTOP_PINNED_CARD_OPACITY = 0.5;
export const MAX_DESKTOP_PINNED_CARD_OPACITY = 1.0;

export interface DesktopPinnedCardOpenRequest {
  readonly widgetId: string;
  readonly sourceRoomId: string;
  readonly sourceMessageId: string;
  readonly title: string;
  readonly htmlFragment: string;
  readonly sizePreset?: DesktopPinnedCardSizePreset;
  readonly opacity?: number;
  readonly alwaysOnTop?: boolean;
  readonly replaceWidgetId?: string;
}

export interface DesktopPinnedCardUpdatePatch {
  readonly title?: string;
  readonly htmlFragment?: string;
  readonly sizePreset?: DesktopPinnedCardSizePreset;
  readonly opacity?: number;
  readonly alwaysOnTop?: boolean;
}

export interface DesktopPinnedCardWindowView {
  readonly widgetId: string;
  readonly sourceRoomId: string;
  readonly sourceMessageId: string;
  readonly title: string;
  readonly sizePreset: DesktopPinnedCardSizePreset;
  readonly opacity: number;
  readonly alwaysOnTop: boolean;
}

export interface DesktopPinnedCardState {
  readonly maxWindows: number;
  readonly items: readonly DesktopPinnedCardWindowView[];
}

export type DesktopPinnedCardOpenResult =
  | {
      readonly ok: true;
      readonly card: DesktopPinnedCardWindowView;
      readonly activeCount: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | "PINNED_CARD_LIMIT_REACHED"
        | "INVALID_PINNED_CARD"
        | "PAYLOAD_TOO_LARGE"
        | "REPLACE_TARGET_NOT_FOUND"
        | "UNAVAILABLE";
      readonly message: string;
      readonly maxWindows: number;
      readonly activeIds: readonly string[];
    };

export interface DesktopPinnedCardsApi {
  list(): Promise<DesktopPinnedCardState>;
  open(
    request: DesktopPinnedCardOpenRequest,
  ): Promise<DesktopPinnedCardOpenResult>;
  update(
    widgetId: string,
    patch: DesktopPinnedCardUpdatePatch,
  ): Promise<DesktopPinnedCardWindowView | null>;
  close(widgetId: string): Promise<boolean>;
  closeAll(): Promise<number>;
  onChange(callback: (state: DesktopPinnedCardState) => void): () => void;
}

/** Isolated frameless floating-card window bridge when running in LingerX Desktop. */
export function desktopPinnedCards(): DesktopPinnedCardsApi | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { pinnedCards?: DesktopPinnedCardsApi } }
  ).lingerDesktop?.pinnedCards;
  return typeof candidate?.list === "function" &&
    typeof candidate?.open === "function" &&
    typeof candidate?.update === "function" &&
    typeof candidate?.close === "function" &&
    typeof candidate?.closeAll === "function" &&
    typeof candidate?.onChange === "function"
    ? candidate
    : undefined;
}

export type DesktopInterfaceMode = "simple" | "expert";

export interface DesktopInterfaceModeApi {
  report(mode: DesktopInterfaceMode | null): Promise<void>;
  onSet(callback: (mode: DesktopInterfaceMode) => void): () => void;
  peekPending?(): Promise<DesktopInterfaceMode | null>;
  ackPending?(mode: DesktopInterfaceMode): Promise<void>;
  consumePending?(): Promise<DesktopInterfaceMode | null>;
}

export type DesktopOnboardingLxMilestoneId =
  | "first_chat"
  | "quick_panel"
  | "folder_grant"
  | "routine_or_helper"
  | "phone_paired"
  | "expert_preview";

export type DesktopOnboardingLxMilestones = Partial<
  Record<DesktopOnboardingLxMilestoneId, string>
>;

export interface DesktopOnboardingLxGrantedFolder {
  readonly grantId: string;
  readonly label: string;
  readonly path: string;
  readonly access: "read_only" | "read_write";
}

export interface DesktopOnboardingLxHarnessProbe {
  readonly id: string;
  readonly label: string;
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly version?: string;
}

export interface DesktopOnboardingLxLocalEngineProbe {
  readonly id: string;
  readonly label: string;
  readonly status: "ready" | "installed" | "unavailable" | "timeout";
  readonly baseUrl?: string;
  readonly modelCount: number;
  readonly models: readonly string[];
  readonly recommendedModel?: string;
  readonly localOnly: boolean;
}

export interface DesktopOnboardingLxInstallAudit {
  readonly schema: "linger.web-installer-audit/v1";
  readonly verified: boolean;
  readonly ed25519Verified: boolean;
  readonly sha256AllVerified: boolean;
  readonly installerVersion?: string;
  readonly completedAt?: string;
  readonly installMode?: string;
  readonly componentCount: number;
  readonly verifiedComponentCount: number;
  readonly totalBytesReceived: number;
  readonly domains: readonly string[];
  readonly publicKeyFingerprint?: string;
}

export interface DesktopOnboardingLxRadarSnapshot {
  readonly scannedAt: string;
  readonly durationMs: number;
  readonly outboundBytes: 0;
  readonly scanning: boolean;
  readonly hardware: {
    readonly platform: DesktopPlatform;
    readonly arch: string;
    readonly totalMemoryBytes: number;
    readonly freeDiskBytes?: number;
    readonly gpuName?: string;
    readonly unifiedMemory: boolean;
    readonly tier: "high" | "medium" | "light" | "cpu_only";
    readonly recommendedModelName?: string;
    readonly recommendedModelBytes?: number;
    readonly diskSufficient: boolean;
  };
  readonly harnesses: readonly DesktopOnboardingLxHarnessProbe[];
  readonly engines: readonly DesktopOnboardingLxLocalEngineProbe[];
  readonly installAudit: DesktopOnboardingLxInstallAudit | null;
  readonly summary: {
    readonly hasReadyLocalEngine: boolean;
    readonly hasReadyHarness: boolean;
    readonly hasMagpie: boolean;
    readonly readyCount: number;
  };
}

export interface DesktopOnboardingLxBackgroundResume {
  readonly modelId: string;
  readonly modelName?: string;
  readonly state:
    | "pending"
    | "downloading"
    | "verifying"
    | "done"
    | "failed"
    | "cancelled";
  readonly completed: number;
  readonly total?: number;
  readonly bytesPerSecond?: number;
  readonly updatedAt: string;
  readonly message?: string;
}

export interface DesktopOnboardingLxState {
  readonly platform: DesktopPlatform;
  readonly version: string;
  readonly enrolled: boolean;
  readonly openAtLogin: boolean;
  readonly hudIslandEnabled: boolean;
  readonly shortcuts: {
    readonly quickPanel: {
      readonly enabled: boolean;
      readonly accelerator: string;
      readonly defaultAccelerator: string;
      readonly alternateAccelerator: string;
      readonly registered: boolean;
      readonly conflict: boolean;
    };
    readonly quickNoteAccelerator: string;
    readonly platform: DesktopPlatform;
  };
  readonly radar: DesktopOnboardingLxRadarSnapshot;
  readonly backgroundResume: DesktopOnboardingLxBackgroundResume | null;
  readonly grantedFolders: readonly DesktopOnboardingLxGrantedFolder[];
  readonly completedAt?: string;
  readonly skippedAt?: string;
  readonly checklistDismissed: boolean;
  readonly interfaceMode?: "simple" | "expert";
  readonly milestones: DesktopOnboardingLxMilestones;
  readonly quickPhonePairing?: DesktopOnboardingLxQuickPhonePairingState;
}

export interface DesktopOnboardingLxOpenRequest {
  readonly mode?: "first_run" | "revisit";
  readonly step?: 1 | 2;
  readonly surface?: "guide" | "pair_phone";
}

export type DesktopOnboardingLxQuickPhonePairingStatus =
  | "idle"
  | "starting"
  | "ready"
  | "paired"
  | "unavailable"
  | "error";

export interface DesktopOnboardingLxQuickPhonePairingState {
  readonly status: DesktopOnboardingLxQuickPhonePairingStatus;
  readonly active: boolean;
  readonly temporaryActivation: boolean;
  readonly originallyEnabled: boolean;
  readonly gatewayRunning: boolean;
  readonly mdnsActive: boolean;
  readonly hostName: string;
  readonly reachableUrls: readonly string[];
  readonly shortFingerprint: string;
  readonly tls: boolean;
  readonly lanAvailable: boolean;
  readonly relaySupported: boolean;
  readonly pairedDeviceCount: number;
  readonly autoCloseAt?: number;
  readonly pairing?: {
    readonly pairId: string;
    readonly pin: string;
    readonly pairingUri: string;
    readonly qrSvg: string;
    readonly expiresAt: number;
  };
  readonly lastPairedDevice?: {
    readonly deviceId?: string;
    readonly deviceName?: string;
    readonly at: number;
  };
  readonly error?: string;
}

export interface DesktopOnboardingLxStatePatch {
  readonly completedAt?: string | null;
  readonly skippedAt?: string | null;
  readonly checklistDismissed?: boolean;
  readonly interfaceMode?: "simple" | "expert" | null;
  readonly milestones?: Partial<
    Record<DesktopOnboardingLxMilestoneId, string | null>
  >;
}

export interface DesktopOnboardingLxApi {
  getState(): Promise<DesktopOnboardingLxState>;
  onState(callback: (state: DesktopOnboardingLxState) => void): () => void;
  onOpen(
    callback: (request: DesktopOnboardingLxOpenRequest) => void,
  ): () => void;
  open?(options?: DesktopOnboardingLxOpenRequest): Promise<void>;
  refreshRadar(): Promise<DesktopOnboardingLxState>;
  setQuickPanelShortcut(
    accelerator: string | null,
  ): Promise<DesktopOnboardingLxState>;
  tryQuickPanel(): Promise<DesktopOnboardingLxState>;
  setOpenAtLogin(on: boolean): Promise<DesktopOnboardingLxState>;
  setHudIsland(on: boolean): Promise<DesktopOnboardingLxState>;
  pickReadOnlyFolder(): Promise<{
    readonly granted: DesktopOnboardingLxGrantedFolder | null;
    readonly state: DesktopOnboardingLxState;
  }>;
  updateState(
    patch: DesktopOnboardingLxStatePatch,
  ): Promise<DesktopOnboardingLxState>;
  cancelBackgroundDownload(): Promise<DesktopOnboardingLxState>;
  startQuickPhonePairing?(): Promise<DesktopOnboardingLxQuickPhonePairingState>;
  stopQuickPhonePairing?(): Promise<DesktopOnboardingLxQuickPhonePairingState>;
  getQuickPhonePairingState?(): Promise<DesktopOnboardingLxQuickPhonePairingState>;
}

/** Headless Desktop onboarding native capabilities bridge (absent in browsers). */
export function desktopOnboardingLx(): DesktopOnboardingLxApi | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { onboardingLx?: DesktopOnboardingLxApi } }
  ).lingerDesktop?.onboardingLx;
  return typeof candidate?.getState === "function" &&
    typeof candidate?.onState === "function" &&
    typeof candidate?.onOpen === "function"
    ? candidate
    : undefined;
}

/** Active account interface mode sync bridge when running in LingerX Desktop. */
export function desktopInterfaceMode(): DesktopInterfaceModeApi | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { interfaceMode?: DesktopInterfaceModeApi } }
  ).lingerDesktop?.interfaceMode;
  return typeof candidate?.report === "function" &&
    typeof candidate?.onSet === "function"
    ? candidate
    : undefined;
}

/** Subscribes to main-process navigation requests (e.g. macOS menu Settings…). */
export function subscribeDesktopWindowNavigate(
  callback: (path: string) => void,
): () => void {
  if (!attachDesktopNavigateBridge(false)) return () => undefined;
  desktopNavigateListeners.add(callback);
  if (pendingDesktopNavigatePath !== undefined) {
    const pending = pendingDesktopNavigatePath;
    pendingDesktopNavigatePath = undefined;
    callback(pending);
  }
  return () => {
    desktopNavigateListeners.delete(callback);
    if (desktopNavigateListeners.size === 0 && !desktopNavigateBridgePinned) {
      desktopNavigateBridgeUnsubscribe?.();
      desktopNavigateBridgeUnsubscribe = undefined;
      desktopNavigateBridgeSource = undefined;
      pendingDesktopNavigatePath = undefined;
    }
  };
}

/** Subscribes to Desktop Quick Note save notifications so Pocket Notes refresh immediately. */
export function subscribeDesktopPocketNoteUpdated(
  callback: (event: DesktopPocketNoteUpdateEvent) => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const subscribe = (
    window as {
      lingerDesktop?: {
        pocketNotes?: {
          onUpdated?: (
            cb: (event: DesktopPocketNoteUpdateEvent) => void,
          ) => () => void;
        };
      };
    }
  ).lingerDesktop?.pocketNotes?.onUpdated;
  return typeof subscribe === "function"
    ? subscribe(callback)
    : () => undefined;
}

const desktopListCollapsedListeners = new Map<
  string,
  Set<(collapsed: boolean) => void>
>();

/** Whether the Chats list beside the rail is collapsed (shared across Web & Desktop). */
export function useDesktopListCollapsed(tenantId: string) {
  const storageKey = `linger:desktop-list-collapsed:chats:${tenantId}`;
  const [state, setState] = useState(() => ({
    storageKey,
    collapsed: readCollapsed(storageKey),
  }));
  const collapsed =
    state.storageKey === storageKey
      ? state.collapsed
      : readCollapsed(storageKey);

  useEffect(() => {
    const listeners =
      desktopListCollapsedListeners.get(storageKey) ?? new Set();
    desktopListCollapsedListeners.set(storageKey, listeners);
    const listener = (next: boolean) =>
      setState({ storageKey, collapsed: next });
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0)
        desktopListCollapsedListeners.delete(storageKey);
    };
  }, [storageKey]);

  const setCollapsed = useCallback(
    (next: boolean) => {
      setState({ storageKey, collapsed: next });
      try {
        if (next) localStorage.setItem(storageKey, "1");
        else localStorage.removeItem(storageKey);
      } catch {
        // Collapsing still works for this session without saved preferences.
      }
      desktopListCollapsedListeners.get(storageKey)?.forEach((listener) => {
        listener(next);
      });
    },
    [storageKey],
  );

  return [collapsed, setCollapsed] as const;
}

function readCollapsed(storageKey: string) {
  try {
    return localStorage.getItem(storageKey) === "1";
  } catch {
    return false;
  }
}

export interface DesktopUnifiedGatewayEndpoints {
  readonly base: string;
  readonly openaiChat: string;
  readonly openaiResponses: string;
  readonly anthropicMessages: string;
  readonly openaiEmbeddings?: string;
  readonly audioTranscriptions?: string;
  readonly audioSpeech?: string;
  readonly imagesGenerations?: string;
  readonly models: string;
}

export interface DesktopUnifiedGatewayStatus {
  readonly daemonReachable: boolean;
  readonly running: boolean;
  readonly enabled: boolean;
  readonly port: number;
  readonly boundPort?: number;
  readonly bindAddress?: string;
  readonly baseUrl: string;
  readonly endpoints: DesktopUnifiedGatewayEndpoints;
  readonly lanEnabled: boolean;
  readonly lanEffective: boolean;
  readonly lanAddresses: readonly string[];
  readonly lanBaseUrls: readonly string[];
  readonly airgapEnabled: boolean;
  readonly airgapLanSuspended: boolean;
  readonly allowUnauthenticatedLocalhost: boolean;
  readonly authRequiredEffective: boolean;
  readonly autoLoadIdle: boolean;
  readonly idleUnloadTtlSec: number;
  readonly activeRequests: number;
  readonly hasApiKey: boolean;
  readonly maskedApiKey: string;
  readonly keyRotatedAt?: string;
  readonly keyVersion?: number;
  readonly modelCount: number;
  readonly exposedModelCount: number;
  readonly loadedModelCount: number;
  readonly lastErrorCode?: string;
  readonly lastError?: string;
  readonly modelExposure: Readonly<Record<string, boolean>>;
  readonly updatedAt?: string;
}

export interface DesktopUnifiedGatewaySecret {
  readonly apiKey: string;
  readonly maskedKey: string;
  readonly rotatedAt?: string;
  readonly keyVersion?: number;
}

export interface DesktopUnifiedGatewayModelEntry {
  readonly id: string;
  readonly name: string;
  readonly piModel: string;
  readonly state: string;
  readonly engine?: string;
  readonly kind?: "llm" | "embedding" | "asr" | "tts" | "image_generation";
  readonly capabilities?: readonly string[];
  readonly sizeBytes?: number;
  readonly vramBytes?: number;
  readonly voices?: readonly string[];
  readonly defaultVoice?: string;
  readonly contextTokens?: number;
  readonly vision: boolean;
  readonly reasoning: boolean;
  readonly efforts?: readonly string[];
  readonly maxConcurrency: number;
  readonly exposed: boolean;
  readonly activeRequests: number;
}

export interface DesktopUnifiedGatewayRequestMetric {
  readonly atMs: number;
  readonly protocol: string;
  readonly modelId: string;
  readonly boundary: string;
  readonly status: number;
  readonly durationMs: number;
  readonly ttftMs: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly state: string;
}

export interface DesktopUnifiedGatewayMetrics {
  readonly totalRequests: number;
  readonly activeRequests: number;
  readonly errorRequests: number;
  readonly blockedRequests: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly recent: readonly DesktopUnifiedGatewayRequestMetric[];
}

export interface DesktopUnifiedGatewayConfigPatch {
  readonly port?: number;
  readonly lanEnabled?: boolean;
  readonly allowUnauthenticatedLocalhost?: boolean;
  readonly autoLoadIdle?: boolean;
  readonly idleUnloadTtlSec?: number;
  readonly modelExposure?: Readonly<Record<string, boolean>>;
}

export type DesktopUnifiedGatewayResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly data?: T;
    };

export interface DesktopUnifiedGatewayApi {
  getStatus(): Promise<DesktopUnifiedGatewayStatus>;
  getSecret(): Promise<
    DesktopUnifiedGatewayResult<DesktopUnifiedGatewaySecret>
  >;
  start(): Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>>;
  stop(): Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>>;
  updateConfig(
    patch: DesktopUnifiedGatewayConfigPatch,
  ): Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>>;
  rotateKey(): Promise<
    DesktopUnifiedGatewayResult<DesktopUnifiedGatewaySecret>
  >;
  listModels(): Promise<readonly DesktopUnifiedGatewayModelEntry[]>;
  loadModel?(modelId: string): Promise<
    DesktopUnifiedGatewayResult<{
      readonly models: readonly DesktopUnifiedGatewayModelEntry[];
      readonly status: DesktopUnifiedGatewayStatus;
    }>
  >;
  unloadModel?(modelId: string): Promise<
    DesktopUnifiedGatewayResult<{
      readonly models: readonly DesktopUnifiedGatewayModelEntry[];
      readonly status: DesktopUnifiedGatewayStatus;
    }>
  >;
  getMetrics(): Promise<DesktopUnifiedGatewayMetrics>;
}

export type DesktopAppMode = "full" | "gateway";

export type GatewayModePhase =
  | "full"
  | "entering_gateway"
  | "gateway"
  | "exiting_gateway";

export interface GatewayModeBusyDetails {
  readonly busy: boolean;
  readonly activeOperations: number;
  readonly activeModelInvokes: number;
  readonly voiceActive: boolean;
  readonly updateTransitioning: boolean;
}

/**
 * Counts active blocking items (tasks, model invokes, voice window, update)
 * shown in the Gateway Mode confirmation prompt. Always returns at least 1.
 */
export function countGatewayModeBusyItems(
  details?: GatewayModeBusyDetails,
): number {
  if (!details) return 1;
  return Math.max(
    1,
    details.activeOperations +
      details.activeModelInvokes +
      (details.voiceActive ? 1 : 0) +
      (details.updateTransitioning ? 1 : 0),
  );
}

export interface DesktopGatewayModeState {
  readonly appMode: DesktopAppMode;
  readonly phase: GatewayModePhase;
  readonly step?: string;
  readonly stoppedServicesCount: number;
  readonly stoppedServices: readonly string[];
  readonly estimatedSavedBytes: number;
  readonly memoryBaselineBytes?: number;
  readonly lastError?: string;
  readonly gatewayAutoStartError?: string;
  readonly updatedAt: string;
}

export type DesktopGatewayModeResult =
  | { readonly ok: true; readonly state: DesktopGatewayModeState }
  | {
      readonly ok: false;
      readonly code:
        | "BUSY_TASKS"
        | "TRANSITION_FAILED"
        | "INVALID_REQUEST"
        | "UNAVAILABLE";
      readonly message: string;
      readonly state: DesktopGatewayModeState;
      readonly busyDetails?: GatewayModeBusyDetails;
    };

export interface DesktopGatewayModeApi {
  getState(): Promise<DesktopGatewayModeState>;
  checkBusy(): Promise<GatewayModeBusyDetails>;
  enter(options?: {
    readonly force?: boolean;
  }): Promise<DesktopGatewayModeResult>;
  exit(options?: {
    readonly preferredInterfaceMode?: "simple" | "expert";
  }): Promise<DesktopGatewayModeResult>;
  onState(callback: (state: DesktopGatewayModeState) => void): () => void;
}

/**
 * Machine-level Gateway Mode bridge exposed by LingerX Desktop.
 * Absent in browser sessions or older desktop shells.
 */
export function desktopGatewayMode(): DesktopGatewayModeApi | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as {
      lingerDesktop?: { gatewayMode?: DesktopGatewayModeApi };
    }
  ).lingerDesktop?.gatewayMode;
  return typeof candidate?.getState === "function" &&
    typeof candidate?.checkBusy === "function" &&
    typeof candidate?.enter === "function" &&
    typeof candidate?.exit === "function"
    ? candidate
    : undefined;
}

/**
 * Local Computer Daemon Unified Gateway bridge exposed by LingerX Desktop.
 * Absent in browser sessions or older desktop shells.
 */
export function desktopUnifiedGateway(): DesktopUnifiedGatewayApi | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as {
      lingerDesktop?: { unifiedGateway?: DesktopUnifiedGatewayApi };
    }
  ).lingerDesktop?.unifiedGateway;
  return typeof candidate?.getStatus === "function" &&
    typeof candidate?.start === "function" &&
    typeof candidate?.stop === "function" &&
    typeof candidate?.updateConfig === "function"
    ? candidate
    : undefined;
}

export type DesktopPowerAwakeMode =
  | "prevent-app-suspension"
  | "prevent-display-sleep"
  | "off";

export type DesktopPowerAwakeEffectiveState =
  | "idle"
  | "off"
  | "blocking"
  | "paused_manual"
  | "paused_low_battery";

export interface DesktopPowerAwakeBatterySnapshot {
  readonly supported: boolean;
  readonly onBattery: boolean;
  readonly percent: number | null;
  readonly isLow: boolean;
}

export interface DesktopPowerAwakeStateSnapshot {
  readonly mode: DesktopPowerAwakeMode;
  readonly pauseOnLowBattery: boolean;
  readonly lowBatteryThresholdPercent: number;
  readonly effectiveState: DesktopPowerAwakeEffectiveState;
  readonly blocking: boolean;
  readonly blockingMode: Exclude<DesktopPowerAwakeMode, "off"> | null;
  readonly activeRunCount: number;
  readonly temporarilyPaused: boolean;
  readonly battery: DesktopPowerAwakeBatterySnapshot;
  readonly debouncingRelease: boolean;
  readonly keepOnlineActive?: boolean;
}

export interface DesktopPowerAwakePreferencesPatch {
  readonly mode?: DesktopPowerAwakeMode;
  readonly pauseOnLowBattery?: boolean;
}

export interface DesktopPowerAwakeBridge {
  getState(): Promise<DesktopPowerAwakeStateSnapshot>;
  update(
    patch: DesktopPowerAwakePreferencesPatch,
  ): Promise<DesktopPowerAwakeStateSnapshot>;
  setTemporaryPause(paused: boolean): Promise<DesktopPowerAwakeStateSnapshot>;
  syncActiveRuns?(
    runIds: readonly string[],
  ): Promise<DesktopPowerAwakeStateSnapshot>;
  onState?(
    callback: (state: DesktopPowerAwakeStateSnapshot) => void,
  ): () => void;
}

/**
 * Smart Power Awake Guard bridge exposed by LingerX Desktop.
 * Absent in pure Web browser sessions and older desktop shells.
 */
export interface DesktopComputerStatusBridge {
  getStatus(): Promise<{ readonly computerId?: string } | undefined>;
  onStatus?(
    callback: (status: { readonly computerId?: string } | undefined) => void,
  ): () => void;
}

export function desktopComputer(): DesktopComputerStatusBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as Window & {
      lingerDesktop?: { computer?: DesktopComputerStatusBridge };
    }
  ).lingerDesktop?.computer;
  if (!candidate || typeof candidate.getStatus !== "function") {
    return undefined;
  }
  return candidate;
}

export function desktopPowerAwake(): DesktopPowerAwakeBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as {
      lingerDesktop?: { powerAwake?: DesktopPowerAwakeBridge };
    }
  ).lingerDesktop?.powerAwake;
  return typeof candidate?.getState === "function" &&
    typeof candidate?.update === "function" &&
    typeof candidate?.setTemporaryPause === "function"
    ? candidate
    : undefined;
}

export interface DesktopDockVisibilityStateSnapshot {
  readonly supported: boolean;
  readonly hideDockOnClose: boolean;
  readonly dockHidden: boolean;
}

export interface DesktopDockVisibilityPreferencesPatch {
  readonly hideDockOnClose: boolean;
}

export interface DesktopDockVisibilityBridge {
  getState(): Promise<DesktopDockVisibilityStateSnapshot>;
  update(
    patch: DesktopDockVisibilityPreferencesPatch,
  ): Promise<DesktopDockVisibilityStateSnapshot>;
  onState?(
    callback: (state: DesktopDockVisibilityStateSnapshot) => void,
  ): () => void;
}

/**
 * macOS-only Dock visibility bridge exposed by LingerX Desktop.
 * Returns `undefined` on Windows, Linux, pure Web browsers, and older shells.
 */
export function desktopDockVisibility():
  | DesktopDockVisibilityBridge
  | undefined {
  if (typeof window === "undefined") return undefined;
  const desktop = (
    window as {
      lingerDesktop?: {
        platform?: string;
        dockVisibility?: DesktopDockVisibilityBridge;
      };
    }
  ).lingerDesktop;
  if (desktop?.platform !== "darwin") return undefined;
  const candidate = desktop.dockVisibility;
  return typeof candidate?.getState === "function" &&
    typeof candidate?.update === "function"
    ? candidate
    : undefined;
}

export type DesktopHapticsMode = "edc" | "subtle" | "off";

export interface DesktopHapticsStateSnapshot {
  readonly supported: boolean;
  readonly mode: DesktopHapticsMode;
}

export interface DesktopHapticsBridge {
  getState(): Promise<DesktopHapticsStateSnapshot>;
  setMode(mode: DesktopHapticsMode): Promise<DesktopHapticsStateSnapshot>;
  tick(sequence: string): Promise<void> | void;
  onState?(callback: (state: DesktopHapticsStateSnapshot) => void): () => void;
}

/**
 * macOS-only trackpad haptics bridge exposed by LingerX Desktop.
 * Returns `undefined` on Windows, Linux, pure Web browsers, and older shells.
 */
export function desktopHaptics(): DesktopHapticsBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const desktop = (
    window as {
      lingerDesktop?: {
        platform?: string;
        haptics?: DesktopHapticsBridge;
      };
    }
  ).lingerDesktop;
  if (desktop?.platform !== "darwin") return undefined;
  const candidate = desktop.haptics;
  return typeof candidate?.getState === "function" &&
    typeof candidate?.setMode === "function" &&
    typeof candidate?.tick === "function"
    ? candidate
    : undefined;
}

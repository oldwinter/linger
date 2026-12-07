import { randomUUID } from "node:crypto";
import { constants as fsConstants, lstatSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  BrowserWindow,
  ipcMain,
  nativeTheme,
  screen,
  session,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type Session,
} from "electron";
import { z } from "zod";

import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { localizePage, resolvePageMessages } from "../i18n/page.js";
import {
  framelessVoiceIslandInset,
  supportsFramelessVoiceIsland,
} from "../shared/api.js";
import {
  HUD_ISLAND_IPC,
  needsYouSignature,
  type HudAnchorPreset,
  type HudDecisionFeedback,
  type HudDecisionResult,
  type HudDropHandoffResult,
  type HudIslandVisualState,
  type HudLivePulse,
  type HudNeedsYouItem,
  type HudOpenTarget,
  type HudSnapshot,
  type HudThemeMode,
} from "../shared/hud-island.js";
import hudIslandHtml from "../shell/hud-island.html";
import { hudIslandMessages } from "../shell/hud-island.messages.js";
import messagesHtml from "../shell/messages.html";
import { headlessDisplay } from "./headless.js";
import type { LanguageModule } from "./language.js";
import type { Module, ModuleContext } from "./modules.js";
import type { PocketHandoffModule } from "./pocket-handoff.js";
import { currentShellColors, onShellThemeChange } from "./shell-theme.js";
import type { StatusModule } from "./status.js";
import { ACTION_CENTER_NAVIGATE_PATH } from "./tray-menu.js";
import {
  voiceWindowLevel,
  voiceWindowPosition,
  type VoiceWindowArea,
  type VoiceWindowPlatform,
  type VoiceWindowSize,
} from "./voice-window.js";
import type { WindowManagerModule } from "./window-manager.js";

type Schemas = components["schemas"];
type DecisionRequest = Schemas["DecisionRequest"];
type MessageAttachmentUpload = Schemas["MessageAttachmentUpload"];
type MessageCreateRequest = Schemas["MessageCreateRequest"];

export const HUD_ISLAND_URL = "app://hud-island/";
const PARTITION = "linger-hud-island";

export const HUD_PILL_WIDTH = 360;
export const HUD_PILL_HEIGHT = 48;
export const HUD_CONFIRM_HEIGHT = 136;
export const HUD_EXPANDED_WIDTH = 360;
export const HUD_EXPANDED_HEIGHT = 220;
export const HUD_EXPANDED_MAX_HEIGHT = 296;
const HUD_TOP_MARGIN = 8;

export const LIVE_PULSE_COMPLETION_HOLD_MS = 4_000;
export const DECISION_CONFIRM_HOLD_MS = 1_200;
export const HANDOFF_GHOST_HIDE_MS = 180;
export const MAX_DROP_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_DROP_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_DROP_FILES = 5;
const DROP_READ_CHUNK_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

const BLOCKED_DROP_BASENAMES = new Set<string>([
  ".",
  "..",
  "credential.json",
  "credentials.json",
  ".env",
  ".envrc",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "shadow",
  "master.passwd",
]);

const BLOCKED_DROP_EXTENSIONS = new Set<string>([
  ".pem",
  ".key",
  ".p8",
  ".p12",
  ".pfx",
  ".kdbx",
  ".keychain",
  ".keychain-db",
]);

function isSensitiveDropFilename(filename: string): boolean {
  const lower = filename.toLowerCase();
  if (!lower || BLOCKED_DROP_BASENAMES.has(lower)) return true;
  if (lower.startsWith(".env.")) return true;
  const ext = path.extname(lower);
  if (ext && BLOCKED_DROP_EXTENSIONS.has(ext)) return true;
  return false;
}

type ReadValidatedDropResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | {
      readonly ok: false;
      readonly reason: "unsafe_path" | "too_large" | "unreadable";
    };

export async function readValidatedDropFile(
  resolvedPath: string,
  maxBytes: number,
): Promise<ReadValidatedDropResult> {
  const flags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(resolvedPath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      return { ok: false, reason: "unsafe_path" };
    }
    return { ok: false, reason: "unreadable" };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return { ok: false, reason: "unsafe_path" };
    }
    if (stat.size > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
    const chunkSize = Math.min(
      DROP_READ_CHUNK_BYTES,
      Math.max(1, maxBytes + 1),
    );
    const buf = Buffer.allocUnsafe(chunkSize);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        return { ok: false, reason: "too_large" };
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return { ok: true, bytes: Buffer.concat(chunks, total) };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const setExpandedInput = z.object({
  expanded: z.boolean(),
  height: z
    .number()
    .int()
    .min(HUD_PILL_HEIGHT)
    .max(HUD_EXPANDED_MAX_HEIGHT)
    .optional(),
  collapsedNeedsYouSignature: z.string().max(4096).nullable().optional(),
});

const decideInput = z.object({
  decisionId: z.string().min(1).max(128),
  expectedVersion: z.number().int().positive(),
  decision: z.enum(["approve", "deny"]),
  confirmedHighRisk: z.boolean().optional(),
});

const handoffFilesInput = z.object({
  targetRoomId: z.string().max(128).default(""),
  filePaths: z.array(z.string().min(1).max(4096)).min(1).max(MAX_DROP_FILES),
  prompt: z.string().max(4000).optional(),
});

const openTargetInput = z
  .object({
    roomId: z.string().min(1).max(128).optional(),
    decisionId: z.string().min(1).max(128).optional(),
  })
  .optional();

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".py": "text/x-python",
  ".go": "text/plain",
  ".rs": "text/plain",
  ".html": "text/html",
  ".css": "text/css",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
};

export function inferDropMediaType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return MEDIA_TYPES[ext] ?? "application/octet-stream";
}

export function hudIslandInset(platform: VoiceWindowPlatform): number {
  return framelessVoiceIslandInset(platform);
}

/**
 * Default anchor for the Dynamic Island HUD. On macOS (and top-center preset),
 * subtracts the transparent shadow inset from the top margin (mirroring
 * `voiceWindowPosition`) so the visible capsule sits right below the menu bar
 * and notch instead of floating too low.
 */
export function hudDefaultPosition(
  windowSize: VoiceWindowSize,
  workArea: VoiceWindowArea,
  anchor: HudAnchorPreset = "top-center",
  inset = 0,
): { readonly x: number; readonly y: number } {
  if (anchor === "bottom-right") {
    return voiceWindowPosition(windowSize, workArea, inset);
  }
  const topMargin = Math.max(0, HUD_TOP_MARGIN - Math.max(0, inset));
  const maxX = workArea.x + Math.max(0, workArea.width - windowSize.width);
  const maxY = workArea.y + Math.max(0, workArea.height - windowSize.height);
  return {
    x: Math.min(
      maxX,
      Math.max(
        workArea.x,
        workArea.x + Math.round((workArea.width - windowSize.width) / 2),
      ),
    ),
    y: Math.min(maxY, Math.max(workArea.y, workArea.y + topMargin)),
  };
}

/**
 * Clamps HUD window bounds cleanly inside the active display's workArea so
 * expanding near an edge or disconnecting a monitor never clips the capsule.
 */
export function hudClampBounds(
  current: { readonly x: number; readonly y: number },
  targetSize: VoiceWindowSize,
  workArea: VoiceWindowArea,
): VoiceWindowArea {
  const width = Math.min(
    workArea.width,
    Math.max(1, Math.round(targetSize.width)),
  );
  const height = Math.min(
    workArea.height,
    Math.max(1, Math.round(targetSize.height)),
  );
  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const maxY = workArea.y + Math.max(0, workArea.height - height);
  return {
    x: Math.min(maxX, Math.max(workArea.x, Math.round(current.x))),
    y: Math.min(maxY, Math.max(workArea.y, Math.round(current.y))),
    width,
    height,
  };
}

export function hudWindowOptions(
  platform: VoiceWindowPlatform,
  workArea?: VoiceWindowArea,
) {
  const framelessTransparent = supportsFramelessVoiceIsland(platform);
  const inset = hudIslandInset(platform);
  const pad = inset * 2;
  const rawWidth = HUD_PILL_WIDTH + pad;
  const rawHeight = HUD_PILL_HEIGHT + pad;
  const width = workArea ? Math.min(workArea.width, rawWidth) : rawWidth;
  const height = workArea ? Math.min(workArea.height, rawHeight) : rawHeight;
  return {
    width,
    height,
    useContentSize: true,
    frame: false,
    transparent: framelessTransparent,
    backgroundColor: framelessTransparent
      ? "#00000000"
      : currentShellColors().content,
    hasShadow: false,
    roundedCorners: false,
    ...(framelessTransparent && platform === "win32"
      ? { thickFrame: false }
      : {}),
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    show: false,
  } as const;
}

export type DropFileValidationResult =
  | {
      readonly ok: true;
      readonly resolvedPath: string;
      readonly filename: string;
      readonly size: number;
      readonly mediaType: string;
    }
  | {
      readonly ok: false;
      readonly reason: "unsafe_path" | "too_large" | "unreadable";
    };

function normalizePathForCompare(
  filePath: string,
  platform: NodeJS.Platform,
): string {
  const normalized = path.resolve(filePath);
  return platform === "darwin" || platform === "win32"
    ? normalized.toLowerCase()
    : normalized;
}

function isInsideOrEqual(
  candidate: string,
  blockedRoot: string,
  platform: NodeJS.Platform,
): boolean {
  const normCandidate = normalizePathForCompare(candidate, platform);
  const normRoot = normalizePathForCompare(blockedRoot, platform);
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep)
    ? normRoot
    : `${normRoot}${path.sep}`;
  return normCandidate.startsWith(prefix);
}

/**
 * Validates a dropped local file before reading or uploading: rejects symlinks,
 * directories, files larger than 20 MB, and sensitive credential/app locations.
 */
export function validateDropFilePath(
  filePath: string,
  options: {
    readonly homeDir?: string;
    readonly userDataDir?: string;
    readonly maxBytes?: number;
    readonly platform?: NodeJS.Platform;
  } = {},
): DropFileValidationResult {
  const platform = options.platform ?? process.platform;
  const maxBytes = options.maxBytes ?? MAX_DROP_FILE_BYTES;
  const homeDir = options.homeDir ?? os.homedir();

  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.includes("\0") ||
    !path.isAbsolute(filePath)
  ) {
    return { ok: false, reason: "unsafe_path" };
  }

  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(filePath);
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { ok: false, reason: "unsafe_path" };
  }
  if (lstat.size > maxBytes) {
    return { ok: false, reason: "too_large" };
  }

  let resolvedPath: string;
  try {
    resolvedPath = realpathSync(filePath);
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  const blockedRoots: string[] = [
    path.join(homeDir, ".lingerx"),
    path.join(homeDir, ".orca"),
    path.join(homeDir, "Library", "Application Support", "LingerX"),
    path.join(homeDir, "Library", "Keychains"),
    path.join(homeDir, ".ssh"),
    path.join(homeDir, ".aws"),
    path.join(homeDir, ".gnupg"),
    path.join(homeDir, ".kube"),
    path.join(homeDir, ".docker"),
    path.join(homeDir, ".config", "gcloud"),
    path.join(homeDir, ".netrc"),
    path.join(homeDir, ".npmrc"),
    path.join(homeDir, ".pypirc"),
    path.join(homeDir, ".git-credentials"),
    "/Applications/LingerX.app",
    "/etc/shadow",
    "/etc/master.passwd",
  ];
  if (options.userDataDir) {
    blockedRoots.push(options.userDataDir);
  }

  for (const root of blockedRoots) {
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      realRoot = root;
    }
    if (
      isInsideOrEqual(filePath, root, platform) ||
      isInsideOrEqual(resolvedPath, root, platform) ||
      isInsideOrEqual(resolvedPath, realRoot, platform)
    ) {
      return { ok: false, reason: "unsafe_path" };
    }
  }

  const filename = path.basename(resolvedPath);
  if (isSensitiveDropFilename(filename)) {
    return { ok: false, reason: "unsafe_path" };
  }

  return {
    ok: true,
    resolvedPath,
    filename,
    size: lstat.size,
    mediaType: inferDropMediaType(filename),
  };
}

export interface HudIslandOptions {
  readonly preload: string;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly userDataDir?: string;
  readonly homeDir?: string;
  readonly platform?: VoiceWindowPlatform;
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
  readonly openInMainWindow?: (target?: HudOpenTarget) => void;
  readonly maxDropFileBytes?: number;
  readonly maxDropTotalBytes?: number;
}

/**
 * Always-available frameless transparent Dynamic Island HUD window living in
 * its own isolated `app://hud-island/` session. Passive transitions never steal
 * keyboard focus (`showInactive()` only).
 */
export class HudIslandModule implements Module {
  readonly name = "HudIsland";
  readonly dependsOn = ["Config", "Language", "Status", "PocketHandoff"];
  readonly startAfter = ["WindowManager"];

  readonly #options: HudIslandOptions;
  readonly #platform: VoiceWindowPlatform;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;

  #ctx: ModuleContext | undefined;
  #window: BrowserWindow | undefined;
  #stopping = false;
  #programmaticMove = false;
  #dropActive = false;
  #expanded = false;
  #expandedHeight = HUD_EXPANDED_HEIGHT;
  #collapsedNeedsYouSignature: string | undefined;
  #collapsedNeedsYouIds = new Set<string>();
  #decisionFeedback: HudDecisionFeedback | undefined;
  #decisionFeedbackHoldUntil = 0;
  #decisionFeedbackTimer: NodeJS.Timeout | undefined;
  #lastActiveCount = 0;
  #lastPulseLabel = "Another Me";
  #lastPulseAvatarKey: string | undefined;
  #lastPulseCompleted = 0;
  #lastPulseTotal = 0;
  #completionHoldUntil = 0;
  #completionTimer: NodeJS.Timeout | undefined;
  #ghostHideTimer: NodeJS.Timeout | undefined;
  #pendingFocus = false;
  #ready = false;
  #windowShown = false;
  #lastPushedSnapshotSignature: string | undefined;

  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: HudIslandOptions) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
    this.#fetch = options.fetcher ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? (() => Date.now());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopping = false;

    const pages = this.#session();
    pages.protocol.handle("app", (request) => this.#serve(request));

    const fromHud = (event: IpcMainEvent | IpcMainInvokeEvent): boolean =>
      event.sender === this.#window?.webContents &&
      !!event.senderFrame?.url.startsWith(HUD_ISLAND_URL);

    ipcMain.handle(HUD_ISLAND_IPC.getSnapshot, (event) => {
      if (!fromHud(event)) throw new Error("Not allowed");
      return this.snapshot();
    });
    ipcMain.handle(HUD_ISLAND_IPC.decide, (event, payload: unknown) => {
      if (!fromHud(event)) throw new Error("Not allowed");
      return this.#handleDecide(payload);
    });
    ipcMain.handle(HUD_ISLAND_IPC.handoffFiles, (event, payload: unknown) => {
      if (!fromHud(event)) throw new Error("Not allowed");
      return this.#handleHandoffFiles(payload);
    });

    const onSetExpanded = (event: IpcMainEvent, payload: unknown): void => {
      if (!fromHud(event)) return;
      const parsed = setExpandedInput.safeParse(payload);
      if (!parsed.success) return;
      if (parsed.data.collapsedNeedsYouSignature !== undefined) {
        this.#setCollapsedNeedsYouSignature(
          parsed.data.collapsedNeedsYouSignature,
        );
      }
      if (!parsed.data.expanded && this.#decisionFeedback) {
        this.#clearDecisionFeedback();
        this.#syncVisibilityAndState();
        return;
      }
      this.#expanded = parsed.data.expanded;
      if (parsed.data.height !== undefined) {
        this.#expandedHeight = parsed.data.height;
      }
      this.#applyWindowBounds();
    };
    const onSetDropActive = (event: IpcMainEvent, active: unknown): void => {
      if (!fromHud(event) || typeof active !== "boolean") return;
      if (this.#dropActive === active) return;
      this.#dropActive = active;
      if (active) {
        this.#clearDecisionFeedback();
        void this.#pocketHandoff()
          .ensureDropTargets()
          .then(() => this.#pushSnapshot())
          .catch(() => undefined);
      }
      this.#syncVisibilityAndState();
    };
    const onFocusSelf = (event: IpcMainEvent): void => {
      if (!fromHud(event)) return;
      if (this.#window && !this.#window.isDestroyed()) {
        this.#window.focus();
      }
    };
    const onHide = (event: IpcMainEvent): void => {
      if (!fromHud(event)) return;
      this.hide();
    };
    const onResetPosition = (event: IpcMainEvent): void => {
      if (!fromHud(event)) return;
      this.resetPosition();
    };
    const onOpenInLinger = (event: IpcMainEvent, rawTarget: unknown): void => {
      if (!fromHud(event)) return;
      const parsed = openTargetInput.safeParse(rawTarget);
      this.#openInMainWindow(parsed.success ? parsed.data : undefined);
    };

    ipcMain.on(HUD_ISLAND_IPC.setExpanded, onSetExpanded);
    ipcMain.on(HUD_ISLAND_IPC.setDropActive, onSetDropActive);
    ipcMain.on(HUD_ISLAND_IPC.focusSelf, onFocusSelf);
    ipcMain.on(HUD_ISLAND_IPC.hide, onHide);
    ipcMain.on(HUD_ISLAND_IPC.resetPosition, onResetPosition);
    ipcMain.on(HUD_ISLAND_IPC.openInLinger, onOpenInLinger);

    const onDisplayChanged = (): void => {
      if (
        !this.isEnabled() ||
        this.#pocketHandoff().isScreenLocked() ||
        !this.#window ||
        this.#window.isDestroyed() ||
        !this.#ready
      ) {
        return;
      }
      this.#applyWindowBounds();
      this.#raiseInactive();
    };
    screen?.on?.("display-metrics-changed", onDisplayChanged);
    screen?.on?.("display-added", onDisplayChanged);
    screen?.on?.("display-removed", onDisplayChanged);

    this.#unsubscribe.push(
      () => ipcMain.removeHandler(HUD_ISLAND_IPC.getSnapshot),
      () => ipcMain.removeHandler(HUD_ISLAND_IPC.decide),
      () => ipcMain.removeHandler(HUD_ISLAND_IPC.handoffFiles),
      () => ipcMain.removeListener(HUD_ISLAND_IPC.setExpanded, onSetExpanded),
      () =>
        ipcMain.removeListener(HUD_ISLAND_IPC.setDropActive, onSetDropActive),
      () => ipcMain.removeListener(HUD_ISLAND_IPC.focusSelf, onFocusSelf),
      () => ipcMain.removeListener(HUD_ISLAND_IPC.hide, onHide),
      () =>
        ipcMain.removeListener(HUD_ISLAND_IPC.resetPosition, onResetPosition),
      () => ipcMain.removeListener(HUD_ISLAND_IPC.openInLinger, onOpenInLinger),
      () => pages.protocol.unhandle("app"),
      () => {
        screen?.off?.("display-metrics-changed", onDisplayChanged);
        screen?.off?.("display-added", onDisplayChanged);
        screen?.off?.("display-removed", onDisplayChanged);
      },
      onShellThemeChange((colors) => {
        if (
          this.#window &&
          !this.#window.isDestroyed() &&
          !supportsFramelessVoiceIsland(this.#platform)
        ) {
          this.#window.setBackgroundColor(colors.content);
        }
        this.#pushSnapshot();
      }),
      ctx.bus.on("language.changed", () => {
        if (this.#window && !this.#window.isDestroyed()) {
          const currentLanguage = ctx.get<LanguageModule>("Language").current();
          this.#window.setTitle(this.#t(hudIslandMessages.pageTitle));
          this.#window.webContents.send(
            HUD_ISLAND_IPC.languageChanged,
            resolvePageMessages(hudIslandMessages, currentLanguage),
          );
        }
        this.#pushSnapshot();
      }),
      ctx.bus.on("status.changed", () => this.#onLiveStateUpdated()),
      ctx.bus.on("pocket-handoff.updated", () => this.#onLiveStateUpdated()),
      ctx.bus.on("pocket-handoff.lock-changed", ({ locked }) =>
        this.#onLockChanged(locked),
      ),
    );

    if (this.isEnabled() && !headlessDisplay()) {
      this.#ensureWindow(false);
    }
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#clearTimers();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#destroyWindow();
    this.#ctx = undefined;
  }

  isEnabled(): boolean {
    return this.#ctx?.config.get().hudIsland?.enabled ?? false;
  }

  hasCustomPosition(): boolean {
    return Boolean(this.#ctx?.config.get().hudIsland?.position);
  }

  anchor(): HudAnchorPreset {
    return this.#ctx?.config.get().hudIsland?.anchor ?? "top-center";
  }

  show(): void {
    if (!this.#ctx || this.#stopping) return;
    this.#updateHudConfig({ enabled: true });
    if (!headlessDisplay() && !this.#pocketHandoff().isScreenLocked()) {
      this.#ensureWindow(false);
      this.#syncVisibilityAndState();
    }
    this.#ctx.bus.emit("hud-island.changed");
  }

  hide(): void {
    if (!this.#ctx || this.#stopping) return;
    this.#dropActive = false;
    this.#expanded = false;
    this.#collapsedNeedsYouSignature = undefined;
    this.#collapsedNeedsYouIds.clear();
    this.#clearDecisionFeedback();
    this.#clearGhostHideTimer();
    this.#updateHudConfig({ enabled: false });
    this.#destroyWindow();
    this.#ctx.bus.emit("hud-island.changed");
  }

  #destroyWindow(): void {
    this.#lastPushedSnapshotSignature = undefined;
    this.#windowShown = false;
    this.#ready = false;
    this.#pendingFocus = false;
    const win = this.#window;
    this.#window = undefined;
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
  }

  toggle(): void {
    if (this.isEnabled()) this.hide();
    else this.show();
  }

  focus(): void {
    if (!this.#ctx || this.#stopping || headlessDisplay()) return;
    if (!this.isEnabled()) {
      this.#updateHudConfig({ enabled: true });
      this.#ctx.bus.emit("hud-island.changed");
    }
    if (this.#pocketHandoff().isScreenLocked()) return;
    this.#ensureWindow(true);
    if (this.#window && !this.#window.isDestroyed() && this.#ready) {
      this.#window.showInactive();
      this.#window.focus();
    }
  }

  resetPosition(): void {
    if (!this.#ctx || this.#stopping) return;
    const current = this.#ctx.config.get().hudIsland;
    this.#ctx.config.update({
      hudIsland: {
        enabled: current?.enabled ?? false,
        anchor: "top-center",
      },
    });
    if (this.#window && !this.#window.isDestroyed()) {
      const workArea = this.#activeWorkArea();
      const targetSize = this.#currentOuterSize();
      const pos = hudDefaultPosition(
        targetSize,
        workArea,
        "top-center",
        hudIslandInset(this.#platform),
      );
      this.#setBoundsProgrammatically({
        x: pos.x,
        y: pos.y,
        width: targetSize.width,
        height: targetSize.height,
      });
    }
    this.#ctx.bus.emit("hud-island.changed");
    this.#pushSnapshot();
  }

  snapshot(): HudSnapshot {
    const ctx = this.#ctx!;
    const status = ctx.get<StatusModule>("Status").current();
    const handoff = this.#pocketHandoff().snapshot();
    const now = this.#now();
    const completionActive =
      handoff.summary.active_count === 0 && now < this.#completionHoldUntil;
    const decisionFeedbackActive =
      handoff.needsYouItems.length === 0 &&
      Boolean(this.#decisionFeedback) &&
      now < this.#decisionFeedbackHoldUntil;
    const state = this.#computeVisualState(
      handoff.locked,
      handoff.needsYouItems.length,
      handoff.summary.active_count,
      completionActive,
      decisionFeedbackActive,
    );

    const livePulse: HudLivePulse | undefined =
      handoff.summary.active_count > 0
        ? {
            activeCount: handoff.summary.active_count,
            primaryAgentLabel: handoff.summary.primary_agent_label,
            ...(handoff.summary.primary_avatar_key
              ? { primaryAvatarKey: handoff.summary.primary_avatar_key }
              : {}),
            actionLabel: this.#t(hudIslandMessages.runningAction),
            ...(handoff.summary.progress_current !== undefined
              ? { progressCurrent: handoff.summary.progress_current }
              : {}),
            ...(handoff.summary.progress_total !== undefined
              ? { progressTotal: handoff.summary.progress_total }
              : {}),
            extraCount: Math.max(0, handoff.summary.active_count - 1),
            completedRecently: false,
          }
        : completionActive
          ? {
              activeCount: 0,
              primaryAgentLabel: this.#lastPulseLabel,
              ...(this.#lastPulseAvatarKey
                ? { primaryAvatarKey: this.#lastPulseAvatarKey }
                : {}),
              actionLabel: this.#t(hudIslandMessages.completedAction),
              ...(this.#lastPulseTotal > 0
                ? {
                    progressCurrent: this.#lastPulseCompleted,
                    progressTotal: this.#lastPulseTotal,
                  }
                : {}),
              extraCount: 0,
              completedRecently: true,
            }
          : undefined;

    const theme: HudThemeMode = nativeTheme?.shouldUseDarkColors
      ? "dark"
      : "light";

    return {
      state,
      theme,
      inset: hudIslandInset(this.#platform),
      anchor: this.anchor(),
      hasCustomPosition: this.hasCustomPosition(),
      online: handoff.online,
      statusTone: status.tone,
      statusLabel: status.label,
      ...(livePulse ? { livePulse } : {}),
      needsYouItems: handoff.needsYouItems,
      ...(decisionFeedbackActive && this.#decisionFeedback
        ? { decisionFeedback: this.#decisionFeedback }
        : {}),
      dropTargets: handoff.dropTargets,
      ...(handoff.dropTargets[0]
        ? { selectedDropTargetId: handoff.dropTargets[0].roomId }
        : {}),
    };
  }

  #computeVisualState(
    locked: boolean,
    needsYouCount: number,
    activeCount: number,
    completionActive: boolean,
    decisionFeedbackActive: boolean,
  ): HudIslandVisualState {
    if (locked) return "handoff_ghost";
    if (this.#dropActive) return "drop_hungry";
    if (needsYouCount > 0 || decisionFeedbackActive) return "needs_you";
    if (activeCount > 0 || completionActive) return "live_pulse";
    return "ambient";
  }

  #onLiveStateUpdated(): void {
    if (!this.#ctx || this.#stopping) return;
    const summary = this.#pocketHandoff().buildSummary();
    const activeCount = summary.active_count;
    if (activeCount > 0) {
      this.#lastPulseLabel = summary.primary_agent_label;
      this.#lastPulseAvatarKey = summary.primary_avatar_key;
      this.#lastPulseCompleted = summary.progress_current ?? 0;
      this.#lastPulseTotal = summary.progress_total ?? activeCount;
      this.#completionHoldUntil = 0;
      this.#clearCompletionTimer();
    } else if (this.#lastActiveCount > 0) {
      const doneTotal = Math.max(
        this.#lastPulseTotal,
        this.#lastActiveCount,
        summary.progress_total ?? 0,
      );
      this.#lastPulseCompleted = doneTotal;
      this.#lastPulseTotal = doneTotal;
      this.#completionHoldUntil = this.#now() + LIVE_PULSE_COMPLETION_HOLD_MS;
      this.#armCompletionTimer();
    }
    this.#lastActiveCount = activeCount;
    this.#syncVisibilityAndState();
  }

  #onLockChanged(locked: boolean): void {
    if (!this.#ctx || this.#stopping) return;
    if (locked) {
      this.#dropActive = false;
      this.#expanded = false;
      this.#clearDecisionFeedback();
      this.#pushSnapshot();
      this.#clearGhostHideTimer();
      if (this.#window && !this.#window.isDestroyed()) {
        this.#ghostHideTimer = setTimeout(() => {
          this.#ghostHideTimer = undefined;
          if (
            !this.#stopping &&
            this.#pocketHandoff().isScreenLocked() &&
            this.#window &&
            !this.#window.isDestroyed()
          ) {
            this.#window.hide();
            this.#windowShown = false;
          }
        }, HANDOFF_GHOST_HIDE_MS);
        this.#ghostHideTimer.unref?.();
      }
      return;
    }

    // Unlocked: restore cleanly without stealing focus if HUD is enabled.
    this.#clearGhostHideTimer();
    if (this.isEnabled() && !headlessDisplay()) {
      this.#ensureWindow(false);
      this.#syncVisibilityAndState();
    }
  }

  #syncVisibilityAndState(): void {
    if (!this.#ctx || this.#stopping) return;
    if (!this.isEnabled() || headlessDisplay()) return;
    if (this.#pocketHandoff().isScreenLocked()) {
      this.#pushSnapshot();
      return;
    }

    const handoff = this.#pocketHandoff().snapshot();
    if (handoff.needsYouItems.length > 0 && this.#decisionFeedback) {
      this.#clearDecisionFeedback();
    }
    if (handoff.needsYouItems.length === 0 && !this.#dropActive) {
      this.#collapsedNeedsYouSignature = undefined;
      this.#collapsedNeedsYouIds.clear();
    }

    this.#ensureWindow(false);
    const snap = this.snapshot();
    if (snap.state === "drop_hungry") {
      this.#expanded = true;
      const defaultDropHeight = snap.dropTargets.length > 2 ? 292 : 248;
      this.#expandedHeight = Math.max(this.#expandedHeight, defaultDropHeight);
    } else if (snap.state === "needs_you") {
      if (snap.needsYouItems.length === 0 && snap.decisionFeedback) {
        this.#expanded = true;
        this.#expandedHeight = HUD_CONFIRM_HEIGHT;
      } else if (this.#isNeedsYouCollapsed(snap.needsYouItems)) {
        this.#expanded = false;
      } else {
        const wasExpanded = this.#expanded;
        this.#expanded = true;
        const first = snap.needsYouItems[0];
        const minHeight =
          first?.riskTier === "high"
            ? first.actionSummary
              ? 284
              : 252
            : first?.actionSummary
              ? 240
              : HUD_EXPANDED_HEIGHT;
        if (!wasExpanded || this.#expandedHeight < minHeight) {
          this.#expandedHeight = minHeight;
        }
      }
    } else {
      this.#expanded = false;
    }

    this.#applyWindowBounds();
    const signature = JSON.stringify(snap);
    const snapshotChanged = signature !== this.#lastPushedSnapshotSignature;
    if (
      this.#window &&
      !this.#window.isDestroyed() &&
      this.#ready &&
      (!this.#windowShown || snapshotChanged)
    ) {
      // Strict non-focus-stealing discipline: passive state transitions NEVER
      // call window.show() or window.focus().
      this.#window.showInactive();
      this.#raiseInactive();
      this.#windowShown = true;
    }
    this.#pushSnapshot(snap);
  }

  #ensureWindow(focusOnReady: boolean): void {
    if (!this.#ctx || this.#stopping || headlessDisplay()) return;
    if (focusOnReady) this.#pendingFocus = true;
    if (this.#window && !this.#window.isDestroyed()) return;

    const workArea = this.#activeWorkArea();
    const baseOptions = hudWindowOptions(this.#platform, workArea);
    const savedPos = this.#ctx.config.get().hudIsland?.position;
    const initialPos = savedPos
      ? hudClampBounds(
          savedPos,
          { width: baseOptions.width, height: baseOptions.height },
          workArea,
        )
      : hudDefaultPosition(
          { width: baseOptions.width, height: baseOptions.height },
          workArea,
          this.anchor(),
          hudIslandInset(this.#platform),
        );

    const win = new BrowserWindow({
      ...baseOptions,
      x: initialPos.x,
      y: initialPos.y,
      title: this.#t(hudIslandMessages.pageTitle),
      webPreferences: {
        preload: this.#options.preload,
        session: this.#session(),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });

    const contents = win.webContents;
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => event.preventDefault());

    if (this.#platform === "darwin") {
      win.setVisibleOnAllWorkspaces?.(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
    win.setMenuBarVisibility?.(false);
    win.setAlwaysOnTop?.(true, voiceWindowLevel(this.#platform));

    win.once("ready-to-show", () => {
      if (this.#stopping || win.isDestroyed()) return;
      this.#ready = true;
      if (this.isEnabled() && !this.#pocketHandoff().isScreenLocked()) {
        win.showInactive();
        this.#raiseInactive();
        this.#windowShown = true;
        if (this.#pendingFocus) {
          this.#pendingFocus = false;
          win.focus();
        }
      }
      this.#pushSnapshot(undefined, true);
    });

    win.on("moved", () => {
      if (this.#programmaticMove || this.#stopping || win.isDestroyed()) return;
      const bounds = win.getBounds();
      this.#updateHudConfig({
        position: { x: Math.round(bounds.x), y: Math.round(bounds.y) },
      });
      this.#ctx?.bus.emit("hud-island.changed");
      this.#pushSnapshot();
    });

    win.on("closed", () => {
      if (this.#window === win) {
        this.#window = undefined;
        this.#ready = false;
        this.#windowShown = false;
        this.#lastPushedSnapshotSignature = undefined;
      }
    });

    this.#window = win;
    this.#ready = false;
    this.#windowShown = false;
    this.#lastPushedSnapshotSignature = undefined;
    void win.loadURL(HUD_ISLAND_URL).catch(() => undefined);
  }

  #raiseInactive(): void {
    if (!this.#window || this.#window.isDestroyed()) return;
    this.#window.setAlwaysOnTop?.(true, voiceWindowLevel(this.#platform));
  }

  #currentOuterSize(): VoiceWindowSize {
    const pad = hudIslandInset(this.#platform) * 2;
    if (this.#expanded) {
      const clampedHeight = Math.min(
        HUD_EXPANDED_MAX_HEIGHT,
        Math.max(HUD_CONFIRM_HEIGHT, Math.round(this.#expandedHeight)),
      );
      return {
        width: HUD_EXPANDED_WIDTH + pad,
        height: clampedHeight + pad,
      };
    }
    return {
      width: HUD_PILL_WIDTH + pad,
      height: HUD_PILL_HEIGHT + pad,
    };
  }

  #applyWindowBounds(): void {
    if (!this.#window || this.#window.isDestroyed()) return;
    const current = this.#window.getBounds();
    const display =
      screen?.getDisplayMatching?.(current) ?? screen?.getPrimaryDisplay?.();
    const workArea: VoiceWindowArea = display?.workArea ?? {
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
    };
    const nextSize = this.#currentOuterSize();
    const next = hudClampBounds(current, nextSize, workArea);
    if (
      next.x === current.x &&
      next.y === current.y &&
      next.width === current.width &&
      next.height === current.height
    ) {
      return;
    }
    this.#setBoundsProgrammatically(next);
  }

  #setBoundsProgrammatically(bounds: VoiceWindowArea): void {
    if (!this.#window || this.#window.isDestroyed()) return;
    this.#programmaticMove = true;
    try {
      this.#window.setBounds(bounds);
    } finally {
      this.#programmaticMove = false;
    }
  }

  #activeWorkArea(): VoiceWindowArea {
    const display = screen?.getPrimaryDisplay?.();
    return (
      display?.workArea ?? {
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
      }
    );
  }

  #pushSnapshot(existing?: HudSnapshot, force = false): void {
    if (!this.#window || this.#window.isDestroyed() || !this.#ctx) return;
    const snap = existing ?? this.snapshot();
    const signature = JSON.stringify(snap);
    if (!force && signature === this.#lastPushedSnapshotSignature) return;
    this.#lastPushedSnapshotSignature = signature;
    this.#window.webContents.send(HUD_ISLAND_IPC.stateChanged, snap);
  }

  async #handleDecide(rawPayload: unknown): Promise<HudDecisionResult> {
    const ctx = this.#ctx!;
    const parsed = decideInput.safeParse(rawPayload);
    if (!parsed.success) {
      return { ok: false, message: this.#t(hudIslandMessages.decisionFailed) };
    }
    const { decisionId, expectedVersion, decision } = parsed.data;

    // Fail-closed defense-in-depth: only pending decisions currently present in
    // the main-process inbox cache can be acted upon, and high-risk or
    // non-inline decisions can never be approved from the compact HUD.
    const pendingItems = this.#pocketHandoff().snapshot().needsYouItems;
    const matching = pendingItems.find(
      (item) => item.decisionId === decisionId,
    );
    if (!matching) {
      return {
        ok: false,
        message: this.#t(hudIslandMessages.decisionConflict),
      };
    }
    if (!matching.canInlineApprove) {
      return {
        ok: false,
        message: this.#t(hudIslandMessages.highRiskNotice),
      };
    }
    if (
      decision === "approve" &&
      (matching.riskTier === "high" ||
        matching.requiresSecondStepConfirm ||
        matching.kind === "connector_write" ||
        matching.kind === "external_access_request" ||
        matching.kind === "computer_permission")
    ) {
      return {
        ok: false,
        message: this.#t(hudIslandMessages.highRiskNotice),
      };
    }

    const { serverUrl, tenantId } = ctx.config.get();
    if (!serverUrl || !tenantId) {
      return { ok: false, message: this.#t(hudIslandMessages.notConnected) };
    }
    const cookie = await this.#options.sessionCookie(serverUrl);
    if (!cookie) {
      return { ok: false, message: this.#t(hudIslandMessages.notSignedIn) };
    }

    const body: DecisionRequest = {
      expected_version: expectedVersion,
      decision,
      ...(decision === "deny" && matching?.requiresDenyComment
        ? { comment: this.#t(hudIslandMessages.declinedComment) }
        : {}),
    };

    try {
      const response = await this.#fetch(
        new URL(`/v0/decisions/${encodeURIComponent(decisionId)}`, serverUrl),
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            cookie,
          },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (response.status === 401) {
        return { ok: false, message: this.#t(hudIslandMessages.sessionEnded) };
      }
      if (response.status === 409) {
        this.#pocketHandoff().removeDecisionOptimistically(decisionId);
        void this.#pocketHandoff().refreshNow();
        return {
          ok: false,
          message: this.#t(hudIslandMessages.decisionConflict),
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          message: this.#t(hudIslandMessages.decisionFailed),
        };
      }
      const remainingCount = this.#pocketHandoff()
        .snapshot()
        .needsYouItems.filter((item) => item.decisionId !== decisionId).length;
      if (remainingCount === 0) {
        this.#armDecisionFeedback({
          decisionId,
          decision,
          title: matching?.title ?? "",
          requesterName: matching?.requesterName ?? "Another Me",
        });
      } else {
        this.#clearDecisionFeedback();
      }
      this.#pocketHandoff().removeDecisionOptimistically(decisionId);
      void this.#pocketHandoff().refreshNow();
      ctx.log.info("hud_island.decision_submitted", {
        decision_id: decisionId,
        decision,
      });
      return { ok: true };
    } catch (error) {
      ctx.log.warn("hud_island.decision_failed", { error: String(error) });
      return { ok: false, message: this.#t(hudIslandMessages.decisionFailed) };
    }
  }

  async #handleHandoffFiles(
    rawPayload: unknown,
  ): Promise<HudDropHandoffResult> {
    const ctx = this.#ctx!;
    if (
      rawPayload &&
      typeof rawPayload === "object" &&
      "filePaths" in rawPayload &&
      Array.isArray(rawPayload.filePaths) &&
      rawPayload.filePaths.length > MAX_DROP_FILES
    ) {
      return { ok: false, message: this.#t(hudIslandMessages.dropTooMany) };
    }

    const parsed = handoffFilesInput.safeParse(rawPayload);
    if (!parsed.success) {
      return { ok: false, message: this.#t(hudIslandMessages.dropNoFiles) };
    }

    const { serverUrl, tenantId } = ctx.config.get();
    if (!serverUrl || !tenantId) {
      return { ok: false, message: this.#t(hudIslandMessages.notConnected) };
    }
    const cookie = await this.#options.sessionCookie(serverUrl);
    if (!cookie) {
      return { ok: false, message: this.#t(hudIslandMessages.notSignedIn) };
    }

    const targets = await this.#pocketHandoff().ensureDropTargets();
    const requestedRoomId = parsed.data.targetRoomId.trim();
    const chosenTarget = requestedRoomId
      ? targets.find((item) => item.roomId === requestedRoomId)
      : (targets.find((item) => item.isDefault) ?? targets[0]);
    if (!chosenTarget) {
      return { ok: false, message: this.#t(hudIslandMessages.dropFailed) };
    }
    const targetRoomId = chosenTarget.roomId;
    const targetName = chosenTarget.label;

    const maxFileBytes = this.#options.maxDropFileBytes ?? MAX_DROP_FILE_BYTES;
    const maxTotalBytes =
      this.#options.maxDropTotalBytes ?? MAX_DROP_TOTAL_BYTES;

    const validatedFiles: {
      resolvedPath: string;
      filename: string;
      mediaType: string;
    }[] = [];
    let declaredBatchBytes = 0;
    for (const filePath of parsed.data.filePaths) {
      const check = validateDropFilePath(filePath, {
        homeDir: this.#options.homeDir,
        userDataDir: this.#options.userDataDir,
        maxBytes: maxFileBytes,
        platform: this.#platform,
      });
      if (!check.ok) {
        const messageKey =
          check.reason === "too_large"
            ? hudIslandMessages.dropTooLarge
            : check.reason === "unsafe_path"
              ? hudIslandMessages.dropUnsafePath
              : hudIslandMessages.dropFailed;
        return { ok: false, message: this.#t(messageKey) };
      }
      declaredBatchBytes += check.size;
      if (declaredBatchBytes > maxTotalBytes) {
        return {
          ok: false,
          message: this.#t(hudIslandMessages.dropTooLarge),
        };
      }
      validatedFiles.push(check);
    }

    const uploadedIds: string[] = [];
    let readBatchBytes = 0;
    try {
      for (const file of validatedFiles) {
        const remainingBudget = maxTotalBytes - readBatchBytes;
        const perFileLimit = Math.min(maxFileBytes, remainingBudget);
        if (perFileLimit <= 0) {
          return {
            ok: false,
            message: this.#t(hudIslandMessages.dropTooLarge),
          };
        }
        const readResult = await readValidatedDropFile(
          file.resolvedPath,
          perFileLimit,
        );
        if (!readResult.ok) {
          const messageKey =
            readResult.reason === "too_large"
              ? hudIslandMessages.dropTooLarge
              : readResult.reason === "unsafe_path"
                ? hudIslandMessages.dropUnsafePath
                : hudIslandMessages.dropFailed;
          return { ok: false, message: this.#t(messageKey) };
        }
        const bytes = readResult.bytes;
        readBatchBytes += bytes.byteLength;
        if (readBatchBytes > maxTotalBytes) {
          return {
            ok: false,
            message: this.#t(hudIslandMessages.dropTooLarge),
          };
        }
        const form = new FormData();
        form.set("filename", file.filename);
        form.set("media_type", file.mediaType);
        form.set(
          "content",
          new Blob([new Uint8Array(bytes)], { type: file.mediaType }),
          file.filename,
        );
        const uploadResponse = await this.#fetch(
          new URL(
            `/v0/rooms/${encodeURIComponent(targetRoomId)}/message-attachment-uploads`,
            serverUrl,
          ),
          {
            method: "POST",
            headers: {
              accept: "application/json",
              cookie,
              "idempotency-key": randomUUID(),
            },
            body: form,
            redirect: "error",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
        );
        if (uploadResponse.status === 401) {
          return {
            ok: false,
            message: this.#t(hudIslandMessages.sessionEnded),
          };
        }
        if (uploadResponse.status === 413) {
          return {
            ok: false,
            message: this.#t(hudIslandMessages.dropTooLarge),
          };
        }
        if (!uploadResponse.ok) {
          return { ok: false, message: this.#t(hudIslandMessages.dropFailed) };
        }
        const uploaded =
          (await uploadResponse.json()) as Partial<MessageAttachmentUpload>;
        if (!uploaded.id) {
          return { ok: false, message: this.#t(hudIslandMessages.dropFailed) };
        }
        uploadedIds.push(uploaded.id);
      }

      const trimmedPrompt = parsed.data.prompt?.trim() ?? "";
      const messageBody: MessageCreateRequest = {
        message_kind: "conversation",
        raw_message: trimmedPrompt,
        segments: trimmedPrompt
          ? [{ type: "text", content: trimmedPrompt }]
          : [],
        attachment_upload_ids: uploadedIds,
      };
      const postResponse = await this.#fetch(
        new URL(
          `/v0/rooms/${encodeURIComponent(targetRoomId)}/messages`,
          serverUrl,
        ),
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            cookie,
            "idempotency-key": randomUUID(),
          },
          body: JSON.stringify(messageBody),
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (postResponse.status === 401) {
        return { ok: false, message: this.#t(hudIslandMessages.sessionEnded) };
      }
      if (!postResponse.ok) {
        return { ok: false, message: this.#t(hudIslandMessages.dropFailed) };
      }
      ctx.log.info("hud_island.files_handed_off", {
        target_room_id: targetRoomId,
        file_count: uploadedIds.length,
      });
      return { ok: true, targetName, count: uploadedIds.length };
    } catch (error) {
      ctx.log.warn("hud_island.drop_handoff_failed", { error: String(error) });
      return { ok: false, message: this.#t(hudIslandMessages.dropFailed) };
    }
  }

  #openInMainWindow(target?: HudOpenTarget): void {
    if (this.#options.openInMainWindow) {
      this.#options.openInMainWindow(target);
      return;
    }
    const ctx = this.#ctx;
    if (!ctx) return;
    let windows: WindowManagerModule | undefined;
    try {
      windows = ctx.get<WindowManagerModule>("WindowManager");
    } catch {
      windows = undefined;
    }
    windows?.show();
    const tenantId = ctx.config.get().tenantId;
    if (target?.roomId && tenantId) {
      windows?.navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(target.roomId)}`,
      );
      return;
    }
    if (target?.decisionId) {
      windows?.navigate(ACTION_CENTER_NAVIGATE_PATH);
    }
  }

  #updateHudConfig(patch: {
    readonly enabled?: boolean;
    readonly anchor?: HudAnchorPreset;
    readonly position?: { readonly x: number; readonly y: number };
  }): void {
    if (!this.#ctx) return;
    const prev = this.#ctx.config.get().hudIsland;
    this.#ctx.config.update({
      hudIsland: {
        enabled: patch.enabled ?? prev?.enabled ?? false,
        anchor: patch.anchor ?? prev?.anchor ?? "top-center",
        ...(patch.position !== undefined
          ? { position: patch.position }
          : prev?.position
            ? { position: prev.position }
            : {}),
      },
    });
  }

  #setCollapsedNeedsYouSignature(signature: string | null): void {
    const trimmed = signature?.trim() ?? "";
    if (!trimmed) {
      this.#collapsedNeedsYouSignature = undefined;
      this.#collapsedNeedsYouIds.clear();
      return;
    }
    const ids = trimmed
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    if (ids.length === 0) {
      this.#collapsedNeedsYouSignature = undefined;
      this.#collapsedNeedsYouIds.clear();
      return;
    }
    this.#collapsedNeedsYouIds = new Set(ids);
    this.#collapsedNeedsYouSignature = [...this.#collapsedNeedsYouIds]
      .sort()
      .join(",");
  }

  #isNeedsYouCollapsed(items: readonly HudNeedsYouItem[]): boolean {
    if (items.length === 0 || this.#collapsedNeedsYouIds.size === 0) {
      return false;
    }
    const currentSignature = needsYouSignature(items);
    if (currentSignature === this.#collapsedNeedsYouSignature) {
      return true;
    }
    if (
      items.every((item) => this.#collapsedNeedsYouIds.has(item.decisionId))
    ) {
      this.#collapsedNeedsYouIds = new Set(
        items.map((item) => item.decisionId),
      );
      this.#collapsedNeedsYouSignature = currentSignature;
      return true;
    }
    this.#collapsedNeedsYouSignature = undefined;
    this.#collapsedNeedsYouIds.clear();
    return false;
  }

  #armDecisionFeedback(feedback: HudDecisionFeedback): void {
    this.#clearDecisionFeedbackTimer();
    this.#decisionFeedback = feedback;
    this.#decisionFeedbackHoldUntil = this.#now() + DECISION_CONFIRM_HOLD_MS;
    this.#decisionFeedbackTimer = setTimeout(() => {
      this.#decisionFeedbackTimer = undefined;
      this.#decisionFeedback = undefined;
      this.#decisionFeedbackHoldUntil = 0;
      if (!this.#stopping) {
        this.#syncVisibilityAndState();
      }
    }, DECISION_CONFIRM_HOLD_MS);
    this.#decisionFeedbackTimer.unref?.();
  }

  #clearDecisionFeedbackTimer(): void {
    if (!this.#decisionFeedbackTimer) return;
    clearTimeout(this.#decisionFeedbackTimer);
    this.#decisionFeedbackTimer = undefined;
  }

  #clearDecisionFeedback(): void {
    this.#clearDecisionFeedbackTimer();
    this.#decisionFeedback = undefined;
    this.#decisionFeedbackHoldUntil = 0;
  }

  #armCompletionTimer(): void {
    this.#clearCompletionTimer();
    this.#completionTimer = setTimeout(() => {
      this.#completionTimer = undefined;
      this.#completionHoldUntil = 0;
      if (!this.#stopping) {
        this.#syncVisibilityAndState();
      }
    }, LIVE_PULSE_COMPLETION_HOLD_MS);
    this.#completionTimer.unref?.();
  }

  #clearCompletionTimer(): void {
    if (!this.#completionTimer) return;
    clearTimeout(this.#completionTimer);
    this.#completionTimer = undefined;
  }

  #clearGhostHideTimer(): void {
    if (!this.#ghostHideTimer) return;
    clearTimeout(this.#ghostHideTimer);
    this.#ghostHideTimer = undefined;
  }

  #clearTimers(): void {
    this.#clearCompletionTimer();
    this.#clearDecisionFeedback();
    this.#clearGhostHideTimer();
  }

  #pocketHandoff(): PocketHandoffModule {
    return this.#ctx!.get<PocketHandoffModule>("PocketHandoff");
  }

  #session(): Session {
    return session.fromPartition(PARTITION);
  }

  get #t() {
    return this.#ctx!.get<LanguageModule>("Language").t;
  }

  #serve(request: Request): Response {
    if (new URL(request.url).host !== "hud-island") {
      return new Response(null, { status: 404 });
    }
    const page = localizePage(
      hudIslandHtml,
      messagesHtml,
      hudIslandMessages,
      this.#ctx!.get<LanguageModule>("Language").current(),
    );
    return new Response(page, {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
}

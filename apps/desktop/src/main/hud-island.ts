import { randomUUID } from "node:crypto";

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

import { attachAirgapSessionGuard } from "./airgap-guard.js";
import { markTransientOverlayWindow } from "./dock-visibility-lingerx.js";
import { localizePage, resolvePageMessages } from "../i18n/page.js";
import { supportsFramelessVoiceIsland } from "../shared/api.js";
import {
  HUD_ISLAND_IPC,
  needsYouSignature,
  type HudActiveAgentItem,
  type HudAnchorPreset,
  type HudDecisionFeedback,
  type HudDecisionResult,
  type HudDropHandoffResult,
  type HudIslandVisualState,
  type HudLivePulse,
  type HudNeedsYouItem,
  type HudOpenTarget,
  type HudQuickPanelMode,
  type HudSnapshot,
  type HudThemeMode,
  type HudWorldRadioAction,
  type HudWorldRadioState,
} from "../shared/hud-island.js";
import hudIslandHtml from "../shell/hud-island.html";
import { hudIslandMessages } from "../shell/hud-island.messages.js";
import messagesHtml from "../shell/messages.html";
import type { GlobalShortcutModule } from "./global-shortcut.js";
import { headlessDisplay } from "./headless.js";
import {
  inferDropMediaType,
  MAX_DROP_FILE_BYTES,
  MAX_DROP_FILES,
  MAX_DROP_TOTAL_BYTES,
  readValidatedDropFile,
  validateDropFilePath,
  type DropFileIdentity,
  type DropFileValidationResult,
  type ReadValidatedDropOptions,
} from "./hud-island-drop.js";
import {
  buildHudWindowOptions,
  formatAcceleratorCompact,
  HUD_CONFIRM_HEIGHT,
  HUD_EXPANDED_HEIGHT,
  HUD_EXPANDED_MAX_HEIGHT,
  HUD_EXPANDED_WIDTH,
  HUD_PILL_HEIGHT,
  HUD_PILL_WIDTH,
  hudClampBounds,
  hudDefaultPosition,
  hudIslandInset,
  hudResizeCenteredBounds,
} from "./hud-island-window.js";
import type { LanguageModule } from "./language.js";
import type { ComputerUseApp, Module, ModuleContext } from "./modules.js";
import type { PocketHandoffModule } from "./pocket-handoff.js";
import type { QuickNoteModule } from "./quick-note.js";
import { shellGeistFontResponse } from "./shell-font.js";
import { currentShellColors, onShellThemeChange } from "./shell-theme.js";
import type { StatusModule } from "./status.js";
import {
  ACTION_CENTER_NAVIGATE_PATH,
  ACTION_CENTER_RUNNING_NAVIGATE_PATH,
} from "./tray-menu.js";
import {
  voiceWindowLevel,
  type VoiceWindowArea,
  type VoiceWindowPlatform,
  type VoiceWindowSize,
} from "./voice-window.js";
import type { WindowManagerModule } from "./window-manager.js";
import type { WorldRadioModule } from "./world-radio/index.js";

export {
  formatAcceleratorCompact,
  HUD_CONFIRM_HEIGHT,
  HUD_EXPANDED_HEIGHT,
  HUD_EXPANDED_MAX_HEIGHT,
  HUD_EXPANDED_WIDTH,
  HUD_PILL_HEIGHT,
  HUD_PILL_WIDTH,
  hudClampBounds,
  hudDefaultPosition,
  hudIslandInset,
  hudResizeCenteredBounds,
  inferDropMediaType,
  MAX_DROP_FILE_BYTES,
  MAX_DROP_FILES,
  MAX_DROP_TOTAL_BYTES,
  readValidatedDropFile,
  validateDropFilePath,
  type DropFileIdentity,
  type DropFileValidationResult,
  type ReadValidatedDropOptions,
};

type Schemas = components["schemas"];
type DecisionRequest = Schemas["DecisionRequest"];
type MessageAttachmentUpload = Schemas["MessageAttachmentUpload"];
type MessageCreateRequest = Schemas["MessageCreateRequest"];

export const HUD_ISLAND_URL = "app://hud-island/";
const PARTITION = "linger-hud-island";

export const LIVE_PULSE_COMPLETION_HOLD_MS = 4_000;
export const DECISION_CONFIRM_HOLD_MS = 1_200;
export const HANDOFF_GHOST_HIDE_MS = 180;
const REQUEST_TIMEOUT_MS = 30_000;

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
    terminal: z
      .object({
        computerId: z.string().min(1).max(128),
        address: z.string().min(1).max(512),
      })
      .optional(),
    decisionId: z.string().min(1).max(128).optional(),
    view: z.enum(["main", "action-center", "running"]).optional(),
  })
  .optional();

const openQuickPanelInput = z.enum(["ask", "dispatch", "note"]).optional();
const worldRadioActionInput = z.enum([
  "toggle",
  "next",
  "mute",
  "open_stage",
  "break_recall",
  "dismiss_recall",
]);

export function hudWindowOptions(
  platform: VoiceWindowPlatform,
  workArea?: VoiceWindowArea,
) {
  return buildHudWindowOptions(
    platform,
    currentShellColors().content,
    workArea,
  );
}

export interface HudIslandOptions {
  readonly preload: string;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly userDataDir?: string;
  readonly homeDir?: string;
  readonly localServerRootDir?: string | (() => string | undefined);
  readonly extraBlockedRoots?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: VoiceWindowPlatform;
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
  readonly openInMainWindow?: (target?: HudOpenTarget) => void;
  readonly openQuickPanel?: (mode?: HudQuickPanelMode) => void;
  readonly onWorldRadioAction?: (action: HudWorldRadioAction) => void;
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
  readonly startAfter = ["WindowManager", "WorldRadio"];

  readonly #options: HudIslandOptions;
  readonly #platform: VoiceWindowPlatform;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;

  #ctx: ModuleContext | undefined;
  #window: BrowserWindow | undefined;
  #stopping = false;
  #moduleSuspended = false;
  #programmaticMove = false;
  #dropActive = false;
  #expanded = false;
  #userExpandedHub = false;
  #expandedHeight = HUD_EXPANDED_HEIGHT;
  #computerUseApps: readonly ComputerUseApp[] = [];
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
    this.#moduleSuspended =
      ctx.config.get().appMode === "gateway" ||
      Boolean(
        ctx.config.get().coreModules?.disabledIds?.includes("hud-island"),
      );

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
      const snapState = this.snapshot().state;
      if (snapState === "ambient" || snapState === "live_pulse") {
        this.#userExpandedHub = parsed.data.expanded;
      }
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
    const onOpenQuickPanel = (event: IpcMainEvent, rawMode: unknown): void => {
      if (!fromHud(event)) return;
      const parsed = openQuickPanelInput.safeParse(rawMode);
      this.#openQuickPanel(parsed.success ? parsed.data : "ask");
    };
    const onWorldRadioAction = (
      event: IpcMainEvent,
      rawAction: unknown,
    ): void => {
      if (!fromHud(event)) return;
      const parsed = worldRadioActionInput.safeParse(rawAction);
      if (!parsed.success) return;
      this.#handleWorldRadioAction(parsed.data);
    };

    ipcMain.on(HUD_ISLAND_IPC.setExpanded, onSetExpanded);
    ipcMain.on(HUD_ISLAND_IPC.setDropActive, onSetDropActive);
    ipcMain.on(HUD_ISLAND_IPC.focusSelf, onFocusSelf);
    ipcMain.on(HUD_ISLAND_IPC.hide, onHide);
    ipcMain.on(HUD_ISLAND_IPC.resetPosition, onResetPosition);
    ipcMain.on(HUD_ISLAND_IPC.openInLinger, onOpenInLinger);
    ipcMain.on(HUD_ISLAND_IPC.openQuickPanel, onOpenQuickPanel);
    ipcMain.on(HUD_ISLAND_IPC.worldRadioAction, onWorldRadioAction);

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
      () =>
        ipcMain.removeListener(HUD_ISLAND_IPC.openQuickPanel, onOpenQuickPanel),
      () =>
        ipcMain.removeListener(
          HUD_ISLAND_IPC.worldRadioAction,
          onWorldRadioAction,
        ),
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
      ctx.bus.on("computer_use.changed", (apps) => {
        this.#computerUseApps = [...apps];
        this.#pushSnapshot();
      }),
      ctx.bus.on("shortcuts.changed", () => this.#pushSnapshot()),
      ctx.bus.on("world-radio.state-changed", () =>
        this.#onWorldRadioStateChanged(),
      ),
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
    if (this.#moduleSuspended) return false;
    return this.#ctx?.config.get().hudIsland?.enabled ?? false;
  }

  isWindowAlive(): boolean {
    return Boolean(this.#window && !this.#window.isDestroyed());
  }

  setModuleSuspended(suspended: boolean): void {
    if (this.#moduleSuspended === suspended) return;
    this.#moduleSuspended = suspended;
    if (!this.#ctx || this.#stopping) return;
    if (suspended) {
      this.#dropActive = false;
      this.#expanded = false;
      this.#userExpandedHub = false;
      this.#clearDecisionFeedback();
      this.#clearGhostHideTimer();
      this.#destroyWindow();
    } else if (
      (this.#ctx.config.get().hudIsland?.enabled ?? false) &&
      !headlessDisplay() &&
      !this.#pocketHandoff().isScreenLocked()
    ) {
      this.#ensureWindow(false);
      this.#syncVisibilityAndState();
    }
    this.#ctx.bus.emit("hud-island.changed");
  }

  hasCustomPosition(): boolean {
    return Boolean(this.#ctx?.config.get().hudIsland?.position);
  }

  anchor(): HudAnchorPreset {
    return this.#ctx?.config.get().hudIsland?.anchor ?? "top-center";
  }

  show(): void {
    if (!this.#ctx || this.#stopping || this.#moduleSuspended) return;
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
    this.#userExpandedHub = false;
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
    if (
      !this.#ctx ||
      this.#stopping ||
      this.#moduleSuspended ||
      headlessDisplay()
    )
      return;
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

    const activeAgents = this.#buildActiveAgents(
      handoff.activeAgents ?? [],
      status.running,
      status.label,
      handoff.summary.primary_agent_label,
    );
    const quickPanelShortcut = this.#resolveQuickPanelShortcut();
    const waitingWorkItemsCount = handoff.waitingWorkItemsCount ?? 0;
    const blockedTerminalsCount =
      handoff.blockedTerminalsCount ?? handoff.herdrBlockedCount ?? 0;
    const worldRadio = this.#buildWorldRadioState();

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
      ...(activeAgents.length > 0 ? { activeAgents } : {}),
      ...(waitingWorkItemsCount > 0 ? { waitingWorkItemsCount } : {}),
      ...(blockedTerminalsCount > 0 ? { blockedTerminalsCount } : {}),
      ...(quickPanelShortcut ? { quickPanelShortcut } : {}),
      needsYouItems: handoff.needsYouItems,
      ...(decisionFeedbackActive && this.#decisionFeedback
        ? { decisionFeedback: this.#decisionFeedback }
        : {}),
      dropTargets: handoff.dropTargets,
      ...(handoff.dropTargets[0]
        ? { selectedDropTargetId: handoff.dropTargets[0].roomId }
        : {}),
      ...(worldRadio ? { worldRadio } : {}),
    };
  }

  #buildActiveAgents(
    handoffAgents: readonly HudActiveAgentItem[],
    runningTasks: number,
    statusLabel: string,
    primaryLabel: string,
  ): readonly HudActiveAgentItem[] {
    const items: HudActiveAgentItem[] = [];
    for (const app of this.#computerUseApps) {
      items.push({
        id: `cua:${app.bundleId}:${app.pid}`,
        label: app.appName,
        status: "computer_use",
        detail: this.#t(hudIslandMessages.agentStatusComputerUse),
        isRemote: false,
      });
    }
    for (const agent of handoffAgents) {
      items.push(agent);
    }
    const hasWorkingEntry = handoffAgents.some(
      (agent) => agent.status === "working",
    );
    if (runningTasks > 0 && !hasWorkingEntry) {
      items.push({
        id: "local-tasks",
        label: primaryLabel || "Another Me",
        status: "working",
        detail: statusLabel,
        isRemote: false,
      });
    }
    return items.slice(0, 6);
  }

  #resolveQuickPanelShortcut(): string | undefined {
    if (!this.#ctx) return undefined;
    try {
      const shortcuts = this.#ctx.get<GlobalShortcutModule>("GlobalShortcut");
      const slot = shortcuts.state().quickPanel;
      if (!slot?.enabled || !slot.accelerator) return undefined;
      return formatAcceleratorCompact(slot.accelerator, this.#platform);
    } catch {
      return undefined;
    }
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
      this.#userExpandedHub = false;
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
      this.#userExpandedHub = false;
      this.#expanded = true;
      const defaultDropHeight = snap.dropTargets.length > 2 ? 280 : 244;
      this.#expandedHeight = Math.max(this.#expandedHeight, defaultDropHeight);
    } else if (snap.state === "needs_you") {
      this.#userExpandedHub = false;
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
              ? 288
              : 256
            : first?.actionSummary
              ? 236
              : HUD_EXPANDED_HEIGHT;
        if (!wasExpanded || this.#expandedHeight < minHeight) {
          this.#expandedHeight = minHeight;
        }
      }
    } else if (snap.state === "ambient" || snap.state === "live_pulse") {
      if (snap.worldRadio?.enabled && snap.worldRadio.breakMode?.recalled) {
        this.#expanded = true;
        this.#expandedHeight = Math.max(this.#expandedHeight, 296);
      } else {
        this.#expanded = this.#userExpandedHub;
      }
    } else {
      this.#userExpandedHub = false;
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
    markTransientOverlayWindow(win);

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
    const next = hudResizeCenteredBounds(current, nextSize, workArea);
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

    const resolveDropPolicyOptions = () => {
      const localServerRootDir =
        typeof this.#options.localServerRootDir === "function"
          ? this.#options.localServerRootDir()
          : this.#options.localServerRootDir;
      return {
        homeDir: this.#options.homeDir,
        userDataDir: this.#options.userDataDir,
        localServerRootDir,
        extraBlockedRoots: this.#options.extraBlockedRoots,
        env: this.#options.env,
        platform: this.#platform,
      };
    };

    const validatedFiles: {
      resolvedPath: string;
      filename: string;
      mediaType: string;
      dev: bigint;
      ino: bigint;
    }[] = [];
    let declaredBatchBytes = 0;
    for (const filePath of parsed.data.filePaths) {
      const check = validateDropFilePath(filePath, {
        ...resolveDropPolicyOptions(),
        maxBytes: maxFileBytes,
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
          {
            expectedIdentity: { dev: file.dev, ino: file.ino },
            ...resolveDropPolicyOptions(),
          },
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
    if (target?.terminal && tenantId) {
      windows?.navigate(
        `/t/${encodeURIComponent(tenantId)}/terminal?${new URLSearchParams(target.terminal)}`,
      );
      return;
    }
    if (target?.roomId && tenantId) {
      windows?.navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(target.roomId)}`,
      );
      return;
    }
    if (target?.decisionId || target?.view === "action-center") {
      windows?.navigate(ACTION_CENTER_NAVIGATE_PATH);
      return;
    }
    if (target?.view === "running") {
      windows?.navigate(ACTION_CENTER_RUNNING_NAVIGATE_PATH);
    }
  }

  #openQuickPanel(mode: HudQuickPanelMode = "ask"): void {
    if (this.#options.openQuickPanel) {
      this.#options.openQuickPanel(mode);
      return;
    }
    const ctx = this.#ctx;
    if (!ctx) return;
    try {
      ctx.get<QuickNoteModule>("QuickNote").show(mode);
    } catch {
      // QuickNote module may be absent in isolated test harnesses.
    }
  }

  #buildWorldRadioState(): HudWorldRadioState | undefined {
    if (!this.#ctx) return undefined;
    try {
      const radio = this.#ctx.get<WorldRadioModule>("WorldRadio").state();
      if (!radio.labEnabled) return undefined;
      return {
        enabled: radio.labEnabled,
        playing: radio.playing,
        buffering: radio.buffering,
        muted: radio.muted,
        sourceMode: radio.sourceMode,
        airGapped: radio.airGapped,
        stationId: radio.stationId,
        stationName: radio.stationName,
        city: radio.city,
        countryCode: radio.countryCode,
        localTime: radio.localTime,
        ...(radio.bitrateKbps !== undefined
          ? { bitrateKbps: radio.bitrateKbps }
          : {}),
        ...(radio.icyTitle !== undefined ? { icyTitle: radio.icyTitle } : {}),
        ...(radio.weatherLabel !== undefined
          ? { weatherLabel: radio.weatherLabel }
          : {}),
        ...(radio.breakMode !== undefined
          ? { breakMode: radio.breakMode }
          : {}),
      };
    } catch {
      return undefined;
    }
  }

  #onWorldRadioStateChanged(): void {
    if (!this.#ctx || this.#stopping) return;
    this.#syncVisibilityAndState();
  }

  #handleWorldRadioAction(action: HudWorldRadioAction): void {
    if (this.#options.onWorldRadioAction) {
      this.#options.onWorldRadioAction(action);
      return;
    }
    try {
      this.#ctx
        ?.get<WorldRadioModule>("WorldRadio")
        .dispatchCommand({ action });
    } catch {
      // WorldRadio module may be absent in isolated test harnesses.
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
    return attachAirgapSessionGuard(session.fromPartition(PARTITION));
  }

  get #t() {
    return this.#ctx!.get<LanguageModule>("Language").t;
  }

  #serve(request: Request): Response {
    const url = new URL(request.url);
    if (url.host !== "hud-island") {
      return new Response(null, { status: 404 });
    }
    if (url.pathname === "/geist.woff2") {
      return shellGeistFontResponse();
    }
    if (url.pathname !== "/" && url.pathname !== "") {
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

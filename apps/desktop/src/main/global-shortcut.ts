import { globalShortcut } from "electron";

import {
  DEFAULT_QUICK_ASK_REASONING_EFFORT,
  DEFAULT_QUICK_NOTE_ACCELERATOR,
  DEFAULT_QUICK_PANEL_ACCELERATOR,
  DEFAULT_WORLD_RADIO_NEXT_ACCELERATOR,
  DEFAULT_WORLD_RADIO_TOGGLE_ACCELERATOR,
  isValidReasoningEffortPreference,
  type DesktopGlobalShortcutBindingState,
  type DesktopQuickNoteShortcutPatch,
  type DesktopQuickNoteShortcutState,
} from "../shared/api.js";
import { DEFAULT_POINT_CHAT_ACCELERATOR } from "../shared/point-chat.js";
import { DEFAULT_GLOBAL_DICTATION_ACCELERATOR } from "../shared/global-dictation-api.js";
export { isValidReasoningEffortPreference };
import { validateGlobalDictationShortcut } from "./global-dictation-lingerx/shortcut-policy.js";
import { headlessDisplay } from "./headless.js";
import type { Module, ModuleContext } from "./modules.js";
import type { QuickNoteModule } from "./quick-note.js";
import type { WorldRadioModule } from "./world-radio/index.js";

/** Default global accelerator that opens Quick Note without conflicting with
 * standard OS/browser shortcuts (Finder new folder, Chrome incognito, VS Code
 * new window all claim CommandOrControl+Shift+N). */
export const QUICK_NOTE_ACCELERATOR = DEFAULT_QUICK_NOTE_ACCELERATOR;

/** Default global accelerator that opens the unified Quick Panel in Ask mode
 * without conflicting with macOS Spotlight (Cmd+Space) or IME (Ctrl+Space). */
export const QUICK_PANEL_ACCELERATOR = DEFAULT_QUICK_PANEL_ACCELERATOR;

/** Default global accelerator for roaming to the next World Radio station
 * (registered only while Labs World Radio is enabled). */
export const WORLD_RADIO_NEXT_ACCELERATOR =
  DEFAULT_WORLD_RADIO_NEXT_ACCELERATOR;

/** Default global accelerator for toggling World Radio playback
 * (registered only while Labs World Radio is enabled). */
export const WORLD_RADIO_TOGGLE_ACCELERATOR =
  DEFAULT_WORLD_RADIO_TOGGLE_ACCELERATOR;

/** Default global accelerator for starting/toggling Point & Chat. */
export const POINT_CHAT_ACCELERATOR = DEFAULT_POINT_CHAT_ACCELERATOR;

/** Default global accelerator for system-wide offline Global Dictation
 * (disabled by default until explicitly turned on in Settings). */
export const GLOBAL_DICTATION_ACCELERATOR =
  DEFAULT_GLOBAL_DICTATION_ACCELERATOR;

const MODIFIER_TOKENS = new Set([
  "command",
  "cmd",
  "control",
  "ctrl",
  "commandorcontrol",
  "cmdorctrl",
  "alt",
  "option",
  "altgr",
  "shift",
  "super",
  "meta",
]);

const KEY_TOKEN_RE =
  /^(?:[A-Za-z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Plus|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|Escape|Esc|[-=[\]\\;',./`])$/u;

/** Validates that an Electron global accelerator has at least one primary
 * modifier (not Shift alone) and one non-modifier key so normal typing is
 * never captured globally. */
export function isValidGlobalAccelerator(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || /\s/u.test(trimmed)) return false;
  const parts = trimmed.split("+");
  if (parts.length < 2) return false;
  const key = parts[parts.length - 1]!;
  const modifiers = parts.slice(0, -1);
  if (!KEY_TOKEN_RE.test(key)) return false;
  const seen = new Set<string>();
  let hasPrimaryModifier = false;
  for (const mod of modifiers) {
    const lower = mod.toLowerCase();
    if (!MODIFIER_TOKENS.has(lower) || seen.has(lower)) return false;
    seen.add(lower);
    if (lower !== "shift") hasPrimaryModifier = true;
  }
  return hasPrimaryModifier;
}

function normalizeAcceleratorKey(accelerator: string): string {
  return accelerator
    .trim()
    .split("+")
    .map((part) => part.toLowerCase())
    .join("+");
}

interface ShortcutSlot {
  enabled: boolean;
  accelerator: string;
  readonly defaultAccelerator: string;
  registeredAccelerator: string | undefined;
  conflict: boolean;
}

interface PointChatShortcutTarget extends Module {
  toggle(): void;
  setShortcutRegistrationStatus(registered: boolean, error?: string): void;
}

interface GlobalDictationShortcutTarget extends Module {
  handleShortcutTriggered(): Promise<unknown> | void;
  setShortcutRegistrationStatus(registered: boolean, conflict: boolean): void;
}

// Registers the Desktop's configurable global shortcuts: Quick Panel (unified
// Ask / Dispatch / Note), direct Quick Note capture, and conditional World Radio
// controls (registered strictly while Labs World Radio is enabled).
export class GlobalShortcutModule implements Module {
  readonly name = "GlobalShortcut";
  readonly dependsOn = ["QuickNote"];
  readonly startAfter = ["WorldRadio", "PointChat", "GlobalDictation"];
  #ctx: ModuleContext | undefined;
  readonly #quickNote: ShortcutSlot = {
    enabled: true,
    accelerator: QUICK_NOTE_ACCELERATOR,
    defaultAccelerator: QUICK_NOTE_ACCELERATOR,
    registeredAccelerator: undefined,
    conflict: false,
  };
  readonly #quickPanel: ShortcutSlot = {
    enabled: true,
    accelerator: QUICK_PANEL_ACCELERATOR,
    defaultAccelerator: QUICK_PANEL_ACCELERATOR,
    registeredAccelerator: undefined,
    conflict: false,
  };
  readonly #worldRadioNext: ShortcutSlot = {
    enabled: true,
    accelerator: WORLD_RADIO_NEXT_ACCELERATOR,
    defaultAccelerator: WORLD_RADIO_NEXT_ACCELERATOR,
    registeredAccelerator: undefined,
    conflict: false,
  };
  readonly #worldRadioToggle: ShortcutSlot = {
    enabled: true,
    accelerator: WORLD_RADIO_TOGGLE_ACCELERATOR,
    defaultAccelerator: WORLD_RADIO_TOGGLE_ACCELERATOR,
    registeredAccelerator: undefined,
    conflict: false,
  };
  readonly #pointChat: ShortcutSlot = {
    enabled: true,
    accelerator: POINT_CHAT_ACCELERATOR,
    defaultAccelerator: POINT_CHAT_ACCELERATOR,
    registeredAccelerator: undefined,
    conflict: false,
  };
  readonly #globalDictation: ShortcutSlot = {
    enabled: false,
    accelerator: GLOBAL_DICTATION_ACCELERATOR,
    defaultAccelerator: GLOBAL_DICTATION_ACCELERATOR,
    registeredAccelerator: undefined,
    conflict: false,
  };
  #globalDictationShortcutRejected = false;
  #worldRadioLabEnabled = false;
  #worldRadioCustomized = false;
  #quickAskReasoningEffort = DEFAULT_QUICK_ASK_REASONING_EFFORT;
  readonly #unsubscribe: (() => void)[] = [];
  #moduleSuspended = false;

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#moduleSuspended =
      ctx.config.get().appMode === "gateway" ||
      Boolean(
        ctx.config.get().coreModules?.disabledIds?.includes("quick-capture"),
      );
    const saved = ctx.config.get().shortcuts;
    this.#quickNote.enabled = saved?.quickNoteEnabled ?? true;
    const noteCandidate = saved?.quickNoteAccelerator;
    this.#quickNote.accelerator =
      noteCandidate && isValidGlobalAccelerator(noteCandidate)
        ? noteCandidate
        : QUICK_NOTE_ACCELERATOR;

    this.#quickPanel.enabled = saved?.quickPanelEnabled ?? true;
    const panelCandidate = saved?.quickPanelAccelerator;
    this.#quickPanel.accelerator =
      panelCandidate && isValidGlobalAccelerator(panelCandidate)
        ? panelCandidate
        : QUICK_PANEL_ACCELERATOR;

    this.#worldRadioNext.enabled = saved?.worldRadioNextEnabled ?? true;
    const radioNextCandidate = saved?.worldRadioNextAccelerator;
    this.#worldRadioNext.accelerator =
      radioNextCandidate && isValidGlobalAccelerator(radioNextCandidate)
        ? radioNextCandidate
        : WORLD_RADIO_NEXT_ACCELERATOR;

    this.#worldRadioToggle.enabled = saved?.worldRadioToggleEnabled ?? true;
    const radioToggleCandidate = saved?.worldRadioToggleAccelerator;
    this.#worldRadioToggle.accelerator =
      radioToggleCandidate && isValidGlobalAccelerator(radioToggleCandidate)
        ? radioToggleCandidate
        : WORLD_RADIO_TOGGLE_ACCELERATOR;

    this.#worldRadioCustomized =
      saved?.worldRadioNextEnabled !== undefined ||
      saved?.worldRadioNextAccelerator !== undefined ||
      saved?.worldRadioToggleEnabled !== undefined ||
      saved?.worldRadioToggleAccelerator !== undefined;

    const effortCandidate = saved?.quickAskReasoningEffort;
    this.#quickAskReasoningEffort =
      effortCandidate && isValidReasoningEffortPreference(effortCandidate)
        ? effortCandidate.trim()
        : DEFAULT_QUICK_ASK_REASONING_EFFORT;

    this.#syncPointChatSlotFromConfig();
    this.#syncGlobalDictationSlotFromConfig();

    this.#worldRadioLabEnabled = this.#readWorldRadioLabEnabled();
    this.#unsubscribe.push(
      ctx.bus.on("world-radio.state-changed", (nextState) => {
        if (this.#worldRadioLabEnabled === nextState.labEnabled) return;
        this.#worldRadioLabEnabled = nextState.labEnabled;
        this.#applyRegistrations();
        this.#ctx?.bus.emit("shortcuts.changed");
      }),
    );

    this.#applyRegistrations();
  }

  async stop(): Promise<void> {
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#worldRadioLabEnabled = false;
    this.#unregisterAll();
  }

  worldRadioShortcutsState(): {
    readonly next: DesktopGlobalShortcutBindingState;
    readonly toggle: DesktopGlobalShortcutBindingState;
  } {
    return {
      next: this.#slotState(this.#worldRadioNext),
      toggle: this.#slotState(this.#worldRadioToggle),
    };
  }

  pointChatShortcutState(): DesktopGlobalShortcutBindingState {
    return this.#slotState(this.#pointChat);
  }

  syncPointChatShortcut(): void {
    this.#syncPointChatSlotFromConfig();
    this.#applyRegistrations();
  }

  globalDictationShortcutState(): DesktopGlobalShortcutBindingState {
    return this.#slotState(this.#globalDictation);
  }

  syncGlobalDictationShortcut(): void {
    this.#syncGlobalDictationSlotFromConfig();
    this.#applyRegistrations();
  }

  setModuleSuspended(suspended: boolean): void {
    if (this.#moduleSuspended === suspended) return;
    this.#moduleSuspended = suspended;
    if (suspended) {
      this.#unregisterAll();
    } else {
      this.#applyRegistrations();
    }
    this.#ctx?.bus.emit("shortcuts.changed");
  }

  isModuleSuspended(): boolean {
    return this.#moduleSuspended;
  }

  state(): DesktopQuickNoteShortcutState {
    return {
      ...this.#slotState(this.#quickNote),
      quickPanel: this.#slotState(this.#quickPanel),
      quickAskReasoningEffort: this.#quickAskReasoningEffort,
      ...(this.#worldRadioLabEnabled || this.#worldRadioCustomized
        ? {
            worldRadioNext: this.#slotState(this.#worldRadioNext),
            worldRadioToggle: this.#slotState(this.#worldRadioToggle),
          }
        : {}),
    };
  }

  update(patch: DesktopQuickNoteShortcutPatch): DesktopQuickNoteShortcutState {
    const nextNoteEnabled = patch.enabled ?? this.#quickNote.enabled;
    const nextNoteAccelerator = this.#resolvePatchedAccelerator(
      this.#quickNote,
      patch.accelerator,
    );
    const nextPanelEnabled =
      patch.quickPanel?.enabled ?? this.#quickPanel.enabled;
    const nextPanelAccelerator = this.#resolvePatchedAccelerator(
      this.#quickPanel,
      patch.quickPanel?.accelerator,
    );
    const nextRadioNextEnabled =
      patch.worldRadioNext?.enabled ?? this.#worldRadioNext.enabled;
    const nextRadioNextAccelerator = this.#resolvePatchedAccelerator(
      this.#worldRadioNext,
      patch.worldRadioNext?.accelerator,
    );
    const nextRadioToggleEnabled =
      patch.worldRadioToggle?.enabled ?? this.#worldRadioToggle.enabled;
    const nextRadioToggleAccelerator = this.#resolvePatchedAccelerator(
      this.#worldRadioToggle,
      patch.worldRadioToggle?.accelerator,
    );
    let nextEffort = this.#quickAskReasoningEffort;
    if (patch.quickAskReasoningEffort === null) {
      nextEffort = "default";
    } else if (patch.quickAskReasoningEffort !== undefined) {
      const trimmed = patch.quickAskReasoningEffort.trim();
      if (!isValidReasoningEffortPreference(trimmed)) {
        throw new Error("Invalid Quick Ask reasoning effort preference");
      }
      nextEffort = trimmed;
    }

    this.#quickNote.enabled = nextNoteEnabled;
    this.#quickNote.accelerator = nextNoteAccelerator;
    this.#quickPanel.enabled = nextPanelEnabled;
    this.#quickPanel.accelerator = nextPanelAccelerator;
    this.#worldRadioNext.enabled = nextRadioNextEnabled;
    this.#worldRadioNext.accelerator = nextRadioNextAccelerator;
    this.#worldRadioToggle.enabled = nextRadioToggleEnabled;
    this.#worldRadioToggle.accelerator = nextRadioToggleAccelerator;
    if (
      patch.worldRadioNext !== undefined ||
      patch.worldRadioToggle !== undefined
    ) {
      this.#worldRadioCustomized = true;
    }
    this.#quickAskReasoningEffort = nextEffort;

    this.#ctx?.config.update({
      shortcuts: {
        quickNoteEnabled: this.#quickNote.enabled,
        quickNoteAccelerator: this.#quickNote.accelerator,
        quickPanelEnabled: this.#quickPanel.enabled,
        quickPanelAccelerator: this.#quickPanel.accelerator,
        quickAskReasoningEffort: this.#quickAskReasoningEffort,
        ...(this.#worldRadioCustomized
          ? {
              worldRadioNextEnabled: this.#worldRadioNext.enabled,
              worldRadioNextAccelerator: this.#worldRadioNext.accelerator,
              worldRadioToggleEnabled: this.#worldRadioToggle.enabled,
              worldRadioToggleAccelerator: this.#worldRadioToggle.accelerator,
            }
          : {}),
      },
    });
    this.#applyRegistrations();
    this.#ctx?.bus.emit("shortcuts.changed");
    return this.state();
  }

  #readWorldRadioLabEnabled(): boolean {
    if (!this.#ctx) return false;
    try {
      return this.#ctx.get<WorldRadioModule>("WorldRadio").state().labEnabled;
    } catch {
      return false;
    }
  }

  #dispatchWorldRadio(action: "next" | "toggle"): void {
    if (!this.#ctx || !this.#worldRadioLabEnabled) return;
    try {
      this.#ctx.get<WorldRadioModule>("WorldRadio").dispatchCommand({ action });
    } catch {
      // WorldRadio module may be absent in isolated test harnesses.
    }
  }

  #resolvePatchedAccelerator(
    slot: ShortcutSlot,
    patched: string | null | undefined,
  ): string {
    if (patched === null) return slot.defaultAccelerator;
    if (patched === undefined) return slot.accelerator;
    const trimmed = patched.trim();
    if (!isValidGlobalAccelerator(trimmed)) {
      throw new Error("Invalid global shortcut accelerator");
    }
    return trimmed;
  }

  #slotState(slot: ShortcutSlot): DesktopGlobalShortcutBindingState {
    return {
      enabled: slot.enabled,
      accelerator: slot.accelerator,
      defaultAccelerator: slot.defaultAccelerator,
      registered: slot.registeredAccelerator !== undefined,
      conflict: slot.conflict,
    };
  }

  #unregisterSlot(slot: ShortcutSlot): void {
    if (!slot.registeredAccelerator) return;
    globalShortcut.unregister(slot.registeredAccelerator);
    slot.registeredAccelerator = undefined;
  }

  #optionalPointChat(): PointChatShortcutTarget | undefined {
    if (!this.#ctx) return undefined;
    try {
      return this.#ctx.get<PointChatShortcutTarget>("PointChat");
    } catch {
      return undefined;
    }
  }

  #optionalGlobalDictation(): GlobalDictationShortcutTarget | undefined {
    if (!this.#ctx) return undefined;
    try {
      return this.#ctx.get<GlobalDictationShortcutTarget>("GlobalDictation");
    } catch {
      return undefined;
    }
  }

  #syncPointChatSlotFromConfig(): void {
    const saved = this.#ctx?.config.get().pointChat;
    this.#pointChat.enabled = saved?.enabled ?? true;
    const candidate = saved?.shortcut;
    this.#pointChat.accelerator =
      candidate && isValidGlobalAccelerator(candidate)
        ? candidate
        : POINT_CHAT_ACCELERATOR;
  }

  #syncGlobalDictationSlotFromConfig(): void {
    const saved = this.#ctx?.config.get().globalDictation;
    this.#globalDictation.enabled = saved?.enabled === true;
    this.#globalDictationShortcutRejected = false;
    const candidate = saved?.shortcut;
    if (candidate === undefined) {
      this.#globalDictation.accelerator = GLOBAL_DICTATION_ACCELERATOR;
      return;
    }
    const validated = validateGlobalDictationShortcut(candidate);
    if (validated.ok) {
      this.#globalDictation.accelerator = validated.accelerator;
    } else {
      // Fail-closed: never register a reserved or invalid shortcut from config.
      this.#globalDictation.accelerator = GLOBAL_DICTATION_ACCELERATOR;
      this.#globalDictationShortcutRejected = this.#globalDictation.enabled;
    }
  }

  #unregisterAll(): void {
    this.#unregisterSlot(this.#globalDictation);
    this.#unregisterSlot(this.#pointChat);
    this.#unregisterSlot(this.#worldRadioToggle);
    this.#unregisterSlot(this.#worldRadioNext);
    this.#unregisterSlot(this.#quickPanel);
    this.#unregisterSlot(this.#quickNote);
  }

  #applyRegistrations(): void {
    this.#unregisterAll();
    const pointChat = this.#optionalPointChat();
    const globalDictation = this.#optionalGlobalDictation();
    if (this.#moduleSuspended) {
      pointChat?.setShortcutRegistrationStatus(false);
      globalDictation?.setShortcutRegistrationStatus(false, false);
      return;
    }
    this.#quickNote.conflict = false;
    this.#quickPanel.conflict = false;
    this.#worldRadioNext.conflict = false;
    this.#worldRadioToggle.conflict = false;
    this.#pointChat.conflict = false;
    this.#globalDictation.conflict = false;
    if (headlessDisplay() || !this.#ctx) {
      pointChat?.setShortcutRegistrationStatus(false);
      globalDictation?.setShortcutRegistrationStatus(false, false);
      return;
    }

    const claimed = new Set<string>();
    const claimSlot = (slot: ShortcutSlot, handler: () => void): void => {
      if (!slot.enabled || !this.#ctx) return;
      const key = normalizeAcceleratorKey(slot.accelerator);
      if (claimed.has(key)) {
        slot.conflict = true;
        this.#ctx.log.warn("global_shortcut.unavailable", {
          accelerator: slot.accelerator,
          reason: "duplicate_shortcut",
        });
        return;
      }
      this.#registerSlot(slot, handler);
      if (slot.registeredAccelerator) {
        claimed.add(normalizeAcceleratorKey(slot.registeredAccelerator));
      }
    };

    // Register Quick Note first when enabled so legacy tests and existing
    // Quick Note behavior remain deterministic; if a later slot uses the same
    // accelerator, surface a conflict on the colliding slot rather than
    // silently overwriting it.
    claimSlot(this.#quickNote, () =>
      this.#ctx?.get<QuickNoteModule>("QuickNote").show("note"),
    );

    claimSlot(this.#quickPanel, () => {
      const quickNote = this.#ctx?.get<QuickNoteModule>("QuickNote");
      if (typeof quickNote?.toggle === "function") {
        quickNote.toggle("ask");
      } else {
        quickNote?.show("ask");
      }
    });

    if (pointChat) {
      claimSlot(this.#pointChat, () => pointChat.toggle());
      pointChat.setShortcutRegistrationStatus(
        this.#pointChat.registeredAccelerator !== undefined,
        this.#pointChat.conflict
          ? "Shortcut is unavailable or conflicts with another binding."
          : undefined,
      );
    }

    if (this.#globalDictation.enabled) {
      if (this.#globalDictationShortcutRejected) {
        this.#globalDictation.conflict = true;
        this.#ctx.log.warn("global_shortcut.unavailable", {
          accelerator: this.#globalDictation.accelerator,
          reason: "reserved_shortcut",
        });
      } else {
        claimSlot(this.#globalDictation, () => {
          void globalDictation?.handleShortcutTriggered();
        });
      }
    }
    globalDictation?.setShortcutRegistrationStatus(
      this.#globalDictation.registeredAccelerator !== undefined,
      this.#globalDictation.conflict,
    );

    // Zero global key grabs when Labs World Radio is OFF.
    if (!this.#worldRadioLabEnabled) return;

    claimSlot(this.#worldRadioNext, () => this.#dispatchWorldRadio("next"));
    claimSlot(this.#worldRadioToggle, () => this.#dispatchWorldRadio("toggle"));
  }

  #registerSlot(slot: ShortcutSlot, handler: () => void): void {
    if (!slot.enabled || !this.#ctx) return;
    const accelerator = slot.accelerator;
    try {
      const ok = globalShortcut.register(accelerator, handler);
      if (ok) {
        slot.registeredAccelerator = accelerator;
      } else {
        slot.conflict = true;
        this.#ctx.log.warn("global_shortcut.unavailable", { accelerator });
      }
    } catch (error) {
      // Electron throws for an accelerator it cannot parse; a combination
      // another application already holds returns false. Neither is fatal,
      // and the tray menu still opens the window.
      slot.conflict = true;
      this.#ctx.log.warn("global_shortcut.unavailable", {
        accelerator,
        error: String(error),
      });
    }
  }
}

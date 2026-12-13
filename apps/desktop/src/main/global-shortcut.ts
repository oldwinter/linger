import { globalShortcut } from "electron";

import {
  DEFAULT_QUICK_ASK_REASONING_EFFORT,
  DEFAULT_QUICK_NOTE_ACCELERATOR,
  DEFAULT_QUICK_PANEL_ACCELERATOR,
  isValidReasoningEffortPreference,
  type DesktopGlobalShortcutBindingState,
  type DesktopQuickNoteShortcutPatch,
  type DesktopQuickNoteShortcutState,
} from "../shared/api.js";
export { isValidReasoningEffortPreference };
import { headlessDisplay } from "./headless.js";
import type { Module, ModuleContext } from "./modules.js";
import type { QuickNoteModule } from "./quick-note.js";

/** Default global accelerator that opens Quick Note without conflicting with
 * standard OS/browser shortcuts (Finder new folder, Chrome incognito, VS Code
 * new window all claim CommandOrControl+Shift+N). */
export const QUICK_NOTE_ACCELERATOR = DEFAULT_QUICK_NOTE_ACCELERATOR;

/** Default global accelerator that opens the unified Quick Panel in Ask mode
 * without conflicting with macOS Spotlight (Cmd+Space) or IME (Ctrl+Space). */
export const QUICK_PANEL_ACCELERATOR = DEFAULT_QUICK_PANEL_ACCELERATOR;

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

// Registers the Desktop's configurable global shortcuts: Quick Panel (unified
// Ask / Dispatch / Note) and direct Quick Note capture.
export class GlobalShortcutModule implements Module {
  readonly name = "GlobalShortcut";
  readonly dependsOn = ["QuickNote"];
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
  #quickAskReasoningEffort = DEFAULT_QUICK_ASK_REASONING_EFFORT;
  #moduleSuspended = false;

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#moduleSuspended = Boolean(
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

    const effortCandidate = saved?.quickAskReasoningEffort;
    this.#quickAskReasoningEffort =
      effortCandidate && isValidReasoningEffortPreference(effortCandidate)
        ? effortCandidate.trim()
        : DEFAULT_QUICK_ASK_REASONING_EFFORT;

    this.#applyRegistrations();
  }

  async stop(): Promise<void> {
    this.#unregisterAll();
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
    this.#quickAskReasoningEffort = nextEffort;

    this.#ctx?.config.update({
      shortcuts: {
        quickNoteEnabled: this.#quickNote.enabled,
        quickNoteAccelerator: this.#quickNote.accelerator,
        quickPanelEnabled: this.#quickPanel.enabled,
        quickPanelAccelerator: this.#quickPanel.accelerator,
        quickAskReasoningEffort: this.#quickAskReasoningEffort,
      },
    });
    this.#applyRegistrations();
    this.#ctx?.bus.emit("shortcuts.changed");
    return this.state();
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

  #unregisterAll(): void {
    this.#unregisterSlot(this.#quickPanel);
    this.#unregisterSlot(this.#quickNote);
  }

  #applyRegistrations(): void {
    this.#unregisterAll();
    if (this.#moduleSuspended) return;
    this.#quickNote.conflict = false;
    this.#quickPanel.conflict = false;
    if (headlessDisplay() || !this.#ctx) return;

    // Register Quick Note first when enabled so legacy tests and existing
    // Quick Note behavior remain deterministic; if Quick Panel uses the same
    // accelerator, surface a conflict on the colliding slot rather than
    // silently overwriting it.
    this.#registerSlot(this.#quickNote, () =>
      this.#ctx?.get<QuickNoteModule>("QuickNote").show("note"),
    );

    const collidesWithNote =
      this.#quickPanel.enabled &&
      this.#quickNote.registeredAccelerator !== undefined &&
      normalizeAcceleratorKey(this.#quickPanel.accelerator) ===
        normalizeAcceleratorKey(this.#quickNote.registeredAccelerator);
    if (collidesWithNote) {
      this.#quickPanel.conflict = true;
      this.#ctx.log.warn("global_shortcut.unavailable", {
        accelerator: this.#quickPanel.accelerator,
        reason: "duplicate_shortcut",
      });
      return;
    }

    this.#registerSlot(this.#quickPanel, () => {
      const quickNote = this.#ctx?.get<QuickNoteModule>("QuickNote");
      if (typeof quickNote?.toggle === "function") {
        quickNote.toggle("ask");
      } else {
        quickNote?.show("ask");
      }
    });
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

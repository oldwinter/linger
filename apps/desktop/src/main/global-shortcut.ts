import { globalShortcut } from "electron";

import {
  DEFAULT_QUICK_NOTE_ACCELERATOR,
  type DesktopQuickNoteShortcutPatch,
  type DesktopQuickNoteShortcutState,
} from "../shared/api.js";
import { headlessDisplay } from "./headless.js";
import type { Module, ModuleContext } from "./modules.js";
import type { QuickNoteModule } from "./quick-note.js";

/** Default global accelerator that opens Quick Note without conflicting with
 * standard OS/browser shortcuts (Finder new folder, Chrome incognito, VS Code
 * new window all claim CommandOrControl+Shift+N). */
export const QUICK_NOTE_ACCELERATOR = DEFAULT_QUICK_NOTE_ACCELERATOR;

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

// Opens the tray's New Note window while another application is in front.
export class GlobalShortcutModule implements Module {
  readonly name = "GlobalShortcut";
  readonly dependsOn = ["QuickNote"];
  #ctx: ModuleContext | undefined;
  #enabled = true;
  #accelerator = QUICK_NOTE_ACCELERATOR;
  #registeredAccelerator: string | undefined;
  #conflict = false;

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    const saved = ctx.config.get().shortcuts;
    this.#enabled = saved?.quickNoteEnabled ?? true;
    const candidate = saved?.quickNoteAccelerator;
    this.#accelerator =
      candidate && isValidGlobalAccelerator(candidate)
        ? candidate
        : QUICK_NOTE_ACCELERATOR;
    this.#applyRegistration();
  }

  async stop(): Promise<void> {
    this.#unregisterCurrent();
  }

  state(): DesktopQuickNoteShortcutState {
    return {
      enabled: this.#enabled,
      accelerator: this.#accelerator,
      defaultAccelerator: QUICK_NOTE_ACCELERATOR,
      registered: this.#registeredAccelerator !== undefined,
      conflict: this.#conflict,
    };
  }

  update(patch: DesktopQuickNoteShortcutPatch): DesktopQuickNoteShortcutState {
    if (patch.enabled !== undefined) this.#enabled = patch.enabled;
    if (patch.accelerator === null) {
      this.#accelerator = QUICK_NOTE_ACCELERATOR;
    } else if (patch.accelerator !== undefined) {
      const trimmed = patch.accelerator.trim();
      if (!isValidGlobalAccelerator(trimmed)) {
        throw new Error("Invalid global shortcut accelerator");
      }
      this.#accelerator = trimmed;
    }
    this.#ctx?.config.update({
      shortcuts: {
        quickNoteEnabled: this.#enabled,
        quickNoteAccelerator: this.#accelerator,
      },
    });
    this.#applyRegistration();
    this.#ctx?.bus.emit("shortcuts.changed");
    return this.state();
  }

  #unregisterCurrent(): void {
    if (!this.#registeredAccelerator) return;
    globalShortcut.unregister(this.#registeredAccelerator);
    this.#registeredAccelerator = undefined;
  }

  #applyRegistration(): void {
    this.#unregisterCurrent();
    this.#conflict = false;
    if (!this.#enabled || headlessDisplay() || !this.#ctx) return;
    const accelerator = this.#accelerator;
    try {
      const ok = globalShortcut.register(accelerator, () =>
        this.#ctx?.get<QuickNoteModule>("QuickNote").show(),
      );
      if (ok) {
        this.#registeredAccelerator = accelerator;
      } else {
        this.#conflict = true;
        this.#ctx.log.warn("global_shortcut.unavailable", { accelerator });
      }
    } catch (error) {
      // Electron throws for an accelerator it cannot parse; a combination
      // another application already holds returns false. Neither is fatal,
      // and the tray's New Note item still opens the window.
      this.#conflict = true;
      this.#ctx.log.warn("global_shortcut.unavailable", {
        accelerator,
        error: String(error),
      });
    }
  }
}

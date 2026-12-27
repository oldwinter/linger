import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { DEFAULT_GLOBAL_DICTATION_ACCELERATOR } from "../../shared/global-dictation-api.js";
import {
  GlobalDictationShortcutError,
  RESERVED_GLOBAL_DICTATION_SHORTCUTS,
  assertValidGlobalDictationShortcut,
  isAllowedGlobalDictationShortcut,
  validateGlobalDictationShortcut,
} from "./shortcut-policy.js";

describe("Global Dictation shortcut policy", () => {
  it("accepts the default non-conflicting accelerator and safe custom combos", () => {
    const validAccelerators = [
      DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
      "CommandOrControl+Shift+Space",
      "Alt+Shift+D",
      "CommandOrControl+Alt+K",
      "Control+Alt+F9",
      "Super+Shift+D",
    ];
    for (const acc of validAccelerators) {
      const result = validateGlobalDictationShortcut(acc);
      expect(result.ok, `expected ${acc} to be allowed`).toBe(true);
      expect(isAllowedGlobalDictationShortcut(acc)).toBe(true);
      expect(assertValidGlobalDictationShortcut(acc)).toBe(acc);
    }
  });

  it("refuses system-critical reserved shortcuts fail-closed", () => {
    const reservedCases = [
      "Cmd+Space",
      "Command+Space",
      "Ctrl+Space",
      "Control+Space",
      "CommandOrControl+Space",
      "CmdOrCtrl+Space",
      "Alt+Space",
      "Option+Space",
      "Super+Space",
      "Meta+Space",
      "Cmd+Q",
      "Command+Q",
      "Ctrl+Q",
      "CommandOrControl+Q",
      "Cmd+Shift+Q",
      "Alt+F4",
      "Option+F4",
      "Cmd+Tab",
      "Alt+Tab",
      "CommandOrControl+Tab",
      "Cmd+Control+Q",
      "Super+L",
      "Control+Alt+Delete",
      "Ctrl+Shift+Esc",
      "Control+Shift+Escape",
      "Cmd+C",
      "Ctrl+C",
      "CommandOrControl+C",
      "Cmd+V",
      "Ctrl+V",
      "CommandOrControl+V",
      "Cmd+X",
      "Cmd+A",
      "Cmd+Z",
      "Cmd+W",
      "Cmd+H",
      "Cmd+M",
    ];

    for (const acc of reservedCases) {
      const result = validateGlobalDictationShortcut(acc);
      expect(result.ok, `expected reserved shortcut ${acc} to fail`).toBe(
        false,
      );
      if (!result.ok) {
        expect(result.code).toBe("RESERVED_SHORTCUT");
      }
      expect(() => assertValidGlobalDictationShortcut(acc)).toThrow(
        GlobalDictationShortcutError,
      );
      try {
        assertValidGlobalDictationShortcut(acc);
      } catch (error) {
        expect(error).toBeInstanceOf(GlobalDictationShortcutError);
        expect((error as GlobalDictationShortcutError).code).toBe(
          "RESERVED_SHORTCUT",
        );
      }
    }
  });

  it("rejects malformed, shift-only, duplicate-modifier, and control-char inputs", () => {
    const invalidCases = [
      "",
      "   ",
      "Space",
      "Escape",
      "F12",
      "Shift+D",
      "Shift+Space",
      "Cmd+Command+D",
      "Ctrl+Control+D",
      "Alt+Option+D",
      "Cmd + Alt + D",
      "CommandOrControl+Alt+D\n",
      "CommandOrControl+Alt+D\u0000",
      "UnknownMod+D",
      "CommandOrControl+InvalidKey",
      "CommandOrControl+".repeat(20) + "D",
    ];
    for (const acc of invalidCases) {
      const result = validateGlobalDictationShortcut(acc);
      expect(result.ok, `expected invalid shortcut "${acc}" to fail`).toBe(
        false,
      );
      if (!result.ok) {
        expect(result.code).toBe("INVALID_FORMAT");
      }
    }
  });

  it("property: refuses every reserved signature regardless of case or modifier alias ordering", () => {
    const modifierAliases: Readonly<Record<string, readonly string[]>> = {
      command: ["Cmd", "Command", "CMD", "command"],
      control: ["Ctrl", "Control", "CTRL", "control"],
      alt: ["Alt", "Option", "ALT", "option"],
      shift: ["Shift", "SHIFT"],
      super: ["Super", "Meta", "SUPER"],
    };

    const reservedList = [...RESERVED_GLOBAL_DICTATION_SHORTCUTS];
    fc.assert(
      fc.property(
        fc.constantFrom(...reservedList),
        fc.boolean(),
        fc.integer({ min: 0, max: 100 }),
        (signature, reverseMods, seed) => {
          const parts = signature.split("+");
          const key = parts[parts.length - 1]!;
          const mods = parts.slice(0, -1).map((m, idx) => {
            const choices = modifierAliases[m] ?? [m];
            return choices[(seed + idx) % choices.length]!;
          });
          if (reverseMods) mods.reverse();
          const namedKeys: Readonly<Record<string, string>> = {
            space: "Space",
            tab: "Tab",
            delete: "Delete",
            escape: seed % 2 === 0 ? "Esc" : "Escape",
            f4: "F4",
          };
          const keyVariant = namedKeys[key] ?? key.toUpperCase();
          const candidate = [...mods, keyVariant].join("+");
          const result = validateGlobalDictationShortcut(candidate);
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.code).toBe("RESERVED_SHORTCUT");
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

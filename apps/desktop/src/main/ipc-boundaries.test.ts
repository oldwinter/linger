import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const mainDir = import.meta.dirname;

const ALLOWED_IPC_MAIN_FILES = new Set([
  "desktop-ipc.ts",
  "hud-island.ts",
  "mobile-companion.ts",
  "preview-views.ts",
  "quick-note.ts",
  "setup-window.ts",
  "window-manager.ts",
]);

const ALLOWED_ELECTRON_HOST_FILES = new Set([
  "desktop-ipc.ts",
  "diagnostics-dialogs.ts",
  "global-shortcut.ts",
  "headless.ts",
  "hud-island.ts",
  "index.ts",
  "mobile-companion.ts",
  "preview-views.ts",
  "quick-note.ts",
  "setup-window.ts",
  "shell-theme.ts",
  "tray.ts",
  "voice-window.ts",
  "window-manager.ts",
]);

function runtimeMainFiles(): string[] {
  return readdirSync(mainDir)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .sort();
}

function findUnvettedIpcHandlers(file: string, content: string): string[] {
  if (ALLOWED_IPC_MAIN_FILES.has(file)) return [];
  if (/\bipcMain\.(?:handle|on|once)\s*\(/.test(content)) {
    return [
      `${file}: registers ipcMain handler outside vetted origin-checked IPC modules`,
    ];
  }
  return [];
}

function findUnvettedElectronImports(file: string, content: string): string[] {
  if (ALLOWED_ELECTRON_HOST_FILES.has(file)) return [];
  const lines = content.split("\n");
  const issues: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (
      /^\s*import\s+(?!type\b).*from\s+["']electron["']/.test(line) ||
      /\brequire\(\s*["']electron["']\s*\)/.test(line)
    ) {
      issues.push(
        `${file}:${i + 1}: imports runtime "electron" outside thin Electron host adapters`,
      );
    }
  }
  return issues;
}

describe("desktop main-process IPC and Electron import boundaries", () => {
  it("confines ipcMain handler registration to vetted origin-checked modules", () => {
    const violations: string[] = [];
    for (const file of runtimeMainFiles()) {
      const content = readFileSync(path.join(mainDir, file), "utf8");
      violations.push(...findUnvettedIpcHandlers(file, content));
    }
    expect(violations).toEqual([]);
    expect(
      findUnvettedIpcHandlers(
        "other.ts",
        'ipcMain.handle("x", () => undefined);',
      ),
    ).toHaveLength(1);
  });

  it("keeps runtime electron imports out of pure unit-tested main modules", () => {
    const violations: string[] = [];
    for (const file of runtimeMainFiles()) {
      const content = readFileSync(path.join(mainDir, file), "utf8");
      violations.push(...findUnvettedElectronImports(file, content));
    }
    expect(violations).toEqual([]);
    expect(
      findUnvettedElectronImports(
        "diagnostics.ts",
        'import { app } from "electron";',
      ),
    ).toHaveLength(1);
    expect(
      findUnvettedElectronImports(
        "diagnostics.ts",
        'import type { BrowserWindow } from "electron";',
      ),
    ).toEqual([]);
  });

  it("keeps settingsPatchInput strict and forbids repointing serverUrl from the SPA", () => {
    const content = readFileSync(path.join(mainDir, "desktop-ipc.ts"), "utf8");
    const match =
      /const settingsPatchInput = z\s*\.object\(\{([\s\S]*?)\}\)\s*\.strict\(\)/.exec(
        content,
      );
    expect(match).not.toBeNull();
    expect(match![1]).not.toContain("serverUrl");
  });

  it("registers update guard report and rollback IPC strictly through vetted origin-checked handlers and rejects rollback arguments", () => {
    const content = readFileSync(path.join(mainDir, "desktop-ipc.ts"), "utf8");
    expect(content).toContain("handle(IPC.updateGetGuardReport,");
    expect(content).toContain("handle(IPC.updateRollbackToVersion,");
    const rollbackBlock =
      /handle\(IPC\.updateRollbackToVersion,[\s\S]*?Rollback arguments are not allowed/.exec(
        content,
      );
    expect(rollbackBlock).not.toBeNull();
  });
});

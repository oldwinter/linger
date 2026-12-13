import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { expect, it } from "vitest";

const repository = path.resolve(import.meta.dirname, "..");

// The desktop, its installer and the native supervisor have no console on
// Windows. A console program they start without windowsHide opens a visible
// window; the setup page polls processes, so those windows keep appearing.
const roots = [
  "apps/desktop/src/main",
  "apps/linger-installer/src/server",
  "packages/local-installation/src",
];
const scripts = ["scripts/replace-process.mjs", "scripts/with-local-env.mjs"];
// These never start a process on Windows.
const posixOnly = new Set([
  "apps/desktop/src/main/imsg-rpc.ts",
  "apps/desktop/src/main/imsg-runtime.ts",
  "apps/desktop/src/main/mac-permissions.ts",
  "apps/desktop/src/main/open-url.ts",
  "apps/desktop/src/main/shell-env.ts",
  "apps/desktop/src/main/updater.ts",
  "apps/linger-installer/src/server/platform.ts",
]);

function walkFiles(
  root: string,
  include: (name: string) => boolean,
  found: string[] = [],
): string[] {
  for (const entry of readdirSync(path.join(repository, root), {
    withFileTypes: true,
  })) {
    const relative = `${root}/${entry.name}`;
    if (entry.isDirectory()) {
      walkFiles(relative, include, found);
    } else if (entry.isFile() && include(entry.name)) {
      found.push(relative);
    }
  }
  return found;
}

function sources() {
  const files = [...scripts];
  for (const root of roots) {
    walkFiles(
      root,
      (name) => /\.(?:ts|mjs)$/.test(name) && !/\.test\.ts$/.test(name),
      files,
    );
  }
  return files.filter((file) => !posixOnly.has(file));
}

// The text of each spawn/execFile call, up to its closing parenthesis.
function calls(text: string) {
  const found: string[] = [];
  const pattern = /(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync)\(/g;
  for (const match of text.matchAll(pattern)) {
    let depth = 0;
    let end = match.index;
    for (; end < text.length; end++) {
      if (text[end] === "(") depth++;
      else if (text[end] === ")" && --depth === 0) break;
    }
    found.push(text.slice(match.index, end + 1));
  }
  return found;
}

it("starts every Windows child process without a console window", () => {
  const missing: string[] = [];
  let checked = 0;
  for (const file of sources()) {
    const text = readFileSync(path.join(repository, file), "utf8");
    for (const call of calls(text)) {
      checked++;
      if (!/windowsHide:\s*true/.test(call))
        missing.push(`${file}: ${call.split("\n")[0]}`);
    }
  }
  expect(checked).toBeGreaterThan(5);
  expect(missing).toEqual([]);
});

// Go files under apps/computer/local-daemon that never execute on Windows,
// intentionally open visible GUI/foreground windows, or return builders whose
// callers apply process.Prepare / startInstaller.
const goSpawnExempt = new Set([
  "apps/computer/local-daemon/cmd/linger-computer-launcher/main.go",
  "apps/computer/local-daemon/internal/computercli/setup.go",
  "apps/computer/local-daemon/internal/linger/herdr/client.go",
  "apps/computer/local-daemon/internal/linger/localtools/agent_browser.go",
  "apps/computer/local-daemon/internal/linger/localtools/agent_browser_win.go",
  "apps/computer/local-daemon/internal/linger/localtools/agent_browser_x11.go",
  "apps/computer/local-daemon/internal/linger/localtools/agent_chrome.go",
  "apps/computer/local-daemon/internal/linger/localtools/browser_pairing.go",
  "apps/computer/local-daemon/internal/linger/localtools/client.go",
  "apps/computer/local-daemon/internal/linger/localtools/computer_permission.go",
  "apps/computer/local-daemon/internal/linger/localtools/cua.go",
  "apps/computer/local-daemon/internal/linger/localtools/cua_app_target.go",
  "apps/computer/local-daemon/internal/linger/localtools/cua_mac_apps.go",
  "apps/computer/local-daemon/internal/linger/localtools/cua_service.go",
  "apps/computer/local-daemon/internal/linger/localtools/focus.go",
  "apps/computer/local-daemon/internal/localmodels/tool.go",
  "apps/computer/local-daemon/internal/platform/winupdate/apply_windows.go",
  "apps/computer/local-daemon/internal/selfupdate/stager.go",
  "apps/computer/local-daemon/internal/selfupdate/windows_stager.go",
  "apps/computer/local-daemon/internal/serviceinstall/service.go",
]);

const goSpawnExemptFuncs = new Set([
  // Unix-only interactive PTY OAuth flow uses Setsid/Setctty via startPTYCommand.
  "apps/computer/local-daemon/internal/runtimesetup/oauth_flows.go#startAntigravityPTYOAuth",
]);

const goHiddenSpawnPattern =
  /\b(?:(?:process|proc)\.(?:Prepare|PrepareForeground|Start|StartDirectChild|Run|RunWindowed|RunDirectChild|CombinedOutput)|winprocess\.RunInKillOnCloseJob|hideSubprocessWindow|configureSubprocess|startDetached|startInstaller|prepareScriptLauncher|HideWindow\s*[:=]\s*true|CREATE_NO_WINDOW)\b/;

function goImportAliases(text: string, importPath: string): string[] {
  const escaped = importPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:^|\\s)(?:(\\w+)\\s+)?"${escaped}"`, "gm");
  const aliases: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const alias = match[1] ?? importPath.slice(importPath.lastIndexOf("/") + 1);
    if (alias !== "_" && alias !== ".") aliases.push(alias);
  }
  return aliases;
}

function hasHiddenGoSpawnHelper(fileText: string, blockBody: string): boolean {
  if (goHiddenSpawnPattern.test(blockBody)) return true;
  for (const alias of goImportAliases(
    fileText,
    "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process",
  )) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (
      new RegExp(
        `\\b${escaped}\\.(?:Prepare|PrepareForeground|Start|StartDirectChild|Run|RunWindowed|RunDirectChild|CombinedOutput)\\b`,
      ).test(blockBody)
    ) {
      return true;
    }
  }
  return false;
}

function isNonWindowsGoFile(file: string, text: string): boolean {
  if (
    /(?:_darwin|_linux|_unix|_freebsd|_openbsd|_netbsd|_other)\.go$/.test(file)
  ) {
    return true;
  }
  const header = text.slice(0, 600);
  return /^\/\/go:build\s+.*(?:!windows|\bdarwin\b|\blinux\b|\bunix\b)/m.test(
    header,
  );
}

function goTopLevelBlocks(text: string): { name: string; body: string }[] {
  const lines = text.split("\n");
  const blocks: { name: string; start: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const fnMatch = /^func\s+(?:\([^)]*\)\s+)?(\w+)\s*\(/.exec(lines[i]!);
    if (fnMatch) {
      blocks.push({ name: fnMatch[1]!, start: i });
      continue;
    }
    const varMatch = /^var\s+(\w+)\s*=\s*func\s*\(/.exec(lines[i]!);
    if (varMatch) {
      blocks.push({ name: varMatch[1]!, start: i });
    }
  }
  return blocks.map((block, index) => ({
    name: block.name,
    body: lines
      .slice(block.start, blocks[index + 1]?.start ?? lines.length)
      .join("\n"),
  }));
}

it("starts every Windows Go child process in local-daemon without a console window", () => {
  const goFiles = [
    ...walkFiles(
      "apps/computer/local-daemon/cmd",
      (name) => name.endsWith(".go") && !name.endsWith("_test.go"),
    ),
    ...walkFiles(
      "apps/computer/local-daemon/internal",
      (name) => name.endsWith(".go") && !name.endsWith("_test.go"),
    ),
  ];

  const missing: string[] = [];
  let checked = 0;
  for (const file of goFiles) {
    if (goSpawnExempt.has(file)) continue;
    const text = readFileSync(path.join(repository, file), "utf8");
    if (isNonWindowsGoFile(file, text)) continue;
    if (!/\bexec\.Command(?:Context)?\(/.test(text)) continue;

    for (const block of goTopLevelBlocks(text)) {
      if (!/\bexec\.Command(?:Context)?\(/.test(block.body)) continue;
      const key = `${file}#${block.name}`;
      if (goSpawnExemptFuncs.has(key)) continue;
      checked++;
      if (!hasHiddenGoSpawnHelper(text, block.body)) {
        missing.push(key);
      }
    }
  }

  expect(checked).toBeGreaterThanOrEqual(15);
  expect(missing).toEqual([]);
});

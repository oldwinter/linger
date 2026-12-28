import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  extractPayloadArchive,
  normalizeSafeRelativePath,
} from "../../packaging/win/extract-payload.mjs";

// makensis runs only in the Windows packaging; these check how its script
// stops Linger before files are replaced or removed.
const script = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../packaging/win/installer.nsi",
  ),
  "utf8",
);
const block = (start: string, end: string) => {
  const from = script.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  return script.slice(from, script.indexOf(end, from));
};
const order = (text: string, ...steps: string[]) => {
  let cursor = 0;
  for (const step of steps) {
    const at = text.indexOf(step, cursor);
    expect(
      at,
      `expected "${step}" at or after offset ${cursor}`,
    ).toBeGreaterThanOrEqual(0);
    cursor = at + step.length;
  }
};
const expandUn = (text: string, un: "" | "un.") => {
  const out: string[] = [];
  let active = true;
  let inBranch = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '!if "${UN}" == ""') {
      inBranch = true;
      active = un === "";
    } else if (trimmed === '!if "${UN}" == "un."') {
      inBranch = true;
      active = un === "un.";
    } else if (trimmed === "!else") {
      if (inBranch) active = !active;
    } else if (trimmed === "!endif") {
      inBranch = false;
      active = true;
    } else if (active) {
      out.push(line);
    }
  }
  return out.join("\n").replaceAll("${UN}", un);
};

it("stops an earlier release before an install replaces its files", () => {
  order(
    block('Section "LingerX"', "SectionEnd"),
    "AddSize ${PAYLOAD_UNPACKED_KB}",
    "Call StopEarlierLinger",
    "Call CloseLinger",
    'RMDir /r "$INSTDIR\\resources"',
    'File "${STAGE}\\resources\\runtime\\bin\\node.exe"',
    'File "/oname=$PLUGINSDIR\\extract-payload.mjs" "extract-payload.mjs"',
    "SetCompress off",
    'File "/oname=$PLUGINSDIR\\payload.tar.zst" "payload.tar.zst"',
    "SetCompress auto",
    'nsExec::ExecToLog \'"$INSTDIR\\resources\\runtime\\bin\\node.exe" "$PLUGINSDIR\\extract-payload.mjs"\'',
    'Delete "$PLUGINSDIR\\payload.tar.zst"',
    'FileOpen $0 "${STOP_MARKER}" w',
  );
  expect(script).not.toContain("Programs\\Simplex");
});

it("uses non-solid compression with datablock deduplication so pre-compressed solid zstd payload is stored verbatim", () => {
  expect(script).toMatch(/^SetCompressor (?:zlib|lzma)$/m);
  expect(script).not.toMatch(/^SetCompressor \/SOLID\b/m);
  expect(script).toMatch(/^SetDatablockOptimize on$/m);
  expect(script).not.toMatch(/^SetDatablockOptimize off$/m);
});

it("stores payload.tar.zst uncompressed and verifies SHA-256 via bundled Node 26 extractor", () => {
  const section = block('Section "LingerX"', "SectionEnd");
  expect(section).not.toContain('\n  File /r "${STAGE}\\*"');
  const offStart = section.indexOf("SetCompress off");
  const autoStart = section.indexOf("SetCompress auto");
  expect(offStart).toBeGreaterThan(-1);
  expect(autoStart).toBeGreaterThan(offStart);
  const uncompressedBlock = section.slice(offStart, autoStart);
  expect(uncompressedBlock).toContain(
    'File "/oname=$PLUGINSDIR\\payload.tar.zst" "payload.tar.zst"',
  );
  expect(section).toContain("LINGERX_PAYLOAD_FILE");
  expect(section).toContain("LINGERX_EXTRACT_DEST");
  expect(section).toContain("LINGERX_PAYLOAD_SHA256");
  expect(section).toContain("${PAYLOAD_SHA256}");
  expect(section).toContain('StrCmp $0 "0" payload_extracted');
  expect(section).toContain("Abort");
});

it("extract-payload.mjs unpacks real solid --long=27 .tar.zst with PAX long paths, verifies SHA-256, and rejects traversal", async () => {
  const work = mkdtempSync(path.join(tmpdir(), "linger-win-payload-test-"));
  try {
    const stage = path.join(work, "stage");
    const longNested = path.join(
      "resources",
      "app",
      "dist",
      "installer",
      "native",
      "runtime-win32-x64",
      "runtime",
      "node-services",
      "node_modules",
      "@scope-very-long-package-name",
      "sub-directory-exceeding-one-hundred-characters-in-posix-pax-header",
      "deep-entry.mjs",
    );
    expect(longNested.length).toBeGreaterThan(130);
    mkdirSync(path.join(stage, path.dirname(longNested)), { recursive: true });
    mkdirSync(path.join(stage, "resources/runtime/bin"), { recursive: true });
    writeFileSync(path.join(stage, "LingerX.exe"), "MZ-fake-electron-binary");
    writeFileSync(
      path.join(stage, "resources/runtime/bin/node.exe"),
      "MZ-fake-node-excluded",
    );
    writeFileSync(path.join(stage, longNested), "export const ok = 42;\n");

    const payloadPath = path.join(work, "payload.tar.zst");
    const archivePyDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../packaging",
    );
    execFileSync(
      "python3",
      [
        "-c",
        "import sys; sys.path.insert(0, sys.argv[1]); import archive; archive.tar_zst(sys.argv[2], '.', sys.argv[3], exclude=('resources/runtime/bin/node.exe',))",
        archivePyDir,
        stage,
        payloadPath,
      ],
      { stdio: "pipe" },
    );

    const payloadBytes = readFileSync(payloadPath);
    const digest = createHash("sha256").update(payloadBytes).digest("hex");
    const dest = path.join(work, "installed with spaces \u4e2d\u6587");
    const result = await extractPayloadArchive({
      payloadPath,
      destDir: dest,
      expectedSha256: digest,
      requiredFiles: ["LingerX.exe"],
    });
    expect(result.sha256).toBe(digest);
    expect(result.extractedFiles).toBe(2);
    expect(readFileSync(path.join(dest, "LingerX.exe"), "utf8")).toBe(
      "MZ-fake-electron-binary",
    );
    expect(readFileSync(path.join(dest, longNested), "utf8")).toBe(
      "export const ok = 42;\n",
    );
    expect(existsSync(path.join(dest, "resources/runtime/bin/node.exe"))).toBe(
      false,
    );

    // Rejects SHA-256 mismatch cleanly.
    await expect(
      extractPayloadArchive({
        payloadPath,
        destDir: path.join(work, "bad-sha"),
        expectedSha256: "0".repeat(64),
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);

    // Rejects path traversal and absolute/drive paths.
    expect(() => normalizeSafeRelativePath("../escape.exe")).toThrow(/Unsafe/);
    expect(() => normalizeSafeRelativePath("a/../../escape.exe")).toThrow(
      /Unsafe/,
    );
    expect(() => normalizeSafeRelativePath("C:/Windows/evil.dll")).toThrow(
      /Unsafe/,
    );
    expect(() => normalizeSafeRelativePath("/etc/passwd")).toThrow(/Unsafe/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

it("stops Linger before the uninstall removes it", () => {
  order(
    block('Section "Uninstall"', "SectionEnd"),
    'StrCpy $R0 "${INSTALLER_SCRIPT}"',
    "Call un.StopLinger",
    "Call un.CloseLinger",
    'RMDir /r "$INSTDIR"',
  );
});

it("asks only a release that knows --quit to quit with --keep-services, then runs the stop", () => {
  const stop = block("Function ${UN}StopLinger", "FunctionEnd");
  order(
    stop,
    'IfFileExists "${STOP_MARKER}" 0 stop',
    "ExecWait '\"$INSTDIR\\LingerX.exe\" --quit --keep-services'",
    "stop:",
    "--instance desktop --stop",
  );
});

it("waits for the app to exit only when it was asked to quit", () => {
  const stop = block("Function ${UN}StopLinger", "FunctionEnd");
  order(
    stop,
    "--instance desktop --stop",
    "stopped:",
    'IfFileExists "${STOP_MARKER}" 0 done',
    "Sleep 500",
    "done:",
  );
});

it("stops every earlier release with this release's script", () => {
  const earlier = block("Function StopEarlierLinger", "FunctionEnd");
  // An earlier release's own script may leave its services running.
  expect(earlier).not.toContain("STOP_MARKER");
  order(
    earlier,
    'IfFileExists "$INSTDIR\\LingerX.exe" 0 done',
    "${STAGE}\\resources\\app\\dist\\installer\\installer.js",
    'IfFileExists "$INSTDIR\\resources\\app\\dist\\installer\\distribution.json"',
    'CopyFiles /SILENT "$INSTDIR\\resources\\app\\dist\\installer\\distribution.json" "$PLUGINSDIR"',
    'StrCpy $R0 "$PLUGINSDIR\\stop.mjs"',
    "Call StopLinger",
  );
  expect(script).toContain(
    '!define INSTALLER_SCRIPT "$INSTDIR\\resources\\app\\dist\\installer\\installer.js"',
  );
});

it("stops the services again when Retry follows a running Linger", () => {
  order(
    block("Function ${UN}CloseLinger", "FunctionEnd"),
    "IDRETRY again",
    "again:",
    "Call ${UN}StopLinger",
    "Goto retry",
  );
});

it("reads /update and /relaunch from the command line", () => {
  order(
    block("Function .onInit", "FunctionEnd"),
    "${GetParameters} $0",
    '${GetOptions} $0 "/update" $1',
    "StrCpy $Updating 1",
    '${GetOptions} $0 "/relaunch" $1',
    "StrCpy $Relaunch 1",
  );
  expect(script).toContain('!include "FileFunc.nsh"');
});

it("starts LingerX after an install only when asked to relaunch", () => {
  order(
    block("Function .onInstSuccess", "FunctionEnd"),
    "StrCmp $Relaunch 1 0 done",
    "Exec '\"$INSTDIR\\LingerX.exe\"'",
    "done:",
  );
});

it("shows an update only its progress page while gating welcome and finish behind SkipWhenUpdating", () => {
  order(
    script,
    "!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipWhenUpdating",
    "!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowWelcome",
    "!insertmacro MUI_PAGE_WELCOME",
    "!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowProgress",
    "!insertmacro MUI_PAGE_INSTFILES",
    "!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipWhenUpdating",
    "!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowFinish",
    "!insertmacro MUI_PAGE_FINISH",
  );
  expect(script.match(/!insertmacro MUI_PAGE_/g)).toHaveLength(3);
  expect(script).not.toContain("MUI_PAGE_DIRECTORY");
  expect(
    script.match(/!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipWhenUpdating/g),
  ).toHaveLength(2);
  order(
    block("Function SkipWhenUpdating", "FunctionEnd"),
    "$Updating",
    "Abort",
  );
  order(
    block("Function ShowProgress", "FunctionEnd"),
    "$Updating",
    'MUI_HEADER_TEXT "$(PROGRESS_TITLE_UPDATING)" "$(PROGRESS_SUB_UPDATING)"',
  );
  expect(script).toContain(
    'LangString PROGRESS_SUB_UPDATING ${LANG_ENGLISH} "Updating LingerX to ${VERSION}..."',
  );
  // A custom folder from /D= stays where it is.
  expect(script).toContain(
    'InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"',
  );
});

it("starts the earlier app after a failed update only if no file was replaced", () => {
  order(
    block('Section "LingerX"', "SectionEnd"),
    "Call CloseLinger",
    "StrCpy $Replacing 1",
    'RMDir /r "$INSTDIR\\resources"',
  );
  const failed = block("Function .onInstFailed", "FunctionEnd");
  order(
    failed,
    "StrCmp $Updating 1 0 done",
    "StrCmp $Replacing 1 rerun",
    'IfFileExists "$INSTDIR\\LingerX.exe" 0 rerun',
    "StrCmp $Relaunch 1 0 done",
    "Exec '\"$INSTDIR\\LingerX.exe\"'",
    "rerun:",
    "Run this setup again",
    "$EXEPATH",
    "done:",
  );
});

it("skips --stop during /update after --quit and jumps straight to waiting for LingerX.exe", () => {
  expect(script).toContain("Var ForceFullStop");
  const stopInstall = expandUn(
    block("Function ${UN}StopLinger", "FunctionEnd"),
    "",
  );
  order(
    stopInstall,
    "StrCpy $2 0",
    'IfFileExists "$INSTDIR\\LingerX.exe" 0 done',
    'IfFileExists "${STOP_MARKER}" 0 stop',
    "ExecWait '\"$INSTDIR\\LingerX.exe\" --quit --keep-services'",
    "StrCmp $Updating 1 0 stop",
    "StrCmp $ForceFullStop 1 stop 0",
    "StrCpy $2 1",
    "Goto wait_start",
    "stop:",
    "--instance desktop --stop",
    "stopped:",
    'IfFileExists "${STOP_MARKER}" 0 done',
    "wait_start:",
    "StrCpy $1 0",
    "wait:",
    'Delete "$INSTDIR\\LingerX.exe"',
  );
});

it("falls back once to --stop if LingerX.exe stays locked after /update waits", () => {
  const stopInstall = expandUn(
    block("Function ${UN}StopLinger", "FunctionEnd"),
    "",
  );
  const waitSection = stopInstall.slice(stopInstall.indexOf("wait_start:"));
  order(
    waitSection,
    "wait_start:",
    "wait:",
    'Delete "$INSTDIR\\LingerX.exe"',
    "IntCmp $1 20 wait_expired",
    "Sleep 500",
    "Goto wait",
    "wait_expired:",
    "StrCmp $2 1 0 done",
    "StrCpy $2 0",
    "StrCpy $ForceFullStop 1",
    "Goto stop",
    "done:",
  );
});

it("forces a full --stop on Retry in CloseLinger for installs only", () => {
  const closeRaw = block("Function ${UN}CloseLinger", "FunctionEnd");
  order(
    closeRaw,
    "again:",
    '!if "${UN}" == ""',
    "StrCpy $ForceFullStop 1",
    "!endif",
    "Call ${UN}StopLinger",
    "Goto retry",
  );
  const closeInstall = expandUn(closeRaw, "");
  order(closeInstall, "again:", "StrCpy $ForceFullStop 1", "Call StopLinger");
  const closeUninstall = expandUn(closeRaw, "un.");
  expect(closeUninstall).not.toContain("ForceFullStop");
  order(closeUninstall, "again:", "Call un.StopLinger", "Goto retry");
});

it("probes bundled computer helpers non-destructively before deleting LingerX.exe during StopLinger and CloseLinger", () => {
  const close = block("Function ${UN}CloseLinger", "FunctionEnd");
  order(
    close,
    'FileOpen $3 "${CUA_DRIVER_EXE}" a',
    'FileOpen $3 "${COMPUTER_DAEMON_EXE}" a',
    'Delete "$INSTDIR\\LingerX.exe"',
  );
  expect(close.match(/FileClose \$3/g)).toHaveLength(2);
  expect(close).not.toContain('Delete "${CUA_DRIVER_EXE}"');
  expect(close).not.toContain('Delete "${COMPUTER_DAEMON_EXE}"');
  const stopWait = block("wait:", "IntOp $1 $1 + 1");
  order(
    stopWait,
    'FileOpen $3 "${CUA_DRIVER_EXE}" a',
    'FileOpen $3 "${COMPUTER_DAEMON_EXE}" a',
    'Delete "$INSTDIR\\LingerX.exe"',
  );
  expect(stopWait.match(/FileClose \$3/g)).toHaveLength(2);
  expect(stopWait).not.toContain('Delete "${CUA_DRIVER_EXE}"');
  expect(stopWait).not.toContain('Delete "${COMPUTER_DAEMON_EXE}"');
});

it("always runs --stop for manual overwrite installs and uninstalls", () => {
  const stopRaw = block("Function ${UN}StopLinger", "FunctionEnd");
  // Manual overwrite installs leave $Updating unset, so StrCmp $Updating 1 0 stop
  // branches directly to stop: before setting $2 = 1 or jumping to wait_start.
  const stopInstall = expandUn(stopRaw, "");
  order(
    stopInstall,
    "StrCpy $2 0",
    "ExecWait '\"$INSTDIR\\LingerX.exe\" --quit --keep-services'",
    "StrCmp $Updating 1 0 stop",
    "StrCpy $2 1",
    "Goto wait_start",
    "stop:",
    "--instance desktop --stop",
  );

  // Uninstall excludes the entire /update fast path and fallback labels so
  // un.StopLinger always runs --stop with no unused labels or variables.
  const stopUninstall = expandUn(stopRaw, "un.");
  expect(stopUninstall).not.toContain("$Updating");
  expect(stopUninstall).not.toContain("$ForceFullStop");
  expect(stopUninstall).not.toContain("$2");
  expect(stopUninstall).not.toContain("wait_start");
  expect(stopUninstall).not.toContain("wait_expired");
  order(
    stopUninstall,
    'IfFileExists "${STOP_MARKER}" 0 stop',
    "ExecWait '\"$INSTDIR\\LingerX.exe\" --quit --keep-services'",
    "stop:",
    "--instance desktop --stop",
    "IDRETRY stop",
    "stopped:",
    'IfFileExists "${STOP_MARKER}" 0 done',
    "wait:",
    'Delete "$INSTDIR\\LingerX.exe"',
    "IntCmp $1 20 done",
    "Goto wait",
    "done:",
  );
});

it("detects fresh, upgrade, and same-version reinstall modes in .onInit", () => {
  const init = block("Function .onInit", "FunctionEnd");
  order(
    init,
    'StrCpy $InstallMode "fresh"',
    'IfFileExists "$INSTDIR\\LingerX.exe" detect_current',
    "detect_current:",
    'ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"',
    'StrCmp $0 "$INSTDIR" 0 mark_upgrade_unknown',
    'ReadRegStr $InstalledVersion HKCU "${UNINSTALL_KEY}" "DisplayVersion"',
    'StrCmp $InstalledVersion "${VERSION}" mark_reinstall',
    'StrCpy $InstallMode "upgrade"',
    "mark_reinstall:",
    'StrCpy $InstallMode "reinstall"',
    "mark_upgrade_unknown:",
    'StrCpy $InstalledVersion ""',
    'StrCpy $InstallMode "upgrade"',
  );
});

it("customizes welcome copy, read-only install path, and Install/Update/Reinstall CTA verbs", () => {
  const welcome = block("Function ShowWelcome", "FunctionEnd");
  order(
    welcome,
    "GetDlgItem $0 $HWNDPARENT 1",
    'StrCmp $InstallMode "reinstall" mode_reinstall',
    'StrCmp $InstallMode "upgrade" mode_upgrade',
    'SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:$(WELCOME_TITLE_FRESH)"',
    'SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_FRESH)"',
    'SendMessage $0 ${WM_SETTEXT} 0 "STR:$(WELCOME_BTN_FRESH)"',
    "mode_upgrade:",
    'SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:$(WELCOME_TITLE_UPGRADE)"',
    'SendMessage $0 ${WM_SETTEXT} 0 "STR:$(WELCOME_BTN_UPGRADE)"',
    'StrCmp $InstalledVersion "" upgrade_unknown',
    'SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_UPGRADE)"',
    "upgrade_unknown:",
    'SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_UPGRADE_UNKNOWN)"',
    "mode_reinstall:",
    'SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:$(WELCOME_TITLE_REINSTALL)"',
    'SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_REINSTALL)"',
    'SendMessage $0 ${WM_SETTEXT} 0 "STR:$(WELCOME_BTN_REINSTALL)"',
  );

  // Every welcome text variant displays the read-only $INSTDIR path.
  for (const key of [
    "WELCOME_TEXT_FRESH",
    "WELCOME_TEXT_UPGRADE",
    "WELCOME_TEXT_UPGRADE_UNKNOWN",
    "WELCOME_TEXT_REINSTALL",
  ]) {
    const match = script.match(
      new RegExp(`LangString ${key} \\$\\{LANG_ENGLISH\\} "([^"]+)"`),
    );
    expect(match?.[1]).toContain("$INSTDIR");
  }
});

it("bundles valid 24-bit Linger NSIS bitmaps and stages them with UTF-8 locale includes", () => {
  const winDir = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../packaging/win",
  );
  const readBmpInfo = (filename: string) => {
    const buf = readFileSync(path.join(winDir, filename));
    expect(buf.subarray(0, 2).toString("ascii")).toBe("BM");
    expect(buf.readUInt32LE(14)).toBe(40); // Windows 3.x BITMAPINFOHEADER
    return {
      width: buf.readInt32LE(18),
      height: Math.abs(buf.readInt32LE(22)),
      bpp: buf.readUInt16LE(28),
      compression: buf.readUInt32LE(30),
    };
  };

  expect(readBmpInfo("linger-nsis-sidebar-164x314.bmp")).toEqual({
    width: 164,
    height: 314,
    bpp: 24,
    compression: 0,
  });
  expect(readBmpInfo("linger-nsis-header-150x57.bmp")).toEqual({
    width: 150,
    height: 57,
    bpp: 24,
    compression: 0,
  });

  expect(script).toContain(
    '!define MUI_WELCOMEFINISHPAGE_BITMAP "linger-nsis-sidebar-164x314.bmp"',
  );
  expect(script).toContain(
    '!define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH "AspectFitHeight"',
  );
  expect(script).toContain("!define MUI_HEADERIMAGE");
  expect(script).toContain("!define MUI_HEADERIMAGE_RIGHT");
  expect(script).toContain(
    '!define MUI_HEADERIMAGE_BITMAP "linger-nsis-header-150x57.bmp"',
  );
  expect(script).toContain(
    '!define MUI_HEADERIMAGE_BITMAP_STRETCH "AspectFitHeight"',
  );

  const packager = readFileSync(path.join(winDir, "package.py"), "utf8");
  expect(packager).toContain("linger-nsis-sidebar-164x314.bmp");
  expect(packager).toContain("linger-nsis-header-150x57.bmp");
  expect(packager).toContain("win-installer-zh-CN.nsh");
  expect(packager).toContain('"-INPUTCHARSET", "UTF8"');
});

it("keeps English and SimpChinese NSIS LangStrings and placeholders in 1-to-1 parity", () => {
  const zhPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../i18n/locales/win-installer-zh-CN.nsh",
  );
  const zhScript = readFileSync(zhPath, "utf8");
  const parseLangStrings = (source: string, lang: string) => {
    const entries = new Map<string, string>();
    const re = new RegExp(
      `^LangString\\s+(\\w+)\\s+\\$\\{${lang}\\}\\s+"(.*)"$`,
      "gm",
    );
    for (const match of source.matchAll(re)) {
      entries.set(match[1]!, match[2]!);
    }
    return entries;
  };
  const placeholders = (text: string) =>
    [...text.matchAll(/\$\{VERSION\}|\$INSTDIR|\$InstalledVersion/g)]
      .map((match) => match[0])
      .sort();

  const en = parseLangStrings(script, "LANG_ENGLISH");
  const zh = parseLangStrings(zhScript, "LANG_SIMPCHINESE");
  expect(en.size).toBeGreaterThanOrEqual(20);
  expect([...zh.keys()].sort()).toEqual([...en.keys()].sort());
  for (const [key, enText] of en) {
    expect(placeholders(zh.get(key)!), `placeholders for ${key}`).toEqual(
      placeholders(enText),
    );
  }
});

it("registers and cleans up $INSTDIR\\bin in HKCU user PATH as REG_EXPAND_SZ with WM_SETTINGCHANGE (#1223)", () => {
  const installSection = block('Section "LingerX"', "SectionEnd");
  order(
    installSection,
    'FileOpen $0 "$INSTDIR\\bin\\linger.cmd" w',
    'FileOpen $0 "$INSTDIR\\bin\\lingerx.cmd" w',
    'SetEnvironmentVariable(t "LINGERX_BIN_DIR", t "$INSTDIR\\bin")',
    "DoNotExpandEnvironmentNames",
    "ExpandString",
    'SetEnvironmentVariable(t "LINGERX_BIN_DIR", n)',
    'SendMessageTimeoutW(p 0xffff, i 0x001A, p 0, t "Environment"',
  );

  const uninstallSection = block('Section "Uninstall"', "SectionEnd");
  order(
    uninstallSection,
    'DeleteRegValue HKCU "${RUN_KEY}" "${APP_ID}"',
    'SetEnvironmentVariable(t "LINGERX_BIN_DIR", t "$INSTDIR\\bin")',
    "DoNotExpandEnvironmentNames",
    "ExpandString",
    'SetEnvironmentVariable(t "LINGERX_BIN_DIR", n)',
    'SendMessageTimeoutW(p 0xffff, i 0x001A, p 0, t "Environment"',
  );
});

const NSIS_MAX_STRLEN = 1024;
const NSIS_MAX_STRING_CHARS = NSIS_MAX_STRLEN - 1;
const NSIS_FILEWRITE_MAX_BYTES = NSIS_MAX_STRLEN - 1;
const EXPECTED_CLI_CMD_WRAPPER =
  '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0..\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n';

const truncateNsisString = (value: string): string =>
  value.slice(0, NSIS_MAX_STRING_CHARS);

const parseNsisInt = (raw: string): number => {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  if (/^[+-]?0x[0-9a-f]+$/i.test(trimmed)) {
    return Number.parseInt(trimmed, 16);
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isNaN(parsed) ? 0 : parsed;
};

const isPurePrintableAsciiCrlf = (text: string): boolean => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const isAllowed =
      code === 0x0a || code === 0x0d || (code >= 0x20 && code <= 0x7e);
    if (!isAllowed) return false;
  }
  return true;
};

// Models NSIS 3.09's 1024-byte ANSI/DBCS FileWrite conversion buffer (exec.c)
// on Chinese Windows (CP936): ASCII = 1 byte, BMP non-ASCII/CJK = 2 bytes,
// UTF-16 surrogate pair = 4 bytes, max 1023 encoded bytes + NUL terminator.
const encodeCp936ChunkWithLimit = (
  text: string,
  maxBytes = NSIS_FILEWRITE_MAX_BYTES,
): {
  readonly written: string;
  readonly encodedBytes: number;
  readonly truncated: boolean;
} => {
  let bytes = 0;
  let index = 0;
  let out = "";
  while (index < text.length) {
    const code = text.charCodeAt(index);
    const nextCode = text.charCodeAt(index + 1);
    const isSurrogatePair =
      code >= 0xd800 &&
      code <= 0xdbff &&
      nextCode >= 0xdc00 &&
      nextCode <= 0xdfff;
    const step = isSurrogatePair ? 2 : 1;
    const charBytes = isSurrogatePair ? 4 : code <= 0x7f ? 1 : 2;
    if (bytes + charBytes > maxBytes) {
      return { written: out, encodedBytes: bytes, truncated: true };
    }
    out += text.slice(index, index + step);
    bytes += charBytes;
    index += step;
  }
  return { written: out, encodedBytes: bytes, truncated: false };
};

const isNsisCommentOrEmptyLine = (trimmed: string): boolean =>
  trimmed.length === 0 || trimmed.startsWith(";") || trimmed.startsWith("#");

const getActiveNsisLines = (source: string): string[] => {
  const active: string[] = [];
  for (const rawLine of source.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!isNsisCommentOrEmptyLine(trimmed)) {
      active.push(trimmed);
    }
  }
  return active;
};

const tokenizeNsisLine = (line: string): string[] => {
  const tokens: string[] = [];
  let index = 0;
  while (index < line.length) {
    while (index < line.length && /\s/.test(line[index] ?? "")) {
      index += 1;
    }
    if (index >= line.length) break;
    const ch = line[index];
    if (ch === ";" || ch === "#") break;
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      index += 1;
      const start = index;
      while (index < line.length && line[index] !== quote) {
        index += 1;
      }
      if (index >= line.length) {
        throw new Error(`Unterminated NSIS string literal in line: ${line}`);
      }
      tokens.push(line.slice(start, index));
      index += 1;
    } else {
      const start = index;
      while (index < line.length && !/\s/.test(line[index] ?? "")) {
        index += 1;
      }
      tokens.push(line.slice(start, index));
    }
  }
  return tokens;
};

const expandNsisTemplate = (
  template: string,
  vars: ReadonlyMap<string, string>,
): string => {
  let out = "";
  let index = 0;
  while (index < template.length) {
    const ch = template[index] ?? "";
    if (ch !== "$") {
      out += ch;
      index += 1;
      continue;
    }
    const next = template[index + 1];
    if (next === "$") {
      out += "$";
      index += 2;
    } else if (next === "\\" && template[index + 2] === "r") {
      out += "\r";
      index += 3;
    } else if (next === "\\" && template[index + 2] === "n") {
      out += "\n";
      index += 3;
    } else if (template.startsWith("$INSTDIR", index)) {
      out += vars.get("$INSTDIR") ?? "";
      index += "$INSTDIR".length;
    } else if (next !== undefined && /^[0-9]$/.test(next)) {
      out += vars.get(`$${next}`) ?? "";
      index += 2;
    } else {
      throw new Error(
        `Unsupported NSIS variable/escape at offset ${index} in ${JSON.stringify(template)}`,
      );
    }
  }
  return truncateNsisString(out);
};

interface CompiledNsisBlock {
  readonly instructions: ReadonlyArray<ReadonlyArray<string>>;
  readonly labels: ReadonlyMap<string, number>;
}

const compileNsisBlock = (source: string): CompiledNsisBlock => {
  const instructions: string[][] = [];
  const labels = new Map<string, number>();

  for (const trimmed of getActiveNsisLines(source)) {
    if (trimmed.startsWith("Function ") || trimmed === "FunctionEnd") {
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*:$/.test(trimmed)) {
      labels.set(trimmed.slice(0, -1), instructions.length);
      continue;
    }
    const tokens = tokenizeNsisLine(trimmed);
    if (tokens.length > 0) {
      instructions.push(tokens);
    }
  }
  return { instructions, labels };
};

const parseNsisFunctions = (
  nsisSource: string,
): ReadonlyMap<string, CompiledNsisBlock> => {
  const functions = new Map<string, CompiledNsisBlock>();
  const lines = nsisSource.split(/\r?\n/);
  let currentName: string | null = null;
  let currentBody: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (isNsisCommentOrEmptyLine(trimmed)) continue;
    const fnMatch = /^Function\s+([A-Za-z_.][A-Za-z0-9_.]*)$/.exec(trimmed);
    if (fnMatch?.[1]) {
      currentName = fnMatch[1];
      currentBody = [];
    } else if (trimmed === "FunctionEnd" && currentName !== null) {
      functions.set(currentName, compileNsisBlock(currentBody.join("\n")));
      currentName = null;
      currentBody = [];
    } else if (currentName !== null) {
      currentBody.push(trimmed);
    }
  }
  return functions;
};

const runNsisBlockWithVfs = (options: {
  readonly entryBlock: CompiledNsisBlock;
  readonly functions: ReadonlyMap<string, CompiledNsisBlock>;
  readonly instDir: string;
  readonly initialStack?: readonly string[];
  readonly preOpenedHandles?: ReadonlyMap<string, string>;
  readonly failFileOpenPaths?: ReadonlySet<string>;
  readonly failOnFileWriteCall?: number;
}) => {
  expect(
    options.instDir.length,
    "test $INSTDIR must fit within NSIS_MAX_STRLEN - 1 (1023 chars)",
  ).toBeLessThanOrEqual(NSIS_MAX_STRING_CHARS);

  const sentinelRegs = new Map<string, string>([
    ["$0", "caller-$0"],
    ["$1", "caller-$1"],
    ["$2", "caller-$2"],
    ["$3", "caller-$3"],
    ["$4", "caller-$4"],
    ["$5", "caller-$5"],
    ["$6", "caller-$6"],
    ["$7", "caller-$7"],
    ["$8", "caller-$8"],
  ]);
  const vars = new Map<string, string>(sentinelRegs);
  vars.set("$INSTDIR", truncateNsisString(options.instDir));

  const stack: string[] = [
    "caller-stack-sentinel",
    ...(options.initialStack ?? []),
  ];
  const createdDirs = new Set<string>();
  const files = new Map<string, string>();
  const writeChunks = new Map<string, string[]>();
  const openHandles = new Map<string, string>();
  const detailLogs: string[] = [];
  let nextHandleId = 1;
  let errorFlag = false;
  let fileWriteCallCount = 0;

  if (options.preOpenedHandles) {
    for (const [handleId, filePath] of options.preOpenedHandles) {
      openHandles.set(handleId, filePath);
      files.set(filePath, "");
      writeChunks.set(filePath, []);
    }
  }

  let totalSteps = 0;
  const maxSteps = 200_000;
  const maxCallDepth = 16;

  const executeBlock = (compiled: CompiledNsisBlock, depth: number): void => {
    if (depth > maxCallDepth) {
      throw new Error(`NSIS call depth exceeded ${maxCallDepth}`);
    }

    const resolveJump = (target: string | undefined, pc: number): number => {
      if (target === undefined || target === "" || target === "0") {
        return pc + 1;
      }
      if (/^[+-]\d+$/.test(target)) {
        return pc + Number.parseInt(target, 10);
      }
      const labelTarget = compiled.labels.get(target);
      if (labelTarget === undefined) {
        throw new Error(`Unknown NSIS jump target: ${target}`);
      }
      return labelTarget;
    };

    let pc = 0;
    while (pc < compiled.instructions.length) {
      totalSteps += 1;
      if (totalSteps > maxSteps) {
        throw new Error(
          `NSIS VM exceeded ${maxSteps} steps (possible infinite loop)`,
        );
      }
      const inst = compiled.instructions[pc];
      if (!inst) break;
      const [op, a1, a2, a3, a4] = inst;
      switch (op) {
        case "ClearErrors": {
          errorFlag = false;
          pc += 1;
          break;
        }
        case "SetErrors": {
          errorFlag = true;
          pc += 1;
          break;
        }
        case "IfErrors": {
          if (errorFlag) {
            errorFlag = false;
            pc = resolveJump(a1, pc);
          } else {
            pc = resolveJump(a2, pc);
          }
          break;
        }
        case "Return": {
          return;
        }
        case "DetailPrint": {
          if (a1 === undefined) {
            throw new Error("DetailPrint requires message operand");
          }
          detailLogs.push(expandNsisTemplate(a1, vars));
          pc += 1;
          break;
        }
        case "CreateDirectory": {
          if (a1 === undefined) {
            throw new Error("CreateDirectory requires path operand");
          }
          createdDirs.add(expandNsisTemplate(a1, vars));
          pc += 1;
          break;
        }
        case "FileOpen": {
          if (!a1 || a2 === undefined || !a3) {
            throw new Error("FileOpen requires handle var, path, and mode");
          }
          if (a3 !== "w") {
            throw new Error(`Unsupported FileOpen mode in wrapper VM: ${a3}`);
          }
          const targetPath = expandNsisTemplate(a2, vars);
          const sepIndex = targetPath.lastIndexOf("\\");
          const parentDir = sepIndex >= 0 ? targetPath.slice(0, sepIndex) : "";
          const parentExists =
            parentDir.length === 0 || createdDirs.has(parentDir);
          if (!parentExists || options.failFileOpenPaths?.has(targetPath)) {
            vars.set(a1, "");
            errorFlag = true;
            pc += 1;
            break;
          }
          const handleId = `fh-${nextHandleId}`;
          nextHandleId += 1;
          openHandles.set(handleId, targetPath);
          files.set(targetPath, "");
          writeChunks.set(targetPath, []);
          vars.set(a1, handleId);
          pc += 1;
          break;
        }
        case "FileWrite": {
          if (a1 === undefined || a2 === undefined) {
            throw new Error("FileWrite requires handle and text operands");
          }
          const handleId = expandNsisTemplate(a1, vars);
          const targetPath = openHandles.get(handleId);
          if (targetPath === undefined) {
            errorFlag = true;
            pc += 1;
            break;
          }
          fileWriteCallCount += 1;
          const rawChunk = expandNsisTemplate(a2, vars);
          const encoded = encodeCp936ChunkWithLimit(rawChunk);
          if (
            options.failOnFileWriteCall !== undefined &&
            fileWriteCallCount === options.failOnFileWriteCall
          ) {
            // Simulate a mid-write I/O error leaving partial bytes in the file
            // so missing FileClose+Delete cleanup is immediately detected.
            const partial = encoded.written.slice(
              0,
              Math.min(4, encoded.written.length),
            );
            files.set(targetPath, (files.get(targetPath) ?? "") + partial);
            writeChunks.get(targetPath)?.push(partial);
            errorFlag = true;
            pc += 1;
            break;
          }
          files.set(
            targetPath,
            (files.get(targetPath) ?? "") + encoded.written,
          );
          writeChunks.get(targetPath)?.push(encoded.written);
          pc += 1;
          break;
        }
        case "FileClose": {
          if (a1 === undefined) {
            throw new Error("FileClose requires handle operand");
          }
          const handleId = expandNsisTemplate(a1, vars);
          if (!openHandles.delete(handleId)) {
            throw new Error(
              `FileClose on closed or unknown handle: ${JSON.stringify(handleId)}`,
            );
          }
          pc += 1;
          break;
        }
        case "Delete": {
          if (a1 === undefined) {
            throw new Error("Delete requires path operand");
          }
          const targetPath = expandNsisTemplate(a1, vars);
          for (const openPath of openHandles.values()) {
            if (openPath === targetPath) {
              throw new Error(
                `Delete called while handle is still open for ${JSON.stringify(targetPath)}`,
              );
            }
          }
          if (!files.delete(targetPath)) {
            errorFlag = true;
          }
          writeChunks.delete(targetPath);
          pc += 1;
          break;
        }
        case "Call": {
          if (!a1) throw new Error("Call requires function name");
          const callee = options.functions.get(a1);
          if (!callee) {
            throw new Error(`Unknown NSIS function in Call: ${a1}`);
          }
          executeBlock(callee, depth + 1);
          pc += 1;
          break;
        }
        case "Exch": {
          if (a1 === undefined) {
            if (stack.length < 2) {
              throw new Error("NSIS stack underflow on 0-arg Exch");
            }
            const top = stack.pop();
            const second = stack.pop();
            if (top === undefined || second === undefined) {
              throw new Error("NSIS stack underflow on 0-arg Exch");
            }
            stack.push(top, second);
          } else if (/^\d+$/.test(a1)) {
            const offset = Number.parseInt(a1, 10);
            const targetIndex = stack.length - 1 - offset;
            if (targetIndex < 0 || targetIndex >= stack.length) {
              throw new Error(`NSIS stack underflow on Exch ${offset}`);
            }
            const topIndex = stack.length - 1;
            const topVal = stack[topIndex];
            const otherVal = stack[targetIndex];
            if (topVal === undefined || otherVal === undefined) {
              throw new Error(`NSIS stack underflow on Exch ${offset}`);
            }
            stack[topIndex] = otherVal;
            stack[targetIndex] = topVal;
          } else {
            const top = stack.pop();
            if (top === undefined) {
              throw new Error(`NSIS stack underflow on Exch ${a1}`);
            }
            const prev = vars.get(a1) ?? "";
            vars.set(a1, truncateNsisString(top));
            stack.push(truncateNsisString(prev));
          }
          pc += 1;
          break;
        }
        case "Push": {
          if (a1 === undefined) throw new Error("Push requires operand");
          stack.push(expandNsisTemplate(a1, vars));
          pc += 1;
          break;
        }
        case "Pop": {
          if (!a1) throw new Error("Pop requires register operand");
          const top = stack.pop();
          if (top === undefined) throw new Error("NSIS stack underflow on Pop");
          vars.set(a1, truncateNsisString(top));
          pc += 1;
          break;
        }
        case "StrCpy": {
          if (!a1 || a2 === undefined) {
            throw new Error("StrCpy requires dest and src operands");
          }
          const value = expandNsisTemplate(a2, vars);
          let start = 0;
          if (a4 !== undefined && a4 !== "") {
            const parsedOffset = parseNsisInt(expandNsisTemplate(a4, vars));
            start =
              parsedOffset < 0
                ? Math.max(0, value.length + parsedOffset)
                : parsedOffset;
          }
          let sliced = value.slice(start);
          if (a3 !== undefined && a3 !== "") {
            const parsedMaxLen = parseNsisInt(expandNsisTemplate(a3, vars));
            sliced =
              parsedMaxLen < 0
                ? sliced.slice(0, Math.max(0, sliced.length + parsedMaxLen))
                : sliced.slice(0, parsedMaxLen);
          }
          vars.set(a1, truncateNsisString(sliced));
          pc += 1;
          break;
        }
        case "StrCmp": {
          if (a1 === undefined || a2 === undefined) {
            throw new Error("StrCmp requires two string operands");
          }
          const lhs = expandNsisTemplate(a1, vars);
          const rhs = expandNsisTemplate(a2, vars);
          pc = resolveJump(
            lhs.toLowerCase() === rhs.toLowerCase() ? a3 : a4,
            pc,
          );
          break;
        }
        case "Goto": {
          pc = resolveJump(a1, pc);
          break;
        }
        default:
          throw new Error(`Unsupported NSIS instruction in wrapper VM: ${op}`);
      }
    }
  };

  executeBlock(options.entryBlock, 0);

  return {
    createdDirs,
    files,
    writeChunks,
    openHandles,
    detailLogs,
    errorFlag,
    fileWriteCallCount,
    remainingStack: stack,
    registers: vars,
    sentinelRegs,
  };
};

const extractBatchFileOpenTargets = (nsisSource: string): string[] => {
  const targets: string[] = [];
  for (const trimmed of getActiveNsisLines(nsisSource)) {
    const tokens = tokenizeNsisLine(trimmed);
    const [op, , arg2] = tokens;
    if (op === "FileOpen" && arg2 && /\.(?:cmd|bat)$/i.test(arg2)) {
      targets.push(arg2);
    }
  }
  return targets;
};

const extractCliWrapperCallerBlock = (nsisSource: string): string => {
  const installSection = block('Section "LingerX"', "SectionEnd");
  expect(nsisSource).toContain(installSection);
  const activeLines = getActiveNsisLines(installSection);
  const afterUriHandlerLine =
    'WriteRegStr HKCU "Software\\Classes\\linger\\shell\\open\\command" "" \'"$INSTDIR\\LingerX.exe" -- "%1"\'';
  const startIndex = activeLines.indexOf(afterUriHandlerLine);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  const endIndex = activeLines.findIndex(
    (line, idx) =>
      idx > startIndex &&
      line.startsWith(
        'System::Call \'Kernel32::SetEnvironmentVariable(t "LINGERX_BIN_DIR"',
      ),
  );
  expect(endIndex).toBeGreaterThan(startIndex + 1);
  return activeLines.slice(startIndex + 1, endIndex).join("\n");
};

const expandCmdBatchLine = (
  line: string,
  env: Readonly<Record<string, string>>,
  args: {
    readonly all: string;
    readonly positional: readonly string[];
    readonly wrapperDir: string;
  },
  delayedExpansion: boolean,
): string => {
  const upperEnv = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    upperEnv.set(key.toUpperCase(), value);
  }
  // Phase 1: single-pass %VAR% / %~dp0 / %* / %0-%9 expansion (values
  // substituted from %~dp0 or %* are never re-scanned for %VAR%).
  let afterPercent = "";
  let index = 0;
  while (index < line.length) {
    if (line[index] !== "%") {
      afterPercent += line[index] ?? "";
      index += 1;
      continue;
    }
    const next = line[index + 1];
    if (next === "%") {
      afterPercent += "%";
      index += 2;
    } else if (line.slice(index, index + 5).toLowerCase() === "%~dp0") {
      afterPercent += args.wrapperDir;
      index += 5;
    } else if (next === "*") {
      afterPercent += args.all;
      index += 2;
    } else if (next !== undefined && /^[0-9]$/.test(next)) {
      afterPercent += args.positional[Number.parseInt(next, 10)] ?? "";
      index += 2;
    } else {
      const closing = line.indexOf("%", index + 1);
      if (closing !== -1) {
        const varName = line.slice(index + 1, closing).toUpperCase();
        afterPercent += upperEnv.get(varName) ?? "";
        index = closing + 1;
      } else {
        // cmd.exe strips a lone unclosed "%" in batch scripts.
        index += 1;
      }
    }
  }
  if (!delayedExpansion) {
    return afterPercent;
  }
  // Phase 3: delayed !VAR! expansion runs after %~dp0 and %* substitution when
  // EnableDelayedExpansion is active.
  let out = "";
  let dIndex = 0;
  while (dIndex < afterPercent.length) {
    if (afterPercent[dIndex] !== "!") {
      out += afterPercent[dIndex] ?? "";
      dIndex += 1;
      continue;
    }
    const closing = afterPercent.indexOf("!", dIndex + 1);
    if (closing !== -1) {
      const varName = afterPercent.slice(dIndex + 1, closing).toUpperCase();
      out += upperEnv.get(varName) ?? "";
      dIndex = closing + 1;
    } else {
      // cmd.exe strips a lone "!" when delayed expansion is active.
      dIndex += 1;
    }
  }
  return out;
};

const simulateCmdBatchWrapper = (
  content: string,
  options: {
    readonly delayedExpansionInitiallyOn: boolean;
    readonly wrapperDir: string;
    readonly env: Readonly<Record<string, string>>;
    readonly args: {
      readonly all: string;
      readonly positional: readonly string[];
    };
  },
): {
  readonly commandLine: string;
  readonly delayedExpansionAtInvocation: boolean;
} => {
  expect(content.endsWith("\r\n")).toBe(true);
  const lines = content.split("\r\n").filter((line) => line.trim().length > 0);
  let delayedExpansion = options.delayedExpansionInitiallyOn;
  let commandLine: string | null = null;
  let delayedExpansionAtInvocation = delayedExpansion;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^@?echo\s+off$/i.test(trimmed)) continue;
    const setlocalMatch = /^setlocal(?:\s+([A-Za-z]+))?$/i.exec(trimmed);
    if (setlocalMatch) {
      const mode = setlocalMatch[1]?.toLowerCase();
      if (mode === "disabledelayedexpansion") {
        delayedExpansion = false;
      } else if (mode === "enabledelayedexpansion") {
        delayedExpansion = true;
      }
      continue;
    }
    expect(commandLine, "expected exactly one command line in wrapper").toBe(
      null,
    );
    delayedExpansionAtInvocation = delayedExpansion;
    commandLine = expandCmdBatchLine(
      rawLine,
      options.env,
      { ...options.args, wrapperDir: options.wrapperDir },
      delayedExpansion,
    );
  }
  expect(commandLine).not.toBeNull();
  return {
    commandLine: commandLine ?? "",
    delayedExpansionAtInvocation,
  };
};

it("emits pure-ASCII DisableDelayedExpansion %~dp0 wrappers via WriteCliCmdWrapper with zero orphaned NSIS functions (#2827, #3031)", () => {
  expect(script.indexOf("Function WriteCliCmdWrapper")).toBeGreaterThanOrEqual(
    0,
  );
  expect(script.indexOf("Function WriteCliCmdWrapper")).toBeLessThan(
    script.indexOf('Section "LingerX"'),
  );

  const callerBlock = extractCliWrapperCallerBlock(script);
  expect(extractBatchFileOpenTargets(script)).toEqual([
    "$INSTDIR\\bin\\linger.cmd",
    "$INSTDIR\\bin\\lingerx.cmd",
  ]);
  expect(extractBatchFileOpenTargets(callerBlock)).toEqual([
    "$INSTDIR\\bin\\linger.cmd",
    "$INSTDIR\\bin\\lingerx.cmd",
  ]);

  const wrapperFn = block("Function WriteCliCmdWrapper", "FunctionEnd");
  expect(wrapperFn).not.toContain("$INSTDIR");
  expect(wrapperFn).not.toContain("%%*");
  expect(wrapperFn).not.toMatch(/\bcall\s+"/i);
  order(
    wrapperFn,
    '"@echo off$\\r$\\n"',
    '"setlocal DisableDelayedExpansion$\\r$\\n"',
    "'\"%~dp0..\\resources\\computer\\linger-computer-daemon.exe\" cli %*$\\r$\\n'",
  );

  // Every FileWrite in installer.nsi lives inside WriteCliCmdWrapper so no
  // sibling ANSI batch writer can bypass DisableDelayedExpansion or %~dp0.
  const allFileWrites = getActiveNsisLines(script).filter((line) =>
    /^FileWrite\b/.test(line),
  );
  const wrapperFileWrites = getActiveNsisLines(wrapperFn).filter((line) =>
    /^FileWrite\b/.test(line),
  );
  expect(allFileWrites.length).toBe(3);
  expect(allFileWrites).toEqual(wrapperFileWrites);

  // Verify zero unreferenced NSIS functions (makensis warns on dead functions).
  const builtinCallbacks = new Set([
    ".onInit",
    ".onInstSuccess",
    ".onInstFailed",
  ]);
  const muiCallbacks = new Set<string>();
  const calledFunctions = new Set<string>();
  const definedFunctions = new Set<string>();
  for (const line of getActiveNsisLines(script)) {
    const muiMatch = /^!define\s+MUI_PAGE_CUSTOMFUNCTION_\w+\s+(\S+)$/.exec(
      line,
    );
    if (muiMatch?.[1]) muiCallbacks.add(muiMatch[1]);
    const callMatch = /^Call\s+(\S+)$/.exec(line);
    if (callMatch?.[1]) {
      const target = callMatch[1];
      if (target.includes("${UN}")) {
        calledFunctions.add(target.replace("${UN}", ""));
        calledFunctions.add(target.replace("${UN}", "un."));
      } else {
        calledFunctions.add(target);
      }
    }
    const fnMatch = /^Function\s+(\S+)$/.exec(line);
    if (fnMatch?.[1]) {
      const name = fnMatch[1];
      if (name.includes("${UN}")) {
        definedFunctions.add(name.replace("${UN}", ""));
        definedFunctions.add(name.replace("${UN}", "un."));
      } else {
        definedFunctions.add(name);
      }
    }
  }
  expect(definedFunctions.has("EscapeBatchPath")).toBe(false);
  for (const fnName of definedFunctions) {
    const isReferenced =
      builtinCallbacks.has(fnName) ||
      muiCallbacks.has(fnName) ||
      calledFunctions.has(fnName);
    expect(isReferenced, `NSIS function "${fnName}" must be referenced`).toBe(
      true,
    );
  }
});

it("executes the real installer.nsi CLI wrapper caller block and emits encoding-independent DisableDelayedExpansion wrappers across adversarial paths (#2827, #3031)", () => {
  const functions = parseNsisFunctions(script);
  const wrapperFn = functions.get("WriteCliCmdWrapper");
  expect(wrapperFn).toBeDefined();

  const callerBlock = compileNsisBlock(extractCliWrapperCallerBlock(script));

  const cp936CjkPrefix = `C:\\${"\u4e2d".repeat(180)}\\${"\u6587".repeat(180)}\\${"\u76ee".repeat(150)}`;
  expect(cp936CjkPrefix).toHaveLength(515);
  expect(encodeCp936ChunkWithLimit(cp936CjkPrefix).truncated).toBe(true);

  const maxCallerInstDirChars =
    NSIS_MAX_STRING_CHARS - "\\bin\\lingerx.cmd".length;
  const maxPlainCallerPath = `C:\\${"a".repeat(maxCallerInstDirChars - 3)}`;
  const maxPercentCallerPath = "%".repeat(maxCallerInstDirChars);

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly instDir: string;
  }> = [
    {
      label: "plain path",
      instDir: "C:\\Users\\Alice\\AppData\\Local\\LingerX",
    },
    {
      label: "DelayedExpansion !HIJACK_VAR! install dir",
      instDir: "C:\\Users\\Alice\\dir_!HIJACK_VAR!_inst",
    },
    {
      label: "DelayedExpansion !TEMP! bang install dir",
      instDir: "C:\\Users\\Alice\\dir_!TEMP!_bang",
    },
    {
      label: "literal percent tokens 100%real and %TEMP%",
      instDir: "C:\\Users\\Alice\\dir_100%real_%TEMP%",
    },
    {
      label: "spaces, parens, ampersand, caret, CJK user dir, and %OS%",
      instDir:
        "C:\\Program Files (x86)\\Acme&Co^1\\\u7528\u6237\\dir_cjk_\u6d4b\u8bd5_100%OS%",
    },
    {
      label: "bang, dollar, astral emoji surrogate pair, and %OS%",
      instDir: "C:\\Tools\\!demo$0\\\uD83D\uDD25\\100%OS%",
    },
    {
      label: "CP936 515-char CJK segment (>1023 DBCS bytes) before %OS%",
      instDir: `${cp936CjkPrefix}%OS%`,
    },
    {
      label: "max caller-representable plain path (1007 chars)",
      instDir: maxPlainCallerPath,
    },
    {
      label: "max caller-representable all-percent path (1007 chars)",
      instDir: maxPercentCallerPath,
    },
  ];

  const env = {
    HIJACK_VAR: "PWNED",
    OS: "Windows_NT",
    TEMP: "C:\\Temp",
    USER: "Alice",
  };
  const args = {
    all: '--msg "!HIJACK_VAR!" --env "%TEMP%"',
    positional: ["linger.cmd", "--msg", '"!HIJACK_VAR!"', "--env", '"%TEMP%"'],
  };

  // Sanity-check that the cmd.exe model reproduces the #3031 !HIJACK_VAR!
  // hijack when setlocal DisableDelayedExpansion is omitted.
  const vulnerableSimulation = simulateCmdBatchWrapper(
    '@echo off\r\n"%~dp0..\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n',
    {
      delayedExpansionInitiallyOn: true,
      wrapperDir: "C:\\Users\\Alice\\dir_!HIJACK_VAR!_inst\\bin\\",
      env,
      args,
    },
  );
  expect(vulnerableSimulation.delayedExpansionAtInvocation).toBe(true);
  expect(vulnerableSimulation.commandLine).toBe(
    '"C:\\Users\\Alice\\dir_PWNED_inst\\bin\\..\\resources\\computer\\linger-computer-daemon.exe" cli --msg "PWNED" --env "%TEMP%"',
  );

  // Verify direct WriteCliCmdWrapper invocation restores ALL 9 caller registers ($0-$8),
  // leaves stack depth clean, clears errorFlag, and writes exact pure-ASCII content.
  if (wrapperFn) {
    const directRun = runNsisBlockWithVfs({
      entryBlock: wrapperFn,
      functions,
      instDir: "C:\\unused",
      initialStack: ["fh-direct"],
      preOpenedHandles: new Map([["fh-direct", "direct.cmd"]]),
    });
    expect(directRun.errorFlag).toBe(false);
    expect(directRun.remainingStack).toEqual(["caller-stack-sentinel"]);
    for (const [reg, sentinel] of directRun.sentinelRegs) {
      expect(directRun.registers.get(reg), `direct ${reg}`).toBe(sentinel);
    }
    expect(directRun.files.get("direct.cmd")).toBe(EXPECTED_CLI_CMD_WRAPPER);
  }

  for (const testCase of cases) {
    const run = runNsisBlockWithVfs({
      entryBlock: callerBlock,
      functions,
      instDir: testCase.instDir,
    });

    const expectedBinDir = `${testCase.instDir}\\bin`;
    expect(run.errorFlag, `${testCase.label} errorFlag`).toBe(false);
    expect(
      run.createdDirs.has(expectedBinDir),
      `${testCase.label} bin dir`,
    ).toBe(true);
    expect(run.openHandles.size, `${testCase.label} closed handles`).toBe(0);
    expect(run.remainingStack, `${testCase.label} stack hygiene`).toEqual([
      "caller-stack-sentinel",
    ]);
    for (const reg of ["$2", "$3", "$4", "$5", "$6", "$7", "$8"]) {
      expect(run.registers.get(reg), `${testCase.label} preserves ${reg}`).toBe(
        run.sentinelRegs.get(reg),
      );
    }

    const expectedWrapperPaths = [
      `${expectedBinDir}\\linger.cmd`,
      `${expectedBinDir}\\lingerx.cmd`,
    ];
    expect([...run.files.keys()], `${testCase.label} written wrappers`).toEqual(
      expectedWrapperPaths,
    );

    for (const wrapperPath of expectedWrapperPaths) {
      const actualContent = run.files.get(wrapperPath) ?? "";
      expect(actualContent, `${testCase.label} (${wrapperPath})`).toBe(
        EXPECTED_CLI_CMD_WRAPPER,
      );
      expect(
        isPurePrintableAsciiCrlf(actualContent),
        `${testCase.label} (${wrapperPath}) is pure 7-bit ASCII`,
      ).toBe(true);
      expect(
        actualContent.includes(testCase.instDir),
        `${testCase.label} (${wrapperPath}) does not hardcode $INSTDIR`,
      ).toBe(false);

      const chunks = run.writeChunks.get(wrapperPath) ?? [];
      for (const chunk of chunks) {
        expect(isPurePrintableAsciiCrlf(chunk)).toBe(true);
        const encoded = encodeCp936ChunkWithLimit(chunk);
        expect(encoded.truncated).toBe(false);
        expect(encoded.encodedBytes).toBeLessThanOrEqual(128);
      }

      const sim = simulateCmdBatchWrapper(actualContent, {
        delayedExpansionInitiallyOn: true,
        wrapperDir: `${expectedBinDir}\\`,
        env,
        args,
      });
      expect(sim.delayedExpansionAtInvocation).toBe(false);
      expect(
        sim.commandLine,
        `${testCase.label} cmd.exe expansion (${wrapperPath})`,
      ).toBe(
        `"${expectedBinDir}\\..\\resources\\computer\\linger-computer-daemon.exe" cli --msg "!HIJACK_VAR!" --env "%TEMP%"`,
      );
    }
  }
});

it("cleans up partial CLI wrappers and sets the NSIS error flag on FileOpen or mid-stream FileWrite failures (#2827, #3031)", () => {
  const functions = parseNsisFunctions(script);
  const callerBlock = compileNsisBlock(extractCliWrapperCallerBlock(script));
  const instDir = `C:\\Users\\Alice\\${"\u4e2d".repeat(140)}\\dir_100%OS%_test`;
  const lingerCmd = `${instDir}\\bin\\linger.cmd`;
  const lingerxCmd = `${instDir}\\bin\\lingerx.cmd`;

  // Baseline succeeds and tells us the total FileWrite count across both wrappers.
  const baseline = runNsisBlockWithVfs({
    entryBlock: callerBlock,
    functions,
    instDir,
  });
  expect(baseline.errorFlag).toBe(false);
  expect(baseline.fileWriteCallCount).toBe(6);
  const writesPerWrapper = baseline.fileWriteCallCount / 2;

  // 1. Simulated FileOpen failure on linger.cmd: no partial linger.cmd, lingerx.cmd intact, errorFlag set.
  const openFailLinger = runNsisBlockWithVfs({
    entryBlock: callerBlock,
    functions,
    instDir,
    failFileOpenPaths: new Set([lingerCmd]),
  });
  expect(openFailLinger.errorFlag).toBe(true);
  expect(openFailLinger.openHandles.size).toBe(0);
  expect(openFailLinger.remainingStack).toEqual(["caller-stack-sentinel"]);
  expect(openFailLinger.files.has(lingerCmd)).toBe(false);
  expect(openFailLinger.files.get(lingerxCmd)).toBe(EXPECTED_CLI_CMD_WRAPPER);

  // 2. Simulated FileOpen failure on lingerx.cmd: linger.cmd intact, no lingerx.cmd, errorFlag set.
  const openFailLingerx = runNsisBlockWithVfs({
    entryBlock: callerBlock,
    functions,
    instDir,
    failFileOpenPaths: new Set([lingerxCmd]),
  });
  expect(openFailLingerx.errorFlag).toBe(true);
  expect(openFailLingerx.openHandles.size).toBe(0);
  expect(openFailLingerx.remainingStack).toEqual(["caller-stack-sentinel"]);
  expect(openFailLingerx.files.get(lingerCmd)).toBe(EXPECTED_CLI_CMD_WRAPPER);
  expect(openFailLingerx.files.has(lingerxCmd)).toBe(false);

  // 3. Simulated mid-stream FileWrite failures at EVERY write site of linger.cmd
  //    (@echo off, setlocal DisableDelayedExpansion, daemon invocation line):
  //    partial file must be closed and deleted, errorFlag set, stack clean, lingerx.cmd intact.
  for (let failAt = 1; failAt <= writesPerWrapper; failAt += 1) {
    const writeFail = runNsisBlockWithVfs({
      entryBlock: callerBlock,
      functions,
      instDir,
      failOnFileWriteCall: failAt,
    });
    expect(writeFail.errorFlag, `linger.cmd write #${failAt} errorFlag`).toBe(
      true,
    );
    expect(
      writeFail.openHandles.size,
      `linger.cmd write #${failAt} handles`,
    ).toBe(0);
    expect(
      writeFail.remainingStack,
      `linger.cmd write #${failAt} stack`,
    ).toEqual(["caller-stack-sentinel"]);
    expect(
      writeFail.files.has(lingerCmd),
      `linger.cmd write #${failAt} partial wrapper deleted`,
    ).toBe(false);
    expect(
      writeFail.files.get(lingerxCmd),
      `linger.cmd write #${failAt} sibling wrapper intact`,
    ).toBe(EXPECTED_CLI_CMD_WRAPPER);
    expect(
      writeFail.detailLogs.some((msg) => msg.includes("linger.cmd")),
      `linger.cmd write #${failAt} DetailPrint`,
    ).toBe(true);
  }

  // 4. Simulated mid-stream FileWrite failure at EVERY write site of lingerx.cmd:
  //    linger.cmd intact, partial lingerx.cmd closed and deleted, errorFlag set.
  for (
    let failAt = writesPerWrapper + 1;
    failAt <= writesPerWrapper * 2;
    failAt += 1
  ) {
    const writeFailLingerx = runNsisBlockWithVfs({
      entryBlock: callerBlock,
      functions,
      instDir,
      failOnFileWriteCall: failAt,
    });
    expect(
      writeFailLingerx.errorFlag,
      `lingerx.cmd write #${failAt} errorFlag`,
    ).toBe(true);
    expect(
      writeFailLingerx.openHandles.size,
      `lingerx.cmd write #${failAt} handles`,
    ).toBe(0);
    expect(
      writeFailLingerx.remainingStack,
      `lingerx.cmd write #${failAt} stack`,
    ).toEqual(["caller-stack-sentinel"]);
    expect(
      writeFailLingerx.files.get(lingerCmd),
      `lingerx.cmd write #${failAt} sibling wrapper intact`,
    ).toBe(EXPECTED_CLI_CMD_WRAPPER);
    expect(
      writeFailLingerx.files.has(lingerxCmd),
      `lingerx.cmd write #${failAt} partial wrapper deleted`,
    ).toBe(false);
    expect(
      writeFailLingerx.detailLogs.some((msg) => msg.includes("lingerx.cmd")),
      `lingerx.cmd write #${failAt} DetailPrint`,
    ).toBe(true);
  }
});

describe("real Windows cmd.exe CLI wrapper execution (#3031)", () => {
  interface ProbeRecord {
    readonly execPath: string;
    readonly argv: readonly string[];
  }

  const normalizeWinPath = (filePath: string): string =>
    realpathSync.native(filePath).toLowerCase();

  const mergeWinEnv = (
    overrides: Readonly<Record<string, string>>,
  ): NodeJS.ProcessEnv => {
    const merged: NodeJS.ProcessEnv = {};
    const overrideUpper = new Set(
      Object.keys(overrides).map((key) => key.toUpperCase()),
    );
    for (const [key, value] of Object.entries(process.env)) {
      if (!overrideUpper.has(key.toUpperCase())) {
        merged[key] = value;
      }
    }
    for (const [key, value] of Object.entries(overrides)) {
      merged[key] = value;
    }
    return merged;
  };

  const getCurrentPath = (): string => {
    for (const [key, value] of Object.entries(process.env)) {
      if (key.toUpperCase() === "PATH" && typeof value === "string") {
        return value;
      }
    }
    return "";
  };

  // Always copy (never hardlink) so real and decoy binaries have distinct NTFS
  // MFT entries and realpathSync.native never collapses them to node.exe.
  const stageFakeDaemonExe = (targetPath: string): void => {
    copyFileSync(process.execPath, targetPath);
  };

  const createProbeWorkspace = () => {
    const work = mkdtempSync(path.join(tmpdir(), "linger-win-cmd-3031-"));
    const probeCwd = path.join(work, "probe-cwd");
    mkdirSync(probeCwd, { recursive: true });
    writeFileSync(
      path.join(probeCwd, "package.json"),
      '{"type":"commonjs"}\n',
      "utf8",
    );
    writeFileSync(
      path.join(probeCwd, "cli"),
      [
        'const fs = require("node:fs");',
        "const outFile = process.env.LINGER_TEST_PROBE_OUT;",
        "if (!outFile) process.exit(97);",
        "fs.writeFileSync(",
        "  outFile,",
        "  JSON.stringify({ execPath: process.execPath, argv: process.argv.slice(2) }),",
        '  "utf8",',
        ");",
        'const exitIdx = process.argv.indexOf("--exit-code");',
        "if (exitIdx !== -1) {",
        '  const code = Number.parseInt(process.argv[exitIdx + 1] ?? "1", 10);',
        "  process.exit(Number.isNaN(code) ? 1 : code);",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const probeOut = path.join(probeCwd, "probe-out.json");

    const functions = parseNsisFunctions(script);
    const callerBlock = compileNsisBlock(extractCliWrapperCallerBlock(script));
    const generated = runNsisBlockWithVfs({
      entryBlock: callerBlock,
      functions,
      instDir: "C:\\LingerX",
    });
    expect(generated.errorFlag).toBe(false);
    const lingerCmdContent = generated.files.get(
      "C:\\LingerX\\bin\\linger.cmd",
    );
    const lingerxCmdContent = generated.files.get(
      "C:\\LingerX\\bin\\lingerx.cmd",
    );
    expect(lingerCmdContent).toBe(EXPECTED_CLI_CMD_WRAPPER);
    expect(lingerxCmdContent).toBe(EXPECTED_CLI_CMD_WRAPPER);

    const installAt = (dirName: string) => {
      const instDir = path.join(work, dirName);
      const binDir = path.join(instDir, "bin");
      const daemonDir = path.join(instDir, "resources", "computer");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(daemonDir, { recursive: true });
      const daemonExe = path.join(daemonDir, "linger-computer-daemon.exe");
      stageFakeDaemonExe(daemonExe);
      writeFileSync(
        path.join(binDir, "linger.cmd"),
        lingerCmdContent ?? "",
        "ascii",
      );
      writeFileSync(
        path.join(binDir, "lingerx.cmd"),
        lingerxCmdContent ?? "",
        "ascii",
      );
      return { instDir, binDir, daemonExe };
    };

    const readProbe = (): ProbeRecord => {
      const parsed: unknown = JSON.parse(readFileSync(probeOut, "utf8"));
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("execPath" in parsed) ||
        typeof parsed.execPath !== "string" ||
        !("argv" in parsed) ||
        !Array.isArray(parsed.argv) ||
        !parsed.argv.every((item): item is string => typeof item === "string")
      ) {
        throw new Error(`Unexpected probe payload: ${JSON.stringify(parsed)}`);
      }
      return { execPath: parsed.execPath, argv: parsed.argv };
    };

    const clearProbe = (): void => {
      rmSync(probeOut, { force: true });
    };

    return {
      work,
      probeCwd,
      probeOut,
      installAt,
      readProbe,
      clearProbe,
      cleanup: () => rmSync(work, { recursive: true, force: true }),
    };
  };

  it.runIf(process.platform === "win32")(
    "blocks !VAR! DelayedExpansion binary hijack under cmd.exe /d /v:on for both linger.cmd and lingerx.cmd",
    () => {
      const ws = createProbeWorkspace();
      try {
        const realInst = ws.installAt("dir_!HIJACK_VAR!_inst");
        const decoyInst = ws.installAt("dir_PWNED_inst");
        const env = mergeWinEnv({
          HIJACK_VAR: "PWNED",
          LINGER_TEST_PROBE_OUT: ws.probeOut,
          PATH: `${realInst.binDir};${getCurrentPath()}`,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        });

        for (const cmdName of ["linger", "lingerx"] as const) {
          ws.clearProbe();
          const res = spawnSync(
            "cmd.exe",
            ["/d", "/v:on", "/c", `${cmdName} --version`],
            {
              cwd: ws.probeCwd,
              env,
              encoding: "utf8",
              windowsHide: true,
            },
          );
          expect(res.error).toBeUndefined();
          expect(res.status, `${cmdName} stderr: ${res.stderr}`).toBe(0);
          const probe = ws.readProbe();
          expect(normalizeWinPath(probe.execPath)).toBe(
            normalizeWinPath(realInst.daemonExe),
          );
          expect(normalizeWinPath(probe.execPath)).not.toBe(
            normalizeWinPath(decoyInst.daemonExe),
          );
          expect(probe.argv).toEqual(["--version"]);
        }
      } finally {
        ws.cleanup();
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "runs from a parent .bat with EnableDelayedExpansion, propagates exit codes (0, 2, 6), and preserves caller delayed expansion",
    () => {
      const ws = createProbeWorkspace();
      try {
        const inst = ws.installAt("dir_!TEMP!_bang");
        const env = mergeWinEnv({
          LINGER_TEST_PROBE_OUT: ws.probeOut,
          PATH: `${inst.binDir};${getCurrentPath()}`,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        });

        const parentBat = path.join(ws.probeCwd, "parent-delayed.bat");
        writeFileSync(
          parentBat,
          [
            "@echo off",
            "setlocal EnableDelayedExpansion",
            'set "CALLER_VAR=PRESERVED"',
            "call linger --version",
            'set "RC_ZERO=!ERRORLEVEL!"',
            "call linger --exit-code 6",
            'set "RC_SIX=!ERRORLEVEL!"',
            "call lingerx --exit-code 2",
            'set "RC_TWO=!ERRORLEVEL!"',
            "echo RC_ZERO=!RC_ZERO! RC_SIX=!RC_SIX! RC_TWO=!RC_TWO! CALLER=!CALLER_VAR!",
            "",
          ].join("\r\n"),
          "ascii",
        );

        const res = spawnSync("cmd.exe", ["/d", "/c", parentBat], {
          cwd: ws.probeCwd,
          env,
          encoding: "utf8",
          windowsHide: true,
        });
        expect(res.error).toBeUndefined();
        expect(res.status, `stderr: ${res.stderr}`).toBe(0);
        expect(res.stdout).toMatch(
          /RC_ZERO=0 RC_SIX=6 RC_TWO=2 CALLER=PRESERVED/,
        );
        expect(normalizeWinPath(ws.readProbe().execPath)).toBe(
          normalizeWinPath(inst.daemonExe),
        );

        // Direct invocation must also propagate real exit codes (0, 2, 6) even
        // when an explicit ERRORLEVEL env var tries to shadow %ERRORLEVEL%.
        for (const expectedCode of [0, 2, 6] as const) {
          ws.clearProbe();
          const directRes = spawnSync(
            "cmd.exe",
            ["/d", "/c", `linger --exit-code ${expectedCode}`],
            {
              cwd: ws.probeCwd,
              env: mergeWinEnv({
                ERRORLEVEL: expectedCode === 0 ? "99" : "0",
                LINGER_TEST_PROBE_OUT: ws.probeOut,
                PATH: `${inst.binDir};${getCurrentPath()}`,
                PATHEXT: ".COM;.EXE;.BAT;.CMD",
              }),
              encoding: "utf8",
              windowsHide: true,
            },
          );
          expect(directRes.error).toBeUndefined();
          expect(
            directRes.status,
            `direct exit code ${expectedCode} stderr: ${directRes.stderr}`,
          ).toBe(expectedCode);
          expect(normalizeWinPath(ws.readProbe().execPath)).toBe(
            normalizeWinPath(inst.daemonExe),
          );
        }
      } finally {
        ws.cleanup();
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "preserves literal % in install dir and forwards literal !HIJACK_VAR! and %TEMP% arguments verbatim",
    () => {
      const ws = createProbeWorkspace();
      try {
        const inst = ws.installAt("dir_100%real_%TEMP%");
        const env = mergeWinEnv({
          HIJACK_VAR: "PWNED",
          LINGER_TEST_PROBE_OUT: ws.probeOut,
          PATH: `${inst.binDir};${getCurrentPath()}`,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        });

        const callerNoDelay = path.join(ws.probeCwd, "caller-pct.bat");
        writeFileSync(
          callerNoDelay,
          [
            "@echo off",
            "setlocal DisableDelayedExpansion",
            'linger --bang "!HIJACK_VAR!" --env "%%TEMP%%" --pct "100%%"',
            "",
          ].join("\r\n"),
          "ascii",
        );
        ws.clearProbe();
        const resNoDelay = spawnSync("cmd.exe", ["/d", "/c", callerNoDelay], {
          cwd: ws.probeCwd,
          env,
          encoding: "utf8",
          windowsHide: true,
        });
        expect(resNoDelay.error).toBeUndefined();
        expect(resNoDelay.status, `stderr: ${resNoDelay.stderr}`).toBe(0);
        const probeNoDelay = ws.readProbe();
        expect(normalizeWinPath(probeNoDelay.execPath)).toBe(
          normalizeWinPath(inst.daemonExe),
        );
        expect(probeNoDelay.argv).toEqual([
          "--bang",
          "!HIJACK_VAR!",
          "--env",
          "%TEMP%",
          "--pct",
          "100%",
        ]);

        // Enter linger.cmd with DelayedExpansion ON and literal !HIJACK_VAR! + %TEMP% in %*.
        // Wrap the direct batch transfer in a parenthesized block because cmd.exe
        // skips Phase 5 delayed expansion on a naked top-level batch call; the
        // parentheses force caller-side !ARG_BANG! -> !HIJACK_VAR! and !ARG_PCT! -> %TEMP%
        // BEFORE entering linger.cmd, proving linger.cmd's DisableDelayedExpansion
        // blocks a second expansion pass.
        const callerDelayed = path.join(ws.probeCwd, "caller-delayed-arg.bat");
        writeFileSync(
          callerDelayed,
          [
            "@echo off",
            "setlocal DisableDelayedExpansion",
            'set "ARG_BANG=!HIJACK_VAR!"',
            'set "ARG_PCT=%%TEMP%%"',
            "setlocal EnableDelayedExpansion",
            "(",
            '  linger --bang "!ARG_BANG!" --env "!ARG_PCT!"',
            ")",
            "",
          ].join("\r\n"),
          "ascii",
        );
        ws.clearProbe();
        const resDelayed = spawnSync(
          "cmd.exe",
          ["/d", "/v:on", "/c", callerDelayed],
          {
            cwd: ws.probeCwd,
            env,
            encoding: "utf8",
            windowsHide: true,
          },
        );
        expect(resDelayed.error).toBeUndefined();
        expect(resDelayed.status, `stderr: ${resDelayed.stderr}`).toBe(0);
        const probeDelayed = ws.readProbe();
        expect(normalizeWinPath(probeDelayed.execPath)).toBe(
          normalizeWinPath(inst.daemonExe),
        );
        expect(probeDelayed.argv).toEqual([
          "--bang",
          "!HIJACK_VAR!",
          "--env",
          "%TEMP%",
        ]);

        // Also test `call linger` under EnableDelayedExpansion (which runs Phase 5
        // in the caller before invoking linger.cmd and returns control afterward).
        const callerCallDelayed = path.join(
          ws.probeCwd,
          "caller-call-delayed-arg.bat",
        );
        writeFileSync(
          callerCallDelayed,
          [
            "@echo off",
            "setlocal DisableDelayedExpansion",
            'set "ARG_BANG=!HIJACK_VAR!"',
            "setlocal EnableDelayedExpansion",
            'call linger --bang "!ARG_BANG!" --env "%%%%TEMP%%%%"',
            "",
          ].join("\r\n"),
          "ascii",
        );
        ws.clearProbe();
        const resCallDelayed = spawnSync(
          "cmd.exe",
          ["/d", "/v:on", "/c", callerCallDelayed],
          {
            cwd: ws.probeCwd,
            env,
            encoding: "utf8",
            windowsHide: true,
          },
        );
        expect(resCallDelayed.error).toBeUndefined();
        expect(resCallDelayed.status, `stderr: ${resCallDelayed.stderr}`).toBe(
          0,
        );
        const probeCallDelayed = ws.readProbe();
        expect(normalizeWinPath(probeCallDelayed.execPath)).toBe(
          normalizeWinPath(inst.daemonExe),
        );
        expect(probeCallDelayed.argv).toEqual([
          "--bang",
          "!HIJACK_VAR!",
          "--env",
          "%TEMP%",
        ]);
      } finally {
        ws.cleanup();
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "resolves CJK install dir and CJK arguments under default console codepage, chcp 65001 (UTF-8), and chcp 936 when supported",
    () => {
      const ws = createProbeWorkspace();
      try {
        const inst = ws.installAt("dir_cjk_\u6d4b\u8bd5");
        const cjkArg = "\u4e2d\u6587\u53c2\u6570";
        const env = mergeWinEnv({
          LINGER_TEST_PROBE_OUT: ws.probeOut,
          PATH: `${inst.binDir};${getCurrentPath()}`,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        });

        const runCmd = (command: string, expectedArgv: readonly string[]) => {
          ws.clearProbe();
          const res = spawnSync("cmd.exe", ["/d", "/c", command], {
            cwd: ws.probeCwd,
            env,
            encoding: "utf8",
            windowsHide: true,
          });
          expect(res.error).toBeUndefined();
          expect(res.status, `${command} stderr: ${res.stderr}`).toBe(0);
          const probe = ws.readProbe();
          expect(normalizeWinPath(probe.execPath)).toBe(
            normalizeWinPath(inst.daemonExe),
          );
          expect(probe.argv).toEqual(expectedArgv);
        };

        runCmd(`linger --version --cp default --title "${cjkArg}"`, [
          "--version",
          "--cp",
          "default",
          "--title",
          cjkArg,
        ]);
        runCmd(
          `chcp 65001 >nul && linger --version --cp utf8 --title "${cjkArg}"`,
          ["--version", "--cp", "utf8", "--title", cjkArg],
        );
        runCmd(
          `chcp 65001 >nul && lingerx --version --cp utf8x --title "${cjkArg}"`,
          ["--version", "--cp", "utf8x", "--title", cjkArg],
        );

        const cp936Probe = spawnSync("cmd.exe", ["/d", "/c", "chcp 936 >nul"], {
          cwd: ws.probeCwd,
          env,
          encoding: "utf8",
          windowsHide: true,
        });
        if (cp936Probe.status === 0) {
          runCmd(
            `chcp 936 >nul && linger --version --cp cp936 --title "${cjkArg}"`,
            ["--version", "--cp", "cp936", "--title", cjkArg],
          );
        }
      } finally {
        ws.cleanup();
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "handles spaces, ampersands, carets, and parentheses in install dir without shell injection or truncation",
    () => {
      const ws = createProbeWorkspace();
      try {
        const inst = ws.installAt("dir_space & (parens) ^caret");
        const env = mergeWinEnv({
          LINGER_TEST_PROBE_OUT: ws.probeOut,
          PATH: `${inst.binDir};${getCurrentPath()}`,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        });

        for (const [flags, cmdName, label] of [
          [["/d", "/c"], "linger", "plain"],
          [["/d", "/v:on", "/c"], "lingerx", "delayed"],
        ] as const) {
          ws.clearProbe();
          const res = spawnSync(
            "cmd.exe",
            [...flags, `${cmdName} --version --mode ${label}`],
            {
              cwd: ws.probeCwd,
              env,
              encoding: "utf8",
              windowsHide: true,
            },
          );
          expect(res.error).toBeUndefined();
          expect(res.status, `${cmdName} stderr: ${res.stderr}`).toBe(0);
          const probe = ws.readProbe();
          expect(normalizeWinPath(probe.execPath)).toBe(
            normalizeWinPath(inst.daemonExe),
          );
          expect(probe.argv).toEqual(["--version", "--mode", label]);
        }
      } finally {
        ws.cleanup();
      }
    },
  );
});

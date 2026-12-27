import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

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

const truncateNsisString = (value: string): string =>
  value.slice(0, NSIS_MAX_STRING_CHARS);

const tokenizeNsisLine = (line: string): string[] => {
  const tokens: string[] = [];
  let index = 0;
  while (index < line.length) {
    while (index < line.length && /\s/.test(line[index] ?? "")) {
      index += 1;
    }
    if (index >= line.length) break;
    const ch = line[index];
    if (ch === ";") break;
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

  for (const rawLine of source.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (
      !trimmed ||
      trimmed.startsWith(";") ||
      trimmed.startsWith("Function ") ||
      trimmed === "FunctionEnd"
    ) {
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
  const re =
    /^Function\s+([A-Za-z_.][A-Za-z0-9_.]*)\r?\n([\s\S]*?)^FunctionEnd$/gm;
  for (const match of nsisSource.matchAll(re)) {
    const name = match[1];
    const body = match[2];
    if (name !== undefined && body !== undefined) {
      functions.set(name, compileNsisBlock(body));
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
  let nextHandleId = 1;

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
            throw new Error(
              `FileWrite to closed or unknown handle: ${JSON.stringify(handleId)}`,
            );
          }
          const chunk = expandNsisTemplate(a2, vars);
          files.set(targetPath, (files.get(targetPath) ?? "") + chunk);
          writeChunks.get(targetPath)?.push(chunk);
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
            const parsedOffset = Number.parseInt(
              expandNsisTemplate(a4, vars),
              10,
            );
            start =
              parsedOffset < 0
                ? Math.max(0, value.length + parsedOffset)
                : parsedOffset;
          }
          let sliced = value.slice(start);
          if (a3 !== undefined && a3 !== "") {
            const parsedMaxLen = Number.parseInt(
              expandNsisTemplate(a3, vars),
              10,
            );
            sliced =
              parsedMaxLen < 0
                ? sliced.slice(0, Math.max(0, sliced.length + parsedMaxLen))
                : sliced.slice(0, parsedMaxLen);
          }
          vars.set(a1, truncateNsisString(sliced));
          pc += 1;
          break;
        }
        case "StrLen": {
          if (!a1 || a2 === undefined) {
            throw new Error("StrLen requires dest and src operands");
          }
          vars.set(a1, String(expandNsisTemplate(a2, vars).length));
          pc += 1;
          break;
        }
        case "StrCmp":
        case "StrCmpS": {
          if (a1 === undefined || a2 === undefined) {
            throw new Error(`${op} requires two string operands`);
          }
          const lhs = expandNsisTemplate(a1, vars);
          const rhs = expandNsisTemplate(a2, vars);
          const equal =
            op === "StrCmpS"
              ? lhs === rhs
              : lhs.toLowerCase() === rhs.toLowerCase();
          pc = resolveJump(equal ? a3 : a4, pc);
          break;
        }
        case "IntCmp": {
          if (a1 === undefined || a2 === undefined) {
            throw new Error("IntCmp requires two integer operands");
          }
          const lhs = Number.parseInt(expandNsisTemplate(a1, vars), 10);
          const rhs = Number.parseInt(expandNsisTemplate(a2, vars), 10);
          const target = lhs === rhs ? a3 : lhs < rhs ? a4 : inst[5];
          pc = resolveJump(target, pc);
          break;
        }
        case "IntOp": {
          if (!a1 || a2 === undefined || !a3 || a4 === undefined) {
            throw new Error("IntOp requires dest, lhs, op, and rhs");
          }
          const lhs = Number.parseInt(expandNsisTemplate(a2, vars), 10);
          const rhs = Number.parseInt(expandNsisTemplate(a4, vars), 10);
          if (a3 === "+") {
            vars.set(a1, String(Math.trunc(lhs + rhs)));
          } else if (a3 === "-") {
            vars.set(a1, String(Math.trunc(lhs - rhs)));
          } else {
            throw new Error(`Unsupported IntOp operator: ${a3}`);
          }
          pc += 1;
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
    remainingStack: stack,
    registers: vars,
    sentinelRegs,
  };
};

const extractBatchFileOpenTargets = (nsisSource: string): string[] => {
  const targets: string[] = [];
  for (const rawLine of nsisSource.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith(";")) continue;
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
  const startMarker = 'CreateDirectory "$INSTDIR\\bin"';
  const endMarker =
    'System::Call \'Kernel32::SetEnvironmentVariable(t "LINGERX_BIN_DIR"';
  const start = installSection.indexOf(startMarker);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = installSection.indexOf(endMarker, start);
  expect(end).toBeGreaterThan(start);
  expect(nsisSource).toContain(installSection.slice(start, end));
  return installSection.slice(start, end);
};

const expandCmdBatchLine = (
  line: string,
  env: Readonly<Record<string, string>>,
  args: { readonly all: string; readonly positional: readonly string[] },
): string => {
  const upperEnv = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    upperEnv.set(key.toUpperCase(), value);
  }
  let out = "";
  let index = 0;
  while (index < line.length) {
    if (line[index] !== "%") {
      out += line[index] ?? "";
      index += 1;
      continue;
    }
    const next = line[index + 1];
    if (next === "%") {
      out += "%";
      index += 2;
    } else if (next === "*") {
      out += args.all;
      index += 2;
    } else if (next !== undefined && /^[0-9]$/.test(next)) {
      out += args.positional[Number.parseInt(next, 10)] ?? "";
      index += 2;
    } else {
      const closing = line.indexOf("%", index + 1);
      if (closing !== -1) {
        const varName = line.slice(index + 1, closing).toUpperCase();
        out += upperEnv.get(varName) ?? "";
        index = closing + 1;
      } else {
        // cmd.exe strips a lone unclosed "%" in batch scripts.
        index += 1;
      }
    }
  }
  return out;
};

const hasBoundarySplitSurrogate = (chunk: string): boolean => {
  if (chunk.length === 0) return false;
  const first = chunk.charCodeAt(0);
  const last = chunk.charCodeAt(chunk.length - 1);
  const startsWithLowSurrogate = first >= 0xdc00 && first <= 0xdfff;
  const endsWithHighSurrogate = last >= 0xd800 && last <= 0xdbff;
  return startsWithLowSurrogate || endsWithHighSurrogate;
};

it("streams escaped $INSTDIR via WriteCliCmdWrapper for every .cmd/.bat wrapper in installer.nsi (#2827)", () => {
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
  expect(wrapperFn).toContain(" cli %*$\\r$\\n");
  expect(wrapperFn).not.toContain("%%*");
});

it("executes the real installer.nsi CLI wrapper caller block under the 1024-char NSIS_MAX_STRLEN limit across edge and overflow paths (#2827)", () => {
  const functions = parseNsisFunctions(script);
  const wrapperFn = functions.get("WriteCliCmdWrapper");
  expect(wrapperFn).toBeDefined();

  const callerBlock = compileNsisBlock(extractCliWrapperCallerBlock(script));

  // 482-char path with 476 "%" chars: escaped dir is 958 chars and full wrapper is
  // 1027 chars (> NSIS_MAX_STRLEN - 1 = 1023), which truncates `cli %*` under
  // single-buffer concatenation.
  const overflow482Path = `C:\\a\\${"%".repeat(476)}z`;
  expect(overflow482Path).toHaveLength(482);
  expect(overflow482Path.split("%").length - 1).toBe(476);

  // 900-char path with 900 "%" chars -> 1800 escaped "%" bytes (1869 chars total).
  const overflow900Path = "%".repeat(900);
  expect(overflow900Path).toHaveLength(900);

  // Maximum $INSTDIR that can still form "$INSTDIR\bin\lingerx.cmd" inside
  // NSIS_MAX_STRLEN - 1 (1023 - 16 = 1007 chars), producing 1076-char plain and
  // 2083-char all-"%" wrapper files (> 2x NSIS_MAX_STRLEN).
  const maxCallerInstDirChars =
    NSIS_MAX_STRING_CHARS - "\\bin\\lingerx.cmd".length;
  const maxPlainCallerPath = `C:\\${"a".repeat(maxCallerInstDirChars - 3)}`;
  expect(maxPlainCallerPath).toHaveLength(maxCallerInstDirChars);
  const maxPercentCallerPath = "%".repeat(maxCallerInstDirChars);
  expect(maxPercentCallerPath).toHaveLength(maxCallerInstDirChars);

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly instDir: string;
    readonly escaped: string;
  }> = [
    {
      label: "plain path without percent",
      instDir: "C:\\Users\\Alice\\AppData\\Local\\LingerX",
      escaped: "C:\\Users\\Alice\\AppData\\Local\\LingerX",
    },
    {
      label: "spaces, parens, ampersand, CJK user dir, and %OS%",
      instDir:
        "C:\\Program Files (x86)\\Acme&Co\\\u7528\u6237\\dir_100%OS%_test",
      escaped:
        "C:\\Program Files (x86)\\Acme&Co\\\u7528\u6237\\dir_100%%OS%%_test",
    },
    {
      label: "bang, dollar, emoji surrogate pair, and %OS%",
      instDir: "C:\\Tools\\!demo$0\\\uD83D\uDD25\\100%OS%",
      escaped: "C:\\Tools\\!demo$0\\\uD83D\uDD25\\100%%OS%%",
    },
    {
      label: "leading percent",
      instDir: "%lead",
      escaped: "%%lead",
    },
    {
      label: "trailing percent",
      instDir: "trail%",
      escaped: "trail%%",
    },
    {
      label: "consecutive percents",
      instDir: "a%%b",
      escaped: "a%%%%b",
    },
    {
      label: "multiple percents and positional arg tokens",
      instDir: "a%1%b%2%",
      escaped: "a%%1%%b%%2%%",
    },
    {
      label: "only single percent",
      instDir: "%",
      escaped: "%%",
    },
    {
      label: "only double percent",
      instDir: "%%",
      escaped: "%%%%",
    },
    {
      label: "empty string",
      instDir: "",
      escaped: "",
    },
    {
      label: "482-char overflow stress path with 476 percents",
      instDir: overflow482Path,
      escaped: overflow482Path.replaceAll("%", "%%"),
    },
    {
      label: "900-char overflow stress path with 900 percents",
      instDir: overflow900Path,
      escaped: "%".repeat(1800),
    },
    {
      label: "max caller-representable plain path (1007 chars)",
      instDir: maxPlainCallerPath,
      escaped: maxPlainCallerPath,
    },
    {
      label: "max caller-representable all-percent path (1007 chars)",
      instDir: maxPercentCallerPath,
      escaped: "%".repeat(maxCallerInstDirChars * 2),
    },
  ];

  const env = { OS: "Windows_NT", USER: "Alice" };
  const args = {
    all: "status --json",
    positional: ["linger.cmd", "status", "--json"],
  };

  // Sanity-check that the cmd.exe model catches unescaped %OS% expansion AND that
  // the NSIS VM buffer cap reproduces single-FileWrite truncation on overflow482Path.
  expect(
    expandCmdBatchLine(
      '"dir_100%OS%_test\\resources\\computer\\linger-computer-daemon.exe" cli %*',
      env,
      args,
    ),
  ).toBe(
    '"dir_100Windows_NT_test\\resources\\computer\\linger-computer-daemon.exe" cli status --json',
  );
  const singleBufferOverflow = expandNsisTemplate(
    '@echo off$\\r$\\n"$1\\resources\\computer\\linger-computer-daemon.exe" cli %*$\\r$\\n',
    new Map([["$1", overflow482Path.replaceAll("%", "%%")]]),
  );
  expect(singleBufferOverflow).toHaveLength(NSIS_MAX_STRING_CHARS);
  expect(singleBufferOverflow.endsWith("cli %*\r\n")).toBe(false);

  // Verify direct WriteCliCmdWrapper invocation restores ALL 7 caller registers ($0-$6),
  // leaves stack depth unchanged, and streams a full 1023-char all-"%" input (2046 "%").
  if (wrapperFn) {
    const directMaxPercent = "%".repeat(NSIS_MAX_STRING_CHARS);
    const directRun = runNsisBlockWithVfs({
      entryBlock: wrapperFn,
      functions,
      instDir: "C:\\unused",
      initialStack: ["fh-direct", directMaxPercent],
      preOpenedHandles: new Map([["fh-direct", "direct.cmd"]]),
    });
    expect(directRun.remainingStack).toEqual(["caller-stack-sentinel"]);
    for (const [reg, sentinel] of directRun.sentinelRegs) {
      expect(directRun.registers.get(reg), `direct ${reg}`).toBe(sentinel);
    }
    expect(directRun.files.get("direct.cmd")).toBe(
      `@echo off\r\n"${"%".repeat(NSIS_MAX_STRING_CHARS * 2)}\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n`,
    );
  }

  for (const testCase of cases) {
    const run = runNsisBlockWithVfs({
      entryBlock: callerBlock,
      functions,
      instDir: testCase.instDir,
    });

    const expectedBinDir = `${testCase.instDir}\\bin`;
    expect(
      run.createdDirs.has(expectedBinDir),
      `${testCase.label} bin dir`,
    ).toBe(true);
    expect(run.openHandles.size, `${testCase.label} closed handles`).toBe(0);
    expect(run.remainingStack, `${testCase.label} stack hygiene`).toEqual([
      "caller-stack-sentinel",
    ]);
    for (const reg of ["$1", "$2", "$3", "$4", "$5", "$6"]) {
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

    const expectedContent = `@echo off\r\n"${testCase.escaped}\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n`;
    for (const wrapperPath of expectedWrapperPaths) {
      const actualContent = run.files.get(wrapperPath) ?? "";
      expect(actualContent, `${testCase.label} (${wrapperPath})`).toBe(
        expectedContent,
      );
      expect(
        actualContent.endsWith(
          '\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n',
        ),
        `${testCase.label} (${wrapperPath}) preserves untruncated footer`,
      ).toBe(true);

      const chunks = run.writeChunks.get(wrapperPath) ?? [];
      for (const chunk of chunks) {
        expect(
          chunk.length,
          `${testCase.label} chunk fits NSIS_MAX_STRLEN`,
        ).toBeLessThanOrEqual(NSIS_MAX_STRING_CHARS);
        expect(
          hasBoundarySplitSurrogate(chunk),
          `${testCase.label} chunk preserves UTF-16 surrogate pairs`,
        ).toBe(false);
      }

      const lines = actualContent.split("\r\n");
      expect(lines[0]).toBe("@echo off");
      const commandLine = lines[1] ?? "";
      expect(
        expandCmdBatchLine(commandLine, env, args),
        `${testCase.label} cmd.exe expansion (${wrapperPath})`,
      ).toBe(
        `"${testCase.instDir}\\resources\\computer\\linger-computer-daemon.exe" cli status --json`,
      );
    }
  }
});

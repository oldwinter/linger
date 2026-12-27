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
  return out;
};

const runNsisEscapeFunction = (functionSource: string, input: string) => {
  const instructions: string[][] = [];
  const labels = new Map<string, number>();

  for (const rawLine of functionSource.split(/\r?\n/)) {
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

  const sentinelRegs = new Map<string, string>([
    ["$0", "caller-$0"],
    ["$1", "caller-$1"],
    ["$2", "caller-$2"],
    ["$3", "caller-$3"],
    ["$4", "caller-$4"],
  ]);
  const vars = new Map<string, string>(sentinelRegs);
  const stack: string[] = ["caller-stack-sentinel", input];

  const resolveJump = (target: string | undefined, pc: number): number => {
    if (target === undefined || target === "" || target === "0") {
      return pc + 1;
    }
    if (/^[+-]\d+$/.test(target)) {
      return pc + Number.parseInt(target, 10);
    }
    const labelTarget = labels.get(target);
    if (labelTarget === undefined) {
      throw new Error(`Unknown NSIS jump target: ${target}`);
    }
    return labelTarget;
  };

  let pc = 0;
  let steps = 0;
  const maxSteps = 50_000;
  while (pc < instructions.length) {
    steps += 1;
    if (steps > maxSteps) {
      throw new Error(
        `NSIS EscapeCmdPercent exceeded ${maxSteps} steps (possible infinite loop)`,
      );
    }
    const inst = instructions[pc];
    if (!inst) break;
    const [op, a1, a2, a3, a4] = inst;
    switch (op) {
      case "Exch": {
        if (!a1) throw new Error("Exch requires register operand");
        const top = stack.pop();
        if (top === undefined) throw new Error("NSIS stack underflow on Exch");
        const prev = vars.get(a1) ?? "";
        vars.set(a1, top);
        stack.push(prev);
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
        vars.set(a1, top);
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
        vars.set(a1, sliced);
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
        throw new Error(
          `Unsupported NSIS instruction in EscapeCmdPercent: ${op}`,
        );
    }
  }

  const output = stack.pop();
  if (output === undefined) {
    throw new Error("EscapeCmdPercent returned with an empty stack");
  }
  return {
    output,
    remainingStack: stack,
    registers: vars,
    sentinelRegs,
  };
};

const extractBatchFileWrites = (nsisSource: string) => {
  const wrappers: Array<{ targetPath: string; writes: string[] }> = [];
  let current: { targetPath: string; writes: string[] } | null = null;

  for (const rawLine of nsisSource.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith(";")) continue;
    const tokens = tokenizeNsisLine(trimmed);
    const [op, , arg2] = tokens;
    if (op === "FileOpen" && arg2 && /\.(?:cmd|bat)$/i.test(arg2)) {
      current = { targetPath: arg2, writes: [] };
      wrappers.push(current);
    } else if (op === "FileWrite" && current && arg2 !== undefined) {
      current.writes.push(arg2);
    } else if (op === "FileClose" && current) {
      current = null;
    }
  }
  return wrappers;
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

it("escapes % in $INSTDIR via EscapeCmdPercent before writing linger.cmd and lingerx.cmd wrappers (#2827)", () => {
  const escapeFn = block("Function EscapeCmdPercent", "FunctionEnd");
  expect(script.indexOf("Function EscapeCmdPercent")).toBeLessThan(
    script.indexOf('Section "LingerX"'),
  );
  order(
    escapeFn,
    "Exch $0",
    "Push $1",
    "Push $2",
    "Push $3",
    "Push $4",
    'StrCpy $1 ""',
    "StrLen $2 $0",
    "StrCpy $3 0",
    "IntCmp $3 $2 done 0 done",
    "StrCpy $4 $0 1 $3",
    'StrCmpS $4 "%" 0 copy_char',
    'StrCpy $1 "$1%%"',
    'StrCpy $1 "$1$4"',
    "IntOp $3 $3 + 1",
    "StrCpy $0 $1",
    "Pop $4",
    "Pop $3",
    "Pop $2",
    "Pop $1",
    "Exch $0",
  );

  const installSection = block('Section "LingerX"', "SectionEnd");
  order(
    installSection,
    'CreateDirectory "$INSTDIR\\bin"',
    'Push "$INSTDIR"',
    "Call EscapeCmdPercent",
    "Pop $1",
    'FileOpen $0 "$INSTDIR\\bin\\linger.cmd" w',
    "FileWrite $0 '@echo off$\\r$\\n\"$1\\resources\\computer\\linger-computer-daemon.exe\" cli %*$\\r$\\n'",
    "FileClose $0",
    'FileOpen $0 "$INSTDIR\\bin\\lingerx.cmd" w',
    "FileWrite $0 '@echo off$\\r$\\n\"$1\\resources\\computer\\linger-computer-daemon.exe\" cli %*$\\r$\\n'",
    "FileClose $0",
  );

  const wrappers = extractBatchFileWrites(script);
  expect(wrappers.map((wrapper) => wrapper.targetPath)).toEqual([
    "$INSTDIR\\bin\\linger.cmd",
    "$INSTDIR\\bin\\lingerx.cmd",
  ]);
  for (const wrapper of wrappers) {
    expect(wrapper.writes.length).toBeGreaterThan(0);
    const joined = wrapper.writes.join("");
    expect(joined).not.toContain("$INSTDIR");
    expect(joined).toContain("$1");
    expect(joined).toContain(" cli %*$\\r$\\n");
    expect(joined).not.toContain("%%*");
  }
});

it("executes EscapeCmdPercent from installer.nsi across percent edge cases with clean stack hygiene and cmd.exe round-trip (#2827)", () => {
  const escapeFn = block("Function EscapeCmdPercent", "FunctionEnd");
  const wrappers = extractBatchFileWrites(script);
  expect(wrappers).toHaveLength(2);

  const longSegment = "nested_directory_segment_with_%OS%_token";
  const longPath = `C:\\Users\\Alice\\${Array.from({ length: 7 }, () => longSegment).join("\\")}`;
  expect(longPath.length).toBeGreaterThan(280);

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly instDir: string;
    readonly escaped: string;
  }> = [
    {
      label: "plain path without percent",
      instDir: "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX",
      escaped: "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX",
    },
    {
      label: "single percent",
      instDir: "C:\\dir_100%_test",
      escaped: "C:\\dir_100%%_test",
    },
    {
      label: "paired env var token %OS%",
      instDir: "C:\\Users\\Alice\\dir_100%OS%_test",
      escaped: "C:\\Users\\Alice\\dir_100%%OS%%_test",
    },
    {
      label: "multiple percents and positional arg tokens",
      instDir: "C:\\a%1%b%2%c",
      escaped: "C:\\a%%1%%b%%2%%c",
    },
    {
      label: "consecutive percents",
      instDir: "C:\\dir%%test",
      escaped: "C:\\dir%%%%test",
    },
    {
      label: "only double percent",
      instDir: "%%",
      escaped: "%%%%",
    },
    {
      label: "only single percent",
      instDir: "%",
      escaped: "%%",
    },
    {
      label: "leading and trailing percents",
      instDir: "%prefix\\LingerX%",
      escaped: "%%prefix\\LingerX%%",
    },
    {
      label: "empty string",
      instDir: "",
      escaped: "",
    },
    {
      label: "spaces, parens, ampersand, bang, dollar, Unicode CJK, and %OS%",
      instDir: "C:\\Program Files (x86)\\Acme&Co\\100%OS%!demo$0 \u4e2d\u6587",
      escaped:
        "C:\\Program Files (x86)\\Acme&Co\\100%%OS%%!demo$0 \u4e2d\u6587",
    },
    {
      label: "long path with repeated %OS% tokens",
      instDir: longPath,
      escaped: longPath.replaceAll("%", "%%"),
    },
  ];

  const env = { OS: "Windows_NT", USER: "Alice" };
  const args = {
    all: "status --json",
    positional: ["linger.cmd", "status", "--json"],
  };

  // Sanity-check that the cmd.exe model reproduces the original bug without escaping.
  expect(
    expandCmdBatchLine(
      '"dir_100%OS%_test\\resources\\computer\\linger-computer-daemon.exe" cli %*',
      env,
      args,
    ),
  ).toBe(
    '"dir_100Windows_NT_test\\resources\\computer\\linger-computer-daemon.exe" cli status --json',
  );

  for (const testCase of cases) {
    const result = runNsisEscapeFunction(escapeFn, testCase.instDir);
    expect(result.output, testCase.label).toBe(testCase.escaped);
    expect(result.remainingStack, `${testCase.label} stack hygiene`).toEqual([
      "caller-stack-sentinel",
    ]);
    expect(result.registers, `${testCase.label} caller registers`).toEqual(
      result.sentinelRegs,
    );

    const renderVars = new Map<string, string>([
      ["$INSTDIR", testCase.instDir],
      ["$1", result.output],
    ]);
    for (const wrapper of wrappers) {
      const rendered = wrapper.writes
        .map((template) => expandNsisTemplate(template, renderVars))
        .join("");
      const expectedContent = `@echo off\r\n"${testCase.escaped}\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n`;
      expect(rendered, `${testCase.label} (${wrapper.targetPath})`).toBe(
        expectedContent,
      );

      const lines = rendered.split("\r\n");
      expect(lines[0]).toBe("@echo off");
      const commandLine = lines[1] ?? "";
      expect(
        expandCmdBatchLine(commandLine, env, args),
        `${testCase.label} cmd.exe expansion (${wrapper.targetPath})`,
      ).toBe(
        `"${testCase.instDir}\\resources\\computer\\linger-computer-daemon.exe" cli status --json`,
      );
    }
  }
});

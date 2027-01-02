import { spawnSync } from "node:child_process";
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
import { runPython3 } from "./test-python-helper.js";
import {
  WINDOWS_CLI_CMD_WRAPPER_CONTENT,
  WINDOWS_CLI_CMD_WRAPPER_LINES,
} from "./windows-install-layout.js";

// makensis runs only in the Windows packaging; these check how its script
// stops Linger before files are replaced or removed.
const script = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../packaging/win/installer.nsi",
  ),
  "utf8",
);
const versionedHelper = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../packaging/win/versioned-layout.nsh",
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
    "Call ChooseInstallVersionDir",
    'File "${STAGE}\\resources\\runtime\\bin\\node.exe"',
    'File "/oname=$PLUGINSDIR\\extract-payload.mjs" "extract-payload.mjs"',
    "SetCompress off",
    'File "/oname=$PLUGINSDIR\\payload.tar.zst" "payload.tar.zst"',
    "SetCompress auto",
    'nsExec::ExecToLog \'"$TargetVersionDir\\resources\\runtime\\bin\\node.exe" "$PLUGINSDIR\\extract-payload.mjs"\'',
    'Delete "$PLUGINSDIR\\payload.tar.zst"',
    'IfFileExists "$TargetVersionDir\\LingerX.exe" 0 extracted_payload_incomplete',
    'IfFileExists "$TargetVersionDir\\resources\\launcher\\LingerX.exe" 0 extracted_payload_incomplete',
    'IfFileExists "$TargetVersionDir\\resources\\launcher\\linger-cli.exe" payload_extracted',
    "StrCpy $Replacing 1",
    'SetOutPath "$INSTDIR"',
    'IfFileExists "$INSTDIR\\.LingerX-legacy-exe-*" use_old_launcher_backup',
    'IfFileExists "${CURRENT_POINTER}" use_old_launcher_backup',
    'StrCpy $R4 "$INSTDIR\\.LingerX-legacy-exe-nsis.exe"',
    'StrCpy $R4 "$INSTDIR\\.LingerX-old-launcher-nsis.exe"',
    'Rename "$INSTDIR\\LingerX.exe" "$R4"',
    'CopyFiles /SILENT /FILESONLY "$TargetVersionDir\\resources\\launcher\\LingerX.exe" "$INSTDIR\\LingerX.exe"',
    'FileOpen $0 "${CURRENT_POINTER}" w',
    'IfFileExists "${STOP_MARKER}" stop_marker_done',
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
  expect(section).toContain('StrCmp $0 "0" verify_extracted_payload');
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
    runPython3([
      "-c",
      "import sys; sys.path.insert(0, sys.argv[1]); import archive; archive.tar_zst(sys.argv[2], '.', sys.argv[3], exclude=('resources/runtime/bin/node.exe',))",
      archivePyDir,
      stage,
      payloadPath,
    ]);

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
    "Call ResolveActiveVersionDir",
    "${STAGE}\\resources\\app\\dist\\installer\\installer.js",
    'IfFileExists "$ActiveVersionDir\\resources\\app\\dist\\installer\\distribution.json"',
    'CopyFiles /SILENT "$ActiveVersionDir\\resources\\app\\dist\\installer\\distribution.json" "$PLUGINSDIR"',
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

it("starts the earlier app after a failed update only if no file was replaced and stages into an unused sibling dir before touching active files (Finding 4)", () => {
  const section = block('Section "LingerX"', "SectionEnd");
  expect(section).not.toContain('RMDir /r "${VERSION_DIR}"');
  order(
    section,
    "Call CloseLinger",
    "Call ChooseInstallVersionDir",
    'RMDir /r "$TargetVersionDir"',
    "verify_extracted_payload:",
    'IfFileExists "$TargetVersionDir\\LingerX.exe" 0 extracted_payload_incomplete',
    'RMDir /r "$TargetVersionDir"',
    "payload_extracted:",
    "StrCpy $Replacing 1",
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

it("skips --stop during /update after --quit and probes LingerX.exe non-destructively without deleting it", () => {
  expect(script).toContain("Var ForceFullStop");
  const stopInstall = expandUn(
    block("Function ${UN}StopLinger", "FunctionEnd"),
    "",
  );
  expect(stopInstall).not.toContain('Delete "$INSTDIR\\LingerX.exe"');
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
    'FileOpen $3 "$INSTDIR\\LingerX.exe" a',
    "IfErrors wait_locked",
    "FileClose $3",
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
    'FileOpen $3 "$INSTDIR\\LingerX.exe" a',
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

it("probes bundled computer helpers across every versioned app-* folder and flat $INSTDIR non-destructively during install (and before deleting on uninstall)", () => {
  const closeInstall = expandUn(
    block("Function ${UN}CloseLinger", "FunctionEnd"),
    "",
  );
  expect(closeInstall).not.toContain("ResolveActiveVersionDir");
  expect(closeInstall).not.toContain('Delete "$INSTDIR\\LingerX.exe"');
  order(
    closeInstall,
    "Call ProbeAppLocks",
    "Pop $3",
    'StrCmp $3 "1" locked',
    'FileOpen $3 "$INSTDIR\\LingerX.exe" a',
    "IfErrors locked",
    "FileClose $3",
  );
  const closeUninstall = expandUn(
    block("Function ${UN}CloseLinger", "FunctionEnd"),
    "un.",
  );
  order(
    closeUninstall,
    "Call un.ProbeAppLocks",
    "Pop $3",
    'StrCmp $3 "1" locked',
    'Delete "$INSTDIR\\LingerX.exe"',
  );
  const stopInstall = expandUn(
    block("Function ${UN}StopLinger", "FunctionEnd"),
    "",
  );
  expect(stopInstall).not.toContain("ResolveActiveVersionDir");
  const stopWait = stopInstall.slice(
    stopInstall.indexOf("wait:"),
    stopInstall.indexOf("IntOp $1 $1 + 1"),
  );
  order(
    stopWait,
    "Call ProbeAppLocks",
    "Pop $3",
    'StrCmp $3 "1" wait_locked',
    'FileOpen $3 "$INSTDIR\\LingerX.exe" a',
  );

  expect(script).toContain('!include "versioned-layout.nsh"');
  const probe = versionedHelper.slice(
    versionedHelper.indexOf("Function ${UN}ProbeAppLocks"),
  );
  order(
    probe,
    "Push $0",
    "Push $1",
    "Push $2",
    "Push $3",
    'FindFirst $0 $1 "$INSTDIR\\app-*"',
    'FileOpen $3 "$INSTDIR\\$1\\resources\\cli\\computer-tools\\cua\\cua-driver.exe" a',
    'FileOpen $3 "$INSTDIR\\$1\\resources\\computer\\linger-computer-daemon.exe" a',
    'FileOpen $3 "$INSTDIR\\$1\\LingerX.exe" a',
    "FindClose $0",
    'FileOpen $3 "$INSTDIR\\resources\\cli\\computer-tools\\cua\\cua-driver.exe" a',
    'FileOpen $3 "$INSTDIR\\resources\\computer\\linger-computer-daemon.exe" a',
    "probe_done:",
    "Pop $3",
    "Exch $2",
    "Exch\n",
    "Pop $1",
    "Exch\n",
    "Pop $0",
  );
  expect(probe).not.toContain('Delete "$INSTDIR\\$1\\');

  // Verify the exact NSIS stack unwind leaves $0-$3 intact and returns RESULT on top.
  const regs: Record<string, string> = {
    $0: "old0",
    $1: "old1",
    $2: "old2",
    $3: "old3",
  };
  const stack: string[] = [];
  for (const r of ["$0", "$1", "$2", "$3"]) stack.push(regs[r]!);
  regs.$0 = "findHandle";
  regs.$1 = "app-0.2.9";
  regs.$2 = "1"; // RESULT
  regs.$3 = "fileHandle";
  const unwindLines = probe
    .slice(probe.indexOf("probe_done:"), probe.indexOf("FunctionEnd"))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(Pop|Exch)\b/.test(line));
  for (const op of unwindLines) {
    if (op === "Exch") {
      const a = stack.pop()!;
      const b = stack.pop()!;
      stack.push(a, b);
    } else if (op.startsWith("Exch ")) {
      const reg = op.slice(5);
      const top = stack.pop()!;
      stack.push(regs[reg]!);
      regs[reg] = top;
    } else if (op.startsWith("Pop ")) {
      const reg = op.slice(4);
      regs[reg] = stack.pop()!;
    }
  }
  expect(regs).toEqual({ $0: "old0", $1: "old1", $2: "old2", $3: "old3" });
  expect(stack).toEqual(["1"]);
});

it("keeps versioned-layout.nsh minimal: validates schema:1 and safe app-* dir in current.json with simple app-* fallback", () => {
  // No duplicated SemVer parser or dead macros in NSIS.
  expect(versionedHelper).not.toContain("LogicLib.nsh");
  expect(versionedHelper).not.toContain("un.ResolveActiveVersionDir");
  expect(versionedHelper).not.toContain("ParseAppSemver");
  expect(versionedHelper).not.toContain("CompareAppSemverDirs");
  expect(versionedHelper).not.toContain("StripCollisionSuffix");

  const resolve = versionedHelper.slice(
    versionedHelper.indexOf("Function ResolveActiveVersionDir"),
    versionedHelper.indexOf("Function ${UN}ProbeAppLocks"),
  );
  order(
    resolve,
    'IfFileExists "$INSTDIR\\current.json" 0 scan_fallback',
    "IntCmp $3 $2 check_dir 0 check_dir",
    '"schema"',
    "IntCmp $3 $2 read_line 0 read_line",
    '"dir"',
    "IntCmp $3 $2 dir_unterminated 0 dir_unterminated",
    'StrCmp $4 "\\"',
    'StrCmp $4 "/"',
    'StrCmp $5 "1" 0 scan_fallback',
    'StrCmp $4 "app-" 0 scan_fallback',
    "IntCmp $3 $2 pointer_path_ok 0 pointer_path_ok",
    'StrCmp $4 ".." scan_fallback',
    'IfFileExists "$INSTDIR\\$6\\LingerX.exe" 0 scan_fallback',
    'StrCpy $ActiveVersionDir "$INSTDIR\\$6"',
    "scan_fallback:",
    'FindFirst $0 $1 "$INSTDIR\\app-*"',
    'IfFileExists "$INSTDIR\\$1\\LingerX.exe" 0 scan_next',
  );

  // Execute the actual ResolveActiveVersionDir NSIS instructions to verify
  // IntCmp loop bounds, schema:1 gating, traversal rejection, and fallback.
  const runResolve = (opts: {
    currentJson?: string;
    appDirs: readonly string[];
    existingFiles: ReadonlySet<string>;
  }): string => {
    const rawLines = resolve
      .slice(0, resolve.indexOf("FunctionEnd"))
      .split(/\r?\n/)
      .map((l) => l.replace(/;.*$/, "").trim())
      .filter((l) => l.length > 0 && !l.startsWith("Function "));
    const labels = new Map<string, number>();
    const insts: string[] = [];
    for (const line of rawLines) {
      if (line.endsWith(":")) {
        labels.set(line.slice(0, -1), insts.length);
      } else {
        insts.push(line);
      }
    }
    const vars: Record<string, string> = {
      $INSTDIR: "C:\\Linger",
      $ActiveVersionDir: "",
      $0: "",
      $1: "",
      $2: "",
      $3: "",
      $4: "",
      $5: "",
      $6: "",
    };
    const expand = (token: string): string => {
      const unquoted =
        (token.startsWith('"') && token.endsWith('"')) ||
        (token.startsWith("'") && token.endsWith("'"))
          ? token.slice(1, -1)
          : token;
      return unquoted
        .replace(/\$\\t/g, "\t")
        .replace(/\$\\r/g, "\r")
        .replace(/\$\\n/g, "\n")
        .replace(/\$ActiveVersionDir|\$INSTDIR|\$[0-6]/g, (m) => vars[m] ?? "");
    };
    const splitArgs = (line: string): string[] => {
      const args: string[] = [];
      let i = 0;
      while (i < line.length) {
        while (i < line.length && /\s/.test(line[i]!)) i++;
        if (i >= line.length) break;
        const q = line[i] === '"' || line[i] === "'" ? line[i] : "";
        const start = i;
        if (q) {
          i++;
          while (i < line.length && line[i] !== q) i++;
          i++;
          args.push(line.slice(start, i));
        } else {
          while (i < line.length && !/\s/.test(line[i]!)) i++;
          args.push(line.slice(start, i));
        }
      }
      return args;
    };
    const jsonLines =
      opts.currentJson !== undefined
        ? opts.currentJson.split(/(?<=\n)/)
        : undefined;
    let fileCursor = 0;
    let findCursor = 0;
    let errFlag = false;
    let pc = 0;
    const jump = (target: string | undefined): number => {
      if (!target || target === "0") return pc + 1;
      if (target.startsWith("+")) return pc + Number(target.slice(1));
      const dest = labels.get(target);
      expect(dest, `missing label ${target}`).toBeDefined();
      return dest!;
    };
    for (let steps = 0; pc < insts.length && steps < 20_000; steps++) {
      const parts = splitArgs(insts[pc]!);
      const op = parts[0]!;
      if (
        op === "Push" ||
        op === "Pop" ||
        op === "FileClose" ||
        op === "FindClose"
      ) {
        pc++;
      } else if (op === "ClearErrors") {
        errFlag = false;
        pc++;
      } else if (op === "Goto") {
        pc = jump(parts[1]);
      } else if (op === "IfErrors") {
        pc = errFlag ? jump(parts[1]) : jump(parts[2]);
      } else if (op === "IfFileExists") {
        const exists = opts.existingFiles.has(expand(parts[1]!));
        pc = exists ? jump(parts[2]) : jump(parts[3]);
      } else if (op === "FileOpen") {
        errFlag = jsonLines === undefined;
        fileCursor = 0;
        pc++;
      } else if (op === "FileRead") {
        if (!jsonLines || fileCursor >= jsonLines.length) {
          errFlag = true;
          vars[parts[2]!] = "";
        } else {
          vars[parts[2]!] = jsonLines[fileCursor++]!;
        }
        pc++;
      } else if (op === "FindFirst") {
        findCursor = 0;
        if (opts.appDirs.length === 0) {
          errFlag = true;
          vars[parts[2]!] = "";
        } else {
          vars[parts[2]!] = opts.appDirs[findCursor++]!;
        }
        pc++;
      } else if (op === "FindNext") {
        if (findCursor >= opts.appDirs.length) {
          errFlag = true;
          vars[parts[2]!] = "";
        } else {
          vars[parts[2]!] = opts.appDirs[findCursor++]!;
        }
        pc++;
      } else if (op === "StrLen") {
        vars[parts[1]!] = String(expand(parts[2]!).length);
        pc++;
      } else if (op === "StrCpy") {
        const src = expand(parts[2]!);
        const maxLen =
          parts[3] !== undefined ? Number(expand(parts[3])) : undefined;
        const offset = parts[4] !== undefined ? Number(expand(parts[4])) : 0;
        vars[parts[1]!] =
          maxLen !== undefined
            ? src.slice(offset, offset + maxLen)
            : src.slice(offset);
        pc++;
      } else if (op === "IntOp") {
        vars[parts[1]!] = String(
          Number(expand(parts[2]!)) + Number(expand(parts[4]!)),
        );
        pc++;
      } else if (op === "StrCmp") {
        const eq =
          expand(parts[1]!).toLowerCase() === expand(parts[2]!).toLowerCase();
        pc = eq ? jump(parts[3]) : jump(parts[4]);
      } else if (op === "IntCmp") {
        const a = Number(expand(parts[1]!));
        const b = Number(expand(parts[2]!));
        pc = a === b ? jump(parts[3]) : a < b ? jump(parts[4]) : jump(parts[5]);
      } else {
        throw new Error(`unexpected NSIS op: ${op}`);
      }
    }
    return vars.$ActiveVersionDir!;
  };

  const baseFiles = new Set([
    "C:\\Linger\\current.json",
    "C:\\Linger\\app-0.2.8\\LingerX.exe",
    "C:\\Linger\\app-0.2.9\\LingerX.exe",
  ]);
  // Valid current.json selects app-0.2.9 even when app-0.2.8 comes first in FindFirst.
  expect(
    runResolve({
      currentJson: '{"schema":1,"version":"0.2.9","dir":"app-0.2.9"}\n',
      appDirs: ["app-0.2.8", "app-0.2.9"],
      existingFiles: baseFiles,
    }),
  ).toBe("C:\\Linger\\app-0.2.9");
  // Multi-digit schema:10 is rejected and falls back to first app-*.
  expect(
    runResolve({
      currentJson: '{"schema":10,"version":"0.2.9","dir":"app-0.2.9"}\n',
      appDirs: ["app-0.2.8", "app-0.2.9"],
      existingFiles: baseFiles,
    }),
  ).toBe("C:\\Linger\\app-0.2.8");
  // Traversal `..` or slash inside dir is rejected and falls back to first app-*.
  expect(
    runResolve({
      currentJson: '{"schema":1,"version":"0.2.9","dir":"app-..evil"}\n',
      appDirs: ["app-0.2.8", "app-0.2.9"],
      existingFiles: new Set([
        ...baseFiles,
        "C:\\Linger\\app-..evil\\LingerX.exe",
      ]),
    }),
  ).toBe("C:\\Linger\\app-0.2.8");
  expect(
    runResolve({
      currentJson: '{"schema":1,"version":"0.2.9","dir":"app-0.2.9/sub"}\n',
      appDirs: ["app-0.2.8", "app-0.2.9"],
      existingFiles: baseFiles,
    }),
  ).toBe("C:\\Linger\\app-0.2.8");
  // Flat install with no current.json and no app-* stays at $INSTDIR.
  expect(
    runResolve({
      appDirs: [],
      existingFiles: new Set(["C:\\Linger\\LingerX.exe"]),
    }),
  ).toBe("C:\\Linger");
});

it("preserves prior outer LingerX.exe and current.json with rollback on failure, separates flat vs thin-launcher backups, performs zero wildcard or pre-boot legacy flat deletions, and never clobbers an existing flat installer.js (Findings 4 & 5)", () => {
  const section = block('Section "LingerX"', "SectionEnd");
  order(
    section,
    'IfFileExists "$INSTDIR\\.LingerX-legacy-exe-*" use_old_launcher_backup',
    'IfFileExists "${CURRENT_POINTER}" use_old_launcher_backup',
    'StrCpy $R4 "$INSTDIR\\.LingerX-legacy-exe-nsis.exe"',
    'StrCpy $R4 "$INSTDIR\\.LingerX-old-launcher-nsis.exe"',
    'Rename "$INSTDIR\\LingerX.exe" "$R4"',
    'CopyFiles /SILENT /FILESONLY "$TargetVersionDir\\resources\\launcher\\LingerX.exe" "$INSTDIR\\LingerX.exe"',
    "IfErrors launcher_copy_failed",
    'IfFileExists "$INSTDIR\\LingerX.exe" launcher_copy_ok',
    'Rename "$R4" "$INSTDIR\\LingerX.exe"',
    'Abort "Failed to install LingerX launcher."',
    'Rename "${CURRENT_POINTER}" "$INSTDIR\\.current.json.bak"',
    'FileOpen $0 "${CURRENT_POINTER}" w',
    'FileWrite $0 \'{"schema":1,"version":"${VERSION}","dir":"$TargetAppDirName"}$\\n\'',
    "IfErrors pointer_write_failed",
    'IfFileExists "${CURRENT_POINTER}" pointer_write_ok',
    'Rename "$INSTDIR\\.current.json.bak" "${CURRENT_POINTER}"',
    'Rename "$R4" "$INSTDIR\\LingerX.exe"',
    'Abort "Failed to write LingerX version pointer."',
    'IfFileExists "${STOP_MARKER}" stop_marker_done',
    'FileOpen $0 "${STOP_MARKER}" w',
    'IfFileExists "${INSTALLER_SCRIPT}" compat_stub_done',
    'CreateDirectory "$INSTDIR\\resources\\app\\dist\\installer"',
    'FileOpen $0 "${INSTALLER_SCRIPT}" w',
  );
  // ZERO wildcard extension deletions and ZERO pre-boot legacy flat sweeps in setup!
  for (const forbidden of [
    'Delete "$INSTDIR\\*.dll"',
    'Delete "$INSTDIR\\*.pak"',
    'Delete "$INSTDIR\\*.bin"',
    'Delete "$INSTDIR\\*.dat"',
    'RMDir /r "$INSTDIR\\resources\\app"',
    'RMDir /r "$INSTDIR\\locales"',
    'RMDir /r "$INSTDIR\\swiftshader"',
    'RMDir /r "$INSTDIR\\resources\\cli"',
    'RMDir /r "$INSTDIR\\resources\\computer"',
    'RMDir /r "$INSTDIR\\resources\\runtime"',
    'RMDir /r "$INSTDIR\\resources\\launcher"',
    'Delete "$INSTDIR\\resources\\linger.ico"',
    'Delete "$INSTDIR\\LICENSES.chromium.html"',
    'Delete "$INSTDIR\\version"',
  ]) {
    expect(
      section,
      `must not contain pre-boot cleanup ${forbidden}`,
    ).not.toContain(forbidden);
  }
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
    "cli_wrappers_done:",
    "ClearErrors",
    'StrCmp $1 "0" 0 cli_path_skip',
    'SetEnvironmentVariable(t "LINGERX_BIN_DIR", t "$INSTDIR\\bin")',
    "DoNotExpandEnvironmentNames",
    "ExpandString",
    'SetEnvironmentVariable(t "LINGERX_BIN_DIR", n)',
    'SendMessageTimeoutW(p 0xffff, i 0x001A, p 0, t "Environment"',
    "cli_path_skip:",
    "cli_path_done:",
    "ClearErrors",
  );
  expect(extractCliWrapperCallerBlock(script)).not.toContain("SetErrors");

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
const EXPECTED_CLI_CMD_WRAPPER = WINDOWS_CLI_CMD_WRAPPER_CONTENT;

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
    } else if (template.startsWith("${", index)) {
      const close = template.indexOf("}", index + 2);
      if (close === -1) {
        throw new Error(
          `Unterminated NSIS define in ${JSON.stringify(template)}`,
        );
      }
      const key = template.slice(index, close + 1);
      out += vars.get(key) ?? "";
      index = close + 1;
    } else if (next !== undefined && /^[A-Za-z_0-9]$/.test(next)) {
      const match = /^\$(?:[0-9]|R[0-9]|[A-Za-z_][A-Za-z0-9_]*)/.exec(
        template.slice(index),
      );
      if (!match) {
        throw new Error(
          `Unsupported NSIS variable/escape at offset ${index} in ${JSON.stringify(template)}`,
        );
      }
      out += vars.get(match[0]) ?? "";
      index += match[0].length;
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
  readonly initialVars?: Readonly<Record<string, string>>;
  readonly initialDirs?: ReadonlySet<string>;
  readonly initialFiles?: ReadonlyMap<string, string>;
  readonly reparsePaths?: ReadonlySet<string>;
  readonly initialStack?: readonly string[];
  readonly preOpenedHandles?: ReadonlyMap<string, string>;
  readonly failCreateDirPaths?: ReadonlySet<string>;
  readonly failFileOpenPaths?: ReadonlySet<string>;
  readonly failCopyDestinations?: ReadonlySet<string>;
  readonly failRenameSources?: ReadonlySet<string>;
  readonly failOnFileWriteCall?: number;
  readonly fakeFileTime?: string;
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
  vars.set("${VERSION}", "0.2.9");
  vars.set("${APP_DIR_NAME}", "app-0.2.9");
  vars.set(
    "${CURRENT_POINTER}",
    `${truncateNsisString(options.instDir)}\\current.json`,
  );
  if (options.initialVars) {
    for (const [key, value] of Object.entries(options.initialVars)) {
      vars.set(key, truncateNsisString(value));
    }
  }

  const stack: string[] = [
    "caller-stack-sentinel",
    ...(options.initialStack ?? []),
  ];
  const createdDirs = new Set<string>([
    options.instDir,
    ...(options.initialDirs ?? []),
  ]);
  const files = new Map<string, string>(options.initialFiles ?? []);
  const reparseLower = new Set<string>(
    [...(options.reparsePaths ?? [])].map((p) => p.toLowerCase()),
  );
  const writeChunks = new Map<string, string[]>();
  const openHandles = new Map<string, string>();
  const detailLogs: string[] = [];
  const nsExecCommands: string[] = [];
  const envVarCalls: string[] = [];
  let pathUpdateCalls = 0;
  let wmSettingChangeCalls = 0;
  let abortedMessage: string | undefined;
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

  const hasWildcardOrExactPath = (pattern: string): boolean => {
    const lowerPat = pattern.toLowerCase();
    if (lowerPat.endsWith("\\*.*")) {
      const dirPrefix = lowerPat.slice(0, -4);
      for (const dir of createdDirs) {
        if (dir.toLowerCase() === dirPrefix) return true;
      }
      for (const file of files.keys()) {
        if (file.toLowerCase().startsWith(`${dirPrefix}\\`)) return true;
      }
      return false;
    }
    if (lowerPat.includes("*")) {
      const escaped = lowerPat
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^\\\\]*");
      const re = new RegExp(`^${escaped}$`, "i");
      for (const file of files.keys()) {
        if (re.test(file)) return true;
      }
      for (const dir of createdDirs) {
        if (re.test(dir)) return true;
      }
      return false;
    }
    for (const file of files.keys()) {
      if (file.toLowerCase() === lowerPat) return true;
    }
    for (const dir of createdDirs) {
      if (dir.toLowerCase() === lowerPat) return true;
    }
    return false;
  };

  const findFileKey = (target: string): string | undefined => {
    const lower = target.toLowerCase();
    for (const key of files.keys()) {
      if (key.toLowerCase() === lower) return key;
    }
    return undefined;
  };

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
          const targetDir = expandNsisTemplate(a1, vars);
          if (options.failCreateDirPaths?.has(targetDir)) {
            errorFlag = true;
          } else {
            createdDirs.add(targetDir);
          }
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
        case "SetOutPath": {
          if (a1 !== undefined) {
            createdDirs.add(expandNsisTemplate(a1, vars));
          }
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
        case "IntOp": {
          if (!a1 || a2 === undefined || !a3 || a4 === undefined) {
            throw new Error("IntOp requires dest, lhs, op, rhs operands");
          }
          const lhs = parseNsisInt(expandNsisTemplate(a2, vars));
          const rhs = parseNsisInt(expandNsisTemplate(a4, vars));
          let result: number;
          if (a3 === "+") result = lhs + rhs;
          else if (a3 === "&") result = lhs & rhs;
          else throw new Error(`Unsupported IntOp operator: ${a3}`);
          vars.set(a1, String(result));
          pc += 1;
          break;
        }
        case "IntCmp": {
          if (a1 === undefined || a2 === undefined) {
            throw new Error("IntCmp requires two integer operands");
          }
          const lhs = parseNsisInt(expandNsisTemplate(a1, vars));
          const rhs = parseNsisInt(expandNsisTemplate(a2, vars));
          const jump = lhs === rhs ? a3 : lhs < rhs ? a4 : inst[5];
          pc = resolveJump(jump, pc);
          break;
        }
        case "IfFileExists": {
          if (a1 === undefined) {
            throw new Error("IfFileExists requires path operand");
          }
          const target = expandNsisTemplate(a1, vars);
          pc = resolveJump(hasWildcardOrExactPath(target) ? a2 : a3, pc);
          break;
        }
        case "CopyFiles": {
          const nonFlags = inst.slice(1).filter((tok) => !tok.startsWith("/"));
          const src = expandNsisTemplate(nonFlags[0] ?? "", vars);
          const dst = expandNsisTemplate(nonFlags[1] ?? "", vars);
          const srcKey = findFileKey(src);
          if (srcKey === undefined || options.failCopyDestinations?.has(dst)) {
            errorFlag = true;
          } else {
            files.set(dst, files.get(srcKey) ?? "");
          }
          pc += 1;
          break;
        }
        case "Rename": {
          if (a1 === undefined || a2 === undefined) {
            throw new Error("Rename requires src and dst operands");
          }
          const src = expandNsisTemplate(a1, vars);
          const dst = expandNsisTemplate(a2, vars);
          const srcKey = findFileKey(src);
          if (
            srcKey === undefined ||
            findFileKey(dst) !== undefined ||
            options.failRenameSources?.has(src)
          ) {
            errorFlag = true;
          } else {
            const val = files.get(srcKey) ?? "";
            files.delete(srcKey);
            files.set(dst, val);
          }
          pc += 1;
          break;
        }
        case "RMDir": {
          const nonFlags = inst.slice(1).filter((tok) => !tok.startsWith("/"));
          const target = expandNsisTemplate(nonFlags[0] ?? "", vars);
          const lower = target.toLowerCase();
          for (const dir of [...createdDirs]) {
            const dLower = dir.toLowerCase();
            if (dLower === lower || dLower.startsWith(`${lower}\\`)) {
              createdDirs.delete(dir);
            }
          }
          for (const file of [...files.keys()]) {
            if (file.toLowerCase().startsWith(`${lower}\\`)) {
              files.delete(file);
            }
          }
          pc += 1;
          break;
        }
        case "Abort": {
          abortedMessage =
            a1 !== undefined ? expandNsisTemplate(a1, vars) : "Aborted";
          return;
        }
        case "nsExec::Exec": {
          if (a1 === undefined) {
            throw new Error("nsExec::Exec requires command operand");
          }
          const expandedCmd = expandNsisTemplate(a1, vars);
          nsExecCommands.push(expandedCmd);
          if (
            expandedCmd.includes("CreateSubKey('Environment')") &&
            expandedCmd.includes("GetValue('Path'")
          ) {
            pathUpdateCalls += 1;
          }
          stack.push("0");
          pc += 1;
          break;
        }
        case "System::Call": {
          if (a1 === undefined) {
            throw new Error("System::Call requires spec operand");
          }
          const spec = a1;
          if (spec.includes("GetFileAttributesW")) {
            const targetPath = vars.get("$0") ?? "";
            const lower = targetPath.toLowerCase();
            if (reparseLower.has(lower)) {
              vars.set("$1", String(0x0410));
            } else if (hasWildcardOrExactPath(targetPath)) {
              vars.set("$1", String(0x0020));
            } else {
              vars.set("$1", "-1");
            }
          } else if (spec.includes("GetSystemTimeAsFileTime")) {
            vars.set("$1", options.fakeFileTime ?? "134170000000000000");
          } else if (spec.includes("SetEnvironmentVariable")) {
            envVarCalls.push(expandNsisTemplate(spec, vars));
          } else if (spec.includes("SendMessageTimeoutW")) {
            wmSettingChangeCalls += 1;
          } else {
            throw new Error(`Unsupported System::Call in VM: ${spec}`);
          }
          pc += 1;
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
    nsExecCommands,
    envVarCalls,
    pathUpdateCalls,
    wmSettingChangeCalls,
    errorFlag,
    abortedMessage,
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
  const tailLines = activeLines.slice(startIndex + 1);
  expect(tailLines.length).toBeGreaterThan(1);
  return tailLines.join("\n");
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

interface CmdWrapperVirtualFs {
  readonly hasCliShim?: boolean;
  readonly hasFlatDaemon?: boolean;
}

const normalizeWinSimPath = (raw: string): string => {
  const parts = raw.replace(/\//g, "\\").split("\\");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === ".." && out.length > 1) {
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join("\\");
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
    readonly vfs?: CmdWrapperVirtualFs;
  },
): {
  readonly commandLine: string;
  readonly delayedExpansionAtInvocation: boolean;
} => {
  expect(content.endsWith("\r\n")).toBe(true);
  const rawLines = content
    .split("\r\n")
    .filter((line) => line.trim().length > 0);
  const labels = new Map<string, number>();
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (trimmed.startsWith(":")) {
      labels.set(trimmed.slice(1).toLowerCase(), i);
    }
  }

  const binNorm = normalizeWinSimPath(options.wrapperDir).toLowerCase();
  const rootNorm = normalizeWinSimPath(`${options.wrapperDir}..`).toLowerCase();
  const vfs: CmdWrapperVirtualFs = options.vfs ?? { hasFlatDaemon: true };
  const existsInVfs = (targetPath: string): boolean => {
    const norm = normalizeWinSimPath(targetPath).toLowerCase();
    if (norm === `${binNorm}\\linger-cli.exe`) {
      return vfs.hasCliShim === true;
    }
    if (
      norm === `${rootNorm}\\resources\\computer\\linger-computer-daemon.exe`
    ) {
      return vfs.hasFlatDaemon === true;
    }
    return false;
  };

  let delayedExpansion = options.delayedExpansionInitiallyOn;
  let commandLine: string | null = null;
  let delayedExpansionAtInvocation = delayedExpansion;
  let pc = 0;

  for (let steps = 0; pc < rawLines.length && steps < 200; steps++) {
    const rawLine = rawLines[pc]!;
    const trimmedRaw = rawLine.trim();
    if (trimmedRaw.startsWith(":")) {
      pc += 1;
      continue;
    }
    const expanded = expandCmdBatchLine(
      rawLine,
      options.env,
      { ...options.args, wrapperDir: options.wrapperDir },
      delayedExpansion,
    );
    const trimmed = expanded.trim();
    if (/^@?echo\s+off$/i.test(trimmed)) {
      pc += 1;
      continue;
    }
    const setlocalMatch = /^setlocal(?:\s+([A-Za-z]+))?$/i.exec(trimmed);
    if (setlocalMatch) {
      const mode = setlocalMatch[1]?.toLowerCase();
      if (mode === "disabledelayedexpansion") {
        delayedExpansion = false;
      } else if (mode === "enabledelayedexpansion") {
        delayedExpansion = true;
      }
      pc += 1;
      continue;
    }
    if (/^goto\s+:eof$/i.test(trimmed)) {
      break;
    }
    const ifExistGoto =
      /^if\s+exist\s+"([^"]+)"\s+goto\s+:?([A-Za-z0-9_]+)$/i.exec(trimmed);
    if (ifExistGoto) {
      pc = existsInVfs(ifExistGoto[1]!)
        ? labels.get(ifExistGoto[2]!.toLowerCase())!
        : pc + 1;
      continue;
    }

    expect(commandLine, "expected exactly one invocation command line").toBe(
      null,
    );
    delayedExpansionAtInvocation = delayedExpansion;
    commandLine = expanded;
    pc += 1;
  }
  expect(commandLine).not.toBeNull();
  return {
    commandLine: commandLine ?? "",
    delayedExpansionAtInvocation,
  };
};

it("emits pure-ASCII DisableDelayedExpansion %~dp0 CLI wrappers delegating to linger-cli.exe via WriteCliCmdWrapper with zero orphaned NSIS functions (#2827, #3031, Findings 8 & 9)", () => {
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
    'if exist "%~dp0linger-cli.exe" goto :linger_cli_shim',
    '"%~dp0..\\resources\\computer\\linger-computer-daemon.exe" cli %*',
    "goto :eof",
    ":linger_cli_shim",
    '"%~dp0linger-cli.exe" %*',
  );

  // Every batch FileWrite in installer.nsi lives inside WriteCliCmdWrapper so
  // no sibling ANSI batch writer can bypass DisableDelayedExpansion or %~dp0.
  const allFileWrites = getActiveNsisLines(script).filter((line) =>
    /^FileWrite\b/.test(line),
  );
  const wrapperFileWrites = getActiveNsisLines(wrapperFn).filter((line) =>
    /^FileWrite\b/.test(line),
  );
  expect(wrapperFileWrites.length).toBe(WINDOWS_CLI_CMD_WRAPPER_LINES.length);
  const nonWrapperFileWrites = allFileWrites.filter(
    (line) => !wrapperFileWrites.includes(line),
  );
  expect(nonWrapperFileWrites).toEqual([
    'FileWrite $0 \'{"schema":1,"version":"${VERSION}","dir":"$TargetAppDirName"}$\\n\'',
    "FileWrite $0 '// Forwarded by LingerX thin launcher to active app-<version>.$\\n'",
  ]);

  // Verify zero unreferenced NSIS functions (makensis warns on dead functions).
  const builtinCallbacks = new Set([
    ".onInit",
    ".onInstSuccess",
    ".onInstFailed",
  ]);
  const muiCallbacks = new Set<string>();
  const calledFunctions = new Set<string>();
  const definedFunctions = new Set<string>();
  for (const line of getActiveNsisLines(`${script}\n${versionedHelper}`)) {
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

it("executes the real installer.nsi CLI wrapper caller block with reparse checks and emits encoding-independent DisableDelayedExpansion wrappers across adversarial paths (#2827, #3031, Findings 8 & 9)", () => {
  const functions = parseNsisFunctions(`${script}\n${versionedHelper}`);
  const wrapperFn = functions.get("WriteCliCmdWrapper");
  expect(wrapperFn).toBeDefined();

  const callerBlock = compileNsisBlock(extractCliWrapperCallerBlock(script));

  const cp936CjkPrefix = `C:\\${"\u4e2d".repeat(180)}\\${"\u6587".repeat(180)}\\${"\u76ee".repeat(150)}`;
  expect(cp936CjkPrefix).toHaveLength(515);
  expect(encodeCp936ChunkWithLimit(cp936CjkPrefix).truncated).toBe(true);

  const maxCallerInstDirChars =
    NSIS_MAX_STRING_CHARS -
    "\\app-0.2.9\\resources\\launcher\\linger-cli.exe".length;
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
    const targetVersionDir = `${testCase.instDir}\\app-0.2.9`;
    const shimSrc = `${targetVersionDir}\\resources\\launcher\\linger-cli.exe`;
    const run = runNsisBlockWithVfs({
      entryBlock: callerBlock,
      functions,
      instDir: testCase.instDir,
      initialVars: { $TargetVersionDir: targetVersionDir },
      initialFiles: new Map([[shimSrc, "MZ-cli-shim"]]),
    });

    const expectedBinDir = `${testCase.instDir}\\bin`;
    expect(run.errorFlag, `${testCase.label} errorFlag`).toBe(false);
    expect(run.pathUpdateCalls, `${testCase.label} HKCU Path update`).toBe(1);
    expect(run.wmSettingChangeCalls, `${testCase.label} WM_SETTINGCHANGE`).toBe(
      1,
    );
    expect(run.envVarCalls, `${testCase.label} env var lifecycle`).toEqual([
      truncateNsisString(
        `Kernel32::SetEnvironmentVariable(t "LINGERX_BIN_DIR", t "${expectedBinDir}")`,
      ),
      'Kernel32::SetEnvironmentVariable(t "LINGERX_BIN_DIR", n)',
    ]);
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

    const expectedShimPath = `${expectedBinDir}\\linger-cli.exe`;
    expect(run.files.get(expectedShimPath)).toBe("MZ-cli-shim");
    const expectedWrapperPaths = [
      `${expectedBinDir}\\linger.cmd`,
      `${expectedBinDir}\\lingerx.cmd`,
    ];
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
        expect(encoded.encodedBytes).toBeLessThanOrEqual(
          NSIS_FILEWRITE_MAX_BYTES,
        );
      }

      // 1. Versioned layout with bin\linger-cli.exe delegates directly to linger-cli.exe
      //    (which shares winupdate's exact JSON parser, SemVer ordering & reparse checks).
      const versionedSim = simulateCmdBatchWrapper(actualContent, {
        delayedExpansionInitiallyOn: true,
        wrapperDir: `${expectedBinDir}\\`,
        env,
        args,
        vfs: { hasCliShim: true },
      });
      expect(versionedSim.delayedExpansionAtInvocation).toBe(false);
      expect(
        versionedSim.commandLine,
        `${testCase.label} versioned expansion (${wrapperPath})`,
      ).toBe(
        `"${expectedBinDir}\\linger-cli.exe" --msg "!HIJACK_VAR!" --env "%TEMP%"`,
      );

      // 2. Legacy flat install without linger-cli.exe falls back to flat daemon.
      const flatSim = simulateCmdBatchWrapper(actualContent, {
        delayedExpansionInitiallyOn: true,
        wrapperDir: `${expectedBinDir}\\`,
        env,
        args,
        vfs: { hasCliShim: false, hasFlatDaemon: true },
      });
      expect(flatSim.delayedExpansionAtInvocation).toBe(false);
      expect(
        flatSim.commandLine,
        `${testCase.label} legacy flat fallback (${wrapperPath})`,
      ).toBe(
        `"${expectedBinDir}\\..\\resources\\computer\\linger-computer-daemon.exe" cli --msg "!HIJACK_VAR!" --env "%TEMP%"`,
      );
    }
  }
});

it("refuses CLI shim and wrapper installation through reparse points without triggering .onInstFailed or updating HKCU PATH (Finding 8 & R2 P2)", () => {
  const functions = parseNsisFunctions(`${script}\n${versionedHelper}`);
  const callerBlock = compileNsisBlock(extractCliWrapperCallerBlock(script));
  const instDir = "C:\\Users\\Alice\\LingerX";
  const targetVersionDir = `${instDir}\\app-0.2.9`;
  const shimSrc = `${targetVersionDir}\\resources\\launcher\\linger-cli.exe`;
  const binDir = `${instDir}\\bin`;
  const shimDst = `${binDir}\\linger-cli.exe`;
  const lingerCmd = `${binDir}\\linger.cmd`;
  const lingerxCmd = `${binDir}\\lingerx.cmd`;

  for (const reparseTarget of [
    instDir,
    binDir,
    shimDst,
    lingerCmd,
    lingerxCmd,
  ]) {
    const initialFiles = new Map([[shimSrc, "MZ-cli-shim"]]);
    if (
      reparseTarget === shimDst ||
      reparseTarget === lingerCmd ||
      reparseTarget === lingerxCmd
    ) {
      initialFiles.set(reparseTarget, "REPARSE-TARGET-UNMODIFIED");
    }
    const run = runNsisBlockWithVfs({
      entryBlock: callerBlock,
      functions,
      instDir,
      initialVars: { $TargetVersionDir: targetVersionDir },
      initialFiles,
      reparsePaths: new Set([reparseTarget]),
    });
    expect(
      run.errorFlag,
      `reparse at ${reparseTarget} must remain non-fatal (errorFlag === false)`,
    ).toBe(false);
    expect(
      run.pathUpdateCalls,
      `reparse at ${reparseTarget} must skip HKCU PATH update`,
    ).toBe(0);
    expect(
      run.wmSettingChangeCalls,
      `reparse at ${reparseTarget} must skip WM_SETTINGCHANGE`,
    ).toBe(0);
    expect(
      run.envVarCalls,
      `reparse at ${reparseTarget} must not set LINGERX_BIN_DIR`,
    ).toEqual([]);
    expect(
      run.detailLogs.some((msg) => msg.startsWith("Warning:")),
      `reparse at ${reparseTarget} emits warning`,
    ).toBe(true);
    expect(
      run.detailLogs.some(
        (msg) =>
          msg.includes("desktop installation succeeded") &&
          msg.includes("skipping user PATH update") &&
          msg.includes("next healthy startup"),
      ),
      `reparse at ${reparseTarget} logs deferred reconciliation warning`,
    ).toBe(true);
    expect(run.openHandles.size, `reparse at ${reparseTarget} handles`).toBe(0);
    expect(run.remainingStack, `reparse at ${reparseTarget} stack`).toEqual([
      "caller-stack-sentinel",
    ]);
    if (reparseTarget === instDir || reparseTarget === binDir) {
      expect(run.files.has(shimDst)).toBe(false);
      expect(run.files.has(lingerCmd)).toBe(false);
      expect(run.files.has(lingerxCmd)).toBe(false);
    } else if (reparseTarget === shimDst) {
      expect(run.files.get(shimDst)).toBe("REPARSE-TARGET-UNMODIFIED");
      expect(run.files.has(lingerCmd)).toBe(false);
      expect(run.files.has(lingerxCmd)).toBe(false);
    } else {
      expect(run.files.get(reparseTarget)).toBe("REPARSE-TARGET-UNMODIFIED");
    }
  }
});

it("executes real installer.nsi ChooseInstallVersionDir and launcher/pointer swap proving same-version reinstall and repeat-setup flat preservation (Findings 4 & 5)", () => {
  const functions = parseNsisFunctions(`${script}\n${versionedHelper}`);
  const instDir = "C:\\Users\\Alice\\LingerX";
  const chooseFn = functions.get("ChooseInstallVersionDir");
  expect(chooseFn).toBeDefined();

  // Finding 4: when app-0.2.9 already exists and is active, ChooseInstallVersionDir
  // allocates an unused sibling app-0.2.9-<filetime> without deleting app-0.2.9!
  const activeDir = `${instDir}\\app-0.2.9`;
  const activeExe = `${activeDir}\\LingerX.exe`;
  const pointerPath = `${instDir}\\current.json`;
  const activePointer = '{"schema":1,"version":"0.2.9","dir":"app-0.2.9"}\n';
  const chooseRun = runNsisBlockWithVfs({
    entryBlock: chooseFn!,
    functions,
    instDir,
    initialDirs: new Set([activeDir]),
    initialFiles: new Map([
      [activeExe, "ACTIVE-LIVE-0.2.9"],
      [pointerPath, activePointer],
    ]),
    fakeFileTime: "134170000000000001",
  });
  expect(chooseRun.errorFlag).toBe(false);
  expect(chooseRun.registers.get("$TargetAppDirName")).toBe(
    "app-0.2.9-134170000000000001",
  );
  expect(chooseRun.registers.get("$TargetVersionDir")).toBe(
    `${instDir}\\app-0.2.9-134170000000000001`,
  );
  // Existing active payload and pointer stay 100% untouched!
  expect(chooseRun.files.get(activeExe)).toBe("ACTIVE-LIVE-0.2.9");
  expect(chooseRun.files.get(pointerPath)).toBe(activePointer);

  // Extract the real launcher + pointer transaction block from Section "LingerX".
  const section = block('Section "LingerX"', "SectionEnd");
  const txStart = section.indexOf("payload_extracted:");
  const txEnd = section.indexOf("pointer_backup_done:");
  expect(txStart).toBeGreaterThan(-1);
  expect(txEnd).toBeGreaterThan(txStart);
  const txBlock = compileNsisBlock(
    section.slice(txStart, txEnd + "pointer_backup_done:".length),
  );

  // Finding 5 (Install #1 on flat install): preserves genuine flat app under
  // .LingerX-legacy-exe-nsis.exe and installs thin launcher + current.json.
  const firstDir = `${instDir}\\app-0.2.9`;
  const install1 = runNsisBlockWithVfs({
    entryBlock: txBlock,
    functions,
    instDir,
    initialVars: {
      $TargetAppDirName: "app-0.2.9",
      $TargetVersionDir: firstDir,
    },
    initialDirs: new Set([firstDir]),
    initialFiles: new Map([
      [`${instDir}\\LingerX.exe`, "GENUINE-FLAT-ELECTRON-APP"],
      [`${firstDir}\\LingerX.exe`, "NEW-VERSIONED-APP-1"],
      [`${firstDir}\\resources\\launcher\\LingerX.exe`, "THIN-LAUNCHER-1"],
    ]),
  });
  expect(install1.abortedMessage).toBeUndefined();
  expect(install1.files.get(`${instDir}\\.LingerX-legacy-exe-nsis.exe`)).toBe(
    "GENUINE-FLAT-ELECTRON-APP",
  );
  expect(install1.files.get(`${instDir}\\LingerX.exe`)).toBe("THIN-LAUNCHER-1");
  expect(install1.files.get(pointerPath)).toBe(
    '{"schema":1,"version":"0.2.9","dir":"app-0.2.9"}\n',
  );

  // Finding 5 (Install #2 before first healthy boot): MUST keep genuine flat app
  // in .LingerX-legacy-exe-nsis.exe untouched and save thin launcher 1 under
  // .LingerX-old-launcher-nsis.exe!
  const secondDir = `${instDir}\\app-0.2.9-134170000000000001`;
  const install2Files = new Map(install1.files);
  install2Files.set(`${secondDir}\\LingerX.exe`, "NEW-VERSIONED-APP-2");
  install2Files.set(
    `${secondDir}\\resources\\launcher\\LingerX.exe`,
    "THIN-LAUNCHER-2",
  );
  const install2 = runNsisBlockWithVfs({
    entryBlock: txBlock,
    functions,
    instDir,
    initialVars: {
      $TargetAppDirName: "app-0.2.9-134170000000000001",
      $TargetVersionDir: secondDir,
    },
    initialDirs: new Set([firstDir, secondDir]),
    initialFiles: install2Files,
  });
  expect(install2.abortedMessage).toBeUndefined();
  expect(install2.files.get(`${instDir}\\.LingerX-legacy-exe-nsis.exe`)).toBe(
    "GENUINE-FLAT-ELECTRON-APP",
  );
  expect(install2.files.get(`${instDir}\\.LingerX-old-launcher-nsis.exe`)).toBe(
    "THIN-LAUNCHER-1",
  );
  expect(install2.files.get(`${instDir}\\LingerX.exe`)).toBe("THIN-LAUNCHER-2");
  expect(install2.files.get(pointerPath)).toBe(
    '{"schema":1,"version":"0.2.9","dir":"app-0.2.9-134170000000000001"}\n',
  );

  // Finding 4 + 5 (Failed Install #2 during pointer write): rolls back outer
  // launcher to THIN-LAUNCHER-1, restores prior current.json -> app-0.2.9,
  // removes ONLY the failed sibling dir, AND keeps GENUINE-FLAT-ELECTRON-APP intact!
  const failedInstall2 = runNsisBlockWithVfs({
    entryBlock: txBlock,
    functions,
    instDir,
    initialVars: {
      $TargetAppDirName: "app-0.2.9-134170000000000001",
      $TargetVersionDir: secondDir,
    },
    initialDirs: new Set([firstDir, secondDir]),
    initialFiles: new Map(install2Files),
    failFileOpenPaths: new Set([pointerPath]),
  });
  expect(failedInstall2.abortedMessage).toContain("pointer");
  expect(failedInstall2.registers.get("$Replacing")).toBe("0");
  expect(
    failedInstall2.files.get(`${instDir}\\.LingerX-legacy-exe-nsis.exe`),
  ).toBe("GENUINE-FLAT-ELECTRON-APP");
  expect(failedInstall2.files.get(`${instDir}\\LingerX.exe`)).toBe(
    "THIN-LAUNCHER-1",
  );
  expect(failedInstall2.files.get(pointerPath)).toBe(
    '{"schema":1,"version":"0.2.9","dir":"app-0.2.9"}\n',
  );
  expect(failedInstall2.files.get(`${firstDir}\\LingerX.exe`)).toBe(
    "NEW-VERSIONED-APP-1",
  );
  expect(failedInstall2.files.has(`${secondDir}\\LingerX.exe`)).toBe(false);
});

it("cleans up partial CLI wrappers, warns non-fatally without setting NSIS errorFlag, and skips HKCU PATH updates on post-commit CLI failures (#2827, #3031, R2 P2)", () => {
  const functions = parseNsisFunctions(`${script}\n${versionedHelper}`);
  const callerBlock = compileNsisBlock(extractCliWrapperCallerBlock(script));
  const instDir = `C:\\Users\\Alice\\${"\u4e2d".repeat(140)}\\dir_100%OS%_test`;
  const targetVersionDir = `${instDir}\\app-0.2.9`;
  const shimSrc = `${targetVersionDir}\\resources\\launcher\\linger-cli.exe`;
  const binDir = `${instDir}\\bin`;
  const shimDst = `${binDir}\\linger-cli.exe`;
  const lingerCmd = `${binDir}\\linger.cmd`;
  const lingerxCmd = `${binDir}\\lingerx.cmd`;

  const expectNonFatalCliDeferral = (
    run: ReturnType<typeof runNsisBlockWithVfs>,
    label: string,
  ) => {
    expect(run.errorFlag, `${label} errorFlag must remain false`).toBe(false);
    expect(run.pathUpdateCalls, `${label} must skip HKCU PATH update`).toBe(0);
    expect(
      run.wmSettingChangeCalls,
      `${label} must skip WM_SETTINGCHANGE`,
    ).toBe(0);
    expect(run.envVarCalls, `${label} must not touch LINGERX_BIN_DIR`).toEqual(
      [],
    );
    expect(run.openHandles.size, `${label} open handles`).toBe(0);
    expect(run.remainingStack, `${label} stack`).toEqual([
      "caller-stack-sentinel",
    ]);
    expect(
      run.detailLogs.some(
        (msg) =>
          msg.includes("Warning:") &&
          msg.includes("desktop installation succeeded") &&
          msg.includes("skipping user PATH update") &&
          msg.includes("next healthy startup"),
      ),
      `${label} deferred CLI warning`,
    ).toBe(true);
  };

  // Baseline succeeds, updates HKCU PATH, and tells us the total FileWrite count across both wrappers.
  const baseline = runNsisBlockWithVfs({
    entryBlock: callerBlock,
    functions,
    instDir,
    initialVars: { $TargetVersionDir: targetVersionDir },
    initialFiles: new Map([[shimSrc, "MZ-cli-shim"]]),
  });
  expect(baseline.errorFlag).toBe(false);
  expect(baseline.pathUpdateCalls).toBe(1);
  expect(baseline.wmSettingChangeCalls).toBe(1);
  expect(baseline.fileWriteCallCount).toBe(
    WINDOWS_CLI_CMD_WRAPPER_LINES.length * 2,
  );
  const writesPerWrapper = baseline.fileWriteCallCount / 2;

  // 0a. Simulated CreateDirectory failure on $INSTDIR\bin: non-fatal, no writes, PATH skipped.
  const createBinFail = runNsisBlockWithVfs({
    entryBlock: callerBlock,
    functions,
    instDir,
    initialVars: { $TargetVersionDir: targetVersionDir },
    initialFiles: new Map([[shimSrc, "MZ-cli-shim"]]),
    failCreateDirPaths: new Set([binDir]),
  });
  expectNonFatalCliDeferral(createBinFail, "CreateDirectory bin");
  expect(createBinFail.files.has(shimDst)).toBe(false);
  expect(createBinFail.files.has(lingerCmd)).toBe(false);
  expect(createBinFail.files.has(lingerxCmd)).toBe(false);

  // 0b. Simulated CopyFiles failure on bin\linger-cli.exe: non-fatal, no wrappers, PATH skipped.
  const copyShimFail = runNsisBlockWithVfs({
    entryBlock: callerBlock,
    functions,
    instDir,
    initialVars: { $TargetVersionDir: targetVersionDir },
    initialFiles: new Map([[shimSrc, "MZ-cli-shim"]]),
    failCopyDestinations: new Set([shimDst]),
  });
  expectNonFatalCliDeferral(copyShimFail, "CopyFiles linger-cli.exe");
  expect(copyShimFail.files.has(shimDst)).toBe(false);
  expect(copyShimFail.files.has(lingerCmd)).toBe(false);
  expect(copyShimFail.files.has(lingerxCmd)).toBe(false);
  expect(
    copyShimFail.detailLogs.some((msg) => msg.includes("linger-cli.exe")),
  ).toBe(true);

  // 1. Simulated FileOpen failure on linger.cmd: no partial linger.cmd, lingerx.cmd intact, non-fatal, PATH skipped.
  const openFailLinger = runNsisBlockWithVfs({
    entryBlock: callerBlock,
    functions,
    instDir,
    initialVars: { $TargetVersionDir: targetVersionDir },
    initialFiles: new Map([[shimSrc, "MZ-cli-shim"]]),
    failFileOpenPaths: new Set([lingerCmd]),
  });
  expectNonFatalCliDeferral(openFailLinger, "FileOpen linger.cmd");
  expect(openFailLinger.files.has(lingerCmd)).toBe(false);
  expect(openFailLinger.files.get(lingerxCmd)).toBe(EXPECTED_CLI_CMD_WRAPPER);

  // 2. Simulated FileOpen failure on lingerx.cmd: linger.cmd intact, no lingerx.cmd, non-fatal, PATH skipped.
  const openFailLingerx = runNsisBlockWithVfs({
    entryBlock: callerBlock,
    functions,
    instDir,
    initialVars: { $TargetVersionDir: targetVersionDir },
    initialFiles: new Map([[shimSrc, "MZ-cli-shim"]]),
    failFileOpenPaths: new Set([lingerxCmd]),
  });
  expectNonFatalCliDeferral(openFailLingerx, "FileOpen lingerx.cmd");
  expect(openFailLingerx.files.get(lingerCmd)).toBe(EXPECTED_CLI_CMD_WRAPPER);
  expect(openFailLingerx.files.has(lingerxCmd)).toBe(false);

  // 3. Simulated mid-stream FileWrite failures at EVERY write site of linger.cmd:
  //    partial file closed and deleted, non-fatal warning, PATH skipped, stack clean, lingerx.cmd intact.
  for (let failAt = 1; failAt <= writesPerWrapper; failAt += 1) {
    const writeFail = runNsisBlockWithVfs({
      entryBlock: callerBlock,
      functions,
      instDir,
      initialVars: { $TargetVersionDir: targetVersionDir },
      initialFiles: new Map([[shimSrc, "MZ-cli-shim"]]),
      failOnFileWriteCall: failAt,
    });
    expectNonFatalCliDeferral(writeFail, `linger.cmd write #${failAt}`);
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
  //    linger.cmd intact, partial lingerx.cmd closed and deleted, non-fatal warning, PATH skipped.
  for (
    let failAt = writesPerWrapper + 1;
    failAt <= writesPerWrapper * 2;
    failAt += 1
  ) {
    const writeFailLingerx = runNsisBlockWithVfs({
      entryBlock: callerBlock,
      functions,
      instDir,
      initialVars: { $TargetVersionDir: targetVersionDir },
      initialFiles: new Map([[shimSrc, "MZ-cli-shim"]]),
      failOnFileWriteCall: failAt,
    });
    expectNonFatalCliDeferral(writeFailLingerx, `lingerx.cmd write #${failAt}`);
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

    const functions = parseNsisFunctions(`${script}\n${versionedHelper}`);
    const callerBlock = compileNsisBlock(extractCliWrapperCallerBlock(script));
    const generated = runNsisBlockWithVfs({
      entryBlock: callerBlock,
      functions,
      instDir: "C:\\LingerX",
      initialVars: { $TargetVersionDir: "C:\\LingerX\\app-0.2.9" },
      initialFiles: new Map([
        ["C:\\LingerX\\app-0.2.9\\resources\\launcher\\linger-cli.exe", "MZ"],
      ]),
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

    let builtCliShimPath: string | undefined;
    const ensureWindowsCliShim = (): string => {
      if (builtCliShimPath && existsSync(builtCliShimPath)) {
        return builtCliShimPath;
      }
      const prebuilt = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../dist/computer/win32-x64/linger-cli-shim.exe",
      );
      if (existsSync(prebuilt)) {
        builtCliShimPath = prebuilt;
        return prebuilt;
      }
      const localDaemonDir = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../../computer/local-daemon",
      );
      const outShim = path.join(work, "linger-cli-shim.exe");
      const buildRes = spawnSync(
        "go",
        ["build", "-trimpath", "-o", outShim, "./cmd/linger-cli-shim"],
        {
          cwd: localDaemonDir,
          encoding: "utf8",
          windowsHide: true,
        },
      );
      expect(
        buildRes.status,
        `go build ./cmd/linger-cli-shim failed: ${buildRes.stderr}`,
      ).toBe(0);
      builtCliShimPath = outShim;
      return outShim;
    };

    const installAt = (
      dirName: string,
      opts: {
        readonly layout?: "versioned" | "flat";
        readonly currentJson?: string | null;
        readonly versions?: readonly string[];
      } = {},
    ) => {
      const layout = opts.layout ?? "versioned";
      const instDir = path.join(work, dirName);
      const binDir = path.join(instDir, "bin");
      mkdirSync(binDir, { recursive: true });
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
      if (layout === "flat") {
        const daemonDir = path.join(instDir, "resources", "computer");
        mkdirSync(daemonDir, { recursive: true });
        const daemonExe = path.join(daemonDir, "linger-computer-daemon.exe");
        stageFakeDaemonExe(daemonExe);
        return { instDir, binDir, daemonExe };
      }
      copyFileSync(ensureWindowsCliShim(), path.join(binDir, "linger-cli.exe"));
      const versions = opts.versions ?? ["0.2.8", "0.2.9"];
      let activeDaemonExe = "";
      for (const ver of versions) {
        const verDir = path.join(instDir, `app-${ver}`);
        const daemonDir = path.join(verDir, "resources", "computer");
        mkdirSync(daemonDir, { recursive: true });
        writeFileSync(path.join(verDir, "LingerX.exe"), `MZ-app-${ver}`);
        const daemonExe = path.join(daemonDir, "linger-computer-daemon.exe");
        stageFakeDaemonExe(daemonExe);
        if (ver === "0.2.9" || activeDaemonExe === "") {
          activeDaemonExe = daemonExe;
        }
      }
      if (opts.currentJson !== null) {
        writeFileSync(
          path.join(instDir, "current.json"),
          opts.currentJson ??
            '{"schema":1,"version":"0.2.9","dir":"app-0.2.9"}\n',
          "utf8",
        );
      }
      return { instDir, binDir, daemonExe: activeDaemonExe };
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
      runCmdLine: (
        command: string,
        opts: {
          readonly env: NodeJS.ProcessEnv;
          readonly delayedExpansion?: boolean;
        },
      ) => {
        const comspec =
          Object.entries(process.env).find(
            ([key]) => key.toUpperCase() === "COMSPEC",
          )?.[1] ?? "cmd.exe";
        const flags = opts.delayedExpansion
          ? ["/d", "/v:on", "/s", "/c"]
          : ["/d", "/s", "/c"];
        return spawnSync(comspec, [...flags, `"${command}"`], {
          cwd: probeCwd,
          env: opts.env,
          encoding: "utf8",
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
      },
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
          const res = ws.runCmdLine(`${cmdName} --version`, {
            env,
            delayedExpansion: true,
          });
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

        const res = ws.runCmdLine(`"${parentBat}"`, { env });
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
          const directRes = ws.runCmdLine(
            `linger --exit-code ${expectedCode}`,
            {
              env: mergeWinEnv({
                ERRORLEVEL: expectedCode === 0 ? "99" : "0",
                LINGER_TEST_PROBE_OUT: ws.probeOut,
                PATH: `${inst.binDir};${getCurrentPath()}`,
                PATHEXT: ".COM;.EXE;.BAT;.CMD",
              }),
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
        const resNoDelay = ws.runCmdLine(`"${callerNoDelay}"`, { env });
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
        const resDelayed = ws.runCmdLine(`"${callerDelayed}"`, {
          env,
          delayedExpansion: true,
        });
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
        const resCallDelayed = ws.runCmdLine(`"${callerCallDelayed}"`, {
          env,
          delayedExpansion: true,
        });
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
          const res = ws.runCmdLine(command, { env });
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

        const cp936Probe = ws.runCmdLine("chcp 936 >nul", { env });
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

        for (const [delayedExpansion, cmdName, label] of [
          [false, "linger", "plain"],
          [true, "lingerx", "delayed"],
        ] as const) {
          ws.clearProbe();
          const res = ws.runCmdLine(`${cmdName} --version --mode ${label}`, {
            env,
            delayedExpansion,
          });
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

  it.runIf(process.platform === "win32")(
    "falls back to legacy flat daemon when current.json is absent and preserves safety across flat-to-versioned upgrades",
    () => {
      const ws = createProbeWorkspace();
      try {
        const flatInst = ws.installAt("dir_flat_!HIJACK_VAR!", {
          layout: "flat",
        });
        const env = mergeWinEnv({
          HIJACK_VAR: "PWNED",
          LINGER_TEST_PROBE_OUT: ws.probeOut,
          PATH: `${flatInst.binDir};${getCurrentPath()}`,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        });

        ws.clearProbe();
        const res = ws.runCmdLine("linger --version --layout flat", {
          env,
          delayedExpansion: true,
        });
        expect(res.error).toBeUndefined();
        expect(res.status, `flat stderr: ${res.stderr}`).toBe(0);
        const probe = ws.readProbe();
        expect(normalizeWinPath(probe.execPath)).toBe(
          normalizeWinPath(flatInst.daemonExe),
        );
        expect(probe.argv).toEqual(["--version", "--layout", "flat"]);
      } finally {
        ws.cleanup();
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "matches GUI launcher version selection for reformatted JSON whitespace and descending SemVer fallback without pointer (Finding 9)",
    () => {
      const ws = createProbeWorkspace();
      try {
        // 1. Valid schema 1 pointer with whitespace around colons selects 0.2.9 even when 0.2.10 exists.
        const spacedInst = ws.installAt("dir_json_whitespace", {
          versions: ["0.2.8", "0.2.9", "0.2.10"],
          currentJson:
            '{\n  "schema" : 1 ,\n  "version" : "0.2.9" ,\n  "dir" : "app-0.2.9"\n}\n',
        });
        const envSpaced = mergeWinEnv({
          LINGER_TEST_PROBE_OUT: ws.probeOut,
          PATH: `${spacedInst.binDir};${getCurrentPath()}`,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        });
        ws.clearProbe();
        const resSpaced = ws.runCmdLine("linger --version --case spaced", {
          env: envSpaced,
        });
        expect(resSpaced.status, `stderr: ${resSpaced.stderr}`).toBe(0);
        expect(normalizeWinPath(ws.readProbe().execPath)).toBe(
          normalizeWinPath(
            path.join(
              spacedInst.instDir,
              "app-0.2.9",
              "resources",
              "computer",
              "linger-computer-daemon.exe",
            ),
          ),
        );

        // 2. Missing current.json & no flat daemon selects highest SemVer app-0.2.10 even when created first.
        const fallbackInst = ws.installAt("dir_semver_fallback", {
          versions: ["0.2.10", "0.2.9"],
          currentJson: null,
        });
        const envFallback = mergeWinEnv({
          LINGER_TEST_PROBE_OUT: ws.probeOut,
          PATH: `${fallbackInst.binDir};${getCurrentPath()}`,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        });
        ws.clearProbe();
        const resFallback = ws.runCmdLine("linger --version --case semver", {
          env: envFallback,
        });
        expect(resFallback.status, `stderr: ${resFallback.stderr}`).toBe(0);
        expect(normalizeWinPath(ws.readProbe().execPath)).toBe(
          normalizeWinPath(
            path.join(
              fallbackInst.instDir,
              "app-0.2.10",
              "resources",
              "computer",
              "linger-computer-daemon.exe",
            ),
          ),
        );
      } finally {
        ws.cleanup();
      }
    },
  );
});

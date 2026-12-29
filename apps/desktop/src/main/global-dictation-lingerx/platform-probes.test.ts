import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  WINDOWS_ATOMIC_PASTE_PS,
  WINDOWS_INJECT_TIMEOUT_MS,
  WINDOWS_PROBE_COLD_TIMEOUT_MS,
  WINDOWS_PROBE_WARM_TIMEOUT_MS,
  WINDOWS_UIA_PROBE_PS,
  WINDOWS_UIA_WORKER_IDLE_TTL_MS,
  WINDOWS_UIA_WORKER_PS,
  createDefaultPlatformProbe,
  createDefaultTextInjector,
  isLosslessPlainTextClipboard,
  parseAtomicPasteOutput,
  parseLinuxFocusProbeOutput,
  parseWindowsFocusProbeOutput,
  type HiddenExecFileFn,
  type PlatformProbeSpawnImpl,
} from "./platform-probes.js";

describe("P1-1: Clipboard preservation & safe restore", () => {
  it("identifies lossless plain-text clipboard formats vs rich/image/file formats", () => {
    expect(isLosslessPlainTextClipboard([])).toBe(true);
    expect(isLosslessPlainTextClipboard(["text/plain"])).toBe(true);
    expect(
      isLosslessPlainTextClipboard([
        "text/plain;charset=utf-8",
        "public.utf8-plain-text",
      ]),
    ).toBe(true);

    expect(isLosslessPlainTextClipboard(["image/png"])).toBe(false);
    expect(isLosslessPlainTextClipboard(["text/plain", "image/png"])).toBe(
      false,
    );
    expect(isLosslessPlainTextClipboard(["text/plain", "text/html"])).toBe(
      false,
    );
    expect(isLosslessPlainTextClipboard(["text/rtf"])).toBe(false);
    expect(isLosslessPlainTextClipboard(["public.file-url"])).toBe(false);
  });

  it("fails closed before mutating clipboard when readText() throws", async () => {
    const writeText = vi.fn();
    const execCommand = vi.fn() as unknown as HiddenExecFileFn;
    const injector = createDefaultTextInjector({
      platform: "darwin",
      clipboard: {
        availableFormats: () => ["text/plain"],
        readText: () => {
          throw new Error("clipboard locked");
        },
        writeText,
      },
      execCommand,
    });

    const result = await injector.injectText("dictated text");
    expect(result).toMatchObject({
      ok: false,
      reason: "clipboard_preserve_failed",
    });
    expect(writeText).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("fails closed before mutating clipboard when non-text format (image/png) is present", async () => {
    const writeText = vi.fn();
    const readText = vi.fn(() => "fallback alt text");
    const execCommand = vi.fn() as unknown as HiddenExecFileFn;
    const injector = createDefaultTextInjector({
      platform: "darwin",
      clipboard: {
        availableFormats: () => ["image/png"],
        readText,
        writeText,
      },
      execCommand,
    });

    const result = await injector.injectText("dictated text");
    expect(result).toMatchObject({
      ok: false,
      reason: "clipboard_preserve_failed",
    });
    expect(writeText).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("fails closed when availableFormats() throws", async () => {
    const writeText = vi.fn();
    const execCommand = vi.fn() as unknown as HiddenExecFileFn;
    const injector = createDefaultTextInjector({
      platform: "win32",
      clipboard: {
        availableFormats: () => {
          throw new Error("format probe error");
        },
        readText: () => "saved",
        writeText,
      },
      execCommand,
    });

    const result = await injector.injectText("dictated text");
    expect(result).toMatchObject({
      ok: false,
      reason: "clipboard_preserve_failed",
    });
    expect(writeText).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("restores exact prior clipboard text and retries once on transient restore error", async () => {
    let current = "important prior clipboard";
    let writeCalls = 0;
    const clipboard = {
      availableFormats: () => ["text/plain"],
      readText: () => current,
      writeText: vi.fn((value: string) => {
        writeCalls += 1;
        // 1st write sets dictated text; 2nd write (first restore attempt) fails transiently; 3rd succeeds.
        if (writeCalls === 2) {
          throw new Error("transient clipboard busy");
        }
        current = value;
      }),
    };
    const execCommand: HiddenExecFileFn = vi.fn(async () => ({
      stdout: JSON.stringify({ status: "injected" }),
      stderr: "",
    }));

    const injector = createDefaultTextInjector({
      platform: "darwin",
      clipboard,
      execCommand,
      restoreRetryAttempts: 2,
      restoreRetryDelayMs: 0,
    });

    const result = await injector.injectText("fresh dictation");
    expect(result).toEqual({ ok: true, method: "paste_restore" });
    expect(current).toBe("important prior clipboard");
    expect(clipboard.writeText).toHaveBeenCalledTimes(3);
    expect(clipboard.writeText).toHaveBeenLastCalledWith(
      "important prior clipboard",
    );
  });

  it("surfaces clipboardRestoreFailed when every restore attempt fails (never overwrites with empty string)", async () => {
    const writes: string[] = [];
    const clipboard = {
      availableFormats: () => ["text/plain"],
      readText: () => "saved text",
      writeText: vi.fn((value: string) => {
        writes.push(value);
        if (writes.length >= 2) {
          throw new Error("clipboard permanently locked");
        }
      }),
    };
    const execCommand: HiddenExecFileFn = vi.fn(async () => ({
      stdout: JSON.stringify({ status: "injected" }),
      stderr: "",
    }));

    const injector = createDefaultTextInjector({
      platform: "win32",
      clipboard,
      execCommand,
      restoreRetryAttempts: 1,
      restoreRetryDelayMs: 0,
    });

    const result = await injector.injectText("fresh dictation");
    expect(result).toEqual({
      ok: true,
      method: "paste_restore",
      clipboardRestoreFailed: true,
    });
    // Every restore attempt attempted the real saved string, never "".
    expect(writes).toEqual(["fresh dictation", "saved text", "saved text"]);
  });

  it("aborts cleanly at every async boundary without mutating clipboard or running paste after abort", async () => {
    // 1. Pre-aborted signal on entry: zero clipboard or paste runner calls.
    const preAborted = new AbortController();
    preAborted.abort();
    const preFormats = vi.fn(() => ["text/plain"]);
    const preRead = vi.fn(() => "saved");
    const preWrite = vi.fn();
    const preExec = vi.fn() as unknown as HiddenExecFileFn;
    const preInjector = createDefaultTextInjector({
      platform: "darwin",
      clipboard: {
        availableFormats: preFormats,
        readText: preRead,
        writeText: preWrite,
      },
      execCommand: preExec,
    });
    const preResult = await preInjector.injectText("should not run", {
      signal: preAborted.signal,
    });
    expect(preResult).toMatchObject({ ok: false, reason: "injection_failed" });
    expect(preFormats).not.toHaveBeenCalled();
    expect(preRead).not.toHaveBeenCalled();
    expect(preWrite).not.toHaveBeenCalled();
    expect(preExec).not.toHaveBeenCalled();

    // 2. Abort while availableFormats() is pending: zero readText/writeText/paste calls.
    let resolveFormats!: (formats: readonly string[]) => void;
    const formatsAbort = new AbortController();
    const afterFormatsRead = vi.fn(() => "saved");
    const afterFormatsWrite = vi.fn();
    const afterFormatsExec = vi.fn() as unknown as HiddenExecFileFn;
    const formatsInjector = createDefaultTextInjector({
      platform: "win32",
      clipboard: {
        availableFormats: () =>
          new Promise<readonly string[]>((resolve) => {
            resolveFormats = resolve;
          }),
        readText: afterFormatsRead,
        writeText: afterFormatsWrite,
      },
      execCommand: afterFormatsExec,
    });
    const formatsPromise = formatsInjector.injectText("dictated", {
      signal: formatsAbort.signal,
    });
    formatsAbort.abort();
    resolveFormats(["text/plain"]);
    const formatsResult = await formatsPromise;
    expect(formatsResult).toMatchObject({
      ok: false,
      reason: "injection_failed",
    });
    expect(afterFormatsRead).not.toHaveBeenCalled();
    expect(afterFormatsWrite).not.toHaveBeenCalled();
    expect(afterFormatsExec).not.toHaveBeenCalled();

    // 3. Abort while readText() is pending: zero writeText or paste runner calls.
    let resolveRead!: (value: string) => void;
    const readAbort = new AbortController();
    const afterReadWrite = vi.fn();
    const afterReadExec = vi.fn() as unknown as HiddenExecFileFn;
    const readInjector = createDefaultTextInjector({
      platform: "darwin",
      clipboard: {
        availableFormats: () => ["text/plain"],
        readText: () =>
          new Promise<string>((resolve) => {
            resolveRead = resolve;
          }),
        writeText: afterReadWrite,
      },
      execCommand: afterReadExec,
    });
    const readPromise = readInjector.injectText("dictated", {
      signal: readAbort.signal,
    });
    await Promise.resolve();
    readAbort.abort();
    resolveRead("prior user clipboard");
    const readResult = await readPromise;
    expect(readResult).toMatchObject({ ok: false, reason: "injection_failed" });
    expect(afterReadWrite).not.toHaveBeenCalled();
    expect(afterReadExec).not.toHaveBeenCalled();

    // 4. Abort between clipboard write and paste invocation: zero paste runner
    //    calls, AND clipboard restoration still runs in finally on both platforms.
    for (const platform of ["darwin", "win32"] as const) {
      let current = "prior clipboard value";
      let resolveFirstWrite!: () => void;
      let writeCount = 0;
      const writeAbort = new AbortController();
      const writeText = vi.fn((value: string) => {
        writeCount += 1;
        current = value;
        if (writeCount === 1) {
          return new Promise<void>((resolve) => {
            resolveFirstWrite = resolve;
          });
        }
        return undefined;
      });
      const execCommand = vi.fn() as unknown as HiddenExecFileFn;
      const injector = createDefaultTextInjector({
        platform,
        clipboard: {
          availableFormats: () => ["text/plain"],
          readText: () => current,
          writeText,
        },
        execCommand,
      });

      const injectPromise = injector.injectText("dictated transcript", {
        signal: writeAbort.signal,
      });
      await vi.waitFor(() => {
        expect(writeCount).toBe(1);
      });
      expect(current).toBe("dictated transcript");

      writeAbort.abort();
      resolveFirstWrite();

      const result = await injectPromise;
      expect(result).toMatchObject({ ok: false, reason: "injection_failed" });
      expect(execCommand).not.toHaveBeenCalled();
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(writeText).toHaveBeenNthCalledWith(1, "dictated transcript");
      expect(writeText).toHaveBeenNthCalledWith(2, "prior clipboard value");
      expect(current).toBe("prior clipboard value");
    }
  });
});

describe("P1-2: Atomic inline secure-field re-check (TOCTOU defense)", () => {
  it("parses atomic paste outcomes and fails closed on corrupt or ambiguous output", () => {
    expect(
      parseAtomicPasteOutput(JSON.stringify({ status: "injected" })),
    ).toEqual({ ok: true });
    expect(
      parseAtomicPasteOutput(
        JSON.stringify({ status: "blocked_secure_input" }),
      ),
    ).toMatchObject({ ok: false, reason: "secure_text_field" });
    expect(
      parseAtomicPasteOutput(JSON.stringify({ status: "focus_lost" })),
    ).toMatchObject({ ok: false, reason: "focus_lost" });
    expect(
      parseAtomicPasteOutput(JSON.stringify({ status: "not_editable" })),
    ).toMatchObject({ ok: false, reason: "no_editable_target" });
    expect(
      parseAtomicPasteOutput(JSON.stringify({ status: "permission_denied" })),
    ).toMatchObject({ ok: false, reason: "accessibility_permission_missing" });
    expect(parseAtomicPasteOutput("not-json")).toMatchObject({
      ok: false,
      reason: "secure_text_field",
    });
    expect(
      parseAtomicPasteOutput(JSON.stringify({ status: "unknown" })),
    ).toMatchObject({ ok: false, reason: "secure_text_field" });
  });

  it("re-checks secure input inline inside macOS JXA and Windows PowerShell paste scripts and restores clipboard when blocked", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      let current = "prior clipboard content";
      let capturedArgs: readonly string[] = [];
      const execCommand: HiddenExecFileFn = vi.fn(async (_file, args) => {
        capturedArgs = args;
        return {
          stdout: JSON.stringify({ status: "blocked_secure_input" }),
          stderr: "",
        };
      });
      const injector = createDefaultTextInjector({
        platform,
        clipboard: {
          availableFormats: () => ["text/plain"],
          readText: () => current,
          writeText: (val) => {
            current = val;
          },
        },
        execCommand,
      });

      const result = await injector.injectText("secret dictation");
      expect(result).toMatchObject({
        ok: false,
        reason: "secure_text_field",
      });
      // Prior clipboard MUST be restored immediately after atomic abort.
      expect(current).toBe("prior clipboard content");

      const script = capturedArgs.join(" ");
      if (platform === "darwin") {
        expect(script).toContain("IsSecureEventInputEnabled");
        expect(script).toContain("axsecuretextfield");
        expect(script).toContain("blocked_secure_input");
      } else {
        expect(script).toContain("IsPassword");
        expect(script).toContain("blocked_secure_input");
        // R3 P2: Windows atomic paste MUST recheck both IsPassword AND editable
        // target (`Test-LingerEditableElement $recheck`) strictly before SendWait.
        const recheckIdx = script.indexOf("$recheck =");
        const recheckPasswordIdx = script.indexOf(
          "$recheck.Current.IsPassword",
          recheckIdx,
        );
        const recheckEditableIdx = script.indexOf(
          "Test-LingerEditableElement $recheck",
          recheckIdx,
        );
        const sendWaitIdx = script.indexOf("SendWait('^v')");
        expect(recheckIdx).toBeGreaterThan(-1);
        expect(recheckPasswordIdx).toBeGreaterThan(recheckIdx);
        expect(recheckEditableIdx).toBeGreaterThan(recheckPasswordIdx);
        expect(sendWaitIdx).toBeGreaterThan(recheckEditableIdx);
        expect(script).toContain("IsOffscreen");
        expect(script).toContain("IsReadOnly");
        expect(script).toContain("not_editable");
      }
    }
  });

  it("R3 regression (P2): Windows atomic not_editable restores prior clipboard without injecting", async () => {
    let current = "windows prior clipboard";
    const execCommand: HiddenExecFileFn = vi.fn(async () => ({
      stdout: JSON.stringify({ status: "not_editable" }),
      stderr: "",
    }));
    const injector = createDefaultTextInjector({
      platform: "win32",
      clipboard: {
        availableFormats: () => ["text/plain"],
        readText: () => current,
        writeText: (val) => {
          current = val;
        },
      },
      execCommand,
    });

    const result = await injector.injectText("dictated text");
    expect(result).toMatchObject({
      ok: false,
      reason: "no_editable_target",
    });
    expect(current).toBe("windows prior clipboard");
  });
});

describe("P2-1: Honest Linux AT-SPI focus & password-field probe", () => {
  it("detects Linux password-text role, editable roles, non-editable roles, and fails closed when AT-SPI is unavailable or errors", async () => {
    expect(
      parseLinuxFocusProbeOutput(
        JSON.stringify({
          hasFocus: true,
          isPassword: true,
          editable: false,
          role: "password text",
          appName: "Firefox",
        }),
      ),
    ).toMatchObject({ status: "secure_field", isSecureInput: true });

    expect(
      parseLinuxFocusProbeOutput(JSON.stringify({ unavailable: true })),
    ).toMatchObject({ status: "probe_error", isSecureInput: true });

    expect(
      parseLinuxFocusProbeOutput(
        JSON.stringify({
          hasFocus: true,
          isPassword: false,
          editable: true,
          role: "document text",
          appName: "LibreOffice",
        }),
      ),
    ).toMatchObject({ status: "editable", isSecureInput: false });

    expect(
      parseLinuxFocusProbeOutput(
        JSON.stringify({
          hasFocus: true,
          isPassword: false,
          editable: false,
          role: "push button",
        }),
      ),
    ).toMatchObject({ status: "not_editable", isSecureInput: false });

    // Exercise createDefaultPlatformProbe("linux") directly with injected execCommand.
    const responses = [
      JSON.stringify({
        hasFocus: true,
        isPassword: true,
        editable: false,
        role: "password text",
        appName: "KeePassXC",
      }),
      JSON.stringify({
        hasFocus: true,
        isPassword: false,
        editable: true,
        role: "entry",
        appName: "gedit",
      }),
      JSON.stringify({ unavailable: true }),
    ];
    let idx = 0;
    const execCommand: HiddenExecFileFn = vi.fn(async (file, args) => {
      expect(file).toBe("python3");
      expect(args[0]).toBe("-c");
      expect(args[1]).toContain("pyatspi");
      const next = responses[idx++];
      if (next === undefined) {
        throw new Error("python3 ENOENT");
      }
      return { stdout: next, stderr: "" };
    });

    const probe = createDefaultPlatformProbe({
      platform: "linux",
      execCommand,
    });
    expect(probe.secureInputProbeSupported).toBe(true);
    expect(probe.textInjectionSupported).toBe(false);

    expect(await probe.probeFocusTarget()).toMatchObject({
      status: "secure_field",
      isSecureInput: true,
      appName: "KeePassXC",
    });
    expect(await probe.probeFocusTarget()).toMatchObject({
      status: "editable",
      isSecureInput: false,
      appName: "gedit",
    });
    expect(await probe.probeFocusTarget()).toMatchObject({
      status: "probe_error",
      isSecureInput: true,
    });
    // Exec error / timeout -> fail closed.
    expect(await probe.probeFocusTarget()).toMatchObject({
      status: "probe_error",
      isSecureInput: true,
    });
  });
});

// Escaped Unicode fixtures for CJK window titles tested on zh-CN CP936 hosts.
const CJK_APP_SUB2API = "\u4f7f\u7528\u8bb0\u5f55 - Sub2API";
const CJK_APP_API_KEY = "API \u5bc6\u94a5";

interface FakeWorkerChildHandle {
  readonly child: ChildProcess;
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly writtenLines: string[];
  readonly killSpy: ReturnType<typeof vi.fn>;
  readonly emitExit: (code?: number | null) => void;
  readonly emitStdoutRaw: (chunk: Buffer | string) => void;
}

interface FakeWorkerChildOptions {
  readonly onLine?: (line: string, handle: FakeWorkerChildHandle) => void;
  readonly autoExitOnExitCommand?: boolean;
  readonly emitExitOnKill?: boolean;
}

function createFakeWorkerChild(
  options: FakeWorkerChildOptions = {},
): FakeWorkerChildHandle {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const writtenLines: string[] = [];
  let stdinBuffer = "";
  let killed = false;
  let exitCode: number | null = null;
  let exited = false;

  const emitExit = (code: number | null = 0): void => {
    if (exited) return;
    exited = true;
    exitCode = code;
    stdout.end();
    emitter.emit("exit", code, null);
    emitter.emit("close", code, null);
  };

  const killSpy = vi.fn(() => {
    killed = true;
    if (options.emitExitOnKill !== false) {
      emitExit(null);
    }
    return true;
  });

  const child = Object.defineProperties(
    Object.assign(emitter, {
      stdin,
      stdout,
      stderr,
      pid: 42424,
      kill: killSpy,
    }),
    {
      killed: {
        enumerable: true,
        get: () => killed,
      },
      exitCode: {
        enumerable: true,
        get: () => exitCode,
      },
    },
  ) as unknown as ChildProcess;

  const handle: FakeWorkerChildHandle = {
    child,
    stdin,
    stdout,
    stderr,
    writtenLines,
    killSpy,
    emitExit,
    emitStdoutRaw: (chunk) => {
      stdout.write(chunk);
    },
  };

  stdin.on("data", (chunk: Buffer | string) => {
    stdinBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (;;) {
      const idx = stdinBuffer.indexOf("\n");
      if (idx === -1) break;
      const line = stdinBuffer.slice(0, idx).replace(/\r$/, "");
      stdinBuffer = stdinBuffer.slice(idx + 1);
      writtenLines.push(line);
      if (line === "exit" && options.autoExitOnExitCommand !== false) {
        emitExit(0);
        continue;
      }
      options.onLine?.(line, handle);
    }
  });

  return handle;
}

describe("Windows PowerShell UTF-8 encoding, BOM handling, and timeout budgets", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("prefixes every Windows PowerShell probe and paste script with explicit UTF-8 encoding setup", () => {
    for (const script of [
      WINDOWS_UIA_PROBE_PS,
      WINDOWS_UIA_WORKER_PS,
      WINDOWS_ATOMIC_PASTE_PS,
    ]) {
      const inputEncIdx = script.indexOf(
        "[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
      );
      const outputEncIdx = script.indexOf(
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      );
      const psOutEncIdx = script.indexOf(
        "$OutputEncoding = [System.Text.Encoding]::UTF8",
      );
      const addTypeIdx = script.indexOf("Add-Type -AssemblyName");
      expect(inputEncIdx).toBeGreaterThan(-1);
      expect(outputEncIdx).toBeGreaterThan(inputEncIdx);
      expect(psOutEncIdx).toBeGreaterThan(outputEncIdx);
      expect(addTypeIdx).toBeGreaterThan(psOutEncIdx);
    }
  });

  it("parses literal UTF-8 CJK titles, JSON unicode-escaped CJK titles, and UTF-8 BOM-prefixed output", () => {
    // Literal UTF-8 CJK appName (matching PowerShell 5.1 ConvertTo-Json with UTF-8 output).
    expect(
      parseWindowsFocusProbeOutput(
        JSON.stringify({
          hasFocus: true,
          isPassword: false,
          editable: true,
          controlType: "ControlType.Edit",
          appName: CJK_APP_SUB2API,
        }),
      ),
    ).toEqual({
      status: "editable",
      isSecureInput: false,
      editable: true,
      role: "ControlType.Edit",
      appName: CJK_APP_SUB2API,
    });

    // UTF-8 BOM prefix plus trailing CRLF (emitted by .NET UTF8Encoding(true)).
    expect(
      parseWindowsFocusProbeOutput(
        `\uFEFF${JSON.stringify({
          hasFocus: true,
          isPassword: false,
          editable: true,
          controlType: "ControlType.Edit",
          appName: CJK_APP_API_KEY,
        })}\r\n`,
      ),
    ).toEqual({
      status: "editable",
      isSecureInput: false,
      editable: true,
      role: "ControlType.Edit",
      appName: CJK_APP_API_KEY,
    });

    // Leading whitespace before BOM and JSON \uXXXX-escaped CJK code points.
    const escapedJson =
      '  \uFEFF{"hasFocus":true,"isPassword":false,"editable":true,' +
      '"controlType":"ControlType.Document",' +
      '"appName":"\\u4f7f\\u7528\\u8bb0\\u5f55 - Sub2API"}\r\n';
    expect(parseWindowsFocusProbeOutput(escapedJson)).toEqual({
      status: "editable",
      isSecureInput: false,
      editable: true,
      role: "ControlType.Document",
      appName: CJK_APP_SUB2API,
    });

    // BOM-prefixed atomic paste JSON parses cleanly.
    expect(
      parseAtomicPasteOutput(`\uFEFF${JSON.stringify({ status: "injected" })}`),
    ).toEqual({ ok: true });
  });

  it("preserves snappy 1.5s macOS/Linux probe timeouts and raises Windows one-shot probe/paste budgets to 8s", async () => {
    const darwinTimeouts: number[] = [];
    const darwinProbe = createDefaultPlatformProbe({
      platform: "darwin",
      execCommand: vi.fn(async (_file, _args, timeoutMs) => {
        darwinTimeouts.push(timeoutMs);
        return {
          stdout: JSON.stringify({
            secureEventInput: false,
            permissionDenied: false,
            hasFocus: true,
            appName: "Notes",
            role: "AXTextArea",
            editable: true,
          }),
          stderr: "",
        };
      }),
    });
    expect(await darwinProbe.probeFocusTarget()).toMatchObject({
      status: "editable",
      isSecureInput: false,
    });
    expect(darwinTimeouts).toEqual([1_500]);

    const linuxTimeouts: number[] = [];
    const linuxProbe = createDefaultPlatformProbe({
      platform: "linux",
      execCommand: vi.fn(async (_file, _args, timeoutMs) => {
        linuxTimeouts.push(timeoutMs);
        return {
          stdout: JSON.stringify({
            hasFocus: true,
            isPassword: false,
            editable: true,
            role: "entry",
            appName: "gedit",
          }),
          stderr: "",
        };
      }),
    });
    expect(await linuxProbe.probeFocusTarget()).toMatchObject({
      status: "editable",
      isSecureInput: false,
    });
    expect(linuxTimeouts).toEqual([1_500]);

    // Windows one-shot execCommand fallback uses WINDOWS_PROBE_COLD_TIMEOUT_MS
    // (8s) so 2.03s and 6.06s Win11 CLR cold starts succeed without timing out.
    vi.useFakeTimers();
    const winProbeTimeouts: number[] = [];
    const delays = [2_033, 6_058];
    const titles = [CJK_APP_SUB2API, CJK_APP_API_KEY];
    let callIdx = 0;
    const winExecProbe: HiddenExecFileFn = vi.fn<HiddenExecFileFn>(
      (_file, args, timeoutMs) =>
        new Promise((resolve, reject) => {
          winProbeTimeouts.push(timeoutMs);
          expect(args).toContain(WINDOWS_UIA_PROBE_PS);
          const delay = delays[callIdx] ?? 9_000;
          const appName = titles[callIdx] ?? "SlowApp";
          callIdx += 1;
          if (delay > timeoutMs) {
            setTimeout(() => reject(new Error("ETIMEDOUT")), timeoutMs);
            return;
          }
          setTimeout(() => {
            resolve({
              stdout: `\uFEFF${JSON.stringify({
                hasFocus: true,
                isPassword: false,
                editable: true,
                controlType: "ControlType.Edit",
                appName,
              })}`,
              stderr: "",
            });
          }, delay);
        }),
    );

    const winOneShotProbe = createDefaultPlatformProbe({
      platform: "win32",
      execCommand: winExecProbe,
    });

    const p1 = winOneShotProbe.probeFocusTarget();
    await vi.advanceTimersByTimeAsync(2_033);
    expect(await p1).toEqual({
      status: "editable",
      isSecureInput: false,
      editable: true,
      role: "ControlType.Edit",
      appName: CJK_APP_SUB2API,
    });

    const p2 = winOneShotProbe.probeFocusTarget();
    await vi.advanceTimersByTimeAsync(6_058);
    expect(await p2).toEqual({
      status: "editable",
      isSecureInput: false,
      editable: true,
      role: "ControlType.Edit",
      appName: CJK_APP_API_KEY,
    });

    // Exceeding the 8s Windows budget still fails closed.
    const p3 = winOneShotProbe.probeFocusTarget();
    await vi.advanceTimersByTimeAsync(WINDOWS_PROBE_COLD_TIMEOUT_MS);
    expect(await p3).toMatchObject({
      status: "probe_error",
      isSecureInput: true,
      editable: false,
    });
    expect(winProbeTimeouts).toEqual([
      WINDOWS_PROBE_COLD_TIMEOUT_MS,
      WINDOWS_PROBE_COLD_TIMEOUT_MS,
      WINDOWS_PROBE_COLD_TIMEOUT_MS,
    ]);

    // Windows atomic paste uses 8s timeout while macOS stays 2.5s.
    const pasteTimeouts: Record<string, number> = {};
    for (const platform of ["darwin", "win32"] as const) {
      const injector = createDefaultTextInjector({
        platform,
        clipboard: {
          availableFormats: () => ["text/plain"],
          readText: () => "saved",
          writeText: () => undefined,
        },
        execCommand: vi.fn(async (_file, _args, timeoutMs) => {
          pasteTimeouts[platform] = timeoutMs;
          return {
            stdout: `\uFEFF${JSON.stringify({ status: "injected" })}`,
            stderr: "",
          };
        }),
      });
      expect(await injector.injectText("hello")).toEqual({
        ok: true,
        method: "paste_restore",
      });
    }
    expect(pasteTimeouts.darwin).toBe(2_500);
    expect(pasteTimeouts.win32).toBe(WINDOWS_INJECT_TIMEOUT_MS);
  });
});

describe("Warm persistent single-flight Windows UIA worker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("handles 2.03s and 6.06s Win11 cold-start delays, reuses the warm worker in <10ms, and decodes split multi-byte UTF-8 CJK chunks with BOM", async () => {
    vi.useFakeTimers();
    const spawned: FakeWorkerChildHandle[] = [];
    const spawnCalls: Array<{
      readonly file: string;
      readonly args: readonly string[];
      readonly windowsHide: boolean | undefined;
    }> = [];

    let probeCount = 0;
    const spawnImpl: PlatformProbeSpawnImpl = vi.fn((file, args, options) => {
      spawnCalls.push({
        file,
        args: [...args],
        windowsHide: options.windowsHide,
      });
      const handle = createFakeWorkerChild({
        onLine: (line, h) => {
          const match = /^probe:(.+)$/.exec(line);
          if (!match) return;
          const reqId = match[1]!;
          probeCount += 1;
          if (probeCount === 1) {
            // Simulate measured 6,058ms Windows 11 cold CLR + UIAutomationClient load,
            // plus UTF-8 BOM and a 3-byte CJK character split across Buffer chunks.
            setTimeout(() => {
              const payload = `\uFEFF${JSON.stringify({
                reqId,
                hasFocus: true,
                isPassword: false,
                editable: true,
                controlType: "ControlType.Edit",
                appName: CJK_APP_SUB2API,
              })}\r\n`;
              const raw = Buffer.from(payload, "utf8");
              // Split right inside the first 3-byte CJK character after the BOM + prefix.
              const cjkByteOffset = raw.indexOf(
                Buffer.from(CJK_APP_SUB2API, "utf8"),
              );
              h.emitStdoutRaw(raw.subarray(0, cjkByteOffset + 2));
              h.emitStdoutRaw(raw.subarray(cjkByteOffset + 2));
            }, 6_058);
          } else {
            // Warm reuse responds in 5ms without spawning another powershell.exe.
            setTimeout(() => {
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId,
                  hasFocus: true,
                  isPassword: false,
                  editable: true,
                  controlType: "ControlType.Edit",
                  appName: CJK_APP_API_KEY,
                })}\r\n`,
              );
            }, 5);
          }
        },
      });
      spawned.push(handle);
      return handle.child;
    });

    const probe = createDefaultPlatformProbe({
      platform: "win32",
      spawnImpl,
    });

    try {
      // Lazy spawn: constructing the probe spawns nothing yet.
      expect(spawnCalls).toHaveLength(0);

      const coldPromise = probe.probeFocusTarget();
      await vi.advanceTimersByTimeAsync(6_058);
      expect(await coldPromise).toEqual({
        status: "editable",
        isSecureInput: false,
        editable: true,
        role: "ControlType.Edit",
        appName: CJK_APP_SUB2API,
      });

      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0]!.file).toBe("powershell.exe");
      expect(spawnCalls[0]!.args).toEqual([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        WINDOWS_UIA_WORKER_PS,
      ]);
      expect(spawnCalls[0]!.windowsHide).toBe(true);

      const warmPromise = probe.probeFocusTarget();
      await vi.advanceTimersByTimeAsync(5);
      expect(await warmPromise).toEqual({
        status: "editable",
        isSecureInput: false,
        editable: true,
        role: "ControlType.Edit",
        appName: CJK_APP_API_KEY,
      });

      // Exactly one powershell.exe worker served both probes.
      expect(spawnCalls).toHaveLength(1);
      expect(spawned[0]!.writtenLines).toEqual(["probe:1", "probe:2"]);
    } finally {
      await probe.dispose?.();
    }

    // Separate cold instance verifying 2,033ms measured warm-OS one-shot delay succeeds too.
    const cold2033Probe = createDefaultPlatformProbe({
      platform: "win32",
      spawnImpl: () =>
        createFakeWorkerChild({
          onLine: (line, h) => {
            const match = /^probe:(.+)$/.exec(line);
            if (!match) return;
            setTimeout(() => {
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId: match[1]!,
                  hasFocus: true,
                  isPassword: false,
                  editable: true,
                  controlType: "ControlType.Edit",
                  appName: CJK_APP_SUB2API,
                })}\n`,
              );
            }, 2_033);
          },
        }).child,
    });
    try {
      const p2033 = cold2033Probe.probeFocusTarget();
      await vi.advanceTimersByTimeAsync(2_033);
      expect(await p2033).toEqual({
        status: "editable",
        isSecureInput: false,
        editable: true,
        role: "ControlType.Edit",
        appName: CJK_APP_SUB2API,
      });
    } finally {
      await cold2033Probe.dispose?.();
    }
  });

  it("fails closed and terminates the worker on cold timeout (>8s), warm timeout (>2.5s), invalid JSON, mismatched reqId, and preserves password detection", async () => {
    vi.useFakeTimers();
    const workers: FakeWorkerChildHandle[] = [];
    let scenario = 0;

    const probe = createDefaultPlatformProbe({
      platform: "win32",
      spawnImpl: () => {
        scenario += 1;
        const currentScenario = scenario;
        const handle = createFakeWorkerChild({
          onLine: (line, h) => {
            const match = /^probe:(.+)$/.exec(line);
            if (!match) return;
            const reqId = match[1]!;
            if (currentScenario === 1) {
              // Worker 1 hangs forever on cold start -> must time out at 8s.
              return;
            }
            if (currentScenario === 2) {
              if (h.writtenLines.length === 1) {
                // First request warms Worker 2 and reports password field (fail-closed, worker stays healthy).
                h.emitStdoutRaw(
                  `${JSON.stringify({
                    reqId,
                    hasFocus: true,
                    isPassword: true,
                    editable: false,
                    controlType: "ControlType.Edit",
                    appName: "Sign In",
                  })}\n`,
                );
              }
              // Second request on warm Worker 2 hangs -> must time out at 2.5s.
              return;
            }
            if (currentScenario === 3) {
              // Worker 3 emits corrupt non-JSON stdout -> fail closed & recycle.
              h.emitStdoutRaw("not-valid-json\n");
              return;
            }
            if (currentScenario === 4) {
              // Worker 4 replies with wrong reqId -> protocol desync, fail closed & recycle.
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId: "stale-id",
                  hasFocus: true,
                  isPassword: false,
                  editable: true,
                  appName: "Notepad",
                })}\n`,
              );
              return;
            }
            // Worker 5 responds cleanly.
            h.emitStdoutRaw(
              `${JSON.stringify({
                reqId,
                hasFocus: true,
                isPassword: false,
                editable: true,
                appName: "Notepad",
              })}\n`,
            );
          },
        });
        workers.push(handle);
        return handle.child;
      },
    });

    try {
      // 1. Cold timeout at 8,000ms fails closed and kills Worker 1.
      const coldHang = probe.probeFocusTarget();
      await vi.advanceTimersByTimeAsync(WINDOWS_PROBE_COLD_TIMEOUT_MS - 1);
      expect(workers[0]!.killSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await coldHang).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
      });
      expect(workers[0]!.killSpy).toHaveBeenCalledTimes(1);

      // 2. Worker 2 returns IsPassword=true (secure_field) and remains warm;
      //    next request on warm Worker 2 times out at 2,500ms (not 8,000ms).
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "secure_field",
        isSecureInput: true,
        editable: false,
        appName: "Sign In",
      });
      expect(workers).toHaveLength(2);

      const warmHang = probe.probeFocusTarget();
      await vi.advanceTimersByTimeAsync(WINDOWS_PROBE_WARM_TIMEOUT_MS - 1);
      expect(workers[1]!.killSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await warmHang).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
        editable: false,
      });
      expect(workers[1]!.killSpy).toHaveBeenCalledTimes(1);

      // 3. Worker 3 corrupt JSON fails closed and kills Worker 3.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
        editable: false,
      });
      expect(workers[2]!.killSpy).toHaveBeenCalledTimes(1);

      // 4. Worker 4 reqId mismatch fails closed and kills Worker 4.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
        editable: false,
      });
      expect(workers[3]!.killSpy).toHaveBeenCalledTimes(1);

      // 5. Worker 5 spawns fresh and succeeds cleanly.
      expect(await probe.probeFocusTarget()).toEqual({
        status: "editable",
        isSecureInput: false,
        editable: true,
        appName: "Notepad",
      });
      expect(workers).toHaveLength(5);
    } finally {
      await probe.dispose?.();
    }
  });

  it("recycles the worker when unsolicited trailing stdout follows a valid response", async () => {
    const workers: FakeWorkerChildHandle[] = [];
    let spawnCount = 0;

    const probe = createDefaultPlatformProbe({
      platform: "win32",
      spawnImpl: () => {
        spawnCount += 1;
        const idx = spawnCount;
        const handle = createFakeWorkerChild({
          onLine: (line, h) => {
            const match = /^probe:(.+)$/.exec(line);
            if (!match) return;
            const reqId = match[1]!;
            if (idx === 1) {
              // Emit a valid JSON line followed immediately by unsolicited trailing output.
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId,
                  hasFocus: true,
                  isPassword: false,
                  editable: true,
                  appName: "FirstApp",
                })}\n{"reqId":"stale","hasFocus":true,"isPassword":false,"editable":true}\n`,
              );
              return;
            }
            h.emitStdoutRaw(
              `${JSON.stringify({
                reqId,
                hasFocus: true,
                isPassword: false,
                editable: true,
                appName: "CleanWorkerApp",
              })}\n`,
            );
          },
        });
        workers.push(handle);
        return handle.child;
      },
    });

    try {
      expect(await probe.probeFocusTarget()).toEqual({
        status: "editable",
        isSecureInput: false,
        editable: true,
        appName: "FirstApp",
      });
      expect(workers[0]!.killSpy).toHaveBeenCalledTimes(1);

      // Next probe spawns a clean Worker 2 instead of reading the stale line.
      expect(await probe.probeFocusTarget()).toEqual({
        status: "editable",
        isSecureInput: false,
        editable: true,
        appName: "CleanWorkerApp",
      });
      expect(workers).toHaveLength(2);
    } finally {
      await probe.dispose?.();
    }
  });

  it("recovers cleanly from idle crash, mid-flight EOF crash, and synchronous spawn errors", async () => {
    const workers: FakeWorkerChildHandle[] = [];
    let spawnAttempt = 0;

    const probe = createDefaultPlatformProbe({
      platform: "win32",
      spawnImpl: () => {
        spawnAttempt += 1;
        if (spawnAttempt === 1) {
          throw new Error("spawn powershell.exe ENOENT");
        }
        const attempt = spawnAttempt;
        const handle = createFakeWorkerChild({
          onLine: (line, h) => {
            const match = /^probe:(.+)$/.exec(line);
            if (!match) return;
            const reqId = match[1]!;
            if (attempt === 3) {
              // Crash mid-flight without writing a response.
              h.emitExit(1);
              return;
            }
            h.emitStdoutRaw(
              `${JSON.stringify({
                reqId,
                hasFocus: true,
                isPassword: false,
                editable: true,
                appName: `Worker-${attempt}`,
              })}\n`,
            );
          },
        });
        workers.push(handle);
        return handle.child;
      },
    });

    try {
      // Attempt 1: sync spawn throw fails closed without rejecting.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
      });

      // Attempt 2: recovers and succeeds.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "editable",
        isSecureInput: false,
        appName: "Worker-2",
      });

      // Crash Worker 2 while idle -> next probe spawns Attempt 3.
      workers[0]!.emitExit(1);

      // Attempt 3: crashes mid-flight -> fails closed cleanly.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
      });

      // Attempt 4: respawns fresh worker and succeeds.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "editable",
        isSecureInput: false,
        appName: "Worker-4",
      });
    } finally {
      await probe.dispose?.();
    }
  });

  it("auto-shuts down idle workers after TTL (graceful exit and force-kill fallback) and respawns on next probe", async () => {
    vi.useFakeTimers();
    const workers: FakeWorkerChildHandle[] = [];
    let spawnCount = 0;

    const probe = createDefaultPlatformProbe({
      platform: "win32",
      idleTtlMs: WINDOWS_UIA_WORKER_IDLE_TTL_MS,
      spawnImpl: () => {
        spawnCount += 1;
        // Worker 1 exits cleanly on "exit"; Worker 2 ignores "exit" so force-kill grace runs.
        const handle = createFakeWorkerChild({
          autoExitOnExitCommand: spawnCount === 1,
          onLine: (line, h) => {
            const match = /^probe:(.+)$/.exec(line);
            if (!match) return;
            h.emitStdoutRaw(
              `${JSON.stringify({
                reqId: match[1]!,
                hasFocus: true,
                isPassword: false,
                editable: true,
                appName: `Idle-${spawnCount}`,
              })}\n`,
            );
          },
        });
        workers.push(handle);
        return handle.child;
      },
    });

    try {
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "editable",
        appName: "Idle-1",
      });
      expect(workers).toHaveLength(1);

      // Just before TTL, Worker 1 is still alive.
      await vi.advanceTimersByTimeAsync(WINDOWS_UIA_WORKER_IDLE_TTL_MS - 1);
      expect(workers[0]!.writtenLines).toEqual(["probe:1"]);

      // At TTL, Worker 1 receives "exit" and shuts down gracefully without kill().
      await vi.advanceTimersByTimeAsync(1);
      expect(workers[0]!.writtenLines).toEqual(["probe:1", "exit"]);
      expect(workers[0]!.killSpy).not.toHaveBeenCalled();

      // Next probe spawns Worker 2.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "editable",
        appName: "Idle-2",
      });
      expect(workers).toHaveLength(2);

      // Worker 2 ignores "exit" -> force-killed after 500ms shutdown grace.
      await vi.advanceTimersByTimeAsync(WINDOWS_UIA_WORKER_IDLE_TTL_MS);
      expect(workers[1]!.writtenLines).toEqual(["probe:2", "exit"]);
      expect(workers[1]!.killSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(workers[1]!.killSpy).toHaveBeenCalledTimes(1);
    } finally {
      await probe.dispose?.();
    }
  });

  it("serializes concurrent probes single-flight on one worker without interleaving stdin", async () => {
    const workers: FakeWorkerChildHandle[] = [];
    const pendingReplies: Array<() => void> = [];

    const probe = createDefaultPlatformProbe({
      platform: "win32",
      spawnImpl: () => {
        const handle = createFakeWorkerChild({
          onLine: (line, h) => {
            const match = /^probe:(.+)$/.exec(line);
            if (!match) return;
            const reqId = match[1]!;
            pendingReplies.push(() => {
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId,
                  hasFocus: true,
                  isPassword: false,
                  editable: true,
                  appName: `App-${reqId}`,
                })}\n`,
              );
            });
          },
        });
        workers.push(handle);
        return handle.child;
      },
    });

    try {
      const p1 = probe.probeFocusTarget();
      const p2 = probe.probeFocusTarget();
      const p3 = probe.probeFocusTarget();

      // Single-flight invariant: only probe:1 has been sent while it is in-flight.
      expect(workers).toHaveLength(1);
      expect(workers[0]!.writtenLines).toEqual(["probe:1"]);
      expect(pendingReplies).toHaveLength(1);

      pendingReplies.shift()!();
      expect(await p1).toMatchObject({ status: "editable", appName: "App-1" });
      expect(workers[0]!.writtenLines).toEqual(["probe:1", "probe:2"]);
      expect(pendingReplies).toHaveLength(1);

      pendingReplies.shift()!();
      expect(await p2).toMatchObject({ status: "editable", appName: "App-2" });
      expect(workers[0]!.writtenLines).toEqual([
        "probe:1",
        "probe:2",
        "probe:3",
      ]);
      expect(pendingReplies).toHaveLength(1);

      pendingReplies.shift()!();
      expect(await p3).toMatchObject({ status: "editable", appName: "App-3" });
      expect(workers).toHaveLength(1);
    } finally {
      await probe.dispose?.();
    }
  });

  it("respects AbortSignal for pre-aborted, queued, and in-flight probes without disrupting healthy callers", async () => {
    const workers: FakeWorkerChildHandle[] = [];
    let releaseFirst!: () => void;

    const probe = createDefaultPlatformProbe({
      platform: "win32",
      spawnImpl: () => {
        const workerIdx = workers.length + 1;
        const handle = createFakeWorkerChild({
          onLine: (line, h) => {
            const match = /^probe:(.+)$/.exec(line);
            if (!match) return;
            const reqId = match[1]!;
            if (workerIdx === 1 && reqId === "1") {
              releaseFirst = () => {
                h.emitStdoutRaw(
                  `${JSON.stringify({
                    reqId,
                    hasFocus: true,
                    isPassword: false,
                    editable: true,
                    appName: "Healthy-1",
                  })}\n`,
                );
              };
              return;
            }
            if (workerIdx === 1 && reqId === "2") {
              // Hangs until aborted in-flight.
              return;
            }
            h.emitStdoutRaw(
              `${JSON.stringify({
                reqId,
                hasFocus: true,
                isPassword: false,
                editable: true,
                appName: "Recovered-2",
              })}\n`,
            );
          },
        });
        workers.push(handle);
        return handle.child;
      },
    });

    try {
      // 1. Pre-aborted signal fails closed without spawning any worker.
      const preAborted = new AbortController();
      preAborted.abort();
      expect(await probe.probeFocusTarget(preAborted.signal)).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
      });
      expect(workers).toHaveLength(0);

      // 2. Abort a queued probe while probe 1 is in-flight: queued probe fails
      //    closed immediately and Worker 1 stays alive to finish probe 1.
      const p1 = probe.probeFocusTarget();
      const queuedAbort = new AbortController();
      const pQueued = probe.probeFocusTarget(queuedAbort.signal);
      queuedAbort.abort();

      expect(await pQueued).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
      });
      expect(workers[0]!.killSpy).not.toHaveBeenCalled();

      releaseFirst();
      expect(await p1).toMatchObject({
        status: "editable",
        appName: "Healthy-1",
      });

      // 3. Abort an in-flight probe: kills Worker 1 immediately and resolves fail-closed.
      const inFlightAbort = new AbortController();
      const pInFlight = probe.probeFocusTarget(inFlightAbort.signal);
      inFlightAbort.abort();
      expect(await pInFlight).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
      });
      expect(workers[0]!.killSpy).toHaveBeenCalledTimes(1);

      // 4. Subsequent probe spawns Worker 2 cleanly and succeeds.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "editable",
        appName: "Recovered-2",
      });
      expect(workers).toHaveLength(2);
    } finally {
      await probe.dispose?.();
    }
  });

  it("cleans up active/queued probes, worker process, and process exit listeners on dispose() and refuses post-dispose spawns", async () => {
    const baselineExitListeners = process.listenerCount("exit");
    const workers: FakeWorkerChildHandle[] = [];

    const probe = createDefaultPlatformProbe({
      platform: "win32",
      spawnImpl: () => {
        const handle = createFakeWorkerChild({
          // Simulate non-emitting kill to prove listener removal still happens synchronously.
          emitExitOnKill: false,
          autoExitOnExitCommand: false,
        });
        workers.push(handle);
        return handle.child;
      },
    });

    const pActive = probe.probeFocusTarget();
    const pQueued = probe.probeFocusTarget();
    expect(workers).toHaveLength(1);
    expect(process.listenerCount("exit")).toBe(baselineExitListeners + 1);

    await probe.dispose?.();

    expect(await pActive).toMatchObject({
      status: "probe_error",
      isSecureInput: true,
    });
    expect(await pQueued).toMatchObject({
      status: "probe_error",
      isSecureInput: true,
    });
    expect(workers[0]!.writtenLines).toContain("exit");
    expect(workers[0]!.killSpy).toHaveBeenCalledTimes(1);
    expect(process.listenerCount("exit")).toBe(baselineExitListeners);

    // Post-dispose probes fail closed without spawning another process.
    expect(await probe.probeFocusTarget()).toMatchObject({
      status: "probe_error",
      isSecureInput: true,
    });
    expect(workers).toHaveLength(1);
  });

  it("rejects untagged or non-string reqId lines fail-closed before a queued password reply can be bypassed", async () => {
    const workers: FakeWorkerChildHandle[] = [];
    let spawnCount = 0;

    const probe = createDefaultPlatformProbe({
      platform: "win32",
      spawnImpl: () => {
        spawnCount += 1;
        const workerNum = spawnCount;
        const handle = createFakeWorkerChild({
          emitExitOnKill: false,
          autoExitOnExitCommand: false,
          onLine: (line, h) => {
            const match = /^probe:(.+)$/.exec(line);
            if (!match) return;
            const reqId = match[1]!;
            if (workerNum === 1 && reqId === "1") {
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId,
                  hasFocus: true,
                  isPassword: false,
                  editable: true,
                  appName: "Notes",
                })}\n`,
              );
              return;
            }
            if (workerNum === 1 && reqId === "2") {
              // Emit an untagged editable line immediately before the real
              // password response; the untagged line must fail closed instead
              // of satisfying probe 2.
              h.emitStdoutRaw(
                `${JSON.stringify({
                  hasFocus: true,
                  isPassword: false,
                  editable: true,
                  appName: "old",
                })}\n`,
              );
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId,
                  hasFocus: true,
                  isPassword: true,
                  editable: false,
                })}\n`,
              );
              return;
            }
            if (workerNum === 2) {
              // Non-string reqId must also fail closed and terminate worker.
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId: Number(reqId),
                  hasFocus: true,
                  isPassword: false,
                  editable: true,
                  appName: "NumericIdApp",
                })}\n`,
              );
              return;
            }
            h.emitStdoutRaw(
              `${JSON.stringify({
                reqId,
                hasFocus: true,
                isPassword: false,
                editable: true,
                appName: "RecoveredAfterIdFault",
              })}\n`,
            );
          },
        });
        workers.push(handle);
        return handle.child;
      },
    });

    try {
      const first = probe.probeFocusTarget();
      const second = probe.probeFocusTarget();

      expect(await first).toEqual({
        status: "editable",
        isSecureInput: false,
        editable: true,
        appName: "Notes",
      });

      const secondResult = await second;
      expect(secondResult).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
        editable: false,
      });
      expect(secondResult.appName).toBeUndefined();
      expect(workers[0]!.child.killed).toBe(true);
      expect(workers[0]!.stdin.writable).toBe(false);

      // Worker 2 emits numeric reqId -> fail closed and kill.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
        editable: false,
      });
      expect(workers[1]!.child.killed).toBe(true);
      expect(workers[1]!.stdin.writable).toBe(false);

      // Worker 3 spawns cleanly and succeeds.
      expect(await probe.probeFocusTarget()).toEqual({
        status: "editable",
        isSecureInput: false,
        editable: true,
        appName: "RecoveredAfterIdFault",
      });
    } finally {
      await probe.dispose?.();
    }
  });

  it("requires explicit boolean hasFocus and editable fields in Windows UIA payloads", async () => {
    // Missing, non-boolean, or contradictory hasFocus/editable fields must fail
    // closed instead of returning editable or no_focus.
    for (const badPayload of [
      { reqId: "1", isPassword: false, editable: true },
      { hasFocus: "true", isPassword: false, editable: true },
      { hasFocus: 1, isPassword: false, editable: true },
      { hasFocus: null, isPassword: false, editable: true },
      { hasFocus: true, isPassword: false },
      { hasFocus: true, isPassword: false, editable: "yes" },
      { hasFocus: false, isPassword: false },
      { hasFocus: false, isPassword: false, editable: null },
      { hasFocus: false, isPassword: false, editable: "false" },
      { hasFocus: false, isPassword: false, editable: true },
      { hasFocus: false },
    ]) {
      expect(
        parseWindowsFocusProbeOutput(JSON.stringify(badPayload)),
      ).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
        editable: false,
      });
    }

    for (const rawMalformed of ["{broken", "null", "[]"]) {
      expect(parseWindowsFocusProbeOutput(rawMalformed)).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
        editable: false,
      });
    }

    // Both Windows PowerShell scripts always emit explicit `editable = $false`
    // alongside `hasFocus = $false` so legitimate unfocused replies stay valid.
    expect(WINDOWS_UIA_PROBE_PS).toContain(
      "hasFocus = $false; isPassword = $false; editable = $false",
    );
    expect(WINDOWS_UIA_WORKER_PS).toContain(
      "hasFocus = $false; isPassword = $false; editable = $false",
    );

    // Valid non-editable and unfocused shapes remain intact, and isPassword=true
    // always fails closed as secure_field.
    expect(
      parseWindowsFocusProbeOutput(
        JSON.stringify({ hasFocus: false, isPassword: false, editable: false }),
      ),
    ).toMatchObject({
      status: "no_focus",
      isSecureInput: false,
      editable: false,
    });
    expect(
      parseWindowsFocusProbeOutput(
        JSON.stringify({ hasFocus: true, isPassword: false, editable: false }),
      ),
    ).toMatchObject({
      status: "not_editable",
      isSecureInput: false,
      editable: false,
    });
    expect(
      parseWindowsFocusProbeOutput(JSON.stringify({ isPassword: true })),
    ).toMatchObject({
      status: "secure_field",
      isSecureInput: true,
      editable: false,
    });

    // Worker shape-fault mode: missing hasFocus, missing editable with
    // hasFocus=false, and contradictory hasFocus=false with editable=true must
    // each fail closed and terminate/reset the worker rather than keeping it
    // alive, whereas a valid no_focus payload keeps the warm worker alive.
    const workers: FakeWorkerChildHandle[] = [];
    const probe = createDefaultPlatformProbe({
      platform: "win32",
      spawnImpl: () => {
        const idx = workers.length;
        let workerRequests = 0;
        const handle = createFakeWorkerChild({
          emitExitOnKill: false,
          autoExitOnExitCommand: false,
          onLine: (line, h) => {
            const match = /^probe:(.+)$/.exec(line);
            if (!match) return;
            const reqId = match[1]!;
            workerRequests += 1;
            if (idx === 0) {
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId,
                  isPassword: false,
                  editable: true,
                })}\n`,
              );
              return;
            }
            if (idx === 1) {
              // Missing editable with hasFocus=false must fail closed and reset
              // the worker instead of returning no_focus and staying alive.
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId,
                  hasFocus: false,
                  isPassword: false,
                })}\n`,
              );
              return;
            }
            if (idx === 2) {
              // Contradictory editable=true with hasFocus=false must fail closed
              // and terminate/reset the worker.
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId,
                  hasFocus: false,
                  isPassword: false,
                  editable: true,
                })}\n`,
              );
              return;
            }
            if (workerRequests === 1) {
              h.emitStdoutRaw(
                `${JSON.stringify({
                  reqId,
                  hasFocus: false,
                  isPassword: false,
                  editable: false,
                })}\n`,
              );
              return;
            }
            h.emitStdoutRaw(
              `${JSON.stringify({
                reqId,
                hasFocus: true,
                isPassword: false,
                editable: true,
                appName: "ShapeRecovered",
              })}\n`,
            );
          },
        });
        workers.push(handle);
        return handle.child;
      },
    });

    try {
      // Worker 0: missing hasFocus -> probe_error + worker killed.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
        editable: false,
      });
      expect(workers[0]!.child.killed).toBe(true);
      expect(workers[0]!.stdin.writable).toBe(false);

      // Worker 1: missing editable with hasFocus=false -> probe_error + worker killed.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
        editable: false,
      });
      expect(workers[1]!.child.killed).toBe(true);
      expect(workers[1]!.stdin.writable).toBe(false);
      expect(workers).toHaveLength(2);

      // Worker 2: contradictory editable=true with hasFocus=false -> probe_error + worker killed.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
        editable: false,
      });
      expect(workers[2]!.child.killed).toBe(true);
      expect(workers[2]!.stdin.writable).toBe(false);
      expect(workers).toHaveLength(3);

      // Worker 3: valid no_focus stays warm and serves the subsequent editable probe.
      expect(await probe.probeFocusTarget()).toMatchObject({
        status: "no_focus",
        isSecureInput: false,
        editable: false,
      });
      expect(workers).toHaveLength(4);
      expect(workers[3]!.child.killed).toBe(false);
      expect(workers[3]!.stdin.writable).toBe(true);

      expect(await probe.probeFocusTarget()).toEqual({
        status: "editable",
        isSecureInput: false,
        editable: true,
        appName: "ShapeRecovered",
      });
      expect(workers).toHaveLength(4);
      expect(workers[3]!.writtenLines).toEqual(["probe:4", "probe:5"]);
    } finally {
      await probe.dispose?.();
    }
  });

  it("handles stdout, stderr, and stdin stream errors without uncaught exceptions and tears down the worker fail-closed", async () => {
    for (const streamName of ["stdout", "stderr", "stdin"] as const) {
      const workers: FakeWorkerChildHandle[] = [];
      const probe = createDefaultPlatformProbe({
        platform: "win32",
        spawnImpl: () => {
          const idx = workers.length;
          const handle = createFakeWorkerChild({
            emitExitOnKill: false,
            autoExitOnExitCommand: false,
            onLine: (line, h) => {
              const match = /^probe:(.+)$/.exec(line);
              if (!match) return;
              const reqId = match[1]!;
              if (idx === 1) {
                h.emitStdoutRaw(
                  `${JSON.stringify({
                    reqId,
                    hasFocus: true,
                    isPassword: false,
                    editable: true,
                    appName: `Recovered-${streamName}`,
                  })}\n`,
                );
              }
            },
          });
          workers.push(handle);
          return handle.child;
        },
      });

      try {
        const pending = probe.probeFocusTarget();
        workers[0]![streamName].destroy(new Error(`read EIO (${streamName})`));

        expect(await pending).toMatchObject({
          status: "probe_error",
          isSecureInput: true,
        });
        expect(workers[0]!.child.killed).toBe(true);
        expect(workers[0]!.stdin.writable).toBe(false);

        // Next probe spawns a healthy replacement worker.
        expect(await probe.probeFocusTarget()).toEqual({
          status: "editable",
          isSecureInput: false,
          editable: true,
          appName: `Recovered-${streamName}`,
        });
        expect(workers).toHaveLength(2);
      } finally {
        await probe.dispose?.();
      }
    }
  });

  it("terminates and retains alive workers on premature stdout EOF or close, including during idle shutdown", async () => {
    vi.useFakeTimers();
    const baselineExitListeners = process.listenerCount("exit");

    // 1. Active probe premature stdout.end() (eof mode) and stdout.destroy()
    for (const closeMode of ["end", "destroy"] as const) {
      const workers: FakeWorkerChildHandle[] = [];
      const probe = createDefaultPlatformProbe({
        platform: "win32",
        spawnImpl: () => {
          const handle = createFakeWorkerChild({
            emitExitOnKill: false,
            autoExitOnExitCommand: false,
          });
          workers.push(handle);
          return handle.child;
        },
      });

      const pending = probe.probeFocusTarget();
      if (closeMode === "end") {
        workers[0]!.stdout.end();
      } else {
        workers[0]!.stdout.destroy();
      }

      expect(await pending).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
      });
      expect(workers[0]!.child.killed).toBe(true);
      expect(workers[0]!.stdin.writable).toBe(false);
      // Child has not emitted 'exit' yet, so process exit safety listener stays retained.
      expect(process.listenerCount("exit")).toBe(baselineExitListeners + 1);

      await probe.dispose?.();
      expect(workers[0]!.child.killed).toBe(true);
      expect(workers[0]!.stdin.writable).toBe(false);
      expect(process.listenerCount("exit")).toBe(baselineExitListeners);
    }

    // 2. Premature stdout.end() during graceful idle shutdown must NOT cancel
    //    the bounded force-kill grace timer while the child is still alive.
    const idleWorkers: FakeWorkerChildHandle[] = [];
    const idleProbe = createDefaultPlatformProbe({
      platform: "win32",
      idleTtlMs: 100,
      spawnImpl: () => {
        const handle = createFakeWorkerChild({
          emitExitOnKill: false,
          autoExitOnExitCommand: false,
          onLine: (line, h) => {
            const match = /^probe:(.+)$/.exec(line);
            if (!match) return;
            h.emitStdoutRaw(
              `${JSON.stringify({
                reqId: match[1]!,
                hasFocus: true,
                isPassword: false,
                editable: true,
                appName: "IdleEof",
              })}\n`,
            );
          },
        });
        idleWorkers.push(handle);
        return handle.child;
      },
    });

    try {
      expect(await idleProbe.probeFocusTarget()).toMatchObject({
        status: "editable",
        appName: "IdleEof",
      });
      // Trigger idle TTL shutdown ("exit" sent, 500ms kill grace armed).
      await vi.advanceTimersByTimeAsync(100);
      expect(idleWorkers[0]!.writtenLines).toEqual(["probe:1", "exit"]);
      expect(idleWorkers[0]!.killSpy).not.toHaveBeenCalled();

      // Child closes stdout prematurely without exiting.
      idleWorkers[0]!.stdout.end();
      await vi.advanceTimersByTimeAsync(499);
      expect(idleWorkers[0]!.killSpy).not.toHaveBeenCalled();

      // Grace timer still fires at 500ms and force-kills the lingering child.
      await vi.advanceTimersByTimeAsync(1);
      expect(idleWorkers[0]!.killSpy).toHaveBeenCalledTimes(1);
      expect(idleWorkers[0]!.child.killed).toBe(true);
    } finally {
      await idleProbe.dispose?.();
    }
    expect(process.listenerCount("exit")).toBe(baselineExitListeners);
  });

  it("terminates a real Node child process on premature stdout EOF + dispose() with zero lingering process", async () => {
    const baselineExitListeners = process.listenerCount("exit");
    const spawnedChildren: ChildProcess[] = [];

    const childScript = [
      'const fs = require("node:fs");',
      "setInterval(() => {}, 60_000);",
      'process.stdin.once("data", () => { fs.closeSync(1); });',
    ].join(" ");

    const probe = createDefaultPlatformProbe({
      platform: "win32",
      spawnImpl: () => {
        const spawned = spawn(process.execPath, ["-e", childScript], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        spawnedChildren.push(spawned);
        return spawned;
      },
    });

    try {
      const result = await probe.probeFocusTarget();
      expect(result).toMatchObject({
        status: "probe_error",
        isSecureInput: true,
      });

      const child = spawnedChildren[0]!;
      expect(child.pid).toBeDefined();
      expect(child.killed).toBe(true);
      expect(child.stdin?.writable).toBe(false);

      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        child.once("exit", () => resolve());
      });

      await probe.dispose?.();
      await exited;

      // Confirm OS process is truly gone (process.kill(pid, 0) throws ESRCH).
      let stillAlive = false;
      try {
        process.kill(child.pid!, 0);
        stillAlive = true;
      } catch {
        stillAlive = false;
      }
      expect(stillAlive).toBe(false);
      expect(process.listenerCount("exit")).toBe(baselineExitListeners);
    } finally {
      await probe.dispose?.();
      for (const child of spawnedChildren) {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    }
  });
});

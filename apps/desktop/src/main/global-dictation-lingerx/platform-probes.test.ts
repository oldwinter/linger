import { describe, expect, it, vi } from "vitest";

import {
  createDefaultPlatformProbe,
  createDefaultTextInjector,
  isLosslessPlainTextClipboard,
  parseAtomicPasteOutput,
  parseLinuxFocusProbeOutput,
  type HiddenExecFileFn,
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

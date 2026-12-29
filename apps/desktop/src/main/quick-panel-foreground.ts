import {
  execFile,
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";

import type { Rectangle } from "electron";

const MAC_BOUNDS = `
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
function run() {
  const pid = $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
  if (pid === ${process.pid}) return '';
  const info = $.CGWindowListCopyWindowInfo(
    $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0);
  const windows = ObjC.deepUnwrap(ObjC.castRefToObject(info));
  const front = windows.find(w => w.kCGWindowOwnerPID === pid &&
    w.kCGWindowLayer === 0 && w.kCGWindowAlpha > 0 &&
    w.kCGWindowBounds.Width > 0 && w.kCGWindowBounds.Height > 0);
  const b = front && front.kCGWindowBounds;
  return b ? [b.X, b.Y, b.Width, b.Height].map(Math.round).join(',') : '';
}
`;

// Compile once. No focus queries run until the panel requests one over stdin.
// DWM supplies physical frame coordinates even for an elevated foreground app.
const WINDOWS_WORKER = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Foreground {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);
  const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
  static bool physicalRects;
  public static void InitDpi() {
    try {
      // PowerShell may already have a process-wide DPI setting.
      physicalRects = SetProcessDpiAwarenessContext(new IntPtr(-4)) ||
        SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero;
    } catch (EntryPointNotFoundException) {}
    if (!physicalRects) physicalRects = SetProcessDPIAware();
  }
  public static string Read(uint ownPid) {
    IntPtr hwnd = GetForegroundWindow();
    uint pid;
    if (hwnd == IntPtr.Zero || GetWindowThreadProcessId(hwnd, out pid) == 0 || pid == ownPid) return "";
    RECT r;
    if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(RECT))) != 0 ||
        r.Right <= r.Left || r.Bottom <= r.Top) {
      if (!physicalRects || !GetWindowRect(hwnd, out r)) return "";
    }
    // Keep negative monitor offsets ASCII even with a localized minus sign.
    return String.Format(System.Globalization.CultureInfo.InvariantCulture,
      "{0},{1},{2},{3}", r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top);
  }
}
'@
[Foreground]::InitDpi()
[Console]::WriteLine('ready')
while ($null -ne [Console]::ReadLine()) {
  [Console]::WriteLine([Foreground]::Read(${process.pid}))
}
`;

function parseBounds(text: string): Rectangle | null {
  if (!/^-?\d+,-?\d+,\d+,\d+$/u.test(text)) return null;
  const [x, y, width, height] = text.split(",").map(Number) as [
    number,
    number,
    number,
    number,
  ];
  return width > 0 &&
    height > 0 &&
    [x, y, width, height].every(Number.isSafeInteger)
    ? { x, y, width, height }
    : null;
}

const BOOT_MS = 10_000;
const REQUEST_MS = 150;
const IDLE_MS = 5 * 60_000;
const RETRY_MS = 5_000;

export class QuickPanelForeground {
  readonly #platform: NodeJS.Platform;
  #worker?: ChildProcessWithoutNullStreams;
  #timer?: NodeJS.Timeout;
  #retryAt = 0;
  #ready = false;
  #pending?: (bounds: Rectangle | null) => void;

  constructor(platform: NodeJS.Platform) {
    this.#platform = platform;
  }

  prewarm(): void {
    if (
      this.#platform !== "win32" ||
      this.#worker ||
      Date.now() < this.#retryAt
    )
      return;
    const shell = path.win32.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    try {
      const child = spawn(
        shell,
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_WORKER],
        { windowsHide: true, stdio: "pipe" },
      );
      this.#worker = child;
      const fail = () => {
        if (this.#worker === child) this.#retire(true);
      };
      child.on("error", fail);
      child.once("exit", fail);
      child.stdin.on("error", fail);
      child.stderr.on("error", fail).resume();
      const lines = createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      });
      lines.on("error", fail);
      lines.on("close", fail);
      lines.on("line", (line) => {
        if (this.#worker !== child) return;
        if (!this.#ready) {
          if (line !== "ready") return fail();
          this.#ready = true;
        } else {
          if (!this.#pending) return fail();
          this.#pending(parseBounds(line));
          this.#pending = undefined;
        }
        this.#arm(IDLE_MS, false);
      });
      this.#arm(BOOT_MS, true);
    } catch {
      this.#retire(true);
    }
  }

  async foregroundWindowBounds(signal: AbortSignal): Promise<Rectangle | null> {
    if (signal.aborted) return null;
    if (this.#platform === "darwin") {
      // Node uses SIGTERM for an AbortSignal even with a different timeout
      // signal. Give cancellation the same hard stop as a timed-out query.
      let child: ChildProcess;
      const abort = () => child.kill("SIGKILL");
      return new Promise<Rectangle | null>((resolve) => {
        child = execFile(
          "/usr/bin/osascript",
          ["-l", "JavaScript", "-e", MAC_BOUNDS],
          {
            windowsHide: true,
            timeout: 350,
            killSignal: "SIGKILL",
            maxBuffer: 1024,
            encoding: "utf8",
          },
          (error, stdout) =>
            resolve(
              error || signal.aborted ? null : parseBounds(stdout.trim()),
            ),
        );
        signal.addEventListener("abort", abort, { once: true });
      }).finally(() => signal.removeEventListener("abort", abort));
    }
    // Cold startup can take seconds. Never wait for compilation on a hotkey.
    this.prewarm();
    const child = this.#worker;
    if (!child || !this.#ready || this.#pending) return null;
    return new Promise((resolve) => {
      // One outstanding line per worker. Retire it on cancellation so a late
      // reply cannot be consumed as the next hotkey's result.
      const abort = () => this.dispose();
      signal.addEventListener("abort", abort, { once: true });
      this.#pending = (bounds) => {
        signal.removeEventListener("abort", abort);
        resolve(bounds);
      };
      this.#arm(REQUEST_MS, true);
      try {
        child.stdin.write("bounds\n");
      } catch {
        this.#retire(true);
      }
    });
  }

  #arm(ms: number, failed: boolean): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#retire(failed), ms);
    this.#timer.unref();
  }

  #retire(failed: boolean): void {
    clearTimeout(this.#timer);
    if (failed) this.#retryAt = Date.now() + RETRY_MS;
    const child = this.#worker;
    this.#worker = undefined;
    this.#ready = false;
    this.#pending?.(null);
    this.#pending = undefined;
    child?.stdin.destroy();
    child?.kill("SIGKILL");
  }

  dispose(): void {
    this.#retire(false);
  }
}

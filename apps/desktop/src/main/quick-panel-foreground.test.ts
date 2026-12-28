import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { QuickPanelForeground } from "./quick-panel-foreground.js";

const native = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", () => native);

const bounds = { x: -1920, y: -100, width: 900, height: 600 };

function childProcess() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  native.spawn.mockReturnValueOnce(child);
  return child;
}

function readyWorker() {
  vi.useFakeTimers();
  const probe = new QuickPanelForeground("win32");
  const child = childProcess();
  probe.prewarm();
  child.stdout.write("ready\r\n");
  return { probe, child, request: new AbortController() };
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("Quick Panel native foreground bounds", () => {
  it("excludes Electron before enumerating macOS windows and accepts negative coordinates", async () => {
    const probe = new QuickPanelForeground("darwin");
    const { signal } = new AbortController();
    native.execFile.mockImplementationOnce((_cmd, _args, _options, done) =>
      done(null, "-1920,-100,900,600\r\n"),
    );
    expect(await probe.foregroundWindowBounds(signal)).toEqual(bounds);
    expect(native.execFile).toHaveBeenCalledWith(
      "/usr/bin/osascript",
      expect.any(Array),
      expect.objectContaining({
        windowsHide: true,
        timeout: 350,
        killSignal: "SIGKILL",
        maxBuffer: 1024,
      }),
      expect.any(Function),
    );
    const script = native.execFile.mock.calls[0]![1].at(-1);
    expect(script).toContain("if (pid === " + process.pid + ") return ''");
    expect(script.indexOf("if (pid")).toBeLessThan(
      script.indexOf("CGWindowListCopyWindowInfo"),
    );
  });

  it("kills the macOS child on abort and rejects replies after cancellation", async () => {
    const probe = new QuickPanelForeground("darwin");
    const request = new AbortController();
    const kill = vi.fn();
    native.execFile.mockImplementationOnce((_cmd, _args, _options, done) => {
      kill.mockImplementationOnce(() => done(null, "1,2,3,4"));
      return { kill };
    });
    const pending = probe.foregroundWindowBounds(request.signal);
    request.abort();
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(await pending).toBeNull();
    expect(await probe.foregroundWindowBounds(request.signal)).toBeNull();
    expect(native.execFile).toHaveBeenCalledOnce();
  });

  it("fails closed on timeouts, invalid output and missing platform support", async () => {
    const { signal } = new AbortController();
    const probe = new QuickPanelForeground("darwin");
    for (const text of [
      "",
      "0,0,0,100",
      "1,2,3,Infinity",
      "1,2,3,4,5",
      "1,2,3,9007199254740992",
    ]) {
      native.execFile.mockImplementationOnce((_cmd, _args, _options, done) =>
        done(null, text),
      );
      expect(await probe.foregroundWindowBounds(signal)).toBeNull();
    }
    native.execFile.mockImplementationOnce((_cmd, _args, _options, done) =>
      done(new Error("timed out"), "1,2,3,4"),
    );
    expect(await probe.foregroundWindowBounds(signal)).toBeNull();
    native.execFile.mockClear();
    expect(
      await new QuickPanelForeground("linux").foregroundWindowBounds(signal),
    ).toBeNull();
    expect(native.execFile).not.toHaveBeenCalled();
    expect(native.spawn).not.toHaveBeenCalled();
  });

  it("starts the system PowerShell with a single DPI-aware Win32 probe and excludes the main PID", () => {
    const { probe } = readyWorker();
    const [file, args, options] = native.spawn.mock.calls[0]!;
    expect(file).toBe(
      path.win32.join(
        process.env.SystemRoot || "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
    );
    expect(options.windowsHide).toBe(true);
    const script = args.at(-1);
    expect(script).not.toMatch(/UIAutomation|RawViewWalker/);
    expect(script).toContain("SetProcessDpiAwarenessContext(new IntPtr(-4))");
    expect(script).toContain("SetProcessDPIAware();");
    expect(script).toContain("GetForegroundWindow()");
    expect(script).toContain("GetWindowThreadProcessId(hwnd, out pid)");
    expect(script).toContain("pid == ownPid");
    expect(script).toContain("[Foreground]::Read(" + process.pid + ")");
    expect(script).toContain("DWMWA_EXTENDED_FRAME_BOUNDS = 9");
    expect(script).toContain("DwmGetWindowAttribute(hwnd,");
    expect(script).toContain("!physicalRects || !GetWindowRect(hwnd, out r)");
    expect(script).toContain("CultureInfo.InvariantCulture");
    expect(script.indexOf("[Foreground]::InitDpi()")).toBeLessThan(
      script.indexOf("[Console]::ReadLine()"),
    );
    probe.dispose();
  });

  it("does not block on cold compilation, processes just one line per key and reuses the warm worker", async () => {
    vi.useFakeTimers();
    const probe = new QuickPanelForeground("win32");
    const child = childProcess();
    const { signal } = new AbortController();
    probe.prewarm();
    vi.advanceTimersByTime(6000);
    expect(await probe.foregroundWindowBounds(signal)).toBeNull();
    expect(child.stdin.read()).toBeNull();
    child.stdout.write("rea");
    child.stdout.write("dy\r\n");
    const first = probe.foregroundWindowBounds(signal);
    expect(child.stdin.read().toString()).toBe("bounds\n");
    child.stdout.write("-1920,-10");
    child.stdout.write("0,900,600\r\n");
    expect(await first).toEqual(bounds);
    for (const reply of ["", "0,0,0,0", "broken"]) {
      const next = probe.foregroundWindowBounds(signal);
      expect(child.stdin.read().toString()).toBe("bounds\n");
      child.stdout.write(reply + "\r\n");
      expect(await next).toBeNull();
    }
    expect(native.spawn).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(300_000);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.stdin.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a pending request, ignores the old process and disposes the replacement exactly once", async () => {
    const { probe, child, request } = readyWorker();
    const first = probe.foregroundWindowBounds(request.signal);
    request.abort();
    expect(await first).toBeNull();
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    const next = childProcess();
    probe.prewarm();
    next.stdout.write("ready\n");
    const second = probe.foregroundWindowBounds(new AbortController().signal);
    child.stdout.write("1,2,3,4\n");
    child.emit("exit", 1);
    expect(next.kill).not.toHaveBeenCalled();
    probe.dispose();
    probe.dispose();
    expect(await second).toBeNull();
    expect(next.kill).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["exit", "pipe", "timeout"])(
    "backs off after a worker %s and retries on demand",
    async (failure) => {
      const { probe, child, request } = readyWorker();
      const pending = probe.foregroundWindowBounds(request.signal);
      if (failure === "exit") child.emit("exit", 1);
      if (failure === "pipe")
        child.stdin.emit("error", new Error("broken pipe"));
      vi.advanceTimersByTime(151);
      expect(await pending).toBeNull();
      expect(child.kill).toHaveBeenCalledOnce();
      expect(await probe.foregroundWindowBounds(request.signal)).toBeNull();
      expect(native.spawn).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(5000);
      const next = childProcess();
      probe.prewarm();
      expect(native.spawn).toHaveBeenCalledTimes(2);
      next.stdout.write("ready\n");
      const retry = probe.foregroundWindowBounds(request.signal);
      next.stdout.write("-1920,-100,900,600\n");
      expect(await retry).toEqual(bounds);
      probe.dispose();
    },
  );

  it("handles unavailable PowerShell and terminates a hung cold start", async () => {
    vi.useFakeTimers();
    const probe = new QuickPanelForeground("win32");
    native.spawn.mockImplementationOnce(() => {
      throw new Error("missing");
    });
    const { signal } = new AbortController();
    expect(await probe.foregroundWindowBounds(signal)).toBeNull();
    vi.advanceTimersByTime(5000);
    const child = childProcess();
    probe.prewarm();
    vi.advanceTimersByTime(10_000);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

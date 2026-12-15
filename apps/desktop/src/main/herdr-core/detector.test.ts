import { describe, expect, it, vi } from "vitest";

import { probeHerdrCoreFast } from "./detector.js";

describe("probeHerdrCoreFast Windows state detection (#951)", () => {
  const winBase = "C:\\Users\\alice\\AppData\\Local\\herdr-core\\default";

  it.each([
    ["named pipe", `${winBase}\\default.pipe`],
    ["session pid", `${winBase}\\default.pid`],
    ["server.pid", `${winBase}\\server.pid`],
    ["pid", `${winBase}\\pid`],
    ["session lock", `${winBase}\\default.lock`],
    ["server.lock", `${winBase}\\server.lock`],
    ["lock", `${winBase}\\lock`],
    ["socket", `${winBase}\\default.sock`],
  ])(
    "reports running=true on win32 when only %s exists without spawning subprocesses",
    (_label, existingPath) => {
      const runCommand = vi.fn();
      const result = probeHerdrCoreFast({
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
        exists: (candidate) => candidate === existingPath,
        runCommand,
      });
      expect(result.running).toBe(true);
      expect(result.installed).toBe(true);
      expect(result.socketPath).toBe(`${winBase}\\default.sock`);
      expect(runCommand).not.toHaveBeenCalled();
    },
  );

  it("reports running=false on win32 when session directory has no state files", () => {
    const runCommand = vi.fn();
    const result = probeHerdrCoreFast({
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: {
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
        HC_SESSION: "work",
      },
      exists: () => false,
      runCommand,
    });
    expect(result.running).toBe(false);
    expect(result.session).toBe("work");
    expect(result.socketPath).toBe(
      "C:\\Users\\alice\\AppData\\Local\\herdr-core\\work\\work.sock",
    );
    expect(runCommand).not.toHaveBeenCalled();
  });

  it("respects custom HC_SESSION named pipe on win32", () => {
    const customPipe =
      "C:\\Users\\alice\\AppData\\Local\\herdr-core\\custom\\custom.pipe";
    const result = probeHerdrCoreFast({
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: {
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
        HC_SESSION: "custom",
      },
      exists: (candidate) => candidate === customPipe,
    });
    expect(result.running).toBe(true);
    expect(result.session).toBe("custom");
  });

  it("keeps strict socket check on POSIX platforms", () => {
    const posixPid = "/Users/alice/.local/state/herdr-core/default/default.pid";
    const result = probeHerdrCoreFast({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {},
      exists: (candidate) => candidate === posixPid,
      isSocket: () => false,
    });
    expect(result.running).toBe(false);
  });
});

it("uses an available runtime socket while respecting explicit and legacy paths", () => {
  const env = {
    HC_SESSION: "grid",
    XDG_RUNTIME_DIR: "/run/user/271",
    XDG_STATE_HOME: "/state",
  };
  const socket = "/run/user/271/herdr-core/grid.sock";
  const detect = (isSocket: (p: string) => boolean, override?: string) =>
    probeHerdrCoreFast({
      platform: "linux",
      homeDir: "/home/viewer",
      env: { ...env, HC_SOCKET: override },
      isSocket,
    }).socketPath;
  expect(detect((p) => p === socket)).toBe(socket);
  expect(detect(() => false)).toBe("/state/herdr-core/grid/grid.sock");
  expect(detect(() => true, "/custom/hc.sock")).toBe("/custom/hc.sock");
});

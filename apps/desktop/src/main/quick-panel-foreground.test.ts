import { describe, expect, it, vi } from "vitest";

import { foregroundWindowBounds } from "./quick-panel-foreground.js";

const probe = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: probe }));

describe("Quick Panel native foreground bounds", () => {
  it.each([
    ["darwin", "/usr/bin/osascript", 350],
    ["win32", "powershell.exe", 800],
  ] as const)(
    "limits the %s probe and accepts negative origins",
    async (platform, command, timeout) => {
      probe.mockImplementationOnce((_cmd, _args, _options, done) =>
        done(null, "-1920,-100,900,600\r\n"),
      );
      expect(await foregroundWindowBounds(platform)).toEqual({
        x: -1920,
        y: -100,
        width: 900,
        height: 600,
      });
      expect(probe).toHaveBeenLastCalledWith(
        command,
        expect.any(Array),
        expect.objectContaining({
          windowsHide: true,
          timeout,
          killSignal: "SIGKILL",
          maxBuffer: 1024,
        }),
        expect.any(Function),
      );
    },
  );

  it("fails closed on timeouts, invalid output and missing platform support", async () => {
    for (const text of [
      "",
      "0,0,0,100",
      "1,2,3,Infinity",
      "1,2,3,4,5",
      "1,2,3,9007199254740992",
    ]) {
      probe.mockImplementationOnce((_cmd, _args, _options, done) =>
        done(null, text),
      );
      expect(await foregroundWindowBounds("darwin")).toBeNull();
    }
    probe.mockImplementationOnce((_cmd, _args, _options, done) =>
      done(new Error("timed out"), "1,2,3,4"),
    );
    expect(await foregroundWindowBounds("win32")).toBeNull();
    probe.mockClear();
    expect(await foregroundWindowBounds("linux")).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });
});

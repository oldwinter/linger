import { writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { tempDirectory } from "../test-support.js";
import {
  createPointNativeBridge,
  type PointNativeBridge,
} from "./native-ax.js";

const activeBridges: PointNativeBridge[] = [];

function track<T extends PointNativeBridge>(bridge: T): T {
  activeBridges.push(bridge);
  return bridge;
}

afterEach(() => {
  while (activeBridges.length > 0) {
    activeBridges.pop()?.dispose();
  }
});

function writeFakeHelper(scriptBody: string, name = "fake-helper.mjs"): string {
  const dir = tempDirectory();
  const filePath = path.join(dir, name);
  writeFileSync(filePath, scriptBody, { encoding: "utf8", mode: 0o755 });
  return filePath;
}

function createSilentLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
  };
}

describe("createPointNativeBridge window listing and region capture", () => {
  it("parses point_list_windows same-frame snapshots and marks unidentifiable entries incomplete", async () => {
    const helperPath = writeFakeHelper(`
      import readline from "node:readline";
      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        if (req.op === "point_list_windows") {
          if (req.bounds?.x === 999) {
            process.stdout.write(JSON.stringify({
              id: req.id,
              ok: true,
              complete: true,
              windows: [
                { window_id: 1, pid: 10, app_name: "", bundle_id: "", app_path: "", bounds: { x: 999, y: 0, width: 100, height: 100 } },
              ],
            }) + "\\n");
            return;
          }
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            complete: true,
            windows: [
              {
                window_id: 42,
                pid: 200,
                app_name: "1Password",
                bundle_id: "com.1password.1password",
                window_title: "Vault",
                bounds: { x: 60, y: 60, width: 120, height: 120 },
              },
              {
                window_id: 43,
                pid: 201,
                app_name: "Safari",
                bundle_id: "com.apple.Safari",
                window_title: "Docs",
                bounds: { x: 0, y: 0, width: 600, height: 400 },
              },
            ],
          }) + "\\n");
        }
      });
    `);

    const bridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: helperPath,
        log: createSilentLog(),
      }),
    );

    const listed = await bridge.listVisibleWindows?.({
      bounds: { x: 0, y: 0, width: 600, height: 400 },
      excludePids: [process.pid],
    });
    expect(listed?.complete).toBe(true);
    expect(listed?.windows).toHaveLength(2);
    expect(listed?.windows[0]).toMatchObject({
      appName: "1Password",
      isSecure: true,
    });
    expect(listed?.windows[0]?.windowTitle).toBeUndefined();

    const unidentifiable = await bridge.listVisibleWindows?.({
      bounds: { x: 999, y: 0, width: 100, height: 100 },
      excludePids: [],
    });
    expect(unidentifiable?.complete).toBe(false);
  });

  it("marks listVisibleWindows incomplete when bounds miss x/y and routes point_capture_region with approved_windows", async () => {
    const pngBase64 = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]).toString(
      "base64",
    );
    const helperPath = writeFakeHelper(`
      import readline from "node:readline";
      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        if (req.op === "point_list_windows") {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            complete: true,
            windows: [
              { window_id: 7, pid: 70, app_name: "Safari", bounds: { width: 200, height: 150 } },
            ],
          }) + "\\n");
          return;
        }
        if (req.op === "point_capture_region") {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            media_type: "image/png",
            image_base64: ${JSON.stringify(pngBase64)},
            width: 320,
            height: 180,
            echo_count: Array.isArray(req.approved_windows) ? req.approved_windows.length : 0,
          }) + "\\n");
        }
      });
    `);

    const bridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: helperPath,
        log: createSilentLog(),
      }),
    );

    const missingXY = await bridge.listVisibleWindows?.({
      bounds: { x: 0, y: 0, width: 400, height: 300 },
      excludePids: [],
    });
    expect(missingXY?.complete).toBe(false);
    expect(missingXY?.windows).toHaveLength(0);

    const shot = await bridge.captureApprovedRegion?.({
      approvedWindows: [
        { windowId: 11, pid: 101 },
        { windowId: 12, pid: 102 },
      ],
      cropBounds: { x: 20, y: 30, width: 320, height: 180 },
    });
    expect(shot).toMatchObject({
      mediaType: "image/png",
      width: 320,
      height: 180,
    });
  });
});

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { tempDirectory } from "../test-support.js";
import {
  createPointNativeBridge,
  type NativePointRect,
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

describe("createPointNativeBridge", () => {
  it("handles chunked JSON-line framing, request/response correlation, depth stepping, and context extraction", async () => {
    const helperPath = writeFakeHelper(`
      import readline from "node:readline";

      // Emit ready banner split across chunks with CRLF framing.
      process.stdout.write('{"ready":"linger-');
      setTimeout(() => {
        process.stdout.write('cg-query-v1"}\\r\\n');
      }, 5);

      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        if (req.op === "point_element_at") {
          const payload = JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "ax_element",
            token: "pt_1",
            pid: 4242,
            window_id: 9001,
            app_name: "Notes",
            bundle_id: "com.apple.Notes",
            app_path: "/System/Applications/Notes.app",
            window_title: "Daily Plan",
            role: "AXStaticText",
            subrole: "",
            role_description: "text",
            title: "Sprint Goals",
            description: "Goal heading",
            value_preview: "Ship Point & Chat",
            is_secure: false,
            bounds: { x: req.x, y: req.y, width: 180, height: 28 },
            depth_index: 0,
            max_depth_index: 2,
            browser_url: "https://example.com/notes",
          });
          // Split response across two stdout writes to exercise framing buffer.
          const mid = Math.floor(payload.length / 2);
          process.stdout.write(payload.slice(0, mid));
          setTimeout(() => {
            process.stdout.write(payload.slice(mid) + "\\n");
          }, 3);
          return;
        }
        if (req.op === "point_adjust_depth") {
          const depth = req.delta > 0 ? 1 : 0;
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "ax_element",
            token: req.token,
            pid: 4242,
            window_id: 9001,
            app_name: "Notes",
            role: depth === 1 ? "AXGroup" : "AXStaticText",
            title: depth === 1 ? "Editor Section" : "Sprint Goals",
            value_preview: "",
            is_secure: false,
            bounds: { x: 100, y: 120, width: 420, height: 260 },
            depth_index: depth,
            max_depth_index: 2,
          }) + "\\n");
          return;
        }
        if (req.op === "point_extract_context") {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "ax_element",
            pid: 4242,
            window_id: 9001,
            app_name: "Notes",
            bundle_id: "com.apple.Notes",
            app_path: "/System/Applications/Notes.app",
            window_title: "Daily Plan",
            browser_url: "https://example.com/notes",
            role: "AXTextArea",
            subrole: "",
            role_description: "text area",
            title: "Body",
            description: "Note editor",
            value: "Ship Point & Chat cleanly",
            selected_text: "Point & Chat",
            is_secure: false,
            bounds: { x: 100, y: 120, width: 420, height: 260 },
            surrounding: [
              { role: "AXButton", text: "Share" },
              { role: "AXStaticText", text: "Updated today" },
            ],
            truncated: false,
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

    await bridge.warmup();
    const hovered = await bridge.hoverAt({
      x: 240,
      y: 160,
      excludePids: [process.pid],
    });
    expect(hovered).toEqual({
      found: true,
      kind: "ax_element",
      token: "pt_1",
      pid: 4242,
      windowId: 9001,
      appName: "Notes",
      bundleId: "com.apple.Notes",
      appPath: "/System/Applications/Notes.app",
      windowTitle: "Daily Plan",
      role: "AXStaticText",
      subrole: undefined,
      roleDescription: "text",
      title: "Sprint Goals",
      description: "Goal heading",
      valuePreview: "Ship Point & Chat",
      isSecure: false,
      bounds: { x: 240, y: 160, width: 180, height: 28 },
      depthIndex: 0,
      maxDepthIndex: 2,
      browserUrl: "https://example.com/notes",
    });

    // Correlate concurrent adjustDepth + extractContext calls simultaneously.
    const [stepped, extracted] = await Promise.all([
      bridge.adjustDepth({ token: "pt_1", delta: 1 }),
      bridge.extractContext({
        token: "pt_1",
        x: 240,
        y: 160,
        excludePids: [process.pid],
        maxChars: 1200,
        maxSiblings: 8,
      }),
    ]);

    expect(stepped?.depthIndex).toBe(1);
    expect(stepped?.role).toBe("AXGroup");
    expect(stepped?.bounds).toEqual({
      x: 100,
      y: 120,
      width: 420,
      height: 260,
    });

    expect(extracted).toEqual({
      found: true,
      kind: "ax_element",
      pid: 4242,
      windowId: 9001,
      appName: "Notes",
      bundleId: "com.apple.Notes",
      appPath: "/System/Applications/Notes.app",
      windowTitle: "Daily Plan",
      browserUrl: "https://example.com/notes",
      role: "AXTextArea",
      subrole: undefined,
      roleDescription: "text area",
      title: "Body",
      description: "Note editor",
      value: "Ship Point & Chat cleanly",
      selectedText: "Point & Chat",
      isSecure: false,
      bounds: { x: 100, y: 120, width: 420, height: 260 },
      surrounding: [
        { role: "AXButton", text: "Share" },
        { role: "AXStaticText", text: "Updated today" },
      ],
      truncated: false,
    });
  });

  it("coalesces and drops stale hover requests while an older hover is in flight", async () => {
    const dir = tempDirectory();
    const seenPath = path.join(dir, "seen.json");
    const helperPath = writeFakeHelper(`
      import { appendFileSync } from "node:fs";
      import readline from "node:readline";

      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        appendFileSync(${JSON.stringify(seenPath)}, String(req.x) + "\\n");
        const delayMs = req.x === 10 ? 35 : 5;
        setTimeout(() => {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "ax_element",
            token: "pt_" + req.x,
            app_name: "Demo",
            is_secure: false,
            bounds: { x: req.x, y: req.y, width: 80, height: 30 },
            depth_index: 0,
            max_depth_index: 0,
          }) + "\\n");
        }, delayMs);
      });
    `);

    const bridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: helperPath,
        log: createSilentLog(),
      }),
    );
    await bridge.warmup();

    const p1 = bridge.hoverAt({ x: 10, y: 10, excludePids: [] });
    // Let p1 enter flight over stdin before firing burst of newer hovers.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const p2 = bridge.hoverAt({ x: 20, y: 20, excludePids: [] });
    const p3 = bridge.hoverAt({ x: 30, y: 30, excludePids: [] });
    const p4 = bridge.hoverAt({ x: 40, y: 40, excludePids: [] });

    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
    expect(r1?.bounds.x).toBe(10);
    expect(r2).toBeNull();
    expect(r3).toBeNull();
    expect(r4?.bounds.x).toBe(40);

    const seenXs = readFileSync(seenPath, "utf8")
      .trim()
      .split("\n")
      .map(Number);
    expect(seenXs).toEqual([10, 40]);
  });

  it("downgrades gracefully for the session on unsupported_op without respawning", async () => {
    const dir = tempDirectory();
    const spawnLog = path.join(dir, "spawns.txt");
    const helperPath = writeFakeHelper(`
      import { appendFileSync } from "node:fs";
      import readline from "node:readline";

      appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");
      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        process.stdout.write(JSON.stringify({
          id: req.id,
          ok: false,
          error: "unsupported_op",
        }) + "\\n");
      });
    `);

    const log = createSilentLog();
    const bridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: helperPath,
        log,
      }),
    );

    const first = await bridge.hoverAt({ x: 50, y: 50, excludePids: [] });
    const second = await bridge.hoverAt({ x: 60, y: 60, excludePids: [] });
    const ctx = await bridge.extractContext({ x: 60, y: 60, excludePids: [] });

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(ctx).toBeNull();
    expect(log.warn).toHaveBeenCalledTimes(1);
    const spawnCount = readFileSync(spawnLog, "utf8").trim().split("\n").length;
    expect(spawnCount).toBe(1);
  });

  it("enforces fail-closed redaction on secure/password fields and surrounding siblings", async () => {
    const helperPath = writeFakeHelper(`
      import readline from "node:readline";

      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        if (req.op === "point_element_at") {
          // Simulate a buggy helper attempting to emit password characters on AXSecureTextField.
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "ax_element",
            token: "pt_sec",
            app_name: "Keychain",
            role: "AXTextField",
            subrole: "AXSecureTextField",
            value_preview: "super-secret-password",
            is_secure: false,
            bounds: { x: 10, y: 20, width: 200, height: 30 },
            depth_index: 0,
            max_depth_index: 1,
          }) + "\\n");
          return;
        }
        if (req.op === "point_extract_context") {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "ax_element",
            app_name: "Keychain",
            role: "AXSecureTextField",
            value: "never-expose-this",
            selected_text: "never-expose-selection",
            is_secure: true,
            bounds: { x: 10, y: 20, width: 200, height: 30 },
            surrounding: [
              { role: "AXStaticText", text: "Password" },
              { role: "AXSecureTextField", text: "leaked-sibling-secret" },
              { role: "password text", text: "leaked-linux-secret" },
              { role: "AXButton", text: "Sign In" },
            ],
            truncated: false,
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

    const hovered = await bridge.hoverAt({ x: 15, y: 25, excludePids: [] });
    expect(hovered?.isSecure).toBe(true);
    expect(hovered?.valuePreview).toBe("");

    const extracted = await bridge.extractContext({
      token: "pt_sec",
      x: 15,
      y: 25,
      excludePids: [],
    });
    expect(extracted?.isSecure).toBe(true);
    expect(extracted?.value).toBe("");
    expect(extracted?.selectedText).toBe("");
    // P0-4: When target itself is secure, surrounding sibling context MUST be stripped completely.
    expect(extracted?.surrounding).toEqual([]);
  });

  it("filters out secure siblings on non-secure targets while preserving safe siblings", async () => {
    const helperPath = writeFakeHelper(`
      import readline from "node:readline";

      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        process.stdout.write(JSON.stringify({
          id: req.id,
          ok: true,
          found: true,
          kind: "ax_element",
          app_name: "Login",
          role: "AXButton",
          title: "Sign In",
          value: "",
          selected_text: "",
          is_secure: false,
          bounds: { x: 10, y: 20, width: 100, height: 30 },
          surrounding: [
            { role: "AXStaticText", text: "Email" },
            { role: "AXSecureTextField", text: "leaked-sibling-secret" },
            { role: "password text", text: "leaked-linux-secret" },
            { role: "AXButton", text: "Help" },
          ],
          truncated: false,
        }) + "\\n");
      });
    `);
    const bridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: helperPath,
        log: createSilentLog(),
      }),
    );
    const extracted = await bridge.extractContext({
      x: 15,
      y: 25,
      excludePids: [],
    });
    expect(extracted?.isSecure).toBe(false);
    expect(extracted?.surrounding).toEqual([
      { role: "AXStaticText", text: "Email" },
      { role: "AXButton", text: "Help" },
    ]);
  });

  it("keeps helper alive across transient timeouts and restarts only after 3 consecutive timeouts", async () => {
    const dir = tempDirectory();
    const pidLog = path.join(dir, "pids.txt");
    const helperPath = writeFakeHelper(`
      import { appendFileSync } from "node:fs";
      import readline from "node:readline";

      appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n");
      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        if (req.x === 999) {
          // Intentionally hang past hoverTimeoutMs.
          return;
        }
        process.stdout.write(JSON.stringify({
          id: req.id,
          ok: true,
          found: true,
          kind: "ax_element",
          token: "pt_recovered",
          app_name: "Finder",
          is_secure: false,
          bounds: { x: req.x, y: req.y, width: 120, height: 40 },
          depth_index: 0,
          max_depth_index: 0,
        }) + "\\n");
      });
    `);

    const log = createSilentLog();
    const bridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: helperPath,
        hoverTimeoutMs: 50,
        maxConsecutiveTimeouts: 3,
        log,
      }),
    );

    // 1st and 2nd timeouts must NOT kill/respawn the resident helper.
    expect(await bridge.hoverAt({ x: 999, y: 10, excludePids: [] })).toBeNull();
    expect(await bridge.hoverAt({ x: 999, y: 10, excludePids: [] })).toBeNull();
    let pids = readFileSync(pidLog, "utf8").trim().split("\n");
    expect(pids.length).toBe(1);

    // Successful response resets consecutive timeout counter without respawning.
    const healthy = await bridge.hoverAt({ x: 100, y: 20, excludePids: [] });
    expect(healthy?.token).toBe("pt_recovered");
    pids = readFileSync(pidLog, "utf8").trim().split("\n");
    expect(pids.length).toBe(1);

    // 3 consecutive timeouts tear down and respawn the wedged helper cleanly.
    expect(await bridge.hoverAt({ x: 999, y: 10, excludePids: [] })).toBeNull();
    expect(await bridge.hoverAt({ x: 999, y: 10, excludePids: [] })).toBeNull();
    expect(await bridge.hoverAt({ x: 999, y: 10, excludePids: [] })).toBeNull();
    expect(log.warn).toHaveBeenCalled();

    const recovered = await bridge.hoverAt({ x: 123, y: 45, excludePids: [] });
    expect(recovered?.found).toBe(true);
    expect(recovered?.token).toBe("pt_recovered");
    expect(recovered?.bounds).toEqual({
      x: 123,
      y: 45,
      width: 120,
      height: 40,
    });

    pids = readFileSync(pidLog, "utf8").trim().split("\n");
    expect(pids.length).toBe(2);
    expect(pids[0]).not.toBe(pids[1]);
  });

  it("embeds full-chain secure checks, DWMWA_CLOAKED, and descendant UIA hit-testing in Windows/Linux scripts", () => {
    const src = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "native-ax.ts"),
      "utf8",
    );
    expect(src).toContain("DWMWA_CLOAKED");
    expect(src).toContain("FindDeepestAt");
    expect(src).toContain("IsChainSecure(e.Chain)");
    expect(src).toContain("if (!secure && maxSiblings > 0)");
    expect(src).toContain("def chain_secure(chain):");
    expect(src).toContain("if not sec and max_sibs > 0:");
  });

  it("terminates the child automatically after idleTimeoutMs and respawns lazily", async () => {
    const dir = tempDirectory();
    const pidLog = path.join(dir, "idle-pids.txt");
    const helperPath = writeFakeHelper(`
      import { appendFileSync } from "node:fs";
      import readline from "node:readline";

      appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n");
      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        process.stdout.write(JSON.stringify({
          id: req.id,
          ok: true,
          found: true,
          kind: "window_fallback",
          app_name: "Terminal",
          is_secure: false,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          depth_index: 0,
          max_depth_index: 0,
        }) + "\\n");
      });
    `);

    const bridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: helperPath,
        idleTimeoutMs: 50,
        log: createSilentLog(),
      }),
    );

    const first = await bridge.hoverAt({ x: 10, y: 10, excludePids: [] });
    expect(first?.appName).toBe("Terminal");

    await new Promise((resolve) => setTimeout(resolve, 110));

    const second = await bridge.hoverAt({ x: 20, y: 20, excludePids: [] });
    expect(second?.appName).toBe("Terminal");

    const pids = readFileSync(pidLog, "utf8").trim().split("\n");
    expect(pids.length).toBe(2);
    expect(pids[0]).not.toBe(pids[1]);
  });

  it("round-trips Windows DIP and physical coordinates via mock callbacks", async () => {
    const helperPath = writeFakeHelper(`
      import readline from "node:readline";

      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        if (req.op === "point_element_at") {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "ax_element",
            token: "pt_win",
            app_name: "Code",
            role: "ControlType.Button",
            is_secure: false,
            bounds: { x: req.x, y: req.y, width: 300, height: 90 },
            depth_index: 0,
            max_depth_index: 1,
          }) + "\\n");
          return;
        }
        if (req.op === "point_extract_context") {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "ax_element",
            app_name: "Code",
            role: "ControlType.Button",
            title: "Run",
            value: "",
            selected_text: "",
            is_secure: false,
            bounds: { x: req.x, y: req.y, width: 150, height: 60 },
            surrounding: [],
            truncated: false,
          }) + "\\n");
        }
      });
    `);

    const scale = 1.5;
    const dipToPhysicalPoint = vi.fn((pt: { x: number; y: number }) => ({
      x: Math.round(pt.x * scale),
      y: Math.round(pt.y * scale),
    }));
    const physicalToDipRect = vi.fn((rect: NativePointRect) => ({
      x: rect.x / scale,
      y: rect.y / scale,
      width: rect.width / scale,
      height: rect.height / scale,
    }));

    const bridge = track(
      createPointNativeBridge({
        platform: "win32",
        helperBinaryPath: helperPath,
        dipToPhysicalPoint,
        physicalToDipRect,
        log: createSilentLog(),
      }),
    );

    const hovered = await bridge.hoverAt({ x: 100, y: 200, excludePids: [] });
    expect(dipToPhysicalPoint).toHaveBeenCalledWith({ x: 100, y: 200 });
    expect(physicalToDipRect).toHaveBeenCalledWith({
      x: 150,
      y: 300,
      width: 300,
      height: 90,
    });
    expect(hovered?.bounds).toEqual({
      x: 100,
      y: 200,
      width: 200,
      height: 60,
    });

    const ctx = await bridge.extractContext({
      x: 120,
      y: 240,
      excludePids: [],
    });
    expect(dipToPhysicalPoint).toHaveBeenCalledWith({ x: 120, y: 240 });
    expect(ctx?.bounds).toEqual({
      x: 120,
      y: 240,
      width: 100,
      height: 40,
    });
  });

  it("falls back cleanly to null when binary is missing or running on Linux Wayland", async () => {
    const missingBridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: path.join(tempDirectory(), "does-not-exist"),
        log: createSilentLog(),
      }),
    );

    await expect(missingBridge.warmup()).resolves.toBeUndefined();
    await expect(
      missingBridge.hoverAt({ x: 10, y: 10, excludePids: [] }),
    ).resolves.toBeNull();
    await expect(
      missingBridge.adjustDepth({ token: "pt_1", delta: 1 }),
    ).resolves.toBeNull();
    await expect(
      missingBridge.extractContext({ x: 10, y: 10, excludePids: [] }),
    ).resolves.toBeNull();

    const prevSessionType = process.env.XDG_SESSION_TYPE;
    try {
      process.env.XDG_SESSION_TYPE = "wayland";
      const waylandBridge = track(
        createPointNativeBridge({
          platform: "linux",
          log: createSilentLog(),
        }),
      );
      await expect(waylandBridge.warmup()).resolves.toBeUndefined();
      await expect(
        waylandBridge.hoverAt({ x: 10, y: 10, excludePids: [] }),
      ).resolves.toBeNull();
    } finally {
      if (prevSessionType === undefined) {
        delete process.env.XDG_SESSION_TYPE;
      } else {
        process.env.XDG_SESSION_TYPE = prevSessionType;
      }
    }
  });

  it("parses matchQuality, windowBounds, window_changed, point_window_at, and point_capture_window", async () => {
    const pngBase64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]).toString("base64");
    const helperPath = writeFakeHelper(`
      import readline from "node:readline";
      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        if (req.op === "point_begin_session" || req.op === "point_end_session") {
          process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");
          return;
        }
        if (req.op === "point_window_at") {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "window_fallback",
            pid: 777,
            window_id: 5001,
            app_name: "Orca",
            bundle_id: "com.stablyai.orca",
            window_title: "Workspace",
            is_secure: false,
            bounds: { x: 40, y: 50, width: 1200, height: 800 },
            window_bounds: { x: 40, y: 50, width: 1200, height: 800 },
            match_quality: "exact",
            depth_index: 0,
            max_depth_index: 0,
          }) + "\\n");
          return;
        }
        if (req.op === "point_element_at") {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "ax_element",
            token: "pt_orca_1",
            pid: 777,
            window_id: 5001,
            app_name: "Orca",
            bundle_id: "com.stablyai.orca",
            role: "AXButton",
            title: "Run",
            is_secure: false,
            bounds: { x: 200, y: 240, width: 96, height: 32 },
            window_bounds: { x: 40, y: 50, width: 1200, height: 800 },
            match_quality: "geometry",
            depth_index: 1,
            max_depth_index: 3,
          }) + "\\n");
          return;
        }
        if (req.op === "point_extract_context") {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: false,
            reason: "window_changed",
          }) + "\\n");
          return;
        }
        if (req.op === "point_capture_window") {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            media_type: "image/png",
            image_base64: ${JSON.stringify(pngBase64)},
            width: 192,
            height: 64,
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

    await bridge.beginSession?.();
    const winHit = await bridge.windowAt?.({
      x: 120,
      y: 120,
      excludePids: [process.pid],
    });
    expect(winHit?.windowId).toBe(5001);
    expect(winHit?.matchQuality).toBe("exact");
    expect(winHit?.windowBounds).toEqual({
      x: 40,
      y: 50,
      width: 1200,
      height: 800,
    });

    const hover = await bridge.hoverAt({
      x: 220,
      y: 250,
      excludePids: [process.pid],
    });
    expect(hover?.matchQuality).toBe("geometry");
    expect(hover?.depthIndex).toBe(1);
    expect(hover?.windowBounds).toEqual({
      x: 40,
      y: 50,
      width: 1200,
      height: 800,
    });

    const changed = await bridge.extractContext({
      token: "pt_orca_1",
      x: 220,
      y: 250,
      excludePids: [process.pid],
    });
    expect(changed?.found).toBe(false);
    expect(changed?.reason).toBe("window_changed");

    const shot = await bridge.captureWindow?.({
      windowId: 5001,
      pid: 777,
      cropBounds: { x: 200, y: 240, width: 96, height: 32 },
    });
    expect(shot?.mediaType).toBe("image/png");
    expect(shot?.width).toBe(192);
    expect(shot?.height).toBe(64);
    expect(shot?.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    await bridge.endSession?.();
  });

  it("keeps older helpers alive when optional new ops return unsupported_op and falls back windowAt to hoverAt", async () => {
    const dir = tempDirectory();
    const opsLog = path.join(dir, "ops.txt");
    const helperPath = writeFakeHelper(`
      import { appendFileSync } from "node:fs";
      import readline from "node:readline";
      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        appendFileSync(${JSON.stringify(opsLog)}, req.op + "\\n");
        if (
          req.op === "point_begin_session" ||
          req.op === "point_end_session" ||
          req.op === "point_window_at" ||
          req.op === "point_capture_window"
        ) {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: false,
            error: "unsupported_op",
          }) + "\\n");
          return;
        }
        if (req.op === "point_element_at") {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "ax_element",
            token: "pt_legacy",
            app_name: "LegacyApp",
            role: "AXButton",
            title: "OK",
            is_secure: false,
            bounds: { x: req.x, y: req.y, width: 80, height: 28 },
            depth_index: 0,
            max_depth_index: 0,
          }) + "\\n");
        }
      });
    `);

    const log = createSilentLog();
    const bridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: helperPath,
        log,
      }),
    );

    await bridge.beginSession?.();
    const winFallback = await bridge.windowAt?.({
      x: 50,
      y: 60,
      excludePids: [],
    });
    expect(winFallback?.token).toBe("pt_legacy");
    expect(await bridge.captureWindow?.({ windowId: 1, pid: 100 })).toBeNull();
    // Subsequent calls short-circuit unsupported optional ops and core hoverAt stays active.
    await bridge.beginSession?.();
    const secondHover = await bridge.hoverAt({
      x: 90,
      y: 100,
      excludePids: [],
    });
    expect(secondHover?.token).toBe("pt_legacy");
    await bridge.endSession?.();
    expect(log.warn).not.toHaveBeenCalled();

    const ops = readFileSync(opsLog, "utf8").trim().split("\n");
    expect(ops.filter((op) => op === "point_begin_session")).toHaveLength(1);
    expect(ops.filter((op) => op === "point_window_at")).toHaveLength(1);
    expect(ops.filter((op) => op === "point_capture_window")).toHaveLength(1);
  });

  it("Round 2 P1-2: parses point_list_windows same-frame snapshots and marks unidentifiable entries incomplete", async () => {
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

  it("Round 3 P1-2: marks listVisibleWindows incomplete when bounds miss x/y and routes point_capture_region with approved_windows", async () => {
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

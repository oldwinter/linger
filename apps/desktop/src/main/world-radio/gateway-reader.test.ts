import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { tempDirectory } from "../test-support.js";
import {
  WorldRadioGatewayReader,
  isLoopbackHttpUrl,
  readWorldRadioGatewayDescriptor,
  worldRadioGatewayPath,
} from "./gateway-reader.js";

function writeGatewayFile(
  stateDir: string,
  payload: unknown,
  mode = 0o600,
): string {
  const dir = path.join(stateDir, "world-radio");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "gateway.json");
  writeFileSync(
    file,
    typeof payload === "string" ? payload : JSON.stringify(payload),
    { mode },
  );
  if (process.platform !== "win32") {
    chmodSync(file, mode);
  }
  return file;
}

describe("World Radio gateway descriptor reader", () => {
  it("reads a valid 0600 loopback gateway.json descriptor when PID is alive", () => {
    const stateDir = tempDirectory();
    writeGatewayFile(stateDir, {
      base_url: "http://127.0.0.1:43210/",
      token: "a".repeat(64),
      pid: process.pid,
      updated_at: "2026-12-13T12:00:00Z",
    });

    const result = readWorldRadioGatewayDescriptor(stateDir);
    expect(result).toEqual({
      baseUrl: "http://127.0.0.1:43210",
      token: "a".repeat(64),
      pid: process.pid,
      updatedAt: "2026-12-13T12:00:00Z",
    });
  });

  it("returns null when absent, malformed, or containing forbidden prototype keys", () => {
    const emptyDir = tempDirectory();
    expect(readWorldRadioGatewayDescriptor(emptyDir)).toBeNull();

    const badJsonDir = tempDirectory();
    writeGatewayFile(badJsonDir, "{not json");
    expect(readWorldRadioGatewayDescriptor(badJsonDir)).toBeNull();

    const protoDir = tempDirectory();
    writeGatewayFile(
      protoDir,
      `{"base_url":"http://127.0.0.1:43210","token":"tok","pid":${process.pid},"updated_at":"2026-12-13T12:00:00Z","__proto__":{"polluted":true}}`,
    );
    expect(readWorldRadioGatewayDescriptor(protoDir)).toBeNull();
  });

  it("rejects symlinked gateway.json and symlinked world-radio directory", () => {
    const stateDir = tempDirectory();
    const realFile = path.join(tempDirectory(), "real-gateway.json");
    writeFileSync(
      realFile,
      JSON.stringify({
        base_url: "http://127.0.0.1:43210",
        token: "secret-token",
        pid: process.pid,
        updated_at: "2026-12-13T12:00:00Z",
      }),
      { mode: 0o600 },
    );

    const radioDir = path.join(stateDir, "world-radio");
    mkdirSync(radioDir, { recursive: true, mode: 0o700 });
    symlinkSync(realFile, path.join(radioDir, "gateway.json"));
    expect(readWorldRadioGatewayDescriptor(stateDir)).toBeNull();

    const stateDir2 = tempDirectory();
    const realDir = tempDirectory();
    writeFileSync(
      path.join(realDir, "gateway.json"),
      JSON.stringify({
        base_url: "http://127.0.0.1:43210",
        token: "secret-token",
        pid: process.pid,
        updated_at: "2026-12-13T12:00:00Z",
      }),
      { mode: 0o600 },
    );
    symlinkSync(realDir, path.join(stateDir2, "world-radio"));
    expect(readWorldRadioGatewayDescriptor(stateDir2)).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "rejects gateway.json with broad permissions (non-0600)",
    () => {
      const stateDir = tempDirectory();
      writeGatewayFile(
        stateDir,
        {
          base_url: "http://127.0.0.1:43210",
          token: "secret-token",
          pid: process.pid,
          updated_at: "2026-12-13T12:00:00Z",
        },
        0o644,
      );
      expect(readWorldRadioGatewayDescriptor(stateDir)).toBeNull();
    },
  );

  it("rejects non-loopback URLs and dead PIDs", () => {
    expect(isLoopbackHttpUrl("http://127.0.0.1:41234")).toBe(
      "http://127.0.0.1:41234",
    );
    expect(isLoopbackHttpUrl("http://localhost:41234/")).toBe(
      "http://localhost:41234",
    );
    expect(isLoopbackHttpUrl("http://[::1]:41234")).toBe("http://[::1]:41234");
    expect(isLoopbackHttpUrl("https://127.0.0.1:41234")).toBeNull();
    expect(isLoopbackHttpUrl("http://192.168.1.5:41234")).toBeNull();
    expect(isLoopbackHttpUrl("http://user:pass@127.0.0.1:41234")).toBeNull();
    expect(isLoopbackHttpUrl("http://127.0.0.1:41234/api")).toBeNull();

    const stateDir = tempDirectory();
    writeGatewayFile(stateDir, {
      base_url: "http://192.168.1.5:43210",
      token: "secret-token",
      pid: process.pid,
      updated_at: "2026-12-13T12:00:00Z",
    });
    expect(readWorldRadioGatewayDescriptor(stateDir)).toBeNull();

    const deadDir = tempDirectory();
    writeGatewayFile(deadDir, {
      base_url: "http://127.0.0.1:43210",
      token: "secret-token",
      pid: 999999,
      updated_at: "2026-12-13T12:00:00Z",
    });
    expect(
      readWorldRadioGatewayDescriptor(deadDir, { isPidAlive: () => false }),
    ).toBeNull();
  });

  it("caches valid descriptors, invalidates cleanly, and honors daemon online status", () => {
    const stateDir = tempDirectory();
    const gatewayPath = worldRadioGatewayPath(stateDir);
    writeGatewayFile(stateDir, {
      base_url: "http://127.0.0.1:43210",
      token: "tok-v1",
      pid: process.pid,
      updated_at: "2026-12-13T12:00:00Z",
    });

    let online = true;
    const isPidAlive = vi.fn(() => true);
    const reader = new WorldRadioGatewayReader({
      stateDir: () => stateDir,
      isDaemonOnline: () => online,
      isPidAlive,
    });

    const first = reader.read();
    expect(first?.token).toBe("tok-v1");
    const second = reader.read();
    expect(second).toBe(first);

    // Updating the descriptor rotates the cached value immediately.
    writeFileSync(
      gatewayPath,
      JSON.stringify({
        base_url: "http://127.0.0.1:43211",
        token: "tok-v2-longer",
        pid: process.pid,
        updated_at: "2026-12-13T12:01:00Z",
      }),
      { mode: 0o600 },
    );
    const rotated = reader.read();
    expect(rotated?.token).toBe("tok-v2-longer");
    expect(rotated?.baseUrl).toBe("http://127.0.0.1:43211");

    // Daemon going offline clears cache and returns null.
    online = false;
    expect(reader.read()).toBeNull();
    online = true;
    expect(reader.read({ refresh: true })?.token).toBe("tok-v2-longer");

    reader.invalidate();
    expect(reader.read()?.token).toBe("tok-v2-longer");
  });
});

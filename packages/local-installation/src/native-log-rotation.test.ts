import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, statSync } from "node:fs";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_NATIVE_LOG_MAX_ARCHIVE_TOTAL_BYTES,
  DEFAULT_NATIVE_LOG_MAX_BYTES,
  DEFAULT_NATIVE_LOG_MAX_ROTATIONS,
  openRotatingNativeLog,
  rotatedNativeLogPaths,
  validNativeLogRotation,
} from "./native-log-rotation.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-log-rot-"));
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

const isPrivateOwner = (info: { uid: number; mode: number }) =>
  process.platform === "win32" ||
  (info.uid === process.getuid?.() && !(info.mode & 0o077));

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("native-log-rotation", () => {
  it("validates job logRotation policies strictly", () => {
    expect(validNativeLogRotation(undefined)).toBe(true);
    expect(validNativeLogRotation({ maxBytes: 1024, maxRotations: 4 })).toBe(
      true,
    );
    expect(validNativeLogRotation({ maxBytes: 1, maxRotations: 0 })).toBe(true);
    expect(validNativeLogRotation(null)).toBe(false);
    expect(validNativeLogRotation({ maxBytes: 0, maxRotations: 4 })).toBe(
      false,
    );
    expect(validNativeLogRotation({ maxBytes: -10, maxRotations: 4 })).toBe(
      false,
    );
    expect(validNativeLogRotation({ maxBytes: 1024, maxRotations: -1 })).toBe(
      false,
    );
    expect(validNativeLogRotation({ maxBytes: 1024, maxRotations: 21 })).toBe(
      false,
    );
    expect(validNativeLogRotation({ maxBytes: 1.5, maxRotations: 2 })).toBe(
      false,
    );
  });

  it("uses bounded defaults (<= 250 MiB total per service)", () => {
    const maxTotal =
      DEFAULT_NATIVE_LOG_MAX_BYTES * (DEFAULT_NATIVE_LOG_MAX_ROTATIONS + 1);
    expect(DEFAULT_NATIVE_LOG_MAX_BYTES).toBeGreaterThanOrEqual(
      20 * 1024 * 1024,
    );
    expect(DEFAULT_NATIVE_LOG_MAX_BYTES).toBeLessThanOrEqual(50 * 1024 * 1024);
    expect(maxTotal).toBeLessThanOrEqual(250 * 1024 * 1024);
  });

  it("rotates a pre-existing oversized log immediately on startup", async () => {
    const dir = await makeTempDir();
    const logFile = path.join(dir, "teamhub.log");
    const preExisting = "old-gigantic-entry\n".repeat(20);
    await writeFile(logFile, preExisting, { mode: 0o600 });

    const writer = openRotatingNativeLog({
      file: logFile,
      serviceName: "teamhub",
      isPrivateOwner,
      maxBytes: 100,
      maxRotations: 3,
    });
    writer.append("fresh-after-startup\n");
    writer.close();

    const paths = rotatedNativeLogPaths(logFile);
    expect(await readFile(logFile, "utf8")).toBe("fresh-after-startup\n");
    expect(await readFile(paths.rotated(1), "utf8")).toBe(preExisting);
    if (process.platform !== "win32") {
      expect(statSync(logFile).mode & 0o777).toBe(0o600);
      expect(statSync(paths.rotated(1)).mode & 0o777).toBe(0o600);
    }
  });

  it("rotates on size threshold, enforces archive cap, and preserves line order", async () => {
    const dir = await makeTempDir();
    const logFile = path.join(dir, "node-services.log");
    const writer = openRotatingNativeLog({
      file: logFile,
      serviceName: "node-services",
      isPrivateOwner,
      maxBytes: 60,
      maxRotations: 3,
    });

    for (let i = 0; i < 12; i += 1) {
      writer.append(`line-${String(i).padStart(2, "0")}-${"x".repeat(20)}\n`);
    }
    writer.close();

    const paths = rotatedNativeLogPaths(logFile);
    expect(existsSync(logFile)).toBe(true);
    expect(existsSync(paths.rotated(1))).toBe(true);
    expect(existsSync(paths.rotated(2))).toBe(true);
    expect(existsSync(paths.rotated(3))).toBe(true);
    expect(existsSync(paths.rotated(4))).toBe(false);
    expect(existsSync(paths.staging)).toBe(false);

    for (const file of [
      logFile,
      paths.rotated(1),
      paths.rotated(2),
      paths.rotated(3),
    ]) {
      expect(statSync(file).size).toBeLessThanOrEqual(60);
      if (process.platform !== "win32") {
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
    }

    const combined = [
      await readFile(paths.rotated(3), "utf8"),
      await readFile(paths.rotated(2), "utf8"),
      await readFile(paths.rotated(1), "utf8"),
      await readFile(logFile, "utf8"),
    ].join("");
    expect(combined).toContain("line-11-");
    expect(combined).not.toContain("line-00-");
  });

  it("writes a single line larger than maxBytes without looping", async () => {
    const dir = await makeTempDir();
    const logFile = path.join(dir, "web.log");
    const writer = openRotatingNativeLog({
      file: logFile,
      serviceName: "web",
      isPrivateOwner,
      maxBytes: 32,
      maxRotations: 2,
    });

    const huge = `${"A".repeat(80)}\n`;
    writer.append(huge);
    writer.append("small-next\n");
    writer.close();

    const paths = rotatedNativeLogPaths(logFile);
    expect(await readFile(paths.rotated(1), "utf8")).toBe(huge);
    expect(await readFile(logFile, "utf8")).toBe("small-next\n");
  });

  it("supports maxRotations=0 by replacing the active file without archives", async () => {
    const dir = await makeTempDir();
    const logFile = path.join(dir, "livekit.log");
    const writer = openRotatingNativeLog({
      file: logFile,
      serviceName: "livekit",
      isPrivateOwner,
      maxBytes: 20,
      maxRotations: 0,
    });

    writer.append("first-line-123456\n");
    writer.append("second-line-123456\n");
    writer.close();

    expect(await readFile(logFile, "utf8")).toBe("second-line-123456\n");
    expect(await readdir(dir)).toEqual(["livekit.log"]);
  });

  it("refuses symlinks on active logs and preserves symlink targets on unsafe archive slots", async () => {
    if (process.platform === "win32") return;
    const dir = await makeTempDir();
    const victim = path.join(dir, "victim.txt");
    await writeFile(victim, "do-not-touch", { mode: 0o600 });

    const linkedActive = path.join(dir, "linked.log");
    await symlink(victim, linkedActive);
    expect(() =>
      openRotatingNativeLog({
        file: linkedActive,
        serviceName: "web",
        isPrivateOwner,
        maxBytes: 64,
        maxRotations: 2,
      }),
    ).toThrow();

    const logFile = path.join(dir, "postgres.log");
    const paths = rotatedNativeLogPaths(logFile);
    await symlink(victim, paths.rotated(1));
    const writer = openRotatingNativeLog({
      file: logFile,
      serviceName: "postgres",
      isPrivateOwner,
      maxBytes: 25,
      maxRotations: 2,
      retryCooldownMs: 60_000,
    });
    writer.append("first-line-exceeds-cap\n");
    writer.append("second-line-still-logged\n");
    writer.close();

    expect(await readFile(victim, "utf8")).toBe("do-not-touch");
    expect(await readFile(logFile, "utf8")).toContain(
      "second-line-still-logged",
    );
  });

  it("rotates real native-process-worker output continuously with redaction and startup rotation", async () => {
    const dir = await makeTempDir();
    const logFile = path.join(dir, "teamhub.log");
    const jobFile = path.join(dir, "teamhub.job");
    const lease = randomBytes(16).toString("hex");
    const secret = "super-secret-rotation-token-945";
    await writeFile(logFile, `pre-existing-giant-${"Z".repeat(400)}\n`, {
      mode: 0o600,
    });
    await writeFile(
      jobFile,
      JSON.stringify({
        name: "teamhub",
        executable: process.execPath,
        args: [
          "-e",
          `for (let i = 0; i < 30; i++) console.log("seq=" + String(i).padStart(2, "0") + " secret=${secret} pad=" + "x".repeat(40));`,
        ],
        cwd: dir,
        env: { ...process.env, LINGER_NATIVE_PROCESS_LEASE: lease },
        log: logFile,
        logRotation: { maxBytes: 300, maxRotations: 3 },
        redactions: [secret],
      }),
      { mode: 0o600 },
    );

    const workerPath = fileURLToPath(
      new URL("./native-process-worker.mjs", import.meta.url),
    );
    const worker = spawn(process.execPath, [workerPath, jobFile], {
      cwd: dir,
      env: { ...process.env, LINGER_NATIVE_PROCESS_LEASE: lease },
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    worker.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const exitPromise = new Promise<number | null>((resolve) => {
      worker.once("exit", (code) => resolve(code));
    });
    await new Promise<void>((resolve, reject) => {
      worker.once("message", (msg) => {
        if (msg === "ready") {
          worker.disconnect();
          resolve();
        } else {
          reject(
            new Error(`Unexpected worker message: ${JSON.stringify(msg)}`),
          );
        }
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`Worker exited early: ${code}`));
      });
    });
    await expect
      .poll(async () => readFile(logFile, "utf8").catch(() => ""))
      .toContain("exited code=0");
    await writeFile(path.join(dir, "teamhub.stop"), "", { mode: 0o600 });
    expect(await exitPromise, stderr).toBe(0);

    const paths = rotatedNativeLogPaths(logFile);
    expect(existsSync(logFile)).toBe(true);
    expect(existsSync(paths.rotated(1))).toBe(true);
    expect(existsSync(paths.rotated(2))).toBe(true);
    expect(existsSync(paths.rotated(3))).toBe(true);
    expect(existsSync(paths.rotated(4))).toBe(false);

    const files = [
      paths.rotated(3),
      paths.rotated(2),
      paths.rotated(1),
      logFile,
    ];
    let totalBytes = 0;
    let combined = "";
    for (const file of files) {
      const size = statSync(file).size;
      expect(size).toBeLessThanOrEqual(300);
      totalBytes += size;
      combined += await readFile(file, "utf8");
      if (process.platform !== "win32") {
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
    }
    expect(totalBytes).toBeLessThanOrEqual(300 * 4);
    expect(combined).not.toContain(secret);
    expect(combined).toContain("[REDACTED]");
    expect(combined).toContain("seq=29");
    expect(combined).not.toContain("pre-existing-giant-");
  });

  it("trims oversized historical .N.log archives oldest-first to stay within the 250 MiB ceiling", async () => {
    expect(DEFAULT_NATIVE_LOG_MAX_ARCHIVE_TOTAL_BYTES).toBe(250 * 1024 * 1024);

    const dir = await makeTempDir();
    const logFile = path.join(dir, "teamhub.log");
    const paths = rotatedNativeLogPaths(logFile);

    await writeFile(logFile, "active-small\n", { mode: 0o600 });
    await writeFile(paths.rotated(1), "1".repeat(120), { mode: 0o600 });
    await writeFile(paths.rotated(2), "2".repeat(120), { mode: 0o600 });
    await writeFile(paths.rotated(3), "3".repeat(120), { mode: 0o600 });
    await writeFile(paths.rotated(5), "5".repeat(120), { mode: 0o600 });

    const writer = openRotatingNativeLog({
      file: logFile,
      serviceName: "teamhub",
      isPrivateOwner,
      maxBytes: 1000,
      maxRotations: 4,
      maxArchiveTotalBytes: 250,
    });
    writer.close();

    // Oldest archives (.5.log, .3.log) trimmed so total archives = 240 <= 250.
    expect(existsSync(paths.rotated(5))).toBe(false);
    expect(existsSync(paths.rotated(3))).toBe(false);
    expect(existsSync(paths.rotated(2))).toBe(true);
    expect(existsSync(paths.rotated(1))).toBe(true);
    expect(await readFile(logFile, "utf8")).toBe("active-small\n");
  });

  it("trims a single gigantic legacy .1.log rotated on startup when it exceeds maxArchiveTotalBytes", async () => {
    const dir = await makeTempDir();
    const logFile = path.join(dir, "node-services.log");
    const paths = rotatedNativeLogPaths(logFile);

    await writeFile(logFile, "X".repeat(600), { mode: 0o600 });

    const writer = openRotatingNativeLog({
      file: logFile,
      serviceName: "node-services",
      isPrivateOwner,
      maxBytes: 200,
      maxRotations: 4,
      maxArchiveTotalBytes: 300,
    });
    writer.append("fresh-line\n");
    writer.close();

    expect(existsSync(paths.rotated(1))).toBe(false);
    expect(await readFile(logFile, "utf8")).toBe("fresh-line\n");
  });

  it("never unlinks symlinks during archive trimming", async () => {
    if (process.platform === "win32") return;
    const dir = await makeTempDir();
    const victim = path.join(dir, "victim.txt");
    await writeFile(victim, "V".repeat(500), { mode: 0o600 });

    const logFile = path.join(dir, "teamhub.log");
    const paths = rotatedNativeLogPaths(logFile);
    await writeFile(logFile, "active\n", { mode: 0o600 });
    await writeFile(paths.rotated(1), "1".repeat(200), { mode: 0o600 });
    await symlink(victim, paths.rotated(2));

    const writer = openRotatingNativeLog({
      file: logFile,
      serviceName: "teamhub",
      isPrivateOwner,
      maxBytes: 1000,
      maxRotations: 4,
      maxArchiveTotalBytes: 100,
    });
    writer.close();

    // Regular archive .1.log trimmed; symlink .2.log and its target untouched.
    expect(existsSync(paths.rotated(1))).toBe(false);
    expect(await readFile(victim, "utf8")).toBe("V".repeat(500));
  });
});

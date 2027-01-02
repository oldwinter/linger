import { execFileSync } from "node:child_process";
import fs, {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  airgapStatePathForHome,
  readAirgapStateFileSync,
  writeAirgapStateFileAtomicSync,
} from "./airgap-state.js";

const tempDirs: string[] = [];

function makeRealTempDir(prefix = "linger-airgap-state-conf-"): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function countOpenFds(): number {
  const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  return fs.readdirSync(fdDir).length;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe.skipIf(process.platform === "win32")(
  "airgap-state confined POSIX read/write hardening",
  () => {
    it("fails closed without event-loop freeze on real mkfifo, symlink, hardlink, symlinked LINGER_HOME, and oversized files", () => {
      const baseDir = makeRealTempDir();
      const homeDir = path.join(baseDir, "home");
      const outsideDir = path.join(baseDir, "outside");
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const forgedFalse = path.join(outsideDir, "airgap-state.json");
      writeFileSync(
        forgedFalse,
        JSON.stringify({ version: 1, enabled: false, source: "attacker" }),
        { mode: 0o600 },
      );

      // 1. Real mkfifo never blocks the event loop and fails closed to enabled=true.
      const fifoPath = path.join(homeDir, "airgap-state.json");
      execFileSync("mkfifo", [fifoPath], { windowsHide: true });
      const fdsBefore = countOpenFds();
      const startFifo = performance.now();
      const fifoState = readAirgapStateFileSync(fifoPath);
      expect(performance.now() - startFifo).toBeLessThan(50);
      expect(fifoState?.enabled).toBe(true);
      expect(countOpenFds() - fdsBefore).toBe(0);
      rmSync(fifoPath);

      // 2. Symlink state file pointing to forged enabled=false fails closed to enabled=true.
      symlinkSync(forgedFalse, fifoPath);
      const symState = readAirgapStateFileSync(fifoPath);
      expect(symState?.enabled).toBe(true);
      rmSync(fifoPath);

      // 3. Hardlink state file (nlink > 1) pointing to forged enabled=false fails closed.
      linkSync(forgedFalse, fifoPath);
      const hardState = readAirgapStateFileSync(fifoPath);
      expect(hardState?.enabled).toBe(true);
      rmSync(fifoPath);

      // 4. Symlinked LINGER_HOME pointing to outside dir with forged enabled=false fails closed.
      const symlinkHome = path.join(baseDir, "symlink-home");
      symlinkSync(outsideDir, symlinkHome);
      const symHomeState = readAirgapStateFileSync(
        airgapStatePathForHome(symlinkHome),
      );
      expect(symHomeState?.enabled).toBe(true);

      // 5. Oversized regular file (> 64 KiB) fails closed.
      writeFileSync(fifoPath, "x".repeat(70 * 1024), { mode: 0o600 });
      const oversizedState = readAirgapStateFileSync(fifoPath);
      expect(oversizedState?.enabled).toBe(true);
    });

    it("refuses to overwrite external files through symlinked LINGER_HOME or symlink/hardlink/FIFO state targets", () => {
      const baseDir = makeRealTempDir();
      const outsideDir = path.join(baseDir, "outside");
      const homeDir = path.join(baseDir, "home");
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });

      const victimFile = path.join(outsideDir, "airgap-state.json");
      writeFileSync(victimFile, "VICTIM_SENTINEL_UNTOUCHED\n", { mode: 0o644 });

      // 1. Symlinked LINGER_HOME must throw and leave external file untouched.
      const symlinkHome = path.join(baseDir, "symlink-home");
      symlinkSync(outsideDir, symlinkHome);
      expect(() =>
        writeAirgapStateFileAtomicSync(airgapStatePathForHome(symlinkHome)!, {
          version: 1,
          enabled: false,
          source: "attacker",
        }),
      ).toThrow();
      expect(readFileSync(victimFile, "utf8")).toBe(
        "VICTIM_SENTINEL_UNTOUCHED\n",
      );

      // 2. Symlink state target inside real home must throw and leave victim untouched.
      const stateTarget = airgapStatePathForHome(homeDir)!;
      symlinkSync(victimFile, stateTarget);
      expect(() =>
        writeAirgapStateFileAtomicSync(stateTarget, {
          version: 1,
          enabled: false,
          source: "attacker",
        }),
      ).toThrow();
      expect(readFileSync(victimFile, "utf8")).toBe(
        "VICTIM_SENTINEL_UNTOUCHED\n",
      );
      rmSync(stateTarget);

      // 3. Hardlink state target inside real home must throw and leave victim untouched.
      linkSync(victimFile, stateTarget);
      expect(() =>
        writeAirgapStateFileAtomicSync(stateTarget, {
          version: 1,
          enabled: false,
          source: "attacker",
        }),
      ).toThrow();
      expect(readFileSync(victimFile, "utf8")).toBe(
        "VICTIM_SENTINEL_UNTOUCHED\n",
      );
      rmSync(stateTarget);

      // 4. Real mkfifo target must throw promptly without hanging.
      execFileSync("mkfifo", [stateTarget], { windowsHide: true });
      const start = performance.now();
      expect(() =>
        writeAirgapStateFileAtomicSync(stateTarget, {
          version: 1,
          enabled: true,
          source: "test",
        }),
      ).toThrow();
      expect(performance.now() - start).toBeLessThan(50);
      rmSync(stateTarget);

      // 5. Benign write inside real home succeeds with 0600 permissions and reads back identically.
      writeAirgapStateFileAtomicSync(stateTarget, {
        version: 1,
        enabled: false,
        updatedAt: "2026-12-31T00:00:00Z",
        source: "control",
      });
      expect(statSync(stateTarget).mode & 0o777).toBe(0o600);
      expect(readAirgapStateFileSync(stateTarget)).toEqual({
        version: 1,
        enabled: false,
        updatedAt: "2026-12-31T00:00:00Z",
        source: "control",
      });
    });
  },
);

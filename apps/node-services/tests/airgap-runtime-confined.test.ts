import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  getNodeAirgapSnapshot,
  initNodeAirgapFromEnvOrFile,
  isNodeAirgapBlockingOutbound,
  isNodeAirgapEnabled,
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
} from "../src/airgap-runtime.js";

const tempDirs: string[] = [];

function makeRealTempDir(prefix = "linger-airgap-rt-conf-"): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetNodeAirgapForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe.skipIf(process.platform === "win32")(
  "airgap-runtime FIFO non-blocking and symlink fail-closed hardening",
  () => {
    it("never freezes on a real mkfifo at startup or during runtime refresh and fails closed", () => {
      const baseDir = makeRealTempDir();
      const homeDir = path.join(baseDir, "home");
      mkdirSync(homeDir, { recursive: true });
      const stateFile = path.join(homeDir, "airgap-state.json");
      execFileSync("mkfifo", [stateFile], { windowsHide: true });

      const startInit = performance.now();
      const snap = initNodeAirgapFromEnvOrFile({ LINGER_HOME: homeDir });
      expect(performance.now() - startInit).toBeLessThan(100);
      expect(snap.enabled).toBe(true);
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(isNodeAirgapBlockingOutbound()).toBe(true);
    });

    it("never flips Air-Gap from true to false when state file is replaced by symlink, hardlink, FIFO, or symlinked LINGER_HOME", () => {
      const baseDir = makeRealTempDir();
      const homeDir = path.join(baseDir, "home");
      const outsideDir = path.join(baseDir, "outside");
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const stateFile = path.join(homeDir, "airgap-state.json");
      const forgedFalse = path.join(outsideDir, "airgap-state.json");
      writeFileSync(
        forgedFalse,
        JSON.stringify({ version: 1, enabled: false, source: "forged" }),
        { mode: 0o600 },
      );
      writeFileSync(
        stateFile,
        JSON.stringify({ version: 1, enabled: true, source: "desktop" }),
        { mode: 0o600 },
      );

      const initial = initNodeAirgapFromEnvOrFile({ LINGER_HOME: homeDir });
      expect(initial.enabled).toBe(true);

      // Replace with symlink pointing to forged enabled=false.
      unlinkSync(stateFile);
      symlinkSync(forgedFalse, stateFile);
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(isNodeAirgapBlockingOutbound()).toBe(true);
      expect(getNodeAirgapSnapshot().enabled).toBe(true);

      // Replace with hardlink pointing to forged enabled=false.
      unlinkSync(stateFile);
      linkSync(forgedFalse, stateFile);
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(isNodeAirgapBlockingOutbound()).toBe(true);

      // Replace with FIFO.
      unlinkSync(stateFile);
      execFileSync("mkfifo", [stateFile], { windowsHide: true });
      const fifoStart = performance.now();
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(performance.now() - fifoStart).toBeLessThan(100);
      unlinkSync(stateFile);

      // Swap LINGER_HOME directory itself to a symlink pointing to forged enabled=false.
      const savedHome = path.join(baseDir, "home.saved");
      renameSync(homeDir, savedHome);
      symlinkSync(outsideDir, homeDir);
      try {
        expect(isNodeAirgapEnabled()).toBe(true);
        expect(isNodeAirgapBlockingOutbound()).toBe(true);
      } finally {
        unlinkSync(homeDir);
        renameSync(savedHome, homeDir);
      }
    });

    it("fails closed from false to true on runtime tampering and refuses symlink LINGER_HOME persist writes", () => {
      const baseDir = makeRealTempDir();
      const homeDir = path.join(baseDir, "home");
      const outsideDir = path.join(baseDir, "outside");
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const stateFile = path.join(homeDir, "airgap-state.json");
      writeFileSync(
        stateFile,
        JSON.stringify({ version: 1, enabled: false, source: "desktop" }),
        { mode: 0o600 },
      );

      expect(
        initNodeAirgapFromEnvOrFile({ LINGER_HOME: homeDir }).enabled,
      ).toBe(false);

      // Runtime replacement with FIFO flips false -> true fail-closed without blocking.
      unlinkSync(stateFile);
      execFileSync("mkfifo", [stateFile], { windowsHide: true });
      const start = performance.now();
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(isNodeAirgapBlockingOutbound()).toBe(true);
      expect(performance.now() - start).toBeLessThan(100);
      unlinkSync(stateFile);

      // Benign regular update back to false works cleanly.
      setNodeAirgapEnabled(false, "control", true);
      expect(isNodeAirgapEnabled()).toBe(false);

      // Symlinked LINGER_HOME blocks persist writes leaving external victim untouched.
      resetNodeAirgapForTest();
      const victimFile = path.join(outsideDir, "airgap-state.json");
      writeFileSync(victimFile, "EXTERNAL_VICTIM_UNTOUCHED\n", { mode: 0o644 });
      const symlinkHome = path.join(baseDir, "symlink-home");
      symlinkSync(outsideDir, symlinkHome);
      initNodeAirgapFromEnvOrFile({ LINGER_HOME: symlinkHome });
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(() => setNodeAirgapEnabled(false, "test", true)).toThrow();
      expect(readFileSync(victimFile, "utf8")).toBe(
        "EXTERNAL_VICTIM_UNTOUCHED\n",
      );
      expect(isNodeAirgapEnabled()).toBe(true);
    });
  },
);

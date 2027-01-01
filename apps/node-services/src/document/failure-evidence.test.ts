import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { isNodeError } from "@linger/service-kit";
import { afterEach, describe, expect, it } from "vitest";

import { DocumentFailureEvidenceStore } from "./failure-evidence.js";

interface OwnedFdEntry {
  readonly fd: string;
  readonly target: string;
}

const DELETED_FD_SUFFIX = " (deleted)";
const MACOS_LSOF_BIN = "/usr/sbin/lsof";
const LSOF_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

const tempDirs: string[] = [];

function makeTempDir(prefix = "linger-failure-evidence-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function canonicalizeFdRoots(...roots: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const add = (candidate: string): void => {
    if (candidate.length === 0) return;
    seen.add(path.resolve(candidate));
  };
  for (const root of roots) {
    add(root);
    try {
      add(realpathSync(root));
    } catch {
      // Ignore non-existent roots in synthetic path-matching tests.
    }
  }
  return [...seen];
}

function isTargetWithinRoots(
  target: string,
  roots: readonly string[],
): boolean {
  if (target.length === 0) return false;
  const trimmed = target.endsWith(DELETED_FD_SUFFIX)
    ? target.slice(0, -DELETED_FD_SUFFIX.length)
    : target;
  if (!path.isAbsolute(trimmed)) return false;
  const clean = path.resolve(trimmed);
  for (const root of roots) {
    if (clean === root) return true;
    if (root === path.sep) {
      if (clean.startsWith(path.sep)) return true;
      continue;
    }
    if (clean.startsWith(`${root}${path.sep}`)) return true;
  }
  return false;
}

function scanOwnedFdsInProcDir(
  fdDir: string,
  roots: readonly string[],
): OwnedFdEntry[] {
  const entries = readdirSync(fdDir)
    .filter((fd) => /^\d+$/.test(fd))
    .sort((left, right) => Number(left) - Number(right));
  const owned: OwnedFdEntry[] = [];
  for (const fd of entries) {
    let target: string;
    try {
      target = readlinkSync(path.join(fdDir, fd));
    } catch (error) {
      // Ignore descriptors closed concurrently, including readdirSync's own FD
      // and unrelated FDs closed by sibling tests sharing the worker process.
      if (isNodeError(error, "ENOENT")) continue;
      throw error;
    }
    if (isTargetWithinRoots(target, roots)) {
      owned.push({ fd, target });
    }
  }
  return owned;
}

function parseLsofFdOutput(
  output: string,
  roots: readonly string[],
): OwnedFdEntry[] {
  const owned: OwnedFdEntry[] = [];
  for (const record of output.split("\n")) {
    if (record.length === 0) continue;
    let fd: string | undefined;
    let target: string | undefined;
    for (const field of record.split("\0")) {
      if (field.length === 0) continue;
      const tag = field[0];
      const value = field.slice(1);
      if (tag === "f") {
        fd = value;
      } else if (tag === "n") {
        target = value;
      }
    }
    if (
      fd !== undefined &&
      /^\d+$/.test(fd) &&
      target !== undefined &&
      isTargetWithinRoots(target, roots)
    ) {
      owned.push({ fd, target });
    }
  }
  return owned;
}

function listOwnedOpenFdsMacOs(roots: readonly string[]): OwnedFdEntry[] {
  const lsofBin = existsSync(MACOS_LSOF_BIN) ? MACOS_LSOF_BIN : "lsof";
  const output = execFileSync(
    lsofBin,
    [
      "-n",
      "-P",
      "-l",
      "-a",
      "-p",
      String(process.pid),
      "-d",
      "0-2147483647",
      "-F",
      "fn0",
    ],
    {
      encoding: "utf8",
      maxBuffer: LSOF_MAX_BUFFER_BYTES,
      windowsHide: true,
    },
  );
  return parseLsofFdOutput(output, roots);
}

function listOwnedOpenFds(roots: readonly string[]): OwnedFdEntry[] {
  if (process.platform === "linux") {
    return scanOwnedFdsInProcDir("/proc/self/fd", roots);
  }
  if (process.platform === "darwin") {
    return listOwnedOpenFdsMacOs(roots);
  }
  if (existsSync("/proc/self/fd")) {
    return scanOwnedFdsInProcDir("/proc/self/fd", roots);
  }
  return listOwnedOpenFdsMacOs(roots);
}

function findLeakedOwnedFds(
  before: readonly OwnedFdEntry[],
  after: readonly OwnedFdEntry[],
): OwnedFdEntry[] {
  const exactBefore = new Map<string, number>();
  const targetBefore = new Map<string, number>();
  for (const entry of before) {
    const exactKey = `${entry.fd}\0${entry.target}`;
    exactBefore.set(exactKey, (exactBefore.get(exactKey) ?? 0) + 1);
    targetBefore.set(entry.target, (targetBefore.get(entry.target) ?? 0) + 1);
  }
  const unmatchedAfter: OwnedFdEntry[] = [];
  for (const entry of after) {
    const exactKey = `${entry.fd}\0${entry.target}`;
    const exactCount = exactBefore.get(exactKey) ?? 0;
    if (exactCount > 0) {
      exactBefore.set(exactKey, exactCount - 1);
      targetBefore.set(entry.target, (targetBefore.get(entry.target) ?? 1) - 1);
      continue;
    }
    unmatchedAfter.push(entry);
  }
  const leaked: OwnedFdEntry[] = [];
  for (const entry of unmatchedAfter) {
    const count = targetBefore.get(entry.target) ?? 0;
    if (count > 0) {
      targetBefore.set(entry.target, count - 1);
      continue;
    }
    leaked.push(entry);
  }
  return leaked;
}

function assertNoOwnedFdLeaks(
  before: readonly OwnedFdEntry[],
  after: readonly OwnedFdEntry[],
): void {
  const leaked = findLeakedOwnedFds(before, after);
  if (leaked.length > 0) {
    const details = leaked
      .map((entry) => `fd=${entry.fd}->${JSON.stringify(entry.target)}`)
      .join(", ");
    throw new Error(
      `FD leak detected in test-owned tempDir (${String(leaked.length)} leaked): ${details}`,
    );
  }
}

function sampleEvidence(overrides?: {
  readonly document_id?: string;
  readonly failure_at?: string;
}) {
  return {
    document_id: overrides?.document_id ?? "doc_p1_2",
    failure_code: "append_rejected" as const,
    failure_at: overrides?.failure_at ?? "2026-12-31T05:00:00.000Z",
    released_at: "2026-12-31T05:00:01.000Z",
    head: {
      document_id: overrides?.document_id ?? "doc_p1_2",
      schema_version: 1,
      persisted_seq: 0,
      state_vector: "",
      state_hash: "0".repeat(64),
      state_hash_version: 1,
    },
    pending: [
      {
        kind: "mutation" as const,
        actor_id: "actor_1",
        update_base64: Buffer.from("pending-doc-bytes").toString("base64"),
        update_bytes: 17,
      },
    ],
    pending_bytes: 17,
  };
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
  "DocumentFailureEvidenceStore POSIX confined atomic writes (#3506 P1-2)",
  () => {
    it("refuses to O_TRUNC or overwrite an external hardlinked victim.conf", () => {
      const baseDir = makeTempDir();
      const outsideDir = path.join(baseDir, "outside");
      const evidenceDir = path.join(baseDir, "evidence");
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });

      const victimPath = path.join(outsideDir, "victim.conf");
      const victimContent = "CRITICAL_VICTIM_CONFIG_DO_NOT_TRUNCATE\n";
      writeFileSync(victimPath, victimContent, { mode: 0o600 });
      const victimBeforeStat = lstatSync(victimPath, { bigint: true });

      const evidence = sampleEvidence();
      const targetPath = path.join(
        evidenceDir,
        `${evidence.document_id}-${evidence.failure_at.replaceAll(":", "-")}.json`,
      );
      linkSync(victimPath, targetPath);

      const store = new DocumentFailureEvidenceStore({
        directory: evidenceDir,
        runtimeInstanceId: "doc_runtime_p1_2",
      });
      store.record(evidence);

      // External victim MUST remain byte-for-byte intact (NOT truncated, NOT overwritten).
      expect(readFileSync(victimPath, "utf8")).toBe(victimContent);
      const victimAfterStat = lstatSync(victimPath, { bigint: true });
      expect(victimAfterStat.ino).toBe(victimBeforeStat.ino);
      expect(victimAfterStat.nlink).toBe(2n);
      // No stray temp files left behind.
      expect(readdirSync(evidenceDir)).toEqual([path.basename(targetPath)]);
    });

    it("fails closed fast (<50ms) against a real mkfifo target without freezing the Node event loop heartbeat", async () => {
      const baseDir = makeTempDir();
      const evidenceDir = path.join(baseDir, "evidence");
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });

      const evidence = sampleEvidence({ document_id: "doc_fifo_trap" });
      const fifoTarget = path.join(
        evidenceDir,
        `${evidence.document_id}-${evidence.failure_at.replaceAll(":", "-")}.json`,
      );
      execFileSync("mkfifo", [fifoTarget], { windowsHide: true });

      const ownedRoots = canonicalizeFdRoots(baseDir);
      const ownedFdsBefore = listOwnedOpenFds(ownedRoots);

      // Safety unblocker fires only if an unpatched sync openSync hangs the main thread.
      const unblocker = new Worker(
        `
        const fs = require("node:fs");
        const { workerData } = require("node:worker_threads");
        setTimeout(() => {
          try {
            const fd = fs.openSync(workerData.fifoPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
            fs.closeSync(fd);
          } catch {}
        }, 300);
      `,
        { eval: true, workerData: { fifoPath: fifoTarget } },
      );
      let unblockerTerminated = false;
      const terminateUnblocker = async (): Promise<void> => {
        if (unblockerTerminated) return;
        unblockerTerminated = true;
        await unblocker.terminate();
      };

      let heartbeats = 0;
      const timer = setInterval(() => {
        heartbeats += 1;
      }, 5);
      try {
        const store = new DocumentFailureEvidenceStore({
          directory: evidenceDir,
          runtimeInstanceId: "doc_runtime_fifo",
        });
        const start = performance.now();
        store.record(evidence);
        const elapsedMs = performance.now() - start;

        expect(elapsedMs).toBeLessThan(50);
        expect(lstatSync(fifoTarget).isFIFO()).toBe(true);

        // Terminate the safety unblocker before scanning FDs so its 300ms
        // fallback cannot transiently open fifoTarget during slow-CI scans.
        await terminateUnblocker();

        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(heartbeats).toBeGreaterThanOrEqual(2);
        clearInterval(timer);

        assertNoOwnedFdLeaks(ownedFdsBefore, listOwnedOpenFds(ownedRoots));
      } finally {
        clearInterval(timer);
        await terminateUnblocker();
      }
    });

    it("rejects symlinks, symlinked directories, and traversal IDs while allowing normal 0o600 atomic records", () => {
      const baseDir = makeTempDir();
      const outsideDir = path.join(baseDir, "outside");
      const evidenceDir = path.join(baseDir, "evidence");
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });

      const victimPath = path.join(outsideDir, "symlink-victim.conf");
      writeFileSync(victimPath, "SYMLINK_VICTIM_INTACT\n", { mode: 0o600 });

      const symEvidence = sampleEvidence({ document_id: "doc_symlink" });
      const symTarget = path.join(
        evidenceDir,
        `${symEvidence.document_id}-${symEvidence.failure_at.replaceAll(":", "-")}.json`,
      );
      symlinkSync(victimPath, symTarget);

      const ownedRoots = canonicalizeFdRoots(baseDir);
      const ownedFdsBefore = listOwnedOpenFds(ownedRoots);

      const store = new DocumentFailureEvidenceStore({
        directory: evidenceDir,
        runtimeInstanceId: "doc_runtime_benign",
      });

      // Symlink target rejected; victim untouched.
      store.record(symEvidence);
      expect(readFileSync(victimPath, "utf8")).toBe("SYMLINK_VICTIM_INTACT\n");

      // Path traversal in document_id rejected; nothing created outside evidenceDir.
      store.record(sampleEvidence({ document_id: "../outside/escaped" }));
      expect(readdirSync(outsideDir)).toEqual(["symlink-victim.conf"]);

      // Symlinked evidence directory rejected at construction and record.
      const linkedDir = path.join(baseDir, "linked-evidence");
      symlinkSync(outsideDir, linkedDir);
      const linkedStore = new DocumentFailureEvidenceStore({
        directory: linkedDir,
        runtimeInstanceId: "doc_runtime_linked",
      });
      linkedStore.record(sampleEvidence({ document_id: "doc_via_link" }));
      expect(readdirSync(outsideDir)).toEqual(["symlink-victim.conf"]);

      // Benign normal record succeeds with 0o600, atomic overwrite works, and 0 FDs leak.
      const benign = sampleEvidence({ document_id: "doc_clean_ok" });
      const benignPath = path.join(
        evidenceDir,
        `${benign.document_id}-${benign.failure_at.replaceAll(":", "-")}.json`,
      );
      store.record(benign);
      for (let i = 0; i < 20; i += 1) {
        store.record(benign);
      }
      assertNoOwnedFdLeaks(ownedFdsBefore, listOwnedOpenFds(ownedRoots));
      expect(lstatSync(benignPath).mode & 0o777).toBe(0o600);
      const parsed = JSON.parse(readFileSync(benignPath, "utf8")) as {
        document_id: string;
        runtime_instance_id: string;
      };
      expect(parsed.document_id).toBe("doc_clean_ok");
      expect(parsed.runtime_instance_id).toBe("doc_runtime_benign");
    });

    it("scopes FD leak checks to test-owned tempDir without false positives or missed leaks", () => {
      const ownedDir = makeTempDir("linger-failure-evidence-scope-");
      const siblingDir = makeTempDir("linger-failure-evidence-other-");
      const lookalikeDir = mkdtempSync(`${ownedDir}-sibling-`);
      tempDirs.push(lookalikeDir);

      const roots = canonicalizeFdRoots(ownedDir);
      const realOwnedDir = realpathSync(ownedDir);
      const realSiblingDir = realpathSync(siblingDir);

      // Path matching enforces exact root and separator boundaries, handles
      // Linux " (deleted)" suffixes, and rejects prefix lookalikes and sockets.
      expect(isTargetWithinRoots(ownedDir, roots)).toBe(true);
      expect(isTargetWithinRoots(realOwnedDir, roots)).toBe(true);
      expect(
        isTargetWithinRoots(
          path.join(realOwnedDir, "evidence", "doc.json"),
          roots,
        ),
      ).toBe(true);
      expect(
        isTargetWithinRoots(
          `${path.join(realOwnedDir, "evidence", ".doc.tmp")} (deleted)`,
          roots,
        ),
      ).toBe(true);
      expect(
        isTargetWithinRoots(path.join(lookalikeDir, "escape.json"), roots),
      ).toBe(false);
      expect(
        isTargetWithinRoots(path.join(realSiblingDir, "other.json"), roots),
      ).toBe(false);
      expect(isTargetWithinRoots("socket:[12345]", roots)).toBe(false);
      expect(isTargetWithinRoots("->0x750c869502a23ebe", roots)).toBe(false);

      // Synthetic /proc/self/fd directory scanning isolates owned targets and
      // detects duplicate FD leaks even while unrelated FDs open or close.
      const syntheticFdDir = makeTempDir("linger-failure-evidence-procfd-");
      const syntheticOwnedFile = path.join(realOwnedDir, "proc-owned.json");
      const syntheticUnlinkedFile = `${path.join(realOwnedDir, ".proc.tmp")} (deleted)`;
      const syntheticSiblingFile = path.join(realSiblingDir, "proc-other.json");
      symlinkSync(syntheticOwnedFile, path.join(syntheticFdDir, "8"));
      symlinkSync(syntheticSiblingFile, path.join(syntheticFdDir, "9"));
      symlinkSync("socket:[99999]", path.join(syntheticFdDir, "10"));
      const procBefore = scanOwnedFdsInProcDir(syntheticFdDir, roots);
      expect(procBefore).toEqual([{ fd: "8", target: syntheticOwnedFile }]);

      // Unrelated FD closes produce zero leaks.
      unlinkSync(path.join(syntheticFdDir, "9"));
      expect(
        findLeakedOwnedFds(
          procBefore,
          scanOwnedFdsInProcDir(syntheticFdDir, roots),
        ),
      ).toEqual([]);

      // Unlinked target and duplicate FD on an already-open path are both caught.
      symlinkSync(syntheticUnlinkedFile, path.join(syntheticFdDir, "11"));
      symlinkSync(syntheticOwnedFile, path.join(syntheticFdDir, "12"));
      const procLeaked = findLeakedOwnedFds(
        procBefore,
        scanOwnedFdsInProcDir(syntheticFdDir, roots),
      );
      expect(procLeaked).toEqual(
        expect.arrayContaining([
          { fd: "11", target: syntheticUnlinkedFile },
          { fd: "12", target: syntheticOwnedFile },
        ]),
      );
      expect(procLeaked).toHaveLength(2);

      // macOS lsof -F fn0 parser handles numeric FDs, ignores non-numeric rows
      // (cwd/txt) and unrelated paths, and matches owned files and FIFOs.
      const lsofSample = [
        `p${String(process.pid)}\0`,
        `fcwd\0n${realOwnedDir}\0`,
        "f3\0n->0x750c869502a23ebe\0",
        `f11\0n${path.join(realSiblingDir, "other.txt")}\0`,
        `f12\0n${path.join(realOwnedDir, "evidence", "doc.json")}\0`,
        `f13\0n${path.join(realOwnedDir, "evidence", "trap.fifo")}\0`,
        "",
      ].join("\n");
      expect(parseLsofFdOutput(lsofSample, roots)).toEqual([
        { fd: "12", target: path.join(realOwnedDir, "evidence", "doc.json") },
        { fd: "13", target: path.join(realOwnedDir, "evidence", "trap.fifo") },
      ]);

      // Live OS-level controls: concurrent unrelated FDs outside tempDir must
      // not false-positive, while real leaked file, unlinked file, directory,
      // and FIFO FDs inside tempDir must fail deterministically.
      const baseline = listOwnedOpenFds(roots);
      expect(baseline).toEqual([]);

      const openFds: number[] = [];
      const openTracked = (
        targetPath: string,
        flags: string | number,
      ): number => {
        const fd = openSync(targetPath, flags);
        openFds.push(fd);
        return fd;
      };
      const closeTracked = (fd: number): void => {
        const idx = openFds.indexOf(fd);
        if (idx >= 0) openFds.splice(idx, 1);
        closeSync(fd);
      };

      try {
        // Positive concurrency control: open FDs in unrelated sibling and
        // prefix-lookalike directories produce 0 false positives.
        openTracked(path.join(siblingDir, "unrelated.txt"), "w");
        openTracked(path.join(lookalikeDir, "lookalike.txt"), "w");
        expect(findLeakedOwnedFds(baseline, listOwnedOpenFds(roots))).toEqual(
          [],
        );

        // Negative control 1: leaked regular file inside tempDir.
        const leakFile = path.join(ownedDir, "leak.txt");
        const leakFileFd = openTracked(leakFile, "w");
        expect(() =>
          assertNoOwnedFdLeaks(baseline, listOwnedOpenFds(roots)),
        ).toThrow(
          /FD leak detected in test-owned tempDir \(1 leaked\): fd=\d+->.*leak\.txt/,
        );
        closeTracked(leakFileFd);

        // Negative control 2: leaked unlinked temp file inside tempDir.
        const unlinkedFile = path.join(ownedDir, ".leak.tmp");
        const unlinkedFd = openTracked(unlinkedFile, "w");
        unlinkSync(unlinkedFile);
        expect(() =>
          assertNoOwnedFdLeaks(baseline, listOwnedOpenFds(roots)),
        ).toThrow(
          /FD leak detected in test-owned tempDir \(1 leaked\): fd=\d+->.*\.leak\.tmp/,
        );
        closeTracked(unlinkedFd);

        // Negative control 3: leaked directory FD inside tempDir.
        const subDir = path.join(ownedDir, "sub");
        mkdirSync(subDir, { mode: 0o700 });
        const dirFd = openTracked(subDir, fsConstants.O_RDONLY);
        expect(() =>
          assertNoOwnedFdLeaks(baseline, listOwnedOpenFds(roots)),
        ).toThrow(
          /FD leak detected in test-owned tempDir \(1 leaked\): fd=\d+->.*\/sub/,
        );
        closeTracked(dirFd);

        // Negative control 4: leaked FIFO FD inside tempDir.
        const fifoPath = path.join(ownedDir, "leak.fifo");
        execFileSync("mkfifo", [fifoPath], { windowsHide: true });
        const fifoFd = openTracked(
          fifoPath,
          fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0),
        );
        expect(() =>
          assertNoOwnedFdLeaks(baseline, listOwnedOpenFds(roots)),
        ).toThrow(
          /FD leak detected in test-owned tempDir \(1 leaked\): fd=\d+->.*leak\.fifo/,
        );
        closeTracked(fifoFd);

        // After closing owned leaks (while unrelated sibling FDs remain open),
        // zero leaks are reported.
        expect(findLeakedOwnedFds(baseline, listOwnedOpenFds(roots))).toEqual(
          [],
        );
      } finally {
        while (openFds.length > 0) {
          const fd = openFds.pop();
          if (fd !== undefined) {
            try {
              closeSync(fd);
            } catch {
              // Ignore already-closed descriptors during cleanup.
            }
          }
        }
      }
    });
  },
);

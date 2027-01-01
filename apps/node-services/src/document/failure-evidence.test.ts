import { execFileSync } from "node:child_process";
import fs, {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { afterEach, describe, expect, it } from "vitest";

import { DocumentFailureEvidenceStore } from "./failure-evidence.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "linger-failure-evidence-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function countOpenFds(): number {
  const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  return fs.readdirSync(fdDir).length;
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

      let heartbeats = 0;
      const timer = setInterval(() => {
        heartbeats += 1;
      }, 5);
      try {
        const store = new DocumentFailureEvidenceStore({
          directory: evidenceDir,
          runtimeInstanceId: "doc_runtime_fifo",
        });
        const fdsBefore = countOpenFds();
        const start = performance.now();
        store.record(evidence);
        const elapsedMs = performance.now() - start;

        expect(elapsedMs).toBeLessThan(50);
        expect(lstatSync(fifoTarget).isFIFO()).toBe(true);
        expect(countOpenFds() - fdsBefore).toBe(0);

        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(heartbeats).toBeGreaterThanOrEqual(2);
      } finally {
        clearInterval(timer);
        await unblocker.terminate();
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
      const fdsBefore = countOpenFds();
      for (let i = 0; i < 20; i += 1) {
        store.record(benign);
      }
      expect(countOpenFds() - fdsBefore).toBe(0);
      expect(lstatSync(benignPath).mode & 0o777).toBe(0o600);
      const parsed = JSON.parse(readFileSync(benignPath, "utf8")) as {
        document_id: string;
        runtime_instance_id: string;
      };
      expect(parsed.document_id).toBe("doc_clean_ok");
      expect(parsed.runtime_instance_id).toBe("doc_runtime_benign");
    });
  },
);

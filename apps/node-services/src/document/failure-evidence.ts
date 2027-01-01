import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { components } from "@linger/wire-contracts/node-services-internal/types";
import {
  ensureConfinedParentDirSync,
  hardenConfinedDirModeSync,
  pinParentDirSync,
  resolveConfinedFileUnderRootSync,
  verifyParentConfinementSync,
  writeConfinedFileAtomicSync,
} from "../confined-file-io.js";
import { documentLogger } from "./log.js";

export type DocumentDurabilityFailureCode =
  components["schemas"]["DurabilityFailureEnvelope"]["code"];

interface FailureEvidence {
  document_id: string;
  failure_code: DocumentDurabilityFailureCode;
  failure_at: string;
  released_at: string;
  head: components["schemas"]["DocumentDurableHead"];
  pending: Array<{
    kind: "mutation";
    actor_id: string;
    update_base64: string;
    update_bytes: number;
  }>;
  pending_bytes: number;
}

const maxDirectoryBytes = 256 << 20;
const EVIDENCE_EVENT = "document_durability_failure_evidence";

// Synchronous writes serialize eviction and capture with queue release. Evidence
// is bounded by the existing per-Document unsaved backlog limit, not a new limit.
export class DocumentFailureEvidenceStore {
  readonly #directory: string;
  readonly #runtimeInstanceId: string;
  readonly #initializationError?: string;

  constructor(input: { directory?: string; runtimeInstanceId: string }) {
    this.#directory = resolve(
      input.directory ?? join(tmpdir(), "document-runtime-failure-evidence"),
    );
    this.#runtimeInstanceId = input.runtimeInstanceId;
    try {
      const pinned = ensureConfinedParentDirSync(
        this.#directory,
        "Evidence",
        0o700,
      );
      hardenConfinedDirModeSync(pinned, 0o700, "Evidence");
    } catch (error) {
      this.#initializationError = errorMessage(error);
      documentLogger().log(
        "error",
        "document_failure_evidence_directory_error",
        {
          write_error: errorMessage(error),
        },
      );
    }
  }

  record(evidence: FailureEvidence): void {
    const metadata = {
      document_id: evidence.document_id,
      failure_code: evidence.failure_code,
      failure_at: evidence.failure_at,
      released_at: evidence.released_at,
      pending_count: evidence.pending.length,
      pending_bytes: evidence.pending_bytes,
      persisted_seq: evidence.head.persisted_seq,
      runtime_instance_id: this.#runtimeInstanceId,
    };
    try {
      if (this.#initializationError !== undefined)
        throw new Error(this.#initializationError);
      const pinnedDir = pinParentDirSync(this.#directory, "Evidence");
      // Windows chmod does not enforce POSIX group/other bits, so mode is not
      // an ACL privacy check there.
      if (
        process.platform !== "win32" &&
        (lstatSync(pinnedDir.canonicalPath).mode & 0o077) !== 0
      )
        throw new Error("Evidence directory is not private");
      verifyParentConfinementSync(this.#directory, pinnedDir, "Evidence");
      const filePath = join(
        this.#directory,
        `${evidence.document_id}-${evidence.failure_at.replaceAll(":", "-")}.json`,
      );
      resolveConfinedFileUnderRootSync(filePath, pinnedDir, "Evidence");
      const bytes = Buffer.from(
        JSON.stringify({
          ...evidence,
          runtime_instance_id: this.#runtimeInstanceId,
        }),
      );
      const files: Array<{
        readonly path: string;
        readonly bytes: number;
        readonly modified: number;
        readonly dev: bigint;
        readonly ino: bigint;
      }> = [];
      for (const entry of readdirSync(this.#directory, {
        withFileTypes: true,
      })) {
        if (!entry.isFile()) continue;
        const entryPath = join(this.#directory, entry.name);
        let entryStat;
        try {
          entryStat = lstatSync(entryPath, { bigint: true });
        } catch {
          continue;
        }
        if (
          entryStat.isSymbolicLink() ||
          !entryStat.isFile() ||
          entryStat.nlink !== 1n
        ) {
          continue;
        }
        files.push({
          path: entryPath,
          bytes: Number(entryStat.size),
          modified: Number(entryStat.mtimeMs),
          dev: entryStat.dev,
          ino: entryStat.ino,
        });
      }
      files.sort(
        (left, right) =>
          left.modified - right.modified || left.path.localeCompare(right.path),
      );
      let total =
        bytes.byteLength +
        files.reduce(
          (size, file) => size + (file.path === filePath ? 0 : file.bytes),
          0,
        );
      for (const file of files) {
        if (total <= maxDirectoryBytes) break;
        if (file.path === filePath) continue;
        verifyParentConfinementSync(this.#directory, pinnedDir, "Evidence");
        let currentStat;
        try {
          currentStat = lstatSync(file.path, { bigint: true });
        } catch {
          continue;
        }
        if (
          currentStat.isSymbolicLink() ||
          !currentStat.isFile() ||
          currentStat.nlink !== 1n ||
          currentStat.dev !== file.dev ||
          currentStat.ino !== file.ino
        ) {
          continue;
        }
        verifyParentConfinementSync(this.#directory, pinnedDir, "Evidence");
        unlinkSync(file.path);
        total -= file.bytes;
      }
      if (total > maxDirectoryBytes)
        throw new Error("Evidence exceeds the directory budget");
      writeConfinedFileAtomicSync(filePath, bytes, {
        label: "Evidence",
        fileMode: 0o600,
        pinnedParent: pinnedDir,
      });
      documentLogger().log("info", EVIDENCE_EVENT, {
        ...metadata,
        evidence_path: filePath,
      });
    } catch (error) {
      // Capturing diagnostic evidence must never retain a failed resident queue.
      documentLogger().log("error", EVIDENCE_EVENT, {
        ...metadata,
        write_error: errorMessage(error),
      });
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

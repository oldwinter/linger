import path from "node:path";
import { isNodeError } from "@linger/service-kit";
import { canonicalRealFile, UnsafeDirectoryError } from "./filesystem-lock.js";
import {
  readSafeDirectoryEntries,
  removeSafeRegularFile,
  safeRegularFileExists,
  writeAtomicJsonFile,
} from "./fs-utils.js";
import { SESSION_ID_PATTERN } from "./session-source.js";

const UNSAFE_TASK_STATE_MESSAGE = "Unsafe Memory task state path";

export interface MemoryTaskState {
  clearWikiPending(
    memoryRoot: string,
    date: string,
    subjectKey?: string,
  ): Promise<void>;
  hasWikiPending(
    memoryRoot: string,
    date: string,
    subjectKey?: string,
  ): Promise<boolean>;
  markWikiPending(
    memoryRoot: string,
    date: string,
    subjectKey?: string,
  ): Promise<void>;
}

export const filesystemMemoryTaskState: MemoryTaskState = {
  async clearWikiPending(memoryRoot, date, subjectKey) {
    await removeSafeRegularFile(wikiPendingPath(memoryRoot, date, subjectKey), {
      rootDir: memoryRoot,
      ignoreMissing: true,
      errorMessage: UNSAFE_TASK_STATE_MESSAGE,
    });
    if (!subjectKey) {
      for (const file of await subjectPendingFiles(memoryRoot, date)) {
        await removeSafeRegularFile(file, {
          rootDir: memoryRoot,
          ignoreMissing: true,
          errorMessage: UNSAFE_TASK_STATE_MESSAGE,
        });
      }
    }
  },

  async hasWikiPending(memoryRoot, date, subjectKey) {
    const exists = await safeRegularFileExists(
      wikiPendingPath(memoryRoot, date, subjectKey),
      {
        rootDir: memoryRoot,
        errorMessage: UNSAFE_TASK_STATE_MESSAGE,
      },
    );
    if (exists) return true;
    return (
      !subjectKey && (await subjectPendingFiles(memoryRoot, date)).length > 0
    );
  },

  async markWikiPending(memoryRoot, date, subjectKey) {
    await writeAtomicJsonFile(
      wikiPendingPath(memoryRoot, date, subjectKey),
      {
        date,
        updated_at: new Date().toISOString(),
      },
      memoryRoot,
    );
  },
};

export function wikiPendingPath(
  memoryRoot: string,
  date: string,
  subjectKey?: string,
): string {
  if (subjectKey && !SESSION_ID_PATTERN.test(subjectKey))
    throw new Error("Invalid pending Memory subject");
  return path.join(
    memoryRoot,
    "updates",
    "task-state",
    "wiki-pending",
    subjectKey ? `${date}/${subjectKey}.json` : `${date}.json`,
  );
}

async function subjectPendingFiles(
  memoryRoot: string,
  date: string,
): Promise<string[]> {
  const directory = path.join(
    memoryRoot,
    "updates",
    "task-state",
    "wiki-pending",
    date,
  );
  const listing = await readSafeDirectoryEntries(
    memoryRoot,
    directory,
    UNSAFE_TASK_STATE_MESSAGE,
  );
  if (!listing) return [];
  const files: string[] = [];
  for (const entry of listing.entries) {
    if (
      !entry.name.endsWith(".json") ||
      !SESSION_ID_PATTERN.test(entry.name.slice(0, -5))
    ) {
      continue;
    }
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new UnsafeDirectoryError(UNSAFE_TASK_STATE_MESSAGE);
    }
    const candidate = path.join(listing.canonicalDir, entry.name);
    try {
      const canonical = await canonicalRealFile(
        candidate,
        UNSAFE_TASK_STATE_MESSAGE,
        listing.canonicalDir,
      );
      files.push(canonical.path);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) continue;
      throw error;
    }
  }
  return files;
}

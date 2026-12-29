import fs from "node:fs/promises";
import path from "node:path";

import {
  assertNoAlternateDataStream,
  canonicalRealDirectory,
} from "./filesystem-lock.js";
import { UNSAFE_MEMORY_READ_MESSAGE } from "./fs-safe-paths.js";
import {
  readSafeDirectoryEntries,
  removeSafeEntryTree,
  removeSafeRegularFile,
} from "./fs-utils.js";
import { filesystemMemoryTaskState } from "./task-state.js";

const RUN_RECORD_KINDS = ["sessionly", "daily", "weekly", "wiki-sync"];
const RUN_RECORD_DAYS = 7;
const REBUILD_ARCHIVE_PREFIX = "memory.pre-rebuild-";
// Retired subject files: apply no longer writes the two logs, the index only
// described them, and there is no manual refresh to keep a receipt for.
const RETIRED_UPDATE_FILES = [
  "memory_log.jsonl",
  "db_changes.jsonl",
  "index.md",
  "manual-refresh.json",
];
// Retired scheduler state: the calendar and the Session trigger state live in
// memory_index.scheduler_state and session_trigger_targets.
const RETIRED_STATE_PATHS = ["task-state/session-triggers"];
const RETIRED_CALENDAR_PREFIX = "wiki-calendar.json";

/**
 * Memory's daily file retention. A run record under updates/ goes
 * seven days after anything in it last changed, unless a Wiki sync still waits
 * on that date's Sessions. An Agent keeps only its latest rebuild archive.
 */
export async function pruneMemoryFiles(
  dataRoot: string,
  now = new Date(),
): Promise<void> {
  const cutoff = now.getTime() - RUN_RECORD_DAYS * 24 * 60 * 60_000;
  const updates = path.join(dataRoot, "updates");
  for (const retired of RETIRED_STATE_PATHS)
    await removeSafeEntryTree(path.join(updates, retired), {
      rootDir: dataRoot,
      ignoreMissing: true,
    });
  // The old calendar and its `.invalid-<time>` copies.
  for (const name of await fileNames(dataRoot, updates))
    if (name.startsWith(RETIRED_CALENDAR_PREFIX))
      await removeSafeRegularFile(path.join(updates, name), {
        rootDir: dataRoot,
        ignoreMissing: true,
      });
  for (const kind of RUN_RECORD_KINDS) {
    const root = path.join(updates, kind);
    for (const name of await directoryNames(dataRoot, root)) {
      if (
        kind === "sessionly" &&
        (await filesystemMemoryTaskState.hasWikiPending(dataRoot, name))
      )
        continue;
      const directory = path.join(root, name);
      if ((await newestChange(directory)) < cutoff)
        await removeSafeEntryTree(directory, {
          rootDir: dataRoot,
          ignoreMissing: true,
        });
    }
  }
  for (const name of await directoryNames(dataRoot, dataRoot)) {
    if (name === "updates") continue;
    const agentRoot = path.join(dataRoot, name);
    for (const file of RETIRED_UPDATE_FILES)
      await removeSafeRegularFile(
        path.join(agentRoot, "memory", "updates", file),
        {
          rootDir: dataRoot,
          ignoreMissing: true,
        },
      );
    // ISO timestamps in the names sort by time.
    const archives = (await directoryNames(dataRoot, agentRoot))
      .filter((entry) => entry.startsWith(REBUILD_ARCHIVE_PREFIX))
      .sort();
    for (const archive of archives.slice(0, -1))
      await removeSafeEntryTree(path.join(agentRoot, archive), {
        rootDir: dataRoot,
        ignoreMissing: true,
      });
  }
}

/** The latest modification time anywhere under target; 0 once it is gone. */
async function newestChange(
  target: string,
  knownCanonicalParent?: string,
): Promise<number> {
  assertNoAlternateDataStream(target, UNSAFE_MEMORY_READ_MESSAGE);
  try {
    const metadata = await fs.lstat(target, { bigint: true });
    if (metadata.isSymbolicLink()) return 0;
    let newest = Number(metadata.mtimeMs);
    if (metadata.isDirectory()) {
      const canonical = await canonicalRealDirectory(
        target,
        UNSAFE_MEMORY_READ_MESSAGE,
        knownCanonicalParent,
      );
      for (const entry of await fs.readdir(canonical))
        newest = Math.max(
          newest,
          await newestChange(path.join(canonical, entry), canonical),
        );
    }
    return newest;
  } catch (error) {
    if (isMissing(error)) return 0;
    throw error;
  }
}

async function fileNames(
  dataRoot: string,
  directory: string,
): Promise<string[]> {
  const listing = await readSafeDirectoryEntries(dataRoot, directory);
  if (!listing) return [];
  return listing.entries
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink())
    .map((entry) => entry.name);
}

async function directoryNames(
  dataRoot: string,
  directory: string,
): Promise<string[]> {
  const listing = await readSafeDirectoryEntries(dataRoot, directory);
  if (!listing) return [];
  return listing.entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name);
}

function isMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    ["ENOENT", "ENOTDIR"].includes(String(error.code))
  );
}

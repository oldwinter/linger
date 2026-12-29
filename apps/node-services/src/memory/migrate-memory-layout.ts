import path from "node:path";
import { withDirectoryLock } from "./filesystem-lock.js";
import {
  markMemoryChanged,
  moveSafeWithinRoot,
  readJsonFile,
  readSafeDirectoryEntries,
  readSafeTextFile,
  removeSafeEntryTree,
  removeSafeRegularFile,
  safeDirectoryExists,
  safeRegularFileExists,
  walkFiles,
  writeAtomicJsonFile,
  writeAtomicTextFile,
} from "./fs-utils.js";

/** One-time on-disk conversion before the scheduler or HTTP writers start. */
export async function migrateMemoryLayout(dataRoot: string): Promise<void> {
  if (!(await safeDirectoryExists(dataRoot))) return;
  const listing = await readSafeDirectoryEntries(dataRoot, dataRoot);
  if (!listing) return;
  for (const entry of listing.entries) {
    if (!entry.isDirectory() || !/^[a-zA-Z0-9_-]{1,64}$/u.test(entry.name))
      continue;
    const workspace = path.join(dataRoot, entry.name);
    const memory = path.join(workspace, "memory");
    const state = path.join(workspace, "memory-state");
    const pending = path.join(state, "layout-migration.pending");
    if (
      !(await safeRegularFileExists(pending, { rootDir: workspace })) &&
      !(
        await Promise.all(
          ["front", "mid", "long"].map((name) =>
            safeDirectoryExists(path.join(memory, name), {
              rootDir: workspace,
            }),
          ),
        )
      ).some(Boolean)
    )
      continue;
    await withDirectoryLock(state, async () => {
      await writeAtomicTextFile(pending, "", { rootDir: state });
      for (const [from, to] of [
        ["front", "memory-state/evidence"],
        ["graph/raw", "memory-state/raw"],
        ["mid/daily_memory", "memory/timeline/daily"],
        ["long/user_dynamic", "memory/timeline/weekly"],
        ["long/user_profile.md", "memory/me/profile.md"],
        ["long/memory.md", "memory/me/memory.md"],
      ]) {
        const source = path.join(memory, from!);
        const dest = path.join(workspace, to!);
        await moveSafeWithinRoot(source, dest, workspace, {
          ignoreMissingSource: true,
        });
      }
      for await (const file of walkFiles(path.join(state, "raw"))) {
        if (path.basename(file) !== "manifest.json") continue;
        const source = await readJsonFile<{ anchorPath: string }>(file, {
          rootDir: state,
        });
        if (!source.anchorPath.startsWith("memory/front/")) continue;
        source.anchorPath = source.anchorPath.replace(
          "memory/front/",
          "memory-state/evidence/",
        );
        await writeAtomicJsonFile(file, source, state);
      }
      for await (const file of walkFiles(path.join(memory, "timeline"))) {
        if (!file.endsWith(".md")) continue;
        if (path.basename(file) === "index.md") {
          await removeSafeRegularFile(file, { rootDir: memory });
          continue;
        }
        const original = await readSafeTextFile(file, { rootDir: memory });
        const updated = original
          .replaceAll("](memory://mid/daily_memory/", "](../daily/")
          .replaceAll("](memory://long/user_dynamic/", "](../weekly/")
          .replaceAll("memory://mid/daily_memory/", "memory://timeline/daily/")
          .replaceAll(
            "memory://long/user_dynamic/",
            "memory://timeline/weekly/",
          );
        if (updated !== original) {
          await writeAtomicTextFile(file, updated, { rootDir: memory });
        }
      }
      for (const retired of ["mid", "long", "graph", "updates", "index.md"])
        await removeSafeEntryTree(path.join(memory, retired), {
          rootDir: memory,
          ignoreMissing: true,
        });
      await removeSafeRegularFile(path.join(state, "evidence/index.md"), {
        rootDir: state,
        ignoreMissing: true,
      });
      await markMemoryChanged(dataRoot, entry.name);
      await removeSafeRegularFile(pending, { rootDir: state });
    });
  }
}

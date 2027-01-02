import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isNodeError, sleep } from "@linger/service-kit";
import { isComputerOffline } from "../runtime-model-call.js";
import { collapsedReportResources } from "./collapsed-report.js";
import {
  collectDaily,
  dailySourceCatalog,
  writeDailyReport,
} from "./daily-cli.js";
import { UnsafeDirectoryError } from "./filesystem-lock.js";
import {
  readSafeRegularFileBytes,
  resolveSafeDirectoryWithinRoot,
  UNSAFE_MEMORY_OUTPUT_MESSAGE,
} from "./fs-safe-paths.js";
import {
  markMemoryChanged,
  readJsonFile,
  readSafeDirectoryEntries,
  writeAtomicJsonFile,
  writeAtomicTextFile,
} from "./fs-utils.js";
import { memoryContextWindow } from "./llm.js";
import { agentWorkspaceRoot, memoryFilePath } from "./paths.js";
import {
  loadPocketNote,
  pocketNoteSessionContent,
} from "./pocket-note-source.js";
import { weeklySourceCatalog } from "./report-source-references.js";
import { writeMemoryLog } from "./run-telemetry.js";
import type { MemoryScheduler } from "./scheduler.js";
import { contentHash } from "./search/source-store.js";
import {
  collectWeekly,
  hasCurrentWeekEvidence,
  writeWeeklyReport,
} from "./sync-runners.js";
import type { AnotherMeSubject, ExistingMemoryFile } from "./types.js";

const MAX_REPORT_BYTES = 4 * 1024 * 1024;

/** A report may be removed between listing, stat and read. Only a missing
 * target is obsolete. Missing inputs must still leave the repair pending. */
async function readReport(
  root: string,
  file: string,
): Promise<string | undefined> {
  try {
    const { bytes } = await readSafeRegularFileBytes(file, {
      rootDir: root,
      maxBytes: MAX_REPORT_BYTES,
    });
    return bytes.toString("utf8");
  } catch (error) {
    if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  }
}

async function readInventory(file: string, root: string) {
  try {
    return await readJsonFile<Record<string, string>>(file, { rootDir: root });
  } catch (error: unknown) {
    if (!isNodeError(error, "ENOENT")) throw error;
  }
}

async function findReports(
  root: string,
  key: string,
  previous: Record<string, string> = {},
) {
  const pending: Record<string, string> = {};
  for (const kind of ["daily", "weekly"] as const) {
    const dir = memoryFilePath(root, key, "timeline", kind);
    const listing = await readSafeDirectoryEntries(root, dir);
    if (!listing) continue;
    for (const file of listing.entries) {
      if (!/^\d{4}-\d{2}-\d{2}\.md$/u.test(file.name)) continue;
      if (file.isSymbolicLink() || !file.isFile()) {
        throw new UnsafeDirectoryError(
          "Report inventory contains a non-regular file",
        );
      }
      const content = await readReport(
        root,
        path.join(listing.canonicalDir, file.name),
      );
      if (!content) continue;
      if (!collapsedReportResources(kind, file.name.slice(0, 10), key, content))
        continue;
      const name = kind + "/" + file.name;
      const hash = contentHash(content);
      // A pending report edited since the first scan is no longer ours to replace.
      if (!(name in previous) || previous[name] === hash) pending[name] = hash;
    }
  }
  return pending;
}

async function removeVerifiedStagingDir(
  root: string,
  stagingPath: string,
  expectedCanonicalStaging: string,
  expectedStat: { readonly dev: bigint; readonly ino: bigint },
): Promise<void> {
  try {
    const verifiedStaging = await resolveSafeDirectoryWithinRoot(
      root,
      stagingPath,
      false,
      UNSAFE_MEMORY_OUTPUT_MESSAGE,
    );
    const currentStat = await fs.lstat(verifiedStaging, { bigint: true });
    if (
      verifiedStaging === expectedCanonicalStaging &&
      !currentStat.isSymbolicLink() &&
      currentStat.isDirectory() &&
      currentStat.dev === expectedStat.dev &&
      currentStat.ino === expectedStat.ino
    ) {
      await fs.rm(verifiedStaging, { recursive: true, force: true });
    }
  } catch {
    // Never remove outside verified staging dir or mask a primary repair error.
  }
}

/** Run once at service startup for each subject. Absence means unscanned,
 * an empty object means complete. Persist the inventory before any model call. */
export async function migrateCollapsedReports(
  root: string,
  subject: AnotherMeSubject,
  scheduler: Pick<MemoryScheduler, "enqueue" | "rebuildHolds">,
  signal: AbortSignal,
) {
  const key = subject.memorySubjectKey;
  const paused = () => signal.aborted || scheduler.rebuildHolds().has(key);
  if (paused()) return;
  const dir = path.join(agentWorkspaceRoot(root, key), "memory-state");
  const state = path.join(dir, "single-character-reports-v2.json");
  let pending = await readInventory(state, root);
  if (!pending) {
    const previous = await readInventory(
      path.join(dir, "single-character-reports.json"),
      root,
    );
    pending = await findReports(root, key, previous);
    await writeAtomicJsonFile(state, pending, root);
  }
  const names = Object.keys(pending).sort();
  if (!names.length || paused()) return;

  // The desktop daemon can connect after the roles start. Give it a single
  // startup grace period before taking the subject's lane, without polling.
  await memoryContextWindow({
    tenantId: subject.tenantId,
    ownerActorId: subject.representedHumanActorId,
  }).catch((error: unknown) => {
    if (!isComputerOffline(error)) throw error;
    return sleep(30_000, signal);
  });

  // Lexical order puts Dailies before Weeklies, oldest first within each.
  for (const name of names) {
    if (paused()) return;
    const match = /^(daily|weekly)\/(\d{4}-\d{2}-\d{2})\.md$/u.exec(name);
    if (!match) continue;
    const kind = match[1] === "daily" ? "daily" : "weekly";
    const date = match[2]!;
    const report = (base: string) =>
      memoryFilePath(base, key, "timeline", kind, date + ".md");
    const file = report(root);
    const fields = { memory_subject_key: key, collection: kind, date };
    const done = await scheduler
      .enqueue(async () => {
        if (paused()) return false;
        const content = await readReport(root, file);
        if (!content || contentHash(content) !== pending[name]) return true;
        const resources = collapsedReportResources(kind, date, key, content);
        if (!resources) return true;

        const work = path.join(root, "updates", kind, date, key);
        const safeWork = await resolveSafeDirectoryWithinRoot(
          root,
          work,
          true,
          UNSAFE_MEMORY_OUTPUT_MESSAGE,
        );
        const stagingPath = path.join(safeWork, `repair-${randomUUID()}`);
        await fs.mkdir(stagingPath, { mode: 0o700 });
        const staging = await resolveSafeDirectoryWithinRoot(
          root,
          stagingPath,
          false,
          UNSAFE_MEMORY_OUTPUT_MESSAGE,
        );
        const stagingStat = await fs.lstat(staging, { bigint: true });
        try {
          const result = await regenerate(
            root,
            staging,
            subject,
            kind,
            date,
            resources,
          ).then(
            (written) => ({ written }),
            (error: unknown) => ({ error }),
          );
          if ((await readReport(root, file)) !== content) return true;
          if ("error" in result) throw result.error;
          if (!result.written) {
            writeMemoryLog("memory.report_repair_deferred", {
              ...fields,
              reason: "missing_evidence",
            });
            return false;
          }
          if (paused()) return false;
          const repaired = await readSafeRegularFileBytes(report(staging), {
            rootDir: root,
            maxBytes: MAX_REPORT_BYTES,
          });
          await writeAtomicTextFile(file, repaired.bytes.toString("utf8"), {
            rootDir: root,
            maxBytes: MAX_REPORT_BYTES,
          });
          await markMemoryChanged(root, key);
          writeMemoryLog("memory.report_repaired", fields);
          return true;
        } finally {
          await removeVerifiedStagingDir(
            root,
            stagingPath,
            staging,
            stagingStat,
          );
        }
      }, key)
      .catch((error: unknown) => {
        if (signal.aborted) return false;
        const offline = isComputerOffline(error);
        writeMemoryLog(
          "memory.report_repair_deferred",
          { ...fields, error, computer_offline: offline },
          offline ? "INFO" : "ERROR",
        );
        return false;
      });
    if (done) {
      delete pending[name];
      await writeAtomicJsonFile(state, pending, root);
    }
  }
}

/** Use report-only writers. Replaying a night would also edit memory.md,
 * reconcile tracking items and run proactive work. */
async function regenerate(
  root: string,
  staging: string,
  subject: AnotherMeSubject,
  kind: "daily" | "weekly",
  date: string,
  resources: string[],
) {
  const key = subject.memorySubjectKey;
  const options = {
    date,
    memoryRoot: root,
    memorySubjectKey: key,
    concurrency: 1,
    subject,
  };
  // A cited previous Weekly is only a comparison. All primary sources
  // must still be available, including every cited Daily for this week.
  const required =
    kind === "weekly"
      ? resources.filter(
          (resource) => !resource.startsWith("memory://timeline/weekly/"),
        )
      : resources;
  const covers = (catalog: { resource: string }[]) =>
    required.length > 0 &&
    required.every((resource) =>
      catalog.some((item) => item.resource === resource),
    );
  const collapsed = (file: ExistingMemoryFile) =>
    collapsedReportResources(
      file.path.includes("/timeline/daily/") ? "daily" : "weekly",
      path.basename(file.path, ".md"),
      key,
      file.content,
    );
  if (kind === "daily") {
    const collection = await collectDaily(options, false);
    const notePath = "teamhub://pocket-notes/" + date;
    if (resources.includes(notePath)) {
      const note = (await loadPocketNote(subject, date))?.trim();
      if (!note) return;
      collection.sessionFiles.push({
        path: notePath,
        content: pocketNoteSessionContent(date, note),
      });
    }
    if (!covers(dailySourceCatalog(collection.sessionFiles))) return;
    // Yesterday is optional. Never use a failed repair as a comparison.
    collection.previousDailyFiles = collection.previousDailyFiles.filter(
      (file) => !collapsed(file),
    );
    return writeDailyReport({ ...options, memoryRoot: staging }, collection);
  }
  const collection = await collectWeekly({ ...options, weekStart: date }, key);
  const usable: ExistingMemoryFile[] = [];
  for (const file of collection.existingMemoryFiles) {
    if (!collapsed(file)) usable.push(file);
    else if (file.path.includes("/timeline/daily/")) return;
  }
  collection.existingMemoryFiles = usable;
  if (
    !hasCurrentWeekEvidence(collection) ||
    !covers(weeklySourceCatalog(collection))
  )
    return;
  return writeWeeklyReport(
    "run",
    { ...options, weekStart: date, memoryRoot: staging },
    subject,
    collection,
  );
}

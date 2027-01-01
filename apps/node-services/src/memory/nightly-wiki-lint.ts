import { randomUUID } from "node:crypto";
import path from "node:path";
import { isNodeError, isRecord } from "@linger/service-kit";
import type {
  NightlyWikiLintTaskInput,
  WikiLintRunResult,
} from "../wiki-lint-core.js";
import { assertDateString } from "./date.js";
import {
  moveSafeWithinRoot,
  readJsonFile,
  readSafeDirectoryEntries,
  removeSafeRegularFile,
  writeAtomicJsonFile,
  writeExclusiveTextFile,
} from "./fs-utils.js";
import { assertSafeAgentId } from "./paths.js";
import { writeMemoryLog } from "./run-telemetry.js";
import {
  PersonalWikiGenerationFailedError,
  PersonalWikiPublicationTimeoutError,
  TeamHubWikiReadError,
  TeamHubWikiWriteError,
} from "./teamhub-wiki.js";
import { WikiLintPublicationChangedError } from "./wiki-lint-writeback.js";

const RETRY_MINUTES = [1, 2, 4, 8, 15, 30];
export interface NightlyWikiLintInput extends NightlyWikiLintTaskInput {
  readonly signal?: AbortSignal;
  readonly onWriteStarted?: () => void;
}
type Lint = (input: NightlyWikiLintInput) => Promise<WikiLintRunResult>;
const running = new Map<string, Promise<void>>();

function publicationDelayReason(error: unknown) {
  if (error instanceof PersonalWikiPublicationTimeoutError) return error.reason;
  if (error instanceof PersonalWikiGenerationFailedError)
    return "generation_failed";
  // A conflict rejects the transaction before any warning is applied.
  // Other write failures may have committed even if no response arrived.
  if (
    error instanceof WikiLintPublicationChangedError ||
    (error instanceof TeamHubWikiWriteError && error.status === 409)
  )
    return "publication_changed";
  if (error instanceof TeamHubWikiReadError && error.retryable)
    return "read_error";
  return undefined;
}

// Keep only the retry budget and due time beside the date's sync receipt.
// The scheduler owns one process per data root and serializes subject work.
function syncDirectory(root: string, date: string): string {
  return path.join(root, "updates", "wiki-sync", assertDateString(date));
}

// A duplicate calendar delivery must not reset an exhausted budget or replay
// a POST whose response was lost. The normal sync retention removes claims.
async function claimNight(
  memoryRoot: string,
  directory: string,
  subject: string,
): Promise<boolean> {
  const claims = path.join(directory, "lint-claimed");
  return writeExclusiveTextFile(path.join(claims, `${subject}.json`), "{}\n", {
    rootDir: memoryRoot,
    createParents: true,
  });
}

// Move malformed receipts out of discovery without logging their names or
// contents. The date's normal retention also removes the quarantined files.
async function quarantine(
  memoryRoot: string,
  file: string,
  reason: "name" | "content",
) {
  const moved = await moveSafeWithinRoot(
    file,
    path.join(path.dirname(file), randomUUID() + ".invalid"),
    memoryRoot,
    { ignoreMissingSource: true },
  );
  if (moved) {
    writeMemoryLog(
      "memory_nightly_wiki_lint_invalid_receipt",
      {
        date: path.basename(path.dirname(path.dirname(file))),
        reason,
      },
      "ERROR",
    );
  }
  return null;
}

async function readPending(file: string, memoryRoot: string) {
  try {
    const value = await readJsonFile<unknown>(file, { rootDir: memoryRoot });
    if (
      isRecord(value) &&
      typeof value.attempt === "number" &&
      Number.isInteger(value.attempt) &&
      value.attempt >= 1 &&
      value.attempt <= RETRY_MINUTES.length &&
      typeof value.nextAttemptAt === "number" &&
      Number.isSafeInteger(value.nextAttemptAt) &&
      value.nextAttemptAt >= 0
    )
      return { attempt: value.attempt, nextAttemptAt: value.nextAttemptAt };
    return quarantine(memoryRoot, file, "content");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    if (error instanceof SyntaxError)
      return quarantine(memoryRoot, file, "content");
    throw error;
  }
}

async function entries(memoryRoot: string, directory: string) {
  const listing = await readSafeDirectoryEntries(memoryRoot, directory);
  return listing?.entries ?? [];
}

async function dueSubject(memoryRoot: string, directory: string, name: string) {
  const file = path.join(directory, name);
  let subject: string;
  try {
    subject = assertSafeAgentId(name.slice(0, -5));
  } catch {
    return quarantine(memoryRoot, file, "name");
  }
  const pending = await readPending(file, memoryRoot);
  if (pending && pending.nextAttemptAt <= Date.now()) return subject;
}

/** Retry only the lint, never Session staging, indexing or refresh submission. */
export async function retryDueNightlyWikiLints(
  memoryRoot: string,
  lane: (subject: string, work: () => Promise<void>) => Promise<void> | void,
  lint: Lint,
  signal?: AbortSignal,
): Promise<void> {
  const due = new Map<string, string[]>();
  for (const day of await entries(
    memoryRoot,
    path.join(memoryRoot, "updates", "wiki-sync"),
  )) {
    if (signal?.aborted) return;
    if (!day.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/u.test(day.name)) continue;
    const date = day.name;
    let directory: string;
    try {
      directory = path.join(syncDirectory(memoryRoot, date), "lint-pending");
    } catch {
      continue;
    }
    for (const file of await entries(memoryRoot, directory)) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      try {
        const subject = await dueSubject(memoryRoot, directory, file.name);
        if (!subject) continue;
        const dates = due.get(subject) ?? [];
        dates.push(date);
        due.set(subject, dates);
      } catch {
        writeMemoryLog(
          "memory_nightly_wiki_lint_receipt_read_failed",
          { date },
          "ERROR",
        );
      }
    }
  }
  const results = await Promise.allSettled(
    [...due].map(async ([memorySubjectKey, dates]) => {
      if (signal?.aborted) return;
      await lane(memorySubjectKey, async () => {
        for (const date of dates.sort()) {
          if (signal?.aborted) return;
          await runNightlyWikiLintStep(
            { memoryRoot, date, memorySubjectKey, awaitRefresh: true, signal },
            lint,
            true,
          );
        }
      });
    }),
  );
  for (const result of results)
    if (result.status === "rejected")
      writeMemoryLog("memory_nightly_wiki_lint_dispatch_failed", {}, "ERROR");
}

export async function runNightlyWikiLintStep(
  input: NightlyWikiLintInput,
  lint: Lint,
  retryOnly = false,
): Promise<void> {
  if (input.signal?.aborted) return;
  const { memoryRoot, date, memorySubjectKey } = input;
  const file = path.join(
    syncDirectory(memoryRoot, date),
    "lint-pending",
    `${assertSafeAgentId(memorySubjectKey)}.json`,
  );
  const existing = running.get(file);
  if (existing) return existing;
  const work = attemptLint(input, lint, file, retryOnly).finally(() =>
    running.delete(file),
  );
  running.set(file, work);
  return work;
}

async function attemptLint(
  input: NightlyWikiLintInput,
  lint: Lint,
  file: string,
  retryOnly: boolean,
): Promise<void> {
  const fields = {
    memory_subject_key: input.memorySubjectKey,
    date: input.date,
    attempt: 1,
  };
  try {
    const pending = await readPending(file, input.memoryRoot);
    if (input.signal?.aborted || pending === null || (retryOnly && !pending))
      return;
    if (pending) {
      if (Date.now() < pending.nextAttemptAt) return;
      // Consume before side effects so an ambiguous write cannot be replayed.
      await removeSafeRegularFile(file, { rootDir: input.memoryRoot });
      fields.attempt = pending.attempt + 1;
      writeMemoryLog("memory_nightly_wiki_lint_retrying", fields);
    } else if (
      !(await claimNight(
        input.memoryRoot,
        syncDirectory(input.memoryRoot, input.date),
        input.memorySubjectKey,
      ))
    )
      return;
    let result: WikiLintRunResult;
    // Shutdown can safely defer an interrupted read, but not an in-flight POST.
    let writing = false;
    try {
      input.signal?.throwIfAborted();
      result = await lint(
        input.signal
          ? {
              ...input,
              onWriteStarted: () => {
                writing = true;
              },
            }
          : input,
      );
    } catch (error) {
      const reason =
        input.signal?.aborted && !writing
          ? "shutdown"
          : publicationDelayReason(error);
      if (!reason) throw error;
      const delay = RETRY_MINUTES[fields.attempt - 1];
      if (delay === undefined) {
        writeMemoryLog(
          "memory_nightly_wiki_lint_exhausted",
          { ...fields, reason },
          "ERROR",
        );
        return;
      }
      const nextAttemptAt = Date.now() + delay * 60_000;
      await writeAtomicJsonFile(
        file,
        {
          attempt: fields.attempt,
          nextAttemptAt,
        },
        input.memoryRoot,
      );
      writeMemoryLog("memory_nightly_wiki_lint_deferred", {
        ...fields,
        reason,
        next_attempt_at: new Date(nextAttemptAt).toISOString(),
      });
      return;
    }
    writeMemoryLog("memory_nightly_wiki_lint_completed", {
      ...fields,
      scanned_pages: result.scannedPages,
      skipped_unchanged_pages: result.skippedUnchangedPages,
      linted_pages: result.lintedPages,
      updated_pages: result.updatedPages,
      warnings_written: result.warningsWritten,
      failed_pages: result.failedPages,
      local_only_skipped: result.localOnlySkipped,
      ...(result.skippedReason ? { skipped_reason: result.skippedReason } : {}),
    });
  } catch (error) {
    // A lint or receipt failure must never fail the primary Wiki refresh.
    writeMemoryLog(
      "memory_nightly_wiki_lint_failed",
      {
        ...fields,
        error: error instanceof Error ? error.message : String(error),
      },
      "ERROR",
    );
  }
}

import fs from "node:fs/promises";
import path from "node:path";
import { isNodeError, isRecord } from "@linger/service-kit";
import type {
  NightlyWikiLintTaskInput,
  WikiLintRunResult,
} from "../wiki-lint-core.js";
import { assertDateString } from "./date.js";
import { readJsonFile, writeAtomicJsonFile } from "./fs-utils.js";
import { assertSafeAgentId } from "./paths.js";
import { writeMemoryLog } from "./run-telemetry.js";
import {
  PersonalWikiGenerationFailedError,
  PersonalWikiPublicationTimeoutError,
  TeamHubWikiReadError,
} from "./teamhub-wiki.js";
import { WikiLintPublicationChangedError } from "./wiki-lint-writeback.js";

const RETRY_MINUTES = [1, 2, 4, 8, 15, 30];
type Lint = (input: NightlyWikiLintTaskInput) => Promise<WikiLintRunResult>;
const running = new Map<string, Promise<void>>();

function publicationDelayReason(error: unknown) {
  if (error instanceof PersonalWikiPublicationTimeoutError) return error.reason;
  if (error instanceof PersonalWikiGenerationFailedError)
    return "generation_failed";
  if (error instanceof WikiLintPublicationChangedError)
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
  directory: string,
  subject: string,
): Promise<boolean> {
  const claims = path.join(directory, "lint-claimed");
  await fs.mkdir(claims, { recursive: true });
  try {
    await fs.writeFile(path.join(claims, `${subject}.json`), "{}\n", {
      flag: "wx",
      mode: 0o600,
    });
    return true;
  } catch (error) {
    if (isNodeError(error, "EEXIST")) return false;
    throw error;
  }
}

async function readPending(file: string) {
  try {
    const value = await readJsonFile<unknown>(file);
    if (
      isRecord(value) &&
      typeof value.attempt === "number" &&
      Number.isInteger(value.attempt) &&
      value.attempt >= 1 &&
      value.attempt <= RETRY_MINUTES.length &&
      typeof value.nextAttemptAt === "number" &&
      Number.isFinite(value.nextAttemptAt)
    )
      return { attempt: value.attempt, nextAttemptAt: value.nextAttemptAt };
    throw new Error("Invalid Wiki lint retry receipt");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    throw error;
  }
}

async function entries(directory: string) {
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return [];
    throw error;
  }
}

/** Retry only the lint, never Session staging, indexing or refresh submission. */
export async function retryDueNightlyWikiLints(
  memoryRoot: string,
  now: Date,
  lane: (subject: string, work: () => Promise<void>) => Promise<void>,
  lint: Lint,
): Promise<void> {
  for (const day of await entries(
    path.join(memoryRoot, "updates", "wiki-sync"),
  )) {
    if (!day.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/u.test(day.name)) continue;
    const date = day.name;
    const directory = path.join(
      syncDirectory(memoryRoot, date),
      "lint-pending",
    );
    for (const file of await entries(directory)) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const memorySubjectKey = assertSafeAgentId(file.name.slice(0, -5));
      await lane(memorySubjectKey, () =>
        runNightlyWikiLintStep(
          { memoryRoot, date, memorySubjectKey, awaitRefresh: true },
          lint,
          now,
        ),
      );
    }
  }
}

export async function runNightlyWikiLintStep(
  input: NightlyWikiLintTaskInput,
  lint: Lint,
  retryAt?: Date,
): Promise<void> {
  const { memoryRoot, date, memorySubjectKey } = input;
  const file = path.join(
    syncDirectory(memoryRoot, date),
    "lint-pending",
    `${assertSafeAgentId(memorySubjectKey)}.json`,
  );
  const existing = running.get(file);
  if (existing) return existing;
  const work = attemptLint(input, lint, file, retryAt).finally(() =>
    running.delete(file),
  );
  running.set(file, work);
  return work;
}

async function attemptLint(
  input: NightlyWikiLintTaskInput,
  lint: Lint,
  file: string,
  retryAt?: Date,
): Promise<void> {
  const fields = {
    memory_subject_key: input.memorySubjectKey,
    date: input.date,
    attempt: 1,
  };
  try {
    const pending = await readPending(file);
    if (retryAt && !pending) return;
    if (pending) {
      if ((retryAt?.getTime() ?? Date.now()) < pending.nextAttemptAt) return;
      // Consume before side effects. Only a publication miss, never an
      // ambiguous writeback, can create the next receipt.
      await fs.unlink(file);
      fields.attempt = pending.attempt + 1;
      writeMemoryLog("memory_nightly_wiki_lint_retrying", fields);
    } else if (
      !(await claimNight(
        syncDirectory(input.memoryRoot, input.date),
        input.memorySubjectKey,
      ))
    )
      return;
    let result: WikiLintRunResult;
    try {
      result = await lint(input);
    } catch (error) {
      const reason = publicationDelayReason(error);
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
      await writeAtomicJsonFile(file, {
        attempt: fields.attempt,
        nextAttemptAt,
      });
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

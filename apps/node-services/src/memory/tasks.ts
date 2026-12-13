import path from "node:path";
import {
  runWikiDirectoryLint,
  type NightlyWikiLintTaskInput,
  type WikiLintRunResult,
} from "../wiki-lint-core.js";
import { loadAnotherMeSubjects } from "./collector.js";
import { concurrencyLimit } from "./concurrency.js";
import { runDailyCli } from "./daily-cli.js";
import { runMemoryModelChain } from "./llm.js";
import { agentMemoryRoot } from "./paths.js";
import { localDate } from "./date.js";
import { readWikiFilePathsMap } from "./published-memory-files.js";
import {
  describeSubjectFailure,
  recordSubjectFailure,
  recordWikiRefresh,
  writeMemoryLog,
  type MemorySubjectFailure,
} from "./run-telemetry.js";
import type { MemoryScheduledTask, SubjectLane } from "./scheduler.js";
import { runWikiSessionSources, runWeeklyCli } from "./sync-runners.js";
import {
  filesystemMemoryTaskState,
  type MemoryTaskState,
} from "./task-state.js";
import {
  tryTeamHubWikiAccess,
  type PublishedWiki,
  type TeamHubWikiAccess,
} from "./teamhub-wiki.js";
import { runTeamHubPublishedWikiLint } from "./wiki-lint-writeback.js";
import { runWikiSyncCli, type WikiSyncResult } from "./wiki-sync-cli.js";

export interface MemoryTaskSteps {
  daily: typeof runDailyCli;
  wiki: typeof runWikiSessionSources;
  weekly: typeof runWeeklyCli;
  wikiSync: typeof runWikiSyncCli;
  wikiLint?: (input: NightlyWikiLintTaskInput) => Promise<WikiLintRunResult>;
}

const taskSteps: MemoryTaskSteps = {
  daily: runDailyCli,
  wiki: runWikiSessionSources,
  weekly: runWeeklyCli,
  wikiSync: runWikiSyncCli,
};

export interface MemoryTaskRuntime {
  listSubjects?: () => Promise<string[]>;
  /** Indexes a subject's Session Raw before its Wiki refresh; the Wiki reads
   * Sessions from the index. */
  indexSessionRaw?: (agentId: string) => Promise<unknown>;
  indexPeriodReports?: (
    memorySubjectKey: string,
    kind: "daily" | "weekly",
  ) => Promise<void>;
  /** Runs nightly heterogeneous Wiki lint after the nightly Wiki sync completes. */
  wikiLint?: (input: NightlyWikiLintTaskInput) => Promise<WikiLintRunResult>;
  /** The task is a rebuild step; see WikiSyncRuntime.subjectResult. */
  rebuild?: boolean;
  /** The scheduled midnight slot, including delayed or recovered attempts. */
  nightly?: boolean;
  /** Serializes each fanned-out subject with that subject's other work. */
  subjectLane?: SubjectLane;
}

export async function runMemoryTask(
  memoryRoot: string,
  input: MemoryScheduledTask,
  steps: MemoryTaskSteps = taskSteps,
  taskState: MemoryTaskState = filesystemMemoryTaskState,
  runtime: MemoryTaskRuntime = {},
): Promise<void> {
  if (!input.memorySubjectKey) {
    const allSubjectKeys = await (
      runtime.listSubjects ?? listMemorySubjectKeys
    )();
    if (allSubjectKeys.length === 0) {
      throw new Error(
        "No AnotherMe memory subjects matched the supplied options",
      );
    }
    const held =
      "heldMemorySubjectKeys" in input ? input.heldMemorySubjectKeys : [];
    const subjectKeys = allSubjectKeys.filter((key) => !held?.includes(key));
    if (subjectKeys.length === 0) return;
    const lane: SubjectLane = runtime.subjectLane ?? ((_, work) => work());
    // A slot is taken inside the lane, so a subject waiting behind its own
    // earlier work does not hold one of the `concurrency` slots.
    const limit = concurrencyLimit(input.concurrency);
    const runOne = (memorySubjectKey: string) =>
      lane(memorySubjectKey, () =>
        limit(() =>
          runMemoryTask(
            memoryRoot,
            scopedTask(input, memorySubjectKey),
            steps,
            taskState,
            runtime,
          ),
        ),
      );
    // A deployment has one account and so normally one subject.
    if (subjectKeys.length === 1) {
      await runOne(subjectKeys[0]!);
      return;
    }
    await runIsolatedSubjects(subjectKeys, runOne);
    return;
  }

  const rootArgs = ["--memory-root", memoryRoot];
  const scopeArgs = ["--memory-subject-key", input.memorySubjectKey];
  switch (input.task) {
    case "wiki": {
      // The marker survives a crash between staging Session sources and
      // publishing them to the Wiki.
      const wikiPending =
        input.resumeDownstream ||
        (await taskState.hasWikiPending(
          memoryRoot,
          input.date,
          input.memorySubjectKey,
        ));
      const args = [
        "run",
        "--date",
        input.date,
        "--concurrency",
        String(input.concurrency),
        ...rootArgs,
        ...scopeArgs,
        ...(input.roomId ? ["--room-id", input.roomId] : []),
        ...(input.recordingId ? ["--recording-id", input.recordingId] : []),
      ];
      const result = await steps.wiki(args);
      if (result.updatedSessionCount > 0) {
        await taskState.markWikiPending(
          memoryRoot,
          input.date,
          input.memorySubjectKey,
        );
      }
      if (runtime.nightly || wikiPending || result.updatedSessionCount > 0) {
        // Raw is staged and indexed on every run; only a meeting and the run
        // that closes a day ask for a Wiki refresh. The Wiki reads Sessions
        // from the index, so the sync indexes before it asks. No refresh is
        // awaited: the Daily reads the raw conversations, not the Wiki.
        const closesDay =
          runtime.nightly || (runtime.rebuild && input.date < localDate());
        const syncResults = await runWikiSyncStep(steps, runtime, [
          "--date",
          input.date,
          ...rootArgs,
          ...scopeArgs,
          ...(input.recordingId
            ? ["--capture-id", input.recordingId]
            : closesDay
              ? []
              : ["--index-only"]),
        ]);
        if (runtime.nightly) {
          const hasPendingRefresh = syncResults.some(
            (item) =>
              item.refresh_status === "accepted" ||
              item.refresh_status === "in_progress",
          );
          await runNightlyWikiLintStep(steps, runtime, {
            memoryRoot,
            date: input.date,
            memorySubjectKey: input.memorySubjectKey,
            ...(hasPendingRefresh ? { awaitRefresh: true } : {}),
          });
        }
        // A Session that arrives for a closed date brings that date's Daily
        // up to date. Calendar hourly work does not re-run Daily here.
        if (
          input.date < localDate() &&
          (input.roomId || input.recordingId || input.resumeDownstream)
        ) {
          const daily = await steps.daily([
            "run",
            "--date",
            input.date,
            ...rootArgs,
            ...scopeArgs,
          ]);
          if (daily.processedSubjectCount > 0) {
            await runtime.indexPeriodReports?.(input.memorySubjectKey, "daily");
          }
        }
        await taskState.clearWikiPending(
          memoryRoot,
          input.date,
          input.memorySubjectKey,
        );
      }
      return;
    }
    case "daily": {
      const args = ["run", "--date", input.date, ...rootArgs, ...scopeArgs];
      const result = await steps.daily(args);
      if (result.processedSubjectCount === 0) return;
      await runtime.indexPeriodReports?.(input.memorySubjectKey, "daily");
      return;
    }
    case "weekly": {
      const result = await steps.weekly([
        "run",
        "--week-start",
        input.weekStart,
        "--concurrency",
        String(input.concurrency),
        ...rootArgs,
        ...scopeArgs,
      ]);
      if (result.processedSubjectCount === 0) return;
      await runtime.indexPeriodReports?.(input.memorySubjectKey, "weekly");
      return;
    }
    default:
      // Rebuild init/index steps are dispatched by the service, not here.
      throw new Error(`Unsupported Memory task: ${input.task}`);
  }
}

async function runWikiSyncStep(
  steps: MemoryTaskSteps,
  runtime: MemoryTaskRuntime,
  args: string[],
): Promise<WikiSyncResult[]> {
  const results: WikiSyncResult[] =
    steps !== taskSteps
      ? await steps.wikiSync(args)
      : await runWikiSyncCli(args, {
          indexSessionRaw: runtime.indexSessionRaw,
          subjectResult: runtime.rebuild,
        });
  for (const result of results) {
    recordWikiRefresh({
      ...(result.refresh_id ? { id: result.refresh_id } : {}),
      memory_subject_key: result.memory_subject_key,
      status: result.refresh_status,
    });
  }
  return results;
}

/**
 * Nightly scheduler entry point for one Another Me subject. When TeamHub Wiki
 * access is configured, waits for refresh publication to settle, lints canonical
 * published TeamHub Wiki pages, and writes `lint_warnings` back to TeamHub;
 * otherwise falls back to canonical-key-mapped local directory linting.
 */
export async function runNightlyWikiLintForSubject(
  input: NightlyWikiLintTaskInput,
  dependencies?: {
    readonly loadSubjects?: typeof loadAnotherMeSubjects;
    readonly wikiAccess?: TeamHubWikiAccess | null;
    readonly waitForIdle?: (
      access: TeamHubWikiAccess,
      actorId: string,
    ) => Promise<PublishedWiki | undefined>;
  },
): Promise<WikiLintRunResult> {
  const wikiRoot = path.join(
    agentMemoryRoot(input.memoryRoot, input.memorySubjectKey),
    "knowledge",
  );
  const stateFilePath = path.join(
    input.memoryRoot,
    "updates",
    "task-state",
    "wiki-lint",
    `${input.memorySubjectKey}.json`,
  );

  let owner = input.owner;
  if (!owner) {
    try {
      const loadSubjects = dependencies?.loadSubjects ?? loadAnotherMeSubjects;
      const subjects = await loadSubjects();
      const matched = subjects.find(
        (subject) => subject.memorySubjectKey === input.memorySubjectKey,
      );
      if (matched) {
        owner = {
          tenantId: matched.tenantId,
          ownerActorId: matched.representedHumanActorId,
        };
      }
    } catch (error) {
      return {
        scannedPages: 0,
        skippedUnchangedPages: 0,
        lintedPages: 0,
        updatedPages: 0,
        warningsWritten: 0,
        failedPages: 0,
        localOnlySkipped: true,
        skippedReason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (!owner) {
    return {
      scannedPages: 0,
      skippedUnchangedPages: 0,
      lintedPages: 0,
      updatedPages: 0,
      warningsWritten: 0,
      failedPages: 0,
      localOnlySkipped: true,
      skippedReason: `No Another Me owner found for subject ${input.memorySubjectKey}`,
    };
  }

  const access =
    dependencies && "wikiAccess" in dependencies
      ? (dependencies.wikiAccess ?? undefined)
      : tryTeamHubWikiAccess();

  if (access) {
    return runTeamHubPublishedWikiLint({
      memoryRoot: input.memoryRoot,
      memorySubjectKey: input.memorySubjectKey,
      stateFilePath,
      access,
      owner,
      ...(input.modelCall
        ? { modelCall: input.modelCall }
        : { runModelChain: runMemoryModelChain }),
      onLog: writeMemoryLog,
      localOnly: input.localOnly ?? true,
      ...(dependencies?.waitForIdle
        ? { waitForIdle: dependencies.waitForIdle }
        : {}),
    });
  }

  const mirrorMaps = await readWikiFilePathsMap(
    input.memoryRoot,
    input.memorySubjectKey,
  ).catch(() => ({
    localByCanonicalKey: new Map<string, string>(),
    canonicalKeyByMirrorPath: new Map<string, string>(),
  }));

  return runWikiDirectoryLint({
    wikiRoot,
    stateFilePath,
    owner,
    ...(input.modelCall
      ? { modelCall: input.modelCall }
      : { runModelChain: runMemoryModelChain }),
    onLog: writeMemoryLog,
    localOnly: input.localOnly ?? true,
    ...(mirrorMaps.canonicalKeyByMirrorPath.size > 0
      ? { canonicalKeyByRelativePath: mirrorMaps.canonicalKeyByMirrorPath }
      : {}),
  });
}

async function runNightlyWikiLintStep(
  steps: MemoryTaskSteps,
  runtime: MemoryTaskRuntime,
  input: NightlyWikiLintTaskInput,
): Promise<void> {
  const lintHandler =
    runtime.wikiLint ??
    steps.wikiLint ??
    (steps === taskSteps ? runNightlyWikiLintForSubject : undefined);
  if (!lintHandler) return;
  try {
    const result = await lintHandler(input);
    writeMemoryLog("memory_nightly_wiki_lint_completed", {
      memory_subject_key: input.memorySubjectKey,
      date: input.date,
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
    // Fault isolation: a nightly lint failure must never fail the primary Wiki refresh.
    writeMemoryLog(
      "memory_nightly_wiki_lint_failed",
      {
        memory_subject_key: input.memorySubjectKey,
        date: input.date,
        error: error instanceof Error ? error.message : String(error),
      },
      "ERROR",
    );
  }
}

async function listMemorySubjectKeys(): Promise<string[]> {
  return (await loadAnotherMeSubjects()).map(
    (subject) => subject.memorySubjectKey,
  );
}

function scopedTask(
  input: MemoryScheduledTask,
  memorySubjectKey: string,
): MemoryScheduledTask {
  return { ...input, memorySubjectKey };
}

/** Each subject runs on its own lane, at most `concurrency` at once; one
 * failure does not stop the others. */
async function runIsolatedSubjects(
  subjectKeys: string[],
  runOne: (memorySubjectKey: string) => Promise<void>,
): Promise<void> {
  const failures: MemorySubjectFailure[] = [];
  await Promise.all(
    subjectKeys.map(async (memorySubjectKey) => {
      try {
        await runOne(memorySubjectKey);
      } catch (error) {
        const failure = describeSubjectFailure(memorySubjectKey, error);
        failures.push(failure);
        recordSubjectFailure(failure);
      }
    }),
  );
  if (failures.length > 0) {
    throw new Error(
      `${failures.length === subjectKeys.length ? "All" : "Some"} ${failures.length} AnotherMe refreshes failed: ${failures
        .map(
          ({ memory_subject_key, error }) => `${memory_subject_key}: ${error}`,
        )
        .join("; ")}`,
    );
  }
}

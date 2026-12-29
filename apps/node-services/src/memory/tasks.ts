import path from "node:path";
import {
  runWikiDirectoryLint,
  type WikiLintRunResult,
} from "../wiki-lint-core.js";
import type { GenerateMeetingSummary } from "../meeting-summary.js";
import { loadAnotherMeSubjects } from "./collector.js";
import {
  concurrencyLimit,
  createSubjectLane,
  type SubjectLane,
} from "./concurrency.js";
import { runDailyCli } from "./daily-cli.js";
import { runMemoryModelChain } from "./llm.js";
import {
  runNightlyWikiLintStep,
  type NightlyWikiLintInput,
} from "./nightly-wiki-lint.js";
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
import type { MemoryScheduledTask } from "./scheduler.js";
import {
  followMeetingInTrackingItems,
  runWikiSessionSources,
  runWeeklyCli,
  type RecordingRegenerateOverrides,
  type StagedMeeting,
} from "./sync-runners.js";
import {
  filesystemMemoryTaskState,
  type MemoryTaskState,
} from "./task-state.js";
import {
  tryTeamHubWikiAccess,
  type TeamHubWikiAccess,
} from "./teamhub-wiki.js";
import { runTeamHubPublishedWikiLint } from "./wiki-lint-writeback.js";
import { runWikiSyncCli, type WikiSyncResult } from "./wiki-sync-cli.js";

// TeamHub admits one refresh per owner. Only the owner's next recording
// may poll for admission. Summary staging and Tracking Items stay independent.
const recordingWikiLane = createSubjectLane();

export interface MemoryTaskSteps {
  daily: typeof runDailyCli;
  wiki: typeof runWikiSessionSources;
  weekly: typeof runWeeklyCli;
  wikiSync: typeof runWikiSyncCli;
  wikiLint?: (input: NightlyWikiLintInput) => Promise<WikiLintRunResult>;
}

const taskSteps: MemoryTaskSteps = {
  daily: runDailyCli,
  wiki: runWikiSessionSources,
  weekly: runWeeklyCli,
  wikiSync: runWikiSyncCli,
};

export interface MemoryTaskRuntime {
  listSubjects?: () => Promise<string[]>;
  generateMeetingSummary?: GenerateMeetingSummary;
  onMeetingReady?: (subject: string, captureId: string) => void;
  /** Called right after a recording summary checkpoint commits, before downstream Wiki/Tracking work. */
  onRecordingSummaryStaged?: () => Promise<void>;
  /** Called when a recording run found 0 candidates because Quick Notes still holds discovery back. */
  onRecordingDeferredForQuickNotes?: () => void;
  /** Indexes a subject's Session Raw before its Wiki refresh; the Wiki reads
   * Sessions from the index. */
  indexSessionRaw?: (agentId: string) => Promise<unknown>;
  indexPeriodReports?: (
    memorySubjectKey: string,
    kind: "daily" | "weekly",
  ) => Promise<void>;
  /** Runs nightly heterogeneous Wiki lint after the nightly Wiki sync completes. */
  wikiLint?: (input: NightlyWikiLintInput) => Promise<WikiLintRunResult>;
  wikiLintSignal?: AbortSignal;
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
      const subject = input.memorySubjectKey;
      // The trigger retains its durable claim until both follow-ups settle.
      // Only local writes need the subject lane. Never hold it while waiting
      // for an older publication, indexing, or reconciling personal items.
      const serialized = <T>(work: () => Promise<T>) =>
        input.recordingId && runtime.subjectLane
          ? runtime.subjectLane(subject, work)
          : work();
      const meetings: StagedMeeting[] = [];
      const recordingOverrides: RecordingRegenerateOverrides | undefined =
        input.summaryOptions !== undefined ||
        input.forceRegenerate ||
        input.deferredForQuickNotes
          ? {
              ...(input.summaryOptions
                ? { summaryOptions: input.summaryOptions }
                : {}),
              ...(input.forceRegenerate ? { forceRegenerate: true } : {}),
              ...(input.deferredForQuickNotes
                ? { deferredForQuickNotes: true }
                : {}),
            }
          : undefined;
      const result = await serialized(async () => {
        const onMeeting = input.recordingId
          ? (meeting: StagedMeeting) => meetings.push(meeting)
          : undefined;
        const staged = recordingOverrides
          ? await steps.wiki(
              args,
              runtime.generateMeetingSummary,
              onMeeting,
              recordingOverrides,
            )
          : await steps.wiki(args, runtime.generateMeetingSummary, onMeeting);
        if (staged.deferredForQuickNotes) return staged;
        if (staged.updatedSessionCount > 0)
          await taskState.markWikiPending(memoryRoot, input.date, subject);
        return staged;
      });
      if (input.recordingId && result.deferredForQuickNotes) {
        runtime.onRecordingDeferredForQuickNotes?.();
        return;
      }
      if (input.recordingId && result.updatedSessionCount > 0) {
        await runtime.onRecordingSummaryStaged?.();
      }
      if (
        input.recordingId &&
        runtime.generateMeetingSummary &&
        result.updatedSessionCount > 0
      )
        runtime.onMeetingReady?.(subject, input.recordingId);
      if (input.recordingId && input.stageOnly) return;
      if (runtime.nightly || wikiPending || result.updatedSessionCount > 0) {
        // Raw is staged and indexed on every run; only a meeting and the run
        // that closes a day ask for a Wiki refresh. The Wiki reads Sessions
        // from the index, so the sync indexes before it asks. Nightly lint
        // defers long waits so Daily can proceed from the raw conversations.
        const closesDay =
          runtime.nightly || (runtime.rebuild && input.date < localDate());
        const sync = async () => {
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
          const lint =
            runtime.wikiLint ??
            steps.wikiLint ??
            (steps === taskSteps ? runNightlyWikiLintForSubject : undefined);
          const refresh = syncResults.find(
            (item) => item.memory_subject_key === input.memorySubjectKey,
          )?.refresh_status;
          if (runtime.nightly && refresh === "no_sources") {
            writeMemoryLog("memory_nightly_wiki_lint_skipped", {
              memory_subject_key: input.memorySubjectKey,
              date: input.date,
              reason: refresh,
            });
          } else if (runtime.nightly && lint) {
            await runNightlyWikiLintStep(
              {
                memoryRoot,
                date: input.date,
                memorySubjectKey: subject,
                ...(runtime.wikiLintSignal
                  ? { signal: runtime.wikiLintSignal }
                  : {}),
                ...(refresh === "accepted" || refresh === "in_progress"
                  ? { awaitRefresh: true }
                  : {}),
              },
              lint,
            );
          }
        };
        const settled = await Promise.allSettled([
          input.recordingId
            ? recordingWikiLane(path.join(memoryRoot, subject), sync)
            : sync(),
          ...meetings.map((meeting) =>
            followMeetingInTrackingItems(memoryRoot, input.date, meeting),
          ),
        ]);
        for (const outcome of settled)
          if (outcome.status === "rejected") throw outcome.reason;
        await serialized(async () => {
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
              await runtime.indexPeriodReports?.(subject, "daily");
            }
          }
          await taskState.clearWikiPending(memoryRoot, input.date, subject);
        });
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
  input: NightlyWikiLintInput,
  dependencies?: {
    readonly loadSubjects?: typeof loadAnotherMeSubjects;
    readonly wikiAccess?: TeamHubWikiAccess | null;
    readonly pollMs?: number;
  },
): Promise<WikiLintRunResult> {
  input.signal?.throwIfAborted();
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
      input.signal?.throwIfAborted();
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

  input.signal?.throwIfAborted();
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
      pollMs: dependencies?.pollMs,
      signal: input.signal,
      onWriteStarted: input.onWriteStarted,
    });
  }

  if (input.awaitRefresh)
    throw new Error(
      "Cannot verify Personal Wiki publication without TeamHub access",
    );

  const mirrorMaps = await readWikiFilePathsMap(
    input.memoryRoot,
    input.memorySubjectKey,
  ).catch(() => ({
    localByCanonicalKey: new Map<string, string>(),
    canonicalKeyByMirrorPath: new Map<string, string>(),
  }));

  input.signal?.throwIfAborted();
  input.onWriteStarted?.();
  return runWikiDirectoryLint({
    wikiRoot,
    signal: input.signal,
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

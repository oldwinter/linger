import type { QueryClient } from "@tanstack/react-query";

import type {
  CrewDiagnosisJob,
  CrewDiagnosisJobStage,
  CrewLifeWheelArea,
  CrewOverview,
  CrewSuggestion,
  CrewTemplateLens,
} from "./crew-model";

export function crewQueryRootKey(
  tenantId: string,
  accountId: string | undefined,
) {
  return ["teamhub", tenantId, accountId ?? "anon", "crew"] as const;
}

export function crewOverviewQueryKey(
  tenantId: string,
  accountId: string | undefined,
) {
  return [...crewQueryRootKey(tenantId, accountId), "overview"] as const;
}

export interface DiagnosisFreshnessContext {
  readonly consumedTerminalJobIds: Set<string>;
  readonly state: {
    readonly job: CrewDiagnosisJob | null;
    readonly phase: "idle" | "running" | "ready" | "failed";
  };
  readonly supersededJobIds: Set<string>;
}

const MAX_TRACKED_JOB_IDS = 32;

const STAGE_RANK: Readonly<Record<CrewDiagnosisJobStage, number>> = {
  analyzing_model: 2,
  collecting_evidence: 1,
  repairing_proposal: 3,
  saving_suggestion: 5,
  validating_proposal: 4,
};

export function isLocalJobId(jobId: string | undefined): boolean {
  return Boolean(jobId?.startsWith("local_"));
}

export function isTerminalJobStatus(
  status: CrewDiagnosisJob["status"] | undefined,
): status is "cancelled" | "completed" | "failed" {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}

export function isTerminalSuggestionStatus(
  status: CrewSuggestion["status"] | undefined,
): boolean {
  return (
    status === "applied" ||
    status === "snoozed" ||
    status === "dismissed" ||
    status === "expired" ||
    status === "superseded"
  );
}

/**
 * Strong invariant (R5-P2-5): a `completed` diagnosis job carrying a non-empty
 * `suggestion_id` is only suggestion-complete once `overview` carries either
 * the matching `active_suggestion` or a terminal record for that suggestion in
 * `recent_suggestions`.
 */
export function overviewHasCompletedJobSuggestion(
  overview: CrewOverview,
  job: Pick<CrewDiagnosisJob, "status" | "suggestion_id"> | null | undefined,
): boolean {
  if (!job || job.status !== "completed") return true;
  const expectedSuggestionId = job.suggestion_id?.trim();
  if (!expectedSuggestionId) return true;
  if (overview.active_suggestion?.id === expectedSuggestionId) return true;
  return overview.recent_suggestions.some(
    (s) =>
      s.id === expectedSuggestionId && isTerminalSuggestionStatus(s.status),
  );
}

export function buildDiagnosisParamsKey(input: {
  readonly focusAreas: readonly CrewLifeWheelArea[];
  readonly focusPrompt?: string;
  readonly reopenSuggestionId?: string;
  readonly templateLens: CrewTemplateLens;
}): string {
  return JSON.stringify([
    input.templateLens,
    input.focusAreas,
    input.focusPrompt?.trim() ?? "",
    input.reopenSuggestionId?.trim() ?? "",
  ]);
}

export function isJobAlreadyTerminated(
  ctx: DiagnosisFreshnessContext,
  jobId: string | undefined,
): boolean {
  if (!jobId || isLocalJobId(jobId)) return false;
  if (ctx.consumedTerminalJobIds.has(jobId)) return true;
  const currentJob = ctx.state.job;
  return Boolean(
    currentJob &&
    !isLocalJobId(currentJob.job_id) &&
    currentJob.job_id === jobId &&
    isTerminalJobStatus(currentJob.status),
  );
}

export function addBoundedNumber(set: Set<number>, value: number): void {
  set.add(value);
  while (set.size > MAX_TRACKED_JOB_IDS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function recordOwnedStartJobAttempt(
  map: Map<string, number>,
  jobId: string | undefined,
  attemptId: number,
): void {
  if (!jobId || isLocalJobId(jobId)) return;
  const existing = map.get(jobId);
  if (existing !== undefined && existing >= attemptId) return;
  map.set(jobId, attemptId);
  while (map.size > MAX_TRACKED_JOB_IDS) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
}

export function hasNewerUncancelledStartAttempt(
  uncancelledStartAttemptIds: ReadonlySet<number>,
  attemptId: number,
): boolean {
  for (const candidate of uncancelledStartAttemptIds) {
    if (candidate > attemptId) return true;
  }
  return false;
}

export function isJobSharedWithNewerUncancelledStart(
  ctx: {
    readonly cancelledStartAttemptIds: ReadonlySet<number>;
    readonly inFlightUncancelledStarts: ReadonlyMap<number, string>;
    readonly ownedStartJobAttempts: ReadonlyMap<string, number>;
    readonly unreconciledPendingStart?: {
      readonly attempt: { readonly paramsKey: string };
      readonly attemptId: number;
    } | null;
  },
  attemptId: number,
  paramsKey: string,
  serverJobId: string,
): boolean {
  const ownerAttemptId = ctx.ownedStartJobAttempts.get(serverJobId);
  if (
    ownerAttemptId !== undefined &&
    ownerAttemptId > attemptId &&
    !ctx.cancelledStartAttemptIds.has(ownerAttemptId)
  ) {
    return true;
  }
  for (const [
    otherAttemptId,
    otherParamsKey,
  ] of ctx.inFlightUncancelledStarts) {
    if (
      otherAttemptId > attemptId &&
      otherParamsKey === paramsKey &&
      !ctx.cancelledStartAttemptIds.has(otherAttemptId)
    ) {
      return true;
    }
  }
  const unreconciled = ctx.unreconciledPendingStart;
  if (
    unreconciled &&
    unreconciled.attemptId > attemptId &&
    unreconciled.attempt.paramsKey === paramsKey &&
    !ctx.cancelledStartAttemptIds.has(unreconciled.attemptId)
  ) {
    return true;
  }
  return false;
}

export function stageRank(stage: CrewDiagnosisJobStage | undefined): number {
  if (!stage) return 0;
  return STAGE_RANK[stage] ?? 0;
}

function addBoundedId(set: Set<string>, id: string): void {
  set.add(id);
  while (set.size > MAX_TRACKED_JOB_IDS) {
    const oldest = set.values().next().value;
    if (!oldest) break;
    set.delete(oldest);
  }
}

/**
 * Invariant (F4): only genuine server-confirmed terminal diagnosis jobs
 * (`completed` / `failed` / `cancelled`) may enter `consumedTerminalJobIds`.
 * Running jobs and optimistic `local_*` placeholders are structurally rejected.
 */
export function markTerminalJobConsumed(
  ctx: DiagnosisFreshnessContext,
  job: Pick<CrewDiagnosisJob, "job_id" | "status"> | null | undefined,
): void {
  if (!job || !job.job_id || isLocalJobId(job.job_id)) return;
  if (!isTerminalJobStatus(job.status)) return;
  addBoundedId(ctx.consumedTerminalJobIds, job.job_id);
}

export function markJobSuperseded(
  ctx: DiagnosisFreshnessContext,
  jobId: string | undefined,
): void {
  if (!jobId || isLocalJobId(jobId)) return;
  addBoundedId(ctx.supersededJobIds, jobId);
}

export function isOlderJobStart(
  incoming: Pick<CrewDiagnosisJob, "started_at">,
  reference: Pick<CrewDiagnosisJob, "started_at">,
): boolean {
  const incomingMs = Date.parse(incoming.started_at);
  const referenceMs = Date.parse(reference.started_at);
  return (
    !Number.isNaN(incomingMs) &&
    !Number.isNaN(referenceMs) &&
    incomingMs < referenceMs
  );
}

export function isRunningJobRegressed(
  reference: CrewDiagnosisJob,
  incoming: CrewDiagnosisJob,
): boolean {
  const inUpd = Date.parse(incoming.updated_at);
  const refUpd = Date.parse(reference.updated_at);
  if (!Number.isNaN(inUpd) && !Number.isNaN(refUpd)) {
    if (inUpd < refUpd) return true;
    if (
      inUpd === refUpd &&
      stageRank(incoming.stage) < stageRank(reference.stage)
    ) {
      return true;
    }
  }
  return false;
}

export function isRunningJobStrictlyNewer(
  reference: CrewDiagnosisJob,
  incoming: CrewDiagnosisJob,
): boolean {
  const inUpd = Date.parse(incoming.updated_at);
  const refUpd = Date.parse(reference.updated_at);
  if (!Number.isNaN(inUpd) && !Number.isNaN(refUpd)) {
    if (inUpd > refUpd) return true;
    if (
      inUpd === refUpd &&
      stageRank(incoming.stage) > stageRank(reference.stage)
    ) {
      return true;
    }
  }
  return (
    (incoming.helper_count !== undefined &&
      incoming.helper_count !== reference.helper_count) ||
    (incoming.evidence_count !== undefined &&
      incoming.evidence_count !== reference.evidence_count)
  );
}

/**
 * Checks whether an incoming server job snapshot is strictly stale compared to
 * a reference server job or the scope's settled/superseded history.
 */
export function isJobStaleComparedTo(
  incoming: CrewDiagnosisJob,
  reference: CrewDiagnosisJob | null | undefined,
  ctx: DiagnosisFreshnessContext,
): boolean {
  if (isLocalJobId(incoming.job_id)) return false;
  if (ctx.supersededJobIds.has(incoming.job_id)) return true;
  if (
    ctx.consumedTerminalJobIds.has(incoming.job_id) &&
    incoming.status === "running"
  ) {
    return true;
  }
  if (!reference || isLocalJobId(reference.job_id)) return false;
  if (ctx.supersededJobIds.has(reference.job_id)) return false;
  if (incoming.job_id === reference.job_id) {
    if (
      isTerminalJobStatus(reference.status) &&
      incoming.status === "running"
    ) {
      return true;
    }
    if (
      reference.status === "running" &&
      incoming.status === "running" &&
      isRunningJobRegressed(reference, incoming)
    ) {
      return true;
    }
    return false;
  }
  if (isOlderJobStart(incoming, reference)) {
    return true;
  }
  if (isOlderJobStart(reference, incoming)) {
    return false;
  }
  return (
    ctx.consumedTerminalJobIds.has(incoming.job_id) &&
    !ctx.consumedTerminalJobIds.has(reference.job_id)
  );
}

/**
 * Unified terminal-irreversibility & supersession guard (F3): returns true if
 * `jobId` has already reached a terminal state, entered `consumedTerminalJobIds`
 * or `supersededJobIds`, or been replaced by a newer server job in this scope.
 */
export function isJobSettledOrSuperseded(
  ctx: DiagnosisFreshnessContext,
  jobId: string | undefined,
  candidateJob?: CrewDiagnosisJob,
): boolean {
  if (!jobId || isLocalJobId(jobId)) return false;
  if (ctx.consumedTerminalJobIds.has(jobId)) return true;
  if (ctx.supersededJobIds.has(jobId)) return true;
  const currentJob = ctx.state.job;
  if (currentJob && !isLocalJobId(currentJob.job_id)) {
    if (currentJob.job_id === jobId && isTerminalJobStatus(currentJob.status)) {
      return true;
    }
    if (currentJob.job_id !== jobId) {
      if (candidateJob && !isOlderJobStart(candidateJob, currentJob)) {
        return false;
      }
      return true;
    }
  }
  return false;
}

/**
 * Single gate guarding every path that may write `phase: "running"` for a
 * server job (poll, start 202, cancel=false, or hydrate).
 */
export function canAdoptRunningJob(
  ctx: DiagnosisFreshnessContext,
  candidateJob: CrewDiagnosisJob,
): boolean {
  if (candidateJob.status !== "running" || isLocalJobId(candidateJob.job_id)) {
    return false;
  }
  if (isJobSettledOrSuperseded(ctx, candidateJob.job_id, candidateJob)) {
    return false;
  }
  const currentJob = ctx.state.job;
  if (currentJob && !isLocalJobId(currentJob.job_id)) {
    if (isJobStaleComparedTo(candidateJob, currentJob, ctx)) {
      return false;
    }
  }
  return true;
}

/**
 * Evaluates whether an incoming overview response is stale relative to both
 * the store's monotonic diagnosis state and the current React Query cache.
 * Stale responses MUST NOT overwrite `QueryClient` cache (F1).
 */
export function isIncomingOverviewStale(
  ctx: DiagnosisFreshnessContext,
  cached: CrewOverview | undefined,
  incoming: CrewOverview,
): boolean {
  const inJob = incoming.diagnosis_job;
  const cachedJob =
    cached?.diagnosis_job && !isLocalJobId(cached.diagnosis_job.job_id)
      ? cached.diagnosis_job
      : null;
  const stateJob =
    ctx.state.job && !isLocalJobId(ctx.state.job.job_id) ? ctx.state.job : null;

  if (inJob && !isLocalJobId(inJob.job_id)) {
    if (
      isJobStaleComparedTo(inJob, stateJob, ctx) ||
      isJobStaleComparedTo(inJob, cachedJob, ctx)
    ) {
      return true;
    }
    if (
      cached &&
      cachedJob &&
      cachedJob.job_id === inJob.job_id &&
      cachedJob.status === "completed" &&
      inJob.status === "completed"
    ) {
      const expectedId = inJob.suggestion_id?.trim();
      const incomingKnowsExpected =
        Boolean(expectedId) &&
        (incoming.active_suggestion?.id === expectedId ||
          incoming.recent_suggestions.some((s) => s.id === expectedId));
      if (
        expectedId &&
        cached.active_suggestion?.id === expectedId &&
        !incomingKnowsExpected &&
        incoming.crew_state_version <= cached.crew_state_version
      ) {
        return true;
      }
    }
    return false;
  }

  // If the cache already holds a matched completed result (e.g., poll or focus
  // refresh wrote completed(J)/S2), a late response missing diagnosis_job that
  // has never seen S2 (neither active nor in recent_suggestions) and has no
  // newer crew_state_version must not clobber the fresher cache.
  if (!inJob && cached && cachedJob && cachedJob.status === "completed") {
    const expectedId = cachedJob.suggestion_id?.trim();
    const incomingKnowsExpected =
      Boolean(expectedId) &&
      (incoming.active_suggestion?.id === expectedId ||
        incoming.recent_suggestions.some((s) => s.id === expectedId));
    if (
      expectedId &&
      cached.active_suggestion?.id === expectedId &&
      !incomingKnowsExpected &&
      incoming.crew_state_version <= cached.crew_state_version
    ) {
      return true;
    }
  }

  return false;
}

export function mergeOverviewWithFreshness(
  ctx: DiagnosisFreshnessContext,
  current: CrewOverview | undefined,
  incoming: CrewOverview,
): CrewOverview {
  if (current && isIncomingOverviewStale(ctx, current, incoming)) {
    return current;
  }
  return incoming;
}

export function writeOverviewCacheIfFresh(
  queryClient: QueryClient,
  tenantId: string,
  accountId: string | undefined,
  incoming: CrewOverview,
  ctx: DiagnosisFreshnessContext,
): void {
  queryClient.setQueryData<CrewOverview | undefined>(
    crewOverviewQueryKey(tenantId, accountId),
    (current) => mergeOverviewWithFreshness(ctx, current, incoming),
  );
}

export function patchOverviewDiagnosisJobIfFresh(
  queryClient: QueryClient,
  tenantId: string,
  accountId: string | undefined,
  job: CrewDiagnosisJob,
  crewStateVersion: number | undefined,
  ctx: DiagnosisFreshnessContext,
): void {
  queryClient.setQueryData<CrewOverview | undefined>(
    crewOverviewQueryKey(tenantId, accountId),
    (current) => {
      if (!current) return current;
      const cachedJob =
        current.diagnosis_job && !isLocalJobId(current.diagnosis_job.job_id)
          ? current.diagnosis_job
          : null;
      const stateJob =
        ctx.state.job && !isLocalJobId(ctx.state.job.job_id)
          ? ctx.state.job
          : null;
      if (
        isJobStaleComparedTo(job, cachedJob, ctx) ||
        isJobStaleComparedTo(job, stateJob, ctx)
      ) {
        return current;
      }
      return {
        ...current,
        ...(crewStateVersion !== undefined
          ? { crew_state_version: crewStateVersion }
          : {}),
        diagnosis_job: job,
      };
    },
  );
}

import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import {
  crewScopeKey,
  normalizeSelectedLifeAreas,
  type CrewActionError,
  type CrewDiagnosisJob,
  type CrewLifeWheelArea,
  type CrewOverview,
  type CrewTemplateLens,
} from "./crew-model";
import { crewOverviewQueryKey } from "./crew-queries";
import {
  classifyCrewDiagnosisJobError,
  classifyCrewError,
  type CrewApiAdapter,
} from "./crew-transport";

export type CrewBackgroundPhase = "idle" | "running" | "ready" | "failed";

export interface CrewDiagnosisScopeState {
  readonly activeFocusAreas: readonly CrewLifeWheelArea[];
  readonly activeLens: CrewTemplateLens;
  readonly cancelling: boolean;
  readonly completedSeq: number;
  readonly completedSuggestionId: string | null;
  readonly dialogOpen: boolean;
  readonly dismissedJobId: string | null;
  readonly error: CrewActionError | null;
  readonly explicitTemplateSelected: boolean;
  readonly job: CrewDiagnosisJob | null;
  readonly minimizedNotice: boolean;
  readonly phase: CrewBackgroundPhase;
  readonly revision: number;
  readonly scopeKey: string;
}

export interface StartCrewDiagnosisOptions {
  readonly accountId: string | undefined;
  readonly adapter: CrewApiAdapter;
  readonly focusAreas?: readonly CrewLifeWheelArea[];
  readonly focusPrompt?: string;
  readonly queryClient: QueryClient;
  readonly reopenSuggestionId?: string;
  readonly templateLens?: CrewTemplateLens;
  readonly tenantId: string;
}

export interface CancelCrewDiagnosisOptions {
  readonly accountId: string | undefined;
  readonly adapter: CrewApiAdapter;
  readonly queryClient: QueryClient;
  readonly tenantId: string;
}

interface InternalScopeRecord {
  state: CrewDiagnosisScopeState;
  runToken: number;
  pollTimer: ReturnType<typeof setTimeout> | null;
  noticeTimer: ReturnType<typeof setTimeout> | null;
  activeAdapter: CrewApiAdapter | null;
  activeQueryClient: QueryClient | null;
  activeTenantId: string | null;
  activeAccountId: string | undefined;
}

const DEFAULT_POLL_INTERVAL_MS = 1_600;
const MINIMIZED_NOTICE_DURATION_MS = 3_600;
const SESSION_JOB_PREFIX = "linger.crew.activeJob.v1:";

let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
const records = new Map<string, InternalScopeRecord>();
const listeners = new Set<() => void>();

function createEmptyState(scopeKey: string): CrewDiagnosisScopeState {
  return {
    activeFocusAreas: [],
    activeLens: "auto",
    cancelling: false,
    completedSeq: 0,
    completedSuggestionId: null,
    dialogOpen: false,
    dismissedJobId: null,
    error: null,
    explicitTemplateSelected: false,
    job: null,
    minimizedNotice: false,
    phase: "idle",
    revision: 0,
    scopeKey,
  };
}

function getOrCreateRecord(scopeKey: string): InternalScopeRecord {
  let rec = records.get(scopeKey);
  if (!rec) {
    rec = {
      activeAccountId: undefined,
      activeAdapter: null,
      activeQueryClient: null,
      activeTenantId: null,
      noticeTimer: null,
      pollTimer: null,
      runToken: 0,
      state: createEmptyState(scopeKey),
    };
    records.set(scopeKey, rec);
  }
  return rec;
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function updateRecordState(
  rec: InternalScopeRecord,
  patch: Partial<CrewDiagnosisScopeState>,
): void {
  rec.state = {
    ...rec.state,
    ...patch,
    revision: rec.state.revision + 1,
  };
  emit();
}

function clearPollTimer(rec: InternalScopeRecord): void {
  if (rec.pollTimer !== null) {
    clearTimeout(rec.pollTimer);
    rec.pollTimer = null;
  }
}

function clearNoticeTimer(rec: InternalScopeRecord): void {
  if (rec.noticeTimer !== null) {
    clearTimeout(rec.noticeTimer);
    rec.noticeTimer = null;
  }
}

function readTrackedSessionJobId(scopeKey: string): string | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    return sessionStorage.getItem(`${SESSION_JOB_PREFIX}${scopeKey}`);
  } catch {
    return null;
  }
}

function writeTrackedSessionJobId(
  scopeKey: string,
  jobId: string | null,
): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    const key = `${SESSION_JOB_PREFIX}${scopeKey}`;
    if (jobId) {
      sessionStorage.setItem(key, jobId);
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage failures in private browsing or restricted embeds.
  }
}

function scheduleNextPoll(scopeKey: string, expectedToken: number): void {
  const rec = records.get(scopeKey);
  if (!rec || rec.runToken !== expectedToken || rec.state.phase !== "running") {
    return;
  }
  clearPollTimer(rec);
  rec.pollTimer = setTimeout(() => {
    void pollDiagnosisOnce(scopeKey, expectedToken);
  }, pollIntervalMs);
}

async function pollDiagnosisOnce(
  scopeKey: string,
  expectedToken: number,
): Promise<void> {
  const rec = records.get(scopeKey);
  if (
    !rec ||
    rec.runToken !== expectedToken ||
    rec.state.phase !== "running" ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    return;
  }
  rec.pollTimer = null;
  const adapter = rec.activeAdapter;
  const queryClient = rec.activeQueryClient;
  const tenantId = rec.activeTenantId;
  const accountId = rec.activeAccountId;

  try {
    const overview = await adapter.getOverview(tenantId);
    if (rec.runToken !== expectedToken) return;
    queryClient.setQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
      overview,
    );
    applyOverviewJobUpdate(rec, overview, expectedToken);
    if (rec.runToken === expectedToken && rec.state.phase === "running") {
      scheduleNextPoll(scopeKey, expectedToken);
    }
  } catch {
    if (rec.runToken !== expectedToken) return;
    // Keep polling gently across transient blips while running; user can always cancel.
    if (rec.state.phase === "running") {
      scheduleNextPoll(scopeKey, expectedToken);
    }
  }
}

function applyOverviewJobUpdate(
  rec: InternalScopeRecord,
  overview: CrewOverview,
  expectedToken?: number,
): void {
  if (expectedToken !== undefined && rec.runToken !== expectedToken) {
    return;
  }
  const job = overview.diagnosis_job;
  const current = rec.state;
  const trackedJobId = readTrackedSessionJobId(current.scopeKey);

  if (!job) {
    // Backend no longer reports a tracked job (e.g. TTL expired or server restarted).
    if (
      current.phase === "running" &&
      current.job &&
      !current.job.job_id.startsWith("local_")
    ) {
      clearPollTimer(rec);
      writeTrackedSessionJobId(current.scopeKey, null);
      if (overview.active_suggestion) {
        updateRecordState(rec, {
          cancelling: false,
          completedSeq: current.completedSeq + 1,
          completedSuggestionId: overview.active_suggestion.id,
          error: null,
          job: null,
          phase: current.dialogOpen ? "idle" : "ready",
        });
      } else {
        updateRecordState(rec, {
          cancelling: false,
          job: null,
          phase: "idle",
        });
      }
    }
    return;
  }

  if (job.status === "running") {
    writeTrackedSessionJobId(current.scopeKey, job.job_id);
    const lens = job.template_lens;
    const focusAreas = normalizeSelectedLifeAreas(job.focus_areas);
    updateRecordState(rec, {
      activeFocusAreas: focusAreas,
      activeLens: lens,
      cancelling: false,
      completedSuggestionId: null,
      dismissedJobId:
        current.dismissedJobId === job.job_id ? null : current.dismissedJobId,
      error: null,
      explicitTemplateSelected: lens !== "auto",
      job,
      phase: "running",
    });
    return;
  }

  if (job.status === "completed") {
    clearPollTimer(rec);
    const wasTracking =
      current.phase === "running" ||
      current.job?.job_id === job.job_id ||
      trackedJobId === job.job_id;
    const suggestionId =
      job.suggestion_id ?? overview.active_suggestion?.id ?? null;
    if (wasTracking) {
      writeTrackedSessionJobId(current.scopeKey, null);
      updateRecordState(rec, {
        cancelling: false,
        completedSeq: current.completedSeq + 1,
        completedSuggestionId: suggestionId,
        error: null,
        job,
        minimizedNotice: false,
        phase: current.dialogOpen ? "idle" : "ready",
      });
    }
    return;
  }

  if (job.status === "failed") {
    clearPollTimer(rec);
    const wasTracking =
      current.phase === "running" ||
      current.job?.job_id === job.job_id ||
      trackedJobId === job.job_id;
    if (wasTracking) {
      writeTrackedSessionJobId(current.scopeKey, null);
      updateRecordState(rec, {
        cancelling: false,
        completedSuggestionId: null,
        error: classifyCrewDiagnosisJobError(job.error_code, job.error_message),
        job,
        minimizedNotice: false,
        phase: "failed",
      });
    }
    return;
  }

  if (job.status === "cancelled") {
    clearPollTimer(rec);
    if (current.phase === "running" || trackedJobId === job.job_id) {
      writeTrackedSessionJobId(current.scopeKey, null);
      updateRecordState(rec, {
        cancelling: false,
        completedSuggestionId: null,
        error: null,
        job,
        minimizedNotice: false,
        phase: "idle",
      });
    }
  }
}

export function subscribeCrewDiagnosisScope(
  scopeKey: string,
  listener: () => void,
): () => void {
  getOrCreateRecord(scopeKey);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCrewDiagnosisSnapshot(
  scopeKey: string,
): CrewDiagnosisScopeState {
  return getOrCreateRecord(scopeKey).state;
}

export function useCrewDiagnosisState(
  scopeKey: string,
): CrewDiagnosisScopeState {
  return useSyncExternalStore(
    (listener) => subscribeCrewDiagnosisScope(scopeKey, listener),
    () => getCrewDiagnosisSnapshot(scopeKey),
    () => getCrewDiagnosisSnapshot(scopeKey),
  );
}

export function setCrewDialogOpen(scopeKey: string, open: boolean): void {
  const rec = getOrCreateRecord(scopeKey);
  if (rec.state.dialogOpen === open) return;
  if (open) {
    clearNoticeTimer(rec);
    const nextPhase = rec.state.phase === "ready" ? "idle" : rec.state.phase;
    updateRecordState(rec, {
      dialogOpen: true,
      minimizedNotice: false,
      phase: nextPhase,
    });
    return;
  }
  updateRecordState(rec, { dialogOpen: false });
}

export function markCrewMinimizedToBackground(scopeKey: string): void {
  const rec = getOrCreateRecord(scopeKey);
  clearNoticeTimer(rec);
  const showNotice = rec.state.phase === "running";
  updateRecordState(rec, {
    dialogOpen: false,
    minimizedNotice: showNotice,
  });
  if (showNotice) {
    rec.noticeTimer = setTimeout(() => {
      rec.noticeTimer = null;
      if (rec.state.minimizedNotice) {
        updateRecordState(rec, { minimizedNotice: false });
      }
    }, MINIMIZED_NOTICE_DURATION_MS);
  }
}

export function dismissCrewBackgroundPill(scopeKey: string): void {
  const rec = getOrCreateRecord(scopeKey);
  clearNoticeTimer(rec);
  const jobId = rec.state.job?.job_id ?? `terminal_${rec.state.revision}`;
  updateRecordState(rec, {
    dismissedJobId: jobId,
    minimizedNotice: false,
    ...(rec.state.phase === "ready" || rec.state.phase === "failed"
      ? { phase: "idle" as const }
      : {}),
  });
}

export function clearCrewDiagnosisError(scopeKey: string): void {
  const rec = getOrCreateRecord(scopeKey);
  if (!rec.state.error && rec.state.phase !== "failed") return;
  updateRecordState(rec, {
    error: null,
    phase: rec.state.phase === "failed" ? "idle" : rec.state.phase,
  });
}

export function hydrateCrewDiagnosisFromOverview(options: {
  readonly accountId: string | undefined;
  readonly adapter: CrewApiAdapter;
  readonly overview: CrewOverview | undefined;
  readonly queryClient: QueryClient;
  readonly tenantId: string;
}): void {
  const { accountId, adapter, overview, queryClient, tenantId } = options;
  if (!overview) return;
  const scopeKey = crewScopeKey(accountId, tenantId);
  const rec = getOrCreateRecord(scopeKey);
  rec.activeAdapter = adapter;
  rec.activeQueryClient = queryClient;
  rec.activeTenantId = tenantId;
  rec.activeAccountId = accountId;

  const wasRunning = rec.state.phase === "running";
  applyOverviewJobUpdate(rec, overview);
  if (
    rec.state.phase === "running" &&
    (!wasRunning || rec.pollTimer === null)
  ) {
    scheduleNextPoll(scopeKey, rec.runToken);
  }
}

export async function startCrewDiagnosis(
  options: StartCrewDiagnosisOptions,
): Promise<void> {
  const {
    accountId,
    adapter,
    focusAreas,
    focusPrompt,
    queryClient,
    reopenSuggestionId,
    templateLens,
    tenantId,
  } = options;
  const scopeKey = crewScopeKey(accountId, tenantId);
  const rec = getOrCreateRecord(scopeKey);
  clearPollTimer(rec);
  clearNoticeTimer(rec);

  rec.runToken += 1;
  const myToken = rec.runToken;
  rec.activeAdapter = adapter;
  rec.activeQueryClient = queryClient;
  rec.activeTenantId = tenantId;
  rec.activeAccountId = accountId;

  const lens: CrewTemplateLens = templateLens ?? "auto";
  const normalizedAreas =
    lens === "life_wheel" ? normalizeSelectedLifeAreas(focusAreas) : [];
  const nowIso = new Date().toISOString();
  const optimisticJob: CrewDiagnosisJob = {
    ...(normalizedAreas.length > 0
      ? { focus_areas: [...normalizedAreas] }
      : {}),
    job_id: `local_${myToken}`,
    stage: "collecting_evidence",
    started_at: nowIso,
    status: "running",
    ...(lens !== "auto" ? { template_ids: [lens] } : {}),
    template_lens: lens,
    updated_at: nowIso,
  };

  updateRecordState(rec, {
    activeFocusAreas: normalizedAreas,
    activeLens: lens,
    cancelling: false,
    completedSuggestionId: null,
    dismissedJobId: null,
    error: null,
    explicitTemplateSelected: lens !== "auto",
    job: optimisticJob,
    minimizedNotice: false,
    phase: "running",
  });

  const payload = {
    ...(normalizedAreas.length > 0
      ? { focus_areas: [...normalizedAreas] }
      : {}),
    ...(focusPrompt ? { focus_prompt: focusPrompt } : {}),
    ...(reopenSuggestionId ? { reopen_suggestion_id: reopenSuggestionId } : {}),
    template_lens: lens,
  };

  try {
    const started = adapter.startDiagnosis
      ? await adapter.startDiagnosis(tenantId, payload)
      : {
          kind: "completed" as const,
          response: await adapter.diagnose(tenantId, payload),
        };

    if (rec.runToken !== myToken) return;

    if (started.kind === "accepted") {
      const serverJob = started.response.diagnosis_job;
      writeTrackedSessionJobId(scopeKey, serverJob.job_id);
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) =>
          current
            ? {
                ...current,
                crew_state_version: started.response.crew_state_version,
                diagnosis_job: serverJob,
              }
            : current,
      );
      if (serverJob.status === "running") {
        updateRecordState(rec, {
          cancelling: false,
          error: null,
          job: serverJob,
          phase: "running",
        });
        scheduleNextPoll(scopeKey, myToken);
        return;
      }
      // Server returned an already-terminal job; fetch overview to hydrate suggestion.
      const freshOverview = await adapter.getOverview(tenantId);
      if (rec.runToken !== myToken) return;
      queryClient.setQueryData<CrewOverview>(
        crewOverviewQueryKey(tenantId, accountId),
        freshOverview,
      );
      applyOverviewJobUpdate(rec, freshOverview, myToken);
      return;
    }

    // Synchronous completion (legacy TeamHub fallback or test adapter returning CrewDiagnoseResponse).
    const res = started.response;
    writeTrackedSessionJobId(scopeKey, null);
    const completedJob: CrewDiagnosisJob = {
      ...optimisticJob,
      stage: "saving_suggestion",
      status: "completed",
      suggestion_id: res.suggestion.id,
      updated_at: new Date().toISOString(),
    };
    queryClient.setQueryData<CrewOverview | undefined>(
      crewOverviewQueryKey(tenantId, accountId),
      (current) =>
        current
          ? {
              ...current,
              active_suggestion: res.suggestion,
              crew_state_version: res.crew_state_version,
              diagnosis_job: completedJob,
            }
          : current,
    );
    updateRecordState(rec, {
      cancelling: false,
      completedSeq: rec.state.completedSeq + 1,
      completedSuggestionId: res.suggestion.id,
      error: null,
      job: completedJob,
      minimizedNotice: false,
      phase: rec.state.dialogOpen ? "idle" : "ready",
    });
  } catch (error) {
    if (rec.runToken !== myToken) return;
    writeTrackedSessionJobId(scopeKey, null);
    const classified = classifyCrewError(error);
    if (classified.kind === "diagnosis_cancelled") {
      updateRecordState(rec, {
        cancelling: false,
        error: null,
        minimizedNotice: false,
        phase: "idle",
      });
      return;
    }
    const failedJob: CrewDiagnosisJob = {
      ...optimisticJob,
      ...(classified.code ? { error_code: classified.code } : {}),
      ...(classified.message ? { error_message: classified.message } : {}),
      status: "failed",
      updated_at: new Date().toISOString(),
    };
    updateRecordState(rec, {
      cancelling: false,
      completedSuggestionId: null,
      error: classified,
      job: failedJob,
      minimizedNotice: false,
      phase: "failed",
    });
  }
}

export async function cancelCrewDiagnosis(
  options: CancelCrewDiagnosisOptions,
): Promise<void> {
  const { accountId, adapter, queryClient, tenantId } = options;
  const scopeKey = crewScopeKey(accountId, tenantId);
  const rec = getOrCreateRecord(scopeKey);
  const currentJobId = rec.state.job?.job_id;

  clearPollTimer(rec);
  clearNoticeTimer(rec);
  rec.runToken += 1;
  const cancelToken = rec.runToken;
  writeTrackedSessionJobId(scopeKey, null);

  updateRecordState(rec, {
    cancelling: true,
    error: null,
    minimizedNotice: false,
  });

  try {
    if (adapter.cancelDiagnosis) {
      const serverJobId =
        currentJobId && !currentJobId.startsWith("local_")
          ? currentJobId
          : undefined;
      const res = await adapter.cancelDiagnosis(
        tenantId,
        serverJobId ? { job_id: serverJobId } : {},
      );
      if (rec.runToken !== cancelToken) return;
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) =>
          current
            ? {
                ...current,
                diagnosis_job: res.diagnosis_job ?? undefined,
              }
            : current,
      );
    }
  } catch {
    // Even if cancel request fails transiently, unblock the user cleanly and let next overview reconcile.
  } finally {
    if (rec.runToken === cancelToken) {
      updateRecordState(rec, {
        cancelling: false,
        completedSuggestionId: null,
        error: null,
        job: null,
        minimizedNotice: false,
        phase: "idle",
      });
    }
  }
}

export function stopCrewDiagnosisScopePolling(scopeKey: string): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  clearPollTimer(rec);
  clearNoticeTimer(rec);
  rec.runToken += 1;
}

/**
 * Clears local diagnosis controller state and invalidates in-flight promises
 * for a scope when the user switches account or tenant, preventing cross-scope
 * leakage or stale bounce errors while fresh server state still rehydrates on
 * return via `GET /crew/overview`.
 */
export function resetCrewDiagnosisScope(scopeKey: string): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  clearPollTimer(rec);
  clearNoticeTimer(rec);
  rec.runToken += 1;
  rec.state = createEmptyState(scopeKey);
  records.delete(scopeKey);
  emit();
}

export function setCrewDiagnosisPollIntervalForTests(ms: number): void {
  pollIntervalMs = ms;
}

export function resetCrewDiagnosisStoreForTests(): void {
  for (const rec of records.values()) {
    clearPollTimer(rec);
    clearNoticeTimer(rec);
  }
  records.clear();
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  emit();
}

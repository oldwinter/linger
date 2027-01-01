import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

const VOICE_MODEL_DOWNLOAD_POLL_MS = 1_500;
let voiceModelDownloadPollMsForTest: number | null = null;

export function getVoiceModelDownloadPollMs(
  defaultMs = VOICE_MODEL_DOWNLOAD_POLL_MS,
): number {
  return import.meta.env.MODE === "test" &&
    voiceModelDownloadPollMsForTest !== null
    ? voiceModelDownloadPollMsForTest
    : defaultMs;
}

export function setVoiceModelDownloadPollMsForTest(ms: number | null): void {
  voiceModelDownloadPollMsForTest = ms;
}

if (import.meta.env.MODE === "test") {
  (globalThis as { [key: symbol]: Set<() => void> | undefined })[
    Symbol.for("linger.test.resetRegistry")
  ]?.add(() => {
    voiceModelDownloadPollMsForTest = null;
  });
}
// A Computer that accepted an action but never reports its effect stops
// holding the row's pending state after this long.
const VOICE_MODEL_UNREPORTED_ACTION_LIMIT_MS = 60_000;

interface VoiceModelRowSnapshot {
  readonly error?: { readonly message?: string | null } | null;
  readonly id: string;
  readonly state: string;
}

export interface VoiceModelLibraryView {
  readonly models: readonly VoiceModelRowSnapshot[];
  readonly observed_at?: string | null;
}

export interface RequestedVoiceModelSnapshot {
  readonly modelError: string | undefined;
  readonly modelState: string | undefined;
  readonly observedAt: string | undefined;
}

interface PendingVoiceModelAction<TAction extends string> {
  readonly action: TAction;
  readonly seq: number;
}

/**
 * A library action TeamHub accepted, paired with the snapshot shown when it was
 * requested. Until the Computer reports a newer snapshot or the model's state
 * moves, the row keeps its pending state and the list polls instead of waiting
 * for a realtime hint, which a hidden or reconnecting page may never receive.
 * The state check covers a report landing within the same observed_at second.
 * A download waits for the model itself to move: the Computer may report
 * snapshots before its download job starts, and those must not flip the row
 * back to Not downloaded.
 */
interface AcceptedVoiceModelAction<TAction extends string> {
  readonly action: TAction;
  readonly computerId: string;
  readonly expiresAt: number;
  readonly modelId: string;
  readonly requestedFrom: RequestedVoiceModelSnapshot;
  readonly seq: number;
  /** The Computer missed the answer deadline; say so if nothing moves. */
  readonly unconfirmed?: boolean;
}

export function voiceModelRowKey(computerId: string, modelId: string): string {
  return `${computerId}\0${modelId}`;
}

export interface VoiceDeleteLockToken {
  readonly computerId: string;
  readonly modelId: string;
  readonly seq: number;
  readonly tenantId: string;
}

/**
 * Synchronous `useRef` write lock for destructive Confirm Delete dialogs in
 * ASR and TTS settings. Prevents same-tick double-clicks from dispatching
 * duplicate `action: "remove"` POSTs before React commits `setDeleteTarget(null)`,
 * while fencing lock release across unmount and `[computerId, tenantId]` switches.
 */
export function useVoiceDeleteConfirmLock(
  tenantId: string,
  computerId: string | undefined,
) {
  const inFlightRef = useRef<VoiceDeleteLockToken | null>(null);
  const seqRef = useRef(0);
  const scopeRef = useRef(`${tenantId}\0${computerId ?? ""}`);

  useEffect(() => {
    return () => {
      seqRef.current += 1;
      inFlightRef.current = null;
    };
  }, []);

  useEffect(() => {
    const scope = `${tenantId}\0${computerId ?? ""}`;
    if (scopeRef.current !== scope) {
      scopeRef.current = scope;
      seqRef.current += 1;
      inFlightRef.current = null;
    }
  }, [computerId, tenantId]);

  function tryAcquireDelete(
    targetTenantId: string,
    targetComputerId: string,
    modelId: string,
  ): VoiceDeleteLockToken | null {
    if (!targetTenantId || !targetComputerId || !modelId) return null;
    const targetScope = `${targetTenantId}\0${targetComputerId}`;
    if (scopeRef.current !== targetScope) {
      scopeRef.current = targetScope;
      seqRef.current += 1;
      inFlightRef.current = null;
    }
    if (inFlightRef.current !== null) return null;
    const token: VoiceDeleteLockToken = {
      computerId: targetComputerId,
      modelId,
      seq: ++seqRef.current,
      tenantId: targetTenantId,
    };
    inFlightRef.current = token;
    return token;
  }

  function releaseDelete(seq: number | undefined): void {
    if (seq === undefined) return;
    if (inFlightRef.current?.seq === seq && seqRef.current === seq) {
      inFlightRef.current = null;
    }
  }

  return {
    releaseDelete,
    tryAcquireDelete,
  };
}

export function setScopedErrorEntry(
  current: Record<string, string>,
  targetComputerId: string,
  message: string,
): Record<string, string> {
  if (!targetComputerId || current[targetComputerId] === message) {
    return current;
  }
  return { ...current, [targetComputerId]: message };
}

export function clearScopedErrorEntry(
  current: Record<string, string>,
  targetComputerId: string,
): Record<string, string> {
  if (!targetComputerId || !(targetComputerId in current)) return current;
  const { [targetComputerId]: _cleared, ...rest } = current;
  return rest;
}

export function incrementScopedCounter(
  current: Record<string, number>,
  targetComputerId: string,
): Record<string, number> {
  if (!targetComputerId) return current;
  return {
    ...current,
    [targetComputerId]: (current[targetComputerId] ?? 0) + 1,
  };
}

export function decrementScopedCounter(
  current: Record<string, number>,
  targetComputerId: string,
): Record<string, number> {
  if (!targetComputerId) return current;
  const remaining = (current[targetComputerId] ?? 0) - 1;
  if (remaining > 0) return { ...current, [targetComputerId]: remaining };
  if (!(targetComputerId in current)) return current;
  const { [targetComputerId]: _done, ...rest } = current;
  return rest;
}

// Warm an idle selection once. Repeated snapshots and idle unloading must
// not keep the worker resident while Settings stays open.
export function useVoiceModelPrewarm(
  computerId: string | undefined,
  model: VoiceModelRowSnapshot | undefined,
  load: (computerId: string, modelId: string) => Promise<unknown>,
) {
  const warmed = useRef<string | null>(null);
  const prewarm = useEffectEvent(load);
  const modelId = model?.id;
  const idle = model?.state === "idle" && !model.error;
  useEffect(() => {
    if (!computerId || !modelId) {
      warmed.current = null;
      return;
    }
    const key = voiceModelRowKey(computerId, modelId);
    if (!idle || warmed.current === key) return;
    warmed.current = key;
    void prewarm(computerId, modelId).catch(() => undefined);
  }, [computerId, idle, modelId]);
}

export function requestedVoiceModelSnapshot(
  view: VoiceModelLibraryView | undefined,
  modelId: string | undefined,
): RequestedVoiceModelSnapshot {
  const models = Array.isArray(view?.models) ? view.models : [];
  const model = models.find((item) => item?.id === modelId);
  return {
    modelError: model?.error?.message ?? undefined,
    modelState: model?.state,
    observedAt: view?.observed_at ?? undefined,
  };
}

function isUnreportedVoiceModelAction(
  accepted: AcceptedVoiceModelAction<string>,
  view: VoiceModelLibraryView | undefined,
): boolean {
  const now = requestedVoiceModelSnapshot(view, accepted.modelId);
  const unmoved =
    now.modelState === accepted.requestedFrom.modelState &&
    now.modelError === accepted.requestedFrom.modelError;
  if (accepted.action === "download") return unmoved;
  return unmoved && now.observedAt === accepted.requestedFrom.observedAt;
}

/** Every row on the current Computer still waiting for its action's effect. */
function unreportedVoiceModelActions<TAction extends string>(
  acceptedByModel: Record<string, AcceptedVoiceModelAction<TAction>>,
  computerId: string | undefined,
  view: VoiceModelLibraryView | undefined,
): AcceptedVoiceModelAction<TAction>[] {
  if (!computerId) return [];
  return Object.values(acceptedByModel).filter(
    (accepted) =>
      accepted.computerId === computerId &&
      isUnreportedVoiceModelAction(accepted, view),
  );
}

export interface UseVoiceModelActionStateOptions {
  readonly computerId: string | undefined;
  readonly getLatestView: (
    targetComputerId: string,
  ) => VoiceModelLibraryView | undefined;
  readonly onUnconfirmedTimeout: (targetComputerId: string) => void;
}

/**
 * Shared per-(computer, model) pending, accepted, monotonic sequence, and
 * earliest-deadline expiry state machine for local speech and local TTS model
 * libraries.
 */
export function useVoiceModelActionState<
  TPendingAction extends string,
  TAcceptedAction extends TPendingAction = TPendingAction,
>({
  computerId,
  getLatestView,
  onUnconfirmedTimeout,
}: UseVoiceModelActionStateOptions) {
  // Keyed by Computer and model so one row settling or switching Computers
  // never clears or bleeds another row's pending or unreported state.
  const [pendingByModel, setPendingByModel] = useState<
    Record<string, PendingVoiceModelAction<TPendingAction>>
  >({});
  const [acceptedByModel, setAcceptedByModel] = useState<
    Record<string, AcceptedVoiceModelAction<TAcceptedAction>>
  >({});
  // Monotonic per-row mutation sequence so out-of-order responses from an
  // earlier action never overwrite or fail a newer action on the same row.
  const latestRowSeqRef = useRef<Map<string, number>>(new Map());

  // Reserve the row before React Query schedules onMutate. A cancel can still
  // supersede an in-flight download without unlocking a second download.
  const downloadingRef = useRef(new Set<string>());

  function tryStartDownload(targetComputerId: string, modelId: string) {
    const key = voiceModelRowKey(targetComputerId, modelId);
    if (downloadingRef.current.has(key)) return false;
    downloadingRef.current.add(key);
    return true;
  }

  const onExpiryTimer = useEffectEvent(
    (
      entries: readonly AcceptedVoiceModelAction<TAcceptedAction>[],
      nextExpiry: number,
    ) => {
      const cutoff = Math.max(Date.now(), nextExpiry);
      const expired = entries.filter((entry) => entry.expiresAt <= cutoff);
      setAcceptedByModel((current) => {
        let changed = false;
        let next = current;
        for (const entry of expired) {
          const key = voiceModelRowKey(entry.computerId, entry.modelId);
          if (current[key] !== entry) continue;
          if (!changed) {
            next = { ...current };
            changed = true;
          }
          delete next[key];
        }
        return changed ? next : current;
      });
      if (!computerId) return;
      const activeUnconfirmed = expired.filter(
        (entry) =>
          entry.unconfirmed &&
          entry.computerId === computerId &&
          latestRowSeqRef.current.get(
            voiceModelRowKey(entry.computerId, entry.modelId),
          ) === entry.seq,
      );
      if (!activeUnconfirmed.length) return;
      // Only inspect the actively polled Computer's cache; an inactive
      // Computer's cache is frozen while viewing another Computer.
      const latest = getLatestView(computerId);
      const hasUnconfirmed = activeUnconfirmed.some((entry) =>
        isUnreportedVoiceModelAction(entry, latest),
      );
      if (hasUnconfirmed) {
        onUnconfirmedTimeout(computerId);
      }
    },
  );

  // Track the earliest per-row deadline with a single timer so accepting a
  // later row never extends an earlier row's window.
  useEffect(() => {
    const entries = Object.values(acceptedByModel);
    if (!entries.length) return;
    const nextExpiry = Math.min(...entries.map((entry) => entry.expiresAt));
    const timer = setTimeout(
      () => onExpiryTimer(entries, nextExpiry),
      Math.max(0, nextExpiry - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [acceptedByModel]);

  function beginAction(
    targetComputerId: string,
    modelId: string,
    action: TPendingAction,
  ): number {
    const rowKey = voiceModelRowKey(targetComputerId, modelId);
    const seq = (latestRowSeqRef.current.get(rowKey) ?? 0) + 1;
    latestRowSeqRef.current.set(rowKey, seq);
    setPendingByModel((pending) => ({
      ...pending,
      [rowKey]: { action, seq },
    }));
    return seq;
  }

  function isLatestSeq(
    targetComputerId: string,
    modelId: string,
    seq: number | undefined,
  ): boolean {
    const rowKey = voiceModelRowKey(targetComputerId, modelId);
    return seq !== undefined && latestRowSeqRef.current.get(rowKey) === seq;
  }

  function recordAccepted({
    action,
    computerId: targetComputerId,
    modelId,
    requestedFrom,
    seq,
    unconfirmed,
  }: {
    readonly action: TAcceptedAction;
    readonly computerId: string;
    readonly modelId: string;
    readonly requestedFrom: RequestedVoiceModelSnapshot;
    readonly seq: number | undefined;
    readonly unconfirmed?: boolean;
  }): void {
    if (!isLatestSeq(targetComputerId, modelId, seq) || seq === undefined) {
      return;
    }
    const rowKey = voiceModelRowKey(targetComputerId, modelId);
    setAcceptedByModel((accepted) => ({
      ...accepted,
      [rowKey]: {
        action,
        computerId: targetComputerId,
        expiresAt: Date.now() + VOICE_MODEL_UNREPORTED_ACTION_LIMIT_MS,
        modelId,
        requestedFrom,
        seq,
        ...(unconfirmed ? { unconfirmed: true } : {}),
      },
    }));
  }

  function clearPending(
    targetComputerId: string,
    modelId: string,
    seq: number | undefined,
    action?: TPendingAction,
  ): void {
    const rowKey = voiceModelRowKey(targetComputerId, modelId);
    if (action === "download") downloadingRef.current.delete(rowKey);
    setPendingByModel((pending) => {
      if (pending[rowKey]?.seq !== seq) return pending;
      const { [rowKey]: _settled, ...rest } = pending;
      return rest;
    });
  }

  function getRowPendingAction(
    modelId: string,
    view: VoiceModelLibraryView | undefined,
  ): TPendingAction | undefined {
    if (!computerId) return undefined;
    const rowKey = voiceModelRowKey(computerId, modelId);
    const pending = pendingByModel[rowKey];
    if (pending) return pending.action;
    const accepted = acceptedByModel[rowKey];
    if (accepted && isUnreportedVoiceModelAction(accepted, view)) {
      return accepted.action;
    }
    return undefined;
  }

  function pollInterval(
    view: VoiceModelLibraryView | undefined,
  ): number | false {
    const intervalMs =
      import.meta.env.MODE === "test" &&
      voiceModelDownloadPollMsForTest !== null
        ? voiceModelDownloadPollMsForTest
        : VOICE_MODEL_DOWNLOAD_POLL_MS;
    if (
      unreportedVoiceModelActions(acceptedByModel, computerId, view).length > 0
    ) {
      return intervalMs;
    }
    if (
      Array.isArray(view?.models) &&
      view.models.some(
        (model) => model?.state === "downloading" || model?.state === "loading",
      )
    ) {
      return intervalMs;
    }
    return false;
  }

  const clearConfirmed = useCallback(
    (view: VoiceModelLibraryView | undefined): void => {
      if (!computerId || !view) return;
      setAcceptedByModel((current) => {
        let changed = false;
        let next = current;
        for (const [key, entry] of Object.entries(current)) {
          if (entry.computerId !== computerId) continue;
          if (isUnreportedVoiceModelAction(entry, view)) continue;
          if (!changed) {
            next = { ...current };
            changed = true;
          }
          delete next[key];
        }
        return changed ? next : current;
      });
    },
    [computerId],
  );

  return {
    beginAction,
    clearConfirmed,
    clearPending,
    getRowPendingAction,
    isLatestSeq,
    pollInterval,
    recordAccepted,
    tryStartDownload,
  };
}

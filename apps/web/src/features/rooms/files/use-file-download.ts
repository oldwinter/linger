import { useCallback, useLayoutEffect, useRef, useState } from "react";

import type { TeamHubArtifactDownloadProgress } from "@/features/teamhub/teamhub-types";

import { triggerArtifactDownload } from "./artifact-preview-loader";

export type FileDownloadStatus =
  | "idle"
  | "preparing"
  | "downloading"
  | "done"
  | "error";

export interface FileDownloadState {
  errorMessage?: string;
  justCompleted: boolean;
  loadedBytes: number;
  percent?: number;
  status: FileDownloadStatus;
  totalBytes?: number;
}

export const IDLE_FILE_DOWNLOAD_STATE: FileDownloadState = {
  justCompleted: false,
  loadedBytes: 0,
  status: "idle",
};

const COMPLETION_BAR_DURATION_MS = 900;
const PROGRESS_UPDATE_INTERVAL_MS = 48;

export interface FileDownloadRequestOptions {
  onProgress: (progress: TeamHubArtifactDownloadProgress) => void;
  signal: AbortSignal;
}

export interface UseFileDownloadResult {
  cancel?: () => void;
  start?: () => void;
  state: FileDownloadState;
}

interface ScopedDownloadState {
  key: string | undefined;
  state: FileDownloadState;
}

interface ActiveTransfer {
  controller: AbortController;
  key: string | undefined;
}

/**
 * Manages a bounded file download with streaming progress, cancellation,
 * completion feedback, and error recovery.
 */
export function useFileDownload({
  download,
  filename,
  resetKey,
  sizeBytes,
}: {
  /** Fetches the file Blob while reporting progress. Absent disables downloading. */
  download?: (options: FileDownloadRequestOptions) => Promise<Blob>;
  filename: string;
  /** Resets and aborts any active transfer when the target resource identity changes. */
  resetKey?: string;
  /** Verified fixed byte size when known ahead of time. */
  sizeBytes?: number;
}): UseFileDownloadResult {
  const enabled = Boolean(download);
  const [scoped, setScoped] = useState<ScopedDownloadState>({
    key: resetKey,
    state: IDLE_FILE_DOWNLOAD_STATE,
  });
  const activeTransferRef = useRef<ActiveTransfer | null>(null);
  const timerKeyRef = useRef<string | undefined>(resetKey);
  const completionTimerRef = useRef<number | null>(null);
  const throttleTimerRef = useRef<number | null>(null);
  const pendingProgressRef = useRef<FileDownloadState | null>(null);
  const lastProgressEmitRef = useRef(0);
  const lastPercentRef = useRef<number | undefined>(undefined);
  const lastPhaseRef = useRef<FileDownloadStatus>("idle");

  const clearTimers = useCallback(() => {
    if (completionTimerRef.current !== null) {
      window.clearTimeout(completionTimerRef.current);
      completionTimerRef.current = null;
    }
    if (throttleTimerRef.current !== null) {
      window.clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
    pendingProgressRef.current = null;
  }, []);

  // Abort only when downloading is disabled (never when transitioning
  // false -> true, where a click may start a transfer before passive effects
  // from the prior disabled render flush).
  useLayoutEffect(() => {
    if (enabled) return;
    const active = activeTransferRef.current;
    activeTransferRef.current = null;
    clearTimers();
    active?.controller.abort();
    setScoped((current) =>
      current.state === IDLE_FILE_DOWNLOAD_STATE
        ? current
        : { key: undefined, state: IDLE_FILE_DOWNLOAD_STATE },
    );
  }, [clearTimers, enabled]);

  // Abort any in-flight transfer or pending timers that belong to a previous
  // resource key, without disturbing a transfer already started for `resetKey`.
  useLayoutEffect(() => {
    const active = activeTransferRef.current;
    if (active && active.key !== resetKey) {
      activeTransferRef.current = null;
      clearTimers();
      active.controller.abort();
      setScoped((current) =>
        current.key === resetKey
          ? current
          : { key: resetKey, state: IDLE_FILE_DOWNLOAD_STATE },
      );
    } else if (timerKeyRef.current !== resetKey) {
      clearTimers();
    }
    timerKeyRef.current = resetKey;
  }, [clearTimers, resetKey]);

  // Abort any active transfer and clear timers on unmount only.
  useLayoutEffect(() => {
    return () => {
      const active = activeTransferRef.current;
      activeTransferRef.current = null;
      clearTimers();
      active?.controller.abort();
    };
  }, [clearTimers]);

  const cancel = useCallback(() => {
    const active = activeTransferRef.current;
    activeTransferRef.current = null;
    clearTimers();
    active?.controller.abort();
    setScoped({ key: resetKey, state: IDLE_FILE_DOWNLOAD_STATE });
  }, [clearTimers, resetKey]);

  const start = useCallback(() => {
    if (!download) return;
    const existing = activeTransferRef.current;
    if (existing) {
      if (existing.key === resetKey) return;
      // A transfer from a prior resetKey whose passive cleanup has not flushed yet.
      activeTransferRef.current = null;
      clearTimers();
      existing.controller.abort();
    }

    clearTimers();
    const controller = new AbortController();
    const capturedKey = resetKey;
    const transfer: ActiveTransfer = { controller, key: capturedKey };
    activeTransferRef.current = transfer;
    timerKeyRef.current = capturedKey;
    const capturedFilename = filename;
    const knownTotal =
      sizeBytes !== undefined && sizeBytes > 0 ? sizeBytes : undefined;
    lastProgressEmitRef.current = 0;
    lastPercentRef.current = undefined;
    lastPhaseRef.current = "downloading";
    setScoped({
      key: capturedKey,
      state: {
        justCompleted: false,
        loadedBytes: 0,
        percent: undefined,
        status: "downloading",
        totalBytes: knownTotal,
      },
    });

    const isCurrent = () =>
      activeTransferRef.current === transfer && !controller.signal.aborted;

    const commitProgress = (nextState: FileDownloadState, now: number) => {
      if (!isCurrent()) return;
      if (throttleTimerRef.current !== null) {
        window.clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      pendingProgressRef.current = null;
      lastProgressEmitRef.current = now;
      lastPercentRef.current = nextState.percent;
      lastPhaseRef.current = nextState.status;
      setScoped({ key: capturedKey, state: nextState });
    };

    const handleProgress = (progress: TeamHubArtifactDownloadProgress) => {
      if (!isCurrent()) return;
      const totalBytes =
        progress.totalBytes !== undefined && progress.totalBytes > 0
          ? progress.totalBytes
          : knownTotal;
      const percent =
        progress.phase === "downloading" &&
        totalBytes !== undefined &&
        totalBytes > 0
          ? Math.min(100, Math.round((progress.loadedBytes / totalBytes) * 100))
          : undefined;
      const nextState: FileDownloadState = {
        justCompleted: false,
        loadedBytes: progress.loadedBytes,
        percent,
        status: progress.phase,
        totalBytes,
      };
      const now = Date.now();
      const phaseChanged = progress.phase !== lastPhaseRef.current;
      const percentChanged = percent !== lastPercentRef.current;
      const elapsed = now - lastProgressEmitRef.current;
      if (
        phaseChanged ||
        percentChanged ||
        elapsed < 0 ||
        elapsed >= PROGRESS_UPDATE_INTERVAL_MS
      ) {
        commitProgress(nextState, now);
        return;
      }
      pendingProgressRef.current = nextState;
      if (throttleTimerRef.current === null) {
        throttleTimerRef.current = window.setTimeout(() => {
          throttleTimerRef.current = null;
          const pending = pendingProgressRef.current;
          if (pending) {
            commitProgress(pending, Date.now());
          }
        }, PROGRESS_UPDATE_INTERVAL_MS - elapsed);
      }
    };

    void (async () => {
      try {
        const blob = await download({
          onProgress: handleProgress,
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        clearTimers();
        triggerArtifactDownload(blob, safeDownloadFilename(capturedFilename));
        if (!isCurrent()) return;
        activeTransferRef.current = null;
        setScoped({
          key: capturedKey,
          state: {
            justCompleted: true,
            loadedBytes: blob.size,
            percent: 100,
            status: "done",
            totalBytes: blob.size,
          },
        });
        completionTimerRef.current = window.setTimeout(() => {
          completionTimerRef.current = null;
          setScoped((current) =>
            current.key === capturedKey && current.state.status === "done"
              ? {
                  key: current.key,
                  state: { ...current.state, justCompleted: false },
                }
              : current,
          );
        }, COMPLETION_BAR_DURATION_MS);
      } catch (error: unknown) {
        if (!isCurrent()) return;
        clearTimers();
        activeTransferRef.current = null;
        setScoped({
          key: capturedKey,
          state: {
            errorMessage: error instanceof Error ? error.message : undefined,
            justCompleted: false,
            loadedBytes: 0,
            status: "error",
            totalBytes: knownTotal,
          },
        });
      }
    })();
  }, [clearTimers, download, filename, resetKey, sizeBytes]);

  if (!enabled) {
    return {
      cancel: undefined,
      start: undefined,
      state: IDLE_FILE_DOWNLOAD_STATE,
    };
  }
  const state =
    scoped.key === resetKey ? scoped.state : IDLE_FILE_DOWNLOAD_STATE;
  return { cancel, start, state };
}

export function safeDownloadFilename(filename: string) {
  return filename.replaceAll(/[\\/:*?"<>|]/g, "-");
}

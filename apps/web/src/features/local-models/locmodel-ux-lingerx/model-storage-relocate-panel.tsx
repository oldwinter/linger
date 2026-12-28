import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { dismissToast, showToast } from "@/components/ui/toast-store";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { useDesktopComputer } from "@/features/local-computer/desktop-computer";

import { useCheckupInterfaceMode } from "../health-checkup/checkup-command-copy";
import { formatGigabytes } from "../local-models-rules";
import {
  getDesktopModelStorageApi,
  hasDesktopModelStorageApi,
  type DesktopModelStorageApi,
  type ModelRelocatePreflight,
  type ModelRelocationStatus,
  type ModelStorageSnapshot,
} from "./model-storage-client";
import { localModelsUxMessages as ux } from "./local-models-ux.messages";

const ACTIVE_PHASES = new Set([
  "copying",
  "verifying",
  "switching",
  "cleaning",
]);

function relocationPercent(status: ModelRelocationStatus): number {
  if (status.bytesTotal > 0) {
    return Math.min(
      100,
      Math.round((status.bytesCopied / status.bytesTotal) * 100),
    );
  }
  if (status.filesTotal > 0) {
    return Math.min(
      100,
      Math.round((status.filesCopied / status.filesTotal) * 100),
    );
  }
  return 0;
}

type FlowStep =
  | { readonly kind: "idle" }
  | { readonly kind: "manualPath" }
  | {
      readonly kind: "preview";
      readonly preflight: ModelRelocatePreflight;
      readonly pickedDir: string;
    }
  | { readonly kind: "running" };

export interface ModelMoveDetailsScope {
  /** Also changes in redacted views, where stale notices are still misleading. */
  readonly id: string;
  readonly allowed: boolean;
}

/**
 * One-click local models folder relocation: current footprint, native
 * folder picking on Desktop (manual path fallback), a preflight preview,
 * live progress with cancel, and plain-language outcomes. Raw filesystem
 * paths stay in Engineering Mode only.
 */
export function ModelStorageRelocateCard({
  apiOverride,
  computerId,
  detailsScope,
  embedded = false,
  isLocalDesktop,
}: {
  /** Test override; undefined detects the Desktop bridge on window. */
  readonly apiOverride?: DesktopModelStorageApi | null;
  /** The computer being viewed; undefined in local-desktop surfaces. */
  readonly computerId?: string;
  readonly detailsScope?: ModelMoveDetailsScope;
  /** When mounted inside a parent dialog, omit duplicate outer card borders and nested modals. */
  readonly embedded?: boolean;
  /** Explicit local-desktop verdict; undefined derives it (see below). */
  readonly isLocalDesktop?: boolean;
}) {
  const mode = useCheckupInterfaceMode();
  const desktop = useDesktopComputer();
  const api =
    apiOverride === undefined ? getDesktopModelStorageApi() : apiOverride;
  // The local bridge only ever acts on this Desktop's daemon. When a viewed
  // computer is named, require a verified identity match; the standalone
  // storage surface (no computer named) requires an enrolled local Desktop.
  const verifiedLocal =
    isLocalDesktop ??
    (computerId !== undefined
      ? Boolean(
          desktop?.status?.computerId &&
          desktop.status.computerId === computerId,
        )
      : apiOverride !== undefined
        ? apiOverride !== null
        : Boolean(desktop?.status?.computerId));
  const bridgePresent = hasDesktopModelStorageApi(api ?? undefined);
  const canUse = verifiedLocal && bridgePresent;
  const localId = desktop?.status?.computerId;
  const allowDetails = Boolean(
    canUse &&
    detailsScope?.allowed &&
    localId &&
    (computerId === undefined || computerId === localId) &&
    mode?.simple === false &&
    (mode.layoutPolicy === undefined ||
      mode.layoutPolicy.showModelEngineeringTelemetry),
  );
  // Reset the entire view synchronously, including pending reads, on a
  // bridge replacement or a change to the viewer, device or display scope.
  const [source, setSource] = useState({ api, version: 0 });
  if (source.api !== api) {
    setSource({ api, version: source.version + 1 });
  }
  return (
    <RelocationView
      key={JSON.stringify([
        source.version,
        detailsScope?.id,
        detailsScope?.allowed,
        mode?.simple,
        mode?.layoutPolicy?.showModelEngineeringTelemetry,
        localId,
        computerId,
        canUse,
        allowDetails,
      ])}
      api={api}
      bridgePresent={bridgePresent}
      canUse={canUse}
      embedded={embedded}
      isSimple={!allowDetails}
    />
  );
}

function RelocationView({
  api,
  bridgePresent,
  canUse,
  embedded,
  isSimple,
}: {
  readonly api?: DesktopModelStorageApi | null;
  readonly bridgePresent: boolean;
  readonly canUse: boolean;
  readonly embedded: boolean;
  readonly isSimple: boolean;
}) {
  const t = useT();
  const [snapshot, setSnapshot] = useState<ModelStorageSnapshot | null>(null);
  // The daemon replaces its only status on retry. Keep the last notice
  // while this card is open, without persisting paths in browser storage.
  const [moveDetails, setMoveDetails] = useState<ModelRelocationStatus>();
  const [step, setStep] = useState<FlowStep>({ kind: "idle" });
  const [manualPath, setManualPath] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const pollRef = useRef<number | undefined>(undefined);
  const moveToast = useRef<string | undefined>(undefined);
  const actionInFlightRef = useRef(false);
  const pickFolderInFlightRef = useRef(false);
  const cancelInFlightRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!canUse || !api?.getModelStorage) return;
    const res = await api.getModelStorage();
    if (res.ok) {
      setSnapshot(res.data);
      const status = res.data.relocation;
      if (
        (status.phase === "cancelled" ||
          status.phase === "failed" ||
          status.phase === "done") &&
        (status.warning || status.errorMessage)
      ) {
        setMoveDetails(status);
      }
      return res.data;
    }
    return undefined;
  }, [api, canUse]);

  useEffect(() => {
    void refresh();
    return () => {
      if (moveToast.current) dismissToast(moveToast.current);
    };
  }, [refresh]);

  const relocation = snapshot?.relocation;
  const running =
    step.kind === "running" ||
    (relocation !== undefined && ACTIVE_PHASES.has(relocation.phase));

  useEffect(() => {
    if (!canUse || !running || !api?.getModelStorage) return;
    let active = true;
    pollRef.current = window.setInterval(() => {
      void (async () => {
        const fresh = await refresh();
        if (!active || !fresh) return;
        const phase = fresh.relocation.phase;
        if (phase === "done") {
          window.clearInterval(pollRef.current);
          setStep({ kind: "idle" });
          moveToast.current = showToast({
            message: t(ux.storageModelsDoneToast),
            tone: "success",
          });
        } else if (phase === "failed" || phase === "cancelled") {
          window.clearInterval(pollRef.current);
          setStep({ kind: "idle" });
          moveToast.current = showToast({
            message: t(
              phase === "cancelled"
                ? ux.storageModelsCancelled
                : ux.storageModelsFailedToast,
            ),
            tone: phase === "cancelled" ? "neutral" : "danger",
          });
        }
      })();
    }, 800);
    return () => {
      active = false;
      window.clearInterval(pollRef.current);
    };
  }, [api, canUse, refresh, running, t]);

  const mapRelocateError = useCallback(
    (code: string): string =>
      code === "INSUFFICIENT_SPACE"
        ? t(ux.storageModelsInsufficientSpace)
        : code === "MODELS_BUSY"
          ? t(ux.storageModelsBusyWarning)
          : code === "INVALID_TARGET" || code === "SYMLINK_ESCAPE"
            ? t(ux.storageModelsInvalidTarget)
            : t(ux.storageModelsFailedToast),
    [t],
  );

  const preflightFor = useCallback(
    async (pickedDir: string) => {
      if (!api?.preflightRelocate || actionInFlightRef.current) return;
      actionInFlightRef.current = true;
      setBusyAction(true);
      setNotice(null);
      try {
        const res = await api.preflightRelocate({ targetDir: pickedDir });
        if (res.ok) {
          setStep({ kind: "preview", preflight: res.data, pickedDir });
        } else {
          setNotice(mapRelocateError(res.code));
        }
      } catch {
        setNotice(t(ux.storageModelsFailedToast));
      } finally {
        actionInFlightRef.current = false;
        setBusyAction(false);
      }
    },
    [api, mapRelocateError, t],
  );

  const startMove = useCallback(async () => {
    if (
      step.kind !== "preview" ||
      !api?.relocateModels ||
      actionInFlightRef.current
    ) {
      return;
    }
    actionInFlightRef.current = true;
    setBusyAction(true);
    setNotice(null);
    try {
      const res = await api.relocateModels({
        targetDir: step.pickedDir,
      });
      if (res.ok) {
        if (moveToast.current) dismissToast(moveToast.current);
        setStep({ kind: "running" });
        void refresh();
      } else {
        setNotice(mapRelocateError(res.code));
      }
    } catch {
      setNotice(t(ux.storageModelsFailedToast));
    } finally {
      actionInFlightRef.current = false;
      setBusyAction(false);
    }
  }, [api, mapRelocateError, refresh, step, t]);

  const cancelMove = useCallback(async () => {
    if (!api?.cancelRelocateModels || cancelInFlightRef.current) return;
    cancelInFlightRef.current = true;
    try {
      await Promise.resolve(api.cancelRelocateModels());
    } catch {
      // Ignore transient cancel IPC failures; refresh reconciles phase.
    } finally {
      cancelInFlightRef.current = false;
    }
    try {
      await refresh();
    } catch {
      // Ignore transient refresh failures after cancel attempt.
    }
  }, [api, refresh]);

  const pickFolder = useCallback(async () => {
    if (pickFolderInFlightRef.current || actionInFlightRef.current) return;
    setNotice(null);
    if (api?.pickModelsDir) {
      pickFolderInFlightRef.current = true;
      try {
        const picked = await api.pickModelsDir();
        if (picked?.path) {
          void preflightFor(picked.path);
        }
        // Respect OS folder-picker dismissal without hijacking into a manual-path modal.
        return;
      } catch {
        setNotice(t(ux.storageModelsFailedToast));
        return;
      } finally {
        pickFolderInFlightRef.current = false;
      }
    }
    setStep({ kind: "manualPath" });
  }, [api, preflightFor, t]);

  const percent = relocation ? relocationPercent(relocation) : 0;

  return (
    <section
      aria-label={t(ux.storageModelsTitle)}
      className={
        embedded
          ? "px-5 py-4"
          : "rounded-2xl border border-border bg-card px-5 py-4"
      }
      data-model-storage-relocate=""
    >
      {!embedded ? (
        <h3 className="text-sm font-medium text-foreground">
          {t(ux.storageModelsTitle)}
        </h3>
      ) : null}
      <p
        className={
          embedded
            ? "text-xs leading-relaxed text-muted-foreground"
            : "mt-1 text-xs leading-relaxed text-muted-foreground"
        }
      >
        {t(ux.storageModelsDescription)}
      </p>
      {!canUse ? (
        <p className="mt-3 text-xs text-muted-foreground">
          {t(
            bridgePresent
              ? ux.storageModelsRemoteHint
              : ux.storageModelsDesktopOnly,
          )}
        </p>
      ) : (
        <>
          {snapshot ? (
            <div className="mt-3 flex flex-col gap-1 text-xs text-muted-foreground">
              {!isSimple && snapshot.modelsDir ? (
                <span>
                  {t(ux.storageModelsCurrent)}:{" "}
                  <span className="break-all font-mono text-foreground">
                    {snapshot.modelsDir}
                  </span>
                </span>
              ) : null}
              <span>
                {t(ux.storageModelsSizeFree, {
                  size: formatGigabytes(snapshot.totalBytes, t),
                  free: formatGigabytes(snapshot.freeBytes, t),
                })}
              </span>
              {snapshot.busy ? (
                <span className="text-app-warning">
                  {t(ux.storageModelsBusyWarning)}
                </span>
              ) : null}
            </div>
          ) : null}

          {moveDetails ? (
            <div className="mt-3 flex flex-col items-start justify-between gap-2 sm:flex-row">
              <FormFeedback tone="warning">
                <span className="block font-medium">
                  {running || moveDetails !== relocation
                    ? t(ux.storageModelsEarlier)
                    : moveDetails.phase === "cancelled"
                      ? t(ux.storageModelsCancelled)
                      : moveDetails.phase === "failed"
                        ? t(ux.storageModelsFailedToast)
                        : t(ux.storageModelsDoneToast)}
                </span>
                {isSimple ? (
                  t(ux.storageModelsReviewSimple)
                ) : (
                  <>
                    {t(ux.storageModelsReview)}
                    {moveDetails.warning ? (
                      <span className="block whitespace-pre-wrap">
                        {moveDetails.warning}
                      </span>
                    ) : null}
                    {moveDetails.errorMessage ? (
                      <span className="block whitespace-pre-wrap">
                        {moveDetails.errorMessage}
                      </span>
                    ) : null}
                  </>
                )}
              </FormFeedback>
              <Button
                data-voice-close=""
                onClick={() => setMoveDetails(undefined)}
                size="compact"
                tone="ghost"
              >
                {t(ux.storageModelsDismissNotice)}
              </Button>
            </div>
          ) : null}

          {running && relocation ? (
            <div className="mt-4" data-testid="relocate-progress">
              <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                <span>{t(ux.storageModelsProgress, { percent })}</span>
                <Button
                  onClick={() => void cancelMove()}
                  size="compact"
                  tone="secondary"
                >
                  {t(ux.storageModelsCancelMove)}
                </Button>
              </div>
              <div
                aria-valuemax={100}
                aria-valuemin={0}
                aria-valuenow={percent}
                className="mt-2 h-2 overflow-hidden rounded-full bg-muted"
                role="progressbar"
              >
                <div
                  className="h-full rounded-full bg-foreground transition-[width] duration-300 motion-reduce:transition-none"
                  style={{ width: `${percent}%` }}
                />
              </div>
              {!isSimple && relocation.currentFile ? (
                <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                  {relocation.currentFile}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="mt-3">
              <Button
                disabled={
                  snapshot?.busy === true || busyAction || step.kind !== "idle"
                }
                onClick={() => void pickFolder()}
                size="compact"
                tone="secondary"
              >
                {t(ux.storageModelsMoveButton)}
              </Button>
            </div>
          )}

          {notice ? (
            <div className="mt-3">
              <FormFeedback tone="danger">{notice}</FormFeedback>
            </div>
          ) : null}

          {step.kind === "manualPath" ? (
            embedded ? (
              <div
                className="mt-3 space-y-3 rounded-xl bg-app-surface-soft p-3.5"
                data-testid="relocate-manual-inline"
              >
                <p className="text-xs text-muted-foreground">
                  {t(ux.storageModelsPickHint)}
                </p>
                <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
                  {t(ux.storageModelsManualLabel)}
                  <input
                    className="ui-field-control"
                    onChange={(event) => setManualPath(event.target.value)}
                    placeholder={t(ux.storageModelsManualPlaceholder)}
                    type="text"
                    value={manualPath}
                  />
                </label>
                <div className="flex justify-end gap-2">
                  <Button
                    data-voice-close=""
                    onClick={() => setStep({ kind: "idle" })}
                    size="compact"
                  >
                    {t(commonMessages.cancel)}
                  </Button>
                  <Button
                    disabled={!manualPath.trim() || busyAction}
                    onClick={() => void preflightFor(manualPath.trim())}
                    size="compact"
                    tone="primary"
                  >
                    {t(ux.storageModelsMoveButton)}
                  </Button>
                </div>
              </div>
            ) : (
              <ModalDialog
                description={t(ux.storageModelsPickHint)}
                footer={
                  <>
                    <Button
                      data-voice-close=""
                      onClick={() => setStep({ kind: "idle" })}
                      size="compact"
                    >
                      {t(commonMessages.cancel)}
                    </Button>
                    <Button
                      disabled={!manualPath.trim() || busyAction}
                      onClick={() => void preflightFor(manualPath.trim())}
                      size="compact"
                      tone="primary"
                    >
                      {t(ux.storageModelsMoveButton)}
                    </Button>
                  </>
                }
                onClose={() => setStep({ kind: "idle" })}
                size="sm"
                title={t(ux.storageModelsPickTitle)}
              >
                <label className="flex flex-col gap-1.5 px-5 py-3 text-sm text-foreground">
                  {t(ux.storageModelsManualLabel)}
                  <input
                    className="ui-field-control"
                    onChange={(event) => setManualPath(event.target.value)}
                    placeholder={t(ux.storageModelsManualPlaceholder)}
                    type="text"
                    value={manualPath}
                  />
                </label>
              </ModalDialog>
            )
          ) : null}

          {step.kind === "preview" ? (
            embedded ? (
              <div
                className="mt-3 space-y-2.5 rounded-xl bg-app-surface-soft p-3.5"
                data-testid="relocate-preview-inline"
              >
                <p className="text-xs font-medium text-foreground">
                  {step.preflight.sameFilesystem
                    ? t(ux.storageModelsPreviewSameDrive)
                    : t(ux.storageModelsPreviewCopy)}
                </p>
                <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                  <span>
                    {t(ux.storageModelsPreviewSize, {
                      size: formatGigabytes(step.preflight.bytesTotal, t),
                      count: step.preflight.filesTotal,
                    })}
                  </span>
                  {!isSimple ? (
                    <>
                      <span className="break-all font-mono">
                        {step.preflight.sourceDir}
                      </span>
                      <span className="break-all font-mono text-foreground">
                        {step.preflight.targetDir}
                      </span>
                    </>
                  ) : null}
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <Button
                    data-voice-close=""
                    onClick={() => setStep({ kind: "idle" })}
                    size="compact"
                  >
                    {t(commonMessages.cancel)}
                  </Button>
                  <Button
                    disabled={busyAction}
                    onClick={() => void startMove()}
                    size="compact"
                    tone="primary"
                  >
                    {t(ux.storageModelsStartMove)}
                  </Button>
                </div>
              </div>
            ) : (
              <ModalDialog
                description={
                  step.preflight.sameFilesystem
                    ? t(ux.storageModelsPreviewSameDrive)
                    : t(ux.storageModelsPreviewCopy)
                }
                footer={
                  <>
                    <Button
                      data-voice-close=""
                      onClick={() => setStep({ kind: "idle" })}
                      size="compact"
                    >
                      {t(commonMessages.cancel)}
                    </Button>
                    <Button
                      disabled={busyAction}
                      onClick={() => void startMove()}
                      size="compact"
                      tone="primary"
                    >
                      {t(ux.storageModelsStartMove)}
                    </Button>
                  </>
                }
                onClose={() => setStep({ kind: "idle" })}
                size="sm"
                title={t(ux.storageModelsMoveButton)}
              >
                <div className="flex flex-col gap-1.5 px-5 py-3 text-sm text-muted-foreground">
                  <span>
                    {t(ux.storageModelsPreviewSize, {
                      size: formatGigabytes(step.preflight.bytesTotal, t),
                      count: step.preflight.filesTotal,
                    })}
                  </span>
                  {!isSimple ? (
                    <>
                      <span className="break-all font-mono text-xs">
                        {step.preflight.sourceDir}
                      </span>
                      <span className="break-all font-mono text-xs text-foreground">
                        {step.preflight.targetDir}
                      </span>
                    </>
                  ) : null}
                </div>
              </ModalDialog>
            )
          ) : null}
        </>
      )}
    </section>
  );
}

/** Concise Local Models shortcut opening the same relocation flow. */
export function ModelStorageRelocateShortcut({
  apiOverride,
  computerId,
  detailsScope,
  isLocalDesktop,
}: {
  readonly apiOverride?: DesktopModelStorageApi | null;
  /** The computer being viewed; required to verify local identity. */
  readonly computerId?: string;
  readonly detailsScope?: ModelMoveDetailsScope;
  readonly isLocalDesktop?: boolean;
}) {
  const t = useT();
  const desktop = useDesktopComputer();
  const [open, setOpen] = useState(false);
  // This shortcut sits in the selected-computer context: without a verified
  // match between the viewed computer and this Desktop, stay disabled
  // instead of opening this machine's local relocation flow.
  const verifiedLocal =
    isLocalDesktop ??
    (apiOverride !== undefined
      ? apiOverride !== null
      : Boolean(
          computerId &&
          desktop?.status?.computerId &&
          desktop.status.computerId === computerId,
        ));
  if (!verifiedLocal) {
    return (
      <span className="inline-flex flex-col gap-1">
        <Button disabled size="compact" tone="secondary">
          {t(ux.storageModelsShortcut)}
        </Button>
        <span className="text-xs text-muted-foreground">
          {t(ux.storageModelsRemoteHint)}
        </span>
      </span>
    );
  }
  return (
    <>
      <Button onClick={() => setOpen(true)} size="compact" tone="secondary">
        {t(ux.storageModelsShortcut)}
      </Button>
      {open ? (
        <ModalDialog
          footer={
            <Button
              data-voice-close=""
              onClick={() => setOpen(false)}
              size="compact"
            >
              {t(commonMessages.cancel)}
            </Button>
          }
          onClose={() => setOpen(false)}
          size="md"
          title={t(ux.storageModelsTitle)}
        >
          <ModelStorageRelocateCard
            apiOverride={apiOverride}
            computerId={computerId}
            detailsScope={detailsScope}
            embedded
            isLocalDesktop={verifiedLocal}
          />
        </ModalDialog>
      ) : null}
    </>
  );
}

import {
  Cancel01Icon,
  File01Icon,
  GitForkIcon,
  InformationCircleIcon,
  RefreshIcon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { HerdrCoreClient } from "../api";
import type {
  HerdrCoreBranchMode,
  HerdrCoreBranchResponse,
  HerdrCoreRewindMode,
  HerdrCoreRewindPreviewResponse,
  HerdrCoreRewindResponse,
} from "../types";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import {
  formatSafeUserError,
  isAbortError,
  restoreFocusIfUnclaimed,
} from "./wave-3a-capabilities";

export interface RewindConfirmDialogProps {
  readonly open: boolean;
  readonly client: HerdrCoreClient;
  readonly address: string;
  readonly cwd?: string;
  readonly messageId: string;
  readonly promptText: string;
  readonly simple: boolean;
  readonly triggerEl?: HTMLElement | null;
  readonly onClose: () => void;
  readonly onRewound: (
    result: HerdrCoreRewindResponse,
    promptText: string,
  ) => void;
}

export function RewindConfirmDialog({
  open,
  client,
  address,
  cwd,
  messageId,
  promptText,
  simple,
  triggerEl = null,
  onClose,
  onRewound,
}: RewindConfirmDialogProps) {
  const t = useT();
  const [mode, setMode] = useState<HerdrCoreRewindMode>("both");
  const [preview, setPreview] = useState<HerdrCoreRewindPreviewResponse | null>(
    null,
  );
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewRetryNonce, setPreviewRetryNonce] = useState(0);
  const [executing, setExecuting] = useState(false);
  const [executeError, setExecuteError] = useState<string | null>(null);

  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewEpochRef = useRef(0);
  const executeAbortRef = useRef<AbortController | null>(null);
  const executeBusyRef = useRef(false);

  // Focus restore on close or conditional unmount
  useEffect(() => {
    if (!open) return;
    const returnTarget =
      triggerEl ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    closeButtonRef.current?.focus();
    return () => {
      restoreFocusIfUnclaimed(returnTarget);
    };
  }, [open, triggerEl]);

  // Guarded Escape: closes ONLY this dialog
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, open]);

  // Reset mode when dialog opens or switches target message
  useEffect(() => {
    setMode("both");
    setExecuteError(null);
  }, [address, client.computerId, client.transportMode, cwd, messageId, open]);

  // Auto-fetch rewind preview with AbortController + epoch + controller ownership
  useEffect(() => {
    previewEpochRef.current += 1;
    const epoch = previewEpochRef.current;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;

    setPreview(null);
    setPreviewError(null);

    if (
      !open ||
      !address ||
      !messageId ||
      typeof client.previewRewind !== "function"
    ) {
      setPreviewLoading(false);
      return;
    }

    const controller = new AbortController();
    previewAbortRef.current = controller;
    setPreviewLoading(true);

    void client
      .previewRewind(
        {
          address,
          message_id: messageId,
          ...(cwd ? { cwd } : {}),
        },
        controller.signal,
      )
      .then((res) => {
        if (previewEpochRef.current !== epoch || controller.signal.aborted) {
          return;
        }
        setPreview(res);
      })
      .catch((error: unknown) => {
        if (
          previewEpochRef.current !== epoch ||
          controller.signal.aborted ||
          isAbortError(error)
        ) {
          return;
        }
        setPreviewError(
          formatSafeUserError(error, simple, t(ux.rewindPreviewError)),
        );
      })
      .finally(() => {
        if (previewAbortRef.current === controller) {
          previewAbortRef.current = null;
          setPreviewLoading(false);
        }
      });

    return () => {
      previewEpochRef.current += 1;
      controller.abort();
      executeAbortRef.current?.abort();
      executeAbortRef.current = null;
      executeBusyRef.current = false;
      setExecuting(false);
    };
  }, [
    address,
    client,
    client.computerId,
    client.transportMode,
    cwd,
    messageId,
    open,
    previewRetryNonce,
    simple,
    t,
  ]);

  const confirmBlockedByPreview =
    previewLoading || (Boolean(previewError) && mode !== "conversation");

  const handleExecute = useCallback(async () => {
    if (
      executeBusyRef.current ||
      confirmBlockedByPreview ||
      typeof client.executeRewind !== "function"
    ) {
      return;
    }
    const epoch = previewEpochRef.current;
    executeBusyRef.current = true;
    executeAbortRef.current?.abort();
    const controller = new AbortController();
    executeAbortRef.current = controller;
    setExecuting(true);
    setExecuteError(null);

    try {
      const result = await client.executeRewind(
        {
          address,
          message_id: messageId,
          mode,
          ...(cwd ? { cwd } : {}),
        },
        controller.signal,
      );
      if (previewEpochRef.current !== epoch || controller.signal.aborted) {
        return;
      }
      onRewound(result, promptText);
      onClose();
    } catch (error: unknown) {
      if (isAbortError(error)) return;
      if (previewEpochRef.current === epoch) {
        setExecuteError(
          formatSafeUserError(error, simple, t(ux.rewindExecuteError)),
        );
      }
    } finally {
      if (executeAbortRef.current === controller) {
        executeAbortRef.current = null;
        executeBusyRef.current = false;
        setExecuting(false);
      }
    }
  }, [
    address,
    client,
    confirmBlockedByPreview,
    cwd,
    messageId,
    mode,
    onClose,
    onRewound,
    promptText,
    simple,
    t,
  ]);

  if (!open) return null;

  const modes: readonly {
    readonly id: HerdrCoreRewindMode;
    readonly label: string;
    readonly hint: string;
  }[] = [
    {
      id: "both",
      label: t(ux.rewindModeBoth),
      hint: t(ux.rewindModeBothHint),
    },
    {
      id: "conversation",
      label: t(ux.rewindModeConversation),
      hint: t(ux.rewindModeConversationHint),
    },
    {
      id: "code",
      label: t(ux.rewindModeCode),
      hint: t(ux.rewindModeCodeHint),
    },
  ];

  return (
    <div
      aria-label={t(ux.rewindDialogTitle)}
      aria-modal="true"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--app-overlay)] p-3 backdrop-blur-sm"
      data-testid="herdr-rewind-dialog"
      role="dialog"
    >
      <button
        aria-label={t(ux.rewindDialogClose)}
        className="fixed inset-0"
        data-voice-close=""
        onClick={onClose}
        tabIndex={-1}
        type="button"
      />

      <div className="relative z-10 flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-lg">
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={Undo02Icon}
              size={16}
            />
            <h2 className="truncate text-sm font-semibold">
              {t(ux.rewindDialogTitle)}
            </h2>
          </div>
          <button
            aria-label={t(ux.rewindDialogClose)}
            className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="herdr-rewind-dialog-close"
            data-voice-close=""
            onClick={onClose}
            ref={closeButtonRef}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </button>
        </header>

        <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
          {promptText ? (
            <p className="line-clamp-2 rounded-xl border border-border bg-muted/40 px-3 py-2 text-foreground">
              {promptText}
            </p>
          ) : null}

          {/* Change impact preview */}
          <div
            className="rounded-xl border border-border bg-background p-3"
            data-testid="herdr-rewind-preview-summary"
          >
            {previewLoading ? (
              <div className="flex items-center gap-2 text-muted-foreground">
                <Spinner size={12} />
                <span>{t(ux.rewindPreviewLoading)}</span>
              </div>
            ) : previewError ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p
                  className="min-w-0 flex-1 text-[var(--app-status-danger-text)]"
                  role="alert"
                >
                  {previewError}
                </p>
                <Button
                  data-testid="herdr-rewind-preview-retry"
                  disabled={previewLoading}
                  onClick={() => setPreviewRetryNonce((n) => n + 1)}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={RefreshIcon} size={12} />
                  <span>{t(commonMessages.retry)}</span>
                </Button>
              </div>
            ) : preview ? (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground tabular-nums">
                    {preview.affected_files > 0
                      ? t(ux.rewindPreviewFilesCount, {
                          count: preview.affected_files,
                        })
                      : t(ux.rewindPreviewNoFileChanges)}
                  </span>
                  {preview.affected_files > 0 ||
                  preview.lines_added > 0 ||
                  preview.lines_removed > 0 ? (
                    <span
                      className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium tabular-nums"
                      data-testid="herdr-rewind-diff-stats"
                    >
                      <span className="text-[var(--app-status-success-text)]">
                        +{preview.lines_added}
                      </span>
                      <span className="text-[var(--app-status-danger-text)]">
                        −{preview.lines_removed}
                      </span>
                    </span>
                  ) : null}
                </div>
                {preview.files.length > 0 ? (
                  <ul className="m-0 flex max-h-24 list-none flex-col gap-1 overflow-y-auto p-0 font-mono text-[11px] text-muted-foreground">
                    {preview.files.slice(0, 12).map((filePath) => (
                      <li
                        className="flex items-center gap-1.5 truncate"
                        key={filePath}
                      >
                        <Icon
                          className="shrink-0"
                          icon={File01Icon}
                          size={11}
                        />
                        <span className="truncate">{filePath}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* 3-mode selector */}
          <fieldset className="flex flex-col gap-1.5 border-0 p-0">
            <legend className="mb-1 text-[11px] font-semibold text-muted-foreground">
              {t(ux.rewindModeLabel)}
            </legend>
            {modes.map((opt) => {
              const selected = mode === opt.id;
              return (
                <button
                  aria-pressed={selected}
                  className={cn(
                    "flex flex-col gap-0.5 rounded-xl border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "border-foreground bg-muted/75 text-foreground"
                      : "border-border bg-card text-foreground hover:bg-muted/40",
                  )}
                  data-testid={`herdr-rewind-mode-${opt.id}`}
                  key={opt.id}
                  onClick={() => setMode(opt.id)}
                  type="button"
                >
                  <span className="font-medium">{opt.label}</span>
                  <span className="text-[11px] text-muted-foreground">
                    {opt.hint}
                  </span>
                </button>
              );
            })}
          </fieldset>

          {/* Undo safety notice */}
          <div className="flex items-start gap-2 rounded-xl border border-border/80 bg-muted/35 px-3 py-2 text-[11px] text-muted-foreground">
            <Icon
              className="mt-0.5 shrink-0"
              icon={InformationCircleIcon}
              size={13}
            />
            <span>{t(ux.rewindUndoSafetyNotice)}</span>
          </div>

          {executeError ? (
            <p
              className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
              data-testid="herdr-rewind-execute-error"
              role="alert"
            >
              {executeError}
            </p>
          ) : null}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
          <Button
            data-voice-close=""
            disabled={executing}
            onClick={onClose}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(ux.rewindCancelAction)}
          </Button>
          <Button
            data-testid="herdr-rewind-confirm-btn"
            data-voice-risk="never"
            disabled={executing || confirmBlockedByPreview}
            loading={executing}
            onClick={() => void handleExecute()}
            size="compact"
            tone="primary"
            type="button"
          >
            {executing
              ? t(ux.rewindConfirmingAction)
              : t(ux.rewindConfirmAction)}
          </Button>
        </footer>
      </div>
    </div>
  );
}

export interface BranchSessionDialogProps {
  readonly open: boolean;
  readonly client: HerdrCoreClient;
  readonly address: string;
  readonly messageId: string;
  readonly promptText: string;
  readonly simple: boolean;
  readonly triggerEl?: HTMLElement | null;
  readonly onClose: () => void;
  readonly onBranched: (result: HerdrCoreBranchResponse) => void;
}

export function BranchSessionDialog({
  open,
  client,
  address,
  messageId,
  promptText,
  simple,
  triggerEl = null,
  onClose,
  onBranched,
}: BranchSessionDialogProps) {
  const t = useT();
  const [mode, setMode] = useState<HerdrCoreBranchMode>("after");
  const [executing, setExecuting] = useState(false);
  const [executeError, setExecuteError] = useState<string | null>(null);

  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const epochRef = useRef(0);
  const executeAbortRef = useRef<AbortController | null>(null);
  const executeBusyRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    const returnTarget =
      triggerEl ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    closeButtonRef.current?.focus();
    return () => {
      restoreFocusIfUnclaimed(returnTarget);
    };
  }, [open, triggerEl]);

  useEffect(() => {
    epochRef.current += 1;
    setMode("after");
    setExecuteError(null);
    return () => {
      epochRef.current += 1;
      executeAbortRef.current?.abort();
      executeAbortRef.current = null;
      executeBusyRef.current = false;
      setExecuting(false);
    };
  }, [address, client.computerId, client.transportMode, messageId, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, open]);

  const handleBranch = useCallback(async () => {
    if (executeBusyRef.current || typeof client.branchSession !== "function") {
      return;
    }
    const epoch = epochRef.current;
    executeBusyRef.current = true;
    executeAbortRef.current?.abort();
    const controller = new AbortController();
    executeAbortRef.current = controller;
    setExecuting(true);
    setExecuteError(null);

    try {
      const result = await client.branchSession(
        {
          address,
          message_id: messageId,
          mode,
        },
        controller.signal,
      );
      if (epochRef.current !== epoch || controller.signal.aborted) return;
      onBranched(result);
      onClose();
    } catch (error: unknown) {
      if (isAbortError(error)) return;
      if (epochRef.current === epoch) {
        setExecuteError(
          formatSafeUserError(error, simple, t(ux.branchExecuteError)),
        );
      }
    } finally {
      if (executeAbortRef.current === controller) {
        executeAbortRef.current = null;
        executeBusyRef.current = false;
        setExecuting(false);
      }
    }
  }, [address, client, messageId, mode, onBranched, onClose, simple, t]);

  if (!open) return null;

  const modes: readonly {
    readonly id: HerdrCoreBranchMode;
    readonly label: string;
    readonly hint: string;
  }[] = [
    {
      id: "after",
      label: t(ux.branchModeAfter),
      hint: t(ux.branchModeAfterHint),
    },
    {
      id: "before",
      label: t(ux.branchModeBefore),
      hint: t(ux.branchModeBeforeHint),
    },
  ];

  return (
    <div
      aria-label={t(ux.branchDialogTitle)}
      aria-modal="true"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--app-overlay)] p-3 backdrop-blur-sm"
      data-testid="herdr-branch-dialog"
      role="dialog"
    >
      <button
        aria-label={t(ux.branchDialogClose)}
        className="fixed inset-0"
        data-voice-close=""
        onClick={onClose}
        tabIndex={-1}
        type="button"
      />

      <div className="relative z-10 flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-lg">
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={GitForkIcon}
              size={16}
            />
            <h2 className="truncate text-sm font-semibold">
              {t(ux.branchDialogTitle)}
            </h2>
          </div>
          <button
            aria-label={t(ux.branchDialogClose)}
            className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="herdr-branch-dialog-close"
            data-voice-close=""
            onClick={onClose}
            ref={closeButtonRef}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </button>
        </header>

        <div className="flex flex-col gap-3 p-4 text-xs">
          {promptText ? (
            <p className="line-clamp-2 rounded-xl border border-border bg-muted/40 px-3 py-2 text-foreground">
              {promptText}
            </p>
          ) : null}

          <fieldset className="flex flex-col gap-1.5 border-0 p-0">
            <legend className="mb-1 text-[11px] font-semibold text-muted-foreground">
              {t(ux.branchModeLabel)}
            </legend>
            {modes.map((opt) => {
              const selected = mode === opt.id;
              return (
                <button
                  aria-pressed={selected}
                  className={cn(
                    "flex flex-col gap-0.5 rounded-xl border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "border-foreground bg-muted/75 text-foreground"
                      : "border-border bg-card text-foreground hover:bg-muted/40",
                  )}
                  data-testid={`herdr-branch-mode-${opt.id}`}
                  key={opt.id}
                  onClick={() => setMode(opt.id)}
                  type="button"
                >
                  <span className="font-medium">{opt.label}</span>
                  <span className="text-[11px] text-muted-foreground">
                    {opt.hint}
                  </span>
                </button>
              );
            })}
          </fieldset>

          {executeError ? (
            <p
              className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
              data-testid="herdr-branch-execute-error"
              role="alert"
            >
              {executeError}
            </p>
          ) : null}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
          <Button
            data-voice-close=""
            disabled={executing}
            onClick={onClose}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(ux.branchCancelAction)}
          </Button>
          <Button
            data-testid="herdr-branch-confirm-btn"
            data-voice-risk="never"
            disabled={executing}
            loading={executing}
            onClick={() => void handleBranch()}
            size="compact"
            tone="primary"
            type="button"
          >
            {executing
              ? t(ux.branchConfirmingAction)
              : t(ux.branchConfirmAction)}
          </Button>
        </footer>
      </div>
    </div>
  );
}

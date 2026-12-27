import { useQueryClient } from "@tanstack/react-query";
import {
  Alert01Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ComputerTerminal01Icon,
  CpuIcon,
  RefreshIcon,
  SquareLock02Icon,
} from "@hugeicons/core-free-icons";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { HerdrCoreClient } from "../api";
import type {
  HerdrCoreConversationAgentV2,
  HerdrCoreModelOption,
  HerdrCoreModelsResponse,
  HerdrCorePermissionMode,
  HerdrCoreTerminal,
} from "../types";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import {
  formatSafeUserError,
  isAbortError,
  restoreFocusIfUnclaimed,
} from "./wave-3a-capabilities";
import {
  inferTerminalAgent,
  isNonRetryableHttpError,
  isUnsupportedEndpointError,
  patchTerminalPermissionModeCache,
  resolveTerminalPermissionMode,
} from "./wave-3b-helpers";

const PERMISSION_MODES: readonly HerdrCorePermissionMode[] = [
  "ask",
  "auto",
  "bypass",
];

function permissionModeLabel(
  mode: HerdrCorePermissionMode,
  simple: boolean,
  t: ReturnType<typeof useT>,
): string {
  switch (mode) {
    case "auto":
      return t(
        simple ? ux.permissionModeAutoSimple : ux.permissionModeAutoExpert,
      );
    case "bypass":
      return t(
        simple ? ux.permissionModeBypassSimple : ux.permissionModeBypassExpert,
      );
    default:
      return t(
        simple ? ux.permissionModeAskSimple : ux.permissionModeAskExpert,
      );
  }
}

function permissionModeDescription(
  mode: HerdrCorePermissionMode,
  t: ReturnType<typeof useT>,
): string {
  switch (mode) {
    case "auto":
      return t(ux.permissionModeAutoDesc);
    case "bypass":
      return t(ux.permissionModeBypassDesc);
    default:
      return t(ux.permissionModeAskDesc);
  }
}

export interface PermissionModePillProps {
  readonly client: HerdrCoreClient;
  readonly terminal: HerdrCoreTerminal;
  readonly settingsPermissionMode?: string;
  readonly simple: boolean;
  readonly canWrite: boolean;
  readonly onError?: (message: string) => void;
}

/**
 * Per-pane Permission Mode pill (`ask` / `auto` / `bypass`, A3B.2).
 * Uses Everyday zero-jargon labels when `simple === true`, requires an
 * explicit secondary confirmation modal before enabling `bypass`, uses
 * functional `setQueryData` optimistic update + rollback, and isolates async
 * mutations across machine/address/transport switches.
 */
export const PermissionModePill = memo(function PermissionModePill({
  client,
  terminal,
  settingsPermissionMode,
  simple,
  canWrite,
  onError,
}: PermissionModePillProps) {
  const t = useT();
  const queryClient = useQueryClient();

  const resolvedMode = resolveTerminalPermissionMode(
    terminal,
    settingsPermissionMode,
  );
  const [optimisticMode, setOptimisticMode] =
    useState<HerdrCorePermissionMode | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [bypassConfirmOpen, setBypassConfirmOpen] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [unsupported, setUnsupported] = useState(false);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuCloseRef = useRef<HTMLButtonElement>(null);
  const bypassCloseRef = useRef<HTMLButtonElement>(null);
  const epochRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);

  const activeMode = optimisticMode ?? resolvedMode;

  // Reset and abort on machine / transport / terminal switch.
  useEffect(() => {
    epochRef.current += 1;
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
    busyRef.current = false;
    setOptimisticMode(null);
    setMenuOpen(false);
    setBypassConfirmOpen(false);
    setUpdating(false);
    setUnsupported(false);
    return () => {
      epochRef.current += 1;
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
      busyRef.current = false;
    };
  }, [
    client.computerId,
    client.transportMode,
    terminal.address,
    terminal.created_ms,
  ]);

  // Clear local optimistic override once terminal metadata reflects server truth.
  useEffect(() => {
    if (optimisticMode && terminal.permission_mode === optimisticMode) {
      setOptimisticMode(null);
    }
  }, [optimisticMode, terminal.permission_mode]);

  // Focus restoration for mode picker popover.
  useEffect(() => {
    if (!menuOpen) return;
    const target = triggerRef.current;
    menuCloseRef.current?.focus();
    return () => {
      restoreFocusIfUnclaimed(target);
    };
  }, [menuOpen]);

  // Focus restoration for bypass secondary confirmation modal.
  useEffect(() => {
    if (!bypassConfirmOpen) return;
    const target = triggerRef.current;
    bypassCloseRef.current?.focus();
    return () => {
      restoreFocusIfUnclaimed(target);
    };
  }, [bypassConfirmOpen]);

  // Guarded Escape for picker & bypass modal.
  useEffect(() => {
    if (!menuOpen && !bypassConfirmOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      if (document.querySelector('[role="menu"], [role="listbox"]')) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      if (bypassConfirmOpen) {
        setBypassConfirmOpen(false);
      } else {
        setMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [bypassConfirmOpen, menuOpen]);

  const commitMode = useCallback(
    async (nextMode: HerdrCorePermissionMode) => {
      if (busyRef.current || typeof client.setPermissionMode !== "function") {
        return;
      }
      const prevMode = optimisticMode ?? terminal.permission_mode;
      const epoch = epochRef.current;
      busyRef.current = true;
      activeControllerRef.current?.abort();
      const controller = new AbortController();
      activeControllerRef.current = controller;
      setUpdating(true);
      setMenuOpen(false);
      setBypassConfirmOpen(false);
      setOptimisticMode(nextMode);

      // Functional setQueryData mutating ONLY the target terminal's permission_mode.
      patchTerminalPermissionModeCache(
        queryClient,
        client,
        terminal.address,
        nextMode,
      );

      try {
        const res = await client.setPermissionMode(
          { address: terminal.address, mode: nextMode },
          controller.signal,
        );
        if (epochRef.current !== epoch || controller.signal.aborted) return;
        const confirmed = res?.mode ?? nextMode;
        setOptimisticMode(confirmed);
        patchTerminalPermissionModeCache(
          queryClient,
          client,
          terminal.address,
          confirmed,
        );
      } catch (error: unknown) {
        if (isAbortError(error)) return;
        if (epochRef.current === epoch) {
          setOptimisticMode(null);
          patchTerminalPermissionModeCache(
            queryClient,
            client,
            terminal.address,
            prevMode,
            { expectedCurrent: nextMode },
          );
          if (isUnsupportedEndpointError(error)) {
            setUnsupported(true);
            return;
          }
          onError?.(
            formatSafeUserError(error, simple, t(ux.permissionModeUpdateError)),
          );
        }
      } finally {
        if (activeControllerRef.current === controller) {
          activeControllerRef.current = null;
          busyRef.current = false;
          setUpdating(false);
        }
      }
    },
    [client, onError, optimisticMode, queryClient, simple, t, terminal],
  );

  if (unsupported || typeof client.setPermissionMode !== "function") {
    return null;
  }

  const activeLabel = permissionModeLabel(activeMode, simple, t);

  return (
    <>
      <button
        aria-expanded={menuOpen}
        aria-haspopup="dialog"
        aria-label={`${t(ux.permissionModeLabel)}: ${activeLabel}`}
        className={cn(
          "inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
          activeMode === "bypass"
            ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
            : "border-border bg-card text-foreground hover:bg-muted",
        )}
        data-permission-mode={activeMode}
        data-testid="herdr-permission-mode-pill"
        disabled={!canWrite || updating}
        onClick={() => setMenuOpen((prev) => !prev)}
        ref={triggerRef}
        title={`${t(ux.permissionModeLabel)}: ${activeLabel}`}
        type="button"
      >
        <Icon
          className="shrink-0"
          icon={activeMode === "bypass" ? Alert01Icon : SquareLock02Icon}
          size={11}
        />
        <span className="truncate">{activeLabel}</span>
        {canWrite ? (
          <Icon
            className="shrink-0 opacity-70"
            icon={ArrowDown01Icon}
            size={10}
          />
        ) : null}
      </button>

      {menuOpen ? (
        <div
          aria-label={t(ux.permissionModeLabel)}
          aria-modal="true"
          className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--app-overlay)] p-3 backdrop-blur-sm"
          data-testid="herdr-permission-mode-menu"
          role="dialog"
        >
          <button
            aria-label={t(ux.permissionModeMenuClose)}
            className="fixed inset-0"
            data-voice-close=""
            onClick={() => setMenuOpen(false)}
            tabIndex={-1}
            type="button"
          />
          <div className="relative z-10 flex w-full max-w-sm flex-col overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-lg">
            <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
              <div className="flex min-w-0 items-center gap-2">
                <Icon
                  className="shrink-0 text-muted-foreground"
                  icon={SquareLock02Icon}
                  size={15}
                />
                <h2 className="truncate text-sm font-semibold">
                  {t(ux.permissionModeLabel)}
                </h2>
              </div>
              <button
                aria-label={t(ux.permissionModeMenuClose)}
                className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="herdr-permission-mode-menu-close"
                data-voice-close=""
                onClick={() => setMenuOpen(false)}
                ref={menuCloseRef}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </button>
            </header>

            <div className="flex flex-col gap-2 p-4 text-xs">
              {PERMISSION_MODES.map((modeOption) => {
                const selected = activeMode === modeOption;
                const optionLabel = permissionModeLabel(modeOption, simple, t);
                return (
                  <button
                    aria-pressed={selected}
                    className={cn(
                      "flex w-full items-start justify-between gap-2 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                      selected
                        ? "border-foreground/50 bg-muted/50 text-foreground"
                        : "border-border bg-background text-foreground hover:bg-muted/40",
                    )}
                    data-testid={`herdr-permission-mode-option-${modeOption}`}
                    data-voice-risk="never"
                    disabled={updating}
                    key={modeOption}
                    onClick={() => {
                      if (modeOption === activeMode) {
                        setMenuOpen(false);
                        return;
                      }
                      if (modeOption === "bypass") {
                        setMenuOpen(false);
                        setBypassConfirmOpen(true);
                        return;
                      }
                      void commitMode(modeOption);
                    }}
                    type="button"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="font-medium text-foreground">
                        {optionLabel}
                      </span>
                      <span className="text-[11px] leading-snug text-muted-foreground">
                        {permissionModeDescription(modeOption, t)}
                      </span>
                    </div>
                    {selected ? (
                      <Icon
                        className="mt-0.5 shrink-0 text-[var(--app-status-success-text)]"
                        icon={CheckmarkCircle02Icon}
                        size={14}
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {bypassConfirmOpen ? (
        <div
          aria-label={t(
            simple
              ? ux.permissionBypassConfirmTitleSimple
              : ux.permissionBypassConfirmTitleExpert,
          )}
          aria-modal="true"
          className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--app-overlay)] p-3 backdrop-blur-sm"
          data-testid="herdr-permission-bypass-modal"
          role="dialog"
        >
          <button
            aria-label={t(ux.permissionBypassCancelAction)}
            className="fixed inset-0"
            data-voice-close=""
            onClick={() => setBypassConfirmOpen(false)}
            tabIndex={-1}
            type="button"
          />
          <div className="relative z-10 flex w-full max-w-sm flex-col overflow-hidden rounded-2xl border border-[var(--app-status-warning-border)] bg-card text-foreground shadow-lg">
            <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
              <div className="flex min-w-0 items-center gap-2 text-[var(--app-status-warning-text)]">
                <Icon className="shrink-0" icon={Alert01Icon} size={16} />
                <h2 className="truncate text-sm font-semibold">
                  {t(
                    simple
                      ? ux.permissionBypassConfirmTitleSimple
                      : ux.permissionBypassConfirmTitleExpert,
                  )}
                </h2>
              </div>
              <button
                aria-label={t(ux.permissionBypassCancelAction)}
                className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-voice-close=""
                onClick={() => setBypassConfirmOpen(false)}
                ref={bypassCloseRef}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </button>
            </header>

            <div className="p-4 text-xs leading-relaxed text-foreground/90">
              {t(
                simple
                  ? ux.permissionBypassConfirmBodySimple
                  : ux.permissionBypassConfirmBodyExpert,
              )}
            </div>

            <footer className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
              <Button
                data-testid="herdr-permission-bypass-cancel"
                data-voice-close=""
                disabled={updating}
                onClick={() => setBypassConfirmOpen(false)}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(ux.permissionBypassCancelAction)}
              </Button>
              <Button
                data-testid="herdr-permission-bypass-confirm"
                data-voice-risk="never"
                disabled={updating}
                loading={updating}
                onClick={() => void commitMode("bypass")}
                size="compact"
                tone="danger"
                type="button"
              >
                {updating
                  ? t(ux.permissionBypassConfirmingAction)
                  : t(ux.permissionBypassConfirmAction)}
              </Button>
            </footer>
          </div>
        </div>
      ) : null}
    </>
  );
});

export interface AgentModelCatalogPillProps {
  readonly client: HerdrCoreClient;
  readonly terminal: HerdrCoreTerminal;
  readonly currentModel?: string;
  readonly v2Agent?: HerdrCoreConversationAgentV2;
  readonly cwd?: string;
  readonly simple: boolean;
  readonly onSwitchToLiveTerminal?: () => void;
}

/**
 * Subtle current-model pill that opens an SWR-cached Agent Model Catalog
 * popover (`GET /models?agent=...&cwd=...&fast=1`, A3B.2).
 * Renders strictly from real backend fields with zero invented switch routes.
 */
export const AgentModelCatalogPill = memo(function AgentModelCatalogPill({
  client,
  terminal,
  currentModel,
  v2Agent,
  cwd,
  simple,
  onSwitchToLiveTerminal,
}: AgentModelCatalogPillProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<HerdrCoreModelsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestEpochRef = useRef(0);

  const inferredAgent = inferTerminalAgent(terminal, v2Agent);
  const displayModel = currentModel?.trim() || t(ux.modelCatalogTriggerLabel);

  // Reset on terminal/session/computer/transport switch.
  useEffect(() => {
    requestEpochRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setOpen(false);
    setCatalog(null);
    setErrorText(null);
    setUnsupported(false);
    setLoading(false);
  }, [
    client.computerId,
    client.transportMode,
    terminal.address,
    terminal.created_ms,
  ]);

  // Restore focus when popover closes or conditionally unmounts.
  useEffect(() => {
    if (!open) return;
    const target = triggerRef.current;
    closeButtonRef.current?.focus();
    return () => {
      restoreFocusIfUnclaimed(target);
    };
  }, [open]);

  // Guarded Escape.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      if (document.querySelector('[role="menu"], [role="listbox"]')) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  // Fetch model catalog when popover opens.
  useEffect(() => {
    requestEpochRef.current += 1;
    const epoch = requestEpochRef.current;
    abortRef.current?.abort();
    abortRef.current = null;

    if (!open) {
      setLoading(false);
      return;
    }

    if (typeof client.listModels !== "function") {
      setUnsupported(true);
      setOpen(false);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setErrorText(null);

    void client
      .listModels(
        {
          ...(inferredAgent ? { agent: inferredAgent } : {}),
          ...(cwd ? { cwd } : {}),
          fast: true,
        },
        controller.signal,
      )
      .then((res) => {
        if (requestEpochRef.current !== epoch || controller.signal.aborted) {
          return;
        }
        setCatalog(res);
      })
      .catch((error: unknown) => {
        if (
          requestEpochRef.current !== epoch ||
          controller.signal.aborted ||
          isAbortError(error)
        ) {
          return;
        }
        if (isUnsupportedEndpointError(error)) {
          setUnsupported(true);
          setOpen(false);
          return;
        }
        if (isNonRetryableHttpError(error)) {
          setErrorText(
            formatSafeUserError(error, simple, t(ux.modelCatalogLoadError)),
          );
          return;
        }
        setErrorText(
          formatSafeUserError(error, simple, t(ux.modelCatalogLoadError)),
        );
      })
      .finally(() => {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setLoading(false);
        }
      });

    return () => {
      requestEpochRef.current += 1;
      controller.abort();
    };
  }, [
    client,
    client.computerId,
    client.transportMode,
    cwd,
    inferredAgent,
    open,
    retryNonce,
    simple,
    t,
  ]);

  if (unsupported || typeof client.listModels !== "function") {
    return null;
  }

  const normalizedCurrent = currentModel?.trim().toLowerCase() || "";
  const models: readonly HerdrCoreModelOption[] = catalog?.models ?? [];

  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`${t(ux.modelCatalogTitle)}: ${displayModel}`}
        className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-card px-1.5 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="herdr-model-catalog-pill"
        onClick={() => setOpen((prev) => !prev)}
        ref={triggerRef}
        title={displayModel}
        type="button"
      >
        <Icon
          className="shrink-0 text-muted-foreground"
          icon={CpuIcon}
          size={11}
        />
        <span className="max-w-36 truncate">{displayModel}</span>
      </button>

      {open ? (
        <div
          aria-label={t(ux.modelCatalogTitle)}
          aria-modal="true"
          className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--app-overlay)] p-3 backdrop-blur-sm"
          data-testid="herdr-model-catalog-popover"
          role="dialog"
        >
          <button
            aria-label={t(ux.modelCatalogClose)}
            className="fixed inset-0"
            data-voice-close=""
            onClick={() => setOpen(false)}
            tabIndex={-1}
            type="button"
          />

          <div className="relative z-10 flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-lg">
            <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
              <div className="flex min-w-0 items-center gap-2">
                <Icon
                  className="shrink-0 text-muted-foreground"
                  icon={CpuIcon}
                  size={15}
                />
                <h2 className="truncate text-sm font-semibold">
                  {t(ux.modelCatalogTitle)}
                </h2>
              </div>
              <button
                aria-label={t(ux.modelCatalogClose)}
                className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="herdr-model-catalog-close"
                data-voice-close=""
                onClick={() => setOpen(false)}
                ref={closeButtonRef}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </button>
            </header>

            <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-4 text-xs">
              {loading && !catalog ? (
                <div
                  className="flex h-24 items-center justify-center gap-2 text-muted-foreground"
                  data-testid="herdr-model-catalog-loading"
                  role="status"
                >
                  <Spinner size={14} />
                  <span>{t(ux.modelCatalogLoading)}</span>
                </div>
              ) : errorText ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
                  data-testid="herdr-model-catalog-error"
                  role="alert"
                >
                  <span className="min-w-0 flex-1 break-words">
                    {errorText}
                  </span>
                  <Button
                    data-testid="herdr-model-catalog-retry"
                    disabled={loading}
                    onClick={() => setRetryNonce((n) => n + 1)}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon icon={RefreshIcon} size={12} />
                    <span>{t(commonMessages.retry)}</span>
                  </Button>
                </div>
              ) : models.length === 0 ? (
                <p
                  className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-muted-foreground"
                  data-testid="herdr-model-catalog-empty"
                >
                  {t(ux.modelCatalogEmpty)}
                </p>
              ) : (
                <>
                  {!simple && catalog?.stale ? (
                    <p
                      className="rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground"
                      data-testid="herdr-model-catalog-stale-note"
                    >
                      {t(ux.modelCatalogStaleNote)}
                    </p>
                  ) : null}

                  <ul
                    className="flex flex-col gap-1.5"
                    data-testid="herdr-model-catalog-list"
                  >
                    {models.map((opt) => {
                      const isActive =
                        normalizedCurrent.length > 0 &&
                        (opt.id.toLowerCase() === normalizedCurrent ||
                          opt.display_name.toLowerCase() === normalizedCurrent);
                      return (
                        <li
                          className={cn(
                            "flex flex-col gap-1 rounded-xl border px-3 py-2",
                            isActive
                              ? "border-foreground/50 bg-muted/50"
                              : "border-border bg-background",
                          )}
                          data-active={isActive ? "true" : undefined}
                          data-testid={`herdr-model-option-${opt.id}`}
                          key={`${opt.agent}:${opt.id}`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                {opt.display_name || opt.id}
                              </span>
                              {isActive ? (
                                <span className="rounded-full border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-status-success-text)]">
                                  {t(ux.modelCatalogActiveBadge)}
                                </span>
                              ) : null}
                              {opt.fast ? (
                                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                  {t(ux.modelCatalogFastBadge)}
                                </span>
                              ) : null}
                            </div>
                            {!simple ? (
                              <code className="font-mono text-[10px] text-muted-foreground">
                                {opt.id}
                              </code>
                            ) : null}
                          </div>

                          {Array.isArray(opt.efforts) &&
                          opt.efforts.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                              {opt.efforts.map((eff) => (
                                <span
                                  className={cn(
                                    "rounded border px-1.5 py-0.5",
                                    eff === opt.default_effort
                                      ? "border-foreground/40 bg-card font-medium text-foreground"
                                      : "border-border bg-muted/40 text-muted-foreground",
                                  )}
                                  key={eff}
                                >
                                  {eff === opt.default_effort
                                    ? t(ux.modelCatalogDefaultEffort, {
                                        effort: eff,
                                      })
                                    : eff}
                                </span>
                              ))}
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}

              {/* Honest switch guidance reusing Wave 2A's switch-to-live-terminal flow */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
                <span className="min-w-0 flex-1 leading-snug">
                  {t(
                    simple
                      ? ux.modelCatalogSwitchHintSimple
                      : ux.modelCatalogSwitchHintExpert,
                  )}
                </span>
                {onSwitchToLiveTerminal ? (
                  <Button
                    data-testid="herdr-model-catalog-switch-live"
                    onClick={() => {
                      setOpen(false);
                      onSwitchToLiveTerminal();
                    }}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon icon={ComputerTerminal01Icon} size={12} />
                    <span>{t(ux.slashBridgeSwitchAction)}</span>
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
});

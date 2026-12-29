import {
  Alert02Icon,
  FolderOpenIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { showToast } from "@/components/ui/toast-store";
import type { MarkdownEditorLeaveGuard } from "@/features/library/markdown-preview-editor-lingerx/markdown-preview-editor";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  DEFAULT_DROP_INBOX_RULES,
  parseDropInboxRulesMarkdown,
  prepareDropInboxEditorMarkdown,
  renderDropInboxRulesMarkdown,
} from "./drop-inbox-rules-codec";
import { toSafeStorageCount } from "./storage-count-format";
import {
  formatFriendlyHomePath,
  type DesktopAssistantDropInboxStatus,
  type DesktopAssistantDropInboxUpdateRequest,
} from "./storage-manager-client";
import { storageManagerMessages as m } from "./storage-manager.messages";

const LazyMarkdownPreviewEditor = lazy(async () => ({
  default: (
    await import("@/features/library/markdown-preview-editor-lingerx/markdown-preview-editor")
  ).MarkdownPreviewEditor,
}));

export interface DropInboxRulesDialogProps {
  readonly agentId: string;
  readonly displayName: string;
  readonly effectivePath: string;
  readonly mode: "simple" | "expert";
  readonly onClose: () => void;
  readonly onConfigureDropInbox?: (
    request: DesktopAssistantDropInboxUpdateRequest,
  ) => Promise<DesktopAssistantDropInboxStatus>;
  readonly onGetDropInbox?: (request: {
    readonly agentId: string;
  }) => Promise<DesktopAssistantDropInboxStatus>;
  readonly onOpenFolder: () => void;
}

function joinPreviewPath(basePath: string, child: string): string {
  const clean = basePath.replace(/[\\/]+$/u, "");
  const sep = clean.includes("\\") ? "\\" : "/";
  return clean ? `${clean}${sep}${child}` : child;
}

function matchesInbox(
  status: DesktopAssistantDropInboxStatus,
  agentId: string,
) {
  return (
    status.agent_id === agentId &&
    typeof status.enabled === "boolean" &&
    status.rules?.enabled === status.enabled &&
    typeof status.rules_exists === "boolean" &&
    (!status.enabled || status.rules_exists)
  );
}

function inboxMarkdown(status: DesktopAssistantDropInboxStatus): string {
  return status.rules_markdown?.trim()
    ? status.rules_markdown
    : renderDropInboxRulesMarkdown(status.rules);
}

export default function DropInboxRulesDialog({
  agentId,
  displayName,
  effectivePath,
  mode,
  onClose,
  onConfigureDropInbox,
  onGetDropInbox,
  onOpenFolder,
}: DropInboxRulesDialogProps) {
  const t = useT();
  const leaveGuardRef = useRef<MarkdownEditorLeaveGuard | null>(null);
  const [status, setStatus] = useState<DesktopAssistantDropInboxStatus | null>(
    null,
  );
  const [markdown, setMarkdown] = useState<string>(() =>
    renderDropInboxRulesMarkdown(DEFAULT_DROP_INBOX_RULES),
  );
  const [editorRevision, setEditorRevision] = useState(0);
  const [loading, setLoading] = useState(Boolean(onGetDropInbox));
  const [dirty, setDirty] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleDirtyChange = useCallback((changed: boolean) => {
    setDirty(changed);
    if (!changed) setErrorMessage(null);
  }, []);

  const bridgeAvailable = Boolean(onGetDropInbox && onConfigureDropInbox);

  const canRead = Boolean(onGetDropInbox);
  // Parent refreshes recreate bridge callbacks. Only a different resource
  // should replace the document that owns the current draft.
  const loadRules = useEffectEvent(async (cancelled: () => boolean) => {
    if (!onGetDropInbox) return;
    try {
      const fetched = await onGetDropInbox({ agentId });
      if (cancelled()) return;
      if (!matchesInbox(fetched, agentId))
        throw new Error("Invalid Inbox status");
      setStatus(fetched);
      setErrorMessage(null);
      setMarkdown(inboxMarkdown(fetched));
    } catch {
      if (!cancelled()) {
        setStatus(null);
        setErrorMessage(t(m.dropInboxLoadError));
      }
    } finally {
      if (!cancelled()) setLoading(false);
    }
  });
  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    void loadRules(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [agentId, canRead]);

  function requestClose(): void {
    const guard = leaveGuardRef.current;
    if (guard && guard.hasUnsavedChanges()) {
      guard.requestLeave(onClose);
      return;
    }
    onClose();
  }

  async function handleToggleEnabled(): Promise<void> {
    if (
      !onConfigureDropInbox ||
      toggling ||
      status?.agent_id !== agentId ||
      leaveGuardRef.current?.hasUnsavedChanges()
    )
      return;
    const nextEnabled = !(status?.enabled === true);
    setToggling(true);
    setErrorMessage(null);
    try {
      const updated = await onConfigureDropInbox({
        agentId,
        enabled: nextEnabled,
      });
      if (
        !matchesInbox(updated, agentId) ||
        !updated.rules_exists ||
        updated.enabled !== nextEnabled
      )
        throw new Error("Switch not applied");
      setStatus(updated);
      setMarkdown(inboxMarkdown(updated));
      setEditorRevision((rev) => rev + 1);
      showToast({
        message: t(
          updated.enabled ? m.dropInboxEnabledToast : m.dropInboxPausedToast,
          { name: displayName },
        ),
        tone: updated.enabled ? "success" : "neutral",
      });
    } catch {
      setErrorMessage(t(m.dropInboxSaveError));
    } finally {
      setToggling(false);
    }
  }

  async function handleSaveRulesMarkdown(nextMarkdown: string): Promise<void> {
    const submitted = prepareDropInboxEditorMarkdown(nextMarkdown);
    const parsed = parseDropInboxRulesMarkdown(submitted);
    if (!submitted.trim() || !parsed.ok) {
      const msg =
        parsed.error === "too_large"
          ? t(m.dropInboxRulesTooLargeError)
          : parsed.error === "unknown_frontmatter_key"
            ? t(m.dropInboxUnknownKeyError, { key: parsed.unknownKey ?? "" })
            : t(m.dropInboxFrontmatterError);
      setErrorMessage(msg);
      throw new Error(msg);
    }
    if (!onConfigureDropInbox || toggling || status?.agent_id !== agentId) {
      const msg = t(m.dropInboxBridgeUnavailableHint);
      setErrorMessage(msg);
      throw new Error(msg);
    }
    setErrorMessage(null);
    let updated: DesktopAssistantDropInboxStatus;
    try {
      updated = await onConfigureDropInbox({
        agentId,
        enabled: parsed.rules.enabled,
        rulesMarkdown: submitted,
      });
    } catch {
      const msg = t(m.dropInboxSaveError);
      setErrorMessage(msg);
      throw new Error(msg);
    }
    if (
      !matchesInbox(updated, agentId) ||
      updated.enabled !== parsed.rules.enabled ||
      !updated.rules_exists
    ) {
      const msg = t(m.dropInboxSaveError);
      setErrorMessage(msg);
      throw new Error(msg);
    }
    setStatus(updated);
    // Discard can return to the service state without accepting a reconstructed
    // document as a successful write. The editor retains its dirty draft.
    setMarkdown(inboxMarkdown(updated));
    if (updated.rules_markdown !== submitted) {
      const msg = t(m.dropInboxPartialSyncNotice);
      setErrorMessage(msg);
      throw new Error(msg);
    }
    showToast({
      message: t(m.dropInboxSavedToast),
      tone: "success",
    });
  }

  const loaded = canRead && status?.agent_id === agentId;
  const processedCount = toSafeStorageCount(status?.processed_count);
  const rejectedCount = toSafeStorageCount(status?.rejected_count);
  const isEnabled = loaded && status.enabled;
  const isWatching = isEnabled && status?.watcher_active === true;
  const inboxPath =
    status?.inbox_path || joinPreviewPath(effectivePath, "Inbox");
  const outboxPath =
    status?.outbox_path || joinPreviewPath(effectivePath, "Outbox");
  const displayInboxPath =
    mode === "expert" ? inboxPath : formatFriendlyHomePath(inboxPath);
  const displayOutboxPath =
    mode === "expert" ? outboxPath : formatFriendlyHomePath(outboxPath);

  return (
    <ModalDialog
      className="max-w-3xl"
      onClose={requestClose}
      size="lg"
      title={t(m.dropInboxDialogTitle, { name: displayName })}
    >
      <div
        className="flex flex-col gap-3 px-5 pb-5 pt-2 text-xs"
        data-testid="drop-inbox-rules-dialog"
      >
        <section className="flex flex-col gap-2.5 rounded-xl border border-border/75 bg-muted/25 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={cn(
                  "inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium",
                  isWatching
                    ? "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
                    : isEnabled
                      ? "bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
                      : "bg-muted text-muted-foreground",
                )}
                data-testid="drop-inbox-status-badge"
                data-watcher-active={String(isWatching)}
              >
                {t(
                  !loaded
                    ? m.dropInboxStatusUnknown
                    : isWatching
                      ? m.dropInboxStatusWatching
                      : !isEnabled
                        ? m.dropInboxStatusOff
                        : status?.watcher_active === false
                          ? m.dropInboxStatusPaused
                          : m.dropInboxWatcherUnknown,
                )}
              </span>
              {status && (processedCount > 0 || rejectedCount > 0) ? (
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {t(m.dropInboxCounters, {
                    processed: processedCount,
                    rejected: rejectedCount,
                  })}
                </span>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {bridgeAvailable ? (
                <Button
                  data-testid="drop-inbox-toggle-btn"
                  data-voice-risk="confirm"
                  disabled={!loaded || loading || toggling || dirty}
                  loading={toggling}
                  onClick={() => void handleToggleEnabled()}
                  size="compact"
                  tone={isEnabled ? "secondary" : "primary"}
                  type="button"
                >
                  {t(
                    isEnabled
                      ? m.dropInboxDisableAction
                      : m.dropInboxEnableAction,
                  )}
                </Button>
              ) : null}
              <Button onClick={onOpenFolder} size="compact" type="button">
                <Icon icon={FolderOpenIcon} size={13} />
                {t(m.assistantOpenFolderAction)}
              </Button>
            </div>
          </div>

          <div className="grid gap-1.5 font-mono text-[11px] text-muted-foreground sm:grid-cols-2">
            <div className="min-w-0 rounded-md bg-background/60 px-2 py-1">
              <span className="font-sans text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(m.dropInboxPathLabel)}
              </span>
              <p className="truncate text-foreground" title={displayInboxPath}>
                {displayInboxPath}
              </p>
            </div>
            <div className="min-w-0 rounded-md bg-background/60 px-2 py-1">
              <span className="font-sans text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(m.dropInboxOutboxPathLabel)}
              </span>
              <p className="truncate text-foreground" title={displayOutboxPath}>
                {displayOutboxPath}
              </p>
            </div>
          </div>

          <p className="flex items-start gap-1.5 text-[11px] leading-4 text-muted-foreground">
            <Icon className="mt-0.5 shrink-0" icon={Shield01Icon} size={13} />
            <span>{t(m.dropInboxSafetyNote)}</span>
          </p>
        </section>

        {!bridgeAvailable ? (
          <div
            className="flex items-start gap-2 rounded-lg border border-border/75 bg-muted/35 px-3 py-2 text-[11px] leading-4 text-muted-foreground"
            data-testid="drop-inbox-bridge-unavailable"
            role="status"
          >
            <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
            <span>{t(m.dropInboxBridgeUnavailableHint)}</span>
          </div>
        ) : null}

        {errorMessage ? (
          <div
            className="flex items-start gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-[11px] leading-4 text-[var(--app-status-danger-text)]"
            data-testid="drop-inbox-error"
            role="alert"
          >
            <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {/* Reused #2000 Markdown Preview Editor for Inbox/_RULES.md (0 new form pages) */}
        {canRead && (loading || loaded) && onConfigureDropInbox ? (
          <div
            inert={toggling}
            className="min-h-[340px] overflow-hidden rounded-xl border border-border/75 bg-background"
          >
            {loading ? (
              <div
                aria-busy="true"
                className="space-y-3 p-4"
                data-testid="drop-inbox-loading"
              >
                <Skeleton className="h-9 w-full rounded-lg" />
                <Skeleton className="h-32 w-full rounded-lg" />
                <Skeleton className="h-24 w-full rounded-lg" />
              </div>
            ) : (
              <Suspense
                fallback={
                  <div className="space-y-3 p-4">
                    <Skeleton className="h-9 w-full rounded-lg" />
                    <Skeleton className="h-40 w-full rounded-lg" />
                  </div>
                }
              >
                <LazyMarkdownPreviewEditor
                  ariaLabel={t(m.dropInboxEditorAria, { name: displayName })}
                  initialMarkdown={markdown}
                  leaveGuardRef={leaveGuardRef}
                  onDirtyChange={handleDirtyChange}
                  onSave={handleSaveRulesMarkdown}
                  resetKey={`drop-inbox:${agentId}:${editorRevision}`}
                />
              </Suspense>
            )}
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}

import {
  Alert02Icon,
  ArrowTurnBackwardIcon,
  ArrowTurnForwardIcon,
  CheckmarkCircle02Icon,
  FloppyDiskIcon,
  PencilEdit01Icon,
  SourceCodeIcon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
} from "react";
import { UNSAFE_DataRouterContext, useBlocker } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useT } from "@/i18n/use-translation";

import {
  canRedoDraft,
  canUndoDraft,
  commitDraftChange,
  createDraftHistory,
  redoDraft,
  resetDraftHistory,
  undoDraft,
} from "./draft-history";
import {
  addFrontmatterProperty,
  deleteFrontmatterProperty,
  parseFrontmatterDocument,
  renameFrontmatterProperty,
  replaceFrontmatterBody,
  updateFrontmatterPropertyType,
  updateFrontmatterPropertyValue,
  type FrontmatterPropertyType,
} from "./frontmatter-codec";
import {
  applyInlineMarkdownFormat,
  type InlineFormatKind,
} from "./markdown-block-codec";
import { MarkdownInlineFormatToolbar } from "./markdown-inline-format-toolbar";
import { MarkdownPreviewBody } from "./markdown-preview-body";
import { markdownPreviewEditorMessages as m } from "./markdown-preview-editor-lingerx.messages";
import { MarkdownPreviewProperties } from "./markdown-preview-properties";

export type MarkdownPreviewMode = "preview" | "source";

export interface MarkdownEditorLeaveGuard {
  /**
   * Checks whether there are unsaved edits before closing a drawer/panel or
   * switching documents. Invokes `proceed` immediately when clean, or opens
   * the Save / Discard / Continue confirmation dialog when dirty.
   */
  requestLeave(proceed: () => void): void;
  hasUnsavedChanges(): boolean;
}

export interface MarkdownPreviewEditorProps {
  readonly ariaLabel: string;
  readonly assetBaseUrl?: string;
  readonly initialMarkdown: string;
  readonly leaveGuardRef?: MutableRefObject<MarkdownEditorLeaveGuard | null>;
  readonly onSave: (nextMarkdown: string) => Promise<void>;
  readonly resetKey: string;
}

interface PendingLeaveAction {
  readonly proceed: () => void;
  readonly cancel?: () => void;
}

const SAVED_BADGE_DURATION_MS = 2400;

/**
 * Lazy-loaded local Markdown Preview Editor with visual Front-matter
 * properties table, inline click-to-edit preview, zero-loss Source view toggle,
 * unified Undo/Redo, explicit unsaved state, and leave confirmation.
 */
export function MarkdownPreviewEditor({
  ariaLabel,
  assetBaseUrl,
  initialMarkdown,
  leaveGuardRef,
  onSave,
  resetKey,
}: MarkdownPreviewEditorProps) {
  const t = useT();
  const inDataRouter = useContext(UNSAFE_DataRouterContext) !== null;
  const [mode, setMode] = useState<MarkdownPreviewMode>("preview");
  const [savedMarkdown, setSavedMarkdown] = useState(initialMarkdown);
  const [history, setHistory] = useState(() =>
    createDraftHistory(initialMarkdown),
  );
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const [prevInitialMarkdown, setPrevInitialMarkdown] =
    useState(initialMarkdown);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<PendingLeaveAction | null>(
    null,
  );
  const [sourceHasSelection, setSourceHasSelection] = useState(false);
  const [sourceLinkPromptOpen, setSourceLinkPromptOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const sourceTextareaRef = useRef<HTMLTextAreaElement>(null);
  const allowNextNavigationRef = useRef(false);
  const savedBadgeTimerRef = useRef<number | undefined>(undefined);

  // Reset buffer when switching to a different document.
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setPrevInitialMarkdown(initialMarkdown);
    setSavedMarkdown(initialMarkdown);
    setHistory(resetDraftHistory(initialMarkdown));
    setSaveError(null);
    setJustSaved(false);
    setPendingLeave(null);
  } else if (
    initialMarkdown !== prevInitialMarkdown &&
    history.present === savedMarkdown
  ) {
    // Sync clean buffer when external content refreshes (e.g. preview refresh).
    setPrevInitialMarkdown(initialMarkdown);
    setSavedMarkdown(initialMarkdown);
    setHistory(resetDraftHistory(initialMarkdown));
  }

  const draftMarkdown = history.present;
  const isDirty = draftMarkdown !== savedMarkdown;
  const canUndo = canUndoDraft(history);
  const canRedo = canRedoDraft(history);
  const parsed = useMemo(
    () => parseFrontmatterDocument(draftMarkdown),
    [draftMarkdown],
  );

  useEffect(() => {
    return () => {
      if (savedBadgeTimerRef.current !== undefined) {
        window.clearTimeout(savedBadgeTimerRef.current);
      }
    };
  }, []);

  // Warn browser tab close/reload when unsaved changes exist.
  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isDirty]);

  const commitDraft = useCallback(
    (nextMarkdown: string, coalesceKey?: string) => {
      setSaveError(null);
      setJustSaved(false);
      setHistory((current) =>
        commitDraftChange(current, nextMarkdown, { coalesceKey }),
      );
    },
    [],
  );

  const handleUndo = useCallback(() => {
    setSaveError(null);
    setJustSaved(false);
    setHistory((current) => undoDraft(current));
  }, []);

  const handleRedo = useCallback(() => {
    setSaveError(null);
    setJustSaved(false);
    setHistory((current) => redoDraft(current));
  }, []);

  const handleDiscard = useCallback(() => {
    setSaveError(null);
    setJustSaved(false);
    setHistory(resetDraftHistory(savedMarkdown));
  }, [savedMarkdown]);

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (!isDirty || saving) return true;
    setSaving(true);
    setSaveError(null);
    const snapshot = draftMarkdown;
    try {
      await onSave(snapshot);
      setSavedMarkdown(snapshot);
      setPrevInitialMarkdown(snapshot);
      setJustSaved(true);
      if (savedBadgeTimerRef.current !== undefined) {
        window.clearTimeout(savedBadgeTimerRef.current);
      }
      savedBadgeTimerRef.current = window.setTimeout(() => {
        setJustSaved(false);
      }, SAVED_BADGE_DURATION_MS);
      return true;
    } catch (error) {
      if (
        error instanceof TeamHubError &&
        (error.status === 409 || error.code === "VERSION_CONFLICT")
      ) {
        setSaveError(t(m.saveConflict));
      } else {
        setSaveError(t(m.saveFailed));
      }
      return false;
    } finally {
      setSaving(false);
    }
  }, [draftMarkdown, isDirty, onSave, saving, t]);

  // Expose imperative leave guard to drawer/panel close buttons.
  useEffect(() => {
    if (!leaveGuardRef) return;
    leaveGuardRef.current = {
      hasUnsavedChanges: () => isDirty,
      requestLeave: (proceed: () => void) => {
        if (!isDirty) {
          proceed();
          return;
        }
        setPendingLeave({ proceed });
      },
    };
    return () => {
      leaveGuardRef.current = null;
    };
  }, [isDirty, leaveGuardRef]);

  const handleRouterBlocked = useCallback(
    (controls: { proceed: () => void; reset: () => void }) => {
      setPendingLeave({
        proceed: controls.proceed,
        cancel: controls.reset,
      });
    },
    [],
  );

  // Unified shortcuts: Cmd/Ctrl+S save, Cmd/Ctrl+Z undo, Cmd/Ctrl+Shift+Z / Ctrl+Y redo.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.altKey) return;

      const lower = event.key.toLowerCase();
      if (lower === "s" && !event.shiftKey) {
        event.preventDefault();
        void handleSave();
        return;
      }
      if (lower === "z") {
        event.preventDefault();
        if (event.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
        return;
      }
      if (event.ctrlKey && !event.metaKey && !event.shiftKey && lower === "y") {
        event.preventDefault();
        handleRedo();
      }
    };
    root.addEventListener("keydown", handleKeyDown);
    return () => root.removeEventListener("keydown", handleKeyDown);
  }, [handleRedo, handleSave, handleUndo]);

  function applySourceFormat(kind: InlineFormatKind, linkUrl?: string) {
    const el = sourceTextareaRef.current;
    const start = el?.selectionStart ?? 0;
    const end = el?.selectionEnd ?? draftMarkdown.length;
    const result = applyInlineMarkdownFormat(
      draftMarkdown,
      start,
      end,
      kind,
      linkUrl,
    );
    commitDraft(result.text);
    requestAnimationFrame(() => {
      const node = sourceTextareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(result.selectionStart, result.selectionEnd);
      setSourceHasSelection(result.selectionEnd > result.selectionStart);
    });
  }

  function handleSourceKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      const lower = event.key.toLowerCase();
      if (lower === "b") {
        event.preventDefault();
        applySourceFormat("bold");
      } else if (lower === "i") {
        event.preventDefault();
        applySourceFormat("italic");
      } else if (lower === "e") {
        event.preventDefault();
        applySourceFormat("code");
      } else if (lower === "k") {
        event.preventDefault();
        setSourceLinkPromptOpen(true);
      }
    }
  }

  const isMac =
    typeof navigator !== "undefined" &&
    /mac/iu.test(navigator.platform || navigator.userAgent);
  const saveShortcutLabel = isMac ? "\u2318S" : "Ctrl+S";

  const modeTabs: readonly SegmentedTab<MarkdownPreviewMode>[] = useMemo(
    () => [
      {
        id: "preview",
        label: (
          <>
            <Icon icon={PencilEdit01Icon} size={13} />
            <span>{t(m.modePreview)}</span>
          </>
        ),
      },
      {
        id: "source",
        label: (
          <>
            <Icon icon={SourceCodeIcon} size={13} />
            <span>{t(m.modeSource)}</span>
          </>
        ),
      },
    ],
    [t],
  );

  return (
    <div
      className="flex min-h-full flex-col bg-app-surface text-app-ink"
      data-testid="md-preview-editor"
      ref={rootRef}
    >
      {inDataRouter ? (
        <DataRouterLeaveBlocker
          allowNextNavigationRef={allowNextNavigationRef}
          onBlocked={handleRouterBlocked}
          when={isDirty}
        />
      ) : null}

      {/* Sticky quiet top bar: Read & Edit / Source toggle + Undo/Redo + Unsaved/Save/Discard */}
      <div
        className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-app-surface/95 px-3 py-2 backdrop-blur-xs sm:px-5"
        data-testid="md-editor-topbar"
      >
        <SegmentedTabs
          items={modeTabs}
          label={t(m.modeGroupAria)}
          onChange={(nextMode) => {
            setSourceLinkPromptOpen(false);
            setSourceHasSelection(false);
            setMode(nextMode);
          }}
          value={mode}
        />

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex items-center gap-0.5 rounded-md border border-border/70 bg-card p-0.5">
            <button
              aria-label={t(m.undo)}
              className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
              data-testid="md-editor-undo"
              disabled={!canUndo || saving}
              onClick={handleUndo}
              title={t(m.undo)}
              type="button"
            >
              <Icon icon={ArrowTurnBackwardIcon} size={14} />
            </button>
            <button
              aria-label={t(m.redo)}
              className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
              data-testid="md-editor-redo"
              disabled={!canRedo || saving}
              onClick={handleRedo}
              title={t(m.redo)}
              type="button"
            >
              <Icon icon={ArrowTurnForwardIcon} size={14} />
            </button>
          </div>

          {isDirty ? (
            <span
              className="inline-flex items-center gap-1.5 rounded-full bg-[var(--app-status-warning-surface)] px-2 py-0.5 text-xs font-medium text-app-warning"
              data-testid="md-editor-unsaved"
              role="status"
            >
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-app-warning"
              />
              {t(m.unsaved)}
            </span>
          ) : justSaved ? (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-app-status-success-surface px-2 py-0.5 text-xs font-medium text-app-status-success-text"
              data-testid="md-editor-saved"
              role="status"
            >
              <Icon icon={CheckmarkCircle02Icon} size={13} />
              {t(m.saved)}
            </span>
          ) : null}

          {isDirty ? (
            <Button
              data-testid="md-editor-discard"
              data-voice-risk="never"
              disabled={saving}
              onClick={handleDiscard}
              size="compact"
              tone="ghost"
            >
              {t(m.discardChanges)}
            </Button>
          ) : null}

          <Button
            aria-label={t(m.saveWithShortcut, { shortcut: saveShortcutLabel })}
            data-testid="md-editor-save"
            disabled={!isDirty}
            loading={saving}
            onClick={() => void handleSave()}
            size="compact"
            title={t(m.saveWithShortcut, { shortcut: saveShortcutLabel })}
            tone="primary"
          >
            {saving ? null : <Icon icon={FloppyDiskIcon} size={13} />}
            <span>{saving ? t(m.saving) : t(m.save)}</span>
          </Button>
        </div>
      </div>

      {saveError ? (
        <div
          className="flex items-center gap-2 border-b border-app-danger-border bg-app-status-danger-surface px-4 py-2 text-xs text-app-danger"
          data-testid="md-editor-save-error"
          role="alert"
        >
          <Icon className="shrink-0" icon={Alert02Icon} size={14} />
          <span>{saveError}</span>
        </div>
      ) : null}

      {/* Main content area */}
      {mode === "preview" ? (
        <article
          aria-label={ariaLabel}
          className="read-only-blocknote-document mx-auto w-full max-w-[var(--app-content-width,708px)] min-w-0 flex-1 px-4 py-6 sm:px-6 sm:py-8"
          data-content-renderer="markdown-preview-editor"
          data-editable="true"
        >
          <MarkdownPreviewProperties
            onAddProperty={(key, type) =>
              commitDraft(addFrontmatterProperty(draftMarkdown, key, type))
            }
            onChangePropertyType={(entryId, type: FrontmatterPropertyType) =>
              commitDraft(
                updateFrontmatterPropertyType(draftMarkdown, entryId, type),
              )
            }
            onChangePropertyValue={(entryId, value, coalesceKey) =>
              commitDraft(
                updateFrontmatterPropertyValue(draftMarkdown, entryId, value),
                coalesceKey,
              )
            }
            onDeleteProperty={(entryId) =>
              commitDraft(deleteFrontmatterProperty(draftMarkdown, entryId))
            }
            onRenameProperty={(entryId, nextKey) =>
              commitDraft(
                renameFrontmatterProperty(draftMarkdown, entryId, nextKey),
              )
            }
            onSwitchToSource={() => setMode("source")}
            parsed={parsed}
          />
          <MarkdownPreviewBody
            assetBaseUrl={assetBaseUrl}
            body={parsed.body}
            onChangeBody={(nextBody, coalesceKey) =>
              commitDraft(
                replaceFrontmatterBody(draftMarkdown, nextBody),
                coalesceKey,
              )
            }
          />
        </article>
      ) : (
        <div
          className="mx-auto flex w-full max-w-[var(--app-content-width,708px)] flex-1 flex-col px-4 py-5 sm:px-6"
          data-testid="md-source-view"
        >
          {sourceHasSelection || sourceLinkPromptOpen ? (
            <MarkdownInlineFormatToolbar
              linkPromptOpen={sourceLinkPromptOpen}
              onApplyFormat={applySourceFormat}
              onLinkPromptOpenChange={setSourceLinkPromptOpen}
            />
          ) : null}
          <textarea
            aria-label={t(m.sourceEditorAria)}
            className="min-h-[460px] w-full flex-1 resize-y rounded-lg border border-border bg-muted/20 p-4 font-mono text-[13px] leading-6 text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="md-source-textarea"
            onChange={(event) => {
              commitDraft(event.target.value, "source-editor");
              setSourceHasSelection(
                event.currentTarget.selectionEnd >
                  event.currentTarget.selectionStart,
              );
            }}
            onKeyDown={handleSourceKeyDown}
            onKeyUp={(event) =>
              setSourceHasSelection(
                event.currentTarget.selectionEnd >
                  event.currentTarget.selectionStart,
              )
            }
            onMouseUp={(event) =>
              setSourceHasSelection(
                event.currentTarget.selectionEnd >
                  event.currentTarget.selectionStart,
              )
            }
            onSelect={(event) =>
              setSourceHasSelection(
                event.currentTarget.selectionEnd >
                  event.currentTarget.selectionStart,
              )
            }
            ref={sourceTextareaRef}
            spellCheck={false}
            value={draftMarkdown}
          />
        </div>
      )}

      {/* Unsaved leave confirmation dialog */}
      {pendingLeave ? (
        <ModalDialog
          closeOnBackdrop
          description={t(m.unsavedDialogDescription)}
          footer={
            <>
              <Button
                data-autofocus
                data-testid="md-unsaved-continue"
                disabled={saving}
                onClick={() => {
                  const action = pendingLeave;
                  setPendingLeave(null);
                  action.cancel?.();
                }}
                tone="secondary"
              >
                {t(m.unsavedDialogContinue)}
              </Button>
              <Button
                data-testid="md-unsaved-discard"
                data-voice-risk="never"
                disabled={saving}
                onClick={() => {
                  const action = pendingLeave;
                  allowNextNavigationRef.current = true;
                  handleDiscard();
                  setPendingLeave(null);
                  action.proceed();
                }}
                tone="danger"
              >
                {t(m.unsavedDialogDiscard)}
              </Button>
              <Button
                data-testid="md-unsaved-save"
                loading={saving}
                onClick={() => {
                  void (async () => {
                    const action = pendingLeave;
                    const ok = await handleSave();
                    if (!ok) {
                      setPendingLeave(null);
                      action.cancel?.();
                      return;
                    }
                    allowNextNavigationRef.current = true;
                    setPendingLeave(null);
                    action.proceed();
                  })();
                }}
                tone="primary"
              >
                {t(m.unsavedDialogSave)}
              </Button>
            </>
          }
          onClose={() => {
            const action = pendingLeave;
            setPendingLeave(null);
            action.cancel?.();
          }}
          size="sm"
          title={t(m.unsavedDialogTitle)}
        >
          {null}
        </ModalDialog>
      ) : null}
    </div>
  );
}

function DataRouterLeaveBlocker({
  allowNextNavigationRef,
  onBlocked,
  when,
}: {
  readonly allowNextNavigationRef: MutableRefObject<boolean>;
  readonly onBlocked: (controls: {
    proceed: () => void;
    reset: () => void;
  }) => void;
  readonly when: boolean;
}) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (allowNextNavigationRef.current) {
      allowNextNavigationRef.current = false;
      return false;
    }
    if (!when) return false;
    if (nextLocation.pathname === "/login") return false;
    return (
      currentLocation.pathname !== nextLocation.pathname ||
      currentLocation.search !== nextLocation.search
    );
  });

  useEffect(() => {
    if (blocker.state === "blocked") {
      onBlocked({
        proceed: () => blocker.proceed(),
        reset: () => blocker.reset(),
      });
    }
  }, [blocker, onBlocked]);

  return null;
}

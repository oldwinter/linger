import {
  Alert02Icon,
  ArrowTurnBackwardIcon,
  ArrowTurnForwardIcon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  FloppyDiskIcon,
  PencilEdit01Icon,
  SourceCodeIcon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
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
  markdownDirtyGuardRegistry,
  useHasAnyDirtyMarkdownEditor,
  useIsRouterBlockerLeader,
  usePanelTabGuardId,
} from "./dirty-guard-registry";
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
  fromTextareaSourceValue,
  toTextareaSourceValue,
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
  requestLeave(proceed: () => void, cancel?: () => void): void;
  hasUnsavedChanges(): boolean;
}

export interface MarkdownRemoteConflict {
  readonly latestMarkdown: string;
  readonly latestVersionId: string;
  readonly latestVersionNumber?: number;
  readonly onAdoptLatest: () => void;
  readonly onOverwriteSave: (nextMarkdown: string) => Promise<void>;
}

export interface MarkdownPreviewEditorProps {
  readonly ariaLabel: string;
  readonly assetBaseUrl?: string;
  readonly documentId?: string;
  readonly initialMarkdown: string;
  readonly leaveGuardRef?: MutableRefObject<MarkdownEditorLeaveGuard | null>;
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly onSave: (nextMarkdown: string) => Promise<void>;
  readonly remoteConflict?: MarkdownRemoteConflict;
  readonly resetKey: string;
}

interface PendingLeaveAction {
  readonly id: number;
  readonly proceed: () => void;
  readonly cancel?: () => void;
}

const SAVED_BADGE_DURATION_MS = 2400;
const COPIED_BADGE_DURATION_MS = 2000;

/**
 * Lazy-loaded local Markdown Preview Editor with visual document properties
 * table, inline click-to-edit preview, zero-loss Source view toggle, unified
 * Undo/Redo, explicit unsaved state, remote conflict recovery, and multi-tab
 * leave confirmation.
 */
export function MarkdownPreviewEditor({
  ariaLabel,
  assetBaseUrl,
  documentId,
  initialMarkdown,
  leaveGuardRef,
  onDirtyChange,
  onSave,
  remoteConflict,
  resetKey,
}: MarkdownPreviewEditorProps) {
  const t = useT();
  const instanceId = useId();
  const panelTabId = usePanelTabGuardId();
  const inDataRouter = useContext(UNSAFE_DataRouterContext) !== null;
  const isRouterLeader = useIsRouterBlockerLeader(instanceId);
  const anyEditorDirty = useHasAnyDirtyMarkdownEditor();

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
  const [copiedDraft, setCopiedDraft] = useState(false);
  const [manualCopyText, setManualCopyText] = useState<string | null>(null);
  const [hasPendingPropertyInput, setHasPendingPropertyInput] = useState(false);
  const [propertiesResetNonce, setPropertiesResetNonce] = useState(0);
  const [pendingLeave, setPendingLeave] = useState<PendingLeaveAction | null>(
    null,
  );
  const [sourceHasSelection, setSourceHasSelection] = useState(false);
  const [sourceLinkPromptOpen, setSourceLinkPromptOpen] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const sourceTextareaRef = useRef<HTMLTextAreaElement>(null);
  const propertiesFlushRef = useRef<((md: string) => string) | null>(null);
  const bodyFlushRef = useRef<((body: string) => string) | null>(null);
  const savedBadgeTimerRef = useRef<number | undefined>(undefined);
  const copiedBadgeTimerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const editorGenRef = useRef(0);
  const leaveRequestIdRef = useRef(0);

  // Reset buffer when switching to a different document.
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setPrevInitialMarkdown(initialMarkdown);
    setSavedMarkdown(initialMarkdown);
    setHistory(resetDraftHistory(initialMarkdown));
    setSaveError(null);
    setJustSaved(false);
    setCopiedDraft(false);
    setManualCopyText(null);
    setHasPendingPropertyInput(false);
    setPropertiesResetNonce((n) => n + 1);
    setPendingLeave(null);
  } else if (
    initialMarkdown !== prevInitialMarkdown &&
    history.present === savedMarkdown &&
    !hasPendingPropertyInput
  ) {
    // Sync clean buffer when external content refreshes (never clobbering
    // unblurred property key renames or pending tag inputs).
    setPrevInitialMarkdown(initialMarkdown);
    setSavedMarkdown(initialMarkdown);
    setHistory(resetDraftHistory(initialMarkdown));
  }

  const draftMarkdown = history.present;
  const isDirty = draftMarkdown !== savedMarkdown || hasPendingPropertyInput;
  const canUndo = canUndoDraft(history);
  const canRedo = canRedoDraft(history);
  const parsed = useMemo(
    () => parseFrontmatterDocument(draftMarkdown),
    [draftMarkdown],
  );
  const sourceDisplayValue = useMemo(
    () => toTextareaSourceValue(draftMarkdown),
    [draftMarkdown],
  );

  const draftMarkdownRef = useRef(draftMarkdown);
  const savedMarkdownRef = useRef(savedMarkdown);
  const hasPendingPropertyInputRef = useRef(hasPendingPropertyInput);
  const isDirtyRef = useRef(isDirty);

  useLayoutEffect(() => {
    draftMarkdownRef.current = draftMarkdown;
    savedMarkdownRef.current = savedMarkdown;
    hasPendingPropertyInputRef.current = hasPendingPropertyInput;
    isDirtyRef.current = isDirty;
  }, [draftMarkdown, hasPendingPropertyInput, isDirty, savedMarkdown]);

  useLayoutEffect(() => {
    editorGenRef.current += 1;
    leaveRequestIdRef.current += 1;
  }, [resetKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      editorGenRef.current += 1;
      leaveRequestIdRef.current += 1;
      if (savedBadgeTimerRef.current !== undefined) {
        window.clearTimeout(savedBadgeTimerRef.current);
      }
      if (copiedBadgeTimerRef.current !== undefined) {
        window.clearTimeout(copiedBadgeTimerRef.current);
      }
    };
  }, []);

  // Notify host containers (DocumentVersionPreview / ArtifactPreviewSurface)
  // whenever dirty state changes so remote updates never unmount a dirty draft.
  useEffect(() => {
    onDirtyChange?.(isDirty);
    markdownDirtyGuardRegistry.setDirty(instanceId, isDirty);
  }, [instanceId, isDirty, onDirtyChange]);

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

  const handlePendingPropertyInputChange = useCallback(
    (hasPending: boolean) => {
      hasPendingPropertyInputRef.current = hasPending;
      setHasPendingPropertyInput(hasPending);
      const dirtyNow =
        draftMarkdownRef.current !== savedMarkdownRef.current || hasPending;
      isDirtyRef.current = dirtyNow;
      markdownDirtyGuardRegistry.setDirty(instanceId, dirtyNow);
      onDirtyChange?.(dirtyNow);
    },
    [instanceId, onDirtyChange],
  );

  const handleDiscard = useCallback(() => {
    setSaveError(null);
    setJustSaved(false);
    setManualCopyText(null);
    setCopiedDraft(false);
    const baseline = savedMarkdownRef.current;
    draftMarkdownRef.current = baseline;
    hasPendingPropertyInputRef.current = false;
    setHasPendingPropertyInput(false);
    setPropertiesResetNonce((n) => n + 1);
    isDirtyRef.current = false;
    markdownDirtyGuardRegistry.setDirty(instanceId, false);
    setHistory(resetDraftHistory(baseline));
  }, [instanceId]);

  /**
   * Synchronously flushes any unblurred property key renames, pending tag
   * inputs, or active heading/cell trim buffers into the latest Markdown string
   * before saving. Commits the flushed draft snapshot BEFORE clearing pending
   * property input state so no transient clean window can ever unmount a dirty
   * editor during a concurrent query error.
   */
  const flushPendingInputs = useCallback((): string => {
    let flushed = draftMarkdownRef.current;
    const hadPendingPropertyInput = hasPendingPropertyInputRef.current;
    if (propertiesFlushRef.current) {
      flushed = propertiesFlushRef.current(flushed);
    }
    if (bodyFlushRef.current) {
      const currentParsed = parseFrontmatterDocument(flushed);
      const nextBody = bodyFlushRef.current(currentParsed.body);
      if (nextBody !== currentParsed.body) {
        flushed = replaceFrontmatterBody(flushed, nextBody);
      }
    }
    if (flushed !== draftMarkdownRef.current) {
      draftMarkdownRef.current = flushed;
      setHistory((current) => commitDraftChange(current, flushed));
    }
    if (hadPendingPropertyInput) {
      hasPendingPropertyInputRef.current = false;
      setHasPendingPropertyInput(false);
      const dirtyNow = draftMarkdownRef.current !== savedMarkdownRef.current;
      isDirtyRef.current = dirtyNow;
      markdownDirtyGuardRegistry.setDirty(instanceId, dirtyNow);
      onDirtyChange?.(dirtyNow);
    }
    return flushed;
  }, [instanceId, onDirtyChange]);

  const runSave = useCallback(
    async (
      saveExecutor: (snapshot: string) => Promise<void>,
      allowWhenClean = false,
    ): Promise<boolean> => {
      if (saving) return false;
      const snapshot = flushPendingInputs();
      const dirtyNow = snapshot !== savedMarkdownRef.current;
      if (!dirtyNow && !allowWhenClean) return true;

      const startGen = editorGenRef.current;
      setSaving(true);
      setSaveError(null);
      try {
        await saveExecutor(snapshot);
        if (!mountedRef.current || editorGenRef.current !== startGen) {
          return false;
        }
        // Only clear dirty up to the exact saved snapshot; any characters or
        // unblurred property drafts typed while the upload was in flight remain
        // dirty and preserved in `history`.
        setSavedMarkdown(snapshot);
        savedMarkdownRef.current = snapshot;
        setPrevInitialMarkdown(snapshot);
        const stillDirtyAfterSave =
          draftMarkdownRef.current !== snapshot ||
          hasPendingPropertyInputRef.current;
        isDirtyRef.current = stillDirtyAfterSave;
        markdownDirtyGuardRegistry.setDirty(instanceId, stillDirtyAfterSave);
        if (!stillDirtyAfterSave) {
          setJustSaved(true);
          if (savedBadgeTimerRef.current !== undefined) {
            window.clearTimeout(savedBadgeTimerRef.current);
          }
          savedBadgeTimerRef.current = window.setTimeout(() => {
            if (mountedRef.current) setJustSaved(false);
          }, SAVED_BADGE_DURATION_MS);
        }
        return true;
      } catch (error) {
        if (!mountedRef.current || editorGenRef.current !== startGen) {
          return false;
        }
        if (
          error instanceof TeamHubError &&
          (error.status === 409 || error.code === "VERSION_CONFLICT")
        ) {
          setSaveError(t(m.saveConflict));
        } else if (
          error instanceof TeamHubError &&
          (error.status === 400 ||
            error.code === "NAME_CONFLICT" ||
            error.code === "INVALID_INPUT")
        ) {
          setSaveError(t(m.saveNameConflict));
        } else {
          setSaveError(t(m.saveFailed));
        }
        return false;
      } finally {
        if (mountedRef.current && editorGenRef.current === startGen) {
          setSaving(false);
        }
      }
    },
    [flushPendingInputs, instanceId, saving, t],
  );

  const handleSave = useCallback(
    () => runSave(onSave, false),
    [onSave, runSave],
  );

  const handleOverwriteSave = useCallback(() => {
    if (!remoteConflict) return Promise.resolve(false);
    return runSave(remoteConflict.onOverwriteSave, true);
  }, [remoteConflict, runSave]);

  const handleCopyDraft = useCallback(async () => {
    const content = flushPendingInputs();
    const writeText =
      typeof navigator !== "undefined"
        ? navigator.clipboard?.writeText
        : undefined;
    if (typeof writeText !== "function") {
      setCopiedDraft(false);
      setManualCopyText(content);
      return;
    }
    try {
      await writeText.call(navigator.clipboard, content);
      if (!mountedRef.current) return;
      setManualCopyText(null);
      setCopiedDraft(true);
      if (copiedBadgeTimerRef.current !== undefined) {
        window.clearTimeout(copiedBadgeTimerRef.current);
      }
      copiedBadgeTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopiedDraft(false);
      }, COPIED_BADGE_DURATION_MS);
    } catch {
      if (!mountedRef.current) return;
      setCopiedDraft(false);
      setManualCopyText(content);
    }
  }, [flushPendingInputs]);

  const handleAdoptLatest = useCallback(() => {
    if (!remoteConflict) return;
    const latest = remoteConflict.latestMarkdown;
    setSaveError(null);
    setJustSaved(false);
    setManualCopyText(null);
    setCopiedDraft(false);
    setSavedMarkdown(latest);
    savedMarkdownRef.current = latest;
    draftMarkdownRef.current = latest;
    hasPendingPropertyInputRef.current = false;
    setHasPendingPropertyInput(false);
    setPropertiesResetNonce((n) => n + 1);
    isDirtyRef.current = false;
    markdownDirtyGuardRegistry.setDirty(instanceId, false);
    setPrevInitialMarkdown(latest);
    setHistory(resetDraftHistory(latest));
    remoteConflict.onAdoptLatest();
  }, [instanceId, remoteConflict]);

  const openLeavePrompt = useCallback(
    (proceed: () => void, cancel?: () => void) => {
      if (!isDirtyRef.current) {
        proceed();
        return;
      }
      const nextId = ++leaveRequestIdRef.current;
      setPendingLeave({ id: nextId, proceed, cancel });
    },
    [],
  );

  const cancelPendingLeave = useCallback(() => {
    const action = pendingLeave;
    // Invalidate any in-flight save-and-leave callback so cancelling mid-save
    // can never trigger a surprise delayed navigation.
    leaveRequestIdRef.current += 1;
    setPendingLeave(null);
    action?.cancel?.();
  }, [pendingLeave]);

  // Register this editor instance in the unified multi-instance dirty registry
  // (protects sidebar tab close, Close Other Tabs, LRU eviction, same-doc
  // reopen, background query failures, and multi-tab route navigation).
  useEffect(() => {
    return markdownDirtyGuardRegistry.register({
      id: instanceId,
      documentId: documentId ?? resetKey,
      tabId: panelTabId,
      isDirty: () => isDirtyRef.current,
      requestLeave: openLeavePrompt,
    });
  }, [documentId, instanceId, openLeavePrompt, panelTabId, resetKey]);

  // Expose imperative leave guard to modal/drawer close buttons.
  useEffect(() => {
    if (!leaveGuardRef) return;
    leaveGuardRef.current = {
      hasUnsavedChanges: () => isDirtyRef.current,
      requestLeave: openLeavePrompt,
    };
    return () => {
      leaveGuardRef.current = null;
    };
  }, [leaveGuardRef, openLeavePrompt]);

  // Unified shortcuts: Cmd/Ctrl+S save, Cmd/Ctrl+Z undo, Cmd/Ctrl+Shift+Z / Ctrl+Y redo.
  // Local uncommitted property/link inputs keep native Undo/Redo so Cmd/Ctrl+Z
  // while typing a key name or tag draft never undoes the document body.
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

      const target = event.target;
      const isLocalTextInput =
        target instanceof HTMLElement &&
        target.dataset.localTextInput === "true";

      if (lower === "z") {
        if (isLocalTextInput) return;
        event.preventDefault();
        if (event.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
        return;
      }
      if (event.ctrlKey && !event.metaKey && !event.shiftKey && lower === "y") {
        if (isLocalTextInput) return;
        event.preventDefault();
        handleRedo();
      }
    };
    root.addEventListener("keydown", handleKeyDown);
    return () => root.removeEventListener("keydown", handleKeyDown);
  }, [handleRedo, handleSave, handleUndo]);

  function applySourceFormat(kind: InlineFormatKind, linkUrl?: string) {
    const el = sourceTextareaRef.current;
    const lfText = toTextareaSourceValue(draftMarkdownRef.current);
    const start = el?.selectionStart ?? 0;
    const end = el?.selectionEnd ?? lfText.length;
    const result = applyInlineMarkdownFormat(lfText, start, end, kind, linkUrl);
    const restoredRaw = fromTextareaSourceValue(
      result.text,
      draftMarkdownRef.current,
    );
    commitDraft(restoredRaw);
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
      {inDataRouter && isRouterLeader ? (
        <MultiInstanceRouterLeaveBlocker when={anyEditorDirty} />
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
            flushPendingInputs();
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
            disabled={!isDirty && !hasPendingPropertyInput}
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

      {remoteConflict ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-2 text-xs text-app-warning"
          data-testid="md-editor-remote-conflict"
          role="alert"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Icon className="shrink-0" icon={Alert02Icon} size={14} />
            <span className="leading-5">{t(m.remoteUpdateBanner)}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              data-testid="md-conflict-overwrite"
              data-voice-risk="never"
              loading={saving}
              onClick={() => void handleOverwriteSave()}
              size="compact"
              tone="primary"
            >
              {t(m.remoteUpdateOverwrite)}
            </Button>
            <Button
              data-testid="md-conflict-copy"
              disabled={saving}
              onClick={() => void handleCopyDraft()}
              size="compact"
              tone="secondary"
            >
              <Icon icon={Copy01Icon} size={13} />
              <span>
                {copiedDraft
                  ? t(m.remoteUpdateCopied)
                  : t(m.remoteUpdateCopyDraft)}
              </span>
            </Button>
            <Button
              data-testid="md-conflict-adopt"
              data-voice-risk="never"
              disabled={saving}
              onClick={handleAdoptLatest}
              size="compact"
              tone="ghost"
            >
              {t(m.remoteUpdateAdoptLatest)}
            </Button>
          </div>
        </div>
      ) : null}

      {manualCopyText !== null ? (
        <div
          className="border-b border-[var(--app-status-warning-border)] bg-card px-4 py-3 text-xs"
          data-testid="md-conflict-manual-copy"
          role="region"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="font-medium text-app-warning">
              {t(m.manualCopyNotice)}
            </span>
            <Button
              data-testid="md-conflict-manual-copy-close"
              data-voice-close
              onClick={() => setManualCopyText(null)}
              size="compact"
              tone="ghost"
            >
              {t(m.closeManualCopy)}
            </Button>
          </div>
          <textarea
            aria-label={t(m.manualCopyNotice)}
            className="h-28 w-full resize-y rounded-md border border-border bg-muted/30 p-2 font-mono text-xs text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-local-text-input="true"
            data-testid="md-conflict-manual-copy-textarea"
            onFocus={(event) => event.currentTarget.select()}
            readOnly
            value={manualCopyText}
          />
        </div>
      ) : null}

      {saveError && !(remoteConflict && saveError === t(m.saveConflict)) ? (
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
            flushPendingRef={propertiesFlushRef}
            onAddProperty={(key, type) =>
              commitDraft(
                addFrontmatterProperty(draftMarkdownRef.current, key, type),
              )
            }
            onChangePropertyType={(entryId, type: FrontmatterPropertyType) =>
              commitDraft(
                updateFrontmatterPropertyType(
                  draftMarkdownRef.current,
                  entryId,
                  type,
                ),
              )
            }
            onChangePropertyValue={(entryId, value, coalesceKey) =>
              commitDraft(
                updateFrontmatterPropertyValue(
                  draftMarkdownRef.current,
                  entryId,
                  value,
                ),
                coalesceKey,
              )
            }
            onDeleteProperty={(entryId) =>
              commitDraft(
                deleteFrontmatterProperty(draftMarkdownRef.current, entryId),
              )
            }
            onPendingInputChange={handlePendingPropertyInputChange}
            onRenameProperty={(entryId, nextKey) =>
              commitDraft(
                renameFrontmatterProperty(
                  draftMarkdownRef.current,
                  entryId,
                  nextKey,
                ),
              )
            }
            onSwitchToSource={() => {
              flushPendingInputs();
              setMode("source");
            }}
            parsed={parsed}
            resetNonce={propertiesResetNonce}
          />
          <MarkdownPreviewBody
            assetBaseUrl={assetBaseUrl}
            body={parsed.body}
            flushPendingRef={bodyFlushRef}
            lineEnding={parsed.lineEnding}
            onChangeBody={(nextBody, coalesceKey) =>
              commitDraft(
                replaceFrontmatterBody(draftMarkdownRef.current, nextBody),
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
              commitDraft(
                fromTextareaSourceValue(
                  event.target.value,
                  draftMarkdownRef.current,
                ),
                "source-editor",
              );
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
            value={sourceDisplayValue}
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
                onClick={cancelPendingLeave}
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
                  leaveRequestIdRef.current += 1;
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
                  const action = pendingLeave;
                  const requestId = action.id;
                  void (async () => {
                    const ok = await handleSave();
                    // Abort navigation if user cancelled/closed the dialog or
                    // switched documents while the save was in flight (P2-1).
                    if (
                      !mountedRef.current ||
                      leaveRequestIdRef.current !== requestId
                    ) {
                      return;
                    }
                    if (!ok) {
                      leaveRequestIdRef.current += 1;
                      setPendingLeave(null);
                      action.cancel?.();
                      return;
                    }
                    leaveRequestIdRef.current += 1;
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
          onClose={cancelPendingLeave}
          size="sm"
          title={t(m.unsavedDialogTitle)}
        >
          {null}
        </ModalDialog>
      ) : null}
    </div>
  );
}

/**
 * Single leader-mounted React Router blocker that coordinates unsaved leave
 * confirmation sequentially across ALL mounted MarkdownPreviewEditor instances.
 * React Router skips re-invoking the blocker while proceeding, so no global
 * bypass flag is needed and consecutive A -> B -> C navigations stay guarded.
 */
function MultiInstanceRouterLeaveBlocker({ when }: { readonly when: boolean }) {
  const handlingBlockRef = useRef(false);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (!when && !markdownDirtyGuardRegistry.hasAnyDirty()) return false;
    if (nextLocation.pathname === "/login") return false;
    return (
      currentLocation.pathname !== nextLocation.pathname ||
      currentLocation.search !== nextLocation.search
    );
  });

  useEffect(() => {
    if (blocker.state !== "blocked") {
      handlingBlockRef.current = false;
      return;
    }
    if (handlingBlockRef.current) return;
    handlingBlockRef.current = true;
    markdownDirtyGuardRegistry.requestLeaveAll(
      () => {
        handlingBlockRef.current = false;
        blocker.proceed();
      },
      () => {
        handlingBlockRef.current = false;
        blocker.reset();
      },
    );
  }, [blocker]);

  return null;
}

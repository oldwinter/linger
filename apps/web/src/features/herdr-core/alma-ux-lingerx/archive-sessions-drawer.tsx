import {
  Archive02Icon,
  ArrowLeft01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Clock01Icon,
  Delete02Icon,
  Folder01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { HerdrCoreClient } from "../api";
import { herdrCoreMessages as m } from "../herdr-core.messages";
import type {
  HerdrCoreArchiveEntry,
  HerdrCoreConversationAgentV2,
  HerdrCoreConversationItem,
  HerdrCoreTerminal,
} from "../types";
import {
  ConversationImageLightbox,
  ConversationV2Timeline,
  formatV2AgentName,
  type LightboxImageState,
} from "./conversation-v2-items";
import {
  CONVERSATION_V2_PAGE_LIMIT,
  mergeConversationItemsPrepend,
} from "./conversation-v2-state";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import {
  formatArchiveTimestamp,
  formatSafeUserError,
  isAbortError,
  restoreFocusIfUnclaimed,
} from "./wave-3a-capabilities";

type ArchiveFilterTab = "all" | "archive" | "past_session";

export interface ArchiveSessionsDrawerProps {
  readonly open: boolean;
  readonly client: HerdrCoreClient;
  readonly simple: boolean;
  readonly initialEntryId?: string | null;
  readonly triggerEl?: HTMLElement | null;
  readonly onClose: () => void;
  readonly onReopened: (terminal: HerdrCoreTerminal) => void;
}

function entryDisplayTitle(entry: HerdrCoreArchiveEntry): string {
  const title = entry.title?.trim();
  if (title) return title;
  const name = entry.name?.trim();
  if (name) return name;
  const address = entry.address?.trim();
  if (address) return address;
  return entry.id;
}

export function ArchiveSessionsDrawer(props: ArchiveSessionsDrawerProps) {
  // Archive IDs and pending confirmations belong to a single computer.
  const { client, initialEntryId } = props;
  return (
    <ArchiveDrawerContent
      key={JSON.stringify([
        client.computerId,
        client.transportMode,
        initialEntryId,
        props.open,
      ])}
      {...props}
    />
  );
}

function ArchiveDrawerContent({
  open,
  client,
  simple,
  initialEntryId = null,
  triggerEl = null,
  onClose,
  onReopened,
}: ArchiveSessionsDrawerProps) {
  const t = useT();
  const [entries, setEntries] = useState<readonly HerdrCoreArchiveEntry[]>([]);
  const entriesRef = useRef<readonly HerdrCoreArchiveEntry[]>(entries);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [filterTab, setFilterTab] = useState<ArchiveFilterTab>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileShowPreview, setMobileShowPreview] = useState(
    Boolean(initialEntryId),
  );

  // Preview transcript state
  const [items, setItems] = useState<readonly HerdrCoreConversationItem[]>([]);
  const [agent, setAgent] = useState<HerdrCoreConversationAgentV2 | undefined>(
    undefined,
  );
  const [startOffset, setStartOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImageState | null>(
    null,
  );

  // Mutation states
  const [reopening, setReopening] = useState(false);
  const [confirmDeleteEntry, setConfirmDeleteEntry] =
    useState<HerdrCoreArchiveEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const closeButtonRef = useRef<HTMLButtonElement>(null);

  // Async abort / epoch / busy refs
  const listAbortRef = useRef<AbortController | null>(null);
  const listEpochRef = useRef(0);
  const convAbortRef = useRef<AbortController | null>(null);
  const convEpochRef = useRef(0);
  const earlierAbortRef = useRef<AbortController | null>(null);
  const earlierLockRef = useRef(false);
  const startOffsetRef = useRef(0);
  const sessionIdRef = useRef<string | undefined>(undefined);
  const itemsRef = useRef<readonly HerdrCoreConversationItem[]>([]);
  const reopenBusyRef = useRef(false);
  const reopenAbortRef = useRef<AbortController | null>(null);
  const deleteBusyRef = useRef(false);
  const deleteAbortRef = useRef<AbortController | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pendingScrollRestoreRef = useRef<{
    readonly prevHeight: number;
    readonly prevTop: number;
  } | null>(null);

  // Focus management on open/close and conditional unmount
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

  // Guarded Escape: closes inner delete confirm or ONLY this drawer
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      if (lightboxImage) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      if (confirmDeleteEntry) {
        if (!deleteBusyRef.current) setConfirmDeleteEntry(null);
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [confirmDeleteEntry, lightboxImage, onClose, open]);

  const loadArchiveList = useCallback(() => {
    if (reopenBusyRef.current || deleteBusyRef.current) return;
    if (typeof client.listArchive !== "function") {
      setEntries([]);
      setListLoading(false);
      return;
    }
    listEpochRef.current += 1;
    const epoch = listEpochRef.current;
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    setListLoading(true);
    setListError(null);

    void client
      .listArchive(controller.signal)
      .then((res) => {
        if (listEpochRef.current !== epoch || controller.signal.aborted) return;
        const nextEntries = Array.isArray(res?.entries) ? res.entries : [];
        entriesRef.current = nextEntries;
        setEntries(nextEntries);
        if (
          initialEntryId &&
          !nextEntries.some((entry) => entry.id === initialEntryId)
        )
          setMobileShowPreview(false);
        setSelectedId((prev) => {
          if (prev && nextEntries.some((item) => item.id === prev)) return prev;
          if (
            initialEntryId &&
            nextEntries.some((item) => item.id === initialEntryId)
          ) {
            return initialEntryId;
          }
          // A stale search hit must not select a different session.
          return initialEntryId ? null : (nextEntries[0]?.id ?? null);
        });
      })
      .catch((error: unknown) => {
        if (
          listEpochRef.current !== epoch ||
          controller.signal.aborted ||
          isAbortError(error)
        ) {
          return;
        }
        setListError(
          formatSafeUserError(error, simple, t(ux.archiveLoadError)),
        );
      })
      .finally(() => {
        if (listAbortRef.current === controller) {
          listAbortRef.current = null;
          setListLoading(false);
        }
      });
  }, [client, initialEntryId, simple, t]);

  // Fetch archive list when open or computerId changes
  useEffect(() => {
    if (!open) {
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      convAbortRef.current?.abort();
      convAbortRef.current = null;
      earlierAbortRef.current?.abort();
      earlierAbortRef.current = null;
      reopenAbortRef.current?.abort();
      reopenAbortRef.current = null;
      deleteAbortRef.current?.abort();
      deleteAbortRef.current = null;
      reopenBusyRef.current = false;
      deleteBusyRef.current = false;
      earlierLockRef.current = false;
      setReopening(false);
      setDeleting(false);
      setLoadingEarlier(false);
      setConfirmDeleteEntry(null);
      setLightboxImage(null);
      setActionError(null);
      return;
    }
    loadArchiveList();
    return () => {
      listEpochRef.current += 1;
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      reopenAbortRef.current?.abort();
      reopenAbortRef.current = null;
      reopenBusyRef.current = false;
      deleteAbortRef.current?.abort();
      deleteAbortRef.current = null;
      deleteBusyRef.current = false;
      setReopening(false);
      setDeleting(false);
    };
  }, [client.computerId, client.transportMode, loadArchiveList, open]);

  // Fetch selected entry's read-only transcript
  useEffect(() => {
    convEpochRef.current += 1;
    const epoch = convEpochRef.current;
    convAbortRef.current?.abort();
    convAbortRef.current = null;
    earlierAbortRef.current?.abort();
    earlierAbortRef.current = null;
    earlierLockRef.current = false;
    sessionIdRef.current = undefined;
    startOffsetRef.current = 0;
    itemsRef.current = [];
    pendingScrollRestoreRef.current = null;

    setItems([]);
    setAgent(undefined);
    setStartOffset(0);
    setHasMore(false);
    setLoadingEarlier(false);
    setPreviewError(null);
    setActionError(null);

    if (
      !open ||
      !selectedId ||
      typeof client.getArchiveConversation !== "function"
    ) {
      setPreviewLoading(false);
      return;
    }

    const controller = new AbortController();
    convAbortRef.current = controller;
    setPreviewLoading(true);

    void client
      .getArchiveConversation(
        { id: selectedId, limit: CONVERSATION_V2_PAGE_LIMIT },
        controller.signal,
      )
      .then((page) => {
        if (convEpochRef.current !== epoch || controller.signal.aborted) return;
        const nextItems = page.items ?? [];
        sessionIdRef.current = page.session_id;
        startOffsetRef.current = page.start;
        itemsRef.current = nextItems;
        setAgent(page.agent);
        setStartOffset(page.start);
        setHasMore(page.has_more);
        setItems(nextItems);
      })
      .catch((error: unknown) => {
        if (
          convEpochRef.current !== epoch ||
          controller.signal.aborted ||
          isAbortError(error)
        ) {
          return;
        }
        setPreviewError(
          formatSafeUserError(error, simple, t(ux.archivePreviewLoadError)),
        );
      })
      .finally(() => {
        if (convAbortRef.current === controller) {
          convAbortRef.current = null;
          setPreviewLoading(false);
        }
      });

    return () => {
      convEpochRef.current += 1;
      controller.abort();
      earlierAbortRef.current?.abort();
      earlierAbortRef.current = null;
      earlierLockRef.current = false;
    };
  }, [
    client,
    client.computerId,
    client.transportMode,
    open,
    selectedId,
    simple,
    t,
  ]);

  // Synchronous scroll-anchor preservation after prepending earlier messages
  useLayoutEffect(() => {
    const restore = pendingScrollRestoreRef.current;
    const el = scrollContainerRef.current;
    if (!restore || !el) return;
    pendingScrollRestoreRef.current = null;
    const delta = el.scrollHeight - restore.prevHeight;
    if (delta > 0) {
      el.scrollTop = restore.prevTop + delta;
    }
  }, [items]);

  const handleLoadEarlier = useCallback(async () => {
    if (
      earlierLockRef.current ||
      !hasMore ||
      !selectedId ||
      typeof client.getArchiveConversation !== "function"
    ) {
      return;
    }
    const epoch = convEpochRef.current;
    const prevStart = startOffsetRef.current;
    earlierLockRef.current = true;
    earlierAbortRef.current?.abort();
    const controller = new AbortController();
    earlierAbortRef.current = controller;
    setLoadingEarlier(true);

    try {
      const page = await client.getArchiveConversation(
        {
          id: selectedId,
          before: prevStart,
          limit: CONVERSATION_V2_PAGE_LIMIT,
        },
        controller.signal,
      );
      if (convEpochRef.current !== epoch || controller.signal.aborted) return;
      if (
        sessionIdRef.current &&
        page.session_id &&
        sessionIdRef.current !== page.session_id
      ) {
        setHasMore(false);
        setActionError(t(ux.archivePreviewLoadError));
        return;
      }
      const merged = mergeConversationItemsPrepend(
        page.items ?? [],
        itemsRef.current,
      );
      if (merged.addedCount > 0) {
        const el = scrollContainerRef.current;
        if (el) {
          pendingScrollRestoreRef.current = {
            prevHeight: el.scrollHeight,
            prevTop: el.scrollTop,
          };
        }
      }
      const nextStart = Math.min(prevStart, page.start);
      startOffsetRef.current = nextStart;
      itemsRef.current = merged.items;
      setStartOffset(nextStart);
      setHasMore(
        page.has_more && (page.start < prevStart || merged.addedCount > 0),
      );
      setItems(merged.items);
    } catch (error: unknown) {
      if (isAbortError(error)) return;
      if (convEpochRef.current === epoch) {
        setActionError(
          formatSafeUserError(error, simple, t(ux.archivePreviewLoadError)),
        );
      }
    } finally {
      if (earlierAbortRef.current === controller) {
        earlierAbortRef.current = null;
        earlierLockRef.current = false;
        setLoadingEarlier(false);
      }
    }
  }, [client, hasMore, selectedId, simple, t]);

  const selectedEntry = useMemo(
    () => entries.find((item) => item.id === selectedId) ?? null,
    [entries, selectedId],
  );

  const counts = useMemo(() => {
    let saved = 0;
    let past = 0;
    for (const entry of entries) {
      if (entry.source === "archive") saved += 1;
      else past += 1;
    }
    return { all: entries.length, saved, past };
  }, [entries]);

  const filteredEntries = useMemo(() => {
    if (filterTab === "all") return entries;
    return entries.filter((entry) => entry.source === filterTab);
  }, [entries, filterTab]);

  const handleReopen = useCallback(async () => {
    if (
      !selectedEntry ||
      listAbortRef.current ||
      deleteBusyRef.current ||
      confirmDeleteEntry ||
      reopenBusyRef.current ||
      typeof client.reopenArchive !== "function"
    ) {
      return;
    }
    const epoch = listEpochRef.current;
    reopenBusyRef.current = true;
    reopenAbortRef.current?.abort();
    const controller = new AbortController();
    reopenAbortRef.current = controller;
    setReopening(true);
    setActionError(null);

    try {
      const res = await client.reopenArchive(
        {
          id: selectedEntry.id,
          ...(selectedEntry.cwd ? { cwd: selectedEntry.cwd } : {}),
        },
        controller.signal,
      );
      if (listEpochRef.current !== epoch || controller.signal.aborted) return;
      onReopened(res.terminal);
      onClose();
    } catch (error: unknown) {
      if (isAbortError(error)) return;
      if (listEpochRef.current === epoch) {
        setActionError(
          formatSafeUserError(error, simple, t(ux.archiveReopenError)),
        );
      }
    } finally {
      if (reopenAbortRef.current === controller) {
        reopenAbortRef.current = null;
        reopenBusyRef.current = false;
        setReopening(false);
      }
    }
  }, [
    client,
    confirmDeleteEntry,
    onClose,
    onReopened,
    selectedEntry,
    simple,
    t,
  ]);

  const handleConfirmDelete = useCallback(async () => {
    if (
      !confirmDeleteEntry ||
      listAbortRef.current ||
      reopenBusyRef.current ||
      deleteBusyRef.current ||
      typeof client.deleteArchive !== "function"
    ) {
      return;
    }
    const targetId = confirmDeleteEntry.id;
    const epoch = listEpochRef.current;
    deleteBusyRef.current = true;
    deleteAbortRef.current?.abort();
    const controller = new AbortController();
    deleteAbortRef.current = controller;
    setDeleting(true);
    setActionError(null);

    try {
      await client.deleteArchive(targetId, controller.signal);
      if (listEpochRef.current !== epoch || controller.signal.aborted) return;
      setConfirmDeleteEntry(null);
      const remaining = entriesRef.current.filter(
        (item) => item.id !== targetId,
      );
      entriesRef.current = remaining;
      setEntries(remaining);
      setSelectedId((curr) =>
        curr === targetId ? (remaining[0]?.id ?? null) : curr,
      );
    } catch (error: unknown) {
      if (isAbortError(error)) return;
      if (listEpochRef.current === epoch) {
        setActionError(
          formatSafeUserError(error, simple, t(ux.archiveDeleteError)),
        );
      }
    } finally {
      if (deleteAbortRef.current === controller) {
        deleteAbortRef.current = null;
        deleteBusyRef.current = false;
        setDeleting(false);
      }
    }
  }, [client, confirmDeleteEntry, simple, t]);

  const handleOpenLightbox = useCallback((payload: LightboxImageState) => {
    setLightboxImage(payload);
  }, []);
  const handleCloseLightbox = useCallback(() => {
    setLightboxImage(null);
  }, []);

  if (!open) return null;

  return (
    <div
      aria-label={t(ux.archiveDrawerTitle)}
      aria-modal="true"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--app-overlay)] p-2 backdrop-blur-sm sm:p-4"
      data-testid="herdr-archive-drawer"
      role="dialog"
    >
      <button
        aria-label={t(ux.archiveDrawerClose)}
        className="fixed inset-0"
        data-voice-close=""
        onClick={onClose}
        tabIndex={-1}
        type="button"
      />

      <div className="relative z-10 flex h-full max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-lg">
        {/* Drawer header */}
        <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5 sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className="grid size-7 shrink-0 place-items-center rounded-lg bg-muted text-foreground"
            >
              <Icon icon={Archive02Icon} size={15} />
            </span>
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold text-foreground">
                {t(ux.archiveDrawerTitle)}
              </h2>
              <p className="truncate text-[11px] text-muted-foreground">
                {t(ux.archiveDrawerSubtitle)}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Button
              aria-label={t(m.refresh)}
              disabled={reopening || deleting || Boolean(confirmDeleteEntry)}
              loading={listLoading}
              onClick={loadArchiveList}
              size="compactIcon"
              tone="ghost"
              type="button"
            >
              <Icon icon={RefreshIcon} size={14} />
            </Button>
            <button
              aria-label={t(ux.archiveDrawerClose)}
              className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="herdr-archive-drawer-close"
              data-voice-close=""
              onClick={onClose}
              ref={closeButtonRef}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          </div>
        </header>

        {/* Action error banner */}
        {actionError ? (
          <div
            className="flex items-center justify-between gap-2 border-b border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-1.5 text-xs text-[var(--app-status-danger-text)]"
            data-testid="herdr-archive-action-error"
            role="alert"
          >
            <span className="min-w-0 flex-1 break-words">{actionError}</span>
            <button
              aria-label={t(ux.archiveDrawerClose)}
              className="shrink-0 rounded p-0.5 opacity-75 hover:opacity-100"
              data-voice-close=""
              onClick={() => setActionError(null)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </div>
        ) : null}

        {/* Inline non-destructive delete confirmation */}
        {confirmDeleteEntry ? (
          <div
            aria-label={t(ux.archiveDeleteConfirmTitle)}
            className="flex flex-col gap-2 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-2.5 text-xs"
            data-testid="herdr-archive-delete-confirm"
            role="alertdialog"
          >
            <div className="flex flex-col gap-0.5">
              <p className="font-semibold text-[var(--app-status-warning-text)]">
                {t(ux.archiveDeleteConfirmTitle)}
              </p>
              <p className="text-foreground">
                {t(ux.archiveDeleteConfirmBody)}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                data-testid="herdr-archive-delete-confirm-btn"
                data-voice-risk="never"
                disabled={deleting}
                loading={deleting}
                onClick={() => void handleConfirmDelete()}
                size="compact"
                tone="danger"
                type="button"
              >
                {t(ux.archiveDeleteConfirmAction)}
              </Button>
              <Button
                data-testid="herdr-archive-delete-cancel-btn"
                data-voice-close=""
                disabled={deleting}
                onClick={() => setConfirmDeleteEntry(null)}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(ux.archiveDeleteCancelAction)}
              </Button>
            </div>
          </div>
        ) : null}

        {/* Responsive split layout: list + zero-terminal read-only preview */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden sm:flex-row">
          {/* Left column: entries */}
          <div
            className={cn(
              "min-h-0 min-w-0 flex-1 flex-col border-border sm:flex sm:w-64 sm:flex-none sm:shrink-0 sm:border-r",
              mobileShowPreview ? "hidden" : "flex",
            )}
            data-testid="herdr-archive-list-pane"
          >
            {/* Source filter strip */}
            <div
              className="flex shrink-0 items-center gap-1 border-b border-border px-2.5 py-2"
              role="group"
            >
              {(
                [
                  {
                    id: "all",
                    label: t(ux.archiveFilterAll),
                    count: counts.all,
                  },
                  {
                    id: "archive",
                    label: t(ux.archiveFilterSaved),
                    count: counts.saved,
                  },
                  {
                    id: "past_session",
                    label: t(ux.archiveFilterPast),
                    count: counts.past,
                  },
                ] as const
              ).map((tab) => (
                <button
                  aria-pressed={filterTab === tab.id}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    filterTab === tab.id
                      ? "border-foreground bg-foreground text-background"
                      : "border-border bg-card text-muted-foreground hover:text-foreground",
                  )}
                  data-testid={`herdr-archive-filter-${tab.id}`}
                  key={tab.id}
                  onClick={() => setFilterTab(tab.id)}
                  type="button"
                >
                  <span>{tab.label}</span>
                  <span className="tabular-nums opacity-80">{tab.count}</span>
                </button>
              ))}
            </div>

            <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto p-2">
              {listLoading && entries.length === 0 ? (
                <div className="flex h-32 items-center justify-center">
                  <Spinner size={14} />
                </div>
              ) : listError ? (
                <p
                  className="rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-3 text-xs text-[var(--app-status-danger-text)]"
                  role="alert"
                >
                  {listError}
                </p>
              ) : filteredEntries.length === 0 ? (
                <div className="flex flex-col items-center gap-1 rounded-xl border border-dashed border-border px-3 py-8 text-center">
                  <p className="text-xs font-medium text-foreground">
                    {t(ux.archiveEmptyTitle)}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {t(ux.archiveEmptyBody)}
                  </p>
                </div>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {filteredEntries.map((entry) => {
                    const isSelected = entry.id === selectedId;
                    const title = entryDisplayTitle(entry);
                    const ts = formatArchiveTimestamp(
                      entry.updated_at || entry.archived_at,
                    );
                    const canDelete =
                      entry.source === "archive" && !entry.read_only;
                    return (
                      <li
                        className={cn(
                          "rounded-xl border transition-colors",
                          isSelected
                            ? "border-foreground/35 bg-muted/75 shadow-outline"
                            : "border-border bg-card hover:bg-muted/40",
                        )}
                        data-archive-id={entry.id}
                        data-archive-source={entry.source}
                        key={entry.id}
                      >
                        <div className="flex items-start gap-1 p-2">
                          <button
                            aria-current={isSelected ? "true" : undefined}
                            className="flex min-w-0 flex-1 flex-col gap-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            data-testid={`herdr-archive-entry-${entry.id}`}
                            onClick={() => {
                              setSelectedId(entry.id);
                              setMobileShowPreview(true);
                            }}
                            type="button"
                          >
                            <span className="truncate text-xs font-semibold text-foreground">
                              {title}
                            </span>
                            <div className="flex flex-wrap items-center gap-1 text-[10px]">
                              <span
                                className={cn(
                                  "rounded px-1.5 py-0.5 font-medium",
                                  entry.source === "archive"
                                    ? "bg-[var(--app-card-info-surface)] text-[var(--app-card-info-text)]"
                                    : "bg-muted text-muted-foreground",
                                )}
                              >
                                {t(
                                  entry.source === "archive"
                                    ? ux.archiveSourceSavedBadge
                                    : ux.archiveSourcePastBadge,
                                )}
                              </span>
                              {entry.agent ? (
                                <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
                                  {formatV2AgentName(entry.agent, entry.agent)}
                                </span>
                              ) : null}
                              {ts ? (
                                <span className="inline-flex items-center gap-0.5 text-muted-foreground tabular-nums">
                                  <Icon icon={Clock01Icon} size={10} />
                                  <span>{ts}</span>
                                </span>
                              ) : null}
                            </div>
                            {entry.preview ? (
                              <p className="line-clamp-2 text-[11px] text-muted-foreground">
                                {entry.preview}
                              </p>
                            ) : null}
                          </button>

                          {canDelete ? (
                            <button
                              aria-label={t(ux.archiveDeleteEntryTarget, {
                                target: title,
                              })}
                              className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-[var(--app-status-danger-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              data-testid={`herdr-archive-delete-${entry.id}`}
                              data-voice-risk="never"
                              disabled={
                                listLoading ||
                                deleting ||
                                reopening ||
                                Boolean(confirmDeleteEntry)
                              }
                              onClick={() => setConfirmDeleteEntry(entry)}
                              title={t(ux.archiveDeleteEntryAction)}
                              type="button"
                            >
                              <Icon icon={Delete02Icon} size={12} />
                            </button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          {/* Right column: zero-terminal read-only transcript preview */}
          <div
            className={cn(
              "min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background sm:flex",
              mobileShowPreview ? "flex" : "hidden",
            )}
            data-testid="herdr-archive-preview-pane"
          >
            {selectedEntry ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-2">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <button
                      aria-label={t(m.backToList)}
                      className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border text-muted-foreground hover:text-foreground sm:hidden"
                      onClick={() => setMobileShowPreview(false)}
                      type="button"
                    >
                      <Icon icon={ArrowLeft01Icon} size={13} />
                    </button>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="truncate text-xs font-semibold text-foreground">
                          {entryDisplayTitle(selectedEntry)}
                        </h3>
                        <span className="shrink-0 rounded-full border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {t(ux.archivePreviewReadOnlyBadge)}
                        </span>
                      </div>
                      {selectedEntry.cwd ? (
                        <p
                          className="mt-0.5 flex min-w-0 items-center gap-1 truncate font-mono text-[10px] text-muted-foreground"
                          title={selectedEntry.cwd}
                        >
                          <Icon
                            className="shrink-0"
                            icon={Folder01Icon}
                            size={10}
                          />
                          <span className="truncate">{selectedEntry.cwd}</span>
                        </p>
                      ) : null}
                    </div>
                  </div>

                  <Button
                    data-testid="herdr-archive-reopen-btn"
                    data-voice-risk="never"
                    disabled={
                      listLoading ||
                      deleting ||
                      reopening ||
                      Boolean(confirmDeleteEntry)
                    }
                    loading={reopening}
                    onClick={() => void handleReopen()}
                    size="compact"
                    tone="primary"
                    type="button"
                  >
                    <span>
                      {reopening
                        ? t(ux.archiveReopeningAction)
                        : t(ux.archiveReopenAction)}
                    </span>
                  </Button>
                </div>

                <div
                  className="workspace-scrollbar min-h-0 flex-1 overflow-auto p-3"
                  data-start-offset={startOffset}
                  data-testid="herdr-archive-preview-scroll"
                  ref={scrollContainerRef}
                >
                  {previewLoading ? (
                    <div className="flex h-36 items-center justify-center">
                      <Spinner size={14} />
                    </div>
                  ) : previewError ? (
                    <p
                      className="py-6 text-center text-xs text-[var(--app-status-danger-text)]"
                      role="alert"
                    >
                      {previewError}
                    </p>
                  ) : (
                    <div className="flex flex-col gap-3">
                      {hasMore ? (
                        <div className="flex justify-center">
                          <button
                            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                            data-testid="herdr-archive-load-earlier"
                            disabled={loadingEarlier}
                            onClick={() => void handleLoadEarlier()}
                            type="button"
                          >
                            <Icon icon={ArrowUp01Icon} size={12} />
                            <span>
                              {loadingEarlier
                                ? t(ux.convV2LoadingEarlier)
                                : t(ux.convV2LoadEarlier)}
                            </span>
                          </button>
                        </div>
                      ) : null}

                      {items.length > 0 ? (
                        <ConversationV2Timeline
                          agent={agent}
                          client={client}
                          items={items}
                          onOpenLightbox={handleOpenLightbox}
                          simple={simple}
                        />
                      ) : (
                        <p className="py-6 text-center text-xs text-muted-foreground">
                          {t(ux.archivePreviewNoMessages)}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </>
            ) : listLoading && Boolean(initialEntryId) ? (
              <div
                className="flex flex-1 items-center justify-center p-6"
                data-testid="herdr-archive-preview-loading"
              >
                <Spinner size={14} />
              </div>
            ) : (
              <div className="grid flex-1 place-items-center p-6 text-center text-xs text-muted-foreground">
                {t(ux.archivePreviewEmpty)}
              </div>
            )}
          </div>
        </div>
      </div>

      <ConversationImageLightbox
        image={lightboxImage}
        onClose={handleCloseLightbox}
      />
    </div>
  );
}

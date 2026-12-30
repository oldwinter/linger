import {
  ArrowUpRight01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Download01Icon,
  File01Icon,
  FolderOpenIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import {
  formatRearviewShortTime,
  REARVIEW_MARK_ERROR,
  REARVIEW_MARK_OK,
  REARVIEW_MARK_UNKNOWN,
  type RearviewClient,
  type RearviewEntry,
  type RearviewFreezeResult,
  type RearviewMark,
} from "./rearview-client";
import {
  formatHumanRearviewChain,
  receiptBadgeClassName,
  receiptBadgeLabel,
  resolveRearviewSearchQuery,
} from "./rearview-labels";
import { rearviewMessages as m } from "./rearview.messages";

export interface RearviewSnapshotDialogProps {
  readonly onClose: () => void;
  readonly onOpenFolder: (filename?: string) => void;
  readonly snapshot: RearviewFreezeResult;
}

/**
 * Modal previewing a newly frozen public Rearview snapshot (strictly the 4
 * public columns, first 20 lines previewed, copyable and revealable in Finder/Explorer).
 */
export function RearviewSnapshotDialog({
  onClose,
  onOpenFolder,
  snapshot,
}: RearviewSnapshotDialogProps) {
  const t = useT();
  const titleId = useId();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(snapshot.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div
      aria-labelledby={titleId}
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      data-testid="rearview-snapshot-dialog"
      role="dialog"
    >
      <button
        aria-label={t(m.snapshotCloseAction)}
        className="fixed inset-0 bg-black/50"
        onClick={onClose}
        style={{
          WebkitBackdropFilter: "blur(2px)",
          backdropFilter: "blur(2px)",
        }}
        tabIndex={-1}
        type="button"
      />
      <div className="relative z-10 flex max-h-[85vh] w-full max-w-2xl min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-border/80 px-5 py-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2
                className="text-base font-semibold text-foreground"
                id={titleId}
              >
                {t(m.snapshotModalTitle)}
              </h2>
              <span className="inline-flex items-center gap-1 rounded-full border border-app-success/30 bg-app-success/10 px-2 py-0.5 text-[11px] font-medium text-app-success">
                <Icon icon={ShieldCheckIcon} size={12} />
                <span>{t(m.snapshotPublicOnlyBadge)}</span>
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {t(m.snapshotModalSubtitle)}
            </p>
            <p className="mt-1.5 font-mono text-[11px] tabular-nums text-muted-foreground">
              {t(m.snapshotFileMeta, {
                filename: snapshot.filename,
                count: String(snapshot.lineCount),
              })}
            </p>
          </div>
          <button
            aria-label={t(m.snapshotCloseAction)}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onClose}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <pre
            className="overflow-x-auto whitespace-pre-wrap break-words rounded-xl border border-border/80 bg-muted/40 p-3.5 font-mono text-[11px] leading-5 tabular-nums text-foreground"
            data-testid="rearview-snapshot-preview"
          >
            {snapshot.previewLines.join("\n")}
          </pre>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/80 bg-muted/20 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-testid="rearview-snapshot-copy"
              onClick={() => void handleCopy()}
              size="compact"
              tone="secondary"
            >
              <Icon
                icon={copied ? CheckmarkCircle02Icon : File01Icon}
                size={13}
              />
              <span>
                {copied ? t(m.snapshotCopiedAction) : t(m.snapshotCopyAction)}
              </span>
            </Button>
            <Button
              data-testid="rearview-snapshot-open-folder"
              onClick={() => onOpenFolder(snapshot.filename)}
              size="compact"
              tone="secondary"
            >
              <Icon icon={FolderOpenIcon} size={13} />
              <span>{t(m.snapshotOpenFolderAction)}</span>
            </Button>
          </div>
          <Button onClick={onClose} size="compact" tone="primary">
            {t(m.snapshotCloseAction)}
          </Button>
        </div>
      </div>
    </div>
  );
}

const DEFAULT_DRAWER_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 150;
const EMPTY_DRAWER_ENTRIES: readonly RearviewEntry[] = [];

export function normalizeRearviewEntries(
  rows: readonly RearviewEntry[],
): readonly RearviewEntry[] {
  if (!Array.isArray(rows)) return EMPTY_DRAWER_ENTRIES;
  return rows
    .filter(
      (entry): entry is RearviewEntry =>
        entry !== null &&
        typeof entry === "object" &&
        typeof entry.i === "string",
    )
    .map((entry) => ({
      i: entry.i,
      c: typeof entry.c === "string" ? entry.c : "",
      t: typeof entry.t === "string" ? entry.t : "",
      m:
        entry.m === REARVIEW_MARK_OK || entry.m === REARVIEW_MARK_ERROR
          ? entry.m
          : REARVIEW_MARK_UNKNOWN,
      x: typeof entry.x?.roomId === "string" ? entry.x : undefined,
    }));
}

export interface RearviewEntriesDrawerProps {
  readonly client: RearviewClient;
  readonly defaultShowRawChain?: boolean;
  readonly initialFilter?: DrawerFilter;
  readonly isFreezing?: boolean;
  readonly onAskInChat: (entry: RearviewEntry) => void;
  readonly onClose: () => void;
  readonly onFreeze: (filter: "all" | "issues") => void;
  readonly onJumpToRoom?: (roomId: string) => void;
  readonly pageSize?: number;
}

type DrawerFilter = "all" | "issues" | RearviewMark;

/**
 * Full local Rearview ledger inspection drawer backed directly by Desktop IPC
 * `filter` / `query` / `offset` / `limit` pagination so older failures and IDs
 * across rollover archives remain searchable and browsable.
 */
export function RearviewEntriesDrawer({
  client,
  defaultShowRawChain = false,
  initialFilter = "all",
  isFreezing = false,
  onAskInChat,
  onClose,
  onFreeze,
  onJumpToRoom,
  pageSize = DEFAULT_DRAWER_PAGE_SIZE,
}: RearviewEntriesDrawerProps) {
  const t = useT();
  const titleId = useId();
  const [filter, setFilter] = useState<DrawerFilter>(initialFilter);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [showRawChain, setShowRawChain] = useState(defaultShowRawChain);
  const [pageState, setPageState] = useState<{
    readonly key: string;
    readonly entries: readonly RearviewEntry[];
    readonly nextOffset: number | null;
  }>({ key: "", entries: EMPTY_DRAWER_ENTRIES, nextOffset: null });
  const [loadingMore, setLoadingMore] = useState(false);
  const requestSeqRef = useRef(0);
  const loadingMoreInFlightRef = useRef(false);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const trimmedSearch = search.trim();
  useEffect(() => {
    if (!trimmedSearch) return;
    const timer = window.setTimeout(() => {
      setDebouncedSearch(trimmedSearch);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [trimmedSearch]);

  const awaitingDebounce = Boolean(
    trimmedSearch && debouncedSearch !== trimmedSearch,
  );
  const effectiveSearch = trimmedSearch ? debouncedSearch : "";
  const ipcQuery = resolveRearviewSearchQuery(effectiveSearch, t);
  const requestKey = `${filter}:${ipcQuery}`;

  useEffect(() => {
    if (awaitingDebounce) return;
    const seq = ++requestSeqRef.current;
    loadingMoreInFlightRef.current = false;
    void (async () => {
      try {
        const rows = await Promise.resolve(
          client.entries({
            filter,
            ...(ipcQuery ? { query: ipcQuery } : {}),
            offset: 0,
            limit: pageSize + 1,
          }),
        );
        if (requestSeqRef.current !== seq) return;
        setLoadingMore(false);
        const safeRows = Array.isArray(rows) ? rows : EMPTY_DRAWER_ENTRIES;
        setPageState({
          key: requestKey,
          entries: normalizeRearviewEntries(safeRows.slice(0, pageSize)),
          nextOffset: safeRows.length > pageSize ? pageSize : null,
        });
      } catch {
        if (requestSeqRef.current !== seq) return;
        setLoadingMore(false);
        setPageState({
          key: requestKey,
          entries: EMPTY_DRAWER_ENTRIES,
          nextOffset: null,
        });
      }
    })();
  }, [awaitingDebounce, client, filter, ipcQuery, pageSize, requestKey]);

  const loading = awaitingDebounce || pageState.key !== requestKey;
  const entries = pageState.entries;
  const nextOffset = pageState.key === requestKey ? pageState.nextOffset : null;

  const handleLoadMore = useCallback(() => {
    if (
      loadingMoreInFlightRef.current ||
      loadingMore ||
      loading ||
      nextOffset === null
    ) {
      return;
    }
    const seq = requestSeqRef.current;
    loadingMoreInFlightRef.current = true;
    setLoadingMore(true);
    void (async () => {
      try {
        const rows = await Promise.resolve(
          client.entries({
            filter,
            ...(ipcQuery ? { query: ipcQuery } : {}),
            offset: nextOffset,
            limit: pageSize + 1,
          }),
        );
        if (requestSeqRef.current !== seq) return;
        const safeRows = Array.isArray(rows) ? rows : EMPTY_DRAWER_ENTRIES;
        const page = normalizeRearviewEntries(safeRows.slice(0, pageSize));
        setPageState((current) => {
          if (current.key !== requestKey) return current;
          const seen = new Set(current.entries.map((item) => item.i));
          const merged = [...current.entries];
          for (const item of page) {
            if (!seen.has(item.i)) {
              seen.add(item.i);
              merged.push(item);
            }
          }
          return {
            key: requestKey,
            entries: merged,
            nextOffset:
              safeRows.length > pageSize ? nextOffset + pageSize : null,
          };
        });
      } catch {
        // Keep the same offset available for retry.
      } finally {
        if (requestSeqRef.current === seq) {
          loadingMoreInFlightRef.current = false;
          setLoadingMore(false);
        }
      }
    })();
  }, [
    client,
    filter,
    nextOffset,
    ipcQuery,
    loading,
    loadingMore,
    pageSize,
    requestKey,
  ]);

  const filterButtons: ReadonlyArray<{
    readonly id: DrawerFilter;
    readonly label: string;
  }> = [
    { id: "all", label: t(m.filterAll) },
    { id: "issues", label: t(m.filterIssues) },
    { id: REARVIEW_MARK_OK, label: t(m.filterOk) },
    { id: REARVIEW_MARK_ERROR, label: t(m.filterError) },
    { id: REARVIEW_MARK_UNKNOWN, label: t(m.filterUnknown) },
  ];

  return (
    <div
      aria-labelledby={titleId}
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-end"
      data-testid="rearview-entries-drawer"
      role="dialog"
    >
      <button
        aria-label={t(m.drawerCloseAria)}
        className="fixed inset-0 bg-black/45"
        data-voice-close=""
        onClick={onClose}
        style={{
          WebkitBackdropFilter: "blur(2px)",
          backdropFilter: "blur(2px)",
        }}
        tabIndex={-1}
        type="button"
      />
      <div className="relative z-10 flex h-full w-full max-w-xl min-w-0 flex-col border-l border-border bg-card shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-border/80 px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2
              className="text-base font-semibold text-foreground"
              id={titleId}
            >
              {t(m.drawerTitle)}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {t(m.drawerSubtitle)}
            </p>
          </div>
          <button
            aria-label={t(m.drawerCloseAria)}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-voice-close=""
            onClick={onClose}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={16} />
          </button>
        </div>

        <div className="flex flex-col gap-2.5 border-b border-border/70 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              aria-label={t(m.drawerSearchPlaceholder)}
              className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="rearview-drawer-search"
              onChange={(event) => {
                const next = event.target.value;
                setSearch(next);
                if (!next.trim()) setDebouncedSearch("");
              }}
              placeholder={t(m.drawerSearchPlaceholder)}
              type="search"
              value={search}
            />
            <Button
              onClick={() => setShowRawChain((value) => !value)}
              size="compact"
              tone="ghost"
            >
              {showRawChain ? t(m.everydayChainToggle) : t(m.rawChainToggle)}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {filterButtons.map((item) => {
              const active = filter === item.id;
              return (
                <button
                  aria-pressed={active}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    active
                      ? "bg-foreground text-background"
                      : "bg-muted/70 text-muted-foreground hover:text-foreground"
                  }`}
                  key={item.id}
                  onClick={() => setFilter(item.id)}
                  type="button"
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          {loading && entries.length === 0 ? (
            <p
              className="py-8 text-center text-xs text-muted-foreground"
              role="status"
            >
              {t(m.drawerLoadingMoreAction)}
            </p>
          ) : entries.length === 0 && nextOffset === null ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              {t(m.drawerEmptyMatch)}
            </p>
          ) : (
            <>
              <ul className="flex flex-col gap-2">
                {entries.map((entry) => {
                  const human = formatHumanRearviewChain(entry.c, t);
                  return (
                    <li
                      className="rounded-xl border border-border/75 bg-background/70 px-3.5 py-2.5"
                      data-testid={`rearview-drawer-row-${entry.i}`}
                      key={entry.i}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-start gap-2.5">
                          <span
                            aria-label={receiptBadgeLabel(entry.m, t)}
                            className={`mt-0.5 grid size-5 shrink-0 place-items-center rounded-md border font-mono text-[11px] font-semibold ${receiptBadgeClassName(entry.m)}`}
                          >
                            {entry.m}
                          </span>
                          <div className="min-w-0">
                            <p
                              className="break-words text-xs font-medium text-foreground"
                              title={entry.c}
                            >
                              {showRawChain ? entry.c : human}
                            </p>
                            {showRawChain ? (
                              <p className="mt-0.5 text-[11px] text-muted-foreground">
                                {human}
                              </p>
                            ) : null}
                            <p className="mt-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                              {formatRearviewShortTime(entry.t, showRawChain)} ·{" "}
                              {entry.i}
                            </p>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            onClick={() => onAskInChat(entry)}
                            size="compact"
                            tone="ghost"
                          >
                            <Icon icon={BubbleChatIcon} size={12} />
                            <span className="hidden sm:inline">
                              {t(m.askInChatAction)}
                            </span>
                          </Button>
                          {entry.x?.roomId && onJumpToRoom ? (
                            <Button
                              onClick={() => onJumpToRoom(entry.x!.roomId!)}
                              size="compact"
                              tone="ghost"
                            >
                              <Icon icon={ArrowUpRight01Icon} size={12} />
                              <span className="hidden sm:inline">
                                {t(m.jumpToRoomAction)}
                              </span>
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
              {nextOffset !== null ? (
                <div className="mt-3 flex justify-center">
                  <Button
                    data-testid="rearview-drawer-load-more"
                    disabled={loadingMore}
                    onClick={handleLoadMore}
                    size="compact"
                    tone="secondary"
                  >
                    {loadingMore
                      ? t(m.drawerLoadingMoreAction)
                      : t(m.drawerLoadMoreAction)}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/80 bg-muted/20 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={isFreezing}
              onClick={() => onFreeze("all")}
              size="compact"
              tone="secondary"
            >
              <Icon icon={Download01Icon} size={13} />
              <span>
                {isFreezing ? t(m.freezingAction) : t(m.freezeAction)}
              </span>
            </Button>
            <Button
              disabled={isFreezing}
              onClick={() => onFreeze("issues")}
              size="compact"
              tone="ghost"
            >
              <span>{t(m.freezeIssuesAction)}</span>
            </Button>
          </div>
          <Button onClick={onClose} size="compact" tone="primary">
            {t(m.snapshotCloseAction)}
          </Button>
        </div>
      </div>
    </div>
  );
}

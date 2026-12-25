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
import { useEffect, useId, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import {
  formatRearviewShortTime,
  REARVIEW_MARK_ERROR,
  REARVIEW_MARK_OK,
  REARVIEW_MARK_UNKNOWN,
  type RearviewEntry,
  type RearviewFreezeResult,
  type RearviewMark,
} from "./rearview-client";
import {
  formatHumanRearviewChain,
  receiptBadgeClassName,
  receiptBadgeLabel,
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
        className="fixed inset-0 bg-black/50 backdrop-blur-[2px]"
        onClick={onClose}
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
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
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

export interface RearviewEntriesDrawerProps {
  readonly defaultShowRawChain?: boolean;
  readonly entries: readonly RearviewEntry[];
  readonly isFreezing?: boolean;
  readonly onAskInChat: (entry: RearviewEntry) => void;
  readonly onClose: () => void;
  readonly onFreeze: (filter: "all" | "issues") => void;
  readonly onJumpToRoom: (roomId: string) => void;
}

type DrawerFilter = "all" | "issues" | RearviewMark;

/**
 * Full local Rearview ledger inspection drawer supporting mark filtering,
 * ID/waypoint search, Everyday vs Raw chain toggle, local jump-back, and
 * public snapshot export.
 */
export function RearviewEntriesDrawer({
  defaultShowRawChain = false,
  entries,
  isFreezing = false,
  onAskInChat,
  onClose,
  onFreeze,
  onJumpToRoom,
}: RearviewEntriesDrawerProps) {
  const t = useT();
  const titleId = useId();
  const [filter, setFilter] = useState<DrawerFilter>("all");
  const [search, setSearch] = useState("");
  const [showRawChain, setShowRawChain] = useState(defaultShowRawChain);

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

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return entries.filter((entry) => {
      if (filter === "issues") {
        if (
          entry.m !== REARVIEW_MARK_ERROR &&
          entry.m !== REARVIEW_MARK_UNKNOWN
        ) {
          return false;
        }
      } else if (filter !== "all" && entry.m !== filter) {
        return false;
      }
      if (!needle) return true;
      const human = formatHumanRearviewChain(entry.c, t).toLowerCase();
      return `${entry.i} ${entry.t} ${entry.c} ${human}`
        .toLowerCase()
        .includes(needle);
    });
  }, [entries, filter, search, t]);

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
        className="fixed inset-0 bg-black/45 backdrop-blur-[2px]"
        onClick={onClose}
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
              className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(event) => setSearch(event.target.value)}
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
          {filtered.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              {t(m.drawerEmptyMatch)}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {filtered.map((entry) => {
                const human = formatHumanRearviewChain(entry.c, t);
                return (
                  <li
                    className="rounded-xl border border-border/75 bg-background/70 px-3.5 py-2.5"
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
                            {formatRearviewShortTime(entry.t)} · {entry.i}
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
                        {entry.x?.roomId ? (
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

import { Cancel01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import {
  agentAvatarAppearance,
  figureKey,
} from "@/features/rooms/members/agent-avatar";
import { useT } from "@/i18n/use-translation";
import type { CharacterMode } from "./preferences";
import { family as albumFamily, players } from "./pocket/album/album.messages";
import PocketMini from "./pocket/album/mini";
import type { Player } from "./pocket/album/seating";
import { m } from "./tower.messages";

export type FigureFamilyFilter = "all" | "band" | "beat" | "note";

interface FigureEntry {
  readonly id: Player;
  readonly family: "band" | "beat" | "note";
  readonly index: number;
  readonly number: string;
  readonly color: string;
}

const ORDERED_FAMILIES: readonly ("band" | "beat" | "note")[] = [
  "band",
  "beat",
  "note",
];

const ALL_MUSIC_MINIS: readonly FigureEntry[] = ORDERED_FAMILIES.flatMap(
  (fam, famIndex) =>
    Array.from({ length: 27 }, (_, offset) => {
      const id = `${fam}_${String(offset + 1).padStart(2, "0")}` as Player;
      const index = famIndex * 27 + offset + 1;
      return {
        id,
        family: fam,
        index,
        number: String(index).padStart(2, "0"),
        color: agentAvatarAppearance(figureKey(id)).color,
      };
    }),
);

const ENTRY_BY_ID = new Map<string, FigureEntry>(
  ALL_MUSIC_MINIS.map((entry) => [entry.id, entry]),
);

const FAMILY_PILLS: readonly {
  readonly id: FigureFamilyFilter;
  readonly count: number;
}[] = [
  { id: "all", count: 81 },
  { id: "band", count: 27 },
  { id: "beat", count: 27 },
  { id: "note", count: 27 },
];

export interface FigurePickerProps {
  currentFigure?: string;
  hasOverride: boolean;
  characterMode: CharacterMode;
  fillHeight?: boolean;
  onSelect: (figureId: Player) => void;
  onReset: () => void;
  onSwitchToMinis: () => void;
}

export function FigurePicker({
  currentFigure,
  hasOverride,
  characterMode,
  fillHeight = false,
  onSelect,
  onReset,
  onSwitchToMinis,
}: FigurePickerProps) {
  const t = useT();
  const [familyFilter, setFamilyFilter] = useState<FigureFamilyFilter>("all");
  const [query, setQuery] = useState("");
  const gridRef = useRef<HTMLDivElement | null>(null);
  const selectedTileRef = useRef<HTMLButtonElement | null>(null);

  const activeEntry = currentFigure
    ? ENTRY_BY_ID.get(currentFigure)
    : undefined;
  const normalizedQuery = query.normalize("NFKC").trim().toLowerCase();
  const numericText = normalizedQuery.replace(/^#/, "");
  const numericQuery = /^\d+$/.test(numericText) ? Number(numericText) : null;

  const matches = useMemo(() => {
    return ALL_MUSIC_MINIS.filter((entry) => {
      if (familyFilter !== "all" && entry.family !== familyFilter) {
        return false;
      }
      if (!normalizedQuery) return true;
      if (numericQuery !== null) {
        const familyNum = Number(entry.id.slice(-2));
        return (
          entry.index === numericQuery ||
          familyNum === numericQuery ||
          entry.number.startsWith(numericText)
        );
      }
      const label = t(players[entry.id]).toLowerCase();
      const source = players[entry.id].source.toLowerCase();
      const famLabel = t(albumFamily(entry.id)).toLowerCase();
      return (
        entry.id.includes(normalizedQuery) ||
        label.includes(normalizedQuery) ||
        source.includes(normalizedQuery) ||
        famLabel.includes(normalizedQuery)
      );
    });
  }, [familyFilter, normalizedQuery, numericQuery, numericText, t]);

  useLayoutEffect(() => {
    if (!query && currentFigure) {
      const grid = gridRef.current;
      const tile = selectedTileRef.current;
      if (!grid || !tile) return;
      const gridRect = grid.getBoundingClientRect();
      const tileRect = tile.getBoundingClientRect();
      if (gridRect.height <= 0 || tileRect.height <= 0) return;
      const tileOffsetTop = tileRect.top - gridRect.top + grid.scrollTop;
      const targetScrollTop =
        tileOffsetTop - (gridRect.height - tileRect.height) / 2;
      const maxScrollTop = Math.max(0, grid.scrollHeight - grid.clientHeight);
      grid.scrollTop = Math.min(maxScrollTop, Math.max(0, targetScrollTop));
    }
  }, [currentFigure, familyFilter, query]);

  function familyLabel(id: FigureFamilyFilter) {
    switch (id) {
      case "all":
        return t(m.familyAll);
      case "band":
        return t(m.familyBand);
      case "beat":
        return t(m.familyBeat);
      case "note":
        return t(m.familyNote);
    }
  }

  return (
    <div
      className={
        fillHeight
          ? "flex min-h-0 flex-1 flex-col gap-2 overflow-hidden"
          : "flex flex-col gap-2"
      }
      data-testid="tower-figure-picker"
    >
      {activeEntry && (
        <div
          className="flex shrink-0 items-center gap-2 rounded-xl border border-border bg-app-surface-soft/80 px-2.5 py-2"
          data-testid="tower-figure-summary"
          style={fillHeight ? { paddingTop: 6, paddingBottom: 6 } : undefined}
        >
          <PocketMini
            figure={activeEntry.id}
            color={activeEntry.color}
            size={32}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-xs font-semibold text-app-ink">
                {t(players[activeEntry.id])}
              </span>
              <span
                data-testid="tower-figure-preview-number"
                className="shrink-0 rounded-md border border-border bg-app-surface px-1 py-0.5 text-[10px] font-medium tabular-nums text-app-muted"
              >
                #{activeEntry.number}
              </span>
            </div>
            <p className="truncate text-[11px] text-app-muted">
              {t(albumFamily(activeEntry.id))}
            </p>
          </div>
          {hasOverride && (
            <button
              type="button"
              className="shrink-0 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-risk="confirm"
              onClick={onReset}
            >
              {t(m.figureReset)}
            </button>
          )}
        </div>
      )}

      {characterMode === "bots" && (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded-xl border border-border bg-app-surface-soft/60 px-2.5 py-1.5 text-[11px] text-app-muted">
          <span className="min-w-0 truncate">{t(m.figureBotsHint)}</span>
          <button
            type="button"
            data-testid="tower-picker-switch-minis"
            className="shrink-0 rounded-full bg-app-ink px-2.5 py-1 text-[11px] font-medium text-app-surface transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onSwitchToMinis}
          >
            {t(m.switchToMinis)}
          </button>
        </div>
      )}

      <div className="flex shrink-0 items-center gap-1.5 rounded-xl border border-border bg-app-surface px-2.5 py-1.5 focus-within:ring-2 focus-within:ring-ring">
        <Icon
          icon={Search01Icon}
          size={14}
          className="shrink-0 text-app-muted"
        />
        <input
          type="text"
          value={query}
          aria-label={t(m.figureSearch)}
          placeholder={t(m.figureSearch)}
          data-testid="tower-figure-search"
          spellCheck={false}
          autoComplete="off"
          className="min-w-0 flex-1 bg-transparent text-xs text-app-ink outline-none placeholder:text-app-placeholder"
          onChange={(e) => setQuery(e.target.value)}
        />
        {query && (
          <button
            type="button"
            aria-label={t(m.clearSearch)}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setQuery("")}
          >
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        )}
      </div>

      <div
        role="group"
        aria-label={t(m.figureFamilies)}
        className="flex shrink-0 flex-wrap items-center gap-1"
        data-testid="tower-figure-families"
      >
        {FAMILY_PILLS.map((pill) => {
          const active = familyFilter === pill.id;
          return (
            <button
              key={pill.id}
              type="button"
              aria-pressed={active}
              data-testid={`tower-figure-family-${pill.id}`}
              className={
                "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring " +
                (active
                  ? "border-app-ink bg-app-ink text-app-surface"
                  : "border-border bg-app-surface text-app-ink hover:bg-app-hover")
              }
              onClick={() => setFamilyFilter(pill.id)}
            >
              <span>{familyLabel(pill.id)}</span>
              <span className="tabular-nums opacity-75">{pill.count}</span>
            </button>
          );
        })}
      </div>

      {matches.length === 0 ? (
        <p className="py-6 text-center text-xs text-app-muted">
          {t(m.figureNoMatches)}
        </p>
      ) : (
        <div
          ref={gridRef}
          role="group"
          aria-label={t(m.tabMinis)}
          data-testid="tower-figure-grid"
          className={
            fillHeight
              ? "grid min-h-0 flex-1 grid-cols-5 gap-1.5 overflow-y-auto overscroll-contain pr-0.5"
              : "grid max-h-56 grid-cols-5 gap-1.5 overflow-y-auto overscroll-contain pr-0.5"
          }
          style={
            fillHeight ? { alignContent: "start", minHeight: 72 } : undefined
          }
        >
          {matches.map((entry) => {
            const selected = currentFigure === entry.id;
            const label = t(players[entry.id]);
            return (
              <button
                key={entry.id}
                ref={selected ? selectedTileRef : undefined}
                type="button"
                title={`${label} (#${entry.number})`}
                aria-label={`${label} #${entry.number}`}
                aria-pressed={selected}
                data-figure-id={entry.id}
                data-figure-number={`#${entry.number}`}
                data-voice-risk="confirm"
                className={
                  "group relative flex flex-col items-center justify-center gap-0.5 rounded-xl border p-1 transition-colors focus-visible:ring-2 focus-visible:ring-ring " +
                  (selected
                    ? "border-app-ink bg-app-surface-soft ring-1 ring-inset ring-app-ink"
                    : "border-transparent hover:border-border hover:bg-app-hover")
                }
                onClick={() => onSelect(entry.id)}
              >
                <PocketMini figure={entry.id} color={entry.color} size={34} />
                <span
                  className={
                    "text-[10px] font-medium tabular-nums " +
                    (selected
                      ? "font-semibold text-app-ink"
                      : "text-app-muted group-hover:text-app-ink")
                  }
                >
                  #{entry.number}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

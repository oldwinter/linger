import {
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  HashtagIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import {
  useMemo,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Link, useInRouterContext } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { navInboxLingerxMessages as nim } from "@/features/rooms/nav-inbox-lingerx.messages";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorText } from "@/features/teamhub/teamhub-error-text";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";
import { searchShortcutLabel } from "./search-shortcut";

import type { ResultKindOption } from "./global-search-kind-filter";
import {
  emptyDetail,
  MIN_BACKEND_QUERY_LENGTH,
  SCOPES,
  scopeText,
  type GlobalSearchTab,
  type GroupTab,
  type ResultSection,
  type SearchResult,
  type TargetContext,
} from "./global-search-model";
import { commandPaletteLingerxMessages as cpm } from "./command-palette-lingerx/command-palette-lingerx.messages";
import {
  canonicalPinId,
  toggleCommandPalettePin,
  useCommandPalettePins,
} from "./command-palette-lingerx/command-palette-pins-storage";
import { meetsBackendQueryLength } from "./command-palette-lingerx/pinyin-matcher";
import { searchMessages as m } from "./global-search.messages";
import {
  EmptyState,
  placeIcon,
  ResultRow,
  ScopeCard,
  ShortcutKey,
  SkeletonRows,
} from "./global-search-rows";
import type { SearchRoomScope } from "./room-search-scope";

type Scope = (typeof SCOPES)[GroupTab];

/** The search field row with its scope chip, and the progress bar under it. */
export function GlobalSearchField({
  activeIndex,
  enterScope,
  inputRef,
  onClearRoomScope,
  onClose,
  onInputKeyDown,
  onQueryChange,
  pending,
  query,
  roomScope,
  rowCount,
  scope,
  tab,
}: {
  activeIndex: number;
  enterScope: (next: GlobalSearchTab) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  onClearRoomScope: () => void;
  onClose: () => void;
  onInputKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  onQueryChange: (value: string) => void;
  pending: boolean;
  query: string;
  roomScope: SearchRoomScope | undefined;
  rowCount: number;
  scope: Scope | undefined;
  tab: GlobalSearchTab;
}) {
  const t = useT();
  const placeholder = scope
    ? scopeText(scope.placeholder, t)
    : t(m.placeholderAll);
  return (
    <>
      <div
        className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 py-1.5 pl-3 pr-2.5 sm:h-12 sm:flex-nowrap sm:gap-2 sm:py-0 sm:pl-4 sm:pr-3"
        data-testid="global-search-field-row"
      >
        <span
          aria-hidden
          className="global-search-lead relative size-4 shrink-0 text-app-subtle"
          data-loading={pending || undefined}
        >
          <Icon
            className="global-search-lead-idle"
            icon={Search01Icon}
            size={16}
          />
          <Spinner className="global-search-lead-busy" size={14} />
        </span>
        {roomScope ? (
          <span
            className="ml-1 inline-flex min-h-9 min-w-0 max-w-[calc(100%-2rem)] shrink items-center gap-1.5 rounded-full bg-(--app-field-surface) pl-2.5 pr-1 text-xs font-medium text-foreground shadow-outline sm:shrink-0 sm:max-w-none sm:gap-2"
            data-testid="global-search-room-scope-chip"
          >
            <Icon
              className="shrink-0 text-app-subtle"
              icon={HashtagIcon}
              size={16}
            />
            <span
              className="min-w-0 max-w-40 truncate sm:max-w-40"
              title={roomScope.name}
            >
              {roomScope.label ?? t(m.thisRoom)}
            </span>
            <button
              aria-label={t(m.removeScope, {
                scope: roomScope.label ?? t(m.thisRoom),
              })}
              className="grid size-8 shrink-0 place-items-center rounded-full text-app-subtle transition-colors duration-150 hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              data-voice-risk="never"
              onClick={onClearRoomScope}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </span>
        ) : scope && tab !== "all" ? (
          <span className="ml-1 inline-flex min-h-9 min-w-0 max-w-[calc(100%-2rem)] shrink items-center gap-2 rounded-full bg-(--app-field-surface) pl-2.5 pr-1 text-xs font-medium text-foreground shadow-outline sm:shrink-0 sm:max-w-none">
            <Icon
              className="shrink-0 text-app-subtle"
              icon={scope.icon}
              size={16}
            />
            <span className="min-w-0 truncate">
              {scopeText(scope.label, t)}
            </span>
            <button
              data-voice-risk="never"
              aria-label={t(m.removeScope, {
                scope: scopeText(scope.label, t),
              })}
              className="grid size-8 shrink-0 place-items-center rounded-full text-app-subtle transition-colors duration-150 hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              onClick={() => enterScope("all")}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </span>
        ) : null}
        <div className="flex min-h-9 min-w-[200px] flex-1 items-center gap-1.5 sm:h-full sm:min-w-0 sm:gap-2">
          <input
            aria-activedescendant={
              rowCount > 0 ? `global-search-result-${activeIndex}` : undefined
            }
            aria-controls="global-search-results"
            aria-expanded={rowCount > 0}
            aria-label={t(m.inputLabel)}
            className="ml-1 h-full min-w-[140px] flex-1 bg-transparent text-sm text-app-ink outline-none placeholder:text-app-placeholder sm:min-w-0"
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder={placeholder}
            ref={inputRef}
            role="combobox"
            value={query}
          />
          {query.length > 0 ? (
            <button
              aria-label={t(m.clearSearch)}
              className="grid size-8 shrink-0 place-items-center rounded-full text-app-subtle transition-colors duration-150 hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              onClick={() => {
                onQueryChange("");
                inputRef.current?.focus();
              }}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          ) : null}
          <button
            aria-label={t(m.closeSearch)}
            className="global-search-escape inline-flex h-8 shrink-0 items-center rounded-full border border-app-border px-2.5 text-xs font-medium text-app-subtle transition-colors duration-150 hover:border-app-border-strong hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-voice-close
            onClick={onClose}
            type="button"
          >
            Esc
          </button>
        </div>
      </div>
      <div
        aria-hidden
        className="global-search-progress shrink-0"
        data-loading={pending || undefined}
      />
    </>
  );
}

/** The kind chips above the results, with the rows already loaded per kind. */
export function GlobalSearchKindFilter({
  kind,
  onSelect,
  options,
}: {
  kind: GlobalSearchTab;
  onSelect: (kind: GlobalSearchTab) => void;
  options: readonly ResultKindOption[];
}) {
  const t = useT();
  if (options.length <= 2) return null;
  return (
    <div
      aria-label={t(m.filterByKind)}
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-app-border/60 py-1.5 pl-3 pr-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      role="group"
    >
      {options.map((option) => {
        const label =
          option.tab === "all"
            ? t(m.allKinds)
            : scopeText(SCOPES[option.tab].label, t);
        const pressed = option.tab === kind;
        const empty = option.count === 0;
        return (
          <button
            aria-label={`${label} ${option.count}`}
            aria-pressed={pressed}
            className={cn(
              "inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-transparent px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus",
              pressed
                ? "bg-(--app-field-surface) text-foreground shadow-outline"
                : "text-app-subtle hover:bg-app-hover hover:text-app-ink",
              !pressed && empty && "opacity-60 disabled:pointer-events-none",
            )}
            disabled={!pressed && empty}
            key={option.tab}
            onClick={() => onSelect(option.tab)}
            type="button"
          >
            <span>{label}</span>
            <span className="tabular-nums text-app-subtle">{option.count}</span>
          </button>
        );
      })}
    </div>
  );
}

/** The listbox: an error, an empty state, or the result sections. */
export function GlobalSearchResultList({
  activeIndex,
  debouncedQuery,
  debouncedRaw,
  enterScope,
  error,
  highlightShown,
  hoverRow,
  indicatorRef,
  inputRef,
  listRef,
  onListLeave,
  onListScroll,
  onRemoveRecent,
  openResult,
  peek,
  roomScoped,
  scope,
  sections,
  tab,
  targetContext,
}: {
  activeIndex: number;
  debouncedQuery: string;
  debouncedRaw: string;
  enterScope: (next: GlobalSearchTab) => void;
  error: Error | null;
  highlightShown: boolean;
  hoverRow: (index: number) => void;
  indicatorRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<HTMLInputElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  onListLeave: () => void;
  onListScroll: () => void;
  onRemoveRecent: (text: string) => void;
  openResult: (result: SearchResult) => Promise<void>;
  peek?: ReactNode;
  roomScoped: boolean;
  scope: Scope | undefined;
  sections: ResultSection[];
  tab: GlobalSearchTab;
  targetContext: TargetContext;
}) {
  const t = useT();
  const pinnedIds = useCommandPalettePins(targetContext.tenantId);
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const handleTogglePin = (pinId: string) => {
    toggleCommandPalettePin(targetContext.tenantId, pinId);
  };
  let rowIndex = 0;
  return (
    <div
      className="global-search-split min-h-0"
      data-peek={peek ? "true" : undefined}
    >
      <div
        className="workspace-scrollbar relative min-h-0 overflow-y-auto p-2 pb-4 scroll-pb-3"
        id="global-search-results"
        onMouseLeave={onListLeave}
        onScroll={onListScroll}
        ref={listRef}
        role="listbox"
        tabIndex={-1}
      >
        <div
          aria-hidden
          className="global-search-indicator"
          ref={indicatorRef}
        />
        {error && sections.length === 0 ? (
          <EmptyState
            detail={
              error instanceof TeamHubError
                ? teamHubErrorText(error, t)
                : formatSafeUiError(error, t(m.unavailable))
            }
            title={t(m.failed)}
            tone="danger"
          />
        ) : sections.length === 0 ? (
          <EmptyState
            action={
              tab !== "all" && !roomScoped && debouncedQuery !== ""
                ? {
                    label: t(m.searchEverywhere),
                    onSelect: () => enterScope("all"),
                  }
                : undefined
            }
            detail={
              roomScoped
                ? debouncedQuery === ""
                  ? t(m.emptyMessageHint)
                  : t(m.emptyCheckSpelling)
                : meetsBackendQueryLength(
                      debouncedQuery,
                      MIN_BACKEND_QUERY_LENGTH,
                    ) && debouncedQuery.length < MIN_BACKEND_QUERY_LENGTH
                  ? tab === "all"
                    ? t(m.emptyCheckSpelling)
                    : t(m.emptyNothingIn, {
                        scope: scopeText(SCOPES[tab].label, t),
                      })
                  : emptyDetail(tab, debouncedQuery, t)
            }
            title={
              debouncedQuery === ""
                ? scope
                  ? scopeText(scope.placeholder, t)
                  : t(m.dialogLabel)
                : t(m.noResults, { query: debouncedRaw })
            }
          />
        ) : (
          <>
            {error ? (
              <p
                className="mx-3 mb-2 rounded-md border border-app-border bg-(--app-field-surface) px-2.5 py-1.5 text-xs text-muted-foreground"
                role="status"
              >
                {t(cpm.offlineLocalResultsNotice)}
              </p>
            ) : null}
            {sections.map((section) => (
              <section
                aria-label={section.label}
                className="global-search-group"
                key={section.key}
              >
                <SectionHeader
                  enterScope={enterScope}
                  inputRef={inputRef}
                  section={section}
                />
                {section.loading ? (
                  <SkeletonRows />
                ) : section.layout === "scopes" ? (
                  <div className="grid grid-cols-1 gap-2 px-3 pb-1 pt-1 sm:grid-cols-2">
                    {section.items.map((result) => {
                      const index = rowIndex++;
                      return result.kind === "scope" ? (
                        <ScopeCard
                          active={index === activeIndex}
                          highlighted={highlightShown && index === activeIndex}
                          index={index}
                          key={result.id}
                          onActivate={() => hoverRow(index)}
                          onOpen={() => void openResult(result)}
                          tab={result.tab}
                        />
                      ) : null;
                    })}
                  </div>
                ) : section.layout === "chips" ? (
                  <div className="grid grid-cols-2 gap-1.5 px-3 pb-1 pt-0.5 sm:grid-cols-3">
                    {section.items.map((result) => {
                      const index = rowIndex++;
                      if (result.kind !== "command") return null;
                      const active = index === activeIndex;
                      const highlighted = highlightShown && active;
                      return (
                        <button
                          aria-selected={active}
                          className={cn(
                            "inline-flex h-8 min-w-0 items-center gap-1.5 rounded-lg border px-2.5 text-left text-xs font-medium text-app-ink transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            highlighted
                              ? "border-app-border-strong bg-app-hover"
                              : "border-app-border bg-app-surface hover:border-app-border-strong hover:bg-app-hover",
                          )}
                          id={`global-search-result-${index}`}
                          key={result.id}
                          onClick={() => void openResult(result)}
                          onMouseMove={() => hoverRow(index)}
                          role="option"
                          type="button"
                        >
                          <Icon
                            className="shrink-0 text-muted-foreground"
                            icon={placeIcon(result.command.id)}
                            size={14}
                          />
                          <span className="min-w-0 truncate">
                            {result.command.title}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  section.items.map((result) => {
                    const index = rowIndex++;
                    const pinId = canonicalPinId(result);
                    return (
                      <ResultRow
                        active={index === activeIndex}
                        highlighted={highlightShown && index === activeIndex}
                        context={targetContext}
                        enterIndex={index}
                        index={index}
                        key={result.id}
                        onActivate={() => hoverRow(index)}
                        onOpen={() => void openResult(result)}
                        onRemoveRecent={onRemoveRecent}
                        onTogglePin={pinId ? handleTogglePin : undefined}
                        pinned={Boolean(pinId && pinnedSet.has(pinId))}
                        query={debouncedQuery}
                        result={result}
                      />
                    );
                  })
                )}
              </section>
            ))}
          </>
        )}
      </div>
      {peek}
    </div>
  );
}

/** A section's label with its See all or Clear action. */
function SectionHeader({
  enterScope,
  inputRef,
  section,
}: {
  enterScope: (next: GlobalSearchTab) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  section: ResultSection;
}) {
  const t = useT();
  return (
    <div className="flex h-8 items-center px-3 text-xs text-app-subtle">
      {section.label}
      {section.seeAll ? (
        <button
          className="-mr-1.5 ml-auto inline-flex h-8 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-xs text-app-subtle transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          onClick={() => enterScope(section.seeAll!)}
          type="button"
        >
          {t(m.seeAllIn, { scope: scopeText(SCOPES[section.seeAll].label, t) })}
          <Icon icon={ArrowRight01Icon} size={14} />
        </button>
      ) : section.action ? (
        <button
          aria-label={section.action.ariaLabel}
          className="-mr-1.5 ml-auto inline-flex h-8 shrink-0 items-center rounded-md px-1.5 text-xs text-app-subtle transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          onClick={() => {
            section.action!.onSelect();
            inputRef.current?.focus();
          }}
          type="button"
        >
          {section.action.label}
        </button>
      ) : null}
    </div>
  );
}

/** The open error, when a hit failed to open, and the keyboard legend. */
export function GlobalSearchFooter({
  jumpHref,
  onOpenJumpPage,
  openError,
  recentSelected,
  showSecondaryHint = true,
}: {
  jumpHref?: string;
  onOpenJumpPage?: () => void;
  openError: string | null;
  /** The active row is a recent search, so Delete can forget it. */
  recentSelected: boolean;
  /** Hide the browser New tab shortcut on Desktop where window.open leaves the app. */
  showSecondaryHint?: boolean;
}) {
  const t = useT();
  const inRouter = useInRouterContext();
  const modifierGlyph = searchShortcutLabel().includes("⌘") ? "⌘" : "Ctrl";
  return (
    <>
      {openError ? (
        <p
          className="px-4 py-1.5 text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {formatSafeUiError({ message: openError }, t(m.openFailedUnknown))}
        </p>
      ) : null}
      <div
        className="flex h-8 shrink-0 items-center justify-between gap-3 border-t border-app-border/60 px-4 text-[11px] leading-4 text-app-subtle"
        data-testid="global-search-kbd-footer"
      >
        <div className="hidden min-w-0 items-center gap-3 sm:flex">
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <span className="inline-flex gap-0.5">
              <ShortcutKey>↑</ShortcutKey>
              <ShortcutKey>↓</ShortcutKey>
            </span>
            <span>{t(m.legendNavigate)}</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <ShortcutKey>
              <Icon icon={ArrowTurnBackwardIcon} size={11} />
            </ShortcutKey>
            <span>{t(m.legendOpen)}</span>
          </span>
          {showSecondaryHint ? (
            <span className="inline-flex shrink-0 items-center gap-1.5">
              <ShortcutKey>{modifierGlyph}↵</ShortcutKey>
              <span>{t(nim.searchLegendSecondaryOpen)}</span>
            </span>
          ) : null}
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <ShortcutKey>Tab</ShortcutKey>
            <span>{t(m.legendScope)}</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <ShortcutKey>Esc</ShortcutKey>
            <span>{t(nim.searchLegendClose)}</span>
          </span>
          {recentSelected ? (
            <span className="inline-flex shrink-0 items-center gap-1.5">
              <ShortcutKey>Del</ShortcutKey>
              <span>{t(m.legendRemoveRecent)}</span>
            </span>
          ) : null}
        </div>
        {jumpHref && inRouter ? (
          <Link
            className="ml-auto shrink-0 font-medium text-app-muted underline-offset-2 hover:text-app-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onOpenJumpPage}
            to={jumpHref}
          >
            {t(m.openJumpPage)}
          </Link>
        ) : null}
      </div>
    </>
  );
}

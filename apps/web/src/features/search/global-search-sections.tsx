import {
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  HashtagIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import {
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";

import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { ResultKindOption } from "./global-search-kind-filter";
import {
  buildStartViewQuickCommands,
  emptyDetail,
  SCOPES,
  scopeText,
  type GlobalSearchTab,
  type GroupTab,
  type ResultSection,
  type SearchCommand,
  type SearchResult,
  type TargetContext,
} from "./global-search-model";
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
      <div className="flex h-12 shrink-0 items-center gap-2 pl-4 pr-3">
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
          <span className="ml-1 inline-flex min-h-9 shrink-0 items-center gap-2 rounded-full bg-(--app-field-surface) pl-2.5 pr-1 text-xs font-medium text-foreground shadow-outline">
            <Icon className="text-app-subtle" icon={HashtagIcon} size={16} />
            <span className="max-w-40 truncate" title={roomScope.name}>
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
          <span className="ml-1 inline-flex min-h-9 shrink-0 items-center gap-2 rounded-full bg-(--app-field-surface) pl-2.5 pr-1 text-xs font-medium text-foreground shadow-outline">
            <Icon className="text-app-subtle" icon={scope.icon} size={16} />
            {scopeText(scope.label, t)}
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
        <input
          aria-activedescendant={
            rowCount > 0 ? `global-search-result-${activeIndex}` : undefined
          }
          aria-controls="global-search-results"
          aria-expanded={rowCount > 0}
          aria-label={t(m.inputLabel)}
          className="ml-1 h-full min-w-0 flex-1 bg-transparent text-sm text-app-ink outline-none placeholder:text-app-placeholder"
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
          className="inline-flex h-8 shrink-0 items-center rounded-full border border-app-border px-2.5 text-xs font-medium text-app-subtle transition-colors duration-150 hover:border-app-border-strong hover:bg-app-hover hover:text-app-ink"
          data-voice-close
          onClick={onClose}
          type="button"
        >
          Esc
        </button>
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
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-app-border/60 px-3 py-1.5"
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
              !pressed && empty && "opacity-45 disabled:pointer-events-none",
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
  roomScoped,
  scope,
  sections,
  showingStart,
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
  roomScoped: boolean;
  scope: Scope | undefined;
  sections: ResultSection[];
  showingStart: boolean;
  tab: GlobalSearchTab;
  targetContext: TargetContext;
}) {
  const t = useT();
  let rowIndex = 0;
  return (
    <div
      onMouseLeave={onListLeave}
      className="grid h-[min(392px,calc(100dvh-160px))] min-h-0"
    >
      <div
        className="workspace-scrollbar relative min-h-0 overflow-y-auto p-2"
        id="global-search-results"
        onScroll={onListScroll}
        ref={listRef}
        role="listbox"
      >
        <div
          aria-hidden
          className="global-search-indicator"
          ref={indicatorRef}
        />
        {error ? (
          <EmptyState
            detail={error.message || t(m.unavailable)}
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
            {sections.map((section) => (
              <section className="global-search-group" key={section.key}>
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
                ) : (
                  section.items.map((result) => {
                    const index = rowIndex++;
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
                        query={debouncedQuery}
                        result={result}
                      />
                    );
                  })
                )}
              </section>
            ))}
            {showingStart && !roomScoped ? (
              <StartViewQuickCommands
                onRun={(command) =>
                  void openResult({
                    command,
                    id: `command:${command.id}`,
                    kind: "command",
                  })
                }
                tenantId={targetContext.tenantId}
              />
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/** Quick navigation places and command actions surfaced on the empty start view. */
function StartViewQuickCommands({
  onRun,
  tenantId,
}: {
  onRun: (command: SearchCommand) => void;
  tenantId: string;
}) {
  const t = useT();
  const { actions, navigation } = buildStartViewQuickCommands(tenantId, t);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const total = navigation.length + actions.length;

  function onButtonKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let next: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = (index + 1) % total;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = (index - 1 + total) % total;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = total - 1;
    }
    if (next === undefined) return;
    event.preventDefault();
    buttonRefs.current[next]?.focus();
  }

  return (
    <>
      <section
        aria-label={t(m.quickNavigation)}
        className="global-search-group mt-2"
      >
        <div className="flex h-7 items-center px-3 text-xs text-app-subtle">
          {t(m.quickNavigation)}
        </div>
        <div className="flex flex-wrap gap-1.5 px-3 pb-1 pt-0.5">
          {navigation.map((command, index) => (
            <button
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-app-border bg-app-surface px-2.5 text-xs font-medium text-app-ink transition-colors duration-150 hover:border-app-border-strong hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              key={command.id}
              onClick={() => onRun(command)}
              onKeyDown={(event) => onButtonKeyDown(event, index)}
              ref={(node) => {
                buttonRefs.current[index] = node;
              }}
              type="button"
            >
              <Icon
                className="shrink-0 text-muted-foreground"
                icon={placeIcon(command.id)}
                size={14}
              />
              <span>{command.title}</span>
            </button>
          ))}
        </div>
      </section>
      <section
        aria-label={t(m.quickActions)}
        className="global-search-group mt-2"
      >
        <div className="flex h-7 items-center px-3 text-xs text-app-subtle">
          {t(m.quickActions)}
        </div>
        <div className="flex flex-col gap-0.5 px-1">
          {actions.map((command, actionIndex) => {
            const index = navigation.length + actionIndex;
            return (
              <button
                className="flex h-10 w-full items-center gap-2.5 rounded-lg px-2 text-left text-sm text-app-ink transition-colors duration-150 hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                key={command.id}
                onClick={() => onRun(command)}
                onKeyDown={(event) => onButtonKeyDown(event, index)}
                ref={(node) => {
                  buttonRefs.current[index] = node;
                }}
                type="button"
              >
                <span className="grid size-7 shrink-0 place-items-center rounded-md bg-app-surface text-app-muted">
                  <Icon icon={placeIcon(command.id)} size={14} />
                </span>
                <span className="min-w-0 flex-1 truncate font-medium">
                  {command.title}
                </span>
                <span className="hidden shrink-0 text-xs text-app-subtle sm:inline">
                  {command.detail}
                </span>
              </button>
            );
          })}
        </div>
      </section>
    </>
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
          className="-mr-1.5 ml-auto inline-flex h-8 items-center gap-0.5 rounded-md px-1.5 text-xs text-app-subtle transition-colors hover:bg-app-hover hover:text-app-ink"
          onClick={() => enterScope(section.seeAll!)}
          type="button"
        >
          {t(m.seeAllIn, { scope: scopeText(SCOPES[section.seeAll].label, t) })}
          <Icon icon={ArrowRight01Icon} size={14} />
        </button>
      ) : section.action ? (
        <button
          aria-label={section.action.ariaLabel}
          className="-mr-1.5 ml-auto inline-flex h-8 items-center rounded-md px-1.5 text-xs text-app-subtle transition-colors hover:bg-app-hover hover:text-app-ink"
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
  openError,
  recentSelected,
}: {
  openError: string | null;
  /** The active row is a recent search, so Delete can forget it. */
  recentSelected: boolean;
}) {
  const t = useT();
  return (
    <>
      {openError ? (
        <p className="px-5 py-2 text-xs text-app-danger" role="alert">
          {openError}
        </p>
      ) : null}
      <div className="hidden h-10 shrink-0 items-center gap-4 px-5 text-xs text-app-subtle sm:flex">
        <span className="flex items-center gap-2">
          <span className="flex gap-0.5">
            <ShortcutKey>↑</ShortcutKey>
            <ShortcutKey>↓</ShortcutKey>
          </span>
          {t(m.legendNavigate)}
        </span>
        <span className="flex items-center gap-2">
          <ShortcutKey>
            <Icon icon={ArrowTurnBackwardIcon} size={12} />
          </ShortcutKey>
          {t(m.legendOpen)}
        </span>
        <span className="flex items-center gap-2">
          <ShortcutKey>Tab</ShortcutKey>
          {t(m.legendScope)}
        </span>
        {recentSelected ? (
          <span className="flex items-center gap-2">
            <ShortcutKey>Delete</ShortcutKey>
            {t(m.legendRemoveRecent)}
          </span>
        ) : null}
      </div>
    </>
  );
}

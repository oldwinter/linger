import "@/app/library-surface.css";
import { lazy, Suspense, useCallback, useMemo, useState } from "react";

import { isDesktopShell } from "@/app/desktop-shell";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { jumpPath } from "@/features/jump/jump-path";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  resultKindOptions,
  settledResultKind,
} from "./global-search-kind-filter";
import {
  HIGHLIGHT_MAX_LENGTH,
  resultTarget,
  SCOPES,
  type GlobalSearchTab,
  type ResultSection,
  type SearchResult,
} from "./global-search-model";
import { searchMessages as m } from "./global-search.messages";
import {
  recordGlobalSearchQuery,
  removeGlobalSearchQuery,
} from "./global-search-recent";

const LazyGlobalSearchPeek = lazy(() => import("./global-search-peek"));
import type { SearchRoomScope } from "./room-search-scope";
import {
  GlobalSearchField,
  GlobalSearchFooter,
  GlobalSearchKindFilter,
  GlobalSearchResultList,
} from "./global-search-sections";
import {
  useOpenResult,
  useRecordRecentQuery,
  useVoiceSearchBridge,
} from "./use-global-search-actions";
import {
  useActiveRow,
  usePointerSteering,
} from "./use-global-search-navigation";
import {
  useGlobalSearchState,
  useResultSections,
  useSearchGroups,
} from "./use-global-search-results";

export function GlobalSearchDialog({
  initialMode = "search",
  initialQuery = "",
  onClose,
  room,
  tenantId,
}: {
  /** Jump mode (Cmd/Ctrl+J) surfaces Rooms, navigation places, and docs first. */
  initialMode?: "search" | "jump";
  /** Opens with this text already searched, as a spoken search does. */
  initialQuery?: string;
  onClose: () => void;
  /** Opens narrowed to one Room; clearing the chip returns to global search. */
  room?: SearchRoomScope;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const interfaceMode = useInterfaceMode();
  const [roomScope, setRoomScope] = useState(room);
  const [kind, setKind] = useState<GlobalSearchTab>("all");
  const t = useT();
  const {
    debounced,
    enterScope,
    inputRef,
    query,
    runQuery,
    setQuery,
    setStore,
    setTab,
    store,
    tab,
  } = useGlobalSearchState(initialQuery, tenantId);
  const debouncedQuery = debounced.normalized;
  // A Room scope is a Message-only search; the type scope stays available once
  // the chip is cleared.
  const activeTab: GlobalSearchTab = roomScope ? "messages" : tab;
  const {
    directRoomIdByPeer,
    docsLoading,
    error,
    groups,
    messagesLoading,
    pending,
    targetContext,
  } = useSearchGroups({
    client,
    debouncedQuery,
    roomId: roomScope?.id,
    tab: activeTab,
    tenantId,
  });
  const kindOptions = resultKindOptions({
    groups,
    roomScoped: roomScope !== undefined,
    tab: activeTab,
  });
  // Filtering happens over the rows already loaded, so the chosen kind never
  // changes the request; a kind whose rows are gone settles on All.
  const activeKind = settledResultKind(kind, kindOptions);
  const { layoutKey, rows, rowsKey, sections, showingStart } =
    useResultSections({
      debouncedQuery,
      docsLoading,
      groups,
      kind: activeKind,
      messagesLoading,
      roomScoped: roomScope !== undefined,
      setStore,
      store,
      tab: activeTab,
      tenantId,
    });
  const effectiveSections = useMemo<ResultSection[]>(() => {
    if (
      initialMode !== "jump" ||
      roomScope !== undefined ||
      activeTab !== "all"
    ) {
      return sections;
    }
    if (showingStart) {
      const quickNav = sections.find((s) => s.key === "quick-navigation");
      const rest = sections.filter((s) => s.key !== "quick-navigation");
      const roomItems =
        groups.find((group) => group.tab === "rooms")?.items.slice(0, 6) ?? [];
      const jumpSections: ResultSection[] = [];
      if (roomItems.length > 0) {
        jumpSections.push({
          items: roomItems,
          key: "jump-rooms",
          label: t(SCOPES.rooms.label),
          layout: "rows",
          seeAll: roomItems.length >= 6 ? "rooms" : undefined,
        });
      }
      if (quickNav) jumpSections.push(quickNav);
      jumpSections.push(...rest);
      return jumpSections;
    }
    const jumpPriority: Record<string, number> = {
      rooms: 0,
      places: 1,
      docs: 2,
      people: 3,
      messages: 4,
    };
    return [...sections].sort(
      (left, right) =>
        (jumpPriority[left.key] ?? 99) - (jumpPriority[right.key] ?? 99),
    );
  }, [activeTab, groups, initialMode, roomScope, sections, showingStart, t]);
  const effectiveRows = useMemo(
    () =>
      effectiveSections === sections
        ? rows
        : effectiveSections.flatMap((section) => section.items),
    [effectiveSections, rows, sections],
  );
  const effectiveRowsKey = useMemo(
    () =>
      effectiveSections === sections
        ? rowsKey
        : effectiveRows.map((row) => `${row.kind}:${row.id}`).join("\0"),
    [effectiveRows, effectiveSections, rowsKey, sections],
  );
  const effectiveLayoutKey =
    initialMode === "jump" ? `jump:${layoutKey}` : layoutKey;
  const { openError, openResult } = useOpenResult({
    client,
    debouncedRaw: debounced.raw,
    directRoomIdByPeer,
    enterScope,
    onClose,
    query,
    runQuery,
    setStore,
    targetContext,
    tenantId,
  });
  const allowSecondaryTab = !isDesktopShell();
  const openSecondaryResult = useCallback(
    async (result: SearchResult) => {
      if (
        !allowSecondaryTab ||
        result.kind === "query" ||
        result.kind === "scope" ||
        result.kind === "agent"
      ) {
        await openResult(result);
        return;
      }
      if (result.kind === "command") {
        if (!result.command.path) {
          await openResult(result);
          return;
        }
        onClose();
        window.open(result.command.path, "_blank", "noopener,noreferrer");
        return;
      }
      const target = resultTarget(result, targetContext);
      const destination = target.path;
      if (!destination) {
        await openResult(result);
        return;
      }
      const keyword = query.trim().slice(0, HIGHLIGHT_MAX_LENGTH);
      const path =
        result.kind === "message" && keyword
          ? `${destination}&highlight=${encodeURIComponent(keyword)}`
          : destination;
      if (debounced.raw) {
        setStore(recordGlobalSearchQuery(tenantId, debounced.raw));
      }
      onClose();
      window.open(path, "_blank", "noopener,noreferrer");
    },
    [
      allowSecondaryTab,
      debounced.raw,
      onClose,
      openResult,
      query,
      setStore,
      targetContext,
      tenantId,
    ],
  );
  const activeRow = useActiveRow({
    layoutKey: effectiveLayoutKey,
    onClearScope: roomScope ? clearRoomScope : () => setTab("all"),
    onClose,
    onRemoveRecentQuery: forgetRecentQuery,
    openResult,
    openSecondaryResult,
    query,
    rows: effectiveRows,
    rowsKey: effectiveRowsKey,
    setTab,
    tab: activeTab,
  });
  useRecordRecentQuery({
    debouncedRaw: debounced.raw,
    hasResults: effectiveRows.length > 0 && !showingStart,
    pending,
    setStore,
    tenantId,
  });
  useVoiceSearchBridge({
    onClose,
    openResult,
    rows: effectiveRows,
    setQuery,
    setTab,
    targetContext,
  });
  const { hoverRow, onListLeave, onListScroll } = usePointerSteering(activeRow);

  function clearRoomScope() {
    setRoomScope(undefined);
    setTab("all");
    setKind("all");
    inputRef.current?.focus();
  }

  function forgetRecentQuery(text: string) {
    setStore(removeGlobalSearchQuery(tenantId, text));
    inputRef.current?.focus();
  }

  const scope = activeTab === "all" ? undefined : SCOPES[activeTab];
  // The chips report rows already loaded, so they wait for a search or a
  // scope that browses a list.
  const showKindFilter =
    !showingStart &&
    kindOptions.length > 2 &&
    (debouncedQuery !== "" || rows.length > 0);

  const selectedResult = effectiveRows[activeRow.activeIndex];
  const showSplitPeek = !showingStart;
  const peekPane = showSplitPeek ? (
    <Suspense fallback={<div className="global-search-peek" aria-hidden />}>
      <LazyGlobalSearchPeek
        onOpen={(result) => void openResult(result)}
        onOpenSecondary={
          allowSecondaryTab
            ? (result) => void openSecondaryResult(result)
            : undefined
        }
        query={debouncedQuery}
        result={selectedResult}
        targetContext={targetContext}
      />
    </Suspense>
  ) : undefined;

  return (
    <ModalDialog
      ariaLabel={t(m.dialogLabel)}
      className="global-search flex flex-col overflow-hidden"
      closeOnBackdrop
      onClose={onClose}
      size="md"
    >
      <GlobalSearchField
        activeIndex={activeRow.activeIndex}
        enterScope={enterScope}
        inputRef={inputRef}
        onClose={onClose}
        onInputKeyDown={activeRow.onInputKeyDown}
        onClearRoomScope={clearRoomScope}
        onQueryChange={(value) => {
          setQuery(value);
          activeRow.setHighlightShown(true);
        }}
        pending={pending}
        query={query}
        roomScope={roomScope}
        rowCount={effectiveRows.length}
        scope={scope}
        tab={activeTab}
      />
      {showKindFilter ? (
        <GlobalSearchKindFilter
          kind={activeKind}
          onSelect={(next) => {
            setKind(next);
            inputRef.current?.focus();
          }}
          options={kindOptions}
        />
      ) : null}
      <GlobalSearchResultList
        activeIndex={activeRow.activeIndex}
        debouncedQuery={debouncedQuery}
        debouncedRaw={debounced.raw}
        enterScope={enterScope}
        error={error}
        highlightShown={activeRow.highlightShown}
        hoverRow={hoverRow}
        indicatorRef={activeRow.indicatorRef}
        inputRef={inputRef}
        listRef={activeRow.listRef}
        onListLeave={onListLeave}
        onListScroll={onListScroll}
        onRemoveRecent={activeRow.removeRecentQuery}
        openResult={openResult}
        peek={peekPane}
        roomScoped={roomScope !== undefined}
        scope={scope}
        sections={effectiveSections}
        tab={activeTab}
        targetContext={targetContext}
      />
      <GlobalSearchFooter
        jumpHref={interfaceMode?.simple ? undefined : jumpPath(tenantId)}
        onOpenJumpPage={onClose}
        openError={openError}
        recentSelected={selectedResult?.kind === "query"}
        showSecondaryHint={allowSecondaryTab}
      />
    </ModalDialog>
  );
}

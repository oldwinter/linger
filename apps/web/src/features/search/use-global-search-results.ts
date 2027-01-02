import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router";

import { useAirgap } from "@/features/airgap/airgap-context";
import { useCoreModules } from "@/features/core-modules/core-modules-context";
import {
  canViewEnterpriseConsole,
  enterpriseQueryKeys,
  type EnterpriseStatusResponse,
} from "@/features/enterprise/enterprise-discovery";
import { archivedHelpersQueryOptions } from "@/features/helpers/helper-contract";
import { HELPER_PURPOSE_META } from "@/features/helpers/helper-purpose-badge";
import { resolveHelperProfile } from "@/features/helpers/profile";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import {
  teamHubIdentityQueryKey,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/room-queries";
import { buildReopenClosedSideChatCommand } from "@/features/rooms/archive-reopen-lingerx/reopen-closed-side-chat-action";
import {
  channelDisplayName,
  channelSearchAliases,
} from "@/features/rooms/side-chat/another-me-channels-lingerx/channel-registry";
import { useExperimentalFeaturesControl } from "@/features/labs/use-labs";
import { useOptionalOnboardingLx } from "@/features/onboarding-lx/bridge";
import { useInterfaceMode } from "../rooms/interface-mode/workspace-context";
import { useAgentComputerDirectory } from "@/features/rooms/use-agent-computer-directory";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubCurrentIdentity,
  TeamHubMemoryEntry,
} from "@/features/teamhub/teamhub-types";
import {
  actorDisplayName,
  agentDisplayDescription,
  agentDisplayName,
} from "@/features/teamhub/starter-agent-text";
import { useT } from "@/i18n/use-translation";

import {
  clearGlobalSearchQueries,
  readGlobalSearchStore,
  type GlobalSearchStore,
} from "./global-search-recent";
import { resultKindSections } from "./global-search-kind-filter";
import {
  BACKEND_PAGE_LIMIT,
  buildSearchCommands,
  buildSearchPlaces,
  isSearchPlaceVisibleInSimpleMode,
  buildStartViewQuickCommands,
  byName,
  GROUP_ORDER,
  matchRank,
  MIN_BACKEND_QUERY_LENGTH,
  SCOPE_ORDER,
  SCOPES,
  scopeText,
  type GlobalSearchTab,
  type GroupTab,
  type ResultGroup,
  type ResultSection,
  type SearchResult,
  type TargetContext,
} from "./global-search-model";
import { searchMessages as m } from "./global-search.messages";
import { useCommandPalettePins } from "./command-palette-lingerx/command-palette-pins-storage";
import { buildDerivedSettingsPlaces } from "./command-palette-lingerx/derived-settings-places";
import { buildPinnedResultSection } from "./command-palette-lingerx/pinned-section";
import {
  aliasesForItemId,
  meetsBackendQueryLength,
} from "./command-palette-lingerx/pinyin-matcher";
import { matchesSearchQuery, normalizeSearchQuery } from "./search-text";

const EMPTY_MEETINGS: readonly TeamHubMemoryEntry[] = [];

const GLOBAL_SEARCH_DEBOUNCE_MS = 180;
let globalSearchDebounceMsForTest: number | null = null;

export function setGlobalSearchDebounceMsForTest(ms: number | null): void {
  globalSearchDebounceMsForTest = ms;
}

if (import.meta.env.MODE === "test") {
  (globalThis as { [key: symbol]: Set<() => void> | undefined })[
    Symbol.for("linger.test.resetRegistry")
  ]?.add(() => {
    globalSearchDebounceMsForTest = null;
  });
}

/** The typed text, its debounced form, the type scope and Recent searches. */
export function useGlobalSearchState(initialQuery: string, tenantId: string) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(initialQuery);
  const [debounced, setDebounced] = useState({ normalized: "", raw: "" });
  const [tab, setTab] = useState<GlobalSearchTab>("all");
  const [store, setStore] = useState(() => readGlobalSearchStore(tenantId));

  useEffect(() => {
    queueMicrotask(() => inputRef.current?.focus());
  }, []);

  useEffect(() => {
    const delayMs =
      import.meta.env.MODE === "test" && globalSearchDebounceMsForTest !== null
        ? globalSearchDebounceMsForTest
        : GLOBAL_SEARCH_DEBOUNCE_MS;
    if (delayMs === 0) {
      setDebounced({
        normalized: normalizeSearchQuery(query),
        raw: query.trim(),
      });
      return;
    }
    const timer = window.setTimeout(
      () =>
        setDebounced({
          normalized: normalizeSearchQuery(query),
          raw: query.trim(),
        }),
      delayMs,
    );
    return () => window.clearTimeout(timer);
  }, [query]);

  function enterScope(next: GlobalSearchTab) {
    setTab(next);
    inputRef.current?.focus();
  }

  function runQuery(text: string) {
    setQuery(text);
    setTab("all");
    inputRef.current?.focus();
  }

  return {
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
  };
}

/** The cached Agent and Room lists plus the backend searches, grouped by type. */
export function useSearchGroups({
  client,
  debouncedQuery,
  roomId,
  tab,
  tenantId,
}: {
  client: TeamHubClient;
  debouncedQuery: string;
  /** A Room scope narrows Message search to that Room and hides every other type. */
  roomId?: string;
  tab: GlobalSearchTab;
  tenantId: string;
}) {
  const t = useT();
  const labs = useExperimentalFeaturesControl();
  const coreModules = useCoreModules();
  const airgap = useAirgap();
  const mode = useInterfaceMode();
  const onboarding = useOptionalOnboardingLx();
  const interfaceModeContext = useMemo(
    () =>
      mode
        ? {
            direct: mode.direct,
            hasCrewOrganizer: Boolean(mode.openCrewOrganizer),
            hasOnboarding: Boolean(onboarding),
            inChat: mode.inChat,
            preview: mode.preview,
            simple: mode.simple,
          }
        : undefined,
    [mode, onboarding],
  );
  const backendQuery = meetsBackendQueryLength(
    debouncedQuery,
    MIN_BACKEND_QUERY_LENGTH,
  )
    ? debouncedQuery
    : "";
  const browserOffline =
    typeof navigator !== "undefined" && navigator.onLine === false;
  const roomScoped = roomId !== undefined;
  const wantsMessages = roomScoped || tab === "all" || tab === "messages";
  const wantsDocs = !roomScoped && (tab === "all" || tab === "docs");

  const queryClient = useQueryClient();
  const location = useLocation();
  const accountId =
    queryClient.getQueryData<TeamHubCurrentIdentity>(teamHubIdentityQueryKey)
      ?.account?.id ?? "";
  const enterpriseStatus =
    queryClient.getQueryData<EnterpriseStatusResponse | null>(
      enterpriseQueryKeys.status(tenantId),
    );
  const showEnterprise = canViewEnterpriseConsole(enterpriseStatus);
  const agents = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const archivedAgents = useQuery({
    ...archivedHelpersQueryOptions(client, tenantId),
    enabled: typeof client.api?.GET === "function",
    retry: false,
  });
  const rooms = useQuery(tenantRoomsQueryOptions(client, tenantId));
  // Reuse meetings already in cache without opening a polling query from search.
  const cachedMeetings =
    queryClient.getQueryData<TeamHubMemoryEntry[]>([
      "teamhub",
      tenantId,
      "personal-memory",
      "meetings",
    ]) ?? EMPTY_MEETINGS;

  // Each search runs only where its group shows, and its signal cancels the
  // request once a newer query replaces it.
  const messageSearch = useQuery({
    enabled: backendQuery !== "" && wantsMessages && !browserOffline,
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/messages/search", {
          params: {
            path: { tenantId },
            query: {
              limit: BACKEND_PAGE_LIMIT,
              q: backendQuery,
              ...(roomId ? { room_id: roomId } : {}),
            },
          },
          signal,
        }),
      ),
    queryKey: [
      "teamhub",
      tenantId,
      "message-search",
      backendQuery,
      roomId ?? "",
    ],
  });
  const documentSearch = useQuery({
    enabled: backendQuery !== "" && wantsDocs && !browserOffline,
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/library/documents/search", {
          params: {
            query: {
              limit: BACKEND_PAGE_LIMIT,
              q: backendQuery,
              tenant_id: tenantId,
            },
          },
          signal,
        }),
      ),
    queryKey: ["teamhub", tenantId, "document-search", backendQuery],
  });

  const roomItems = useMemo(
    () => (Array.isArray(rooms.data?.items) ? rooms.data.items : []),
    [rooms.data?.items],
  );
  const archivedHelperPeerIds = useMemo(
    () =>
      new Set(
        roomItems.flatMap((room) =>
          room?.kind === "direct" &&
          room.direct_peer_archived &&
          room.direct_peer?.id
            ? [room.direct_peer.id]
            : [],
        ),
      ),
    [roomItems],
  );
  const archivedHelperRoomIds = useMemo(
    () =>
      new Set(
        roomItems.flatMap((room) =>
          room?.kind === "direct" && room.direct_peer_archived && room.id
            ? [room.id]
            : [],
        ),
      ),
    [roomItems],
  );
  const archivedDirectRoomPeerIds = useMemo(
    () =>
      new Set(
        roomItems.flatMap((room) =>
          room?.kind === "direct" &&
          room.archived_at &&
          !room.direct_peer_archived &&
          room.direct_peer?.id
            ? [room.direct_peer.id]
            : [],
        ),
      ),
    [roomItems],
  );
  const agentItems = useMemo(() => {
    const activeList = Array.isArray(agents.data?.items)
      ? agents.data.items
      : [];
    const archivedList = Array.isArray(archivedAgents.data?.items)
      ? archivedAgents.data.items
      : [];
    const seen = new Set<string>();
    const combined = [];
    for (const agent of activeList) {
      if (!agent?.actor?.id || seen.has(agent.actor.id)) continue;
      seen.add(agent.actor.id);
      combined.push(agent);
    }
    for (const agent of archivedList) {
      if (!agent?.actor?.id || seen.has(agent.actor.id)) continue;
      seen.add(agent.actor.id);
      combined.push(
        agent.status ? agent : { ...agent, status: "archived" as const },
      );
    }
    return combined;
  }, [agents.data?.items, archivedAgents.data?.items]);
  const { agentComputerByActorId } = useAgentComputerDirectory({
    agents: agentItems,
    client,
    enabled: agentItems.length > 0,
    tenantId,
  });
  const roomNames = useMemo(
    () =>
      new Map(
        roomItems
          .filter((room) => Boolean(room?.id))
          .map(
            (room) =>
              [
                room.id,
                room.kind === "direct"
                  ? room.direct_peer
                    ? actorDisplayName(room.direct_peer, t)
                    : agentDisplayName(room.name ?? "", t)
                  : room.channel
                    ? channelDisplayName(room.channel, t, room.name)
                    : (room.name ?? ""),
              ] as const,
          ),
      ),
    [roomItems, t],
  );
  const directRoomIdByPeer = useMemo(() => {
    const map = new Map<string, string>();
    for (const room of roomItems) {
      if (room?.kind === "direct" && room.direct_peer?.id && room.id) {
        map.set(room.direct_peer.id, room.id);
      }
    }
    for (const agent of agentItems) {
      if (
        agent?.actor?.id &&
        agent.direct_room_id &&
        !map.has(agent.actor.id)
      ) {
        map.set(agent.actor.id, agent.direct_room_id);
      }
    }
    return map;
  }, [agentItems, roomItems]);
  const targetContext = useMemo<TargetContext>(
    () => ({
      agentComputerByActorId,
      archivedDirectRoomPeerIds,
      archivedHelperPeerIds,
      archivedHelperRoomIds,
      directRoomIdByPeer,
      roomNames,
      tenantId,
    }),
    [
      agentComputerByActorId,
      archivedDirectRoomPeerIds,
      archivedHelperPeerIds,
      archivedHelperRoomIds,
      directRoomIdByPeer,
      roomNames,
      tenantId,
    ],
  );

  const groups = useMemo<ResultGroup[]>(() => {
    // An empty field inside the Members or Rooms scope browses the whole list.
    const matches = (values: ReadonlyArray<string | null | undefined>) =>
      debouncedQuery === "" || matchesSearchQuery(debouncedQuery, values);
    // Members lists Agents: name matches first, then matches on handle or
    // description, each group by name. An Agent's row opens the conversation
    // with it, so Direct Rooms are not listed twice.
    const people = [
      ...agentItems
        .filter((agent) => {
          if (!agent?.actor?.id) return false;
          const profile = resolveHelperProfile({ agent });
          const helperArchived =
            profile.archived || archivedHelperPeerIds.has(agent.actor.id);
          const directRoomArchived =
            !helperArchived && archivedDirectRoomPeerIds.has(agent.actor.id);
          return matches([
            agent.actor.display_name,
            agent.actor.handle,
            agent.description,
            actorDisplayName(agent.actor, t),
            agentDisplayDescription(agent, t),
            profile.purpose
              ? t(HELPER_PURPOSE_META[profile.purpose].label)
              : "",
            profile.expectation,
            helperArchived || directRoomArchived ? t(helperUiMsg.archived) : "",
            helperArchived ? t(helperUiMsg.archivedReadOnlyBadge) : "",
          ]);
        })
        .map((agent) => {
          const displayName = actorDisplayName(agent.actor, t);
          const helperArchived =
            resolveHelperProfile({ agent }).archived ||
            archivedHelperPeerIds.has(agent.actor.id);
          return {
            helperArchived,
            name: displayName,
            rank: Math.min(
              matchRank(debouncedQuery, agent.actor.display_name ?? ""),
              matchRank(debouncedQuery, displayName),
            ),
            result: {
              agent,
              id: agent.actor.id,
              kind: "agent" as const,
            },
          };
        }),
    ]
      .sort(
        (left, right) =>
          left.rank - right.rank ||
          Number(left.helperArchived) - Number(right.helperArchived) ||
          left.name.localeCompare(right.name),
      )
      .map((entry) => entry.result);
    const roomHits = roomItems
      .filter(
        (room) =>
          Boolean(room?.id) &&
          // Direct Rooms are reached through their Agent's Members row.
          room.kind !== "direct" &&
          // A thread is reachable only through its parent Room and root Message.
          (room.kind !== "thread" ||
            (room.parent_room_id !== undefined &&
              room.root_message_id !== undefined)) &&
          matches([
            room.name,
            room.description,
            ...(room.channel ? channelSearchAliases(room.channel, t) : []),
          ]),
      )
      .sort(byName((room) => room.name ?? ""))
      .map((room): SearchResult => ({ id: room.id, kind: "room", room }));
    const documentItems = Array.isArray(documentSearch.data?.items)
      ? documentSearch.data.items
      : [];
    const documents = documentItems
      .filter((document) => Boolean(document?.id))
      .map(
        (document): SearchResult => ({
          document,
          id: document.id,
          kind: "document",
        }),
      );
    const messageItems = Array.isArray(messageSearch.data?.items)
      ? messageSearch.data.items
      : [];
    const messages = messageItems
      .filter((hit) => Boolean(hit?.message?.id))
      .map(
        (hit): SearchResult => ({ hit, id: hit.message.id, kind: "message" }),
      );
    const rawCommands = [
      ...buildSearchCommands(tenantId, t, {
        airgapAvailable: airgap.available,
        airgapEnabled: airgap.enabled,
        interfaceMode: interfaceModeContext,
      }),
      buildReopenClosedSideChatCommand({
        accountId,
        currentPathname: location.pathname,
        currentSearch: location.search,
        roomId,
        t,
        tenantId,
      }),
    ];
    const existingCommandPaths = new Set(
      rawCommands.flatMap((command) => (command.path ? [command.path] : [])),
    );
    const basePlaces = buildSearchPlaces(tenantId, cachedMeetings, t);
    // In Everyday Mode, let derived settings places supply the canonical
    // Everyday titles (Voice & Speech, Phone & Channels, Privacy & Storage,
    // About & Updates) without duplicating static Engineering entries.
    const everydayDerivedOverrideIds = new Set([
      "voice",
      "channels",
      "system",
      "about",
    ]);
    const visibleBasePlaces = mode?.simple
      ? basePlaces.filter(
          (place) =>
            isSearchPlaceVisibleInSimpleMode(place.id) &&
            !everydayDerivedOverrideIds.has(place.id),
        )
      : basePlaces;
    const derivedSettingsPlaces = buildDerivedSettingsPlaces({
      existingCommandPaths,
      existingPlaces: mode?.simple ? visibleBasePlaces : basePlaces,
      isCoreModuleEnabled: coreModules.isEnabled,
      isJumpPlaceVisible: (placeId) =>
        labs.isJumpPlaceVisible(placeId) &&
        coreModules.isJumpPlaceVisible(placeId),
      isSimpleMode: Boolean(mode?.simple),
      showEnterprise,
      t,
      tenantId,
    });
    const placeEntries = [...visibleBasePlaces, ...derivedSettingsPlaces]
      .filter(
        (place) =>
          labs.isJumpPlaceVisible(place.id) &&
          coreModules.isJumpPlaceVisible(place.id) &&
          matches([
            place.title,
            place.detail,
            ...(place.keywords ?? []),
            ...aliasesForItemId(place.id),
          ]),
      )
      .map((place, index) => ({
        index,
        rank:
          matchRank(debouncedQuery, place.title) === 0 ||
          (debouncedQuery !== "" &&
            matchesSearchQuery(debouncedQuery, [place.title]))
            ? 0
            : 1,
        result: {
          id: `place:${place.id}`,
          kind: "place" as const,
          place,
        },
      }));
    const commandOffset = placeEntries.length;
    const commandEntries = rawCommands
      .filter(
        (command) =>
          coreModules.isSearchCommandVisible(command.id) &&
          (!command.experimentalFeatureId ||
            labs.isEffectiveEnabled(command.experimentalFeatureId)) &&
          matches([
            command.title,
            command.detail,
            ...(command.keywords ?? []),
            ...aliasesForItemId(command.id),
          ]),
      )
      .map((command, index) => ({
        index: commandOffset + index,
        rank:
          matchRank(debouncedQuery, command.title) === 0 ||
          (debouncedQuery !== "" &&
            matchesSearchQuery(debouncedQuery, [command.title]))
            ? 0
            : 1,
        result: {
          command,
          id: `command:${command.id}`,
          kind: "command" as const,
        },
      }));
    const places: SearchResult[] = [...placeEntries, ...commandEntries]
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .map((entry) => entry.result);
    const byTab: Record<GroupTab, ResultGroup> = {
      docs: {
        hasMore: documentSearch.data?.page?.has_more === true,
        items: documents,
        tab: "docs",
      },
      messages: {
        hasMore: messageSearch.data?.page?.has_more === true,
        items: messages,
        tab: "messages",
      },
      people: { hasMore: false, items: people, tab: "people" },
      places: { hasMore: false, items: places, tab: "places" },
      rooms: { hasMore: false, items: roomHits, tab: "rooms" },
    };
    return GROUP_ORDER.map((groupTab) => byTab[groupTab]);
  }, [
    accountId,
    agentItems,
    airgap.available,
    airgap.enabled,
    archivedDirectRoomPeerIds,
    archivedHelperPeerIds,
    cachedMeetings,
    coreModules,
    debouncedQuery,
    documentSearch.data,
    interfaceModeContext,
    labs,
    location.pathname,
    location.search,
    messageSearch.data,
    mode?.simple,
    roomId,
    roomItems,
    showEnterprise,
    t,
    tenantId,
  ]);

  const messagesLoading =
    backendQuery !== "" && messageSearch.isPending && messageSearch.isFetching;
  const docsLoading =
    backendQuery !== "" &&
    documentSearch.isPending &&
    documentSearch.isFetching;
  const pending =
    (wantsMessages && messagesLoading) || (wantsDocs && docsLoading);
  const error =
    (wantsMessages ? messageSearch.error : null) ??
    (wantsDocs ? documentSearch.error : null);

  return {
    directRoomIdByPeer,
    docsLoading,
    error,
    groups,
    messagesLoading,
    pending,
    targetContext,
  };
}

/** The sections drawn for the current scope and kind, and the flat row order
 * keys walk. */
export function useResultSections({
  debouncedQuery,
  docsLoading,
  groups,
  kind,
  messagesLoading,
  roomScoped = false,
  setStore,
  store,
  tab,
  tenantId,
}: {
  debouncedQuery: string;
  docsLoading: boolean;
  groups: ResultGroup[];
  kind: GlobalSearchTab;
  messagesLoading: boolean;
  roomScoped?: boolean;
  setStore: Dispatch<SetStateAction<GlobalSearchStore>>;
  store: GlobalSearchStore;
  tab: GlobalSearchTab;
  tenantId: string;
}) {
  const t = useT();
  const coreModules = useCoreModules();
  const labs = useExperimentalFeaturesControl();
  const mode = useInterfaceMode();
  const onboarding = useOptionalOnboardingLx();
  const pinnedIds = useCommandPalettePins(tenantId);
  const interfaceModeContext = useMemo(
    () =>
      mode
        ? {
            direct: mode.direct,
            hasCrewOrganizer: Boolean(mode.openCrewOrganizer),
            hasOnboarding: Boolean(onboarding),
            inChat: mode.inChat,
            preview: mode.preview,
            simple: mode.simple,
          }
        : undefined,
    [mode, onboarding],
  );
  const showingStart = debouncedQuery === "" && tab === "all";
  const sections = useMemo<ResultSection[]>(() => {
    if (showingStart) {
      const startSections: ResultSection[] = [];
      if (!roomScoped) {
        const { actions, navigation } = buildStartViewQuickCommands(
          tenantId,
          t,
          { interfaceMode: interfaceModeContext },
        );
        const visibleNavigation = navigation.filter(
          (command) =>
            (!interfaceModeContext?.simple ||
              isSearchPlaceVisibleInSimpleMode(command.id)) &&
            labs.isJumpPlaceVisible(command.id) &&
            coreModules.isSearchCommandVisible(command.id) &&
            (!command.experimentalFeatureId ||
              labs.isEffectiveEnabled(command.experimentalFeatureId)),
        );
        const visibleActions = actions.filter(
          (command) =>
            labs.isJumpPlaceVisible(command.id) &&
            coreModules.isSearchCommandVisible(command.id) &&
            (!command.experimentalFeatureId ||
              labs.isEffectiveEnabled(command.experimentalFeatureId)),
        );
        const pinnedSection = buildPinnedResultSection({
          pinnedIds,
          t,
          visiblePlacesGroupItems:
            groups.find((group) => group.tab === "places")?.items ?? [],
          visibleStartActions: visibleActions,
          visibleStartNavigation: visibleNavigation,
        });
        if (pinnedSection) {
          startSections.push(pinnedSection);
        }
        if (visibleActions.length > 0) {
          startSections.push({
            items: visibleActions.map(
              (command): SearchResult => ({
                command,
                id: `start-action:${command.id}`,
                kind: "command",
                startView: true,
              }),
            ),
            key: "quick-actions",
            label: t(m.quickActions),
            layout: "rows",
          });
        }
        startSections.push({
          items: SCOPE_ORDER.map(
            (groupTab): SearchResult => ({
              id: `scope:${groupTab}`,
              kind: "scope",
              tab: groupTab,
            }),
          ),
          key: "search-in",
          label: t(m.searchIn),
          layout: "scopes",
        });
        if (store.queries.length > 0) {
          startSections.push({
            action: {
              ariaLabel: t(m.clearRecent),
              label: t(m.clear),
              onSelect: () => setStore(clearGlobalSearchQueries(tenantId)),
            },
            items: store.queries.map(
              (text): SearchResult => ({
                id: `query:${text}`,
                kind: "query",
                text,
              }),
            ),
            key: "recent-searches",
            label: t(m.recent),
            layout: "rows",
          });
        }
        if (visibleNavigation.length > 0) {
          startSections.push({
            items: visibleNavigation.map(
              (command): SearchResult => ({
                command,
                id: `start-nav:${command.id}`,
                kind: "command",
                startView: true,
              }),
            ),
            key: "quick-navigation",
            label: t(m.quickNavigation),
            layout: "chips",
          });
        }
        return startSections;
      }
      if (store.queries.length > 0) {
        startSections.push({
          action: {
            ariaLabel: t(m.clearRecent),
            label: t(m.clear),
            onSelect: () => setStore(clearGlobalSearchQueries(tenantId)),
          },
          items: store.queries.map(
            (text): SearchResult => ({
              id: `query:${text}`,
              kind: "query",
              text,
            }),
          ),
          key: "recent-searches",
          label: t(m.recent),
          layout: "rows",
        });
      }
      startSections.push({
        items: SCOPE_ORDER.map(
          (groupTab): SearchResult => ({
            id: `scope:${groupTab}`,
            kind: "scope",
            tab: groupTab,
          }),
        ),
        key: "search-in",
        label: t(m.searchIn),
        layout: "scopes",
      });
      return startSections;
    }
    return resultKindSections({
      docsLoading,
      groups,
      kind,
      messagesLoading,
      tab,
    }).map((section) => ({
      ...section,
      label: scopeText(SCOPES[section.key as GroupTab].label, t),
    }));
  }, [
    coreModules,
    docsLoading,
    groups,
    interfaceModeContext,
    kind,
    labs,
    messagesLoading,
    pinnedIds,
    roomScoped,
    setStore,
    showingStart,
    store,
    t,
    tab,
    tenantId,
  ]);
  const rows = useMemo(
    () => sections.flatMap((section) => section.items),
    [sections],
  );
  const rowsKey = rows.map((row) => row.id).join("\u0000");
  // Sections settling (a skeleton giving way or an empty group dropping out)
  // move rows without changing their ids, so the tile also follows this.
  const layoutKey = sections
    .map((section) => `${section.key}:${section.loading ? 1 : 0}`)
    .join("\u0000");

  return { layoutKey, rows, rowsKey, sections, showingStart };
}

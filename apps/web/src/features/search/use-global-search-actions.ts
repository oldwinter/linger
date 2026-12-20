import { useQueryClient } from "@tanstack/react-query";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { createPath, useLocation, useNavigate } from "react-router";

import { helperUiMsg } from "@/features/helpers/ui.messages";
import { useOptionalOnboardingLx } from "@/features/onboarding-lx/bridge";
import { useInterfaceMode } from "../rooms/interface-mode/workspace-context";
import { registerVoiceSearch } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { tenantRoomsQueryKey } from "@/features/rooms/room-queries";
import { OPEN_ACTION_CENTER_EVENT } from "@/features/rooms/action-center/action-center-events";
import { roomChatPath } from "@/features/rooms/room-routes";
import { createSourceJumpState } from "@/features/rooms/source-jump";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";

import {
  HIGHLIGHT_MAX_LENGTH,
  QUERY_RECORD_DELAY_MS,
  resultTarget,
  voiceResultName,
  type GlobalSearchTab,
  type SearchResult,
  type TargetContext,
} from "./global-search-model";
import { searchMessages as m } from "./global-search.messages";
import {
  recordGlobalSearchQuery,
  type GlobalSearchStore,
  type SearchTarget,
} from "./global-search-recent";

type SetStore = Dispatch<SetStateAction<GlobalSearchStore>>;

/** Opens a row: reruns a recent query, enters a scope, or navigates to a hit. */
export function useOpenResult({
  client,
  debouncedRaw,
  directRoomIdByPeer,
  enterScope,
  onClose,
  query,
  runQuery,
  setStore,
  targetContext,
  tenantId,
}: {
  client: TeamHubClient;
  debouncedRaw: string;
  directRoomIdByPeer: Map<string, string>;
  enterScope: (next: GlobalSearchTab) => void;
  onClose: () => void;
  query: string;
  runQuery: (text: string) => void;
  setStore: SetStore;
  targetContext: TargetContext;
  tenantId: string;
}) {
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const t = useT();
  const mode = useInterfaceMode();
  const onboarding = useOptionalOnboardingLx();
  const [openError, setOpenError] = useState<string | null>(null);
  const openingRef = useRef(false);

  /**
   * Where an Agent's row leads: the Direct Room with that Agent, created on
   * first open when it does not exist yet.
   */
  async function conversationPath(target: SearchTarget) {
    if (target.kind !== "agent") return target.path;
    const known = directRoomIdByPeer.get(target.id);
    if (known) return roomChatPath(tenantId, known);
    if (target.path) return target.path;
    if (target.helperArchived) {
      throw new Error(t(helperUiMsg.archivedCannotDispatch));
    }
    const { id: roomId } = await teamHubData(
      client.api.POST("/v0/tenants/{tenantId}/direct-rooms", {
        params: { path: { tenantId } },
        body: { peer_actor_id: target.id },
      }),
    );
    await queryClient.invalidateQueries({
      queryKey: tenantRoomsQueryKey(tenantId),
    });
    return roomChatPath(tenantId, roomId);
  }

  async function openResult(result: SearchResult) {
    if (result.kind === "query") {
      runQuery(result.text);
      return;
    }
    if (result.kind === "scope") {
      enterScope(result.tab);
      return;
    }
    if (result.kind === "command") {
      if (result.command.action === "cycle-theme") {
        window.dispatchEvent(new CustomEvent("linger:cycle-theme"));
        onClose();
        return;
      }
      if (result.command.action === "interface-mode-expert") {
        onClose();
        mode?.choose("expert");
        return;
      }
      if (result.command.action === "interface-mode-simple") {
        onClose();
        mode?.choose("simple");
        return;
      }
      if (result.command.action === "interface-mode-preview") {
        onClose();
        mode?.explore();
        return;
      }
      if (result.command.action === "organize-crew") {
        onClose();
        mode?.openCrewOrganizer?.({ entry: "manual" });
        return;
      }
      if (result.command.action === "pair-phone") {
        onClose();
        onboarding?.openPhonePairing();
        return;
      }
      if (result.command.action === "open-guide") {
        onClose();
        onboarding?.openGuide({ mode: "revisit" });
        return;
      }
      if (result.command.action === "room-tool-routines") {
        onClose();
        mode?.setRequest({ tool: "routines" });
        return;
      }
      if (result.command.action === "room-tool-agent-tasks") {
        onClose();
        mode?.setRequest({ tool: "agentTasks" });
        return;
      }
      if (result.command.action === "room-tool-terminals") {
        onClose();
        mode?.setRequest({ tool: "terminals" });
        return;
      }
      if (result.command.action === "room-tool-collaboration") {
        onClose();
        mode?.setRequest({ tool: "collaboration" });
        return;
      }
      if (result.command.action === "new-helper") {
        onClose();
        window.dispatchEvent(new CustomEvent("linger:new-helper"));
        return;
      }
      if (result.command.action === "new-room") {
        onClose();
        window.dispatchEvent(new CustomEvent("linger:new-room"));
        return;
      }
      if (result.command.action === "open-action-center") {
        onClose();
        window.dispatchEvent(new CustomEvent(OPEN_ACTION_CENTER_EVENT));
        return;
      }
      if (result.command.action === "toggle-sidebar") {
        onClose();
        window.dispatchEvent(new CustomEvent("linger:toggle-sidebar"));
        return;
      }
      if (result.command.action === "world-radio-roam") {
        onClose();
        window.dispatchEvent(new CustomEvent("linger:world-radio-roam"));
        return;
      }
      if (result.command.action === "world-radio-toggle") {
        onClose();
        window.dispatchEvent(new CustomEvent("linger:world-radio-toggle"));
        return;
      }
      if (result.command.action === "toggle-airgap") {
        onClose();
        window.dispatchEvent(new CustomEvent("linger:toggle-airgap"));
        return;
      }
      if (result.command.path) {
        onClose();
        void navigate(result.command.path);
        return;
      }
    }
    if (openingRef.current) return;
    openingRef.current = true;
    setOpenError(null);
    try {
      const target = resultTarget(result, targetContext);
      const destination = await conversationPath(target);
      if (!destination) {
        setOpenError(t(m.openFailed));
        return;
      }
      const keyword = query.trim().slice(0, HIGHLIGHT_MAX_LENGTH);
      // Both Room and Thread message hits carry the keyword so the timeline can highlight it.
      const path =
        result.kind === "message" && keyword
          ? `${destination}&highlight=${encodeURIComponent(keyword)}`
          : destination;
      if (debouncedRaw)
        setStore(recordGlobalSearchQuery(tenantId, debouncedRaw));
      onClose();
      if (result.kind === "message") {
        void navigate(path, {
          replace: createPath(location) === path,
          state: createSourceJumpState(),
        });
      } else {
        void navigate(path);
      }
    } catch (cause) {
      setOpenError(
        cause instanceof Error && cause.message
          ? cause.message
          : t(m.openFailedUnknown),
      );
    } finally {
      openingRef.current = false;
    }
  }

  return { openError, openResult };
}

/**
 * A query that stayed on screen with results counts as a search the person
 * ran; intermediate keystrokes fall out before the delay elapses.
 */
export function useRecordRecentQuery({
  debouncedRaw,
  hasResults,
  pending,
  setStore,
  tenantId,
}: {
  debouncedRaw: string;
  hasResults: boolean;
  pending: boolean;
  setStore: SetStore;
  tenantId: string;
}) {
  useEffect(() => {
    if (!debouncedRaw || pending || !hasResults) return;
    const timer = window.setTimeout(
      () => setStore(recordGlobalSearchQuery(tenantId, debouncedRaw)),
      QUERY_RECORD_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [debouncedRaw, hasResults, pending, setStore, tenantId]);
}

/** Live voice reads the visible results and opens them like a click. */
export function useVoiceSearchBridge({
  onClose,
  openResult,
  rows,
  setQuery,
  setTab,
  targetContext,
}: {
  onClose: () => void;
  openResult: (result: SearchResult) => Promise<void>;
  rows: SearchResult[];
  setQuery: Dispatch<SetStateAction<string>>;
  setTab: Dispatch<SetStateAction<GlobalSearchTab>>;
  targetContext: TargetContext;
}) {
  const voiceRef = useRef({ openResult, rows, targetContext });
  useLayoutEffect(() => {
    voiceRef.current = { openResult, rows, targetContext };
  });
  useEffect(
    () =>
      registerVoiceSearch({
        close: onClose,
        open: async (id) => {
          const row = voiceRef.current.rows.find((item) => item.id === id);
          if (row) await voiceRef.current.openResult(row);
        },
        results: () =>
          voiceRef.current.rows.flatMap((row) =>
            row.kind === "query" ||
            row.kind === "scope" ||
            (row.kind === "command" && row.startView)
              ? []
              : [
                  {
                    id: row.id,
                    name: voiceResultName(
                      resultTarget(row, voiceRef.current.targetContext),
                    ),
                  },
                ],
          ),
        search: (text) => {
          setTab("all");
          setQuery(text);
        },
      }),
    [onClose, setQuery, setTab],
  );
}

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  activeDay,
  completedOperations,
  localDay,
  modeKey,
  readDiscovery,
  recommendation,
  silence,
  type AdvancedTool,
  type Discovery,
  type InterfaceMode,
  type RoomTool,
} from "./discovery";

export function useInterfacePreferences(account: string) {
  const [accept] = useState(completedOperations);
  const [state, setState] = useState<Discovery>(() => readDiscovery(account));
  const [preview, setPreview] = useState(false);
  const [invitation, setInvitation] = useState<AdvancedTool>();
  const [request, setRequest] = useState<{ tool: RoomTool }>();

  useEffect(() => {
    // Freeze the migration result before another visit changes the evidence.
    try {
      localStorage.setItem(modeKey(account), JSON.stringify(state));
    } catch {
      // Private sessions can still switch without losing their draft.
    }
  }, [account, state]);

  useEffect(() => {
    function activity() {
      if (document.visibilityState === "hidden") return;
      const day = localDay();
      setState((current) => activeDay(current, day));
    }
    function sync(event: StorageEvent) {
      if (event.key !== modeKey(account) || !event.newValue) return;
      const next = readDiscovery(account);
      setState(next);
      if (next.quiet) {
        setInvitation(undefined);
        setPreview(false);
      }
    }
    window.addEventListener("storage", sync);
    window.addEventListener("pointerdown", activity, true);
    window.addEventListener("keydown", activity, true);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener("pointerdown", activity, true);
      window.removeEventListener("keydown", activity, true);
    };
  }, [account]);

  const completed = useCallback(
    (tool: AdvancedTool, operation: string) => {
      if (!accept(operation)) return;
      const day = localDay();
      setState((current) => activeDay(current, day, tool));
    },
    [accept],
  );
  const invite = useCallback(() => {
    const reason = recommendation(state);
    if (!reason) return;
    setState(silence("simple"));
    setInvitation(reason);
  }, [state]);
  const choose = useCallback((mode: InterfaceMode) => {
    setInvitation(undefined);
    setPreview(false);
    setRequest(undefined);
    setState(silence(mode));
  }, []);
  const returnToChat = useCallback(() => {
    setPreview(false);
    setRequest(undefined);
  }, []);
  const explore = useCallback((tool?: AdvancedTool) => {
    setInvitation(undefined);
    setPreview(true);
    setRequest({ tool: tool ?? "routines" });
  }, []);
  const markExplored = useCallback(() => {
    setState((current) =>
      current.explored ? current : { ...current, explored: true },
    );
  }, []);

  return useMemo(
    () => ({
      simple: state.mode === "simple" && !preview,
      preview,
      choose,
      explore,
      completed,
      invite,
      invitation,
      reason: recommendation(state),
      showExplore:
        state.mode === "simple" &&
        state.days.length >= 5 &&
        !state.explored &&
        !preview,
      markExplored,
      request,
      setRequest,
      returnToChat,
    }),
    [
      state,
      preview,
      choose,
      explore,
      completed,
      invite,
      invitation,
      markExplored,
      request,
      returnToChat,
    ],
  );
}

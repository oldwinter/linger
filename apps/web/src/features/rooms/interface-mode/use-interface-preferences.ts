import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { desktopOnboardingLx } from "@/app/desktop-shell";
import {
  activeDay,
  completedOperations,
  hasStoredInterfaceMode,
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

import {
  useReplyRhythmPreference,
  type ReplyRhythm,
} from "./rhythm-preference";

export type { ReplyRhythm };

export function useInterfacePreferences(account: string) {
  const desktopApi = desktopOnboardingLx();
  const { replyRhythm, setReplyRhythm } = useReplyRhythmPreference(account);
  const [accept] = useState(completedOperations);
  const [hasLocalOriginMode] = useState(() => hasStoredInterfaceMode(account));
  const [desktopHydrated, setDesktopHydrated] = useState(
    () => !desktopApi || hasLocalOriginMode,
  );
  const userChoseRef = useRef(false);
  const [state, setState] = useState<Discovery>(() => readDiscovery(account));
  const [preview, setPreview] = useState(false);
  const [invitation, setInvitation] = useState<AdvancedTool>();
  const [request, setRequest] = useState<{ tool: RoomTool }>();

  useEffect(() => {
    if (!desktopApi) return;
    let active = true;
    void desktopApi
      .getState()
      .then((desktopState) => {
        if (!active) return;
        const persisted = desktopState?.interfaceMode;
        if (
          !hasLocalOriginMode &&
          !userChoseRef.current &&
          (persisted === "simple" || persisted === "expert")
        ) {
          setState(silence(persisted));
        } else if (
          hasLocalOriginMode &&
          !userChoseRef.current &&
          !persisted &&
          typeof desktopApi.updateState === "function"
        ) {
          const initialMode = readDiscovery(account).mode;
          void desktopApi
            .updateState({ interfaceMode: initialMode })
            .catch(() => undefined);
        }
        setDesktopHydrated(true);
      })
      .catch(() => {
        if (active) setDesktopHydrated(true);
      });
    return () => {
      active = false;
    };
  }, [account, desktopApi, hasLocalOriginMode]);

  useEffect(() => {
    if (!desktopHydrated) return;
    // Freeze the migration result before another visit changes the evidence.
    try {
      localStorage.setItem(modeKey(account), JSON.stringify(state));
    } catch {
      // Private sessions can still switch without losing their draft.
    }
  }, [account, desktopHydrated, state]);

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
  const choose = useCallback(
    (mode: InterfaceMode) => {
      userChoseRef.current = true;
      setDesktopHydrated(true);
      setInvitation(undefined);
      setPreview(false);
      setRequest(undefined);
      setState(silence(mode));
      if (typeof desktopApi?.updateState === "function") {
        void desktopApi
          .updateState({ interfaceMode: mode })
          .catch(() => undefined);
      }
    },
    [desktopApi],
  );
  const returnToChat = useCallback(() => {
    setPreview(false);
    setRequest(undefined);
  }, []);
  const explore = useCallback((tool?: AdvancedTool) => {
    setInvitation(undefined);
    setPreview(true);
    if (
      tool &&
      (typeof window === "undefined" ||
        window.innerWidth === 0 ||
        window.innerWidth > 1120)
    ) {
      setRequest({ tool });
    } else {
      setRequest(undefined);
    }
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
      replyRhythm,
      setReplyRhythm,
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
      replyRhythm,
      setReplyRhythm,
    ],
  );
}

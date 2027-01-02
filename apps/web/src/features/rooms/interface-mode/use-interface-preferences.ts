import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { desktopOnboardingLx, invokeBridge } from "@/app/desktop-shell";
import {
  hasStoredInterfaceMode,
  modeKey,
  readDiscovery,
  silence,
  type AdvancedTool,
  type Discovery,
  type InterfaceMode,
  type RoomTool,
} from "./discovery";
import { resolveInterfaceLayoutPolicy } from "./layout-policy";
import {
  useReplyRhythmPreference,
  type ReplyRhythm,
} from "./rhythm-preference";

export type { ReplyRhythm };

export function useInterfacePreferences(account: string) {
  const desktopApi = desktopOnboardingLx();
  const { replyRhythm, setReplyRhythm } = useReplyRhythmPreference(account);
  const [hasLocalOriginMode] = useState(() => hasStoredInterfaceMode(account));
  const [desktopHydrated, setDesktopHydrated] = useState(
    () => !desktopApi || hasLocalOriginMode,
  );
  const userChoseRef = useRef(false);
  const [state, setState] = useState<Discovery>(() => readDiscovery(account));
  const [request, setRequest] = useState<{ tool: RoomTool }>();

  useEffect(() => {
    if (!desktopApi) return;
    let active = true;
    void invokeBridge(() => desktopApi.getState())
      .then((desktopState) => {
        if (!active) return;
        const persisted =
          desktopState && typeof desktopState === "object"
            ? desktopState.interfaceMode
            : undefined;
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
          void invokeBridge(() =>
            desktopApi.updateState({ interfaceMode: initialMode }),
          ).catch(() => undefined);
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
    try {
      localStorage.setItem(modeKey(account), JSON.stringify(state));
    } catch {
      // Private sessions can still switch without losing their draft.
    }
  }, [account, desktopHydrated, state]);

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key !== modeKey(account) || !event.newValue) return;
      setState(readDiscovery(account));
    }
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("storage", sync);
    };
  }, [account]);

  const completed = useCallback((_tool: AdvancedTool, _operation: string) => {
    // Legacy promotion-gate telemetry removed; both modes are peer workspaces.
  }, []);

  const invite = useCallback(() => {
    // Legacy promotion-gate invitation removed.
  }, []);

  const choose = useCallback(
    (mode: InterfaceMode) => {
      userChoseRef.current = true;
      setDesktopHydrated(true);
      setRequest(undefined);
      setState(silence(mode));
      if (typeof desktopApi?.updateState === "function") {
        void invokeBridge(() =>
          desktopApi.updateState({ interfaceMode: mode }),
        ).catch(() => undefined);
      }
    },
    [desktopApi],
  );

  const returnToChat = useCallback(() => {
    setRequest(undefined);
  }, []);

  const explore = useCallback(
    (tool?: AdvancedTool) => {
      choose("expert");
      if (
        tool &&
        (typeof window === "undefined" ||
          window.innerWidth === 0 ||
          window.innerWidth > 1120)
      ) {
        setRequest({ tool });
      }
    },
    [choose],
  );

  const markExplored = useCallback(() => {
    // No-op: promotion gate removed.
  }, []);

  const layoutPolicy = useMemo(
    () => resolveInterfaceLayoutPolicy(state.mode),
    [state.mode],
  );

  return useMemo(
    () => ({
      simple: state.mode === "simple",
      preview: false,
      layoutPolicy,
      choose,
      explore,
      completed,
      invite,
      invitation: undefined as AdvancedTool | undefined,
      reason: undefined as AdvancedTool | undefined,
      showExplore: false,
      markExplored,
      request,
      setRequest,
      returnToChat,
      replyRhythm,
      setReplyRhythm,
    }),
    [
      state.mode,
      layoutPolicy,
      choose,
      explore,
      completed,
      invite,
      markExplored,
      request,
      returnToChat,
      replyRhythm,
      setReplyRhythm,
    ],
  );
}

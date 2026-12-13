import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { registerAirgapCloudBlockedCard } from "@/features/rooms/runtime-status/airgap-blocked-slot";

import {
  defaultEnforcement,
  type AirgapEnforcementSnapshot,
  type AirgapEnforcementStatus,
  type AirgapRuntimeState,
  type AirgapSyncHandlers,
} from "./airgap-types";

export type {
  AirgapEnforcementSnapshot,
  AirgapEnforcementStatus,
  AirgapRuntimeState,
  AirgapSyncHandlers,
};

const LazyAirgapSync = lazy(() => import("./airgap-sync"));
const LazyAirgapCloudBlockedCard = lazy(
  () => import("./airgap-cloud-blocked-card"),
);
registerAirgapCloudBlockedCard(LazyAirgapCloudBlockedCard);

const NOOP_ASYNC = async () => {};

const DEFAULT_AIRGAP_CONTEXT: AirgapRuntimeState = {
  available: false,
  enabled: false,
  busy: false,
  orgPolicyLocked: false,
  blockedCount: 0,
  enforcement: defaultEnforcement(false),
  hasUnreachableProcess: false,
  setEnabled: NOOP_ASYNC,
  toggle: NOOP_ASYNC,
  refresh: NOOP_ASYNC,
};

const AirgapContext = createContext<AirgapRuntimeState>(DEFAULT_AIRGAP_CONTEXT);

export function AirgapProvider({
  children,
  initialState,
}: {
  readonly children: ReactNode;
  /** Optional override for isolated tests and visual stories. */
  readonly initialState?: Partial<AirgapRuntimeState>;
}) {
  const [syncState, setSyncState] = useState<AirgapSyncHandlers>(() => ({
    available: initialState?.available ?? false,
    enabled: initialState?.enabled ?? false,
    busy: initialState?.busy ?? false,
    orgPolicyLocked: initialState?.orgPolicyLocked ?? false,
    updatedAt: initialState?.updatedAt,
    source: initialState?.source,
    blockedCount: initialState?.blockedCount ?? 0,
    enforcement:
      initialState?.enforcement ??
      defaultEnforcement(initialState?.enabled ?? false),
    setEnabled: initialState?.setEnabled ?? NOOP_ASYNC,
    refresh: initialState?.refresh ?? NOOP_ASYNC,
  }));

  const onPatch = useCallback((patch: Partial<AirgapSyncHandlers>) => {
    setSyncState((prev) => ({ ...prev, ...patch }));
  }, []);

  const toggle = useCallback(
    async (triggerSource = "web") => {
      if (syncState.orgPolicyLocked && syncState.enabled) {
        return;
      }
      await syncState.setEnabled(!syncState.enabled, triggerSource);
    },
    [syncState],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onToggleEvent = () => {
      void toggle("command-palette");
    };
    window.addEventListener("linger:toggle-airgap", onToggleEvent);
    return () => {
      window.removeEventListener("linger:toggle-airgap", onToggleEvent);
    };
  }, [toggle]);

  const value = useMemo<AirgapRuntimeState>(() => {
    const e = syncState.enforcement;
    return {
      ...syncState,
      orgPolicyLocked: Boolean(syncState.orgPolicyLocked),
      hasUnreachableProcess:
        e.desktop === "unreachable" ||
        e.daemon === "unreachable" ||
        e.teamhub === "unreachable" ||
        e.nodeServices === "unreachable",
      toggle,
    };
  }, [syncState, toggle]);

  return (
    <AirgapContext value={value}>
      {!initialState ? (
        <Suspense fallback={null}>
          <LazyAirgapSync onPatch={onPatch} />
        </Suspense>
      ) : null}
      {children}
    </AirgapContext>
  );
}

export function useAirgap(): AirgapRuntimeState {
  return useContext(AirgapContext);
}

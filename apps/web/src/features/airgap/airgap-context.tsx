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
  error: null,
  orgPolicyLocked: false,
  blockedCount: 0,
  enforcement: defaultEnforcement(false),
  hasUnreachableProcess: false,
  setEnabled: NOOP_ASYNC,
  toggle: NOOP_ASYNC,
  refresh: NOOP_ASYNC,
};

const AirgapContext = createContext<AirgapRuntimeState>(DEFAULT_AIRGAP_CONTEXT);

function sameAirgapEnforcement(
  left: AirgapEnforcementSnapshot,
  right: AirgapEnforcementSnapshot,
): boolean {
  return (
    left.desktop === right.desktop &&
    left.daemon === right.daemon &&
    left.teamhub === right.teamhub &&
    left.nodeServices === right.nodeServices
  );
}

function hasAirgapStateChange(
  prev: AirgapSyncHandlers,
  patch: Partial<AirgapSyncHandlers>,
): boolean {
  if (patch.available !== undefined && patch.available !== prev.available) {
    return true;
  }
  if (patch.enabled !== undefined && patch.enabled !== prev.enabled) {
    return true;
  }
  if (patch.busy !== undefined && patch.busy !== prev.busy) {
    return true;
  }
  if (
    Object.prototype.hasOwnProperty.call(patch, "error") &&
    patch.error !== prev.error
  ) {
    return true;
  }
  if (
    patch.orgPolicyLocked !== undefined &&
    patch.orgPolicyLocked !== prev.orgPolicyLocked
  ) {
    return true;
  }
  if (
    Object.prototype.hasOwnProperty.call(patch, "updatedAt") &&
    patch.updatedAt !== prev.updatedAt
  ) {
    return true;
  }
  if (
    Object.prototype.hasOwnProperty.call(patch, "source") &&
    patch.source !== prev.source
  ) {
    return true;
  }
  if (
    patch.blockedCount !== undefined &&
    patch.blockedCount !== prev.blockedCount
  ) {
    return true;
  }
  if (
    patch.enforcement !== undefined &&
    !sameAirgapEnforcement(prev.enforcement, patch.enforcement)
  ) {
    return true;
  }
  if (patch.setEnabled !== undefined && patch.setEnabled !== prev.setEnabled) {
    return true;
  }
  if (patch.refresh !== undefined && patch.refresh !== prev.refresh) {
    return true;
  }
  return false;
}

export function AirgapProvider({
  children,
  initialState,
  tenantId,
}: {
  readonly children: ReactNode;
  /** Optional override for isolated tests and visual stories. */
  readonly initialState?: Partial<AirgapRuntimeState>;
  readonly tenantId?: string;
}) {
  const [syncState, setSyncState] = useState<AirgapSyncHandlers>(() => ({
    available: initialState?.available ?? false,
    enabled: initialState?.enabled ?? false,
    busy: initialState?.busy ?? false,
    error: initialState?.error ?? null,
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
    setSyncState((prev) =>
      hasAirgapStateChange(prev, patch) ? { ...prev, ...patch } : prev,
    );
  }, []);

  const { enabled, orgPolicyLocked, setEnabled } = syncState;
  const toggle = useCallback(
    async (triggerSource = "web") => {
      if (orgPolicyLocked && enabled) {
        return;
      }
      await setEnabled(!enabled, triggerSource);
    },
    [enabled, orgPolicyLocked, setEnabled],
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
      error: syncState.error ?? null,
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
          <LazyAirgapSync onPatch={onPatch} tenantId={tenantId} />
        </Suspense>
      ) : null}
      {children}
    </AirgapContext>
  );
}

let airgapOverrideForTest: (() => AirgapRuntimeState) | null = null;

export function setAirgapOverrideForTest(
  override: (() => AirgapRuntimeState) | null,
) {
  airgapOverrideForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    airgapOverrideForTest = null;
  });
}

export function useAirgap(): AirgapRuntimeState {
  const contextValue = useContext(AirgapContext);
  if (import.meta.env.MODE === "test" && airgapOverrideForTest !== null) {
    return airgapOverrideForTest();
  }
  return contextValue;
}

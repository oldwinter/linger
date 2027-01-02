import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

export interface ParkableTowerStage {
  park(): void;
  dispose(): void;
}

export interface StudioStageKeepalivePool {
  claim<T extends ParkableTowerStage>(tenantId: string): T | null;
  park(tenantId: string, stage: ParkableTowerStage): void;
  disposeIfOtherTenant(tenantId: string): void;
  disposeAll(): void;
}

const PARKED_IDLE_DISPOSE_MS = 180_000;

const StudioStageKeepaliveContext =
  createContext<StudioStageKeepalivePool | null>(null);

export function useStudioStageKeepalive(): StudioStageKeepalivePool | null {
  return useContext(StudioStageKeepaliveContext);
}

function createStudioStageKeepalivePool(): StudioStageKeepalivePool {
  let parked: {
    tenantId: string;
    stage: ParkableTowerStage;
    idleTimer: number | null;
  } | null = null;

  const clearEntry = () => {
    const entry = parked;
    if (!entry) return;
    parked = null;
    if (entry.idleTimer !== null) {
      window.clearTimeout(entry.idleTimer);
    }
    entry.stage.dispose();
  };

  return {
    claim<T extends ParkableTowerStage>(requestedTenant: string): T | null {
      const entry = parked;
      if (!entry) return null;
      if (entry.tenantId !== requestedTenant) {
        clearEntry();
        return null;
      }
      parked = null;
      if (entry.idleTimer !== null) {
        window.clearTimeout(entry.idleTimer);
      }
      return entry.stage as T;
    },
    park(parkTenant: string, stage: ParkableTowerStage) {
      clearEntry();
      stage.park();
      const idleTimer =
        typeof window !== "undefined" && typeof window.setTimeout === "function"
          ? window.setTimeout(() => {
              if (parked?.stage === stage) {
                clearEntry();
              }
            }, PARKED_IDLE_DISPOSE_MS)
          : null;
      parked = {
        idleTimer,
        stage,
        tenantId: parkTenant,
      };
    },
    disposeIfOtherTenant(activeTenant: string) {
      if (parked && parked.tenantId !== activeTenant) {
        clearEntry();
      }
    },
    disposeAll: clearEntry,
  };
}

/**
 * Route-scoped keepalive pool owned strictly by `LiveStudioPage`.
 *
 * When a user switches between `#tower`, `#canvas`, and 2D Cards inside the
 * same `/t/:tenantId/studio` route, the 3D stage controller parks in a 0-FPS
 * suspended state (releasing backdrop targets and window listeners) instead of
 * tearing down WebGL2/PMREM/shaders. Leaving `/studio`, unloading the tab, or
 * exceeding the idle TTL synchronously disposes the parked controller.
 */
export function StudioStageKeepaliveProvider({
  children,
  tenantId,
}: {
  readonly children: ReactNode;
  readonly tenantId: string;
}) {
  const [pool] = useState<StudioStageKeepalivePool>(
    createStudioStageKeepalivePool,
  );

  // Dispose any parked stage belonging to a previous tenant immediately.
  useEffect(() => {
    pool.disposeIfOtherTenant(tenantId);
  }, [pool, tenantId]);

  // Dispose parked stage synchronously when leaving `/studio` or unloading tab.
  useEffect(() => {
    const onPageHide = () => pool.disposeAll();
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      pool.disposeAll();
    };
  }, [pool]);

  return (
    <StudioStageKeepaliveContext.Provider value={pool}>
      {children}
    </StudioStageKeepaliveContext.Provider>
  );
}

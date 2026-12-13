import { createContext, useContext, useMemo, type ReactNode } from "react";

import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { PrimaryNavItemId } from "@/features/rooms/primary-navigation/primary-nav-registry";

import {
  EXPERIMENTAL_FEATURE_IDS,
  experimentalFeatureForJumpPlace,
  experimentalFeatureForNavItem,
  getExperimentalFeatureDefinition,
  type ExperimentalFeatureId,
} from "./experimental-features";
import {
  useExperimentalFeaturesStore,
  type ExperimentalFeaturesMap,
} from "./experimental-features-store";

interface ExperimentalFeaturesContextValue {
  readonly accountId?: string;
  readonly enabledMap: ExperimentalFeaturesMap;
  readonly setEnabled: (id: ExperimentalFeatureId, enabled: boolean) => boolean;
  readonly disableAll: () => readonly ExperimentalFeatureId[];
  readonly restore: (ids: readonly ExperimentalFeatureId[]) => boolean;
}

const ExperimentalFeaturesContext =
  createContext<ExperimentalFeaturesContextValue | null>(null);

export function ExperimentalFeaturesProvider({
  accountId,
  children,
}: {
  readonly accountId?: string;
  readonly children: ReactNode;
}) {
  const store = useExperimentalFeaturesStore(accountId);
  const value = useMemo<ExperimentalFeaturesContextValue>(
    () => ({
      accountId,
      disableAll: store.disableAll,
      enabledMap: store.enabledMap,
      restore: store.restore,
      setEnabled: store.setEnabled,
    }),
    [accountId, store],
  );
  return (
    <ExperimentalFeaturesContext value={value}>
      {children}
    </ExperimentalFeaturesContext>
  );
}

function useResolvedStore(): ExperimentalFeaturesContextValue {
  const ctx = useContext(ExperimentalFeaturesContext);
  const fallback = useExperimentalFeaturesStore(undefined, ctx === null);
  return ctx ?? fallback;
}

/**
 * Effective activation state for an in-app experimental entry point.
 * Enforces strict orthogonal Simple Mode isolation: when Simple Mode is active
 * (and not in Expert preview), experimental entries never leak into chat or
 * navigation chrome unless explicitly permitted by `allowInSimpleMode`.
 */
export function useExperimentalFeature(id: ExperimentalFeatureId): boolean {
  const store = useResolvedStore();
  const mode = useInterfaceMode();
  const rawEnabled = store.enabledMap[id] === true;
  if (!rawEnabled) return false;
  const def = getExperimentalFeatureDefinition(id);
  if (mode?.simple && !def.allowInSimpleMode) return false;
  return true;
}

/**
 * Raw stored toggle state + controls for Settings -> Experimental features and
 * direct-route gates, along with Simple Mode status for contextual notices.
 */
export function useExperimentalFeaturesControl() {
  const store = useResolvedStore();
  const mode = useInterfaceMode();
  const isSimpleMode = Boolean(mode?.simple);

  const enabledCount = useMemo(
    () =>
      EXPERIMENTAL_FEATURE_IDS.reduce(
        (count, id) => count + (store.enabledMap[id] ? 1 : 0),
        0,
      ),
    [store.enabledMap],
  );

  return useMemo(
    () => ({
      accountId: store.accountId,
      disableAll: store.disableAll,
      enabledCount,
      enabledMap: store.enabledMap,
      isEffectiveEnabled: (id: ExperimentalFeatureId) => {
        if (!store.enabledMap[id]) return false;
        const def = getExperimentalFeatureDefinition(id);
        return !(isSimpleMode && !def.allowInSimpleMode);
      },
      isJumpPlaceVisible: (placeId: string) => {
        const featureId = experimentalFeatureForJumpPlace(placeId);
        if (!featureId) return true;
        if (!store.enabledMap[featureId]) return false;
        const def = getExperimentalFeatureDefinition(featureId);
        return !(isSimpleMode && !def.allowInSimpleMode);
      },
      isNavItemVisible: (navItemId: PrimaryNavItemId) => {
        const featureId = experimentalFeatureForNavItem(navItemId);
        if (!featureId) return true;
        if (!store.enabledMap[featureId]) return false;
        const def = getExperimentalFeatureDefinition(featureId);
        return !(isSimpleMode && !def.allowInSimpleMode);
      },
      isRawEnabled: (id: ExperimentalFeatureId) =>
        store.enabledMap[id] === true,
      isSimpleMode,
      restore: store.restore,
      setEnabled: store.setEnabled,
    }),
    [enabledCount, isSimpleMode, store],
  );
}

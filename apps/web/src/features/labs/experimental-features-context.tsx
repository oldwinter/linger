import { createContext, useContext, useMemo, type ReactNode } from "react";

import { resolveLayoutPolicyFromContext } from "../rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "../rooms/interface-mode/workspace-context";

import {
  EXPERIMENTAL_FEATURE_IDS,
  experimentalFeatureForJumpPlace,
  experimentalFeatureForNavItem,
  getExperimentalFeatureDefinition,
  type ExperimentalFeatureId,
  type ExperimentalNavItemId,
} from "./experimental-features";
import {
  useExperimentalFeaturesStore,
  type DisableAllExperimentalFeaturesResult,
  type ExperimentalFeaturesMap,
} from "./experimental-features-store";

interface ExperimentalFeaturesContextValue {
  readonly accountId?: string;
  readonly enabledMap: ExperimentalFeaturesMap;
  readonly setEnabled: (id: ExperimentalFeatureId, enabled: boolean) => boolean;
  readonly disableAll: () => readonly ExperimentalFeatureId[];
  readonly disableAllWithStatus: () => DisableAllExperimentalFeaturesResult;
  readonly restore: (ids: readonly ExperimentalFeatureId[]) => boolean;
  readonly storageFallback: boolean;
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
      disableAllWithStatus: store.disableAllWithStatus,
      enabledMap: store.enabledMap,
      restore: store.restore,
      setEnabled: store.setEnabled,
      storageFallback: store.storageFallback,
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
  const policy = resolveLayoutPolicyFromContext(mode);
  const rawEnabled = store.enabledMap[id] === true;
  if (!rawEnabled) return false;
  const def = getExperimentalFeatureDefinition(id);
  if (
    policy.layoutKind === "everyday" &&
    !(policy.allowEverydayLabsEntries && def.allowInSimpleMode)
  ) {
    return false;
  }
  return true;
}

/**
 * Raw stored toggle state + controls for Settings -> Experimental features and
 * direct-route gates, along with Simple Mode status for contextual notices.
 */
export function useExperimentalFeaturesControl() {
  const store = useResolvedStore();
  const mode = useInterfaceMode();
  const policy = resolveLayoutPolicyFromContext(mode);
  const isSimpleMode = policy.layoutKind === "everyday";
  const allowEverydayLabs = policy.allowEverydayLabsEntries;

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
      disableAllWithStatus: store.disableAllWithStatus,
      enabledCount,
      enabledMap: store.enabledMap,
      isEffectiveEnabled: (id: ExperimentalFeatureId) => {
        if (!store.enabledMap[id]) return false;
        const def = getExperimentalFeatureDefinition(id);
        return !(isSimpleMode && !(allowEverydayLabs && def.allowInSimpleMode));
      },
      isJumpPlaceVisible: (placeId: string) => {
        const featureId = experimentalFeatureForJumpPlace(placeId);
        if (!featureId) return true;
        if (!store.enabledMap[featureId]) return false;
        const def = getExperimentalFeatureDefinition(featureId);
        return !(isSimpleMode && !(allowEverydayLabs && def.allowInSimpleMode));
      },
      isNavItemVisible: (navItemId: ExperimentalNavItemId) => {
        const featureId = experimentalFeatureForNavItem(navItemId);
        if (!featureId) return true;
        if (!store.enabledMap[featureId]) return false;
        const def = getExperimentalFeatureDefinition(featureId);
        return !(isSimpleMode && !(allowEverydayLabs && def.allowInSimpleMode));
      },
      isRawEnabled: (id: ExperimentalFeatureId) =>
        store.enabledMap[id] === true,
      isSimpleMode,
      restore: store.restore,
      setEnabled: store.setEnabled,
      storageFallback: store.storageFallback,
    }),
    [allowEverydayLabs, enabledCount, isSimpleMode, store],
  );
}

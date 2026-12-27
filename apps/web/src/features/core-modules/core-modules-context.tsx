import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { useAirgap } from "@/features/airgap/airgap-context";

import {
  AIRGAP_PAUSED_CORE_MODULES,
  CORE_MODULE_IDS,
  isJumpPlaceDisabledByCoreModules,
  isSearchCommandDisabledByCoreModules,
  type CoreModuleAvailability,
  type CoreModuleId,
  type CoreModuleRuntimeStatus,
} from "./core-modules";
import {
  useStoredDisabledCoreModules,
  writeDisabledCoreModules,
} from "./core-modules-store";
import type {
  CoreModulesSyncActions,
  DesktopCoreModulesStatePayload,
} from "./core-modules-sync";

const LazyCoreModulesSync = lazy(() => import("./core-modules-sync"));

export interface CoreModulesControl {
  readonly disabledIds: readonly CoreModuleId[];
  readonly disabledSet: ReadonlySet<CoreModuleId>;
  readonly enabledCount: number;
  readonly disabledCount: number;
  /** False only during cold Desktop startup before the desktop bridge responds. */
  readonly hydrated: boolean;
  readonly statuses: Readonly<Record<CoreModuleId, CoreModuleRuntimeStatus>>;
  readonly availability: Readonly<Record<CoreModuleId, CoreModuleAvailability>>;
  readonly isEnabled: (id: CoreModuleId) => boolean;
  readonly isJumpPlaceVisible: (placeId: string) => boolean;
  readonly isSearchCommandVisible: (commandId: string) => boolean;
  readonly setEnabled: (id: CoreModuleId, enabled: boolean) => Promise<void>;
  readonly resetDefaults: () => Promise<readonly CoreModuleId[]>;
  readonly restoreDisabled: (ids: readonly CoreModuleId[]) => Promise<void>;
}

function hasDesktopCoreModulesBridge(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(
    (
      window as Window & {
        lingerDesktop?: { coreModules?: unknown };
      }
    ).lingerDesktop?.coreModules,
  );
}

const DEFAULT_AVAILABILITY = Object.fromEntries(
  CORE_MODULE_IDS.map((id) => [id, "available"]),
) as Record<CoreModuleId, CoreModuleAvailability>;

const DEFAULT_STATUSES = Object.fromEntries(
  CORE_MODULE_IDS.map((id) => [id, "running"]),
) as Record<CoreModuleId, CoreModuleRuntimeStatus>;

const NOOP_CONTROL: CoreModulesControl = {
  disabledIds: [],
  disabledSet: new Set<CoreModuleId>(),
  enabledCount: CORE_MODULE_IDS.length,
  disabledCount: 0,
  hydrated: true,
  statuses: DEFAULT_STATUSES,
  availability: DEFAULT_AVAILABILITY,
  isEnabled: () => true,
  isJumpPlaceVisible: () => true,
  isSearchCommandVisible: () => true,
  async setEnabled() {},
  async resetDefaults() {
    return [];
  },
  async restoreDisabled() {},
};

const CoreModulesContext = createContext<CoreModulesControl>(NOOP_CONTROL);

export function CoreModulesProvider({
  accountId,
  children,
  initialOverride,
}: {
  readonly accountId?: string;
  readonly children: ReactNode;
  readonly initialOverride?: Partial<CoreModulesControl>;
}) {
  const airgap = useAirgap();
  const storedDisabled = useStoredDisabledCoreModules(accountId);
  const [desktopState, setDesktopState] =
    useState<DesktopCoreModulesStatePayload | null>(null);
  const [desktopHydrated, setDesktopHydrated] = useState(
    () => !hasDesktopCoreModulesBridge(),
  );
  const [actions, setActions] = useState<CoreModulesSyncActions | null>(null);

  const handleDesktopState = useCallback(
    (next: DesktopCoreModulesStatePayload) => {
      setDesktopState(next);
      setDesktopHydrated(true);
    },
    [],
  );

  const handleDesktopHydrated = useCallback(() => {
    setDesktopHydrated(true);
  }, []);

  const hasDesktopBridge = hasDesktopCoreModulesBridge();
  const hydrated =
    initialOverride?.hydrated ??
    (initialOverride ? true : !hasDesktopBridge || desktopHydrated);

  const disabledIds =
    initialOverride?.disabledIds ?? desktopState?.disabledIds ?? storedDisabled;

  const disabledSet = useMemo(
    () => new Set<CoreModuleId>(disabledIds),
    [disabledIds],
  );

  const fallbackSetEnabled = useCallback(
    async (id: CoreModuleId, enabled: boolean) => {
      const nextSet = new Set(disabledSet);
      if (enabled) nextSet.delete(id);
      else nextSet.add(id);
      writeDisabledCoreModules(
        accountId,
        CORE_MODULE_IDS.filter((item) => nextSet.has(item)),
      );
    },
    [accountId, disabledSet],
  );

  const fallbackResetDefaults = useCallback(async () => {
    const previous = [...disabledIds];
    if (previous.length > 0) writeDisabledCoreModules(accountId, []);
    return previous;
  }, [accountId, disabledIds]);

  const fallbackRestoreDisabled = useCallback(
    async (ids: readonly CoreModuleId[]) => {
      writeDisabledCoreModules(accountId, ids);
    },
    [accountId],
  );

  const statuses = useMemo(() => {
    if (initialOverride?.statuses) return initialOverride.statuses;
    if (desktopState) return desktopState.statuses;
    const result = {} as Record<CoreModuleId, CoreModuleRuntimeStatus>;
    for (const id of CORE_MODULE_IDS) {
      result[id] = disabledSet.has(id)
        ? "off"
        : airgap.enabled && AIRGAP_PAUSED_CORE_MODULES.has(id)
          ? "paused_by_airgap"
          : "running";
    }
    return result;
  }, [airgap.enabled, desktopState, disabledSet, initialOverride?.statuses]);

  const availability =
    initialOverride?.availability ??
    desktopState?.availability ??
    DEFAULT_AVAILABILITY;

  const isEnabled = useCallback(
    (id: CoreModuleId) => !disabledSet.has(id),
    [disabledSet],
  );

  const isJumpPlaceVisible = useCallback(
    (placeId: string) =>
      !isJumpPlaceDisabledByCoreModules(placeId, disabledSet),
    [disabledSet],
  );

  const isSearchCommandVisible = useCallback(
    (commandId: string) =>
      !isSearchCommandDisabledByCoreModules(commandId, disabledSet),
    [disabledSet],
  );

  const value = useMemo<CoreModulesControl>(
    () => ({
      disabledIds,
      disabledSet,
      enabledCount: CORE_MODULE_IDS.length - disabledIds.length,
      disabledCount: disabledIds.length,
      hydrated,
      statuses,
      availability,
      isEnabled,
      isJumpPlaceVisible,
      isSearchCommandVisible,
      setEnabled:
        initialOverride?.setEnabled ??
        actions?.setEnabled ??
        fallbackSetEnabled,
      resetDefaults:
        initialOverride?.resetDefaults ??
        actions?.resetDefaults ??
        fallbackResetDefaults,
      restoreDisabled:
        initialOverride?.restoreDisabled ??
        actions?.restoreDisabled ??
        fallbackRestoreDisabled,
    }),
    [
      actions,
      availability,
      disabledIds,
      disabledSet,
      fallbackResetDefaults,
      fallbackRestoreDisabled,
      fallbackSetEnabled,
      hydrated,
      initialOverride,
      isEnabled,
      isJumpPlaceVisible,
      isSearchCommandVisible,
      statuses,
    ],
  );

  return (
    <CoreModulesContext value={value}>
      {!initialOverride ? (
        <Suspense fallback={null}>
          <LazyCoreModulesSync
            accountId={accountId}
            disabledIds={disabledIds}
            disabledSet={disabledSet}
            onActions={setActions}
            onDesktopHydrated={handleDesktopHydrated}
            onDesktopState={handleDesktopState}
          />
        </Suspense>
      ) : null}
      {children}
    </CoreModulesContext>
  );
}

export function useCoreModules(): CoreModulesControl {
  return useContext(CoreModulesContext);
}

export function useCoreModuleEnabled(moduleId: CoreModuleId): boolean {
  return useContext(CoreModulesContext).isEnabled(moduleId);
}

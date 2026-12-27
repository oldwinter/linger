import { useCallback, useEffect } from "react";

import { isLocalClient } from "@/features/teamhub/network-observation";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import {
  CORE_MODULE_IDS,
  type CoreModuleAvailability,
  type CoreModuleId,
  type CoreModuleRuntimeStatus,
} from "./core-modules";
import { writeDisabledCoreModules } from "./core-modules-store";

export interface DesktopCoreModulesStatePayload {
  readonly disabledIds: readonly CoreModuleId[];
  readonly statuses: Readonly<Record<CoreModuleId, CoreModuleRuntimeStatus>>;
  readonly availability: Readonly<Record<CoreModuleId, CoreModuleAvailability>>;
  readonly updatedAt?: string;
}

interface DesktopCoreModulesBridge {
  getState: () => Promise<DesktopCoreModulesStatePayload>;
  setEnabled: (
    moduleId: CoreModuleId,
    enabled: boolean,
  ) => Promise<DesktopCoreModulesStatePayload>;
  resetDefaults: () => Promise<DesktopCoreModulesStatePayload>;
  onState: (
    callback: (state: DesktopCoreModulesStatePayload) => void,
  ) => () => void;
}

function getDesktopCoreModulesBridge(): DesktopCoreModulesBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as Window & {
      lingerDesktop?: { coreModules?: DesktopCoreModulesBridge };
    }
  ).lingerDesktop?.coreModules;
}

export interface CoreModulesSyncActions {
  readonly setEnabled: (id: CoreModuleId, enabled: boolean) => Promise<void>;
  readonly resetDefaults: () => Promise<readonly CoreModuleId[]>;
  readonly restoreDisabled: (ids: readonly CoreModuleId[]) => Promise<void>;
}

export default function CoreModulesSyncController({
  accountId,
  disabledIds,
  disabledSet,
  onActions,
  onDesktopHydrated,
  onDesktopState,
}: {
  readonly accountId?: string;
  readonly disabledIds: readonly CoreModuleId[];
  readonly disabledSet: ReadonlySet<CoreModuleId>;
  readonly onActions: (actions: CoreModulesSyncActions) => void;
  readonly onDesktopHydrated?: () => void;
  readonly onDesktopState: (state: DesktopCoreModulesStatePayload) => void;
}) {
  const runtime = useOptionalTeamHubRuntime();
  const desktopBridge = getDesktopCoreModulesBridge();
  const localHttpAvailable = Boolean(
    runtime && isLocalClient(runtime.client.api),
  );

  useEffect(() => {
    if (!desktopBridge) {
      onDesktopHydrated?.();
      return;
    }
    let active = true;
    void desktopBridge
      .getState()
      .then((next) => {
        if (active) onDesktopState(next);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) onDesktopHydrated?.();
      });
    const off = desktopBridge.onState(onDesktopState);
    return () => {
      active = false;
      off();
    };
  }, [desktopBridge, onDesktopHydrated, onDesktopState]);

  const syncTeamHub = useCallback(
    async (nextDisabled: readonly CoreModuleId[]) => {
      if (!localHttpAvailable || !runtime || desktopBridge) return;
      try {
        await runtime.client.api.PUT("/v0/local/runtime-modules", {
          body: { disabled_ids: [...nextDisabled] },
        });
      } catch {
        // Account store keeps disabled modules if TeamHub is restarting.
      }
    },
    [desktopBridge, localHttpAvailable, runtime],
  );

  const setEnabled = useCallback(
    async (id: CoreModuleId, enabled: boolean) => {
      if (desktopBridge) {
        const next = await desktopBridge.setEnabled(id, enabled);
        onDesktopState(next);
        writeDisabledCoreModules(accountId, next.disabledIds);
        return;
      }
      const nextSet = new Set(disabledSet);
      if (enabled) nextSet.delete(id);
      else nextSet.add(id);
      const nextList = CORE_MODULE_IDS.filter((item) => nextSet.has(item));
      writeDisabledCoreModules(accountId, nextList);
      await syncTeamHub(nextList);
    },
    [accountId, desktopBridge, disabledSet, onDesktopState, syncTeamHub],
  );

  const resetDefaults = useCallback(async (): Promise<
    readonly CoreModuleId[]
  > => {
    const previous = [...disabledIds];
    if (previous.length === 0) return [];
    if (desktopBridge) {
      const next = await desktopBridge.resetDefaults();
      onDesktopState(next);
      writeDisabledCoreModules(accountId, next.disabledIds);
      return previous;
    }
    writeDisabledCoreModules(accountId, []);
    await syncTeamHub([]);
    return previous;
  }, [accountId, desktopBridge, disabledIds, onDesktopState, syncTeamHub]);

  const restoreDisabled = useCallback(
    async (ids: readonly CoreModuleId[]) => {
      if (desktopBridge) {
        let latest: DesktopCoreModulesStatePayload | undefined;
        for (const id of ids) {
          latest = await desktopBridge.setEnabled(id, false);
        }
        if (latest) {
          onDesktopState(latest);
          writeDisabledCoreModules(accountId, latest.disabledIds);
        }
        return;
      }
      writeDisabledCoreModules(accountId, ids);
      await syncTeamHub(ids);
    },
    [accountId, desktopBridge, onDesktopState, syncTeamHub],
  );

  useEffect(() => {
    onActions({ setEnabled, resetDefaults, restoreDisabled });
  }, [onActions, resetDefaults, restoreDisabled, setEnabled]);

  return null;
}

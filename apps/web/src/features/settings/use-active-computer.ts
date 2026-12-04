import { skipToken, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useParams } from "react-router";

import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import type { ComputerPickerOption } from "@/features/local-models/computer-picker";
import {
  readLastModelsComputer,
  writeLastModelsComputer,
} from "@/features/local-models/last-models-computer";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";

type InventoryComputer = TeamHubLocalComputerPage["items"][number];

export interface UseActiveComputerOptions {
  readonly tenantIdOverride?: string;
  readonly computerIdOverride?: string;
  readonly queryComputerId?: string;
  readonly onSelectQueryComputer?: (computerId: string) => void;
}

export interface ActiveComputerResult {
  readonly tenantId: string | undefined;
  readonly computerId: string | undefined;
  readonly selectedComputer: InventoryComputer | undefined;
  readonly computers: readonly InventoryComputer[];
  readonly pickerOptions: readonly ComputerPickerOption[];
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly error: unknown;
  readonly refetch: () => void;
  readonly selectComputer: (nextComputerId: string) => void;
  readonly hasRuntime: boolean;
}

/**
 * Resolves the active Local Computer for Settings › Local AI Lab pages without
 * falling back to a fabricated `"local"` ID. Supports standalone test rendering
 * outside TeamHubRuntimeProvider / Router when explicit props are injected.
 */
export function useActiveComputer(
  options: UseActiveComputerOptions = {},
): ActiveComputerResult {
  const runtime = useOptionalTeamHubRuntime();
  const params = useParams();
  const desktop = useDesktopComputer();
  const [localSelection, setLocalSelection] = useState<string | undefined>(
    undefined,
  );

  const tenantId = options.tenantIdOverride ?? params.tenantId;
  const shouldFetchInventory = Boolean(runtime && tenantId);

  const inventoryQuery = useQuery({
    queryFn:
      runtime && tenantId
        ? () => runtime.client.listTenantLocalComputers(tenantId)
        : skipToken,
    queryKey: localComputersQueryKey(tenantId ?? "disabled"),
    retry: false,
    staleTime: 2_000,
  });

  const computers = useMemo(
    () => inventoryQuery.data?.items ?? [],
    [inventoryQuery.data?.items],
  );

  const linkedId =
    options.computerIdOverride ?? options.queryComputerId ?? localSelection;
  const linkedOwned = linkedId
    ? computers.find((item) => item.computer_id === linkedId)
    : undefined;

  const savedId =
    shouldFetchInventory && tenantId ? readLastModelsComputer(tenantId) : null;
  const savedOwned = savedId
    ? computers.find((item) => item.computer_id === savedId)
    : undefined;

  const desktopOwned = desktop?.status?.computerId
    ? computers.find((item) => item.computer_id === desktop.status?.computerId)
    : undefined;

  const defaultOwned =
    computers.find((item) => item.status === "online") ?? computers[0];

  const selectedComputer =
    linkedOwned ??
    (linkedId ? undefined : (savedOwned ?? desktopOwned ?? defaultOwned));

  const computerId =
    linkedId ??
    selectedComputer?.computer_id ??
    (!shouldFetchInventory ? desktop?.status?.computerId : undefined);

  useEffect(() => {
    if (shouldFetchInventory && tenantId && linkedOwned) {
      writeLastModelsComputer(tenantId, linkedOwned.computer_id);
    }
  }, [linkedOwned, shouldFetchInventory, tenantId]);

  const pickerOptions: ComputerPickerOption[] = useMemo(
    () =>
      computers.map((item) => ({
        computerId: item.computer_id,
        displayName: item.display_name,
        online: item.status === "online",
      })),
    [computers],
  );

  function selectComputer(nextComputerId: string) {
    setLocalSelection(nextComputerId);
    if (
      shouldFetchInventory &&
      tenantId &&
      computers.some((item) => item.computer_id === nextComputerId)
    ) {
      writeLastModelsComputer(tenantId, nextComputerId);
    }
    options.onSelectQueryComputer?.(nextComputerId);
  }

  return {
    tenantId,
    computerId,
    selectedComputer,
    computers,
    pickerOptions,
    isLoading: shouldFetchInventory && inventoryQuery.isLoading,
    isError: shouldFetchInventory && inventoryQuery.isError,
    error: inventoryQuery.error,
    refetch: () => {
      if (shouldFetchInventory) void inventoryQuery.refetch();
    },
    selectComputer,
    hasRuntime: Boolean(runtime),
  };
}

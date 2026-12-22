import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";

type Schemas = components["schemas"];

export type LocalDshExtensionsView = Schemas["LocalDshExtensionsView"];
export type LocalDshExtensionEntry = Schemas["LocalDshExtensionEntry"];
export type LocalDshExtensionMcpServer = Schemas["LocalDshExtensionMcpServer"];
export type LocalDshExtensionSkill = Schemas["LocalDshExtensionSkill"];
export type LocalDshMarketIndexSummary = Schemas["LocalDshMarketIndexSummary"];
export type LocalDshExtensionToggleRequest =
  Schemas["LocalDshExtensionToggleRequest"];
export type LocalDshExtensionToggleResponse =
  Schemas["LocalDshExtensionToggleResponse"];
export type LocalDshExtensionInstallRequest =
  Schemas["LocalDshExtensionInstallRequest"];
export type LocalDshExtensionInstallResponse =
  Schemas["LocalDshExtensionInstallResponse"];
export type LocalDshExtensionUninstallRequest =
  Schemas["LocalDshExtensionUninstallRequest"];
export type LocalDshExtensionUninstallResponse =
  Schemas["LocalDshExtensionUninstallResponse"];
export type LocalDshExtensionProbeRequest =
  Schemas["LocalDshExtensionProbeRequest"];
export type LocalDshExtensionProbeResponse =
  Schemas["LocalDshExtensionProbeResponse"];
export type LocalDshMarketRefreshRequest =
  Schemas["LocalDshMarketRefreshRequest"];
export type LocalDshMarketRefreshResponse =
  Schemas["LocalDshMarketRefreshResponse"];

export const localDshExtensionsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions";

// Module-level monotonic counter so unmounting & remounting the same Computer
// (e.g. switching Computer A -> B -> A or disconnecting & reconnecting) always
// produces a globally unique generation that cannot collide with an older
// in-flight mutation's rollback or error handler.
let nextDshExtensionsGeneration = 0;

export function allocateDshExtensionsGeneration(): number {
  nextDshExtensionsGeneration += 1;
  return nextDshExtensionsGeneration;
}

export function localDshExtensionsQueryKey(
  tenantId: string,
  computerId: string,
  connectionGen?: number,
) {
  return connectionGen === undefined
    ? (["teamhub", tenantId, "local-dsh-extensions", computerId] as const)
    : ([
        "teamhub",
        tenantId,
        "local-dsh-extensions",
        computerId,
        connectionGen,
      ] as const);
}

export function localDshExtensionsQueryOptions(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  connectionGen?: number,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        api.GET(localDshExtensionsPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localDshExtensionsQueryKey(tenantId, computerId, connectionGen),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 10_000,
  });
}

export function toggleLocalComputerDshExtension(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  body: LocalDshExtensionToggleRequest,
) {
  return teamHubData(
    api.POST(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/toggle",
      {
        body,
        params: { path: { computerId, tenantId } },
      },
    ),
  );
}

export function installLocalComputerDshExtension(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  body: LocalDshExtensionInstallRequest,
) {
  return teamHubData(
    api.POST(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/install",
      {
        body,
        params: { path: { computerId, tenantId } },
      },
    ),
  );
}

export function uninstallLocalComputerDshExtension(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  body: LocalDshExtensionUninstallRequest,
) {
  return teamHubData(
    api.POST(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/uninstall",
      {
        body,
        params: { path: { computerId, tenantId } },
      },
    ),
  );
}

export function probeLocalComputerDshExtensions(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  body: LocalDshExtensionProbeRequest = {},
) {
  return teamHubData(
    api.POST(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/probe",
      {
        body,
        params: { path: { computerId, tenantId } },
      },
    ),
  );
}

export function refreshLocalComputerDshMarket(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  body: LocalDshMarketRefreshRequest,
) {
  return teamHubData(
    api.POST(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/market-refresh",
      {
        body,
        params: { path: { computerId, tenantId } },
      },
    ),
  );
}

export function extractDshErrorCode(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return "";
}

export function pickLocalizedExtensionText(
  language: string,
  enText: string,
  zhText?: string,
): string {
  if (language.startsWith("zh") && zhText && zhText.trim().length > 0) {
    return zhText;
  }
  return enText;
}

function isValidExtensionEntry(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  const e = entry as Record<string, unknown>;
  return (
    typeof e.package_name === "string" &&
    e.package_name.trim().length > 0 &&
    typeof e.category === "string" &&
    e.category.trim().length > 0 &&
    typeof e.title === "string" &&
    e.title.trim().length > 0 &&
    typeof e.status === "string" &&
    e.status.trim().length > 0 &&
    typeof e.installed === "boolean" &&
    typeof e.enabled === "boolean"
  );
}

/**
 * Strictly validates that an online DeepSeek extensions payload contains all
 * authoritative boolean and array fields rather than silently defaulting
 * missing fields to false or empty lists.
 */
export function isValidOnlineDshExtensionsView(
  view: LocalDshExtensionsView | undefined,
): view is LocalDshExtensionsView {
  if (!view || view.online !== true) return false;
  if (view.unsupported === true) return true;
  if (
    typeof view.dsh_installed !== "boolean" ||
    typeof view.managed_profile_ready !== "boolean" ||
    typeof view.allow_host_plugins !== "boolean" ||
    typeof view.bridge_ready !== "boolean" ||
    typeof view.read_only_sweep_enforced !== "boolean" ||
    typeof view.package_manager_available !== "boolean" ||
    typeof view.updated_at !== "string" ||
    view.updated_at.trim().length === 0
  ) {
    return false;
  }
  if (
    !Array.isArray(view.builtin_extensions) ||
    !Array.isArray(view.connector_extensions) ||
    !Array.isArray(view.installed_extensions) ||
    !Array.isArray(view.mcp_servers) ||
    !Array.isArray(view.skills)
  ) {
    return false;
  }
  if (
    !view.builtin_extensions.every(isValidExtensionEntry) ||
    !view.connector_extensions.every(isValidExtensionEntry) ||
    !view.installed_extensions.every(isValidExtensionEntry)
  ) {
    return false;
  }
  if (view.market_index !== undefined && view.market_index !== null) {
    if (
      typeof view.market_index.index_url !== "string" ||
      !Array.isArray(view.market_index.plugins) ||
      !view.market_index.plugins.every(isValidExtensionEntry)
    ) {
      return false;
    }
  }
  return true;
}

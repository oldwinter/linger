import * as localComputerApi from "@/features/local-computer/local-computer-queries";
import * as workspaceInterfaceMode from "@/features/rooms/interface-mode/workspace-context";
import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";

import { desktopLocalVaults } from "./desktop-bridge";

export const localVaultComputersQuery =
  localComputerApi.localComputersQueryOptions;

export const useVaultInterfaceMode = workspaceInterfaceMode.useInterfaceMode;

import type {
  LocalVaultAccessMode,
  LocalVaultReindexItem,
  LocalVaultSearchHit,
  LocalVaultSearchMode,
  LocalVaultSearchResult,
  LocalVaultStatus,
} from "./types";

function isNonArrayObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNegativeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

/** Filters malformed/null entries from Local Vault list payloads. */
export function filterLocalVaultStatuses(
  items: unknown,
): readonly LocalVaultStatus[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter(
      (item): item is LocalVaultStatus =>
        isNonArrayObject(item) &&
        typeof item.vault_id === "string" &&
        item.vault_id.trim().length > 0,
    )
    .map((item) => ({
      ...item,
      label: typeof item.label === "string" ? item.label : "",
      vault_name: typeof item.vault_name === "string" ? item.vault_name : "",
      note_count: finiteNonNegativeCount(item.note_count),
      chunk_count: finiteNonNegativeCount(item.chunk_count),
      link_count: finiteNonNegativeCount(item.link_count),
      tag_count: finiteNonNegativeCount(item.tag_count),
      index_size_bytes: finiteNonNegativeCount(item.index_size_bytes),
    }));
}

function normalizeLocalVaultSearchResult(
  raw: unknown,
  fallbackQuery: string,
): LocalVaultSearchResult {
  const record = isNonArrayObject(raw) ? raw : null;
  const hits = filterLocalVaultSearchHits(record?.hits);
  return {
    ...(record as Partial<LocalVaultSearchResult>),
    query: typeof record?.query === "string" ? record.query : fallbackQuery,
    total_hits: finiteNonNegativeCount(record?.total_hits),
    duration_ms: finiteNonNegativeCount(record?.duration_ms),
    hits,
  };
}

/** Filters malformed/null entries from Local Vault search hit payloads. */
export function filterLocalVaultSearchHits(
  hits: unknown,
): readonly LocalVaultSearchHit[] {
  if (!Array.isArray(hits)) return [];
  return hits.filter(
    (hit): hit is LocalVaultSearchHit =>
      isNonArrayObject(hit) && typeof hit.vault_id === "string",
  );
}

function filterLocalVaultReindexItems(
  items: unknown,
): readonly LocalVaultReindexItem[] {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item): item is LocalVaultReindexItem =>
      isNonArrayObject(item) && typeof item.vault_id === "string",
  );
}

function filterHelperKnowledgeSources(
  items: unknown,
): readonly HelperKnowledgeSourceEntry[] {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item): item is HelperKnowledgeSourceEntry =>
      isNonArrayObject(item) && typeof item.id === "string",
  );
}

export interface HelperKnowledgeSourceEntry {
  readonly id: string;
  readonly agent_actor_id: string;
  readonly source_kind: "note" | "document" | "wiki_page" | "local_vault";
  readonly title: string;
  readonly local_computer_id?: string;
  readonly local_vault_id?: string;
  readonly local_vault_meta?: {
    readonly is_obsidian_vault?: boolean;
    readonly vault_name?: string;
    readonly access_mode?: LocalVaultAccessMode;
    readonly writable_subpath?: string;
    readonly note_count?: number;
    readonly indexed_at?: string;
  };
}

/**
 * Lists mounted local vaults, preferring direct Desktop IPC when available and
 * falling back to the owner-only TeamHub Local Computer route in web browsers.
 */
export async function listMountedLocalVaults(params: {
  readonly client: TeamHubApi;
  readonly tenantId: string;
  readonly computerId?: string;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly source: "desktop" | "remote";
  readonly online: boolean;
  readonly supported: boolean;
  readonly items: readonly LocalVaultStatus[];
}> {
  const desktop = desktopLocalVaults();
  if (desktop) {
    try {
      const items = filterLocalVaultStatuses(await desktop.list());
      return { source: "desktop", online: true, supported: true, items };
    } catch {
      // Fall back to TeamHub API if local desktop daemon socket is unavailable.
    }
  }
  if (!params.computerId) {
    return { source: "remote", online: false, supported: true, items: [] };
  }
  const view = await teamHubData(
    params.client.GET(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-vaults",
      {
        params: {
          path: {
            tenantId: params.tenantId,
            computerId: params.computerId,
          },
        },
        signal: params.signal,
      },
    ),
  );
  const record = isNonArrayObject(view) ? view : null;
  return {
    source: "remote",
    online: Boolean(record?.online),
    supported: typeof record?.supported === "boolean" ? record.supported : true,
    items: filterLocalVaultStatuses(record?.items),
  };
}

export async function searchMountedLocalVaults(params: {
  readonly mode?: LocalVaultSearchMode;
  readonly client: TeamHubApi;
  readonly tenantId: string;
  readonly computerId?: string;
  readonly query: string;
  readonly vaultId?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}): Promise<LocalVaultSearchResult> {
  const desktop = desktopLocalVaults();
  if (desktop) {
    const res = await desktop.search({
      tenantId: params.tenantId,
      query: params.query,
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.vaultId ? { vaultId: params.vaultId } : {}),
      ...(params.tags && params.tags.length > 0 ? { tags: params.tags } : {}),
      ...(params.limit ? { limit: params.limit } : {}),
    });
    return normalizeLocalVaultSearchResult(res, params.query);
  }
  if (!params.computerId) {
    return { query: params.query, total_hits: 0, duration_ms: 0, hits: [] };
  }
  const res = await teamHubData(
    params.client.POST(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-vaults/search",
      {
        params: {
          path: {
            tenantId: params.tenantId,
            computerId: params.computerId,
          },
        },
        body: {
          query: params.query,
          ...(params.mode ? { mode: params.mode } : {}),
          ...(params.vaultId ? { vault: params.vaultId } : {}),
          ...(params.tags && params.tags.length > 0
            ? { tags: [...params.tags] }
            : {}),
          ...(params.limit ? { limit: params.limit } : {}),
        },
      },
    ),
  );
  return normalizeLocalVaultSearchResult(res, params.query);
}

export async function reindexMountedLocalVault(params: {
  readonly client: TeamHubApi;
  readonly tenantId: string;
  readonly computerId?: string;
  readonly vaultId?: string;
  readonly full?: boolean;
}): Promise<readonly LocalVaultReindexItem[]> {
  const desktop = desktopLocalVaults();
  if (desktop) {
    return filterLocalVaultReindexItems(
      await desktop.reindex({
        ...(params.vaultId ? { vaultId: params.vaultId } : {}),
        full: Boolean(params.full),
      }),
    );
  }
  if (!params.computerId) return [];
  const res = await teamHubData(
    params.client.POST(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-vaults/reindex",
      {
        params: {
          path: {
            tenantId: params.tenantId,
            computerId: params.computerId,
          },
        },
        body: {
          ...(params.vaultId ? { vault: params.vaultId } : {}),
          full: Boolean(params.full),
        },
      },
    ),
  );
  const record = isNonArrayObject(res) ? res : null;
  return filterLocalVaultReindexItems(record?.results);
}

export async function updateMountedLocalVaultAccess(params: {
  readonly client: TeamHubApi;
  readonly tenantId: string;
  readonly computerId?: string;
  readonly vaultId: string;
  readonly accessMode: LocalVaultAccessMode;
  readonly writableSubpath?: string;
  readonly label?: string;
}): Promise<LocalVaultStatus> {
  const desktop = desktopLocalVaults();
  if (desktop) {
    return await desktop.updateAccess({
      vaultId: params.vaultId,
      accessMode: params.accessMode,
      ...(params.writableSubpath !== undefined
        ? { writableSubpath: params.writableSubpath }
        : {}),
      ...(params.label !== undefined ? { label: params.label } : {}),
    });
  }
  if (!params.computerId) {
    throw new Error("LOCAL_COMPUTER_UNAVAILABLE");
  }
  const res = await teamHubData(
    params.client.PATCH(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-vaults/{vaultId}/access",
      {
        params: {
          path: {
            tenantId: params.tenantId,
            computerId: params.computerId,
            vaultId: params.vaultId,
          },
        },
        body: {
          access_mode: params.accessMode,
          ...(params.writableSubpath !== undefined
            ? { writable_subpath: params.writableSubpath }
            : {}),
          ...(params.label !== undefined ? { label: params.label } : {}),
        },
      },
    ),
  );
  return res;
}

export async function listHelperKnowledgeSources(params: {
  readonly client: TeamHubApi;
  readonly tenantId: string;
  readonly agentId: string;
  readonly signal?: AbortSignal;
}): Promise<readonly HelperKnowledgeSourceEntry[]> {
  const res = await teamHubData(
    params.client.GET(
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      {
        params: {
          path: {
            tenantId: params.tenantId,
            agentId: params.agentId,
          },
        },
        signal: params.signal,
      },
    ),
  );
  const record = isNonArrayObject(res) ? res : null;
  return filterHelperKnowledgeSources(record?.items);
}

export async function attachLocalVaultToHelper(params: {
  readonly client: TeamHubApi;
  readonly tenantId: string;
  readonly agentId: string;
  readonly computerId: string;
  readonly vault: LocalVaultStatus;
}): Promise<HelperKnowledgeSourceEntry> {
  const idempotencyKey =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `lv-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const res = await teamHubData(
    params.client.POST(
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      {
        params: {
          path: {
            tenantId: params.tenantId,
            agentId: params.agentId,
          },
          header: {
            "Idempotency-Key": idempotencyKey,
          },
        },
        body: {
          source_kind: "local_vault",
          title: params.vault.label || params.vault.vault_name,
          local_computer_id: params.computerId,
          local_vault_id: params.vault.vault_id,
          local_vault_meta: {
            is_obsidian_vault: params.vault.is_obsidian_vault,
            vault_name: params.vault.vault_name,
            access_mode: params.vault.access_mode,
            ...(params.vault.writable_subpath
              ? { writable_subpath: params.vault.writable_subpath }
              : {}),
            note_count: finiteNonNegativeCount(params.vault.note_count),
            ...(params.vault.indexed_at
              ? { indexed_at: params.vault.indexed_at }
              : {}),
          },
        },
      },
    ),
  );
  return res;
}

export async function detachKnowledgeSourceFromHelper(params: {
  readonly client: TeamHubApi;
  readonly tenantId: string;
  readonly agentId: string;
  readonly sourceId: string;
}): Promise<void> {
  await teamHubData(
    params.client.DELETE(
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources/{sourceId}",
      {
        params: {
          path: {
            tenantId: params.tenantId,
            agentId: params.agentId,
            sourceId: params.sourceId,
          },
        },
      },
    ),
  );
}

import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import type { Middleware } from "openapi-fetch";

import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { normalizeSecretFindings } from "@/lib/garden-payload-guards";

import {
  CompanionPayloadError,
  normalizeCompanionEntitlement,
  normalizeCompanionGardenList,
  normalizeCompanionStatus,
  normalizeCompanionSyncResponse,
  normalizeConflictList,
  normalizePublishCompanionGardenResponse,
  normalizeRecoveryPhrase,
  normalizeRelay,
  normalizeRollback,
  normalizeSnapshotList,
  requirePlainRecord,
  safeString,
} from "./companion-payload-normalize";

export type CompanionMode = components["schemas"]["CompanionMode"];
export type CompanionStatus = components["schemas"]["CompanionStatusResponse"];
export type CompanionConfigPatch =
  components["schemas"]["UpdateCompanionConfigRequest"];
export type CompanionAuthRequest =
  components["schemas"]["CompanionAuthRequest"];
export type CompanionRecoveryPhraseRequest =
  components["schemas"]["CompanionRecoveryPhraseRequest"];
export type CompanionRecoveryPhraseResponse =
  components["schemas"]["CompanionRecoveryPhraseResponse"];
export type CompanionSyncResponse =
  components["schemas"]["CompanionSyncResponse"];
export type CompanionSecretFinding =
  components["schemas"]["CompanionSecretFinding"];
export type CompanionSecretBlockedResponse =
  components["schemas"]["CompanionSecretBlockedResponse"];
export type CompanionSyncConflict =
  components["schemas"]["CompanionSyncConflict"];
export type ResolveCompanionSyncConflictRequest =
  components["schemas"]["ResolveCompanionSyncConflictRequest"];
export type CompanionSnapshotSummary =
  components["schemas"]["CompanionSnapshotSummary"];
export type CompanionRollbackResponse =
  components["schemas"]["CompanionRollbackResponse"];
export type CompanionGardenDeployment =
  components["schemas"]["CompanionGardenDeployment"];
export type PublishCompanionGardenRequest =
  components["schemas"]["PublishCompanionGardenRequest"];
export type PublishCompanionGardenResponse =
  components["schemas"]["PublishCompanionGardenResponse"];
export type CompanionGardenCustomDomainRequest =
  components["schemas"]["CompanionGardenCustomDomainRequest"];
export type CompanionGardenCustomDomainResponse =
  components["schemas"]["CompanionGardenCustomDomainResponse"];
export type CompanionRelayStatus =
  components["schemas"]["CompanionRelayStatusResponse"];
export type CompanionEntitlement =
  components["schemas"]["CompanionEntitlementResponse"];
export type RedeemCompanionEntitlementRequest =
  components["schemas"]["RedeemCompanionEntitlementRequest"];

export type CompanionSyncOutcome =
  | { readonly blocked: false; readonly sync: CompanionSyncResponse }
  | {
      readonly blocked: true;
      readonly response: CompanionSecretBlockedResponse;
    };

export type CompanionGardenPublishOutcome =
  | { readonly blocked: false; readonly garden: PublishCompanionGardenResponse }
  | {
      readonly blocked: true;
      readonly response: CompanionSecretBlockedResponse;
    };

export interface DesktopCompanionStoreVaultKeyRequest {
  readonly vaultMasterKey: Uint8Array | string;
  readonly vaultId?: string;
  readonly offlineEntitlement?: string | null;
}

export type DesktopCompanionStoreVaultKeyResult =
  | {
      readonly ok: true;
      readonly encryptionAvailable: true;
      readonly vaultId?: string;
      readonly hasCachedEntitlement: boolean;
      readonly updatedAt: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_REQUEST"
        | "INVALID_KEY_LENGTH"
        | "SAFE_STORAGE_UNAVAILABLE"
        | "STORAGE_FAILED";
      readonly encryptionAvailable: boolean;
      readonly message: string;
    };

export type DesktopCompanionLoadVaultKeyResult =
  | {
      readonly ok: true;
      readonly encryptionAvailable: true;
      readonly vaultMasterKey: Uint8Array;
      readonly vaultMasterKeyBase64: string;
      readonly vaultId?: string;
      readonly offlineEntitlement?: string;
      readonly updatedAt?: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | "NOT_FOUND"
        | "SAFE_STORAGE_UNAVAILABLE"
        | "DECRYPT_FAILED";
      readonly encryptionAvailable: boolean;
      readonly message?: string;
    };

export type DesktopCompanionClearVaultKeyResult =
  | {
      readonly ok: true;
      readonly clearedVaultKey: boolean;
      readonly clearedEntitlement: boolean;
    }
  | {
      readonly ok: false;
      readonly code: "CLEAR_FAILED";
      readonly message: string;
    };

export interface DesktopCompanionRecoveryKitRequest {
  readonly recoveryPhrase: readonly string[] | string;
  readonly vaultId: string;
  readonly companionEndpoint?: string;
  readonly accountLabel?: string;
  readonly createdAt?: string;
}

export type DesktopCompanionSaveRecoveryKitResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly filename: string;
      readonly sizeBytes: number;
    }
  | {
      readonly ok: false;
      readonly code: "CANCELLED" | "INVALID_REQUEST" | "SAVE_FAILED";
      readonly message?: string;
    };

export interface DesktopCompanionSettings {
  readonly companionEndpoint?: string;
  readonly companionAutoSync: boolean;
  readonly effectiveAutoSync: boolean;
  readonly airGapped: boolean;
  readonly encryptionAvailable: boolean;
  readonly hasCachedVaultKey: boolean;
  readonly hasCachedEntitlement: boolean;
  readonly vaultId?: string;
  readonly updatedAt?: string;
  readonly degradedReason?: string;
  readonly manualVirtualNetHosts?: readonly string[];
}

export interface DesktopCompanionSettingsPatch {
  readonly companionEndpoint?: string | null;
  readonly companionAutoSync?: boolean;
  readonly manualVirtualNetHosts?: readonly string[] | string | null;
}

export interface DesktopCompanionBridge {
  hasCachedVaultKey(): Promise<boolean>;
  storeVaultKey(
    request: DesktopCompanionStoreVaultKeyRequest,
  ): Promise<DesktopCompanionStoreVaultKeyResult>;
  loadVaultKey(): Promise<DesktopCompanionLoadVaultKeyResult>;
  clearVaultKey(): Promise<DesktopCompanionClearVaultKeyResult>;
  saveRecoveryKit(
    request: DesktopCompanionRecoveryKitRequest,
  ): Promise<DesktopCompanionSaveRecoveryKitResult>;
  getSettings(): Promise<DesktopCompanionSettings>;
  updateSettings(
    patch: DesktopCompanionSettingsPatch,
  ): Promise<DesktopCompanionSettings>;
}

/** Optional Desktop preload IPC bridge for Electron safeStorage vault keys and 0o600 Recovery Kit export. */
export function desktopCompanion(): DesktopCompanionBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { companion?: DesktopCompanionBridge } }
  ).lingerDesktop?.companion;
  return typeof candidate?.getSettings === "function" &&
    typeof candidate?.saveRecoveryKit === "function" &&
    typeof candidate?.clearVaultKey === "function"
    ? candidate
    : undefined;
}

export function companionRootQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "companion"] as const;
}

export function companionStatusQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "companion", "status"] as const;
}

export function companionConflictsQueryKey(
  tenantId: string,
  status: "open" | "all" = "open",
) {
  return ["teamhub", tenantId, "companion", "conflicts", status] as const;
}

export function companionSnapshotsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "companion", "snapshots"] as const;
}

export function companionGardensQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "companion", "gardens"] as const;
}

export function companionRelayQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "companion", "relay"] as const;
}

export function companionEntitlementQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "companion", "entitlement"] as const;
}

export function desktopCompanionSettingsQueryKey() {
  return ["desktop", "companion", "settings"] as const;
}

export function invalidateCompanionQueries(
  queryClient: QueryClient,
  tenantId: string,
) {
  return Promise.all([
    queryClient.invalidateQueries({
      queryKey: companionRootQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: desktopCompanionSettingsQueryKey(),
    }),
  ]);
}

export function companionStatusQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: async ({ signal }) =>
      normalizeCompanionStatus(
        await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/companion/status", {
            params: { path: { tenantId } },
            signal,
          }),
        ),
      ),
    queryKey: companionStatusQueryKey(tenantId),
    retry: false,
    staleTime: 5_000,
  });
}

export function companionConflictsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  status: "open" | "all" = "open",
) {
  return queryOptions({
    queryFn: async ({ signal }) => {
      const data = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/companion/conflicts", {
          params: { path: { tenantId }, query: { status } },
          signal,
        }),
      );
      return { ...data, items: normalizeConflictList(data?.items) };
    },
    queryKey: companionConflictsQueryKey(tenantId, status),
    retry: false,
    staleTime: 5_000,
  });
}

export function companionSnapshotsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: async ({ signal }) => {
      const data = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/companion/snapshots", {
          params: { path: { tenantId } },
          signal,
        }),
      );
      return { ...data, items: normalizeSnapshotList(data?.items) };
    },
    queryKey: companionSnapshotsQueryKey(tenantId),
    retry: false,
    staleTime: 10_000,
  });
}

export function companionGardensQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: async ({ signal }) => {
      const data = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/companion/gardens", {
          params: { path: { tenantId } },
          signal,
        }),
      );
      return { ...data, items: normalizeCompanionGardenList(data?.items) };
    },
    queryKey: companionGardensQueryKey(tenantId),
    retry: false,
    staleTime: 10_000,
  });
}

export function desktopCompanionSettingsQueryOptions(
  bridge: DesktopCompanionBridge | undefined,
) {
  return queryOptions({
    enabled: Boolean(bridge),
    queryFn: () => bridge!.getSettings(),
    queryKey: desktopCompanionSettingsQueryKey(),
    retry: false,
    staleTime: 5_000,
  });
}

export function updateCompanionConfig(
  client: TeamHubClient,
  tenantId: string,
  body: CompanionConfigPatch,
) {
  return teamHubData(
    client.api.PATCH("/v0/tenants/{tenantId}/companion/config", {
      body,
      params: { path: { tenantId } },
    }),
  );
}

export function authenticateCompanionCloud(
  client: TeamHubClient,
  tenantId: string,
  body: CompanionAuthRequest,
) {
  return teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/companion/auth", {
      body,
      params: { path: { tenantId } },
    }),
  );
}

export async function initializeCompanionRecoveryPhrase(
  client: TeamHubClient,
  tenantId: string,
  body: CompanionRecoveryPhraseRequest,
) {
  const data = await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/companion/recovery-phrase", {
      body,
      params: { path: { tenantId } },
    }),
  );
  if (body.action === "unlock") return data;
  return { ...data, ...normalizeRecoveryPhrase(data) };
}

export function parseCompanionSecretBlocked(
  candidate: unknown,
  fallbackCode: CompanionSecretBlockedResponse["code"] = "COMPANION_SECRET_SCAN_BLOCKED",
  fallbackMessage = "Action blocked because potential credentials were detected.",
): CompanionSecretBlockedResponse | null {
  if (!candidate || typeof candidate !== "object") return null;
  const obj = candidate as {
    readonly code?: unknown;
    readonly findings?: unknown;
    readonly message?: unknown;
  };
  if (!Array.isArray(obj.findings)) return null;
  const code =
    obj.code === "GARDEN_SECRET_SCAN_BLOCKED" ||
    obj.code === "COMPANION_SECRET_SCAN_BLOCKED"
      ? obj.code
      : fallbackCode;
  return {
    code,
    findings: normalizeSecretFindings(obj.findings) as CompanionSecretFinding[],
    message: typeof obj.message === "string" ? obj.message : fallbackMessage,
  };
}

/**
 * Triggers an incremental E2EE sync pass. Captures HTTP 422 secret-scan
 * responses before TeamHubError strips custom 422 payload bodies.
 */
export async function triggerCompanionSync(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
): Promise<CompanionSyncOutcome> {
  let captured: CompanionSecretBlockedResponse | null = null;
  const captureBlocked: Middleware = {
    async onResponse({ response }) {
      if (response.status === 422) {
        try {
          captured = parseCompanionSecretBlocked(
            await response.clone().json(),
            "COMPANION_SECRET_SCAN_BLOCKED",
          );
        } catch {
          captured = null;
        }
      }
      return undefined;
    },
  };
  try {
    const result = await client.api.POST(
      "/v0/tenants/{tenantId}/companion/sync",
      {
        middleware: [captureBlocked],
        params: { path: { tenantId } },
      },
    );
    if (result.response.status === 422) {
      const blocked =
        captured ??
        parseCompanionSecretBlocked(
          result.error,
          "COMPANION_SECRET_SCAN_BLOCKED",
        );
      if (blocked) return { blocked: true, response: blocked };
    }
    if (!result.data) {
      throw new CompanionPayloadError();
    }
    return {
      blocked: false,
      sync: normalizeCompanionSyncResponse(result.data),
    };
  } catch (error) {
    if (captured) return { blocked: true, response: captured };
    if (error instanceof TeamHubError && error.status === 422) {
      const blocked = parseCompanionSecretBlocked(
        error.details,
        "COMPANION_SECRET_SCAN_BLOCKED",
        error.message,
      );
      if (blocked) return { blocked: true, response: blocked };
    }
    throw error;
  }
}

export function resolveCompanionSyncConflict(
  client: TeamHubClient,
  tenantId: string,
  conflictId: string,
  body: ResolveCompanionSyncConflictRequest,
) {
  return teamHubData(
    client.api.POST(
      "/v0/tenants/{tenantId}/companion/conflicts/{conflictId}/resolve",
      {
        body,
        params: { path: { conflictId, tenantId } },
      },
    ),
  );
}

export async function rollbackCompanionSnapshot(
  client: TeamHubClient,
  tenantId: string,
  snapshotId: string,
) {
  return normalizeRollback(
    await teamHubData(
      client.api.POST(
        "/v0/tenants/{tenantId}/companion/snapshots/{snapshotId}/rollback",
        {
          params: { path: { snapshotId, tenantId } },
        },
      ),
    ),
  );
}

/**
 * Publishes a Public Garden to Companion Cloud or exports a zero-CDN local
 * static bundle. Preserves structured HTTP 422 secret-scan findings.
 */
export async function publishCompanionGarden(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  body: PublishCompanionGardenRequest = { local_only: false },
): Promise<CompanionGardenPublishOutcome> {
  let captured: CompanionSecretBlockedResponse | null = null;
  const captureBlocked: Middleware = {
    async onResponse({ response }) {
      if (response.status === 422) {
        try {
          captured = parseCompanionSecretBlocked(
            await response.clone().json(),
            "GARDEN_SECRET_SCAN_BLOCKED",
          );
        } catch {
          captured = null;
        }
      }
      return undefined;
    },
  };
  try {
    const result = await client.api.POST(
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      {
        body,
        middleware: [captureBlocked],
        params: { path: { tenantId } },
      },
    );
    if (result.response.status === 422) {
      const blocked =
        captured ??
        parseCompanionSecretBlocked(result.error, "GARDEN_SECRET_SCAN_BLOCKED");
      if (blocked) return { blocked: true, response: blocked };
    }
    if (!result.data) {
      throw new CompanionPayloadError();
    }
    return {
      blocked: false,
      garden: normalizePublishCompanionGardenResponse(result.data),
    };
  } catch (error) {
    if (captured) return { blocked: true, response: captured };
    if (error instanceof TeamHubError && error.status === 422) {
      const blocked = parseCompanionSecretBlocked(
        error.details,
        "GARDEN_SECRET_SCAN_BLOCKED",
        error.message,
      );
      if (blocked) return { blocked: true, response: blocked };
    }
    throw error;
  }
}

export function unpublishCompanionGarden(
  client: TeamHubClient,
  tenantId: string,
  slug: string,
) {
  return teamHubDone(
    client.api.DELETE("/v0/tenants/{tenantId}/companion/gardens/{slug}", {
      params: { path: { slug, tenantId } },
    }),
  );
}

export async function bindCompanionGardenCustomDomain(
  client: TeamHubClient,
  tenantId: string,
  slug: string,
  body: CompanionGardenCustomDomainRequest,
) {
  const data = requirePlainRecord(
    await teamHubData(
      client.api.POST(
        "/v0/tenants/{tenantId}/companion/gardens/{slug}/custom-domain",
        {
          body,
          params: { path: { slug, tenantId } },
        },
      ),
    ),
  );
  const responseSlug = safeString(data.slug);
  if (!responseSlug) {
    throw new CompanionPayloadError();
  }
  return {
    ...data,
    cname_target: safeString(data.cname_target),
    domain: safeString(data.domain),
    slug: responseSlug,
    status: safeString(data.status),
    verification_token: safeString(data.verification_token),
  } as CompanionGardenCustomDomainResponse;
}

export async function refreshCompanionRelayStatus(
  client: TeamHubClient,
  tenantId: string,
) {
  const data = await teamHubData(
    client.api.GET("/v0/tenants/{tenantId}/companion/relay", {
      params: { path: { tenantId }, query: { refresh: true } },
    }),
  );
  return normalizeRelay(data) ?? data;
}

export async function refreshCompanionEntitlement(
  client: TeamHubClient,
  tenantId: string,
) {
  return normalizeCompanionEntitlement(
    await teamHubData(
      client.api.GET("/v0/tenants/{tenantId}/companion/entitlement", {
        params: { path: { tenantId }, query: { refresh: true } },
      }),
    ),
  );
}

export async function redeemCompanionEntitlement(
  client: TeamHubClient,
  tenantId: string,
  body: RedeemCompanionEntitlementRequest,
) {
  return normalizeCompanionEntitlement(
    await teamHubData(
      client.api.POST("/v0/tenants/{tenantId}/companion/entitlement/redeem", {
        body,
        params: { path: { tenantId } },
      }),
    ),
  );
}

export function formatCompanionBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

export function shortKeyDigest(value: unknown): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) return "";
  if (trimmed.length <= 20) return trimmed;
  return `${trimmed.slice(0, 10)}…${trimmed.slice(-8)}`;
}

import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { resolveTeamHubBaseUrl } from "./teamhub-base-url";
import { readTeamHubError, TeamHubTransportError } from "./teamhub-error";

type Schemas = components["schemas"];

export type VaultMirrorAssetKind = Schemas["VaultMirrorAssetKind"];
export type VaultMirrorFileSyncStatus = Schemas["VaultMirrorFileSyncStatus"];
export type RecoverySnapshotTrigger = Schemas["RecoverySnapshotTrigger"];
export type RecoverySnapshotScope = Schemas["RecoverySnapshotScope"];
export type VaultMirrorPolicy = Schemas["VaultMirrorPolicy"];
export type VaultMirrorSettingsPatchRequest =
  Schemas["VaultMirrorSettingsPatchRequest"];
export type VaultMirrorRedactionFinding =
  Schemas["VaultMirrorRedactionFinding"];
export type VaultMirrorStatus = Schemas["VaultMirrorStatus"];
export type VaultMirrorSyncResponse = Schemas["VaultMirrorSyncResponse"];
export type VaultMirrorTreeEntry = Schemas["VaultMirrorTreeEntry"];
export type VaultMirrorTreeResponse = Schemas["VaultMirrorTreeResponse"];
export type VaultMirrorDiffLine = Schemas["VaultMirrorDiffLine"];
export type VaultMirrorDiffHunk = Schemas["VaultMirrorDiffHunk"];
export type VaultMirrorFileDetail = Schemas["VaultMirrorFileDetail"];
export type VaultMirrorApplyRequest = Schemas["VaultMirrorApplyRequest"];
export type VaultMirrorApplyResponse = Schemas["VaultMirrorApplyResponse"];
export type VaultMirrorDiscardRequest = Schemas["VaultMirrorDiscardRequest"];
export type VaultMirrorDiscardResponse = Schemas["VaultMirrorDiscardResponse"];
export type RecoverySnapshotEntry = Schemas["RecoverySnapshotEntry"];
export type RecoverySnapshotSummary = Schemas["RecoverySnapshotSummary"];
export type RecoverySnapshotListResponse =
  Schemas["RecoverySnapshotListResponse"];
export type RecoverySnapshotCreateRequest =
  Schemas["RecoverySnapshotCreateRequest"];
export type RecoverySnapshotUpdateRequest =
  Schemas["RecoverySnapshotUpdateRequest"];
export type RecoverySnapshotDetail = Schemas["RecoverySnapshotDetail"];
export type RecoveryFileDiff = Schemas["RecoveryFileDiff"];
export type RecoverySnapshotDiffResponse =
  Schemas["RecoverySnapshotDiffResponse"];
export type RecoverySnapshotRestoreRequest =
  Schemas["RecoverySnapshotRestoreRequest"];
export type RecoverySnapshotRestoreResponse =
  Schemas["RecoverySnapshotRestoreResponse"];

export type VaultMirrorApplyOutcome =
  | { readonly kind: "applied"; readonly response: VaultMirrorApplyResponse }
  | { readonly kind: "conflict"; readonly response: VaultMirrorApplyResponse }
  | {
      readonly kind: "secret_blocked";
      readonly response: VaultMirrorApplyResponse;
    };

export interface VaultMirrorArchiveDownload {
  readonly blob: Blob;
  readonly filename: string;
}

export interface VaultMirrorClient {
  getStatus(tenantId: string, signal?: AbortSignal): Promise<VaultMirrorStatus>;
  updateSettings(
    tenantId: string,
    patch: VaultMirrorSettingsPatchRequest,
  ): Promise<VaultMirrorStatus>;
  syncNow(tenantId: string): Promise<VaultMirrorSyncResponse>;
  getTree(
    tenantId: string,
    options?: { readonly agentId?: string; readonly signal?: AbortSignal },
  ): Promise<VaultMirrorTreeResponse>;
  getFile(
    tenantId: string,
    relativePath: string,
    signal?: AbortSignal,
  ): Promise<VaultMirrorFileDetail>;
  applyEdits(
    tenantId: string,
    request: VaultMirrorApplyRequest,
  ): Promise<VaultMirrorApplyOutcome>;
  discardEdits(
    tenantId: string,
    request: VaultMirrorDiscardRequest,
  ): Promise<VaultMirrorDiscardResponse>;
  downloadArchive(tenantId: string): Promise<VaultMirrorArchiveDownload>;
  listSnapshots(
    tenantId: string,
    options?: {
      readonly agentId?: string;
      readonly trigger?: RecoverySnapshotTrigger;
      readonly cursor?: string;
      readonly limit?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<RecoverySnapshotListResponse>;
  createSnapshot(
    tenantId: string,
    request: RecoverySnapshotCreateRequest,
  ): Promise<RecoverySnapshotDetail>;
  getSnapshot(
    tenantId: string,
    snapshotId: string,
    signal?: AbortSignal,
  ): Promise<RecoverySnapshotDetail>;
  updateSnapshot(
    tenantId: string,
    snapshotId: string,
    patch: RecoverySnapshotUpdateRequest,
  ): Promise<RecoverySnapshotDetail>;
  deleteSnapshot(tenantId: string, snapshotId: string): Promise<void>;
  diffSnapshot(
    tenantId: string,
    snapshotId: string,
    options?: {
      readonly compareTo?: string;
      readonly path?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<RecoverySnapshotDiffResponse>;
  restoreSnapshot(
    tenantId: string,
    snapshotId: string,
    request?: RecoverySnapshotRestoreRequest,
  ): Promise<RecoverySnapshotRestoreResponse>;
}

function parseFilename(disposition: string | null): string {
  if (!disposition) return "linger-vault-mirror.zip";
  const match = /filename="?([^";]+)"?/iu.exec(disposition);
  return match?.[1]?.trim() || "linger-vault-mirror.zip";
}

export function createVaultMirrorClient(options?: {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}): VaultMirrorClient {
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const resolvedBase = new URL(
    options?.baseUrl ?? resolveTeamHubBaseUrl().href,
  );

  function buildUrl(
    pathname: string,
    params?: Record<string, string | number | undefined>,
  ): string {
    const url = new URL(pathname, resolvedBase);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== "") {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  async function requestRaw(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetchImpl(url, {
        ...init,
        credentials: "include",
        headers: {
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new TeamHubTransportError();
    }
  }

  async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
    const response = await requestRaw(url, init);
    if (!response.ok) {
      throw await readTeamHubError(response);
    }
    return (await response.json()) as T;
  }

  const base = (tenantId: string) =>
    `/v0/tenants/${encodeURIComponent(tenantId)}`;

  return {
    getStatus: (tenantId, signal) =>
      requestJson<VaultMirrorStatus>(
        buildUrl(`${base(tenantId)}/vault-mirror/status`),
        { method: "GET", signal },
      ),
    updateSettings: (tenantId, patch) =>
      requestJson<VaultMirrorStatus>(
        buildUrl(`${base(tenantId)}/vault-mirror/settings`),
        { method: "PATCH", body: JSON.stringify(patch) },
      ),
    syncNow: (tenantId) =>
      requestJson<VaultMirrorSyncResponse>(
        buildUrl(`${base(tenantId)}/vault-mirror/sync`),
        { method: "POST" },
      ),
    getTree: (tenantId, opts) =>
      requestJson<VaultMirrorTreeResponse>(
        buildUrl(`${base(tenantId)}/vault-mirror/tree`, {
          agent_id: opts?.agentId,
        }),
        { method: "GET", signal: opts?.signal },
      ),
    getFile: (tenantId, relativePath, signal) =>
      requestJson<VaultMirrorFileDetail>(
        buildUrl(`${base(tenantId)}/vault-mirror/file`, { path: relativePath }),
        { method: "GET", signal },
      ),
    async applyEdits(tenantId, request) {
      const response = await requestRaw(
        buildUrl(`${base(tenantId)}/vault-mirror/apply`),
        { method: "POST", body: JSON.stringify(request) },
      );
      if (response.status === 409) {
        return {
          kind: "conflict",
          response: (await response.json()) as VaultMirrorApplyResponse,
        };
      }
      if (response.status === 422) {
        return {
          kind: "secret_blocked",
          response: (await response.json()) as VaultMirrorApplyResponse,
        };
      }
      if (!response.ok) {
        throw await readTeamHubError(response);
      }
      return {
        kind: "applied",
        response: (await response.json()) as VaultMirrorApplyResponse,
      };
    },
    discardEdits: (tenantId, request) =>
      requestJson<VaultMirrorDiscardResponse>(
        buildUrl(`${base(tenantId)}/vault-mirror/discard`),
        { method: "POST", body: JSON.stringify(request) },
      ),
    async downloadArchive(tenantId) {
      const response = await requestRaw(
        buildUrl(`${base(tenantId)}/vault-mirror/archive`),
        { method: "GET" },
      );
      if (!response.ok) {
        throw await readTeamHubError(response);
      }
      const blob = await response.blob();
      return {
        blob,
        filename: parseFilename(response.headers.get("Content-Disposition")),
      };
    },
    listSnapshots: (tenantId, opts) =>
      requestJson<RecoverySnapshotListResponse>(
        buildUrl(`${base(tenantId)}/recovery/snapshots`, {
          agent_id: opts?.agentId,
          trigger: opts?.trigger,
          cursor: opts?.cursor,
          limit: opts?.limit,
        }),
        { method: "GET", signal: opts?.signal },
      ),
    createSnapshot: (tenantId, request) =>
      requestJson<RecoverySnapshotDetail>(
        buildUrl(`${base(tenantId)}/recovery/snapshots`),
        { method: "POST", body: JSON.stringify(request) },
      ),
    getSnapshot: (tenantId, snapshotId, signal) =>
      requestJson<RecoverySnapshotDetail>(
        buildUrl(
          `${base(tenantId)}/recovery/snapshots/${encodeURIComponent(snapshotId)}`,
        ),
        { method: "GET", signal },
      ),
    updateSnapshot: (tenantId, snapshotId, patch) =>
      requestJson<RecoverySnapshotDetail>(
        buildUrl(
          `${base(tenantId)}/recovery/snapshots/${encodeURIComponent(snapshotId)}`,
        ),
        { method: "PATCH", body: JSON.stringify(patch) },
      ),
    async deleteSnapshot(tenantId, snapshotId) {
      const response = await requestRaw(
        buildUrl(
          `${base(tenantId)}/recovery/snapshots/${encodeURIComponent(snapshotId)}`,
        ),
        { method: "DELETE" },
      );
      if (!response.ok) {
        throw await readTeamHubError(response);
      }
    },
    diffSnapshot: (tenantId, snapshotId, opts) =>
      requestJson<RecoverySnapshotDiffResponse>(
        buildUrl(
          `${base(tenantId)}/recovery/snapshots/${encodeURIComponent(snapshotId)}/diff`,
          { compare_to: opts?.compareTo, path: opts?.path },
        ),
        { method: "GET", signal: opts?.signal },
      ),
    restoreSnapshot: (tenantId, snapshotId, request) =>
      requestJson<RecoverySnapshotRestoreResponse>(
        buildUrl(
          `${base(tenantId)}/recovery/snapshots/${encodeURIComponent(snapshotId)}/restore`,
        ),
        { method: "POST", body: JSON.stringify(request ?? {}) },
      ),
  };
}

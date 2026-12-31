import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

type Schemas = components["schemas"];

export type LocalGatewayProvider = Schemas["LocalGatewayProvider"];
export type LocalGatewayProbeCode = Schemas["LocalGatewayProbeCode"];
export type LocalGatewayPortSource = Schemas["LocalGatewayPortSource"];
export type LocalGatewayFallbackPolicy = Schemas["LocalGatewayFallbackPolicy"];
export type LocalGatewayRuntimeTier = Schemas["LocalGatewayRuntimeTier"];
export type LocalGatewayRuntimeStatus = Schemas["LocalGatewayRuntimeStatus"];
export type LocalGatewayProbe = Schemas["LocalGatewayProbe"];
export type LocalGatewayRuntimeCapability =
  Schemas["LocalGatewayRuntimeCapability"];
export type LocalGatewayInstallDisclosure =
  Schemas["LocalGatewayInstallDisclosure"];
export type LocalGatewayInstallSpec = Schemas["LocalGatewayInstallSpec"];
export type LocalGatewaySnapshot = Schemas["LocalGatewaySnapshot"];
export type LocalGatewayStatus = Schemas["LocalGatewayStatus"];
export type LocalGatewayView = Schemas["LocalGatewayView"];
export type LocalGatewayModel = Schemas["LocalGatewayModel"];
export type LocalGatewayModelList = Schemas["LocalGatewayModelList"];
export type LocalGatewayTakeoverRequest =
  Schemas["LocalGatewayTakeoverRequest"];

export const MAGPIE_GATEWAY_PROVIDER = "extgw-magpie" as const;
export const MAGPIE_PROVIDER_PREFIX = "extgw-magpie/" as const;
export const MAGPIE_ATTRIBUTION_PREFIX = "magpie-lingerx-" as const;

/** S2 visible-tab handshake polling backoff schedule: 2s -> 5s -> 15s. */
export const MAGPIE_HANDSHAKE_BACKOFF_MS = [2_000, 5_000, 15_000] as const;
/** Frontend per-request Abort timeout ceiling (accommodating TeamHub -> daemon 1500ms probe). */
export const MAGPIE_HANDSHAKE_REQUEST_TIMEOUT_MS = 2_500;
/** Hard duration limit for S2 handshake polling (5 minutes). */
export const MAGPIE_HANDSHAKE_MAX_DURATION_MS = 5 * 60_000;
/** Hard attempt limit for S2 handshake polling (<= 45 attempts). */
export const MAGPIE_HANDSHAKE_MAX_ATTEMPTS = 45;

const localGatewayPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway";
const localGatewayModelsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway/models";
const localGatewayTakeoverPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway/takeover";
const localGatewayRestorePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway/restore";

export function tenantLocalGatewayQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-gateway"] as const;
}

export function localGatewayQueryKey(tenantId: string, computerId: string) {
  return [...tenantLocalGatewayQueryKey(tenantId), computerId] as const;
}

export function localGatewayModelsQueryKey(
  tenantId: string,
  computerId: string,
) {
  return [...localGatewayQueryKey(tenantId, computerId), "models"] as const;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asOptionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeGatewayCapabilities(
  raw: unknown,
): LocalGatewayRuntimeCapability[] {
  if (!Array.isArray(raw)) return [];
  const out: LocalGatewayRuntimeCapability[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const runtime = asOptionalTrimmed(item.runtime);
    if (!runtime) continue;
    const status: LocalGatewayRuntimeStatus =
      typeof item.status === "string"
        ? (item.status as LocalGatewayRuntimeStatus)
        : "direct_only";
    const reason = asOptionalTrimmed(item.reason);
    const reasonCode = asOptionalTrimmed(item.reason_code);
    out.push({
      ...(item as unknown as LocalGatewayRuntimeCapability),
      protocol: typeof item.protocol === "string" ? item.protocol : "acp",
      ...(reason ? { reason } : { reason: undefined }),
      ...(reasonCode
        ? { reason_code: reasonCode }
        : { reason_code: undefined }),
      runtime: runtime as LocalGatewayRuntimeCapability["runtime"],
      status,
      taken_over: item.taken_over === true,
      takeover_eligible: item.takeover_eligible === true,
      tier:
        item.tier === "tier1" || item.tier === "tier2" ? item.tier : "tier2",
    });
  }
  return out;
}

export function normalizeGatewayModels(raw: unknown): LocalGatewayModel[] {
  if (!Array.isArray(raw)) return [];
  const out: LocalGatewayModel[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const id = asOptionalTrimmed(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const displayName = asOptionalTrimmed(item.display_name);
    const ownedBy = asOptionalTrimmed(item.owned_by);
    const contextWindow =
      typeof item.context_window === "number" &&
      Number.isFinite(item.context_window) &&
      item.context_window > 0
        ? item.context_window
        : undefined;
    out.push({
      ...(item as unknown as LocalGatewayModel),
      ...(contextWindow !== undefined
        ? { context_window: contextWindow }
        : { context_window: undefined }),
      ...(displayName
        ? { display_name: displayName }
        : { display_name: undefined }),
      id,
      ...(ownedBy ? { owned_by: ownedBy } : { owned_by: undefined }),
    });
  }
  return out;
}

export function normalizeLocalGatewayView(
  view: LocalGatewayView,
): LocalGatewayView {
  if (!isPlainObject(view)) return view;
  if (!isPlainObject(view.status)) return view;
  const rawStatus = view.status as unknown as Record<string, unknown>;
  const capabilities = normalizeGatewayCapabilities(rawStatus.capabilities);
  const takenOverRuntimes = Array.isArray(rawStatus.taken_over_runtimes)
    ? rawStatus.taken_over_runtimes.filter(
        (r): r is string => typeof r === "string" && r.length > 0,
      )
    : [];
  return {
    ...view,
    status: {
      ...view.status,
      capabilities,
      model_count:
        typeof rawStatus.model_count === "number" &&
        Number.isFinite(rawStatus.model_count) &&
        rawStatus.model_count >= 0
          ? rawStatus.model_count
          : 0,
      taken_over_runtimes:
        takenOverRuntimes as LocalGatewayStatus["taken_over_runtimes"],
    },
  };
}

export function normalizeLocalGatewayModelList(
  list: LocalGatewayModelList,
): LocalGatewayModelList {
  if (!isPlainObject(list)) {
    return { models: [] } as unknown as LocalGatewayModelList;
  }
  return {
    ...list,
    models: normalizeGatewayModels((list as { models?: unknown }).models),
  };
}

export async function fetchLocalGatewayStatus(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  options?: { readonly force?: boolean; readonly signal?: AbortSignal },
) {
  const data = await teamHubData(
    client.api.GET(localGatewayPath, {
      params: {
        path: { computerId, tenantId },
        ...(options?.force ? { query: { force: true } } : {}),
      },
      signal: options?.signal,
    }),
  );
  return normalizeLocalGatewayView(data);
}

export async function fetchLocalGatewayModels(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  signal?: AbortSignal,
) {
  const data = await teamHubData(
    client.api.GET(localGatewayModelsPath, {
      params: { path: { computerId, tenantId } },
      signal,
    }),
  );
  return normalizeLocalGatewayModelList(data);
}

export async function takeoverLocalGateway(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body?: LocalGatewayTakeoverRequest,
) {
  const data = await teamHubData(
    client.api.POST(localGatewayTakeoverPath, {
      ...(body ? { body } : {}),
      params: { path: { computerId, tenantId } },
    }),
  );
  return normalizeLocalGatewayView(data);
}

export async function restoreLocalGateway(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  const data = await teamHubData(
    client.api.POST(localGatewayRestorePath, {
      params: { path: { computerId, tenantId } },
    }),
  );
  return normalizeLocalGatewayView(data);
}

/** Reads the Computer's orthogonal Magpie gateway overlay status and capability matrix. */
export function localGatewayQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      fetchLocalGatewayStatus(client, tenantId, computerId, { signal }),
    queryKey: localGatewayQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 30_000,
  });
}

/** Reads the Computer's chat-only Magpie model catalog (without ?kind=all). */
export function localGatewayModelsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      fetchLocalGatewayModels(client, tenantId, computerId, signal),
    queryKey: localGatewayModelsQueryKey(tenantId, computerId),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 60_000,
  });
}

/** Returns the backoff interval for a 0-based S2 handshake polling attempt: 2s -> 5s -> 15s. */
export function handshakeDelayForAttempt(attemptIndex: number): number {
  if (attemptIndex < 3) return MAGPIE_HANDSHAKE_BACKOFF_MS[0];
  if (attemptIndex < 6) return MAGPIE_HANDSHAKE_BACKOFF_MS[1];
  return MAGPIE_HANDSHAKE_BACKOFF_MS[2];
}

const SHORT_AGENT_ID_PATTERN = /^[a-z0-9-]{1,48}$/;

/**
 * Mirrors daemon `localmodels.NormalizeShortAgentID`: converts an opaque actor
 * or agent ID into a compact, PII-free identifier matching `^[a-z0-9-]{1,48}$`.
 */
export function normalizeShortAgentId(raw: string | null | undefined): string {
  const lower = (raw ?? "").trim().toLowerCase();
  if (!lower) return "";
  let out = "";
  let lastDash = true;
  for (let i = 0; i < lower.length && out.length < 48; i += 1) {
    const code = lower.charCodeAt(i);
    const isAlpha = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    if (isAlpha || isDigit) {
      out += lower[i]!;
      lastDash = false;
    } else if (lower[i] === "-" || lower[i] === "_") {
      if (!lastDash) {
        out += "-";
        lastDash = true;
      }
    }
  }
  out = out.replace(/^-+|-+$/g, "");
  if (out.length > 48) {
    out = out.slice(0, 48).replace(/-+$/g, "");
  }
  return SHORT_AGENT_ID_PATTERN.test(out) ? out : "";
}

/** Builds the desensitized per-Agent Magpie attribution ID (`magpie-lingerx-<short-agent-id>`). */
export function formatMagpieAttributionId(
  rawAgentId: string | null | undefined,
): string {
  const shortId = normalizeShortAgentId(rawAgentId) || "agent";
  return `${MAGPIE_ATTRIBUTION_PREFIX}${shortId}`;
}

/** True when a Pi model selector belongs to the isolated `extgw-magpie` provider. */
export function isExternalGatewayPiModel(
  modelId: string | null | undefined,
): boolean {
  const trimmed =
    typeof modelId === "string" ? modelId.trim().toLowerCase() : "";
  return trimmed.startsWith(MAGPIE_PROVIDER_PREFIX);
}

/** Strips the leading `extgw-magpie/` provider prefix from a Pi model ID when present. */
export function stripExternalGatewayPiPrefix(modelId: string): string {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  return trimmed.toLowerCase().startsWith(MAGPIE_PROVIDER_PREFIX)
    ? trimmed.slice(MAGPIE_PROVIDER_PREFIX.length)
    : trimmed;
}

/** True when a Pi model selector points to a direct local oMLX / local library model. */
export function isLocalLibraryPiModel(
  modelId: string | null | undefined,
): boolean {
  const trimmed =
    typeof modelId === "string" ? modelId.trim().toLowerCase() : "";
  return (
    trimmed.startsWith("localmodels-lib-") ||
    trimmed.startsWith("localmodels-library/")
  );
}

/**
 * Conservatively identifies a Magpie route group entry from `LocalGatewayModel`
 * metadata: only when `owned_by` explicitly names `"magpie"` and the ID has no
 * upstream provider slash prefix (`provider/model`). Never guesses when absent.
 */
export function isMagpieRouteGroupModel(
  model: Pick<LocalGatewayModel, "id" | "owned_by"> | null | undefined,
): boolean {
  if (!isPlainObject(model)) return false;
  const owner =
    typeof model.owned_by === "string"
      ? model.owned_by.trim().toLowerCase()
      : "";
  const id = typeof model.id === "string" ? model.id.trim() : "";
  return owner === "magpie" && id.length > 0 && !id.includes("/");
}

/** Counts unambiguously identifiable Magpie route groups in a gateway model catalog. */
export function countMagpieRouteGroups(
  models: readonly Pick<LocalGatewayModel, "id" | "owned_by">[] | undefined,
): number {
  if (!Array.isArray(models) || models.length === 0) return 0;
  let count = 0;
  for (const model of models) {
    if (isMagpieRouteGroupModel(model)) {
      count += 1;
    }
  }
  return count;
}

export type MagpieCardState =
  | "hidden"
  | "not_installed"
  | "waiting_handshake"
  | "stopped"
  | "ready"
  | "taken_over"
  | "switching"
  | "offline";

/**
 * Derives the 7-state Magpie gateway card state (+ `"hidden"` when an older
 * daemon reports `supported: false` or before status loads).
 */
export function deriveMagpieCardState({
  computerOffline,
  isSwitching,
  view,
  waitingHandshake,
}: {
  readonly computerOffline: boolean;
  readonly isSwitching: boolean;
  readonly view: LocalGatewayView | undefined;
  readonly waitingHandshake: boolean;
}): MagpieCardState {
  if (!view || view.supported === false) {
    return "hidden";
  }
  if (computerOffline || !view.online) {
    return "offline";
  }
  const status = view.status;
  if (!status) {
    return "hidden";
  }
  if (isSwitching) {
    return "switching";
  }
  const probeReady = Boolean(status.probe?.ready);
  const probeCode = status.probe?.code;
  if (status.enabled) {
    return probeReady ? "taken_over" : "offline";
  }
  if (probeReady) {
    return "ready";
  }
  if (waitingHandshake) {
    return "waiting_handshake";
  }
  if (probeCode === "not_installed") {
    return "not_installed";
  }
  return "stopped";
}

/**
 * True when Magpie takeover is actively enabled on this Computer.
 */
export function isMagpieActive(view: LocalGatewayView | undefined): boolean {
  if (!view || view.supported === false || !view.status) {
    return false;
  }
  return Boolean(view.status.enabled);
}

/**
 * Returns the set of runtime IDs currently routed through Magpie on this
 * Computer. Empty whenever Magpie takeover is disabled.
 */
export function getTakenOverRuntimes(
  status: LocalGatewayStatus | undefined,
): ReadonlySet<string> {
  if (!status?.enabled) {
    return new Set();
  }
  const rawTakenOver: readonly unknown[] = Array.isArray(
    status.taken_over_runtimes,
  )
    ? status.taken_over_runtimes
    : [];
  const runtimes = new Set<string>(
    rawTakenOver.filter(
      (runtime): runtime is string =>
        typeof runtime === "string" && runtime.length > 0,
    ),
  );
  const capabilities = Array.isArray(status.capabilities)
    ? status.capabilities
    : [];
  for (const capability of capabilities) {
    if (
      capability &&
      typeof capability === "object" &&
      !Array.isArray(capability) &&
      capability.taken_over &&
      typeof capability.runtime === "string" &&
      capability.runtime.length > 0
    ) {
      runtimes.add(capability.runtime);
    }
  }
  return runtimes;
}

/**
 * True when `runtime` is currently routed through Magpie on this Computer.
 */
export function isRuntimeManagedByMagpie(
  status: LocalGatewayStatus | undefined,
  runtime: string | null | undefined,
): boolean {
  return Boolean(runtime && getTakenOverRuntimes(status).has(runtime));
}

/**
 * True when Magpie should be promoted into the top banner below ModelSourceTabs
 * (3-second visibility): detected ready, actively taken over, or taken over on
 * an unreachable/offline gateway. Uninstalled or stopped Magpie stays quiet on
 * the Local tab and appears only in BYOK / Subscription onboarding slots.
 */
export function shouldPromoteMagpieBanner(
  view: LocalGatewayView | undefined,
): boolean {
  if (!view || view.supported === false || !view.status) {
    return false;
  }
  return Boolean(view.status.enabled || view.status.probe?.ready);
}

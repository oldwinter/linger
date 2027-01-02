import { setTimeout as delay } from "node:timers/promises";

import { isRecord } from "@linger/service-kit";
import {
  readBoundedBytes,
  type QuotedRoomMessageCandidate,
} from "@linger/service-kit/channel-bridge";
import type { components } from "@linger/wire-contracts/teamhub-internal/types";

import {
  getNodeAirgapLocalEpoch,
  isNodeAirgapBlockingOutbound,
  isNodeAirgapEnabled,
  setNodeAirgapSyncState,
  syncNodeAirgapState,
} from "../airgap-runtime.js";

export type InternalIMChannelBinding =
  components["schemas"]["InternalIMChannelBinding"];
export type InternalIMChannelStatusReport =
  components["schemas"]["InternalIMChannelStatusReport"];
export type InternalIMChannelStatusReportResponse =
  components["schemas"]["InternalIMChannelStatusReportResponse"];
export type InternalIMChannelInboundRequest =
  components["schemas"]["InternalIMChannelInboundRequest"];
export type InternalIMChannelInboundResponse =
  components["schemas"]["InternalIMChannelInboundResponse"];
export type ChannelRunCommand =
  components["schemas"]["InternalIMChannelRunCommandRequest"];
export type ChannelRunSummary =
  components["schemas"]["InternalIMChannelRunSummary"];
type ChannelRunResponse =
  components["schemas"]["InternalIMChannelRunCommandResponse"];
export type InternalIMChannelDecisionRequest =
  components["schemas"]["InternalIMChannelDecisionRequest"];
export type InternalIMChannelOutboundEvent =
  components["schemas"]["InternalIMChannelOutboundEvent"];
export type InternalIMChannelOutboundPage =
  components["schemas"]["InternalIMChannelOutboundPage"];
export type InternalIMChannelClaimRequest =
  components["schemas"]["InternalIMChannelClaimRequest"];
export type InternalIMChannelClaimResponse =
  components["schemas"]["InternalIMChannelClaimResponse"];
type InternalIMChannelTranscriptionResponse =
  components["schemas"]["InternalIMChannelTranscriptionResponse"];

export type DecisionOpenState = "open" | "closed" | "error";
export type BindingActiveState = "active" | "revoked" | "error";
export interface EnabledBindingsSnapshot {
  readonly bindings: readonly InternalIMChannelBinding[];
  readonly epoch?: number;
  readonly instanceId?: string;
}
export type DecisionSubmitOutcome =
  | "ok"
  | "conflict"
  | "not_found"
  | "forbidden"
  | "invalid"
  | "error";

export interface DownloadedChannelDocument {
  readonly bytes: Uint8Array;
  readonly filename?: string;
  readonly mediaType?: string;
}

export interface ChannelAttachmentUploadInput {
  readonly idempotencyKey: string;
  readonly filename: string;
  readonly mediaType?: string;
  readonly bytes: Uint8Array;
}

export type ChannelTeamHubCallResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly retryable: boolean;
      readonly idempotencyConflict?: boolean;
    };

export interface StatusReportRuntimeState {
  readonly runtimeStatus: components["schemas"]["IMChannelRuntimeStatus"];
  readonly errorCode?: string;
  readonly cooldownUntil?: string;
}

export type StatusReportOutcome =
  | {
      readonly ok: true;
      readonly runtimeCleared?: boolean;
      readonly runtimeState?: StatusReportRuntimeState;
      readonly cardStateAuthoritative?: boolean;
      readonly pendingCard?: Record<string, unknown> | undefined;
      readonly activeCardRef?: Record<string, unknown> | undefined;
    }
  | {
      readonly ok: false;
      readonly reason: "conflict" | "not_found" | "invalid" | "uncertain";
      readonly status: number;
      readonly runtimeCleared?: boolean;
      readonly runtimeState?: StatusReportRuntimeState;
    };

export function isRetryableTeamHubStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

export interface ChannelsTeamHubClient {
  listEnabledBindings(
    signal?: AbortSignal,
  ): Promise<readonly InternalIMChannelBinding[] | undefined>;
  /** Lists enabled bindings alongside TeamHub's monotonic binding lifecycle epoch. */
  listEnabledBindingsSnapshot?(
    signal?: AbortSignal,
  ): Promise<EnabledBindingsSnapshot | undefined>;
  /** Synchronously verifies that bindingId is still enabled and has not been revoked or rotated. */
  verifyBindingActive?(
    bindingId: string,
    signal?: AbortSignal,
  ): Promise<BindingActiveState>;
  /** Queries TeamHub for its authoritative Air-Gapped Mode state (undefined when unreachable). */
  fetchAirgapState?(): Promise<boolean | undefined>;
  reportStatus(
    bindingId: string,
    report: InternalIMChannelStatusReport,
  ): Promise<boolean>;
  /** Detailed variant distinguishing definitive 409/404/400 rejections from uncertain transport/5xx failures. */
  reportStatusDetailed?(
    bindingId: string,
    report: InternalIMChannelStatusReport,
    signal?: AbortSignal,
  ): Promise<StatusReportOutcome>;
  ingestInbound(
    bindingId: string,
    request: InternalIMChannelInboundRequest,
  ): Promise<ChannelTeamHubCallResult<InternalIMChannelInboundResponse>>;
  runCommand?(
    bindingId: string,
    request: ChannelRunCommand,
    signal: AbortSignal,
  ): Promise<ChannelTeamHubCallResult<ChannelRunResponse>>;
  claimPairing?(
    bindingId: string,
    request: InternalIMChannelClaimRequest,
  ): Promise<ChannelTeamHubCallResult<InternalIMChannelClaimResponse>>;
  checkDecisionOpen?(
    bindingId: string,
    decisionId: string,
    signal?: AbortSignal,
  ): Promise<DecisionOpenState>;
  decideCard?(
    bindingId: string,
    decisionId: string,
    request: InternalIMChannelDecisionRequest,
    signal?: AbortSignal,
  ): Promise<DecisionSubmitOutcome>;
  listRecentMessages?(
    bindingId: string,
    limit?: number,
  ): Promise<readonly QuotedRoomMessageCandidate[] | undefined>;
  listOutbound(
    bindingId: string,
    afterSeq: number,
    limit?: number,
  ): Promise<InternalIMChannelOutboundPage | undefined>;
  downloadDocument?(
    bindingId: string,
    documentId: string,
    maxBytes?: number,
    signal?: AbortSignal,
  ): Promise<DownloadedChannelDocument | undefined>;
  uploadAttachment?(
    bindingId: string,
    input: ChannelAttachmentUploadInput,
  ): Promise<ChannelTeamHubCallResult<string>>;
  /** The spoken words of an uploaded voice message. */
  transcribeAttachment?(
    bindingId: string,
    uploadId: string,
  ): Promise<ChannelTeamHubCallResult<string>>;
}

export interface HttpChannelsTeamHubOptions {
  readonly baseUrl: string;
  readonly credential: string;
  readonly fetchImpl?: typeof fetch;
}

const REQUEST_TIMEOUT_MS = 10_000;
const MEDIA_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const RENDER_RETRY_ATTEMPTS = 8;
const RENDER_RETRY_MS = 1_500;
const MAX_TRACKED_BINDING_SEQS = 10_000;
const MAX_RETIRED_CHANNELS_INSTANCES = 64;

function parseNonEmptyHeader(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parsePositiveIntHeader(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return undefined;
  return parsed;
}

function parseDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(header);
  if (star?.[1]) {
    try {
      const decoded = decodeURIComponent(star[1].trim());
      if (decoded) return decoded;
    } catch {
      // Fall through to plain filename parameter.
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i.exec(header);
  return (plain?.[1] ?? plain?.[2])?.trim() || undefined;
}

/** Calls TeamHub's teamhub-internal IM channel routes using the shared internal bearer token. */
export class HttpChannelsTeamHubClient implements ChannelsTeamHubClient {
  readonly #baseUrl: string;
  readonly #credential: string;
  readonly #fetchImpl: typeof fetch;
  #requestSeq = 0;
  #channelsInstanceId: string | undefined;
  readonly #retiredChannelsInstanceIds = new Set<string>();
  #channelsEpoch = 0;
  #latestAppliedSnapshotSeq = 0;
  #lastSnapshotBindings: Set<string> | undefined;
  readonly #latestAppliedBindingSeq = new Map<string, number>();

  constructor(options: HttpChannelsTeamHubOptions) {
    this.#baseUrl = options.baseUrl;
    this.#credential = options.credential;
    this.#fetchImpl = options.fetchImpl ?? fetch;
  }

  #retireChannelsInstance(id: string | undefined): void {
    if (!id) return;
    this.#retiredChannelsInstanceIds.delete(id);
    this.#retiredChannelsInstanceIds.add(id);
    while (
      this.#retiredChannelsInstanceIds.size > MAX_RETIRED_CHANNELS_INSTANCES
    ) {
      const oldest = this.#retiredChannelsInstanceIds.values().next().value;
      if (oldest === undefined) break;
      this.#retiredChannelsInstanceIds.delete(oldest);
    }
  }

  #recordBindingSeq(bindingId: string, reqSeq: number): void {
    const prev = this.#latestAppliedBindingSeq.get(bindingId) ?? 0;
    if (reqSeq <= prev) return;
    this.#latestAppliedBindingSeq.delete(bindingId);
    this.#latestAppliedBindingSeq.set(bindingId, reqSeq);
    while (this.#latestAppliedBindingSeq.size > MAX_TRACKED_BINDING_SEQS) {
      const oldest = this.#latestAppliedBindingSeq.keys().next().value;
      if (oldest === undefined) break;
      this.#latestAppliedBindingSeq.delete(oldest);
    }
  }

  #validateAndAdvanceChannelsState(
    reqSeq: number,
    instanceId: string | undefined,
    epoch: number | undefined,
  ): "ok" | "stale" {
    if (instanceId !== undefined) {
      if (this.#retiredChannelsInstanceIds.has(instanceId)) {
        return "stale";
      }
      if (
        this.#channelsInstanceId !== undefined &&
        instanceId !== this.#channelsInstanceId
      ) {
        if (reqSeq < this.#latestAppliedSnapshotSeq) {
          return "stale";
        }
        this.#retireChannelsInstance(this.#channelsInstanceId);
        this.#channelsInstanceId = instanceId;
        this.#channelsEpoch = epoch ?? 0;
        return "ok";
      }
      if (this.#channelsInstanceId === undefined) {
        this.#channelsInstanceId = instanceId;
      }
    }
    if (epoch !== undefined && epoch < this.#channelsEpoch) {
      return "stale";
    }
    if (epoch !== undefined && epoch > this.#channelsEpoch) {
      this.#channelsEpoch = epoch;
    }
    return "ok";
  }

  async listEnabledBindings(
    signal?: AbortSignal,
  ): Promise<readonly InternalIMChannelBinding[] | undefined> {
    const snap = await this.listEnabledBindingsSnapshot(signal);
    return snap?.bindings;
  }

  async listEnabledBindingsSnapshot(
    signal?: AbortSignal,
  ): Promise<EnabledBindingsSnapshot | undefined> {
    const reqSeq = ++this.#requestSeq;
    const requestStartEpoch = getNodeAirgapLocalEpoch();
    const res = await this.#request(
      "/internal/v1/channels/bindings",
      {
        method: "GET",
      },
      REQUEST_TIMEOUT_MS,
      signal,
    );
    if (!res) {
      setNodeAirgapSyncState("failed");
      return undefined;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      setNodeAirgapSyncState("failed");
      return undefined;
    }
    const airgapResult = this.#syncAirgapFromHeader(res, requestStartEpoch);
    if (airgapResult.status === "invalid") {
      await res.body?.cancel().catch(() => undefined);
      setNodeAirgapSyncState("failed");
      return undefined;
    }
    if (airgapResult.status === "stale") {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const rawEpoch = parseNonEmptyHeader(
      res.headers.get("x-linger-channels-epoch"),
    );
    const epoch =
      rawEpoch !== undefined ? parsePositiveIntHeader(rawEpoch) : undefined;
    if (rawEpoch !== undefined && epoch === undefined) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const instanceId = parseNonEmptyHeader(
      res.headers.get("x-linger-channels-instance"),
    );
    if (reqSeq < this.#latestAppliedSnapshotSeq) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    if (
      this.#validateAndAdvanceChannelsState(reqSeq, instanceId, epoch) ===
      "stale"
    ) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    try {
      const body = (await res.json()) as {
        bindings?: InternalIMChannelBinding[];
      };
      const bindings = Array.isArray(body.bindings) ? body.bindings : [];
      this.#latestAppliedSnapshotSeq = reqSeq;
      this.#lastSnapshotBindings = new Set(
        bindings.filter((b) => b.enabled).map((b) => b.id),
      );
      return {
        bindings,
        ...(epoch !== undefined ? { epoch } : {}),
        ...(instanceId ? { instanceId } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async verifyBindingActive(
    bindingId: string,
    signal?: AbortSignal,
  ): Promise<BindingActiveState> {
    const reqSeq = ++this.#requestSeq;
    const requestStartEpoch = getNodeAirgapLocalEpoch();
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/active`,
      { method: "GET" },
      REQUEST_TIMEOUT_MS,
      signal,
    );
    if (!res) return "error";
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      this.#recordBindingSeq(bindingId, reqSeq);
      return "revoked";
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return "error";
    }
    const airgapResult = this.#syncAirgapFromHeader(res, requestStartEpoch);
    if (airgapResult.status === "invalid") {
      await res.body?.cancel().catch(() => undefined);
      setNodeAirgapSyncState("failed");
      return "error";
    }
    if (airgapResult.status === "stale" || isNodeAirgapBlockingOutbound()) {
      await res.body?.cancel().catch(() => undefined);
      return "error";
    }
    const rawHeaderEpoch = parseNonEmptyHeader(
      res.headers.get("x-linger-channels-epoch"),
    );
    const headerEpoch =
      rawHeaderEpoch !== undefined
        ? parsePositiveIntHeader(rawHeaderEpoch)
        : undefined;
    if (rawHeaderEpoch !== undefined && headerEpoch === undefined) {
      await res.body?.cancel().catch(() => undefined);
      return "error";
    }
    const instanceId = parseNonEmptyHeader(
      res.headers.get("x-linger-channels-instance"),
    );
    try {
      const body = (await res.json()) as {
        active?: boolean;
        binding_id?: string;
        epoch?: number;
      };
      if (signal?.aborted) {
        return "error";
      }
      const bodyEpoch =
        typeof body.epoch === "number" &&
        Number.isSafeInteger(body.epoch) &&
        body.epoch >= 1
          ? body.epoch
          : undefined;
      if (
        headerEpoch !== undefined &&
        bodyEpoch !== undefined &&
        headerEpoch !== bodyEpoch
      ) {
        return "error";
      }
      const effectiveEpoch = headerEpoch ?? bodyEpoch;
      const latestBindingSeq =
        this.#latestAppliedBindingSeq.get(bindingId) ?? 0;
      if (reqSeq < latestBindingSeq) {
        return "error";
      }
      if (
        reqSeq < this.#latestAppliedSnapshotSeq &&
        this.#lastSnapshotBindings &&
        !this.#lastSnapshotBindings.has(bindingId)
      ) {
        return "error";
      }
      if (body.active !== true || body.binding_id !== bindingId) {
        this.#recordBindingSeq(bindingId, reqSeq);
        return "revoked";
      }
      if (
        this.#validateAndAdvanceChannelsState(
          reqSeq,
          instanceId,
          effectiveEpoch,
        ) === "stale"
      ) {
        return "error";
      }
      this.#recordBindingSeq(bindingId, reqSeq);
      return "active";
    } catch {
      return "error";
    }
  }

  async fetchAirgapState(): Promise<boolean | undefined> {
    const requestStartEpoch = getNodeAirgapLocalEpoch();
    const res = await this.#request("/internal/v1/channels/bindings", {
      method: "GET",
    });
    if (!res) {
      setNodeAirgapSyncState("failed");
      return undefined;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      setNodeAirgapSyncState("failed");
      return undefined;
    }
    const synced = this.#syncAirgapFromHeader(res, requestStartEpoch);
    await res.body?.cancel().catch(() => undefined);
    if (synced.status === "applied") {
      return synced.enabled;
    }
    if (synced.status === "stale") {
      return isNodeAirgapEnabled();
    }
    setNodeAirgapSyncState("failed");
    return undefined;
  }

  #syncAirgapFromHeader(
    res: Response,
    requestStartEpoch: number,
  ):
    | { readonly status: "applied"; readonly enabled: boolean }
    | { readonly status: "stale" }
    | { readonly status: "absent" }
    | { readonly status: "invalid" } {
    const rawEnabled = res.headers.get("x-linger-airgap-enabled")?.trim();
    const rawGeneration = res.headers.get("x-linger-airgap-generation")?.trim();
    const rawInstance = parseNonEmptyHeader(
      res.headers.get("x-linger-airgap-instance"),
    );
    if (!rawEnabled) {
      return rawGeneration || rawInstance
        ? { status: "invalid" }
        : { status: "absent" };
    }
    if (rawEnabled !== "true" && rawEnabled !== "false") {
      return { status: "invalid" };
    }
    let generation: number | undefined;
    if (rawGeneration !== undefined && rawGeneration !== "") {
      generation = parsePositiveIntHeader(rawGeneration);
      if (generation === undefined) {
        return { status: "invalid" };
      }
    }
    const enabled = rawEnabled === "true";
    const applied = syncNodeAirgapState({
      enabled,
      source: "teamhub-sync",
      ...(generation !== undefined ? { generation } : {}),
      ...(rawInstance ? { instanceId: rawInstance } : {}),
      requestStartEpoch,
    });
    return applied ? { status: "applied", enabled } : { status: "stale" };
  }

  async reportStatus(
    bindingId: string,
    report: InternalIMChannelStatusReport,
  ): Promise<boolean> {
    const outcome = await this.reportStatusDetailed(bindingId, report);
    return outcome.ok;
  }

  async reportStatusDetailed(
    bindingId: string,
    report: InternalIMChannelStatusReport,
    signal?: AbortSignal,
  ): Promise<StatusReportOutcome> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/status`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(report),
      },
      REQUEST_TIMEOUT_MS,
      signal,
    );
    if (!res) {
      return { ok: false, reason: "uncertain", status: 0 };
    }
    if (res.ok) {
      if (res.status === 204) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: true };
      }
      try {
        const body =
          (await res.json()) as Partial<InternalIMChannelStatusReportResponse>;
        const runtimeStatus =
          typeof body.runtime_status === "string"
            ? body.runtime_status
            : undefined;
        const runtimeState: StatusReportRuntimeState | undefined = runtimeStatus
          ? {
              runtimeStatus,
              ...(typeof body.runtime_error_code === "string" &&
              body.runtime_error_code.trim()
                ? { errorCode: body.runtime_error_code.trim() }
                : {}),
              ...(typeof body.cooldown_until === "string" &&
              body.cooldown_until.trim()
                ? { cooldownUntil: body.cooldown_until.trim() }
                : {}),
            }
          : undefined;
        const cardStateAuthoritative = body.card_state_authoritative === true;
        const pendingCard = isRecord(body.pending_card)
          ? body.pending_card
          : undefined;
        const activeCardRef = isRecord(body.active_card_ref)
          ? body.active_card_ref
          : undefined;
        return {
          ok: true,
          ...(typeof body.runtime_cleared === "boolean"
            ? { runtimeCleared: body.runtime_cleared }
            : {}),
          ...(runtimeState ? { runtimeState } : {}),
          ...(cardStateAuthoritative
            ? {
                cardStateAuthoritative: true,
                ...(pendingCard ? { pendingCard } : {}),
                ...(activeCardRef ? { activeCardRef } : {}),
              }
            : {}),
        };
      } catch {
        return { ok: true };
      }
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 409) {
      return { ok: false, reason: "conflict", status: 409 };
    }
    if (res.status === 404) {
      return { ok: false, reason: "not_found", status: 404 };
    }
    if (res.status === 400) {
      return { ok: false, reason: "invalid", status: 400 };
    }
    return { ok: false, reason: "uncertain", status: res.status };
  }

  async ingestInbound(
    bindingId: string,
    request: InternalIMChannelInboundRequest,
  ): Promise<ChannelTeamHubCallResult<InternalIMChannelInboundResponse>> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/inbound`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    if (!res) return { ok: false, status: 0, retryable: true };
    if (!res.ok) {
      if (res.status === 409) {
        try {
          const body = await readBoundedBytes(res, 8192);
          const envelope = body
            ? (JSON.parse(new TextDecoder().decode(body)) as {
                error?: { code?: unknown };
              })
            : undefined;
          if (envelope?.error?.code === "IDEMPOTENCY_KEY_REUSED")
            return {
              ok: false,
              status: 409,
              retryable: false,
              idempotencyConflict: true,
            };
        } catch {
          /* An unreadable conflict must not advance the cursor. */
        }
      } else await res.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: res.status,
        retryable: isRetryableTeamHubStatus(res.status),
      };
    }
    try {
      const value = (await res.json()) as InternalIMChannelInboundResponse;
      return { ok: true, value };
    } catch {
      return { ok: false, status: res.status, retryable: true };
    }
  }

  async runCommand(
    bindingId: string,
    request: ChannelRunCommand,
    signal: AbortSignal,
  ): Promise<ChannelTeamHubCallResult<ChannelRunResponse>> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/run-command`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
      REQUEST_TIMEOUT_MS,
      signal,
    );
    if (!res?.ok) {
      await res?.body?.cancel().catch(() => undefined);
      const status = res?.status ?? 0;
      return { ok: false, status, retryable: isRetryableTeamHubStatus(status) };
    }
    const value = (await res.json().catch(() => undefined)) as
      | ChannelRunResponse
      | undefined;
    if (!Array.isArray(value?.runs))
      return { ok: false, status: res.status, retryable: false };
    return { ok: true, value };
  }

  async claimPairing(
    bindingId: string,
    request: InternalIMChannelClaimRequest,
  ): Promise<ChannelTeamHubCallResult<InternalIMChannelClaimResponse>> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    if (!res) return { ok: false, status: 0, retryable: true };
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: res.status,
        retryable: isRetryableTeamHubStatus(res.status),
      };
    }
    try {
      const value = (await res.json()) as InternalIMChannelClaimResponse;
      return { ok: true, value };
    } catch {
      return { ok: false, status: res.status, retryable: true };
    }
  }

  async checkDecisionOpen(
    bindingId: string,
    decisionId: string,
    signal?: AbortSignal,
  ): Promise<DecisionOpenState> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/decisions/${encodeURIComponent(decisionId)}`,
      { method: "GET" },
      REQUEST_TIMEOUT_MS,
      signal,
    );
    if (!res) return "error";
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return "closed";
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return "error";
    }
    try {
      const body = (await res.json()) as { open?: boolean };
      return body.open === true ? "open" : "closed";
    } catch {
      return "error";
    }
  }

  async decideCard(
    bindingId: string,
    decisionId: string,
    request: InternalIMChannelDecisionRequest,
    signal?: AbortSignal,
  ): Promise<DecisionSubmitOutcome> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/decisions/${encodeURIComponent(decisionId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      },
      REQUEST_TIMEOUT_MS,
      signal,
    );
    if (!res) return "error";
    await res.body?.cancel().catch(() => undefined);
    if (res.ok) return "ok";
    if (res.status === 409) return "conflict";
    if (res.status === 404) return "not_found";
    if (res.status === 403) return "forbidden";
    if (res.status === 400) return "invalid";
    return "error";
  }

  async listRecentMessages(
    bindingId: string,
    limit = 50,
  ): Promise<readonly QuotedRoomMessageCandidate[] | undefined> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/messages?limit=${encodeURIComponent(String(limit))}`,
      { method: "GET" },
    );
    if (!res) return undefined;
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    try {
      const body = (await res.json()) as {
        items?: Array<{
          id?: string;
          raw_message?: string;
          attachment_filenames?: string[];
        }>;
      };
      if (!Array.isArray(body.items)) return [];
      return body.items
        .filter(
          (
            item,
          ): item is {
            id: string;
            raw_message: string;
            attachment_filenames?: string[];
          } =>
            typeof item?.id === "string" &&
            typeof item?.raw_message === "string",
        )
        .map((item) => ({
          id: item.id,
          rawMessage: item.raw_message,
          ...(Array.isArray(item.attachment_filenames) &&
          item.attachment_filenames.length > 0
            ? { attachmentFilenames: item.attachment_filenames }
            : {}),
        }));
    } catch {
      return undefined;
    }
  }

  async listOutbound(
    bindingId: string,
    afterSeq: number,
    limit = 50,
  ): Promise<InternalIMChannelOutboundPage | undefined> {
    const requestStartEpoch = getNodeAirgapLocalEpoch();
    const path = `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/outbound?after_seq=${encodeURIComponent(String(afterSeq))}&limit=${encodeURIComponent(String(limit))}`;
    const res = await this.#request(path, { method: "GET" });
    if (!res) return undefined;
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const airgapResult = this.#syncAirgapFromHeader(res, requestStartEpoch);
    if (airgapResult.status === "invalid") {
      await res.body?.cancel().catch(() => undefined);
      setNodeAirgapSyncState("failed");
      return undefined;
    }
    if (airgapResult.status === "stale" || isNodeAirgapBlockingOutbound()) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    try {
      return (await res.json()) as InternalIMChannelOutboundPage;
    } catch {
      return undefined;
    }
  }

  async downloadDocument(
    bindingId: string,
    documentId: string,
    maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
    signal?: AbortSignal,
  ): Promise<DownloadedChannelDocument | undefined> {
    const path = `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/documents/${encodeURIComponent(documentId)}`;
    for (let attempt = 0; attempt <= RENDER_RETRY_ATTEMPTS; attempt += 1) {
      if (signal?.aborted) return undefined;
      const res = await this.#request(
        path,
        { method: "GET" },
        MEDIA_TIMEOUT_MS,
        signal,
      );
      if (!res) return undefined;
      if (res.status === 202) {
        await res.body?.cancel().catch(() => undefined);
        if (attempt === RENDER_RETRY_ATTEMPTS || signal?.aborted) {
          return undefined;
        }
        try {
          await delay(RENDER_RETRY_MS, undefined, signal ? { signal } : {});
        } catch {
          return undefined;
        }
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return undefined;
      }
      let bytes: Uint8Array | undefined;
      try {
        bytes = await readBoundedBytes(res, maxBytes);
      } catch {
        return undefined;
      }
      if (!bytes) return undefined;
      const mediaType =
        res.headers.get("content-type")?.split(";")[0]?.trim() || undefined;
      const filename = parseDispositionFilename(
        res.headers.get("content-disposition"),
      );
      return {
        bytes,
        ...(filename ? { filename } : {}),
        ...(mediaType ? { mediaType } : {}),
      };
    }
    return undefined;
  }

  async uploadAttachment(
    bindingId: string,
    input: ChannelAttachmentUploadInput,
  ): Promise<ChannelTeamHubCallResult<string>> {
    const form = new FormData();
    form.set("filename", input.filename);
    if (input.mediaType) form.set("media_type", input.mediaType);
    const bytes = new Uint8Array(input.bytes.byteLength);
    bytes.set(input.bytes);
    form.set(
      "content",
      new Blob([bytes], {
        type: input.mediaType || "application/octet-stream",
      }),
      input.filename,
    );
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/attachments`,
      {
        method: "POST",
        headers: { "idempotency-key": input.idempotencyKey },
        body: form,
      },
      MEDIA_TIMEOUT_MS,
    );
    if (!res) return { ok: false, status: 0, retryable: true };
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: res.status,
        retryable: isRetryableTeamHubStatus(res.status),
      };
    }
    try {
      const body = (await res.json()) as { id?: string };
      return body.id
        ? { ok: true, value: body.id }
        : { ok: false, status: res.status, retryable: true };
    } catch {
      return { ok: false, status: res.status, retryable: true };
    }
  }

  async transcribeAttachment(
    bindingId: string,
    uploadId: string,
  ): Promise<ChannelTeamHubCallResult<string>> {
    const res = await this.#request(
      `/internal/v1/channels/bindings/${encodeURIComponent(bindingId)}/attachments/${encodeURIComponent(uploadId)}/transcription`,
      { method: "POST" },
      MEDIA_TIMEOUT_MS,
    );
    if (!res) return { ok: false, status: 0, retryable: true };
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: res.status,
        retryable: isRetryableTeamHubStatus(res.status),
      };
    }
    try {
      const body = (await res.json()) as InternalIMChannelTranscriptionResponse;
      return { ok: true, value: body.text };
    } catch {
      return { ok: false, status: res.status, retryable: true };
    }
  }

  async #request(
    path: string,
    init: RequestInit,
    timeoutMs = REQUEST_TIMEOUT_MS,
    callerSignal?: AbortSignal,
  ): Promise<Response | undefined> {
    if (callerSignal?.aborted) return undefined;
    try {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${this.#credential}`);
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = callerSignal
        ? AbortSignal.any([timeoutSignal, callerSignal])
        : timeoutSignal;
      return await this.#fetchImpl(new URL(path, this.#baseUrl), {
        ...init,
        headers,
        signal,
      });
    } catch {
      return undefined;
    }
  }
}

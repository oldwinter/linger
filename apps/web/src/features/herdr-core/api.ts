import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";

import type {
  DesktopHerdrCoreApi,
  DesktopHerdrCoreBridgeInfo,
  HerdrCoreArchiveConversationQuery,
  HerdrCoreArchiveCreateRequest,
  HerdrCoreArchiveCreateResponse,
  HerdrCoreArchiveDeleteResponse,
  HerdrCoreArchiveListResponse,
  HerdrCoreArchiveReopenRequest,
  HerdrCoreArchiveReopenResponse,
  HerdrCoreBranchRequest,
  HerdrCoreBranchResponse,
  HerdrCoreConversationAgentV2,
  HerdrCoreConversationItem,
  HerdrCoreConversationPageResponse,
  HerdrCoreConversationPendingSubagent,
  HerdrCoreConversationQuery,
  HerdrCoreConversationQueuedMessage,
  HerdrCoreConversationSettings,
  HerdrCoreConversationStreamHandlers,
  HerdrCoreConversationStreamMessage,
  HerdrCoreConversationTodo,
  HerdrCoreDocResponse,
  HerdrCoreEventsHandlers,
  HerdrCoreEventStreamMessage,
  HerdrCoreInterruptRequest,
  HerdrCoreInterruptResponse,
  HerdrCoreKeysRequest,
  HerdrCoreLandedQuery,
  HerdrCoreLandedResponse,
  HerdrCoreLaunchRequest,
  HerdrCoreLoginSession,
  HerdrCoreMachine,
  HerdrCoreMachinesResponse,
  HerdrCoreModelsQuery,
  HerdrCoreModelsResponse,
  HerdrCoreMutesPinsResponse,
  HerdrCoreMutesUpdateRequest,
  HerdrCorePermissionModeRequest,
  HerdrCorePermissionModeResponse,
  HerdrCorePinsUpdateRequest,
  HerdrCorePtyUsage,
  HerdrCorePutRequest,
  HerdrCorePutResponse,
  HerdrCoreReadResponse,
  HerdrCoreRecapQuery,
  HerdrCoreRecapRequest,
  HerdrCoreRecapResponse,
  HerdrCoreRepliesRequest,
  HerdrCoreRepliesResponse,
  HerdrCoreRewindPointsQuery,
  HerdrCoreRewindPointsResponse,
  HerdrCoreRewindPreviewQuery,
  HerdrCoreRewindPreviewResponse,
  HerdrCoreRewindRequest,
  HerdrCoreRewindResponse,
  HerdrCoreScheduledSendDeleteQuery,
  HerdrCoreScheduledSendDeleteResponse,
  HerdrCoreScheduledSendListQuery,
  HerdrCoreScheduledSendListResponse,
  HerdrCoreScheduledSendPutRequest,
  HerdrCoreScheduledSendPutResponse,
  HerdrCoreScheduleResumeDeleteResponse,
  HerdrCoreScheduleResumeRequest,
  HerdrCoreScheduleResumeResponse,
  HerdrCoreSearchQuery,
  HerdrCoreSearchResponse,
  HerdrCoreSendRequest,
  HerdrCoreSendResponse,
  HerdrCoreSessionRepairResponse,
  HerdrCoreSleepSettings,
  HerdrCoreSleepSettingsUpdateRequest,
  HerdrCoreStatusResponse,
  HerdrCoreSubagentConversationQuery,
  HerdrCoreTemplate,
  HerdrCoreTemplatesResponse,
  HerdrCoreTerminal,
  HerdrCoreTerminalResponse,
  HerdrCoreTerminalsQuery,
  HerdrCoreTerminalsResponse,
  HerdrCoreTransportMode,
  HerdrCoreWorktreeCreateRequest,
  HerdrCoreWorktreeCreateResponse,
  HerdrCoreWorktreeFileQuery,
  HerdrCoreWorktreeFileResponse,
  HerdrCoreWorktreeListResponse,
  HerdrCoreWorktreePruneResponse,
  HerdrCoreWorktreeRemoveRequest,
  HerdrCoreWorktreeRemoveResponse,
  HerdrCoreWorktreeStatusQuery,
  HerdrCoreWorktreeStatusResponse,
  HerdrCoreWorktreeTreeQuery,
  HerdrCoreWorktreeTreeResponse,
} from "./types";

export const VALID_HERDR_IMAGE_NAME_RE =
  /^[0-9a-f]{32}\.(png|jpg|jpeg|webp|gif)$/u;

export const VALID_HERDR_TOOL_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u;

export const VALID_HERDR_ARCHIVE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u;

export type HerdrCoreApiErrorKind =
  | "not_implemented"
  | "not_installed"
  | "unavailable"
  | "offline"
  | "blocked"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "payload_too_large"
  | "error";

export class HerdrCoreApiError extends Error {
  readonly status: number;
  readonly kind: HerdrCoreApiErrorKind;
  readonly code?: string;
  readonly retryAfterSeconds?: number;

  constructor(options: {
    readonly status: number;
    readonly kind: HerdrCoreApiErrorKind;
    readonly message: string;
    readonly code?: string;
    readonly retryAfterSeconds?: number;
  }) {
    super(options.message);
    this.name = "HerdrCoreApiError";
    this.status = options.status;
    this.kind = options.kind;
    this.code = options.code;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export interface HerdrCoreClientOptions {
  readonly computerId: string;
  readonly baseOrigin?: string;
  readonly directBridge?: DesktopHerdrCoreBridgeInfo | null;
  readonly teamHubApi?: TeamHubApi;
  readonly fetchImpl?: typeof fetch;
}

export interface HerdrCoreClient {
  readonly computerId: string;
  readonly transportMode: HerdrCoreTransportMode;
  readonly directBridge: DesktopHerdrCoreBridgeInfo | null;
  getStatus(signal?: AbortSignal): Promise<HerdrCoreStatusResponse>;
  repairSession?(signal?: AbortSignal): Promise<HerdrCoreSessionRepairResponse>;
  listTerminals(
    query?: HerdrCoreTerminalsQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreTerminalsResponse>;
  getTerminal(
    address: string,
    signal?: AbortSignal,
  ): Promise<HerdrCoreTerminalResponse>;
  readTerminal(
    address: string,
    lines?: number,
    signal?: AbortSignal,
    conversationFor?: number,
  ): Promise<HerdrCoreReadResponse>;
  launchTerminal(
    input: HerdrCoreLaunchRequest,
  ): Promise<HerdrCoreTerminalResponse>;
  sendPrompt(input: HerdrCoreSendRequest): Promise<HerdrCoreSendResponse>;
  sendKeys(input: HerdrCoreKeysRequest): Promise<Record<string, unknown>>;
  interruptTerminal(
    input: HerdrCoreInterruptRequest,
  ): Promise<HerdrCoreInterruptResponse>;
  killTerminal(address: string): Promise<Record<string, unknown>>;
  removeTerminal(address: string): Promise<void>;
  labelTerminal(
    address: string,
    labels: Readonly<Record<string, string | null>>,
  ): Promise<Record<string, unknown>>;
  putFile(input: HerdrCorePutRequest): Promise<HerdrCorePutResponse>;
  listTemplates(signal?: AbortSignal): Promise<HerdrCoreTemplatesResponse>;
  listMachines(signal?: AbortSignal): Promise<HerdrCoreMachinesResponse>;
  getDoc(
    name: string,
    on?: string,
    signal?: AbortSignal,
  ): Promise<HerdrCoreDocResponse>;
  putDoc(
    name: string,
    value: unknown,
    options?: { readonly on?: string; readonly version?: number },
  ): Promise<{ readonly version: number }>;
  listWorktrees?(
    query?: { readonly repo_path?: string; readonly address?: string },
    signal?: AbortSignal,
  ): Promise<HerdrCoreWorktreeListResponse>;
  createWorktree?(
    input: HerdrCoreWorktreeCreateRequest,
  ): Promise<HerdrCoreWorktreeCreateResponse>;
  getWorktreeStatus?(
    query: HerdrCoreWorktreeStatusQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreWorktreeStatusResponse>;
  getWorktreeTree?(
    query: HerdrCoreWorktreeTreeQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreWorktreeTreeResponse>;
  getWorktreeFile?(
    query: HerdrCoreWorktreeFileQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreWorktreeFileResponse>;
  removeWorktree?(
    input: HerdrCoreWorktreeRemoveRequest,
  ): Promise<HerdrCoreWorktreeRemoveResponse>;
  pruneWorktrees?(repoPath?: string): Promise<HerdrCoreWorktreePruneResponse>;
  buildAttachWsUrl(params: {
    readonly address: string;
    readonly cols: number;
    readonly rows: number;
    readonly observe: boolean;
    readonly history?: number;
    readonly resumed?: boolean;
  }): string;
  subscribeEvents?(
    handlers: HerdrCoreEventsHandlers,
    signal?: AbortSignal,
  ): Promise<void>;
  getConversation?(
    query: HerdrCoreConversationQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreConversationPageResponse>;
  getSubagentConversation?(
    query: HerdrCoreSubagentConversationQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreConversationPageResponse>;
  subscribeConversationStream?(
    params: {
      readonly address: string;
      readonly from?: number;
    },
    handlers: HerdrCoreConversationStreamHandlers,
    signal?: AbortSignal,
  ): Promise<void>;
  fetchConversationImage?(name: string, signal?: AbortSignal): Promise<Blob>;
  getSleepSettings?(signal?: AbortSignal): Promise<HerdrCoreSleepSettings>;
  updateSleepSettings?(
    input: HerdrCoreSleepSettingsUpdateRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCoreSleepSettings>;
  listArchive?(signal?: AbortSignal): Promise<HerdrCoreArchiveListResponse>;
  createArchive?(
    input: HerdrCoreArchiveCreateRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCoreArchiveCreateResponse>;
  getArchiveConversation?(
    query: HerdrCoreArchiveConversationQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreConversationPageResponse>;
  reopenArchive?(
    input: HerdrCoreArchiveReopenRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCoreArchiveReopenResponse>;
  deleteArchive?(
    id: string,
    signal?: AbortSignal,
  ): Promise<HerdrCoreArchiveDeleteResponse>;
  listRewindPoints?(
    query: HerdrCoreRewindPointsQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreRewindPointsResponse>;
  previewRewind?(
    query: HerdrCoreRewindPreviewQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreRewindPreviewResponse>;
  executeRewind?(
    input: HerdrCoreRewindRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCoreRewindResponse>;
  branchSession?(
    input: HerdrCoreBranchRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCoreBranchResponse>;
  searchSessions?(
    query: HerdrCoreSearchQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreSearchResponse>;
  updateMutes?(
    input: HerdrCoreMutesUpdateRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCoreMutesPinsResponse>;
  updatePins?(
    input: HerdrCorePinsUpdateRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCoreMutesPinsResponse>;
  listScheduledSends?(
    query?: HerdrCoreScheduledSendListQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreScheduledSendListResponse>;
  putScheduledSend?(
    input: HerdrCoreScheduledSendPutRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCoreScheduledSendPutResponse>;
  deleteScheduledSend?(
    query: HerdrCoreScheduledSendDeleteQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreScheduledSendDeleteResponse>;
  scheduleResume?(
    input: HerdrCoreScheduleResumeRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCoreScheduleResumeResponse>;
  deleteScheduledResume?(
    address: string,
    signal?: AbortSignal,
  ): Promise<HerdrCoreScheduleResumeDeleteResponse>;
  setPermissionMode?(
    input: HerdrCorePermissionModeRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCorePermissionModeResponse>;
  listModels?(
    query?: HerdrCoreModelsQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreModelsResponse>;
  getRecap?(
    query: HerdrCoreRecapQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreRecapResponse>;
  generateRecap?(
    input: HerdrCoreRecapRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCoreRecapResponse>;
  suggestReplies?(
    input: HerdrCoreRepliesRequest,
    signal?: AbortSignal,
  ): Promise<HerdrCoreRepliesResponse>;
  checkLanded?(
    query: HerdrCoreLandedQuery,
    signal?: AbortSignal,
  ): Promise<HerdrCoreLandedResponse>;
}

export function getDesktopHerdrCoreApi(): DesktopHerdrCoreApi | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { lingerDesktop?: { herdrCore?: DesktopHerdrCoreApi } })
    .lingerDesktop?.herdrCore;
}

function defaultBaseOrigin(): string {
  try {
    return resolveTeamHubBaseUrl().origin;
  } catch {
    if (typeof window !== "undefined" && window.location?.origin) {
      return window.location.origin;
    }
    return "http://127.0.0.1:3000";
  }
}

const NOT_INSTALLED_PATTERN = /\bnot installed\b/i;

export function isHerdrCoreNotInstalledError(error: unknown): boolean {
  if (!(error instanceof HerdrCoreApiError)) return false;
  if (error.kind === "not_installed") return true;
  if (error.code?.toUpperCase() === "HERDR_CORE_NOT_INSTALLED") return true;
  return (
    error.kind === "unavailable" && NOT_INSTALLED_PATTERN.test(error.message)
  );
}

function classifyHttpError(
  status: number,
  code: string | undefined,
  message?: string,
): HerdrCoreApiErrorKind {
  const upper = code?.toUpperCase();
  if (
    upper === "LOCAL_COMPUTER_OFFLINE" ||
    upper === "COMPUTER_OFFLINE" ||
    upper === "HERDR_CORE_OFFLINE"
  ) {
    return "offline";
  }
  if (status === 501 || (status === 404 && !upper)) {
    return "not_implemented";
  }
  if (status === 404) {
    if (
      upper === "NOT_FOUND" ||
      upper === "LOCAL_COMPUTER_NOT_FOUND" ||
      upper === "HERDR_CORE_NOT_FOUND"
    ) {
      return "not_found";
    }
    return "not_implemented";
  }
  if (status === 409 && upper === "BLOCKED") return "blocked";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  if (status === 413 || upper === "PAYLOAD_TOO_LARGE")
    return "payload_too_large";
  if (status === 502 || status === 503 || status === 504) {
    if (
      upper === "HERDR_CORE_NOT_INSTALLED" ||
      (typeof message === "string" && NOT_INSTALLED_PATTERN.test(message))
    ) {
      return "not_installed";
    }
    return "unavailable";
  }
  return "error";
}

function mapTeamHubError(error: unknown): never {
  if (error instanceof Error && error.name === "AbortError") {
    throw error;
  }
  if (error instanceof HerdrCoreApiError) {
    throw error;
  }
  if (error instanceof TeamHubError) {
    const message = error.serverMessage ?? error.message;
    throw new HerdrCoreApiError({
      status: error.status,
      kind: classifyHttpError(error.status, error.code, message),
      code: error.code,
      message,
      retryAfterSeconds: error.retryAfterSeconds,
    });
  }
  if (error instanceof TeamHubTransportError) {
    throw new HerdrCoreApiError({
      status: 0,
      kind: "offline",
      message: error.message,
    });
  }
  throw new HerdrCoreApiError({
    status: 0,
    kind: "offline",
    message:
      error instanceof Error
        ? error.message
        : "Network request to herdr-core failed.",
  });
}

function toWebSocketOrigin(origin: string): string {
  const parsed = new URL(origin);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  return parsed.origin;
}

function isNonNullObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidTerminalEntry(value: unknown): value is HerdrCoreTerminal {
  return (
    isNonNullObject(value) &&
    typeof value.address === "string" &&
    value.address.trim().length > 0 &&
    typeof value.state === "string"
  );
}

function isValidMachineEntry(value: unknown): value is HerdrCoreMachine {
  return (
    isNonNullObject(value) &&
    typeof value.name === "string" &&
    value.name.length > 0
  );
}

function isValidTemplateEntry(value: unknown): value is HerdrCoreTemplate {
  return (
    isNonNullObject(value) &&
    typeof value.name === "string" &&
    value.name.length > 0
  );
}

function normalizeTerminalsResponse(
  raw: HerdrCoreTerminalsResponse | null | undefined,
): HerdrCoreTerminalsResponse {
  const terminals = Array.isArray(raw?.terminals)
    ? raw.terminals.filter(isValidTerminalEntry)
    : [];
  const machines = Array.isArray(raw?.machines)
    ? raw.machines.filter(isValidMachineEntry)
    : [];
  return {
    ...(raw && typeof raw === "object" ? raw : {}),
    terminals,
    machines,
    ...(typeof raw?.hidden_finished === "number" &&
    Number.isFinite(raw.hidden_finished)
      ? { hidden_finished: raw.hidden_finished }
      : {}),
  };
}

function normalizeLoginSession(
  value: unknown,
): HerdrCoreLoginSession | undefined {
  if (!isNonNullObject(value)) return undefined;
  if (typeof value.gui !== "boolean") return undefined;
  const managerName =
    typeof value.manager_name === "string" ? value.manager_name : "";
  const retired =
    typeof value.retired_ssh_holders === "number" &&
    Number.isFinite(value.retired_ssh_holders) &&
    value.retired_ssh_holders >= 0
      ? Math.floor(value.retired_ssh_holders)
      : 0;
  return {
    gui: value.gui,
    manager_name: managerName,
    retired_ssh_holders: retired,
  };
}

function normalizePtyUsage(value: unknown): HerdrCorePtyUsage | undefined {
  if (!isNonNullObject(value)) return undefined;
  if (
    typeof value.used !== "number" ||
    !Number.isFinite(value.used) ||
    typeof value.max !== "number" ||
    !Number.isFinite(value.max) ||
    typeof value.reserve !== "number" ||
    !Number.isFinite(value.reserve)
  ) {
    return undefined;
  }
  return {
    used: Math.max(0, Math.floor(value.used)),
    max: Math.max(0, Math.floor(value.max)),
    reserve: Math.max(0, Math.floor(value.reserve)),
  };
}

function normalizeStatusResponse(
  raw: HerdrCoreStatusResponse,
): HerdrCoreStatusResponse {
  if (!raw || typeof raw !== "object") return raw;
  const features = Array.isArray(raw.features)
    ? raw.features.filter((item): item is string => typeof item === "string")
    : undefined;
  const loginSession = normalizeLoginSession(raw.login_session);
  const ptyUsage = normalizePtyUsage(raw.pty_usage);
  return {
    ...raw,
    machines: Array.isArray(raw.machines)
      ? raw.machines.filter(isValidMachineEntry)
      : [],
    ...(features ? { features } : {}),
    ...(loginSession ? { login_session: loginSession } : {}),
    ...(ptyUsage ? { pty_usage: ptyUsage } : {}),
  };
}

function normalizeTemplatesResponse(
  raw: HerdrCoreTemplatesResponse | null | undefined,
): HerdrCoreTemplatesResponse {
  return {
    templates: Array.isArray(raw?.templates)
      ? raw.templates.filter(isValidTemplateEntry)
      : [],
  };
}

function normalizeMachinesResponse(
  raw: HerdrCoreMachinesResponse | null | undefined,
): HerdrCoreMachinesResponse {
  return {
    machines: Array.isArray(raw?.machines)
      ? raw.machines.filter(isValidMachineEntry)
      : [],
  };
}

export function createHerdrCoreClient(
  options: HerdrCoreClientOptions,
): HerdrCoreClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const direct =
    options.directBridge?.running &&
    options.directBridge.baseUrl &&
    options.directBridge.wsBaseUrl &&
    options.directBridge.token
      ? options.directBridge
      : null;

  const transportMode: HerdrCoreTransportMode = direct
    ? "desktop_direct"
    : "teamhub_relay";

  const apiBase = direct
    ? direct.baseUrl!.replace(/\/$/u, "")
    : `${(options.baseOrigin ?? defaultBaseOrigin()).replace(/\/$/u, "")}/api/v1/computers/${encodeURIComponent(options.computerId)}/herdr-core`;

  const wsBase = direct
    ? direct.wsBaseUrl!.replace(/\/$/u, "")
    : `${toWebSocketOrigin(options.baseOrigin ?? defaultBaseOrigin())}/api/v1/computers/${encodeURIComponent(options.computerId)}/herdr-core`;

  async function requestJson<T>(
    path: string,
    init: {
      readonly method?: string;
      readonly query?: Readonly<
        Record<string, string | number | boolean | undefined>
      >;
      readonly body?: unknown;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const url = new URL(`${apiBase}${path}`);
    if (init.query) {
      for (const [k, v] of Object.entries(init.query)) {
        if (v !== undefined && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const headers: Record<string, string> = {};
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (direct?.token) {
      headers.authorization = `Bearer ${direct.token}`;
    }

    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method: init.method ?? "GET",
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        credentials: direct ? "omit" : "include",
        signal: init.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw error;
      }
      throw new HerdrCoreApiError({
        status: 0,
        kind: "offline",
        message:
          error instanceof Error
            ? error.message
            : "Network request to herdr-core failed.",
      });
    }

    if (!response.ok) {
      let code: string | undefined;
      let message = `Request failed (${response.status})`;
      let retryAfterSeconds: number | undefined;
      const retryAfterHeader = response.headers.get("Retry-After");
      if (retryAfterHeader && /^\d+$/u.test(retryAfterHeader.trim())) {
        const parsedSeconds = Number(retryAfterHeader.trim());
        if (Number.isSafeInteger(parsedSeconds) && parsedSeconds > 0) {
          retryAfterSeconds = parsedSeconds;
        }
      }
      try {
        const parsed = (await response.json()) as {
          readonly code?: string;
          readonly message?: string;
          readonly retry_after_seconds?: number;
          readonly error?: {
            readonly code?: string;
            readonly message?: string;
            readonly retry_after_seconds?: number;
          };
        };
        if (parsed.error?.code) code = parsed.error.code;
        else if (parsed.code) code = parsed.code;
        if (parsed.error?.message) message = parsed.error.message;
        else if (parsed.message) message = parsed.message;
        const bodyRetry =
          parsed.error?.retry_after_seconds ?? parsed.retry_after_seconds;
        if (
          retryAfterSeconds === undefined &&
          typeof bodyRetry === "number" &&
          Number.isFinite(bodyRetry) &&
          bodyRetry > 0
        ) {
          retryAfterSeconds = Math.ceil(bodyRetry);
        }
      } catch {
        // Non-JSON error body (e.g. gateway 404/502 page).
      }
      throw new HerdrCoreApiError({
        status: response.status,
        kind: classifyHttpError(response.status, code, message),
        code,
        message,
        retryAfterSeconds,
      });
    }

    if (response.status === 204) {
      return undefined as T;
    }
    const text = await response.text();
    if (!text.trim()) {
      return {} as T;
    }
    return JSON.parse(text) as T;
  }

  const teamHubApi = direct ? undefined : options.teamHubApi;
  const computerId = options.computerId;

  async function runTeamHub<T>(
    call: () => Promise<{ readonly data?: unknown }>,
  ): Promise<T> {
    try {
      const { data } = await call();
      return data as T;
    } catch (error) {
      mapTeamHubError(error);
    }
  }

  return {
    computerId,
    transportMode,
    directBridge: direct,
    getStatus: async (signal) =>
      normalizeStatusResponse(
        await (teamHubApi
          ? runTeamHub<HerdrCoreStatusResponse>(() =>
              teamHubApi.GET(
                "/api/v1/computers/{computerId}/herdr-core/status",
                {
                  params: { path: { computerId } },
                  signal,
                },
              ),
            )
          : requestJson<HerdrCoreStatusResponse>("/status", { signal })),
      ),
    repairSession: (signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreSessionRepairResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/session/repair",
              {
                params: { path: { computerId } },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreSessionRepairResponse>("/session/repair", {
            method: "POST",
            signal,
          }),
    listTerminals: async (query, signal) =>
      normalizeTerminalsResponse(
        await (teamHubApi
          ? runTeamHub<HerdrCoreTerminalsResponse>(() =>
              teamHubApi.GET(
                "/api/v1/computers/{computerId}/herdr-core/terminals",
                {
                  params: {
                    path: { computerId },
                    query: {
                      all: query?.all ?? false,
                      machine: query?.machine || undefined,
                      room_id: query?.room_id || undefined,
                      work_item_id: query?.work_item_id || undefined,
                      status: query?.status as
                        | "idle"
                        | "working"
                        | "done"
                        | "blocked"
                        | "error"
                        | undefined,
                    },
                  },
                  signal,
                },
              ),
            )
          : requestJson<HerdrCoreTerminalsResponse>("/terminals", {
              query: {
                all: query?.all ?? false,
                machine: query?.machine,
                room_id: query?.room_id,
                work_item_id: query?.work_item_id,
                status: query?.status,
              },
              signal,
            })),
      ),
    getTerminal: (address, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreTerminalResponse>(() =>
            teamHubApi.GET(
              "/api/v1/computers/{computerId}/herdr-core/terminal",
              {
                params: { path: { computerId }, query: { address } },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreTerminalResponse>("/terminal", {
            query: { address },
            signal,
          }),
    readTerminal: (address, lines = 120, signal, conversationFor) =>
      teamHubApi
        ? runTeamHub<HerdrCoreReadResponse>(() =>
            teamHubApi.GET(
              "/api/v1/computers/{computerId}/herdr-core/terminal/read",
              {
                params: {
                  path: { computerId },
                  query: { address, lines, conversation_for: conversationFor },
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreReadResponse>("/terminal/read", {
            query: { address, lines, conversation_for: conversationFor },
            signal,
          }),
    launchTerminal: (input) =>
      teamHubApi
        ? runTeamHub<HerdrCoreTerminalResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/terminals",
              {
                params: { path: { computerId } },
                body: {
                  ...input,
                  argv: input.argv ? [...input.argv] : undefined,
                  labels: input.labels ? { ...input.labels } : undefined,
                  worktree: input.worktree
                    ? {
                        ...input.worktree,
                        metadata: input.worktree.metadata
                          ? { ...input.worktree.metadata }
                          : undefined,
                      }
                    : undefined,
                },
              },
            ),
          )
        : requestJson<HerdrCoreTerminalResponse>("/terminals", {
            method: "POST",
            body: input,
          }),
    sendPrompt: (input) =>
      teamHubApi
        ? runTeamHub<HerdrCoreSendResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/terminal/send",
              {
                params: { path: { computerId } },
                body: {
                  address: input.address,
                  text: input.text,
                  if:
                    input.if === "idle" ||
                    input.if === "working" ||
                    input.if === "blocked"
                      ? input.if
                      : undefined,
                  turn: input.turn,
                  blocked: input.blocked,
                  force: input.force,
                  wait: input.wait,
                  timeout: input.timeout,
                },
              },
            ),
          )
        : requestJson<HerdrCoreSendResponse>("/terminal/send", {
            method: "POST",
            body: input,
          }),
    sendKeys: (input) =>
      teamHubApi
        ? runTeamHub<Record<string, unknown>>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/terminal/keys",
              {
                params: { path: { computerId } },
                body: {
                  address: input.address,
                  keys: [...input.keys],
                  blocked: input.blocked,
                },
              },
            ),
          )
        : requestJson<Record<string, unknown>>("/terminal/keys", {
            method: "POST",
            body: input,
          }),
    interruptTerminal: (input) =>
      teamHubApi
        ? runTeamHub<HerdrCoreInterruptResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/terminal/interrupt",
              {
                params: { path: { computerId } },
                body: { address: input.address, timeout: input.timeout },
              },
            ),
          )
        : requestJson<HerdrCoreInterruptResponse>("/terminal/interrupt", {
            method: "POST",
            body: input,
          }),
    killTerminal: (address) =>
      teamHubApi
        ? runTeamHub<Record<string, unknown>>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/terminal/kill",
              {
                params: { path: { computerId } },
                body: { address },
              },
            ),
          )
        : requestJson<Record<string, unknown>>("/terminal/kill", {
            method: "POST",
            body: { address },
          }),
    removeTerminal: async (address) => {
      if (teamHubApi) {
        await runTeamHub(() =>
          teamHubApi.DELETE(
            "/api/v1/computers/{computerId}/herdr-core/terminal",
            {
              params: { path: { computerId }, query: { address } },
            },
          ),
        );
        return;
      }
      await requestJson("/terminal", {
        method: "DELETE",
        query: { address },
      });
    },
    labelTerminal: (address, labels) =>
      teamHubApi
        ? runTeamHub<Record<string, unknown>>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/terminal/label",
              {
                params: { path: { computerId } },
                body: { address, labels: { ...labels } },
              },
            ),
          )
        : requestJson<Record<string, unknown>>("/terminal/label", {
            method: "POST",
            body: { address, labels },
          }),
    putFile: (input) =>
      teamHubApi
        ? runTeamHub<HerdrCorePutResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/terminal/put",
              {
                params: { path: { computerId } },
                body: input,
              },
            ),
          )
        : requestJson<HerdrCorePutResponse>("/terminal/put", {
            method: "POST",
            body: input,
          }),
    listTemplates: async (signal) =>
      normalizeTemplatesResponse(
        await (teamHubApi
          ? runTeamHub<HerdrCoreTemplatesResponse>(() =>
              teamHubApi.GET(
                "/api/v1/computers/{computerId}/herdr-core/templates",
                {
                  params: { path: { computerId } },
                  signal,
                },
              ),
            )
          : requestJson<HerdrCoreTemplatesResponse>("/templates", { signal })),
      ),
    listMachines: async (signal) =>
      normalizeMachinesResponse(
        await (teamHubApi
          ? runTeamHub<HerdrCoreMachinesResponse>(() =>
              teamHubApi.GET(
                "/api/v1/computers/{computerId}/herdr-core/machines",
                {
                  params: { path: { computerId } },
                  signal,
                },
              ),
            )
          : requestJson<HerdrCoreMachinesResponse>("/machines", { signal })),
      ),
    getDoc: (name, on, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreDocResponse>(() =>
            teamHubApi.GET(
              "/api/v1/computers/{computerId}/herdr-core/docs/{name}",
              {
                params: {
                  path: { computerId, name },
                  query: on ? { on } : undefined,
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreDocResponse>(
            `/docs/${encodeURIComponent(name)}`,
            {
              query: { on },
              signal,
            },
          ),
    putDoc: (name, value, docOptions) =>
      teamHubApi
        ? runTeamHub<{ readonly version: number }>(() =>
            teamHubApi.PUT(
              "/api/v1/computers/{computerId}/herdr-core/docs/{name}",
              {
                params: {
                  path: { computerId, name },
                  query: docOptions?.on ? { on: docOptions.on } : undefined,
                },
                body: {
                  value,
                  version: docOptions?.version ?? 0,
                },
              },
            ),
          )
        : requestJson<{ readonly version: number }>(
            `/docs/${encodeURIComponent(name)}`,
            {
              method: "PUT",
              query: { on: docOptions?.on },
              body: {
                value,
                ...(docOptions?.version !== undefined
                  ? { version: docOptions.version }
                  : {}),
              },
            },
          ),
    listWorktrees: (query, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreWorktreeListResponse>(() =>
            teamHubApi.GET(
              "/api/v1/computers/{computerId}/herdr-core/worktrees",
              {
                params: {
                  path: { computerId },
                  query: {
                    repo_path: query?.repo_path || undefined,
                    address: query?.address || undefined,
                  },
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreWorktreeListResponse>("/worktrees", {
            query: {
              repo_path: query?.repo_path,
              address: query?.address,
            },
            signal,
          }),
    createWorktree: (input) =>
      teamHubApi
        ? runTeamHub<HerdrCoreWorktreeCreateResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/worktrees",
              {
                params: { path: { computerId } },
                body: {
                  ...input,
                  metadata: input.metadata ? { ...input.metadata } : undefined,
                  launch: input.launch
                    ? {
                        ...input.launch,
                        argv: input.launch.argv
                          ? [...input.launch.argv]
                          : undefined,
                        labels: input.launch.labels
                          ? { ...input.launch.labels }
                          : undefined,
                      }
                    : undefined,
                },
              },
            ),
          )
        : requestJson<HerdrCoreWorktreeCreateResponse>("/worktrees", {
            method: "POST",
            body: input,
          }),
    getWorktreeStatus: (query, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreWorktreeStatusResponse>(() =>
            teamHubApi.GET(
              "/api/v1/computers/{computerId}/herdr-core/worktrees/status",
              {
                params: {
                  path: { computerId },
                  query: {
                    path: query.path || undefined,
                    address: query.address || undefined,
                    diff_path: query.diff_path || undefined,
                    staged: query.staged,
                    include_pr: query.include_pr,
                  },
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreWorktreeStatusResponse>("/worktrees/status", {
            query: {
              path: query.path,
              address: query.address,
              diff_path: query.diff_path,
              staged: query.staged,
              include_pr: query.include_pr,
            },
            signal,
          }),
    getWorktreeTree: (query, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreWorktreeTreeResponse>(() =>
            teamHubApi.GET(
              "/api/v1/computers/{computerId}/herdr-core/worktrees/tree",
              {
                params: {
                  path: { computerId },
                  query: {
                    path: query.path || undefined,
                    address: query.address || undefined,
                    rel_path: query.rel_path || undefined,
                    q: query.q || undefined,
                  },
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreWorktreeTreeResponse>("/worktrees/tree", {
            query: {
              path: query.path,
              address: query.address,
              rel_path: query.rel_path,
              q: query.q,
            },
            signal,
          }),
    getWorktreeFile: (query, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreWorktreeFileResponse>(() =>
            teamHubApi.GET(
              "/api/v1/computers/{computerId}/herdr-core/worktrees/file",
              {
                params: {
                  path: { computerId },
                  query: {
                    path: query.path || undefined,
                    address: query.address || undefined,
                    rel_path: query.rel_path,
                    max_bytes: query.max_bytes,
                  },
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreWorktreeFileResponse>("/worktrees/file", {
            query: {
              path: query.path,
              address: query.address,
              rel_path: query.rel_path,
              max_bytes: query.max_bytes,
            },
            signal,
          }),
    removeWorktree: (input) =>
      teamHubApi
        ? runTeamHub<HerdrCoreWorktreeRemoveResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/worktrees/remove",
              {
                params: { path: { computerId } },
                body: input,
              },
            ),
          )
        : requestJson<HerdrCoreWorktreeRemoveResponse>("/worktrees/remove", {
            method: "POST",
            body: input,
          }),
    pruneWorktrees: (repoPath) =>
      teamHubApi
        ? runTeamHub<HerdrCoreWorktreePruneResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/worktrees/prune",
              {
                params: { path: { computerId } },
                body: repoPath ? { repo_path: repoPath } : {},
              },
            ),
          )
        : requestJson<HerdrCoreWorktreePruneResponse>("/worktrees/prune", {
            method: "POST",
            body: repoPath ? { repo_path: repoPath } : {},
          }),
    buildAttachWsUrl: (params) => {
      const url = new URL(`${wsBase}/attach`);
      url.searchParams.set("address", params.address);
      url.searchParams.set("client_credit", "true");
      url.searchParams.set("size_control", "true");
      url.searchParams.set("cols", String(params.cols));
      url.searchParams.set("rows", String(params.rows));
      url.searchParams.set("observe", params.observe ? "true" : "false");
      url.searchParams.set("history", String(params.history ?? 200));
      if (params.resumed) {
        url.searchParams.set("resumed", "true");
      }
      if (direct?.token) {
        url.searchParams.set("token", direct.token);
      }
      return url.toString();
    },
    subscribeEvents: async (handlers, signal) => {
      const url = `${apiBase}/events`;
      const headers: Record<string, string> = {
        accept: "text/event-stream",
      };
      if (direct?.token) {
        headers.authorization = `Bearer ${direct.token}`;
      }
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers,
          credentials: direct ? "omit" : "include",
          cache: "no-store",
          signal,
        });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          throw error;
        }
        throw new HerdrCoreApiError({
          status: 0,
          kind: "offline",
          message:
            error instanceof Error
              ? error.message
              : "Network error opening herdr-core event stream.",
        });
      }

      if (!response.ok) {
        let code: string | undefined;
        let message = `Event stream failed (${response.status})`;
        try {
          const parsed = (await response.json()) as {
            readonly error?: {
              readonly code?: string;
              readonly message?: string;
            };
          };
          if (parsed.error?.code) code = parsed.error.code;
          if (parsed.error?.message) message = parsed.error.message;
        } catch {
          // Non-JSON error body.
        }
        throw new HerdrCoreApiError({
          status: response.status,
          kind:
            response.status === 404 && code?.toUpperCase() === "NOT_FOUND"
              ? "not_implemented"
              : classifyHttpError(response.status, code, message),
          code,
          message,
        });
      }

      const body = response.body;
      if (
        !body ||
        response.headers
          .get("content-type")
          ?.split(";")[0]
          ?.trim()
          .toLowerCase() !== "text/event-stream"
      ) {
        void body?.cancel().catch(() => undefined);
        throw new HerdrCoreApiError({
          status: response.status,
          kind: "unavailable",
          message: "Expected a terminal event stream.",
        });
      }

      const reader = body.getReader();
      let opened = false;
      const cancel = () => {
        void reader.cancel().catch(() => undefined);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      const decoder = new TextDecoder();
      let buffer = "";
      let currentEvent = "message";
      let dataLines: string[] = [];

      const flushEvent = () => {
        if (dataLines.length === 0) {
          currentEvent = "message";
          return;
        }
        const rawData = dataLines.join("\n");
        const eventType = currentEvent;
        currentEvent = "message";
        dataLines = [];
        const parsed = parseHerdrCoreSseEvent(eventType, rawData);
        if (parsed && !signal?.aborted) {
          if (!opened && parsed.kind === "snapshot") {
            opened = true;
            handlers.onOpen?.();
          }
          handlers.onMessage(parsed);
        }
      };

      const consumeLines = (chunk: string) => {
        buffer += chunk;
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          let line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.endsWith("\r")) {
            line = line.slice(0, -1);
          }
          if (line === "") {
            flushEvent();
          } else if (line.startsWith(":")) {
            // Comment / keepalive line.
          } else if (line.startsWith("event:")) {
            currentEvent = line.slice("event:".length).trim() || "message";
          } else if (line.startsWith("data:")) {
            const value = line.slice("data:".length);
            dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
          }
          nl = buffer.indexOf("\n");
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            consumeLines(decoder.decode(value, { stream: true }));
          }
        }
        const tail = decoder.decode();
        if (tail) consumeLines(tail);
        if (buffer.length > 0) {
          consumeLines("\n");
        }
        flushEvent();
      } finally {
        signal?.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    },
    getConversation: async (query, signal) =>
      normalizeConversationPageResponse(
        await (teamHubApi
          ? runTeamHub<HerdrCoreConversationPageResponse>(() =>
              teamHubApi.GET(
                "/api/v1/computers/{computerId}/herdr-core/terminal/conversation",
                {
                  params: {
                    path: { computerId },
                    query: {
                      address: query.address,
                      before: query.before,
                      since: query.since,
                      limit: query.limit,
                    },
                  },
                  signal,
                },
              ),
            )
          : requestJson<HerdrCoreConversationPageResponse>(
              "/terminal/conversation",
              {
                query: {
                  address: query.address,
                  before: query.before,
                  since: query.since,
                  limit: query.limit,
                },
                signal,
              },
            )),
      ),
    getSubagentConversation: async (query, signal) => {
      const toolId = query.tool_id.trim();
      if (!VALID_HERDR_TOOL_ID_RE.test(toolId) || toolId.includes("..")) {
        throw new HerdrCoreApiError({
          status: 400,
          kind: "error",
          code: "INVALID_REQUEST",
          message: "Invalid subagent identifier.",
        });
      }
      return normalizeConversationPageResponse(
        await (teamHubApi
          ? runTeamHub<HerdrCoreConversationPageResponse>(() =>
              teamHubApi.GET(
                "/api/v1/computers/{computerId}/herdr-core/terminal/conversation/subagent",
                {
                  params: {
                    path: { computerId },
                    query: {
                      address: query.address,
                      tool_id: toolId,
                      before: query.before,
                      limit: query.limit,
                    },
                  },
                  signal,
                },
              ),
            )
          : requestJson<HerdrCoreConversationPageResponse>(
              "/terminal/conversation/subagent",
              {
                query: {
                  address: query.address,
                  tool_id: toolId,
                  before: query.before,
                  limit: query.limit,
                },
                signal,
              },
            )),
      );
    },
    fetchConversationImage: async (name, signal) => {
      const trimmed = name.trim();
      if (!VALID_HERDR_IMAGE_NAME_RE.test(trimmed)) {
        throw new HerdrCoreApiError({
          status: 400,
          kind: "error",
          code: "INVALID_REQUEST",
          message: "Invalid image name.",
        });
      }
      if (teamHubApi) {
        const blob = await runTeamHub<Blob>(() =>
          teamHubApi.GET(
            "/api/v1/computers/{computerId}/herdr-core/image/{name}",
            {
              params: { path: { computerId, name: trimmed } },
              parseAs: "blob",
              signal,
            },
          ),
        );
        if (!(blob instanceof Blob)) {
          throw new HerdrCoreApiError({
            status: 502,
            kind: "error",
            message: "Invalid image payload.",
          });
        }
        return blob;
      }
      const url = `${apiBase}/image/${encodeURIComponent(trimmed)}`;
      const headers: Record<string, string> = {};
      if (direct?.token) {
        headers.authorization = `Bearer ${direct.token}`;
      }
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers,
          credentials: direct ? "omit" : "include",
          signal,
        });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          throw error;
        }
        throw new HerdrCoreApiError({
          status: 0,
          kind: "offline",
          message:
            error instanceof Error
              ? error.message
              : "Network request for image failed.",
        });
      }
      if (!response.ok) {
        throw new HerdrCoreApiError({
          status: response.status,
          kind: classifyHttpError(response.status, undefined),
          message: `Image request failed (${response.status})`,
        });
      }
      return await response.blob();
    },
    subscribeConversationStream: async (params, handlers, signal) => {
      let response: Response;
      if (teamHubApi) {
        try {
          const result = await teamHubApi.GET(
            "/api/v1/computers/{computerId}/herdr-core/terminal/conversation/stream",
            {
              params: {
                path: { computerId },
                query: {
                  address: params.address,
                  from: params.from,
                },
              },
              headers: {
                accept: "text/event-stream",
              },
              parseAs: "stream",
              cache: "no-store",
              signal,
            },
          );
          response = result.response;
        } catch (error) {
          mapTeamHubError(error);
        }
      } else {
        const url = new URL(`${apiBase}/terminal/conversation/stream`);
        url.searchParams.set("address", params.address);
        if (params.from !== undefined && params.from >= 0) {
          url.searchParams.set("from", String(params.from));
        }
        const headers: Record<string, string> = {
          accept: "text/event-stream",
        };
        if (direct?.token) {
          headers.authorization = `Bearer ${direct.token}`;
        }
        try {
          response = await fetchImpl(url.toString(), {
            method: "GET",
            headers,
            credentials: direct ? "omit" : "include",
            cache: "no-store",
            signal,
          });
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") {
            throw error;
          }
          throw new HerdrCoreApiError({
            status: 0,
            kind: "offline",
            message:
              error instanceof Error
                ? error.message
                : "Network error opening conversation stream.",
          });
        }
      }

      if (!response.ok) {
        let code: string | undefined;
        let message = `Conversation stream failed (${response.status})`;
        let retryAfterSeconds: number | undefined;
        const retryAfterHeader = response.headers.get("Retry-After");
        if (retryAfterHeader && /^\d+$/u.test(retryAfterHeader.trim())) {
          const parsedSeconds = Number(retryAfterHeader.trim());
          if (Number.isSafeInteger(parsedSeconds) && parsedSeconds > 0) {
            retryAfterSeconds = parsedSeconds;
          }
        }
        try {
          const parsed = (await response.json()) as {
            readonly retry_after_seconds?: number;
            readonly error?: {
              readonly code?: string;
              readonly message?: string;
              readonly retry_after_seconds?: number;
            };
          };
          if (parsed.error?.code) code = parsed.error.code;
          if (parsed.error?.message) message = parsed.error.message;
          const bodyRetry =
            parsed.error?.retry_after_seconds ?? parsed.retry_after_seconds;
          if (
            retryAfterSeconds === undefined &&
            typeof bodyRetry === "number" &&
            Number.isFinite(bodyRetry) &&
            bodyRetry > 0
          ) {
            retryAfterSeconds = Math.ceil(bodyRetry);
          }
        } catch {
          // Non-JSON error body.
        }
        throw new HerdrCoreApiError({
          status: response.status,
          kind:
            response.status === 404 && code?.toUpperCase() === "NOT_FOUND"
              ? "not_implemented"
              : classifyHttpError(response.status, code, message),
          code,
          message,
          retryAfterSeconds,
        });
      }

      const body = response.body;
      if (
        !body ||
        response.headers
          .get("content-type")
          ?.split(";")[0]
          ?.trim()
          .toLowerCase() !== "text/event-stream"
      ) {
        void body?.cancel().catch(() => undefined);
        throw new HerdrCoreApiError({
          status: response.status,
          kind: "unavailable",
          message: "Expected a conversation event stream.",
        });
      }

      const reader = body.getReader();
      let opened = false;
      const cancel = () => {
        void reader.cancel().catch(() => undefined);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      const decoder = new TextDecoder();
      let buffer = "";
      let currentEvent = "message";
      let dataLines: string[] = [];

      const flushEvent = () => {
        if (dataLines.length === 0) {
          currentEvent = "message";
          return;
        }
        const rawData = dataLines.join("\n");
        const eventType = currentEvent;
        currentEvent = "message";
        dataLines = [];
        const parsed = parseHerdrCoreConversationSseEvent(eventType, rawData);
        if (parsed && !signal?.aborted) {
          if (!opened) {
            opened = true;
            handlers.onOpen?.();
          }
          handlers.onMessage(parsed);
        }
      };

      const consumeLines = (chunk: string) => {
        buffer += chunk;
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          let line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.endsWith("\r")) {
            line = line.slice(0, -1);
          }
          if (line === "") {
            flushEvent();
          } else if (line.startsWith(":")) {
            // Keepalive comment line.
          } else if (line.startsWith("event:")) {
            currentEvent = line.slice("event:".length).trim() || "message";
          } else if (line.startsWith("data:")) {
            const value = line.slice("data:".length);
            dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
          }
          nl = buffer.indexOf("\n");
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            consumeLines(decoder.decode(value, { stream: true }));
          }
        }
        const tail = decoder.decode();
        if (tail) consumeLines(tail);
        if (buffer.length > 0) {
          consumeLines("\n");
        }
        flushEvent();
      } finally {
        signal?.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    },
    getSleepSettings: async (signal) =>
      normalizeSleepSettings(
        await (teamHubApi
          ? runTeamHub<HerdrCoreSleepSettings>(() =>
              teamHubApi.GET(
                "/api/v1/computers/{computerId}/herdr-core/sleep-settings",
                {
                  params: { path: { computerId } },
                  signal,
                },
              ),
            )
          : requestJson<HerdrCoreSleepSettings>("/sleep-settings", { signal })),
      ),
    updateSleepSettings: async (input, signal) =>
      normalizeSleepSettings(
        await (teamHubApi
          ? runTeamHub<HerdrCoreSleepSettings>(() =>
              teamHubApi.PUT(
                "/api/v1/computers/{computerId}/herdr-core/sleep-settings",
                {
                  params: { path: { computerId } },
                  body: input,
                  signal,
                },
              ),
            )
          : requestJson<HerdrCoreSleepSettings>("/sleep-settings", {
              method: "PUT",
              body: input,
              signal,
            })),
      ),
    listArchive: async (signal) => {
      const raw = await (teamHubApi
        ? runTeamHub<HerdrCoreArchiveListResponse>(() =>
            teamHubApi.GET(
              "/api/v1/computers/{computerId}/herdr-core/archive",
              {
                params: { path: { computerId } },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreArchiveListResponse>("/archive", { signal }));
      return {
        entries: Array.isArray(raw?.entries) ? raw.entries : [],
      };
    },
    createArchive: (input, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreArchiveCreateResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/archive",
              {
                params: { path: { computerId } },
                body: {
                  ...input,
                  labels: input.labels ? { ...input.labels } : undefined,
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreArchiveCreateResponse>("/archive", {
            method: "POST",
            body: input,
            signal,
          }),
    getArchiveConversation: async (query, signal) => {
      const id = query.id.trim();
      if (!VALID_HERDR_ARCHIVE_ID_RE.test(id) || id.includes("..")) {
        throw new HerdrCoreApiError({
          status: 400,
          kind: "error",
          code: "INVALID_REQUEST",
          message: "Invalid archive identifier.",
        });
      }
      return normalizeConversationPageResponse(
        await (teamHubApi
          ? runTeamHub<HerdrCoreConversationPageResponse>(() =>
              teamHubApi.GET(
                "/api/v1/computers/{computerId}/herdr-core/archive/conversation",
                {
                  params: {
                    path: { computerId },
                    query: {
                      id,
                      before: query.before,
                      limit: query.limit ?? 60,
                    },
                  },
                  signal,
                },
              ),
            )
          : requestJson<HerdrCoreConversationPageResponse>(
              "/archive/conversation",
              {
                query: {
                  id,
                  before: query.before,
                  limit: query.limit ?? 60,
                },
                signal,
              },
            )),
      );
    },
    reopenArchive: (input, signal) => {
      const id = input.id.trim();
      if (!VALID_HERDR_ARCHIVE_ID_RE.test(id) || id.includes("..")) {
        return Promise.reject(
          new HerdrCoreApiError({
            status: 400,
            kind: "error",
            code: "INVALID_REQUEST",
            message: "Invalid archive identifier.",
          }),
        );
      }
      const payload: HerdrCoreArchiveReopenRequest = {
        id,
        ...(input.cwd ? { cwd: input.cwd } : {}),
      };
      return teamHubApi
        ? runTeamHub<HerdrCoreArchiveReopenResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/archive/reopen",
              {
                params: { path: { computerId } },
                body: payload,
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreArchiveReopenResponse>("/archive/reopen", {
            method: "POST",
            body: payload,
            signal,
          });
    },
    deleteArchive: (id, signal) => {
      const trimmed = id.trim();
      if (!VALID_HERDR_ARCHIVE_ID_RE.test(trimmed) || trimmed.includes("..")) {
        return Promise.reject(
          new HerdrCoreApiError({
            status: 400,
            kind: "error",
            code: "INVALID_REQUEST",
            message: "Invalid archive identifier.",
          }),
        );
      }
      return teamHubApi
        ? runTeamHub<HerdrCoreArchiveDeleteResponse>(() =>
            teamHubApi.DELETE(
              "/api/v1/computers/{computerId}/herdr-core/archive/{id}",
              {
                params: { path: { computerId, id: trimmed } },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreArchiveDeleteResponse>(
            `/archive/${encodeURIComponent(trimmed)}`,
            {
              method: "DELETE",
              signal,
            },
          );
    },
    listRewindPoints: async (query, signal) => {
      const raw = await (teamHubApi
        ? runTeamHub<HerdrCoreRewindPointsResponse>(() =>
            teamHubApi.GET(
              "/api/v1/computers/{computerId}/herdr-core/rewind/points",
              {
                params: {
                  path: { computerId },
                  query: {
                    address: query.address,
                    cwd: query.cwd || undefined,
                  },
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreRewindPointsResponse>("/rewind/points", {
            query: {
              address: query.address,
              cwd: query.cwd,
            },
            signal,
          }));
      return {
        address: raw?.address ?? query.address,
        points: Array.isArray(raw?.points) ? raw.points : [],
      };
    },
    previewRewind: (query, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreRewindPreviewResponse>(() =>
            teamHubApi.GET(
              "/api/v1/computers/{computerId}/herdr-core/rewind/preview",
              {
                params: {
                  path: { computerId },
                  query: {
                    address: query.address,
                    message_id: query.message_id,
                    cwd: query.cwd || undefined,
                  },
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreRewindPreviewResponse>("/rewind/preview", {
            query: {
              address: query.address,
              message_id: query.message_id,
              cwd: query.cwd,
            },
            signal,
          }),
    executeRewind: (input, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreRewindResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/rewind",
              {
                params: { path: { computerId } },
                body: input,
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreRewindResponse>("/rewind", {
            method: "POST",
            body: input,
            signal,
          }),
    branchSession: (input, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreBranchResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/branch",
              {
                params: { path: { computerId } },
                body: input,
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreBranchResponse>("/branch", {
            method: "POST",
            body: input,
            signal,
          }),
    searchSessions: async (query, signal) => {
      const raw = await (teamHubApi
        ? runTeamHub<HerdrCoreSearchResponse>(() =>
            teamHubApi.GET("/api/v1/computers/{computerId}/herdr-core/search", {
              params: {
                path: { computerId },
                query: {
                  q: query.q,
                  limit: query.limit,
                },
              },
              signal,
            }),
          )
        : requestJson<HerdrCoreSearchResponse>("/search", {
            query: {
              q: query.q,
              limit: query.limit,
            },
            signal,
          }));
      return {
        query: raw?.query ?? query.q,
        hits: Array.isArray(raw?.hits) ? raw.hits : [],
      };
    },
    updateMutes: (input, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreMutesPinsResponse>(() =>
            teamHubApi.PUT("/api/v1/computers/{computerId}/herdr-core/mutes", {
              params: { path: { computerId } },
              body: input,
              signal,
            }),
          )
        : requestJson<HerdrCoreMutesPinsResponse>("/mutes", {
            method: "PUT",
            body: input,
            signal,
          }),
    updatePins: (input, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreMutesPinsResponse>(() =>
            teamHubApi.PUT("/api/v1/computers/{computerId}/herdr-core/pins", {
              params: { path: { computerId } },
              body: input,
              signal,
            }),
          )
        : requestJson<HerdrCoreMutesPinsResponse>("/pins", {
            method: "PUT",
            body: input,
            signal,
          }),
    listScheduledSends: async (query, signal) => {
      const address = query?.address?.trim() || undefined;
      const raw = await (teamHubApi
        ? runTeamHub<HerdrCoreScheduledSendListResponse>(() =>
            teamHubApi.GET(
              "/api/v1/computers/{computerId}/herdr-core/scheduled-send",
              {
                params: {
                  path: { computerId },
                  ...(address ? { query: { address } } : {}),
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreScheduledSendListResponse>("/scheduled-send", {
            query: address ? { address } : undefined,
            signal,
          }));
      return {
        items: Array.isArray(raw?.items) ? raw.items : [],
      };
    },
    putScheduledSend: (input, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreScheduledSendPutResponse>(() =>
            teamHubApi.PUT(
              "/api/v1/computers/{computerId}/herdr-core/scheduled-send",
              {
                params: { path: { computerId } },
                body: input,
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreScheduledSendPutResponse>("/scheduled-send", {
            method: "PUT",
            body: input,
            signal,
          }),
    deleteScheduledSend: (query, signal) => {
      const id = query.id?.trim() || undefined;
      const address = query.address?.trim() || undefined;
      return teamHubApi
        ? runTeamHub<HerdrCoreScheduledSendDeleteResponse>(() =>
            teamHubApi.DELETE(
              "/api/v1/computers/{computerId}/herdr-core/scheduled-send",
              {
                params: {
                  path: { computerId },
                  query: {
                    ...(id ? { id } : {}),
                    ...(address ? { address } : {}),
                  },
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreScheduledSendDeleteResponse>("/scheduled-send", {
            method: "DELETE",
            query: {
              ...(id ? { id } : {}),
              ...(address ? { address } : {}),
            },
            signal,
          });
    },
    scheduleResume: (input, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreScheduleResumeResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/schedule-resume",
              {
                params: { path: { computerId } },
                body: input,
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreScheduleResumeResponse>("/schedule-resume", {
            method: "POST",
            body: input,
            signal,
          }),
    deleteScheduledResume: (address, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreScheduleResumeDeleteResponse>(() =>
            teamHubApi.DELETE(
              "/api/v1/computers/{computerId}/herdr-core/schedule-resume",
              {
                params: {
                  path: { computerId },
                  query: { address: address.trim() },
                },
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreScheduleResumeDeleteResponse>(
            "/schedule-resume",
            {
              method: "DELETE",
              query: { address: address.trim() },
              signal,
            },
          ),
    setPermissionMode: (input, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCorePermissionModeResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/permission-mode",
              {
                params: { path: { computerId } },
                body: input,
                signal,
              },
            ),
          )
        : requestJson<HerdrCorePermissionModeResponse>("/permission-mode", {
            method: "POST",
            body: input,
            signal,
          }),
    listModels: async (query, signal) => {
      const agent = query?.agent?.trim() || undefined;
      const cwd = query?.cwd?.trim() || undefined;
      const fast = query?.fast === true ? true : undefined;
      const raw = await (teamHubApi
        ? runTeamHub<HerdrCoreModelsResponse>(() =>
            teamHubApi.GET("/api/v1/computers/{computerId}/herdr-core/models", {
              params: {
                path: { computerId },
                query: {
                  ...(agent ? { agent } : {}),
                  ...(cwd ? { cwd } : {}),
                  ...(fast !== undefined ? { fast } : {}),
                },
              },
              signal,
            }),
          )
        : requestJson<HerdrCoreModelsResponse>("/models", {
            query: {
              ...(agent ? { agent } : {}),
              ...(cwd ? { cwd } : {}),
              ...(fast ? { fast: "1" } : {}),
            },
            signal,
          }));
      return {
        ...(raw?.agent ? { agent: raw.agent } : {}),
        models: Array.isArray(raw?.models) ? raw.models : [],
        cached: Boolean(raw?.cached),
        stale: Boolean(raw?.stale),
        fetched_at: typeof raw?.fetched_at === "string" ? raw.fetched_at : "",
      };
    },
    getRecap: (query, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreRecapResponse>(() =>
            teamHubApi.GET("/api/v1/computers/{computerId}/herdr-core/recap", {
              params: {
                path: { computerId },
                query: {
                  address: query.address.trim(),
                  ...(typeof query.away_seconds === "number" &&
                  Number.isFinite(query.away_seconds) &&
                  query.away_seconds >= 0
                    ? { away_seconds: Math.floor(query.away_seconds) }
                    : {}),
                },
              },
              signal,
            }),
          )
        : requestJson<HerdrCoreRecapResponse>("/recap", {
            query: {
              address: query.address.trim(),
              ...(typeof query.away_seconds === "number" &&
              Number.isFinite(query.away_seconds) &&
              query.away_seconds >= 0
                ? { away_seconds: Math.floor(query.away_seconds) }
                : {}),
            },
            signal,
          }),
    generateRecap: (input, signal) =>
      teamHubApi
        ? runTeamHub<HerdrCoreRecapResponse>(() =>
            teamHubApi.POST("/api/v1/computers/{computerId}/herdr-core/recap", {
              params: { path: { computerId } },
              body: input,
              signal,
            }),
          )
        : requestJson<HerdrCoreRecapResponse>("/recap", {
            method: "POST",
            body: input,
            signal,
          }),
    suggestReplies: async (input, signal) => {
      const raw = await (teamHubApi
        ? runTeamHub<HerdrCoreRepliesResponse>(() =>
            teamHubApi.POST(
              "/api/v1/computers/{computerId}/herdr-core/replies",
              {
                params: { path: { computerId } },
                body: input,
                signal,
              },
            ),
          )
        : requestJson<HerdrCoreRepliesResponse>("/replies", {
            method: "POST",
            body: input,
            signal,
          }));
      return {
        address: raw?.address ?? input.address,
        turn: typeof raw?.turn === "number" ? raw.turn : 0,
        replies: Array.isArray(raw?.replies)
          ? raw.replies.filter(
              (item): item is string =>
                typeof item === "string" && item.trim().length > 0,
            )
          : [],
        ...(typeof raw?.deduped === "boolean" ? { deduped: raw.deduped } : {}),
        generated_at:
          typeof raw?.generated_at === "string" ? raw.generated_at : "",
      };
    },
    checkLanded: (query, signal) => {
      const cwd = query.cwd.trim();
      const branch = query.branch?.trim() || undefined;
      const base = query.base?.trim() || undefined;
      return teamHubApi
        ? runTeamHub<HerdrCoreLandedResponse>(() =>
            teamHubApi.GET("/api/v1/computers/{computerId}/herdr-core/landed", {
              params: {
                path: { computerId },
                query: {
                  cwd,
                  ...(branch ? { branch } : {}),
                  ...(base ? { base } : {}),
                },
              },
              signal,
            }),
          )
        : requestJson<HerdrCoreLandedResponse>("/landed", {
            query: {
              cwd,
              ...(branch ? { branch } : {}),
              ...(base ? { base } : {}),
            },
            signal,
          });
    },
  };
}

function normalizeSleepSettings(
  raw: HerdrCoreSleepSettings | null | undefined,
): HerdrCoreSleepSettings {
  return {
    auto_sleep_enabled: Boolean(raw?.auto_sleep_enabled),
    pty_emergency_archive_enabled: Boolean(raw?.pty_emergency_archive_enabled),
    idle_timeout_seconds:
      typeof raw?.idle_timeout_seconds === "number" &&
      Number.isFinite(raw.idle_timeout_seconds)
        ? Math.max(60, Math.min(86_400, Math.floor(raw.idle_timeout_seconds)))
        : 1_800,
    rest_shell_timeout_seconds:
      typeof raw?.rest_shell_timeout_seconds === "number" &&
      Number.isFinite(raw.rest_shell_timeout_seconds)
        ? Math.max(
            60,
            Math.min(86_400, Math.floor(raw.rest_shell_timeout_seconds)),
          )
        : 3_600,
  };
}

const VALID_CONVERSATION_AGENTS = new Set<HerdrCoreConversationAgentV2>([
  "claude",
  "codex",
  "pi",
  "omp",
  "agy",
  "opencode",
  "grok",
]);

function normalizeAgentV2(
  value: unknown,
): HerdrCoreConversationAgentV2 | undefined {
  if (typeof value !== "string") return undefined;
  const lowered = value.trim().toLowerCase() as HerdrCoreConversationAgentV2;
  return VALID_CONVERSATION_AGENTS.has(lowered) ? lowered : undefined;
}

function normalizeNonNegNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function isValidConversationItem(
  value: unknown,
): value is HerdrCoreConversationItem {
  return (
    isNonNullObject(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.kind === "string" &&
    typeof value.text === "string"
  );
}

function isValidTodo(value: unknown): value is HerdrCoreConversationTodo {
  return (
    isNonNullObject(value) &&
    typeof value.content === "string" &&
    typeof value.status === "string"
  );
}

function isValidQueued(
  value: unknown,
): value is HerdrCoreConversationQueuedMessage {
  return (
    isNonNullObject(value) &&
    typeof value.id === "string" &&
    typeof value.text === "string"
  );
}

function isValidPendingSubagent(
  value: unknown,
): value is HerdrCoreConversationPendingSubagent {
  return (
    isNonNullObject(value) &&
    typeof value.tool_id === "string" &&
    value.tool_id.length > 0 &&
    typeof value.running === "boolean"
  );
}

function normalizeSettings(
  value: unknown,
): HerdrCoreConversationSettings | undefined {
  if (!isNonNullObject(value)) return undefined;
  const out: {
    model?: string;
    effort?: string;
    permission_mode?: string;
    context_tokens?: number;
    git_branch?: string;
  } = {};
  if (typeof value.model === "string" && value.model.trim()) {
    out.model = value.model.trim();
  }
  if (typeof value.effort === "string" && value.effort.trim()) {
    out.effort = value.effort.trim();
  }
  if (
    typeof value.permission_mode === "string" &&
    value.permission_mode.trim()
  ) {
    out.permission_mode = value.permission_mode.trim();
  }
  if (
    typeof value.context_tokens === "number" &&
    Number.isFinite(value.context_tokens) &&
    value.context_tokens >= 0
  ) {
    out.context_tokens = Math.floor(value.context_tokens);
  }
  if (typeof value.git_branch === "string" && value.git_branch.trim()) {
    out.git_branch = value.git_branch.trim();
  }
  return out;
}

export function normalizeConversationPageResponse(
  raw: HerdrCoreConversationPageResponse | null | undefined,
): HerdrCoreConversationPageResponse {
  if (!raw || typeof raw !== "object") {
    return {
      supported: false,
      start: 0,
      end: 0,
      has_more: false,
      items: [],
    };
  }
  const agent = normalizeAgentV2(raw.agent);
  const sessionId =
    typeof raw.session_id === "string" && raw.session_id.length > 0
      ? raw.session_id
      : undefined;
  const items = Array.isArray(raw.items)
    ? raw.items.filter(isValidConversationItem)
    : [];
  const todos = Array.isArray(raw.todos)
    ? raw.todos.filter(isValidTodo)
    : undefined;
  const queued = Array.isArray(raw.queued)
    ? raw.queued.filter(isValidQueued)
    : undefined;
  const settings = normalizeSettings(raw.settings);
  const pendingSubagents = Array.isArray(raw.pending_subagents)
    ? raw.pending_subagents.filter(isValidPendingSubagent)
    : undefined;
  return {
    supported: Boolean(raw.supported),
    ...(agent ? { agent } : {}),
    ...(sessionId ? { session_id: sessionId } : {}),
    start: normalizeNonNegNumber(raw.start, 0),
    end: normalizeNonNegNumber(raw.end, 0),
    has_more: Boolean(raw.has_more),
    items,
    ...(todos ? { todos } : {}),
    ...(queued ? { queued } : {}),
    ...(settings ? { settings } : {}),
    ...(pendingSubagents ? { pending_subagents: pendingSubagents } : {}),
  };
}

export function parseHerdrCoreConversationSseEvent(
  eventType: string,
  rawData: string,
): HerdrCoreConversationStreamMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return null;
  }
  if (!isNonNullObject(parsed)) return null;
  const obj = parsed;

  switch (eventType) {
    case "items": {
      const items = Array.isArray(obj.items)
        ? obj.items.filter(isValidConversationItem)
        : [];
      const agent = normalizeAgentV2(obj.agent);
      const sessionId =
        typeof obj.session_id === "string" && obj.session_id.length > 0
          ? obj.session_id
          : undefined;
      return {
        kind: "items",
        data: {
          ...(agent ? { agent } : {}),
          ...(sessionId ? { session_id: sessionId } : {}),
          start: normalizeNonNegNumber(obj.start, 0),
          end: normalizeNonNegNumber(obj.end, 0),
          has_more: Boolean(obj.has_more),
          items,
        },
      };
    }
    case "todos":
      return {
        kind: "todos",
        todos: Array.isArray(obj.todos) ? obj.todos.filter(isValidTodo) : [],
      };
    case "queued":
      return {
        kind: "queued",
        queued: Array.isArray(obj.queued)
          ? obj.queued.filter(isValidQueued)
          : [],
      };
    case "settings": {
      const settings = normalizeSettings(obj.settings ?? obj);
      return settings ? { kind: "settings", settings } : null;
    }
    case "subagents":
      return {
        kind: "subagents",
        pending_subagents: Array.isArray(obj.pending_subagents)
          ? obj.pending_subagents.filter(isValidPendingSubagent)
          : [],
      };
    case "session_changed": {
      const agent = normalizeAgentV2(obj.agent);
      const sessionId =
        typeof obj.session_id === "string" && obj.session_id.length > 0
          ? obj.session_id
          : undefined;
      return {
        kind: "session_changed",
        data: {
          ...(agent ? { agent } : {}),
          ...(sessionId ? { session_id: sessionId } : {}),
          start: normalizeNonNegNumber(obj.start, 0),
          end: normalizeNonNegNumber(obj.end, 0),
        },
      };
    }
    case "tick": {
      const agent = normalizeAgentV2(obj.agent);
      const sessionId =
        typeof obj.session_id === "string" && obj.session_id.length > 0
          ? obj.session_id
          : undefined;
      return {
        kind: "tick",
        data: {
          ...(typeof obj.supported === "boolean"
            ? { supported: obj.supported }
            : {}),
          ...(agent ? { agent } : {}),
          ...(sessionId ? { session_id: sessionId } : {}),
          ...(typeof obj.offset === "number" && Number.isFinite(obj.offset)
            ? { offset: obj.offset }
            : {}),
        },
      };
    }
    default:
      return null;
  }
}

function parseHerdrCoreSseEvent(
  eventType: string,
  rawData: string,
): HerdrCoreEventStreamMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return null;
  }
  if (!isNonNullObject(parsed)) {
    return null;
  }
  const obj = parsed;
  if (eventType === "heartbeat") return { kind: "heartbeat" };
  if (
    typeof obj.seq !== "number" ||
    !Number.isSafeInteger(obj.seq) ||
    obj.seq < 0
  )
    return null;
  if (
    eventType === "snapshot" ||
    (eventType === "missed" && "terminals" in obj)
  ) {
    if (
      !Array.isArray(obj.terminals) ||
      !obj.terminals.every(isValidTerminalEntry)
    )
      return null;
  }
  if (eventType === "snapshot") {
    return {
      kind: "snapshot",
      snapshot: {
        seq: obj.seq,
        terminals: obj.terminals as HerdrCoreTerminal[],
      },
    };
  }
  if (eventType === "missed") {
    return {
      kind: "missed",
      missed: {
        seq: obj.seq,
        ...(Array.isArray(obj.terminals)
          ? { terminals: obj.terminals as HerdrCoreTerminal[] }
          : {}),
        ...(typeof obj.dropped === "number" ? { dropped: obj.dropped } : {}),
      },
    };
  }
  if (eventType === "event" || eventType === "message") {
    if (typeof obj.type !== "string") return null;
    return {
      kind: "event",
      event: {
        seq: obj.seq,
        ...(typeof obj.terminal === "string" ? { terminal: obj.terminal } : {}),
        type: obj.type,
        data: obj.data,
      },
    };
  }
  return null;
}

export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

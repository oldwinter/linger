import { randomUUID } from "node:crypto";

import {
  AIRGAP_ERROR_CODE,
  AirgapBlockedError,
  isAirgapPermittedUrl,
} from "@linger/service-kit/airgap";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type {
  PointChatActivityKind,
  PointChatAgentOption,
  PointChatEnvelopeV1,
  PointChatReasoningEffort,
  PointChatTurnMessage,
} from "../../shared/point-chat.js";
import { parseSse } from "../imessage-teamhub.js";
import type { Logger } from "../log.js";
import {
  formatPointChatTurnBody,
  truncateCodePoints,
} from "./context-envelope.js";
import {
  ACTIVITY_DEFAULT_LABELS,
  deriveActivityFromPresentationEvents,
  extractRoomSeq,
  mapRuntimeActivityKind,
  parseOrdinal,
  resolveAgentOption,
  selectLatestRun,
  shouldRefreshForSseEvent,
  toPointChatTurnMessage,
  waitAbortable,
} from "./service-helpers.js";

export {
  deriveActivityFromPresentationEvents,
  mapRuntimeActivityKind,
  shouldRefreshForSseEvent,
  toPointChatTurnMessage,
};

type Schemas = components["schemas"];
type AnotherMe = Schemas["AnotherMe"];
type LocalComputerPage = Schemas["LocalComputerPage"];
type LocalModelView = Schemas["LocalModelView"];
type LocalModelsView = Schemas["LocalModelsView"];
type MessageAttachmentUpload = Schemas["MessageAttachmentUpload"];
type MessageCreateRequest = Schemas["MessageCreateRequest"];
type MessagePage = Schemas["MessagePage"];
type PocketNote = Schemas["PocketNote"];
type PocketNotePage = Schemas["PocketNotePage"];
type PocketNoteUpdateRequest = Schemas["PocketNoteUpdateRequest"];
type Room = Schemas["Room"];
type RoomEventPage = Schemas["RoomEventPage"];
type RoomRunStatus = Schemas["RoomRunStatus"];
type RoomRunStatusList = Schemas["RoomRunStatusList"];
type RuntimePresentationEventPage = Schemas["RuntimePresentationEventPage"];
type SideChatCreateRequest = Schemas["SideChatCreateRequest"];
type SideChatSummary = Schemas["SideChatSummary"];
type SideChatUpdateRequest = Schemas["SideChatUpdateRequest"];
type TenantAgentPage = Schemas["TenantAgentPage"];

const REQUEST_TIMEOUT_MS = 30_000;
const TRANSCRIBE_TIMEOUT_MS = 45_000;
const AGENT_CACHE_TTL_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 1_200;
const SSE_RECONNECT_DELAY_MS = 1_500;
const SSE_IDLE_TIMEOUT_MS = 120_000;
const PRESENTATION_EVENTS_LIMIT = 200;
const MAX_WAV_BASE64_CHARS = 16 * 1024 * 1024;

export interface PointChatAuthConfig {
  readonly serverUrl?: string;
  readonly tenantId?: string;
}

export interface PointChatServiceOptions {
  readonly resolveConfig: () => PointChatAuthConfig;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly isAirgapEnabled?: () => boolean;
  readonly fetcher?: typeof fetch;
  readonly log?: Logger;
  readonly now?: () => number;
  readonly uuid?: () => string;
  readonly pollIntervalMs?: number;
  readonly agentCacheTtlMs?: number;
}

export interface PointChatAgentsContext {
  readonly connected: boolean;
  readonly signedIn: boolean;
  readonly airgapEnabled: boolean;
  readonly anotherMeActorId?: string;
  readonly anotherMeRoomId?: string;
  readonly agents: readonly PointChatAgentOption[];
  readonly error?: { readonly code: string; readonly message: string };
}

export interface PointChatActiveRunInfo {
  readonly runId: string;
  readonly status: "queued" | "running";
  readonly activityKind: PointChatActivityKind;
  readonly activityLabel: string;
}

export interface PointChatWatchSnapshot {
  readonly messages: readonly PointChatTurnMessage[];
  readonly activeRun: PointChatActiveRunInfo | null;
  readonly activeRunKnown?: boolean;
  readonly error: { readonly code: string; readonly message: string } | null;
}

const SOFT_DEGRADABLE_UPLOAD_HTTP_STATUSES = new Set([
  400, 408, 413, 415, 422, 429,
]);

function isSoftDegradableUploadHttpStatus(status: number): boolean {
  return (
    SOFT_DEGRADABLE_UPLOAD_HTTP_STATUSES.has(status) ||
    (status >= 500 && status <= 599)
  );
}

function isSecurityErrorCode(code: unknown): boolean {
  if (typeof code !== "string") return false;
  const upper = code.trim().toUpperCase();
  if (!upper) return false;
  return (
    upper === AIRGAP_ERROR_CODE ||
    upper.startsWith("AIRGAP_") ||
    upper.startsWith("PRIVACY_") ||
    upper.startsWith("AUTH_") ||
    upper.startsWith("SESSION_") ||
    upper.startsWith("POLICY_") ||
    upper === "FORBIDDEN" ||
    upper === "UNAUTHORIZED"
  );
}

const MAX_ERROR_CAUSE_DEPTH = 8;

function inspectErrorSecurityChain(error: unknown): {
  readonly securityBlocked: boolean;
  readonly truncated: boolean;
} {
  const visited = new Set<unknown>();
  const stack: Array<{ readonly value: unknown; readonly depth: number }> = [
    { value: error, depth: 0 },
  ];
  let truncated = false;
  while (stack.length > 0) {
    const current = stack.pop()!;
    const val = current.value;
    if (val === null || val === undefined) continue;
    if (current.depth > MAX_ERROR_CAUSE_DEPTH) {
      truncated = true;
      continue;
    }
    if (typeof val === "object") {
      if (visited.has(val)) continue;
      visited.add(val);
    }
    if (val instanceof AirgapBlockedError) {
      return { securityBlocked: true, truncated };
    }
    if (val instanceof Error && val.name === "AirgapBlockedError") {
      return { securityBlocked: true, truncated };
    }
    if (typeof val === "object") {
      try {
        const rec = val as Record<string, unknown>;
        if (isSecurityErrorCode(rec.code)) {
          return { securityBlocked: true, truncated };
        }
        if (
          typeof rec.error === "object" &&
          rec.error !== null &&
          isSecurityErrorCode((rec.error as Record<string, unknown>).code)
        ) {
          return { securityBlocked: true, truncated };
        }
        if ("cause" in rec && rec.cause !== undefined) {
          stack.push({ value: rec.cause, depth: current.depth + 1 });
        }
        if (Array.isArray(rec.errors)) {
          for (const child of rec.errors) {
            stack.push({ value: child, depth: current.depth + 1 });
          }
        }
      } catch {
        truncated = true;
      }
    }
  }
  return { securityBlocked: false, truncated };
}

function isAirgapOrSecurityError(error: unknown): boolean {
  return inspectErrorSecurityChain(error).securityBlocked;
}

function isSoftDegradableUploadTransportError(error: unknown): boolean {
  const chain = inspectErrorSecurityChain(error);
  // Fail-closed whenever any node in the cause chain is a security/Air-Gap
  // error OR traversal hits the depth cap before reaching the end of the chain.
  if (chain.securityBlocked || chain.truncated) return false;
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return false;
  }
  // Whitelist ONLY standard Fetch API network TypeErrors and timeout/abort errors
  // with a completely verified non-security cause chain.
  if (error instanceof TypeError) return true;
  if (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return true;
  }
  return false;
}

async function inspectNonOkUploadResponse(res: Response): Promise<{
  readonly abortTurn: boolean;
  readonly code: string;
  readonly error: string;
}> {
  if (res.status === 401) {
    return {
      abortTurn: true,
      code: "SESSION_EXPIRED",
      error: "Your LingerX session expired. Sign in again.",
    };
  }
  if (res.status === 403) {
    return {
      abortTurn: true,
      code: "ATTACHMENT_UPLOAD_FORBIDDEN",
      error: "Screenshot upload was denied (403).",
    };
  }
  let rawText: string;
  try {
    rawText = await res.text();
  } catch (readErr) {
    const airgapBlocked = isAirgapOrSecurityError(readErr);
    return {
      abortTurn: true,
      code: airgapBlocked
        ? "AIRGAP_CLOUD_BLOCKED"
        : "ATTACHMENT_UPLOAD_ABORTED",
      error: airgapBlocked
        ? "Blocked by Air-Gapped Mode."
        : "Could not read upload error response.",
    };
  }
  if (rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      const topCode = parsed?.code;
      const nestedError =
        typeof parsed?.error === "object" && parsed.error !== null
          ? (parsed.error as Record<string, unknown>)
          : undefined;
      const nestedCode = nestedError?.code;
      const matchedCode = isSecurityErrorCode(topCode)
        ? String(topCode)
        : isSecurityErrorCode(nestedCode)
          ? String(nestedCode)
          : undefined;
      if (matchedCode) {
        const upper = matchedCode.trim().toUpperCase();
        const message =
          typeof nestedError?.message === "string" && nestedError.message.trim()
            ? nestedError.message.trim()
            : typeof parsed?.message === "string" && parsed.message.trim()
              ? parsed.message.trim()
              : `Screenshot upload blocked (${matchedCode}).`;
        return {
          abortTurn: true,
          code:
            upper === AIRGAP_ERROR_CODE || upper.startsWith("AIRGAP_")
              ? "AIRGAP_CLOUD_BLOCKED"
              : upper,
          error: message,
        };
      }
    } catch {
      // Non-JSON error body on a whitelisted upload failure status (e.g. proxy
      // 502 HTML or plain text 413) falls through to the HTTP status whitelist.
    }
  }
  if (!isSoftDegradableUploadHttpStatus(res.status)) {
    return {
      abortTurn: true,
      code: "ATTACHMENT_UPLOAD_FAILED",
      error: `Screenshot upload failed (${res.status}).`,
    };
  }
  return {
    abortTurn: false,
    code: "ATTACHMENT_UPLOAD_FAILED",
    error: `Screenshot upload failed (${res.status}).`,
  };
}

export interface PointChatAttachmentPayload {
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly mediaType: "image/png" | "image/jpeg";
}

export interface PointChatStartTurnResult {
  readonly ok: boolean;
  readonly sideChatId?: string;
  readonly parentRoomId?: string;
  readonly resolvedActorId?: string;
  readonly messageId?: string;
  readonly code?: string;
  readonly error?: string;
}

export interface PointChatSendFollowUpResult {
  readonly ok: boolean;
  readonly messageId?: string;
  readonly code?: string;
  readonly error?: string;
}

interface ResolvedAuth {
  readonly serverUrl: string;
  readonly tenantId: string;
  readonly cookie: string;
}

type AuthOutcome =
  | { readonly ok: true; readonly auth: ResolvedAuth }
  | {
      readonly ok: false;
      readonly connected: boolean;
      readonly signedIn: boolean;
      readonly code: string;
      readonly message: string;
    };

interface CachedAgentsEntry {
  readonly key: string;
  readonly version: number;
  readonly expiresAt: number;
  readonly context: PointChatAgentsContext;
}

export class PointChatService {
  readonly #options: PointChatServiceOptions;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #uuid: () => string;
  readonly #pollIntervalMs: number;
  readonly #agentCacheTtlMs: number;
  #agentsCacheVersion = 0;
  #agentsCache: CachedAgentsEntry | undefined;
  readonly #directRoomCache = new Map<string, string>();

  constructor(options: PointChatServiceOptions) {
    this.#options = options;
    this.#fetch = options.fetcher ?? ((...args) => fetch(...args));
    this.#now = options.now ?? (() => Date.now());
    this.#uuid = options.uuid ?? (() => randomUUID());
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#agentCacheTtlMs = options.agentCacheTtlMs ?? AGENT_CACHE_TTL_MS;
  }

  invalidateCache(): void {
    this.#agentsCacheVersion += 1;
    this.#agentsCache = undefined;
    this.#directRoomCache.clear();
  }

  #isAirgapEnabled(): boolean {
    return this.#options.isAirgapEnabled?.() === true;
  }

  async #resolveAuth(): Promise<AuthOutcome> {
    let serverUrl: string | undefined;
    let tenantId: string | undefined;
    try {
      const cfg = this.#options.resolveConfig();
      serverUrl = cfg.serverUrl;
      tenantId = cfg.tenantId;
    } catch (error) {
      this.#options.log?.warn("point_chat.resolve_config_failed", {
        error: String(error),
      });
      return {
        ok: false,
        connected: false,
        signedIn: false,
        code: "NOT_CONNECTED",
        message: "Connect this computer to LingerX first.",
      };
    }
    if (!serverUrl || !tenantId) {
      return {
        ok: false,
        connected: false,
        signedIn: false,
        code: "NOT_CONNECTED",
        message: "Connect this computer to LingerX first.",
      };
    }
    if (this.#isAirgapEnabled() && !isAirgapPermittedUrl(serverUrl)) {
      return {
        ok: false,
        connected: false,
        signedIn: false,
        code: "AIRGAP_REMOTE_SERVER",
        message: "Air-Gapped Mode blocks remote servers.",
      };
    }
    let cookie: string | undefined;
    try {
      cookie = await this.#options.sessionCookie(serverUrl);
    } catch (error) {
      this.#options.log?.warn("point_chat.session_cookie_failed", {
        error: String(error),
      });
      return {
        ok: false,
        connected: true,
        signedIn: false,
        code: "AUTH_FAILED",
        message: "Could not read your LingerX session credentials.",
      };
    }
    if (!cookie) {
      return {
        ok: false,
        connected: true,
        signedIn: false,
        code: "NOT_SIGNED_IN",
        message: "Sign in to LingerX to start Point & Chat.",
      };
    }
    return { ok: true, auth: { serverUrl, tenantId, cookie } };
  }

  async #request(
    auth: ResolvedAuth,
    pathname: string,
    init: {
      readonly method?: string;
      readonly body?: unknown;
      readonly formData?: FormData;
      readonly headers?: Record<string, string>;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const url = new URL(pathname, auth.serverUrl);
    if (this.#isAirgapEnabled() && !isAirgapPermittedUrl(url.toString())) {
      throw new AirgapBlockedError();
    }
    const headers: Record<string, string> = {
      accept: "application/json",
      cookie: auth.cookie,
      ...init.headers,
    };
    let requestBody: BodyInit | undefined;
    if (init.formData) {
      requestBody = init.formData;
    } else if (init.body !== undefined) {
      headers["content-type"] = "application/json";
      requestBody = JSON.stringify(init.body);
    }
    const timeoutSignal = AbortSignal.timeout(
      init.timeoutMs ?? REQUEST_TIMEOUT_MS,
    );
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;
    return this.#fetch(url, {
      method: init.method ?? "GET",
      headers,
      redirect: "error",
      signal,
      ...(requestBody !== undefined ? { body: requestBody } : {}),
    });
  }

  async resolveAgents(
    options: { readonly forceRefresh?: boolean } = {},
  ): Promise<PointChatAgentsContext> {
    const requestVersion = this.#agentsCacheVersion;
    const airgapEnabled = this.#isAirgapEnabled();
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return {
        connected: authResult.connected,
        signedIn: authResult.signedIn,
        airgapEnabled,
        agents: [],
        error: { code: authResult.code, message: authResult.message },
      };
    }
    const { auth } = authResult;
    const cacheKey = `${auth.serverUrl}|${auth.tenantId}|${airgapEnabled ? "1" : "0"}`;
    if (
      !options.forceRefresh &&
      this.#agentsCache &&
      this.#agentsCache.key === cacheKey &&
      this.#agentsCache.version === requestVersion &&
      this.#agentsCache.expiresAt > this.#now()
    ) {
      return this.#agentsCache.context;
    }

    const encodedTenant = encodeURIComponent(auth.tenantId);
    try {
      const [anotherMeRes, agentsRes, computersRes] = await Promise.all([
        this.#request(auth, `/v0/tenants/${encodedTenant}/another-me`),
        this.#request(auth, `/v0/tenants/${encodedTenant}/agents`),
        this.#request(auth, `/v0/tenants/${encodedTenant}/local-computers`),
      ]);
      if (
        anotherMeRes.status === 401 ||
        agentsRes.status === 401 ||
        computersRes.status === 401
      ) {
        return {
          connected: true,
          signedIn: false,
          airgapEnabled,
          agents: [],
          error: {
            code: "SESSION_EXPIRED",
            message: "Your LingerX session expired. Sign in again.",
          },
        };
      }

      if (!agentsRes.ok || (airgapEnabled && !computersRes.ok)) {
        return {
          connected: true,
          signedIn: true,
          airgapEnabled,
          agents: [],
          error: {
            code: "AGENTS_LOAD_FAILED",
            message: "Could not load available agents.",
          },
        };
      }

      const anotherMe = anotherMeRes.ok
        ? ((await anotherMeRes.json()) as Partial<AnotherMe>)
        : undefined;
      const agentsPage = (await agentsRes.json()) as Partial<TenantAgentPage>;
      const computersPage = computersRes.ok
        ? ((await computersRes.json()) as Partial<LocalComputerPage>)
        : undefined;

      const rawAgents = agentsPage?.items ?? [];
      const computers = computersPage?.items ?? [];

      const computerIds = new Set<string>();
      for (const agent of rawAgents) {
        const cid = agent.runtime?.placement?.computer_id;
        if (cid) computerIds.add(cid);
      }
      for (const comp of computers) {
        if (comp.status === "online" && comp.computer_id) {
          computerIds.add(comp.computer_id);
        }
      }

      const modelsByComputer = new Map<string, readonly LocalModelView[]>();
      await Promise.all(
        [...computerIds].map(async (computerId) => {
          try {
            const res = await this.#request(
              auth,
              `/v0/tenants/${encodedTenant}/local-computers/${encodeURIComponent(computerId)}/local-models`,
            );
            if (!res.ok) return;
            const view = (await res.json()) as Partial<LocalModelsView>;
            if (Array.isArray(view.models)) {
              modelsByComputer.set(computerId, view.models);
            }
          } catch {
            // Optional local model metadata; degrade cleanly to "unknown" vision.
          }
        }),
      );

      const agents = rawAgents
        .filter((agent) => agent.actor?.id)
        .map((agent) =>
          resolveAgentOption(
            agent,
            anotherMe?.agent_actor_id,
            computers,
            modelsByComputer,
            airgapEnabled,
          ),
        )
        .sort((left, right) => {
          if (left.isAnotherMe !== right.isAnotherMe) {
            return left.isAnotherMe ? -1 : 1;
          }
          return left.displayName.localeCompare(right.displayName);
        });

      const context: PointChatAgentsContext = {
        connected: true,
        signedIn: true,
        airgapEnabled,
        ...(anotherMe?.agent_actor_id
          ? { anotherMeActorId: anotherMe.agent_actor_id }
          : {}),
        ...(anotherMe?.room_id ? { anotherMeRoomId: anotherMe.room_id } : {}),
        agents,
      };
      let configStillMatches = false;
      try {
        const latestCfg = this.#options.resolveConfig();
        const latestKey = `${latestCfg.serverUrl ?? ""}|${latestCfg.tenantId ?? ""}|${this.#isAirgapEnabled() ? "1" : "0"}`;
        configStillMatches = latestKey === cacheKey;
      } catch {
        configStillMatches = false;
      }
      if (this.#agentsCacheVersion === requestVersion && configStillMatches) {
        this.#agentsCache = {
          key: cacheKey,
          version: requestVersion,
          expiresAt: this.#now() + this.#agentCacheTtlMs,
          context,
        };
      }
      return context;
    } catch (error) {
      this.#options.log?.warn("point_chat.resolve_agents_failed", {
        error: String(error),
      });
      const canFallbackToCache =
        !options.forceRefresh &&
        !airgapEnabled &&
        this.#agentsCache !== undefined &&
        this.#agentsCache.key === cacheKey &&
        this.#agentsCache.version === requestVersion &&
        this.#agentsCache.expiresAt > this.#now();
      return {
        connected: true,
        signedIn: true,
        airgapEnabled,
        agents: canFallbackToCache ? this.#agentsCache!.context.agents : [],
        error: {
          code: "AGENTS_LOAD_FAILED",
          message: "Could not load available agents.",
        },
      };
    }
  }

  #resolveExecutionTarget(
    context: PointChatAgentsContext,
    requestedActorId: string,
  ): {
    readonly resolvedActorId: string;
    readonly selectedAgent: PointChatAgentOption | undefined;
  } {
    const trimmed = requestedActorId.trim();
    if (!trimmed) {
      return { resolvedActorId: "", selectedAgent: undefined };
    }
    if (trimmed === "another-me") {
      if (context.anotherMeActorId) {
        const selectedAgent = context.agents.find(
          (a) => a.actorId === context.anotherMeActorId,
        );
        return {
          resolvedActorId: selectedAgent ? context.anotherMeActorId : "",
          selectedAgent,
        };
      }
      const selectedAgent = context.agents.find((a) => a.isAnotherMe);
      return {
        resolvedActorId: selectedAgent?.actorId ?? "",
        selectedAgent,
      };
    }
    const selectedAgent = context.agents.find((a) => a.actorId === trimmed);
    return {
      resolvedActorId: selectedAgent ? selectedAgent.actorId : "",
      selectedAgent,
    };
  }

  async #verifyLiveAirgapBeforeWrite(params: {
    readonly resolvedActorId: string;
    readonly initialAgent: PointChatAgentOption;
  }): Promise<
    | { readonly allow: true; readonly selectedAgent: PointChatAgentOption }
    | { readonly allow: false; readonly code: string; readonly error: string }
  > {
    if (!this.#isAirgapEnabled()) {
      return { allow: true, selectedAgent: params.initialAgent };
    }
    // Always fetch a fresh catalog before EVERY Air-Gap write (createSideChat,
    // uploadAttachment, postMessage) and fail closed on any refresh error.
    const freshContext = await this.resolveAgents({ forceRefresh: true });
    if (!freshContext.connected || !freshContext.signedIn) {
      return {
        allow: false,
        code: freshContext.error?.code ?? "NOT_SIGNED_IN",
        error: freshContext.error?.message ?? "Sign in to LingerX first.",
      };
    }
    if (freshContext.error) {
      return {
        allow: false,
        code: "AIRGAP_CLOUD_BLOCKED",
        error:
          "Air-Gapped Mode could not verify that the selected Agent is still local.",
      };
    }
    const freshTarget = this.#resolveExecutionTarget(
      freshContext,
      params.resolvedActorId,
    );
    if (
      !freshTarget.selectedAgent ||
      freshTarget.selectedAgent.blockedByAirgap ||
      !freshTarget.selectedAgent.isLocal
    ) {
      return {
        allow: false,
        code: "AIRGAP_CLOUD_BLOCKED",
        error:
          "Air-Gapped Mode blocks cloud agents. Choose a local model agent instead.",
      };
    }
    return { allow: true, selectedAgent: freshTarget.selectedAgent };
  }

  async resolveParentRoomId(
    actorId: string,
    preResolvedContext?: PointChatAgentsContext,
  ): Promise<
    | {
        readonly ok: true;
        readonly roomId: string;
        readonly resolvedActorId: string;
      }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    try {
      const authResult = await this.#resolveAuth();
      if (!authResult.ok) {
        return { ok: false, code: authResult.code, error: authResult.message };
      }
      const { auth } = authResult;
      const context = preResolvedContext ?? (await this.resolveAgents());
      const { resolvedActorId, selectedAgent } = this.#resolveExecutionTarget(
        context,
        actorId,
      );
      if (!resolvedActorId) {
        return {
          ok: false,
          code: "AGENT_UNAVAILABLE",
          error: "No agent is available for Point & Chat.",
        };
      }

      if (
        resolvedActorId === context.anotherMeActorId &&
        context.anotherMeRoomId
      ) {
        return {
          ok: true,
          roomId: context.anotherMeRoomId,
          resolvedActorId,
        };
      }

      const cacheKey = `${auth.tenantId}:${resolvedActorId}`;
      const cachedRoomId = this.#directRoomCache.get(cacheKey);
      if (cachedRoomId) {
        return { ok: true, roomId: cachedRoomId, resolvedActorId };
      }

      if (this.#isAirgapEnabled() && selectedAgent) {
        const airgapCheck = await this.#verifyLiveAirgapBeforeWrite({
          resolvedActorId,
          initialAgent: selectedAgent,
        });
        if (!airgapCheck.allow) {
          return {
            ok: false,
            code: airgapCheck.code,
            error: airgapCheck.error,
          };
        }
      }

      const res = await this.#request(
        auth,
        `/v0/tenants/${encodeURIComponent(auth.tenantId)}/direct-rooms`,
        {
          method: "POST",
          body: { peer_actor_id: resolvedActorId },
        },
      );
      if (res.status === 401) {
        return {
          ok: false,
          code: "SESSION_EXPIRED",
          error: "Your LingerX session expired. Sign in again.",
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          code: "DIRECT_ROOM_FAILED",
          error: `Failed to open direct room (${res.status}).`,
        };
      }
      const room = (await res.json()) as Partial<Room>;
      if (!room.id) {
        return {
          ok: false,
          code: "DIRECT_ROOM_INVALID",
          error: "TeamHub returned an invalid direct room.",
        };
      }
      this.#directRoomCache.set(cacheKey, room.id);
      return { ok: true, roomId: room.id, resolvedActorId };
    } catch (error) {
      this.#options.log?.warn("point_chat.resolve_parent_room_failed", {
        error: String(error),
      });
      return {
        ok: false,
        code: "DIRECT_ROOM_FAILED",
        error: "Failed to open direct room.",
      };
    }
  }

  async uploadAttachment(
    sideChatId: string,
    attachment: PointChatAttachmentPayload,
    beforeUpload?: () =>
      | Promise<
          | { readonly allow: true }
          | {
              readonly allow: false;
              readonly code: string;
              readonly error: string;
            }
        >
      | { readonly allow: true }
      | {
          readonly allow: false;
          readonly code: string;
          readonly error: string;
        },
  ): Promise<
    | { readonly ok: true; readonly uploadId: string }
    | {
        readonly ok: false;
        readonly code: string;
        readonly error: string;
        readonly abortTurn?: boolean;
      }
  > {
    // Phase 1: Complete ALL pre-upload security, auth, config, catalog,
    // privacy, and Air-Gap checks before entering upload transport. Any
    // failure or exception here MUST hard-abort the turn (abortTurn: true).
    let auth: ResolvedAuth;
    let uploadUrl: URL;
    try {
      const authResult = await this.#resolveAuth();
      if (!authResult.ok) {
        return {
          ok: false,
          code: authResult.code,
          error: authResult.message,
          abortTurn: true,
        };
      }
      auth = authResult.auth;
      if (beforeUpload) {
        const verdict = await beforeUpload();
        if (!verdict.allow) {
          return {
            ok: false,
            code: verdict.code,
            error: verdict.error,
            abortTurn: true,
          };
        }
      }
      uploadUrl = new URL(
        `/v0/rooms/${encodeURIComponent(sideChatId)}/message-attachment-uploads`,
        auth.serverUrl,
      );
      if (
        this.#isAirgapEnabled() &&
        !isAirgapPermittedUrl(uploadUrl.toString())
      ) {
        return {
          ok: false,
          code: "AIRGAP_REMOTE_SERVER",
          error: "Air-Gapped Mode blocks remote servers.",
          abortTurn: true,
        };
      }
    } catch (error) {
      this.#options.log?.warn("point_chat.attachment_precheck_threw", {
        sideChatId,
        error: String(error),
      });
      let airgapOn: boolean;
      try {
        airgapOn = this.#isAirgapEnabled();
      } catch {
        airgapOn = true;
      }
      return {
        ok: false,
        code:
          airgapOn || isAirgapOrSecurityError(error)
            ? "AIRGAP_CLOUD_BLOCKED"
            : "UPLOAD_PRECHECK_FAILED",
        error:
          airgapOn || isAirgapOrSecurityError(error)
            ? "Air-Gapped Mode could not verify local model availability."
            : "Pre-upload verification failed.",
        abortTurn: true,
      };
    }

    // Phase 2a: Prepare local multipart body OUTSIDE the soft-degrade fetch
    // catch so any local error (e.g. detached ArrayBuffer TypeError) hard-aborts.
    let formData: FormData;
    let idempotencyKey: string;
    let timeoutSignal: AbortSignal;
    try {
      formData = new FormData();
      formData.set("filename", attachment.filename);
      formData.set("media_type", attachment.mediaType);
      const copied = new Uint8Array(attachment.bytes.byteLength);
      copied.set(attachment.bytes);
      formData.set(
        "content",
        new Blob([copied], { type: attachment.mediaType }),
        attachment.filename,
      );
      idempotencyKey = this.#uuid();
      timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    } catch (error) {
      this.#options.log?.warn("point_chat.attachment_prepare_threw", {
        sideChatId,
        error: String(error),
      });
      return {
        ok: false,
        code: "ATTACHMENT_PREPARE_FAILED",
        error: "Could not prepare screenshot attachment.",
        abortTurn: true,
      };
    }

    // Phase 2b: Narrow soft-degrade catch strictly around the actual fetch call.
    // Default to abortTurn: true; ONLY whitelisted fetch transport errors with a
    // fully verified non-security cause chain may softly degrade to text-only.
    let res: Response;
    try {
      res = await this.#fetch(uploadUrl, {
        method: "POST",
        headers: {
          accept: "application/json",
          cookie: auth.cookie,
          "idempotency-key": idempotencyKey,
        },
        redirect: "error",
        signal: timeoutSignal,
        body: formData,
      });
    } catch (error) {
      this.#options.log?.warn("point_chat.attachment_upload_threw", {
        sideChatId,
        error: String(error),
      });
      if (isSoftDegradableUploadTransportError(error)) {
        return {
          ok: false,
          code: "ATTACHMENT_UPLOAD_FAILED",
          error: "Screenshot upload failed.",
          abortTurn: false,
        };
      }
      if (isAirgapOrSecurityError(error)) {
        return {
          ok: false,
          code: "AIRGAP_CLOUD_BLOCKED",
          error: "Blocked by Air-Gapped Mode.",
          abortTurn: true,
        };
      }
      return {
        ok: false,
        code: "ATTACHMENT_UPLOAD_ABORTED",
        error: "Screenshot upload aborted.",
        abortTurn: true,
      };
    }

    if (!res.ok) {
      const inspected = await inspectNonOkUploadResponse(res);
      return {
        ok: false,
        code: inspected.code,
        error: inspected.error,
        abortTurn: inspected.abortTurn,
      };
    }
    let uploaded: Partial<MessageAttachmentUpload>;
    try {
      uploaded = (await res.json()) as Partial<MessageAttachmentUpload>;
    } catch (readErr) {
      const airgapBlocked = isAirgapOrSecurityError(readErr);
      return {
        ok: false,
        code: airgapBlocked
          ? "AIRGAP_CLOUD_BLOCKED"
          : "ATTACHMENT_UPLOAD_INVALID",
        error: airgapBlocked
          ? "Blocked by Air-Gapped Mode."
          : "Screenshot upload returned an unreadable response.",
        abortTurn: true,
      };
    }
    if (typeof uploaded?.id !== "string" || !uploaded.id.trim()) {
      return {
        ok: false,
        code: "ATTACHMENT_UPLOAD_INVALID",
        error: "Screenshot upload response lacked an upload ID.",
        abortTurn: true,
      };
    }
    return { ok: true, uploadId: uploaded.id.trim() };
  }

  async startSideChatTurn(input: {
    readonly actorId: string;
    readonly explicitTarget?: boolean;
    readonly prompt: string;
    readonly envelope: PointChatEnvelopeV1;
    readonly attachment?: PointChatAttachmentPayload;
    readonly title?: string;
    readonly reasoningEffort?: PointChatReasoningEffort;
    readonly beforeStep?: (
      step: "create_side_chat" | "upload_attachment" | "post_message",
    ) =>
      | { readonly allow: true }
      | {
          readonly allow: false;
          readonly code: string;
          readonly error: string;
        };
  }): Promise<PointChatStartTurnResult> {
    const trimmedPrompt = input.prompt.trim();
    if (!trimmedPrompt) {
      return {
        ok: false,
        code: "EMPTY_PROMPT",
        error: "Enter a question first.",
      };
    }

    try {
      const liveAirgapAtStart = this.#isAirgapEnabled();
      const trimmedActorId = input.actorId.trim();
      const isExplicitTarget =
        input.explicitTarget === true ||
        (Boolean(trimmedActorId) && trimmedActorId !== "another-me");
      const forceFreshCatalog = liveAirgapAtStart || isExplicitTarget;
      const agentsContext = await this.resolveAgents({
        forceRefresh: forceFreshCatalog,
      });
      if (!agentsContext.connected || !agentsContext.signedIn) {
        return {
          ok: false,
          code: agentsContext.error?.code ?? "NOT_SIGNED_IN",
          error: agentsContext.error?.message ?? "Sign in to LingerX first.",
        };
      }
      if (agentsContext.error) {
        const airgapActive =
          agentsContext.airgapEnabled || this.#isAirgapEnabled();
        return {
          ok: false,
          code: airgapActive ? "AIRGAP_CLOUD_BLOCKED" : "AGENT_UNAVAILABLE",
          error: airgapActive
            ? "Air-Gapped Mode could not verify local model availability."
            : agentsContext.error.message,
        };
      }
      const { resolvedActorId, selectedAgent } = this.#resolveExecutionTarget(
        agentsContext,
        input.actorId,
      );
      if (
        (agentsContext.airgapEnabled || this.#isAirgapEnabled()) &&
        (!resolvedActorId ||
          !selectedAgent ||
          selectedAgent.blockedByAirgap ||
          !selectedAgent.isLocal)
      ) {
        return {
          ok: false,
          code: "AIRGAP_CLOUD_BLOCKED",
          error:
            "Air-Gapped Mode blocks cloud agents. Choose a local model agent instead.",
        };
      }
      if (!resolvedActorId || !selectedAgent) {
        return {
          ok: false,
          code: "AGENT_UNAVAILABLE",
          error: "The selected Agent is no longer available.",
        };
      }

      const parentResult = await this.resolveParentRoomId(
        resolvedActorId,
        agentsContext,
      );
      if (!parentResult.ok) {
        return {
          ok: false,
          code: parentResult.code,
          error: parentResult.error,
        };
      }
      const authResult = await this.#resolveAuth();
      if (!authResult.ok) {
        return { ok: false, code: authResult.code, error: authResult.message };
      }
      const { auth } = authResult;

      const airgapBeforeCreate = await this.#verifyLiveAirgapBeforeWrite({
        resolvedActorId,
        initialAgent: selectedAgent,
      });
      if (!airgapBeforeCreate.allow) {
        return {
          ok: false,
          code: airgapBeforeCreate.code,
          error: airgapBeforeCreate.error,
        };
      }
      const preCreate = input.beforeStep?.("create_side_chat");
      if (preCreate && !preCreate.allow) {
        return { ok: false, code: preCreate.code, error: preCreate.error };
      }
      // Create an ephemeral standard Side Chat WITHOUT initial_prompt so the
      // screenshot attachment can be uploaded before Turn 1 is posted. Standard
      // Direct Room Side Chats inherit their peer Agent from `parentResult.roomId`
      // and MUST omit `target_agent_actor_id` (TeamHub rejects it on non-/btw).
      const trimmedTitle = input.title?.trim();
      const effortOverride =
        input.reasoningEffort && input.reasoningEffort !== "default"
          ? input.reasoningEffort
          : undefined;
      const createBody: SideChatCreateRequest = {
        ephemeral: true,
        ...(trimmedTitle
          ? { title: truncateCodePoints(trimmedTitle, 120) }
          : {}),
        ...(effortOverride
          ? { reasoning_effort_override: effortOverride }
          : {}),
      };
      const createRes = await this.#request(
        auth,
        `/v0/rooms/${encodeURIComponent(parentResult.roomId)}/side-chats`,
        { method: "POST", body: createBody },
      );
      if (createRes.status === 401) {
        return {
          ok: false,
          code: "SESSION_EXPIRED",
          error: "Your LingerX session expired. Sign in again.",
        };
      }
      if (!createRes.ok) {
        return {
          ok: false,
          code: "SIDE_CHAT_CREATE_FAILED",
          error: `Could not create Point & Chat session (${createRes.status}).`,
        };
      }
      const created = (await createRes.json()) as Partial<SideChatSummary>;
      if (!created.id) {
        return {
          ok: false,
          code: "SIDE_CHAT_INVALID",
          error: "TeamHub returned an invalid Side Chat.",
        };
      }

      const attachmentUploadIds: string[] = [];
      let screenshotAttached = false;
      if (input.attachment && selectedAgent.supportsVision !== false) {
        const preUpload = input.beforeStep?.("upload_attachment");
        if (preUpload && !preUpload.allow) {
          return {
            ok: false,
            sideChatId: created.id,
            parentRoomId: parentResult.roomId,
            resolvedActorId: parentResult.resolvedActorId,
            code: preUpload.code,
            error: preUpload.error,
          };
        }
        const uploaded = await this.uploadAttachment(
          created.id,
          input.attachment,
          async () => {
            const airgapBeforeUpload = await this.#verifyLiveAirgapBeforeWrite({
              resolvedActorId,
              initialAgent: selectedAgent,
            });
            if (!airgapBeforeUpload.allow) return airgapBeforeUpload;
            const postAuthGuard = input.beforeStep?.("upload_attachment");
            if (postAuthGuard && !postAuthGuard.allow) return postAuthGuard;
            return { allow: true };
          },
        );
        if (uploaded.ok) {
          attachmentUploadIds.push(uploaded.uploadId);
          screenshotAttached = true;
        } else if (uploaded.abortTurn !== false) {
          return {
            ok: false,
            sideChatId: created.id,
            parentRoomId: parentResult.roomId,
            resolvedActorId: parentResult.resolvedActorId,
            code: uploaded.code,
            error: uploaded.error,
          };
        } else {
          this.#options.log?.warn("point_chat.attachment_upload_failed", {
            sideChatId: created.id,
            code: uploaded.code,
          });
        }
      }

      const airgapBeforePost = await this.#verifyLiveAirgapBeforeWrite({
        resolvedActorId,
        initialAgent: selectedAgent,
      });
      if (!airgapBeforePost.allow) {
        return {
          ok: false,
          sideChatId: created.id,
          parentRoomId: parentResult.roomId,
          resolvedActorId: parentResult.resolvedActorId,
          code: airgapBeforePost.code,
          error: airgapBeforePost.error,
        };
      }
      const prePost = input.beforeStep?.("post_message");
      if (prePost && !prePost.allow) {
        return {
          ok: false,
          sideChatId: created.id,
          parentRoomId: parentResult.roomId,
          resolvedActorId: parentResult.resolvedActorId,
          code: prePost.code,
          error: prePost.error,
        };
      }

      const finalEnvelope: PointChatEnvelopeV1 = {
        ...input.envelope,
        screenshotAttached,
      };
      const rawMessage = formatPointChatTurnBody(finalEnvelope, trimmedPrompt);
      const sendResult = await this.#postRoomMessage(
        auth,
        created.id,
        rawMessage,
        attachmentUploadIds,
      );
      if (!sendResult.ok) {
        return {
          ok: false,
          sideChatId: created.id,
          parentRoomId: parentResult.roomId,
          resolvedActorId: parentResult.resolvedActorId,
          code: sendResult.code,
          error: sendResult.error,
        };
      }
      return {
        ok: true,
        sideChatId: created.id,
        parentRoomId: parentResult.roomId,
        resolvedActorId: parentResult.resolvedActorId,
        ...(sendResult.messageId ? { messageId: sendResult.messageId } : {}),
      };
    } catch (error) {
      this.#options.log?.warn("point_chat.start_turn_failed", {
        error: String(error),
      });
      return {
        ok: false,
        code: "REQUEST_FAILED",
        error: "Could not send your message to LingerX.",
      };
    }
  }

  async sendFollowUpTurn(input: {
    readonly sideChatId: string;
    readonly actorId: string;
    readonly explicitTarget?: boolean;
    readonly prompt: string;
    readonly envelope?: PointChatEnvelopeV1;
    readonly attachment?: PointChatAttachmentPayload;
    readonly beforeStep?: (step: "upload_attachment" | "post_message") =>
      | { readonly allow: true }
      | {
          readonly allow: false;
          readonly code: string;
          readonly error: string;
        };
  }): Promise<PointChatSendFollowUpResult> {
    const trimmedPrompt = input.prompt.trim();
    if (!trimmedPrompt) {
      return {
        ok: false,
        code: "EMPTY_PROMPT",
        error: "Enter a message first.",
      };
    }
    try {
      const liveAirgapAtStart = this.#isAirgapEnabled();
      const trimmedActorId = input.actorId.trim();
      const isExplicitTarget =
        input.explicitTarget === true ||
        (Boolean(trimmedActorId) && trimmedActorId !== "another-me");
      const forceFreshCatalog = liveAirgapAtStart || isExplicitTarget;
      const agentsContext = await this.resolveAgents({
        forceRefresh: forceFreshCatalog,
      });
      if (!agentsContext.connected || !agentsContext.signedIn) {
        return {
          ok: false,
          code: agentsContext.error?.code ?? "NOT_SIGNED_IN",
          error: agentsContext.error?.message ?? "Sign in to LingerX first.",
        };
      }
      if (agentsContext.error) {
        const airgapActive =
          agentsContext.airgapEnabled || this.#isAirgapEnabled();
        return {
          ok: false,
          code: airgapActive ? "AIRGAP_CLOUD_BLOCKED" : "AGENT_UNAVAILABLE",
          error: airgapActive
            ? "Air-Gapped Mode could not verify local model availability."
            : agentsContext.error.message,
        };
      }
      const { resolvedActorId, selectedAgent } = this.#resolveExecutionTarget(
        agentsContext,
        input.actorId,
      );
      if (
        (agentsContext.airgapEnabled || this.#isAirgapEnabled()) &&
        (!resolvedActorId ||
          !selectedAgent ||
          selectedAgent.blockedByAirgap ||
          !selectedAgent.isLocal)
      ) {
        return {
          ok: false,
          code: "AIRGAP_CLOUD_BLOCKED",
          error:
            "Air-Gapped Mode blocks cloud agents. Choose a local model agent instead.",
        };
      }
      if (!resolvedActorId || !selectedAgent) {
        return {
          ok: false,
          code: "AGENT_UNAVAILABLE",
          error: "The selected Agent is no longer available.",
        };
      }
      const authResult = await this.#resolveAuth();
      if (!authResult.ok) {
        return { ok: false, code: authResult.code, error: authResult.message };
      }
      const { auth } = authResult;
      const attachmentUploadIds: string[] = [];
      let screenshotAttached = false;
      if (input.attachment && selectedAgent.supportsVision !== false) {
        const preUpload = input.beforeStep?.("upload_attachment");
        if (preUpload && !preUpload.allow) {
          return { ok: false, code: preUpload.code, error: preUpload.error };
        }
        const uploaded = await this.uploadAttachment(
          input.sideChatId,
          input.attachment,
          async () => {
            const airgapBeforeUpload = await this.#verifyLiveAirgapBeforeWrite({
              resolvedActorId,
              initialAgent: selectedAgent,
            });
            if (!airgapBeforeUpload.allow) return airgapBeforeUpload;
            const postAuthGuard = input.beforeStep?.("upload_attachment");
            if (postAuthGuard && !postAuthGuard.allow) return postAuthGuard;
            return { allow: true };
          },
        );
        if (uploaded.ok) {
          attachmentUploadIds.push(uploaded.uploadId);
          screenshotAttached = true;
        } else if (uploaded.abortTurn !== false) {
          return { ok: false, code: uploaded.code, error: uploaded.error };
        }
      }
      const airgapBeforePost = await this.#verifyLiveAirgapBeforeWrite({
        resolvedActorId,
        initialAgent: selectedAgent,
      });
      if (!airgapBeforePost.allow) {
        return {
          ok: false,
          code: airgapBeforePost.code,
          error: airgapBeforePost.error,
        };
      }
      const prePost = input.beforeStep?.("post_message");
      if (prePost && !prePost.allow) {
        return { ok: false, code: prePost.code, error: prePost.error };
      }
      const rawMessage = input.envelope
        ? formatPointChatTurnBody(
            {
              ...input.envelope,
              screenshotAttached,
            },
            trimmedPrompt,
          )
        : trimmedPrompt;
      return await this.#postRoomMessage(
        auth,
        input.sideChatId,
        rawMessage,
        attachmentUploadIds,
      );
    } catch (error) {
      this.#options.log?.warn("point_chat.followup_failed", {
        error: String(error),
      });
      return {
        ok: false,
        code: "REQUEST_FAILED",
        error: "Could not send follow-up message.",
      };
    }
  }

  async #postRoomMessage(
    auth: ResolvedAuth,
    roomId: string,
    rawMessage: string,
    attachmentUploadIds: readonly string[],
  ): Promise<PointChatSendFollowUpResult> {
    const body: MessageCreateRequest = {
      raw_message: rawMessage,
      segments: [{ type: "text", content: rawMessage }],
      ...(attachmentUploadIds.length > 0
        ? { attachment_upload_ids: [...attachmentUploadIds] }
        : {}),
    };
    const res = await this.#request(
      auth,
      `/v0/rooms/${encodeURIComponent(roomId)}/messages`,
      {
        method: "POST",
        body,
        headers: { "idempotency-key": this.#uuid() },
      },
    );
    if (res.status === 401) {
      return {
        ok: false,
        code: "SESSION_EXPIRED",
        error: "Your LingerX session expired. Sign in again.",
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        code: "MESSAGE_POST_FAILED",
        error: `Failed to post message (${res.status}).`,
      };
    }
    try {
      const created = (await res.json()) as { id?: unknown };
      const messageId =
        typeof created.id === "string" && created.id.trim()
          ? created.id.trim()
          : undefined;
      return { ok: true, ...(messageId ? { messageId } : {}) };
    } catch {
      return { ok: true };
    }
  }

  async cancelRun(sideChatId: string, runId: string): Promise<boolean> {
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) return false;
    try {
      const res = await this.#request(
        authResult.auth,
        `/v0/rooms/${encodeURIComponent(sideChatId)}/runs/${encodeURIComponent(runId)}/cancel`,
        {
          method: "POST",
          body: { request_id: this.#uuid() },
        },
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  async promoteSideChat(input: {
    readonly parentRoomId: string;
    readonly sideChatId: string;
  }): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, error: authResult.message };
    }
    try {
      const body: SideChatUpdateRequest = { promote: true };
      const res = await this.#request(
        authResult.auth,
        `/v0/rooms/${encodeURIComponent(input.parentRoomId)}/side-chats/${encodeURIComponent(input.sideChatId)}`,
        { method: "PATCH", body },
      );
      if (res.status === 401) {
        return {
          ok: false,
          error: "Your LingerX session expired. Sign in again.",
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          error: `Could not open conversation in main window (${res.status}).`,
        };
      }
      return { ok: true };
    } catch (error) {
      this.#options.log?.warn("point_chat.promote_failed", {
        error: String(error),
      });
      return {
        ok: false,
        error: "Could not open conversation in main window.",
      };
    }
  }

  async transcribeWav(input: {
    readonly audioWavBase64: string;
    readonly language?: string;
  }): Promise<
    | { readonly ok: true; readonly transcript: string }
    | { readonly ok: false; readonly error: string }
  > {
    const audioWavBase64 = input.audioWavBase64.trim();
    if (
      audioWavBase64.length < 44 ||
      audioWavBase64.length > MAX_WAV_BASE64_CHARS
    ) {
      return { ok: false, error: "Invalid audio recording payload." };
    }
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, error: authResult.message };
    }
    try {
      const res = await this.#request(
        authResult.auth,
        "/v1/voice-companion/audio/transcribe",
        {
          method: "POST",
          body: {
            audio_wav_base64: audioWavBase64,
            ...(input.language?.trim()
              ? { language: input.language.trim() }
              : {}),
            mime_type: "audio/wav",
          },
          timeoutMs: TRANSCRIBE_TIMEOUT_MS,
        },
      );
      if (!res.ok) {
        return {
          ok: false,
          error: `Speech transcription failed (${res.status}).`,
        };
      }
      const parsed = (await res.json()) as { transcript?: unknown };
      if (typeof parsed.transcript !== "string") {
        return { ok: false, error: "Speech transcription returned no text." };
      }
      return { ok: true, transcript: parsed.transcript.trim() };
    } catch (error) {
      this.#options.log?.warn("point_chat.transcribe_failed", {
        error: String(error),
      });
      return {
        ok: false,
        error: "Voice transcription service is unavailable.",
      };
    }
  }

  async fetchSnapshot(
    sideChatId: string,
    ordinalByRun: Map<string, number>,
    activityByRun: Map<
      string,
      { readonly kind: PointChatActivityKind; readonly label: string }
    >,
    signal?: AbortSignal,
  ): Promise<PointChatWatchSnapshot | null> {
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) return null;
    const { auth } = authResult;
    const encodedRoom = encodeURIComponent(sideChatId);

    const [messagesRes, statusesRes] = await Promise.all([
      this.#request(auth, `/v0/rooms/${encodedRoom}/messages`, { signal }),
      this.#request(auth, `/v0/rooms/${encodedRoom}/run-statuses`, {
        signal,
      }).catch(() => null),
    ]);

    let messages: PointChatTurnMessage[] = [];
    if (messagesRes.ok) {
      const page = (await messagesRes.json()) as Partial<MessagePage>;
      messages = (page.items ?? [])
        .filter((item) => item.message_kind === "conversation")
        .map((item) => toPointChatTurnMessage(item));
    }

    let activeRun: PointChatActiveRunInfo | null = null;
    let activeRunKnown = false;
    let error: { readonly code: string; readonly message: string } | null =
      null;

    if (statusesRes && statusesRes.ok) {
      try {
        const list = (await statusesRes.json()) as Partial<RoomRunStatusList>;
        if (Array.isArray(list.items)) {
          activeRunKnown = true;
          const runs = list.items;
          const current = runs.find(
            (run) => !run.replied && run.status === "active",
          );
          if (current) {
            const prevActivity = activityByRun.get(current.run_id) ?? {
              kind: "thinking" as const,
              label: current.queued
                ? "Queued\u2026"
                : current.visibility_title?.trim() ||
                  ACTIVITY_DEFAULT_LABELS.thinking,
            };
            const updatedActivity = await this.#pollRuntimePresentationEvents(
              auth,
              sideChatId,
              current,
              ordinalByRun,
              prevActivity,
              signal,
            );
            activityByRun.set(current.run_id, updatedActivity);
            activeRun = {
              runId: current.run_id,
              status: current.queued ? "queued" : "running",
              activityKind: updatedActivity.kind,
              activityLabel: updatedActivity.label,
            };
          } else {
            const latest = selectLatestRun(runs);
            if (
              latest &&
              (latest.status === "aborted" || Boolean(latest.failure)) &&
              latest.failure
            ) {
              error = {
                code: latest.failure.code || "RUN_FAILED",
                message:
                  latest.failure.detail ||
                  latest.failure.code ||
                  "Agent run failed.",
              };
            }
          }
        }
      } catch {
        activeRunKnown = false;
      }
    }

    return { messages, activeRun, activeRunKnown, error };
  }

  async #pollRuntimePresentationEvents(
    auth: ResolvedAuth,
    sideChatId: string,
    run: RoomRunStatus,
    ordinalByRun: Map<string, number>,
    fallback: { readonly kind: PointChatActivityKind; readonly label: string },
    signal?: AbortSignal,
  ): Promise<{ readonly kind: PointChatActivityKind; readonly label: string }> {
    let after = ordinalByRun.get(run.run_id) ?? 0;
    let current = fallback;
    try {
      const encodedRoom = encodeURIComponent(sideChatId);
      const encodedRun = encodeURIComponent(run.run_id);
      const res = await this.#request(
        auth,
        `/v0/rooms/${encodedRoom}/runs/${encodedRun}/runtime-presentation-events?after=${after}&limit=${PRESENTATION_EVENTS_LIMIT}`,
        { signal },
      );
      if (!res.ok) return current;
      const page = (await res.json()) as Partial<RuntimePresentationEventPage>;
      const items = page.items ?? [];
      if (items.length > 0) {
        current = deriveActivityFromPresentationEvents(items, current);
      }
      const throughOrdinal = parseOrdinal(page.published_through_ordinal);
      if (throughOrdinal !== undefined && throughOrdinal > after) {
        after = throughOrdinal;
      } else if (items.length > 0) {
        const last = items[items.length - 1];
        const lastOrdinal = parseOrdinal(last?.event_ordinal);
        if (lastOrdinal !== undefined && lastOrdinal > after) {
          after = lastOrdinal;
        }
      }
      ordinalByRun.set(run.run_id, after);
    } catch {
      // Presentation events are best-effort; keep last known activity state.
    }
    return current;
  }

  /**
   * Watches a Side Chat in real time over `/v0/events?room={sideChatId}:{seq}`
   * SSE combined with incremental `runtime-presentation-events` fetching and a
   * 1200ms poll fallback whenever SSE drops or while an active run is working.
   */
  watchSideChat(input: {
    readonly sideChatId: string;
    readonly onUpdate: (snapshot: PointChatWatchSnapshot) => void;
    readonly signal: AbortSignal;
    readonly isExpectingRun?: () => boolean;
  }): Promise<void> {
    const { sideChatId, onUpdate, signal, isExpectingRun } = input;
    const ordinalByRun = new Map<string, number>();
    const activityByRun = new Map<
      string,
      { readonly kind: PointChatActivityKind; readonly label: string }
    >();
    let refreshInFlight = false;
    let refreshQueued = false;
    let lastActive = true;
    let sseConnected = false;

    const runRefresh = async (): Promise<void> => {
      if (signal.aborted) return;
      if (refreshInFlight) {
        refreshQueued = true;
        return;
      }
      refreshInFlight = true;
      try {
        const snap = await this.fetchSnapshot(
          sideChatId,
          ordinalByRun,
          activityByRun,
          signal,
        );
        if (snap && !signal.aborted) {
          onUpdate(snap);
          lastActive =
            snap.activeRunKnown === false ||
            snap.activeRun !== null ||
            isExpectingRun?.() === true;
        }
      } catch {
        // Transient network hiccup retried on next SSE event or poll tick.
      } finally {
        refreshInFlight = false;
        if (refreshQueued && !signal.aborted) {
          refreshQueued = false;
          void runRefresh();
        }
      }
    };

    const pollTimer = setInterval(() => {
      if (signal.aborted) return;
      if (!sseConnected || lastActive) {
        void runRefresh();
      }
    }, this.#pollIntervalMs);
    pollTimer.unref?.();

    const cleanup = (): void => {
      clearInterval(pollTimer);
    };
    signal.addEventListener("abort", cleanup, { once: true });

    const streamLoop = async (): Promise<void> => {
      let roomSeq = 0;
      const authInitial = await this.#resolveAuth();
      if (authInitial.ok) {
        try {
          const seqRes = await this.#request(
            authInitial.auth,
            `/v0/rooms/${encodeURIComponent(sideChatId)}/events?after=0&limit=1`,
            { signal },
          );
          if (seqRes.ok) {
            const page = (await seqRes.json()) as Partial<RoomEventPage>;
            if (typeof page.latest_room_seq === "number") {
              roomSeq = page.latest_room_seq;
            }
          }
        } catch {
          // Start from cursor 0 when initial watermark read fails.
        }
      }

      await runRefresh();

      while (!signal.aborted) {
        const authResult = await this.#resolveAuth();
        if (!authResult.ok) {
          sseConnected = false;
          await waitAbortable(SSE_RECONNECT_DELAY_MS, signal);
          continue;
        }
        const idle = new AbortController();
        let idleTimer = setTimeout(() => idle.abort(), SSE_IDLE_TIMEOUT_MS);
        idleTimer.unref?.();
        const resetIdle = (): void => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => idle.abort(), SSE_IDLE_TIMEOUT_MS);
          idleTimer.unref?.();
        };

        try {
          const url = new URL("/v0/events", authResult.auth.serverUrl);
          url.searchParams.append("room", `${sideChatId}:${String(roomSeq)}`);
          if (
            this.#isAirgapEnabled() &&
            !isAirgapPermittedUrl(url.toString())
          ) {
            sseConnected = false;
            return;
          }
          const response = await this.#fetch(url, {
            headers: {
              accept: "text/event-stream",
              cookie: authResult.auth.cookie,
            },
            redirect: "error",
            signal: AbortSignal.any([signal, idle.signal]),
          });
          if (!response.ok || !response.body) {
            await response.body?.cancel().catch(() => undefined);
            sseConnected = false;
            await waitAbortable(SSE_RECONNECT_DELAY_MS, signal);
            continue;
          }

          sseConnected = true;
          const body = response.body;
          async function* chunks(): AsyncGenerator<Uint8Array> {
            for await (const chunk of body) {
              resetIdle();
              yield chunk;
            }
          }
          for await (const sseEvent of parseSse(chunks())) {
            if (signal.aborted) break;
            const parsedSeq = extractRoomSeq(sseEvent.data, sideChatId);
            if (parsedSeq !== undefined && parsedSeq > roomSeq) {
              roomSeq = parsedSeq;
            }
            if (
              shouldRefreshForSseEvent(
                sseEvent.event,
                sseEvent.data,
                sideChatId,
              )
            ) {
              void runRefresh();
            }
          }
        } catch {
          // Dropped stream falls back to 1200ms polling and retries SSE.
        } finally {
          clearTimeout(idleTimer);
          sseConnected = false;
        }

        if (!signal.aborted) {
          await waitAbortable(SSE_RECONNECT_DELAY_MS, signal);
        }
      }
    };

    return streamLoop().finally(cleanup);
  }

  /**
   * Fallback Pocket Note persistence when QuickNoteModule is not mounted.
   * Calls TeamHub's `/v0/tenants/{tenantId}/me/pocket-notes/today` with
   * optimistic concurrency retries and never fakes success when offline or
   * unauthenticated.
   */
  async appendPocketNote(
    rawNote: string,
    beforeWrite?: () =>
      | { readonly allow: true }
      | { readonly allow: false; readonly error?: string },
  ): Promise<
    | {
        readonly ok: true;
        readonly tenantId: string;
        readonly date: string;
        readonly updatedAt?: string;
      }
    | {
        readonly ok: false;
        readonly code?: string;
        readonly error: string;
      }
  > {
    const note = rawNote.trim();
    if (!note) {
      return { ok: false, error: "Nothing to save." };
    }
    const preAuthCheck = beforeWrite?.();
    if (preAuthCheck && !preAuthCheck.allow) {
      return {
        ok: false,
        code: "PRIVACY_BLOCKED",
        error:
          preAuthCheck.error ||
          "Protected content is blocked by local privacy guardrails.",
      };
    }
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, error: authResult.message };
    }
    const { auth } = authResult;
    const base = `/v0/tenants/${encodeURIComponent(auth.tenantId)}/me/pocket-notes`;
    const MAX_RETRIES = 2;
    const MAX_NOTE_LENGTH = 50_000;
    try {
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
        const preGetCheck = beforeWrite?.();
        if (preGetCheck && !preGetCheck.allow) {
          return {
            ok: false,
            code: "PRIVACY_BLOCKED",
            error:
              preGetCheck.error ||
              "Protected content is blocked by local privacy guardrails.",
          };
        }
        const pageRes = await this.#request(auth, base);
        if (pageRes.status === 401) {
          return {
            ok: false,
            error: "Your LingerX session expired. Sign in again.",
          };
        }
        if (!pageRes.ok) {
          return { ok: false, error: "Could not read today's Pocket Note." };
        }
        const page = (await pageRes.json()) as Partial<PocketNotePage>;
        if (typeof page.today !== "string" || !Array.isArray(page.items)) {
          return { ok: false, error: "Could not read today's Pocket Note." };
        }
        const todayItem = page.items.find((item) => item.date === page.today);
        const todayText = todayItem?.text ?? "";
        const expectedUpdatedAt =
          !todayItem || todayText === ""
            ? ""
            : todayItem.updated_at || undefined;
        const text = todayText ? `${todayText.trimEnd()}\n\n${note}` : note;
        if (text.length > MAX_NOTE_LENGTH) {
          return {
            ok: false,
            error: "Today's Pocket Note is too long to append.",
          };
        }
        const prePutCheck = beforeWrite?.();
        if (prePutCheck && !prePutCheck.allow) {
          return {
            ok: false,
            code: "PRIVACY_BLOCKED",
            error:
              prePutCheck.error ||
              "Protected content is blocked by local privacy guardrails.",
          };
        }
        const updateBody: PocketNoteUpdateRequest = {
          text,
          ...(expectedUpdatedAt !== undefined
            ? { expected_updated_at: expectedUpdatedAt }
            : {}),
        };
        const savedRes = await this.#request(auth, `${base}/today`, {
          method: "PUT",
          body: updateBody,
        });
        if (savedRes.status === 401) {
          return {
            ok: false,
            error: "Your LingerX session expired. Sign in again.",
          };
        }
        if (savedRes.status === 409) {
          if (attempt < MAX_RETRIES) continue;
          return {
            ok: false,
            error: "Pocket Note changed concurrently. Try again.",
          };
        }
        if (!savedRes.ok) {
          return { ok: false, error: "Could not save to Pocket Note." };
        }
        let savedDate = page.today;
        let updatedAt: string | undefined;
        try {
          const saved = (await savedRes.json()) as Partial<PocketNote>;
          if (typeof saved.date === "string" && saved.date) {
            savedDate = saved.date;
          }
          if (typeof saved.updated_at === "string" && saved.updated_at) {
            updatedAt = saved.updated_at;
          }
        } catch {
          // Responses without JSON body still saved successfully.
        }
        return {
          ok: true,
          tenantId: auth.tenantId,
          date: savedDate,
          ...(updatedAt ? { updatedAt } : {}),
        };
      }
      return {
        ok: false,
        error: "Pocket Note changed concurrently. Try again.",
      };
    } catch (error) {
      this.#options.log?.warn("point_chat.pocket_note_failed", {
        error: String(error),
      });
      return { ok: false, error: "Could not save to Pocket Note." };
    }
  }
}

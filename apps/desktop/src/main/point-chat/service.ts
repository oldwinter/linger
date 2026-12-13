import { randomUUID } from "node:crypto";

import { isAirgapPermittedUrl } from "@linger/service-kit/airgap";
import {
  findRuntimeModelMatch,
  managedPiModelSource,
  normalizeLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type {
  PointChatActivityKind,
  PointChatAgentOption,
  PointChatCaptureSummary,
  PointChatEnvelopeV1,
  PointChatTurnMessage,
} from "../../shared/point-chat.js";
import { parseSse } from "../imessage-teamhub.js";
import type { Logger } from "../log.js";
import {
  formatPointChatTurnBody,
  parsePointChatEnvelope,
} from "./context-envelope.js";

type Schemas = components["schemas"];
type AnotherMe = Schemas["AnotherMe"];
type LocalComputer = Schemas["LocalComputer"];
type LocalComputerPage = Schemas["LocalComputerPage"];
type LocalModelView = Schemas["LocalModelView"];
type LocalModelsView = Schemas["LocalModelsView"];
type Message = Schemas["Message"];
type MessageAttachmentUpload = Schemas["MessageAttachmentUpload"];
type MessageCreateRequest = Schemas["MessageCreateRequest"];
type MessagePage = Schemas["MessagePage"];
type Room = Schemas["Room"];
type RoomEventPage = Schemas["RoomEventPage"];
type RoomRunStatus = Schemas["RoomRunStatus"];
type RoomRunStatusList = Schemas["RoomRunStatusList"];
type RuntimePresentationEventPage = Schemas["RuntimePresentationEventPage"];
type RuntimePresentationEventRecord = Schemas["RuntimePresentationEventRecord"];
type SideChatCreateRequest = Schemas["SideChatCreateRequest"];
type SideChatSummary = Schemas["SideChatSummary"];
type SideChatUpdateRequest = Schemas["SideChatUpdateRequest"];
type TenantAgent = Schemas["TenantAgent"];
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
  readonly error: { readonly code: string; readonly message: string } | null;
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
  readonly expiresAt: number;
  readonly context: PointChatAgentsContext;
}

const ACTIVITY_KIND_MAP: Readonly<Record<string, PointChatActivityKind>> = {
  read: "read",
  message_read: "read",
  search: "search",
  review: "search",
  browse: "browse",
  command: "command",
  tool: "command",
  recovery: "command",
  file_change: "file_change",
  image: "image",
  delegation: "delegation",
  response: "response",
  message: "response",
  interaction: "response",
};

const ACTIVITY_DEFAULT_LABELS: Readonly<Record<PointChatActivityKind, string>> =
  {
    thinking: "Thinking\u2026",
    read: "Reading\u2026",
    search: "Searching\u2026",
    browse: "Browsing\u2026",
    command: "Running command\u2026",
    file_change: "Editing files\u2026",
    image: "Inspecting image\u2026",
    delegation: "Delegating\u2026",
    response: "Writing response\u2026",
  };

export function mapRuntimeActivityKind(rawKind: string): PointChatActivityKind {
  return ACTIVITY_KIND_MAP[rawKind] ?? "thinking";
}

export function deriveActivityFromPresentationEvents(
  records: readonly RuntimePresentationEventRecord[],
  initial: {
    readonly kind: PointChatActivityKind;
    readonly label: string;
  } = { kind: "thinking", label: ACTIVITY_DEFAULT_LABELS.thinking },
): { readonly kind: PointChatActivityKind; readonly label: string } {
  let kind = initial.kind;
  let label = initial.label;

  for (const record of records) {
    const ev = record.event;
    if (!ev || typeof ev !== "object") continue;
    switch (ev.type) {
      case "status.changed":
        if (ev.status === "queued") {
          kind = "thinking";
          label =
            ev.stage === "loading_local_model"
              ? "Loading local model\u2026"
              : ev.title?.trim() || "Queued\u2026";
        } else if (ev.status === "thinking" || ev.status === "working") {
          kind = "thinking";
          label = ev.title?.trim() || ACTIVITY_DEFAULT_LABELS.thinking;
        }
        break;
      case "activity.started":
        kind = mapRuntimeActivityKind(ev.kind);
        label = ev.title?.trim() || ACTIVITY_DEFAULT_LABELS[kind];
        break;
      case "activity.updated":
        if (ev.detail?.trim()) {
          label = ev.detail.trim();
        }
        break;
      case "presentation.output_created":
        kind = "response";
        label = ACTIVITY_DEFAULT_LABELS.response;
        break;
      default:
        break;
    }
  }
  return { kind, label };
}

function envelopeToCaptureSummary(
  envelope: PointChatEnvelopeV1,
): PointChatCaptureSummary {
  return {
    mode: envelope.mode,
    appName: envelope.app,
    ...(envelope.label ? { label: envelope.label } : {}),
    ...(envelope.windowTitle ? { windowTitle: envelope.windowTitle } : {}),
    ...(envelope.browserUrl ? { browserUrl: envelope.browserUrl } : {}),
    ...(envelope.role ? { role: envelope.role } : {}),
    ...(envelope.text ? { text: envelope.text } : {}),
    ...(envelope.surrounding ? { surrounding: envelope.surrounding } : {}),
    ...(envelope.isSecure ? { isSecure: true } : {}),
    ...(envelope.screenshotAttached ? { screenshotAttached: true } : {}),
  };
}

export function toPointChatTurnMessage(msg: Message): PointChatTurnMessage {
  const role: "human" | "agent" =
    msg.author?.kind === "agent" ? "agent" : "human";
  const rawBody = msg.raw_message ?? "";
  if (role === "human") {
    const parsed = parsePointChatEnvelope(rawBody);
    if (parsed.envelope) {
      return {
        id: msg.id,
        role,
        body: parsed.prompt,
        createdAt: msg.created_at ?? "",
        captureSummary: envelopeToCaptureSummary(parsed.envelope),
      };
    }
  }
  return {
    id: msg.id,
    role,
    body: rawBody,
    createdAt: msg.created_at ?? "",
  };
}

function matchLocalModelForAgent(
  agent: TenantAgent,
  modelsByComputer: ReadonlyMap<string, readonly LocalModelView[]>,
): LocalModelView | undefined {
  const computerId = agent.runtime?.placement?.computer_id;
  const modelId = agent.runtime?.model?.trim() ?? "";
  const normalized = normalizeLocalPiModel(modelId) ?? "";
  const candidates: readonly LocalModelView[] = computerId
    ? (modelsByComputer.get(computerId) ?? [])
    : [...modelsByComputer.values()].flat();

  const byUser = candidates.find((entry) =>
    entry.used_by?.some(
      (u) =>
        u.agent_id === agent.actor.id ||
        u.agent_id === agent.agent_management_id,
    ),
  );
  if (byUser) return byUser;

  if (!normalized) return undefined;
  return candidates.find((entry) => {
    const id = entry.model?.id;
    if (!id) return false;
    return (
      id === modelId ||
      id === normalized ||
      normalized.endsWith(`/${id}`) ||
      normalized.startsWith(`localmodels-lib-${id}/`)
    );
  });
}

function resolveAgentOption(
  agent: TenantAgent,
  anotherMeActorId: string | undefined,
  computers: readonly LocalComputer[],
  modelsByComputer: ReadonlyMap<string, readonly LocalModelView[]>,
  airgapEnabled: boolean,
): PointChatAgentOption {
  const modelId = agent.runtime?.model?.trim() || undefined;
  const runtimeType = agent.runtime?.placement?.runtime_type;
  const computerId = agent.runtime?.placement?.computer_id;
  const matchedComputer = computerId
    ? computers.find((c) => c.computer_id === computerId)
    : computers[0];
  const matchedRuntime = runtimeType
    ? matchedComputer?.runtimes?.find((r) => r.type === runtimeType)
    : undefined;
  const matchedRuntimeModel =
    modelId && runtimeType
      ? findRuntimeModelMatch(matchedRuntime?.models, runtimeType, modelId)
      : undefined;

  const matchedLocalView = matchLocalModelForAgent(agent, modelsByComputer);
  const piSource = managedPiModelSource(modelId);
  const isLocal = piSource === "local" || matchedLocalView !== undefined;
  const supportsVision: boolean | "unknown" =
    matchedLocalView?.model !== undefined
      ? Boolean(matchedLocalView.model.vision)
      : "unknown";
  const modelLabel =
    matchedLocalView?.model?.name ||
    matchedRuntimeModel?.label ||
    modelId ||
    "Default";

  return {
    actorId: agent.actor.id,
    displayName: agent.actor.display_name || "Another Me",
    ...(agent.avatar_key ? { avatarKey: agent.avatar_key } : {}),
    isAnotherMe: Boolean(
      anotherMeActorId && agent.actor.id === anotherMeActorId,
    ),
    ...(modelId ? { modelId } : {}),
    modelLabel,
    isLocal,
    supportsVision,
    blockedByAirgap: airgapEnabled && !isLocal,
  };
}

export class PointChatService {
  readonly #options: PointChatServiceOptions;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #uuid: () => string;
  readonly #pollIntervalMs: number;
  readonly #agentCacheTtlMs: number;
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
    this.#agentsCache = undefined;
    this.#directRoomCache.clear();
  }

  #isAirgapEnabled(): boolean {
    return this.#options.isAirgapEnabled?.() === true;
  }

  async #resolveAuth(): Promise<AuthOutcome> {
    const { serverUrl, tenantId } = this.#options.resolveConfig();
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
    const cookie = await this.#options.sessionCookie(serverUrl);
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
      throw new Error("Blocked by Air-Gapped Mode");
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

      const anotherMe = anotherMeRes.ok
        ? ((await anotherMeRes.json()) as Partial<AnotherMe>)
        : undefined;
      const agentsPage = agentsRes.ok
        ? ((await agentsRes.json()) as Partial<TenantAgentPage>)
        : undefined;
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
      this.#agentsCache = {
        key: cacheKey,
        expiresAt: this.#now() + this.#agentCacheTtlMs,
        context,
      };
      return context;
    } catch (error) {
      this.#options.log?.warn("point_chat.resolve_agents_failed", {
        error: String(error),
      });
      return {
        connected: true,
        signedIn: true,
        airgapEnabled,
        agents: this.#agentsCache?.context.agents ?? [],
        error: {
          code: "AGENTS_LOAD_FAILED",
          message: "Could not load available agents.",
        },
      };
    }
  }

  async resolveParentRoomId(actorId: string): Promise<
    | {
        readonly ok: true;
        readonly roomId: string;
        readonly resolvedActorId: string;
      }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, code: authResult.code, error: authResult.message };
    }
    const { auth } = authResult;
    const context = await this.resolveAgents();
    const resolvedActorId =
      actorId === "another-me"
        ? (context.anotherMeActorId ?? context.agents[0]?.actorId ?? "")
        : actorId;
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
  }

  async uploadAttachment(
    sideChatId: string,
    attachment: PointChatAttachmentPayload,
  ): Promise<
    | { readonly ok: true; readonly uploadId: string }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, code: authResult.code, error: authResult.message };
    }
    const { auth } = authResult;
    const formData = new FormData();
    formData.set("filename", attachment.filename);
    formData.set("media_type", attachment.mediaType);
    const copied = new Uint8Array(attachment.bytes.byteLength);
    copied.set(attachment.bytes);
    formData.set(
      "content",
      new Blob([copied], { type: attachment.mediaType }),
      attachment.filename,
    );

    const res = await this.#request(
      auth,
      `/v0/rooms/${encodeURIComponent(sideChatId)}/message-attachment-uploads`,
      {
        method: "POST",
        formData,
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
        code: "ATTACHMENT_UPLOAD_FAILED",
        error: `Screenshot upload failed (${res.status}).`,
      };
    }
    const uploaded = (await res.json()) as Partial<MessageAttachmentUpload>;
    if (!uploaded.id) {
      return {
        ok: false,
        code: "ATTACHMENT_UPLOAD_INVALID",
        error: "Screenshot upload response lacked an upload ID.",
      };
    }
    return { ok: true, uploadId: uploaded.id };
  }

  async startSideChatTurn(input: {
    readonly actorId: string;
    readonly prompt: string;
    readonly envelope: PointChatEnvelopeV1;
    readonly attachment?: PointChatAttachmentPayload;
    readonly title?: string;
  }): Promise<PointChatStartTurnResult> {
    const trimmedPrompt = input.prompt.trim();
    if (!trimmedPrompt) {
      return {
        ok: false,
        code: "EMPTY_PROMPT",
        error: "Enter a question first.",
      };
    }
    const agentsContext = await this.resolveAgents();
    if (!agentsContext.connected || !agentsContext.signedIn) {
      return {
        ok: false,
        code: agentsContext.error?.code ?? "NOT_SIGNED_IN",
        error: agentsContext.error?.message ?? "Sign in to LingerX first.",
      };
    }
    const selectedAgent =
      input.actorId === "another-me"
        ? (agentsContext.agents.find((a) => a.isAnotherMe) ??
          agentsContext.agents[0])
        : agentsContext.agents.find((a) => a.actorId === input.actorId);
    if (agentsContext.airgapEnabled && selectedAgent?.blockedByAirgap) {
      return {
        ok: false,
        code: "AIRGAP_CLOUD_BLOCKED",
        error:
          "Air-Gapped Mode blocks cloud agents. Choose a local model agent instead.",
      };
    }

    const parentResult = await this.resolveParentRoomId(input.actorId);
    if (!parentResult.ok) {
      return { ok: false, code: parentResult.code, error: parentResult.error };
    }
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, code: authResult.code, error: authResult.message };
    }
    const { auth } = authResult;

    try {
      // Create an ephemeral Side Chat WITHOUT initial_prompt so the screenshot
      // attachment can be uploaded into the Side Chat before Turn 1 is posted.
      const createBody: SideChatCreateRequest = {
        ephemeral: true,
        target_agent_actor_id: parentResult.resolvedActorId,
        ...(input.title?.trim()
          ? { title: input.title.trim().slice(0, 120) }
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
      if (input.attachment && selectedAgent?.supportsVision !== false) {
        const uploaded = await this.uploadAttachment(
          created.id,
          input.attachment,
        );
        if (uploaded.ok) {
          attachmentUploadIds.push(uploaded.uploadId);
          screenshotAttached = true;
        } else {
          this.#options.log?.warn("point_chat.attachment_upload_failed", {
            sideChatId: created.id,
            code: uploaded.code,
          });
        }
      }

      const finalEnvelope: PointChatEnvelopeV1 = {
        ...input.envelope,
        ...(screenshotAttached ? { screenshotAttached: true } : {}),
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
          code: sendResult.code,
          error: sendResult.error,
        };
      }
      return {
        ok: true,
        sideChatId: created.id,
        parentRoomId: parentResult.roomId,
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
    readonly prompt: string;
    readonly envelope?: PointChatEnvelopeV1;
    readonly attachment?: PointChatAttachmentPayload;
  }): Promise<PointChatSendFollowUpResult> {
    const trimmedPrompt = input.prompt.trim();
    if (!trimmedPrompt) {
      return {
        ok: false,
        code: "EMPTY_PROMPT",
        error: "Enter a message first.",
      };
    }
    const agentsContext = await this.resolveAgents();
    const selectedAgent = agentsContext.agents.find(
      (a) =>
        a.actorId === input.actorId ||
        (input.actorId === "another-me" && a.isAnotherMe),
    );
    if (agentsContext.airgapEnabled && selectedAgent?.blockedByAirgap) {
      return {
        ok: false,
        code: "AIRGAP_CLOUD_BLOCKED",
        error:
          "Air-Gapped Mode blocks cloud agents. Choose a local model agent instead.",
      };
    }
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, code: authResult.code, error: authResult.message };
    }
    const { auth } = authResult;
    try {
      const attachmentUploadIds: string[] = [];
      let screenshotAttached = false;
      if (input.attachment && selectedAgent?.supportsVision !== false) {
        const uploaded = await this.uploadAttachment(
          input.sideChatId,
          input.attachment,
        );
        if (uploaded.ok) {
          attachmentUploadIds.push(uploaded.uploadId);
          screenshotAttached = true;
        }
      }
      const rawMessage = input.envelope
        ? formatPointChatTurnBody(
            {
              ...input.envelope,
              ...(screenshotAttached ? { screenshotAttached: true } : {}),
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
        { method: "POST" },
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
      this.#request(auth, `/v0/rooms/${encodedRoom}/run-statuses`, { signal }),
    ]);

    let messages: PointChatTurnMessage[] = [];
    if (messagesRes.ok) {
      const page = (await messagesRes.json()) as Partial<MessagePage>;
      messages = (page.items ?? [])
        .filter((item) => item.message_kind === "conversation")
        .map((item) => toPointChatTurnMessage(item));
    }

    let activeRun: PointChatActiveRunInfo | null = null;
    let error: { readonly code: string; readonly message: string } | null =
      null;

    if (statusesRes.ok) {
      const list = (await statusesRes.json()) as Partial<RoomRunStatusList>;
      const runs = list.items ?? [];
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
        const failed = runs.find(
          (run) => run.status === "aborted" || Boolean(run.failure),
        );
        if (failed?.failure) {
          error = {
            code: failed.failure.code || "RUN_FAILED",
            message:
              failed.failure.detail ||
              failed.failure.code ||
              "Agent run failed.",
          };
        }
      }
    }

    return { messages, activeRun, error };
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
  }): Promise<void> {
    const { sideChatId, onUpdate, signal } = input;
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
          lastActive = snap.activeRun !== null;
          onUpdate(snap);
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
}

function parseOrdinal(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function extractRoomSeq(data: string, sideChatId: string): number | undefined {
  try {
    const parsed = JSON.parse(data) as {
      room_id?: unknown;
      room_seq?: unknown;
    };
    if (
      parsed.room_id === sideChatId &&
      typeof parsed.room_seq === "number" &&
      Number.isFinite(parsed.room_seq)
    ) {
      return parsed.room_seq;
    }
  } catch {
    // Non-JSON or heartbeat data.
  }
  return undefined;
}

function shouldRefreshForSseEvent(
  eventName: string,
  data: string,
  sideChatId: string,
): boolean {
  if (eventName === "resync" || eventName === "room_event") return true;
  if (!data) return false;
  try {
    const parsed = JSON.parse(data) as {
      room_id?: unknown;
      event_type?: unknown;
      room_ids?: unknown;
    };
    if (parsed.room_id === sideChatId) return true;
    if (
      Array.isArray(parsed.room_ids) &&
      parsed.room_ids.includes(sideChatId)
    ) {
      return true;
    }
    if (
      parsed.event_type === "message.created" ||
      parsed.event_type === "agent_run.status_changed" ||
      parsed.event_type === "card.changed"
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

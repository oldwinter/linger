import {
  findRuntimeModelMatch,
  resolveVerifiedLocalModelMatch,
} from "@linger/service-kit/local-pi-model";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type {
  PointChatActivityKind,
  PointChatAgentOption,
  PointChatCaptureSummary,
  PointChatEnvelopeV1,
  PointChatTurnMessage,
} from "../../shared/point-chat.js";
import { parsePointChatEnvelope } from "./context-envelope.js";

type Schemas = components["schemas"];
type LocalComputer = Schemas["LocalComputer"];
type LocalModelView = Schemas["LocalModelView"];
type Message = Schemas["Message"];
type RoomRunStatus = Schemas["RoomRunStatus"];
type RuntimePresentationEventRecord = Schemas["RuntimePresentationEventRecord"];
type TenantAgent = Schemas["TenantAgent"];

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

export const ACTIVITY_DEFAULT_LABELS: Readonly<
  Record<PointChatActivityKind, string>
> = {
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

function resolveLocalModelForAgent(
  agent: TenantAgent,
  computers: readonly LocalComputer[],
  modelsByComputer: ReadonlyMap<string, readonly LocalModelView[]>,
  resolvedRuntimeModelId?: string,
): {
  readonly isLocal: boolean;
  readonly matchedLocalView: LocalModelView | undefined;
} {
  const computerId = agent.runtime?.placement?.computer_id;
  const runtimeType = agent.runtime?.placement?.runtime_type;
  const modelId = agent.runtime?.model?.trim() ?? "";
  let candidates: readonly LocalModelView[] = [];
  if (computerId) {
    candidates = modelsByComputer.get(computerId) ?? [];
  } else if (computers.length === 1 && computers[0]?.computer_id) {
    candidates = modelsByComputer.get(computers[0].computer_id) ?? [];
  } else if (computers.length === 0 && modelsByComputer.size === 1) {
    candidates = [...modelsByComputer.values()][0] ?? [];
  }

  const mapped = candidates.flatMap((entry) => {
    const id = entry.model?.id?.trim();
    if (!id) return [];
    return [
      {
        id,
        name: entry.model?.name,
        vision: Boolean(entry.model?.vision),
        usedByAgentIds: (entry.used_by ?? [])
          .map((u) => u.agent_id)
          .filter((aid): aid is string => Boolean(aid)),
        entry,
      },
    ];
  });

  const resolved = resolveVerifiedLocalModelMatch({
    modelId,
    ...(resolvedRuntimeModelId
      ? { resolvedModelId: resolvedRuntimeModelId }
      : {}),
    ...(runtimeType ? { runtimeType } : {}),
    actorId: agent.actor.id,
    agentManagementId: agent.agent_management_id,
    localModels: mapped,
  });

  return {
    isLocal: resolved.isLocal,
    matchedLocalView: resolved.matchedLocal?.entry,
  };
}

export function resolveAgentOption(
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
    : computers.length === 1
      ? computers[0]
      : undefined;
  const matchedRuntime = runtimeType
    ? matchedComputer?.runtimes?.find((r) => r.type === runtimeType)
    : undefined;
  const matchedRuntimeModel =
    modelId && runtimeType
      ? findRuntimeModelMatch(matchedRuntime?.models, runtimeType, modelId)
      : undefined;

  const { isLocal, matchedLocalView } = resolveLocalModelForAgent(
    agent,
    computers,
    modelsByComputer,
    matchedRuntimeModel?.id,
  );
  const supportsVision: boolean | "unknown" =
    matchedLocalView?.model !== undefined
      ? Boolean(matchedLocalView.model.vision)
      : "unknown";
  const modelLabel =
    matchedLocalView?.model?.name ||
    matchedRuntimeModel?.label ||
    matchedRuntimeModel?.id ||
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

function runSortTimestamp(run: RoomRunStatus): number {
  const candidates = [run.updated_at, run.finished_at, run.created_at];
  for (const raw of candidates) {
    if (typeof raw === "string" && raw) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return -1;
}

export function selectLatestRun(
  runs: readonly RoomRunStatus[],
): RoomRunStatus | undefined {
  if (runs.length === 0) return undefined;
  let best = runs[0]!;
  let bestTs = runSortTimestamp(best);
  for (let i = 1; i < runs.length; i += 1) {
    const candidate = runs[i]!;
    const ts = runSortTimestamp(candidate);
    if (ts >= bestTs) {
      best = candidate;
      bestTs = ts;
    }
  }
  return best;
}

export function parseOrdinal(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

export function extractRoomSeq(
  data: string,
  sideChatId: string,
): number | undefined {
  try {
    const parsed = JSON.parse(data) as {
      id?: unknown;
      room_id?: unknown;
      room_seq?: unknown;
    };
    if (
      (parsed.room_id === sideChatId || parsed.id === sideChatId) &&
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

export function shouldRefreshForSseEvent(
  eventName: string,
  data: string,
  sideChatId: string,
): boolean {
  if (eventName === "stream.resync" || eventName === "resync") return true;
  if (eventName === "room.event" || eventName === "room_event") {
    if (!data) return true;
    try {
      const parsed = JSON.parse(data) as { room_id?: unknown };
      if (typeof parsed.room_id === "string") {
        return parsed.room_id === sideChatId;
      }
      return true;
    } catch {
      return true;
    }
  }
  if (!data) return false;
  try {
    const parsed = JSON.parse(data) as {
      id?: unknown;
      room_id?: unknown;
      event_type?: unknown;
      room_ids?: unknown;
    };
    if (eventName === "resource.invalidated") {
      return (
        parsed.id === sideChatId ||
        parsed.room_id === sideChatId ||
        (Array.isArray(parsed.room_ids) && parsed.room_ids.includes(sideChatId))
      );
    }
    if (parsed.room_id === sideChatId || parsed.id === sideChatId) return true;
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

export function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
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

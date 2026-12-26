import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { Translate } from "@/i18n/language";

import { PairUriError } from "./pair-uri";
import {
  RELAY_CLOSE_CODES,
  RelayCloseError,
  RelayRefusedError,
  type RelaySseEvent,
  type RouteTier,
} from "./relay-mux-client";
import { remoteRelayMessages as m } from "./remote-relay.messages";
import { virtualLanDirectLingerxMessages as vl } from "./virtual-lan-direct-lingerx.messages";

export type TenantList = components["schemas"]["TenantList"];
export type Tenant = components["schemas"]["Tenant"];
export type RoomListItem = components["schemas"]["RoomListItem"];
export type Message = components["schemas"]["Message"];
export type MessagePage = components["schemas"]["MessagePage"];
export type NeedsYouInboxResponse =
  components["schemas"]["NeedsYouInboxResponse"];
export type NeedsYouDecisionItem =
  components["schemas"]["NeedsYouInboxDecisionItem"];

export interface RoomListResponse {
  items?: RoomListItem[];
}

export type ActivePanel = "rooms" | "needs-you";

export type SessionPhase =
  | "disconnected"
  | "connecting"
  | "pending"
  | "connected";

export interface WorkspaceState {
  tenant: Tenant | null;
  rooms: RoomListItem[];
  selectedRoomId: string | null;
  messages: Message[];
  messagesError: string | null;
  decisions: NeedsYouDecisionItem[];
  loadingRooms: boolean;
  loadingMessages: boolean;
  liveStreamActive: boolean;
  liveStreamDegraded: boolean;
}

export const INITIAL_WORKSPACE: WorkspaceState = {
  tenant: null,
  rooms: [],
  selectedRoomId: null,
  messages: [],
  messagesError: null,
  decisions: [],
  loadingRooms: false,
  loadingMessages: false,
  liveStreamActive: false,
  liveStreamDegraded: false,
};

export function sortMessagesChronologically(
  items: readonly Message[],
): Message[] {
  return [...items].sort((left, right) => {
    const seqDelta = (left.room_seq ?? 0) - (right.room_seq ?? 0);
    if (seqDelta !== 0) return seqDelta;
    return (left.created_at ?? "").localeCompare(right.created_at ?? "");
  });
}

export function mergeMessage(
  existing: readonly Message[],
  incoming: Message,
): Message[] {
  const index = existing.findIndex((item) => item.id === incoming.id);
  if (index >= 0) {
    const updated = existing.slice();
    updated[index] = incoming;
    return sortMessagesChronologically(updated);
  }
  return sortMessagesChronologically([...existing, incoming]);
}

export function parseSseRoomMessage(event: RelaySseEvent): Message | null {
  if (!event.data) return null;
  if (event.event !== "room.event" && event.event !== "message") return null;
  try {
    const parsed = JSON.parse(event.data) as {
      event_type?: string;
      room_id?: string;
      room_seq?: number;
      payload?: { kind?: string; message?: Message };
    };
    const msg = parsed.payload?.message;
    if (
      msg &&
      typeof msg.id === "string" &&
      typeof msg.raw_message === "string" &&
      (parsed.event_type === "message.created" ||
        parsed.payload?.kind === "message.created")
    ) {
      return {
        ...msg,
        room_id: msg.room_id || parsed.room_id || "",
        room_seq: msg.room_seq ?? parsed.room_seq ?? 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function formatSafeRoomCursor(rawCursor: number | undefined): number {
  if (typeof rawCursor !== "number" || !Number.isFinite(rawCursor)) return 0;
  return Math.max(0, Math.floor(rawCursor));
}

export function routeTierLabel(tier: RouteTier, t: Translate): string {
  switch (tier) {
    case "lan":
      return t(vl.routeTierLan);
    case "tailscale":
      return t(vl.routeTierTailscale);
    case "vpn":
      return t(vl.routeTierVpn);
    case "relay":
      return t(vl.routeTierRelay);
    default: {
      const _exhaustive: never = tier;
      return _exhaustive;
    }
  }
}

export function classifyConnectionError(error: unknown, t: Translate): string {
  if (error instanceof PairUriError) {
    return t(m.errorInvalidPairUri);
  }
  if (error instanceof RelayRefusedError) {
    switch (error.code) {
      case "INVITE_INVALID":
        return t(m.errorInviteInvalid);
      case "PAIRING_EXPIRED":
        return t(m.errorPairUriExpired);
      case "PHONE_REMOVED":
        return t(m.errorPhoneRemoved);
      case "RATE_LIMITED":
        return t(m.errorRateLimited);
      default:
        return t(m.errorRefusedGeneric, { code: error.code });
    }
  }
  if (error instanceof RelayCloseError) {
    if (error.code === RELAY_CLOSE_CODES.HOST_OFFLINE) {
      return t(m.errorHostOffline);
    }
    if (error.code === RELAY_CLOSE_CODES.HOST_SILENT) {
      return t(m.errorHostSilent);
    }
    if (error.code === RELAY_CLOSE_CODES.RATE_LIMITED) {
      return t(m.errorRateLimited);
    }
  }
  return t(m.errorConnectionFailed);
}

export function formatDecisionStatus(status: string, t: Translate): string {
  if (status === "approved") return t(m.decisionStatusApproved);
  if (status === "denied") return t(m.decisionStatusDenied);
  return t(m.decisionStatusPending);
}

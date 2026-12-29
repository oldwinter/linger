import type { Audience } from "../privacy-hold-lingerx/membership";
import type {
  TeamHubMessageDeliveryMode,
  TeamHubRuntimeDirectives,
  TeamHubVoiceLiveTurnMarker,
} from "@/features/teamhub/teamhub-types";
import type { TeamHubCompositionAttachmentInput } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessageDocumentReference,
  TeamHubMessageSkillReference,
} from "@/features/teamhub/teamhub-message-content";
import type { PendingRoomMessage } from "./pending-room-message";

export interface InlineQuote {
  messageId: string;
  text: string;
}

export interface RoomMessageOutboxScope {
  memoryOnly?: boolean;
  accountId: string;
  roomId: string;
  tenantId: string;
}

export type PersistedRoomMessageIntent = PendingRoomMessage & {
  inlineQuotes?: InlineQuote[];
  expectedMembership?: Audience;
  reviewRequired?: boolean;
  /** Random lock name shared only by tabs handling this intent. */
  deliveryLock?: string;
  /** Only needed when Web Locks are unavailable. Never changes createdAt. */
  deliveryLease?: { owner: string; until: number };
  /** Upload key suffixes in attachment order. Never persist upload credentials. */
  uploadAttempts?: number[];
  /** After a successful POST, only local cleanup is allowed. */
  confirmedMessageId?: string;
  deliveryMode?: TeamHubMessageDeliveryMode;
  runtimeDirectives?: TeamHubRuntimeDirectives;
  voiceLiveTurn?: TeamHubVoiceLiveTurnMarker;
  attachmentInputs: TeamHubCompositionAttachmentInput[];
  contextDocumentVersionIds: string[];
  documentReferences: TeamHubMessageDocumentReference[];
  idempotencyKey: string;
  scope: RoomMessageOutboxScope;
  skillReferences: TeamHubMessageSkillReference[];
  wireBody: string;
};

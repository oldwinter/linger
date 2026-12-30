import type {
  TeamHubMessageDocumentReference,
  TeamHubMessageSkillReference,
} from "@/features/teamhub/teamhub-message-content";
import type { TeamHubCompositionAttachmentInput } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessageDeliveryMode,
  TeamHubRuntimeDirectives,
  TeamHubVoiceLiveTurnMarker,
} from "@/features/teamhub/teamhub-types";
import type { Audience } from "../privacy-hold-lingerx/membership";
import type { RoomComposerDocumentContext } from "../room-drafts";

export interface MessageComposition {
  expectedMembership?: Audience;
  /** Only LocalQueueBar supplies this per-item, per-audience check. */
  validateQueuedSend?: () => boolean;
  clientId?: string;
  deliveryMode?: TeamHubMessageDeliveryMode;
  targetComputerId?: string;
  runtimeDirectives?: TeamHubRuntimeDirectives;
  voiceLiveTurn?: TeamHubVoiceLiveTurnMarker;
  contextMessages?: TeamHubMessage[];
  messageIdempotencyKey?: string;
  attachmentIdempotencyKey?: string;
  attachmentInputs?: TeamHubCompositionAttachmentInput[];
  documentContexts?: RoomComposerDocumentContext[];
  body: string;
  documentReferences?: TeamHubMessageDocumentReference[];
  files: File[];
  mentions: TeamHubActorRef[];
  mentionTokens?: Record<string, string>;
  skillReferences?: TeamHubMessageSkillReference[];
  /** Runs once the server message is appended to the Room message query. */
  onCommitted?: (messageId: string, createdAt?: string) => void;
}

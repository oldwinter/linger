import type { TeamHubMessageSkillReference } from "@/features/teamhub/teamhub-message-content";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import type {
  RoomComposerDocumentContext,
  RoomComposerDocumentReference,
  VoiceDocumentSelection,
} from "../room-drafts";

export interface MessageComposerDraft {
  voiceMaterials?: VoiceDocumentSelection[];
  documentContexts: RoomComposerDocumentContext[];
  body: string;
  documentReferences: RoomComposerDocumentReference[];
  mentions: TeamHubActorRef[];
  mentionTokens?: Record<string, string>;
  skillReferences: TeamHubMessageSkillReference[];
}

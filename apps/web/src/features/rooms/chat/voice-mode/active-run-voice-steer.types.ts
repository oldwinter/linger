import type { MessageComposition } from "../message-composition";
import type { VoiceDocumentSelection } from "../../room-drafts";

export interface ActiveRunVoiceDraft {
  body: string;
  composition: MessageComposition;
  materials: readonly VoiceDocumentSelection[];
}

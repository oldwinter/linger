import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubVoiceLiveTurnMarker,
} from "@/features/teamhub/teamhub-types";

/**
 * Why this client could not finish a send. The Outbox stores the reason, never
 * the sentence, so a pending row reads in the language on screen after a
 * switch or a reload. A stored name keeps its meaning forever.
 */
export type PendingMessageFailureReason =
  | "attachment_unavailable"
  | "draft_restore_failed"
  | "delivery_interrupted"
  | "delivery_may_have_reached"
  | "delivery_unconfirmed"
  | "local_save_failed"
  | "local_storage_full"
  | "outbox_cancel_failed"
  | "outbox_cleanup_failed";

export interface PendingMessageFailure {
  reason: PendingMessageFailureReason;
  storageFull?: boolean;
  /** What the browser said about a storage failure; shown as it came. */
  detail?: string;
}

export interface PendingRoomMessage {
  attachments: Array<{
    clientId: string;
    error?: string;
    file: File;
    filename: string;
    progress: number;
    sizeBytes: number;
    status: "failed" | "ready" | "staging";
  }>;
  body: string;
  contextMessages: TeamHubMessage[];
  targetComputerId?: string;
  contextDocumentVersionIds?: readonly string[];
  documentReferences?: readonly unknown[];
  skillReferences?: readonly unknown[];
  clientId: string;
  // Epoch milliseconds of the first send; retries keep it.
  createdAt: number;
  // TeamHub's own words for a refusal, or the sentence an older client stored.
  error?: string;
  // The person stopped this send. Coming back does not try it again.
  heldByPerson?: true;
  // Why this client could not finish the send; worded when it is shown.
  failure?: PendingMessageFailure;
  mentions: TeamHubActorRef[];
  mentionTokens?: Record<string, string>;
  status: "failed" | "sending" | "unknown";
  voiceLiveTurn?: TeamHubVoiceLiveTurnMarker;
}

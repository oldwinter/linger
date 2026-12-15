import type { TeamHubMessageCard } from "@/features/teamhub/teamhub-types";

export type DecisionMessageCard = Extract<
  TeamHubMessageCard,
  { intent: "decision_requested" }
>;

export interface RoomCardDecision {
  approvalScope?: "once" | "task" | "always";
  connectionId?: string;
  answers?: Record<string, string | string[]>;
  attachmentUploadIds?: string[];
  decision: "approve" | "connected" | "deny" | "done" | "skipped" | "submit";
  editedBody?: string;
  editedSubject?: string;
  expectedPayloadDigest?: string;
  expectedVersion: number;
  feedback?: string;
  links?: string[];
  messageId: string;
  remember?: boolean;
  /** The decision the card names. */
  requestId: string;
}

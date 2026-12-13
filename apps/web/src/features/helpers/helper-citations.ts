import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

export interface ReferenceCitation {
  readonly id: string;
  readonly title: string;
  readonly kind: "document" | "file" | "memory" | "note";
  readonly documentId?: string;
  readonly excerpt?: string;
}

/**
 * Extracts real structured inline document citations from an agent message's
 * segments for on-demand reference answers.
 * Excludes standalone document cards, file segments, and message attachments
 * because MessageRow already renders each of those once as its own card.
 */
export function extractMessageCitations(
  message: TeamHubMessage,
): ReferenceCitation[] {
  const citations: ReferenceCitation[] = [];
  const seen = new Set<string>();
  const segments = Array.isArray(message.segments) ? message.segments : [];
  for (const segment of segments) {
    if (!segment || typeof segment !== "object") continue;
    if (segment.type === "document" && segment.presentation !== "card") {
      const id = `doc:${segment.document_id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const label =
        segment.content.trim().replace(/^@/, "") || segment.document_id;
      citations.push({
        id,
        kind: "document",
        documentId: segment.document_id,
        title: label,
      });
    }
  }
  return citations;
}

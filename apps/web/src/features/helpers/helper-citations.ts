import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

export interface ReferenceCitation {
  readonly id: string;
  readonly title: string;
  readonly kind: "document" | "file" | "memory" | "note";
  readonly documentId?: string;
  readonly excerpt?: string;
}

function isImageMediaType(mediaType: unknown): boolean {
  return (
    typeof mediaType === "string" &&
    mediaType.trim().toLowerCase().startsWith("image/")
  );
}

/**
 * Extracts real structured source citations from a message's document/file
 * segments and available attachments for on-demand reference answers.
 * Excludes inline image attachments, which render directly as images rather
 * than reference source chips.
 */
export function extractMessageCitations(
  message: TeamHubMessage,
): ReferenceCitation[] {
  const citations: ReferenceCitation[] = [];
  const seen = new Set<string>();
  const segments = Array.isArray(message.segments) ? message.segments : [];
  for (const segment of segments) {
    if (!segment || typeof segment !== "object") continue;
    if (segment.type === "document") {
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
    } else if (segment.type === "file") {
      if (isImageMediaType(segment.media_type)) continue;
      const fileName = (segment.filename ?? segment.content).trim();
      const id = `file:${segment.document_id}:${segment.document_version_id}`;
      if (!fileName || seen.has(id)) continue;
      seen.add(id);
      citations.push({
        id,
        kind: "file",
        documentId: segment.document_id,
        title: fileName,
      });
    }
  }
  const attachments = Array.isArray(message.attachments)
    ? message.attachments
    : [];
  for (const attachment of attachments) {
    if (
      !attachment?.available ||
      !attachment.filename ||
      isImageMediaType(attachment.media_type)
    ) {
      continue;
    }
    const id = `doc:${attachment.document_id}`;
    const fileKey = `file:${attachment.document_id}:${attachment.document_version_id}`;
    if (seen.has(id) || seen.has(fileKey)) continue;
    seen.add(fileKey);
    citations.push({
      id: fileKey,
      kind: "file",
      documentId: attachment.document_id,
      title: attachment.filename,
    });
  }
  return citations;
}

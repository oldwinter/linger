import type {
  TeamHubMessageArtifactTreeSegment,
  TeamHubMessageDocumentSegment,
  TeamHubMessageFileSegment,
  TeamHubMessageHtmlFragmentSegment,
  TeamHubMessageMeetingNotesSegment,
  TeamHubMessageSegment,
} from "@/features/teamhub/teamhub-types";
import { isDocumentCardSegment } from "@/features/teamhub/teamhub-message-content";

export type MessageBodyBlock =
  | { kind: "artifact_tree"; segment: TeamHubMessageArtifactTreeSegment }
  | { kind: "document_card"; segment: TeamHubMessageDocumentSegment }
  | { kind: "file"; segment: TeamHubMessageFileSegment }
  | { kind: "html_fragment"; segment: TeamHubMessageHtmlFragmentSegment }
  | { kind: "meeting_notes"; segment: TeamHubMessageMeetingNotesSegment }
  | {
      kind: "text";
      body: string;
      segments?: TeamHubMessageSegment[];
      sourceStart?: number;
      sourceEnd?: number;
    };

export function messageBodyBlocks(
  segments: TeamHubMessageSegment[],
  raw?: string,
): MessageBodyBlock[] {
  // TeamHub builds raw_message by concatenating segment.content, including
  // cards. Never locate a repeated text run by searching for its contents.
  const mapped =
    raw !== undefined &&
    Array.isArray(segments) &&
    segments.map((s) => s.content).join("") === raw;
  let cursor = 0;
  let textStart = 0;
  const blocks: MessageBodyBlock[] = [];
  let text = "";
  let textSegments: TeamHubMessageSegment[] = [];

  const flushText = () => {
    const body = text.trimEnd();
    if (body.trim()) {
      blocks.push({
        body,
        kind: "text",
        ...(mapped
          ? { sourceStart: textStart, sourceEnd: textStart + text.length }
          : {}),
        ...(textSegments.some(
          (segment) =>
            segment.type === "reference" ||
            segment.type === "skill" ||
            segment.type === "document",
        )
          ? { segments: textSegments }
          : {}),
      });
    }
    text = "";
    textSegments = [];
  };

  for (const segment of Array.isArray(segments) ? segments : []) {
    const start = cursor;
    cursor += segment.content?.length ?? 0;
    if (segment.type === "artifact_tree") {
      flushText();
      blocks.push({ kind: "artifact_tree", segment });
      continue;
    }
    if (segment.type === "file") {
      flushText();
      blocks.push({ kind: "file", segment });
      continue;
    }
    if (segment.type === "document" && isDocumentCardSegment(segment)) {
      flushText();
      blocks.push({ kind: "document_card", segment });
      continue;
    }
    if (segment.type === "html_fragment") {
      flushText();
      blocks.push({ kind: "html_fragment", segment });
      continue;
    }
    if (segment.type === "meeting_notes") {
      flushText();
      blocks.push({ kind: "meeting_notes", segment });
      continue;
    }
    if (!text) textStart = start;
    text += segment.content ?? "";
    textSegments.push(segment);
  }
  flushText();
  return blocks;
}

export type MessageTextBlock = Extract<MessageBodyBlock, { kind: "text" }>;

/**
 * A Message body as it is laid out: consecutive text shares one bubble, and
 * every file, folder, Document card, or HTML fragment stands on its own
 * outside the bubble, in segment order. Attachments no file segment names
 * (a person's uploads) follow the content. Each Document appears once.
 */
export type MessageBodyRun<Attachment> =
  | { kind: "bubble"; blocks: MessageTextBlock[] }
  | { kind: "block"; block: Exclude<MessageBodyBlock, MessageTextBlock> }
  | { kind: "attachment"; attachment: Attachment };

export function messageBodyRuns<
  Attachment extends { document: { id: string } },
>(
  blocks: readonly MessageBodyBlock[],
  attachments: readonly Attachment[],
): MessageBodyRun<Attachment>[] {
  const runs: MessageBodyRun<Attachment>[] = [];
  const shown = new Set<string>();
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block.kind === "text") {
      const last = runs.at(-1);
      if (last?.kind === "bubble") last.blocks.push(block);
      else runs.push({ kind: "bubble", blocks: [block] });
      continue;
    }
    if (block.kind === "file" || block.kind === "document_card") {
      if (shown.has(block.segment.document_id)) continue;
      shown.add(block.segment.document_id);
    }
    runs.push({ kind: "block", block });
  }
  for (const attachment of Array.isArray(attachments) ? attachments : []) {
    if (shown.has(attachment.document.id)) continue;
    shown.add(attachment.document.id);
    runs.push({ kind: "attachment", attachment });
  }
  return runs;
}

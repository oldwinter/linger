import type {
  TeamHubMessageDocumentReference,
  TeamHubMessageSkillReference,
} from "@/features/teamhub/teamhub-message-content";
import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { isRecord } from "@linger/service-kit";

export const composerDraftFormat = "linger-composer-draft-v3";
export const draftContextMessagesLimit = 10;
const draftContextMessageBodyMaxLength = 4_000;

export interface RoomComposerDraft {
  targetComputerId?: string;
  inlineQuotes?: { messageId: string; text: string }[];
  blockQuote?: RoomBlockQuote;
  contextMessages?: TeamHubMessage[];
  voiceMaterials?: VoiceDocumentSelection[];
  documentContexts: RoomComposerDocumentContext[];
  body: string;
  documentReferences: RoomComposerDocumentReference[];
  mentions: TeamHubActorRef[];
  mentionTokens?: Record<string, string>;
  skillReferences: TeamHubMessageSkillReference[];
}

/** Local draft metadata. Only the quoted Markdown travels with the Message. */
export interface RoomBlockQuote {
  kind: "code" | "diagram" | "table";
  messageId: string;
  start: number;
  markdown: string;
}

/** A sent message the composer can bring back: its text and the references
 * it carried, without attachments, voice materials or Document contexts. */
export interface RoomComposerHistoryEntry {
  body: string;
  documentReferences: RoomComposerDocumentReference[];
  mentions: TeamHubActorRef[];
  mentionTokens?: Record<string, string>;
  skillReferences: TeamHubMessageSkillReference[];
}

/** An explicitly selected excerpt, not a verified Document anchor or read pin.
 * It comes from exactly one source: a Document (`documentId`) or a Message in
 * the same Room (`messageId`, with the author's name as `title`). A Document
 * material with an empty `quote` stands for the whole file. */
export interface VoiceDocumentSelection {
  id: string;
  documentId?: string;
  messageId?: string;
  title: string;
  quote: string;
  versionId?: string;
}

export interface RoomComposerDocumentContext {
  documentId: string;
  documentVersionId: string;
  filename: string;
  sourceRoomId: string;
  sourceRoomName: string;
  versionNumber: number;
}

export type RoomComposerDocumentReference =
  TeamHubMessageDocumentReference & {};

export const EMPTY_COMPOSER_DRAFT: RoomComposerDraft = Object.freeze({
  body: "",
  documentContexts: Object.freeze(
    [],
  ) as unknown as RoomComposerDocumentContext[],
  documentReferences: Object.freeze(
    [],
  ) as unknown as RoomComposerDocumentReference[],
  mentions: Object.freeze([]) as unknown as TeamHubActorRef[],
  skillReferences: Object.freeze(
    [],
  ) as unknown as TeamHubMessageSkillReference[],
});

// Only persist provenance for prefixes still present verbatim. Editing
// or removing the prefix must not leave a copy of it in local storage.
export function draftPrefixes(body: string, candidates: readonly unknown[]) {
  const quotes: NonNullable<RoomComposerDraft["inlineQuotes"]> = [];
  for (const item of candidates) {
    if (
      !isRecord(item) ||
      typeof item.messageId !== "string" ||
      !item.messageId ||
      typeof item.text !== "string" ||
      !item.text
    )
      break;
    if (body !== item.text && !body.startsWith(item.text + "\n")) break;
    quotes.push({ messageId: item.messageId, text: item.text });
    body = body.slice(
      item.text.length + (body.startsWith(item.text + "\n\n") ? 2 : 1),
    );
  }
  return quotes;
}

export function parseComposerDraft(stored: string): RoomComposerDraft {
  try {
    const candidate: unknown = JSON.parse(stored);
    return normalizeComposerDraft(candidate);
  } catch {
    return emptyComposerDraft();
  }
}

export function normalizeComposerDraft(candidate: unknown): RoomComposerDraft {
  if (!isRecord(candidate) || candidate.format !== composerDraftFormat) {
    return emptyComposerDraft();
  }
  const mentionTokens = parseMentionTokens(candidate.mentionTokens);
  // Older drafts held one inlineQuote rather than a list.
  const inlineQuotes = draftPrefixes(
    typeof candidate.body === "string" ? candidate.body : "",
    Array.isArray(candidate.inlineQuotes)
      ? candidate.inlineQuotes
      : [candidate.inlineQuote],
  );
  return {
    ...(typeof candidate.targetComputerId === "string" &&
    candidate.targetComputerId
      ? { targetComputerId: candidate.targetComputerId }
      : {}),
    ...(inlineQuotes.length ? { inlineQuotes } : {}),
    ...(isBlockQuote(candidate.blockQuote)
      ? { blockQuote: candidate.blockQuote }
      : {}),
    ...(Array.isArray(candidate.contextMessages)
      ? {
          contextMessages: candidate.contextMessages
            .filter(isDraftContextMessage)
            .slice(0, draftContextMessagesLimit)
            .map(sanitizeDraftContextMessage),
        }
      : {}),
    ...(Array.isArray(candidate.voiceMaterials)
      ? {
          voiceMaterials: candidate.voiceMaterials
            .filter(isVoiceDocumentSelection)
            .slice(0, 5),
        }
      : {}),
    documentContexts: Array.isArray(candidate.documentContexts)
      ? candidate.documentContexts.filter(isDocumentContext)
      : [],
    body: typeof candidate.body === "string" ? candidate.body : "",
    documentReferences: Array.isArray(candidate.documentReferences)
      ? candidate.documentReferences.filter(isDocumentReference)
      : [],
    mentions: Array.isArray(candidate.mentions)
      ? candidate.mentions.filter(isActorReference)
      : [],
    ...(mentionTokens ? { mentionTokens } : {}),
    skillReferences: Array.isArray(candidate.skillReferences)
      ? candidate.skillReferences.filter(isSkillReference)
      : [],
  };
}

function isBlockQuote(value: unknown): value is RoomBlockQuote {
  return (
    isRecord(value) &&
    (value.kind === "table" ||
      value.kind === "diagram" ||
      value.kind === "code") &&
    typeof value.messageId === "string" &&
    !!value.messageId &&
    typeof value.start === "number" &&
    Number.isSafeInteger(value.start) &&
    value.start >= 0 &&
    typeof value.markdown === "string" &&
    !!value.markdown
  );
}

export function isVoiceDocumentSelection(
  value: unknown,
): value is VoiceDocumentSelection {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    value.id.length <= 128 &&
    (typeof value.documentId === "string"
      ? /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value.documentId) &&
        value.messageId === undefined
      : value.documentId === undefined &&
        typeof value.messageId === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value.messageId) &&
        value.versionId === undefined) &&
    typeof value.title === "string" &&
    value.title.trim().length > 0 &&
    value.title.length <= 512 &&
    typeof value.quote === "string" &&
    (value.quote.trim().length > 0 || typeof value.documentId === "string") &&
    value.quote.length <= 10_000 &&
    (value.versionId === undefined ||
      (typeof value.versionId === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value.versionId)))
  );
}

export function emptyComposerDraft(): RoomComposerDraft {
  return {
    documentContexts: [],
    body: "",
    documentReferences: [],
    mentions: [],
    skillReferences: [],
  };
}

function isDocumentContext(
  value: unknown,
): value is RoomComposerDocumentContext {
  return (
    isRecord(value) &&
    typeof value.documentId === "string" &&
    typeof value.documentVersionId === "string" &&
    typeof value.filename === "string" &&
    typeof value.sourceRoomId === "string" &&
    typeof value.sourceRoomName === "string" &&
    Number.isSafeInteger(value.versionNumber) &&
    (value.versionNumber as number) > 0
  );
}

export function parseMentionTokens(
  value: unknown,
): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] =>
      typeof entry[0] === "string" &&
      entry[0].length > 0 &&
      typeof entry[1] === "string" &&
      entry[1].startsWith("@") &&
      entry[1].length > 1 &&
      entry[1].length <= 256,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function isActorReference(value: unknown): value is TeamHubActorRef {
  return (
    isRecord(value) &&
    typeof value.display_name === "string" &&
    typeof value.id === "string" &&
    (value.kind === "agent" || value.kind === "human") &&
    typeof value.tenant_id === "string"
  );
}

export function isDocumentReference(
  value: unknown,
): value is RoomComposerDocumentReference {
  return (
    isRecord(value) &&
    typeof value.documentId === "string" &&
    typeof value.token === "string"
  );
}

export function isSkillReference(
  value: unknown,
): value is TeamHubMessageSkillReference {
  return (
    isRecord(value) &&
    typeof value.manifestVersion === "string" &&
    typeof value.skillId === "string" &&
    typeof value.target === "string" &&
    typeof value.token === "string"
  );
}

export function isDraftContextMessage(value: unknown): value is TeamHubMessage {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.tenant_id === "string" &&
    value.tenant_id.length > 0 &&
    typeof value.room_id === "string" &&
    value.room_id.length > 0 &&
    isActorReference(value.author) &&
    (value.message_kind === "conversation" ||
      value.message_kind === "room_notice" ||
      value.message_kind === "agent_runtime") &&
    typeof value.raw_message === "string" &&
    typeof value.created_at === "string"
  );
}

export function sanitizeDraftContextMessage(
  message: TeamHubMessage,
): TeamHubMessage {
  const rawMessage =
    message.raw_message.length > draftContextMessageBodyMaxLength
      ? message.raw_message.slice(0, draftContextMessageBodyMaxLength)
      : message.raw_message;
  return {
    attachments: [],
    author: {
      display_name: message.author.display_name,
      id: message.author.id,
      kind: message.author.kind,
      tenant_id: message.author.tenant_id,
    },
    created_at: message.created_at,
    id: message.id,
    message_kind: message.message_kind,
    raw_message: rawMessage,
    room_id: message.room_id,
    ...(typeof message.room_seq === "number"
      ? { room_seq: message.room_seq }
      : {}),
    segments: [{ content: rawMessage, type: "text" }],
    tenant_id: message.tenant_id,
  };
}

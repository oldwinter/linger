import type { QueryClient } from "@tanstack/react-query";
import type { RoomComposerDraft } from "../../room-drafts";
import type {
  PersistedRoomMessageIntent,
  RoomMessageOutboxScope,
} from "../room-message-outbox";

type Scope = Pick<RoomMessageOutboxScope, "roomId" | "tenantId">;
export interface InlineQuote {
  messageId: string;
  text: string;
}

export function quoteKey({ tenantId, roomId }: Scope) {
  return ["withdrawn-room-message", tenantId, roomId] as const;
}

export function markWithdrawn(cache: QueryClient, scope: Scope, id: string) {
  cache.setQueryData([...quoteKey(scope), id], true);
}

export function draftQuoteIds(draft: RoomComposerDraft) {
  return [
    ...(draft.contextMessages ?? []).map((m) => m.id),
    ...(draft.inlineQuotes ?? []).map((q) => q.messageId),
    ...(draft.blockQuote ? [draft.blockQuote.messageId] : []),
    ...(draft.voiceMaterials ?? []).flatMap((m) =>
      m.messageId ? [m.messageId] : [],
    ),
  ];
}

export function intentQuoteIds(intent: PersistedRoomMessageIntent) {
  return [
    ...intent.contextMessages.map((m) => m.id),
    ...(intent.inlineQuotes ?? []).map((q) => q.messageId),
  ];
}

// Only remove content with provenance recorded by the composer. User text
// that looks like Markdown or repeats a number is never a withdrawal signal.
export function withoutPrefix(body: string, text: string) {
  if (body === text) return "";
  if (!body.startsWith(text + "\n")) return body;
  return body.slice(text.length + (body.startsWith(text + "\n\n") ? 2 : 1));
}

export function cleanDraft(
  draft: RoomComposerDraft,
  id: string,
): RoomComposerDraft {
  if (!draftQuoteIds(draft).includes(id)) return draft;
  const next = { ...draft };
  if (next.inlineQuotes?.some((q) => q.messageId === id)) {
    const expired = new Set([id]);
    next.body = cleanPrefixes(next.body, next.inlineQuotes, expired);
    next.inlineQuotes = next.inlineQuotes.filter((q) => q.messageId !== id);
    if (!next.inlineQuotes.length) delete next.inlineQuotes;
  }
  if (next.blockQuote?.messageId === id) delete next.blockQuote;
  if (next.voiceMaterials)
    next.voiceMaterials = next.voiceMaterials.filter((m) => m.messageId !== id);
  if (next.contextMessages)
    next.contextMessages = next.contextMessages.filter((m) => m.id !== id);
  return next;
}

export function cleanIntent(
  intent: PersistedRoomMessageIntent,
  expired: ReadonlySet<string>,
) {
  if (!intentQuoteIds(intent).some((id) => expired.has(id))) return intent;
  const next = {
    ...intent,
    contextMessages: intent.contextMessages.filter((m) => !expired.has(m.id)),
  };
  // Direct Rooms add the peer mention only on the wire.
  const peer = next.wireBody.endsWith(next.body)
    ? next.wireBody.slice(0, next.wireBody.length - next.body.length)
    : "";
  if (next.inlineQuotes?.length) {
    const quotes = next.inlineQuotes;
    next.body = cleanPrefixes(next.body, quotes, expired);
    next.wireBody = next.body ? (peer + next.body).trimEnd() : "";
    if (next.runtimeDirectives?.prompt_body !== undefined) {
      const prompt = cleanPrefixes(
        next.runtimeDirectives.prompt_body,
        quotes,
        expired,
      );
      next.runtimeDirectives = { ...next.runtimeDirectives };
      if (prompt.trim()) next.runtimeDirectives.prompt_body = prompt;
      else delete next.runtimeDirectives.prompt_body;
    }
    const kept = quotes.filter((q) => !expired.has(q.messageId));
    if (kept.length) next.inlineQuotes = kept;
    else delete next.inlineQuotes;
  }
  return next;
}

// A later withdrawn prefix can sit behind a retained block quote.
// Consume the original sequence before rebuilding either representation.
function cleanPrefixes(
  body: string,
  quotes: readonly InlineQuote[],
  expired: ReadonlySet<string>,
) {
  let rest = body;
  const kept: string[] = [];
  for (const quote of quotes) {
    const next = withoutPrefix(rest, quote.text);
    if (next === rest) continue;
    if (!expired.has(quote.messageId)) kept.push(quote.text);
    rest = next;
  }
  return [...kept, rest].filter(Boolean).join("\n\n");
}

export function emptyAfterWithdrawal(intent: PersistedRoomMessageIntent) {
  return (
    !intent.wireBody.trim() &&
    !intent.attachmentInputs.length &&
    !intent.attachments.length &&
    !intent.contextDocumentVersionIds.length &&
    !intent.documentReferences.length
  );
}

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
    ...(draft.inlineQuote ? [draft.inlineQuote.messageId] : []),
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
  if (next.inlineQuote?.messageId === id) {
    next.body = withoutPrefix(next.body, next.inlineQuote.text);
    delete next.inlineQuote;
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
  let rest = next.body;
  const kept: InlineQuote[] = [];
  for (const quote of next.inlineQuotes ?? []) {
    rest = withoutPrefix(rest, quote.text);
    if (!expired.has(quote.messageId)) kept.push(quote);
  }
  if (next.inlineQuotes?.length) {
    next.body = [...kept.map((q) => q.text), rest].filter(Boolean).join("\n\n");
    next.wireBody = (peer + next.body).trimEnd();
    if (next.runtimeDirectives?.prompt_body) {
      let prompt = next.runtimeDirectives.prompt_body;
      for (const q of next.inlineQuotes)
        if (expired.has(q.messageId)) prompt = withoutPrefix(prompt, q.text);
      next.runtimeDirectives = {
        ...next.runtimeDirectives,
        prompt_body: prompt,
      };
    }
    if (kept.length) next.inlineQuotes = kept;
    else delete next.inlineQuotes;
  }
  return next;
}

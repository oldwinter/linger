import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import {
  TeamHubTestServer,
  teamHubErrorResponse,
} from "@/test/teamhub-test-server";
import {
  readRoomComposerDraft,
  roomComposerDraftKey,
  writeRoomComposerDraft,
} from "../../room-drafts";
import { roomMessagesQueryKey } from "../../room-queries";
import {
  createBrowserRoomMessageOutbox,
  createMemoryRoomMessageOutbox,
  type PersistedRoomMessageIntent,
} from "../room-message-outbox";
import { roomMessageSender } from "../room-message-sender";
import { useRoomMessageDelivery } from "../use-room-message-delivery";
import { useRoomMessageInteractions } from "../use-room-message-interactions";
import { useRoomQueuedMessages } from "../use-room-queued-messages";
import { QuoteExpiredNotice } from "./notice";
import { cleanDraft, cleanIntent, markWithdrawn } from "./quotes";

const typed = "Please follow up on Tuesday";
const phone = "555-0199-E19";
const file = "retracted-invoice-e19.pdf";
const attachment = "attachment-e19";
const scope = { accountId: "account", roomId: "room-a", tenantId: "tenant" };
const source = {
  id: "source-e19",
  tenant_id: scope.tenantId,
  room_id: scope.roomId,
  author: {
    id: "author",
    kind: "human",
    display_name: "Alex",
    tenant_id: scope.tenantId,
  },
  raw_message: phone,
  message_kind: "conversation",
  created_at: "2026-12-20T11:00:00Z",
  segments: [{ type: "text", content: phone }],
  attachments: [
    {
      id: attachment,
      filename: file,
      document_id: "doc-e19",
      document_version_id: "version-e19",
      media_type: "application/pdf",
      size_bytes: 42,
      available: true,
    },
  ],
} as TeamHubMessage;
const prefix = "> " + phone + " " + file;
function expectClean(value: unknown) {
  const raw = JSON.stringify(value);
  expect(raw).toContain(typed);
  for (const marker of [phone, file, attachment, source.id])
    expect(raw.split(marker)).toHaveLength(1);
}

function pending(): PersistedRoomMessageIntent {
  return {
    scope,
    clientId: "local",
    idempotencyKey: "key",
    createdAt: Date.now(),
    status: "failed",
    body: typed,
    wireBody: typed,
    attachments: [],
    attachmentInputs: [],
    contextMessages: [source],
    documentReferences: [],
    contextDocumentVersionIds: [],
    skillReferences: [],
    mentions: [],
  };
}

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, v),
    removeItem: (k: string) => values.delete(k),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function setup(mode?: "restore" | "inline" | "offline") {
  let visible = mode !== "restore";
  let attempts = 0;
  const posts: unknown[] = [];
  const server = new TeamHubTestServer()
    .on("GET", "/v0/rooms/{roomId}/messages/{messageId}", () =>
      mode === "offline"
        ? teamHubErrorResponse(503, "INTERNAL_ERROR", "Retry")
        : visible
          ? source
          : teamHubErrorResponse(404, "MESSAGE_NOT_FOUND", "Gone"),
    )
    .on(
      "POST",
      "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
      () => ({ status: "canceled", message_id: source.id, canceled_count: 1 }),
    )
    .on("POST", "/v0/rooms/{roomId}/messages", ({ body }) => {
      posts.push(body);
      if (++attempts === 1)
        return teamHubErrorResponse(503, "INTERNAL_ERROR", "Retry");
      return {
        ...source,
        id: "sent",
        raw_message: typed,
        attachments: [],
        segments: [{ type: "text", content: typed }],
      };
    });
  const client = createHttpTeamHubClient({
    fetchRequest: server.fetch,
    onAuthenticationRequired: () => undefined,
  });
  const cache = new QueryClient();
  const outbox = createMemoryRoomMessageOutbox();
  const body = prefix + "\n\n" + typed;
  await outbox.put(
    mode === "inline"
      ? {
          ...pending(),
          body,
          wireBody: body,
          inlineQuotes: [{ messageId: source.id, text: prefix }],
          contextMessages: [],
        }
      : pending(),
  );
  if (mode !== "restore")
    writeRoomComposerDraft(scope, {
      ...readRoomComposerDraft(scope),
      body: typed,
      contextMessages: [source],
    });
  const key = roomMessagesQueryKey(scope.tenantId, scope.roomId);
  const view = renderHook(
    () => {
      const interactions = useRoomMessageInteractions({
        ...scope,
        canCompose: true,
        mentionOptions: [],
      });
      const delivery = useRoomMessageDelivery({
        client,
        roomId: scope.roomId,
        composition: roomMessageSender(client),
        outboxScope: scope,
        outbox,
        messagesQueryKey: key,
        onQuoteExpired: interactions.removeContext,
      });
      const queue = useRoomQueuedMessages({
        draftScope: scope,
        ...scope,
        client,
        runStatuses: [],
      });
      return { interactions, delivery, queue };
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={cache}>{children}</QueryClientProvider>
      ),
    },
  );
  await waitFor(() =>
    expect(view.result.current.delivery.outgoing).toHaveLength(1),
  );
  return {
    ...view,
    posts,
    cache,
    key,
    outbox,
    withdraw: () => {
      visible = false;
    },
  };
}

it("scrubs restored entries without relying on a live draft or a new event", async () => {
  const { result, outbox } = await setup("restore");
  await waitFor(() => expectClean(result.current.delivery.outgoing));
  expectClean(await outbox.list(scope));
  expect(result.current.delivery.quoteExpired).toBe(true);
});

it("stops before POST on a transient lookup failure and preserves the valid quote", async () => {
  const { result, posts, outbox } = await setup("offline");
  act(() => result.current.delivery.retryMessage("local"));
  await waitFor(() =>
    expect(result.current.delivery.outgoing[0]?.failure).toBeDefined(),
  );
  expect(posts).toHaveLength(0);
  expect(JSON.stringify(await outbox.list(scope))).toContain(phone);
});

it("sends a human Markdown quote as a revocable context and drops it on retry", async () => {
  const { result, posts, withdraw } = await setup("inline");
  act(() => result.current.delivery.retryMessage("local"));
  await waitFor(() =>
    expect(result.current.delivery.outgoing[0]?.status).toBe("unknown"),
  );
  expect(posts[0]).toMatchObject({
    raw_message: typed,
    context_message_ids: [source.id],
  });
  expect(JSON.stringify(posts[0])).not.toContain(phone);
  withdraw();
  act(() => result.current.delivery.retryMessage("local"));
  await waitFor(() => expect(posts).toHaveLength(2));
  expectClean(posts[1]);
});

it("rechecks a cross-tab draft cleanup after the shared snapshot has already changed", async () => {
  const { result, withdraw, outbox } = await setup();
  const key = roomComposerDraftKey(scope);
  const change = () =>
    window.dispatchEvent(new StorageEvent("storage", { key }));
  act(() => {
    change();
  });
  expect(result.current.interactions.selectedContextMessages).toHaveLength(1);
  withdraw();
  localStorage.removeItem(key);
  act(() => {
    change();
  });
  await waitFor(() =>
    expect(result.current.interactions.selectedContextMessages).toEqual([]),
  );
  expect(result.current.delivery.quoteExpired).toBe(true);
  expectClean(await outbox.list(scope));
});

it.each(["local", "realtime"])(
  "expires the active draft and failed outbox on %s withdrawal",
  async (mode) => {
    const { result, withdraw, cache, key, outbox } = await setup();
    expect(
      result.current.interactions.selectedContextMessages[0]?.raw_message,
    ).toBe(phone);
    expect(JSON.stringify(await outbox.list(scope))).toContain(file);
    act(() => markWithdrawn(cache, { ...scope, roomId: "room-b" }, source.id));
    expect(result.current.interactions.selectedContextMessages).toHaveLength(1);
    withdraw();
    if (mode === "local") {
      await act(async () => {
        expect(await result.current.queue.cancelMessage(source.id)).toBe(
          "canceled_quote",
        );
      });
    } else {
      act(() => {
        cache.setQueryData(key, { pages: [{ items: [] }] });
      });
    }
    await waitFor(() =>
      expect(result.current.interactions.selectedContextMessages).toEqual([]),
    );
    expectClean(readRoomComposerDraft(scope));
    expectClean(await outbox.list(scope));
    expectClean(result.current.delivery.outgoing);
    expect(result.current.delivery.quoteExpired).toBe(true);
    render(
      <QuoteExpiredNotice
        onDismiss={result.current.delivery.dismissQuoteNotice}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "quoted message was withdrawn",
    );
  },
);

it.each([true, false])(
  "rechecks visibility at POST and after a 503 (already unavailable: %s)",
  async (alreadyUnavailable) => {
    const { result, withdraw, posts, outbox } = await setup();
    if (alreadyUnavailable) withdraw();
    act(() => result.current.delivery.retryMessage("local"));
    await waitFor(() =>
      expect(result.current.delivery.outgoing[0]?.status).toBe("unknown"),
    );
    expect(posts).toHaveLength(1);
    if (alreadyUnavailable) expectClean(posts[0]);
    else
      expect(posts[0]).toMatchObject({
        context_message_ids: [source.id],
        raw_message: typed,
      });
    withdraw();
    act(() => result.current.delivery.retryMessage("local"));
    await waitFor(() => expect(posts).toHaveLength(2));
    expectClean(posts[1]);
    await waitFor(async () => expect(await outbox.list(scope)).toEqual([]));
  },
);

it("removes only the tracked Markdown prefix and keeps a new user file and direct mention", () => {
  const inlineQuote = { messageId: source.id, text: prefix };
  const body = prefix + "\n\n" + typed;
  const draft = cleanDraft(
    { ...readRoomComposerDraft(scope), body, inlineQuote },
    source.id,
  );
  expectClean(draft);
  const own = new File(["mine"], "my-note.txt");
  const next = cleanIntent(
    {
      ...pending(),
      body,
      wireBody: "@Agent " + body,
      inlineQuotes: [inlineQuote],
      attachmentInputs: [{ clientId: "mine", file: own }],
    },
    new Set([source.id]),
  );
  expectClean(next);
  expect(next.body).toBe(typed);
  expect(next.wireBody).toBe("@Agent " + typed);
  expect(next.attachmentInputs[0]?.file).toBe(own);
});

it("fences a delayed tab write in IndexedDB without changing another tenant or Room", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const first = createBrowserRoomMessageOutbox();
  const other = createBrowserRoomMessageOutbox();
  const saved = pending();
  const scopes = [
    { ...scope, roomId: "room-b" },
    { ...scope, tenantId: "tenant-b" },
  ];
  for (const target of [scope, ...scopes])
    await first.put({ ...saved, scope: target });
  await first.expireQuote!(scope, source.id);
  await other.put(saved, "update");
  expectClean(await first.list(scope));
  for (const target of scopes)
    expect(JSON.stringify(await other.list(target))).toContain(file);
});

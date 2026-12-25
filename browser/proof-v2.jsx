import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@fontsource-variable/geist";
import "@/app/globals.css";
import { findTimelineMessageElement } from "@/features/rooms/chat/use-room-timeline-scroll";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { MessageRow } from "@/features/rooms/chat/message-row";
import { MessageComposer } from "@/features/rooms/chat/message-composer";
import { createRoomChatMessageActions } from "@/features/rooms/chat/use-room-chat-message-actions";
import { roomMessageSender } from "@/features/rooms/chat/room-message-sender";
import { useRoomMessageInteractions } from "@/features/rooms/chat/use-room-message-interactions";
import {
  readRoomComposerDraft,
  writeRoomComposerDraft,
} from "@/features/rooms/room-drafts";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubTestServer } from "@/test/teamhub-test-server";
import { initTheme } from "@/app/theme";
import { restoreLanguage } from "@/i18n/language";
initTheme();
restoreLanguage();
const query = new URLSearchParams(location.search);
const scope = {
  accountId: query.get("account") || "account-a",
  tenantId: "tenant-test",
  roomId: query.get("room") || "room-a",
};
const agent = {
  display_name: "Nova",
  id: "nova",
  tenant_id: scope.tenantId,
  kind: "agent",
};
const header = "| Region | Checks | Result |\n| --- | ---: | --- |";
const tables = [
  header + "\n| West | 24 | Ready |\n| North | 16 | Ready |",
  header + "\n| East | 42 | Review |\n| South | 37 | Ready |",
];
const code = [
  "```ts",
  "export const checks = [",
  ...Array.from({ length: 30 }, (_, i) => "  " + (i + 1) + ","),
  "];",
  "```",
].join("\n");
const diagram = "```mermaid\nflowchart LR\n  A[Review] --> B[Deploy]\n```";
const raw = [
  "### Release readiness",
  "The first batch passed every check.",
  tables[0],
  "The second batch needs a closer look.",
  tables[1],
  "Here is the full list of checks.",
  code,
  diagram,
  "Review the eastern region before deployment.",
].join("\n\n");
const msg = {
  attachments: [],
  author: agent,
  created_at: "2026-12-25T01:15:00Z",
  id: "synthetic-source-id",
  message_kind: "conversation",
  raw_message: raw,
  room_id: scope.roomId,
  segments: [{ content: raw, type: "text" }],
  tenant_id: scope.tenantId,
};
const group = query.has("group");
if (group) {
  msg.segments = [
    {
      type: "reference",
      content: "@Alex",
      target: "alex",
      target_type: "user",
    },
    { type: "text", content: " • " },
    {
      type: "document",
      content: "#Readiness",
      document_id: "readiness",
      presentation: "inline",
    },
    { type: "text", content: " • " },
    {
      type: "skill",
      content: "/review",
      skill_id: "review",
      manifest_version: "1.0.0",
      target: "nova",
    },
    {
      type: "text",
      content:
        "\n\n" +
        raw.replace("### Release", "###Release").replaceAll("\n", "\r\n"),
    },
  ];
  msg.raw_message = msg.segments.map((x) => x.content).join("");
}
const server = new TeamHubTestServer();
const sent = [];
const sender = roomMessageSender(
  createHttpTeamHubClient({ fetchRequest: server.fetch }),
);
server.on("POST", "/v0/rooms/{roomId}/messages", ({ body }) => {
  sent.push(body);
  return { ...msg, id: "sent", ...body };
});
const enqueueMessage = async (v) => {
  await sender.createMessage({
    roomId: scope.roomId,
    idempotencyKey: crypto.randomUUID(),
    body: v.wireBody,
    mentions: v.mentions,
    attachments: [],
    contextMessageIds: v.contextMessages.map((m) => m.id),
  });
  return { ok: true };
};
const action = (selectedContextMessages) =>
  createRoomChatMessageActions({
    room: group ? {} : { direct_peer: agent },
    selectedContextMessages,
    delivery: { enqueueMessage, sendMessage: enqueueMessage },
  }).sendMessage;
Object.assign(window, {
  sent,
  blocks: [...tables, code, diagram].map((x) =>
    group ? x.replaceAll("\n", "\r\n") : x,
  ),
  readDraft: () => readRoomComposerDraft(scope),
  probe: () =>
    action([msg])({
      body: tables[1],
      contextMessages: [],
      files: [],
      mentions: [],
    }),
});
const client = new QueryClient();
function Chat() {
  const readOnly = query.has("readOnly");
  const interactions = useRoomMessageInteractions({
    ...scope,
    canCompose: !readOnly,
    mentionOptions: [],
    currentActorId: "human",
  });
  const [initial] = useState(() => readRoomComposerDraft(scope));
  const messages = query.has("withdrawn") ? [] : [msg];
  return (
    <div
      style={{
        maxWidth: 850,
        margin: "0 auto",
        height: "100dvh",
        display: "flex",
        flexDirection: "column",
        padding: "0 18px 20px",
        gap: 14,
      }}
    >
      <div
        className="text-app-ink border-b border-app-border"
        style={{ padding: "18px 0", fontSize: 15, fontWeight: 600 }}
      >
        Release review
      </div>
      <div style={{ overflowY: "auto", flex: 1 }} id="timeline">
        <InterfaceContext.Provider
          value={
            query.has("concise")
              ? { simple: true, replyRhythm: "concise", rooms: [] }
              : null
          }
        >
          {messages.map((message) => (
            <MessageRow
              key={message.id}
              message={message}
              actorDisplayNames={{}}
              documentMetadata={{}}
              documentTitles={{}}
              currentActorId="human"
              onCardDecision={() => {}}
              onOpenArtifact={() => {}}
              onOpenMessageFile={() => {}}
              onOpenProfile={() => {}}
              onQuoteBlock={interactions.stageBlockQuote}
              onReplyWithQuote={interactions.stageQuoteReply}
              onReply={interactions.replyToMessage}
              tenantId={scope.tenantId}
              workspaceAgentIds={new Set()}
            />
          ))}
        </InterfaceContext.Provider>
      </div>
      <MessageComposer
        key={JSON.stringify(scope)}
        ref={interactions.attachComposer}
        disabled={readOnly}
        historyScope={scope}
        attachmentEnabled
        directAgent={group ? undefined : agent}
        blockQuotes={{
          initial: initial.blockQuote,
          messages,
          onChange: (blockQuote) =>
            writeRoomComposerDraft(scope, {
              ...readRoomComposerDraft(scope),
              blockQuote,
            }),
          onJump: (id) => {
            const el = findTimelineMessageElement(
              document.getElementById("timeline"),
              id,
            );
            el?.scrollIntoView({ block: "start" });
            return !!el;
          },
        }}
        initialValue={initial.body}
        selectedContextMessages={interactions.selectedContextMessages}
        onRemoveContextMessage={interactions.removeContext}
        onDraftStateChange={(draft) =>
          writeRoomComposerDraft(scope, {
            ...draft,
            blockQuote: readRoomComposerDraft(scope).blockQuote,
          })
        }
        onSend={action(interactions.selectedContextMessages)}
      />
    </div>
  );
}
createRoot(document.getElementById("root")).render(
  <MemoryRouter>
    <QueryClientProvider client={client}>
      <Chat />
    </QueryClientProvider>
  </MemoryRouter>,
);

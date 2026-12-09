import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";

import { MessageRow } from "./message-row";
import {
  mergePresentationActors,
  resolveRoomMessagePresentations,
  useRoomMessagePresentations,
} from "./room-message-presentations";

const nova: TeamHubActorRef = {
  display_name: "Nova",
  id: "actor-nova",
  kind: "agent",
  tenant_id: "tenant-a",
};

function message(id: string, body: string): TeamHubMessage {
  return {
    attachments: [
      {
        available: true,
        document_id: `document-${id}`,
        filename: `${id}.pdf`,
        id: `attachment-${id}`,
        media_type: "application/pdf",
        size_bytes: 10,
      },
    ] as TeamHubMessage["attachments"],
    author: nova,
    created_at: "2026-11-11T10:00:00Z",
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: "room-a",
    segments: [
      {
        content: "@Nova",
        target: nova.id,
        target_type: "agent",
        type: "reference",
      },
      { content: ` ${body}`, type: "text" },
    ] as TeamHubMessage["segments"],
    tenant_id: "tenant-a",
  };
}

describe("Room Message presentations", () => {
  it("keeps each unchanged Message's presentation when another arrives", () => {
    const first = message("message-1", "first");
    const second = message("message-2", "second");
    const props = {
      deliveryPresentations: {},
      mentionOptions: [nova],
      messages: [first],
      roomMessagePresentations: {},
    };
    const { rerender, result } = renderHook(useRoomMessagePresentations, {
      initialProps: props,
    });
    const before = result.current["message-1"];
    expect(before?.mentions).toEqual([nova]);
    expect(before?.attachments).toHaveLength(1);

    rerender({ ...props, messages: [first, second] });

    expect(result.current["message-1"]).toBe(before);
    expect(result.current["message-2"]?.attachments[0]?.filename).toBe(
      "message-2.pdf",
    );
  });

  it("updates a streamed Message body in place instead of remounting it", () => {
    const rowProps = {
      actorDisplayNames: {},
      documentMetadata: {},
      documentTitles: {},
      onCardDecision: () => undefined,
      onOpenArtifact: () => undefined,
      onOpenMessageFile: () => undefined,
      onOpenProfile: () => undefined,
      tenantId: "tenant-a",
      workspaceAgentIds: new Set<string>(),
    };
    const streaming = { ...message("message-1", "Hello"), attachments: [] };
    const queryClient = new QueryClient();
    const { container, rerender } = render(
      <QueryClientProvider client={queryClient}>
        <MessageRow {...rowProps} message={streaming} />
      </QueryClientProvider>,
    );
    const body = container.querySelector(".message-row-body");
    expect(body).toHaveTextContent("Hello");

    rerender(
      <QueryClientProvider client={queryClient}>
        <MessageRow
          {...rowProps}
          message={{
            ...streaming,
            raw_message: "Hello world",
            segments: [{ content: "Hello world", type: "text" }],
          }}
        />
      </QueryClientProvider>,
    );

    expect(container.querySelector(".message-row-body")).toBe(body);
    expect(body).toHaveTextContent("Hello world");
  });

  it("handles null segments, null attachments, and null actor groups without throwing (#612)", () => {
    const nilSegmentsMessage: TeamHubMessage = {
      ...message("message-nil", "Fallback"),
      attachments: null as unknown as TeamHubMessage["attachments"],
      segments: null as unknown as TeamHubMessage["segments"],
    };

    const resolved = resolveRoomMessagePresentations({
      deliveryPresentations: {},
      mentionOptions: null as unknown as TeamHubActorRef[],
      messages: [nilSegmentsMessage],
      roomMessagePresentations: {},
    });

    expect(resolved["message-nil"]).toEqual({
      attachments: [],
      mentions: [],
    });
    expect(
      mergePresentationActors(
        null,
        [nova, null as unknown as TeamHubActorRef],
        [nova],
      ),
    ).toEqual([nova]);
  });
});

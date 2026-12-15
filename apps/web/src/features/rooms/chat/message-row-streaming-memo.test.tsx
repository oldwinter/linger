import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { useCallback, useMemo, useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as pointChatEnvelope from "@/features/teamhub/point-chat-envelope";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessageSegment,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { roomRuntimePresentationEventsQueryOptions } from "../runtime-status/runtime-presentation-events-query";
import { useRoomRuntimePresentations } from "../runtime-status/use-room-runtime-presentations";
import { MessageRow } from "./message-row";

const humanActor: TeamHubActorRef = {
  display_name: "Alex",
  id: "actor-human-1",
  kind: "human",
  tenant_id: "tenant-1",
};

const agentActor: TeamHubActorRef = {
  display_name: "Nova",
  id: "actor-agent-1",
  kind: "agent",
  tenant_id: "tenant-1",
};

function makeMessage(id: string, body: string): TeamHubMessage {
  return {
    attachments: [],
    author: agentActor,
    created_at: "2026-12-06T12:00:00Z",
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: "room-stream-1",
    segments: [{ content: body, type: "text" }],
    tenant_id: "tenant-1",
  };
}

describe("Wave 1D C-04 streaming render memoization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves segments array reference in resolvePointChatTextBlock when unchanged", () => {
    const segments: TeamHubMessageSegment[] = [
      { content: "Plain reply", type: "text" },
    ];
    const resolved = pointChatEnvelope.resolvePointChatTextBlock(
      "Plain reply",
      segments,
      true,
    );
    expect(resolved.context).toBeNull();
    expect(resolved.segments).toBe(segments);
  });

  it("does not re-render historical MessageRow items across sibling streaming updates", () => {
    const queryClient = new QueryClient();
    const historicalMessage = makeMessage("msg-history-1", "Historical reply");
    const actorDisplayNames = {
      [agentActor.id]: agentActor.display_name,
      [humanActor.id]: humanActor.display_name,
    };
    const documentMetadata = {};
    const documentTitles = {};
    const workspaceAgentIds = new Set([agentActor.id]);
    const resolveSpy = vi.spyOn(pointChatEnvelope, "resolvePointChatTextBlock");

    let triggerDelta: ((nextText: string) => void) | undefined;

    function StreamingTimelineHarness() {
      const [streamingBody, setStreamingBody] = useState("Chunk 0");
      triggerDelta = setStreamingBody;
      const streamingMessage = useMemo(
        () => makeMessage("msg-live-1", streamingBody),
        [streamingBody],
      );
      const noop = useCallback(() => undefined, []);
      const noopDecision = useCallback(async () => undefined, []);

      return (
        <div>
          <MessageRow
            actorDisplayNames={actorDisplayNames}
            currentActorId={humanActor.id}
            documentMetadata={documentMetadata}
            documentTitles={documentTitles}
            message={historicalMessage}
            onCardDecision={noopDecision}
            onOpenArtifact={noop}
            onOpenMessageFile={noop}
            onOpenProfile={noop}
            onSaveToHelper={noop}
            tenantId="tenant-1"
            workspaceAgentIds={workspaceAgentIds}
          />
          <MessageRow
            actorDisplayNames={actorDisplayNames}
            currentActorId={humanActor.id}
            documentMetadata={documentMetadata}
            documentTitles={documentTitles}
            message={streamingMessage}
            onCardDecision={noopDecision}
            onOpenArtifact={noop}
            onOpenMessageFile={noop}
            onOpenProfile={noop}
            onSaveToHelper={noop}
            tenantId="tenant-1"
            workspaceAgentIds={workspaceAgentIds}
          />
        </div>
      );
    }

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <StreamingTimelineHarness />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const historyRenders = () =>
      resolveSpy.mock.calls.filter(([body]) => body === "Historical reply")
        .length;
    const streamingRenders = () =>
      resolveSpy.mock.calls.filter(
        ([body]) => typeof body === "string" && body.startsWith("Chunk "),
      ).length;

    expect(historyRenders()).toBe(1);
    expect(streamingRenders()).toBe(1);

    for (let step = 1; step <= 10; step += 1) {
      act(() => {
        triggerDelta?.(`Chunk ${step}`);
      });
    }

    expect(historyRenders()).toBe(1);
    expect(streamingRenders()).toBe(11);
  });

  it("keeps useRoomRuntimePresentations return reference stable when query pages are unchanged", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient();
    const runStatuses: TeamHubRunStatus[] = [
      {
        agent: {
          display_name: agentActor.display_name,
          id: agentActor.id,
          kind: "agent",
        },
        created_at: "2026-12-06T12:00:00Z",
        id: "rs-stable-1",
        replied: false,
        revision: 1,
        room_id: "room-stream-1",
        run_id: "rs-stable-1",
        status: "completed",
        updated_at: "2026-12-06T12:00:05Z",
      },
    ];
    const queryOpts = roomRuntimePresentationEventsQueryOptions(
      runtime.client,
      runtime.seed.tenant.id,
      "room-stream-1",
      "rs-stable-1",
    );
    queryClient.setQueryData(queryOpts.queryKey, {
      has_more: false,
      items: [],
      published_through_ordinal: "3",
    });

    const emptyActiveRunStatuses: TeamHubRunStatus[] = [];
    const snapshots: Array<ReturnType<typeof useRoomRuntimePresentations>> = [];
    let bumpParent: (() => void) | undefined;

    function PresentationObserver({
      activeStatuses,
      statuses,
    }: {
      activeStatuses: readonly TeamHubRunStatus[];
      statuses: readonly TeamHubRunStatus[];
    }) {
      const [, setTick] = useState(0);
      bumpParent = () => setTick((value) => value + 1);
      const result = useRoomRuntimePresentations({
        activeRunStatuses: activeStatuses,
        roomId: "room-stream-1",
        runStatuses: statuses,
        tenantId: runtime.seed.tenant.id,
      });
      snapshots.push(result);
      return null;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <PresentationObserver
            activeStatuses={emptyActiveRunStatuses}
            statuses={runStatuses}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    act(() => {
      bumpParent?.();
      bumpParent?.();
    });

    expect(snapshots.length).toBeGreaterThanOrEqual(2);
    const first = snapshots[0]!;
    for (const snap of snapshots) {
      expect(snap).toBe(first);
      expect(snap.eventsByRunStatusId).toBe(first.eventsByRunStatusId);
    }
  });
});

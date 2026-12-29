/* oxlint-disable react-doctor/async-await-in-loop -- Room Event replay applies each event before the next room_seq. */
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import type { RunStatusTransport } from "@/features/teamhub/run-status-transport";
import type {
  TeamHubEventSignal,
  TeamHubEventTransport,
} from "@/features/teamhub/event-transport";
import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubDocumentPage,
  TeamHubDocumentPlacementNode,
  TeamHubMessage,
  TeamHubMessageCreateInput,
  TeamHubMyDocumentTree,
  TeamHubRoomCreateInput,
  TeamHubRoomEvent,
  TeamHubRoomListItem,
  TeamHubRoomRunStatus,
  TeamHubRunStatus,
  TeamHubTenantAgentCreateInput,
  TeamHubTenantAgentUpdateInput,
  TeamHubVoiceTranscriptEventPage,
} from "@/features/teamhub/teamhub-types";
import type { VoiceEventTransport } from "@/features/teamhub/voice-event-transport";
import {
  resolveVoiceDelayMs,
  VoiceRequestScope,
} from "@/features/teamhub/voice-request-scope";
import { voicePollRetryDelay } from "@/features/rooms/voice-control/voice-poll-retry";

import { installLocalVaultSeedRoutes } from "./local-vault-test-routes";
import {
  actorRef,
  createTeamHubTestSeed,
  messageEvent,
  seedProfile,
  seedProfileMarkdown,
  seedTeamMd,
  type TeamHubTestSeed,
  type TestTenantAgent,
} from "./teamhub-seed";
import { installActionHomeSeedRoutes } from "./teamhub-test-action-home";
import { installMeetingWorkspaceSeedRoutes } from "./teamhub-test-meeting-workspace";
import { installLocalAiTestSeedRoutes } from "./teamhub-test-companion-health";
import { installAnotherMeCrewSeedRoutes } from "./teamhub-test-crew";
import { teamHubErrorResponse, TeamHubTestServer } from "./teamhub-test-server";
import { installUsageTelemetrySeedRoutes } from "./teamhub-usage-summary-fixture";
import { installWikiProposalSeedRoutes } from "./teamhub-test-wiki-proposals";

export interface TestTeamHubRuntime extends TeamHubRuntime {
  events: TestEventTransport;
  seed: TeamHubTestSeed;
  server: TeamHubTestServer;
}

export interface TestEventTransport extends TeamHubEventTransport {
  /** Appends a Room Event to the seed and delivers it to subscribers. */
  emitRoomEvent(event: TeamHubRoomEvent): void;
  emitSignal(signal: TeamHubEventSignal): void;
}

/**
 * A TeamHubRuntime whose real HTTP client talks to an in-process
 * TeamHubTestServer. The server answers the seed's reads; every write a test
 * depends on is declared with `runtime.server.on(...)`.
 */
export function createTestTeamHubRuntime(
  seed: TeamHubTestSeed = createTeamHubTestSeed(),
): TestTeamHubRuntime {
  const server = new TeamHubTestServer();
  installSeedRoutes(server, seed);
  installAnotherMeCrewSeedRoutes(server, seed);
  installUsageTelemetrySeedRoutes(server);
  installWikiProposalSeedRoutes(server);
  installActionHomeSeedRoutes(server);
  installMeetingWorkspaceSeedRoutes(server);
  const client = createHttpTeamHubClient({
    fetchRequest: server.fetch,
    onAuthenticationRequired: () => undefined,
    xhrFactory: server.xhrFactory,
  });
  const runStatuses: RunStatusTransport = {
    subscribe(input) {
      let disposed = false;
      void client.listRoomRunStatuses(input.roomId).then(
        (result) => {
          if (!disposed) input.onCollection(result.items);
        },
        (error: unknown) => {
          if (!disposed)
            input.onError?.(
              error instanceof Error ? error : new Error(String(error)),
            );
        },
      );
      return () => {
        disposed = true;
      };
    },
  };
  return {
    client,
    documentRuntimeUrl: "ws://document-runtime.test/document-collaboration",
    events: createTestEventTransport(seed),
    runStatuses,
    seed,
    server,
    voiceEvents: createPollingVoiceEventTransport(client),
  };
}

/** Accepts Agent registrations: each POST adds an online Agent to the seed. */
export function acceptTenantAgentCreation(runtime: TestTeamHubRuntime) {
  const { seed } = runtime;
  let next = 0;
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/agents",
    ({ body, params }) => {
      const input = body as TeamHubTenantAgentCreateInput;
      const now = new Date().toISOString();
      const actor = {
        created_at: now,
        display_name: input.name,
        handle: `@agent_${++next}`,
        id: `actor-agent-${next}`,
        kind: "agent" as const,
        tenant_id: params.tenantId!,
      };
      const registration: TestTenantAgent = {
        actor,
        agent_management_id: `agent-management-${next}`,
        agent_type: input.agent_type ?? "general",
        availability: {
          active_task_count: 0,
          label: "Online",
          status: "online",
        },
        configuration_revision: 1,
        created_at: now,
        created_by: actorRef(seed.identity.actors[0]!),
        description: input.description ?? "",
        instructions: input.instructions,
        runtime: input.runtime as TestTenantAgent["runtime"],
        skill_bindings: input.skill_bindings ?? [],
        updated_at: now,
        visibility_scope: input.visibility_scope ?? "sponsor",
      };
      seed.actors.push(actor);
      seed.tenantAgents.push(registration);
      return Response.json(registration, { status: 202 });
    },
  );
}

/**
 * Accepts the Sponsor's Agent edits, avatar changes, and removal, with
 * TeamHub's configuration CAS and Another Me profile rules.
 */
export function acceptTenantAgentUpdates(runtime: TestTeamHubRuntime) {
  const { seed } = runtime;
  const sponsored = (agentId: string) => {
    const agent = seed.tenantAgents.find((item) => item.actor.id === agentId);
    if (!agent) return teamHubErrorResponse(404, "AGENT_NOT_FOUND");
    if (agent.created_by.id !== seed.identity.actors[0]!.id)
      return teamHubErrorResponse(403, "AGENT_SPONSOR_REQUIRED");
    return agent;
  };
  const replace = (agent: TestTenantAgent) => {
    seed.tenantAgents = seed.tenantAgents.map((item) =>
      item.actor.id === agent.actor.id ? agent : item,
    );
    seed.actors = seed.actors.map((actor) =>
      actor.id === agent.actor.id ? agent.actor : actor,
    );
    return agent;
  };
  runtime.server
    .on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      ({ body, params }) => {
        const current = sponsored(params.agentId!);
        if (current instanceof Response) return current;
        const input = body as TeamHubTenantAgentUpdateInput;
        // Another Me may be renamed; its description and instructions stay
        // product-owned.
        if (
          current.agent_type === "anotherme" &&
          (input.description !== undefined || input.instructions !== undefined)
        )
          return teamHubErrorResponse(409, "AGENT_UPDATE_UNAVAILABLE");
        if (
          current.configuration_revision !==
          input.expected_configuration_revision
        )
          return teamHubErrorResponse(409, "AGENT_CONFIGURATION_CONFLICT");
        return replace({
          ...current,
          actor: {
            ...current.actor,
            display_name: input.name?.trim() ?? current.actor.display_name,
          },
          configuration_revision: current.configuration_revision + 1,
          description: input.description?.trim() ?? current.description,
          instructions: input.instructions ?? current.instructions,
          runtime: input.runtime ?? current.runtime,
          updated_at: new Date().toISOString(),
        });
      },
    )
    .on(
      "PUT",
      "/v0/tenants/{tenantId}/agents/{agentId}/avatar",
      ({ body, params }) => {
        const current = sponsored(params.agentId!);
        if (current instanceof Response) return current;
        if (current.agent_type === "anotherme")
          return teamHubErrorResponse(409, "AGENT_UPDATE_UNAVAILABLE");
        const input = body as { avatar_image?: string; avatar_key: string };
        const { avatar_image_url: previous, ...rest } = current;
        // The data URL stands in for the image URL TeamHub would serve.
        const image =
          input.avatar_image === undefined ? previous : input.avatar_image;
        return replace({
          ...rest,
          avatar_key: input.avatar_key,
          ...(image ? { avatar_image_url: image } : {}),
          updated_at: new Date().toISOString(),
        });
      },
    )
    .on("DELETE", "/v0/tenants/{tenantId}/agents/{agentId}", ({ params }) => {
      const current = sponsored(params.agentId!);
      if (current instanceof Response) return current;
      const agentId = current.actor.id;
      seed.tenantAgents = seed.tenantAgents.filter(
        (item) => item.actor.id !== agentId,
      );
      seed.actors = seed.actors.filter((actor) => actor.id !== agentId);
      // The Sponsor's Direct Room goes with its Agent.
      seed.rooms = seed.rooms.filter(
        (room) => !(room.kind === "direct" && room.direct_peer?.id === agentId),
      );
      for (const [roomId, members] of seed.membersByRoom)
        seed.membersByRoom.set(
          roomId,
          members.filter((member) => member.actor.id !== agentId),
        );
    });
}

/** Opens Direct Rooms: an Agent's existing Direct Room, or a new one. */
export function acceptDirectRooms(runtime: TestTeamHubRuntime) {
  const { seed } = runtime;
  let next = 0;
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/direct-rooms",
    ({ body, params }) => {
      const peerId = (body as { peer_actor_id: string }).peer_actor_id;
      const existing = seed.directRoomIdByPeerActor.get(peerId);
      if (existing) return seed.rooms.find((room) => room.id === existing);
      const peer = seed.actors.find((actor) => actor.id === peerId);
      if (!peer || peer.kind !== "agent")
        return teamHubErrorResponse(404, "AGENT_NOT_FOUND");
      const owner = seed.identity.actors[0]!;
      const now = new Date().toISOString();
      const room: TeamHubRoomListItem = {
        created_at: now,
        created_by: actorRef(owner),
        description: `Direct collaboration with ${peer.display_name}.`,
        direct_peer: actorRef(peer),
        direct_peer_active: true,
        id: `room-dm-${++next}`,
        kind: "direct",
        latest_room_seq: 1,
        name: peer.display_name,
        read_through_room_seq: 1,
        tenant_id: params.tenantId!,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: now,
      };
      seed.rooms.push(room);
      seed.directRoomIdByPeerActor.set(peerId, room.id);
      seed.messagesByRoom.set(room.id, []);
      seed.eventsByRoom.set(room.id, []);
      seed.membersByRoom.set(
        room.id,
        [owner, peer].map((actor, index) => ({
          actor: actorRef(actor),
          added_by: actorRef(owner),
          joined_at: now,
          role: index === 0 ? ("owner" as const) : ("member" as const),
          room_id: room.id,
          updated_at: now,
        })),
      );
      return room;
    },
  );
}

/** Accepts Room creation: each POST adds a Room the current Human owns. */
export function acceptRoomCreation(runtime: TestTeamHubRuntime) {
  const { seed } = runtime;
  let next = 0;
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/rooms",
    ({ body, params }) => {
      const input = body as TeamHubRoomCreateInput;
      const owner = actorRef(seed.identity.actors[0]!);
      const now = new Date().toISOString();
      const room: TeamHubRoomListItem = {
        created_at: now,
        created_by: owner,
        description: input.description,
        id: `room-created-${++next}`,
        kind: "room",
        latest_room_seq: 0,
        name: input.name,
        read_through_room_seq: 0,
        tenant_id: params.tenantId!,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: now,
      };
      seed.rooms.push(room);
      seed.messagesByRoom.set(room.id, []);
      seed.eventsByRoom.set(room.id, []);
      seed.membersByRoom.set(room.id, [
        {
          actor: owner,
          added_by: owner,
          joined_at: now,
          role: "owner",
          room_id: room.id,
          updated_at: now,
        },
      ]);
      return Response.json(room, { status: 201 });
    },
  );
}

/** Accepts Room metadata updates and Room deletion. */
export function acceptRoomUpdates(runtime: TestTeamHubRuntime) {
  const { seed } = runtime;
  runtime.server
    .on("PATCH", "/v0/rooms/{roomId}", ({ body, params }) => {
      const index = seed.rooms.findIndex((room) => room.id === params.roomId);
      if (index < 0) return teamHubErrorResponse(404, "ROOM_NOT_FOUND");
      const updated = {
        ...seed.rooms[index]!,
        ...(body as Partial<TeamHubRoomListItem>),
        updated_at: new Date().toISOString(),
      };
      seed.rooms[index] = updated;
      return updated;
    })
    .on("DELETE", "/v0/rooms/{roomId}", ({ params }) => {
      seed.rooms = seed.rooms.filter((room) => room.id !== params.roomId);
      seed.membersByRoom.delete(params.roomId!);
      seed.eventsByRoom.delete(params.roomId!);
    });
}

/** Accepts Room membership writes: PUT adds or updates a member, DELETE removes one. */
export function acceptRoomMembers(runtime: TestTeamHubRuntime) {
  const { seed } = runtime;
  runtime.server
    .on("PUT", "/v0/rooms/{roomId}/members/{actorId}", ({ body, params }) => {
      const actor = seed.actors.find((item) => item.id === params.actorId);
      if (!actor) return teamHubErrorResponse(404, "ACTOR_NOT_FOUND");
      const members = seed.membersByRoom.get(params.roomId!) ?? [];
      const now = new Date().toISOString();
      const member = {
        actor: actorRef(actor),
        added_by: actorRef(seed.identity.actors[0]!),
        joined_at: now,
        role: (body as { role: "member" | "owner" }).role,
        room_id: params.roomId!,
        updated_at: now,
      };
      seed.membersByRoom.set(params.roomId!, [
        ...members.filter((item) => item.actor.id !== actor.id),
        member,
      ]);
      return member;
    })
    .on("DELETE", "/v0/rooms/{roomId}/members/{actorId}", ({ params }) => {
      seed.membersByRoom.set(
        params.roomId!,
        (seed.membersByRoom.get(params.roomId!) ?? []).filter(
          (member) => member.actor.id !== params.actorId,
        ),
      );
    });
}

/**
 * Accepts Messages and Threads. A Message is appended to the seed and its
 * event emitted; a Thread reply also updates its root's Thread summary.
 */
export function acceptRoomMessages(runtime: TestTeamHubRuntime) {
  const { seed } = runtime;
  let next = 0;
  const emit = (event: Omit<TeamHubRoomEvent, "room_seq">) =>
    runtime.events.emitRoomEvent({
      ...event,
      room_seq: latestRoomSeq(seed, event.room_id) + 1,
    });
  runtime.server.on(
    "POST",
    "/v0/rooms/{roomId}/messages",
    ({ body, params }) => {
      const input = body as TeamHubMessageCreateInput;
      const roomId = params.roomId!;
      const room = seed.rooms.find((candidate) => candidate.id === roomId);
      if (!room) return teamHubErrorResponse(404, "ROOM_NOT_FOUND");
      const messages = seed.messagesByRoom.get(roomId) ?? [];
      const message: TeamHubMessage = {
        attachments: [],
        author: actorRef(seed.identity.actors[0]!),
        created_at: new Date().toISOString(),
        id: `message-sent-${++next}`,
        message_kind: "conversation",
        raw_message: input.raw_message,
        room_id: roomId,
        segments: input.segments,
        tenant_id: seed.tenant.id,
        ...(input.context_message_ids?.length
          ? {
              context_messages: input.context_message_ids.flatMap((id) =>
                messages
                  .filter((candidate) => candidate.id === id)
                  .map((source) => ({
                    author: source.author,
                    created_at: source.created_at,
                    message_id: source.id,
                    raw_message: source.raw_message,
                    segments: source.segments,
                  })),
              ),
            }
          : {}),
      };
      seed.messagesByRoom.set(roomId, [...messages, message]);
      runtime.events.emitRoomEvent(
        messageEvent(message, latestRoomSeq(seed, roomId) + 1),
      );
      const root =
        room.kind === "thread" && room.parent_room_id
          ? seed.messagesByRoom
              .get(room.parent_room_id)
              ?.find((candidate) => candidate.id === room.root_message_id)
          : undefined;
      if (root && room.parent_room_id) {
        const replies = seed.messagesByRoom.get(roomId) ?? [];
        root.thread = {
          latest_reply_at: message.created_at,
          latest_reply_authors: [message.author],
          reply_count: replies.length,
          room_id: roomId,
        };
        emit({
          event_id: `event-thread-${message.id}`,
          event_type: "message.thread_summary.updated",
          occurred_at: message.created_at,
          payload: {
            kind: "message.thread_summary.updated",
            message_id: root.id,
            thread: root.thread,
          },
          room_id: room.parent_room_id,
          tenant_id: seed.tenant.id,
        });
      }
      return Response.json(message, { status: 201 });
    },
  );
  runtime.server.on(
    "POST",
    "/v0/rooms/{roomId}/messages/{messageId}/thread",
    ({ params }) => {
      const parent = seed.rooms.find((room) => room.id === params.roomId);
      if (!parent) return teamHubErrorResponse(404, "ROOM_NOT_FOUND");
      const existing = seed.rooms.find(
        (room) =>
          room.kind === "thread" &&
          room.parent_room_id === params.roomId &&
          room.root_message_id === params.messageId,
      );
      if (existing) return { room: existing };
      const root = seed.messagesByRoom
        .get(params.roomId!)
        ?.find((message) => message.id === params.messageId);
      if (!root) return teamHubErrorResponse(404, "MESSAGE_NOT_FOUND");
      const now = new Date().toISOString();
      const thread: TeamHubRoomListItem = {
        created_at: now,
        created_by: actorRef(seed.identity.actors[0]!),
        description: parent.description,
        id: `room-thread-${++next}`,
        kind: "thread",
        latest_room_seq: 0,
        name: `${parent.name} Thread`,
        parent_room_id: parent.id,
        read_through_room_seq: 0,
        root_message_id: root.id,
        tenant_id: parent.tenant_id,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: now,
      };
      seed.rooms.push(thread);
      seed.messagesByRoom.set(thread.id, []);
      seed.eventsByRoom.set(thread.id, []);
      root.thread = { reply_count: 0, room_id: thread.id };
      return { room: thread };
    },
  );
}

function latestRoomSeq(seed: TeamHubTestSeed, roomId: string) {
  return seed.eventsByRoom.get(roomId)?.at(-1)?.room_seq ?? 0;
}

function createTestEventTransport(seed: TeamHubTestSeed): TestEventTransport {
  const roomListeners = new Map<
    string,
    Set<(event: TeamHubRoomEvent) => void>
  >();
  const signalListeners = new Set<(signal: TeamHubEventSignal) => void>();
  return {
    emitRoomEvent(event) {
      seed.eventsByRoom.set(event.room_id, [
        ...(seed.eventsByRoom.get(event.room_id) ?? []),
        event,
      ]);
      for (const listener of roomListeners.get(event.room_id) ?? [])
        listener(event);
    },
    emitSignal(signal) {
      for (const listener of signalListeners) listener(signal);
    },
    subscribeSignals(listener) {
      signalListeners.add(listener);
      return () => signalListeners.delete(listener);
    },
    subscribeRoom(subscription) {
      let disposed = false;
      let replayComplete = false;
      const buffered: TeamHubRoomEvent[] = [];
      let liveEventQueue = Promise.resolve();
      const apply = async (event: TeamHubRoomEvent) => {
        if (!disposed && event.room_seq > subscription.getLastAppliedRoomSeq())
          await subscription.applyEvent(event);
      };
      const reportError = (error: unknown) => {
        subscription.onError?.(
          error instanceof Error ? error : new Error("Realtime failed."),
        );
      };
      const listener = (event: TeamHubRoomEvent) => {
        if (replayComplete) {
          liveEventQueue = liveEventQueue
            .then(() => apply(event))
            .catch(reportError);
        } else {
          buffered.push(event);
        }
      };
      const listeners = roomListeners.get(subscription.roomId) ?? new Set();
      listeners.add(listener);
      roomListeners.set(subscription.roomId, listeners);
      subscription.onStatusChange?.("catching-up");
      void (async () => {
        try {
          for (const event of seed.eventsByRoom.get(subscription.roomId) ?? [])
            await apply(event);
          while (buffered.length) {
            for (const event of buffered
              .splice(0)
              .sort((first, second) => first.room_seq - second.room_seq))
              await apply(event);
          }
          replayComplete = true;
          subscription.onStatusChange?.("connected");
        } catch (error) {
          reportError(error);
        }
      })();
      return () => {
        disposed = true;
        listeners.delete(listener);
      };
    },
  };
}

// The test server keeps no event log, so the transcript feed is polled with
// the live transport's per-request budget.
function createPollingVoiceEventTransport(
  client: TeamHubRuntime["client"],
): VoiceEventTransport {
  return {
    subscribe(input) {
      const requests = new VoiceRequestScope();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cursor: { id: string; updatedAt: string } | undefined;
      let failures = 0;
      const read = async (signal: AbortSignal) => {
        const page = await requests.run(
          (requestSignal) =>
            teamHubData(
              client.api.GET(
                "/v0/voice-sessions/{voiceSessionId}/transcript-events",
                {
                  params: {
                    path: { voiceSessionId: input.voiceSessionId },
                    query: {
                      after_updated_at: cursor?.updatedAt,
                      after_id: cursor?.id,
                    },
                  },
                  signal: requestSignal,
                },
              ),
            ),
          signal,
        );
        if (controller.signal.aborted) return page;
        input.onTranscriptPage(page);
        const last = page.items.at(-1);
        if (last) cursor = { id: last.id, updatedAt: last.updated_at };
        return page;
      };
      const poll = () => {
        read(controller.signal).then(
          (page) => {
            if (controller.signal.aborted) return;
            failures = 0;
            timer = setTimeout(
              poll,
              page.items.length === 100 ? 0 : resolveVoiceDelayMs(500),
            );
          },
          () => {
            if (controller.signal.aborted) return;
            input.onMode("recovering");
            timer = setTimeout(
              poll,
              resolveVoiceDelayMs(voicePollRetryDelay(++failures)),
            );
          },
        );
      };
      poll();
      return Object.assign(
        () => {
          controller.abort();
          clearTimeout(timer);
        },
        {
          async catchUp(signal: AbortSignal) {
            const both = AbortSignal.any([controller.signal, signal]);
            let page: TeamHubVoiceTranscriptEventPage;
            do page = await read(both);
            while (page.items.length === 100);
          },
        },
      );
    },
  };
}

function page<T>(items: T[]) {
  return { items, page: { has_more: false } };
}

function notFound(code: string) {
  return teamHubErrorResponse(404, code);
}

function notImplemented(message: string) {
  return teamHubErrorResponse(501, "NOT_IMPLEMENTED", message);
}

function installSeedRoutes(server: TeamHubTestServer, seed: TeamHubTestSeed) {
  installLocalAiTestSeedRoutes(server);
  const findRoom = (roomId: string) =>
    seed.rooms.find((room) => room.id === roomId);
  const currentActor = () => seed.identity.actors[0]!;
  let previewSessions = 0;
  const wikiDisplayStatesByTenant = new Map<
    string,
    Map<
      string,
      {
        page_key: string;
        state: "keep" | "hidden" | "archived";
        updated_at: string;
      }
    >
  >();
  const wikiDisplayStatesFor = (tenantId: string) => {
    let bucket = wikiDisplayStatesByTenant.get(tenantId);
    if (!bucket) {
      bucket = new Map();
      wikiDisplayStatesByTenant.set(tenantId, bucket);
    }
    return bucket;
  };
  const wikiAnnotationsByTenant = new Map<
    string,
    Map<
      string,
      {
        id: string;
        tenant_id: string;
        owner_actor_id: string;
        page_key: string;
        kind: "pinned_fact" | "correction" | "archive_exclude";
        target_section: string;
        content: string;
        created_by_actor_id: string;
        created_at: string;
        updated_at: string;
      }
    >
  >();
  const wikiAnnotationsFor = (tenantId: string) => {
    let bucket = wikiAnnotationsByTenant.get(tenantId);
    if (!bucket) {
      bucket = new Map();
      wikiAnnotationsByTenant.set(tenantId, bucket);
    }
    return bucket;
  };
  let nextWikiAnnotationId = 0;
  const mcpServersByAgent = new Map<
    string,
    Array<
      import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentMcpServer"]
    >
  >();
  const inheritSharedByAgent = new Map<string, boolean>();
  let nextMcpId = 1;
  const lookAroundConfigByAgent = new Map<
    string,
    import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentLookAroundConfig"]
  >();
  const lookAroundSuggestionsByAgent = new Map<
    string,
    Array<
      import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentLookAroundSuggestion"]
    >
  >();
  let nextLookAroundRunId = 1;
  let nextPromotedWorkItemNumber = 100;
  const getOrInitLookAroundConfig = (
    agentId: string,
  ): import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentLookAroundConfig"] => {
    const existing = lookAroundConfigByAgent.get(agentId);
    if (existing) return existing;
    const initial: import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentLookAroundConfig"] =
      {
        agent_actor_id: agentId,
        enabled: false,
        cadence_preset: "weekdays_4h",
        interval_hours: 4,
        weekdays_only: true,
        active_hours_start: 8,
        active_hours_end: 20,
        timezone: "UTC",
        max_duration_sec: 600,
        max_active_suggestions: 5,
        featured_suggestions_limit: 3,
        consecutive_failures: 0,
        scope_repos: [],
        scope_channels: [],
        policy_mode: "read_only_sweep",
        last_status: "idle",
      };
    lookAroundConfigByAgent.set(agentId, initial);
    return initial;
  };
  const externalAskersByAgent = new Map<
    string,
    Array<
      import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["ExternalAsker"]
    >
  >();
  const externalBindingsByAgent = new Map<
    string,
    Array<
      import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["ExternalChannelBinding"]
    >
  >();
  const externalLinksByAgent = new Map<
    string,
    Array<
      import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["ExternalConversationLink"]
    >
  >();
  let nextExternalSeq = 1;

  const sidebarOrgByTenant = new Map<
    string,
    import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["RoomSidebarOrganizationState"]
  >();

  server
    .on("GET", "/v0/tenants/{tenantId}/sidebar-organization", ({ params }) => {
      const existing = sidebarOrgByTenant.get(params.tenantId!);
      if (existing) return existing;
      return {
        organization: {
          collapsed_sections: {},
          custom_sections: [],
          manual_order: [],
          pinned_order: [],
          sort_mode: "default" as const,
        },
      };
    })
    .on(
      "PUT",
      "/v0/tenants/{tenantId}/sidebar-organization",
      ({ body, params }) => {
        const input =
          body as import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["UpdateRoomSidebarOrganizationRequest"];
        const saved: import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["RoomSidebarOrganizationState"] =
          {
            organization: input.organization,
            updated_at: new Date().toISOString(),
          };
        sidebarOrgByTenant.set(params.tenantId!, saved);
        return saved;
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers",
      ({ params }) => {
        const agentId = params.agentId!;
        return {
          inherit_shared_mcps: inheritSharedByAgent.get(agentId) ?? false,
          servers: mcpServersByAgent.get(agentId) ?? [],
          shared_servers: [],
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers",
      ({ body, params }) => {
        const agentId = params.agentId!;
        const input =
          body as import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentMcpServerCreateRequest"];
        const now = new Date().toISOString();
        const previews: Array<
          import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentMcpSecretPreview"]
        > = [];
        for (const [key, value] of Object.entries(input.headers ?? {})) {
          previews.push({
            key,
            kind: "header",
            masked_preview:
              value.length > 8
                ? `${value.slice(0, 4)}***${value.slice(-4)}`
                : "****",
          });
        }
        for (const [key, value] of Object.entries(input.env ?? {})) {
          previews.push({
            key,
            kind: "env",
            masked_preview:
              value.length > 8
                ? `${value.slice(0, 4)}***${value.slice(-4)}`
                : "****",
          });
        }
        const created: import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentMcpServer"] =
          {
            mcp_server_id: `mcp_test_${nextMcpId++}`,
            scope: "agent",
            agent_actor_id: agentId,
            name: input.name,
            transport: input.transport,
            ...(input.url ? { url: input.url } : {}),
            ...(input.command ? { command: input.command } : {}),
            args: input.args ?? [],
            allowed_tools: input.allowed_tools ?? [],
            auth_configured: previews.length > 0,
            secret_previews: previews,
            enabled: input.enabled ?? true,
            created_at: now,
            updated_at: now,
          };
        const current = mcpServersByAgent.get(agentId) ?? [];
        mcpServersByAgent.set(agentId, [...current, created]);
        return created;
      },
    )
    .on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers/{mcpServerId}",
      ({ body, params }) => {
        const agentId = params.agentId!;
        const serverId = params.mcpServerId!;
        const input =
          body as import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentMcpServerUpdateRequest"];
        const current = mcpServersByAgent.get(agentId) ?? [];
        const existing = current.find((s) => s.mcp_server_id === serverId);
        if (!existing) return teamHubErrorResponse(404, "NOT_FOUND");
        const updated = {
          ...existing,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          updated_at: new Date().toISOString(),
        };
        mcpServersByAgent.set(
          agentId,
          current.map((s) => (s.mcp_server_id === serverId ? updated : s)),
        );
        return updated;
      },
    )
    .on(
      "DELETE",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers/{mcpServerId}",
      ({ params }) => {
        const agentId = params.agentId!;
        const serverId = params.mcpServerId!;
        const current = mcpServersByAgent.get(agentId) ?? [];
        mcpServersByAgent.set(
          agentId,
          current.filter((s) => s.mcp_server_id !== serverId),
        );
      },
    )
    .on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-settings",
      ({ body, params }) => {
        const agentId = params.agentId!;
        const input =
          body as import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentMcpSettingsUpdateRequest"];
        inheritSharedByAgent.set(agentId, input.inherit_shared_mcps);
        return { inherit_shared_mcps: input.inherit_shared_mcps };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
      ({ params }) => getOrInitLookAroundConfig(params.agentId!),
    )
    .on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
      ({ body, params }) => {
        const agentId = params.agentId!;
        const current = getOrInitLookAroundConfig(agentId);
        const patch =
          body as import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentLookAroundConfigUpdateRequest"];
        const updated: import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentLookAroundConfig"] =
          {
            ...current,
            ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
            ...(patch.cadence_preset !== undefined
              ? { cadence_preset: patch.cadence_preset }
              : {}),
            ...(patch.interval_hours !== undefined
              ? { interval_hours: patch.interval_hours }
              : {}),
            ...(patch.weekdays_only !== undefined
              ? { weekdays_only: patch.weekdays_only }
              : {}),
            ...(patch.active_hours_start !== undefined
              ? { active_hours_start: patch.active_hours_start }
              : {}),
            ...(patch.active_hours_end !== undefined
              ? { active_hours_end: patch.active_hours_end }
              : {}),
            ...(patch.timezone !== undefined
              ? { timezone: patch.timezone }
              : {}),
            ...(patch.max_duration_sec !== undefined
              ? { max_duration_sec: patch.max_duration_sec }
              : {}),
            ...(patch.max_active_suggestions !== undefined
              ? { max_active_suggestions: patch.max_active_suggestions }
              : {}),
            ...(patch.featured_suggestions_limit !== undefined
              ? { featured_suggestions_limit: patch.featured_suggestions_limit }
              : {}),
            ...(patch.scope_repos !== undefined
              ? { scope_repos: patch.scope_repos }
              : {}),
            ...(patch.scope_channels !== undefined
              ? { scope_channels: patch.scope_channels }
              : {}),
            ...(patch.enabled === true
              ? {
                  consecutive_failures: 0,
                  auto_disabled_at: undefined,
                  auto_disabled_reason: undefined,
                }
              : {}),
            updated_at: new Date().toISOString(),
          };
        lookAroundConfigByAgent.set(agentId, updated);
        return updated;
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
      ({ params }) => {
        const agentId = params.agentId!;
        const now = new Date().toISOString();
        const updated: import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentLookAroundConfig"] =
          {
            ...getOrInitLookAroundConfig(agentId),
            last_run_at: now,
            last_status: "queued",
            updated_at: now,
          };
        lookAroundConfigByAgent.set(agentId, updated);
        return {
          run_id: `lookaround_run_${nextLookAroundRunId++}`,
          status: "queued" as const,
          policy_mode: "read_only_sweep" as const,
          triggered_at: now,
          config: updated,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
      ({ params, query }) => {
        const agentId = params.agentId!;
        const cfg = getOrInitLookAroundConfig(agentId);
        const all = lookAroundSuggestionsByAgent.get(agentId) ?? [];
        const status = query.get("status");
        const items =
          !status || status === "all"
            ? all
            : all.filter((item) => item.status === status);
        return {
          items,
          active_count: all.filter((item) => item.status === "open").length,
          max_active_suggestions: cfg.max_active_suggestions,
          featured_suggestions_limit: cfg.featured_suggestions_limit,
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
      ({ params }) => {
        const agentId = params.agentId!;
        const suggestionId = params.suggestionId!;
        const all = lookAroundSuggestionsByAgent.get(agentId) ?? [];
        const target = all.find((item) => item.id === suggestionId);
        if (!target) return notFound("NOT_FOUND");
        const workItemNumber = nextPromotedWorkItemNumber++;
        const workItemId = `workitem-promoted-${workItemNumber}`;
        const updated: import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentLookAroundSuggestion"] =
          {
            ...target,
            status: "promoted",
            promoted_work_item_id: workItemId,
            updated_at: new Date().toISOString(),
          };
        lookAroundSuggestionsByAgent.set(
          agentId,
          all.map((item) => (item.id === suggestionId ? updated : item)),
        );
        return {
          suggestion: updated,
          work_item_id: workItemId,
          work_item_number: workItemNumber,
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/dismiss",
      ({ params }) => {
        const agentId = params.agentId!;
        const suggestionId = params.suggestionId!;
        const all = lookAroundSuggestionsByAgent.get(agentId) ?? [];
        const target = all.find((item) => item.id === suggestionId);
        if (!target) return notFound("NOT_FOUND");
        const updated: import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentLookAroundSuggestion"] =
          {
            ...target,
            status: "dismissed",
            updated_at: new Date().toISOString(),
          };
        lookAroundSuggestionsByAgent.set(
          agentId,
          all.map((item) => (item.id === suggestionId ? updated : item)),
        );
        return updated;
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/snooze",
      ({ body, params }) => {
        const agentId = params.agentId!;
        const suggestionId = params.suggestionId!;
        const all = lookAroundSuggestionsByAgent.get(agentId) ?? [];
        const target = all.find((item) => item.id === suggestionId);
        if (!target) return notFound("NOT_FOUND");
        const input =
          (body as
            | import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentLookAroundSuggestionSnoozeRequest"]
            | undefined) ?? {};
        const hours = input.duration_hours ?? 24;
        const snoozedUntil =
          input.snoozed_until ??
          new Date(Date.now() + hours * 3600 * 1000).toISOString();
        const updated: import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["AgentLookAroundSuggestion"] =
          {
            ...target,
            status: "snoozed",
            snoozed_until: snoozedUntil,
            updated_at: new Date().toISOString(),
          };
        lookAroundSuggestionsByAgent.set(
          agentId,
          all.map((item) => (item.id === suggestionId ? updated : item)),
        );
        return updated;
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
      ({ params }) => {
        const agentId = params.agentId!;
        const items = externalAskersByAgent.get(agentId) ?? [];
        const activeCount = items.filter((a) => a.status === "active").length;
        return { items, active_count: activeCount, max_active: 200 };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
      ({ body, params }) => {
        const tenantId = params.tenantId!;
        const agentId = params.agentId!;
        const input =
          body as import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["ExternalAskerAllowRequest"];
        const now = new Date().toISOString();
        const seq = String(nextExternalSeq++).padStart(32, "0");
        const created: import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["ExternalAsker"] =
          {
            id: `eask_${seq}`,
            tenant_id: tenantId,
            agent_actor_id: agentId,
            provider: input.provider,
            workspace_id: input.workspace_id,
            external_user_id: input.external_user_id,
            display_name: input.display_name ?? input.external_user_id,
            granted_by_actor_id: currentActor().id,
            status: "active",
            created_at: now,
            updated_at: now,
          };
        const current = externalAskersByAgent.get(agentId) ?? [];
        externalAskersByAgent.set(agentId, [...current, created]);
        return created;
      },
    )
    .on(
      "DELETE",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-askers/{askerId}",
      ({ params }) => {
        const agentId = params.agentId!;
        const askerId = params.askerId!;
        const current = externalAskersByAgent.get(agentId) ?? [];
        const target = current.find((a) => a.id === askerId);
        if (!target) return teamHubErrorResponse(404, "NOT_FOUND");
        const now = new Date().toISOString();
        const revoked = {
          ...target,
          status: "revoked" as const,
          revoked_at: now,
          updated_at: now,
        };
        externalAskersByAgent.set(
          agentId,
          current.filter((a) => a.id !== askerId),
        );
        return revoked;
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
      ({ params }) => ({
        items: externalBindingsByAgent.get(params.agentId!) ?? [],
      }),
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
      ({ body, params }) => {
        const tenantId = params.tenantId!;
        const agentId = params.agentId!;
        const input =
          body as import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["ExternalChannelBindingCreateRequest"];
        const now = new Date().toISOString();
        const seq = String(nextExternalSeq++).padStart(32, "0");
        const created: import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["ExternalChannelBinding"] =
          {
            id: `echb_${seq}`,
            tenant_id: tenantId,
            agent_actor_id: agentId,
            provider: input.provider,
            workspace_id: input.workspace_id,
            workspace_name: input.workspace_name ?? "",
            external_bot_id: input.external_bot_id ?? "",
            external_bot_handle: input.external_bot_handle ?? "",
            owner_external_user_id: input.owner_external_user_id ?? "",
            relay_route_id: `ecrt_${seq}`,
            credentials: {
              has_signing_secret: Boolean(input.signing_secret),
              has_bot_token: Boolean(input.bot_token),
              has_config_refresh_token: Boolean(input.config_refresh_token),
            },
            mirror_owner_replies: input.mirror_owner_replies ?? true,
            enabled: input.enabled ?? true,
            created_by_actor_id: currentActor().id,
            created_at: now,
            updated_at: now,
          };
        const current = externalBindingsByAgent.get(agentId) ?? [];
        externalBindingsByAgent.set(agentId, [...current, created]);
        return created;
      },
    )
    .on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-channels/{bindingId}",
      ({ body, params }) => {
        const agentId = params.agentId!;
        const bindingId = params.bindingId!;
        const input =
          body as import("@linger/wire-contracts/teamhub-public/types").components["schemas"]["ExternalChannelBindingUpdateRequest"];
        const current = externalBindingsByAgent.get(agentId) ?? [];
        const existing = current.find((b) => b.id === bindingId);
        if (!existing) return teamHubErrorResponse(404, "NOT_FOUND");
        const updated = {
          ...existing,
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.mirror_owner_replies !== undefined
            ? { mirror_owner_replies: input.mirror_owner_replies }
            : {}),
          updated_at: new Date().toISOString(),
        };
        externalBindingsByAgent.set(
          agentId,
          current.map((b) => (b.id === bindingId ? updated : b)),
        );
        return updated;
      },
    )
    .on(
      "DELETE",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-channels/{bindingId}",
      ({ params }) => {
        const agentId = params.agentId!;
        const bindingId = params.bindingId!;
        const current = externalBindingsByAgent.get(agentId) ?? [];
        externalBindingsByAgent.set(
          agentId,
          current.filter((b) => b.id !== bindingId),
        );
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-threads",
      ({ params }) => ({
        items: externalLinksByAgent.get(params.agentId!) ?? [],
      }),
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-threads/{linkId}/leave",
      ({ params }) => {
        const agentId = params.agentId!;
        const linkId = params.linkId!;
        const current = externalLinksByAgent.get(agentId) ?? [];
        const existing = current.find((l) => l.id === linkId);
        if (!existing) return teamHubErrorResponse(404, "NOT_FOUND");
        const now = new Date().toISOString();
        const muted = { ...existing, muted_at: now, updated_at: now };
        externalLinksByAgent.set(
          agentId,
          current.map((l) => (l.id === linkId ? muted : l)),
        );
        return muted;
      },
    )
    .on("GET", "/v0/session", () => ({
      account_id: seed.identity.account.id,
      created_at: "2026-10-15T00:00:00Z",
      expires_at: "2026-10-16T00:00:00Z",
      id: "session-test",
      identity: seed.identity,
    }))
    .on("GET", "/v0/me", () => seed.identity)
    .on("GET", "/v0/me/phones", () => ({ items: [] }))
    .on("GET", "/v0/mobile/relays", () => ({
      enabled: true,
      items: [],
      links_off: false,
    }))
    .on("GET", "/v0/tenants", () => ({ items: [seed.tenant] }))
    .on("GET", "/v0/tenants/{tenantId}", ({ params }) =>
      params.tenantId === seed.tenant.id
        ? seed.tenant
        : notFound("TENANT_NOT_FOUND"),
    )
    .on("GET", "/v0/tenants/{tenantId}/actors", () => page(seed.actors))
    .on("GET", "/v0/tenants/{tenantId}/actors/{actorId}", ({ params }) => {
      const actor = seed.actors.find((item) => item.id === params.actorId);
      return actor ?? notFound("ACTOR_NOT_FOUND");
    })
    .on("GET", "/v0/tenants/{tenantId}/account-profile", () => ({
      bio: "",
      bio_user_managed: false,
      email: seed.identity.account.email,
      name: currentActor().display_name,
      name_user_managed: false,
      organization: "",
      organization_user_managed: false,
    }))
    .on("GET", "/v0/tenants/{tenantId}/agents", () => page(seed.tenantAgents))
    .on("GET", "/v0/tenants/{tenantId}/agent-availability", () =>
      page(
        seed.tenantAgents.map((agent) => ({
          actor_id: agent.actor.id,
          availability: agent.availability,
          ...(agent.local_runtime_status
            ? { local_runtime_status: agent.local_runtime_status }
            : {}),
        })),
      ),
    )
    .on("GET", "/v0/tenants/{tenantId}/skill-manifests", () =>
      page(seed.skillManifests),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/content",
      ({ params }) => {
        const manifest = seed.skillManifests.find(
          (item) =>
            item.skill_id === params.skillId &&
            item.manifest_version === params.manifestVersion,
        );
        if (!manifest) return notFound("NOT_FOUND");
        const skillMd = `---\nname: ${manifest.name}\ndescription: ${JSON.stringify(manifest.description)}\n---\n\n# ${manifest.name}\n`;
        return {
          access_scope: manifest.access_scope,
          availability: manifest.availability,
          config_schema: manifest.config_schema,
          description: manifest.description,
          file_count: manifest.file_count,
          files: [
            {
              media_type: "text/markdown",
              path: "SKILL.md",
              sha256: manifest.package_sha256,
              size_bytes: skillMd.length,
            },
          ],
          is_default: false,
          manifest_version: manifest.manifest_version,
          name: manifest.name,
          package_name: manifest.package_name,
          package_sha256: manifest.package_sha256,
          size_bytes: manifest.size_bytes,
          skill_id: manifest.skill_id,
          skill_md: skillMd,
          tenant_id: manifest.tenant_id,
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
      ({ body, params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        const runtimeType =
          (body as { runtime_type?: string } | undefined)?.runtime_type ??
          "codex";
        return {
          computer_id: computer.computer_id,
          expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
          items: [],
          runtime_type: runtimeType as "codex",
          scan_id: `scan-${computer.computer_id}-${runtimeType}`,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          available: false,
          computer: {
            computer_id: computer.computer_id,
            display_name: computer.display_name,
            status: computer.status,
          },
          models: [],
          pools: [],
          reason: { code: "TOOL_NOT_INSTALLED" as const },
          viewer_is_owner: true,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/download-source",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          computer_id: computer.computer_id,
          env_forced: false,
          online: computer.status === "online",
          preference: "auto" as const,
          viewer_is_owner: true,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/kit-update",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          computer_id: computer.computer_id,
          online: computer.status === "online",
          supported: false,
          viewer_is_owner: true,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/multimodal-status",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          available: false,
          computer_id: computer.computer_id,
          online: computer.status === "online",
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/multimodal-actions",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          accepted: true,
          status: {
            available: true,
            computer_id: computer.computer_id,
            management_available: true,
            online: computer.status === "online",
            platform_supported: true,
          },
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          allow_host_plugins: false,
          computer_id: computer.computer_id,
          online: computer.status === "online",
        };
      },
    )
    .on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      ({ body, params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        const allowHostPlugins =
          typeof body === "object" &&
          body !== null &&
          "allow_host_plugins" in body &&
          Boolean(body.allow_host_plugins);
        return {
          allow_host_plugins: allowHostPlugins,
          computer_id: computer.computer_id,
          online: computer.status === "online",
          updated_at: "2026-12-22T02:00:00.000Z",
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          allow_host_plugins: false,
          bridge_ready: true,
          builtin_extensions: [],
          computer_id: computer.computer_id,
          connector_extensions: [],
          dsh_installed: computer.runtimes.some((rt) => rt.type === "dsh"),
          installed_extensions: [],
          managed_profile_ready: true,
          mcp_servers: [],
          online: computer.status === "online",
          package_manager_available: true,
          read_only_sweep_enforced: true,
          skills: [],
          updated_at: "2026-12-22T03:00:00.000Z",
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          approved: [],
          computer_id: computer.computer_id,
          fail_closed: false,
          online: computer.status === "online",
          pending: [],
          updated_at: "2026-12-28T03:00:00.000Z",
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/toggle",
      ({ body, params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        const req = (body ?? {}) as {
          enabled?: boolean;
          package_name?: string;
        };
        return {
          computer_id: computer.computer_id,
          enabled: Boolean(req.enabled),
          package_name: req.package_name ?? "",
          probe_status: req.enabled ? "passed" : "skipped",
          rolled_back: false,
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/install",
      ({ body, params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        const req = (body ?? {}) as { package_name?: string; spec?: string };
        return {
          computer_id: computer.computer_id,
          enabled: true,
          installed: true,
          package_name: req.package_name ?? req.spec ?? "",
          probe_status: "passed",
          rolled_back: false,
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/uninstall",
      ({ body, params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        const req = (body ?? {}) as { package_name?: string };
        return {
          computer_id: computer.computer_id,
          package_name: req.package_name ?? "",
          uninstalled: true,
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/probe",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          checked_at: "2026-12-22T03:00:00.000Z",
          computer_id: computer.computer_id,
          duration_ms: 210,
          passed: true,
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/market-refresh",
      ({ body, params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        const req = (body ?? {}) as { index_url?: string };
        return {
          computer_id: computer.computer_id,
          market_index: {
            index_url: req.index_url ?? "",
            plugin_count: 0,
            plugins: [],
            refreshed_at: "2026-12-22T03:00:00.000Z",
            title: "Catalog",
          },
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/hardware-accel",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          applies_to: ["voice_asr", "voice_tts", "onnx_extensions"],
          available_providers: ["metal", "coreml", "cpu"],
          computer_id: computer.computer_id,
          daemon_synced: computer.status === "online",
          detected_backend: "metal" as const,
          device_label: "Apple Silicon · Metal / CoreML",
          effective_backend: "metal" as const,
          enabled: true,
          excluded_engines: ["mflux", "mlx-video"],
          online: computer.status === "online",
          sync_state:
            computer.status === "online"
              ? ("synced" as const)
              : ("pending_reconnect" as const),
          voice_use_gpu_synced: true,
        };
      },
    )
    .on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/hardware-accel",
      ({ body, params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        const enabled =
          typeof body === "object" &&
          body !== null &&
          "enabled" in body &&
          Boolean(body.enabled);
        return {
          applies_to: ["voice_asr", "voice_tts", "onnx_extensions"],
          available_providers: ["metal", "coreml", "cpu"],
          computer_id: computer.computer_id,
          daemon_synced: computer.status === "online",
          detected_backend: "metal" as const,
          device_label: "Apple Silicon · Metal / CoreML",
          effective_backend: enabled ? "metal" : "cpu",
          enabled,
          excluded_engines: ["mflux", "mlx-video"],
          online: computer.status === "online",
          sync_state:
            computer.status === "online"
              ? ("synced" as const)
              : ("pending_reconnect" as const),
          voice_use_gpu_synced: true,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/static-metrics",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          available: false,
          captured_at: "2026-12-22T09:00:00Z",
          computer_id: computer.computer_id,
          models: [],
          online: computer.status === "online",
          viewer_is_owner: true,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/request-metrics",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          available: false,
          captured_at: "2026-12-22T09:00:00Z",
          computer_id: computer.computer_id,
          online: computer.status === "online",
          viewer_is_owner: true,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          available: false,
          computer: {
            computer_id: computer.computer_id,
            display_name: computer.display_name,
            status: computer.status,
          },
          models: [],
          reason: { code: "NOT_REPORTED" as const },
          viewer_is_owner: true,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          available: false,
          computer: {
            computer_id: computer.computer_id,
            display_name: computer.display_name,
            status: computer.status,
          },
          models: [],
          reason: { code: "NOT_REPORTED" as const },
          viewer_is_owner: true,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          computer_id: computer.computer_id,
          online: computer.status === "online",
          viewer_is_owner: true,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          computer_id: computer.computer_id,
          online: computer.status === "online",
          supported: false,
          viewer_is_owner: true,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway/models",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          computer_id: computer.computer_id,
          models: [],
          port: 3425,
          port_source: "default" as const,
          provider: "extgw-magpie" as const,
          total: 0,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) return notFound("LOCAL_COMPUTER_NOT_FOUND");
        return {
          accounts: [],
          computer_id: computer.computer_id,
          current_account: {
            present: false,
            storage_mode: "file_store" as const,
          },
          orca_installed: false,
          source: "native_single" as const,
          storage_mode: "file_store" as const,
          viewer_is_owner: true,
        };
      },
    )
    .on("GET", "/v0/tenants/{tenantId}/system-model-routes", () => {
      const agent = seed.tenantAgents.find(
        (candidate) => candidate.agent_type === "anotherme",
      );
      const placement = agent?.runtime?.placement;
      const anotherMe =
        agent && placement?.computer_id && placement?.runtime_type
          ? {
              agent_actor_id: agent.actor.id,
              computer_id: placement.computer_id,
              computer_name: "Test Mac",
              local_runtime_type: placement.runtime_type,
              ...(agent.runtime?.model
                ? { runtime_model: agent.runtime.model }
                : {}),
            }
          : undefined;
      const kinds = [
        "wiki",
        "wiki_lint",
        "memory",
        "agent_memory",
        "profile_insight",
        "voice",
        "approval",
        "look_around",
        "triage",
        "routine_default",
      ] as const;
      return {
        ...(anotherMe ? { another_me: anotherMe } : {}),
        items: kinds.map((workload_kind) => ({
          mode: "follow_another_me" as const,
          workload_kind,
          ...(anotherMe
            ? {
                effective: {
                  computer_id: anotherMe.computer_id,
                  computer_name: anotherMe.computer_name,
                  local_runtime_type: anotherMe.local_runtime_type,
                  ...(anotherMe.runtime_model
                    ? { runtime_model: anotherMe.runtime_model }
                    : {}),
                  source: "another_me" as const,
                },
              }
            : {}),
        })),
      };
    })
    .on(
      "PUT",
      "/v0/tenants/{tenantId}/system-model-routes/{workloadKind}",
      ({ body, params }) => {
        const input = body as {
          computer_id?: string;
          local_runtime_type?: string;
          mode: "follow_another_me" | "custom";
          runtime_model?: string;
          runtime_reasoning_effort?: "none" | "low" | "medium" | "high";
        };
        const workload_kind = params.workloadKind as
          | "wiki"
          | "wiki_lint"
          | "memory"
          | "agent_memory"
          | "profile_insight"
          | "voice"
          | "approval"
          | "look_around"
          | "triage"
          | "routine_default";
        if (
          input.mode === "custom" &&
          input.computer_id &&
          input.local_runtime_type
        ) {
          return {
            configured: {
              computer_id: input.computer_id,
              local_runtime_type: input.local_runtime_type,
              ...(input.runtime_model
                ? { runtime_model: input.runtime_model }
                : {}),
              ...(input.runtime_reasoning_effort
                ? { runtime_reasoning_effort: input.runtime_reasoning_effort }
                : {}),
            },
            effective: {
              computer_id: input.computer_id,
              computer_name: "Test Mac",
              local_runtime_type: input.local_runtime_type,
              ...(input.runtime_model
                ? { runtime_model: input.runtime_model }
                : {}),
              ...(input.runtime_reasoning_effort
                ? { runtime_reasoning_effort: input.runtime_reasoning_effort }
                : {}),
              source: "custom" as const,
            },
            mode: "custom" as const,
            updated_at: "2026-12-09T12:00:00Z",
            workload_kind,
          };
        }
        return {
          mode: "follow_another_me" as const,
          updated_at: "2026-12-09T12:00:00Z",
          workload_kind,
        };
      },
    )
    .on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
      failed_room_ids: [],
      running_room_ids: [],
    }))
    .on(
      "POST",
      "/v0/tenants/{tenantId}/room-activity/failed-runs/dismiss",
      ({ body }) => {
        const input = body as { run_ids?: string[] } | undefined;
        const unique = new Set(
          Array.isArray(input?.run_ids) ? input.run_ids : [],
        );
        return { dismissed_count: unique.size };
      },
    )
    .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      counts: {
        needs_you: 0,
        snoozed: 0,
        waiting: 0,
      },
      decisions: [],
      generated_at: "2026-11-26T10:00:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    }))
    .on("POST", "/v0/tenants/{tenantId}/inbox/needs-you/snooze", ({ body }) => {
      const input = body as {
        item_id: string;
        item_kind: "decision" | "herdr_terminal" | "work_item";
        snoozed_until: string;
      };
      return {
        item_id: input.item_id,
        item_kind: input.item_kind,
        snoozed_until: input.snoozed_until,
      };
    })
    .on(
      "POST",
      "/v0/tenants/{tenantId}/inbox/needs-you/unsnooze",
      ({ body }) => {
        const input = body as {
          item_id: string;
          item_kind: "decision" | "herdr_terminal" | "work_item";
        };
        return {
          item_id: input.item_id,
          item_kind: input.item_kind,
        };
      },
    )
    .on("GET", "/v0/tenants/{tenantId}/rooms", ({ params }) => {
      const actorId = seed.identity.actors.find(
        (actor) => actor.tenant_id === params.tenantId,
      )?.id;
      return page(
        seed.rooms
          .filter((room) => {
            if (room.tenant_id !== params.tenantId || !actorId) return false;
            if (room.kind === "thread")
              return actorCanListThread(seed, room, actorId);
            return (seed.membersByRoom.get(room.id) ?? []).some(
              (member) => member.actor.id === actorId,
            );
          })
          .map((room) => ({
            ...room,
            member_preview: (
              seed.membersByRoom.get(room.parent_room_id ?? room.id) ?? []
            )
              .slice(0, 9)
              .map((member) => member.actor),
          })),
      );
    })
    .on(
      "GET",
      "/v0/rooms/{roomId}",
      ({ params }) => findRoom(params.roomId!) ?? notFound("ROOM_NOT_FOUND"),
    )
    .on("GET", "/v0/rooms/{roomId}/members", ({ params }) => {
      const room = findRoom(params.roomId!);
      if (!room) return notFound("ROOM_NOT_FOUND");
      const source =
        room.kind === "thread" && room.parent_room_id
          ? room.parent_room_id
          : room.id;
      return page(
        (seed.membersByRoom.get(source) ?? []).map((member) => ({
          ...member,
          room_id: room.id,
        })),
      );
    })
    .on("GET", "/v0/rooms/{roomId}/messages", ({ params, query }) => {
      if (!findRoom(params.roomId!)) return notFound("ROOM_NOT_FOUND");
      const all = seed.messagesByRoom.get(params.roomId!) ?? [];
      const cursor = query.get("cursor");
      const cursorIndex = cursor
        ? all.findIndex((message) => message.id === cursor)
        : all.length;
      const eligible = all.slice(0, cursorIndex < 0 ? 0 : cursorIndex);
      const items = eligible.slice(-Number(query.get("limit") ?? 50));
      const hasMore = eligible.length > items.length;
      return {
        items,
        page: {
          has_more: hasMore,
          ...(hasMore && items[0] ? { next_cursor: items[0].id } : {}),
        },
        snapshot_room_seq: latestRoomSeq(seed, params.roomId!),
      };
    })
    .on("GET", "/v0/rooms/{roomId}/messages/{messageId}", ({ params }) => {
      const message = seed.messagesByRoom
        .get(params.roomId!)
        ?.find((item) => item.id === params.messageId);
      return message ?? notFound("MESSAGE_NOT_FOUND");
    })
    .on("GET", "/v0/rooms/{roomId}/events", ({ params, query }) => {
      if (!findRoom(params.roomId!)) return notFound("ROOM_NOT_FOUND");
      const all = seed.eventsByRoom.get(params.roomId!) ?? [];
      const after = Number(query.get("after") ?? 0);
      const items = all
        .filter((event) => event.room_seq > after)
        .slice(0, Number(query.get("limit") ?? 200));
      return {
        has_more: all.some(
          (event) => event.room_seq > (items.at(-1)?.room_seq ?? after),
        ),
        items,
        latest_room_seq: all.at(-1)?.room_seq ?? 0,
      };
    })
    .on("GET", "/v0/rooms/{roomId}/run-statuses", ({ params }) => ({
      items: (seed.runStatusesByRoom.get(params.roomId!) ?? []).map(
        wireRunStatus,
      ),
    }))
    .on("GET", "/v0/tenants/{tenantId}/agent-templates", () => ({
      items: [],
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      ({ params }) => ({
        agent_actor_id: params.agentId!,
        journal_months: [],
        memory: "",
        revision: 0,
        summary: "",
      }),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory/history",
      () => ({
        has_more: false,
        items: [],
      }),
    )
    .on("GET", "/v0/rooms/{roomId}/background-tasks", () => ({ items: [] }))
    .on("GET", "/v0/rooms/{roomId}/side-chats", () => ({ items: [] }))
    .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({ items: [] }))
    .on("GET", "/v0/rooms/{roomId}/queued-messages", () => ({ items: [] }))
    .on(
      "POST",
      "/v0/rooms/{roomId}/queued-messages/{messageId}/steer",
      ({ params }) => ({
        message_id: params.messageId,
        status: "steered" as const,
        steered_count: 1,
      }),
    )
    .on(
      "POST",
      "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
      ({ params }) => ({
        canceled_count: 1,
        message_id: params.messageId,
        status: "canceled" as const,
      }),
    )
    .on("GET", "/v0/rooms/{roomId}/work-items", () => page([]))
    .on("GET", "/v0/rooms/{roomId}/routines", () => page([]))
    .on("GET", "/v0/tenants/{tenantId}/routines", () => page([]))
    .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
      items: [],
      max_widgets: 20,
      max_desktop_pinned: 3,
      desktop_pinned_count: 0,
    }))
    .on("GET", "/v0/tenants/{tenantId}/voice-companion/briefing-context", () =>
      notImplemented("Briefing context endpoint is not implemented yet"),
    )
    .on("POST", "/v0/tenants/{tenantId}/voice-companion/barge-in", () =>
      notImplemented(
        "Voice companion barge-in endpoint is not implemented yet",
      ),
    )
    .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
      agents: seed.tenantAgents.map((agent) => ({
        actor_id: agent.actor.id,
        avatar_key: agent.avatar_key ?? "",
        compacting: false,
        display_name: agent.actor.display_name,
        error_streak: 0,
        role: agent.description || undefined,
        state: "idle" as const,
        updated_at: agent.updated_at,
      })),
      generated_at: new Date().toISOString(),
      handoff_edges: [],
      studio_lighting: "day" as const,
    }))
    .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", ({ query }) => {
      const now = new Date();
      const windowStart = new Date(now.getTime() - 8 * 60 * 60 * 1000);
      return {
        events: [],
        redacted: query.get("redact") !== "false",
        summary: {
          active_duration_sec: 0,
          completed_work_items: 0,
          look_around_sweeps: 0,
          merged_prs: 0,
          quota_waits: 0,
        },
        window_end: now.toISOString(),
        window_start: windowStart.toISOString(),
      };
    })
    .on("GET", "/v0/rooms/{roomId}/pins", () => ({ items: [] }))
    .on("GET", "/v0/rooms/{roomId}/messages/{messageId}/activities", () => ({
      has_native_turn: false,
      provider_kind: "codex",
      records: [],
      status: "unavailable",
      truncated: false,
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/browser-connection",
      () => ({ mode: "isolated", platform: "darwin", state: "isolated" }),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/app-grants",
      () => ({ items: [] }),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps",
      ({ params }) => ({
        computer_id: params.computerId!,
        online: true,
        fail_closed: false,
        system_entries: [],
        entries: [],
      }),
    )
    .on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps",
      ({ body, params }) => ({
        computer_id: params.computerId!,
        online: true,
        fail_closed: false,
        system_entries: [],
        entries: Array.isArray(
          (body as { entries?: unknown[] } | null)?.entries,
        )
          ? (body as { entries: unknown[] }).entries
          : [],
      }),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps/running",
      ({ params }) => ({
        computer_id: params.computerId!,
        platform: "darwin",
        apps: [],
      }),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/permissions",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        const platform = computer?.platform ?? "linux";
        return {
          host: "desktop",
          platform,
          subjects:
            platform === "darwin"
              ? [
                  {
                    permissions: [
                      {
                        id: "screen_recording",
                        prompt: "available",
                        relaunch_required: false,
                        state: "granted",
                      },
                      {
                        id: "accessibility",
                        prompt: "available",
                        relaunch_required: false,
                        state: "granted",
                      },
                    ],
                    subject: "linger",
                  },
                ]
              : [],
        };
      },
    )
    .on(
      "DELETE",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/app-grants/{grantId}",
      () => new Response(null, { status: 204 }),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/graph",
      () =>
        new Response("<!doctype html><title>Graph</title>", {
          headers: { "content-type": "text/html" },
        }),
    )
    .on("GET", "/v0/documents/{documentId}/comment-threads", () => page([]))
    .on("GET", "/v0/documents/{documentId}/agent-mention-candidates", () =>
      page([]),
    )
    .on(
      "GET",
      "/v0/rooms/{roomId}/runtime-presentation-runs",
      ({ params, query }) => {
        const runId = query.get("run_id");
        const messageIds = new Set(query.getAll("message_id"));
        return {
          items: (seed.runStatusesByRoom.get(params.roomId!) ?? [])
            .filter((status) =>
              runId
                ? status.run_id === runId
                : status.status === "active" ||
                  (
                    seed.runtimePresentationEventsByRunStatusId.get(
                      status.id,
                    ) ?? []
                  ).some(
                    (record) =>
                      record.message_id !== undefined &&
                      messageIds.has(record.message_id),
                  ),
            )
            .map(wireRunStatus),
        };
      },
    )
    .on(
      "GET",
      "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
      ({ params, query }) => {
        const status = (seed.runStatusesByRoom.get(params.roomId!) ?? []).find(
          (candidate) =>
            candidate.run_id === params.runId || candidate.id === params.runId,
        );
        if (!status) return notFound("RUN_NOT_FOUND");
        const records =
          seed.runtimePresentationEventsByRunStatusId.get(status.id) ?? [];
        const after = BigInt(query.get("after") ?? "0");
        const eligible = records.filter(
          (record) => BigInt(record.event_ordinal) > after,
        );
        const items = eligible.slice(0, Number(query.get("limit") ?? 200));
        return {
          has_more: eligible.length > items.length,
          items,
          published_through_ordinal: records.at(-1)?.event_ordinal ?? "0",
        };
      },
    )
    .on("GET", "/v0/rooms/{roomId}/documents", ({ params }) =>
      page(
        [...seed.documents.values()]
          .filter(
            (document) =>
              document.status === "active" &&
              document.from.some(
                (binding) =>
                  binding.binding_kind === "room" &&
                  binding.context_id === params.roomId,
              ),
          )
          .sort(
            (left, right) =>
              Date.parse(right.updated_at) - Date.parse(left.updated_at) ||
              left.id.localeCompare(right.id),
          ),
      ),
    )
    .on(
      "GET",
      "/v0/documents/{documentId}",
      ({ params }) =>
        seed.documents.get(params.documentId!) ?? notFound("NOT_FOUND"),
    )
    .on("POST", "/v0/documents/{documentId}/open", ({ params }) => {
      const document = seed.documents.get(params.documentId!);
      if (!document) return notFound("NOT_FOUND");
      const credential =
        document.format === "blocknote" &&
        document.representation_format !== "html" &&
        document.draft_capability !== "none"
          ? collaborationCredential(
              document,
              document.draft_capability === "read",
            )
          : undefined;
      return {
        document,
        ...(credential ? { collaboration_credential: credential } : {}),
      };
    })
    .on(
      "POST",
      "/v0/documents/{documentId}/collaboration-credentials",
      ({ params }) => {
        const document = seed.documents.get(params.documentId!);
        return (
          (document && collaborationCredential(document, false)) ??
          notFound("NOT_FOUND")
        );
      },
    )
    .on(
      "POST",
      "/v0/documents/{documentId}/read-session-credentials",
      ({ params }) => {
        const document = seed.documents.get(params.documentId!);
        return (
          (document && collaborationCredential(document, true)) ??
          notFound("NOT_FOUND")
        );
      },
    )
    .on("GET", "/v0/documents/{documentId}/versions", ({ params }) => {
      if (!seed.documents.has(params.documentId!)) return notFound("NOT_FOUND");
      return page(
        [...seed.documentVersions.values()]
          .filter((version) => version.document_id === params.documentId)
          .sort((left, right) => right.version_number - left.version_number),
      );
    })
    .on("GET", "/v0/documents/{documentId}/history", () => page([]))
    .on(
      "GET",
      "/v0/document-versions/{documentVersionId}",
      ({ params }) =>
        seed.documentVersions.get(params.documentVersionId!) ??
        notFound("NOT_FOUND"),
    )
    .on(
      "GET",
      "/v0/document-versions/{documentVersionId}/content",
      ({ params }) => versionContent(seed, params.documentVersionId!),
    )
    // An ordinary Document downloads as its current Version.
    .on("GET", "/v0/documents/{documentId}/downloads", ({ params }) => {
      const versionId = seed.documents.get(params.documentId!)?.current_version
        ?.id;
      return versionId
        ? versionContent(seed, versionId)
        : notFound("NOT_FOUND");
    })
    .on(
      "POST",
      "/v0/document-versions/{documentVersionId}/preview-sessions",
      ({ params, request }) => {
        const version = seed.documentVersions.get(params.documentVersionId!);
        if (!version) return notFound("NOT_FOUND");
        return {
          expires_at: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
          preview_url: new URL(
            `/v0/document-previews/preview-${++previewSessions}/${encodeURIComponent(version.filename)}`,
            request.url,
          ).toString(),
        };
      },
    )
    .on("GET", "/v0/tenants/{tenantId}/me/document-tree", () =>
      myDocumentTree(seed),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}/summary",
      ({ params }) => {
        const items = myDocumentTree(seed).items;
        const folderIds = new Set<string>([params.placementId!]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const item of items) {
            if (
              item.node_kind === "folder" &&
              item.parent_id &&
              folderIds.has(item.parent_id) &&
              !folderIds.has(item.id)
            ) {
              folderIds.add(item.id);
              changed = true;
            }
          }
        }
        const docs = items.filter(
          (item) =>
            item.node_kind === "document" &&
            item.parent_id &&
            folderIds.has(item.parent_id) &&
            item.document?.status === "active",
        );
        return {
          deletable_document_count: docs.filter(
            (item) =>
              item.node_kind === "document" &&
              item.document.capabilities.delete,
          ).length,
          document_count: docs.length,
          folder_count: Math.max(folderIds.size - 1, 0),
          total_size_bytes: docs.reduce(
            (sum, item) =>
              sum +
              (item.node_kind === "document"
                ? (item.document.size_bytes ?? 0)
                : 0),
            0,
          ),
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}/summary",
      () => ({
        deletable_document_count: 0,
        document_count: 0,
        folder_count: 0,
        total_size_bytes: 0,
      }),
    )
    .on("GET", "/v0/tenants/{tenantId}/library/trash", ({ params, query }) => {
      const trashed = [...seed.documents.values()]
        .filter(
          (document) =>
            document.tenant_id === params.tenantId &&
            document.status === "trashed",
        )
        .sort((a, b) => {
          const cmp = b.updated_at.localeCompare(a.updated_at);
          return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
        });
      const limit = Number(query.get("limit") ?? 50) || 50;
      const cursorParam = query.get("cursor");
      const offset = cursorParam ? Number(cursorParam) || 0 : 0;
      const slice = trashed.slice(offset, offset + limit);
      const hasMore = offset + slice.length < trashed.length;
      const totalSizeBytes = trashed.reduce(
        (sum, document) => sum + (document.size_bytes ?? 0),
        0,
      );
      const snapshotToken = `trash_test_${trashed.length}_${
        trashed
          .map((doc) => doc.id)
          .join("_")
          .slice(0, 64) || "empty"
      }`;
      return {
        items: slice.map((document) => ({
          format: document.format,
          id: document.id,
          owner: document.owner,
          representation_format: document.representation_format,
          size_bytes: document.size_bytes ?? 0,
          title: document.title,
          trashed_at: document.updated_at,
        })),
        logical_size_bytes: totalSizeBytes,
        page: hasMore
          ? { has_more: true, next_cursor: String(offset + slice.length) }
          : { has_more: false },
        snapshot_token: snapshotToken,
        total_count: trashed.length,
        total_size_bytes: totalSizeBytes,
      };
    })
    .on("GET", "/v0/tenants/{tenantId}/storage/summary", ({ params }) => {
      const actor = seed.identity.actors.find(
        (candidate) => candidate.tenant_id === params.tenantId,
      );
      const active = [...seed.documents.values()].filter(
        (document) =>
          document.tenant_id === params.tenantId &&
          document.status === "active" &&
          document.capabilities.read,
      );
      const trashed = [...seed.documents.values()].filter(
        (document) =>
          document.tenant_id === params.tenantId &&
          document.status === "trashed",
      );
      const owned = active.filter((doc) => doc.owner.id === actor?.id);
      const shared = active.filter((doc) => doc.owner.id !== actor?.id);
      const sumSize = (list: typeof active) =>
        list.reduce((sum, doc) => sum + (doc.size_bytes ?? 0), 0);
      const trashBytes = sumSize(trashed);
      const snapshotToken = `trash_test_${trashed.length}_${
        trashed
          .map((doc) => doc.id)
          .join("_")
          .slice(0, 64) || "empty"
      }`;
      const ownerMap = new Map<
        string,
        {
          owner: (typeof active)[number]["owner"];
          scope: "owned" | "shared";
          documents_count: number;
          logical_bytes: number;
          unique_bytes: number;
        }
      >();
      for (const doc of active) {
        const existing = ownerMap.get(doc.owner.id);
        const sz = doc.size_bytes ?? 0;
        if (existing) {
          existing.documents_count += 1;
          existing.logical_bytes += sz;
          existing.unique_bytes += sz;
        } else {
          ownerMap.set(doc.owner.id, {
            owner: doc.owner,
            scope: doc.owner.id === actor?.id ? "owned" : "shared",
            documents_count: 1,
            logical_bytes: sz,
            unique_bytes: sz,
          });
        }
      }
      return {
        active_documents_count: active.length,
        active_logical_bytes: sumSize(active),
        active_unique_bytes: sumSize(active),
        owned: {
          documents_count: owned.length,
          logical_bytes: sumSize(owned),
          unique_bytes: sumSize(owned),
        },
        shared: {
          documents_count: shared.length,
          logical_bytes: sumSize(shared),
          unique_bytes: sumSize(shared),
        },
        trash_documents_count: trashed.length,
        trash_reclaimable_bytes: trashBytes,
        trash_logical_bytes: trashBytes,
        trash_snapshot_token: snapshotToken,
        top_large_documents: [...active]
          .sort((a, b) => (b.size_bytes ?? 0) - (a.size_bytes ?? 0))
          .slice(0, 20)
          .map((doc) => ({
            id: doc.id,
            title: doc.title,
            format: doc.format,
            representation_format: doc.representation_format,
            size_bytes: doc.size_bytes ?? 0,
            updated_at: doc.updated_at,
            owner: doc.owner,
            scope: doc.owner.id === actor?.id ? "owned" : "shared",
            capabilities: {
              delete: doc.capabilities.delete,
              can_restore:
                doc.capabilities.can_restore ?? doc.owner.id === actor?.id,
            },
          })),
        by_owner: [...ownerMap.values()].sort(
          (a, b) => b.unique_bytes - a.unique_bytes,
        ),
        database_size_bytes: null,
      };
    })
    .on(
      "GET",
      "/v0/tenants/{tenantId}/me/shared-document-tree",
      ({ params }) => {
        const actor = seed.identity.actors.find(
          (candidate) => candidate.tenant_id === params.tenantId,
        );
        return {
          items: [...seed.documents.values()].flatMap(
            (document): TeamHubDocumentPlacementNode[] =>
              document.tenant_id !== params.tenantId ||
              document.status !== "active" ||
              document.owner.id === actor?.id ||
              !document.capabilities.read
                ? []
                : [
                    {
                      created_at: document.created_at,
                      document: {
                        ...documentTreeSummary(document),
                        access_sources: document.access_v2?.sources ?? [],
                      },
                      document_id: document.id,
                      id: `shared-document-${document.id}`,
                      node_kind: "document",
                      sort_key: document.id,
                      updated_at: document.updated_at,
                    },
                  ],
          ),
        };
      },
    )
    .on("GET", "/v0/library/documents", ({ query }) => {
      const actorId = currentActor().id;
      const view = query.get("view");
      const placed = new Set(
        myDocumentTree(seed).items.flatMap((item) =>
          item.node_kind === "document" ? [item.document_id] : [],
        ),
      );
      return documentPage(
        [...seed.documents.values()].filter((document) => {
          if (document.status !== "active") return false;
          const owned = document.owner.id === actorId;
          if (view === "owned") return owned;
          if (view === "shareable")
            return owned || document.capabilities.manage;
          if (view === "shared") return !owned;
          if (view === "unfiled") return owned && !placed.has(document.id);
          return true;
        }),
        query,
      );
    })
    .on("GET", "/v0/library/documents/search", ({ query }) => {
      const text = (query.get("q") ?? "").trim().toLocaleLowerCase();
      return documentPage(
        [...seed.documents.values()].filter(
          (document) =>
            document.status === "active" &&
            [
              document.title,
              document.owner.display_name,
              document.creator.display_name,
            ].some((value) => value.toLocaleLowerCase().includes(text)),
        ),
        query,
      );
    })
    .on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/documents",
      ({ params, query }) =>
        documentPage(
          [...seed.documents.values()].filter(
            (document) =>
              document.tenant_id === params.tenantId &&
              document.status === "active" &&
              document.from.some(
                (source) =>
                  source.binding_kind === "wiki_source" ||
                  source.binding_kind === "wiki_page",
              ),
          ),
          query,
        ),
    )
    .on("GET", "/v0/tenants/{tenantId}/personal-wiki", ({ params }) => ({
      created_at: "2026-08-23T00:00:00.000Z",
      id: `wiki-${params.tenantId}`,
      owner_actor_id: currentActor().id,
      published_generation: 1,
      state: "idle",
      tenant_id: params.tenantId,
      updated_at: "2026-08-23T00:00:00.000Z",
    }))
    .on("GET", "/v0/tenants/{tenantId}/personal-pulse/moments", () => ({
      clues_count: 0,
      dreaming_rules: [],
      edition_slot: "morning" as const,
      focus_priorities: [],
      generated_at: "2026-08-23T00:00:00.000Z",
      headline: "",
      metrics: {
        active_goals: 0,
        active_proactive_rules: 0,
        completed_work_items: 0,
        fresh_ideas: 0,
        locked_contracts: 0,
        verified_checkpoints: 0,
      },
      moments: [],
      reference_day: "2026-08-23",
      summary_narration: "",
    }))
    .on("GET", "/v0/tenants/{tenantId}/personal-pulse/curation", () => ({
      auto_nightly_enabled: true,
      focus_prompt: "",
      local_morning_hour: 7,
      muted_topics: [],
      timezone: "UTC",
      updated_at: "2026-08-23T00:00:00.000Z",
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      () => ({
        active_proactive_rules: 0,
        auto_nightly_enabled: true,
        clues_count: 0,
        dreaming_rules: [],
        generating: false,
        last_synthesized_at: "2026-08-23T00:00:00.000Z",
        local_morning_hour: 7,
        shadow_proactive_rules: 0,
        timezone: "UTC",
      }),
    )
    .on("GET", "/v0/tenants/{tenantId}/recovery/snapshots", () => ({
      has_more: false,
      items: [],
      total_bytes: 0,
      total_count: 0,
    }))
    .on("GET", "/v0/tenants/{tenantId}/personal-wiki/search", () => ({
      items: [],
      latency_ms: 0,
      mode: "lexical" as const,
      reranked: false,
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/related",
      () => ({
        items: [],
        mode: "unavailable" as const,
      }),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/display-states",
      ({ params }) => ({
        states: [...wikiDisplayStatesFor(params.tenantId!).values()].sort(
          (left, right) => left.page_key.localeCompare(right.page_key),
        ),
      }),
    )
    .on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-wiki/display-states",
      ({ body, params }) => {
        const tenantStates = wikiDisplayStatesFor(params.tenantId!);
        const input = body as {
          updates: Array<{
            page_key: string;
            state?: "keep" | "hidden" | "archived";
          }>;
        };
        const now = new Date().toISOString();
        for (const update of input.updates ?? []) {
          const pageKey = update.page_key
            .trim()
            .replace(/^\/+/, "")
            .replace(/\.md$/i, "")
            .replace(/\/index$/i, "");
          if (!update.state) {
            tenantStates.delete(pageKey);
          } else {
            tenantStates.set(pageKey, {
              page_key: pageKey,
              state: update.state,
              updated_at: now,
            });
          }
        }
        return {
          states: [...tenantStates.values()].sort((left, right) =>
            left.page_key.localeCompare(right.page_key),
          ),
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/annotations",
      ({ params, query }) => {
        const pageKey = query
          .get("page_key")
          ?.trim()
          .replace(/^\/+/, "")
          .replace(/\.md$/i, "")
          .replace(/\/index$/i, "");
        const tenantAnnotations = wikiAnnotationsFor(params.tenantId!);
        const items = [...tenantAnnotations.values()].filter(
          (item) => !pageKey || item.page_key === pageKey,
        );
        return { items };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/annotations",
      ({ body, params }) => {
        const tenantAnnotations = wikiAnnotationsFor(params.tenantId!);
        const input = body as {
          page_key: string;
          kind: "pinned_fact" | "correction" | "archive_exclude";
          target_section?: string;
          content: string;
        };
        const now = new Date().toISOString();
        const actor = currentActor();
        const id = `wanno_${++nextWikiAnnotationId}`;
        const created = {
          content: input.content.trim(),
          created_at: now,
          created_by_actor_id: actor.id,
          id,
          kind: input.kind,
          owner_actor_id: actor.id,
          page_key: input.page_key
            .trim()
            .replace(/^\/+/, "")
            .replace(/\.md$/i, "")
            .replace(/\/index$/i, ""),
          target_section: (input.target_section ?? "").trim(),
          tenant_id: params.tenantId!,
          updated_at: now,
        };
        tenantAnnotations.set(id, created);
        return { body: created, status: 201 };
      },
    )
    .on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-wiki/annotations/{annotationId}",
      ({ body, params }) => {
        const tenantAnnotations = wikiAnnotationsFor(params.tenantId!);
        const existing = tenantAnnotations.get(params.annotationId!);
        if (!existing) {
          return teamHubErrorResponse(404, "NOT_FOUND", "Annotation not found");
        }
        const input = body as {
          kind?: "pinned_fact" | "correction" | "archive_exclude";
          target_section?: string;
          content?: string;
        };
        const updated = {
          ...existing,
          content:
            input.content !== undefined
              ? input.content.trim()
              : existing.content,
          kind: input.kind ?? existing.kind,
          target_section:
            input.target_section !== undefined
              ? input.target_section.trim()
              : existing.target_section,
          updated_at: new Date().toISOString(),
        };
        tenantAnnotations.set(existing.id, updated);
        return updated;
      },
    )
    .on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-wiki/annotations/{annotationId}",
      ({ params }) => {
        const tenantAnnotations = wikiAnnotationsFor(params.tenantId!);
        if (!tenantAnnotations.delete(params.annotationId!)) {
          return teamHubErrorResponse(404, "NOT_FOUND", "Annotation not found");
        }
        return { status: 204 };
      },
    )
    .on("GET", "/v0/tenants/{tenantId}/memory", () => ({ items: [] }))
    .on("GET", "/v0/tenants/{tenantId}/me/proactive-rules", () => ({
      clues: [],
      divergences: [],
      mandates: [],
      rules: [],
      version: 1,
    }))
    .on("GET", "/v0/tenants/{tenantId}/style-profile", () => ({
      exists: false,
      markdown: "",
      mirror_path: "profile/style-profile.md",
    }))
    .on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: [],
      page: { has_more: false },
      today: new Date().toISOString().slice(0, 10),
    }))
    .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
      voice_media_supported: true,
    }))
    .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: "auto" as const,
      tts_auto_read_reply: false,
      tts_coexist_policy: "yield_to_llm" as const,
      tts_engine: "local" as const,
      tts_show_read_button: true,
      tts_speed: 1,
      tts_volume: 100,
      use_gpu: true,
    }))
    .on("GET", "/v0/tenants/{tenantId}/work-items", ({ query }) =>
      page(
        seed.workItems.filter((item) => {
          if (query.get("archived") !== "true" && item.archived_at)
            return false;
          const priority = query.get("priority");
          if (priority && item.priority !== priority) return false;
          const executionStatus = query.get("execution_status");
          if (
            executionStatus &&
            item.task_execution?.status !== executionStatus
          ) {
            return false;
          }
          const assigneeActorId = query.get("assignee_actor_id");
          if (
            assigneeActorId &&
            !item.assignees.some(
              (assignment) => assignment.actor.id === assigneeActorId,
            )
          ) {
            return false;
          }
          return true;
        }),
      ),
    )
    .on(
      "GET",
      "/v0/work-items/{workItemId}",
      ({ params }) =>
        seed.workItems.find((item) => item.id === params.workItemId) ??
        notFound("WORK_ITEM_NOT_FOUND"),
    )
    .on("GET", "/v0/work-items/{workItemId}/comments", ({ params }) =>
      seed.workItems.some((item) => item.id === params.workItemId)
        ? page([])
        : notFound("WORK_ITEM_NOT_FOUND"),
    )
    .on("GET", "/v0/tasks/{taskId}/budget", () =>
      notFound("TASK_EXECUTION_NOT_FOUND"),
    )
    .on("GET", "/v0/work-items/{workItemId}/subscriptions", ({ params }) =>
      seed.workItems.some((item) => item.id === params.workItemId)
        ? { items: [] }
        : notFound("WORK_ITEM_NOT_FOUND"),
    )
    .on("GET", "/v0/work-items/{workItemId}/timeline", () => page([]))
    .on("GET", "/v0/rooms/{roomId}/team-md", ({ params }) =>
      params.roomId === "room-all" ? seedTeamMd : notFound("NOT_FOUND"),
    )
    .on("GET", "/v0/tenants/{tenantId}/personal-profile", ({ params }) => {
      const revision = {
        created_at: "2026-08-11T08:00:00.000Z",
        id: "personal-profile-revision-seed",
        markdown: seedProfileMarkdown,
        profile: seedProfile,
        prompt_version: "user-profile-v1",
        tenant_id: params.tenantId,
      };
      return { current: revision, has_more: false, history: [revision] };
    })
    .on("GET", "/v0/tenants/{tenantId}/personal-profile-generations", () => ({
      items: [],
    }))
    .on("GET", "/v0/tenants/{tenantId}/personal-insights", () => ({
      items: [
        {
          created_at: "2026-08-11T08:00:00.000Z",
          dimension: "Communication style",
          id: "personal-insight-seed",
          statement:
            "You prefer direct evidence and clear ownership before a team commits to a plan.",
        },
      ],
    }))
    .on("GET", "/v0/external-apps", () => ({
      apps: seed.externalSources.apps,
      provider_configured: true,
      provider_key: { can_save: true, source: "stored" },
    }))
    .on("GET", "/v0/external-connections", () => ({
      connections: seed.externalSources.connections,
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/connectors/google-direct",
      ({ params }) => {
        const activeProviders = new Set(
          seed.externalSources.connections
            .filter((item) => item.status === "active")
            .map((item) => item.provider),
        );
        const services = (
          ["gmail", "google_calendar", "googledrive"] as const
        ).map((service) => {
          const composioConnected = activeProviders.has(service);
          return {
            composio_connected: composioConnected,
            direct_oauth_enabled: false,
            effective_auth_mode: composioConnected
              ? ("composio" as const)
              : ("none" as const),
            scopes: [],
            service,
          };
        });
        return {
          auth_mode: services.some((s) => s.composio_connected)
            ? ("composio" as const)
            : ("direct_oauth" as const),
          available_scopes: [
            {
              access: "read" as const,
              description: "Read Gmail messages, threads, and profile metadata",
              key: "gmail.readonly" as const,
              service: "gmail" as const,
              uri: "https://www.googleapis.com/auth/gmail.readonly",
            },
            {
              access: "write" as const,
              description:
                "Create and update Gmail drafts (sending requires strict Sponsor confirmation)",
              key: "gmail.compose" as const,
              service: "gmail" as const,
              uri: "https://www.googleapis.com/auth/gmail.compose",
            },
            {
              access: "read" as const,
              description: "Read Google Calendar calendars and events",
              key: "calendar.readonly" as const,
              service: "google_calendar" as const,
              uri: "https://www.googleapis.com/auth/calendar.readonly",
            },
            {
              access: "write" as const,
              description:
                "Create or modify Google Calendar events (mutations require strict Sponsor confirmation)",
              key: "calendar.events" as const,
              service: "google_calendar" as const,
              uri: "https://www.googleapis.com/auth/calendar.events",
            },
            {
              access: "read" as const,
              description:
                "Search, inspect, download, and export Google Drive files",
              key: "drive.readonly" as const,
              service: "googledrive" as const,
              uri: "https://www.googleapis.com/auth/drive.readonly",
            },
            {
              access: "write" as const,
              description:
                "Create and access app-scoped Drive files (sharing requires strict Sponsor confirmation)",
              key: "drive.file" as const,
              service: "googledrive" as const,
              uri: "https://www.googleapis.com/auth/drive.file",
            },
          ],
          client_secret_configured: false,
          configured: false,
          connected: false,
          guardrails: {
            always_allow_permitted: false,
            calendar_mutation_tier: "confirm_strict" as const,
            draft_sha256_lock_required: true,
            drive_share_tier: "confirm_strict" as const,
            send_email_tier: "confirm_strict" as const,
          },
          loopback_redirect_pattern: "http://127.0.0.1:<port>/oauth2/callback",
          scopes: [],
          services,
          status: "not_configured" as const,
          storage_available: true,
          tenant_id: params.tenantId ?? seed.tenant.id,
          token_healthy: false,
        };
      },
    )
    .on("GET", "/v0/web-search/backends", ({ query }) =>
      query.get("include_quota") === "false"
        ? {
            ...seed.webSearch,
            backends: seed.webSearch.backends.map(
              ({ quota: _quota, ...backend }) => backend,
            ),
          }
        : seed.webSearch,
    )
    .on("PUT", "/v0/web-search/settings", ({ body }) => {
      const next = Boolean(
        (body as { allow_provider_open?: boolean })?.allow_provider_open,
      );
      seed.webSearch = { ...seed.webSearch, allow_provider_open: next };
      return { allow_provider_open: next };
    })
    .on(
      "GET",
      "/v0/external-connections/{externalConnectionId}",
      ({ params }) =>
        externalConnection(seed, params.externalConnectionId!) ??
        notFound("EXTERNAL_CONNECTION_NOT_FOUND"),
    )
    .on(
      "GET",
      "/v0/external-connections/{externalConnectionId}/agent-grants",
      ({ params }) =>
        externalConnection(seed, params.externalConnectionId!)
          ? {
              agents:
                seed.externalSources.agentAccess.get(
                  params.externalConnectionId!,
                ) ?? [],
            }
          : notFound("EXTERNAL_CONNECTION_NOT_FOUND"),
    )
    .on(
      "PUT",
      "/v0/external-connections/{externalConnectionId}/default-write-policy",
      ({ body, params }) => {
        const connection = externalConnection(
          seed,
          params.externalConnectionId!,
        );
        if (!connection) return notFound("EXTERNAL_CONNECTION_NOT_FOUND");
        const payload = body as {
          apply_to_existing?: boolean;
          default_write_policy: "auto" | "always_allow" | "always_ask";
        };
        const nextPolicy = payload.default_write_policy;
        connection.default_write_policy = nextPolicy;
        if (payload.apply_to_existing) {
          const agents =
            seed.externalSources.agentAccess.get(
              params.externalConnectionId!,
            ) ?? [];
          for (const agent of agents) {
            if (agent.granted) {
              agent.write_policy = nextPolicy;
            }
          }
        }
        return connection;
      },
    )
    .on(
      "GET",
      "/v0/external-connections/{externalConnectionId}/slack/conversations",
      ({ params, query }) =>
        providerPage(
          seed,
          params,
          query,
          "slack",
          seed.externalSources.conversations,
          (conversations, next_cursor) => ({ conversations, next_cursor }),
        ),
    )
    .on(
      "GET",
      "/v0/external-connections/{externalConnectionId}/discord/channels",
      ({ params, query }) =>
        providerPage(
          seed,
          params,
          query,
          "discord",
          seed.externalSources.discordChannels,
          (channels) => ({ channels }),
        ),
    )
    .on(
      "GET",
      "/v0/external-connections/{externalConnectionId}/github/repositories",
      ({ params, query }) =>
        providerPage(
          seed,
          params,
          query,
          "github",
          seed.externalSources.githubRepositories,
          (repositories, next_cursor) => ({ next_cursor, repositories }),
        ),
    )
    .on(
      "GET",
      "/v0/external-connections/{externalConnectionId}/notion/resources",
      ({ params, query }) =>
        providerPage(
          seed,
          params,
          query,
          "notion",
          seed.externalSources.notionResources,
          (resources, next_cursor) => ({ next_cursor, resources }),
        ),
    )
    .on(
      "GET",
      "/v0/external-connections/{externalConnectionId}/google-calendar/calendars",
      ({ params, query }) =>
        providerPage(
          seed,
          params,
          query,
          "google_calendar",
          seed.externalSources.googleCalendars,
          (calendars, next_page_token) => ({ calendars, next_page_token }),
        ),
    )
    // Ambient writes every mounted Room sends; tests assert them through
    // `server.requests` when they matter.
    .on("POST", "/v0/rooms/{roomId}/presence", () => undefined)
    .on("PUT", "/v0/rooms/{roomId}/read-state", ({ body, params }) => ({
      read_through_room_seq: (body as { through_room_seq: number })
        .through_room_seq,
      room_id: params.roomId,
      updated_at: new Date().toISOString(),
    }));
  installLocalVaultSeedRoutes(server, seed);
}

function externalConnection(seed: TeamHubTestSeed, connectionId: string) {
  return seed.externalSources.connections.find(
    (connection) => connection.id === connectionId,
  );
}

/** One offset page of a provider's listing, as TeamHub pages them. */
function providerPage<Item>(
  seed: TeamHubTestSeed,
  params: Record<string, string>,
  query: URLSearchParams,
  provider: string,
  all: Item[],
  render: (items: Item[], next: string | undefined) => unknown,
) {
  const connection = externalConnection(seed, params.externalConnectionId!);
  if (connection?.provider !== provider)
    return notFound(`${provider.toUpperCase()}_CONNECTION_NOT_FOUND`);
  const offset = Number(query.get("cursor") ?? query.get("page_token") ?? 0);
  const limit = Number(query.get("limit") ?? 50);
  return render(
    all.slice(offset, offset + limit),
    offset + limit < all.length ? String(offset + limit) : undefined,
  );
}

function wireRunStatus(status: TeamHubRunStatus): TeamHubRoomRunStatus {
  return {
    agent: status.agent,
    created_at: status.created_at,
    event_ordinal: status.revision,
    replied: status.replied,
    room_id: status.room_id,
    run_id: status.run_id,
    status: status.status,
    ...(status.stop_reason === undefined
      ? {}
      : { stop_reason: status.stop_reason }),
    updated_at: status.updated_at,
  };
}

async function versionContent(seed: TeamHubTestSeed, versionId: string) {
  const version = seed.documentVersions.get(versionId);
  const content = seed.documentVersionContents.get(versionId);
  if (!version || !content) return notFound("NOT_FOUND");
  // jsdom Blobs are not Fetch body sources, so send their bytes.
  return new Response(await content.arrayBuffer(), {
    headers: {
      "content-type": version.media_type,
      "x-content-sha256": version.sha256,
    },
  });
}

/** A Document Runtime credential, issued when the Document allows the access. */
function collaborationCredential(document: TeamHubDocument, readOnly: boolean) {
  const allowed =
    document.status === "active" &&
    document.format === "blocknote" &&
    (readOnly
      ? document.capabilities.read && document.draft_capability !== "none"
      : document.capabilities.write && document.draft_capability === "write");
  if (!allowed) return undefined;
  return {
    collaboration_credential: `test-${readOnly ? "read" : "write"}-credential:${document.id}`,
    document_id: document.id,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
}

function myDocumentTree(seed: TeamHubTestSeed): TeamHubMyDocumentTree {
  if (seed.documentTree)
    return {
      // Like TeamHub, the tree lists only active Documents.
      items: seed.documentTree.items.flatMap<TeamHubDocumentPlacementNode>(
        (item) => {
          if (item.node_kind === "folder") return [item];
          const document = seed.documents.get(item.document_id);
          if (!document) return [item];
          return document.status === "active"
            ? [{ ...item, document: documentTreeSummary(document) }]
            : [];
        },
      ),
    };
  return {
    items: [...seed.documents.values()]
      .filter(
        (document) =>
          document.status === "active" &&
          seed.identity.actors.some((actor) => actor.id === document.owner.id),
      )
      .map((document) => ({
        created_at: document.created_at,
        document: documentTreeSummary(document),
        document_id: document.id,
        id: `placement-${document.id}`,
        node_kind: "document" as const,
        sort_key: document.id,
        updated_at: document.updated_at,
      })),
  };
}

function documentTreeSummary(document: TeamHubDocument) {
  return {
    can_edit_native_content:
      document.format === "blocknote" && document.draft_capability !== "none",
    capabilities: document.capabilities,
    format: document.format,
    id: document.id,
    owner: document.owner,
    representation_format: document.representation_format,
    ...(document.size_bytes !== undefined
      ? { size_bytes: document.size_bytes }
      : {}),
    status: document.status,
    title: document.title,
    updated_at: document.updated_at,
  };
}

function documentPage(
  values: TeamHubDocument[],
  query: URLSearchParams,
): TeamHubDocumentPage {
  const sorted = [...values].sort(
    (left, right) =>
      right.updated_at.localeCompare(left.updated_at) ||
      right.id.localeCompare(left.id),
  );
  const cursor = query.get("cursor");
  const cursorIndex = cursor
    ? sorted.findIndex((item) => item.id === cursor)
    : -1;
  const remaining = sorted.slice(cursorIndex + 1);
  const items = remaining.slice(0, Number(query.get("limit") ?? 50));
  const hasMore = remaining.length > items.length;
  return {
    items,
    page: {
      has_more: hasMore,
      ...(hasMore ? { next_cursor: items.at(-1)!.id } : {}),
    },
  };
}

function actorCanListThread(
  seed: TeamHubTestSeed,
  room: TeamHubRoomListItem,
  actorId: string,
) {
  if (
    !room.parent_room_id ||
    !(seed.membersByRoom.get(room.parent_room_id) ?? []).some(
      (member) => member.actor.id === actorId,
    )
  )
    return false;
  return (seed.messagesByRoom.get(room.id) ?? []).some(
    (message) =>
      message.author.id === actorId ||
      message.segments.some(
        (segment) =>
          segment.type === "reference" &&
          "target" in segment &&
          segment.target === actorId,
      ),
  );
}

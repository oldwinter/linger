// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  localSkillsScanQueryOptions,
  skillManifestsQueryOptions,
  useRoomLocalSkillOptions,
} from "@/features/skills/skills-queries";
import { createLocalModelMetricsResolver } from "./local-model-message-metrics";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubRoom,
  TeamHubRoomMember,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import {
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "../bootstrap-queries";
import * as roomDrafts from "../room-drafts";
import {
  clearRoomDrafts,
  roomComposerDraftKey,
  writeRoomComposerDraft,
  type RoomComposerDraft,
  type RoomDraftScope,
} from "../room-drafts";
import {
  createTestTeamHubRuntime,
  testQueryClient,
  withoutRealtime,
} from "./room-chat.fixtures";
import { roomMessageSender } from "./room-message-sender";
import type { RoomChatData } from "./use-room-chat-data";
import {
  useRoomChatConversationState,
  useRoomComposerOptions,
} from "./use-room-chat-conversation-state";

describe("useRoomComposerOptions", () => {
  it("ignores agents whose skill_bindings is null or omitted (#631)", () => {
    const owner = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-1",
    };
    const members: TeamHubRoomMember[] = [
      {
        actor: {
          display_name: "Nil Skills Agent",
          id: "agent-nil",
          kind: "agent",
          tenant_id: "tenant-1",
        },
        added_by: owner,
        joined_at: "2026-12-08T00:00:00Z",
        role: "member",
        room_id: "room-1",
        updated_at: "2026-12-08T00:00:00Z",
      },
      {
        actor: {
          display_name: "Valid Skills Agent",
          id: "agent-valid",
          kind: "agent",
          tenant_id: "tenant-1",
        },
        added_by: owner,
        joined_at: "2026-12-08T00:00:00Z",
        role: "member",
        room_id: "room-1",
        updated_at: "2026-12-08T00:00:00Z",
      },
    ];
    const agents = [
      {
        actor: members[0]!.actor,
        skill_bindings: null,
      },
      {
        actor: members[1]!.actor,
        skill_bindings: [
          null,
          {
            description: "Run checks",
            manifest_version: "1.0.0",
            name: "verify",
            skill_id: "skill-verify",
          },
          {
            description: "Platform default",
            is_default: true,
            manifest_version: "2.0.0",
            name: "digest",
            skill_id: "skill-digest",
          },
        ],
      },
    ] as unknown as TeamHubTenantAgent[];

    const { result } = renderHook(() =>
      useRoomComposerOptions([], agents, members, [], [], "tenant-1"),
    );

    expect(result.current.skillOptions).toEqual([
      {
        agent: members[1]!.actor,
        description: "Platform default",
        manifestVersion: "2.0.0",
        name: "digest",
        skillId: "skill-digest",
        source: "builtin",
        structured: true,
      },
      {
        agent: members[1]!.actor,
        description: "Run checks",
        manifestVersion: "1.0.0",
        name: "verify",
        skillId: "skill-verify",
        source: "custom",
        structured: true,
      },
    ]);
  });

  it("normalizes [null, { bad: 1 }, []] skill-manifests at skillManifestsQueryOptions and guards useRoomComposerOptions (#3688 P1-7)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/skill-manifests", () => ({
      items: [
        null,
        { bad: 1 },
        [],
        {
          description: "Healthy skill",
          manifest_version: "1.0.0",
          name: "healthy",
          skill_id: "skill-healthy",
        },
      ],
      page: { has_more: false },
    }));

    const queryClient = testQueryClient();
    const fetched = await queryClient.fetchQuery(
      skillManifestsQueryOptions(runtime.client, runtime.seed.tenant.id),
    );
    expect(fetched).toHaveLength(1);
    expect(fetched[0]?.skill_id).toBe("skill-healthy");

    const { result } = renderHook(() =>
      useRoomComposerOptions(
        [],
        [],
        [],
        [null, { bad: 1 }, []] as never,
        [],
        "tenant-1",
      ),
    );
    expect(result.current.skillOptions).toEqual([]);
  });

  it("guards malformed skill_bindings, skill-scans candidate.name, and agent.runtime:null without crashing Room Chat (#3760 P1-1)", async () => {
    const owner = {
      display_name: "Owner",
      id: "actor-owner",
      kind: "human" as const,
      tenant_id: "tenant-1",
    };
    const agentActor = {
      display_name: "Pi Agent",
      id: "agent-pi",
      kind: "agent" as const,
      tenant_id: "tenant-1",
    };
    const members: TeamHubRoomMember[] = [
      {
        actor: agentActor,
        added_by: owner,
        joined_at: "2026-12-08T00:00:00Z",
        role: "member",
        room_id: "room-1",
        updated_at: "2026-12-08T00:00:00Z",
      },
    ];
    const malformedAgents = [
      {
        actor: agentActor,
        agent_management_id: "am-1",
        created_by: owner,
        runtime: null,
        skill_bindings: [
          {
            manifest_version: "1.0.0",
            name: { toString: null },
            skill_id: "skill_bad",
          },
          {
            description: { bad: 1 },
            manifest_version: "1.0.0",
            name: "safe-skill",
            skill_id: "skill_safe",
          },
        ],
      },
    ] as unknown as TeamHubTenantAgent[];

    const { result: composerResult } = renderHook(() =>
      useRoomComposerOptions([], malformedAgents, members, [], [], "tenant-1"),
    );
    expect(composerResult.current.skillOptions).toHaveLength(1);
    expect(composerResult.current.skillOptions[0]?.name).toBe("safe-skill");
    expect(composerResult.current.skillOptions[0]?.description).toBeUndefined();

    // agent.runtime: null owned by currentActorId must not throw in local-model-message-metrics
    const resolver = createLocalModelMetricsResolver({
      agents: malformedAgents,
      computers: [],
      currentActorId: owner.id,
    });
    expect(
      resolver({
        attachments: [],
        author: agentActor,
        created_at: "2026-12-08T00:00:00Z",
        id: "msg-1",
        message_kind: "conversation",
        raw_message: "hi",
        room_id: "room-1",
        segments: [{ content: "hi", type: "text" }],
        tenant_id: "tenant-1",
      }),
    ).toBeUndefined();

    // POST .../skill-scans returning non-string candidate.name must not crash query or hook
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
      () => ({
        items: [
          null,
          { name: { bad: 1 }, native_enabled: true },
          {
            candidate_ref: "ref-good",
            description: "Healthy local skill",
            name: "good-local",
            native_enabled: true,
          },
        ],
      }),
    );

    const queryClient = testQueryClient();
    const scanData = await queryClient.fetchQuery(
      localSkillsScanQueryOptions(
        runtime.client,
        "tenant-1",
        "comp-1",
        "codex",
      ),
    );
    expect(scanData.items.map((item) => item.name)).toEqual(["good-local"]);

    const localAgent = {
      actor: agentActor,
      runtime: {
        placement: {
          computer_id: "comp-1",
          runtime_type: "codex",
          type: "local",
        },
      },
      skill_bindings: [
        { manifest_version: "1.0.0", name: { toString: null }, skill_id: "s1" },
      ],
    } as unknown as TeamHubTenantAgent;
    const computers = [
      { computer_id: "comp-1", status: "online" },
    ] as unknown as Parameters<typeof useRoomLocalSkillOptions>[0]["computers"];

    const { result: localSkillsResult } = renderHook(
      () =>
        useRoomLocalSkillOptions({
          agents: [localAgent],
          client: runtime.client,
          computers,
          members,
          tenantId: "tenant-1",
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>
            {children}
          </QueryClientProvider>
        ),
      },
    );
    expect(localSkillsResult.current.map((opt) => opt.name)).toEqual([
      "good-local",
    ]);

    // tenantAgentsQueryOptions normalizes runtime:null and tenantRoomsQueryOptions normalizes object room.name (#3760 P1-1 & P1-3)
    const tenantId = runtime.seed.tenant.id;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          ...runtime.seed.tenantAgents[0]!,
          runtime: null,
        },
      ],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        {
          ...runtime.seed.rooms[0]!,
          direct_peer: {
            display_name: { bad: 2 },
            id: "peer-1",
            kind: "agent",
            tenant_id: tenantId,
          },
          name: { bad: 1 },
        },
      ],
      page: { has_more: false },
    }));
    const agentsPage = await queryClient.fetchQuery(
      tenantAgentsQueryOptions(runtime.client, tenantId),
    );
    expect(agentsPage.items[0]?.runtime).toEqual({ model: "" });
    const roomsPage = await queryClient.fetchQuery(
      tenantRoomsQueryOptions(runtime.client, tenantId),
    );
    expect(roomsPage.items[0]?.name).toBe(runtime.seed.rooms[0]!.id);
    expect(roomsPage.items[0]?.direct_peer?.display_name).toBe("peer-1");
  });
});

interface ConversationStateHarnessProps {
  accountId: string;
  messages: TeamHubMessage[];
  room: TeamHubRoom;
  roomId: string;
  tenantId: string;
}

function createDraftFixture(
  body: string,
  roomId: string,
  tenantId: string,
): RoomComposerDraft {
  return {
    blockQuote: {
      kind: "code",
      markdown: "```ts\nconst ok = true;\n```",
      messageId: `msg-quote-${roomId}`,
      start: 0,
    },
    body,
    documentContexts: [
      {
        documentId: `doc-ctx-${roomId}`,
        documentVersionId: `ver-${roomId}`,
        filename: `${roomId}.md`,
        sourceRoomId: roomId,
        sourceRoomName: `Room ${roomId}`,
        versionNumber: 1,
      },
    ],
    documentReferences: [
      {
        documentId: `doc-ref-${roomId}`,
        token: `#doc-${roomId}`,
      },
    ],
    mentions: [
      {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent",
        tenant_id: tenantId,
      },
    ],
    mentionTokens: {
      "actor-codex": "@Codex",
    },
    skillReferences: [
      {
        manifestVersion: "1.0.0",
        skillId: "skill-verify",
        target: "actor-codex",
        token: "/verify",
      },
    ],
    targetComputerId: `computer-${roomId}`,
  };
}

function createMessage(
  id: string,
  roomId: string,
  tenantId: string,
  body: string,
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent",
      tenant_id: tenantId,
    },
    created_at: "2026-12-30T10:00:00Z",
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: roomId,
    segments: [{ content: body, type: "text" }],
    tenant_id: tenantId,
  };
}

describe("useRoomChatConversationState initialDraft memoization", () => {
  afterEach(() => {
    clearRoomDrafts();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  function setupHarness() {
    const testRuntime = createTestTeamHubRuntime();
    const runtime = withoutRealtime(testRuntime);
    const queryClient = testQueryClient();
    const composition = roomMessageSender(runtime.client);
    const baseRoom = testRuntime.seed.rooms[0]!;
    const baseIdentity = testRuntime.seed.identity;
    const baseMembers = testRuntime.seed.membersByRoom.get(baseRoom.id) ?? [];

    function wrapper({ children }: { children: ReactNode }) {
      return (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {children}
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
    }

    function buildData(props: ConversationStateHarnessProps): RoomChatData {
      const identity = {
        ...baseIdentity,
        account: {
          ...baseIdentity.account,
          id: props.accountId,
        },
        actors: baseIdentity.actors.map((actor) => ({
          ...actor,
          tenant_id: props.tenantId,
        })),
      };
      return {
        actorItems: [],
        client: runtime.client,
        composerDocuments: [],
        composition,
        createIssueMessage: null,
        draftDocumentIssues: new Map(),
        forwardMessage: null,
        identity,
        lastAppliedRoomSeq: 0,
        linkedInTimeline: false,
        linkedMessage: { data: undefined } as RoomChatData["linkedMessage"],
        linkedMessageId: null,
        members: {
          items: baseMembers,
          page: { has_more: false },
          snapshot_room_seq: undefined,
        },
        messages: {
          data: {
            pageParams: [undefined],
            pages: [{ items: props.messages }],
          },
        } as unknown as RoomChatData["messages"],
        messagesQuery: {
          queryKey: ["teamhub", props.tenantId, "room-messages", props.roomId],
        } as unknown as RoomChatData["messagesQuery"],
        navigate: vi.fn(),
        navigation: {
          clearLinkedMessage: vi.fn(),
          focusMessage: vi.fn(),
          linkedJumpNonce: 0,
          linkedMessageId: undefined,
          openAgentActivity: vi.fn(),
          openDocument: vi.fn(),
          openLiveActivity: vi.fn(),
          openMessageFile: vi.fn(),
          openThread: vi.fn(),
          previewArtifact: vi.fn(),
        } as unknown as RoomChatData["navigation"],
        onDocumentQueryChange: vi.fn(),
        onLoadMoreDocuments: vi.fn(),
        openPanelTab: vi.fn(),
        prefetchPanel: vi.fn(),
        queryClient,
        recordMessagePresentation: vi.fn(),
        room: props.room,
        roomDocuments: {
          data: { items: [] },
          isPending: false,
          isSuccess: true,
        } as unknown as RoomChatData["roomDocuments"],
        roomId: props.roomId,
        roomMessagePresentations: {},
        setCreateIssueMessage: vi.fn(),
        setForwardMessage: vi.fn(),
        shareableDocuments: {} as RoomChatData["shareableDocuments"],
        skillManifests: {
          data: [],
        } as unknown as RoomChatData["skillManifests"],
        tenantId: props.tenantId,
      };
    }

    return { baseIdentity, baseRoom, buildData, wrapper };
  }

  it("hydrates initialDraft once on mount and performs zero additional localStorage reads across 25 re-renders", () => {
    const { baseIdentity, baseRoom, buildData, wrapper } = setupHarness();
    const accountId = baseIdentity.account.id;
    const tenantId = "tenant-northstar";
    const roomId = baseRoom.id;
    const scope: RoomDraftScope = {
      accountId,
      memoryOnly: false,
      roomId,
      tenantId,
    };
    const draftKey = roomComposerDraftKey(scope);
    const savedDraft = createDraftFixture(
      "@Codex check #doc-room /verify",
      roomId,
      tenantId,
    );
    writeRoomComposerDraft(scope, savedDraft);

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const readDraftSpy = vi.spyOn(roomDrafts, "readRoomComposerDraft");
    const countDraftStorageReads = () =>
      getItemSpy.mock.calls.filter(([key]) => key === draftKey).length;

    const initialProps: ConversationStateHarnessProps = {
      accountId,
      messages: [createMessage("msg-1", roomId, tenantId, "Hello")],
      room: { ...baseRoom, id: roomId, memory_excluded: false },
      roomId,
      tenantId,
    };

    const { rerender, result } = renderHook(
      (props: ConversationStateHarnessProps) =>
        useRoomChatConversationState(buildData(props)),
      { initialProps, wrapper },
    );

    const mountedDraft = result.current.initialDraft;
    expect(mountedDraft.body).toBe(savedDraft.body);
    expect(mountedDraft.blockQuote).toEqual(savedDraft.blockQuote);
    expect(mountedDraft.documentContexts).toEqual(savedDraft.documentContexts);
    expect(mountedDraft.documentReferences).toEqual(
      savedDraft.documentReferences,
    );
    expect(mountedDraft.mentions).toEqual(savedDraft.mentions);
    expect(mountedDraft.skillReferences).toEqual(savedDraft.skillReferences);
    expect(mountedDraft.targetComputerId).toBe(savedDraft.targetComputerId);

    // Initial mount reads the draft key once each for initialDraft,
    // useRoomMessageInteractions, and useQuoteGuard (not once per render or field).
    const mountDraftReads = countDraftStorageReads();
    expect(mountDraftReads).toBe(3);
    expect(readDraftSpy).toHaveBeenCalledTimes(3);

    getItemSpy.mockClear();
    readDraftSpy.mockClear();

    for (let renderIndex = 1; renderIndex <= 25; renderIndex += 1) {
      rerender({
        accountId,
        messages: [
          createMessage(
            "msg-1",
            roomId,
            tenantId,
            `Streaming token chunk ${renderIndex}`,
          ),
        ],
        // Flip memory_excluded between undefined and false to verify memoryOnly
        // normalization does not invalidate draftScope or re-read storage.
        room: {
          ...baseRoom,
          id: roomId,
          memory_excluded: renderIndex % 2 === 0 ? false : undefined,
        },
        roomId,
        tenantId,
      });
    }

    expect(countDraftStorageReads()).toBe(0);
    expect(readDraftSpy).not.toHaveBeenCalled();
    expect(result.current.initialDraft).toBe(mountedDraft);
  });

  it("reloads initialDraft on draftScope switches and does zero reads on subsequent re-renders", () => {
    const { baseIdentity, baseRoom, buildData, wrapper } = setupHarness();
    const accountId = baseIdentity.account.id;
    const tenantId = "tenant-northstar";
    const roomAId = "room-alpha";
    const roomBId = "room-beta";
    const roomEmptyId = "room-empty";
    const scopeA: RoomDraftScope = {
      accountId,
      memoryOnly: false,
      roomId: roomAId,
      tenantId,
    };
    const scopeB: RoomDraftScope = {
      accountId,
      memoryOnly: false,
      roomId: roomBId,
      tenantId,
    };
    const scopePrivateA: RoomDraftScope = {
      accountId,
      memoryOnly: true,
      roomId: roomAId,
      tenantId,
    };
    const scopeOtherTenant: RoomDraftScope = {
      accountId,
      memoryOnly: false,
      roomId: roomAId,
      tenantId: "tenant-other",
    };
    const scopeOtherAccount: RoomDraftScope = {
      accountId: "account-other",
      memoryOnly: false,
      roomId: roomAId,
      tenantId,
    };

    writeRoomComposerDraft(
      scopeA,
      createDraftFixture("Draft for room A", roomAId, tenantId),
    );
    writeRoomComposerDraft(
      scopeB,
      createDraftFixture("Draft for room B", roomBId, tenantId),
    );
    writeRoomComposerDraft(
      scopePrivateA,
      createDraftFixture("Private btw draft A", roomAId, tenantId),
    );
    writeRoomComposerDraft(
      scopeOtherTenant,
      createDraftFixture("Other tenant draft", roomAId, "tenant-other"),
    );
    writeRoomComposerDraft(
      scopeOtherAccount,
      createDraftFixture("Other account draft", roomAId, tenantId),
    );

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const readDraftSpy = vi.spyOn(roomDrafts, "readRoomComposerDraft");
    const draftKeyPrefix = "linger.room-composer-draft:";
    const countAllDraftStorageReads = () =>
      getItemSpy.mock.calls.filter(
        ([key]) => typeof key === "string" && key.startsWith(draftKeyPrefix),
      ).length;

    const initialProps: ConversationStateHarnessProps = {
      accountId,
      messages: [],
      room: { ...baseRoom, id: roomAId, memory_excluded: false },
      roomId: roomAId,
      tenantId,
    };

    const { rerender, result } = renderHook(
      (props: ConversationStateHarnessProps) =>
        useRoomChatConversationState(buildData(props)),
      { initialProps, wrapper },
    );

    expect(result.current.initialDraft.body).toBe("Draft for room A");

    // Switch Room A -> Room B
    getItemSpy.mockClear();
    readDraftSpy.mockClear();
    rerender({
      accountId,
      messages: [],
      room: { ...baseRoom, id: roomBId, memory_excluded: false },
      roomId: roomBId,
      tenantId,
    });
    const roomBDraft = result.current.initialDraft;
    expect(roomBDraft.body).toBe("Draft for room B");
    expect(roomBDraft.targetComputerId).toBe(`computer-${roomBId}`);
    expect(countAllDraftStorageReads()).toBeGreaterThanOrEqual(1);

    // 20 re-renders in Room B: zero extra reads
    getItemSpy.mockClear();
    readDraftSpy.mockClear();
    for (let i = 1; i <= 20; i += 1) {
      rerender({
        accountId,
        messages: [createMessage(`b-${i}`, roomBId, tenantId, `msg ${i}`)],
        room: { ...baseRoom, id: roomBId, memory_excluded: false },
        roomId: roomBId,
        tenantId,
      });
    }
    expect(countAllDraftStorageReads()).toBe(0);
    expect(readDraftSpy).not.toHaveBeenCalled();
    expect(result.current.initialDraft).toBe(roomBDraft);

    // Switch Room B -> Room without saved draft
    rerender({
      accountId,
      messages: [],
      room: { ...baseRoom, id: roomEmptyId, memory_excluded: false },
      roomId: roomEmptyId,
      tenantId,
    });
    const emptyDraft = result.current.initialDraft;
    expect(emptyDraft.body).toBe("");
    expect(emptyDraft.documentContexts).toEqual([]);
    expect(emptyDraft.mentions).toEqual([]);

    getItemSpy.mockClear();
    readDraftSpy.mockClear();
    for (let i = 1; i <= 10; i += 1) {
      rerender({
        accountId,
        messages: [createMessage(`e-${i}`, roomEmptyId, tenantId, `msg ${i}`)],
        room: { ...baseRoom, id: roomEmptyId, memory_excluded: false },
        roomId: roomEmptyId,
        tenantId,
      });
    }
    expect(countAllDraftStorageReads()).toBe(0);
    expect(readDraftSpy).not.toHaveBeenCalled();
    expect(result.current.initialDraft).toBe(emptyDraft);

    // Update Room A draft on disk, then switch back to Room A
    writeRoomComposerDraft(
      scopeA,
      createDraftFixture("Updated draft for room A", roomAId, tenantId),
    );
    rerender({
      accountId,
      messages: [],
      room: { ...baseRoom, id: roomAId, memory_excluded: false },
      roomId: roomAId,
      tenantId,
    });
    expect(result.current.initialDraft.body).toBe("Updated draft for room A");

    // Switch to memoryOnly scope (side_chat_kind: "btw") in same room
    rerender({
      accountId,
      messages: [],
      room: {
        ...baseRoom,
        id: roomAId,
        memory_excluded: false,
        side_chat_kind: "btw",
      },
      roomId: roomAId,
      tenantId,
    });
    const privateDraft = result.current.initialDraft;
    expect(privateDraft.body).toBe("Private btw draft A");

    getItemSpy.mockClear();
    readDraftSpy.mockClear();
    for (let i = 1; i <= 10; i += 1) {
      rerender({
        accountId,
        messages: [],
        room: {
          ...baseRoom,
          id: roomAId,
          memory_excluded: false,
          side_chat_kind: "btw",
        },
        roomId: roomAId,
        tenantId,
      });
    }
    expect(countAllDraftStorageReads()).toBe(0);
    expect(readDraftSpy).not.toHaveBeenCalled();
    expect(result.current.initialDraft).toBe(privateDraft);

    // Switch tenantId
    rerender({
      accountId,
      messages: [],
      room: { ...baseRoom, id: roomAId, memory_excluded: false },
      roomId: roomAId,
      tenantId: "tenant-other",
    });
    expect(result.current.initialDraft.body).toBe("Other tenant draft");

    // Switch accountId
    rerender({
      accountId: "account-other",
      messages: [],
      room: { ...baseRoom, id: roomAId, memory_excluded: false },
      roomId: roomAId,
      tenantId,
    });
    expect(result.current.initialDraft.body).toBe("Other account draft");
  });

  it("recovers safely from corrupt JSON in localStorage and cleared drafts without re-reading on rerenders", () => {
    const { baseIdentity, baseRoom, buildData, wrapper } = setupHarness();
    const accountId = baseIdentity.account.id;
    const tenantId = "tenant-northstar";
    const roomId = "room-corrupt";
    const scope: RoomDraftScope = {
      accountId,
      memoryOnly: false,
      roomId,
      tenantId,
    };
    const draftKey = roomComposerDraftKey(scope);
    window.localStorage.setItem(draftKey, "{not valid json");

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const readDraftSpy = vi.spyOn(roomDrafts, "readRoomComposerDraft");

    const initialProps: ConversationStateHarnessProps = {
      accountId,
      messages: [],
      room: { ...baseRoom, id: roomId, memory_excluded: false },
      roomId,
      tenantId,
    };

    const { rerender, result } = renderHook(
      (props: ConversationStateHarnessProps) =>
        useRoomChatConversationState(buildData(props)),
      { initialProps, wrapper },
    );

    expect(result.current.initialDraft).toEqual({
      body: "",
      documentContexts: [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });

    getItemSpy.mockClear();
    readDraftSpy.mockClear();
    for (let i = 1; i <= 20; i += 1) {
      rerender({
        accountId,
        messages: [createMessage(`c-${i}`, roomId, tenantId, `msg ${i}`)],
        room: { ...baseRoom, id: roomId, memory_excluded: false },
        roomId,
        tenantId,
      });
    }
    expect(
      getItemSpy.mock.calls.filter(([key]) => key === draftKey),
    ).toHaveLength(0);
    expect(readDraftSpy).not.toHaveBeenCalled();

    // Saving then clearing drafts leaves subsequent scope load clean
    writeRoomComposerDraft(
      scope,
      createDraftFixture("Temporary draft", roomId, tenantId),
    );
    clearRoomDrafts();
    rerender({
      accountId,
      messages: [],
      room: { ...baseRoom, id: "room-other", memory_excluded: false },
      roomId: "room-other",
      tenantId,
    });
    rerender({
      accountId,
      messages: [],
      room: { ...baseRoom, id: roomId, memory_excluded: false },
      roomId,
      tenantId,
    });
    expect(result.current.initialDraft.body).toBe("");
  });
});

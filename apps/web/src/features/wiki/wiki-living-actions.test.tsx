// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { readRoomComposerDraft } from "@/features/rooms/room-drafts";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubArtifactContent,
  TeamHubMessage,
  TeamHubMessageCreateInput,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { WikiLivingActions } from "./wiki-living-actions";
import { wikiLivingMessages as m } from "./wiki-living.messages";

const TENANT = "tenant-northstar";
const DOC_ID = "document-wiki-lingerx";
const ANOTHER_ME_ROOM = "room-anotherme";
const SPECIALIST_ACTOR = "actor-architect";
const SPECIALIST_ROOM = "room-direct-architect";

function artifact(text: string): TeamHubArtifactContent {
  return {
    blob: new Blob([text]),
    mediaType: "text/markdown",
    sha256: "b".repeat(64),
  };
}

function sentMessage(roomId: string): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Sponsor",
      id: "actor-sponsor",
      kind: "human",
      tenant_id: TENANT,
    },
    created_at: "2026-12-06T12:00:00Z",
    id: "msg-living-1",
    message_kind: "conversation",
    raw_message: "",
    room_id: roomId,
    segments: [],
    tenant_id: TENANT,
  };
}

function specialistAgent(): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Architecture Evolver",
      id: SPECIALIST_ACTOR,
      kind: "agent",
      tenant_id: TENANT,
    },
    agent_management_id: "mgmt-arch",
    agent_type: "general",
    configuration_revision: 1,
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Sponsor",
      id: "actor-sponsor",
      kind: "human",
      tenant_id: TENANT,
    },
    description: "Owns core TeamHub architecture and specs.",
    instructions: "Design and implement.",
    runtime: {
      provider: "anthropic",
      model: "claude",
    } as TeamHubTenantAgent["runtime"],
    skill_bindings: [],
    updated_at: "2026-12-01T00:00:00Z",
    visibility_scope: "sponsor",
  };
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="current-location">
      {location.pathname}
      {location.state ? `|${JSON.stringify(location.state)}` : ""}
    </output>
  );
}

function renderLivingActions(runtime: TestTeamHubRuntime) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        element: (
          <>
            <WikiLivingActions
              documentId={DOC_ID}
              pageKey="projects/lingerx.md"
              tenantId={TENANT}
              title="LingerX"
              updatedAt="2026-12-06T10:00:00Z"
            />
            <LocationProbe />
          </>
        ),
        path: "/",
      },
      {
        element: <LocationProbe />,
        path: "/t/:tenantId/rooms/:roomId/chat",
      },
    ],
    { initialEntries: ["/"] },
  );

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("WikiLivingActions", () => {
  it("drafts page context into Another Me composer and navigates when question is blank", async () => {
    window.localStorage.clear();
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      agent_actor_id: "actor-anotherme",
      room_id: ANOTHER_ME_ROOM,
    }));
    vi.spyOn(runtime.client, "downloadLatestDocument").mockResolvedValue(
      artifact("# LingerX\n\nUnified AI collaboration suite."),
    );

    renderLivingActions(runtime);

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.askAboutPage) }),
    );
    expect(
      await screen.findByRole("heading", { name: translate(m.askDialogTitle) }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/Unified AI collaboration suite/),
    ).toBeInTheDocument();
    // Raw internal documentId and pageKey stay hidden from the human-facing summary card.
    expect(screen.queryByText(new RegExp(DOC_ID))).toBeNull();
    expect(screen.queryByText("projects/lingerx.md")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.askOpenInChat) }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("current-location").textContent).toContain(
        `/t/${TENANT}/rooms/${ANOTHER_ME_ROOM}/chat`,
      );
    });
    const draft = readRoomComposerDraft({
      accountId: runtime.seed.identity.account.id,
      roomId: ANOTHER_ME_ROOM,
      tenantId: TENANT,
    });
    expect(draft.body).toContain(`Document ID: ${DOC_ID}`);
    expect(draft.body).toContain("Wiki page: LingerX");
  });

  it("sends a follow-up question directly to Another Me with Wiki context and navigates", async () => {
    const runtime = createTestTeamHubRuntime();
    const posted: TeamHubMessageCreateInput[] = [];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      agent_actor_id: "actor-anotherme",
      room_id: ANOTHER_ME_ROOM,
    }));
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/messages",
      ({ body, params }) => {
        posted.push(body as TeamHubMessageCreateInput);
        return Response.json(sentMessage(params.roomId!), { status: 201 });
      },
    );
    vi.spyOn(runtime.client, "downloadLatestDocument").mockResolvedValue(
      artifact("# LingerX\n\nLocal-first architecture."),
    );

    renderLivingActions(runtime);

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.askAboutPage) }),
    );
    const textarea = await screen.findByLabelText(
      translate(m.askQuestionLabel),
    );
    fireEvent.change(textarea, {
      target: { value: "Summarize the top milestones from this page." },
    });

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.askSendAndOpen) }),
    );

    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.raw_message).toContain(
      "Summarize the top milestones from this page.",
    );
    expect(posted[0]?.raw_message).toContain(`Document ID: ${DOC_ID}`);
    await waitFor(() => {
      expect(screen.getByTestId("current-location").textContent).toBe(
        `/t/${TENANT}/rooms/${ANOTHER_ME_ROOM}/chat`,
      );
    });
  });

  it("dispatches a Wiki page to a specialist Agent via Work Item + Direct chat", async () => {
    const runtime = createTestTeamHubRuntime();
    const createdWorkItems: Record<string, unknown>[] = [];
    const postedMessages: {
      roomId: string;
      body: TeamHubMessageCreateInput;
    }[] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [specialistAgent()],
      page: { has_more: false },
    }));
    runtime.server.on("POST", "/v0/tenants/{tenantId}/direct-rooms", () =>
      Response.json(
        {
          created_at: "2026-12-06T12:00:00Z",
          id: SPECIALIST_ROOM,
          kind: "direct",
          name: "Architecture Evolver",
          status: "active",
          tenant_id: TENANT,
          updated_at: "2026-12-06T12:00:00Z",
        },
        { status: 201 },
      ),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/work-items",
      ({ body }) => {
        createdWorkItems.push(body as Record<string, unknown>);
        return Response.json(
          {
            id: "workitem-wiki-99",
            kind: "issue",
            title: (body as { title: string }).title,
          },
          { status: 201 },
        );
      },
    );
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/messages",
      ({ body, params }) => {
        postedMessages.push({
          body: body as TeamHubMessageCreateInput,
          roomId: params.roomId!,
        });
        return Response.json(sentMessage(params.roomId!), { status: 201 });
      },
    );
    vi.spyOn(runtime.client, "downloadLatestDocument").mockResolvedValue(
      artifact("# LingerX\n\nArchitecture summary."),
    );

    renderLivingActions(runtime);

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.dispatchToAgent) }),
    );
    const input = await screen.findByLabelText(
      translate(m.dispatchInstructionLabel),
    );
    expect(screen.queryByText(new RegExp(DOC_ID))).toBeNull();
    expect(screen.queryByText("projects/lingerx.md")).toBeNull();
    fireEvent.change(input, {
      target: { value: "Review the P2 sync contracts" },
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Work item \+ Direct chat/i }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.dispatchSubmit) }),
    );

    await waitFor(() => expect(createdWorkItems).toHaveLength(1));
    expect(createdWorkItems[0]).toMatchObject({
      assignee_actor_ids: [SPECIALIST_ACTOR],
      kind: "issue",
      origin_room_id: SPECIALIST_ROOM,
    });
    await waitFor(() => expect(postedMessages).toHaveLength(1));
    expect(postedMessages[0]?.roomId).toBe(SPECIALIST_ROOM);
    expect(postedMessages[0]?.body.raw_message).toContain(
      "Review the P2 sync contracts",
    );
    expect(postedMessages[0]?.body.raw_message).toContain(
      "Work Item ID: workitem-wiki-99",
    );
    await waitFor(() => {
      expect(screen.getByTestId("current-location").textContent).toBe(
        `/t/${TENANT}/rooms/${SPECIALIST_ROOM}/chat`,
      );
    });
  });

  it("blocks same-tick double-submit in WikiAskDialog and releases the ref lock after failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveFirst!: (response: Response) => void;
    let messageCalls = 0;

    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      agent_actor_id: "actor-anotherme",
      room_id: ANOTHER_ME_ROOM,
    }));
    runtime.server.on("POST", "/v0/rooms/{roomId}/messages", ({ params }) => {
      messageCalls += 1;
      if (messageCalls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Response.json(sentMessage(params.roomId!), { status: 201 });
    });
    vi.spyOn(runtime.client, "downloadLatestDocument").mockResolvedValue(
      artifact("# LingerX\n\nLocal-first architecture."),
    );

    renderLivingActions(runtime);

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.askAboutPage) }),
    );
    const textarea = await screen.findByLabelText(
      translate(m.askQuestionLabel),
    );
    fireEvent.change(textarea, {
      target: { value: "Verify single-flight submission." },
    });

    const submitButton = screen.getByRole("button", {
      name: translate(m.askSendAndOpen),
    });
    act(() => {
      submitButton.click();
      submitButton.click();
    });

    await waitFor(() => expect(messageCalls).toBe(1));
    expect(messageCalls).toBe(1);

    await act(async () => {
      resolveFirst(
        Response.json(
          { error: { code: "INTERNAL", message: "Temporary failure" } },
          { status: 500 },
        ),
      );
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Temporary failure",
    );

    // Once settled on error, the ref lock is released and a retry succeeds.
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.askSendAndOpen) }),
    );
    await waitFor(() => expect(messageCalls).toBe(2));
    await waitFor(() => {
      expect(screen.getByTestId("current-location").textContent).toBe(
        `/t/${TENANT}/rooms/${ANOTHER_ME_ROOM}/chat`,
      );
    });
  });

  it("blocks same-tick double-submit in WikiDispatchDialog and releases the ref lock after failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveFirstDirectRoom!: (response: Response) => void;
    let directRoomCalls = 0;
    let workItemCalls = 0;
    let messageCalls = 0;

    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [specialistAgent()],
      page: { has_more: false },
    }));
    runtime.server.on("POST", "/v0/tenants/{tenantId}/direct-rooms", () => {
      directRoomCalls += 1;
      if (directRoomCalls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstDirectRoom = resolve;
        });
      }
      return Response.json(
        {
          created_at: "2026-12-06T12:00:00Z",
          id: SPECIALIST_ROOM,
          kind: "direct",
          name: "Architecture Evolver",
          status: "active",
          tenant_id: TENANT,
          updated_at: "2026-12-06T12:00:00Z",
        },
        { status: 201 },
      );
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/work-items",
      ({ body }) => {
        workItemCalls += 1;
        return Response.json(
          {
            id: "workitem-wiki-retry",
            kind: "issue",
            title: (body as { title: string }).title,
          },
          { status: 201 },
        );
      },
    );
    runtime.server.on("POST", "/v0/rooms/{roomId}/messages", ({ params }) => {
      messageCalls += 1;
      return Response.json(sentMessage(params.roomId!), { status: 201 });
    });
    vi.spyOn(runtime.client, "downloadLatestDocument").mockResolvedValue(
      artifact("# LingerX\n\nArchitecture summary."),
    );

    renderLivingActions(runtime);

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.dispatchToAgent) }),
    );
    const input = await screen.findByLabelText(
      translate(m.dispatchInstructionLabel),
    );
    fireEvent.change(input, {
      target: { value: "Audit single-flight dispatch" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Work item \+ Direct chat/i }),
    );

    const submitButton = screen.getByRole("button", {
      name: translate(m.dispatchSubmit),
    });
    act(() => {
      submitButton.click();
      submitButton.click();
    });

    await waitFor(() => expect(directRoomCalls).toBe(1));
    expect(directRoomCalls).toBe(1);
    expect(workItemCalls).toBe(0);
    expect(messageCalls).toBe(0);

    await act(async () => {
      resolveFirstDirectRoom(
        Response.json(
          { error: { code: "INTERNAL", message: "Direct room failed" } },
          { status: 500 },
        ),
      );
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Direct room failed",
    );

    // After failure settles, retry succeeds once without duplicating requests.
    act(() => {
      const retryButton = screen.getByRole("button", {
        name: translate(m.dispatchSubmit),
      });
      retryButton.click();
      retryButton.click();
    });

    await waitFor(() => expect(directRoomCalls).toBe(2));
    await waitFor(() => expect(workItemCalls).toBe(1));
    await waitFor(() => expect(messageCalls).toBe(1));
    await waitFor(() => {
      expect(screen.getByTestId("current-location").textContent).toBe(
        `/t/${TENANT}/rooms/${SPECIALIST_ROOM}/chat`,
      );
    });
  });
});

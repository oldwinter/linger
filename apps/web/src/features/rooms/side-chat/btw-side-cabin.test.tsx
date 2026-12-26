import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { BtwSideCabin, type BtwSideCabinProps } from "./btw-side-cabin";
import {
  clearBtwCabinSession,
  writeBtwCabinSession,
} from "./btw-side-cabin-drafts";

const SCOPE = {
  accountId: "account_alice",
  parentRoomId: "room_group_1",
  tenantId: "tenant_acme",
} as const;

function makeMessage(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  return {
    attachments: [],
    id: "msg_agent_1",
    tenant_id: SCOPE.tenantId,
    room_id: "room_btw_1",
    room_seq: 2,
    raw_message: "Lead with the top two risks first.",
    segments: [{ type: "text", content: "Lead with the top two risks first." }],
    message_kind: "conversation",
    created_at: "2026-12-09T09:00:00Z",
    author: {
      id: "actor_agent_1",
      tenant_id: SCOPE.tenantId,
      kind: "agent",
      display_name: "Codex",
    },
    ...overrides,
  };
}

function renderCabin(overrides: Partial<BtwSideCabinProps> = {}) {
  const runtime = createTestTeamHubRuntime();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const props: BtwSideCabinProps = {
    accountId: SCOPE.accountId,
    agentMembers: [{ displayName: "Codex", id: "actor_agent_1" }],
    client: runtime.client,
    insertComposerDraft: vi.fn().mockReturnValue(true),
    mainRunSteerable: null,
    onClose: vi.fn(),
    parentRoomId: SCOPE.parentRoomId,
    tenantId: SCOPE.tenantId,
    ...overrides,
  };
  const result = render(
    <QueryClientProvider client={queryClient}>
      <BtwSideCabin {...props} />
    </QueryClientProvider>,
  );
  return { ...result, props, queryClient, runtime };
}

afterEach(() => {
  cleanup();
  clearBtwCabinSession(SCOPE);
  resetLanguageForTest();
});

describe("BtwSideCabin", () => {
  it("renders the compact stealth indicator line in English and zh-CN", async () => {
    const { unmount } = renderCabin();
    expect(screen.getByTestId("btw-side-cabin-stealth-line")).toHaveTextContent(
      "Only visible to you \u00b7 Not saved to memory \u00b7 Muted",
    );
    unmount();

    await setLanguage("zh-CN");
    renderCabin();
    expect(screen.getByTestId("btw-side-cabin-stealth-line")).toHaveTextContent(
      "\u4ec5\u81ea\u5df1\u53ef\u89c1 \u00b7 \u4e0d\u8bb0\u5165\u8bb0\u5fc6 \u00b7 \u9759\u97f3",
    );
  });

  it("preserves unsent draft across close and creates zero server cabins when closed empty", () => {
    const postSpy = vi.fn();
    const runtime = createTestTeamHubRuntime();
    runtime.client.api.POST = postSpy as typeof runtime.client.api.POST;

    const first = renderCabin({ client: runtime.client });
    const input = screen.getByTestId<HTMLTextAreaElement>(
      "btw-side-cabin-input",
    );
    fireEvent.change(input, {
      target: { value: "Quick private check before replying" },
    });
    fireEvent.click(screen.getByTestId("btw-side-cabin-close"));

    expect(first.props.onClose).toHaveBeenCalledTimes(1);
    expect(postSpy).not.toHaveBeenCalled();
    first.unmount();

    renderCabin({ client: runtime.client });
    expect(
      screen.getByTestId<HTMLTextAreaElement>("btw-side-cabin-input").value,
    ).toBe("Quick private check before replying");
  });

  it("cleans up an empty server cabin on close via DELETE", async () => {
    writeBtwCabinSession(SCOPE, {
      cabinId: "room_btw_empty",
      draft: "",
      targetAgentActorId: "actor_agent_1",
    });
    const runtime = createTestTeamHubRuntime();
    const deleteSpy = vi.fn().mockResolvedValue({});
    runtime.client.api.GET = vi.fn().mockResolvedValue({
      data: { items: [] },
    }) as typeof runtime.client.api.GET;
    runtime.client.api.DELETE = deleteSpy as typeof runtime.client.api.DELETE;

    renderCabin({ client: runtime.client });
    await waitFor(() => {
      expect(screen.getByTestId("btw-side-cabin")).toHaveAttribute(
        "data-messages-loaded",
        "true",
      );
    });

    fireEvent.click(screen.getByTestId("btw-side-cabin-close"));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(
        "/v0/rooms/{roomId}/side-chats/{sideChatId}",
        {
          params: {
            path: {
              roomId: SCOPE.parentRoomId,
              sideChatId: "room_btw_empty",
            },
          },
        },
      );
    });
  });

  it("never sends on Enter when Chinese IME keyCode === 229 is active", () => {
    const runtime = createTestTeamHubRuntime();
    const postSpy = vi.fn();
    runtime.client.api.POST = postSpy as typeof runtime.client.api.POST;

    renderCabin({ client: runtime.client });
    const input = screen.getByTestId("btw-side-cabin-input");
    fireEvent.change(input, { target: { value: "\u4f60\u597d" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229, which: 229 });

    expect(postSpy).not.toHaveBeenCalled();
  });

  it("does not attribute the unsent draft to its intended recipient", () => {
    const { props } = renderCabin({ initialPrompt: "My question" });
    const insert = screen.getByTestId("btw-send-to-composer");
    expect(insert).toHaveAccessibleName("Send to composer");
    expect(screen.getByTestId("btw-recap-and-steer")).toHaveAccessibleName(
      "Recap & Steer",
    );
    fireEvent.click(insert);
    expect(props.insertComposerDraft).toHaveBeenCalledWith("My question");
  });

  it("inserts latest reply into main composer without auto-sending and degrades Recap & Steer when idle", async () => {
    writeBtwCabinSession(SCOPE, {
      cabinId: "room_btw_1",
      draft: "",
      targetAgentActorId: "actor_agent_1",
    });
    const runtime = createTestTeamHubRuntime();
    const postSpy = vi.fn();
    runtime.client.api.GET = vi.fn().mockResolvedValue({
      data: { items: [makeMessage()] },
    }) as typeof runtime.client.api.GET;
    runtime.client.api.POST = postSpy as typeof runtime.client.api.POST;
    const insertComposerDraft = vi.fn().mockReturnValue(true);

    renderCabin({
      agentMembers: [
        { displayName: "Codex", id: "actor_agent_1" },
        { displayName: "Reviewer", id: "actor_agent_2" },
      ],
      initialTargetAgentActorId: "actor_agent_2",
      client: runtime.client,
      insertComposerDraft,
      mainRunSteerable: null,
    });

    await screen.findByText("Lead with the top two risks first.");

    expect(screen.getByTestId("btw-send-to-composer")).toHaveAccessibleName(
      "Send side cabin reply from Codex to draft",
    );
    expect(screen.getByTestId("btw-recap-and-steer")).toHaveAccessibleName(
      "Recap and steer from Codex",
    );
    fireEvent.click(screen.getByTestId("btw-send-to-composer"));
    expect(insertComposerDraft).toHaveBeenCalledWith(
      "Lead with the top two risks first.",
    );
    expect(postSpy).not.toHaveBeenCalled();

    // Open Recap & Steer while main chat is idle -> degrades to main composer.
    fireEvent.click(screen.getByTestId("btw-recap-and-steer"));
    fireEvent.click(screen.getByTestId("btw-side-cabin-recap-submit"));
    expect(insertComposerDraft).toHaveBeenCalledTimes(2);
    expect(postSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("btw-side-cabin-feedback")).toHaveTextContent(
      "Main chat is idle; inserted into the main composer for review.",
    );
  });

  it("sends Recap & Steer with steer=true when main line is actively running", async () => {
    writeBtwCabinSession(SCOPE, {
      cabinId: "room_btw_1",
      draft: "",
      targetAgentActorId: "actor_agent_1",
    });
    const runtime = createTestTeamHubRuntime();
    const postSpy = vi.fn().mockResolvedValue({
      data: {
        steered: true,
        downgraded_to_queue: false,
        local_run_id: "local-run-1",
      },
    });
    runtime.client.api.GET = vi.fn().mockResolvedValue({
      data: { items: [makeMessage()] },
    }) as typeof runtime.client.api.GET;
    runtime.client.api.POST = postSpy as typeof runtime.client.api.POST;

    renderCabin({
      client: runtime.client,
      mainRunSteerable: { agentId: "actor_agent_1", agentName: "Codex" },
    });

    await screen.findByText("Lead with the top two risks first.");
    fireEvent.click(screen.getByTestId("btw-recap-and-steer"));
    const recapInput = screen.getByTestId("btw-side-cabin-recap-input");
    fireEvent.change(recapInput, {
      target: { value: "Focus on the top two launch blockers." },
    });
    fireEvent.click(screen.getByTestId("btw-side-cabin-recap-submit"));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        "/v0/rooms/{roomId}/side-chats/{sideChatId}/recap",
        {
          params: {
            path: {
              roomId: SCOPE.parentRoomId,
              sideChatId: "room_btw_1",
            },
          },
          body: {
            archive: false,
            steer: true,
            summary: "Focus on the top two launch blockers.",
          },
        },
      );
    });
    expect(
      await screen.findByTestId("btw-side-cabin-feedback"),
    ).toHaveTextContent("Steered the active run in the main chat.");
  });

  it("defensively tolerates malformed non-array message payloads", async () => {
    writeBtwCabinSession(SCOPE, {
      cabinId: "room_btw_malformed",
      draft: "",
      targetAgentActorId: "actor_agent_1",
    });
    const runtime = createTestTeamHubRuntime();
    runtime.client.api.GET = vi.fn().mockResolvedValue({
      data: { items: null },
    }) as typeof runtime.client.api.GET;

    renderCabin({ client: runtime.client });
    await waitFor(() => {
      expect(runtime.client.api.GET).toHaveBeenCalled();
    });
    expect(screen.getByTestId("btw-side-cabin-empty")).toBeVisible();
  });

  it("displays Stealth · No memory and active reasoning_effort_override badges in header", async () => {
    writeBtwCabinSession(SCOPE, {
      cabinId: "room_btw_effort",
      draft: "",
      targetAgentActorId: "actor_agent_1",
    });
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
      items: [
        {
          created_at: "2026-12-12T08:00:00Z",
          id: "room_btw_effort",
          memory_excluded: true,
          mute_notifications: true,
          reasoning_effort_override: "high",
          run_state: "idle",
          side_chat_kind: "btw",
          side_chat_of_room_id: SCOPE.parentRoomId,
          tenant_id: SCOPE.tenantId,
          title: "Quick check",
          unread_message_count: 0,
          updated_at: "2026-12-12T08:00:00Z",
        },
      ],
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: [],
    }));

    renderCabin({ client: runtime.client });

    expect(screen.getByTestId("btw-stealth-badge")).toHaveTextContent(
      "Stealth · No memory",
    );
    expect(await screen.findByTestId("btw-effort-badge")).toHaveTextContent(
      "Effort · High",
    );
  });

  it("supports overlay mode and closes on Escape from anywhere inside the cabin (#938)", () => {
    const { props } = renderCabin({ overlay: true });
    const cabin = screen.getByTestId("btw-side-cabin");
    expect(cabin).toHaveAttribute("data-overlay", "true");
    expect(cabin).toHaveClass("md:absolute", "md:right-0", "md:z-30");

    const closeBtn = screen.getByTestId("btw-side-cabin-close");
    closeBtn.focus();
    fireEvent.keyDown(closeBtn, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});

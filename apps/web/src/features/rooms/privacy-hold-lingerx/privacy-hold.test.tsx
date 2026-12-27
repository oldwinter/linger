import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { observeApi } from "@/features/teamhub/network-observation";
import type { TeamHubRoomMember } from "@/features/teamhub/teamhub-types";
import { bumpLocalQueueAuthEpoch } from "../room-drafts";
import type { MessageComposerHandle } from "../chat/message-composer";
import { usePrivacyHold } from "./use-privacy-hold";
import { notifyMembershipChange } from "./membership";
import RoomSharing, {
  ROOM_CONTACT_SHARE_EVENT,
  ShareReview,
} from "./share-review";
import {
  InviteStatus,
  useInlineInvite,
  type InviteState,
} from "./inline-invite";

import {
  setAirgapOverrideForTest,
  type AirgapRuntimeState,
} from "@/features/airgap/airgap-context";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import { createMemoryRoomMessageOutbox } from "../chat/room-message-outbox";
import { roomMessageSender } from "../chat/room-message-sender";
import { useRoomMessageDelivery } from "../chat/use-room-message-delivery";
const flight = { enabled: false };
beforeEach(() => {
  setAirgapOverrideForTest(() => flight as unknown as AirgapRuntimeState);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  flight.enabled = false;
});
const stamp = "2026-12-25T01:00:00Z";
function member(id: string): TeamHubRoomMember {
  const actor = {
    id,
    display_name: id,
    tenant_id: "space",
    kind: "human" as const,
  };
  return {
    actor,
    added_by: actor,
    role: "member",
    joined_at: stamp,
    updated_at: stamp,
    room_id: "room",
  };
}

describe("Group privacy review", () => {
  function mount() {
    const client = new QueryClient();
    const submitDraft = vi.fn(async () => {});
    const focus = vi.fn();
    const clearDraft = vi.fn();
    const composer = {
      current: {
        submitDraft,
        focus,
        clearDraft,
      } as unknown as MessageComposerHandle,
    };
    let people = [member("me")];
    const onDismiss = () => undefined;
    const scope = {
      accountId: "owner",
      actorId: "me",
      tenantId: "space",
      roomId: "room",
      threadId: "main",
      sideChatId: null as string | null,
    };
    function Example({
      members,
    }: {
      readonly members: readonly TeamHubRoomMember[];
    }) {
      const hold = usePrivacyHold({
        ...scope,
        enabled: true,
        members,
        hasDraft: true,
        composer,
        onDismiss,
      });
      return (
        <>
          <output data-testid="review-name">{hold.name}</output>
          {hold.banner}
          <button
            disabled={hold.held}
            onClick={() => {
              if (hold.allowed()) void submitDraft();
            }}
          >
            Send
          </button>
        </>
      );
    }
    const app = () => (
      <QueryClientProvider client={client}>
        <Example members={people} />
      </QueryClientProvider>
    );
    const view = render(app());
    function join(id: string, roomId = "room", actorId = "me") {
      const person = member(id);
      act(() =>
        notifyMembershipChange({
          client,
          roomId,
          tenantId: "space",
          actorId,
          member: person,
        }),
      );
      if (roomId === "room" && actorId === "me") people = [...people, person];
      view.rerender(app());
    }
    return {
      scope,
      client,
      join,
      submitDraft,
      focus,
      clearDraft,
      rerender: () => view.rerender(app()),
    };
  }
  it("blocks ordinary send, confirms once, and holds again on the next join", () => {
    const { join, submitDraft } = mount();
    join("Sam");
    expect(screen.getByRole("alert")).toHaveTextContent("Sam");
    fireEvent.click(screen.getByText("Send"));
    expect(submitDraft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Continue sending"));
    expect(submitDraft).toHaveBeenCalledTimes(1);
    join("Mia");
    expect(screen.getByRole("alert")).toHaveTextContent("Mia");
    expect(submitDraft).toHaveBeenCalledTimes(1);
  });
  it("clears the last name when a participant leaves or the review finishes", () => {
    const { join, client } = mount();
    join("Sam");
    act(() =>
      notifyMembershipChange({
        client,
        actorId: "me",
        tenantId: "space",
        roomId: "room",
        member: member("Sam"),
        removed: true,
      }),
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("Sam");
    join("Mia");
    expect(screen.getByTestId("review-name")).toHaveTextContent("Mia");
    fireEvent.click(screen.getByText("Continue sending"));
    expect(screen.getByTestId("review-name")).toBeEmptyDOMElement();
  });
  it("invalidates an earlier confirmation synchronously before the new roster arrives", () => {
    const { join, client, submitDraft } = mount();
    join("Sam");
    const release = screen.getByText("Continue sending");
    act(() => {
      notifyMembershipChange({
        client,
        actorId: "me",
        roomId: "room",
        tenantId: "space",
        member: member("Lee"),
      });
      release.click();
    });
    expect(submitDraft).not.toHaveBeenCalled();
    expect(screen.getByText("Continue sending")).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Lee");
  });
  it("edit keeps the draft and cancel clears it without delivery", () => {
    const { join, submitDraft, focus, clearDraft } = mount();
    join("Sam");
    fireEvent.click(screen.getByText("Edit before sending"));
    expect(focus).toHaveBeenCalledOnce();
    expect(clearDraft).not.toHaveBeenCalled();
    join("Mia");
    fireEvent.click(screen.getByText("Cancel"));
    expect(clearDraft).toHaveBeenCalledOnce();
    expect(submitDraft).not.toHaveBeenCalled();
  });
  it("discards the hold on logout and each identity change", () => {
    const { scope, join, rerender } = mount();
    join("Sam", "other");
    join("Mia", "room", "another");
    expect(screen.queryByRole("alert")).toBeNull();
    for (const field of [
      "threadId",
      "sideChatId",
      "accountId",
      "tenantId",
      "roomId",
    ] as const) {
      join(field);
      expect(screen.getByRole("alert")).toBeVisible();
      scope[field] = "changed";
      rerender();
      expect(screen.queryByRole("alert")).toBeNull();
      scope[field] =
        field === "tenantId" ? "space" : field === "roomId" ? "room" : "reset";
      rerender();
    }
    join("Lee");
    act(() => {
      bumpLocalQueueAuthEpoch();
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Private sharing", () => {
  const exchange = {
    id: "e",
    peer_id: "p",
    origin_room_id: "room",
    direction: "outbound",
    protocol: "task_sync",
    status: "pending_owner_approval",
    payload_sha256: "a".repeat(64),
    payload_preview: { title: "Travel plan" },
    disclosure_summary: "Task",
    created_at: stamp,
    updated_at: stamp,
  } as const;
  it("only offers the originating chat and refreshes an outdated disclosure", async () => {
    const runtime = createTestTeamHubRuntime();
    const current = { ...exchange };
    const approve = vi.fn<TestRouteHandler>(() => {
      current.payload_sha256 = "b".repeat(64);
      return teamHubErrorResponse(409, "PAYLOAD_HASH_MISMATCH");
    });
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/trust-network/peers",
      () => ({ items: [{ id: "p", display_name: "Sam", status: "active" }] }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/trust-network/exchanges",
      () => ({
        items: [
          {
            ...exchange,
            id: "hidden",
            origin_room_id: "different",
            payload_preview: { title: "Hidden" },
          },
          current,
        ],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/trust-network/exchanges/{exchangeId}/approve",
      approve,
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RoomSharing
          accountId="owner"
          tenantId="space"
          roomId="room"
          text=""
          client={runtime.client}
        />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Travel plan")).toBeVisible();
    expect(screen.queryByText("Hidden")).toBeNull();
    fireEvent.click(screen.getByText("Confirm sharing"));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(/content changed/),
    );
    expect(approve.mock.calls[0]?.[0].body).toEqual({
      expected_payload_sha256: exchange.payload_sha256,
    });
    expect(approve).toHaveBeenCalledOnce();
  });
  it.each([true, false])(
    "binds the exact decision to the displayed proposal (%s)",
    async (approve) => {
      const decide = vi.fn(async () => undefined);
      render(
        <ShareReview
          exchange={exchange}
          name="Sam"
          onChanged={vi.fn()}
          onDecide={decide}
        />,
      );
      expect(screen.getByText(/Sam is outside/)).toBeVisible();
      const button = screen.getByText(approve ? "Confirm sharing" : "Decline");
      fireEvent.click(button);
      fireEvent.click(button);
      expect(decide).toHaveBeenCalledExactlyOnceWith(
        approve,
        "e",
        exchange.payload_sha256,
      );
      expect(await screen.findByRole("status")).toHaveTextContent(
        approve ? "Shared" : "Nothing was sent",
      );
    },
  );
  it("does not render a permanent idle share button above the composer until explicitly requested", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/trust-network/peers",
      () => ({ items: [{ id: "p", display_name: "Sam", status: "active" }] }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/trust-network/exchanges",
      () => ({ items: [] }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RoomSharing
          accountId="owner"
          tenantId="space"
          roomId="room"
          text="Finished the release summary."
          client={runtime.client}
        />
      </QueryClientProvider>,
    );
    expect(
      screen.queryByRole("button", { name: "Share text with a contact" }),
    ).toBeNull();

    // Explicit trigger from Room header overflow menu opens the inline selector on demand.
    act(() => {
      window.dispatchEvent(
        new CustomEvent(ROOM_CONTACT_SHARE_EVENT, {
          detail: { roomId: "room" },
        }),
      );
    });
    expect(await screen.findByLabelText("Choose a contact")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Choose a contact")).toBeNull();
  });

  it("requests a fresh review on mismatched content without resending", async () => {
    const refresh = vi.fn();
    const decide = vi.fn().mockRejectedValue(
      new TeamHubError({
        code: "PAYLOAD_HASH_MISMATCH",
        message: "changed",
        status: 409,
      }),
    );
    render(
      <ShareReview
        exchange={exchange}
        name="Sam"
        onChanged={refresh}
        onDecide={decide}
      />,
    );
    fireEvent.click(screen.getByText("Confirm sharing"));
    expect(await screen.findByText(/content changed/)).toBeVisible();
    expect(refresh).toHaveBeenCalledOnce();
    expect(decide).toHaveBeenCalledOnce();
  });
});

describe("Invitation receipts", () => {
  function mount(send: () => Promise<InviteState>, local = false) {
    const api = {};
    observeApi(
      new URL(local ? "http://127.0.0.1" : "https://example.org"),
    ).register(api);
    function Row() {
      const invite = useInlineInvite(api);
      const [status, setStatus] = useState<InviteState>();
      return (
        <>
          <button
            disabled={Boolean(status || invite.busy)}
            onClick={() => void invite.submit("Sam", send, setStatus)}
          >
            <InviteStatus status={status} busy={Boolean(invite.busy)} />
          </button>
          {invite.error}
        </>
      );
    }
    render(<Row />);
    return screen.getByRole("button");
  }
  it("waits for a receipt and ignores double clicks", async () => {
    let resolve!: (state: InviteState) => void;
    const send = vi.fn(
      () =>
        new Promise<InviteState>((done) => {
          resolve = done;
        }),
    );
    const button = mount(send);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(send).toHaveBeenCalledOnce();
    expect(button).toHaveTextContent("Inviting");
    resolve("invited");
    await waitFor(() => expect(button).toHaveTextContent("Invitation sent"));
  });
  it("retries a failure and converges on existing membership", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error())
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "ALREADY_MEMBER",
          message: "member",
          status: 409,
        }),
      );
    const button = mount(send);
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveTextContent("Joined"));
  });
  it.each([true, false])(
    "blocks remote invites when offline or in airplane mode (%s)",
    (offline) => {
      vi.spyOn(navigator, "onLine", "get").mockReturnValue(!offline);
      flight.enabled = !offline;
      const send = vi.fn();
      fireEvent.click(mount(send));
      expect(send).not.toHaveBeenCalled();
      expect(
        screen.getByText(offline ? /offline/ : /Airplane mode/),
      ).toBeVisible();
    },
  );
  it("allows loopback while offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const button = mount(async () => "joined", true);
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveTextContent("Joined"));
  });
});

it("holds a rejected outbox entry until an explicit retry with a fresh roster", async () => {
  const { server, client } = createTestTeamHubRuntime();
  const post = vi.fn<TestRouteHandler>(() =>
    teamHubErrorResponse(409, "ROOM_MEMBERS_CHANGED"),
  );
  server.on("POST", "/v0/rooms/{roomId}/messages", post);
  const cache = new QueryClient();
  const outbox = createMemoryRoomMessageOutbox();
  const { result } = renderHook(
    () =>
      useRoomMessageDelivery({
        composition: roomMessageSender(client),
        messagesQueryKey: ["messages"],
        roomId: "room",
        outbox,
        outboxScope: { accountId: "owner", tenantId: "space", roomId: "room" },
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={cache}>{children}</QueryClientProvider>
      ),
    },
  );
  const initial = [{ actor_id: "me", joined_at: stamp }];
  await act(async () => {
    await result.current.sendMessage({
      files: [],
      body: "Review this",
      mentions: [],
      expectedMembership: initial,
    });
  });
  const row = result.current.outgoing[0]!;
  expect(row.reviewRequired).toBe(true);
  expect(row.heldByPerson).toBe(true);
  await act(async () => {
    result.current.retryMessage(row.clientId);
  });
  expect(post).toHaveBeenCalledOnce();
  const next = [...initial, { actor_id: "Sam", joined_at: stamp }];
  act(() => result.current.retryReviewed(row, next));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect(post.mock.calls.map(([call]) => call.body)).toMatchObject([
    { expected_membership: initial },
    { expected_membership: next },
  ]);
  await waitFor(() =>
    expect(result.current.outgoing[0]?.reviewRequired).toBe(true),
  );
});

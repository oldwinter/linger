import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  closePocketNote,
  openPocketNote,
  readPocketNoteHold,
  registerPocketNoteClose,
} from "../pocket-notes/pocket-note-hold";
import { ActionCenterDrawer } from "./action-center-drawer";

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-11-26T09:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    id,
    kind: "room",
    latest_room_seq: 4,
    name: id,
    read_through_room_seq: 4,
    tenant_id: "tenant-northstar",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-11-26T10:00:00Z",
    ...overrides,
  };
}

function makeSeededInbox(
  tenantId: string,
  ownerActorId: string,
): TeamHubNeedsYouInbox {
  return {
    counts: {
      needs_you: 2,
      snoozed: 1,
      waiting: 1,
    },
    decisions: [
      {
        card: {
          card_type: "personal_notice",
          decision_id: "dec-perm-1",
          decision_owner: {
            display_name: "Jenny",
            id: ownerActorId,
            kind: "human",
          },
          intent: "decision_requested",
          kind: "runtime_permission",
          requester: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
          },
          runtime_permission: {
            input: "git push origin feat/test",
            kind: "code",
            rationale: "Push branch to remote",
            title: "Run shell command",
            tool: "run_command",
          },
          status: "pending",
          title: "Run shell command",
          version: 1,
        },
        created_at: "2026-11-26T10:00:00Z",
        decision_id: "dec-perm-1",
        message_id: "msg-dec-1",
        room_id: "room-ops",
        room_kind: "room",
        room_member_decision_allowed: false,
        room_name: "Release Ops",
        snoozed: false,
      },
      {
        card: {
          card_type: "personal_notice",
          decision_id: "dec-snoozed-1",
          decision_owner: {
            display_name: "Jenny",
            id: ownerActorId,
            kind: "human",
          },
          intent: "decision_requested",
          kind: "runtime_permission",
          requester: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
          },
          runtime_permission: {
            input: "pnpm build",
            kind: "code",
            rationale: "Verify production bundle",
            title: "Run build command",
            tool: "run_command",
          },
          status: "pending",
          title: "Run build command",
          version: 1,
        },
        created_at: "2026-11-26T09:00:00Z",
        decision_id: "dec-snoozed-1",
        message_id: "msg-dec-2",
        room_id: "room-ops",
        room_kind: "room",
        room_member_decision_allowed: false,
        room_name: "Release Ops",
        snoozed: true,
        snoozed_until: "2026-12-05T09:00:00Z",
      },
    ],
    generated_at: "2026-11-26T10:05:00Z",
    herdr_terminals: [
      {
        address: "term-1",
        app: "codex",
        block_kind: "permission",
        block_reason: "Approve running database migration?",
        computer_id: "comp-1",
        computer_name: "Mac Studio",
        computer_online: true,
        cwd: "/workspace/linger",
        id: "comp-1/term-1",
        name: "db-migrate",
        room_id: "room-ops",
        room_name: "Release Ops",
        snoozed: false,
        status_ms: 1700000000,
        tail: "Run goose up? [y/N]",
        title: "Codex migration",
        turn: 3,
        updated_at: "2026-11-26T10:04:00Z",
      },
    ],
    waiting_work_items: [
      {
        needs_approval: false,
        origin_room_name: "Release Ops",
        pending_decision_ids: [],
        snoozed: false,
        work_item: {
          assignees: [],
          created_at: "2026-11-26T09:00:00Z",
          created_by: {
            display_name: "Jenny",
            id: ownerActorId,
            kind: "human",
            tenant_id: tenantId,
          },
          description: "Track CI completion before merge.",
          explicit_access_grants: [],
          external_links: [
            {
              kind: "pr",
              label: "PR #402",
              ref: "oldwinter/linger#402",
              status: "checks_pending",
              url: "https://github.com/oldwinter/linger/pull/402",
            },
          ],
          id: "wi-wait-1",
          kind: "issue",
          number: 42,
          origin_room_id: "room-ops",
          priority: "high",
          referenced_actors: [],
          state: "waiting",
          tenant_id: tenantId,
          title: "Wait for PR #402 CI",
          updated_at: "2026-11-26T10:02:00Z",
          updated_by: {
            display_name: "Jenny",
            id: ownerActorId,
            kind: "human",
            tenant_id: tenantId,
          },
          version: 3,
          wait_reason: "Waiting for GitHub CI checks to finish",
          wake_source: "github:pr#402",
        },
      },
    ],
  };
}

describe("ActionCenterDrawer", () => {
  it("renders calm empty state when there are no active runs or alerts", () => {
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={[]}
          onClose={onClose}
          rooms={[makeRoom("room-quiet")]}
          runningRoomIds={[]}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    const dialog = screen.getByRole("dialog", { name: "Action center" });
    expect(dialog).toBeVisible();
    expect(
      within(dialog).getByText("All quiet — no active runs or alerts"),
    ).toBeVisible();

    const closeButton = within(dialog).getByRole("button", {
      name: "Close action center",
    });
    expect(closeButton).toHaveAttribute("data-voice-close");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows active runs and needs-attention rooms with one-click navigation links", () => {
    const onClose = vi.fn();
    const onNavigate = vi.fn();
    const runningRoom = makeRoom("room-working", {
      direct_peer: {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent",
        tenant_id: "tenant-northstar",
      },
      kind: "direct",
      latest_message: {
        author: {
          display_name: "Jenny",
          id: "actor-jenny",
          kind: "human",
          tenant_id: "tenant-northstar",
        },
        created_at: "2026-11-26T10:05:00Z",
        id: "msg-1",
        raw_message: "Ship the release checklist",
        room_seq: 5,
      },
      name: "Codex",
    });
    const failedRoom = makeRoom("room-broken", {
      latest_message: {
        author: {
          display_name: "Reviewer",
          id: "actor-reviewer",
          kind: "agent",
          tenant_id: "tenant-northstar",
        },
        created_at: "2026-11-26T10:03:00Z",
        id: "msg-2",
        raw_message: "Could not reach endpoint",
        room_seq: 2,
      },
      name: "Release Ops",
      unread_mention_count: 2,
    });
    const mentionedRoom = makeRoom("room-mentions", {
      name: "Design Crit",
      unread_mention_count: 1,
    });

    render(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={["room-broken"]}
          onClose={onClose}
          onNavigate={onNavigate}
          rooms={[runningRoom, failedRoom, mentionedRoom]}
          runningRoomIds={["room-working"]}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    const activeSection = screen.getByRole("region", { name: "Active runs" });
    expect(within(activeSection).getByText("Codex")).toBeVisible();
    expect(within(activeSection).getByText("Working")).toBeVisible();
    expect(
      within(activeSection).getByText("Ship the release checklist"),
    ).toBeVisible();
    const openCodex = within(activeSection).getByRole("link", {
      name: "Open Codex",
    });
    expect(openCodex).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/room-working/chat",
    );

    const attentionSection = screen.getByRole("region", {
      name: "Needs attention",
    });
    expect(within(attentionSection).getByText("Release Ops")).toBeVisible();
    expect(within(attentionSection).getByText("Run failed")).toBeVisible();
    expect(within(attentionSection).getByText("2 mentions")).toBeVisible();
    expect(within(attentionSection).getByText("Design Crit")).toBeVisible();
    expect(within(attentionSection).getByText("1 mention")).toBeVisible();

    fireEvent.click(openCodex);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("closes an open Pocket note when Action Center opens", () => {
    const closeSpy = vi.fn(() => closePocketNote());
    openPocketNote({ tenantId: "tenant-northstar" });
    registerPocketNoteClose(closeSpy);
    try {
      expect(readPocketNoteHold()).toEqual({ tenantId: "tenant-northstar" });
      render(
        <MemoryRouter>
          <ActionCenterDrawer
            failedRoomIds={[]}
            onClose={vi.fn()}
            rooms={[]}
            runningRoomIds={[]}
            tenantId="tenant-northstar"
          />
        </MemoryRouter>,
      );

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(readPocketNoteHold()).toBeUndefined();
      expect(screen.getByTestId("action-center-backdrop")).toHaveClass("z-50");
    } finally {
      registerPocketNoteClose(undefined);
      closePocketNote();
    }
  });

  it("supports inline decision approval, blocked terminal reply, waiting Work Items, and snooze/unsnooze", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;
    let inboxState = makeSeededInbox(tenantId, ownerActorId);

    const decidedCalls: Array<{ decision: string; decisionId: string }> = [];
    const snoozeCalls: Array<{ itemId: string; itemKind: string }> = [];
    const unsnoozeCalls: Array<{ itemId: string; itemKind: string }> = [];
    const terminalReplyCalls: Array<{ address: string; text: string }> = [];
    const resumeCalls: Array<{ state: string; workItemId: string }> = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      ...inboxState,
    }));
    runtime.server.on(
      "POST",
      "/v0/decisions/{decisionId}",
      ({ body, params }) => {
        const input = body as { decision: string };
        const decisionId = params.decisionId ?? "";
        decidedCalls.push({
          decision: input.decision,
          decisionId,
        });
        const matched = inboxState.decisions.find(
          (item) => item.decision_id === decisionId,
        )!;
        inboxState = {
          ...inboxState,
          counts: {
            ...inboxState.counts,
            needs_you: Math.max(0, inboxState.counts.needs_you - 1),
          },
          decisions: inboxState.decisions.filter(
            (item) => item.decision_id !== decisionId,
          ),
        };
        return {
          author: {
            display_name: matched.card.requester.display_name,
            id: matched.card.requester.id,
            kind: matched.card.requester.kind,
            tenant_id: tenantId,
          },
          card: {
            ...matched.card,
            answer: { decision: "approve" },
            status: "succeeded",
            version: matched.card.version + 1,
          },
          created_at: matched.created_at,
          id: matched.message_id,
          mentions: [],
          message_kind: "card",
          raw_message: "",
          room_id: matched.room_id,
          room_seq: 10,
          segments: [],
          tenant_id: tenantId,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/api/v1/computers/{computerId}/herdr-core/terminal/send",
      ({ body }) => {
        const input = body as { address: string; text: string };
        terminalReplyCalls.push({ address: input.address, text: input.text });
        inboxState = {
          ...inboxState,
          counts: {
            ...inboxState.counts,
            needs_you: Math.max(0, inboxState.counts.needs_you - 1),
          },
          herdr_terminals: [],
        };
        return { status: "sent" };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/inbox/needs-you/snooze",
      ({ body }) => {
        const input = body as {
          item_id: string;
          item_kind: string;
          snoozed_until: string;
        };
        snoozeCalls.push({
          itemId: input.item_id,
          itemKind: input.item_kind,
        });
        return {
          item_id: input.item_id,
          item_kind: input.item_kind,
          snoozed_until: input.snoozed_until,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/inbox/needs-you/unsnooze",
      ({ body }) => {
        const input = body as { item_id: string; item_kind: string };
        unsnoozeCalls.push({
          itemId: input.item_id,
          itemKind: input.item_kind,
        });
        inboxState = {
          ...inboxState,
          counts: { ...inboxState.counts, snoozed: 0 },
          decisions: inboxState.decisions.map((item) =>
            item.decision_id === input.item_id
              ? { ...item, snoozed: false, snoozed_until: undefined }
              : item,
          ),
        };
        return {
          item_id: input.item_id,
          item_kind: input.item_kind,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/work-items/{workItemId}/transitions",
      ({ body, params }) => {
        const input = body as { state: "in_progress" };
        const workItemId = params.workItemId ?? "";
        resumeCalls.push({
          state: input.state,
          workItemId,
        });
        const entry = inboxState.waiting_work_items[0]!;
        inboxState = {
          ...inboxState,
          counts: { ...inboxState.counts, waiting: 0 },
          waiting_work_items: [],
        };
        return {
          ...entry.work_item,
          state: input.state,
          version: entry.work_item.version + 1,
          wait_reason: undefined,
          wake_source: undefined,
        };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ActionCenterDrawer
              currentActorId={ownerActorId}
              failedRoomIds={[]}
              onClose={vi.fn()}
              rooms={[]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Pending decision card appears with deep-link to Room message and inline Approve button.
    const decisionsRegion = await screen.findByRole("region", {
      name: "Decisions waiting on you",
    });
    expect(
      within(decisionsRegion).getByText("Run shell command"),
    ).toBeVisible();
    const roomLink = within(decisionsRegion).getByRole("link", {
      name: "Open Release Ops",
    });
    expect(roomLink).toHaveAttribute(
      "href",
      `/t/${tenantId}/rooms/room-ops/chat?message=msg-dec-1`,
    );

    // Snooze preset button posts to snooze endpoint.
    fireEvent.click(
      within(decisionsRegion).getByRole("button", { name: "Snooze" }),
    );
    fireEvent.click(
      within(decisionsRegion).getByRole("button", {
        name: "Snooze until 1 hour",
      }),
    );
    await waitFor(() =>
      expect(snoozeCalls).toEqual([
        { itemId: "dec-perm-1", itemKind: "decision" },
      ]),
    );

    // Inline Approve submits decision directly from the drawer.
    fireEvent.click(
      within(decisionsRegion).getByRole("button", { name: "Allow once" }),
    );
    await waitFor(() =>
      expect(decidedCalls).toEqual([
        { decision: "approve", decisionId: "dec-perm-1" },
      ]),
    );

    // Blocked herdr-core terminal shows tail and supports inline reply.
    const terminalRegion = screen.getByRole("region", {
      name: "Blocked terminals",
    });
    expect(within(terminalRegion).getByText("Codex migration")).toBeVisible();
    expect(
      within(terminalRegion).getByText("Run goose up? [y/N]"),
    ).toBeVisible();
    const replyInput = within(terminalRegion).getByRole("textbox", {
      name: "Type a reply for this terminal…",
    });
    fireEvent.change(replyInput, { target: { value: "y" } });
    fireEvent.click(
      within(terminalRegion).getByRole("button", { name: "Send reply" }),
    );
    await waitFor(() =>
      expect(terminalReplyCalls).toEqual([{ address: "term-1", text: "y" }]),
    );

    // Waiting tab displays waiting Work Item, wait_reason, wake_source, PR link, and Resume button.
    fireEvent.click(screen.getByRole("tab", { name: /Waiting/ }));
    const waitingRegion = await screen.findByRole("region", {
      name: "Waiting on external dependencies",
    });
    expect(
      within(waitingRegion).getByText("Wait for PR #402 CI"),
    ).toBeVisible();
    expect(
      within(waitingRegion).getByText("Waiting for GitHub CI checks to finish"),
    ).toBeVisible();
    expect(
      within(waitingRegion).getByRole("link", { name: /PR #402/ }),
    ).toHaveAttribute("href", "https://github.com/oldwinter/linger/pull/402");
    fireEvent.click(
      within(waitingRegion).getByRole("button", { name: "Resume" }),
    );
    await waitFor(() =>
      expect(resumeCalls).toEqual([
        { state: "in_progress", workItemId: "wi-wait-1" },
      ]),
    );

    // Snoozed tab shows snoozed decision and supports one-click Unsnooze.
    fireEvent.click(screen.getByRole("tab", { name: /Snoozed/ }));
    const snoozedRegion = await screen.findByRole("region", {
      name: "Snoozed items",
    });
    expect(within(snoozedRegion).getByText("Run build command")).toBeVisible();
    fireEvent.click(
      within(snoozedRegion).getByRole("button", { name: "Unsnooze" }),
    );
    await waitFor(() =>
      expect(unsnoozeCalls).toEqual([
        { itemId: "dec-snoozed-1", itemKind: "decision" },
      ]),
    );
  });

  it("aggregates running, failed, and mentioned Threads under their parent Room with deep links and in-place Stop and Mark read actions", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const cancelCalls: Array<{ roomId: string; runId: string }> = [];
    const readStateCalls: Array<{ roomId: string; throughRoomSeq: number }> =
      [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 1, snoozed: 0, waiting: 0 },
        decisions: [
          {
            ...makeSeededInbox(tenantId, runtime.seed.identity.actors[0]!.id)
              .decisions[0]!,
            decision_id: "dec-thread-1",
            message_id: "msg-dec-thread",
            room_id: "thread-deploy",
            room_kind: "thread",
            room_name: "Deploy checklist",
          },
        ],
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/rooms/{roomId}/run-statuses", ({ params }) => ({
        items: [
          {
            agent: {
              display_name: "Codex",
              id: "actor-codex",
              kind: "agent",
            },
            created_at: "2026-11-26T10:00:00Z",
            id: `rs-${params.roomId}`,
            replied: false,
            revision: 1,
            room_id: params.roomId,
            run_id: `run-${params.roomId}`,
            status: "active",
            updated_at: "2026-11-26T10:01:00Z",
          },
        ],
      }))
      .on("POST", "/v0/rooms/{roomId}/runs/{runId}/cancel", ({ params }) => {
        cancelCalls.push({
          roomId: params.roomId ?? "",
          runId: params.runId ?? "",
        });
        return { status: "canceling" };
      })
      .on("PUT", "/v0/rooms/{roomId}/read-state", ({ body, params }) => {
        const input = body as { through_room_seq: number };
        readStateCalls.push({
          roomId: params.roomId ?? "",
          throughRoomSeq: input.through_room_seq,
        });
        return {
          read_through_room_seq: input.through_room_seq,
          room_id: params.roomId,
        };
      });

    const parentRoom = makeRoom("room-eng", {
      latest_room_seq: 12,
      name: "Engineering",
      read_through_room_seq: 12,
    });
    const runningThread = makeRoom("thread-deploy", {
      kind: "thread",
      name: "Deploy checklist",
      parent_room_id: "room-eng",
      root_message_id: "msg-root-deploy",
    });
    const mentionedThread = makeRoom("thread-review", {
      kind: "thread",
      latest_room_seq: 9,
      name: "API review",
      parent_room_id: "room-eng",
      read_through_room_seq: 5,
      root_message_id: "msg-root-review",
      unread_mention_count: 2,
      unread_message_count: 4,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ActionCenterDrawer
              failedRoomIds={["thread-review"]}
              onClose={vi.fn()}
              rooms={[parentRoom, runningThread, mentionedThread]}
              runningRoomIds={["thread-deploy"]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const activeSection = await screen.findByRole("region", {
      name: "Active runs",
    });
    const decisionsSection = await screen.findByRole("region", {
      name: "Decisions waiting on you",
    });
    expect(
      within(decisionsSection).getByRole("link", {
        name: "Open Deploy checklist",
      }),
    ).toHaveAttribute(
      "href",
      `/t/${tenantId}/rooms/room-eng/chat?thread=msg-root-deploy&message=msg-dec-thread`,
    );
    expect(within(activeSection).getByText("Engineering")).toBeVisible();
    const threadRunLink = within(activeSection).getByRole("link", {
      name: "Open Deploy checklist",
    });
    expect(threadRunLink).toHaveAttribute(
      "href",
      `/t/${tenantId}/rooms/room-eng/chat?thread=msg-root-deploy`,
    );

    fireEvent.click(
      within(activeSection).getByRole("button", {
        name: "Stop run in Deploy checklist",
      }),
    );
    await waitFor(() =>
      expect(cancelCalls).toEqual([
        { roomId: "thread-deploy", runId: "run-thread-deploy" },
      ]),
    );

    const attentionSection = screen.getByRole("region", {
      name: "Needs attention",
    });
    const threadMentionLink = within(attentionSection).getByRole("link", {
      name: "Open API review",
    });
    expect(threadMentionLink).toHaveAttribute(
      "href",
      `/t/${tenantId}/rooms/room-eng/chat?thread=msg-root-review`,
    );
    expect(within(attentionSection).getByText("Run failed")).toBeVisible();
    expect(within(attentionSection).getByText("2 mentions")).toBeVisible();

    fireEvent.click(
      within(attentionSection).getByRole("button", {
        name: "Mark API review as read",
      }),
    );
    await waitFor(() =>
      expect(readStateCalls).toEqual([
        { roomId: "thread-review", throughRoomSeq: 9 },
      ]),
    );
  });

  it("traps Tab and Shift+Tab inside the drawer and restores focus to the trigger on close", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open Action Center";
    document.body.appendChild(trigger);
    trigger.focus();

    try {
      const onClose = vi.fn();
      const { unmount } = render(
        <MemoryRouter>
          <ActionCenterDrawer
            failedRoomIds={[]}
            onClose={onClose}
            rooms={[makeRoom("room-quiet")]}
            runningRoomIds={[]}
            tenantId="tenant-northstar"
          />
        </MemoryRouter>,
      );

      const dialog = screen.getByRole("dialog", { name: "Action center" });
      const closeButton = within(dialog).getByRole("button", {
        name: "Close action center",
      });
      const snoozedTab = within(dialog).getByRole("tab", { name: "Snoozed" });

      expect(closeButton).toHaveFocus();

      // Shift+Tab on the first focusable element wraps to the last focusable element.
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(snoozedTab).toHaveFocus();

      // Tab on the last focusable element wraps back to the first focusable element.
      fireEvent.keyDown(window, { key: "Tab" });
      expect(closeButton).toHaveFocus();

      // Closing and unmounting restores focus to the trigger button.
      unmount();
      await waitFor(() => expect(trigger).toHaveFocus());
    } finally {
      trigger.remove();
    }
  });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, useState } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  closePocketNote,
  openPocketNote,
  readPocketNoteHold,
  registerPocketNoteClose,
} from "../pocket-notes/pocket-note-hold";
import { readPanelTabState } from "../task-sidebar/panel-tab-store";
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
  it("keeps keyboard focus in portaled filters until Escape restores the trigger", () => {
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={[]}
          onClose={onClose}
          rooms={[]}
          runningRoomIds={[]}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );
    const trigger = screen.getByTestId("live-center-filter-button");
    trigger.focus();
    fireEvent.click(trigger);
    const popup = screen.getByTestId("live-center-filter-popover");
    const buttons = popup.querySelectorAll("button");
    const first = buttons[0]!;
    const last = buttons[buttons.length - 1]!;
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Escape" });
    expect(popup).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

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

    const dialog = screen.getByRole("dialog", { name: "Action Center" });
    expect(dialog).toBeVisible();
    expect(
      within(dialog).getByText("All quiet — no active runs or alerts"),
    ).toBeVisible();

    const closeButton = within(dialog).getByRole("button", {
      name: "Close Action Center",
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

    // All view shows both Needs you and In progress groups cleanly separated.
    const needsYouSection = screen.getByRole("region", {
      name: "Needs you",
    });
    expect(within(needsYouSection).getByText("Release Ops")).toBeVisible();
    expect(within(needsYouSection).getByText("Run failed")).toBeVisible();
    expect(within(needsYouSection).getByText("2 mentions")).toBeVisible();
    expect(within(needsYouSection).getByText("Design Crit")).toBeVisible();
    expect(within(needsYouSection).getByText("1 mention")).toBeVisible();

    // Live tab isolates active runs cleanly.
    fireEvent.click(screen.getByRole("tab", { name: /Live/ }));
    const activeSection = screen.getByRole("region", { name: "In progress" });
    expect(within(activeSection).getByText("Codex")).toBeVisible();
    expect(within(activeSection).getByText("Working")).toBeVisible();
    expect(
      within(activeSection).getByText("Ship the release checklist"),
    ).toBeVisible();
    const openCodex = within(activeSection).getByRole("link", {
      name: "Open chat Codex",
    });
    expect(openCodex).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/room-working/chat",
    );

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
      const backdrop = screen.getByTestId("action-center-backdrop");
      expect(backdrop).toHaveClass("z-50", "justify-start");
      expect(backdrop).toHaveAttribute("data-side", "left");
      const drawer = screen.getByTestId("action-center-drawer");
      expect(drawer).toHaveAttribute("data-side", "left");
      expect(drawer).toHaveClass("border-r");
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

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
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
    const needsYouRegion = await screen.findByRole("region", {
      name: "Needs you",
    });
    const decisionCard = within(needsYouRegion).getByTestId(
      "live-center-decision-dec-perm-1",
    );
    expect(within(decisionCard).getByText("Run shell command")).toBeVisible();
    const roomLink = within(decisionCard).getByRole("link", {
      name: "Open chat Release Ops",
    });
    expect(roomLink).toHaveAttribute(
      "href",
      `/t/${tenantId}/rooms/room-ops/chat?message=msg-dec-1`,
    );

    // Snooze preset button posts to snooze endpoint.
    fireEvent.click(
      within(decisionCard).getByRole("button", {
        name: "Snooze Run shell command · Release Ops",
      }),
    );
    fireEvent.click(
      within(decisionCard).getByRole("button", {
        name: "Snooze until 1 hour",
      }),
    );
    await waitFor(() =>
      expect(snoozeCalls).toEqual([
        { itemId: "dec-perm-1", itemKind: "decision" },
      ]),
    );

    // Inline Approve requires expanding the collapsed shell command and waiting
    // past the 500ms anti-misclick cooldown before submitting from the drawer.
    const allowOnceButton = within(decisionCard).getByRole("button", {
      name: "Allow once",
    });
    expect(allowOnceButton).toBeDisabled();
    fireEvent.click(
      within(decisionCard).getByRole("button", {
        name: "Expand to review full details",
      }),
    );
    expect(
      within(decisionCard).getByText("git push origin feat/test"),
    ).toBeInTheDocument();
    await waitFor(() => expect(allowOnceButton).toBeEnabled(), {
      timeout: 2000,
    });
    fireEvent.click(allowOnceButton);
    await waitFor(() =>
      expect(decidedCalls).toEqual([
        { decision: "approve", decisionId: "dec-perm-1" },
      ]),
    );

    // Blocked herdr-core terminal shows tail and supports inline reply.
    expect(within(needsYouRegion).getByText("Codex migration")).toBeVisible();
    expect(
      within(needsYouRegion).getByText("Run goose up? [y/N]"),
    ).toBeVisible();
    const replyInput = within(needsYouRegion).getByRole("textbox", {
      name: "Type a reply for this terminal…",
    });
    fireEvent.change(replyInput, { target: { value: "y" } });
    fireEvent.click(
      within(needsYouRegion).getByRole("button", { name: "Send reply" }),
    );
    await waitFor(() =>
      expect(terminalReplyCalls).toEqual([{ address: "term-1", text: "y" }]),
    );

    // Waiting group displays waiting Work Item, wait_reason, wake_source, PR link, and Resume button.
    const waitingRegion = await screen.findByRole("region", {
      name: "Waiting",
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
      within(waitingRegion).getByRole("button", {
        name: "Resume #42 · Wait for PR #402 CI",
      }),
    );
    await waitFor(() =>
      expect(resumeCalls).toEqual([
        { state: "in_progress", workItemId: "wi-wait-1" },
      ]),
    );

    // Needs you tab shows snoozed items section and supports one-click Unsnooze.
    fireEvent.click(screen.getByRole("tab", { name: /Needs you/ }));
    const snoozedRegion = await screen.findByRole("region", {
      name: "Snoozed items",
    });
    expect(within(snoozedRegion).getByText("Run build command")).toBeVisible();
    fireEvent.click(
      within(snoozedRegion).getByRole("button", {
        name: "Unsnooze Run build command · Release Ops",
      }),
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

    const needsYouSection = await screen.findByRole("region", {
      name: "Needs you",
    });
    expect(
      await within(needsYouSection).findByRole("link", {
        name: "Open chat Deploy checklist",
      }),
    ).toHaveAttribute(
      "href",
      `/t/${tenantId}/rooms/room-eng/chat?thread=msg-root-deploy&message=msg-dec-thread`,
    );

    const threadMentionLink = within(needsYouSection).getByRole("link", {
      name: "Open chat API review",
    });
    expect(threadMentionLink).toHaveAttribute(
      "href",
      `/t/${tenantId}/rooms/room-eng/chat?thread=msg-root-review`,
    );
    expect(within(needsYouSection).getByText("Run failed")).toBeVisible();
    expect(within(needsYouSection).getByText("2 mentions")).toBeVisible();

    fireEvent.click(
      within(needsYouSection).getByRole("button", {
        name: "Mark API review as read",
      }),
    );
    await waitFor(() =>
      expect(readStateCalls).toEqual([
        { roomId: "thread-review", throughRoomSeq: 9 },
      ]),
    );

    // Live tab aggregates active thread runs under their parent Room.
    fireEvent.click(screen.getByRole("tab", { name: /Live/ }));
    const activeSection = await screen.findByRole("region", {
      name: "In progress",
    });
    expect(within(activeSection).getByText("Engineering")).toBeVisible();
    const threadRunLink = within(activeSection).getByRole("link", {
      name: "Open chat Deploy checklist",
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

      const dialog = screen.getByRole("dialog", { name: "Action Center" });
      const refreshButton = within(dialog).getByRole("button", {
        name: "Refresh",
      });
      const closeButton = within(dialog).getByRole("button", {
        name: "Close Action Center",
      });
      const activeAllTab = within(dialog).getByRole("tab", {
        name: "All",
      });

      expect(closeButton).toHaveFocus();

      // Focus the first focusable element: Shift+Tab wraps to the last focusable element (active tab).
      refreshButton.focus();
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(activeAllTab).toHaveFocus();

      // Tab on the last focusable element wraps back to the first focusable element.
      fireEvent.keyDown(window, { key: "Tab" });
      expect(refreshButton).toHaveFocus();

      // Closing and unmounting restores focus to the trigger button.
      unmount();
      await waitFor(() => expect(trigger).toHaveFocus());
    } finally {
      trigger.remove();
    }
  });

  it("replaces CalmEmptyState with a dedicated error+Retry state when inbox fails to load and recovers on Retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;
    let shouldFail = true;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => {
        if (shouldFail) {
          return new Response(
            JSON.stringify({ message: "inbox unavailable" }),
            {
              headers: { "content-type": "application/json" },
              status: 503,
            },
          );
        }
        return makeSeededInbox(tenantId, ownerActorId);
      });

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

    // Must NOT simultaneously show the calm "All quiet" empty state on load failure.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load the Needs You inbox");
    expect(
      screen.queryByText("All quiet — no active runs or alerts"),
    ).not.toBeInTheDocument();

    // Needs you tab also shows the error state instead of calm empty state.
    fireEvent.click(screen.getByRole("tab", { name: /Needs you/ }));
    expect(
      screen.queryByText("Nothing needs you right now"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not load the Needs You inbox",
    );

    // Retry recovers cleanly and shows loaded items.
    shouldFail = false;
    fireEvent.click(
      within(screen.getByRole("alert")).getByRole("button", { name: "Retry" }),
    );
    expect(await screen.findByText("Run shell command")).toBeVisible();
  });

  it("dismisses SnoozePresetBar via Cancel, Escape (without closing drawer), and outside pointerdown, restoring focus to trigger", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;
    const onClose = vi.fn();
    const snoozeCalls: string[] = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () =>
        makeSeededInbox(tenantId, ownerActorId),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/inbox/needs-you/snooze",
        ({ body }) => {
          snoozeCalls.push((body as { item_id: string }).item_id);
          return {
            item_id: "dec-perm-1",
            item_kind: "decision",
            snoozed_until: "2026-12-05T09:00:00Z",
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
              onClose={onClose}
              rooms={[]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const decisionsRegion = await screen.findByRole("region", {
      name: "Needs you",
    });
    const decisionCard = within(decisionsRegion).getByTestId(
      "live-center-decision-dec-perm-1",
    );

    // 1. Open presets and dismiss via Cancel button; focus returns to trigger.
    fireEvent.click(
      within(decisionCard).getByRole("button", {
        name: "Snooze Run shell command · Release Ops",
      }),
    );
    expect(
      within(decisionCard).getByRole("button", {
        name: "Snooze until 1 hour",
      }),
    ).toHaveFocus();
    fireEvent.click(
      within(decisionCard).getByRole("button", { name: "Cancel" }),
    );
    expect(
      within(decisionCard).getByRole("button", {
        name: "Snooze Run shell command · Release Ops",
      }),
    ).toHaveFocus();

    // 2. Open presets and press Escape: closes ONLY the preset bar, NOT the drawer.
    fireEvent.click(
      within(decisionCard).getByRole("button", {
        name: "Snooze Run shell command · Release Ops",
      }),
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(
      within(decisionCard).queryByRole("button", { name: "Cancel" }),
    ).not.toBeInTheDocument();
    expect(
      within(decisionCard).getByRole("button", {
        name: "Snooze Run shell command · Release Ops",
      }),
    ).toHaveFocus();

    // 3. Open presets and dismiss via outside pointerdown.
    fireEvent.click(
      within(decisionCard).getByRole("button", {
        name: "Snooze Run shell command · Release Ops",
      }),
    );
    fireEvent.pointerDown(document.body);
    expect(
      within(decisionCard).queryByRole("button", { name: "Cancel" }),
    ).not.toBeInTheDocument();
    expect(snoozeCalls).toEqual([]);

    // 4. Subsequent Escape with no open preset bar closes the drawer.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("localizes block_kind, link.status, and wake_source, uses >=32px/coarse-40px touch classes, and renders delegated specialist badge on waiting Work Items", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;
    const seeded = makeSeededInbox(tenantId, ownerActorId);
    const coordinatorActor = {
      display_name: "Command Center",
      id: "actor-coordinator",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const specialistActor = {
      display_name: "Security Auditor",
      id: "actor-specialist",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    seeded.waiting_work_items[0]!.work_item = {
      ...seeded.waiting_work_items[0]!.work_item,
      assignees: [
        {
          actor: specialistActor,
          assigned_at: "2026-11-26T09:05:00Z",
          assigned_by: coordinatorActor,
        },
      ],
      created_by: coordinatorActor,
      kind: "task",
      wake_source: "quota_reset",
    };

    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      ...seeded,
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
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

    const needsYouRegion = await screen.findByRole("region", {
      name: "Needs you",
    });
    // Localized block_kind ("Permission", never raw lowercase "permission").
    expect(within(needsYouRegion).getByText("Permission")).toBeVisible();
    expect(within(needsYouRegion).queryByText("permission")).toBeNull();

    // Terminal row action controls use min-h-8 / coarse min-h-10 (never h-7).
    const terminalSnooze = within(needsYouRegion).getByRole("button", {
      name: "Snooze Codex migration",
    });
    expect(terminalSnooze.className).toContain("min-h-8");
    expect(terminalSnooze.className).toContain(
      "[@media(pointer:coarse)]:min-h-10",
    );
    expect(terminalSnooze.className).not.toContain("h-7");

    // Waiting group: localized link.status, localized wake_source, delegated specialist badge, and Resume action.
    const waitingRegion = await screen.findByRole("region", {
      name: "Waiting",
    });
    expect(within(waitingRegion).getByText("Checks pending")).toBeVisible();
    expect(within(waitingRegion).queryByText("checks_pending")).toBeNull();
    expect(within(waitingRegion).getByText("Quota reset")).toBeVisible();
    expect(within(waitingRegion).queryByText(/quota_reset/)).toBeNull();
    // Same-agent delegated specialist is deduplicated on Live Center rows while preserving attribution tooltip.
    expect(within(waitingRegion).getAllByText("Security Auditor")).toHaveLength(
      1,
    );
    expect(
      within(waitingRegion).queryByText("Executing Agent: Security Auditor"),
    ).toBeNull();
    expect(
      within(waitingRegion).getByTitle(
        "Delegated by Command Center to Security Auditor",
      ),
    ).toBeVisible();
    expect(
      within(waitingRegion).getByRole("button", {
        name: "Resume #42 · Wait for PR #402 CI",
      }),
    ).toBeInTheDocument();

    // Verify zh-CN localization as well.
    try {
      await setLanguage("zh-CN");
      view.rerender(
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

      expect(
        screen.getByText(zhCN.actionCenter.linkStatusChecksPending),
      ).toBeVisible();
      expect(
        screen.getByText(zhCN.actionCenter.wakeSourceQuotaReset),
      ).toBeVisible();
    } finally {
      await setLanguage("en");
    }
  });

  it("shows active runs in All view while keeping Needs you strictly separated with a jump to Live", () => {
    const runningRoom = makeRoom("room-working", { name: "Release Runner" });
    render(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={[]}
          onClose={vi.fn()}
          rooms={[runningRoom]}
          runningRoomIds={["room-working"]}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    // All view opens by default and surfaces active runs immediately under In progress.
    expect(screen.getByRole("tab", { name: /All/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const activeSection = screen.getByRole("region", { name: "In progress" });
    expect(within(activeSection).getByText("Release Runner")).toBeVisible();

    // Switching to Needs you keeps it strictly separated and offers a quick jump to Live.
    fireEvent.click(screen.getByRole("tab", { name: /Needs you/ }));
    expect(
      screen.queryByRole("region", { name: "In progress" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Nothing needs you right now")).toBeVisible();
    expect(
      screen.getByText("1 active run is working in the Running tab."),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "View Running" }));
    expect(screen.getByRole("tab", { name: /Live/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      within(screen.getByRole("region", { name: "In progress" })).getByText(
        "Release Runner",
      ),
    ).toBeVisible();
  });

  it("renders an accessible loading skeleton on All and Needs you instead of flashing calm empty state while loading", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolveInbox!: (payload: TeamHubNeedsYouInbox) => void;
    const inboxPromise = new Promise<TeamHubNeedsYouInbox>((resolve) => {
      resolveInbox = resolve;
    });
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => inboxPromise);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ActionCenterDrawer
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

    // All tab shows loading skeleton, never the calm empty state.
    const allSkeleton = screen.getByTestId("live-center-loading");
    expect(allSkeleton).toHaveAttribute("role", "status");
    expect(allSkeleton).toHaveAttribute("aria-busy", "true");
    expect(
      screen.queryByText("All quiet — no active runs or alerts"),
    ).not.toBeInTheDocument();

    // Needs you tab also shows loading skeleton while fetching.
    fireEvent.click(screen.getByRole("tab", { name: /Needs you/ }));
    expect(screen.getByTestId("live-center-loading")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(
      screen.queryByText("Nothing needs you right now"),
    ).not.toBeInTheDocument();

    // Resolving with empty inbox transitions cleanly to the calm empty state.
    resolveInbox({
      counts: { needs_you: 0, snoozed: 0, waiting: 0 },
      decisions: [],
      generated_at: "2026-12-04T10:00:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    });
    expect(
      await screen.findByText("Nothing needs you right now"),
    ).toBeVisible();
    expect(screen.queryByTestId("live-center-loading")).toBeNull();
  });

  it("provides direct Open terminal actions and navigation links for both room-bound and unbound blocked terminals", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;
    const seeded = makeSeededInbox(tenantId, ownerActorId);
    seeded.decisions = [];
    seeded.herdr_terminals = [
      seeded.herdr_terminals[0]!,
      {
        address: "term-unbound",
        app: "claude",
        block_kind: "question",
        block_reason: "Choose deploy target",
        computer_id: "comp-build-2",
        computer_name: "Linux Build Box",
        computer_online: true,
        cwd: "/srv/app",
        id: "comp-build-2/term-unbound",
        name: "deploy-cli",
        snoozed: false,
        status_ms: 1700000010,
        title: "Unbound deploy shell",
        turn: 1,
        updated_at: "2026-12-04T10:05:00Z",
      },
    ];
    seeded.counts.needs_you = 2;

    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      ...seeded,
    }));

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

    const terminalRegion = await screen.findByRole("region", {
      name: "Needs you",
    });

    // Room-bound terminal provides Open terminal button + Room Terminals tab link.
    expect(
      within(terminalRegion).getByRole("button", {
        name: "Open terminal Codex migration",
      }),
    ).toBeVisible();
    expect(
      within(terminalRegion).getByRole("link", { name: "Open Release Ops" }),
    ).toHaveAttribute(
      "href",
      `/t/${tenantId}/rooms/room-ops/chat?panel=terminals`,
    );

    // Unbound terminal provides Open terminal button + Computer Terminals link (never a dead row).
    expect(
      within(terminalRegion).getByRole("button", {
        name: "Open terminal Unbound deploy shell",
      }),
    ).toBeVisible();
    expect(
      within(terminalRegion).getByRole("link", {
        name: "Open computer Linux Build Box",
      }),
    ).toHaveAttribute(
      "href",
      `/t/${tenantId}/settings/computers?computer=comp-build-2&terminals=open`,
    );
  });

  it("supports Orca one-click numbered quick-reply on QuestionDecision inside Live Center and announces status", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;
    const submittedAnswers: unknown[] = [];
    let inboxState: TeamHubNeedsYouInbox = {
      counts: { needs_you: 1, snoozed: 0, waiting: 0 },
      decisions: [
        {
          card: {
            card_type: "personal_notice",
            decision_id: "dec-q-1",
            decision_owner: {
              display_name: "Jenny",
              id: ownerActorId,
              kind: "human",
            },
            intent: "decision_requested",
            kind: "question",
            question: {
              questions: [
                {
                  id: "env",
                  input: "radio",
                  options: [
                    { id: "staging", label: "Staging" },
                    { id: "prod", label: "Production" },
                  ],
                  prompt: "Deploy to which environment?",
                },
              ],
            },
            requester: {
              display_name: "Codex",
              id: "actor-codex",
              kind: "agent",
            },
            status: "pending",
            title: "Deploy target",
            version: 1,
          },
          created_at: "2026-12-04T10:00:00Z",
          decision_id: "dec-q-1",
          message_id: "msg-q-1",
          room_id: "room-ops",
          room_kind: "room",
          room_member_decision_allowed: false,
          room_name: "Release Ops",
          snoozed: false,
        },
      ],
      generated_at: "2026-12-04T10:05:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    };

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        ...inboxState,
      }))
      .on("POST", "/v0/decisions/{decisionId}", ({ body }) => {
        submittedAnswers.push(body);
        const matched = inboxState.decisions[0]!;
        inboxState = {
          ...inboxState,
          counts: { needs_you: 0, snoozed: 0, waiting: 0 },
          decisions: [],
        };
        return {
          author: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
            tenant_id: tenantId,
          },
          card: {
            ...matched.card,
            status: "answered",
            version: 2,
          },
          created_at: matched.created_at,
          id: matched.message_id,
          mentions: [],
          message_kind: "card",
          raw_message: "",
          room_id: matched.room_id,
          room_seq: 11,
          segments: [],
          tenant_id: tenantId,
        };
      });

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

    const stagingButton = await screen.findByRole("button", {
      name: /Staging/,
    });
    fireEvent.click(stagingButton);
    await waitFor(() => expect(submittedAnswers).toHaveLength(1));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Response sent.",
    );
  });

  it("renders tenant background runningTasks in the Live tab with one-click Stop, origin Room link, and inline Task details button", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const canceled: Array<{ roomId: string; taskId: string }> = [];
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-04T10:01:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on(
        "POST",
        "/v0/rooms/{roomId}/background-tasks/{taskId}/cancel",
        ({ params }) => {
          canceled.push({ roomId: params.roomId!, taskId: params.taskId! });
          return { status: "canceled", task_id: params.taskId! };
        },
      );

    const originRoom = makeRoom("room-origin", { name: "Release War Room" });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ActionCenterDrawer
              failedRoomIds={[]}
              initialTab="running"
              onClose={vi.fn()}
              rooms={[originRoom]}
              runningRoomIds={[]}
              runningTasks={[
                {
                  assignee_agent_id: "actor-builder",
                  assignee_name: "Build Specialist",
                  latest_summary: "Running Go race tests",
                  origin_room_id: originRoom.id,
                  started_at: new Date(Date.now() - 5 * 60_000).toISOString(),
                  status: "running",
                  task_id: "task-ac-1",
                  title: "Verify TeamHub API",
                  work_item_id: "task-ac-1",
                },
              ]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const bgSection = screen.getByRole("region", { name: "In progress" });
    expect(within(bgSection).getByText("Verify TeamHub API")).toBeVisible();
    expect(
      within(bgSection).getByText("Build Specialist · From Release War Room"),
    ).toBeVisible();
    expect(within(bgSection).getByText("Running Go race tests")).toBeVisible();
    expect(within(bgSection).getByText("Running · 5m")).toBeVisible();

    expect(
      within(bgSection).getByRole("link", {
        name: "Open chat Release War Room",
      }),
    ).toHaveAttribute(
      "href",
      `/t/${encodeURIComponent(tenantId)}/rooms/room-origin/chat`,
    );
    expect(
      within(bgSection).getByRole("button", { name: "Task details" }),
    ).toBeVisible();

    fireEvent.click(
      within(bgSection).getByRole("button", {
        name: "Stop background task Verify TeamHub API",
      }),
    );
    await waitFor(() =>
      expect(canceled).toEqual([
        { roomId: "room-origin", taskId: "task-ac-1" },
      ]),
    );
  });

  it("restores focus to the trigger button after closing with Escape under StrictMode", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <StrictMode>
          <MemoryRouter>
            <button onClick={() => setOpen(true)} type="button">
              Action Center
            </button>
            {open ? (
              <ActionCenterDrawer
                failedRoomIds={[]}
                onClose={() => setOpen(false)}
                rooms={[makeRoom("room-quiet")]}
                runningRoomIds={[]}
                tenantId="tenant-northstar"
              />
            ) : null}
          </MemoryRouter>
        </StrictMode>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Action Center" });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Action Center" });
    const closeButton = within(dialog).getByRole("button", {
      name: "Close Action Center",
    });
    expect(closeButton).toHaveFocus();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Action Center" })).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("does not steal focus when navigating to a room from inside the drawer", async () => {
    const runningRoom = makeRoom("room-working", { name: "Release Ops" });

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <MemoryRouter>
          <button onClick={() => setOpen(true)} type="button">
            Action Center
          </button>
          {open ? (
            <ActionCenterDrawer
              failedRoomIds={[]}
              onClose={() => setOpen(false)}
              rooms={[runningRoom]}
              runningRoomIds={["room-working"]}
              tenantId="tenant-northstar"
            />
          ) : null}
        </MemoryRouter>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Action Center" });
    trigger.focus();
    fireEvent.click(trigger);

    const openRoomLink = screen.getByRole("link", {
      name: "Open chat Release Ops",
    });
    openRoomLink.focus();
    fireEvent.click(openRoomLink);

    expect(screen.queryByRole("dialog", { name: "Action Center" })).toBeNull();
    await Promise.resolve();
    expect(trigger).not.toHaveFocus();
  });

  it("preserves focus on an external element when closing the drawer", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <MemoryRouter>
          <button onClick={() => setOpen(true)} type="button">
            Action Center
          </button>
          <button type="button">Other control</button>
          {open ? (
            <ActionCenterDrawer
              failedRoomIds={[]}
              onClose={() => setOpen(false)}
              rooms={[]}
              runningRoomIds={[]}
              tenantId="tenant-northstar"
            />
          ) : null}
        </MemoryRouter>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Action Center" });
    const otherControl = screen.getByRole("button", { name: "Other control" });
    trigger.focus();
    fireEvent.click(trigger);

    expect(
      screen.getByRole("button", { name: "Close Action Center" }),
    ).toHaveFocus();

    otherControl.focus();
    expect(otherControl).toHaveFocus();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Action Center" })).toBeNull();
    await Promise.resolve();
    expect(otherControl).toHaveFocus();
    expect(trigger).not.toHaveFocus();
  });

  it("preserves explicit focus moved by onClose without stealing it back", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <MemoryRouter>
          <button onClick={() => setOpen(true)} type="button">
            Action Center
          </button>
          <button id="next-target" type="button">
            Next target
          </button>
          {open ? (
            <ActionCenterDrawer
              failedRoomIds={[]}
              onClose={() => {
                setOpen(false);
                document.getElementById("next-target")?.focus();
              }}
              rooms={[]}
              runningRoomIds={[]}
              tenantId="tenant-northstar"
            />
          ) : null}
        </MemoryRouter>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Action Center" });
    const nextTarget = screen.getByRole("button", { name: "Next target" });
    trigger.focus();
    fireEvent.click(trigger);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Action Center" })).toBeNull();
    await Promise.resolve();
    expect(nextTarget).toHaveFocus();
    expect(trigger).not.toHaveFocus();
  });

  it("restores focus to the trigger button after closing via backdrop click", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <MemoryRouter>
          <button onClick={() => setOpen(true)} type="button">
            Action Center
          </button>
          {open ? (
            <ActionCenterDrawer
              failedRoomIds={[]}
              onClose={() => setOpen(false)}
              rooms={[]}
              runningRoomIds={[]}
              tenantId="tenant-northstar"
            />
          ) : null}
        </MemoryRouter>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Action Center" });
    trigger.focus();
    fireEvent.click(trigger);

    const closeButton = screen.getByRole("button", {
      name: "Close Action Center",
    });
    expect(closeButton).toHaveFocus();

    // Simulate clicking the unfocusable backdrop, which blurs the close button to body.
    closeButton.blur();
    expect(document.activeElement).toBe(document.body);
    const backdropOverlay = screen.getByTestId("action-center-backdrop")
      .firstElementChild as HTMLElement;
    fireEvent.click(backdropOverlay);

    expect(screen.queryByRole("dialog", { name: "Action Center" })).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("does not restore focus when the trigger unmounted before close", async () => {
    function Harness() {
      const [showTrigger, setShowTrigger] = useState(true);
      const [open, setOpen] = useState(false);
      return (
        <MemoryRouter>
          {showTrigger ? (
            <button onClick={() => setOpen(true)} type="button">
              Action Center
            </button>
          ) : null}
          <button onClick={() => setShowTrigger(false)} type="button">
            Hide trigger
          </button>
          {open ? (
            <ActionCenterDrawer
              failedRoomIds={[]}
              onClose={() => setOpen(false)}
              rooms={[]}
              runningRoomIds={[]}
              tenantId="tenant-northstar"
            />
          ) : null}
        </MemoryRouter>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Action Center" });
    trigger.focus();
    fireEvent.click(trigger);

    fireEvent.click(screen.getByRole("button", { name: "Hide trigger" }));
    fireEvent.keyDown(window, { key: "Escape" });

    expect(screen.queryByRole("dialog", { name: "Action Center" })).toBeNull();
    await Promise.resolve();
    expect(trigger.isConnected).toBe(false);
    expect(document.activeElement).not.toBe(trigger);
  });

  it("switches tabs when an external tabRequest arrives while already open and deduplicates task-covered active runs", () => {
    const originRoom = makeRoom("room-origin", { name: "Release Desk" });
    const otherRoom = makeRoom("room-other", { name: "General" });
    const task = {
      assignee_agent_id: "actor-builder",
      assignee_name: "Build Bot",
      origin_room_id: originRoom.id,
      started_at: new Date(Date.now() - 2 * 60_000).toISOString(),
      status: "running" as const,
      task_id: "task-dedup-1",
      title: "Build release",
      work_item_id: "task-dedup-1",
    };

    const { rerender } = render(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={["room-other"]}
          onClose={vi.fn()}
          rooms={[originRoom, otherRoom]}
          runningRoomIds={[originRoom.id]}
          runningTasks={[task]}
          tabRequest={{ seq: 1, tab: "needs-you" }}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole("tab", { name: /Needs you/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // Live tab count is 1 (originRoom is deduplicated because task-dedup-1 covers it).
    expect(screen.getByRole("tab", { name: /Live/ })).toHaveTextContent("1");

    // External request switches the already-open drawer directly to Live.
    rerender(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={["room-other"]}
          onClose={vi.fn()}
          rooms={[originRoom, otherRoom]}
          runningRoomIds={[originRoom.id]}
          runningTasks={[task]}
          tabRequest={{ seq: 2, tab: "running" }}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole("tab", { name: /Live/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const inProgressRegion = screen.getByRole("region", {
      name: "In progress",
    });
    expect(inProgressRegion).toBeVisible();
    expect(
      within(inProgressRegion).getByTestId(
        "live-center-running-task-task-dedup-1",
      ),
    ).toBeVisible();
    expect(
      within(inProgressRegion).queryByTestId(
        "live-center-active-room-room-origin",
      ),
    ).toBeNull();
  });

  it("renders a collapsible Recently completed group at the bottom of the Live tab", () => {
    const originRoom = makeRoom("room-origin", { name: "Design Ops" });
    render(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={[]}
          initialTab="running"
          onClose={vi.fn()}
          recentlyCompletedTasks={[
            {
              assigneeName: "UX Reviewer",
              completedAt: Date.now() - 90_000,
              originRoomId: originRoom.id,
              taskId: "task-done-1",
              title: "Audit Action Center",
              workItemId: "wi-done-1",
            },
          ]}
          rooms={[originRoom]}
          runningRoomIds={[]}
          runningTasks={[]}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    const section = screen.getByTestId("live-center-recently-completed");
    expect(section).toHaveTextContent("Recently completed");
    expect(section).toHaveTextContent("Audit Action Center");
    expect(section).toHaveTextContent("UX Reviewer");
    expect(
      within(section).getByRole("link", { name: "Open chat Design Ops" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/rooms/room-origin/chat");

    const toggle = within(section).getByRole("button", {
      name: /Recently completed/,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Audit Action Center")).toBeNull();
  });

  it("displays structured failure diagnostics, copy button, and direct View logs trigger for failed rooms", async () => {
    const brokenRoom = makeRoom("room-evolver", { name: "Linger Evolver" });
    const failedRun = {
      agent_actor_id: "actor-evolver",
      agent_display_name: "Linger Evolver",
      attempt_count: 2,
      event_ordinal: 6,
      failed_at: "2026-12-09T11:20:00Z",
      failure: {
        code: "model_service_error" as const,
        detail: "HTTP 502 upstream gateway timeout",
        runtime_type: "codex" as const,
        runtime_version: "0.170.0",
      },
      latest_activity: "Checking CI on PR #731",
      room_id: brokenRoom.id,
      run_id: "run-ac-failed-1",
      status_room_id: brokenRoom.id,
      visibility_kind: "background_proactive" as const,
    };
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <ActionCenterDrawer
          accountId="acc-1"
          failedRoomIds={[brokenRoom.id]}
          failedRoomsByRoomId={new Map([[brokenRoom.id, failedRun]])}
          onClose={onClose}
          rooms={[brokenRoom]}
          runningRoomIds={[]}
          runningTasks={[]}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    const diagnostics = screen.getByTestId("runtime-failure-diagnostics");
    expect(diagnostics).toHaveTextContent(
      "The model service had an error. Try again shortly.",
    );
    expect(diagnostics).toHaveTextContent(
      "codex 0.170.0 · model_service_error",
    );
    expect(diagnostics).toHaveTextContent("HTTP 502 upstream gateway timeout");
    expect(diagnostics).toHaveTextContent("Checking CI on PR #731");
    expect(diagnostics).toHaveTextContent("run-ac-failed-1");
    expect(diagnostics).toHaveTextContent("2 attempts");

    fireEvent.click(within(diagnostics).getByTestId("view-failure-logs"));
    expect(onClose).toHaveBeenCalledTimes(1);
    const tabs = readPanelTabState({
      accountId: "acc-1",
      roomId: brokenRoom.id,
      tenantId: "tenant-northstar",
    });
    const activeTab = tabs.activeTabId
      ? tabs.tabs[tabs.activeTabId]
      : undefined;
    expect(activeTab).toMatchObject({
      activityRoomId: brokenRoom.id,
      activityRunId: "run-ac-failed-1",
      actorId: "actor-evolver",
      kind: "agentActivity",
    });
  });

  it("supports WAI-ARIA ArrowLeft/ArrowRight/Home/End keyboard navigation and roving tabIndex on tabs", () => {
    render(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={[]}
          onClose={vi.fn()}
          rooms={[makeRoom("room-quiet")]}
          runningRoomIds={[]}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    const tabs = within(
      screen.getByRole("tablist", { name: "Inbox sections" }),
    ).getAllByRole("tab");
    expect(tabs).toHaveLength(5);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs[0]).toHaveAttribute("tabindex", "0");
    expect(tabs[1]).toHaveAttribute("tabindex", "-1");
    expect(tabs[2]).toHaveAttribute("tabindex", "-1");
    expect(tabs[3]).toHaveAttribute("tabindex", "-1");
    expect(tabs[4]).toHaveAttribute("tabindex", "-1");

    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(tabs[1]).toHaveFocus();
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    expect(tabs[1]).toHaveAttribute("tabindex", "0");
    expect(tabs[0]).toHaveAttribute("tabindex", "-1");

    fireEvent.keyDown(tabs[1]!, { key: "End" });
    expect(tabs[4]).toHaveFocus();
    expect(tabs[4]).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(tabs[4]!, { key: "ArrowRight" });
    expect(tabs[0]).toHaveFocus();
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(tabs[0]!, { key: "ArrowLeft" });
    expect(tabs[4]).toHaveFocus();
    expect(tabs[4]).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(tabs[4]!, { key: "Home" });
    expect(tabs[0]).toHaveFocus();
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
  });

  it("does not close the drawer on Escape while an inner or portaled menu or listbox is open", () => {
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

    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    try {
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      menu.remove();
    }

    const listbox = document.createElement("div");
    listbox.setAttribute("role", "listbox");
    document.body.appendChild(listbox);
    try {
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      listbox.remove();
    }

    // Once no popup is open, Escape closes the drawer.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders calm Town sentence-case section eyebrows without ALL-CAPS uppercase styling", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () =>
      makeSeededInbox(tenantId, ownerActorId),
    );
    const runningRoom = makeRoom("room-working", { name: "Release Runner" });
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
              recentlyCompletedTasks={[
                {
                  completedAt: Date.now() - 30_000,
                  originRoomId: runningRoom.id,
                  taskId: "task-done-eyebrow",
                  title: "Ship polish",
                  workItemId: "wi-done-eyebrow",
                },
              ]}
              rooms={[runningRoom]}
              runningRoomIds={[runningRoom.id]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const needsYouSection = await screen.findByRole("region", {
      name: "Needs you",
    });
    const needsYouHeader = within(needsYouSection).getByRole("button", {
      name: /Needs you/,
    });
    expect(needsYouHeader).not.toHaveClass("uppercase");
    expect(needsYouHeader).toHaveClass("font-medium");

    fireEvent.click(screen.getByRole("tab", { name: /Live/ }));
    const inProgressSection = screen.getByRole("region", {
      name: "In progress",
    });
    expect(inProgressSection.querySelector(".uppercase")).toBeNull();

    const recentSection = screen.getByTestId("live-center-recently-completed");
    expect(recentSection.querySelector(".uppercase")).toBeNull();
  });

  it("uses the defined --app-overlay scrim token and attaches action-center-backdrop clearance", () => {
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

    const backdrop = screen.getByTestId("action-center-backdrop");
    expect(backdrop).toHaveClass("action-center-backdrop");

    const scrim = screen.getByTestId("action-center-scrim");
    expect(scrim.className).toContain("bg-(--app-overlay)");
    expect(scrim.className).not.toContain("--app-backdrop");

    const drawer = screen.getByTestId("action-center-drawer");
    expect(drawer).toHaveClass("action-center-drawer-panel");
    expect(drawer).toHaveAttribute("data-desktop-no-drag", "");
  });
});

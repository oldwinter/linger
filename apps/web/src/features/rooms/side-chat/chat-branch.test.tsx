import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubChatBranchComparison } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { readRoomComposerDraft, writeRoomComposerDraft } from "../room-drafts";
import { CompareBranchDialog, CreateBranchDialog } from "./chat-branch";

const comparison = "/v0/rooms/{roomId}/side-chats/{sideChatId}/comparison";
const createPath = "/v0/rooms/{roomId}/side-chats";
const scope = { accountId: "alice", tenantId: "tenant_a", roomId: "main" };
const point = {
  id: "origin",
  author_kind: "human" as const,
  text: "Shared plan",
  created_at: "2026-12-18T00:00:00Z",
};
const routes: TeamHubChatBranchComparison = {
  tenant_id: scope.tenantId,
  account_id: scope.accountId,
  title: "Route B",
  context: [point],
  main: [{ ...point, id: "one", text: "Choose plan A" }],
  branch: [{ ...point, id: "two", text: "Choose plan B\n<iframe>" }],
};

function Host({ creating }: { creating: boolean }) {
  const { pathname, search } = useLocation();
  const [open, setOpen] = useState(true);
  const close = () => setOpen(false);
  return (
    <>
      <output>{pathname + search}</output>
      {open ? (
        creating ? (
          <CreateBranchDialog
            tenantId={scope.tenantId}
            roomId={scope.roomId}
            messageId={point.id}
            onClose={close}
          />
        ) : (
          <CompareBranchDialog
            accountId={scope.accountId}
            tenantId={scope.tenantId}
            branchId="side"
            messageId={point.id}
            parentId={scope.roomId}
            onClose={close}
          />
        )
      ) : null}
    </>
  );
}

function mount(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  creating = false,
) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={["/"]}>
          <Host creating={creating} />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("chat branches", () => {
  it("renders an empty branch when the comparison payload contains a null branch list", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", comparison, () => ({
      ...routes,
      branch: null as never,
    }));

    mount(runtime);

    expect(
      await screen.findByText("Continue this chat to see new messages here."),
    ).toBeVisible();
  });

  it("submits only the title and anchor, coalesces clicks and reuses a lost response key", async () => {
    const runtime = createTestTeamHubRuntime();
    const bodies: unknown[] = [];
    runtime.server.on("POST", createPath, ({ body }) => {
      bodies.push(body);
      return bodies.length === 1
        ? teamHubErrorResponse(503, "UNAVAILABLE")
        : { id: "side" };
    });
    mount(runtime, true);
    fireEvent.change(screen.getByLabelText("Branch name"), {
      target: { value: "  Route B  " },
    });
    const submit = screen.getByRole("button", { name: "Create branch" });
    fireEvent.click(submit);
    fireEvent.click(submit);
    await screen.findByRole("alert");
    expect(bodies).toEqual([
      {
        title: "Route B",
        forked_from_message_id: "origin",
        branch_request_id: expect.any(String),
      },
    ]);
    fireEvent.click(submit);
    await screen.findByText("/t/tenant_a/rooms/side/chat");
    expect(bodies).toEqual([bodies[0], bodies[0]]);
  });

  it("cancels without creating or sending", () => {
    const runtime = createTestTeamHubRuntime();
    mount(runtime, true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(runtime.server.requests).toHaveLength(0);
  });

  it("reopens at the saved source and links directly to the old message", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", comparison, () => ({ ...routes, branch: [] }));
    mount(runtime);
    await screen.findByText("Continue this chat to see new messages here.");
    fireEvent.click(
      screen.getByRole("button", { name: "Open original message" }),
    );
    await screen.findByText("/t/tenant_a/rooms/main/chat?message=origin");
  });

  it("diffs inert text and appends just the highlighted passage to the scoped draft after rechecking", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", comparison, () => routes);
    writeRoomComposerDraft(scope, {
      ...readRoomComposerDraft(scope),
      body: "Existing draft",
    });
    mount(runtime);
    const choose = await screen.findByRole("button", {
      name: "Choose excerpt",
    });
    expect(document.querySelector("mark")).not.toBeNull();
    expect(document.querySelector("iframe")).toBeNull();
    fireEvent.click(choose);
    const area = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(area).toHaveFocus();
    area.setSelectionRange(7, 13);
    const append = screen.getByRole("button", {
      name: "Add to original draft",
    });
    fireEvent.click(append);
    fireEvent.click(append);
    await screen.findByText("/t/tenant_a/rooms/main/chat");
    expect(readRoomComposerDraft(scope).body).toBe(
      "Existing draft\n\n[From branch “Route B”](/t/tenant_a/rooms/side/chat?message=two)\n> plan B",
    );
    expect(readRoomComposerDraft({ ...scope, accountId: "bob" }).body).toBe("");
    expect(runtime.server.requests.map((item) => item.method)).toEqual([
      "GET",
      "GET",
    ]);
  });

  it.each([403, 404])(
    "discards stale results on %s, with no draft write or send",
    async (status) => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", comparison, () => routes);
      mount(runtime);
      fireEvent.click(
        await screen.findByRole("button", { name: "Choose excerpt" }),
      );
      runtime.server.on("GET", comparison, () =>
        teamHubErrorResponse(status, "NOT_FOUND"),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Add to original draft" }),
      );
      await screen.findByRole("alert");
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(screen.queryByText("Route B")).toBeNull();
      expect(readRoomComposerDraft(scope).body).toBe("");
      runtime.server.on("GET", comparison, () => routes);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByRole("button", { name: "Choose excerpt" });
      expect(runtime.server.requests.every((req) => req.method === "GET")).toBe(
        true,
      );
    },
  );

  it("rejects an edited passage and leaves the original draft untouched", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", comparison, () => routes);
    mount(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Choose excerpt" }),
    );
    runtime.server.on("GET", comparison, () => ({
      ...routes,
      branch: [{ ...point, id: "two", text: "Revised route" }],
    }));
    fireEvent.click(
      screen.getByRole("button", { name: "Add to original draft" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That message changed",
    );
    expect(readRoomComposerDraft(scope).body).toBe("");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("preserves a full draft and allows retrying with a shorter passage", async () => {
    const runtime = createTestTeamHubRuntime();
    const body = "Existing draft";
    writeRoomComposerDraft(scope, { ...readRoomComposerDraft(scope), body });
    runtime.server.on("GET", comparison, () => ({
      ...routes,
      branch: [{ ...point, id: "two", text: "Plan B" + "x".repeat(49_990) }],
    }));
    mount(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Choose excerpt" }),
    );
    const append = screen.getByRole("button", {
      name: "Add to original draft",
    });
    fireEvent.click(append);
    await screen.findByRole("alert");
    expect(readRoomComposerDraft(scope).body).toBe(body);
    screen.getByRole<HTMLTextAreaElement>("textbox").setSelectionRange(0, 6);
    fireEvent.click(append);
    await screen.findByText("/t/tenant_a/rooms/main/chat");
    expect(readRoomComposerDraft(scope).body).toMatch(
      /^Existing draft\n\n.*\n> Plan B$/u,
    );
    expect(runtime.server.requests.every((item) => item.method === "GET")).toBe(
      true,
    );
  });

  it("does not write after cancelling a pending recheck", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", comparison, () => routes);
    mount(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Choose excerpt" }),
    );
    let finish!: (value: TeamHubChatBranchComparison) => void;
    const pending = new Promise<TeamHubChatBranchComparison>((resolve) => {
      finish = resolve;
    });
    const get = vi.fn(() => pending);
    runtime.server.on("GET", comparison, get);
    fireEvent.click(
      screen.getByRole("button", { name: "Add to original draft" }),
    );
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Back to comparison" }));
    finish(routes);
    await screen.findByRole("button", { name: "Choose excerpt" });
    expect(readRoomComposerDraft(scope).body).toBe("");
  });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentMemoryRevision,
  TeamHubAgentMemoryState,
  TeamHubAgentMemoryUpdateRequest,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { AgentMemoryPanel } from "./agent-memory-panel";
import { memoryConflicts } from "./agent-memory-review";

const path = "/v0/tenants/{tenantId}/agents/{agentId}/memory";
const first = "- Address: Lake Road";
const second = "- Address: Pine Lane <img src=x onerror=alert(1)>";
const state: TeamHubAgentMemoryState = {
  agent_actor_id: "actor-codex",
  revision: 2,
  memory: [first, second].join("\n"),
  summary: "",
  journal_months: [],
  reviews: [],
  review_facts: [
    {
      id: "a",
      topic: "Address",
      value_key: "lake",
      line: 0,
      section: "Delivery",
    },
    {
      id: "b",
      topic: "address",
      value_key: "pine",
      line: 1,
      section: "Delivery",
    },
  ],
};
const entry: TeamHubAgentMemoryRevision = {
  id: "rev2",
  revision: 2,
  source: "human_edit",
  note: "",
  before_memory: first,
  after_memory: state.memory,
  before_summary: "",
  after_summary: "",
  added_lines: 1,
  removed_lines: 0,
  created_at: "2026-12-15T08:00:00Z",
};

function setup(fail = false) {
  const runtime = createTestTeamHubRuntime();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const history = vi.fn(() => ({ items: [entry], has_more: false }));
  const put = vi.fn(({ body }: { body: unknown }) => {
    if (fail) {
      fail = false;
      return teamHubErrorResponse(409, "CONFLICT", "changed");
    }
    const req = body as TeamHubAgentMemoryUpdateRequest;
    return {
      state: {
        ...state,
        revision: 3,
        reviews: [{ ...req.review, id: "review-3" }],
      },
      revision_entry: entry,
    };
  });
  const undo = vi.fn(() => ({
    state: { ...state, revision: 4 },
    revision_entry: entry,
    skipped_conflicts: [],
  }));
  runtime.server.on("GET", path, () => state);
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/agents/{agentId}/memory/history",
    history,
  );
  runtime.server.on("PUT", path, put);
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/agents/{agentId}/memory/undo",
    undo,
  );
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentMemoryPanel
          agentActorId="actor-codex"
          tenantId="tenant-northstar"
          roomId="room-shared"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { history, put, undo };
}

afterEach(() => resetLanguageForTest());
describe("Agent memory review", () => {
  it("ignores equal values, unrelated fields, different sections, prose and reserved facts", () => {
    const [a, b] = state.review_facts!;
    for (const patch of [
      { topic: "Billing" },
      { section: "Work" },
      { value_key: "lake" },
      { topic: "" },
    ]) {
      expect(
        memoryConflicts(
          { ...state, review_facts: [a!, { ...b!, ...patch }] },
          [],
        ).conflicts,
      ).toHaveLength(0);
    }
    expect(
      memoryConflicts(
        {
          ...state,
          reviews: [{ id: "x", action: "defer", fact_ids: ["a", "b"] }],
        },
        [],
      ).available,
    ).toEqual([]);
    expect(memoryConflicts(state, [entry]).conflicts).toHaveLength(1);
  });

  it("loads evidence on demand, renders literal data, cancels, scopes to the current Room and undoes", async () => {
    const { history, put, undo } = setup();
    const expand = await screen.findByRole("button", {
      name: /Check conflicting memories/,
    });
    expect(history).not.toHaveBeenCalled();
    fireEvent.click(expand);
    await screen.findByText(/Manual edit · v2/);
    expect(screen.getByText(second, { selector: "bdi" })).toBeVisible();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Keep one"));
    expect(screen.getByText("Save decision")).toBeDisabled();
    fireEvent.click(screen.getByText("Cancel"));
    expect(put).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Use both by Room"));
    fireEvent.click(screen.getAllByRole("radio")[1]!);
    fireEvent.click(screen.getByText("Save decision"));
    await screen.findByText("Locked");
    expect(put.mock.calls[0]?.[0].body).toMatchObject({
      expected_revision: 2,
      review: { action: "scope", fact_ids: ["b", "a"], room_id: "room-shared" },
    });
    expect(screen.getByText("Only this Room")).toBeVisible();
    fireEvent.click(screen.getByText("Undo decision"));
    await screen.findByText("Decision undone.");
    expect(undo).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { expected_revision: 3, revision_id: "review-3" },
      }),
    );
    expect(screen.getByText("Keep one")).toBeVisible();
  });

  it("allows only distinct manual selections and resets the pair when the first changes", async () => {
    const { put } = setup();
    fireEvent.click(
      await screen.findByRole("button", { name: /Check conflicting memories/ }),
    );
    fireEvent.click(await screen.findByText("Compare two facts"));
    const left = screen.getByRole("combobox", { name: "First fact" });
    const right = screen.getByRole("combobox", { name: "Second fact" });
    expect(right).toBeDisabled();
    fireEvent.keyDown(left, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: first }));
    fireEvent.click(right);
    expect(await screen.findByRole("option", { name: first })).toBeDisabled();
    fireEvent.click(screen.getByRole("option", { name: second }));
    expect(right).toHaveTextContent(second);
    expect(screen.getAllByText("Keep one")).toHaveLength(2);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    fireEvent.click(left);
    fireEvent.click(await screen.findByRole("option", { name: second }));
    expect(right).toHaveTextContent("Choose a line");
    expect(screen.getAllByText("Keep one")).toHaveLength(1);
    expect(put).not.toHaveBeenCalled();
  });

  it("keeps a correction on failure and reloads stale state", async () => {
    const { put } = setup(true);
    fireEvent.click(
      await screen.findByRole("button", { name: /Check conflicting memories/ }),
    );
    fireEvent.click(await screen.findByText("Correct both"));
    const input = screen.getByLabelText("Replacement fact for this Agent");
    fireEvent.change(input, { target: { value: "Address: Cedar Way" } });
    fireEvent.click(screen.getByText("Save decision"));
    await screen.findByText("Reload latest");
    expect(input).toHaveValue("Address: Cedar Way");
    fireEvent.click(screen.getByText("Reload latest"));
    await waitFor(() => expect(screen.queryByText("Reload latest")).toBeNull());
    fireEvent.click(screen.getByText("Save decision"));
    await screen.findByText("Locked");
    expect(put.mock.calls[1]?.[0].body).toMatchObject({
      review: { action: "correct", correction: "Address: Cedar Way" },
    });
  });

  it("defers in Chinese without selecting a winner", async () => {
    await setLanguage("zh-CN");
    const { put } = setup();
    const m = zhCN.agentMemoryReview;
    fireEvent.click(await screen.findByText(m.title));
    fireEvent.click(await screen.findByText(m.defer));
    fireEvent.click(screen.getByText(m.apply));
    await screen.findByText(m.deferred);
    expect(put.mock.calls[0]?.[0].body).toMatchObject({
      review: { action: "defer", fact_ids: ["a", "b"] },
    });
  });
});

import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { WorkItemAcceptance } from "./work-item-acceptance";

type Review = components["schemas"]["WorkItemAcceptance"];
const path = "/v0/work-items/{workItemId}/acceptance";
const proof = {
  key: "proof-1",
  kind: "document",
  item_number: 9,
  label: "Test plan",
  reference: "doc-safe",
} as const;

function setup(initial: Partial<Review> = {}) {
  const runtime = createTestTeamHubRuntime();
  const actor = runtime.seed.identity.actors[0]!;
  const item: TeamHubWorkItem = {
    id: "parent",
    tenant_id: actor.tenant_id,
    title: "Release",
    description: "",
    created_by: actor,
    updated_by: actor,
    number: 9,
    kind: "issue",
    state: "open",
    priority: "medium",
    version: 3,
    created_at: "2026-12-18T08:00:00Z",
    updated_at: "2026-12-18T08:00:00Z",
    assigned_externally: false,
    assignees: [],
    explicit_access_grants: [],
    referenced_actors: [],
  };
  const review: Review = {
    rows: [],
    history: [],
    evidence: [],
    open_rework: false,
    item_version: 3,
    revision: 1,
    ...initial,
  };
  runtime.server.on("GET", path, () => review);
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <MemoryRouter>
      <QueryClientProvider client={cache}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WorkItemAcceptance item={item} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  expect(runtime.server.requestsTo("GET", path)).toHaveLength(0);
  fireEvent.click(screen.getByText("Acceptance checklist"));
  return runtime.server;
}

const click = async (name: string) =>
  fireEvent.click(await screen.findByRole("button", { name }));

describe("Work Item acceptance", () => {
  it("opts in on the first save and preserves the draft and replay key after a failure", async () => {
    const server = setup();
    const keys: (string | null)[] = [];
    const changes: unknown[] = [];
    server.on("POST", path, ({ body, request }) => {
      keys.push(request.headers.get("Idempotency-Key"));
      changes.push(body);
      if (keys.length === 1)
        return teamHubErrorResponse(503, "WORK_ITEMS_UNAVAILABLE");
      server.on("GET", path, () => ({
        rows: [{ id: "r", label: "Smoke test", status: "pending" }],
        history: [],
        evidence: [],
        revision: 2,
        item_version: 3,
        open_rework: false,
      }));
    });
    await click("Add criterion");
    const input = screen.getByRole("textbox", { name: "Expected outcome" });
    fireEvent.change(input, { target: { value: "Smoke test" } });
    await click("Save");
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(input).toHaveValue("Smoke test");
    await click("Save");
    await screen.findByText("Smoke test");
    expect(changes[0]).toEqual({
      action: "add",
      text: "Smoke test",
      revision: 1,
      item_version: 3,
    });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).toBe(keys[1]);
    expect(
      screen.getByRole("button", { name: "Mark passed: Smoke test" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Accept delivery" }),
    ).toBeDisabled();
  });

  it("previews only missing rows, cancels and deduplicates confirmed rework", async () => {
    const server = setup({
      rows: [
        { id: "a", label: "Build", status: "passed", evidence_key: "proof-1" },
        {
          id: "b",
          label: "Coverage",
          status: "missing",
          note: "Add edge cases",
        },
      ],
      evidence: [proof],
      agent_id: "agent-1",
      agent_name: "Review helper",
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let change: unknown;
    server.on("POST", path, ({ body }) => {
      change = body;
      return gate;
    });
    await click("Request rework");
    const preview = screen
      .getByText(/Assign these gaps to Review helper/)
      .closest("form")!;
    expect(within(preview).getByText("Add edge cases")).toBeTruthy();
    expect(within(preview).queryByText("Build")).toBeNull();
    await click("Cancel");
    expect(server.requestsTo("POST", path)).toHaveLength(0);
    await click("Request rework");
    const confirm = screen.getByRole("button", { name: "Confirm rework" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(change).toEqual({
        action: "rework",
        confirmed: true,
        revision: 1,
        item_version: 3,
        agent_id: "agent-1",
      }),
    );
    expect(server.requestsTo("POST", path)).toHaveLength(1);
    release();
    await waitFor(() => expect(server.requestsTo("GET", path)).toHaveLength(2));
  });

  it("never opens untrusted references or accepts lost evidence", async () => {
    const server = setup({
      rows: [
        { id: "a", label: "Build", status: "pending", evidence_key: "lost" },
      ],
      evidence: [
        {
          key: "unsafe",
          kind: "deliverable",
          item_number: 9,
          label: "Build link",
          reference: "javascript:alert(1)",
        },
        proof,
      ],
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "no longer available",
    );
    await click("Replace evidence for Build");
    const picker = screen.getByRole("radio", { name: /Build link/ });
    fireEvent.click(picker);
    expect(screen.getByText("javascript:alert(1)").closest("a")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /Test plan/ }));
    expect(screen.getByRole("link", { name: "Open document" })).toHaveAttribute(
      "href",
      expect.stringContaining("/documents/doc-safe"),
    );
    fireEvent.keyDown(picker, { key: "Escape" });
    expect(server.requestsTo("POST", path)).toHaveLength(0);
    expect(
      screen.getByRole("button", { name: "Accept delivery" }),
    ).toBeDisabled();
  });

  it("requires confirmation for final acceptance and explains a stale decision", async () => {
    const server = setup({
      rows: [
        {
          id: "a",
          label: "Proof",
          status: "passed",
          evidence_key: proof.key,
          rework_id: "child",
        },
      ],
      evidence: [proof],
    });
    server.on("POST", path, () =>
      teamHubErrorResponse(409, "WORK_ITEM_CONFLICT"),
    );
    await click("Accept delivery");
    expect(server.requestsTo("POST", path)).toHaveLength(0);
    await click("Cancel");
    expect(server.requestsTo("POST", path)).toHaveLength(0);
    await click("Accept delivery");
    await click("Accept and complete");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Refresh before trying again",
    );
    const [request] = server.requestsTo("POST", path);
    expect(await request!.clone().json()).toEqual({
      action: "accept",
      confirmed: true,
      revision: 1,
      item_version: 3,
    });
    expect(
      screen.getByRole("link", { name: "Open rework task" }),
    ).toHaveAttribute("href", expect.stringContaining("/work-items/child"));
  });
});

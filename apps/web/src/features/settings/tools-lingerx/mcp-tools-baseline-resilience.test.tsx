// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { McpToolsBaselineReviewSection } from "./mcp-tools-baseline-review-section";

const baselines =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines";
const approve = `${baselines}/approve` as const;
const reject = `${baselines}/reject` as const;
const respond = "/v0/decisions/{decisionId}";
const computer = {
  computer_id: "studio",
  display_name: "Studio laptop",
  status: "online",
};
const server = {
  server_id: "library",
  server_key: "srv-library",
  display_name: "Research library",
  pending_digest: "sha256:library",
  diff: { added: [{ name: "search_notes", risk_level: "low" }] },
};
const confirmation = {
  decision_id: "decision",
  room_id: "room",
  message_id: "message",
  card_version: 1,
  expected_digest: server.pending_digest,
  server_key: server.server_key,
  cli_action_confirmation: {
    action_code: "mcp.tools_baseline.approve",
    action_digest: "e".repeat(64),
    domain: "mcp",
    risk_level: "critical",
    frozen_diff: [{ field: "added_tools", after: "search_notes" }],
  },
};

function renderReview(pending: unknown[] = [server]) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
    items: [computer],
  }));
  runtime.server.on("GET", baselines, () => ({
    computer_id: computer.computer_id,
    online: true,
    approved: [null],
    baselines: [null],
    pending,
  }));
  runtime.server.on("POST", approve, () => confirmation);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <McpToolsBaselineReviewSection tenantId="demo" />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return runtime.server;
}

function doubleClick(button: HTMLElement) {
  act(() => {
    button.click();
    button.click();
  });
}

describe("MCP baseline review", () => {
  it("keeps a null diff and usable tools beside malformed rows", async () => {
    renderReview([
      null,
      false,
      { ...server, server_id: null },
      { ...server, server_key: " " },
      { ...server, pending_digest: 12 },
      {
        server_id: "srv-null",
        server_key: "srv-null",
        server_label: "Null Diff Server",
        pending_digest: "sha256:null",
        diff: null,
      },
      {
        ...server,
        diff: {
          added: [null, {}, { name: 5 }, ...server.diff.added],
          modified: null,
          removed: [null],
        },
      },
    ]);
    expect(await screen.findByText("Null Diff Server")).toBeVisible();
    expect(screen.getByText("2 servers awaiting review")).toBeVisible();
    expect(
      screen.getByTestId("mcp-baseline-summary-srv-null"),
    ).toHaveTextContent("Tool definitions changed");
    expect(
      screen.getByTestId("mcp-baseline-summary-library"),
    ).toHaveTextContent("1 added");
    expect(screen.getByText("search_notes")).toBeVisible();
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-library"));
    expect(await screen.findByRole("dialog")).toBeVisible();
  });

  it("ignores malformed tool fields and frozen confirmation entries", async () => {
    const api = renderReview([
      {
        ...server,
        display_name: {},
        diff: {
          added: {},
          modified: [
            null,
            {
              name: "search_notes",
              risk_level: "high",
              risk_reasons: {},
              change_kinds: [null, {}, "description_changed"],
              before_summary: 42,
              after_summary: {},
            },
          ],
        },
      },
    ]);
    api.on("POST", approve, () => ({
      ...confirmation,
      cli_action_confirmation: {
        ...confirmation.cli_action_confirmation,
        risk_level: null,
        risk_flags: {},
        frozen_diff: [
          null,
          { field: 1 },
          ...confirmation.cli_action_confirmation.frozen_diff,
        ],
      },
    }));
    expect(await screen.findByText("search_notes")).toBeVisible();
    expect(screen.getByText("library")).toBeVisible();
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-library"));
    expect(await screen.findByRole("dialog")).toHaveTextContent("search_notes");
  });

  it("submits approval once per tick and permits retry after failure", async () => {
    const api = renderReview();
    let attempts = 0;
    api.on("POST", approve, () => {
      attempts++;
      return attempts === 1
        ? teamHubErrorResponse(500, "INTERNAL_ERROR")
        : confirmation;
    });
    const button = await screen.findByTestId("mcp-baseline-approve-library");
    doubleClick(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not update",
    );
    expect(api.requestsTo("POST", approve)).toHaveLength(1);
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByRole("dialog")).toBeVisible();
    expect(api.requestsTo("POST", approve)).toHaveLength(2);
  });

  it("submits one rejection for two clicks", async () => {
    const api = renderReview();
    api.on("POST", reject, () => ({
      online: true,
      pending: [{ ...server, rejected: true }],
    }));
    doubleClick(await screen.findByTestId("mcp-baseline-reject-library"));
    expect(await screen.findByText("Kept blocked")).toBeVisible();
    expect(api.requestsTo("POST", reject)).toHaveLength(1);
  });

  it("blocks opposing actions until a failed decision settles", async () => {
    const api = renderReview();
    const trust = await screen.findByTestId("mcp-baseline-approve-library");
    const block = screen.getByTestId("mcp-baseline-reject-library");
    act(() => {
      trust.click();
      block.click();
    });
    const confirm = await screen.findByRole("button", {
      name: "Confirm and trust",
    });
    expect(api.requestsTo("POST", reject)).toHaveLength(0);
    const cancel = screen.getByRole("button", { name: "Cancel" });
    api.on("POST", respond, () => teamHubErrorResponse(500, "INTERNAL_ERROR"));
    act(() => {
      confirm.click();
      cancel.click();
    });
    expect(
      await screen.findByText(/Could not update tool trust/),
    ).toBeVisible();
    expect(api.requestsTo("POST", respond)).toHaveLength(1);
    api.on("POST", respond, () => ({ card: { status: "denied" } }));
    await waitFor(() => expect(cancel).toBeEnabled());
    fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.requestsTo("POST", respond)).toHaveLength(2);
  });

  it("sanitizes the inventory returned by rejection", async () => {
    const api = renderReview();
    api.on("POST", reject, () => ({
      online: true,
      pending: [null, { ...server, rejected: true, diff: null }],
    }));
    fireEvent.click(await screen.findByTestId("mcp-baseline-reject-library"));
    expect(await screen.findByText("Kept blocked")).toBeVisible();
    expect(api.requestsTo("POST", reject)).toHaveLength(1);
  });

  it.each([
    ["Confirm and trust", "approve", "succeeded"],
    ["Cancel", "deny", "denied"],
  ])("responds once to two clicks on %s", async (label, decision, status) => {
    const api = renderReview();
    api.on("POST", respond, () => ({ card: { status } }));
    fireEvent.click(await screen.findByTestId("mcp-baseline-approve-library"));
    doubleClick(await screen.findByRole("button", { name: label }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const requests = api.requestsTo("POST", respond);
    expect(requests).toHaveLength(1);
    expect(await requests[0]!.json()).toMatchObject({ decision });
  });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWikiProposal } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WikiProposalsPanel } from "./wiki-proposals-panel";

function makeProposal(
  overrides: Partial<TeamHubWikiProposal> = {},
): TeamHubWikiProposal {
  return {
    content: "Adopt River on PostgreSQL for durable background jobs.",
    created_at: "2026-12-13T01:00:00Z",
    decision_note: "",
    id: "wprop_1",
    kind: "add_adr",
    owner_actor_id: "actor_jenny",
    page_key: "adrs/river-queue",
    proposer_actor_id: "actor_arch",
    proposer_display_name: "Architecture Bot",
    source_refs: ["PR #789", "document://doc_1"],
    status: "pending",
    target_section: "Decision",
    tenant_id: "tenant-northstar",
    title: "Use River for background queues",
    updated_at: "2026-12-13T01:00:00Z",
    ...overrides,
  };
}

function renderPanel(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  pageHrefs?: Map<string, string>,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiProposalsPanel
            pageHrefs={pageHrefs}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("WikiProposalsPanel", () => {
  it("renders nothing when no pending proposals exist", async () => {
    const runtime = createTestTeamHubRuntime();
    renderPanel(runtime);
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Pending Agent Wiki proposals" }),
      ).toBeNull();
    });
  });

  it("displays pending proposals and merges on Accept & merge", async () => {
    const runtime = createTestTeamHubRuntime();
    let pending: TeamHubWikiProposal[] = [makeProposal()];
    const decisionBodies: unknown[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => ({
        items: pending,
        pending_count: pending.length,
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/proposals/{proposalId}/decision",
      ({ body }) => {
        decisionBodies.push(body);
        const decided: TeamHubWikiProposal = {
          ...pending[0]!,
          merged_annotation_id: "wanno_99",
          status: "accepted",
        };
        pending = [];
        return {
          proposal: decided,
          refresh_queued: true,
        };
      },
    );

    renderPanel(
      runtime,
      new Map([["adrs/river-queue", "/t/tenant-northstar/documents/doc-adr"]]),
    );

    expect(
      await screen.findByText("Use River for background queues"),
    ).toBeVisible();
    expect(screen.getByText("Proposed by Architecture Bot")).toBeVisible();
    expect(screen.getByText(/PR #789, document:\/\/doc_1/)).toBeVisible();
    expect(
      screen.getByRole("link", { name: "adrs/river-queue" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/documents/doc-adr");

    fireEvent.click(screen.getByRole("button", { name: "Accept & merge" }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      'Merged "Use River for background queues" into Wiki curation and queued an incremental refresh.',
    );
    expect(decisionBodies).toEqual([{ decision: "accept" }]);
  });

  it("records Reject decision without queueing a refresh", async () => {
    const runtime = createTestTeamHubRuntime();
    let pending: TeamHubWikiProposal[] = [
      makeProposal({
        id: "wprop_2",
        kind: "correction",
        title: "Outdated port",
      }),
    ];
    const decisionBodies: unknown[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => ({
        items: pending,
        pending_count: pending.length,
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/proposals/{proposalId}/decision",
      ({ body }) => {
        decisionBodies.push(body);
        const decided: TeamHubWikiProposal = {
          ...pending[0]!,
          status: "rejected",
        };
        pending = [];
        return {
          proposal: decided,
          refresh_queued: false,
        };
      },
    );

    renderPanel(runtime);

    expect(await screen.findByText("Outdated port")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      'Rejected proposal "Outdated port".',
    );
    expect(decisionBodies).toEqual([{ decision: "reject" }]);
  });
});

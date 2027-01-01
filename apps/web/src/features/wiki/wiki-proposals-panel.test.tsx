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
import type {
  TeamHubWikiProposal,
  TeamHubWikiProposalKind,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  WikiProposalsPanel,
  wikiProposalsQueryOptions,
} from "./wiki-proposals-panel";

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
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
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
  it("counts and renders the valid proposal beside a null item", async () => {
    const runtime = createTestTeamHubRuntime();
    const proposal = makeProposal();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => ({
        items: [null, proposal],
        pending_count: 2,
      }),
    );
    renderPanel(runtime);
    expect(await screen.findByText(proposal.title)).toBeVisible();
    expect(screen.getByText("1")).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("hides an all-null pending list after loading", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => ({
        items: [null],
        pending_count: 1,
      }),
    );
    const queryClient = new QueryClient();
    await queryClient.fetchQuery(
      wikiProposalsQueryOptions(runtime.client, "tenant-northstar"),
    );
    const { container } = renderPanel(runtime, undefined, queryClient);
    expect(container).toBeEmptyDOMElement();
  });

  it("skips unusable identities and tolerates malformed optional fields", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => ({
        items: [
          false,
          "proposal",
          {},
          { id: " ", page_key: "missing-id" },
          { id: "missing-page", page_key: 23 },
          {
            ...makeProposal(),
            title: {},
            content: [],
            status: {},
            source_refs: [null, {}, "Notes"],
          },
        ],
      }),
    );
    renderPanel(runtime);
    expect(await screen.findByText("adrs/river-queue")).toBeVisible();
    expect(screen.getByText("Notes")).toBeVisible();
    expect(screen.getByText("1")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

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
    expect(screen.getByText("Update page")).toBeVisible();
    expect(screen.getByText("Proposed by Architecture Bot")).toBeVisible();
    expect(screen.getByText(/PR #789/)).toBeVisible();
    expect(
      screen.getByRole("link", { name: "adrs/river-queue" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/documents/doc-adr");
    expect(
      screen.getByRole("link", { name: "document://doc_1" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/documents/doc_1");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Accept proposal: Use River for background queues",
      }),
    );

    expect(await screen.findByRole("status")).toHaveTextContent(
      'Merged "Use River for background queues" into Wiki curation and queued an incremental refresh.',
    );
    expect(decisionBodies).toEqual([{ decision: "accept" }]);
  });

  it("records Reject decision with optional decision note without queueing a refresh", async () => {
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
    expect(screen.getByText("New page")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Add decision note for Outdated port",
      }),
    );
    fireEvent.change(screen.getByLabelText("Decision note (optional)"), {
      target: { value: "Port 8080 is still active" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Reject proposal: Outdated port" }),
    );

    expect(await screen.findByRole("status")).toHaveTextContent(
      'Rejected proposal "Outdated port".',
    );
    expect(decisionBodies).toEqual([
      { decision: "reject", decision_note: "Port 8080 is still active" },
    ]);
  });

  it("handles unknown proposal kinds and missing optional fields without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => ({
        items: [
          makeProposal({
            id: "wprop_unknown",
            kind: "future_kind" as unknown as TeamHubWikiProposalKind,
            proposer_actor_id: "actor_secret_internal_123",
            proposer_display_name: "",
            source_refs: null as unknown as string[],
            title: "Forward-compatible proposal",
          }),
        ],
        pending_count: 1,
      }),
    );

    renderPanel(runtime);

    expect(
      await screen.findByText("Forward-compatible proposal"),
    ).toBeVisible();
    expect(screen.getByText("Proposal")).toBeVisible();
    expect(screen.getByText("Proposed by Agent")).toBeVisible();
    expect(screen.queryByText(/actor_secret_internal_123/)).toBeNull();
  });

  it("locks each proposal independently during concurrent approvals and prevents duplicate POSTs", async () => {
    const runtime = createTestTeamHubRuntime();
    let pending: TeamHubWikiProposal[] = [
      makeProposal({ id: "wprop_1", title: "Proposal One" }),
      makeProposal({ id: "wprop_2", title: "Proposal Two" }),
    ];
    let resolveFirst!: (val: unknown) => void;
    let resolveSecond!: (val: unknown) => void;
    const postCounts: Record<string, number> = { wprop_1: 0, wprop_2: 0 };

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
      async ({ params }) => {
        const proposalId = params.proposalId as string;
        postCounts[proposalId] = (postCounts[proposalId] ?? 0) + 1;
        await new Promise((resolve) => {
          if (proposalId === "wprop_1") resolveFirst = resolve;
          else resolveSecond = resolve;
        });
        const matched = pending.find((p) => p.id === proposalId)!;
        pending = pending.filter((p) => p.id !== proposalId);
        return {
          proposal: { ...matched, status: "accepted" },
          refresh_queued: true,
        };
      },
    );

    renderPanel(runtime);

    const row1 = (await screen.findByText("Proposal One")).closest("li")!;
    const row2 = screen.getByText("Proposal Two").closest("li")!;
    const accept1 = within(row1).getByRole("button", {
      name: "Accept proposal: Proposal One",
    });
    const accept2 = within(row2).getByRole("button", {
      name: "Accept proposal: Proposal Two",
    });

    fireEvent.click(accept1);
    await waitFor(() => expect(accept1).toBeDisabled());

    // Clicking accept on Proposal Two must NOT unlock Proposal One.
    fireEvent.click(accept2);
    await waitFor(() => expect(accept2).toBeDisabled());
    expect(accept1).toBeDisabled();

    // Attempting to click Proposal One again while in-flight must not fire a second POST.
    fireEvent.click(accept1);
    expect(postCounts.wprop_1).toBe(1);
    expect(postCounts.wprop_2).toBe(1);

    resolveFirst(undefined);
    resolveSecond(undefined);

    await waitFor(() => {
      expect(screen.queryByText("Proposal One")).toBeNull();
      expect(screen.queryByText("Proposal Two")).toBeNull();
    });
    expect(postCounts.wprop_1).toBe(1);
    expect(postCounts.wprop_2).toBe(1);
  });

  it("refreshes the list and shows localized text on 409 conflict without leaking raw backend English", async () => {
    const runtime = createTestTeamHubRuntime();
    let getCount = 0;
    let pending: TeamHubWikiProposal[] = [
      makeProposal({ id: "wprop_conflict", title: "Already decided" }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => {
        getCount += 1;
        return {
          items: pending,
          pending_count: pending.length,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/proposals/{proposalId}/decision",
      () => {
        pending = [];
        return teamHubErrorResponse(
          409,
          "CONFLICT",
          "Personal Wiki proposal cannot be decided in its current state",
        );
      },
    );

    renderPanel(runtime);

    expect(await screen.findByText("Already decided")).toBeVisible();
    const initialGetCount = getCount;
    fireEvent.click(
      screen.getByRole("button", { name: "Accept proposal: Already decided" }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "This proposal was already decided elsewhere. The list has been refreshed.",
    );
    expect(alert).not.toHaveTextContent(
      "Personal Wiki proposal cannot be decided in its current state",
    );
    await waitFor(() => {
      expect(getCount).toBeGreaterThan(initialGetCount);
      expect(screen.queryByText("Already decided")).toBeNull();
    });
  });

  it("shows a distinct localized error when annotation limit is reached", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => ({
        items: [makeProposal({ id: "wprop_limit", title: "Limit proposal" })],
        pending_count: 1,
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/proposals/{proposalId}/decision",
      () =>
        teamHubErrorResponse(
          409,
          "ANNOTATION_LIMIT_REACHED",
          "Personal Wiki annotation limit reached",
        ),
    );

    renderPanel(runtime);

    expect(await screen.findByText("Limit proposal")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Accept proposal: Limit proposal" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Annotation limit reached. Remove an old pinned fact or correction before accepting more proposals.",
    );
  });

  it("renders a retryable alert when initial proposals fetch fails", async () => {
    const runtime = createTestTeamHubRuntime();
    let shouldFail = true;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => {
        if (shouldFail) {
          return teamHubErrorResponse(500, "INTERNAL", "database down");
        }
        return {
          items: [makeProposal({ id: "wprop_recovered", title: "Recovered" })],
          pending_count: 1,
        };
      },
    );

    renderPanel(runtime);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load pending Agent Wiki proposals.",
    );
    shouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Recovered")).toBeVisible();
  });

  it("wraps extreme unbroken page keys and escapes HTML payloads in Markdown previews", async () => {
    const runtime = createTestTeamHubRuntime();
    const longPageKey = `projects/${"verylongsegmentwithoutspaces".repeat(8)}`;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      () => ({
        items: [
          makeProposal({
            content:
              "## Decision Summary\n\n- Use `river_job` table\n- Avoid <img src=x onerror=alert(1)>",
            id: "wprop_long",
            page_key: longPageKey,
            source_refs: ["https://github.com/oldwinter/linger/pull/933"],
            target_section: "A".repeat(120),
            title: "Overflow and Markdown safety",
          }),
        ],
        pending_count: 1,
      }),
    );

    const { container } = renderPanel(runtime);

    expect(
      await screen.findByText("Overflow and Markdown safety"),
    ).toBeVisible();
    expect(screen.getByText("Decision Summary")).toBeVisible();
    expect(screen.getByText("river_job").tagName).toBe("CODE");
    // HTML / XSS payload must stay escaped text with zero injected <img> elements.
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(/<img src=x onerror=alert\(1\)>/)).toBeVisible();
    // External citation link is clickable and safe.
    expect(
      screen.getByRole("link", {
        name: "https://github.com/oldwinter/linger/pull/933",
      }),
    ).toHaveAttribute("rel", "noopener noreferrer");

    // Target page label stays outside <code>, and <code> applies wrap classes.
    expect(screen.getByText("Target page:")).toBeVisible();
    const codeEl = screen.getByText(longPageKey);
    expect(codeEl.tagName).toBe("CODE");
    expect(codeEl.className).toContain("break-all");
    expect(codeEl.className).toContain("[overflow-wrap:anywhere]");
    const card = codeEl.closest("li")!;
    expect(card.className).toContain("min-w-0");
    expect(card.className).toContain("overflow-hidden");
  });

  it("collapses large pending queues past 5 items and supports history tabs", async () => {
    const runtime = createTestTeamHubRuntime();
    const pendingItems = Array.from({ length: 7 }, (_, idx) =>
      makeProposal({ id: `wprop_${idx + 1}`, title: `Queue Item ${idx + 1}` }),
    );
    const acceptedItems = [
      makeProposal({
        decision_note: "Verified in architecture review",
        id: "wprop_acc_1",
        status: "accepted",
        title: "Merged ADR History",
      }),
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      ({ query }) => {
        const status = query.get("status");
        if (status === "accepted") {
          return { items: acceptedItems, pending_count: pendingItems.length };
        }
        return { items: pendingItems, pending_count: pendingItems.length };
      },
    );

    renderPanel(runtime);

    expect(await screen.findByText("Queue Item 1")).toBeVisible();
    expect(screen.getByText("Queue Item 5")).toBeVisible();
    expect(screen.queryByText("Queue Item 6")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show all 7" }));
    expect(screen.getByText("Queue Item 7")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Accepted" }));
    expect(await screen.findByText("Merged ADR History")).toBeVisible();
    expect(screen.getByText("Verified in architecture review")).toBeVisible();
  });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { IntroductionPage } from "./introduction-page";
import { WikiCollectionPage } from "./wiki-collection-page";
import { WikiCurationPanel } from "./wiki-curation-panel";
import { WikiProposalsPanel } from "./wiki-proposals-panel";
import {
  serveWikiDocuments,
  serveWikiStatus,
  wikiDocument,
  wikiStatus,
} from "./wiki.test-support";
import { wikiMessages as m } from "./wiki.messages";
import { wikiSubpagesMessages as sm } from "./wiki-subpages.messages";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function createClient() {
  return new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
}

describe("Wiki domain cross-tenant and cross-entity state isolation", () => {
  it("IntroductionPage resets lead, conflict, and kept state on tenant switch and discards late save", async () => {
    const runtime = createTestTeamHubRuntime();
    const putGate = deferred<Response>();
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/me/pocket-notes/today",
      async () => await putGate.promise,
    );

    const router = createMemoryRouter(
      [
        {
          element: <IntroductionPage />,
          path: "/t/:tenantId/library/introduction",
        },
      ],
      { initialEntries: ["/t/tenant-a/library/introduction"] },
    );

    render(
      <QueryClientProvider client={createClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const workLead = await screen.findByRole("button", {
      name: translate(sm.leadWork),
    });
    fireEvent.click(workLead);
    expect(workLead).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(
      screen.getByRole("button", { name: translate(sm.leaveOnTodaysNote) }),
    );

    await act(async () => {
      await router.navigate("/t/tenant-b/library/introduction");
    });

    // Lead resets to default ("person") on Tenant B.
    const personLead = await screen.findByRole("button", {
      name: translate(sm.leadPerson),
    });
    expect(personLead).toHaveAttribute("aria-pressed", "true");

    // Late error from Tenant A must NOT show on Tenant B.
    await act(async () => {
      putGate.resolve(
        teamHubErrorResponse(500, "UNAVAILABLE", "Tenant A write failed"),
      );
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("WikiCurationPanel resets composer draft and errors on tenant/page switch and discards stale save failure", async () => {
    const runtime = createTestTeamHubRuntime();
    const saveGate = deferred<Response>();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/annotations",
      async () => await saveGate.promise,
    );

    const queryClient = createClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiCurationPanel pageKey="projects/alpha" tenantId="tenant-a" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(m.curationPinFactAction),
      }),
    );
    fireEvent.change(
      screen.getByPlaceholderText(translate(m.curationPinnedFactPlaceholder)),
      { target: { value: "Tenant A secret draft" } },
    );
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.curationSave) }),
    );

    // Switch to Tenant B / Page B while Tenant A save is in flight.
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiCurationPanel pageKey="projects/beta" tenantId="tenant-b" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.queryByPlaceholderText(translate(m.curationPinnedFactPlaceholder)),
    ).not.toBeInTheDocument();

    await act(async () => {
      saveGate.resolve(teamHubErrorResponse(500, "INTERNAL", "Tenant A error"));
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("WikiWritingWalk resets step and seen pages on tenant switch", async () => {
    const runtime = createTestTeamHubRuntime();
    serveWikiStatus(runtime).mockImplementation(async ({ params }) => ({
      created_at: "2026-12-20T00:00:00Z",
      id: `wiki-${params.tenantId}`,
      latest_refresh_id: `refresh-${params.tenantId}`,
      owner_actor_id: "actor-human",
      preview_revision: 1,
      published_generation: 1,
      state: "refreshing",
      tenant_id: params.tenantId!,
      updated_at: "2026-12-20T00:00:00Z",
    }));

    const makeMd = (title: string) =>
      `---\n${JSON.stringify({ description: title, title, type: "Project" })}\n---\n\n# ${title}\n\nSummary for ${title}.\n`;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/preview",
      ({ params }) =>
        params.tenantId === "tenant-a"
          ? {
              "projects/a1.md": makeMd("Alpha One"),
              "projects/a2.md": makeMd("Alpha Two"),
            }
          : {
              "projects/b1.md": makeMd("Beta One"),
              "projects/b2.md": makeMd("Beta Two"),
            },
    );

    const router = createMemoryRouter(
      [
        {
          element: <WikiCollectionPage />,
          path: "/t/:tenantId/library/wiki/:collection",
        },
      ],
      { initialEntries: ["/t/tenant-a/library/wiki/writing"] },
    );

    render(
      <QueryClientProvider client={createClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("heading", { name: "Alpha One" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("heading", { name: "Alpha Two" })).toBeVisible();

    await act(async () => {
      await router.navigate("/t/tenant-b/library/wiki/writing");
    });

    expect(
      await screen.findByRole("heading", { name: "Beta One" }),
    ).toBeVisible();
    expect(screen.getByText(/1 of 2/i)).toBeVisible();
  });

  it("WikiCollectionPage clears search filter on collection or tenant switch", async () => {
    const runtime = createTestTeamHubRuntime();
    const baseAlpha = wikiDocument(
      "doc-alpha-1",
      "Alpha Atlas.md",
      "wiki_page",
    );
    baseAlpha.from[0]!.page_key = "projects/alpha-atlas.md";
    const alphaProject = {
      ...baseAlpha,
      creator: { ...baseAlpha.creator, tenant_id: "tenant-a" },
      owner: { ...baseAlpha.owner, tenant_id: "tenant-a" },
      tenant_id: "tenant-a",
    };

    const baseBeta = wikiDocument(
      "doc-beta-1",
      "Beta Telemetry.md",
      "wiki_page",
    );
    baseBeta.from[0]!.page_key = "topics/beta-telemetry.md";
    const betaTopic = {
      ...baseBeta,
      creator: { ...baseBeta.creator, tenant_id: "tenant-b" },
      owner: { ...baseBeta.owner, tenant_id: "tenant-b" },
      tenant_id: "tenant-b",
    };

    serveWikiStatus(runtime).mockImplementation(({ params }) =>
      wikiStatus({
        published_generation: 1,
        tenant_id: params.tenantId ?? "tenant-a",
      }),
    );
    serveWikiDocuments(runtime).mockImplementation(({ params }) => ({
      items: params.tenantId === "tenant-b" ? [betaTopic] : [alphaProject],
      page: { has_more: false },
    }));

    const router = createMemoryRouter(
      [
        {
          element: <WikiCollectionPage />,
          path: "/t/:tenantId/library/wiki/:collection",
        },
      ],
      { initialEntries: ["/t/tenant-a/library/wiki/projects"] },
    );

    render(
      <QueryClientProvider client={createClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("link", { name: /Alpha Atlas/ }),
    ).toBeVisible();
    const searchBoxA = await screen.findByRole("searchbox");
    fireEvent.change(searchBoxA, { target: { value: "Alpha filter" } });
    expect(searchBoxA).toHaveValue("Alpha filter");

    await act(async () => {
      await router.navigate("/t/tenant-b/library/wiki/topics");
    });

    expect(
      await screen.findByRole("link", { name: /Beta Telemetry/ }),
    ).toBeVisible();
    const searchBoxB = await screen.findByRole("searchbox");
    expect(searchBoxB).toHaveValue("");
  });

  it("WikiProposalsPanel resets filter, note draft, and discards late Tenant A decision errors on tenant switch", async () => {
    const runtime = createTestTeamHubRuntime();
    const decideGate = deferred<Response>();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/proposals",
      ({ params }) => ({
        items: [
          {
            content: `Proposed fact for ${params.tenantId}`,
            created_at: "2026-12-20T09:00:00Z",
            id: `prop_${params.tenantId}`,
            kind: "add_fact",
            page_key: "projects/demo",
            proposer_actor_id: "actor-agent",
            proposer_display_name: "Wiki Curator",
            source_refs: [],
            status: "pending",
            title: `Proposal ${params.tenantId}`,
          },
        ],
        pending_count: 1,
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/proposals/{proposalId}/decision",
      async () => await decideGate.promise,
    );

    const queryClient = createClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WikiProposalsPanel tenantId="tenant-a" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Proposal tenant-a")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.proposalsAddNoteAction) }),
    );
    fireEvent.change(
      screen.getByLabelText(translate(m.proposalsDecisionNoteLabel)),
      { target: { value: "Tenant A review note" } },
    );
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.proposalsAcceptAction) }),
    );

    // Switch to Tenant B while Tenant A decision is in flight.
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WikiProposalsPanel tenantId="tenant-b" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Proposal tenant-b")).toBeVisible();
    expect(
      screen.queryByLabelText(translate(m.proposalsDecisionNoteLabel)),
    ).not.toBeInTheDocument();

    // Resolve Tenant A's late 409 conflict; Tenant B must NOT show Tenant A's error banner.
    await act(async () => {
      decideGate.resolve(
        teamHubErrorResponse(409, "CONFLICT", "Already decided"),
      );
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
  });
});

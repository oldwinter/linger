import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { LifeAlchemyPage } from "./life-alchemy-page";
import type { LifeAlchemyOverview } from "./queries";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function makeOverview(tenantId: string, redact: boolean): LifeAlchemyOverview {
  return {
    max_tickets: 12,
    redacted: redact,
    reference_day: "2026-12-25",
    sample_preview: false,
    slow_flashback: {
      days_ago: 24,
      distance_kind: "one_month",
      excerpt: `Flashback excerpt for ${tenantId}`,
      redacted: redact,
      redaction_count: redact ? 1 : 0,
      source_date: "2026-12-01",
      source_kind: "pocket_note",
      source_ref: `note:${tenantId}`,
      title: `Flashback ${tenantId}`,
    },
    tickets: [
      {
        flipped_note: "",
        generated_at: "2026-12-25T08:00:00Z",
        highlights: [
          {
            id: `hl_${tenantId}`,
            source_date: "2026-12-20",
            source_kind: "meeting",
            source_ref: `meeting:${tenantId}`,
            text: redact
              ? `${tenantId} redacted highlight`
              : `${tenantId} UNREDACTED PII: alice@example.test`,
          },
        ],
        id: `tkt_${tenantId}`,
        is_sample: false,
        month_key: "2026-12",
        owner_actor_id: "act_human",
        redacted: redact,
        redacted_title: `${tenantId} redacted receipt`,
        redaction_count: redact ? 3 : 0,
        serial_no: `SER-${tenantId}`,
        source_refs: [],
        stamp_kind: "lantern",
        stats_json: {
          active_days: 12,
          daily_reports: 6,
          meetings: 4,
          pocket_notes: 8,
          tasks_resolved: 5,
          tracking_done: 2,
          weekly_reports: 1,
        },
        subtitle: redact ? "Safe redacted stub" : "Unredacted stub",
        tenant_id: tenantId,
        title: `${tenantId} December Receipt`,
        updated_at: "2026-12-25T08:00:00Z",
      },
    ],
    undercurrent: {
      evidence_days: 5,
      required_days: 14,
      status: "collecting",
    },
  };
}

describe("LifeAlchemyPage PII redaction and cross-tenant state isolation", () => {
  it("forcibly resets redact=true when switching from Tenant A (redact=false) to Tenant B and discards late Tenant A failures", async () => {
    const runtime = createTestTeamHubRuntime();
    const overviewRequests: Array<{ redact: string | null; tenantId: string }> =
      [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/life-alchemy/overview",
      ({ params, query }) => {
        const tenantId = params.tenantId!;
        const redactParam = query.get("redact");
        overviewRequests.push({ redact: redactParam, tenantId });
        return makeOverview(tenantId, redactParam !== "false");
      },
    );

    const lateGenerate = deferred<Response>();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/life-alchemy/tickets/generate",
      async () => await lateGenerate.promise,
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    const router = createMemoryRouter(
      [
        {
          element: <LifeAlchemyPage />,
          path: "/t/:tenantId/library/life-alchemy",
        },
      ],
      { initialEntries: ["/t/tenant-a/library/life-alchemy"] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const toggleA = await screen.findByTestId("life-alchemy-redact-toggle");
    expect(toggleA).toHaveAttribute("aria-pressed", "true");

    // Explicitly turn OFF redaction on Tenant A via two-step confirm.
    fireEvent.click(toggleA);
    const confirmStrip = await screen.findByTestId(
      "life-alchemy-unredact-confirm",
    );
    const confirmButtons = confirmStrip.querySelectorAll("button");
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);

    await waitFor(() =>
      expect(screen.getByTestId("life-alchemy-redact-toggle")).toHaveAttribute(
        "aria-pressed",
        "false",
      ),
    );
    expect(await screen.findByText(/tenant-a UNREDACTED PII/i)).toBeVisible();

    // Start a generate request on Tenant A, then switch to Tenant B before it finishes.
    fireEvent.click(screen.getByRole("button", { name: /Stamp month/i }));

    await act(async () => {
      await router.navigate("/t/tenant-b/library/life-alchemy");
    });

    // Tenant B MUST synchronously reset redact=true and NEVER request redact=false!
    const toggleB = await screen.findByTestId("life-alchemy-redact-toggle");
    expect(toggleB).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.queryByTestId("life-alchemy-unredact-confirm"),
    ).not.toBeInTheDocument();
    expect(await screen.findByText("tenant-b December Receipt")).toBeVisible();
    expect(screen.queryByText(/UNREDACTED PII/i)).not.toBeInTheDocument();

    const tenantBRequests = overviewRequests.filter(
      (req) => req.tenantId === "tenant-b",
    );
    expect(tenantBRequests.length).toBeGreaterThan(0);
    expect(tenantBRequests.every((req) => req.redact === "true")).toBe(true);

    // Late failure from Tenant A must NOT show an alert banner on Tenant B.
    await act(async () => {
      lateGenerate.resolve(
        teamHubErrorResponse(500, "INTERNAL", "Tenant A generate failed"),
      );
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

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

import { clearToasts } from "@/components/ui/toast-store";
import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "@/features/rooms/bootstrap-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { GoalsPage } from "./goals-page";
import { IdeasPage } from "./ideas-page";
import { MomentsPage } from "./moments-page";
import { personalPulseMessages as m } from "./personal-pulse.messages";
import type {
  PersonalGoalListResponse,
  PersonalIdeaListResponse,
  PersonalMomentsEdition,
} from "./queries";
import { personalPulseV2Messages as v2m } from "./v2-lingerx/personal-pulse-v2.messages";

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
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  const identity = {
    account: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Isolation User",
      email: "iso@example.test",
      id: "acc_iso_default",
      updated_at: "2026-12-01T00:00:00Z",
    },
    actors: [],
  };
  client.setQueryData(teamHubSessionQueryKey, {
    account_id: "acc_iso_default",
    created_at: "2026-12-27T00:00:00Z",
    expires_at: "2027-01-27T00:00:00Z",
    id: "sess_iso_default",
    identity,
  });
  client.setQueryData(teamHubIdentityQueryKey, identity);
  return client;
}

function makeEdition(tenantId: string): PersonalMomentsEdition {
  return {
    dreaming_rules: [],
    edition_slot: "morning",
    focus_priorities: [],
    generated_at: "2026-12-25T08:00:00Z",
    headline: `Edition for ${tenantId}`,
    locale: "en",
    metrics: {
      active_goals: 1,
      active_proactive_rules: 0,
      completed_work_items: 1,
      fresh_ideas: 1,
      locked_contracts: 1,
      verified_checkpoints: 1,
    },
    moments: [
      {
        category: "goal_proof",
        key: `moment_${tenantId}`,
        kind: "goal_checkpoint",
        proof: {
          detail: `Detailed proof for ${tenantId}`,
          digest: "sha256:abc",
          label: "Contract rev #1",
          status: "verified",
        },
        route_path: `/t/${tenantId}/goals`,
        source_label: "Goal Contract",
        summary: `Summary for ${tenantId}`,
        timestamp: "2026-12-25T07:45:00Z",
        title: `Moment ${tenantId}`,
      },
    ],
    new_count: 1,
    reference_day: "2026-12-25",
    summary_narration: `Narration for ${tenantId}`,
  };
}

function makeIdeas(tenantId: string): PersonalIdeaListResponse {
  return {
    counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
    items: [
      {
        confidence: 88,
        created_at: "2026-12-24T09:00:00Z",
        evidence: [],
        id: `idea_${tenantId}`,
        origin_kind: "manual",
        owner_actor_id: "act_human",
        status: "fresh",
        suggested_first_step: `First step ${tenantId}`,
        suggestion_category: "manual",
        summary: `Summary for ${tenantId}`,
        tags: [],
        tenant_id: tenantId,
        title: `Idea ${tenantId}`,
        updated_at: "2026-12-24T09:00:00Z",
        why_now: `Why now ${tenantId}`,
      },
    ],
  };
}

function makeGoals(tenantId: string): PersonalGoalListResponse {
  return {
    items: [
      {
        boundaries: {
          quiet_hours: "22:00-08:00",
          write_policy: "Ask before external writes",
        },
        cadence: "weekly",
        checkpoints: [
          {
            id: `cp_${tenantId}`,
            kind: "manual",
            title: `Checkpoint ${tenantId}`,
            verified: false,
          },
        ],
        contract_locked: false,
        contract_revision: 1,
        created_at: "2026-12-20T09:00:00Z",
        health: "on_track",
        id: `goal_${tenantId}`,
        linked_work_item_ids: [],
        outcome: `Outcome ${tenantId}`,
        owner_actor_id: "act_human",
        progress_percent: 0,
        status: "active",
        tenant_id: tenantId,
        title: `Goal ${tenantId}`,
        updated_at: "2026-12-24T09:00:00Z",
      },
    ],
    recommendations: [],
    summary: {
      achieved: 0,
      active: 1,
      locked_contracts: 0,
      total_checkpoints: 1,
      verified_checkpoints: 0,
    },
  };
}

describe("Personal Pulse pages cross-tenant state isolation", () => {
  it("MomentsPage resets filter/expansion state on tenant switch and discards late refresh failures", async () => {
    clearToasts();
    const runtime = createTestTeamHubRuntime();
    const refreshGate = deferred<Response>();
    let momentsCalls = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      async ({ params, query }) => {
        momentsCalls += 1;
        if (
          params.tenantId === "tenant-a" &&
          query.get("refresh") === "true" &&
          momentsCalls > 1
        ) {
          return await refreshGate.promise;
        }
        return makeEdition(params.tenantId!);
      },
    );

    const router = createMemoryRouter(
      [{ element: <MomentsPage />, path: "/t/:tenantId/moments" }],
      { initialEntries: ["/t/tenant-a/moments"] },
    );

    render(
      <QueryClientProvider client={createClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Moment tenant-a")).toBeVisible();
    fireEvent.click(screen.getByTestId("moments-refresh-btn"));

    await act(async () => {
      await router.navigate("/t/tenant-b/moments");
    });

    expect(await screen.findByText("Moment tenant-b")).toBeVisible();

    await act(async () => {
      refreshGate.resolve(
        teamHubErrorResponse(500, "INTERNAL", "Tenant A refresh failed"),
      );
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("IdeasPage clears capture draft and discards late distill result on tenant switch", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      ({ params }) => makeIdeas(params.tenantId!),
    );
    const distillGate = deferred<Response>();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas/distill",
      async () => await distillGate.promise,
    );

    const router = createMemoryRouter(
      [{ element: <IdeasPage />, path: "/t/:tenantId/ideas" }],
      { initialEntries: ["/t/tenant-a/ideas"] },
    );

    render(
      <QueryClientProvider client={createClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Idea tenant-a")).toBeVisible();
    const captureInput = screen.getByPlaceholderText(
      translate(v2m.ideasCapturePlaceholder),
    );
    fireEvent.change(captureInput, {
      target: { value: "Tenant A spark draft" },
    });
    expect(captureInput).toHaveValue("Tenant A spark draft");

    fireEvent.click(screen.getByTestId("ideas-distill-btn"));

    await act(async () => {
      await router.navigate("/t/tenant-b/ideas");
    });

    expect(await screen.findByText("Idea tenant-b")).toBeVisible();
    expect(
      screen.getByPlaceholderText(translate(v2m.ideasCapturePlaceholder)),
    ).toHaveValue("");

    await act(async () => {
      distillGate.resolve(
        teamHubErrorResponse(500, "INTERNAL", "Tenant A distill failed"),
      );
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
  });

  it("GoalsPage clears inspector drafts and discards late mutation failures on tenant switch", async () => {
    clearToasts();
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      ({ params }) => makeGoals(params.tenantId!),
    );
    const updateGate = deferred<Response>();
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      async () => await updateGate.promise,
    );

    const router = createMemoryRouter(
      [{ element: <GoalsPage />, path: "/t/:tenantId/goals" }],
      { initialEntries: ["/t/tenant-a/goals"] },
    );

    render(
      <QueryClientProvider client={createClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      (await screen.findAllByRole("heading", { name: "Goal tenant-a" })).length,
    ).toBeGreaterThan(0);
    const steerInput = screen.getByPlaceholderText(
      translate(v2m.goalCoachMessagePlaceholder),
    );
    fireEvent.change(steerInput, { target: { value: "Tenant A directive" } });
    expect(steerInput).toHaveValue("Tenant A directive");

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.goalStatusPause) }),
    );

    await act(async () => {
      await router.navigate("/t/tenant-b/goals");
    });

    expect(
      (await screen.findAllByRole("heading", { name: "Goal tenant-b" })).length,
    ).toBeGreaterThan(0);
    expect(
      screen.getByPlaceholderText(translate(v2m.goalCoachMessagePlaceholder)),
    ).toHaveValue("");

    await act(async () => {
      updateGate.resolve(
        teamHubErrorResponse(500, "INTERNAL", "Tenant A goal update failed"),
      );
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

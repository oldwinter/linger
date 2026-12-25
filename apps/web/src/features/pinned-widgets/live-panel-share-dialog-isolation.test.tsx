import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LivePanelShareDialog } from "./live-panel-share-dialog";
import type { PinnedWidget } from "./pinned-widgets-api";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function makeWidget(
  id: string,
  tenantId: string,
  title: string,
  subtitle: string,
): PinnedWidget {
  return {
    created_at: "2026-12-20T09:00:00Z",
    id,
    panel_spec: {
      blocks: [],
      subtitle,
      template_kind: "briefing_dashboard",
      version: 1,
    },
    size_preset: "medium",
    tenant_id: tenantId,
    title,
    updated_at: "2026-12-20T09:00:00Z",
    widget_kind: "live_panel",
  } as unknown as PinnedWidget;
}

function createClient() {
  return new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
}

describe("LivePanelShareDialog cross-tenant, cross-panel, and reopen isolation", () => {
  it("clears share links, title drafts, and errors on tenant/panel switch and reopen, and discards late Tenant A responses", async () => {
    const runtime = createTestTeamHubRuntime();
    const widgetA = makeWidget(
      "panel_a",
      "tenant-a",
      "Aurora Launch Readiness",
      "Aurora Q4 milestones",
    );
    const widgetB = makeWidget(
      "panel_b",
      "tenant-b",
      "Harbor Reliability Pulse",
      "Harbor SLO overview",
    );

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      () => ({ items: [] }),
    );

    let postCount = 0;
    const lateShare = deferred<Record<string, unknown>>();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
      async ({ params }) => {
        postCount += 1;
        if (postCount === 1) {
          return {
            share: {
              allow_team_live_refresh: true,
              created_at: "2026-12-25T09:00:00Z",
              description: "Aurora share",
              id: "sh_a_1",
              share_token: "aurora_secret_token_001",
              share_url: "/s/panel/aurora_secret_token_001",
              title: "Aurora Confidential Share",
              updated_at: "2026-12-25T09:00:00Z",
              widget_id: params.widgetId,
            },
          };
        }
        return await lateShare.promise;
      },
    );

    const queryClient = createClient();
    const onClose = vi.fn();
    const renderTree = (
      open: boolean,
      tenantId: string,
      widget: PinnedWidget,
    ) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ available: true, enabled: false }}>
            <MemoryRouter>
              <LivePanelShareDialog
                onClose={onClose}
                open={open}
                tenantId={tenantId}
                widget={widget}
              />
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    const { rerender } = render(renderTree(true, "tenant-a", widgetA));

    // Edit title and create a share link for Tenant A / Panel A.
    const inputs = screen.getAllByRole("textbox");
    fireEvent.change(inputs[0]!, {
      target: { value: "Aurora Confidential Share" },
    });
    fireEvent.click(screen.getByTestId("live-panel-share-submit"));
    expect(
      await screen.findByTestId("live-panel-fresh-share-link"),
    ).toHaveTextContent("aurora_secret_token_001");

    // Switching to Tenant B / Panel B MUST clear Tenant A's share link and draft title.
    rerender(renderTree(true, "tenant-b", widgetB));
    expect(
      screen.queryByTestId("live-panel-fresh-share-link"),
    ).not.toBeInTheDocument();
    const inputsB = screen.getAllByRole("textbox");
    expect(inputsB[0]).toHaveValue("Harbor Reliability Pulse");
    expect(inputsB[1]).toHaveValue("Harbor SLO overview");

    // Start an in-flight publish on Tenant B, close & reopen dialog before it resolves.
    fireEvent.click(screen.getByTestId("live-panel-share-submit"));
    await waitFor(() => expect(postCount).toBe(2));

    rerender(renderTree(false, "tenant-b", widgetB));
    rerender(renderTree(true, "tenant-b", widgetB));

    // Late resolution from the prior open session MUST be discarded.
    await act(async () => {
      lateShare.resolve({
        share: {
          allow_team_live_refresh: true,
          created_at: "2026-12-25T09:05:00Z",
          description: "",
          id: "sh_stale",
          share_token: "stale_session_token_999",
          share_url: "/s/panel/stale_session_token_999",
          title: "Stale Share",
          updated_at: "2026-12-25T09:05:00Z",
          widget_id: "panel_b",
        },
      });
      await Promise.resolve();
    });
    expect(
      screen.queryByTestId("live-panel-fresh-share-link"),
    ).not.toBeInTheDocument();
  });
});

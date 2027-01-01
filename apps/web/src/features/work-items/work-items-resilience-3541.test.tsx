import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { WorkItemCommentsList } from "./work-item-detail-comments";
import {
  tenantWorkItemCommentsQueryOptions,
  tenantWorkItemTargetQueryOptions,
} from "./work-item-queries";
import { WorkItemsPage } from "./work-items-page";

const LEAKED_SOCKET_STACK =
  "ENOENT: no such file or directory, open '/var/folders/xx/synthetic-sandbox/daemon.sock' at connectLocalSocket (/app/internal/ipc.js:142:11)";

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

afterEach(() => {
  cleanup();
});

describe("work-items null payload resilience and error redaction", () => {
  it.each([null, {}, { id: 123 }])(
    "fails closed with safe localized 404 TeamHubError when GET /v0/work-items/{id} returns %j",
    async (payload) => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/work-items/{workItemId}", () => payload);

      let caught: unknown;
      try {
        await makeQueryClient().fetchQuery(
          tenantWorkItemTargetQueryOptions(
            runtime.client,
            runtime.seed.tenant.id,
            "wi-1",
          ),
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(TypeError);
      expect(caught).toMatchObject({
        code: "WORK_ITEM_NOT_FOUND",
        message: "Work Item is unavailable in this Tenant.",
        status: 404,
      });
    },
  );

  it("handles 200 null, 200 {}, and { items: [null] } on GET /v0/work-items/{id}/comments while keeping valid comments", async () => {
    const validComment = {
      author: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human" as const,
        tenant_id: "tenant-northstar",
      },
      body: "Verified on staging.",
      created_at: "2026-12-30T10:00:00Z",
      id: "comment-valid-1",
      segments: [{ content: "Verified on staging.", type: "text" as const }],
      tenant_id: "tenant-northstar",
      work_item_id: "wi-1",
    };

    for (const [payload, expectedIds] of [
      [null, []],
      [{}, []],
      [{ items: [null], page: { has_more: false } }, []],
      [
        {
          items: [null, validComment, { id: "missing-author", author: null }],
          page: { has_more: false },
        },
        ["comment-valid-1"],
      ],
    ] as const) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/work-items/{workItemId}/comments",
        () => payload,
      );

      const comments = await makeQueryClient().fetchQuery(
        tenantWorkItemCommentsQueryOptions(
          runtime.client,
          "tenant-northstar",
          "wi-1",
        ),
      );
      expect(comments.map((entry) => entry.id)).toEqual(expectedIds);
    }
  });

  it("renders WorkItemsPage cleanly without raw TypeError when deep-linked Work Item returns 200 null", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: [],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/work-items/{workItemId}", () => null);

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${runtime.seed.tenant.id}/dashboard/wi-null`]}
          >
            <Routes>
              <Route
                element={<WorkItemsPage />}
                path="/t/:tenantId/dashboard/:workItemId"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Work Item is unavailable in this Tenant.");
    expect(alert.textContent).not.toMatch(/Cannot read properties|TypeError/i);
  });

  it("redacts 502 socket and stack errors in WorkItemsPage and WorkItemCommentsList", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () =>
      teamHubErrorResponse(502, "DAEMON_UNAVAILABLE", LEAKED_SOCKET_STACK),
    );
    runtime.server.on("GET", "/v0/work-items/{workItemId}/comments", () =>
      teamHubErrorResponse(
        502,
        "SEARCH_BACKEND_UNAVAILABLE",
        LEAKED_SOCKET_STACK,
      ),
    );

    const { unmount } = render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${runtime.seed.tenant.id}/dashboard`]}
          >
            <Routes>
              <Route
                element={<WorkItemsPage />}
                path="/t/:tenantId/dashboard"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const pageAlert = await screen.findByRole("alert");
    expect(pageAlert).toHaveTextContent(
      "The server is temporarily unavailable. Try again shortly.",
    );
    expect(pageAlert.textContent).not.toContain("daemon.sock");
    expect(pageAlert.textContent).not.toContain("ipc.js");
    unmount();

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WorkItemCommentsList
            tenantId={runtime.seed.tenant.id}
            workItemId="wi-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const commentAlert = await screen.findByRole("alert");
    expect(commentAlert).toHaveTextContent(
      "The server is temporarily unavailable. Try again shortly.",
    );
    expect(commentAlert.textContent).not.toContain("daemon.sock");
    expect(commentAlert.textContent).not.toContain("ipc.js");
  });

  it("renders valid comments cleanly in WorkItemCommentsList when comments payload contains null entries", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/work-items/{workItemId}/comments", () => ({
      items: [
        null,
        {
          author: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human",
            tenant_id: runtime.seed.tenant.id,
          },
          body: "Still renders cleanly.",
          created_at: "2026-12-30T10:00:00Z",
          id: "comment-good",
          segments: [{ content: "Still renders cleanly.", type: "text" }],
          tenant_id: runtime.seed.tenant.id,
          work_item_id: "wi-1",
        },
      ],
      page: { has_more: false },
    }));

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WorkItemCommentsList
            tenantId={runtime.seed.tenant.id}
            workItemId="wi-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Still renders cleanly.")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

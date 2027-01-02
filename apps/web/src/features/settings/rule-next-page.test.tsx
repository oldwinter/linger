import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubProactiveRule,
  TeamHubProactiveRuleBook,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";

import { RuleNextPage } from "./rule-next-page";

const shadowId = "pr_0000000000000000000000000000000b";

function rule(status: TeamHubProactiveRule["status"]): TeamHubProactiveRule {
  return {
    created_at: "2026-11-01T08:00:00Z",
    guideline_version: 2,
    id: shadowId,
    mandate: "none",
    pinned: false,
    promoted_at: status === "active" ? "2026-11-02T08:00:00Z" : null,
    source: "learned",
    status,
    text: "Vendor invoices → track for follow-up",
  };
}

function book(
  status: TeamHubProactiveRule["status"],
): TeamHubProactiveRuleBook {
  return {
    clues: [],
    divergences: [
      {
        created_at: "2026-11-02T08:00:00Z",
        guideline_version: 2,
        id: "psd_0000000000000000000000000000000a",
        matter: "AWS invoice",
        rule_id: shadowId,
        shadow_action: "track",
        taken_action: "notify",
      },
    ],
    mandates: [],
    rules: [rule(status)],
    version: 2,
  };
}

function renderPage(status: TeamHubProactiveRule["status"] = "shadow") {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/me/proactive-rules", () =>
    book(status),
  );
  const promote = vi.fn<TestRouteHandler>(() => book("active"));
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/me/proactive-rules/{ruleId}/promotion",
    promote,
  );
  const router = createMemoryRouter(
    [
      {
        element: <RuleNextPage />,
        path: "/t/:tenantId/settings/rule-changes/:ruleId",
      },
    ],
    {
      initialEntries: [`/t/tenant-northstar/settings/rule-changes/${shadowId}`],
    },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return promote;
}

describe("RuleNextPage", () => {
  it("lets a shadow rule decide, so the next match follows it", async () => {
    const promote = renderPage();
    expect(
      await screen.findByText(
        "On AWS invoice, Another Me chose to tell you now. From the next time this rule decides, it will follow up later.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Back to My Rules" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/my-rules");
    fireEvent.click(
      screen.getByRole("button", { name: "Let this rule decide" }),
    );
    expect(await screen.findByText("This rule already decides.")).toBeVisible();
    expect(promote).toHaveBeenCalledTimes(1);
  });

  it("shows an error with Retry instead of not-found when loading rules fails with 503", async () => {
    const runtime = createTestTeamHubRuntime();
    let attempts = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/proactive-rules",
      () => {
        attempts += 1;
        if (attempts === 1) {
          return teamHubErrorResponse(
            503,
            "TEAMHUB_UNAVAILABLE",
            "Rules service unavailable.",
          );
        }
        return book("shadow");
      },
    );
    const router = createMemoryRouter(
      [
        {
          element: <RuleNextPage />,
          path: "/t/:tenantId/settings/rule-changes/:ruleId",
        },
      ],
      {
        initialEntries: [
          `/t/tenant-northstar/settings/rule-changes/${shadowId}`,
        ],
      },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Rules service unavailable.",
    );
    expect(screen.queryByText("This rule is not in your book.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("button", { name: "Let this rule decide" }),
    ).toBeVisible();
  });

  it("blocks rapid double-click on Let this rule decide via synchronous ref lock (#1215)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/proactive-rules", () =>
      book("shadow"),
    );
    let resolvePromote!: (value: TeamHubProactiveRuleBook) => void;
    const promote = vi.fn<TestRouteHandler>(
      () =>
        new Promise<TeamHubProactiveRuleBook>((resolve) => {
          resolvePromote = resolve;
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/proactive-rules/{ruleId}/promotion",
      promote,
    );
    const router = createMemoryRouter(
      [
        {
          element: <RuleNextPage />,
          path: "/t/:tenantId/settings/rule-changes/:ruleId",
        },
      ],
      {
        initialEntries: [
          `/t/tenant-northstar/settings/rule-changes/${shadowId}`,
        ],
      },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const button = await screen.findByRole("button", {
      name: "Let this rule decide",
    });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(promote).toHaveBeenCalledTimes(1));

    await act(async () => {
      resolvePromote(book("active"));
    });

    expect(await screen.findByText("This rule already decides.")).toBeVisible();
    expect(promote).toHaveBeenCalledTimes(1);
  });

  it("redacts ENOENT on both rules load failure and promote failure", async () => {
    const enoent = "ENOENT: open /var/run/secret.sock";
    const runtime = createTestTeamHubRuntime();
    let getCalls = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/proactive-rules",
      () => {
        getCalls += 1;
        if (getCalls === 1) {
          return teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", enoent);
        }
        return book("shadow");
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/proactive-rules/{ruleId}/promotion",
      () => teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", enoent),
    );
    const router = createMemoryRouter(
      [
        {
          element: <RuleNextPage />,
          path: "/t/:tenantId/settings/rule-changes/:ruleId",
        },
      ],
      {
        initialEntries: [
          `/t/tenant-northstar/settings/rule-changes/${shadowId}`,
        ],
      },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const loadAlert = await screen.findByRole("alert");
    expect(loadAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Let this rule decide" }),
    );
    const promoteAlert = await screen.findByRole("alert");
    expect(promoteAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
  });
});

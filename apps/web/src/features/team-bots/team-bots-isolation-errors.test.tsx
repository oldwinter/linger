// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { TeamBotsPanel } from "./team-bots-page";
import type { TeamBotRecord } from "./team-bots-queries";

afterEach(() => {
  cleanup();
});

const NOW = "2026-12-25T09:00:00Z";

function makeBot(id: string, slug: string, displayName: string): TeamBotRecord {
  return {
    id,
    tenant_id: "ten-a",
    slug,
    display_name: displayName,
    description: `${displayName} description`,
    visibility_scope: "organization",
    allowed_groups: [],
    shared_instructions: "Follow policy.",
    shared_skill_ids: [],
    shared_document_ids: [],
    enterprise_connector_ids: [],
    leak_guard_mode: "strict_block",
    knowledge_revision: 1,
    approved_knowledge_count: 0,
    pending_contribution_count: 0,
    status: "active",
    created_by_account_id: "acc_admin",
    created_at: NOW,
    updated_at: NOW,
  };
}

function seedRuntime(
  runtime: TestTeamHubRuntime,
  options: {
    failPrivate?: boolean;
    failKnowledge?: boolean;
    failLeakAudit?: boolean;
  } = {},
) {
  let privateFails = options.failPrivate ?? false;
  let knowledgeFails = options.failKnowledge ?? false;
  let leakAuditFails = options.failLeakAudit ?? false;

  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/team-bots",
    ({ params }) => ({
      caller_role: "admin",
      can_manage: true,
      items:
        params.tenantId === "ten-a"
          ? [
              makeBot("bot-a1", "legal-a", "Legal Bot A"),
              makeBot("bot-a2", "finance-a", "Finance Bot A"),
            ]
          : [makeBot("bot-b1", "ops-b", "Ops Bot B")],
    }),
  );

  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/team-bots/{botId}/private/session",
    ({ params }) => {
      if (privateFails) {
        return teamHubErrorResponse(
          500,
          "INTERNAL_ERROR",
          "Private store down",
        );
      }
      return {
        session_id: `sess-${params.botId}`,
        team_bot_id: params.botId,
        encrypted_at_rest: true,
        admin_access_blocked: true,
        messages: [],
        memories: [],
        connectors: [],
      };
    },
  );

  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/team-bots/{botId}/knowledge",
    () => {
      if (knowledgeFails) {
        return teamHubErrorResponse(
          500,
          "INTERNAL_ERROR",
          "Knowledge service unavailable",
        );
      }
      return { shared_knowledge: [], contributions: [] };
    },
  );

  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/team-bots/{botId}/leak-audit",
    () => {
      if (leakAuditFails) {
        return teamHubErrorResponse(
          500,
          "INTERNAL_ERROR",
          "Audit log unavailable",
        );
      }
      return { items: [] };
    },
  );

  return {
    recoverPrivate: () => {
      privateFails = false;
    },
    recoverKnowledge: () => {
      knowledgeFails = false;
    },
    recoverLeakAudit: () => {
      leakAuditFails = false;
    },
  };
}

describe("TeamBotsPanel cross-bot/cross-tenant isolation, RBAC props, and explicit error states", () => {
  it.each(["success", "failure"])(
    "ignores a late private %s after leaving and revisiting a bot",
    async (result) => {
      const runtime = createTestTeamHubRuntime();
      seedRuntime(runtime);
      let finish!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/team-bots/{botId}/private/messages",
        () => pending,
      );
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={client}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TeamBotsPanel client={runtime.client} tenantId="ten-a" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      const input = () =>
        screen.findByPlaceholderText("Message this Team Bot privately…");
      fireEvent.change(await input(), { target: { value: "First visit" } });
      fireEvent.click(screen.getByRole("button", { name: "Send privately" }));
      await waitFor(() => expect(client.isMutating()).toBe(1));
      fireEvent.click(screen.getByText("Finance Bot A"));
      expect(await input()).toHaveValue("");
      fireEvent.click(screen.getByText("Legal Bot A"));
      fireEvent.change(await input(), { target: { value: "New draft" } });
      await act(async () => {
        finish(
          result === "success"
            ? Response.json({})
            : teamHubErrorResponse(
                500,
                "INTERNAL_ERROR",
                "Previous visit failed",
              ),
        );
      });
      await waitFor(() => expect(client.isMutating()).toBe(0));
      expect(await input()).toHaveValue("New draft");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("resets private drafts when switching selected bot and when switching tenantId", async () => {
    const runtime = createTestTeamHubRuntime();
    seedRuntime(runtime);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TeamBotsPanel client={runtime.client} tenantId="ten-a" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const privateInput = await screen.findByPlaceholderText(
      "Message this Team Bot privately…",
    );
    fireEvent.change(privateInput, {
      target: { value: "Confidential message for Legal Bot A" },
    });
    expect(privateInput).toHaveValue("Confidential message for Legal Bot A");

    // Switch to Finance Bot A -> draft clears immediately.
    fireEvent.click(screen.getByText("Finance Bot A"));
    await waitFor(() => {
      expect(
        screen.getByPlaceholderText("Message this Team Bot privately…"),
      ).toHaveValue("");
    });

    // Type another draft and switch tenantId -> draft clears immediately.
    fireEvent.change(
      screen.getByPlaceholderText("Message this Team Bot privately…"),
      { target: { value: "Secret Tenant A private note" } },
    );
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TeamBotsPanel client={runtime.client} tenantId="ten-b" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("Ops Bot B");
    expect(
      await screen.findByPlaceholderText("Message this Team Bot privately…"),
    ).toHaveValue("");
  });

  it("renders explicit inline error alerts with Retry (omitting data-voice-risk) across all 3 tabs and recovers on Retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const controls = seedRuntime(runtime, {
      failPrivate: true,
      failKnowledge: true,
      failLeakAudit: true,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TeamBotsPanel client={runtime.client} tenantId="ten-a" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Tab 1: Private 1:1 error + Retry (never disguised as empty state).
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Something went wrong on the server|Unable to load/i,
    );
    expect(screen.queryByText(/Start a private 1:1 conversation/i)).toBeNull();
    const privateRetry = screen.getByRole("button", { name: "Try again" });
    expect(privateRetry.getAttribute("data-voice-risk")).toBeNull();

    controls.recoverPrivate();
    fireEvent.click(privateRetry);
    expect(
      await screen.findByText(/Start a private 1:1 conversation/i),
    ).toBeVisible();

    // Tab 2: Shared Knowledge error + Retry.
    fireEvent.click(screen.getByRole("tab", { name: "Shared Knowledge" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Something went wrong on the server|Unable to load/i,
    );
    const knowledgeRetry = screen.getByRole("button", { name: "Try again" });
    expect(knowledgeRetry.getAttribute("data-voice-risk")).toBeNull();
    controls.recoverKnowledge();
    fireEvent.click(knowledgeRetry);
    expect(
      await screen.findByText(/No shared procedures approved yet/i),
    ).toBeVisible();

    // Tab 3: Anti-Leak Audit error + Retry.
    fireEvent.click(screen.getByRole("tab", { name: "Anti-Leak Guard" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Something went wrong on the server|Unable to load/i,
    );
    const auditRetry = screen.getByRole("button", { name: "Try again" });
    expect(auditRetry.getAttribute("data-voice-risk")).toBeNull();
    controls.recoverLeakAudit();
    fireEvent.click(auditRetry);
    expect(
      await screen.findByText(/No public-channel leak interventions/i),
    ).toBeVisible();
  });

  it("enforces read-only canWrite={false} and isAuditor={true} props from EnterpriseSettingsPage", async () => {
    const runtime = createTestTeamHubRuntime();
    seedRuntime(runtime);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TeamBotsPanel
            canWrite={false}
            client={runtime.client}
            isAuditor
            tenantId="ten-a"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("Legal Bot A");
    expect(
      screen.queryByRole("button", { name: "Publish Team Bot" }),
    ).toBeNull();
    expect(
      screen.getByText(/Auditors cannot access any member's private 1:1/i),
    ).toBeVisible();
  });
});

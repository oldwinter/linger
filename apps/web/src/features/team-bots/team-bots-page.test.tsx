import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { TeamBotsSettingsPage } from "./team-bots-page";
import type {
  TeamBotKnowledgeListResponse,
  TeamBotLeakAuditListResponse,
  TeamBotListResponse,
  TeamBotPrivateSessionResponse,
  TeamBotRecord,
} from "./team-bots-queries";

afterEach(() => {
  cleanup();
});

const NOW = "2026-12-15T09:00:00Z";

function makeBot(overrides: Partial<TeamBotRecord> = {}): TeamBotRecord {
  return {
    id: "tbot_legal",
    tenant_id: "ten_demo",
    slug: "legal-counsel",
    display_name: "Legal Counsel Team Bot",
    description: "Shared enterprise NDA reviewer",
    visibility_scope: "groups",
    allowed_groups: ["legal"],
    shared_instructions: "Follow ACME NDA playbook.",
    shared_skill_ids: ["skill_nda"],
    shared_document_ids: ["doc_playbook"],
    enterprise_connector_ids: ["ent_clm"],
    leak_guard_mode: "strict_block",
    knowledge_revision: 1,
    approved_knowledge_count: 1,
    pending_contribution_count: 1,
    status: "active",
    created_by_account_id: "acc_admin",
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function renderTeamBotsPage(runtime: TestTeamHubRuntime) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={["/t/ten_demo/settings/team-bots"]}>
          <Routes>
            <Route
              element={<TeamBotsSettingsPage />}
              path="/t/:tenantId/settings/team-bots"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function seedTeamBotsEndpoints(
  runtime: TestTeamHubRuntime,
  listOverrides: Partial<TeamBotListResponse> = {},
) {
  runtime.server.on("GET", "/v0/tenants/{tenantId}/team-bots", () => ({
    caller_role: "admin",
    can_manage: true,
    items: [makeBot()],
    ...listOverrides,
  }));
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/team-bots/{botId}/private/session",
    (): TeamBotPrivateSessionResponse => ({
      session_id: "tbsess_1",
      team_bot_id: "tbot_legal",
      encrypted_at_rest: true,
      admin_access_blocked: true,
      messages: [
        {
          id: "tbmsg_1",
          session_id: "tbsess_1",
          sender_role: "member",
          body: "Private 1:1 draft question",
          created_at: NOW,
        },
      ],
      memories: [
        {
          id: "tbmem_1",
          memory_key: "summary_style",
          content: "Prefer short bullet lists",
          created_at: NOW,
          updated_at: NOW,
        },
      ],
      connectors: [
        {
          id: "tbconn_1",
          connector_id: "personal_drive_01",
          connector_label: "Personal Drive",
          scopes: ["read"],
          created_at: NOW,
          updated_at: NOW,
        },
      ],
    }),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/team-bots/{botId}/knowledge",
    (): TeamBotKnowledgeListResponse => ({
      shared_knowledge: [
        {
          id: "tbsk_1",
          team_bot_id: "tbot_legal",
          title: "Mutual NDA Baseline",
          summary: "Standard reciprocal clauses",
          content_markdown: "Verify 3-year survival term.",
          tags: ["nda"],
          approved_by_account_id: "acc_admin",
          approved_at: NOW,
        },
      ],
      contributions: [
        {
          id: "tbkc_1",
          team_bot_id: "tbot_legal",
          contributor_account_id: "acc_alice",
          title: "MSA Indemnity Escalation",
          summary: "When to loop in VP Legal",
          content_markdown: "Escalate uncapped IP indemnity clauses.",
          tags: ["msa"],
          status: "pending_approval",
          privacy_precheck_passed: true,
          privacy_precheck_warnings: [],
          created_at: NOW,
          updated_at: NOW,
        },
      ],
    }),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/team-bots/{botId}/leak-audit",
    (): TeamBotLeakAuditListResponse => ({
      items: [
        {
          id: "tbleak_1",
          team_bot_id: "tbot_legal",
          room_id: "room_all_hands",
          action: "blocked",
          detector_kinds: ["private_chat_overlap"],
          match_count: 1,
          protected_member_count: 1,
          occurred_at: NOW,
        },
      ],
    }),
  );
}

describe("TeamBotsSettingsPage", () => {
  it("renders private 1:1 isolation layer, admin knowledge approval, and public-channel anti-leak guard", async () => {
    const runtime = createTestTeamHubRuntime();
    seedTeamBotsEndpoints(runtime);

    const reviewSpy = vi.fn(() => ({
      id: "tbkc_1",
      team_bot_id: "tbot_legal",
      contributor_account_id: "acc_alice",
      title: "MSA Indemnity Escalation",
      summary: "When to loop in VP Legal",
      content_markdown: "Escalate uncapped IP indemnity clauses.",
      tags: ["msa"],
      status: "approved" as const,
      privacy_precheck_passed: true,
      privacy_precheck_warnings: [],
      created_at: NOW,
      updated_at: NOW,
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/team-bots/{botId}/knowledge/contributions/{contributionId}/review",
      reviewSpy,
    );

    const leakCheckSpy = vi.fn(() => ({
      allowed: false,
      action: "blocked" as const,
      detector_kinds: ["private_chat_overlap"],
      match_count: 1,
      protected_member_count: 1,
      guidance:
        "Blocked by Public-Channel Anti-Leak Guard: candidate matched isolated 1:1 private context.",
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/team-bots/{botId}/public-channel-check",
      leakCheckSpy,
    );

    renderTeamBotsPage(runtime);

    expect(
      await screen.findByRole("heading", { name: "Enterprise Team Bots" }),
    ).toBeVisible();
    expect(await screen.findByText("Legal Counsel Team Bot")).toBeVisible();
    expect(
      await screen.findByText(/Invisible to other members, Bot creators/i),
    ).toBeVisible();
    expect(await screen.findByText("Private 1:1 draft question")).toBeVisible();
    expect(screen.getByText("summary_style")).toBeVisible();
    expect(screen.getByText("Personal Drive")).toBeVisible();

    // Switch to Shared Knowledge tab and approve pending contribution
    fireEvent.click(screen.getByRole("tab", { name: "Shared Knowledge" }));
    expect(await screen.findByText("Mutual NDA Baseline")).toBeVisible();
    expect(screen.getByText("MSA Indemnity Escalation")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Approve contribution: MSA Indemnity Escalation",
      }),
    );
    await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));

    // Switch to Anti-Leak Guard tab and run pre-send check + view zero-plaintext audit
    fireEvent.click(screen.getByRole("tab", { name: "Anti-Leak Guard" }));
    expect(
      await screen.findByText(/room_all_hands · private_chat_overlap/i),
    ).toBeVisible();
    fireEvent.change(
      screen.getByLabelText("Candidate public-channel utterance"),
      { target: { value: "Leaking secret 1:1 detail into public channel" } },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Run anti-leak check" }),
    );
    await waitFor(() => expect(leakCheckSpy).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText("Blocked · Private 1:1 overlap prevented"),
    ).toBeVisible();
  });

  it("blocks auditors from private 1:1 sessions while keeping read-only governance accessible", async () => {
    const runtime = createTestTeamHubRuntime();
    seedTeamBotsEndpoints(runtime, {
      caller_role: "auditor",
      can_manage: false,
    });

    renderTeamBotsPage(runtime);

    expect(
      await screen.findByText(
        /Auditors cannot access any member's private 1:1/i,
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Publish Team Bot" }),
    ).toBeNull();
  });

  it("handles Go null allowed_groups, privacy_precheck_warnings, and detector_kinds safely (#1483)", async () => {
    const runtime = createTestTeamHubRuntime();
    seedTeamBotsEndpoints(runtime);
    runtime.server.on("GET", "/v0/tenants/{tenantId}/team-bots", () => ({
      caller_role: "admin",
      can_manage: true,
      items: [
        {
          ...makeBot(),
          visibility_scope: "groups" as const,
          allowed_groups: null as unknown as string[],
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/team-bots/{botId}/knowledge",
      () => ({
        bot: makeBot(),
        shared_knowledge: null as unknown as [],
        contributions: [
          {
            id: "tbkc_null",
            team_bot_id: "tbot_legal",
            contributor_account_id: "acc_alice",
            title: "Null Warnings Entry",
            summary: "",
            content_markdown: "Body",
            tags: [],
            status: "pending_approval" as const,
            privacy_precheck_passed: true,
            privacy_precheck_warnings: null as unknown as string[],
            created_at: NOW,
            updated_at: NOW,
          },
        ],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/team-bots/{botId}/leak-audit",
      () => ({
        items: [
          {
            id: "tbla_null",
            team_bot_id: "tbot_legal",
            room_id: "room_all_hands",
            action: "blocked" as const,
            detector_kinds: null as unknown as string[],
            match_count: 1,
            protected_member_count: 1,
            occurred_at: NOW,
          },
        ],
      }),
    );

    renderTeamBotsPage(runtime);
    expect(await screen.findByText("Legal Counsel Team Bot")).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Shared Knowledge" }));
    expect(await screen.findByText("Null Warnings Entry")).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Anti-Leak Guard" }));
    expect(await screen.findByText(/room_all_hands/)).toBeVisible();
  });

  it("locks same-tick memory/contribution writes, surfaces 500 errors, and localizes audit action badges (#1493)", async () => {
    const runtime = createTestTeamHubRuntime();
    seedTeamBotsEndpoints(runtime);
    let resolveSave!: (val: unknown) => void;
    const saveMemorySpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    const deleteMemorySpy = vi.fn(() =>
      teamHubErrorResponse(500, "INTERNAL", "delete memory boom"),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/team-bots/{botId}/private/memories",
      saveMemorySpy,
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/team-bots/{botId}/private/memories/{memoryId}",
      deleteMemorySpy,
    );

    renderTeamBotsPage(runtime);
    await screen.findByText("summary_style");

    fireEvent.change(screen.getByPlaceholderText("response_style"), {
      target: { value: "tone" },
    });
    fireEvent.change(
      screen.getByPlaceholderText(
        "Prefer concise bullet summaries before 09:00",
      ),
      { target: { value: "terse" } },
    );
    const saveBtn = screen.getByRole("button", { name: "Save private memory" });
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(saveMemorySpy).toHaveBeenCalledTimes(1));
    resolveSave({
      id: "mem_2",
      team_bot_id: "tbot_legal",
      memory_key: "tone",
      content: "terse",
      created_at: NOW,
      updated_at: NOW,
    });

    const removeButtons = screen.getAllByRole("button", {
      name: /^Delete private /,
    });
    fireEvent.click(removeButtons[0]!);
    fireEvent.click(removeButtons[0]!);
    await waitFor(() => expect(deleteMemorySpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/delete memory boom/i)).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Anti-Leak Guard" }));
    expect(await screen.findByText("Blocked")).toBeVisible();
  });
});

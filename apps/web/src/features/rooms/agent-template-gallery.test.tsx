import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentTemplatePackage,
  TeamHubTenantAgentCreateInput,
} from "@/features/teamhub/teamhub-types";
import {
  acceptTenantAgentCreation,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { AgentTemplateGallery } from "./agent-template-gallery";
import { QuickCreateLocalAgentDialog } from "./quick-create-local-agent-dialog";

const SAMPLE_TEMPLATES: TeamHubAgentTemplatePackage[] = [
  {
    id: "pr-review",
    name: "PR Review Partner",
    category: "coding",
    description: "Reviews pull requests for correctness and security.",
    avatar_key: "avatar-01",
    prompt: "Review pull requests carefully before approving.",
    recommended_skills: ["code-review"],
    required_connectors: ["github"],
    preset_schedules: [
      {
        id: "pr-queue-digest",
        name: "Daily PR queue digest",
        schedule: "Weekdays 09:30",
        prompt: "Summarize open pull requests.",
        enabled: false,
      },
    ],
    report_first_rules: [
      "Summarize findings before pushing any commit or comment.",
    ],
    starter_default: false,
  },
  {
    id: "feishu-office-assistant",
    name: "Feishu Office Assistant",
    category: "personal",
    description: "Coordinates Feishu mail, calendar, and meeting summaries.",
    avatar_key: "avatar-02",
    prompt: "Assist with Feishu mail, calendar, and structured summaries.",
    recommended_skills: ["teamhub-files"],
    required_connectors: ["feishu-mail", "feishu-calendar"],
    preset_schedules: [],
    report_first_rules: ["Draft replies for approval before sending."],
    starter_default: false,
  },
];

describe("AgentTemplateGallery", () => {
  it("filters by category and search query and renders template preview details", () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <AgentTemplateGallery
        onSelectTemplate={onSelect}
        selectedTemplateId={null}
        templates={SAMPLE_TEMPLATES}
      />,
    );

    expect(screen.getByText("PR Review Partner")).toBeVisible();
    expect(screen.getByText("Feishu Office Assistant")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Personal" }));
    expect(screen.queryByText("PR Review Partner")).toBeNull();
    expect(screen.getByText("Feishu Office Assistant")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "All" }));
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search Agent templates" }),
      { target: { value: "github" } },
    );
    expect(screen.getByText("PR Review Partner")).toBeVisible();
    expect(screen.queryByText("Feishu Office Assistant")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /PR Review Partner/i }));
    expect(onSelect).toHaveBeenCalledWith(SAMPLE_TEMPLATES[0]);

    rerender(
      <AgentTemplateGallery
        onSelectTemplate={onSelect}
        selectedTemplateId="pr-review"
        templates={SAMPLE_TEMPLATES}
      />,
    );
    expect(screen.getByText("github")).toBeVisible();
    expect(screen.getByText("code-review")).toBeVisible();
    expect(screen.getByText("Disabled by default")).toBeVisible();
    expect(
      screen.getByText(
        "Summarize findings before pushing any commit or comment.",
      ),
    ).toBeVisible();
  });
});

describe("QuickCreateLocalAgentDialog with templates", () => {
  it("creates an Agent from a selected template sending template_id", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptTenantAgentCreation(runtime);
    const createdPayloads: TeamHubTenantAgentCreateInput[] = [];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agent-templates", () => ({
      items: SAMPLE_TEMPLATES,
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "comp-1",
          display_name: "Mac Studio",
          hostname: "mac-studio.local",
          platform: "darwin",
          status: "online",
          workspace_grants: [
            {
              grant_id: "grant-1",
              root_path: "/workspace",
              writable: true,
            },
          ],
          runtimes: [
            {
              type: "codex",
              status: "ready",
              models: [
                {
                  id: "gpt-5",
                  display_name: "GPT-5",
                  allowed_reasoning_effort: ["medium"],
                },
              ],
            },
          ],
        },
      ],
      page: { has_more: false },
    }));
    runtime.server.on("POST", "/v0/tenants/{tenantId}/agents", ({ body }) => {
      const input = body as TeamHubTenantAgentCreateInput;
      createdPayloads.push(input);
      const now = new Date().toISOString();
      return {
        actor: {
          created_at: now,
          display_name: input.name,
          handle: "@pr_review_partner",
          id: "actor-tpl-agent",
          kind: "agent" as const,
          tenant_id: "tenant-northstar",
        },
        agent_management_id: "agent-mgmt-tpl",
        agent_type: input.agent_type ?? "general",
        created_at: now,
        deployment_mode: "local",
        description: input.description ?? "",
        disabled: false,
        prompt: input.instructions ?? "",
        represented_human_actor_id: runtime.seed.identity.actors[0]!.id,
        revision: 1,
        updated_at: now,
      };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onClose = vi.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <QuickCreateLocalAgentDialog
              onClose={onClose}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const templateBtn = await screen.findByRole("button", {
      name: /PR Review Partner/i,
    });
    fireEvent.click(templateBtn);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => {
      expect(createdPayloads).toHaveLength(1);
    });
    expect(createdPayloads[0]).toMatchObject({
      template_id: "pr-review",
      name: "PR Review Partner",
      avatar_key: "avatar-01",
      instructions: "Review pull requests carefully before approving.",
    });
  });

  it("opens directly in .linger-agent.zip import mode and exposes package import when templates are empty", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agent-templates", () => ({
      items: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "comp-1",
          display_name: "Mac Studio",
          hostname: "mac-studio.local",
          platform: "darwin",
          status: "online",
          workspace_grants: [
            {
              grant_id: "grant-1",
              root_path: "/workspace",
              writable: true,
            },
          ],
          runtimes: [
            {
              type: "codex",
              status: "ready",
              models: [
                {
                  id: "gpt-5",
                  display_name: "GPT-5",
                  allowed_reasoning_effort: ["medium"],
                },
              ],
            },
          ],
        },
      ],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <QuickCreateLocalAgentDialog
              initialPackageMode="import"
              onClose={vi.fn()}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("agent-package-import-panel"),
    ).toBeVisible();
    await waitFor(() => {
      expect(
        screen.getByText(
          "Confirmed import uses your selected Computer, Runtime, and Model.",
        ),
      ).toBeVisible();
    });

    fireEvent.click(screen.getByRole("button", { name: "Back to templates" }));

    const quickImportBtn = await screen.findByRole("button", {
      name: "Import Package (.linger-agent.zip)",
    });
    expect(quickImportBtn).toBeVisible();
    fireEvent.click(quickImportBtn);

    expect(
      await screen.findByTestId("agent-package-import-panel"),
    ).toBeVisible();
  });
});

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentTemplateCategory,
  TeamHubAgentTemplatePackage,
  TeamHubTenantAgentCreateInput,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  acceptTenantAgentCreation,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { AgentTemplateGallery } from "./agent-template-gallery";
import { QuickCreateLocalAgentDialog } from "./quick-create-local-agent-dialog";

afterEach(() => {
  resetLanguageForTest();
});

interface StarterTemplateJson {
  id: string;
  name: string;
  category: TeamHubAgentTemplateCategory;
  description: string;
  avatar_key: string;
  instructions: string;
  skill_ids: string[];
  required_connectors: string[];
  preset_schedules: {
    id: string;
    name: string;
    schedule: string;
    prompt: string;
    enabled: boolean;
  }[];
  report_first_rules: string[];
  starter_default: boolean;
}

function loadBuiltinStarterTemplates(): TeamHubAgentTemplatePackage[] {
  const starterDir = resolve(
    process.cwd(),
    "../teamhub/internal/agentregistry/starter",
  );
  return readdirSync(starterDir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((fileName) => {
      const raw = JSON.parse(
        readFileSync(join(starterDir, fileName), "utf8"),
      ) as StarterTemplateJson;
      return {
        id: raw.id,
        name: raw.name,
        category: raw.category,
        description: raw.description,
        avatar_key: raw.avatar_key,
        prompt: raw.instructions,
        recommended_skills: raw.skill_ids,
        required_connectors: raw.required_connectors,
        preset_schedules: raw.preset_schedules,
        report_first_rules: raw.report_first_rules,
        starter_default: raw.starter_default,
      };
    });
}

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

  it("localizes all 21 built-in template descriptions, preset schedules, cadences, and report-first rules in zh-CN", async () => {
    const builtinTemplates = loadBuiltinStarterTemplates();
    expect(builtinTemplates).toHaveLength(21);

    await setLanguage("zh-CN");
    const zhValues = new Set(Object.values(zhCN.agentTemplates));
    const onSelect = vi.fn();

    const { rerender } = render(
      <AgentTemplateGallery
        onSelectTemplate={onSelect}
        selectedTemplateId={null}
        templates={builtinTemplates}
      />,
    );

    for (const tpl of builtinTemplates) {
      rerender(
        <AgentTemplateGallery
          onSelectTemplate={onSelect}
          selectedTemplateId={tpl.id}
          templates={builtinTemplates}
        />,
      );

      expect(screen.queryByText(tpl.description)).toBeNull();
      for (const schedule of tpl.preset_schedules) {
        expect(screen.queryByText(schedule.name)).toBeNull();
        expect(screen.queryByText(`(${schedule.schedule})`)).toBeNull();
      }
      for (const rule of tpl.report_first_rules) {
        expect(screen.queryByText(rule)).toBeNull();
      }
    }

    // Spot-check PR Review Partner localized preview copy against zh-CN.json.
    rerender(
      <AgentTemplateGallery
        onSelectTemplate={onSelect}
        selectedTemplateId="pr-review"
        templates={builtinTemplates}
      />,
    );
    expect(
      screen.getAllByText(zhCN.agentTemplates.tplPrReviewDescription).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      screen.getByText(
        zhCN.agentTemplates.tplSchedulePrReviewWeekdayMorningName,
      ),
    ).toBeVisible();
    expect(
      screen.getByText(`(${zhCN.agentTemplates.tplCadenceWeekdays0900})`),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.agentTemplates.tplPrReviewRule1),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.agentTemplates.tplPrReviewRule2),
    ).toBeVisible();
    expect(
      zhValues.has(zhCN.agentTemplates.tplFeishuOfficeAssistantRule1),
    ).toBe(true);
  });

  it("falls back to raw backend strings for custom templates in zh-CN", async () => {
    await setLanguage("zh-CN");
    const customTemplate: TeamHubAgentTemplatePackage = {
      id: "custom-audit-bot",
      name: "Custom Audit Bot",
      category: "ops",
      description: "Runs custom audit playbooks across staging clusters.",
      avatar_key: "avatar-03",
      prompt: "Run custom audit playbooks.",
      recommended_skills: [],
      required_connectors: [],
      preset_schedules: [
        {
          id: "custom-audit-nightly",
          name: "Nightly audit sweep",
          schedule: "Daily at 02:00",
          prompt: "Run nightly audit.",
          enabled: false,
        },
      ],
      report_first_rules: ["Report audit summary before mutating staging."],
      starter_default: false,
    };

    render(
      <AgentTemplateGallery
        onSelectTemplate={vi.fn()}
        selectedTemplateId={customTemplate.id}
        templates={[customTemplate]}
      />,
    );

    expect(screen.getAllByText("Custom Audit Bot").length).toBeGreaterThan(0);
    expect(
      screen.getAllByText(customTemplate.description).length,
    ).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Nightly audit sweep")).toBeVisible();
    expect(screen.getByText("(Daily at 02:00)")).toBeVisible();
    expect(
      screen.getByText("Report audit summary before mutating staging."),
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
    expect(screen.getByRole("button", { name: "Create" })).toBeVisible();
    fireEvent.click(templateBtn);
    fireEvent.click(
      screen.getByRole("button", { name: "Create from template" }),
    );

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

  it("shows localized deployFromTemplate CTA in zh-CN when a template is selected", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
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

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <QuickCreateLocalAgentDialog
              onClose={vi.fn()}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const templateBtn = await screen.findByRole("button", {
      name: new RegExp(zhCN.agentTemplates.tplPrReviewName),
    });
    expect(
      screen.getByRole("button", { name: zhCN.createAgent.create }),
    ).toBeVisible();

    fireEvent.click(templateBtn);
    expect(
      screen.getByRole("button", {
        name: zhCN.agentTemplates.deployFromTemplate,
      }),
    ).toBeVisible();
  });
});

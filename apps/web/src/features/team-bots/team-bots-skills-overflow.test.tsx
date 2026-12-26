import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { SkillsSettingsPage } from "@/features/skills/skills-settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { TeamBotsSettingsPage } from "./team-bots-page";
import type {
  TeamBotKnowledgeListResponse,
  TeamBotLeakAuditListResponse,
  TeamBotPrivateSessionResponse,
  TeamBotRecord,
} from "./team-bots-queries";

afterEach(() => {
  cleanup();
});

const NOW = "2026-12-26T10:00:00Z";

function repeatToLength(seed: string, length: number): string {
  let result = "";
  while (result.length < length) {
    result += seed;
  }
  return result.slice(0, length);
}

// Escaped CJK + ASCII + Emoji seeds keep the repository English-only while
// exercising real multibyte unbroken strings at runtime.
const UNBROKEN_BOT_NAME = repeatToLength(
  "\u8d85\u957f\u65e0\u65ad\u884cUltraLongBotName\ud83d\ude80\ud83d\udd25",
  500,
);
const UNBROKEN_BOT_SLUG = repeatToLength(
  "ultra-long-unbroken-team-bot-slug-0123456789",
  500,
);
const UNBROKEN_BOT_DESC = repeatToLength(
  "\u65e0\u65ad\u884c\u63cf\u8ff0UnbrokenBotDescription\u26a1\ud83e\uddea",
  500,
);
const UNBROKEN_BOT_GROUP = repeatToLength(
  "\u8d85\u957f\u5206\u7ec4\u6807\u7b7eUltraLongAllowedGroup\ud83d\udd12",
  500,
);
const UNBROKEN_PRIVATE_BODY = repeatToLength(
  "\u79c1\u5bc6\u6d88\u606fUnbrokenPrivateBody\ud83d\udd10",
  300,
);
const UNBROKEN_MEMORY_KEY = repeatToLength(
  "unbroken_memory_key_\u8bb0\u5fc6\u952e",
  160,
);
const UNBROKEN_SKILL_PACKAGE = repeatToLength(
  "ultra-long-skill-pkg-\u6280\u80fd\u5305\u540d\ud83d\ude80",
  200,
);
const UNBROKEN_SKILL_DESC = repeatToLength(
  "\u8d85\u957f\u6280\u80fd\u63cf\u8ff0UnbrokenSkillDescription\u26a1",
  500,
);

function makeStressBot(): TeamBotRecord {
  return {
    id: "tbot_stress_1",
    tenant_id: "tenant-northstar",
    slug: UNBROKEN_BOT_SLUG,
    display_name: UNBROKEN_BOT_NAME,
    description: UNBROKEN_BOT_DESC,
    visibility_scope: "groups",
    allowed_groups: [UNBROKEN_BOT_GROUP],
    shared_instructions: "Follow workspace security policy.",
    shared_skill_ids: [],
    shared_document_ids: [],
    enterprise_connector_ids: [],
    leak_guard_mode: "strict_block",
    knowledge_revision: 4,
    approved_knowledge_count: 1,
    pending_contribution_count: 1,
    status: "active",
    created_by_account_id: "account-jenny",
    created_at: NOW,
    updated_at: NOW,
  };
}

describe("Team Bots and Skills settings extreme unbroken overflow containment (#2572)", () => {
  it("contains 500-char unbroken mixed CJK/ASCII/Emoji Team Bot cards, pills, and detail panels under StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const bot = makeStressBot();

    runtime.server.on("GET", "/v0/tenants/{tenantId}/team-bots", () => ({
      caller_role: "admin",
      can_manage: true,
      items: [bot],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/team-bots/{botId}/private/session",
      (): TeamBotPrivateSessionResponse => ({
        session_id: "tbsess_stress",
        team_bot_id: bot.id,
        encrypted_at_rest: true,
        admin_access_blocked: true,
        messages: [
          {
            id: "tbmsg_stress",
            session_id: "tbsess_stress",
            sender_role: "member",
            body: UNBROKEN_PRIVATE_BODY,
            created_at: NOW,
          },
        ],
        memories: [
          {
            id: "tbmem_stress",
            memory_key: UNBROKEN_MEMORY_KEY,
            content: UNBROKEN_PRIVATE_BODY,
            created_at: NOW,
            updated_at: NOW,
          },
        ],
        connectors: [
          {
            id: "tbconn_stress",
            connector_id: UNBROKEN_MEMORY_KEY,
            connector_label: UNBROKEN_BOT_NAME,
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
            id: "tbsk_stress",
            team_bot_id: bot.id,
            title: UNBROKEN_BOT_NAME,
            summary: UNBROKEN_BOT_DESC,
            content_markdown: UNBROKEN_PRIVATE_BODY,
            tags: [],
            approved_by_account_id: "account-jenny",
            approved_at: NOW,
          },
        ],
        contributions: [],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/team-bots/{botId}/leak-audit",
      (): TeamBotLeakAuditListResponse => ({
        items: [
          {
            id: "tbleak_stress",
            team_bot_id: bot.id,
            room_id: UNBROKEN_BOT_SLUG,
            action: "blocked",
            detector_kinds: ["private_chat_overlap"],
            match_count: 1,
            protected_member_count: 1,
            occurred_at: NOW,
          },
        ],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter
              initialEntries={["/t/tenant-northstar/settings/team-bots"]}
            >
              <Routes>
                <Route
                  element={<TeamBotsSettingsPage />}
                  path="/t/:tenantId/settings/team-bots"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const card = await screen.findByRole("button", {
      name: new RegExp(UNBROKEN_BOT_NAME.slice(0, 24)),
    });
    expect(card).toHaveClass("min-w-0", "overflow-hidden");

    const nameEl = within(card).getByText(UNBROKEN_BOT_NAME);
    expect(nameEl).toHaveClass(
      "truncate",
      "break-words",
      "[overflow-wrap:anywhere]",
    );

    const slugEl = within(card).getByText(`@${UNBROKEN_BOT_SLUG}`);
    expect(slugEl).toHaveClass(
      "truncate",
      "break-words",
      "[overflow-wrap:anywhere]",
    );

    const descEl = within(card).getByText(UNBROKEN_BOT_DESC);
    expect(descEl).toHaveClass(
      "line-clamp-2",
      "min-w-0",
      "max-w-full",
      "break-words",
      "[overflow-wrap:anywhere]",
    );

    const groupPillText = within(card).getByText(
      new RegExp(UNBROKEN_BOT_GROUP.slice(0, 24)),
    );
    expect(groupPillText).toHaveClass("min-w-0", "max-w-full", "truncate");
    const badgeRow = groupPillText.closest(".town-badge")?.parentElement;
    expect(badgeRow).not.toBeNull();
    expect(badgeRow).toHaveClass(
      "min-w-0",
      "max-w-full",
      "[&>.town-badge]:min-w-0!",
      "[&>.town-badge]:max-w-full!",
      "[&>.town-badge]:shrink!",
    );

    // Detail private layer sections and unbroken message/memory text are contained.
    const privateMessageEl = (
      await screen.findAllByText(UNBROKEN_PRIVATE_BODY)
    )[0]!;
    expect(privateMessageEl).toHaveClass(
      "break-words",
      "[overflow-wrap:anywhere]",
    );
    expect(privateMessageEl.closest("section")).toHaveClass(
      "min-w-0",
      "overflow-hidden",
    );

    const memoryKeyEl = screen.getAllByText(UNBROKEN_MEMORY_KEY)[0]!;
    expect(memoryKeyEl).toHaveClass("break-words", "[overflow-wrap:anywhere]");

    // Shared knowledge detail tab also wraps long unbroken titles and content.
    fireEvent.click(screen.getByRole("tab", { name: "Shared Knowledge" }));
    const knowledgeHeading = await screen.findByText(UNBROKEN_BOT_NAME, {
      selector: "li p",
    });
    expect(knowledgeHeading).toHaveClass(
      "break-words",
      "[overflow-wrap:anywhere]",
    );
    expect(knowledgeHeading.closest("li")).toHaveClass(
      "min-w-0",
      "overflow-hidden",
    );

    const mainEl = container.querySelector("main");
    expect(mainEl).toHaveClass("min-w-0");
  });

  it("contains 200-char unbroken package_name, 500-char description, badges, and detail h2 in SkillsSettingsPage under StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "disabled",
        config_schema: {},
        created_at: NOW,
        created_by_actor_id: "actor-jenny",
        description: UNBROKEN_SKILL_DESC,
        file_count: 2,
        manifest_version: "1.0.0",
        name: UNBROKEN_SKILL_PACKAGE,
        owner_actor_id: "actor-jenny",
        package_name: UNBROKEN_SKILL_PACKAGE,
        package_sha256: "a".repeat(64),
        size_bytes: 2048,
        skill_id: "skill-stress-overflow",
        tenant_id: "tenant-northstar",
        updated_at: NOW,
        updated_by_actor_id: "actor-jenny",
      },
      {
        access_scope: "tenant",
        availability: "active",
        config_schema: {},
        created_at: NOW,
        created_by_actor_id: "actor-jenny",
        description: "Short normal skill description.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "pr-review-checklist",
        package_name: "pr-review-checklist",
        package_sha256: "b".repeat(64),
        size_bytes: 512,
        skill_id: "skill-short-normal",
        tenant_id: "tenant-northstar",
        updated_at: NOW,
        updated_by_actor_id: "actor-jenny",
      },
    ];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
      ({ params }) => ({
        agent_actor_id: params.agentId,
        binding_version: 1,
        items: [],
      }),
    );

    const router = createMemoryRouter(
      [
        {
          element: <SkillsSettingsPage />,
          path: "/t/:tenantId/settings/skills",
        },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/settings/skills?skill=skill-stress-overflow",
        ],
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const catalogList = await screen.findByRole("list", { name: "Library" });
    expect(catalogList).toHaveClass("min-w-0", "overflow-x-hidden");

    const stressButton = within(catalogList).getByRole("button", {
      name: new RegExp(UNBROKEN_SKILL_PACKAGE.slice(0, 24)),
    });
    expect(stressButton).toHaveClass("min-w-0", "overflow-hidden");
    expect(stressButton.closest("li")).toHaveClass(
      "min-w-0",
      "overflow-hidden",
    );

    const listPkgName = within(stressButton).getByText(
      `/${UNBROKEN_SKILL_PACKAGE}`,
    );
    expect(listPkgName).toHaveClass(
      "min-w-0",
      "truncate",
      "break-words",
      "[overflow-wrap:anywhere]",
    );

    const listDesc = within(stressButton).getByText(UNBROKEN_SKILL_DESC);
    expect(listDesc).toHaveClass(
      "line-clamp-2",
      "min-w-0",
      "max-w-full",
      "break-words",
      "[overflow-wrap:anywhere]",
    );

    const listBadge = within(stressButton).getByText("Personal");
    expect(listBadge).toHaveClass("max-w-full", "truncate");

    const detailHeading = await screen.findByRole("heading", {
      level: 2,
      name: `/${UNBROKEN_SKILL_PACKAGE}`,
    });
    expect(detailHeading).toHaveClass(
      "min-w-0",
      "max-w-full",
      "break-words",
      "[overflow-wrap:anywhere]",
    );

    const detailSection = detailHeading.closest("section");
    expect(detailSection).not.toBeNull();
    expect(detailSection).toHaveClass("min-w-0", "overflow-hidden");

    const detailHeader = detailHeading.closest("header");
    expect(detailHeader).not.toBeNull();
    expect(detailHeader).toHaveClass("min-w-0");

    const detailDesc = within(detailHeader!).getByText(UNBROKEN_SKILL_DESC);
    expect(detailDesc).toHaveClass(
      "min-w-0",
      "max-w-full",
      "break-words",
      "[overflow-wrap:anywhere]",
    );

    const detailDisabledBadge = within(detailHeader!).getByText("Disabled");
    expect(detailDisabledBadge).toHaveClass("max-w-full", "truncate");
  });
});

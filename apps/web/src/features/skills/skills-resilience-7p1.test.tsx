import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { AgentSkillsManager } from "./agent-skills-manager";
import { LocalSkillsPanel } from "./local-skills-panel";
import { SkillUploadDialog } from "./skill-upload-dialog";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const TENANT_ID = "tenant-northstar";
const AGENT_ID = "actor-agent-codex";
const ENOENT_DETAIL = "ENOENT: open /var/run/secret.sock";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
}

function makeAgent(id = AGENT_ID, displayName = "Codex"): TeamHubTenantAgent {
  return {
    actor: {
      display_name: displayName,
      id,
      kind: "agent",
      tenant_id: TENANT_ID,
    },
    created_by: {
      display_name: "Jenny Bin",
      id: "actor-jenny",
      kind: "human",
      tenant_id: TENANT_ID,
    },
    runtime: {
      model: "model-1",
      placement: { type: "cloud" },
    },
    skill_bindings: [],
  } as unknown as TeamHubTenantAgent;
}

describe("Skills sibling components resilience (AgentSkillsManager, LocalSkillsPanel, SkillUploadDialog)", () => {
  describe("AgentSkillsManager", () => {
    it("normalizes skill-manifests with null names without crashing and redacts ENOENT on binding mutations", async () => {
      const runtime = createTestTeamHubRuntime();
      const now = "2026-12-20T00:00:00Z";
      const agent = makeAgent();

      const boundManifest = {
        access_scope: "owner" as const,
        availability: "active" as const,
        config_schema: {
          properties: {
            mode: { type: "string" },
          },
          type: "object",
        },
        created_at: now,
        created_by_actor_id: "actor-jenny",
        description: "Bound configurable skill.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "bound-skill",
        owner_actor_id: "actor-jenny",
        package_name: "bound-skill",
        package_sha256: "a".repeat(64),
        size_bytes: 128,
        skill_id: "skill-bound",
        tenant_id: TENANT_ID,
        updated_at: now,
        updated_by_actor_id: "actor-jenny",
      };

      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [agent],
        page: { has_more: false },
      }));
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
        () => ({
          binding_version: 2,
          items: [
            {
              config: { mode: "fast" },
              enabled: true,
              skill: {
                manifest_version: "1.0.0",
                skill_id: "skill-bound",
              },
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/skill-manifests",
        () => ({
          items: [
            null,
            {
              access_scope: "tenant",
              availability: "active",
              created_at: now,
              description: null,
              manifest_version: "1.0.0",
              name: null,
              package_name: null,
              skill_id: "skill-null-name",
            },
            {
              ...boundManifest,
              name: "library-alpha",
              package_name: "library-alpha",
              skill_id: "skill-library-alpha",
            },
            boundManifest,
          ],
          page: { has_more: false },
        }),
      );

      let putAttempts = 0;
      runtime.server.on(
        "PUT",
        "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
        () => {
          putAttempts += 1;
          if (putAttempts === 1) {
            return teamHubErrorResponse(
              500,
              "STORAGE_UNAVAILABLE",
              ENOENT_DETAIL,
            );
          }
          return teamHubErrorResponse(
            409,
            "CONFLICT",
            "Skill already installed",
          );
        },
      );
      runtime.server.on(
        "DELETE",
        "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
        () => teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
      );

      render(
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <AgentSkillsManager agentId={AGENT_ID} tenantId={TENANT_ID} />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      // Renders cleanly despite name: null manifest and opens Library picker without crashing .localeCompare.
      expect(await screen.findByText("/bound-skill")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "From Library" }));
      const picker = await screen.findByRole("dialog", {
        name: "Add from Library",
      });
      expect(within(picker).getByText("/library-alpha")).toBeVisible();
      expect(within(picker).getByText("/skill-null-name")).toBeVisible();
      fireEvent.click(within(picker).getByRole("button", { name: "Close" }));

      // Toggle mutation 500 ENOENT -> redacted localized fallback.
      const toggleSwitch = screen.getByRole("switch", {
        name: "Disable /bound-skill",
      });
      fireEvent.click(toggleSwitch);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Skill binding could not be updated.");
      expect(alert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

      // Subsequent legitimate domain error is preserved.
      await waitFor(() => expect(toggleSwitch).toBeEnabled());
      fireEvent.click(toggleSwitch);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Skill already installed",
      );

      // Unbind mutation 500 ENOENT -> redacted localized fallback.
      fireEvent.click(
        screen.getByRole("button", { name: "Actions for /bound-skill" }),
      );
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Remove from Agent" }),
      );
      const confirmDialog = await screen.findByRole("dialog", {
        name: "Remove /bound-skill?",
      });
      fireEvent.click(
        within(confirmDialog).getByRole("button", { name: "Remove" }),
      );
      const confirmAlert = await within(confirmDialog).findByRole("alert");
      expect(confirmAlert).toHaveTextContent(
        "Skill binding could not be updated.",
      );
      expect(confirmAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
    });
  });

  describe("LocalSkillsPanel", () => {
    it("normalizes scan items with name: null, enforces sync useRef locks on Import / Confirm Import / Bind, and redacts 200 OK null + ENOENT", async () => {
      const runtime = createTestTeamHubRuntime();
      const computerId = "comp-local-1";

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              computer_id: computerId,
              display_name: "Dev Laptop",
              runtimes: [{ type: "codex" }],
              status: "online",
            },
          ],
          page: { has_more: false },
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/skill-manifests",
        () => ({
          items: [
            {
              access_scope: "owner",
              availability: "active",
              created_at: "2026-12-20T00:00:00Z",
              name: null,
              package_name: null,
              skill_id: "skill-null-owner",
            },
          ],
          page: { has_more: false },
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
        () => ({
          items: [
            null,
            {
              candidate_ref: "c-null",
              description: null,
              file_count: 1,
              importability: "ready",
              name: null,
              package_sha256: "0".repeat(64),
              risk_flags: [],
              size_bytes: 64,
            },
            {
              candidate_ref: "c-ready",
              description: "Plain ready skill.",
              file_count: 1,
              importability: "ready",
              name: "alpha-local",
              package_sha256: "1".repeat(64),
              risk_flags: [],
              size_bytes: 128,
            },
            {
              candidate_ref: "c-scripts",
              description: "Scripted skill requiring confirm.",
              file_count: 2,
              importability: "ready",
              name: "beta-scripts",
              package_sha256: "2".repeat(64),
              risk_flags: ["contains_scripts"],
              size_bytes: 256,
            },
          ],
        }),
      );

      let importCalls = 0;
      let releaseImport!: () => void;
      let importAttempt = 0;
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-imports",
        async ({ body }) => {
          importCalls += 1;
          importAttempt += 1;
          const skillName =
            (body as { skill_name?: string } | undefined)?.skill_name ??
            "alpha-local";
          if (importAttempt === 1) {
            await new Promise<void>((resolve) => {
              releaseImport = resolve;
            });
            return teamHubErrorResponse(
              500,
              "STORAGE_UNAVAILABLE",
              ENOENT_DETAIL,
            );
          }
          if (importAttempt === 2) {
            await new Promise<void>((resolve) => {
              releaseImport = resolve;
            });
            return teamHubErrorResponse(
              500,
              "STORAGE_UNAVAILABLE",
              ENOENT_DETAIL,
            );
          }
          return {
            manifest: {
              access_scope: "owner",
              availability: "active",
              created_at: "2026-12-20T00:00:00Z",
              file_count: 1,
              manifest_version: "1.0.0",
              name: skillName,
              package_name: skillName,
              skill_id: `skill-${skillName}`,
            },
            updated_existing: false,
          };
        },
      );

      let bindingsAttempt = 0;
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
        () => {
          bindingsAttempt += 1;
          if (bindingsAttempt === 1) {
            return new Response("null", {
              headers: { "Content-Type": "application/json" },
              status: 200,
            });
          }
          return { binding_version: 5, items: [] };
        },
      );

      let putBindCalls = 0;
      let releaseBind!: () => void;
      runtime.server.on(
        "PUT",
        "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
        async () => {
          putBindCalls += 1;
          await new Promise<void>((resolve) => {
            releaseBind = resolve;
          });
          return {
            config: {},
            enabled: true,
            skill: {
              manifest_version: "1.0.0",
              skill_id: "skill-beta-scripts",
            },
          };
        },
      );

      render(
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LocalSkillsPanel
              fixedComputerId={computerId}
              fixedRuntimeType="codex"
              targetAgentId={AGENT_ID}
              targetAgentName="Codex"
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      // Scan items with name: null normalize cleanly without crashing.
      expect(await screen.findByText("/alpha-local")).toBeVisible();
      expect(screen.getByText("/beta-scripts")).toBeVisible();
      expect(screen.getByText("/c-null")).toBeVisible();

      // 1. Direct Import same-tick double-click -> strictly 1 POST, ENOENT redacted.
      const importAlphaBtn = screen.getByRole("button", {
        name: "Import to Library: /alpha-local",
      });
      fireEvent.click(importAlphaBtn);
      fireEvent.click(importAlphaBtn);
      await waitFor(() => expect(importCalls).toBe(1));
      releaseImport();
      const importAlert = await screen.findByRole("alert");
      expect(importAlert).toHaveTextContent(
        "Local Skill could not be imported.",
      );
      expect(importAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
      expect(importCalls).toBe(1);

      // 2. Confirm Import same-tick double-click -> strictly 1 POST, ENOENT redacted, retry succeeds.
      fireEvent.click(
        screen.getByRole("button", {
          name: "Import to Library: /beta-scripts",
        }),
      );
      const confirmDialog = await screen.findByRole("dialog", {
        name: "Import /beta-scripts with scripts?",
      });
      const confirmBtn = within(confirmDialog).getByRole("button", {
        name: "Import to Library",
      });
      fireEvent.click(confirmBtn);
      fireEvent.click(confirmBtn);
      await waitFor(() => expect(importCalls).toBe(2));
      releaseImport();
      const confirmAlert = await within(confirmDialog).findByRole("alert");
      expect(confirmAlert).toHaveTextContent(
        "Local Skill could not be imported.",
      );
      expect(confirmAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

      await waitFor(() => expect(confirmBtn).toBeEnabled());
      fireEvent.click(confirmBtn);
      await waitFor(() => expect(importCalls).toBe(3));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      // 3. Bind to Agent: 200 OK null skill-bindings fails closed with zero TypeError leak.
      const bindBtn = await screen.findByRole("button", {
        name: "Bind to Codex",
      });
      fireEvent.click(bindBtn);
      const bindAlert = await screen.findByRole("alert");
      expect(bindAlert).toHaveTextContent(
        "Skill binding could not be updated.",
      );
      expect(bindAlert.textContent).not.toMatch(
        /TypeError|Cannot read properties|binding_version/i,
      );
      expect(putBindCalls).toBe(0);

      // 4. Retry Bind to Agent with same-tick double-click -> strictly 1 PUT.
      await waitFor(() => expect(bindBtn).toBeEnabled());
      fireEvent.click(bindBtn);
      fireEvent.click(bindBtn);
      await waitFor(() => expect(putBindCalls).toBe(1));
      releaseBind();
      expect(
        await screen.findByText('Bound "/beta-scripts" to Codex.'),
      ).toBeVisible();
      expect(putBindCalls).toBe(1);
    });
  });

  describe("SkillUploadDialog", () => {
    it("fails closed on 200 OK null publish response, redacts 500 ENOENT, and preserves domain errors", async () => {
      const runtime = createTestTeamHubRuntime();
      let publishAttempt = 0;
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/skill-manifests",
        () => {
          publishAttempt += 1;
          if (publishAttempt === 1) {
            return new Response("null", {
              headers: { "Content-Type": "application/json" },
              status: 200,
            });
          }
          if (publishAttempt === 2) {
            return teamHubErrorResponse(
              500,
              "STORAGE_UNAVAILABLE",
              ENOENT_DETAIL,
            );
          }
          return teamHubErrorResponse(
            409,
            "SKILL_ALREADY_EXISTS",
            "Skill already installed",
          );
        },
      );

      render(
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <SkillUploadDialog
              agents={[]}
              initialMode="write"
              onClose={vi.fn()}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      fireEvent.change(screen.getByLabelText("Skill name (slash slug)"), {
        target: { value: "resilient-skill" },
      });
      fireEvent.change(screen.getByLabelText("Description"), {
        target: { value: "Verifies upload resilience." },
      });

      const createBtn = screen.getByRole("button", { name: "Create Skill" });

      // 1st submit: 200 OK null -> fail-closed localized alert, no V8 TypeError leak.
      fireEvent.click(createBtn);
      const alert1 = await screen.findByRole("alert");
      expect(alert1).toHaveTextContent("Skill binding could not be updated.");
      expect(alert1.textContent).not.toMatch(
        /TypeError|Cannot read properties|package_name/i,
      );

      // 2nd submit: 500 ENOENT -> redacted localized alert.
      await waitFor(() => expect(createBtn).toBeEnabled());
      fireEvent.click(createBtn);
      await waitFor(() => expect(publishAttempt).toBe(2));
      const alert2 = await screen.findByRole("alert");
      expect(alert2).toHaveTextContent("Skill binding could not be updated.");
      expect(alert2.textContent).not.toMatch(/ENOENT|secret\.sock/i);

      // 3rd submit: legitimate domain message preserved.
      await waitFor(() => expect(createBtn).toBeEnabled());
      fireEvent.click(createBtn);
      await waitFor(() => expect(publishAttempt).toBe(3));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Skill already installed",
      );
    });
  });
});

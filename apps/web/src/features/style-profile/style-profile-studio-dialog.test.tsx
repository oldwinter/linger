// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { HelperStyleProfileSection } from "./helper-style-profile-section";
import { PersonalStyleProfileCard } from "./personal-style-profile-card";
import { StyleProfileStudioDialog } from "./style-profile-studio-dialog";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("StyleProfileStudioDialog (100% local, Air-Gapped safe)", () => {
  it("analyzes pasted writing samples locally with zero uploads, saves style-profile.md, and mounts it to a helper", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/style-profile", () => ({
      exists: false,
      markdown: "",
      mirror_path: "profile/style-profile.md",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      has_more: false,
      items: [
        {
          actor: {
            created_at: "2026-12-01T00:00:00Z",
            display_name: "Email Drafter",
            id: "actor-writer-1",
            kind: "agent",
            tenant_id: "t-1",
          },
          agent_management_id: "mgmt-1",
          agent_type: "general",
          configuration_revision: 1,
          created_at: "2026-12-01T00:00:00Z",
          created_by: {
            created_at: "2026-12-01T00:00:00Z",
            display_name: "Owner",
            id: "actor-owner",
            kind: "human",
            tenant_id: "t-1",
          },
          description: "Draft replies",
          helper_purpose: "ongoing_help",
          instructions: "Draft concise emails.",
          status: "active",
          tenant_id: "t-1",
          updated_at: "2026-12-01T00:00:00Z",
          visibility_scope: "sponsor",
        },
      ],
    }));

    const attachedSources: Array<{
      id: string;
      agent_actor_id: string;
      source_kind: string;
      title: string;
      provenance_label?: string;
      content?: string;
    }> = [];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      () => ({ items: attachedSources }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      ({ body }) => {
        const req = body as {
          source_kind: string;
          title: string;
          provenance_label?: string;
          content?: string;
        };
        const created = {
          agent_actor_id: "actor-writer-1",
          content: req.content,
          id: "aks-style-1",
          provenance_label: req.provenance_label,
          source_kind: req.source_kind,
          title: req.title,
        };
        attachedSources.push(created);
        return created;
      },
    );

    const savedBodies: unknown[] = [];
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/style-profile",
      ({ body }) => {
        savedBodies.push(body);
        return {
          exists: true,
          markdown: (body as { markdown: string }).markdown,
          mirror_path: "profile/style-profile.md",
          updated_at: "2026-12-15T06:00:00Z",
        };
      },
    );

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ available: true, enabled: true }}>
            <MemoryRouter>
              <StyleProfileStudioDialog
                focusAgentId="actor-writer-1"
                onClose={vi.fn()}
                tenantId="t-1"
              />
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("style-profile-studio-dialog"),
    ).toBeVisible();
    expect(
      screen.getByText("100% on-device · 0 bytes sent externally"),
    ).toBeVisible();
    expect(screen.getByText("Air-Gapped ready")).toBeVisible();

    // Paste two historical sent messages separated by a blank line.
    const sentInput = screen.getByTestId("style-profile-sent-textarea");
    fireEvent.change(sentInput, {
      target: {
        value:
          "Quick update on the launch plan. Everything is green.\n\nThanks\n\n---\n\nQuick update on QA sign-off. Could you check item 2 before 4pm?\n\nThanks",
      },
    });

    fireEvent.click(screen.getByTestId("style-profile-analyze-button"));

    expect(
      await screen.findByTestId("style-profile-analyzed-status"),
    ).toHaveTextContent(
      "Analyzed 2 local samples on-device (0 bytes uploaded).",
    );

    const editor = screen.getByTestId("style-profile-markdown-editor");
    expect((editor as HTMLTextAreaElement).value).toContain(
      "# Personal Writing Style Profile",
    );
    expect((editor as HTMLTextAreaElement).value).toContain(
      "## Opening Habits",
    );
    expect((editor as HTMLTextAreaElement).value).toContain(
      "## Banned AI-Cliche Phrases",
    );
    expect((editor as HTMLTextAreaElement).value).toContain("quick update");

    // Save locally to TeamHub / Vault Mirror.
    fireEvent.click(screen.getByTestId("style-profile-save-button"));
    expect(
      await screen.findByTestId("style-profile-saved-notice"),
    ).toBeVisible();
    expect(savedBodies).toHaveLength(1);

    // Mount style-profile.md onto the writing helper.
    const mountButton = await screen.findByTestId(
      "style-mount-toggle-actor-writer-1",
    );
    fireEvent.click(mountButton);

    await waitFor(() => {
      expect(attachedSources).toHaveLength(1);
    });
    expect(attachedSources[0]).toMatchObject({
      provenance_label: "style-profile.md",
      source_kind: "note",
      title: "Personal Writing Style Profile",
    });
  });

  it("survives {exists: true, markdown: null} on entry cards and blocks same-tick double submit on save/mount (#1487)", async () => {
    const runtime = createTestTeamHubRuntime();
    let putCalls = 0;
    let attachCalls = 0;
    const resolvers: { put?: () => void; attach?: () => void } = {};

    runtime.server.on("GET", "/v0/tenants/{tenantId}/style-profile", () => ({
      exists: true,
      markdown: null as unknown as string,
      mirror_path: "profile/style-profile.md",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      has_more: false,
      items: [
        {
          actor: {
            created_at: "2026-12-01T00:00:00Z",
            display_name: "Writer",
            id: "actor-writer-2",
            kind: "agent",
            tenant_id: "t-1",
          },
          agent_management_id: "mgmt-2",
          agent_type: "general",
          configuration_revision: 1,
          created_at: "2026-12-01T00:00:00Z",
          created_by: {
            created_at: "2026-12-01T00:00:00Z",
            display_name: "Owner",
            id: "actor-owner",
            kind: "human",
            tenant_id: "t-1",
          },
          description: "Draft replies",
          helper_purpose: "ongoing_help",
          instructions: "Draft concise emails.",
          runtime: {
            agent_id: "actor-writer-2",
            engine: "claude",
            model_id: "claude-sonnet-4-5",
            placement: { computer_id: "comp-1", mode: "local" },
          },
          status: "active",
          updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      () => ({ items: [] }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/style-profile",
      async ({ body }) => {
        putCalls += 1;
        await new Promise<void>((resolve) => {
          resolvers.put = resolve;
        });
        return {
          exists: true,
          markdown: (body as { markdown: string }).markdown,
          mirror_path: "profile/style-profile.md",
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      async () => {
        attachCalls += 1;
        await new Promise<void>((resolve) => {
          resolvers.attach = resolve;
        });
        return {
          created_at: "2026-12-15T00:00:00Z",
          id: "src-lock-1",
          source_kind: "note",
          title: "Personal Writing Style Profile",
        };
      },
    );

    const queryClient = createAppQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider>
            <MemoryRouter>
              <PersonalStyleProfileCard tenantId="t-1" />
              <HelperStyleProfileSection
                agentActorId="actor-writer-2"
                canEdit
                tenantId="t-1"
              />
              <StyleProfileStudioDialog onClose={vi.fn()} tenantId="t-1" />
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("personal-style-profile-card"),
    ).toBeVisible();
    expect(screen.getByTestId("helper-style-profile-section")).toBeVisible();

    const editor = await screen.findByTestId("style-profile-markdown-editor");
    fireEvent.change(editor, {
      target: { value: "# My Style\nShort sentences." },
    });

    const saveBtn = screen.getByTestId("style-profile-save-button");
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);

    const mountBtn = await screen.findByTestId(
      "style-mount-toggle-actor-writer-2",
    );
    fireEvent.click(mountBtn);
    fireEvent.click(mountBtn);

    await waitFor(() => {
      expect(putCalls).toBe(1);
      expect(attachCalls).toBe(1);
    });
    resolvers.put?.();
    resolvers.attach?.();
  });
});

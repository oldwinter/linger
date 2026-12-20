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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { VaultMirrorClient } from "@/features/teamhub/teamhub-vault-mirror-client";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  CorrectionRuleCard,
  resetCorrectionRuleDismissalsForTest,
} from "./correction-rule-card";

function makeMessage(
  id: string,
  authorActorId: string,
  body: string,
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: authorActorId === "actor-owner" ? "Owner" : "Weekly Writer",
      id: authorActorId,
      kind: authorActorId === "actor-owner" ? "human" : "agent",
      tenant_id: "t-1",
    },
    created_at: "2026-12-15T06:00:00Z",
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: "room-1",
    room_seq: 1,
    segments: [{ content: body, type: "text" }],
    tenant_id: "t-1",
  };
}

function makeDirectHelper(): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Weekly Writer",
      id: "actor-helper",
      kind: "agent",
      tenant_id: "t-1",
    },
    agent_management_id: "mgmt-1",
    agent_type: "general",
    configuration_revision: 3,
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Owner",
      id: "actor-owner",
      kind: "human",
      tenant_id: "t-1",
    },
    description: "Draft weekly updates",
    helper_purpose: "ongoing_help",
    instructions:
      "## Role\nDraft weekly updates.\n\n## Never\n- Never send externally without confirmation",
    runtime: {
      model: "gpt-5",
      placement: {
        computer_id: "comp-1",
        runtime_type: "codex",
        type: "local",
        workspace_grant_id: "grant-1",
      },
    },
    skill_bindings: [],
    status: "active",
    tenant_id: "t-1",
    updated_at: "2026-12-01T00:00:00Z",
    visibility_scope: "sponsor",
  } as unknown as TeamHubTenantAgent;
}

describe("CorrectionRuleCard", () => {
  beforeEach(() => {
    resetCorrectionRuleDismissalsForTest();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function renderCard(directAgent = makeDirectHelper()) {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/proactive-rules",
      () => ({
        clues: [],
        divergences: [],
        mandates: [],
        rules: [],
        version: 1,
      }),
    );

    const createdPayloads: unknown[] = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/proactive-rules",
      ({ body }) => {
        createdPayloads.push(body);
        return {
          clues: [],
          divergences: [],
          mandates: [],
          rules: [
            {
              created_at: "2026-12-15T06:00:00Z",
              guideline_version: 2,
              id: "pr_0123456789abcdef0123456789abcdef",
              mandate: "none",
              pinned: false,
              promoted_at: "2026-12-15T06:00:00Z",
              source: "user",
              status: "active",
              text: (body as { text: string }).text,
            },
          ],
          version: 2,
        };
      },
    );

    const patchedAgents: unknown[] = [];
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      ({ body }) => {
        patchedAgents.push(body);
        return {
          ...makeDirectHelper(),
          configuration_revision: 4,
        };
      },
    );

    const restoreSpy = vi.fn().mockResolvedValue({
      applied_paths: ["profile/RULES.md"],
      mirror_synced_at: "2026-12-15T06:01:00Z",
      restored_from_snapshot_id: "snap_pre_rule_1",
      safety_snapshot_id: "snap_safety_2",
      skipped_items: [],
      status: {} as never,
    });
    const fakeMirror = {
      listSnapshots: vi.fn().mockResolvedValue({
        has_more: false,
        items: [
          {
            asset_count: 2,
            created_at: "2026-12-15T06:00:00Z",
            id: "snap_pre_rule_1",
            pinned: false,
            redaction_count: 0,
            scope: "workspace",
            total_bytes: 512,
            trigger: "pre_rules_edit",
          },
        ],
        total_bytes: 512,
        total_count: 1,
      }),
      restoreSnapshot: restoreSpy,
    } as unknown as VaultMirrorClient;

    const messages = [
      makeMessage("m1", "actor-owner", "Please stop using bullet lists"),
      makeMessage("m2", "actor-helper", "- point A"),
      makeMessage(
        "m3",
        "actor-owner",
        "Again, no bullet lists, use short paragraphs",
      ),
    ];

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <CorrectionRuleCard
              currentActorId="actor-owner"
              directAgent={directAgent}
              messages={messages}
              roomId="room-1"
              tenantId="t-1"
              vaultMirrorClient={fakeMirror}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    return { createdPayloads, patchedAgents, restoreSpy, runtime };
  }

  it("saves the same complete text to My Rules and the helper", async () => {
    const { createdPayloads, patchedAgents } = renderCard();
    const text = "a".repeat(159) + "\u{1F30D}" + "  " + "b".repeat(37);
    fireEvent.change(await screen.findByTestId("correction-rule-input"), {
      target: { value: text },
    });
    fireEvent.click(screen.getByTestId("correction-rule-confirm-button"));
    await screen.findByTestId("correction-rule-saved-banner");
    expect(createdPayloads).toMatchObject([{ text }]);
    expect(patchedAgents).toMatchObject([
      {
        instructions: expect.stringContaining("## Permanent Rules\n- " + text),
      },
    ]);
  });

  it("offers a personal-only save when the helper is full and never replaces its instructions", async () => {
    const rules = Array.from({ length: 20 }, (_, index) => "- Rule " + index);
    const { createdPayloads, patchedAgents } = renderCard({
      ...makeDirectHelper(),
      instructions: ["## Permanent Rules", ...rules].join("\n"),
    });
    const input = await screen.findByTestId("correction-rule-input");
    const confirm = screen.getByTestId("correction-rule-confirm-button");
    expect(confirm).toHaveAccessibleName("Save to My Rules only");
    expect(screen.getByText(/already has 20 permanent rules/)).toBeVisible();
    fireEvent.change(input, { target: { value: "Rule 0" } });
    expect(confirm).toHaveAccessibleName("Write rule");
    fireEvent.change(input, { target: { value: "Confirm the recipient." } });
    expect(confirm).toHaveAccessibleName("Save to My Rules only");
    fireEvent.click(confirm);
    expect(
      await screen.findByTestId("correction-rule-saved-banner"),
    ).toHaveTextContent("Saved to My Rules only.");
    expect(createdPayloads).toMatchObject([{ text: "Confirm the recipient." }]);
    expect(patchedAgents).toHaveLength(0);
  });

  it("shows a partial save when the helper rejects the update", async () => {
    const { runtime, createdPayloads } = renderCard();
    runtime.server.on("PATCH", "/v0/tenants/{tenantId}/agents/{agentId}", () =>
      teamHubErrorResponse(409, "CONFLICT"),
    );
    fireEvent.click(
      await screen.findByTestId("correction-rule-confirm-button"),
    );
    expect(
      await screen.findByTestId("correction-rule-saved-banner"),
    ).toHaveTextContent(
      "Saved to My Rules. Could not update this helper's instructions.",
    );
    expect(createdPayloads).toHaveLength(1);
    expect(screen.getByTestId("correction-rule-rollback-button")).toBeEnabled();
  });

  it("shows light confirmation card after 2 corrections, allows inline editing, saves rule + agent SOUL, and supports one-click Time Machine rollback", async () => {
    const { createdPayloads, patchedAgents, restoreSpy } = renderCard();
    expect(
      await screen.findByTestId("correction-rule-prompt-card"),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Noticed you reminded this preference 2 times. Save it as a permanent rule?",
      ),
    ).toBeVisible();

    const input = screen.getByTestId("correction-rule-input");
    fireEvent.change(input, {
      target: { value: "Use 2 short paragraphs, never bullet lists." },
    });

    fireEvent.click(screen.getByTestId("correction-rule-confirm-button"));
    // Same-tick second click must be blocked by synchronous useRef lock (#1502).
    fireEvent.click(screen.getByTestId("correction-rule-confirm-button"));

    expect(
      await screen.findByTestId("correction-rule-saved-banner"),
    ).toBeVisible();
    // Manage Rules link must route to /settings/my-rules, not dead /settings/rules (#1502).
    const manageLink = screen.getByRole("link", { name: "Manage rules" });
    expect(manageLink).toHaveAttribute("href", "/t/t-1/settings/my-rules");
    expect(createdPayloads).toEqual([
      {
        note: "Saved from repeated conversation correction",
        text: "Use 2 short paragraphs, never bullet lists.",
      },
    ]);
    expect(patchedAgents).toHaveLength(1);
    expect(
      (patchedAgents[0] as { instructions: string }).instructions,
    ).toContain(
      "## Permanent Rules\n- Use 2 short paragraphs, never bullet lists.",
    );

    // One-click Time Machine rollback restores the captured pre_rules_edit snapshot.
    fireEvent.click(screen.getByTestId("correction-rule-rollback-button"));
    await waitFor(() => {
      expect(restoreSpy).toHaveBeenCalledWith("t-1", "snap_pre_rule_1");
    });
    expect(
      screen.getByText(
        "Rolled back to the snapshot before this rule was added.",
      ),
    ).toBeVisible();
  });
});

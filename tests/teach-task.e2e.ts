import { describe } from "@e2e-dev/web";
import { expect } from "e2e";

import { test } from "./fixtures.ts";
import {
  MOCK_ANOTHER_ME_ACTOR_ID,
  MOCK_PRIMARY_ROOM_ID,
  MOCK_TENANT_ID,
} from "./support/mock-teamhub.ts";

describe(
  "Local Teach-a-Task end-to-end journey",
  { tags: ["teach-task"] },
  () => {
    test("launches from the Room menu, masks password and OTP during recording, saves Skill to Agent Vault, runs safe dry run, and prefills /automations", async ({
      app,
      authenticatedTeamhub,
      browser,
      screen,
    }) => {
      authenticatedTeamhub
        .override(
          "GET",
          new RegExp(`^/v0/tenants/${MOCK_TENANT_ID}/routines$`),
          () => ({
            json: { items: [] },
            status: 200,
          }),
        )
        .override(
          "POST",
          new RegExp(
            `^/v0/tenants/${MOCK_TENANT_ID}/agents/[^/]+/skill-packages$`,
          ),
          () => ({
            json: {
              agent_actor_id: MOCK_ANOTHER_ME_ACTOR_ID,
              binding_version: 1,
              config: {},
              enabled: true,
              id: "binding-teach-1",
              skill: {
                manifest_version: "1.0.0",
                name: "workspace-example-com-workflow",
                skill_id: "skill-teach-1",
              },
              tenant_id: MOCK_TENANT_ID,
              updated_at: new Date().toISOString(),
              updated_by_actor_id: "actor-owner",
            },
            status: 201,
          }),
        )
        .override(
          "POST",
          new RegExp(`^/v0/tenants/${MOCK_TENANT_ID}/vault-mirror/sync$`),
          () => ({
            json: {
              mirrored_at: new Date().toISOString(),
              synced_files: 1,
            },
            status: 200,
          }),
        )
        .override(
          "GET",
          new RegExp(`^/v0/tenants/${MOCK_TENANT_ID}/vault-mirror/tree$`),
          () => ({
            json: {
              entries: [
                {
                  relative_path:
                    "agents/another-me/skills/workspace-example-com-workflow/SKILL.md",
                },
              ],
            },
            status: 200,
          }),
        )
        .override("POST", /^\/v0\/rooms\/[^/]+\/side-chats$/, () => ({
          json: {
            created_at: new Date().toISOString(),
            id: "side-chat-teach-dry-1",
            kind: "btw",
            memory_excluded: true,
            parent_room_id: MOCK_PRIMARY_ROOM_ID,
            tenant_id: MOCK_TENANT_ID,
          },
          status: 201,
        }))
        .override(
          "GET",
          /^\/v0\/rooms\/side-chat-teach-dry-1\/messages$/,
          () => ({
            json: {
              items: [
                {
                  author: {
                    display_name: "Another Me",
                    id: MOCK_ANOTHER_ME_ACTOR_ID,
                    kind: "agent",
                    tenant_id: MOCK_TENANT_ID,
                  },
                  created_at: new Date().toISOString(),
                  id: "msg-teach-dry-1",
                  raw_message:
                    "Safe dry run passed: verified every step with credentials masked and approval redlines active.",
                  room_id: "side-chat-teach-dry-1",
                  room_seq: 1,
                  segments: [
                    {
                      content:
                        "Safe dry run passed: verified every step with credentials masked and approval redlines active.",
                      type: "text",
                    },
                  ],
                  tenant_id: MOCK_TENANT_ID,
                },
              ],
              page: { has_more: false },
            },
            status: 200,
          }),
        );

      await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);

      // Open Teach-a-Task from the active Room menu.
      await screen
        .getByRole("main", "Room Release HQ")
        .getByRole("button", "More actions for Release HQ")
        .tap();
      await screen.getByRole("menuitem", "Show Assistant How").tap();
      await expect(screen.getByTestId("teach-task-studio")).toBeVisible();
      await expect(
        screen.getByTestId("teach-task-privacy-banner"),
      ).toContainText("Mic off");

      // Stage 1: Start recording and enter password + OTP + submit.
      await screen.getByTestId("teach-task-start-button").tap();
      await screen
        .getByTestId("teach-task-demo-password")
        .fill("PlaintextPassword!2026");
      await screen.getByTestId("teach-task-demo-otp").fill("492817");
      await screen.getByTestId("teach-task-demo-export").tap();
      await screen.getByTestId("teach-task-demo-submit").tap();

      const feed = screen.getByTestId("teach-task-recorded-feed");
      await expect(feed).toContainText("{{vault_or_user_input}}");
      const feedText = (await feed.textContent()) ?? "";
      expect(feedText).not.toContain("PlaintextPassword!2026");
      expect(feedText).not.toContain("492817");

      // Stage 2: Stop recording and verify all 6 Skill draft sections + save to Vault.
      await screen.getByTestId("teach-task-stop-generate-button").tap();
      await expect(screen.getByTestId("teach-task-draft-editor")).toBeVisible();
      for (let i = 1; i <= 6; i += 1) {
        await expect(
          screen.getByTestId(`teach-task-section-${i}`),
        ).toBeVisible();
      }

      await screen.getByRole("combobox", "Save for Assistant").tap();
      await screen.getByRole("option", "Linger").tap();
      await screen.getByTestId("teach-task-save-skill-button").tap();
      await expect(
        screen.getByTestId("teach-task-saved-skill-status"),
      ).toContainText("Mirrored to Agent Vault");

      expect(
        authenticatedTeamhub.requestsTo(
          "POST",
          new RegExp(`/v0/tenants/${MOCK_TENANT_ID}/agents/.+/skill-packages$`),
        ).length,
      ).toBe(1);
      expect(
        authenticatedTeamhub.requestsTo(
          "POST",
          new RegExp(`/v0/tenants/${MOCK_TENANT_ID}/vault-mirror/sync$`),
        ).length,
      ).toBe(1);

      // Stage 3: Safe sample dry run -> promote to prefilled /automations.
      await screen.getByTestId("teach-task-next-verify-button").tap();
      await screen
        .getByTestId("teach-task-sample-input")
        .fill("Dry run sample #E2E-1");
      await screen.getByTestId("teach-task-dry-run-button").tap();
      await expect(screen.getByTestId("teach-task-pass-count")).toContainText(
        "1 verified safe run(s)",
      );

      await screen.getByTestId("teach-task-promote-automation-button").tap();
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/automations`),
      );
      await expect(
        screen.getByTestId("routine-teach-task-prefill-banner"),
      ).toBeVisible();
    });
  },
);

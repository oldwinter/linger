import { describe } from "@e2e-dev/web";
import { expect } from "e2e";

import { test } from "./fixtures.ts";
import {
  MOCK_PRIMARY_ROOM_ID,
  MOCK_TENANT_ID,
} from "./support/mock-teamhub.ts";

describe(
  "library, navigation, search, and settings journeys",
  { tags: ["library", "settings", "navigation"] },
  () => {
    test("navigates Library tabs, creates a folder, and opens Pinned live cards & Monthly receipts", async ({
      app,
      browser,
      screen,
    }) => {
      await app.open(`/t/${MOCK_TENANT_ID}/library`);
      await expect(screen.getByRole("link", "My pages")).toBeVisible();
      await expect(screen.getByRole("link", "Shared with me")).toBeVisible();
      await expect(screen.getByRole("link", "Meetings")).toBeVisible();

      // Create a personal folder.
      await screen.getByRole("button", "Create in My pages").tap();
      await screen.getByRole("menuitem", "New folder").tap();
      const folderInput = screen.getByLabel("Folder name");
      await expect(folderInput).toBeVisible();
      await folderInput.fill("Release Notes");
      await screen.getByRole("button", "Create").tap();
      await expect(
        screen.getByRole("button", "Open folder Release Notes"),
      ).toBeVisible();

      // Open Pinned live cards view.
      await screen.getByRole("link", "Pinned live cards").tap();
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/library/pinned-cards$`),
      );
      await expect(
        screen.getByTestId("pinned-widgets-cloud-quota"),
      ).toBeVisible();
      await expect(screen.getByTestId("pinned-widgets-empty")).toBeVisible();

      // Open Monthly receipts (Life Alchemy) view.
      await app.open(`/t/${MOCK_TENANT_ID}/library/life-alchemy`);
      await expect(
        screen.getByTestId("life-alchemy-redact-toggle"),
      ).toBeVisible();
      await expect(
        screen.getByTestId("life-alchemy-sample-banner"),
      ).toBeVisible();
      await expect(
        screen.getByTestId("life-alchemy-undercurrent"),
      ).toBeVisible();
    });

    test("supports Global Search, standalone Quick Jump, Wiki, and Connectors views", async ({
      app,
      browser,
      screen,
      authenticatedTeamhub,
    }) => {
      authenticatedTeamhub.override(
        "GET",
        /^\/v0\/web-search\/backends$/,
        () => {
          return {
            json: {
              active_backend: "brave",
              backends: [
                {
                  id: "brave",
                  name: "Brave Search",
                  key_state: "verified",
                  status: "ready",
                  requires_api_key: true,
                  configured: true,
                },
                {
                  configured: true,
                  description:
                    "Built-in privacy search with no API key required.",
                  id: "duckduckgo",
                  name: "DuckDuckGo",
                  requires_api_key: false,
                },
              ],
            },
            status: 200,
          };
        },
      );
      await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);
      await expect(
        screen.getByRole("navigation", "Primary navigation"),
      ).toBeVisible();

      // Open Global Search via keyboard shortcut and search messages.
      await browser.keyboard.press("Control+k");
      const searchDialog = screen.getByRole("dialog", "Search");
      await expect(searchDialog).toBeVisible();
      const searchBox = browser.locator(
        'input[aria-label="Search messages, docs, people, agents and rooms"]',
      );
      await searchBox.fill("Release");
      await expect(searchDialog.getByText("#Release HQ")).toBeVisible();
      await searchDialog.getByRole("button", "Close search").tap();
      await expect(searchDialog).toBeHidden();

      // Standalone /jump page filters workspace places.
      await app.open(`/t/${MOCK_TENANT_ID}/jump`);
      await screen.getByLabel("Where do you want to go?").fill("Models");
      await expect(screen.getByRole("listbox", "Places")).toBeVisible();
      await expect(
        screen.getByRole("listbox", "Places").getByText("Models"),
      ).toBeVisible();

      // Wiki surface renders Wiki and Profile tabs without errors.
      await app.open(`/t/${MOCK_TENANT_ID}/library/wiki`);
      await expect(screen.getByRole("tab", "Wiki")).toBeVisible();
      await expect(screen.getByRole("tab", "Profile")).toBeVisible();

      // Connectors renders Direct Google OAuth, Web search (active key providers), and Webhooks redirect.
      await app.open(`/t/${MOCK_TENANT_ID}/apps`);
      await expect(
        browser.locator('input[aria-label="Search connectors"]'),
      ).toBeVisible();
      await expect(
        screen.getByText("Direct Google OAuth", { exact: false }),
      ).toBeVisible();

      await screen.getByRole("button", "Web search").tap();
      await expect(screen.getByRole("button", "Brave Search")).toBeVisible();
      await expect(screen.getByText("DuckDuckGo")).toBeHidden();

      await app.open(`/t/${MOCK_TENANT_ID}/apps/webhooks`);
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/apps\\?tab=webhooks$`),
      );
      await expect(
        screen.getByTestId("webhooks-management-section"),
      ).toBeVisible();
      await expect(screen.getByTestId("webhooks-create-btn")).toBeVisible();
    });

    test("switches appearance via Account menu, honors Settings redirects, and opens Privacy Airlock", async ({
      app,
      browser,
      screen,
    }) => {
      await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);

      // Switch appearance Dark -> Light via Account menu.
      await screen.getByRole("button", "Account menu").tap();
      await screen.getByRole("radio", "Dark").tap();
      expect(
        await browser.evaluate(() => document.documentElement.dataset.theme),
      ).toBe("dark");
      await screen.getByRole("radio", "Light").tap();
      expect(
        await browser.evaluate(() => document.documentElement.dataset.theme),
      ).toBe("light");
      await browser.keyboard.press("Escape");

      // Legacy settings redirects converge on canonical routes.
      await app.open(`/t/${MOCK_TENANT_ID}/settings/account`);
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/settings/general$`),
      );
      await expect(
        screen.getByRole("combobox", "Interface language"),
      ).toBeVisible();

      await app.open(`/t/${MOCK_TENANT_ID}/settings/local-models`);
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/settings/models$`),
      );

      await app.open(`/t/${MOCK_TENANT_ID}/settings/models?tab=keys`);
      await expect(browser).toHaveURL(new RegExp(`/t/${MOCK_TENANT_ID}/apps$`));

      await app.open(`/t/${MOCK_TENANT_ID}/computers`);
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/settings/computers$`),
      );
      await expect(
        browser.locator('[role="region"][aria-label="Verify Mac details"]'),
      ).toBeVisible();

      // Privacy Airlock is promoted directly under AI & Voice; retired lab routes redirect cleanly.
      await expect(screen.getByRole("link", "Privacy Airlock")).toBeVisible();
      await screen.getByRole("link", "Privacy Airlock").tap();
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/settings/privacy-router$`),
      );
      await expect(
        browser.locator('[data-privacy-router-page="true"]'),
      ).toBeVisible();

      await app.open(`/t/${MOCK_TENANT_ID}/settings/ambient-recall`);
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/settings/general$`),
      );

      await app.open(`/t/${MOCK_TENANT_ID}/settings/model-arena`);
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/settings/models$`),
      );
    });

    test("persists My Rules local quiet hold across reload and renders review/change sub-routes", async ({
      app,
      browser,
      screen,
    }) => {
      await app.open(`/t/${MOCK_TENANT_ID}/settings/my-rules`);
      await expect(
        screen.getByText("Reminders on this computer"),
      ).toBeVisible();
      await expect(
        screen.getByText("No rules yet.", { exact: false }),
      ).toBeVisible();
      await expect(screen.getByText("No clues right now.")).toBeHidden();
      await expect(screen.getByRole("heading", "Clues")).toBeHidden();

      // Activate local quiet hold and prove persistence across reload.
      await screen.getByRole("button", "Quiet until morning").tap();
      await expect(
        screen.getByText("Quiet until 8:00 AM", { exact: false }),
      ).toBeVisible();
      await expect(screen.getByRole("button", "End quiet")).toBeVisible();

      await browser.reload();
      await expect(
        screen.getByText("Quiet until 8:00 AM", { exact: false }),
      ).toBeVisible();

      await screen.getByRole("button", "End quiet").tap();
      await expect(screen.getByRole("button", "End quiet")).toBeHidden();

      // Sub-routes render clean empty states and return to My Rules.
      await app.open(`/t/${MOCK_TENANT_ID}/settings/my-rules/review`);
      await expect(screen.getByText("No new rules to review.")).toBeVisible();
      await screen.getByRole("link", "Back to My Rules").tap();
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/settings/my-rules$`),
      );

      await app.open(
        `/t/${MOCK_TENANT_ID}/settings/rule-changes/pr_00000000000000000000000000000000`,
      );
      await expect(
        screen.getByText("This rule is not in your book."),
      ).toBeVisible();
      await screen.getByRole("link", "Back to My Rules").tap();
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/settings/my-rules$`),
      );
    });
  },
);

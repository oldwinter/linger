import { describe } from "@e2e-dev/web";
import { expect } from "e2e";

import { test } from "./fixtures.ts";
import { MOCK_TENANT_ID } from "./support/mock-teamhub.ts";

describe("work items and dashboard journeys", { tags: ["work-items"] }, () => {
  test("creates an issue, edits Waiting state and comments in detail drawer, and persists archive across reload", async ({
    app,
    browser,
    screen,
  }) => {
    await app.open(`/t/${MOCK_TENANT_ID}/dashboard`);

    // Default Grouped Focus List view with Active scope tab.
    await expect(screen.getByRole("button", "List")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(
      browser.locator('table[aria-label="Work Items list"]'),
    ).toBeVisible();
    await expect(screen.getByTestId("dashboard-status-overview")).toBeVisible();
    await expect(
      screen.getByRole("button", "Active", { exact: false }),
    ).toHaveAttribute("aria-pressed", "true");

    // Create a new issue via the header button.
    await screen.getByRole("button", "New issue").first().tap();
    const createDialog = screen.getByRole("dialog");
    await expect(createDialog).toBeVisible();
    await createDialog.getByLabel("Title").fill("Verify E2E dashboard drawer");
    await createDialog.getByRole("button", "Create issue").tap();

    // Lands on deep-linked WorkItemDetailDrawer.
    await expect(browser).toHaveURL(
      new RegExp(`/t/${MOCK_TENANT_ID}/dashboard/wi-\\d+$`),
    );
    const drawer = screen.getByRole("complementary", "Work Item details");
    await expect(drawer).toBeVisible();

    // Edit to Waiting with wait reason + external link.
    await drawer.getByRole("button", "Edit Work Item").tap();
    await drawer.getByRole("combobox", "Status").tap();
    await screen.getByRole("option", "Waiting").tap();
    await drawer.getByLabel("Wait reason").fill("Waiting on release sign-off");
    await drawer.getByLabel("Wake source").fill("github:pr#99");
    await drawer.getByRole("button", "Save").tap();

    await expect(drawer.getByText("Waiting on release sign-off")).toBeVisible();

    // Add a comment inside the drawer.
    await drawer.getByLabel("Add a comment").fill("Drawer persistence check");
    await drawer.getByRole("button", "Comment").tap();
    await expect(drawer.getByText("Drawer persistence check")).toBeVisible();

    // Archive and confirm state survives a full page reload on the deep link.
    await drawer.getByRole("button", "Archive").tap();
    await expect(drawer.getByRole("button", "Unarchive")).toBeVisible();

    await browser.reload();
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole("button", "Unarchive")).toBeVisible();
    await expect(drawer.getByText("Waiting on release sign-off")).toBeVisible();
    await expect(drawer.getByText("Drawer persistence check")).toBeVisible();

    // Unarchive back to active state.
    await drawer.getByRole("button", "Unarchive").tap();
    await expect(drawer.getByRole("button", "Archive")).toBeVisible();
  });

  test("switches to Adaptive Board, opens mutually exclusive Peek, inspects Action Center Waiting, and opens read-only Story", async ({
    app,
    authenticatedTeamhub,
    browser,
    screen,
  }) => {
    // Seed a waiting work item so Board has collapsed rails and Action Center Waiting has an entry.
    authenticatedTeamhub.workItems[0]!.state = "waiting";
    authenticatedTeamhub.workItems[0]!.wait_reason = "Awaiting CI artifact";

    await app.open(`/t/${MOCK_TENANT_ID}/dashboard/wi-e2e-1`);
    const drawer = screen.getByRole("complementary", "Work Item details");
    await expect(drawer).toBeVisible();

    // Switch to Board view and confirm collapsed empty rails + wide active column.
    await screen.getByRole("button", "Board").tap();
    await expect(browser).toHaveURL(/view=board/);
    await expect(screen.getByRole("button", "Board")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(browser.locator('[data-collapsed-rail="true"]')).toHaveCount(
      2,
    );

    // Clicking the board card title opens modal WorkItemPeek and closes WorkItemDetailDrawer.
    await screen
      .getByRole("link", "Harden web E2E coverage", { exact: false })
      .tap();
    const peekDialog = screen.getByRole("dialog");
    await expect(peekDialog).toBeVisible();
    await expect(drawer).toBeHidden();
    await expect(browser).toHaveURL(
      new RegExp(`/t/${MOCK_TENANT_ID}/dashboard\\?view=board$`),
    );

    await browser.keyboard.press("Escape");
    await expect(peekDialog).toBeHidden();

    // Check More popover options (Archived and Sort).
    await screen
      .getByRole("group", "Work Item filters")
      .getByRole("button", "More", { exact: false })
      .tap();
    const morePopover = screen.getByRole("dialog", "More view options");
    await expect(morePopover).toBeVisible();
    await expect(morePopover.getByRole("button", "Archived")).toBeVisible();
    await expect(morePopover.getByRole("combobox", "Sort")).toBeVisible();
    await browser.keyboard.press("Escape");
    await expect(morePopover).toBeHidden();

    // Open Action Center via keyboard shortcut, inspect the Waiting group, and navigate to Story page.
    await browser.keyboard.press("Control+.");
    const actionCenter = screen.getByRole("region", "Action Center");
    await expect(actionCenter).toBeVisible();
    const waiting = actionCenter.getByRole("region", "Waiting");
    await expect(waiting).toBeVisible();
    await expect(waiting.getByText("Harden web E2E coverage")).toBeVisible();
    await waiting
      .getByRole("button", "#101 Harden web E2E coverage", { exact: false })
      .tap();
    await expect(screen.getByTestId("live-center-detail-pane")).toContainText(
      "Harden web E2E coverage",
    );
    // Live Center now opens inline. Exercise the standalone Story deep link separately.
    await app.open(`/t/${MOCK_TENANT_ID}/work-items/wi-e2e-1`);

    // Story view is read-only (no Archive button) and links back to the Dashboard.
    await expect(browser).toHaveURL(
      new RegExp(`/t/${MOCK_TENANT_ID}/work-items/wi-e2e-1$`),
    );
    await expect(screen.getByText("What happened")).toBeVisible();
    await expect(screen.getByRole("link", "Back to Tasks")).toBeVisible();
    await expect(screen.getByRole("button", "Archive")).toBeHidden();
  });

  test("renders Calm State in List view when only completed items remain", async ({
    app,
    authenticatedTeamhub,
    screen,
  }) => {
    // Keep only the resolved item so Active has 0 active items and 1 completed item.
    authenticatedTeamhub.workItems.splice(0, 1);

    await app.open(`/t/${MOCK_TENANT_ID}/dashboard`);
    await expect(screen.getByTestId("dashboard-calm-banner")).toBeVisible();
    await expect(
      screen.getByText("All clear — no active work items"),
    ).toBeVisible();

    // Switch scope tabs Completed and All.
    await screen
      .getByRole("complementary", "Tasks sidebar")
      .getByRole("button", "Completed 1")
      .tap();
    await expect(screen.getByText("Audit design tokens")).toBeVisible();
  });
});

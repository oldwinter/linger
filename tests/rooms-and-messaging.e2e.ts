import { describe } from "@e2e-dev/web";
import { expect } from "e2e";

import { test } from "./fixtures.ts";
import {
  MOCK_ANOTHER_ME_ROOM_ID,
  MOCK_DESIGN_ROOM_ID,
  MOCK_PRIMARY_ROOM_ID,
  MOCK_TENANT_ID,
} from "./support/mock-teamhub.ts";

describe("rooms and messaging journeys", { tags: ["rooms"] }, () => {
  test("navigates rooms, sends a message, and preserves it across reload", async ({
    app,
    authenticatedTeamhub,
    browser,
    screen,
  }) => {
    await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);
    await expect(
      screen.getByText(
        "Release checklist is ready for review before cutting the tag.",
      ),
    ).toBeVisible();

    // Switch to another group Room and back.
    await screen.getByRole("link", "Design Critique", { exact: false }).tap();
    await expect(browser).toHaveURL(
      new RegExp(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_DESIGN_ROOM_ID}/chat$`),
    );
    await expect(
      screen.getByText("Updated typography tokens for compact sidebars."),
    ).toBeVisible();

    await screen.getByRole("link", "Release HQ", { exact: false }).tap();
    await expect(browser).toHaveURL(
      new RegExp(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat$`),
    );

    const composer = browser.locator('[aria-label="Message Room"]');
    await composer.tap();
    await composer.pressSequentially("Ship verified build to staging");
    await screen.getByRole("button", "Send message").tap();

    const main = screen
      .getByRole("main", "Room Release HQ")
      .getByRole("article");
    await expect(
      main.getByText("Ship verified build to staging"),
    ).toBeVisible();

    // Reload proves the message is read back from TeamHub state.
    await browser.reload();
    await expect(
      main.getByText("Ship verified build to staging"),
    ).toBeVisible();
    expect(
      authenticatedTeamhub.requestsTo(
        "POST",
        new RegExp(`^/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages$`),
      ).length,
    ).toBe(1);
  });

  test("pins a message, jumps to it from Pinned messages, and unpins it", async ({
    app,
    browser,
    screen,
  }) => {
    await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);
    const targetArticle = browser.locator(
      'article[data-message-id="msg-release-1"]',
    );
    await expect(targetArticle).toBeVisible();

    await targetArticle.hover();
    await targetArticle.getByRole("button", "More message actions").tap();
    await screen.getByRole("menuitem", "Pin message").tap();

    await expect(screen.getByTestId("pinned-messages-count")).toHaveText("1");

    await screen.getByRole("button", "Pinned messages", { exact: false }).tap();
    const pinsDialog = screen.getByRole("dialog", "Pinned messages");
    await expect(pinsDialog).toBeVisible();
    await expect(
      pinsDialog.getByText(
        "Release checklist is ready for review before cutting the tag.",
      ),
    ).toBeVisible();

    await pinsDialog
      .getByRole("button", "Go to message", { exact: false })
      .tap();
    await expect(browser).toHaveURL(/message=msg-release-1/);

    await screen.getByRole("button", "Pinned messages", { exact: false }).tap();
    await expect(pinsDialog).toBeVisible();
    await pinsDialog.getByRole("button", "Unpin", { exact: false }).tap();
    await expect(pinsDialog.getByText("No pinned messages yet.")).toBeVisible();
    await pinsDialog.getByRole("button", "Close pinned messages").tap();
    await expect(pinsDialog).toBeHidden();
  });

  test("creates a Room, renames it in place, shares and revokes history, and archives/restores it", async ({
    app,
    browser,
    screen,
  }) => {
    await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);

    await screen.getByRole("button", "Create chat").tap();
    await screen.getByRole("menuitem", "Create Room").tap();

    await expect(browser).toHaveURL(
      new RegExp(`/t/${MOCK_TENANT_ID}/rooms/room-\\d+/chat$`),
    );
    await expect(screen.getByText("Add Room members")).toBeVisible();
    await browser.keyboard.press("Escape");
    await screen.getByRole("button", "Skip for now").tap();

    // Open details panel and rename the Room in place.
    await screen.getByRole("button", "Open New Room details").tap();
    const settingsPanel = screen.getByTestId("panel-room-settings");
    await expect(settingsPanel).toBeVisible();

    await settingsPanel.getByRole("button", "Rename New Room").tap();
    const nameInput = browser.locator('input[aria-label="Name"]');
    await nameInput.fill("Launch Readiness");
    await nameInput.press("Enter");
    await expect(
      screen.getByRole("button", "Close Launch Readiness details"),
    ).toBeVisible();

    // Share read-only history link and revoke via two-step confirmation.
    await settingsPanel.getByRole("button", "Share").tap();
    const shareDialog = screen.getByRole("dialog", "Share conversation");
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole("button", "Create share link").tap();
    await expect(browser.locator("#room-share-link")).toHaveValue(
      /\/shared-room-history#room_share_/,
    );

    const revokeButton = shareDialog.getByRole("button", /^Revoke\b/);
    await revokeButton.scrollIntoView();
    await revokeButton.tap();
    const confirmRevoke = shareDialog.getByRole("button", /^Confirm revoke\b/);
    await confirmRevoke.scrollIntoView();
    await confirmRevoke.tap();
    await expect(shareDialog.getByText("Revoked")).toBeVisible();
    await browser.keyboard.press("Escape");
    await expect(shareDialog).toBeHidden();

    // Archive and restore the Room.
    const archiveSection = screen.getByTestId("room-archive-section");
    await archiveSection.scrollIntoView();
    await archiveSection.getByRole("button", "Archive Room").tap();
    await expect(screen.getByTestId("room-archived-banner")).toBeVisible();
    await expect(
      screen.getByTestId("room-header-archived-badge"),
    ).toBeVisible();

    await archiveSection.getByRole("button", "Restore Room").tap();
    await expect(screen.getByTestId("room-archived-banner")).toBeHidden();
    await expect(screen.getByTestId("room-header-archived-badge")).toBeHidden();
  });

  test("filters Running rooms on Another Me direct chat and saves Pocket Notes", async ({
    app,
    authenticatedTeamhub,
    browser,
    screen,
  }) => {
    await app.open(
      `/t/${MOCK_TENANT_ID}/rooms/${MOCK_ANOTHER_ME_ROOM_ID}/chat`,
    );
    await expect(
      screen.getByText("Good morning! Everything is ready in your workspace."),
    ).toBeVisible();

    // Direct-room controls mount on Another Me's room with decluttered idle bar;
    // Privacy Shield stays hidden while idle and surfaces on sensitive draft text.
    await expect(screen.getByTestId("side-chat-create-button")).toBeVisible();
    await expect(browser.locator(".message-composer-toolbar")).toBeVisible();
    await expect(browser.locator(".agent-model-switch-trigger")).toBeVisible();
    await expect(
      screen.getByRole("button", "Privacy protection status and controls"),
    ).toBeHidden();

    const composer = screen.getByRole("textbox");
    await composer.tap();
    await composer.fill("Reach alice@example.com for details");
    await expect(
      screen.getByRole("button", "Privacy protection status and controls"),
    ).toBeVisible();
    await composer.fill("");
    await expect(
      screen.getByRole("button", "Privacy protection status and controls"),
    ).toBeHidden();

    // Running filter via the unified Filter & sort popover shows empty state when idle on Another Me's Room.
    await screen.getByTestId("sidebar-filter-sort-trigger").tap();
    await screen.getByRole("menuitemradio", "Running").tap();
    await expect(screen.getByText("No running Rooms")).toBeVisible();
    await expect(
      screen.getByTestId("sidebar-active-filter-chip"),
    ).toBeVisible();
    await screen.getByTestId("sidebar-active-filter-reset").tap();
    await expect(screen.getByTestId("sidebar-active-filter-chip")).toBeHidden();

    // Open floating Pocket Notes, write text, wait for Saved, and dismiss via Escape.
    await screen.getByRole("button", "Pocket Notes").tap();
    const notesDialog = screen.getByRole("dialog", "Pocket notes");
    await expect(notesDialog).toBeVisible();

    const editor = notesDialog.getByRole("textbox");
    await editor.tap();
    await editor.pressSequentially("Follow up on E2E coverage report");
    await expect(notesDialog.getByText("Saved")).toBeVisible();
    expect(authenticatedTeamhub.pocketNoteToday.text).toContain(
      "Follow up on E2E coverage report",
    );

    await browser.keyboard.press("Escape");
    await expect(notesDialog).toBeHidden();
  });

  test("adapts room layout cleanly on a narrow mobile viewport", async ({
    app,
    browser,
    screen,
  }) => {
    await browser.setViewport({ height: 844, width: 390 });
    await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);

    await expect(
      screen.getByText(
        "Release checklist is ready for review before cutting the tag.",
      ),
    ).toBeVisible();
    await expect(browser.locator('[aria-label="Message Room"]')).toBeVisible();

    const overflowPx = await browser.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflowPx).toBeLessThanOrEqual(2);
  });
});

import { configureExpertBrowser } from "../support/expert-mode.ts";
import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";

function extractTenantId(currentUrl: string): string {
  const match = /\/t\/([^/]+)\//.exec(new URL(currentUrl).pathname);
  if (!match?.[1]) {
    throw new Error(`Could not extract tenantId from URL: ${currentUrl}`);
  }
  return decodeURIComponent(match[1]);
}

describe(
  "real full-stack LingerX flows",
  { session: "alice", tags: ["real"] },
  () => {
    test("sends a message in a real Room and persists it in PostgreSQL across reload", async ({
      app,
      browser,
      screen,
    }) => {
      await browser.addInitScript(configureExpertBrowser);
      await app.open("/");
      await expect(browser).toHaveURL(/\/t\/[^/]+\/rooms\/[^/]+\/chat$/);

      const composer = browser.locator('[aria-label="Message Room"]');
      await expect(composer).toBeVisible();

      const body = `Real stack E2E message ${Date.now()}`;
      await composer.tap();
      await composer.pressSequentially(body);
      await screen.getByRole("button", "Send message").tap();

      const message = browser
        .locator('article[data-message-id]:not([data-message-id^="local:"])')
        .filter({ hasText: body });
      await expect(message).toBeVisible();
      const id = await message.getAttribute("data-message-id");
      if (!id) throw new Error("Missing persisted Room message ID");

      await browser.reload();
      await expect(message).toBeVisible();
      await expect(message).toHaveAttribute("data-message-id", id);
    });

    test("creates a Work Item on Dashboard, adds a comment, and persists across reload", async ({
      app,
      browser,
      screen,
    }) => {
      await browser.addInitScript(configureExpertBrowser);
      await app.open("/");
      await expect(browser).toHaveURL(/\/t\/[^/]+\/rooms\/[^/]+\/chat$/);

      await screen.getByRole("link", "Tasks").tap();
      await expect(browser).toHaveURL(/\/t\/[^/]+\/dashboard$/);

      const title = `Real stack E2E issue ${Date.now()}`;
      await screen.getByRole("button", "New issue").first().tap();
      const createDialog = screen.getByRole("dialog");
      await expect(createDialog).toBeVisible();
      await createDialog.getByLabel("Title").fill(title);
      await createDialog.getByRole("button", "Create issue").tap();

      await expect(browser).toHaveURL(/\/t\/[^/]+\/dashboard\/[^/?]+$/);
      const drawer = screen.getByRole("complementary", "Work Item details");
      await expect(drawer).toBeVisible();
      await expect(drawer.getByRole("heading", title)).toBeVisible();

      const commentText = `Real DB comment ${Date.now()}`;
      const commentInput = drawer.getByLabel("Add a comment");
      const publishedComment = drawer
        .getByRole("region", "Comments")
        .getByRole("list")
        .getByText(commentText, { exact: true });
      await commentInput.fill(commentText);
      await drawer.getByRole("button", "Comment").tap();
      await expect(commentInput).toHaveValue("");
      await expect(drawer.getByRole("alert")).toHaveCount(0);
      await expect(publishedComment).toHaveCount(1);
      await expect(publishedComment).toBeVisible();

      await browser.reload();
      await expect(drawer).toBeVisible();
      await expect(drawer.getByRole("heading", title)).toBeVisible();
      await expect(publishedComment).toHaveCount(1);
      await expect(publishedComment).toBeVisible();
    });

    test("persists Pocket Notes to real TeamHub across reload", async ({
      app,
      browser,
      screen,
    }) => {
      await browser.addInitScript(configureExpertBrowser);
      await app.open("/");
      await expect(browser).toHaveURL(/\/t\/[^/]+\/rooms\/[^/]+\/chat$/);

      const noteLine = `Real stack pocket note ${Date.now()}`;
      await screen.getByRole("button", "Pocket Notes").tap();
      const dialog = screen.getByRole("dialog", "Pocket notes");
      await expect(dialog).toBeVisible();

      const editor = dialog.getByRole("textbox");
      await editor.tap();
      await editor.pressSequentially(noteLine);
      await expect(dialog.getByText("Saved")).toBeVisible();

      await browser.keyboard.press("Escape");
      await expect(dialog).toBeHidden();

      await browser.reload();
      await screen.getByRole("button", "Pocket Notes").tap();
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText(noteLine, { exact: false })).toBeVisible();
    });

    test("loads Library, Live Studio, Settings General, and My Rules against live TeamHub", async ({
      app,
      browser,
      screen,
    }) => {
      await browser.addInitScript(configureExpertBrowser);
      await app.open("/");
      await expect(browser).toHaveURL(/\/t\/[^/]+\/rooms\/[^/]+\/chat$/);
      const tenantId = extractTenantId(await browser.url());

      await screen.getByRole("link", "Library").tap();
      await expect(browser).toHaveURL(new RegExp(`/t/${tenantId}/library$`));
      await expect(screen.getByRole("link", "My pages")).toBeVisible();
      await expect(screen.getByRole("link", "Shared with me")).toBeVisible();

      await app.open(`/t/${tenantId}/studio`);
      await expect(screen.getByTestId("live-studio-page")).toBeVisible();
      await expect(screen.getByTestId("live-studio-floor")).toBeVisible();

      await app.open(`/t/${tenantId}/settings/general`);
      await expect(
        screen.getByRole("combobox", "Interface language"),
      ).toBeVisible();

      await app.open(`/t/${tenantId}/settings/my-rules`);
      await expect(
        screen.getByText("Reminders on this computer"),
      ).toBeVisible();
    });
  },
);

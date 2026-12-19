import { configureExpertBrowser } from "../support/expert-mode.ts";
import { test } from "@e2e-dev/web";
import { credentials, expect } from "e2e";

test.setup(
  "authenticate as alice",
  { sessions: ["alice"] },
  async ({ app, browser, screen, session }) => {
    const alice = credentials.user("alice");

    await browser.addInitScript(configureExpertBrowser);
    await app.open("/login");
    await expect(screen.getByRole("heading", "Log in")).toBeVisible();

    await screen.getByLabel("Email").fill(alice.username);
    await screen.getByLabel("Password").fill(alice.password);
    await screen.getByRole("button", "Log in").tap();

    await expect(browser).toHaveURL(/\/t\/[^/]+\/rooms\/[^/]+\/chat$/);
    await expect(
      screen.getByRole("navigation", "Primary navigation"),
    ).toBeVisible();

    await session.save("alice");
  },
);

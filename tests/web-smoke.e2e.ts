import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";

import zhCN from "../apps/web/src/i18n/locales/zh-CN.json" with { type: "json" };

// Matches LANGUAGES["zh-CN"].name in apps/web/src/i18n/language.ts without CJK literals.
const SIMPLIFIED_CHINESE_LABEL = "\u7b80\u4f53\u4e2d\u6587";

// The runner starts apps/web's Vite dev server with TEAMHUB_BASE_URL,
// TEAMHUB_DOCUMENT_RUNTIME_URL, and TEAMHUB_NODE_SERVICES_URL aimed at closed
// port 9 (see e2e.config.ts), so these tests prove the shipped shell boots and
// explains its failure states without TeamHub, PostgreSQL, or agent processes.

describe("web shell smoke", { tags: ["smoke"] }, () => {
  test("sign-in screen renders with password toggle and empty-form validation", async ({
    app,
    screen,
    browser,
  }) => {
    await app.open("/login");
    await expect(browser).toHaveTitle("LingerX");
    await expect(screen.getByRole("heading", "Log in")).toBeVisible();
    await expect(screen.getByLabel("Email")).toBeVisible();
    await expect(screen.getByLabel("Password")).toBeVisible();
    await expect(screen.getByRole("button", "Log in")).toBeVisible();

    const readPasswordType = () =>
      browser.evaluate(
        () =>
          document.querySelector<HTMLInputElement>(
            'input[autocomplete="current-password"]',
          )?.type,
      );
    expect(await readPasswordType()).toBe("password");
    await screen.getByRole("button", "Show password").tap();
    await expect(screen.getByRole("button", "Hide password")).toBeVisible();
    expect(await readPasswordType()).toBe("text");
    await screen.getByRole("button", "Hide password").tap();
    await expect(screen.getByRole("button", "Show password")).toBeVisible();
    expect(await readPasswordType()).toBe("password");

    // Submitting blank credentials surfaces client-side validation without leaving /login.
    await screen.getByRole("button", "Log in").tap();
    await expect(browser).toHaveURL(/\/login$/);
    await expect(
      screen.getByText("Enter a valid email address."),
    ).toBeVisible();
  });

  test("language switch renders the Chinese sign-in screen and persists across reload", async ({
    app,
    screen,
    browser,
  }) => {
    await app.open("/login");
    await screen.getByRole("button", SIMPLIFIED_CHINESE_LABEL).tap();
    await expect(
      screen.getByRole("heading", zhCN.auth.loginTitle),
    ).toBeVisible();
    await expect(screen.getByRole("button", zhCN.auth.logIn)).toBeVisible();

    await browser.reload();
    await expect(
      screen.getByRole("heading", zhCN.auth.loginTitle),
    ).toBeVisible();

    await screen.getByRole("button", "English").tap();
    await expect(screen.getByRole("heading", "Log in")).toBeVisible();
  });

  test("session-expired query parameter shows a notice until the next login attempt", async ({
    app,
    screen,
    browser,
  }) => {
    await app.open("/login?reason=session-expired");
    await expect(screen.getByRole("heading", "Log in")).toBeVisible();
    await expect(screen.getByRole("alert")).toBeVisible();

    await screen.getByLabel("Email").fill("owner@linger.test");
    await screen.getByRole("button", "Log in").tap();
    await expect(browser).toHaveURL(/\/login$/);
  });

  test("an unreachable TeamHub offers auto-retry controls and copies diagnostics", async ({
    app,
    screen,
    browser,
  }) => {
    await app.open("/");
    await expect(
      screen.getByRole("heading", "Local service isn't responding"),
    ).toBeVisible();
    await expect(
      screen.getByText(
        "Local services may still be starting. Your local data is safely retained.",
      ),
    ).toBeVisible();
    await expect(screen.getByRole("button", "Try again")).toBeVisible();
    await expect(browser).toHaveTitle("LingerX");

    // Pause and resume the auto-retry countdown.
    await screen.getByRole("button", "Pause").tap();
    await expect(screen.getByText("Auto-retry paused")).toBeVisible();
    await screen.getByRole("button", "Resume").tap();
    await expect(screen.getByText(/Retrying in \d+s/)).toBeVisible();

    // Open Connection diagnostics and copy structured details to the clipboard.
    await screen.getByRole("button", "Details").tap();
    const dialog = screen.getByRole("dialog", "Connection diagnostics");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", "Copy diagnostics").tap();
    await expect(dialog).toBeHidden();

    const clipboardText = await browser.evaluate(() =>
      navigator.clipboard.readText(),
    );
    expect(clipboardText).toContain("LingerX Diagnostics");
    expect(clipboardText).toContain("state=local");
  });

  test("a revoked share link is explained", async ({ app, screen }) => {
    await app.open("/shared-room-history");
    await expect(
      screen.getByRole("heading", "Shared conversation"),
    ).toBeVisible();
    const alert = screen.getByRole("alert");
    await expect(alert).toBeVisible();
    await expect(alert).toHaveText(
      "This shared conversation is unavailable or has been revoked. Ask the person who shared it for a new link.",
    );
  });

  test("an unknown standalone route explains not found and links home", async ({
    app,
    screen,
  }) => {
    await app.open("/this-route-does-not-exist");
    await expect(screen.getByRole("heading", "Page not found")).toBeVisible();
    await expect(screen.getByRole("button", "Open Messages")).toBeVisible();
  });

  test("pre-hydration theme honors dark color scheme emulation", async ({
    app,
    browser,
  }) => {
    await browser.emulateMedia({ colorScheme: "dark" });
    await app.open("/login");
    const theme = await browser.evaluate(
      () => document.documentElement.dataset.theme,
    );
    expect(theme).toBe("dark");
  });
});

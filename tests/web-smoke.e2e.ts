import { test } from "@e2e-dev/web";
import { expect } from "e2e";

import zhCN from "../apps/web/src/i18n/locales/zh-CN.json" with { type: "json" };

// Matches LANGUAGES["zh-CN"].name in apps/web/src/i18n/language.ts without CJK literals.
const SIMPLIFIED_CHINESE_LABEL = "\u7b80\u4f53\u4e2d\u6587";

// The runner starts apps/web's Vite dev server with TEAMHUB_BASE_URL pointed at a
// closed port (see e2e.config.ts), so these tests prove the shipped shell boots
// and explains its failure states without a TeamHub, database, or agent process.

test("sign-in screen renders", async ({ app, screen, browser }) => {
  await app.open("/login");
  await expect(browser).toHaveTitle("LingerX");
  await expect(screen.getByRole("heading", "Log in")).toBeVisible();
  await expect(screen.getByLabel("Email")).toBeVisible();
  await expect(screen.getByRole("button", "Log in")).toBeVisible();
});

test("language switch renders the Chinese sign-in screen", async ({
  app,
  screen,
}) => {
  await app.open("/login");
  await screen.getByRole("button", SIMPLIFIED_CHINESE_LABEL).tap();
  await expect(screen.getByRole("heading", zhCN.auth.loginTitle)).toBeVisible();
  await expect(screen.getByRole("button", zhCN.auth.logIn)).toBeVisible();
});

test("an unreachable TeamHub offers a retry", async ({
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

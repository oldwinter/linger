import { describe } from "@e2e-dev/web";
import { expect } from "e2e";

import { unauthenticatedTest as test } from "./fixtures.ts";
import {
  MOCK_OWNER_EMAIL,
  MOCK_OWNER_PASSWORD,
  MOCK_PRIMARY_ROOM_ID,
  MOCK_TENANT_ID,
  MOCK_VALID_SHARE_TOKEN,
} from "./support/mock-teamhub.ts";

describe(
  "authentication and recovery flows",
  { tags: ["auth", "recovery"] },
  () => {
    test("invalid credentials display TeamHub error and keep the login form", async ({
      app,
      screen,
      browser,
      teamhub,
    }) => {
      await app.open("/login");
      await screen.getByLabel("Email").fill(MOCK_OWNER_EMAIL);
      await screen.getByLabel("Password").fill("wrong-password");
      await screen.getByRole("button", "Log in").tap();

      await expect(screen.getByRole("alert")).toContainText(
        "Email or password is incorrect.",
      );
      await expect(browser).toHaveURL(/\/login$/);
      await expect(screen.getByLabel("Email")).toHaveValue(MOCK_OWNER_EMAIL);
      expect(teamhub.requestsTo("POST", /^\/v0\/auth\/login$/)).toHaveLength(1);
    });

    test("valid login navigates into the landing Room and logout returns to login", async ({
      app,
      screen,
      browser,
      teamhub,
    }) => {
      await app.open("/login");
      await screen.getByLabel("Email").fill(MOCK_OWNER_EMAIL);
      await screen.getByLabel("Password").fill(MOCK_OWNER_PASSWORD);
      await screen.getByRole("button", "Log in").tap();

      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/rooms/[^/]+/chat$`),
      );
      await expect(
        screen.getByRole("navigation", "Primary navigation"),
      ).toBeVisible();
      await expect(
        browser.locator('[aria-label="Message Room"]'),
      ).toBeVisible();

      // Visiting /login while authenticated redirects back into the workspace.
      await app.open("/login");
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/rooms/[^/]+/chat$`),
      );

      // Log out through the Account menu and verify protected routes redirect to /login.
      await screen.getByRole("button", "Account menu").tap();
      await screen.getByRole("menuitem", "Log out").tap();
      await expect(browser).toHaveURL(/\/login$/);
      await expect(screen.getByRole("heading", "Log in")).toBeVisible();
      expect(teamhub.authenticated).toBe(false);

      await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);
      await expect(browser).toHaveURL(/\/login(\?|$)/);
    });

    test("allowlisted connect-computer return_to survives login", async ({
      app,
      screen,
      browser,
      teamhub: _teamhub,
    }) => {
      const returnTo = `/connect-computer?code_challenge=${"A".repeat(43)}&display_name=Verify%20Mac&redirect_uri=http%3A%2F%2F127.0.0.1%3A32199%2Fcallback&state=${"B".repeat(43)}`;
      await app.open(returnTo);
      await expect(browser).toHaveURL(/\/login\?return_to=/);

      await screen.getByLabel("Email").fill(MOCK_OWNER_EMAIL);
      await screen.getByLabel("Password").fill(MOCK_OWNER_PASSWORD);
      await screen.getByRole("button", "Log in").tap();

      await expect(browser).toHaveURL(
        new RegExp(`/connect-computer\\?code_challenge=`),
      );
      await expect(
        screen.getByRole("heading", "Connect Verify Mac"),
      ).toBeVisible();
    });

    test("unreachable TeamHub recovers cleanly when readiness returns", async ({
      app,
      screen,
      browser,
      teamhub,
    }) => {
      teamhub.authenticated = true;
      let failInitialLoad = true;
      teamhub.readyzStatus = 503;
      teamhub.override("GET", /^\/v0\/session$/, () => {
        if (failInitialLoad) {
          return {
            json: {
              error: {
                code: "SERVICE_UNAVAILABLE",
                message: "Starting local TeamHub",
                request_id: "e2e-starting",
              },
            },
            status: 503,
          };
        }
        return undefined;
      });

      await app.open("/");
      await expect(
        screen.getByRole("heading", "Local service isn't responding"),
      ).toBeVisible();

      // Bring TeamHub back online and trigger a manual retry.
      failInitialLoad = false;
      teamhub.readyzStatus = 200;
      await screen.getByRole("button", "Try again").tap();

      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/rooms/[^/]+/chat$`),
        { timeout: 10_000 },
      );
      await expect(
        screen.getByRole("navigation", "Primary navigation"),
      ).toBeVisible();
    });

    test("pure-local Desktop workspace hides password form and enters local recovery", async ({
      app,
      screen,
      browser,
    }) => {
      await browser.addInitScript(() => {
        const win = window as unknown as {
          lingerDesktop?: {
            localAccount: {
              available: () => Promise<boolean>;
              signIn: () => Promise<boolean>;
            };
            localServer: {
              owned: () => Promise<boolean>;
            };
          };
        };
        win.lingerDesktop = {
          localAccount: {
            available: () => Promise.resolve(false),
            signIn: () => Promise.resolve(false),
          },
          localServer: {
            owned: () => Promise.resolve(true),
          },
        };
      });

      await app.open("/login");
      await expect(
        screen.getByRole("button", "Retry connection"),
      ).toBeVisible();
      await expect(screen.getByLabel("Email")).toBeHidden();
    });

    test("shared conversation snapshot supports playback and pagination", async ({
      app,
      screen,
    }) => {
      await app.open(`/shared-room-history#${MOCK_VALID_SHARE_TOKEN}`);
      await expect(
        screen.getByRole("heading", "Release HQ Snapshot"),
      ).toBeVisible();
      await expect(
        screen.getByText("First page snapshot message with bold markdown."),
      ).toBeVisible();
      await expect(screen.getByText("release-checklist.pdf")).toBeVisible();

      // Start and stop step-by-step playback.
      await screen.getByRole("button", "Watch it happen").tap();
      await expect(screen.getByRole("button", "Stop watching")).toBeVisible();
      await screen.getByRole("button", "Stop watching").tap();
      await expect(screen.getByRole("button", "Watch it happen")).toBeVisible();

      // Load the second page of messages.
      await screen.getByRole("button", "Load more messages").tap();
      await expect(
        screen.getByText("Final archived page message loaded via Load more."),
      ).toBeVisible();
    });

    test("OAuth completion retries after transient failure and confirms authorization", async ({
      app,
      screen,
      teamhub,
    }) => {
      let allowSuccess = false;
      let attempts = 0;
      teamhub.override(
        "POST",
        /^\/v0\/external-connection-completions$/,
        () => {
          attempts += 1;
          if (!allowSuccess) {
            return {
              json: {
                error: {
                  code: "UPSTREAM_UNAVAILABLE",
                  message: "Temporary error",
                  request_id: "e2e-oauth-1",
                },
              },
              status: 502,
            };
          }
          return { status: 204 };
        },
      );

      await app.open("/oauth/composio-complete?connected_account_id=acc-123");
      await expect(
        screen.getByRole("heading", "Authorization could not be confirmed"),
      ).toBeVisible();

      allowSuccess = true;
      await screen.getByRole("button", "Retry").tap();
      await expect(
        screen.getByRole("heading", "Authorization complete"),
      ).toBeVisible();
      expect(attempts).toBeGreaterThanOrEqual(2);
    });
  },
);

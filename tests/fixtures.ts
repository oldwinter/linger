import { test as base } from "@e2e-dev/web";
import { expect } from "e2e";

import { configureExpertBrowser } from "./support/expert-mode.ts";
import { MockTeamHub } from "./support/mock-teamhub.ts";

export interface AuthenticatedWebFixtures {
  /** Signed-in, stateful in-browser TeamHub mock installed automatically for every test. */
  authenticatedTeamhub: MockTeamHub;
}

export interface UnauthenticatedWebFixtures {
  /** Unauthenticated, stateful in-browser TeamHub mock installed automatically for every test. */
  teamhub: MockTeamHub;
}

/**
 * Signed-in E2E test harness. Automatically installs the stateful TeamHub
 * mock and asserts zero uncaught browser errors in teardown, whether or not a
 * test explicitly destructures `authenticatedTeamhub`.
 */
export const test = base.extend<AuthenticatedWebFixtures>({
  authenticatedTeamhub: [
    async ({ browser }, use) => {
      await browser.addInitScript(configureExpertBrowser);
      await installPageErrorCollector(browser);
      const mock = new MockTeamHub({ authenticated: true });
      await browser.route("**", (route) => mock.handle(route));
      await use(mock);
      await assertNoUncaughtPageErrors(browser);
    },
    { auto: true },
  ],
});

/**
 * Unauthenticated E2E test harness for login, recovery, and public-route flows.
 */
export const unauthenticatedTest = base.extend<UnauthenticatedWebFixtures>({
  teamhub: [
    async ({ browser }, use) => {
      await browser.addInitScript(configureExpertBrowser);
      await installPageErrorCollector(browser);
      const mock = new MockTeamHub({ authenticated: false });
      await browser.route("**", (route) => mock.handle(route));
      await use(mock);
      await assertNoUncaughtPageErrors(browser);
    },
    { auto: true },
  ],
});

async function installPageErrorCollector(browser: {
  addInitScript: (fn: () => void) => Promise<void>;
}) {
  await browser.addInitScript(() => {
    const win = window as unknown as { __lingerE2EPageErrors?: string[] };
    win.__lingerE2EPageErrors = [];
    window.addEventListener("error", (event) => {
      win.__lingerE2EPageErrors?.push(
        event.error instanceof Error
          ? `${event.error.name}: ${event.error.message}`
          : event.message,
      );
    });
    window.addEventListener("unhandledrejection", (event) => {
      const reason = event.reason;
      win.__lingerE2EPageErrors?.push(
        reason instanceof Error
          ? `UnhandledRejection ${reason.name}: ${reason.message}`
          : `UnhandledRejection: ${String(reason)}`,
      );
    });
  });
}

async function assertNoUncaughtPageErrors(browser: {
  evaluate: <T>(fn: () => T) => Promise<T>;
}) {
  const errors = await browser
    .evaluate(() => {
      const win = window as unknown as { __lingerE2EPageErrors?: string[] };
      return win.__lingerE2EPageErrors ?? [];
    })
    .catch(() => [] as string[]);
  expect(errors, "expected zero uncaught page errors").toEqual([]);
}

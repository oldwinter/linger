// pnpm --dir apps/web exec vite build && pnpm exec playwright test tests/vault-mirror-policy.spec.ts
import { expect, test, type Locator } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";

import zh from "../apps/web/src/i18n/locales/zh-CN.json" with { type: "json" };
import { createStaticHost } from "../apps/web/static-host.mjs";
import { configureExpertBrowser } from "./support/expert-mode.ts";
import { MOCK_TENANT_ID, MockTeamHub } from "./support/mock-teamhub.ts";

const m = zh.vaultRecovery;
const server = createServer(createStaticHost());

test.beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
});

test.afterAll(async () => {
  await server[Symbol.asyncDispose]();
});

async function checkLayout(form: Locator, wide: boolean) {
  await form.scrollIntoViewIfNeeded();
  const layout = await form.evaluate((node) => {
    const card = node.closest("section")!;
    const bounds = card.getBoundingClientRect();
    const controls = [...node.querySelectorAll("input, button")];
    const boxes = controls.map((control) => control.getBoundingClientRect());
    const labels = [...node.querySelectorAll("label > span")];
    return {
      overflow: [document.documentElement, card, node].map(
        (el) => el.scrollWidth - el.clientWidth,
      ),
      inside: boxes.every(
        ({ left, right, top, bottom }) =>
          left >= bounds.left &&
          right <= bounds.right &&
          top >= bounds.top &&
          bottom <= bounds.bottom,
      ),
      unobstructed: boxes.every(({ x, y, width, height }, i) =>
        controls[i]!.contains(
          document.elementFromPoint(x + width / 2, y + height / 2),
        ),
      ),
      singleLine: labels.every(
        (label) =>
          label.getBoundingClientRect().height <=
          parseFloat(getComputedStyle(label).lineHeight) + 1,
      ),
      oneRow:
        Math.max(...boxes.map((b) => b.top)) <
        Math.min(...boxes.map((b) => b.bottom)),
    };
  });
  expect(layout).toEqual({
    overflow: [0, 0, 0],
    inside: true,
    unobstructed: true,
    singleLine: true,
    oneRow: wide,
  });
}

test.use({ locale: "zh-CN", viewport: { width: 1156, height: 820 } });

for (const colorScheme of ["light", "dark"] as const) {
  test(`mirror policy follows the available Settings width in ${colorScheme} mode`, async ({
    page,
  }) => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No Web port");
    const origin = `http://127.0.0.1:${address.port}`;
    const hub = new MockTeamHub({ authenticated: true });
    const entry = {
      relative_path: "profile/RULES.md",
      asset_kind: "rules",
      sync_status: "synced",
    };
    const policy = {
      auto_sync: true,
      debounce_ms: 1500,
      retention_days: 30,
      max_snapshots: 200,
      max_total_bytes: 100 * 1024 * 1024,
    };
    const status = {
      policy,
      is_local_installation: true,
      file_count: 1,
      total_mirror_bytes: 64,
      snapshot_count: 0,
      recovery_total_bytes: 0,
    };
    hub.override("GET", /\/vault-mirror\/tree$/, () => ({
      json: { status, entries: [entry] },
    }));
    hub.override("GET", /\/vault-mirror\/file$/, () => ({
      json: { entry, authority_content: "Demo" },
    }));
    hub.override("PATCH", /\/vault-mirror\/settings$/, () => ({
      json: status,
    }));
    await page.route("**/*", (route) => {
      const request = route.request();
      if (new URL(request.url()).origin !== origin) return route.abort();
      return hub.handle({
        request: {
          url: request.url(),
          method: request.method(),
          headers: request.headers(),
          postData: request.postData() ?? undefined,
        },
        fulfill: (response) =>
          route.fulfill({
            ...response,
            body: response.body ? Buffer.from(response.body) : undefined,
          }),
        continue: () => route.continue(),
        abort: () => route.abort(),
        fallback: () => route.abort(),
        fetch: async () => {
          throw new Error("No upstream in this test");
        },
      });
    });
    await page.addInitScript(configureExpertBrowser);
    await page.addInitScript((theme) => {
      localStorage.setItem("linger.theme", theme);
      Object.assign(window, { lingerDesktop: { platform: "darwin" } });
    }, colorScheme);
    await page.goto(`${origin}/t/${MOCK_TENANT_ID}/settings/recovery`);
    const save = page.getByRole("button", { name: m.expertSavePolicy });
    const form = page.locator("form").filter({ has: save });
    await expect(
      page.getByRole("button", { name: entry.relative_path }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute(
      "data-theme",
      colorScheme,
    );
    await page.evaluate(() => document.fonts.ready);
    // The widest navigation reproduces the 654px card without resizing the window.
    await page
      .getByRole("separator", { name: zh.settings.resizeNavigation })
      .press("End");
    for (const filter of ["", "zzz-lx-cu122-repeat"]) {
      await page
        .getByRole("searchbox", { name: m.mirrorSearchPlaceholder })
        .fill(filter);
      await expect(page.getByTestId("vault-mirror-filter-empty")).toHaveCount(
        filter ? 1 : 0,
      );
      await checkLayout(form, false);
      await page
        .getByRole("button", { name: zh.navigation.hideSettingsSidebar })
        .click();
      await checkLayout(form, true);
      await page
        .getByRole("button", { name: zh.navigation.showSettingsSidebar })
        .click();
      await checkLayout(form, false);
    }

    const sync = form.getByLabel(m.expertAutoSync);
    await expect(sync).toBeChecked();
    await sync.focus();
    for (const [label, value] of [
      [m.expertDebounceLabel, "1500"],
      [m.expertRetentionDaysLabel, "30"],
      [m.expertMaxSnapshotsLabel, "200"],
      [m.expertMaxSizeLabel, "100"],
    ] as const) {
      await page.keyboard.press("Tab");
      await expect(form.getByLabel(label)).toBeFocused();
      await expect(form.getByLabel(label)).toHaveValue(value);
    }
    await page.keyboard.press("Tab");
    await expect(save).toBeFocused();
    const cap = form.getByLabel(m.expertMaxSizeLabel);
    await cap.fill("9");
    await save.click();
    await expect(cap).toBeFocused();
    await cap.fill("128");
    await save.press("Enter");
    await expect(page.getByText(m.expertPolicySaved)).toBeVisible();
    expect(
      hub.requestsTo("PATCH", /\/vault-mirror\/settings$/).map((r) => r.body),
    ).toEqual([{ ...policy, max_total_bytes: 128 * 1024 * 1024 }]);

    await page.setViewportSize({ width: 1600, height: 900 });
    await checkLayout(form, true);
    await page.setViewportSize({ width: 375, height: 812 });
    await checkLayout(form, false);
  });
}

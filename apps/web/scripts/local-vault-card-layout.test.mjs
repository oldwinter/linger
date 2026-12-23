// Run with node --test apps/web/scripts/local-vault-card-layout.test.mjs
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { chromium, expect } from "@playwright/test";
import { createServer as createViteServer } from "vite";

import { configureExpertBrowser } from "../../../tests/support/expert-mode.ts";
import {
  MOCK_TENANT_ID,
  MockTeamHub,
} from "../../../tests/support/mock-teamhub.ts";
import catalog from "../src/i18n/locales/zh-CN.json" with { type: "json" };

const m = catalog.localVaults;
const names = [
  "\u661f\u91ce\u7b14\u8bb0",
  "Northwind Field Notes and Reference Archive 2026",
  "\u5317\u8fb0\u89c2\u6d4b\u7ad9\u6625\u590f\u5b63\u5929\u6587\u89c2\u6d4b\u4e0e\u6df1\u7a7a\u6444\u5f71\u8bb0\u5f55\u6c47\u7f16\u53ca\u539f\u59cb\u8d44\u6599\u5907\u4efd",
  "Atlas",
];

async function checkCard(card, name, width) {
  const heading = card.getByRole("heading", { name, exact: true });
  const buttons = card.getByRole("button");
  await expect(buttons).toHaveCount(4);
  const box = await card.boundingBox();
  const title = await heading.boundingBox();
  expect(
    await heading.evaluate((el) => el.scrollWidth - el.clientWidth),
    name,
  ).toBeLessThanOrEqual(1);
  expect(title.height).toBeLessThanOrEqual(48);
  await expect(card).toHaveAccessibleName(name);
  expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  const metrics = [];
  for (const label of [
    m.obsidianBadge,
    m.readOnlyBadge,
    m.statusReady,
    m.noteCountLabel.other.replace("{count}", "1,284"),
    m.wikilinkCountLabel.other.replace("{count}", "3,752"),
    m.tagCountLabel.other.replace("{count}", "86"),
    m.lastIndexed.replace("{time}", "09:16:32"),
  ]) {
    const text = card.getByText(label, { exact: true });
    await expect(text).toBeVisible();
    const rect = await text.boundingBox();
    expect(rect.height, label).toBeLessThan(25);
    metrics.push(rect);
  }
  const stats = metrics.slice(-4);
  expect(stats.every((rect) => rect.y === stats[0].y)).toBe(true);
  const actions = await buttons.evaluateAll((nodes) =>
    nodes.map((node) => node.getBoundingClientRect().toJSON()),
  );
  const first = actions[0];
  for (const rect of [title, ...metrics]) {
    if (width === 454) expect(first.top).toBeGreaterThan(rect.y + rect.height);
    else expect(first.left).toBeGreaterThanOrEqual(rect.x + rect.width);
  }
  for (const [i, action] of actions.entries()) {
    expect(action.left).toBeGreaterThanOrEqual(
      i ? actions[i - 1].right : box.x,
    );
    expect(action.right).toBeLessThanOrEqual(box.x + box.width);
    expect(action.top).toBe(first.top);
    expect(action.bottom).toBeLessThanOrEqual(box.y + box.height);
  }
}

test("mounted vaults keep their identity and actions when Settings toggles", async (t) => {
  const vite = await createViteServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  const server = createServer(vite.middlewares).listen(0, "127.0.0.1");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    await vite.close();
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({
      viewport: { width: 1156, height: 820 },
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      colorScheme: theme,
    });
    const hub = new MockTeamHub({ authenticated: true });
    await page.route("**/*", (route) => {
      const request = route.request();
      if (new URL(request.url()).origin !== origin) return route.abort();
      return hub.handle({
        request: {
          url: request.url(),
          method: request.method(),
          postData: request.postData(),
        },
        continue: () => route.continue(),
        fulfill: (response) => route.fulfill(response),
      });
    });
    await page.addInitScript(configureExpertBrowser);
    await page.addInitScript(
      ({ tenant, names }) => {
        localStorage.setItem("linger.language", "zh-CN");
        localStorage.setItem("linger:chat-navigation-width:" + tenant, "360");
        globalThis.lingerDesktop = {
          platform: "darwin",
          localVaults: {
            getCliStatus: async () => ({ installed: true, onPath: true }),
            list: async () =>
              names.map((name, i) => ({
                label: i % 2 ? "" : name,
                vault_name: name,
                vault_id: "lvlt_demo000" + i,
                is_obsidian_vault: true,
                access_mode: "read_only",
                status: "ready",
                note_count: 1284,
                link_count: 3752,
                tag_count: 86,
                indexed_at: "2026-03-01T01:16:32Z",
              })),
          },
        };
      },
      { tenant: MOCK_TENANT_ID, names },
    );
    await page.goto(
      `${origin}/t/${MOCK_TENANT_ID}/settings/tools/knowledge-vaults`,
    );
    const cards = page.locator("[data-local-vault-card]");
    await expect(cards).toHaveCount(names.length, { timeout: 30000 });
    await page.evaluate(() => globalThis.document.fonts.ready);
    for (const [step, width] of [454, 814, 454].entries()) {
      if (step) await page.getByTestId("secondary-sidebar-toggle").click();
      await expect(page.getByTestId("settings-tools-subnav")).toBeVisible();
      await expect(cards.first()).toHaveCSS("width", width + "px");
      for (const [i, name] of names.entries())
        await checkCard(cards.nth(i), name, width);
    }
    const second = page.getByRole("article", { name: names[1] });
    await second.getByRole("button", { name: m.copyLinkButton }).focus();
    for (const name of [
      m.reindexButton,
      m.accessPolicyTitle,
      m.unmountButton,
    ]) {
      await page.keyboard.press("Tab");
      await expect(second.getByRole("button", { name })).toBeFocused();
      if (name === m.accessPolicyTitle) {
        await page.keyboard.press("Enter");
        await expect(second.getByRole("radio").first()).toBeChecked();
        await page.keyboard.press("Enter");
        await expect(second.getByRole("radio")).toHaveCount(0);
      }
    }
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toContainText(names[1]);
    await page.keyboard.press("Escape");
    await page.close();
  }
});

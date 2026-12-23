// Run with node --test apps/web/scripts/local-vault-card-layout.test.mjs
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { chromium, expect } from "@playwright/test";
import { createServer as createViteServer } from "vite";

import { configureExpertBrowser } from "../../../tests/support/expert-mode.ts";
import {
  MOCK_PRIMARY_ROOM_ID,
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

const longPath =
  "Inbox/LingerX/2026-Q4/VeryLongUnspacedSubfolderName/DeepArchive";
const vaults = names.map((name, i) => ({
  label: i % 2 ? "" : name,
  vault_name: name,
  vault_id: i === 2 ? "lvlt_" + "reference".repeat(6) : "lvlt_demo000" + i,
  is_obsidian_vault: i < 2,
  access_mode: i < 2 ? "read_only" : "append_inbox",
  writable_subpath: i === 2 ? longPath : i === 3 ? "Inbox" : undefined,
  status: ["ready", "ready", "indexing", "missing"][i],
  note_count: 1284,
  link_count: 3752,
  tag_count: 86,
  indexed_at: "2026-03-01T01:16:32Z",
}));

async function checkCard(card, vault, layout) {
  const name = vault.vault_name;
  const helper = layout === "helper";
  const heading = card.getByRole("heading", { name, exact: true });
  const buttons = card.getByRole("button");
  await expect(buttons).toHaveCount(4);
  if (helper) await card.scrollIntoViewIfNeeded();
  const box = await card.boundingBox();
  const title = await heading.boundingBox();
  expect(
    await heading.evaluate((el) => el.scrollWidth - el.clientWidth),
    name,
  ).toBeLessThanOrEqual(1);
  if (!helper) expect(title.height).toBeLessThanOrEqual(48);
  await expect(card).toHaveAccessibleName(name);
  expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  const access = card.locator("[data-vault-access-badge]");
  const symbol = access.locator("svg");
  await expect(symbol).toBeVisible();
  const icon = await symbol.boundingBox();
  expect(icon.width).toBeCloseTo(icon.height, 0);
  const path = vault.writable_subpath;
  const accessText = path
    ? m.appendInboxBadge.replace("{subpath}", path)
    : m.readOnlyBadge;
  await expect(access).toHaveText(accessText);
  const statuses = {
    ready: m.statusReady,
    indexing: m.statusIndexing,
    missing: m.statusMissing,
  };
  const metrics = [];
  for (const label of [
    vault.is_obsidian_vault ? m.obsidianBadge : m.markdownBadge,
    statuses[vault.status],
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
  if (!helper)
    expect(stats.every((rect) => Math.abs(rect.y - stats[0].y) < 1)).toBe(true);
  const badge = await access.boundingBox();
  if (path === longPath && helper) expect(badge.height).toBeGreaterThan(26);
  if (path !== longPath) expect(badge.height).toBeLessThan(26);
  const id = card.getByText(vault.vault_id, { exact: true });
  await expect(id).toBeVisible();
  metrics.push(badge, await id.boundingBox());
  const actions = await buttons.evaluateAll((nodes) =>
    nodes.map((node) => node.getBoundingClientRect().toJSON()),
  );
  const first = actions[0];
  for (const rect of [title, ...metrics]) {
    expect(rect.x).toBeGreaterThanOrEqual(box.x);
    expect(rect.x + rect.width).toBeLessThanOrEqual(box.x + box.width);
    if (layout !== "wide")
      expect(first.top).toBeGreaterThan(rect.y + rect.height);
    else expect(first.left).toBeGreaterThanOrEqual(rect.x + rect.width);
  }
  for (const [i, action] of actions.entries()) {
    expect(action.left).toBeGreaterThanOrEqual(box.x);
    expect(action.right).toBeLessThanOrEqual(box.x + box.width);
    if (!helper) expect(action.top).toBeCloseTo(first.top, 0);
    for (const other of actions.slice(0, i)) {
      expect(action.left >= other.right || action.top >= other.bottom).toBe(
        true,
      );
    }
    expect(action.bottom).toBeLessThanOrEqual(box.y + box.height);
  }
}

test("mounted vaults keep their identity and actions in Settings and Helper sidebars", async (t) => {
  const vite = await createViteServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    // Keep this middleware server from invalidating a running Web suite's optimized dependencies.
    cacheDir: "node_modules/.vite-local-vault-card",
    envDir: false,
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  const server = createServer(vite.middlewares).listen(0, "127.0.0.1");
  let browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      server.closeAllConnections();
      await Promise.all([server[Symbol.asyncDispose](), vite.close()]);
    }
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({
      viewport: { width: 1156, height: 820 },
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      colorScheme: theme,
    });
    const hub = new MockTeamHub({ authenticated: true });
    hub.override("GET", /\/knowledge-sources$/, () => ({
      json: {
        items: [
          {
            id: "demo-source",
            source_kind: "local_vault",
            local_vault_id: vaults[2].vault_id,
          },
        ],
      },
    }));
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
    await page.addInitScript((vaults) => {
      localStorage.setItem("linger.language", "zh-CN");
      globalThis.lingerDesktop = {
        platform: "darwin",
        localVaults: {
          getCliStatus: async () => ({ installed: true, onPath: true }),
          list: async () => vaults,
        },
      };
    }, vaults);
    await page.goto(
      `${origin}/t/${MOCK_TENANT_ID}/settings/tools/knowledge-vaults`,
    );
    const cards = page.locator("[data-local-vault-card]");
    await expect(cards).toHaveCount(names.length, { timeout: 30000 });
    await page.evaluate(() => globalThis.document.fonts.ready);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const width = async () => (await cards.first().boundingBox()).width;
    const initial = await width();
    for (const step of ["default", "narrow", "wide", "reopened"]) {
      if (step === "narrow") {
        await page
          .getByRole("separator", { name: catalog.settings.resizeNavigation })
          .press("End");
      } else if (step !== "default") {
        await page.getByTestId("secondary-sidebar-toggle").click();
      }
      await expect(page.getByTestId("settings-tools-subnav")).toBeVisible();
      if (step === "wide")
        await expect.poll(width).toBeGreaterThan(initial + 180);
      else if (step !== "default")
        await expect.poll(width).toBeLessThan(initial - 90);
      for (const [i, vault] of vaults.entries())
        await checkCard(cards.nth(i), vault, step);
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
    await expect(page.getByRole("dialog")).toBeHidden();
    await page.goto(
      `${origin}/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat?profile=${hub.researcher.id}`,
    );
    const helper = page.locator("[data-helper-local-vaults-section]");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const attached = helper.getByRole("article", { name: names[2] });
    await expect(
      attached.getByRole("button", { name: m.helperDetachButton }),
    ).toBeVisible({ timeout: 30000 });
    await expect(
      helper
        .getByRole("article", { name: names[0] })
        .getByRole("button", { name: m.helperAttachButton }),
    ).toBeVisible();
    await expect(
      helper.getByRole("button", { name: m.unmountButton }),
    ).toHaveCount(0);
    const handle = page.locator("[data-panel-resize-handle]");
    const minimum = await handle.getAttribute("aria-valuemin");
    for (const compact of [false, true]) {
      if (compact) {
        for (let i = 0; i < 6; i++) await handle.press("Shift+ArrowRight");
        await expect(handle).toHaveAttribute("aria-valuenow", minimum);
      }
      for (const vault of vaults)
        await checkCard(
          helper.getByRole("article", { name: vault.vault_name }),
          vault,
          "helper",
        );
    }
    await page.close();
  }
});

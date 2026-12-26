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
import accessibility from "../src/i18n/locales/lingerx/ux-a11y-w1.zh-CN.json" with { type: "json" };
import catalog from "../src/i18n/locales/zh-CN.json" with { type: "json" };

const m = catalog.localVaults;
const a11y = accessibility.uxA11yW1;
function vaultButton(card, message, vaultName) {
  return card.getByRole("button", {
    exact: true,
    name: message.replace("{name}", vaultName),
  });
}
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

async function checkIndex(card, vault, language = "zh-CN", simple = false) {
  const time = card.locator("time");
  const expected =
    language === "en"
      ? "Last indexed 3/1/2026, 09:16:32 AM GMT+8"
      : m.lastIndexed.replace("{time}", "2026/3/1 GMT+8 09:16:32");
  await expect(time).toBeVisible();
  expect(await time.textContent()).toBe(expected);
  expect(await time.innerText()).toBe(expected);
  expect(await time.getAttribute("aria-label")).toBeNull();
  expect(await time.ariaSnapshot()).toContain(expected);
  const geometry = await time.evaluate((el) => {
    const row = el.parentElement;
    const tags = el.previousElementSibling.getBoundingClientRect();
    const bounds = row.getBoundingClientRect();
    const gap = parseFloat(globalThis.getComputedStyle(row).columnGap);
    const line = parseFloat(globalThis.getComputedStyle(el).lineHeight);
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    const rect = el.getBoundingClientRect();
    const clipped = Array.from(range.getClientRects()).some(
      (part) =>
        part.left < rect.left ||
        part.right > rect.right ||
        part.top < rect.top ||
        part.bottom > rect.bottom,
    );
    const selection = el.ownerDocument.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const copy = selection.toString();
    selection.removeAllRanges();
    const measure = el.cloneNode(true);
    measure.style.cssText =
      "position:absolute;visibility:hidden;width:max-content;max-width:none";
    row.append(measure);
    const width = measure.getBoundingClientRect().width;
    measure.remove();
    return {
      rect: rect.toJSON(),
      clipped,
      copy,
      width,
      line,
      left: bounds.left,
      right: bounds.right,
      top: tags.top,
      start: tags.right + gap,
    };
  });
  expect(geometry.copy).toBe(expected);
  expect(geometry.clipped).toBe(false);
  const { rect } = geometry;
  const fits = geometry.start + geometry.width <= geometry.right;
  expect(rect.x).toBeCloseTo(fits ? geometry.start : geometry.left, 0);
  if (fits) expect(rect.y).toBeCloseTo(geometry.top, 0);
  else expect(rect.y).toBeGreaterThan(geometry.top);
  if (geometry.width <= geometry.right - geometry.left)
    expect(rect.height).toBeCloseTo(geometry.line, 0);
  expect(rect.x + rect.width).toBeLessThanOrEqual(geometry.right);
  const id = card.getByText(vault.vault_id, { exact: true });
  if (simple) await expect(id).toHaveCount(0);
  else {
    const next = await id.boundingBox();
    expect(
      next.y >= rect.bottom ||
        (rect.height === geometry.line &&
          next.x >= rect.right &&
          next.y >= rect.y - 1),
    ).toBe(true);
  }
  const first = await card.getByRole("button").first().boundingBox();
  expect(first.y > rect.y + rect.height || first.x >= rect.x + rect.width).toBe(
    true,
  );
  return rect;
}

async function checkCard(card, vault, layout) {
  const name = vault.vault_name;
  const helper = layout === "helper";
  const heading = card.getByRole("heading", { name, exact: true });
  const buttons = card.getByRole("button");
  await expect(buttons).toHaveCount(4);
  await card.scrollIntoViewIfNeeded();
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
  ]) {
    const text = card.getByText(label, { exact: true });
    await expect(text).toBeVisible();
    const rect = await text.boundingBox();
    expect(rect.height, label).toBeLessThan(25);
    metrics.push(rect);
  }
  const stats = metrics.slice(-3);
  if (!helper)
    expect(stats.every((rect) => Math.abs(rect.y - stats[0].y) < 1)).toBe(true);
  metrics.push(await checkIndex(card, vault));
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
  async function openPage(theme, language, simple) {
    const page = await browser.newPage({
      viewport: { width: 1156, height: 820 },
      locale: language === "en" ? "en-US" : language,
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
    if (!simple) await page.addInitScript(configureExpertBrowser);
    await page.addInitScript(
      ({ vaults, language }) => {
        localStorage.setItem("linger.language", language);
        globalThis.lingerDesktop = {
          platform: "darwin",
          localVaults: {
            getCliStatus: async () => ({ installed: true, onPath: true }),
            list: async () => vaults,
          },
        };
      },
      { vaults, language },
    );
    await page.goto(
      `${origin}/t/${MOCK_TENANT_ID}/settings/tools/knowledge-vaults`,
    );
    const cards = page.locator("[data-local-vault-card]");
    await expect(cards).toHaveCount(names.length, { timeout: 30000 });
    await page.evaluate(() => globalThis.document.fonts.ready);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    return { page, cards, hub };
  }
  for (const theme of ["light", "dark"]) {
    const { page, cards, hub } = await openPage(theme, "zh-CN", false);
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
    await vaultButton(second, a11y.copyVaultLinkTarget, names[1]).focus();
    for (const message of [
      a11y.reindexVaultTarget,
      a11y.editVaultAccessTarget,
      a11y.unmountVaultTarget,
    ]) {
      await page.keyboard.press("Tab");
      await expect(vaultButton(second, message, names[1])).toBeFocused();
      if (message === a11y.editVaultAccessTarget) {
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
      vaultButton(attached, a11y.detachVaultTarget, names[2]),
    ).toBeVisible({ timeout: 30000 });
    await expect(
      vaultButton(
        helper.getByRole("article", { name: names[0] }),
        a11y.attachVaultTarget,
        names[0],
      ),
    ).toBeVisible();
    await expect(helper.locator("[data-vault-unmount]")).toHaveCount(0);
    await expect(
      helper.getByRole("button", { name: m.unmountButton }),
    ).toHaveCount(0);
    for (const name of names) {
      await expect(
        vaultButton(helper, a11y.unmountVaultTarget, name),
      ).toHaveCount(0);
    }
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
  for (const [language, simple] of [
    ["en", false],
    ["en", true],
    ["zh-CN", true],
  ]) {
    const { page, cards, hub } = await openPage(
      simple ? "light" : "dark",
      language,
      simple,
    );
    const check = async () => {
      await expect(cards).toHaveCount(vaults.length);
      for (const [i, vault] of vaults.entries()) {
        await cards.nth(i).scrollIntoViewIfNeeded();
        await checkIndex(cards.nth(i), vault, language, simple);
      }
    };
    await page
      .getByRole("separator", {
        name:
          language === "en"
            ? /resize.*navigation/i
            : catalog.settings.resizeNavigation,
      })
      .press("End");
    await check();
    await page.setViewportSize({ width: 1573, height: 820 });
    await check();
    await page.goto(
      `${origin}/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat?profile=${hub.researcher.id}`,
    );
    const handle = page.locator("[data-panel-resize-handle]");
    const minimum = await handle.getAttribute("aria-valuemin");
    for (let i = 0; i < 6; i++) await handle.press("Shift+ArrowRight");
    await expect(handle).toHaveAttribute("aria-valuenow", minimum);
    await check();
    await page.close();
  }
});

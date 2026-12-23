// pnpm exec playwright test apps/web/scripts/room-secondary-navigation.spec.ts --workers=1
import { expect, test, type Locator } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
import { fileURLToPath } from "node:url";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  await server.listen();
});
test.afterAll(async () => {
  await server?.close();
});

test.beforeEach(async ({ page }) => {
  const origin = server.resolvedUrls!.local[0]!;
  const html = await server.transformIndexHtml(
    "/index.html",
    '<!doctype html><div id="root"></div><script type="module" src="/scripts/room-secondary-navigation.browser.tsx"></script>',
  );
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (url === origin)
      return route.fulfill({ contentType: "text/html", body: html });
    if (!url.startsWith(origin) || url.startsWith(origin + "v0/"))
      return route.abort();
    return route.continue();
  });
  await page.goto(origin);
  await expect(page.getByTestId("room-activity-time-room-all")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
});

async function box(locator: Locator) {
  return locator.evaluate((element) => {
    const { left, right, top, bottom, width, height } =
      element.getBoundingClientRect();
    return { left, right, top, bottom, width, height };
  });
}

async function size(row: Locator, width: number) {
  await row.evaluate((element, px) => {
    element.style.width = px + "px";
  }, width);
  expect((await box(row)).width).toBe(width);
}

test("invisible controls leave space for the title and return focus after Escape", async ({
  page,
}) => {
  for (const id of ["room-all", "pinned"]) {
    const row = page.locator(`[data-room-row="${id}"]`);
    const title = row.getByText("Planning the autumn field trip", {
      exact: true,
    });
    const preview = row.getByText("Meet at the trailhead.", { exact: true });
    await expect(preview).toHaveCSS("font-size", "12px");
    await expect(preview).toHaveCSS("font-weight", "400");
    const link = row.getByRole("link");
    const time = row.getByTestId("room-activity-time-" + id);
    const more = row.getByRole("button", { name: /More actions/ });
    const create = row.getByTestId("group-new-side-chat-" + id);
    for (const width of [192, 196, 197, 198, 244]) {
      await page.mouse.move(600, 20);
      await size(row, width);
      await expect(time).toBeVisible();
      await expect(more).toHaveCSS("pointer-events", "none");
      await expect(more).toHaveCSS("opacity", "0");
      const rest = await box(row);
      const text = await box(preview);
      const name = await box(title);
      const clock = await box(time);
      // Only the pin and padding may separate the title from the time.
      expect(clock.left - name.right).toBeGreaterThanOrEqual(0);
      expect(clock.left - name.right).toBeLessThanOrEqual(
        id === "pinned" ? 24 : 6,
      );
      expect(name.width + clock.width).toBeGreaterThan(
        width - (id === "pinned" ? 87 : 69),
      );
      if (id === "pinned") {
        await expect(row.getByText("Muted")).toBeVisible();
        expect((await box(row.getByText("Draft"))).top).toBeGreaterThanOrEqual(
          name.bottom,
        );
      } else {
        expect(rest.height).toBe(56);
        expect(text.top - name.bottom).toBe(2);
      }
      await link.hover({ position: { x: 12, y: 15 } });
      await expect(time).toBeHidden();
      await expect(more).toHaveCSS("opacity", "1");
      expect(await box(row)).toEqual(rest);
      expect(await box(preview)).toEqual(text);
      expect((await box(title)).width).toBeGreaterThan(32);
      expect((await box(title)).right).toBeLessThanOrEqual(
        (await box(create)).left,
      );
      expect((await box(more)).bottom).toBeLessThanOrEqual(text.top);
      if (id === "pinned") {
        expect((await box(row.getByText("Muted"))).top).toBeGreaterThanOrEqual(
          (await box(create)).bottom,
        );
      }
    }
    await page.mouse.move(600, 20);
    await link.focus();
    await page.keyboard.press("Tab");
    await expect(create).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(more).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await expect(more).toHaveCSS("opacity", "1");
  }
});

test("same-name Agents keep visible and spoken computer names at the old cutoff", async ({
  page,
}) => {
  for (const name of ["Studio", "Laptop"]) {
    const row = page.locator(`[data-room-row="${name}"]`);
    const link = row.getByRole("link");
    await expect(link).toHaveAccessibleName(
      name === "Studio"
        ? "Planner · Studio"
        : "Planner · Laptop on the far end of the shared studio",
    );
    const host = row.locator("[data-agent-host-tag]");
    await expect(host).toHaveCSS("font-size", "11px");
    await expect(host).toHaveCSS("font-weight", "400");
    for (const width of [239, 240, 241]) {
      await size(row, width);
      expect((await box(host)).width).toBeGreaterThan(25);
      expect((await box(host)).top).toBeGreaterThanOrEqual(
        (await box(row.getByText("Planner", { exact: true }))).bottom,
      );
      await expect(host.getByText("·", { exact: true })).toBeHidden();
    }
    await size(row, 314);
    await link.hover({ position: { x: 12, y: 15 } });
    expect(
      (await box(row.getByText("Planner", { exact: true }))).width,
    ).toBeGreaterThan(40);
    expect((await box(host)).right).toBeLessThanOrEqual(
      (await box(row.getByRole("button", { name: /New Side Chat/ }))).left,
    );
    expect(await link.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(
      0,
    );
  }
});

test("stacked task and Side Chat badges occupy just their widest control", async ({
  page,
}) => {
  const row = page.locator('[data-room-row="project"]');
  await size(row, 244);
  const toggle = row.getByTestId("agent-side-chats-toggle-project");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  const task = await box(row.getByTestId("room-running-tasks-badge"));
  const control = await box(toggle);
  const link = await box(row.getByRole("link"));
  expect(task.bottom).toBeLessThanOrEqual(control.top);
  expect(link.right).toBeCloseTo(Math.min(task.left, control.left), 0);
  expect(link.height).toBe(56);
  expect(link.width).toBeGreaterThan(180);
});

test("a chat without a preview keeps its title centered on a narrow mouse window", async ({
  page,
}) => {
  await page.setViewportSize({ width: 600, height: 812 });
  const row = page.locator('[data-room-row="empty"]');
  await size(row, 198);
  const title = await box(row.getByText("Planning the autumn field trip"));
  const rest = await box(row);
  expect(title.top + title.bottom).toBeCloseTo(rest.top + rest.bottom, 0);
  await row.hover();
  expect(await box(row)).toEqual(rest);
  const add = await box(row.getByTestId("group-new-side-chat-empty"));
  const more = await box(row.getByRole("button", { name: /More actions/ }));
  expect(add.width).toBe(more.width);
  expect(add.top).toBe(more.top);
  expect(more.top + more.bottom).toBeCloseTo(rest.top + rest.bottom, 0);
});

test.describe("touch", () => {
  test.use({ hasTouch: true, viewport: { width: 375, height: 812 } });
  test("the gap next to the actions still belongs to the busy parent chat", async ({
    page,
  }) => {
    const row = page.locator('[data-room-row="project"]');
    await size(row, 194);
    await row.getByTestId("agent-side-chats-toggle-project").tap();
    const add = await box(row.getByTestId("group-new-side-chat-project"));
    const preview = await box(row.getByText("Meet at the trailhead."));
    const unread = await box(
      row.getByLabel("2 unread messages", { exact: true }),
    );
    expect(preview.width).toBeGreaterThan(26);
    expect(unread.bottom).toBeLessThanOrEqual(add.top);
    expect(preview.bottom).toBeLessThanOrEqual(add.top);
    const link = row.getByRole("link");
    await expect(link).toBeVisible();
    expect(
      await link.evaluate(
        (element, { x, y }) =>
          element.contains(document.elementFromPoint(x, y)),
        { x: add.left - 10, y: add.top + 18 },
      ),
    ).toBe(true);
  });
  test("keeps equal touch targets and the time, using a footer only when necessary", async ({
    page,
  }) => {
    const row = page.locator('[data-room-row="room-all"]');
    const time = row.getByTestId("room-activity-time-room-all");
    const more = row.getByRole("button", { name: /More actions/ });
    for (const width of [320, 138]) {
      await size(row, width);
      const create = await box(row.getByTestId("group-new-side-chat-room-all"));
      const menu = await box(more);
      expect(menu.width).toBeGreaterThanOrEqual(36);
      expect(menu.height).toBe(menu.width);
      expect(create.width).toBe(menu.width);
      expect(create.top).toBe(menu.top);
      expect((await box(time)).right).toBeLessThanOrEqual(create.left);
      if (width === 320) expect((await box(row)).height).toBe(56);
      else
        expect(create.top).toBeGreaterThanOrEqual(
          (await box(row.getByText("Meet at the trailhead."))).bottom,
        );
      await more.tap();
      await expect(page.getByRole("menu")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(time).toBeVisible();
    }
  });
});

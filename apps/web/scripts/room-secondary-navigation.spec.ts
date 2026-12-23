// pnpm exec playwright test apps/web/scripts/room-secondary-navigation.spec.ts --workers=1
import { expect, test, type Locator, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
import { fileURLToPath } from "node:url";
import zhCN from "../src/i18n/locales/zh-CN.json" with { type: "json" };

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { host: "127.0.0.1", strictPort: false, hmr: false, ws: false },
  });
  await server.listen();
});
test.afterAll(async () => {
  await server?.close();
});

async function openList(page: Page, options = "") {
  const origin = server.resolvedUrls!.local[0]!;
  const html = await server.transformIndexHtml(
    "/index.html",
    '<!doctype html><div id="root"></div><script type="module" src="/scripts/room-secondary-navigation.browser.tsx"></script>',
  );
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (url === origin + options)
      return route.fulfill({ contentType: "text/html", body: html });
    if (!url.startsWith(origin) || url.startsWith(origin + "v0/"))
      return route.abort();
    return route.continue();
  });
  await page.goto(origin + options);
  await expect(page.getByTestId("room-activity-time-room-all")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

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
  await openList(page);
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
  await openList(page, "?web");
  for (const name of ["Studio", "Laptop"]) {
    const row = page.locator(`[data-room-row="${name}"]`);
    const link = row.getByRole("link");
    await expect(link).toHaveAccessibleName(
      name === "Studio" ? "Planner Studio" : "Planner Laptop on the…",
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
  await openList(page);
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
  await openList(page);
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

test("empty titles stay aligned with actions beside or above their details", async ({
  page,
}) => {
  await openList(page, "?quiet");
  const local = page.locator('[data-room-row="Laptop"]');
  await expect(local.getByRole("link")).toHaveAccessibleName(
    "Planner This computer",
  );
  await expect(local.getByText("This computer", { exact: true })).toBeVisible();
  const hostTag = local.locator("[data-agent-host-tag]");
  await expect(hostTag).toHaveCSS("font-size", "11px");
  await expect(hostTag).toHaveCSS("font-weight", "400");
  await expect(local.getByText("Draft")).toBeVisible();
  await expect(page.getByText("Snoozed")).toBeVisible();
  for (const id of ["empty", "pinned", "Laptop", "Studio"]) {
    const row = page.locator(`[data-room-row="${id}"]`);
    const title = row.getByText(/^(Planning the autumn field trip|Planner)$/);
    const more = row.getByRole("button", { name: /More actions/ });
    for (const width of [240, 340]) {
      await page.mouse.move(600, 20);
      await size(row, width);
      const rest = await box(row);
      const name = await box(title);
      await row.hover({ position: { x: 12, y: 15 } });
      await expect(more).toHaveCSS("opacity", "1");
      const menu = await box(more);
      expect(await box(row)).toEqual(rest);
      expect((await box(title)).top).toBe(name.top);
      expect(menu.top + menu.bottom).toBeCloseTo(name.top + name.bottom, 0);
      if (width === 340) {
        expect(name.top + name.bottom).toBeCloseTo(rest.top + rest.bottom, 0);
        if (id === "Laptop") {
          const host = await box(local.locator("[data-agent-host-tag]"));
          expect(host.right).toBeLessThanOrEqual(
            (await box(local.getByRole("button", { name: /New Side Chat/ })))
              .left,
          );
        }
      } else {
        const detail = row.getByText(/^(Draft|Snoozed|Studio)$/).first();
        expect((await box(detail)).top).toBeGreaterThanOrEqual(menu.bottom);
      }
    }
  }
});

for (const options of ["?web", "?single"]) {
  test(`larger text keeps the preview still and keyboard rings inside the row ${options}`, async ({
    page,
  }) => {
    await openList(page, options);
    const row = page.locator('[data-room-row="room-all"]');
    const link = row.getByRole("link");
    await expect(row.getByRole("button")).toHaveCount(
      options === "?single" ? 1 : 2,
    );
    await size(row, 340);
    const title = row.getByText("Planning the autumn field trip");
    const preview = row.getByText("Meet at the trailhead.");
    for (const scale of [100, 125, 150, 200]) {
      await page.mouse.move(600, 20);
      await page.evaluate((size) => {
        if (document.activeElement instanceof HTMLElement)
          document.activeElement.blur();
        document.documentElement.style.fontSize = size + "%";
      }, scale);
      // Changing the font can push the row below the fold. Start with the
      // whole row in view so keyboard focus does not scroll the list.
      await row.evaluate((element) =>
        element.scrollIntoView({ block: "center" }),
      );
      const rest = await box(row);
      const text = await box(preview);
      const clock = await box(row.getByTestId("room-activity-time-room-all"));
      const name = await box(title);
      const glyphs = await title.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getBoundingClientRect().height;
      });
      expect(name.height).toBeGreaterThanOrEqual(glyphs);
      expect(clock.top + clock.bottom).toBeCloseTo(name.top + name.bottom, 0);
      await link.hover({ position: { x: 12, y: 15 } });
      expect(await box(row)).toEqual(rest);
      expect(await box(preview)).toEqual(text);
      await page.mouse.move(600, 20);
      await link.focus();
      await page.keyboard.press("Tab");
      const focused = row.getByRole("button").first();
      await expect(focused).toBeFocused();
      await expect(focused).toHaveCSS("opacity", "1");
      const button = await box(focused);
      expect(button.top - rest.top).toBeGreaterThanOrEqual(2);
      expect(button.top + button.bottom).toBeCloseTo(name.top + name.bottom, 0);
      expect(await box(row)).toEqual(rest);
      expect(await box(preview)).toEqual(text);
    }
  });
}

test("a failed read update sits below the chat and its buttons", async ({
  page,
}) => {
  await openList(page, "?web");
  const row = page.locator('[data-room-row="room-all"]');
  await size(row, 198);
  const link = row.getByRole("link");
  await link.hover({ position: { x: 12, y: 15 } });
  const more = row.getByRole("button", { name: /More actions/ });
  const before = await box(link);
  await more.click();
  await page.getByRole("menuitem", { name: /Mark as read/i }).click();
  const alert = row.getByRole("alert");
  await expect(alert).toBeVisible();
  await link.hover({ position: { x: 12, y: 15 } });
  expect(await box(link)).toEqual(before);
  const feedback = await box(alert);
  expect(feedback.top).toBeGreaterThanOrEqual(before.bottom);
  expect(feedback.top).toBeGreaterThanOrEqual((await box(more)).bottom);
  expect(feedback.right).toBeLessThanOrEqual(before.right);
});

test.describe("touch", () => {
  test.use({ hasTouch: true, viewport: { width: 375, height: 812 } });
  test("the default mobile drawer keeps pinned Room and Agent names clear of actions", async ({
    page,
  }) => {
    await openList(page, "?web&details&drawer");
    const drawer = page.locator("aside.app-navigation");
    await expect(drawer).toHaveAttribute("data-expanded", "false");
    for (const [width, height] of [
      [375, 812],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      for (const id of ["pinned", "Laptop"]) {
        const row = drawer.locator(`[data-room-row="${id}"]`);
        const title = row.getByText(
          /^(Planning the autumn field trip|Planner)$/,
        );
        const text = await box(title);
        if (id === "pinned") expect(text.width).toBeGreaterThan(150);
        else
          expect(
            await title.evaluate((el) => el.scrollWidth - el.clientWidth),
          ).toBe(0);
        const preview = await box(row.getByText("Meet at the trailhead."));
        const time = await box(row.getByText("2345d"));
        const more = row.getByRole("button", { name: /More actions/ });
        expect(time.top).toBeGreaterThanOrEqual(preview.bottom);
        expect((await box(more)).top).toBeGreaterThanOrEqual(preview.bottom);
        await more.tap();
        await expect(page.getByRole("menu")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByRole("menu")).toBeHidden();
        expect(await box(title)).toEqual(text);
      }
    }
  });

  for (const language of ["en", "zh-CN"]) {
    test(`keeps touch titles and details clear of older dates in ${language}`, async ({
      page,
    }) => {
      const zh = language === "zh-CN";
      await openList(page, zh ? "?web&details&zh" : "?web&details");
      if (zh)
        await expect(page.locator("html")).toHaveAttribute("lang", language);
      expect(
        await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
      ).toBe(true);
      for (const [id, name] of [
        ["pinned", "Planning the autumn field trip"],
        ["snoozed", "Map"],
        ["Laptop", "Planner"],
      ] as const) {
        const row = page.locator(`[data-room-row="${id}"]`);
        const title = row.getByText(name, { exact: true });
        const draft = row.getByText(zh ? zhCN.roomList.draft : "Draft", {
          exact: true,
        });
        const hint =
          id === "Laptop"
            ? row.locator("[data-agent-host-tag]")
            : row.getByText(
                id === "pinned"
                  ? zh
                    ? zhCN.roomList.muted
                    : "Muted"
                  : zh
                    ? zhCN.roomList.snoozed
                    : "Snoozed",
                { exact: true },
              );
        await expect(hint).toBeAttached();
        const time = row.getByText("2345d");
        for (const width of [256, 258, 262, 263, 267, 303, 304, 320, 360]) {
          await size(row, width);
          const text = await box(title);
          const clock = await box(time);
          const detail = await box(hint);
          const create = await box(
            row.getByTestId(new RegExp("new-side-chat-" + id + "$")),
          );
          expect(text.width).toBeGreaterThanOrEqual(id === "snoozed" ? 24 : 40);
          expect(clock.right).toBeLessThanOrEqual(create.left);
          if (width < 304) {
            const preview = await box(row.getByText("Meet at the trailhead."));
            if (id === "pinned") expect(text.width).toBeGreaterThan(150);
            expect(create.width).toBe(36);
            expect((await box(draft)).top).toBeGreaterThanOrEqual(text.bottom);
            expect(detail.top).toBeGreaterThanOrEqual(text.bottom);
            expect(detail.bottom).toBeLessThanOrEqual(preview.top);
            expect(preview.bottom).toBeLessThanOrEqual(clock.top);
            expect(preview.bottom).toBeLessThanOrEqual(create.top);
          } else {
            expect(text.right).toBeLessThanOrEqual(clock.left);
            expect(create.width).toBe(40);
            expect((await box(draft)).top).toBeGreaterThanOrEqual(clock.bottom);
            expect(detail.top).toBeGreaterThanOrEqual(clock.bottom);
            expect(detail.right).toBeLessThanOrEqual(create.left);
          }
          expect(detail.width).toBeGreaterThan(20);
          if (id === "Laptop")
            await expect(hint.getByText("·", { exact: true })).toBeHidden();
        }
      }
    });
  }

  test("leaves a gap after four-digit ages next to stacked touch controls", async ({
    page,
  }) => {
    await openList(page, "?web&details");
    const row = page.locator('[data-room-row="project"]');
    await row.getByTestId("agent-side-chats-toggle-project").tap();
    const clock = row.getByText("2345d");
    for (const width of [170, 175, 180, 184, 194]) {
      await size(row, width);
      const add = await box(row.getByTestId("group-new-side-chat-project"));
      expect(add.left - (await box(clock)).right).toBeGreaterThanOrEqual(4);
      expect((await box(row.getByRole("link"))).width).toBeGreaterThanOrEqual(
        130,
      );
    }
  });

  test("the gap next to the actions still belongs to the busy parent chat", async ({
    page,
  }) => {
    await openList(page, "?web");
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
    await openList(page, "?web");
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
      else {
        expect((await box(row)).bottom - menu.bottom).toBeGreaterThanOrEqual(4);
        expect(create.top).toBeGreaterThanOrEqual(
          (await box(row.getByText("Meet at the trailhead."))).bottom,
        );
      }
      await more.tap();
      await expect(page.getByRole("menu")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(time).toBeVisible();
    }
  });
});

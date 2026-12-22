import { describe } from "@e2e-dev/web";
import { expect } from "e2e";

import { test } from "./fixtures.ts";
import {
  MOCK_COMPUTER_ID,
  MOCK_PRIMARY_ROOM_ID,
  MOCK_TENANT_ID,
} from "./support/mock-teamhub.ts";

interface ElementHitCheck {
  found: boolean;
  hitOk: boolean;
  hitTag?: string;
  inViewport: boolean;
  rect?: { height: number; width: number; x: number; y: number };
}

async function checkVisibleAndHittable(
  browser: {
    evaluate: <T, A = undefined>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  },
  selector: string,
): Promise<ElementHitCheck> {
  return browser.evaluate((sel: string) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) return { found: false, hitOk: false, inViewport: false };
    const r = el.getBoundingClientRect();
    const cx = Math.round(r.left + r.width / 2);
    const cy = Math.round(r.top + r.height / 2);
    const inViewport =
      r.width > 0 &&
      r.height > 0 &&
      r.left >= 0 &&
      r.top >= 0 &&
      r.right <= window.innerWidth &&
      r.bottom <= window.innerHeight;
    const hit =
      cx >= 0 && cy >= 0 && cx < window.innerWidth && cy < window.innerHeight
        ? document.elementFromPoint(cx, cy)
        : null;
    const hitOk = Boolean(
      hit && (el === hit || el.contains(hit) || hit.contains(el)),
    );
    return {
      found: true,
      hitOk,
      hitTag: hit?.tagName,
      inViewport,
      rect: {
        height: Math.round(r.height),
        width: Math.round(r.width),
        x: Math.round(r.x),
        y: Math.round(r.y),
      },
    };
  }, selector);
}

async function seedDesktopTerminalSidebar(
  browser: {
    addInitScript: (script: string) => Promise<void>;
  },
  options: {
    herdrRunning: boolean;
    sidebarWidth: number;
  },
) {
  await browser.addInitScript(`(() => {
    if (location.protocol !== "http:" || window !== window.top) return;
    const cfg = ${JSON.stringify({
      computerId: MOCK_COMPUTER_ID,
      herdrRunning: options.herdrRunning,
      roomId: MOCK_PRIMARY_ROOM_ID,
      sidebarWidth: options.sidebarWidth,
      tenantId: MOCK_TENANT_ID,
    })};
    localStorage.setItem("linger.language", "en");
    localStorage.setItem("linger.theme", "light");
    localStorage.setItem(
      "linger.interface.v1:account-owner",
      JSON.stringify({ mode: "expert" }),
    );
    localStorage.setItem(
      "linger.panel-sidebar.width:v2:account-owner",
      String(cfg.sidebarWidth),
    );
    localStorage.setItem(
      "linger.wrapped-banner.dismissed.v1:2026:account-owner",
      "1",
    );
    localStorage.setItem(
      "linger.panel-tabs.v3:account-owner:" + cfg.tenantId + ":" + cfg.roomId,
      JSON.stringify({
        activeTabId: "terminals:current",
        closedStack: [],
        lastEvicted: null,
        openTabIds: ["terminals:current"],
        tabs: {
          "terminals:current": {
            id: "terminals:current",
            kind: "terminals",
            lastActivatedAt: Date.now(),
            title: "Terminals",
          },
        },
      }),
    );
    window.lingerDesktop = {
      computer: {
        enroll: async () => ({ computerId: cfg.computerId }),
        getStatus: async () => ({
          activeOperations: 0,
          bridge: "connected",
          computerId: cfg.computerId,
          runtime: "ready",
        }),
        onStatus: () => () => {},
      },
      herdrCore: {
        getBridge: async () => ({
          baseUrl: null,
          detection: {
            binaryPath: "/usr/local/bin/hc",
            installed: true,
            running: cfg.herdrRunning,
            version: "0.1.21",
          },
          running: false,
          token: null,
          wsBaseUrl: null,
        }),
        startServer: async () => ({ ok: true }),
      },
      platform: "darwin",
      theme: { set: async () => {} },
    };
    const applyChrome = () => {
      document.documentElement?.setAttribute("data-desktop-chrome", "inset");
    };
    if (document.documentElement) applyChrome();
    else document.addEventListener("DOMContentLoaded", applyChrome, { once: true });

    if (cfg.herdrRunning) {
      const NativeWebSocket = window.WebSocket;
      window.__herdrMockWsCount = 0;
      window.__herdrMockWsSent = [];
      class IsolatedMockPtyWebSocket extends EventTarget {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        binaryType = "arraybuffer";
        readyState = 0;
        url;
        constructor(url) {
          super();
          this.url = String(url);
          if (!this.url.includes("/herdr-core/attach")) {
            return new NativeWebSocket(url);
          }
          window.__herdrMockWsCount += 1;
          queueMicrotask(() => {
            if (this.readyState !== 0) return;
            this.readyState = 1;
            this.dispatchEvent(new Event("open"));
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  cols: 120,
                  observe: false,
                  rows: 36,
                  size_control: false,
                  type: "attached",
                }),
              }),
            );
            this.dispatchEvent(
              new MessageEvent("message", {
                data: new TextEncoder().encode(
                  "verify@mac:/workspace/linger-demo$ echo ok\\r\\nok\\r\\n",
                ).buffer,
              }),
            );
          });
        }
        send(data) {
          window.__herdrMockWsSent.push(
            typeof data === "string" ? data : "binary",
          );
        }
        close() {
          this.readyState = 3;
          this.dispatchEvent(new CloseEvent("close"));
        }
      }
      window.WebSocket = IsolatedMockPtyWebSocket;
    }
  })();`);
}

describe(
  "real-time terminal fullscreen expand visibility (#2032)",
  { tags: ["rooms"] },
  () => {
    test("renders visible, hit-testable not-running terminal content in fullscreen from both normal 518px and maximized desktop sidebars at 1573x820 and 1280x800", async ({
      app,
      browser,
      screen,
    }) => {
      await browser.setViewport({ height: 820, width: 1573 });
      await seedDesktopTerminalSidebar(browser, {
        herdrRunning: false,
        sidebarWidth: 518,
      });
      await browser.route("**/api/v1/computers/*/herdr-core/**", (route) =>
        route.fulfill({
          json: {
            error: {
              code: "HERDR_CORE_UNAVAILABLE",
              message: "herdr-core server is stopped",
            },
          },
          status: 503,
        }),
      );

      await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);
      const detailsBtn = browser
        .locator('.room-header button[aria-label*="details"]')
        .first();
      await expect(detailsBtn).toBeVisible();
      await detailsBtn.tap();

      const terminalTab = screen.getByRole("tab", "Terminals");
      await expect(terminalTab).toBeVisible();
      await terminalTab.tap();

      const toggleFullscreen = browser.locator(
        '[data-testid="herdr-toggle-fullscreen"]',
      );
      await expect(toggleFullscreen).toBeVisible();
      await expect(
        browser.locator('[data-testid="herdr-core-workbench"] h3'),
      ).toHaveText("herdr-core is not running");

      const widthBefore = await browser.evaluate(() =>
        Math.round(
          document
            .querySelector<HTMLElement>(".panel-sidebar")!
            .getBoundingClientRect().width,
        ),
      );
      expect(widthBefore).toBe(518);

      // 1. Expand fullscreen from normal 518px sidebar on 1573x820 desktop shell.
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeVisible();

      for (const selector of [
        '[data-testid="herdr-core-workbench"] h2',
        '[data-testid="herdr-core-workbench"] h3',
        '[data-testid="herdr-core-workbench"] button[data-voice-risk="confirm"]:not([data-testid="herdr-toggle-fullscreen"])',
        '[data-testid="herdr-core-workbench"] code',
        '[data-testid="herdr-toggle-fullscreen"]',
      ]) {
        const hit = await checkVisibleAndHittable(browser, selector);
        expect(hit.found, `${selector} should exist`).toBe(true);
        expect(hit.inViewport, `${selector} should sit inside viewport`).toBe(
          true,
        );
        expect(
          hit.hitOk,
          `${selector} must pass elementFromPoint hit-test (not clipped by sidebar)`,
        ).toBe(true);
      }

      // Exit via Escape and verify normal 518px sidebar + Terminal tab are restored.
      await browser.keyboard.press("Escape");
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeHidden();
      const restored = await browser.evaluate(() => {
        const sb = document.querySelector<HTMLElement>(".panel-sidebar");
        const tab = document.querySelector<HTMLElement>(
          '[role="tab"][aria-selected="true"]',
        );
        return {
          activeTab: tab?.textContent?.trim(),
          maximized: sb?.getAttribute("data-maximized"),
          width: sb ? Math.round(sb.getBoundingClientRect().width) : null,
        };
      });
      expect(restored).toEqual({
        activeTab: "Terminals",
        maximized: null,
        width: 518,
      });

      // 2. Verify narrower desktop viewport (1280x800).
      await browser.setViewport({ height: 800, width: 1280 });
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeVisible();
      const narrowHit = await checkVisibleAndHittable(
        browser,
        '[data-testid="herdr-core-workbench"] h3',
      );
      expect(narrowHit.inViewport).toBe(true);
      expect(narrowHit.hitOk).toBe(true);
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeHidden();

      // 3. Control case: maximize right sidebar first, then expand fullscreen,
      // verify identical clean visibility and exit restores maximized sidebar.
      await browser.setViewport({ height: 820, width: 1573 });
      const maximizeSidebarBtn = browser
        .locator('button[aria-label*="Maximize"]')
        .first();
      await maximizeSidebarBtn.tap();
      await toggleFullscreen.tap();
      const maxHit = await checkVisibleAndHittable(
        browser,
        '[data-testid="herdr-core-workbench"] h2',
      );
      expect(maxHit.inViewport).toBe(true);
      expect(maxHit.hitOk).toBe(true);
      await toggleFullscreen.tap();
      const stillMaximized = await browser.evaluate(() =>
        document
          .querySelector<HTMLElement>(".panel-sidebar")
          ?.getAttribute("data-maximized"),
      );
      expect(stillMaximized).toBe("true");
    });

    test("expands an isolated running terminal session to fullscreen and restores 518px sidebar without reconnecting", async ({
      app,
      browser,
      screen,
    }) => {
      await browser.setViewport({ height: 820, width: 1573 });
      await seedDesktopTerminalSidebar(browser, {
        herdrRunning: true,
        sidebarWidth: 518,
      });
      const createdMs = Date.now() - 60_000;
      await browser.route("**/api/v1/computers/*/herdr-core/**", (route) => {
        const url = new URL(route.request.url);
        if (url.pathname.endsWith("/status")) {
          return route.fulfill({
            json: {
              available: true,
              blocked_count: 0,
              core_id: "core-e2e-1",
              core_name: "verify-mac",
              finished_count: 0,
              live_count: 1,
              machines: [{ name: "local", online: true }],
              pid: 4242,
              uptime_ms: 60_000,
              version: "0.1.21",
              working_count: 0,
            },
            status: 200,
          });
        }
        if (url.pathname.endsWith("/terminals")) {
          return route.fulfill({
            json: {
              machines: [{ name: "local", online: true }],
              terminals: [
                {
                  address: "shell-e2e-1",
                  cols: 120,
                  created_ms: createdMs,
                  cwd: "/workspace/linger-demo",
                  keep: true,
                  labels: { "linger.room": MOCK_PRIMARY_ROOM_ID },
                  name: "dev-shell",
                  pid: 4243,
                  rows: 36,
                  state: "live",
                  status: { msg: "Ready", state: "idle" },
                },
              ],
            },
            status: 200,
          });
        }
        if (url.pathname.endsWith("/templates")) {
          return route.fulfill({ json: { templates: [] }, status: 200 });
        }
        if (url.pathname.includes("/doc/")) {
          return route.fulfill({
            json: { value: { spaces: [] }, version: 1 },
            status: 200,
          });
        }
        if (url.pathname.endsWith("/events")) {
          return route.fulfill({
            body: "event: ready\ndata: {}\n\n",
            contentType: "text/event-stream",
            status: 200,
          });
        }
        return route.fulfill({ json: { ok: true }, status: 200 });
      });

      await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);
      await browser
        .locator('.room-header button[aria-label*="details"]')
        .first()
        .tap();
      await screen.getByRole("tab", "Terminals").tap();

      const attachBtn = screen.getByRole("button", "Attach");
      await expect(attachBtn).toBeVisible();
      await attachBtn.tap();

      const xtermView = browser.locator('[data-testid="herdr-xterm-view"]');
      await expect(xtermView).toBeVisible();

      const toggleFullscreen = browser.locator(
        '[data-testid="herdr-toggle-fullscreen"]',
      );
      await expect(toggleFullscreen).toBeVisible();

      // Expand running terminal to fullscreen.
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeVisible();

      const xtermHit = await checkVisibleAndHittable(
        browser,
        '[data-testid="herdr-xterm-view"]',
      );
      expect(xtermHit.inViewport).toBe(true);
      expect(xtermHit.hitOk).toBe(true);
      expect(xtermHit.rect!.width).toBeGreaterThan(1200);

      const exitHit = await checkVisibleAndHittable(
        browser,
        '[data-testid="herdr-toggle-fullscreen"]',
      );
      expect(exitHit.inViewport).toBe(true);
      expect(exitHit.hitOk).toBe(true);

      // Exit fullscreen and verify 518px sidebar, active Terminal tab, and live session survive.
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeHidden();

      // Re-enter fullscreen and exit once more to prove consistent round-trip stability.
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeVisible();
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeHidden();

      const state = await browser.evaluate(() => {
        const sb = document.querySelector<HTMLElement>(".panel-sidebar");
        const tab = document.querySelector<HTMLElement>(
          '[role="tab"][aria-selected="true"]',
        );
        return {
          activeTab: tab?.textContent?.trim(),
          hasXterm: Boolean(
            document.querySelector('[data-testid="herdr-xterm-view"] .xterm'),
          ),
          maximized: sb?.getAttribute("data-maximized"),
          width: sb ? Math.round(sb.getBoundingClientRect().width) : null,
          wsCount: (window as unknown as { __herdrMockWsCount?: number })
            .__herdrMockWsCount,
        };
      });
      expect(state).toEqual({
        activeTab: "Terminals",
        hasXterm: true,
        maximized: null,
        width: 518,
        wsCount: 1,
      });
    });
  },
);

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
    const hitOk = Boolean(hit && (el === hit || el.contains(hit)));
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
        openTabIds: ["terminals:current", "collaboration:current"],
        tabs: {
          "terminals:current": {
            id: "terminals:current",
            kind: "terminals",
            lastActivatedAt: Date.now(),
            title: "Terminals",
          },
          "collaboration:current": {
            id: "collaboration:current",
            kind: "collaboration",
            lastActivatedAt: Date.now() - 1_000,
            title: "Collaboration",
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
          if (typeof data === "string") {
            window.__herdrMockWsSent.push(data);
          } else {
            const bytes =
              data instanceof ArrayBuffer
                ? Array.from(new Uint8Array(data))
                : Array.from(
                    new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
                  );
            window.__herdrMockWsSent.push(bytes);
          }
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

      const panelTabs = screen
        .getByRole("complementary", "Panel sidebar", { exact: true })
        .getByRole("group", "Panel tabs", { exact: true });
      const terminalTab = panelTabs.getByRole("button", "Terminals", {
        exact: true,
      });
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

      // Shift+Tab twice from Exit Fullscreen must stay trapped inside the
      // fullscreen modal (never reaching Hide sidebar behind the backdrop).
      await browser.keyboard.press("Shift+Tab");
      await browser.keyboard.press("Shift+Tab");
      const trapped = await browser.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>(
          '[data-testid="herdr-fullscreen-dialog"]',
        );
        const active = document.activeElement as HTMLElement | null;
        const root = document.getElementById("root");
        return {
          activeInsideDialog: Boolean(
            dialog && active && dialog.contains(active),
          ),
          activeLabel:
            active?.getAttribute("aria-label") ?? active?.textContent?.trim(),
          rootInert: Boolean(root?.hasAttribute("inert")),
        };
      });
      expect(trapped.activeInsideDialog).toBe(true);
      expect(trapped.rootInert).toBe(true);

      // Exit via Escape and verify normal 518px sidebar, Terminal tab, inert
      // cleanup, and focus restore to the fullscreen toggle button.
      await browser.keyboard.press("Escape");
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeHidden();
      const restored = await browser.evaluate(() => {
        const sb = document.querySelector<HTMLElement>(".panel-sidebar");
        const root = document.getElementById("root");
        const active = document.activeElement as HTMLElement | null;
        return {
          activeTabs: Array.from(
            document.querySelectorAll<HTMLButtonElement>(
              'aside[aria-label="Panel sidebar"] [role="group"][aria-label="Panel tabs"] button[aria-current="page"]',
            ),
            (button) => button.textContent?.trim(),
          ),
          focusOnToggle:
            active?.getAttribute("data-testid") === "herdr-toggle-fullscreen",
          maximized: sb?.getAttribute("data-maximized"),
          rootInert: Boolean(root?.hasAttribute("inert")),
          width: sb ? Math.round(sb.getBoundingClientRect().width) : null,
        };
      });
      expect(restored).toEqual({
        activeTabs: ["Terminals"],
        focusOnToggle: true,
        maximized: null,
        rootInert: false,
        width: 518,
      });

      // 2. Verify narrower desktop viewport (1280x800) AND Windows native
      // caption overlay clearance (data-desktop-chrome="overlay", height 44px).
      await browser.setViewport({ height: 800, width: 1280 });
      await browser.evaluate(() => {
        document.documentElement.setAttribute("data-desktop-chrome", "overlay");
      });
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
      const overlayExitHit = await checkVisibleAndHittable(
        browser,
        '[data-testid="herdr-toggle-fullscreen"]',
      );
      expect(overlayExitHit.inViewport).toBe(true);
      expect(overlayExitHit.hitOk).toBe(true);
      expect(overlayExitHit.rect!.y).toBeGreaterThanOrEqual(44);
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeHidden();

      // 2b. Controlled ProjectTerminalDialog (Ctrl+`) expanded under 1280x800
      // Windows overlay chrome: Close button and Exit Fullscreen button must
      // both clear the 44px native caption band without bottom clipping.
      await browser.keyboard.press("Control+Backquote");
      const ctrlModal = browser.locator("dialog[open]");
      await expect(ctrlModal).toBeVisible();
      const ctrlExpandBtn = browser.locator(
        'dialog[open] [data-testid="herdr-toggle-fullscreen"]',
      );
      await expect(ctrlExpandBtn).toBeVisible();
      await ctrlExpandBtn.tap();
      const ctrlOverlayCheck = await browser.evaluate(() => {
        const dialog =
          document.querySelector<HTMLDialogElement>("dialog[open]");
        const closeBtn =
          dialog?.querySelector<HTMLElement>(".app-dialog-close");
        const exitBtn = dialog?.querySelector<HTMLElement>(
          '[data-testid="herdr-toggle-fullscreen"]',
        );
        if (!dialog || !closeBtn || !exitBtn) return null;
        const dr = dialog.getBoundingClientRect();
        const cr = closeBtn.getBoundingClientRect();
        const er = exitBtn.getBoundingClientRect();
        const hitClose = document.elementFromPoint(
          Math.round(cr.left + cr.width / 2),
          Math.round(cr.top + cr.height / 2),
        );
        const hitExit = document.elementFromPoint(
          Math.round(er.left + er.width / 2),
          Math.round(er.top + er.height / 2),
        );
        return {
          closeHitOk: Boolean(
            hitClose && (closeBtn === hitClose || closeBtn.contains(hitClose)),
          ),
          closeTop: Math.round(cr.top),
          dialogBottom: Math.round(dr.bottom),
          dialogTop: Math.round(dr.top),
          exitHitOk: Boolean(
            hitExit && (exitBtn === hitExit || exitBtn.contains(hitExit)),
          ),
          exitTop: Math.round(er.top),
        };
      });
      expect(ctrlOverlayCheck).not.toBeNull();
      expect(ctrlOverlayCheck!.dialogTop).toBeGreaterThanOrEqual(44);
      expect(ctrlOverlayCheck!.dialogBottom).toBeLessThanOrEqual(800);
      expect(ctrlOverlayCheck!.closeTop).toBeGreaterThanOrEqual(44);
      expect(ctrlOverlayCheck!.closeHitOk).toBe(true);
      expect(ctrlOverlayCheck!.exitTop).toBeGreaterThanOrEqual(44);
      expect(ctrlOverlayCheck!.exitHitOk).toBe(true);
      await browser.locator("dialog[open] .app-dialog-close").tap();
      await expect(ctrlModal).toBeHidden();

      await browser.evaluate(() => {
        document.documentElement.setAttribute("data-desktop-chrome", "inset");
      });

      // 3. Control case: maximize right sidebar first, then expand fullscreen,
      // verify identical clean visibility and exit restores maximized sidebar.
      await browser.setViewport({ height: 820, width: 1573 });
      const maximizeSidebarBtn = browser
        .locator('button[aria-label*="Maximize"]')
        .first();
      await maximizeSidebarBtn.tap();
      await browser
        .locator('.panel-sidebar [data-testid="herdr-toggle-fullscreen"]')
        .tap();
      const maxHit = await checkVisibleAndHittable(
        browser,
        '[data-testid="herdr-fullscreen-dialog"] [data-testid="herdr-core-workbench"] h2',
      );
      expect(maxHit.inViewport).toBe(true);
      expect(maxHit.hitOk).toBe(true);
      await browser
        .locator(
          '[data-testid="herdr-fullscreen-dialog"] [data-testid="herdr-toggle-fullscreen"]',
        )
        .tap();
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
      const splitTerminal = {
        address: "shell-e2e-split-2",
        cols: 120,
        created_ms: createdMs + 1000,
        cwd: "/workspace/linger-demo",
        keep: true,
        labels: { "linger.room": MOCK_PRIMARY_ROOM_ID },
        name: "split-shell",
        pid: 4244,
        rows: 36,
        state: "live",
        status: { msg: "Ready", state: "idle" },
      };
      let splitLaunched = false;
      await browser.route("**/api/v1/computers/*/herdr-core/**", (route) => {
        const url = new URL(route.request.url);
        if (url.pathname.endsWith("/herdr-core/status")) {
          return route.fulfill({
            json: {
              available: true,
              blocked_count: 0,
              core_id: "core-e2e-1",
              core_name: "verify-mac",
              finished_count: 0,
              live_count: splitLaunched ? 2 : 1,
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
          if (route.request.method === "POST") {
            splitLaunched = true;
            return route.fulfill({
              json: { terminal: splitTerminal },
              status: 200,
            });
          }
          const primaryTerminal = {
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
          };
          return route.fulfill({
            json: {
              machines: [{ name: "local", online: true }],
              terminals: splitLaunched
                ? [primaryTerminal, splitTerminal]
                : [primaryTerminal],
            },
            status: 200,
          });
        }
        if (url.pathname.endsWith("/templates")) {
          return route.fulfill({ json: { templates: [] }, status: 200 });
        }
        if (url.pathname.includes("/docs/")) {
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
        if (url.pathname.endsWith("/read")) {
          return route.fulfill({
            json: {
              complete: true,
              text: "verify@mac:/workspace/linger-demo$ echo ok\nok\n",
            },
            status: 200,
          });
        }
        if (url.pathname.endsWith("/worktrees/status")) {
          return route.fulfill({
            json: {
              ahead: 0,
              behind: 0,
              branch: "main",
              diff: "",
              diff_path: "",
              diff_truncated: false,
              dirty_count: 0,
              files: [],
              head_sha: "0000000",
              head_subject: "init",
              is_git: true,
              staged: false,
              worktree: {
                branch: "main",
                dirty_count: 0,
                head_sha: "0000000",
                id: "wt-e2e-1",
                is_main: true,
                managed: false,
                path: "/workspace/linger-demo",
                repo_path: "/workspace/linger-demo",
              },
            },
            status: 200,
          });
        }
        if (url.pathname.endsWith("/worktrees/tree")) {
          return route.fulfill({
            json: {
              entries: [],
              parent_path: "",
              path: "",
              total_entries: 0,
              truncated: false,
              worktree_path: "/workspace/linger-demo",
            },
            status: 200,
          });
        }
        if (url.pathname.endsWith("/worktrees")) {
          return route.fulfill({
            json: { worktrees: [] },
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
      const panelSidebar = screen.getByRole("complementary", "Panel sidebar", {
        exact: true,
      });
      const panelTabs = panelSidebar.getByRole("group", "Panel tabs", {
        exact: true,
      });
      await panelTabs.getByRole("button", "Terminals", { exact: true }).tap();

      const attachBtn = panelSidebar.getByRole("button", /^Attach\b/);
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

      // Escape inside running xterm must pass byte 27 (\x1b) to the PTY without
      // closing fullscreen.
      await browser.evaluate(() => {
        document
          .querySelector<HTMLTextAreaElement>(
            '[data-testid="herdr-xterm-view"] .xterm-helper-textarea',
          )
          ?.focus();
      });
      await browser.keyboard.press("Escape");
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeVisible();
      const sentEscapeByte = await browser.evaluate(() => {
        const sent =
          (window as unknown as { __herdrMockWsSent?: unknown[] })
            .__herdrMockWsSent ?? [];
        return sent.some(
          (entry) =>
            (Array.isArray(entry) && entry.includes(27)) ||
            (typeof entry === "string" && entry.includes("\x1b")),
        );
      });
      expect(sentEscapeByte).toBe(true);

      // Windows caption overlay (data-desktop-chrome="overlay") at 1280x800:
      // running terminal Exit Fullscreen button must clear the 44px overlay.
      await browser.setViewport({ height: 800, width: 1280 });
      await browser.evaluate(() => {
        document.documentElement.setAttribute("data-desktop-chrome", "overlay");
      });
      const winExitHit = await checkVisibleAndHittable(
        browser,
        '[data-testid="herdr-toggle-fullscreen"]',
      );
      expect(winExitHit.inViewport).toBe(true);
      expect(winExitHit.hitOk).toBe(true);
      expect(winExitHit.rect!.y).toBeGreaterThanOrEqual(44);

      // Narrow 320px Web viewport: toolbar wraps cleanly so Exit Fullscreen and
      // Refresh stay strictly inside the dialog and viewport (no clipping).
      await browser.evaluate(() => {
        document.documentElement.removeAttribute("data-desktop-chrome");
        document.documentElement.removeAttribute("data-desktop-shell");
      });
      await browser.setViewport({ height: 640, width: 320 });
      const narrowWeb = await browser.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>(
          '[data-testid="herdr-fullscreen-dialog"]',
        );
        const exitBtn = document.querySelector<HTMLElement>(
          '[data-testid="herdr-toggle-fullscreen"]',
        );
        const refreshBtn = document.querySelector<HTMLElement>(
          '[data-testid="terminal-workspace-actions"] button[aria-label="Refresh"]',
        );
        if (!dialog || !exitBtn || !refreshBtn) return null;
        const dr = dialog.getBoundingClientRect();
        const er = exitBtn.getBoundingClientRect();
        const rr = refreshBtn.getBoundingClientRect();
        return {
          dialogRight: Math.round(dr.right),
          exitLeft: Math.round(er.left),
          exitRight: Math.round(er.right),
          refreshRight: Math.round(rr.right),
        };
      });
      expect(narrowWeb).not.toBeNull();
      expect(narrowWeb!.exitLeft).toBeGreaterThanOrEqual(0);
      expect(narrowWeb!.exitRight).toBeLessThanOrEqual(narrowWeb!.dialogRight);
      expect(narrowWeb!.refreshRight).toBeLessThanOrEqual(
        narrowWeb!.dialogRight,
      );
      const narrowExitHit = await checkVisibleAndHittable(
        browser,
        '[data-testid="herdr-toggle-fullscreen"]',
      );
      expect(narrowExitHit.inViewport).toBe(true);
      expect(narrowExitHit.hitOk).toBe(true);

      // Restore 1573x820 desktop inset shell and verify:
      // (a) owned Project Select popup stays interactive in fullscreen,
      // (b) Ctrl+Alt+ArrowRight while Select is open dismisses BOTH fullscreen
      //     portal AND Select popup above Collaboration with wsCount === 1,
      // (c) Ctrl+Alt+ArrowRight while Launch dialog is open dismisses BOTH
      //     Launch dialog AND fullscreen portal with wsCount === 1.
      await browser.setViewport({ height: 820, width: 1573 });
      await browser.evaluate(() => {
        document.documentElement.setAttribute("data-desktop-shell", "true");
        document.documentElement.setAttribute("data-desktop-chrome", "inset");
      });
      const projectSelect = browser
        .locator('[data-testid="terminal-workspace-toolbar"] [role="combobox"]')
        .first();
      await projectSelect.tap();
      const selectPopup = browser.locator(
        '[data-select-portal][role="listbox"]',
      );
      await expect(selectPopup).toBeVisible();
      const selectNotInert = await browser.evaluate(() => {
        const el = document.querySelector<HTMLElement>(
          '[data-select-portal][role="listbox"]',
        );
        return Boolean(el && !el.hasAttribute("inert") && !el.inert);
      });
      expect(selectNotInert).toBe(true);

      await browser.keyboard.press("Control+Alt+ArrowRight");
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeHidden();
      await expect(selectPopup).toBeHidden();
      const afterTabSwitch = await browser.evaluate(() => {
        const root = document.getElementById("root");
        return {
          activeTabs: Array.from(
            document.querySelectorAll<HTMLButtonElement>(
              'aside[aria-label="Panel sidebar"] [role="group"][aria-label="Panel tabs"] button[aria-current="page"]',
            ),
            (button) => button.textContent?.trim(),
          ),
          leakedMenus: document.querySelectorAll(
            '[data-select-portal][role="listbox"], [role="menu"], dialog[open]',
          ).length,
          portalPresent: Boolean(
            document.querySelector('[data-testid="herdr-fullscreen-portal"]'),
          ),
          rootInert: Boolean(root?.hasAttribute("inert")),
          wsCount: (window as unknown as { __herdrMockWsCount?: number })
            .__herdrMockWsCount,
        };
      });
      expect(afterTabSwitch).toEqual({
        activeTabs: ["Collaboration"],
        leakedMenus: 0,
        portalPresent: false,
        rootInert: false,
        wsCount: 1,
      });

      // Switch back to Terminals, expand fullscreen, open owned Launch dialog,
      // then switch tabs via Ctrl+Alt+ArrowRight -> Launch dialog also dismisses
      // cleanly with wsCount === 1.
      await panelTabs.getByRole("button", "Terminals", { exact: true }).tap();
      await expect(xtermView).toBeVisible();
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeVisible();
      await browser
        .locator(
          '[data-testid="terminal-workspace-toolbar"] button[aria-label*="New terminal"]',
        )
        .first()
        .tap();
      await expect(browser.locator("dialog[open]")).toBeVisible();
      await browser.evaluate(() => {
        document
          .querySelector<HTMLButtonElement>("dialog[open] button")
          ?.focus();
      });
      await browser.keyboard.press("Control+Alt+ArrowRight");
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeHidden();
      await expect(browser.locator("dialog[open]")).toBeHidden();
      const afterLaunchTabSwitch = await browser.evaluate(() => ({
        leakedDialogs: document.querySelectorAll("dialog[open]").length,
        wsCount: (window as unknown as { __herdrMockWsCount?: number })
          .__herdrMockWsCount,
      }));
      expect(afterLaunchTabSwitch).toEqual({
        leakedDialogs: 0,
        wsCount: 1,
      });

      // Switch back to Terminals tab: parked inline, same live session.
      await panelTabs.getByRole("button", "Terminals", { exact: true }).tap();
      await expect(xtermView).toBeVisible();

      // Compact fullscreen (540px): open Pane actions -> focus Terminal tools /
      // Split pane submenu trigger -> Ctrl+Alt+ArrowRight must bubble to
      // task-sidebar, switch to Collaboration, and dismiss menu + fullscreen
      // while keeping wsCount === 1.
      await browser.setViewport({ height: 800, width: 540 });
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeVisible();
      await browser
        .locator(
          '[data-testid="herdr-fullscreen-dialog"] button[aria-label="Pane actions"]',
        )
        .tap();
      await expect(browser.locator('[role="menu"]')).toBeVisible();
      await browser.evaluate(() => {
        const trigger = Array.from(
          document.querySelectorAll<HTMLElement>(
            '[role="menu"] [role="menuitem"][aria-haspopup="menu"]',
          ),
        )[0];
        trigger?.focus();
      });
      await browser.keyboard.press("Control+Alt+ArrowRight");
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeHidden();
      await expect(browser.locator('[role="menu"]')).toBeHidden();
      const afterMenuChord = await browser.evaluate(() => ({
        activeTabs: Array.from(
          document.querySelectorAll<HTMLButtonElement>(
            'aside[aria-label="Panel sidebar"] [role="group"][aria-label="Panel tabs"] button[aria-current="page"]',
          ),
          (button) => button.textContent?.trim(),
        ),
        menuCount: document.querySelectorAll('[role="menu"]').length,
        wsCount: (window as unknown as { __herdrMockWsCount?: number })
          .__herdrMockWsCount,
      }));
      expect(afterMenuChord).toEqual({
        activeTabs: ["Collaboration"],
        menuCount: 0,
        wsCount: 1,
      });

      await browser.setViewport({ height: 820, width: 1573 });
      await panelTabs.getByRole("button", "Terminals", { exact: true }).tap();
      await expect(xtermView).toBeVisible();

      // Re-enter fullscreen, verify Shift+Tab stays inside dialog, and exit
      // cleanly with focus restored to the fullscreen toggle button.
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeVisible();
      await browser.keyboard.press("Shift+Tab");
      await browser.keyboard.press("Shift+Tab");
      const runningTrapped = await browser.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>(
          '[data-testid="herdr-fullscreen-dialog"]',
        );
        const active = document.activeElement as HTMLElement | null;
        return Boolean(dialog && active && dialog.contains(active));
      });
      expect(runningTrapped).toBe(true);
      await toggleFullscreen.tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeHidden();

      const state = await browser.evaluate(() => {
        const sb = document.querySelector<HTMLElement>(".panel-sidebar");
        const active = document.activeElement as HTMLElement | null;
        return {
          activeTabs: Array.from(
            document.querySelectorAll<HTMLButtonElement>(
              'aside[aria-label="Panel sidebar"] [role="group"][aria-label="Panel tabs"] button[aria-current="page"]',
            ),
            (button) => button.textContent?.trim(),
          ),
          focusOnToggle:
            active?.getAttribute("data-testid") === "herdr-toggle-fullscreen",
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
        activeTabs: ["Terminals"],
        focusOnToggle: true,
        hasXterm: true,
        maximized: null,
        width: 518,
        wsCount: 1,
      });

      // Controlled ProjectTerminalDialog (Ctrl+`) in running state under
      // 1280x800 Windows overlay chrome: Close & Exit must both clear y >= 44.
      await browser.setViewport({ height: 800, width: 1280 });
      await browser.evaluate(() => {
        document.documentElement.setAttribute("data-desktop-chrome", "overlay");
      });
      await browser.keyboard.press("Control+Backquote");
      const runningModal = browser.locator("dialog[open]");
      await expect(runningModal).toBeVisible();
      const runningModalExpand = browser.locator(
        'dialog[open] [data-testid="herdr-toggle-fullscreen"]',
      );
      await expect(runningModalExpand).toBeVisible();
      await runningModalExpand.tap();
      const runningCtrlOverlay = await browser.evaluate(() => {
        const dialog =
          document.querySelector<HTMLDialogElement>("dialog[open]");
        const closeBtn =
          dialog?.querySelector<HTMLElement>(".app-dialog-close");
        const exitBtn = dialog?.querySelector<HTMLElement>(
          '[data-testid="herdr-toggle-fullscreen"]',
        );
        if (!dialog || !closeBtn || !exitBtn) return null;
        const dr = dialog.getBoundingClientRect();
        const cr = closeBtn.getBoundingClientRect();
        const er = exitBtn.getBoundingClientRect();
        const hitClose = document.elementFromPoint(
          Math.round(cr.left + cr.width / 2),
          Math.round(cr.top + cr.height / 2),
        );
        const hitExit = document.elementFromPoint(
          Math.round(er.left + er.width / 2),
          Math.round(er.top + er.height / 2),
        );
        return {
          closeHitOk: Boolean(
            hitClose && (closeBtn === hitClose || closeBtn.contains(hitClose)),
          ),
          closeTop: Math.round(cr.top),
          dialogBottom: Math.round(dr.bottom),
          dialogTop: Math.round(dr.top),
          exitHitOk: Boolean(
            hitExit && (exitBtn === hitExit || exitBtn.contains(hitExit)),
          ),
          exitTop: Math.round(er.top),
        };
      });
      expect(runningCtrlOverlay).not.toBeNull();
      expect(runningCtrlOverlay!.dialogTop).toBeGreaterThanOrEqual(44);
      expect(runningCtrlOverlay!.dialogBottom).toBeLessThanOrEqual(800);
      expect(runningCtrlOverlay!.closeTop).toBeGreaterThanOrEqual(44);
      expect(runningCtrlOverlay!.closeHitOk).toBe(true);
      expect(runningCtrlOverlay!.exitTop).toBeGreaterThanOrEqual(44);
      expect(runningCtrlOverlay!.exitHitOk).toBe(true);
      await browser.locator("dialog[open] .app-dialog-close").tap();
      await expect(runningModal).toBeHidden();

      // Verify inline 518px Transcript & Changes modes mount strictly ONE
      // Pane actions menu so Split and Close clicks are never swallowed.
      await browser.setViewport({ height: 820, width: 1573 });
      await browser.evaluate(() => {
        document.documentElement.setAttribute("data-desktop-chrome", "inset");
      });
      await browser
        .locator(
          '.panel-sidebar [data-testid="herdr-pane-view-switcher"] button',
        )
        .last()
        .tap();
      await browser
        .locator('.panel-sidebar button[aria-label="Pane actions"]')
        .tap();
      const transcriptMenuCount = await browser.evaluate(
        () => document.querySelectorAll('[role="menu"]').length,
      );
      expect(transcriptMenuCount).toBe(1);
      await browser
        .locator('[role="menu"] [role="menuitem"][aria-haspopup="menu"]')
        .first()
        .tap();
      await browser
        .locator('[role="menu"] [role="menuitem"]')
        .filter({ hasText: "Split right" })
        .first()
        .tap();
      await expect(
        browser.locator('.panel-sidebar [data-pane="shell-e2e-split-2"]'),
      ).toBeVisible();

      // Expand to 540px fullscreen, switch the active split pane to Changes mode,
      // and verify strictly ONE Pane actions menu mounts so Close pane executes cleanly.
      await browser.setViewport({ height: 800, width: 540 });
      await browser
        .locator('.panel-sidebar [data-testid="herdr-toggle-fullscreen"]')
        .tap();
      await expect(
        browser.locator('[data-testid="herdr-fullscreen-dialog"]'),
      ).toBeVisible();
      await browser
        .locator(
          '[data-testid="herdr-fullscreen-dialog"] [data-pane="shell-e2e-split-2"] [data-testid="herdr-mode-changes"]',
        )
        .first()
        .tap();
      await browser
        .locator(
          '[data-testid="herdr-fullscreen-dialog"] [data-pane="shell-e2e-split-2"] button[aria-label="Pane actions"]',
        )
        .tap();
      const changesMenuCount = await browser.evaluate(
        () => document.querySelectorAll('[role="menu"]').length,
      );
      expect(changesMenuCount).toBe(1);
      await browser
        .locator('[role="menu"] [role="menuitem"]')
        .filter({ hasText: "Close pane" })
        .first()
        .tap();
      await expect(
        browser.locator(
          '[data-testid="herdr-fullscreen-dialog"] [data-pane="shell-e2e-split-2"]',
        ),
      ).toBeHidden();
    });
  },
);

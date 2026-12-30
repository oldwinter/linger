/* global document, Element, getComputedStyle, MutationObserver, Node, requestAnimationFrame, window */
// Run with: node --test apps/web/scripts/another-me-arrival-safe-slot.test.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { chromium, expect } from "@playwright/test";
import { createServer as createViteServer } from "vite";

import { configureExpertBrowser } from "../../../tests/support/expert-mode.ts";
import {
  MOCK_ANOTHER_ME_ROOM_ID,
  MOCK_PRIMARY_ROOM_ID,
  MOCK_TENANT_ID,
  MockTeamHub,
} from "../../../tests/support/mock-teamhub.ts";
import arrivalZh from "../src/i18n/locales/lingerx/arrival-notification-position.zh-CN.json" with { type: "json" };
import zhCN from "../src/i18n/locales/zh-CN.json" with { type: "json" };

const SINGLE_LINE_DRAFT = "Single line synthetic release note draft";
const MULTILINE_UNWRAPPED_DRAFT = [
  "Line one draft",
  "Line two draft",
  "Line three draft",
].join("\n");
const LONG_WRAPPED_FIVE_LINE_DRAFT = [
  "Line 1: review release checklist and rollback",
  "Line 2: keep Send and Attach buttons clear on 420x300",
  "Line 3: keep focus across three rapid alerts",
  "Line 4: verify composer scroll and header controls",
  "Line 5: confirm final draft text sends cleanly",
].join("\n");
const ULTRA_LONG_TWELVE_LINE_DRAFT = Array.from(
  { length: 12 },
  (_, index) =>
    `Line ${index + 1}: verify zero feedback oscillation across 420x300 to 420x420 viewports`,
).join("\n");

const SYNTH_ARRIVAL_1 =
  "Synthetic arrival 1: weekly readiness summary prepared for review.";
const SYNTH_ARRIVAL_2 =
  "Synthetic arrival 2: layout checklist updated with compact slot metrics.";
const SYNTH_ARRIVAL_3 =
  "Synthetic arrival 3: regression checks ready for verification.";

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () =>
      resolve(chunks.length ? Buffer.concat(chunks).toString("utf8") : null),
    );
    req.on("error", reject);
  });
}

function createIsolatedBackend() {
  const hub = new MockTeamHub({ authenticated: true });
  const sseClients = new Set();
  const messagePosts = [];
  let seqCounter = 100;

  const basePrimaryMsgs = [
    ...(hub.messagesByRoom.get(MOCK_PRIMARY_ROOM_ID) ?? []),
  ];
  const historySeed = Array.from({ length: 12 }, (_, idx) => ({
    attachments: [],
    author: idx % 2 === 0 ? hub.owner : hub.researcher,
    created_at: `2026-11-15T08:${String(10 + idx).padStart(2, "0")}:00.000Z`,
    id: `msg-seed-history-${idx + 1}`,
    message_kind: "conversation",
    raw_message: `Synthetic history entry ${idx + 1} for scroll-to-latest verification.`,
    room_id: MOCK_PRIMARY_ROOM_ID,
    segments: [
      {
        content: `Synthetic history entry ${idx + 1} for scroll-to-latest verification.`,
        type: "text",
      },
    ],
    tenant_id: MOCK_TENANT_ID,
  }));
  hub.messagesByRoom.set(MOCK_PRIMARY_ROOM_ID, [
    ...historySeed,
    ...basePrimaryMsgs,
  ]);

  const appendAnotherMe = (id, rawMessage) => {
    seqCounter += 1;
    const now = new Date().toISOString();
    const room = hub.rooms.find((r) => r.id === MOCK_ANOTHER_ME_ROOM_ID);
    assert.ok(room, "Another Me room must exist in MockTeamHub");
    const msg = {
      attachments: [],
      author: hub.anotherMe,
      created_at: now,
      id,
      message_kind: "conversation",
      raw_message: rawMessage,
      room_id: MOCK_ANOTHER_ME_ROOM_ID,
      room_seq: seqCounter,
      segments: [{ content: rawMessage, type: "text" }],
      tenant_id: MOCK_TENANT_ID,
    };
    const existing = hub.messagesByRoom.get(MOCK_ANOTHER_ME_ROOM_ID) ?? [];
    hub.messagesByRoom.set(MOCK_ANOTHER_ME_ROOM_ID, [...existing, msg]);
    room.latest_room_seq = seqCounter;
    room.unread_message_count = (room.unread_message_count ?? 0) + 1;
    room.updated_at = now;
    room.latest_message = {
      author: hub.anotherMe,
      created_at: now,
      id,
      raw_message: rawMessage,
      room_seq: seqCounter,
    };
    return seqCounter;
  };

  const emitHint = (roomSeq) => {
    const frame = `event: resource.invalidated\ndata: ${JSON.stringify({
      id: MOCK_ANOTHER_ME_ROOM_ID,
      resource: "room",
      room_seq: roomSeq,
      tenant_id: MOCK_TENANT_ID,
    })}\n\n`;
    for (const res of sseClients) {
      if (!res.writableEnded) res.write(frame);
    }
  };

  const pushBurst = (prefix) => {
    const seqs = [
      appendAnotherMe(`${prefix}-1`, SYNTH_ARRIVAL_1),
      appendAnotherMe(`${prefix}-2`, SYNTH_ARRIVAL_2),
      appendAnotherMe(`${prefix}-3`, SYNTH_ARRIVAL_3),
    ];
    for (const seq of seqs) emitHint(seq);
  };

  const resetBaseline = () => {
    const room = hub.rooms.find((r) => r.id === MOCK_ANOTHER_ME_ROOM_ID);
    if (!room) return;
    seqCounter += 1;
    const now = new Date().toISOString();
    room.latest_room_seq = seqCounter;
    room.read_through_room_seq = seqCounter;
    room.unread_message_count = 0;
    room.updated_at = now;
    room.latest_message = {
      author: hub.anotherMe,
      created_at: now,
      id: `msg-baseline-${seqCounter}`,
      raw_message: "Synthetic baseline message.",
      room_seq: seqCounter,
    };
  };

  async function handleApi(req, res) {
    const urlStr = `http://127.0.0.1${req.url ?? "/"}`;
    const parsed = new URL(urlStr);
    if (req.method === "GET" && parsed.pathname === "/v0/events") {
      res.writeHead(200, {
        "cache-control": "no-cache",
        connection: "keep-alive",
        "content-type": "text/event-stream; charset=utf-8",
      });
      res.write(": connected\n\n");
      res.write(
        `event: stream.resync\ndata: ${JSON.stringify({ reason: "connected" })}\n\n`,
      );
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return true;
    }

    const rawBody = await readBody(req);
    const postMatch = parsed.pathname.match(/^\/v0\/rooms\/([^/]+)\/messages$/);
    if (req.method === "POST" && postMatch) {
      messagePosts.push({
        rawBody,
        roomId: decodeURIComponent(postMatch[1]),
      });
    }

    let handled = false;
    await hub.handle({
      request: {
        method: req.method ?? "GET",
        postData: rawBody,
        url: urlStr,
      },
      continue: async () => {
        handled = false;
      },
      fulfill: async (opts) => {
        handled = true;
        const headers = { ...(opts.headers ?? {}) };
        let payload = "";
        if (opts.json !== undefined) {
          headers["content-type"] = "application/json; charset=utf-8";
          payload = JSON.stringify(opts.json);
        } else if (opts.body !== undefined) {
          if (opts.contentType) headers["content-type"] = opts.contentType;
          payload = opts.body;
        }
        res.writeHead(opts.status ?? 200, headers);
        res.end(payload);
      },
    });
    return handled;
  }

  return {
    closeSse() {
      for (const res of sseClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
    },
    getPosts: () => [...messagePosts],
    handleApi,
    pushBurst,
    resetBaseline,
    resetPosts: () => {
      messagePosts.length = 0;
    },
    sseClientCount: () => sseClients.size,
  };
}

async function measureControls(page) {
  return page.evaluate(() => {
    const round = (n) => Math.round(n * 10) / 10;
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        bottom: round(r.bottom),
        height: round(r.height),
        left: round(r.left),
        right: round(r.right),
        top: round(r.top),
        width: round(r.width),
      };
    };
    const intersect = (a, b) => {
      if (!a || !b) return null;
      const left = Math.max(a.left, b.left);
      const top = Math.max(a.top, b.top);
      const right = Math.min(a.right, b.right);
      const bottom = Math.min(a.bottom, b.bottom);
      return {
        bottom: round(bottom),
        height: round(Math.max(0, bottom - top)),
        left: round(left),
        right: round(right),
        top: round(top),
        width: round(Math.max(0, right - left)),
      };
    };
    const viewport = {
      bottom: window.innerHeight,
      height: window.innerHeight,
      left: 0,
      right: window.innerWidth,
      top: 0,
      width: window.innerWidth,
    };

    const inspectControl = (el) => {
      if (!el) return null;
      const rawRect = rectOf(el);
      const clippingAncestors = [];
      let visibleRect = intersect(rawRect, viewport);
      let cur = el.parentElement;
      while (cur && cur !== document.documentElement) {
        const cs = getComputedStyle(cur);
        if (cs.overflowX !== "visible" || cs.overflowY !== "visible") {
          const ancRect = rectOf(cur);
          clippingAncestors.push({
            className: String(cur.className || "").slice(0, 60),
            overflowY: cs.overflowY,
            rect: ancRect,
          });
          visibleRect = intersect(visibleRect, ancRect);
        }
        cur = cur.parentElement;
      }
      const rawArea = rawRect.width * rawRect.height;
      const visArea = visibleRect ? visibleRect.width * visibleRect.height : 0;
      const visibleFraction =
        rawArea > 0 ? Math.round((visArea / rawArea) * 1000) / 1000 : 0;
      const center = {
        x: Math.round(rawRect.left + rawRect.width / 2),
        y: Math.round(rawRect.top + rawRect.height / 2),
      };
      const inViewport =
        center.x >= 0 &&
        center.x < window.innerWidth &&
        center.y >= 0 &&
        center.y < window.innerHeight;
      const hitEl = inViewport
        ? document.elementFromPoint(center.x, center.y)
        : null;
      return {
        center,
        clippingAncestors,
        fullyVisible: visibleFraction >= 0.999,
        hitsNotice: Boolean(
          hitEl && hitEl.closest('[data-testid="another-me-arrived-banner"]'),
        ),
        hitsTarget: Boolean(hitEl && (hitEl === el || el.contains(hitEl))),
        hitTag: hitEl ? hitEl.tagName : null,
        inViewport,
        rawRect,
        visibleFraction,
        visibleRect,
      };
    };

    const aside = document.querySelector(
      '[data-testid="another-me-arrived-banner"]',
    );
    const header = document.querySelector(".room-header");
    const pageCard = document.querySelector(
      ".app-work-surface > .app-page-card",
    );
    const textarea = document.querySelector(".room-composer-dock textarea");
    const sendBtn = document.querySelector(
      ".room-composer-dock .message-composer-send",
    );
    const attachBtn = document.querySelector(".room-composer-dock button");
    const jumpBtn = document.querySelector("button[data-agent-working]");

    const headerButtons = header
      ? Array.from(header.querySelectorAll("button, a"))
          .filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })
          .map((b) => {
            const r = b.getBoundingClientRect();
            const cx = Math.round(r.left + r.width / 2);
            const cy = Math.round(r.top + r.height / 2);
            const hit = document.elementFromPoint(cx, cy);
            return {
              hitsNotice: Boolean(
                hit && hit.closest('[data-testid="another-me-arrived-banner"]'),
              ),
              hitsSelf: Boolean(hit && (hit === b || b.contains(hit))),
              label:
                b.getAttribute("aria-label") ||
                b.getAttribute("title") ||
                (b.textContent || "").trim(),
              rect: rectOf(b),
            };
          })
      : [];

    const titleEl = header?.querySelector(
      '[data-testid="room-header-identity-capsule"]',
    );
    const domOrderBannerBeforePageCard =
      aside && pageCard
        ? Boolean(
            aside.compareDocumentPosition(pageCard) &
            Node.DOCUMENT_POSITION_FOLLOWING,
          )
        : null;

    return {
      activeElementTag: document.activeElement?.tagName ?? null,
      attachButton: inspectControl(attachBtn),
      banner: aside
        ? {
            position: aside.getAttribute("data-notification-position"),
            rect: rectOf(aside),
            safeSlot: aside.getAttribute("data-safe-slot"),
          }
        : null,
      domOrderBannerBeforePageCard,
      draftValue: textarea ? textarea.value : "",
      headerButtons,
      headerRect: rectOf(header),
      jumpButton: inspectControl(jumpBtn),
      sendButton: inspectControl(sendBtn),
      textarea: inspectControl(textarea),
      textareaScroll: textarea
        ? {
            clientHeight: Math.round(textarea.clientHeight),
            overflowY: getComputedStyle(textarea).overflowY,
            scrollHeight: Math.round(textarea.scrollHeight),
            scrollTop: Math.round(textarea.scrollTop),
          }
        : null,
      titleCapsule: titleEl
        ? {
            rect: rectOf(titleEl),
            text: (titleEl.textContent || "").trim(),
          }
        : null,
      viewport,
    };
  });
}

function assertButtonsFullyReachable(m, contextLabel) {
  assert.ok(m.sendButton, `${contextLabel}: Send button missing`);
  assert.ok(m.attachButton, `${contextLabel}: Attach button missing`);
  assert.equal(
    m.sendButton.fullyVisible,
    true,
    `${contextLabel}: Send button clipped (${JSON.stringify(m.sendButton)})`,
  );
  assert.equal(
    m.sendButton.inViewport,
    true,
    `${contextLabel}: Send center outside viewport`,
  );
  assert.equal(
    m.sendButton.hitsTarget,
    true,
    `${contextLabel}: Send center elementFromPoint missed target (hit=${m.sendButton.hitTag}, hitsNotice=${m.sendButton.hitsNotice})`,
  );
  assert.equal(
    m.sendButton.hitsNotice,
    false,
    `${contextLabel}: Send center occluded by notice`,
  );
  assert.equal(
    m.attachButton.fullyVisible,
    true,
    `${contextLabel}: Attach button clipped (${JSON.stringify(m.attachButton)})`,
  );
  assert.equal(
    m.attachButton.hitsTarget,
    true,
    `${contextLabel}: Attach center elementFromPoint missed target (hit=${m.attachButton.hitTag}, hitsNotice=${m.attachButton.hitsNotice})`,
  );
  assert.equal(
    m.attachButton.hitsNotice,
    false,
    `${contextLabel}: Attach center occluded by notice`,
  );
  assert.ok(
    m.headerButtons.length > 0 &&
      m.headerButtons.every((b) => b.hitsSelf && !b.hitsNotice),
    `${contextLabel}: Header buttons occluded (${JSON.stringify(m.headerButtons)})`,
  );
  assert.ok(
    m.titleCapsule && m.titleCapsule.text.includes("Release HQ"),
    `${contextLabel}: Room header title missing`,
  );
}

test("420x300 safe-slot keeps Send, Attach, header, scroll, keyboard send, and preference persistence operable across 3 states", async (t) => {
  const backend = createIsolatedBackend();
  const vite = await createViteServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    cacheDir: "node_modules/.vite-arrival-safe-slot",
    envDir: false,
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (urlPath.startsWith("/v0/") || urlPath.startsWith("/v1/")) {
      const handled = await backend.handleApi(req, res);
      if (handled) return;
    }
    vite.middlewares(req, res);
  }).listen(0, "127.0.0.1");

  let browser;
  t.after(async () => {
    backend.closeSse();
    try {
      await browser?.close();
    } finally {
      server.closeAllConnections();
      await Promise.all([server[Symbol.asyncDispose](), vite.close()]);
    }
  });

  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });

  async function openRoom({ desktopChrome, language = "zh-CN" }) {
    const context = await browser.newContext({
      colorScheme: "light",
      viewport: { width: 420, height: 300 },
    });
    const blockedOutbound = [];
    await context.route("**/*", (route) => {
      const url = route.request().url();
      if (
        url.startsWith(`${origin}/`) ||
        url === origin ||
        url.startsWith("data:") ||
        url.startsWith("blob:")
      ) {
        return route.continue();
      }
      blockedOutbound.push(`${route.request().method()} ${url}`);
      return route.abort("blockedbyclient");
    });

    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript(configureExpertBrowser);
    await page.addInitScript(
      ({ chrome, lang }) => {
        localStorage.setItem("linger.language", lang);
        localStorage.setItem("linger.theme", "light");
        localStorage.setItem(
          "linger.onboarding-lx.v1:account-owner",
          JSON.stringify({ dismissed: true, completed: true }),
        );
        localStorage.setItem("lingerx.wrapped.banner-dismissed:2026", "1");
        if (chrome) {
          window.lingerDesktop = { platform: "darwin" };
          document.addEventListener(
            "DOMContentLoaded",
            () => {
              document.documentElement.setAttribute("data-desktop-shell", "");
              document.documentElement.setAttribute(
                "data-desktop-chrome",
                chrome,
              );
            },
            { once: true },
          );
        }
      },
      { chrome: desktopChrome, lang: language },
    );

    await page.goto(
      `${origin}/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`,
      { waitUntil: "domcontentloaded" },
    );
    await expect(
      page.getByText(
        "Release checklist is ready for review before cutting the tag.",
      ),
    ).toBeVisible({ timeout: 25_000 });
    const wrapped = page.getByTestId("wrapped-gift-banner-dismiss");
    if ((await wrapped.count()) > 0 && (await wrapped.isVisible())) {
      await wrapped.click();
    }
    const deadline = Date.now() + 10_000;
    while (backend.sseClientCount() === 0 && Date.now() < deadline) {
      await page.waitForTimeout(100);
    }
    await page.waitForTimeout(350);
    return { blockedOutbound, context, page, pageErrors };
  }

  for (const layout of [
    {
      desktopChrome: false,
      expectedSlot: "top",
      name: "web-top-safe-slot",
    },
    {
      desktopChrome: "inset",
      expectedSlot: "bottom",
      name: "desktop-bottom-safe-slot",
    },
  ]) {
    // 1. Three-state audit for single-line, multi-line unwrapped, and 5-line long wrapped drafts
    for (const draftCase of [
      { kind: "single-line", text: SINGLE_LINE_DRAFT },
      { kind: "multiline-unwrapped", text: MULTILINE_UNWRAPPED_DRAFT },
      { kind: "long-5-line-wrapped", text: LONG_WRAPPED_FIVE_LINE_DRAFT },
    ]) {
      backend.resetBaseline();
      backend.resetPosts();
      const { blockedOutbound, context, page, pageErrors } = await openRoom({
        desktopChrome: layout.desktopChrome,
      });

      try {
        const textarea = page.locator(".room-composer-dock textarea").first();
        await textarea.click();
        await textarea.fill(draftCase.text);
        await page.waitForTimeout(350);

        // State 1: Before arrival
        const s1 = await measureControls(page);
        assert.equal(s1.banner, null);
        assertButtonsFullyReachable(s1, `${layout.name}/${draftCase.kind}/S1`);

        // Trigger 3 consecutive synthetic notifications
        backend.pushBurst(`${layout.name}-${draftCase.kind}`);
        const banner = page.getByTestId("another-me-arrived-banner");
        await expect(banner).toBeVisible({ timeout: 10_000 });
        await page.waitForTimeout(350);

        // State 2: With 3 arrivals visible
        const s2 = await measureControls(page);
        assert.ok(s2.banner, `${layout.name}/${draftCase.kind}: banner active`);
        assert.equal(s2.banner.position, "top-right");
        assert.equal(s2.activeElementTag, "TEXTAREA");
        assert.equal(s2.draftValue, draftCase.text);
        assertButtonsFullyReachable(s2, `${layout.name}/${draftCase.kind}/S2`);

        if (draftCase.kind === "long-5-line-wrapped") {
          assert.equal(
            s2.banner.safeSlot,
            layout.expectedSlot,
            `${layout.name}: expected safe slot ${layout.expectedSlot}`,
          );
          if (layout.expectedSlot === "top") {
            assert.equal(
              s2.domOrderBannerBeforePageCard,
              true,
              "Top safe slot DOM order must precede .app-page-card to match visual/Tab order",
            );
          } else {
            assert.equal(
              s2.domOrderBannerBeforePageCard,
              false,
              "Bottom safe slot DOM order must follow .app-page-card",
            );
          }

          // Verify textarea internal scrolling works while draft stays intact
          assert.ok(
            s2.textareaScroll.scrollHeight > s2.textareaScroll.clientHeight,
            `${layout.name}: long draft textarea must scroll internally (clientH=${s2.textareaScroll.clientHeight}, scrollH=${s2.textareaScroll.scrollHeight})`,
          );
          const scrolledTop = await page.evaluate(() => {
            const ta = document.querySelector(".room-composer-dock textarea");
            if (!ta) return 0;
            ta.scrollTop = ta.scrollHeight;
            ta.dispatchEvent(new Event("scroll"));
            return Math.round(ta.scrollTop);
          });
          assert.ok(
            scrolledTop > 0,
            `${layout.name}: textarea scrollTop must advance`,
          );

          // Verify natural pointer click on Attach (+) opens controlled filechooser without uploading any file
          const chooserPromise = page.waitForEvent("filechooser", {
            timeout: 5_000,
          });
          await page.mouse.click(
            s2.attachButton.center.x,
            s2.attachButton.center.y,
          );
          const chooser = await chooserPromise;
          assert.ok(chooser, `${layout.name}: Attach opened filechooser`);
          assert.equal(
            backend.getPosts().length,
            0,
            "Attach must not send or upload",
          );

          // Verify natural pointer click on Send (raw coordinates, no force/DOM click/auto-scroll) sends exactly 1 mock POST
          backend.resetPosts();
          await page.mouse.click(
            s2.sendButton.center.x,
            s2.sendButton.center.y,
          );
          await expect
            .poll(() => backend.getPosts().length, { timeout: 5_000 })
            .toBe(1);
          assert.equal(
            backend.getPosts()[0].roomId,
            MOCK_PRIMARY_ROOM_ID,
            "Mock POST targeted isolated primary Room",
          );
          await expect(textarea).toHaveValue("");

          // Verify keyboard Enter submission while banner is still active sends exactly 1 mock POST
          await textarea.click();
          await textarea.fill("Keyboard send verification draft");
          await page.waitForTimeout(200);
          backend.resetPosts();
          await page.keyboard.press("Enter");
          await expect
            .poll(() => backend.getPosts().length, { timeout: 5_000 })
            .toBe(1);
          await expect(textarea).toHaveValue("");

          // Restore 5-line draft and verify real header button click (More menu) works
          await textarea.click();
          await textarea.fill(draftCase.text);
          await page.waitForTimeout(200);
          const moreBtn = page
            .locator(".room-header button[aria-haspopup]")
            .last();
          const moreBox = await moreBtn.boundingBox();
          assert.ok(moreBox, `${layout.name}: More button visible`);
          await page.mouse.click(
            Math.round(moreBox.x + moreBox.width / 2),
            Math.round(moreBox.y + moreBox.height / 2),
          );
          await expect(page.locator('[role="menu"]')).toBeVisible({
            timeout: 5_000,
          });
          await page.keyboard.press("Escape");
          await expect(page.locator('[role="menu"]')).toBeHidden();
        } else {
          // Single-line and multi-line unwrapped: natural pointer Send produces exactly 1 mock POST
          backend.resetPosts();
          await page.mouse.click(
            s2.sendButton.center.x,
            s2.sendButton.center.y,
          );
          await expect
            .poll(() => backend.getPosts().length, { timeout: 5_000 })
            .toBe(1);
          await expect(textarea).toHaveValue("");
          await textarea.click();
          await textarea.fill(draftCase.text);
          await page.waitForTimeout(200);
        }

        // Dismiss arrivals and verify State 3: After dismiss
        const closeBtn = banner.locator("button[data-voice-close]").first();
        const closeBox = await closeBtn.boundingBox();
        assert.ok(closeBox, `${layout.name}/${draftCase.kind}: close button`);
        await page.mouse.click(
          Math.round(closeBox.x + closeBox.width / 2),
          Math.round(closeBox.y + closeBox.height / 2),
        );
        await expect(banner).toHaveCount(0, { timeout: 5_000 });
        await page.waitForTimeout(300);

        const s3 = await measureControls(page);
        assert.equal(s3.banner, null);
        assertButtonsFullyReachable(s3, `${layout.name}/${draftCase.kind}/S3`);

        backend.resetPosts();
        await page.mouse.click(s3.sendButton.center.x, s3.sendButton.center.y);
        await expect
          .poll(() => backend.getPosts().length, { timeout: 5_000 })
          .toBe(1);

        assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
        assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
      } finally {
        await context.close();
      }
    }
  }

  // 2. R5 P1-1: Runtime zero-oscillation across 420x300, 420x340, 420x380, 420x420
  //    (both Web & Desktop layouts, 5-line & 12-line drafts) + live vertical resize
  //    proving zero stale inline textarea height and working internal scroll
  for (const layout of [
    { desktopChrome: false, name: "web" },
    { desktopChrome: "inset", name: "desktop" },
  ]) {
    for (const draftCase of [
      { kind: "5-line", text: LONG_WRAPPED_FIVE_LINE_DRAFT },
      { kind: "12-line", text: ULTRA_LONG_TWELVE_LINE_DRAFT },
    ]) {
      backend.resetBaseline();
      backend.resetPosts();
      const { blockedOutbound, context, page, pageErrors } = await openRoom({
        desktopChrome: layout.desktopChrome,
      });

      try {
        const textarea = page.locator(".room-composer-dock textarea").first();
        await textarea.click();
        await textarea.fill(draftCase.text);
        await page.waitForTimeout(250);

        backend.pushBurst(`osc-${layout.name}-${draftCase.kind}`);
        const banner = page.getByTestId("another-me-arrived-banner");
        await expect(banner).toBeVisible({ timeout: 10_000 });
        await page.waitForTimeout(300);

        for (const viewportHeight of [300, 340, 380, 420]) {
          await page.setViewportSize({ height: viewportHeight, width: 420 });
          await page.waitForTimeout(350);

          // Sample 24 consecutive animation frames + MutationObserver attribute flips
          // to prove strictly zero safe-slot / compact-entry oscillation!
          const stability = await page.evaluate(
            () =>
              new Promise((resolve) => {
                const slotHistory = [];
                const compactHistory = [];
                const composerTops = [];
                let attrMutations = 0;

                const workSurface = document.querySelector(".app-work-surface");
                const observer = workSurface
                  ? new MutationObserver((records) => {
                      for (const rec of records) {
                        if (
                          rec.type === "attributes" &&
                          rec.target instanceof Element &&
                          rec.target.getAttribute("data-testid") ===
                            "another-me-arrived-banner"
                        ) {
                          attrMutations += 1;
                        }
                      }
                    })
                  : null;
                observer?.observe(workSurface, {
                  attributeFilter: ["data-compact-entry", "data-safe-slot"],
                  attributes: true,
                  subtree: true,
                });

                let frames = 0;
                const step = () => {
                  const aside = document.querySelector(
                    '[data-testid="another-me-arrived-banner"]',
                  );
                  const dock = document.querySelector(".room-composer-dock");
                  slotHistory.push(
                    aside
                      ? (aside.getAttribute("data-safe-slot") ?? "float")
                      : "none",
                  );
                  compactHistory.push(
                    aside
                      ? (aside.getAttribute("data-compact-entry") ?? "list")
                      : "none",
                  );
                  composerTops.push(
                    dock ? Math.round(dock.getBoundingClientRect().top) : -1,
                  );
                  frames += 1;
                  if (frames < 24) {
                    requestAnimationFrame(step);
                  } else {
                    observer?.disconnect();
                    let slotFlips = 0;
                    let compactFlips = 0;
                    for (let i = 1; i < slotHistory.length; i += 1) {
                      if (slotHistory[i] !== slotHistory[i - 1]) slotFlips += 1;
                      if (compactHistory[i] !== compactHistory[i - 1])
                        compactFlips += 1;
                    }
                    const minTop = Math.min(...composerTops);
                    const maxTop = Math.max(...composerTops);
                    resolve({
                      attrMutations,
                      compactFlips,
                      composerTopSpread: maxTop - minTop,
                      finalSlot: slotHistory[slotHistory.length - 1],
                      slotFlips,
                    });
                  }
                };
                requestAnimationFrame(step);
              }),
          );

          const label = `osc/${layout.name}/${draftCase.kind}/420x${viewportHeight}`;
          assert.equal(
            stability.slotFlips,
            0,
            `${label}: safe-slot oscillated (${JSON.stringify(stability)})`,
          );
          assert.equal(
            stability.compactFlips,
            0,
            `${label}: compact-entry oscillated (${JSON.stringify(stability)})`,
          );
          assert.equal(
            stability.attrMutations,
            0,
            `${label}: unexpected banner mode mutations (${JSON.stringify(stability)})`,
          );
          assert.ok(
            stability.composerTopSpread <= 1,
            `${label}: composer vertical jitter detected (${JSON.stringify(stability)})`,
          );

          const m = await measureControls(page);
          assert.ok(m.banner, `${label}: banner must remain visible`);
          assertButtonsFullyReachable(m, label);
        }

        // Verify live vertical resize updates inline textarea height (no stale clamped height from 420x300!)
        if (draftCase.kind === "5-line") {
          await page.setViewportSize({ height: 300, width: 420 });
          await page.waitForTimeout(300);
          await textarea.focus();
          await page.keyboard.type("!");
          await page.waitForTimeout(200);
          const at300 = await measureControls(page);
          assert.ok(
            at300.textareaScroll.scrollHeight >
              at300.textareaScroll.clientHeight,
            `stale-height/${layout.name}: textarea should clamp & scroll at 420x300`,
          );
          assert.equal(
            at300.textareaScroll.overflowY,
            "auto",
            `stale-height/${layout.name}: overflowY must be auto at 420x300`,
          );

          await page.setViewportSize({ height: 420, width: 420 });
          await page.waitForTimeout(300);
          const at420 = await measureControls(page);
          assert.ok(
            at420.textareaScroll.clientHeight >
              at300.textareaScroll.clientHeight &&
              at420.textareaScroll.clientHeight >=
                at420.textareaScroll.scrollHeight - 1,
            `stale-height/${layout.name}: inline height stayed stale after growing 420x300 -> 420x420 (${at300.textareaScroll.clientHeight} -> ${at420.textareaScroll.clientHeight}, scrollHeight=${at420.textareaScroll.scrollHeight})`,
          );
          assert.equal(
            at420.textareaScroll.overflowY,
            "hidden",
            `stale-height/${layout.name}: overflowY must return to hidden once full draft fits at 420x420`,
          );

          // Shrink back to 420x300 -> must re-clamp AND restore overflow-y: auto + natural Send!
          await page.setViewportSize({ height: 300, width: 420 });
          await page.waitForTimeout(300);
          const backAt300 = await measureControls(page);
          assert.equal(
            backAt300.textareaScroll.overflowY,
            "auto",
            `stale-height/${layout.name}: overflowY must return to auto when shrinking 420x420 -> 420x300`,
          );
          assertButtonsFullyReachable(
            backAt300,
            `stale-height/${layout.name}/backAt300`,
          );

          backend.resetPosts();
          await page.mouse.click(
            backAt300.sendButton.center.x,
            backAt300.sendButton.center.y,
          );
          await expect
            .poll(() => backend.getPosts().length, { timeout: 5_000 })
            .toBe(1);
        }

        assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
        assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
      } finally {
        await context.close();
      }
    }
  }

  // 3. R5 P2-3: Jump-to-latest button MUST exist, be 100% unobstructed, and respond
  //    to a natural page.mouse.click at 420x300; then verify Settings preference switch + reload
  backend.resetBaseline();
  const { blockedOutbound, context, page, pageErrors } = await openRoom({
    desktopChrome: false,
  });
  try {
    const scrollBefore = await page.evaluate(() => {
      const timeline = document.querySelector(".room-timeline");
      if (!timeline) return null;
      timeline.scrollTop = 0;
      timeline.dispatchEvent(new Event("scroll", { bubbles: true }));
      return {
        clientHeight: Math.round(timeline.clientHeight),
        scrollHeight: Math.round(timeline.scrollHeight),
        scrollTop: Math.round(timeline.scrollTop),
      };
    });
    assert.ok(
      scrollBefore &&
        scrollBefore.scrollHeight > scrollBefore.clientHeight + 80,
      `Timeline must have scrollable history (${JSON.stringify(scrollBefore)})`,
    );
    const jumpLocator = page.locator("button[data-agent-working]");
    await expect(jumpLocator).toBeVisible({ timeout: 5_000 });

    backend.pushBurst("jump-and-pref");
    await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
      timeout: 10_000,
    });
    await page.waitForTimeout(350);

    const mJump = await measureControls(page);
    assert.ok(
      mJump.jumpButton,
      "Jump-to-Latest button (button[data-agent-working]) must exist while arrivals are active",
    );
    assert.equal(
      mJump.jumpButton.fullyVisible,
      true,
      `Jump-to-Latest button must be 100% visible (${JSON.stringify(mJump.jumpButton)})`,
    );
    assert.equal(
      mJump.jumpButton.hitsTarget,
      true,
      `Jump-to-Latest center elementFromPoint must hit button (${JSON.stringify(mJump.jumpButton)})`,
    );
    assert.equal(
      mJump.jumpButton.hitsNotice,
      false,
      "Jump-to-Latest button must not be obscured by arrival notice",
    );

    // Natural pointer click on Jump-to-Latest center (no force / DOM click / auto-scroll)
    await page.mouse.click(
      mJump.jumpButton.center.x,
      mJump.jumpButton.center.y,
    );
    await expect(jumpLocator).toBeHidden({ timeout: 5_000 });
    const scrollAfter = await page.evaluate(() => {
      const timeline = document.querySelector(".room-timeline");
      return timeline ? Math.round(timeline.scrollTop) : 0;
    });
    assert.ok(
      scrollAfter > scrollBefore.scrollTop + 40,
      `Natural click on Jump-to-Latest must scroll timeline to bottom (${scrollBefore.scrollTop} -> ${scrollAfter})`,
    );

    // Switch preference in Settings -> General and verify reload persistence
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${origin}/t/${MOCK_TENANT_ID}/settings/general`, {
      waitUntil: "domcontentloaded",
    });
    const group = page.getByRole("radiogroup", {
      name: arrivalZh.arrivalNotificationPosition.label,
    });
    await expect(group).toBeVisible({ timeout: 15_000 });
    const bottomRadio = group.getByRole("radio", {
      name: arrivalZh.arrivalNotificationPosition.bottomBanner,
    });
    await bottomRadio.click();
    await expect(bottomRadio).toHaveAttribute("aria-checked", "true");

    await page.reload({ waitUntil: "domcontentloaded" });
    const groupAfterReload = page.getByRole("radiogroup", {
      name: arrivalZh.arrivalNotificationPosition.label,
    });
    await expect(
      groupAfterReload.getByRole("radio", {
        name: arrivalZh.arrivalNotificationPosition.bottomBanner,
      }),
    ).toHaveAttribute("aria-checked", "true", { timeout: 15_000 });

    // Confirm bottom banner renders with clear total count + dismiss-all semantics in zh-CN
    backend.resetBaseline();
    await page.goto(
      `${origin}/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`,
      { waitUntil: "domcontentloaded" },
    );
    await expect(
      page.getByText(
        "Release checklist is ready for review before cutting the tag.",
      ),
    ).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(450);
    backend.pushBurst("bottom-banner-verify");
    const bottomBanner = page.getByTestId("another-me-arrived-banner");
    await expect(bottomBanner).toBeVisible({ timeout: 10_000 });
    await expect(bottomBanner).toHaveAttribute(
      "data-notification-position",
      "bottom",
    );
    await expect(
      bottomBanner.getByRole("button", { name: zhCN.common.open }),
    ).toBeVisible();
    await expect(
      bottomBanner.getByRole("button", {
        name: arrivalZh.arrivalNotificationPosition.dismissAllArrivals.replace(
          "{count}",
          "3",
        ),
      }),
    ).toBeVisible();

    assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
    assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
  } finally {
    await context.close();
  }
});

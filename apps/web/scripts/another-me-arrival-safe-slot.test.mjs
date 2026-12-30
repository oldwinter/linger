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
  "Synthetic arrival 3: longer third consecutive notification message to exercise variable-height bottom banner wrapping alongside pending image previews and jump-to-latest controls.";

// Synthetic 1x1 PNG buffer (68 bytes, never touches real user files).
const SYNTH_PNG_BUFFER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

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
  const attachmentUploads = [];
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

    if (
      req.method === "POST" &&
      parsed.pathname ===
        `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/message-attachment-uploads`
    ) {
      await readBody(req);
      const id = `synth-upload-${attachmentUploads.length + 1}`;
      attachmentUploads.push(id);
      res.writeHead(201, {
        "content-type": "application/json; charset=utf-8",
      });
      res.end(
        JSON.stringify({
          created_at: "2026-11-15T10:00:00.000Z",
          expires_at: "2026-11-16T10:00:00.000Z",
          filename: "synthetic-preview.png",
          id,
          media_type: "image/png",
          room_id: MOCK_PRIMARY_ROOM_ID,
          sha256: "a".repeat(64),
          size_bytes: SYNTH_PNG_BUFFER.length,
          status: "available",
        }),
      );
      return true;
    }

    if (
      req.method === "DELETE" &&
      parsed.pathname.startsWith(
        `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/message-attachment-uploads/`,
      )
    ) {
      res.writeHead(204);
      res.end();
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
    getUploads: () => [...attachmentUploads],
    handleApi,
    pushBurst,
    resetBaseline,
    resetPosts: () => {
      messagePosts.length = 0;
    },
    resetUploads: () => {
      attachmentUploads.length = 0;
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
    const attachBtn = document.querySelector(
      ".room-composer-dock .composer-attach-button",
    );
    const previewStrip = document.querySelector(
      '.room-composer-dock [role="region"]',
    );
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
      previewRect: rectOf(previewStrip),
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

  // 2. R6 F1: 420x300 Expert long draft + selected synthetic pending image AND
  //    long draft + scrolled-up Jump-to-Latest across Web top safe slot,
  //    simulated Desktop bottom safe slot, and user-selected variable-height
  //    bottom banner across S1/S2/S3 with natural pointer clicks & F9 bottom check.
  for (const layout of [
    {
      desktopChrome: false,
      expectedPosition: "top-right",
      expectedSlot: "top",
      name: "f1-web-top",
    },
    {
      desktopChrome: "inset",
      expectedPosition: "top-right",
      expectedSlot: "bottom",
      name: "f1-desktop-bottom",
    },
    {
      desktopChrome: false,
      expectedPosition: "bottom",
      expectedSlot: null,
      name: "f1-user-bottom-banner",
    },
  ]) {
    for (const scenario of ["with-image", "with-jump"]) {
      backend.resetBaseline();
      backend.resetPosts();
      backend.resetUploads();
      const { blockedOutbound, context, page, pageErrors } = await openRoom({
        desktopChrome: layout.desktopChrome,
      });

      try {
        if (layout.expectedPosition === "bottom") {
          await page.setViewportSize({ height: 800, width: 1280 });
          await page.goto(`${origin}/t/${MOCK_TENANT_ID}/settings/general`, {
            waitUntil: "domcontentloaded",
          });
          const group = page.getByRole("radiogroup", {
            name: arrivalZh.arrivalNotificationPosition.label,
          });
          await expect(group).toBeVisible({ timeout: 15_000 });
          await group
            .getByRole("radio", {
              name: arrivalZh.arrivalNotificationPosition.bottomBanner,
            })
            .click();
          await page.setViewportSize({ height: 300, width: 420 });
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
        }

        const textarea = page.locator(".room-composer-dock textarea").first();
        await textarea.click();
        await textarea.fill(LONG_WRAPPED_FIVE_LINE_DRAFT);
        await page.waitForTimeout(250);

        if (scenario === "with-image") {
          const fileInput = page
            .locator('.room-composer-dock input[type="file"]')
            .first();
          await fileInput.setInputFiles({
            buffer: SYNTH_PNG_BUFFER,
            mimeType: "image/png",
            name: "synthetic-preview.png",
          });
          await expect
            .poll(() => backend.getUploads().length, { timeout: 5_000 })
            .toBe(1);
          await expect(
            page.locator('.room-composer-dock [role="region"]').first(),
          ).toBeVisible({ timeout: 5_000 });
          await page.waitForTimeout(250);
        } else {
          await page.evaluate(() => {
            const timeline = document.querySelector(".room-timeline");
            if (!timeline) return;
            timeline.scrollTop = 0;
            timeline.dispatchEvent(new Event("scroll", { bubbles: true }));
          });
          await expect(page.locator("button[data-agent-working]")).toBeVisible({
            timeout: 5_000,
          });
          await page.waitForTimeout(250);
        }

        // State 1: Before arrival
        const s1 = await measureControls(page);
        assert.equal(s1.banner, null);
        assertButtonsFullyReachable(s1, `${layout.name}/${scenario}/S1`);
        if (scenario === "with-image") {
          assert.ok(
            s1.previewRect && s1.previewRect.height > 0,
            `${layout.name}/${scenario}/S1: pending image preview must be visible`,
          );
        } else {
          assert.ok(
            s1.jumpButton &&
              s1.jumpButton.fullyVisible &&
              s1.jumpButton.hitsTarget,
            `${layout.name}/${scenario}/S1: Jump-to-Latest must be clear before arrivals`,
          );
        }

        // State 2: Trigger 3 consecutive arrivals
        backend.pushBurst(`${layout.name}-${scenario}`);
        const banner = page.getByTestId("another-me-arrived-banner");
        await expect(banner).toBeVisible({ timeout: 10_000 });
        await page.waitForTimeout(350);

        const s2 = await measureControls(page);
        assert.ok(s2.banner, `${layout.name}/${scenario}/S2: banner visible`);
        assert.equal(s2.banner.position, layout.expectedPosition);
        assert.equal(s2.banner.safeSlot, layout.expectedSlot);
        assertButtonsFullyReachable(s2, `${layout.name}/${scenario}/S2`);
        if (s2.jumpButton) {
          assert.equal(
            s2.jumpButton.fullyVisible,
            true,
            `${layout.name}/${scenario}/S2: visible Jump-to-Latest clipped (${JSON.stringify(s2.jumpButton)})`,
          );
          assert.equal(
            s2.jumpButton.hitsTarget,
            true,
            `${layout.name}/${scenario}/S2: visible Jump-to-Latest occluded (${JSON.stringify(s2.jumpButton)})`,
          );
          assert.equal(s2.jumpButton.hitsNotice, false);
        }

        if (scenario === "with-image") {
          assert.ok(
            s2.previewRect && s2.previewRect.height > 0,
            `${layout.name}/${scenario}/S2: pending image preview must remain visible`,
          );
          // Natural pointer click on .composer-attach-button opens filechooser cleanly
          const chooserPromise = page.waitForEvent("filechooser", {
            timeout: 5_000,
          });
          await page.mouse.click(
            s2.attachButton.center.x,
            s2.attachButton.center.y,
          );
          assert.ok(await chooserPromise);
          // Natural pointer click on Send delivers exactly 1 mock POST (draft + uploaded attachment)
          backend.resetPosts();
          await page.mouse.click(
            s2.sendButton.center.x,
            s2.sendButton.center.y,
          );
          await expect
            .poll(() => backend.getPosts().length, { timeout: 5_000 })
            .toBe(1);
          await expect(textarea).toHaveValue("");
          // Re-fill draft so S3 verifies post-dismiss recovery with active draft
          await textarea.click();
          await textarea.fill(LONG_WRAPPED_FIVE_LINE_DRAFT);
          await page.waitForTimeout(200);
        } else {
          // F9: Re-sample timeline scrollTop AFTER the 3 arrivals have stabilized!
          const stabilizedScroll = await page.evaluate(() => {
            const timeline = document.querySelector(".room-timeline");
            if (!timeline) return null;
            return {
              clientHeight: timeline.clientHeight,
              scrollHeight: timeline.scrollHeight,
              scrollTop: timeline.scrollTop,
            };
          });
          assert.ok(
            stabilizedScroll &&
              stabilizedScroll.scrollHeight -
                stabilizedScroll.clientHeight -
                stabilizedScroll.scrollTop >
                20,
            `${layout.name}/${scenario}/S2: timeline must still be scrolled away from bottom before clicking Jump-to-Latest (${JSON.stringify(stabilizedScroll)})`,
          );
          assert.ok(
            s2.jumpButton,
            `${layout.name}/${scenario}/S2: Jump-to-Latest button must exist`,
          );
          await page.mouse.click(
            s2.jumpButton.center.x,
            s2.jumpButton.center.y,
          );
          await expect(page.locator("button[data-agent-working]")).toBeHidden({
            timeout: 5_000,
          });
          await expect
            .poll(
              async () =>
                page.evaluate(() => {
                  const timeline = document.querySelector(".room-timeline");
                  if (!timeline) return 9999;
                  return Math.abs(
                    timeline.scrollHeight -
                      timeline.clientHeight -
                      timeline.scrollTop,
                  );
                }),
              { timeout: 5_000 },
            )
            .toBeLessThanOrEqual(1);
          await expect(page.locator("button[data-agent-working]")).toBeHidden();
        }

        // State 3: Dismiss banner and verify full recovery + natural Send click
        const closeBtn = banner.locator("button[data-voice-close]").first();
        const closeBox = await closeBtn.boundingBox();
        assert.ok(closeBox, `${layout.name}/${scenario}: close button visible`);
        await page.mouse.click(
          Math.round(closeBox.x + closeBox.width / 2),
          Math.round(closeBox.y + closeBox.height / 2),
        );
        await expect(banner).toHaveCount(0, { timeout: 5_000 });
        await page.waitForTimeout(300);

        const s3 = await measureControls(page);
        assert.equal(s3.banner, null);
        assertButtonsFullyReachable(s3, `${layout.name}/${scenario}/S3`);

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

  // 3. R6 F8: Zero-blind-spot oscillation verification (observer with childList +
  //    attributes attached BEFORE every resize!) across full bidirectional
  //    420x300 -> 340 -> 380 -> 420 -> 380 -> 340 -> 300 on short & long drafts,
  //    plus no-notice recovery, Simple mode, and custom 1280x1000 height (500/550).
  const startStepRecorder = (page) =>
    page.evaluate(() => {
      const workSurface = document.querySelector(".app-work-surface");
      const readState = () => {
        const aside = document.querySelector(
          '[data-testid="another-me-arrived-banner"]',
        );
        const dock = document.querySelector(".room-composer-dock");
        return {
          compact: aside
            ? (aside.getAttribute("data-compact-entry") ?? "list")
            : "none",
          dockTop: dock ? Math.round(dock.getBoundingClientRect().top) : -1,
          slot: aside
            ? (aside.getAttribute("data-safe-slot") ?? "float")
            : "none",
        };
      };
      const timeline = [readState()];
      const frameStates = [];
      let childListRecords = 0;
      let stopped = false;

      const observer = workSurface
        ? new MutationObserver((records) => {
            for (const rec of records) {
              if (rec.type === "childList") {
                for (const node of [...rec.addedNodes, ...rec.removedNodes]) {
                  if (
                    node instanceof Element &&
                    (node.getAttribute("data-testid") ===
                      "another-me-arrived-banner" ||
                      node.querySelector(
                        '[data-testid="another-me-arrived-banner"]',
                      ))
                  ) {
                    childListRecords += 1;
                    timeline.push(readState());
                    break;
                  }
                }
              } else if (
                rec.type === "attributes" &&
                rec.target instanceof Element &&
                rec.target.getAttribute("data-testid") ===
                  "another-me-arrived-banner"
              ) {
                timeline.push(readState());
              }
            }
          })
        : null;
      observer?.observe(workSurface, {
        attributeFilter: ["data-compact-entry", "data-safe-slot"],
        attributes: true,
        childList: true,
        subtree: true,
      });

      const tick = () => {
        if (stopped) return;
        const sample = readState();
        timeline.push(sample);
        frameStates.push(sample);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);

      window.__stopArrivalStepRecorder = () => {
        stopped = true;
        observer?.disconnect();
        const dedupe = (arr, key) => {
          const out = [];
          for (const item of arr) {
            const val = item[key];
            if (out.length === 0 || out[out.length - 1] !== val) out.push(val);
          }
          return out;
        };
        const hasFlipFlop = (seq) => {
          // Non-monotonic A -> B -> A oscillation (ignoring brief mount "none" only on initial mount).
          const nonNone = seq.filter((v) => v !== "none");
          const seen = new Set();
          let prev = null;
          for (const v of nonNone) {
            if (v !== prev) {
              if (seen.has(v)) return true;
              seen.add(v);
              prev = v;
            }
          }
          return false;
        };
        const slotTransitions = dedupe(timeline, "slot");
        const compactTransitions = dedupe(timeline, "compact");
        const tailFrames = frameStates.slice(-12);
        const tailTops = tailFrames.map((f) => f.dockTop);
        const tailSlotFlips = dedupe(tailFrames, "slot").length - 1;
        const tailCompactFlips = dedupe(tailFrames, "compact").length - 1;
        return {
          childListRecords,
          compactFlipFlop: hasFlipFlop(compactTransitions),
          compactTransitions,
          frameCount: frameStates.length,
          slotFlipFlop: hasFlipFlop(slotTransitions),
          slotTransitions,
          tailCompactFlips: Math.max(0, tailCompactFlips),
          tailDockTopSpread:
            tailTops.length > 0
              ? Math.max(...tailTops) - Math.min(...tailTops)
              : 0,
          tailSlotFlips: Math.max(0, tailSlotFlips),
        };
      };
    });

  for (const layout of [
    { desktopChrome: false, name: "web" },
    { desktopChrome: "inset", name: "desktop" },
  ]) {
    for (const draftCase of [
      { kind: "short-1-line", text: SINGLE_LINE_DRAFT },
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

        // Start zero-blind-spot observer BEFORE pushing arrivals!
        await startStepRecorder(page);
        backend.pushBurst(`osc-${layout.name}-${draftCase.kind}`);
        const banner = page.getByTestId("another-me-arrived-banner");
        await expect(banner).toBeVisible({ timeout: 10_000 });
        await page.waitForTimeout(450);
        const arrivalStability = await page.evaluate(() =>
          window.__stopArrivalStepRecorder(),
        );
        assert.equal(
          arrivalStability.slotFlipFlop,
          false,
          `osc-arrival/${layout.name}/${draftCase.kind}: slot flip-flopped (${JSON.stringify(arrivalStability)})`,
        );
        assert.equal(
          arrivalStability.compactFlipFlop,
          false,
          `osc-arrival/${layout.name}/${draftCase.kind}: compact flip-flopped (${JSON.stringify(arrivalStability)})`,
        );

        // Full bidirectional sequence: 300 -> 340 -> 380 -> 420 -> 380 -> 340 -> 300
        for (const viewportHeight of [340, 380, 420, 380, 340, 300]) {
          await startStepRecorder(page);
          await page.setViewportSize({ height: viewportHeight, width: 420 });
          await page.waitForTimeout(450);
          const stability = await page.evaluate(() =>
            window.__stopArrivalStepRecorder(),
          );

          const label = `osc/${layout.name}/${draftCase.kind}/420x${viewportHeight}`;
          assert.equal(
            stability.slotFlipFlop,
            false,
            `${label}: safe-slot flip-flopped (${JSON.stringify(stability)})`,
          );
          assert.equal(
            stability.compactFlipFlop,
            false,
            `${label}: compact-entry flip-flopped (${JSON.stringify(stability)})`,
          );
          assert.equal(
            stability.tailSlotFlips,
            0,
            `${label}: tail safe-slot unstable (${JSON.stringify(stability)})`,
          );
          assert.equal(
            stability.tailCompactFlips,
            0,
            `${label}: tail compact unstable (${JSON.stringify(stability)})`,
          );
          assert.ok(
            stability.tailDockTopSpread <= 1,
            `${label}: composer vertical jitter detected (${JSON.stringify(stability)})`,
          );

          const m = await measureControls(page);
          assert.ok(m.banner, `${label}: banner must remain visible`);
          assertButtonsFullyReachable(m, label);
        }

        // Verify live vertical resize updates inline textarea height AND no-notice recovery!
        if (draftCase.kind === "5-line") {
          const at300WithNotice = await measureControls(page);
          assert.ok(
            at300WithNotice.textareaScroll.scrollHeight >
              at300WithNotice.textareaScroll.clientHeight,
            `stale-height/${layout.name}: textarea should clamp & scroll at 420x300 with notice`,
          );
          assert.equal(
            at300WithNotice.textareaScroll.overflowY,
            "auto",
            `stale-height/${layout.name}: overflowY must be auto at 420x300`,
          );

          // Dismiss banner at 420x300 -> verify no-notice recovery restores taller composer height!
          const closeBtn = banner.locator("button[data-voice-close]").first();
          const closeBox = await closeBtn.boundingBox();
          assert.ok(closeBox);
          await page.mouse.click(
            Math.round(closeBox.x + closeBox.width / 2),
            Math.round(closeBox.y + closeBox.height / 2),
          );
          await expect(banner).toHaveCount(0, { timeout: 5_000 });
          await page.waitForTimeout(300);
          const at300NoNotice = await measureControls(page);
          assert.ok(
            at300NoNotice.textareaScroll.clientHeight >
              at300WithNotice.textareaScroll.clientHeight,
            `no-notice-recovery/${layout.name}: textarea should reclaim height after notice dismiss (${at300WithNotice.textareaScroll.clientHeight} -> ${at300NoNotice.textareaScroll.clientHeight})`,
          );
          assertButtonsFullyReachable(
            at300NoNotice,
            `no-notice-recovery/${layout.name}`,
          );

          await page.setViewportSize({ height: 420, width: 420 });
          await page.waitForTimeout(300);
          const at420 = await measureControls(page);
          assert.ok(
            at420.textareaScroll.clientHeight >=
              at420.textareaScroll.scrollHeight - 1,
            `stale-height/${layout.name}: full draft must fit at 420x420 (${JSON.stringify(at420.textareaScroll)})`,
          );
          assert.equal(
            at420.textareaScroll.overflowY,
            "hidden",
            `stale-height/${layout.name}: overflowY must return to hidden at 420x420`,
          );

          // Shrink back to 420x300 -> must re-clamp AND natural Send works!
          await page.setViewportSize({ height: 300, width: 420 });
          await page.waitForTimeout(300);
          const backAt300 = await measureControls(page);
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

  // 4. R6 F2 + F3 + F8: Simple mode short-window + same-viewport Simple <-> Expert toggle,
  //    AND ordinary large window (1280x1000) custom height 500px up to 550px max with ARIA/keyboard sync!
  {
    backend.resetBaseline();
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      desktopChrome: false,
    });
    try {
      // 4a. 1280x1000 custom height 500px up to 550px max (F3!)
      await page.setViewportSize({ height: 1000, width: 1280 });
      await page.evaluate(() => {
        window.localStorage.setItem(
          "lingerx.chat-ux.composer-height.v1",
          "500",
        );
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(
        page.getByText(
          "Release checklist is ready for review before cutting the tag.",
        ),
      ).toBeVisible({ timeout: 20_000 });
      await page.waitForTimeout(350);

      const handle = page.getByTestId("composer-resize-handle");
      await expect(handle).toBeVisible({ timeout: 10_000 });
      await expect(handle).toHaveAttribute("aria-valuemax", "550");
      await expect(handle).toHaveAttribute("aria-valuenow", "500");
      const customTaHeight = await page.evaluate(() => {
        const ta = document.querySelector(".room-composer-dock textarea");
        return ta ? Math.round(ta.getBoundingClientRect().height) : 0;
      });
      assert.equal(
        customTaHeight,
        500,
        `F3 1280x1000 custom height must stay 500px (not clamped to 400px), got ${customTaHeight}`,
      );

      // Keyboard ArrowUp steps cleanly past 500 toward 550 max
      await handle.focus();
      await page.keyboard.press("ArrowUp");
      await expect(handle).toHaveAttribute("aria-valuenow", "524");
      await page.keyboard.press("ArrowUp");
      await expect(handle).toHaveAttribute("aria-valuenow", "548");
      await page.keyboard.press("ArrowUp");
      await expect(handle).toHaveAttribute("aria-valuenow", "550");

      // Double-click resets back to automatic height
      await handle.dblclick();
      await page.waitForTimeout(200);

      // 4b. Simple mode at 420x300 with 5-line draft + 3 arrivals + zero oscillation (F2 + F8!)
      await page.evaluate(() => {
        const shell = document.querySelector(".app-shell");
        if (shell) shell.setAttribute("data-interface", "simple");
      });
      await page.setViewportSize({ height: 300, width: 420 });
      await page.waitForTimeout(300);
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.click();
      await ta.fill(LONG_WRAPPED_FIVE_LINE_DRAFT);
      await page.waitForTimeout(250);

      await startStepRecorder(page);
      backend.pushBurst("simple-420x300");
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });
      await page.waitForTimeout(450);
      const simpleOsc = await page.evaluate(() =>
        window.__stopArrivalStepRecorder(),
      );
      assert.equal(
        simpleOsc.slotFlipFlop,
        false,
        `F8 simple mode oscillated (${JSON.stringify(simpleOsc)})`,
      );
      const mSimple = await measureControls(page);
      assertButtonsFullyReachable(mSimple, "F8/simple-420x300");

      // Toggle Simple -> Expert at the SAME 420x300 viewport -> stays clear without stale maxHeight!
      await page.evaluate(() => {
        const shell = document.querySelector(".app-shell");
        if (shell) shell.setAttribute("data-interface", "expert");
      });
      await page.waitForTimeout(300);
      const mExpertSameVp = await measureControls(page);
      assertButtonsFullyReachable(mExpertSameVp, "F2/same-vp-simple-to-expert");

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      await context.close();
    }
  }

  // 5. R5 P2-3 + R6 F9: Jump-to-latest button MUST exist, be 100% unobstructed,
  //    re-sample scrollTop AFTER arrivals stabilize, respond to natural page.mouse.click,
  //    and reach exact bottom (abs(scrollHeight - clientHeight - scrollTop) <= 1);
  //    then verify Settings preference switch + reload persistence.
  backend.resetBaseline();
  const { blockedOutbound, context, page, pageErrors } = await openRoom({
    desktopChrome: false,
  });
  try {
    await page.evaluate(() => {
      const timeline = document.querySelector(".room-timeline");
      if (!timeline) return;
      timeline.scrollTop = 0;
      timeline.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const jumpLocator = page.locator("button[data-agent-working]");
    await expect(jumpLocator).toBeVisible({ timeout: 5_000 });

    backend.pushBurst("jump-and-pref");
    await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
      timeout: 10_000,
    });
    await page.waitForTimeout(350);

    // F9: Re-sample scrollTop AFTER arrivals settle so baseline is post-arrival!
    const scrollBeforeClick = await page.evaluate(() => {
      const timeline = document.querySelector(".room-timeline");
      if (!timeline) return null;
      return {
        clientHeight: timeline.clientHeight,
        scrollHeight: timeline.scrollHeight,
        scrollTop: timeline.scrollTop,
      };
    });
    assert.ok(
      scrollBeforeClick &&
        scrollBeforeClick.scrollHeight -
          scrollBeforeClick.clientHeight -
          scrollBeforeClick.scrollTop >
          40,
      `Timeline must remain scrolled away from bottom after arrivals stabilize (${JSON.stringify(scrollBeforeClick)})`,
    );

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
    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const timeline = document.querySelector(".room-timeline");
            if (!timeline) return 9999;
            return Math.abs(
              timeline.scrollHeight -
                timeline.clientHeight -
                timeline.scrollTop,
            );
          }),
        { timeout: 5_000 },
      )
      .toBeLessThanOrEqual(1);
    await expect(jumpLocator).toBeHidden();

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

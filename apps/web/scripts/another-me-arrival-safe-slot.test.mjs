/* global document, Element, getComputedStyle, HTMLElement, MutationObserver, Node, requestAnimationFrame, StorageEvent, window */
// Run with: node --test apps/web/scripts/another-me-arrival-safe-slot.test.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { chromium, expect } from "@playwright/test";
import { createServer as createViteServer } from "vite";

import { configureExpertBrowser } from "../../../tests/support/expert-mode.ts";
import {
  MOCK_ANOTHER_ME_ROOM_ID,
  MOCK_DESIGN_ROOM_ID,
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

function makeSyntheticPng(width, height, r, g, b) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x += 1) {
      const idx = y * stride + 1 + x * 3;
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Synthetic 4:3 (48x36) PNGs to verify aspect-ratio preservation & 2->1->2 replacement.
const SYNTH_RECT_PNG_BUFFER = makeSyntheticPng(48, 36, 232, 102, 120);
const SYNTH_RECT_PNG_ALT_BUFFER = makeSyntheticPng(48, 36, 56, 130, 246);
const SYNTH_RECT_PNG_REPLACEMENT_BUFFER = makeSyntheticPng(48, 36, 22, 163, 74);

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
  const threadCreations = [];
  let uploadFailureMessage = null;
  let seqCounter = 100;
  let threadSeq = 0;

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

  const pushArrivals = (prefix, count = 3) => {
    const texts = [SYNTH_ARRIVAL_1, SYNTH_ARRIVAL_2, SYNTH_ARRIVAL_3].slice(
      0,
      count,
    );
    const seqs = texts.map((text, idx) =>
      appendAnotherMe(`${prefix}-${idx + 1}`, text),
    );
    for (const seq of seqs) emitHint(seq);
  };

  const pushBurst = (prefix) => pushArrivals(prefix, 3);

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
      const uploadBody = await readBody(req);
      const nameMatch = uploadBody?.match(/filename="([^"]+)"/);
      const uploadedName = nameMatch ? nameMatch[1] : "synthetic-preview.png";
      const resolvedFailure =
        typeof uploadFailureMessage === "function"
          ? uploadFailureMessage(uploadedName)
          : uploadFailureMessage;
      if (resolvedFailure !== null) {
        res.writeHead(503, {
          "content-type": "application/json; charset=utf-8",
        });
        res.end(
          JSON.stringify({
            error: {
              code: "service_unavailable",
              message: resolvedFailure,
            },
          }),
        );
        return true;
      }
      const id = `synth-upload-${attachmentUploads.length + 1}`;
      attachmentUploads.push(id);
      res.writeHead(201, {
        "content-type": "application/json; charset=utf-8",
      });
      res.end(
        JSON.stringify({
          created_at: "2026-11-15T10:00:00.000Z",
          expires_at: "2026-11-16T10:00:00.000Z",
          filename: uploadedName,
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

    const threadMatch = parsed.pathname.match(
      /^\/v0\/rooms\/([^/]+)\/messages\/([^/]+)\/thread$/,
    );
    if (req.method === "POST" && threadMatch) {
      await readBody(req);
      const parentRoomId = decodeURIComponent(threadMatch[1]);
      const rootMessageId = decodeURIComponent(threadMatch[2]);
      let threadRoom = hub.rooms.find(
        (r) =>
          r.kind === "thread" &&
          r.parent_room_id === parentRoomId &&
          r.root_message_id === rootMessageId,
      );
      if (!threadRoom) {
        threadSeq += 1;
        const now = new Date().toISOString();
        threadRoom = {
          created_at: now,
          created_by: hub.owner,
          description: "Synthetic thread room",
          id: `room-thread-${threadSeq}`,
          kind: "thread",
          latest_room_seq: 0,
          member_preview: [hub.owner, hub.researcher],
          name: `Synthetic Thread ${threadSeq}`,
          parent_room_id: parentRoomId,
          participation: "active",
          read_through_room_seq: 0,
          root_message_id: rootMessageId,
          tenant_id: MOCK_TENANT_ID,
          unread_mention_count: 0,
          unread_message_count: 0,
          updated_at: now,
        };
        hub.rooms.push(threadRoom);
        hub.messagesByRoom.set(threadRoom.id, []);
        threadCreations.push(threadRoom.id);
      }
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify({ room: threadRoom }));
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
    getThreadCreations: () => [...threadCreations],
    getUploads: () => [...attachmentUploads],
    handleApi,
    pushArrivals,
    pushBurst,
    resetBaseline,
    setUploadFailure: (message) => {
      uploadFailureMessage = message;
    },
    resetPosts: () => {
      messagePosts.length = 0;
    },
    resetPrimaryMessages: () => {
      hub.messagesByRoom.set(MOCK_PRIMARY_ROOM_ID, [
        ...historySeed,
        ...basePrimaryMsgs,
      ]);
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

  async function openRoom({
    customHeight = null,
    desktopChrome,
    interfaceMode = "expert",
    language = "zh-CN",
    notificationPosition = null,
    viewport = { height: 300, width: 420 },
  }) {
    const context = await browser.newContext({
      colorScheme: "light",
      viewport,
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

    if (interfaceMode === "expert") {
      await page.addInitScript(configureExpertBrowser);
    }
    await page.addInitScript(
      ({ chrome, ch, im, lang, np }) => {
        for (const account of ["account-owner", "account_alice"]) {
          localStorage.setItem(
            "linger.interface.v1:" + account,
            JSON.stringify({ mode: im }),
          );
          if (np) {
            localStorage.setItem(
              "lingerx:arrival-notification-position:v1:" + account,
              np,
            );
          }
        }
        if (ch !== null && ch !== undefined) {
          localStorage.setItem(
            "lingerx.chat-ux.composer-height.v1",
            String(ch),
          );
        }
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
      {
        ch: customHeight,
        chrome: desktopChrome,
        im: interfaceMode,
        lang: language,
        np: notificationPosition,
      },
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
        const ta = document.querySelector(".room-composer-dock textarea");
        return {
          compact: aside
            ? (aside.getAttribute("data-compact-entry") ?? "list")
            : "none",
          dockTop: dock ? Math.round(dock.getBoundingClientRect().top) : -1,
          slot: aside
            ? (aside.getAttribute("data-safe-slot") ?? "float")
            : "none",
          taMaxHeight: ta ? ta.style.maxHeight : "",
        };
      };
      const initial = readState();
      const slotTimeline = [initial.slot];
      const compactTimeline = [initial.compact];
      const frameStates = [];
      let bannerMutationCount = 0;
      let childListRecords = 0;
      let stopped = false;

      const processRecords = (records) => {
        if (records.length === 0) return;
        let sawBannerMutation = false;
        const slotOldValues = [];
        const compactOldValues = [];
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
                bannerMutationCount += 1;
                childListRecords += 1;
                sawBannerMutation = true;
                break;
              }
            }
          } else if (
            rec.type === "attributes" &&
            rec.target instanceof Element &&
            rec.target.getAttribute("data-testid") ===
              "another-me-arrived-banner"
          ) {
            bannerMutationCount += 1;
            sawBannerMutation = true;
            if (rec.attributeName === "data-safe-slot") {
              slotOldValues.push(rec.oldValue ?? "float");
            } else if (rec.attributeName === "data-compact-entry") {
              compactOldValues.push(rec.oldValue ?? "list");
            }
          }
        }
        if (!sawBannerMutation) return;
        const current = readState();
        // Record each attribute's chronological `oldValue` chain independently
        // BEFORE its post-batch live value so same-microtask A -> B -> A
        // flip-flops are caught without cross-attribute inversion.
        for (const oldSlot of slotOldValues) slotTimeline.push(oldSlot);
        slotTimeline.push(current.slot);
        for (const oldCompact of compactOldValues)
          compactTimeline.push(oldCompact);
        compactTimeline.push(current.compact);
      };

      const observer = workSurface
        ? new MutationObserver(processRecords)
        : null;
      observer?.observe(workSurface, {
        attributeFilter: ["data-compact-entry", "data-safe-slot"],
        attributeOldValue: true,
        attributes: true,
        childList: true,
        subtree: true,
      });

      const tick = () => {
        if (stopped) return;
        if (observer) processRecords(observer.takeRecords());
        const sample = readState();
        slotTimeline.push(sample.slot);
        compactTimeline.push(sample.compact);
        frameStates.push(sample);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);

      window.__waitForRecordedFrames = (minFrames) =>
        new Promise((resolve) => {
          const check = () => {
            if (stopped || frameStates.length >= minFrames) {
              resolve(frameStates.length);
              return;
            }
            requestAnimationFrame(check);
          };
          check();
        });

      window.__stopArrivalStepRecorder = () => {
        if (observer) processRecords(observer.takeRecords());
        stopped = true;
        observer?.disconnect();
        const dedupeSeq = (arr) => {
          const out = [];
          for (const val of arr) {
            if (out.length === 0 || out[out.length - 1] !== val) out.push(val);
          }
          return out;
        };
        const dedupe = (arr, key) => dedupeSeq(arr.map((item) => item[key]));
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
        const slotTransitions = dedupeSeq(slotTimeline);
        const compactTransitions = dedupeSeq(compactTimeline);
        const maxHeightTransitions = dedupe(frameStates, "taMaxHeight");
        const allDockTops = frameStates
          .map((f) => f.dockTop)
          .filter((v) => v >= 0);
        const tailFrames = frameStates.slice(-12);
        const tailTops = tailFrames.map((f) => f.dockTop);
        const tailSlotFlips = dedupe(tailFrames, "slot").length - 1;
        const tailCompactFlips = dedupe(tailFrames, "compact").length - 1;
        return {
          bannerMutationCount,
          childListRecords,
          compactFlipFlop: hasFlipFlop(compactTransitions),
          compactTransitions,
          dockTopSpread:
            allDockTops.length > 0
              ? Math.max(...allDockTops) - Math.min(...allDockTops)
              : 0,
          frameCount: frameStates.length,
          maxHeightFlips: Math.max(0, maxHeightTransitions.length - 1),
          maxHeightTransitions,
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

      // R8 P2-A: Automatic long draft (~400px) on 1280x1000 reports real 400px in aria-valuenow
      const veryLongAutoDraft = Array.from(
        { length: 28 },
        (_, idx) =>
          `Line ${idx + 1}: Automatic long draft verifying ARIA 400px alignment.`,
      ).join("\n");
      const autoTa = page.locator(".room-composer-dock textarea").first();
      await autoTa.fill(veryLongAutoDraft);
      await page.waitForTimeout(300);
      await expect(handle).toHaveAttribute("aria-valuemin", "72");
      await expect(handle).toHaveAttribute("aria-valuenow", "400");
      await expect(handle).toHaveAttribute("aria-valuemax", "550");
      await handle.focus();
      await page.keyboard.press("ArrowUp");
      await expect(handle).toHaveAttribute("aria-valuenow", "424");
      await page.keyboard.press("ArrowDown");
      await expect(handle).toHaveAttribute("aria-valuenow", "400");
      await handle.dblclick();
      await page.waitForTimeout(150);

      // 4b. Real Simple mode (via linger.interface.v1 preference -> ComposerTools mounts!) at 420x300
      await page.evaluate(() => {
        const key = "linger.interface.v1:account-owner";
        const val = JSON.stringify({ mode: "simple" });
        window.localStorage.setItem(key, val);
        window.dispatchEvent(
          new StorageEvent("storage", { key, newValue: val }),
        );
      });
      await expect(
        page.locator('.room-composer-dock button[aria-haspopup="menu"]'),
      ).toBeVisible({ timeout: 5_000 });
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
      await page.evaluate(() => window.__waitForRecordedFrames(24));
      const simpleOsc = await page.evaluate(() =>
        window.__stopArrivalStepRecorder(),
      );
      assert.equal(
        simpleOsc.slotFlipFlop,
        false,
        `F8 simple mode oscillated (${JSON.stringify(simpleOsc)})`,
      );
      const simpleSendTools = await page.evaluate(() => {
        const send = document.querySelector(".message-composer-send");
        const tools = document.querySelector(
          '.room-composer-dock button[aria-haspopup="menu"]',
        );
        const hitOk = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(
            r.left + r.width / 2,
            r.top + r.height / 2,
          );
          return Boolean(hit && (hit === el || el.contains(hit)));
        };
        return { sendOk: hitOk(send), toolsOk: hitOk(tools) };
      });
      assert.deepEqual(
        simpleSendTools,
        { sendOk: true, toolsOk: true },
        "Real Simple mode Send and ComposerTools must be reachable at 420x300",
      );

      // Toggle Real Simple -> Expert via preference at the SAME 420x300 viewport -> stays clear without stale maxHeight!
      await page.evaluate(() => {
        const key = "linger.interface.v1:account-owner";
        const val = JSON.stringify({ mode: "expert" });
        window.localStorage.setItem(key, val);
        window.dispatchEvent(
          new StorageEvent("storage", { key, newValue: val }),
        );
      });
      await expect(page.locator(".composer-attach-button")).toBeVisible({
        timeout: 5_000,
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

  // 6. R8 P1-A: 800x560 Desktop inset + REAL Simple mode (ComposerTools) + custom 500
  //    + long draft + pending image + 3 arrivals + top-right -> >= 90 frames ZERO flips,
  //    bidirectional top-right -> bottom -> top-right, PLUS auto-height control!
  for (const customHeight of [500, null]) {
    backend.resetBaseline();
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      customHeight,
      desktopChrome: "inset",
      interfaceMode: "simple",
      notificationPosition: "top-right",
      viewport: { height: 560, width: 800 },
    });
    try {
      await expect(
        page.locator('.room-composer-dock button[aria-haspopup="menu"]'),
      ).toBeVisible({ timeout: 10_000 });
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill(ULTRA_LONG_TWELVE_LINE_DRAFT);
      const fileInput = page
        .locator('.room-composer-dock input[type="file"]')
        .first();
      await fileInput.setInputFiles({
        buffer: SYNTH_PNG_BUFFER,
        mimeType: "image/png",
        name: "synthetic-p1a.png",
      });
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(250);

      backend.pushBurst(`r8-p1a-${customHeight ?? "auto"}`);
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });
      await page.waitForTimeout(350);

      // Measure >= 92 frames after stabilization: zero mode flips & zero maxHeight flips!
      await startStepRecorder(page);
      await page.evaluate(() => window.__waitForRecordedFrames(92));
      const stab1 = await page.evaluate(() =>
        window.__stopArrivalStepRecorder(),
      );
      assert.ok(
        stab1.frameCount >= 90,
        `R8 P1-A (${customHeight ?? "auto"}): expected >= 90 frames, got ${stab1.frameCount}`,
      );
      assert.equal(
        stab1.slotFlipFlop,
        false,
        `R8 P1-A (${customHeight ?? "auto"}): oscillated (${JSON.stringify(stab1)})`,
      );
      assert.equal(
        stab1.maxHeightFlips,
        0,
        `R8 P1-A (${customHeight ?? "auto"}): maxHeight flipped (${JSON.stringify(stab1)})`,
      );

      // Switch to bottom banner -> switch back to top-right -> still 0 flips over >= 92 frames!
      await page.evaluate(() => {
        const key = "lingerx:arrival-notification-position:v1:account-owner";
        window.localStorage.setItem(key, "bottom");
        window.dispatchEvent(
          new StorageEvent("storage", { key, newValue: "bottom" }),
        );
      });
      await expect(
        page.getByTestId("another-me-arrived-banner"),
      ).toHaveAttribute("data-notification-position", "bottom", {
        timeout: 5_000,
      });
      await page.waitForTimeout(250);
      await page.evaluate(() => {
        const key = "lingerx:arrival-notification-position:v1:account-owner";
        window.localStorage.setItem(key, "top-right");
        window.dispatchEvent(
          new StorageEvent("storage", { key, newValue: "top-right" }),
        );
      });
      await expect(
        page.getByTestId("another-me-arrived-banner"),
      ).toHaveAttribute("data-notification-position", "top-right", {
        timeout: 5_000,
      });
      await page.waitForTimeout(350);

      await startStepRecorder(page);
      await page.evaluate(() => window.__waitForRecordedFrames(92));
      const stab2 = await page.evaluate(() =>
        window.__stopArrivalStepRecorder(),
      );
      assert.equal(
        stab2.slotFlipFlop,
        false,
        `R8 P1-A return (${customHeight ?? "auto"}): oscillated (${JSON.stringify(stab2)})`,
      );
      assert.equal(
        stab2.maxHeightFlips,
        0,
        `R8 P1-A return (${customHeight ?? "auto"}): maxHeight flipped (${JSON.stringify(stab2)})`,
      );

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      await context.close();
    }
  }

  // 7. R8 P1-B: 420x300 Expert AND Real Simple + user bottom banner + pending image
  //    + Jump-to-Latest -> full single-line textarea, timeline >= 50px, natural clicks
  //    on Jump-to-Latest (<= 1px), Preview, Annotate, Attach/ComposerTools, and Send!
  for (const mode of ["expert", "simple"]) {
    backend.resetBaseline();
    backend.resetPosts();
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      desktopChrome: false,
      interfaceMode: mode,
      notificationPosition: "bottom",
      viewport: { height: 300, width: 420 },
    });
    try {
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill(LONG_WRAPPED_FIVE_LINE_DRAFT);
      const fileInput = page
        .locator('.room-composer-dock input[type="file"]')
        .first();
      await fileInput.setInputFiles({
        buffer: SYNTH_PNG_BUFFER,
        mimeType: "image/png",
        name: `synthetic-p1b-${mode}.png`,
      });
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toBeVisible({ timeout: 10_000 });
      await page.evaluate(() => {
        const tl = document.querySelector(".room-timeline");
        if (tl) {
          tl.scrollTop = 0;
          tl.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
      });
      await expect(page.locator("button[data-agent-working]")).toBeVisible({
        timeout: 5_000,
      });

      backend.pushBurst(`r8-p1b-${mode}`);
      const banner = page.getByTestId("another-me-arrived-banner");
      await expect(banner).toHaveAttribute(
        "data-notification-position",
        "bottom",
        { timeout: 10_000 },
      );
      await page.waitForTimeout(350);

      const metrics = await page.evaluate((m) => {
        const editor = document.querySelector(".room-composer-dock textarea");
        const tl = document.querySelector(".room-timeline");
        const header = document.querySelector(".room-header");
        const s = editor ? getComputedStyle(editor) : null;
        const minFullLine = s
          ? Math.ceil(
              (Number.parseFloat(s.lineHeight) || 20) +
                (Number.parseFloat(s.paddingTop) || 0) +
                (Number.parseFloat(s.paddingBottom) || 0) +
                (Number.parseFloat(s.borderTopWidth) || 0) +
                (Number.parseFloat(s.borderBottomWidth) || 0),
            )
          : 0;
        const probeHit = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const cx = Math.round(r.left + r.width / 2);
          const cy = Math.round(r.top + r.height / 2);
          const hit = document.elementFromPoint(cx, cy);
          return {
            cx,
            cy,
            hitsSelf: Boolean(hit && (hit === el || el.contains(hit))),
            top: Math.round(r.top),
          };
        };
        return {
          attachOrTools: probeHit(
            m === "expert"
              ? ".composer-attach-button"
              : '.room-composer-dock button[aria-haspopup="menu"]',
          ),
          annotate: probeHit('[data-testid="composer-pending-image-annotate"]'),
          headerBottom: header
            ? Math.round(header.getBoundingClientRect().bottom)
            : 0,
          jump: probeHit("button[data-agent-working]"),
          minFullLine,
          preview: probeHit('.message-composer-box [role="region"] button'),
          send: probeHit(".message-composer-send"),
          taHeight: editor
            ? Math.round(editor.getBoundingClientRect().height)
            : 0,
          timelineHeight: tl
            ? Math.round(tl.getBoundingClientRect().height)
            : 0,
        };
      }, mode);

      assert.ok(
        metrics.taHeight >= metrics.minFullLine,
        `R8 P1-B (${mode}): textarea ${metrics.taHeight}px < full single line ${metrics.minFullLine}px`,
      );
      assert.ok(
        metrics.timelineHeight >= 48,
        `R8 P1-B (${mode}): timeline collapsed to ${metrics.timelineHeight}px`,
      );
      assert.ok(
        metrics.jump?.hitsSelf && metrics.jump.top >= metrics.headerBottom,
        `R8 P1-B (${mode}): Jump-to-Latest occluded (${JSON.stringify(metrics)})`,
      );
      assert.equal(
        metrics.send?.hitsSelf,
        true,
        `R8 P1-B (${mode}): Send occluded`,
      );
      assert.equal(
        metrics.attachOrTools?.hitsSelf,
        true,
        `R8 P1-B (${mode}): Attach/ComposerTools occluded`,
      );
      assert.equal(
        metrics.preview?.hitsSelf,
        true,
        `R8 P1-B (${mode}): Preview occluded`,
      );
      if (metrics.annotate) {
        assert.equal(
          metrics.annotate.hitsSelf,
          true,
          `R8 P1-B (${mode}): Annotate occluded`,
        );
      }

      // Natural pointer click on Jump-to-Latest lands at bottom (<= 1px)
      await page.mouse.click(metrics.jump.cx, metrics.jump.cy);
      await expect(page.locator("button[data-agent-working]")).toBeHidden({
        timeout: 5_000,
      });
      await expect
        .poll(
          async () =>
            page.evaluate(() => {
              const tl = document.querySelector(".room-timeline");
              return tl
                ? Math.abs(tl.scrollHeight - tl.clientHeight - tl.scrollTop)
                : 9999;
            }),
          { timeout: 5_000 },
        )
        .toBeLessThanOrEqual(1);

      // Natural pointer click on Send produces exactly 1 mock POST
      await page.mouse.click(metrics.send.cx, metrics.send.cy);
      await expect
        .poll(() => backend.getPosts().length, { timeout: 5_000 })
        .toBe(1);

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      await context.close();
    }
  }

  // 8. R8 P1-C: Web 1280x380 & 1280x520 (with 40px .app-work-surface padding-top)
  //    must keep timeline >= 50px, Jump-to-Latest strictly below .room-header,
  //    natural click lands <= 1px, and textarea stays typable!
  for (const cfg of [
    {
      customHeight: null,
      h: 380,
      img: false,
      key: "p1c-1280x380",
      pos: "top-right",
    },
    {
      customHeight: 500,
      h: 520,
      img: true,
      key: "p1c-1280x520-custom-bottom",
      pos: "bottom",
    },
  ]) {
    backend.resetBaseline();
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      customHeight: cfg.customHeight,
      desktopChrome: false,
      interfaceMode: "expert",
      notificationPosition: cfg.pos,
      viewport: { height: cfg.h, width: 1280 },
    });
    try {
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill(ULTRA_LONG_TWELVE_LINE_DRAFT);
      if (cfg.img) {
        const fileInput = page
          .locator('.room-composer-dock input[type="file"]')
          .first();
        await fileInput.setInputFiles({
          buffer: SYNTH_PNG_BUFFER,
          mimeType: "image/png",
          name: "synthetic-p1c.png",
        });
        await expect(
          page.locator('.message-composer-box [role="region"] img'),
        ).toBeVisible({ timeout: 10_000 });
      }
      await page.evaluate(() => {
        const tl = document.querySelector(".room-timeline");
        if (tl) {
          tl.scrollTop = 0;
          tl.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
      });
      await expect(page.locator("button[data-agent-working]")).toBeVisible({
        timeout: 5_000,
      });
      backend.pushBurst(cfg.key);
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });
      await page.waitForTimeout(350);

      const p1c = await page.evaluate(() => {
        const ws = document.querySelector(".app-work-surface");
        const tl = document.querySelector(".room-timeline");
        const header = document.querySelector(".room-header");
        const btn = document.querySelector("button[data-agent-working]");
        const br = btn?.getBoundingClientRect();
        const cx = br ? Math.round(br.left + br.width / 2) : 0;
        const cy = br ? Math.round(br.top + br.height / 2) : 0;
        const hit = br ? document.elementFromPoint(cx, cy) : null;
        return {
          cx,
          cy,
          headerBottom: header
            ? Math.round(header.getBoundingClientRect().bottom)
            : 0,
          jumpHit: Boolean(hit && btn && (hit === btn || btn.contains(hit))),
          jumpTop: br ? Math.round(br.top) : -1,
          timelineHeight: tl
            ? Math.round(tl.getBoundingClientRect().height)
            : 0,
          wsPadTop: ws ? getComputedStyle(ws).paddingTop : null,
        };
      });
      assert.equal(
        p1c.wsPadTop,
        "40px",
        `${cfg.key}: expected 40px web topbar padding`,
      );
      assert.ok(
        p1c.timelineHeight >= 48,
        `${cfg.key}: timeline collapsed to ${p1c.timelineHeight}px`,
      );
      assert.ok(
        p1c.jumpHit && p1c.jumpTop >= p1c.headerBottom,
        `${cfg.key}: Jump-to-Latest behind header (${JSON.stringify(p1c)})`,
      );
      await page.mouse.click(p1c.cx, p1c.cy);
      await expect(page.locator("button[data-agent-working]")).toBeHidden({
        timeout: 5_000,
      });
      await expect
        .poll(
          async () =>
            page.evaluate(() => {
              const tl = document.querySelector(".room-timeline");
              return tl
                ? Math.abs(tl.scrollHeight - tl.clientHeight - tl.scrollTop)
                : 9999;
            }),
          { timeout: 5_000 },
        )
        .toBeLessThanOrEqual(1);
      await ta.click();
      await page.keyboard.type(" [TYPED]");
      await expect(ta).toHaveValue(/\[TYPED\]/);

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      await context.close();
    }
  }

  // 9. R8 P3: 420px wide viewport with 44px left/right safe-area insets keeps floating card
  //    and close button strictly inside [44, 376]!
  {
    backend.resetBaseline();
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      desktopChrome: false,
      interfaceMode: "expert",
      notificationPosition: "top-right",
      viewport: { height: 600, width: 420 },
    });
    try {
      await page.evaluate(() => {
        const ws = document.querySelector(".app-work-surface");
        if (ws instanceof HTMLElement) {
          ws.style.paddingLeft = "44px";
          ws.style.paddingRight = "44px";
        }
        window.dispatchEvent(new Event("resize"));
      });
      backend.pushBurst("r8-p3-safe-area");
      const banner = page.getByTestId("another-me-arrived-banner");
      await expect(banner).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(350);
      const bounds = await page.evaluate(() => {
        const aside = document.querySelector(
          '[data-testid="another-me-arrived-banner"]',
        );
        const closeBtn = aside?.querySelector("button[data-voice-close]");
        const ar = aside?.getBoundingClientRect();
        const cr = closeBtn?.getBoundingClientRect();
        return {
          asideLeft: ar ? Math.round(ar.left) : -1,
          asideRight: ar ? Math.round(ar.right) : 9999,
          closeRight: cr ? Math.round(cr.right) : 9999,
        };
      });
      assert.ok(
        bounds.asideLeft >= 44 &&
          bounds.asideRight <= 420 - 44 &&
          bounds.closeRight <= 420 - 44,
        `R8 P3: 420px safe-area card/close exceeded [44, 376] (${JSON.stringify(bounds)})`,
      );
      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      await context.close();
    }
  }

  // 10. R9 Item 2: Opening/closing Thread panel (disabled composer in .panel-sidebar),
  //     coexisting with Thread, repeated open/close, Web 1280x830 -> 800x560 resize,
  //     Room switch, and top-right -> bottom -> top-right MUST maintain 0 flips over
  //     >= 120 frames with preserved custom height 500 and focus!
  const openThreadPanelViaUi = async (page) => {
    const replyInThreadLabel = zhCN.chat.replyInThread;
    const moreActionsLabel = zhCN.chat.moreMessageActions;
    const hoverTarget = await page.evaluate(() => {
      const tl = document.querySelector(".room-timeline");
      const rows = Array.from(document.querySelectorAll("[data-message-id]"));
      if (!tl || rows.length === 0) return null;
      tl.scrollTop = tl.scrollHeight;
      const tr = tl.getBoundingClientRect();
      let best = null;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const rr = rows[i].getBoundingClientRect();
        const left = Math.max(tr.left + 8, rr.left + 8);
        const right = Math.min(tr.right - 8, rr.right - 8);
        const top = Math.max(tr.top + 4, rr.top + 4);
        const bottom = Math.min(tr.bottom - 10, rr.bottom - 4);
        const overlapH = bottom - top;
        if (right > left && overlapH > (best?.overlapH ?? 0)) {
          best = {
            id: rows[i].getAttribute("data-message-id"),
            overlapH,
            x: Math.round((left + right) / 2),
            y: Math.round((top + bottom) / 2),
          };
        }
      }
      return best;
    });
    assert.ok(hoverTarget, "Message row must have visible area in timeline");
    await page.mouse.move(hoverTarget.x, hoverTarget.y);
    await page.waitForTimeout(200);
    const targetRow = page
      .locator(`[data-message-id="${hoverTarget.id}"]`)
      .first();
    let replyBtn = targetRow
      .locator(
        `button[aria-label*="${replyInThreadLabel}"], button[aria-label*="Thread"], button[aria-label*="thread"]`,
      )
      .first();
    if ((await replyBtn.count()) === 0 || !(await replyBtn.isVisible())) {
      const moreBtn = targetRow
        .locator(
          `button[aria-label*="${moreActionsLabel}"], button[aria-label*="More"], button[aria-haspopup="menu"]`,
        )
        .first();
      await moreBtn.click();
      await page.waitForTimeout(150);
      replyBtn = page
        .locator(
          `[role="menuitem"]:has-text("${replyInThreadLabel}"), [role="menuitem"]:has-text("Reply in thread")`,
        )
        .first();
    }
    await replyBtn.click();
    const threadTextarea = page.locator(".panel-sidebar textarea").first();
    await expect(threadTextarea).toBeVisible({ timeout: 10_000 });
    await expect(threadTextarea).toBeEnabled({ timeout: 10_000 });
    assert.ok(
      backend.getThreadCreations().length >= 1,
      "Thread POST mock must return a valid thread room id",
    );
    await page.waitForTimeout(250);
  };

  const closeThreadPanelViaUi = async (page) => {
    const closeLabel = zhCN.common.close;
    const hideSidebarLabel = zhCN.chat.hideSidebar;
    const closeTab = page
      .locator(
        `.panel-sidebar button[aria-label*="${closeLabel}"], .panel-sidebar button[aria-label*="Close"]`,
      )
      .first();
    const hideSidebar = page
      .locator(
        `.panel-sidebar[data-open="true"] button[aria-label*="${hideSidebarLabel}"], .panel-sidebar[data-open="true"] button[aria-label*="Hide sidebar"]`,
      )
      .first();
    let clicked = false;
    if ((await closeTab.count()) > 0 && (await closeTab.isVisible())) {
      await closeTab.click();
      clicked = true;
      await page.waitForTimeout(200);
    }
    if ((await hideSidebar.count()) > 0 && (await hideSidebar.isVisible())) {
      await hideSidebar.click();
      clicked = true;
      await page.waitForTimeout(200);
    }
    assert.equal(
      clicked,
      true,
      "Thread sidebar close/hide control must be clicked (no silent skip)",
    );
    await expect(page.locator(".panel-sidebar textarea")).toHaveCount(0, {
      timeout: 5_000,
    });
  };

  const assertZeroFlipsFor120Frames = async (page, label) => {
    await startStepRecorder(page);
    await page.evaluate(() => window.__waitForRecordedFrames(120));
    const stab = await page.evaluate(() => window.__stopArrivalStepRecorder());
    assert.ok(
      stab.frameCount >= 120,
      `${label}: expected >= 120 frames, got ${stab.frameCount}`,
    );
    assert.equal(
      stab.slotFlipFlop,
      false,
      `${label}: safe-slot flip-flopped (${JSON.stringify(stab)})`,
    );
    assert.equal(
      stab.tailSlotFlips,
      0,
      `${label}: tail safe-slot flipped (${JSON.stringify(stab)})`,
    );
    assert.equal(
      stab.maxHeightFlips,
      0,
      `${label}: maxHeight flipped (${JSON.stringify(stab)})`,
    );
    assert.equal(
      stab.bannerMutationCount,
      0,
      `${label}: banner DOM mutated during steady state (${JSON.stringify(stab)})`,
    );
    assert.ok(
      stab.dockTopSpread <= 1,
      `${label}: dockTop drifted (${JSON.stringify(stab)})`,
    );
  };

  // 10a. 800x560 Desktop inset: Thread coexisting, Thread close, repeated toggle, and bottom<->top-right
  {
    backend.resetBaseline();
    backend.resetPrimaryMessages();
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      customHeight: 500,
      desktopChrome: "inset",
      interfaceMode: "simple",
      notificationPosition: "top-right",
      viewport: { height: 560, width: 800 },
    });
    try {
      await expect(
        page.locator('.room-composer-dock button[aria-haspopup="menu"]'),
      ).toBeVisible({ timeout: 10_000 });
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill(ULTRA_LONG_TWELVE_LINE_DRAFT);
      const fileInput = page
        .locator('.room-composer-dock input[type="file"]')
        .first();
      await fileInput.setInputFiles({
        buffer: SYNTH_RECT_PNG_BUFFER,
        mimeType: "image/png",
        name: "synthetic-r9-thread.png",
      });
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(250);

      // Open Thread panel and verify coexistence with 3 arrivals (120 frames, 0 flips)
      await openThreadPanelViaUi(page);
      await ta.focus();
      backend.pushBurst("r9-thread-coexist");
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });
      await page.waitForTimeout(350);
      await assertZeroFlipsFor120Frames(page, "R9-Item2/800x560-coexist");

      // Close Thread panel -> verify 0 flips over 120 frames, focus & stored 500 preserved!
      await closeThreadPanelViaUi(page);
      await ta.focus();
      await page.waitForTimeout(350);
      await assertZeroFlipsFor120Frames(page, "R9-Item2/800x560-after-close");
      assert.equal(
        await page.evaluate(() =>
          window.localStorage.getItem("lingerx.chat-ux.composer-height.v1"),
        ),
        "500",
        "Stored custom height 500 must survive Thread open/close",
      );
      assert.equal(
        await page.evaluate(() => document.activeElement?.tagName ?? null),
        "TEXTAREA",
        "Main Room textarea must retain focus across arrivals",
      );

      // Two full rounds of Thread open/close toggle -> still 0 flips, 0 banner mutations, 0 dockTop drift!
      for (const round of [1, 2]) {
        await openThreadPanelViaUi(page);
        await closeThreadPanelViaUi(page);
        await page.waitForTimeout(350);
        await assertZeroFlipsFor120Frames(
          page,
          `R10-Item4/800x560-toggle-round-${round}`,
        );
      }

      // Switch top-right -> bottom -> top-right -> 120 frames each leg, 0 flips!
      for (const nextPos of ["bottom", "top-right"]) {
        await page.evaluate((pos) => {
          const key = "lingerx:arrival-notification-position:v1:account-owner";
          window.localStorage.setItem(key, pos);
          window.dispatchEvent(
            new StorageEvent("storage", { key, newValue: pos }),
          );
        }, nextPos);
        await expect(
          page.getByTestId("another-me-arrived-banner"),
        ).toHaveAttribute("data-notification-position", nextPos, {
          timeout: 5_000,
        });
        await page.waitForTimeout(350);
        await assertZeroFlipsFor120Frames(
          page,
          `R9-Item2/800x560-switch-${nextPos}`,
        );
      }

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      await context.close();
    }
  }

  // 10b. Web 1280x830 open/close Thread -> resize to 800x560 -> 3 arrivals -> 120 frames, 0 flips
  {
    backend.resetBaseline();
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      customHeight: 500,
      desktopChrome: false,
      interfaceMode: "simple",
      notificationPosition: "top-right",
      viewport: { height: 830, width: 1280 },
    });
    try {
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill(ULTRA_LONG_TWELVE_LINE_DRAFT);
      const fileInput = page
        .locator('.room-composer-dock input[type="file"]')
        .first();
      await fileInput.setInputFiles({
        buffer: SYNTH_RECT_PNG_BUFFER,
        mimeType: "image/png",
        name: "synthetic-r9-web-resize.png",
      });
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toBeVisible({ timeout: 10_000 });
      await openThreadPanelViaUi(page);
      await closeThreadPanelViaUi(page);
      await page.setViewportSize({ height: 560, width: 800 });
      await page.waitForTimeout(350);
      await ta.focus();

      backend.pushBurst("r9-web-resize-after-thread");
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });
      await page.waitForTimeout(350);
      await assertZeroFlipsFor120Frames(
        page,
        "R9-Item2/web-1280x830-to-800x560",
      );

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      await context.close();
    }
  }

  // 10c. Room switch (primary -> secondary -> primary) at 800x560 Desktop inset -> 120 frames, 0 flips
  {
    backend.resetBaseline();
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      customHeight: 500,
      desktopChrome: "inset",
      interfaceMode: "simple",
      notificationPosition: "top-right",
      viewport: { height: 560, width: 800 },
    });
    try {
      const secondaryLink = page
        .locator(`a[href*="/rooms/${MOCK_DESIGN_ROOM_ID}"]`)
        .first();
      await expect(secondaryLink).toBeVisible({ timeout: 10_000 });
      await secondaryLink.click();
      await expect(page).toHaveURL(
        new RegExp(`/rooms/${MOCK_DESIGN_ROOM_ID}/chat`),
        { timeout: 10_000 },
      );
      await page.waitForTimeout(250);
      const primaryLink = page
        .locator(`a[href*="/rooms/${MOCK_PRIMARY_ROOM_ID}/chat"]`)
        .first();
      await expect(primaryLink).toBeVisible({ timeout: 10_000 });
      await primaryLink.click();
      await expect(page).toHaveURL(
        new RegExp(`/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`),
        { timeout: 10_000 },
      );
      await expect(
        page.getByText(
          "Release checklist is ready for review before cutting the tag.",
        ),
      ).toBeVisible({ timeout: 15_000 });
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill(ULTRA_LONG_TWELVE_LINE_DRAFT);
      const fileInput = page
        .locator('.room-composer-dock input[type="file"]')
        .first();
      await fileInput.setInputFiles({
        buffer: SYNTH_RECT_PNG_BUFFER,
        mimeType: "image/png",
        name: "synthetic-r9-room-switch.png",
      });
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(250);

      backend.pushBurst("r9-after-room-switch");
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });
      await page.waitForTimeout(350);
      await assertZeroFlipsFor120Frames(page, "R9-Item2/room-switch-800x560");

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      await context.close();
    }
  }

  // 11. R9 Item 3 & R10 Item 1: Parameterized 420x300..305 Simple Web Top + full
  //     {expert, simple} x {web-top, desktop-bottom, user-bottom} matrix verifying
  //     2 -> 1 -> 2 dynamic replacement via real filechooser (NO typing/resize),
  //     120 consecutive frames with full ancestor+viewport visFrac === 1.0 on
  //     img/preview/annotate/remove/send/tools/jump, 4:3 aspect ratio, full
  //     single-line textarea height, and real non-skipped clicks!
  const probeItemControls = (page, itemIndex, previewPrefix, removePrefix) =>
    page.evaluate(
      ({ idx, pfx, rfx }) => {
        const inspect = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          let left = Math.max(0, r.left);
          let top = Math.max(0, r.top);
          let right = Math.min(window.innerWidth, r.right);
          let bottom = Math.min(window.innerHeight, r.bottom);
          let cur = el.parentElement;
          while (cur) {
            const st = getComputedStyle(cur);
            if (/(hidden|clip|auto|scroll)/.test(st.overflowX)) {
              const pr = cur.getBoundingClientRect();
              left = Math.max(left, pr.left);
              right = Math.min(right, pr.right);
            }
            if (/(hidden|clip|auto|scroll)/.test(st.overflowY)) {
              const pr = cur.getBoundingClientRect();
              top = Math.max(top, pr.top);
              bottom = Math.min(bottom, pr.bottom);
            }
            cur = cur.parentElement;
          }
          const visW = Math.max(0, right - left);
          const visH = Math.max(0, bottom - top);
          const rawArea = Math.max(0, r.width) * Math.max(0, r.height);
          const visFrac = rawArea > 0 ? (visW * visH) / rawArea : 0;
          const cx = left + visW / 2;
          const cy = top + visH / 2;
          const hit =
            visW > 0 && visH > 0 ? document.elementFromPoint(cx, cy) : null;
          return {
            cx: Math.round(cx),
            cy: Math.round(cy),
            height: Math.round(r.height * 10) / 10,
            hitsSelf: Boolean(hit && (hit === el || el.contains(hit))),
            visFrac: Number(visFrac.toFixed(4)),
            width: Math.round(r.width * 10) / 10,
          };
        };
        const region = document.querySelector(
          '.message-composer-box [role="region"]',
        );
        const item = region?.children[idx] ?? null;
        const ta = document.querySelector(".room-composer-dock textarea");
        const taCs = ta ? getComputedStyle(ta) : null;
        const lineH = taCs ? Number.parseFloat(taCs.lineHeight) || 20 : 20;
        return {
          annotate: inspect(
            item?.querySelector(
              '[data-testid="composer-pending-image-annotate"]',
            ) ?? null,
          ),
          img: inspect(item?.querySelector("img") ?? null),
          jump: inspect(document.querySelector("button[data-agent-working]")),
          preview: inspect(
            item?.querySelector(
              `button[aria-label*="${pfx}"], button[aria-label*="Preview"]`,
            ) ?? null,
          ),
          remove: inspect(
            item?.querySelector(
              `button[aria-label*="${rfx}"], button[aria-label*="Remove"]`,
            ) ?? null,
          ),
          send: inspect(document.querySelector(".message-composer-send")),
          taHeight: ta
            ? Math.round(ta.getBoundingClientRect().height * 10) / 10
            : 0,
          taLineHeight: lineH,
          toolsOrAttach: inspect(
            document.querySelector(".composer-attach-button") ??
              document.querySelector(
                '.room-composer-dock button[aria-haspopup="menu"]',
              ),
          ),
        };
      },
      { idx: itemIndex, pfx: previewPrefix, rfx: removePrefix },
    );

  const runCompactPreviewReplacementScenario = async ({
    desktopChrome,
    fullClicks,
    height,
    interfaceMode,
    label,
    notificationPosition,
  }) => {
    backend.resetBaseline();
    backend.resetPosts();
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      desktopChrome,
      interfaceMode,
      notificationPosition,
      viewport: { height, width: 420 },
    });
    try {
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill(ULTRA_LONG_TWELVE_LINE_DRAFT);
      const fileInput = page
        .locator('.room-composer-dock input[type="file"]')
        .first();
      await fileInput.setInputFiles([
        {
          buffer: SYNTH_RECT_PNG_BUFFER,
          mimeType: "image/png",
          name: `synth-${label}-a.png`,
        },
        {
          buffer: SYNTH_RECT_PNG_ALT_BUFFER,
          mimeType: "image/png",
          name: `synth-${label}-b.png`,
        },
      ]);
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toHaveCount(2, { timeout: 10_000 });
      await page.evaluate(() => {
        const tl = document.querySelector(".room-timeline");
        if (tl) {
          tl.scrollTop = 0;
          tl.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
      });
      await expect(page.locator("button[data-agent-working]")).toBeVisible({
        timeout: 5_000,
      });

      backend.pushBurst(`r10-${label}`);
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });
      await page.waitForTimeout(300);

      // Remove 2nd image via real mouse click while keeping 1st image & draft untouched (2 -> 1).
      const previewPrefix = zhCN.composer.previewFile.replace(" {name}", "");
      const removePrefix = zhCN.composer.removeFile.replace(" {name}", "");
      const secondItem = page
        .locator('.message-composer-box [role="region"] > div')
        .nth(1);
      await secondItem.hover();
      await page.waitForTimeout(120);
      const beforeRemove = await probeItemControls(
        page,
        1,
        previewPrefix,
        removePrefix,
      );
      assert.equal(
        beforeRemove.remove?.visFrac,
        1,
        `${label}: initial 2nd remove clipped`,
      );
      await page.mouse.click(beforeRemove.remove.cx, beforeRemove.remove.cy);
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toHaveCount(1, { timeout: 5_000 });
      await page.waitForTimeout(200);

      // Add fresh 48x36 PNG via real filechooser (1 -> 2) with NO typing and NO viewport resize!
      if (interfaceMode === "simple") {
        await page
          .locator('.room-composer-dock button[aria-haspopup="menu"]')
          .first()
          .click();
        await page.waitForTimeout(120);
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          page.locator('[role="menuitem"]').first().click(),
        ]);
        await chooser.setFiles({
          buffer: SYNTH_RECT_PNG_REPLACEMENT_BUFFER,
          mimeType: "image/png",
          name: `synth-${label}-c-48x36.png`,
        });
      } else {
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          page.locator(".composer-attach-button").first().click(),
        ]);
        await chooser.setFiles({
          buffer: SYNTH_RECT_PNG_REPLACEMENT_BUFFER,
          mimeType: "image/png",
          name: `synth-${label}-c-48x36.png`,
        });
      }
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toHaveCount(2, { timeout: 10_000 });
      await page.waitForTimeout(250);

      // Hover replaced 2nd item and verify 120 consecutive frames keep visFrac === 1.0!
      const replacedItem = page
        .locator('.message-composer-box [role="region"] > div')
        .nth(1);
      await replacedItem.hover();
      await page.waitForTimeout(120);

      const frameSummary = await page.evaluate(
        ({ pfx, rfx }) =>
          new Promise((resolve) => {
            const minVis = {
              annotate: 1,
              img: 1,
              preview: 1,
              remove: 1,
            };
            let frames = 0;
            const visOf = (el) => {
              if (!el) return 0;
              const r = el.getBoundingClientRect();
              let left = Math.max(0, r.left);
              let top = Math.max(0, r.top);
              let right = Math.min(window.innerWidth, r.right);
              let bottom = Math.min(window.innerHeight, r.bottom);
              let cur = el.parentElement;
              while (cur) {
                const st = getComputedStyle(cur);
                if (/(hidden|clip|auto|scroll)/.test(st.overflowX)) {
                  const pr = cur.getBoundingClientRect();
                  left = Math.max(left, pr.left);
                  right = Math.min(right, pr.right);
                }
                if (/(hidden|clip|auto|scroll)/.test(st.overflowY)) {
                  const pr = cur.getBoundingClientRect();
                  top = Math.max(top, pr.top);
                  bottom = Math.min(bottom, pr.bottom);
                }
                cur = cur.parentElement;
              }
              const area = Math.max(0, r.width) * Math.max(0, r.height);
              return area > 0
                ? (Math.max(0, right - left) * Math.max(0, bottom - top)) / area
                : 0;
            };
            const step = () => {
              frames += 1;
              const region = document.querySelector(
                '.message-composer-box [role="region"]',
              );
              const item = region?.children[1] ?? null;
              minVis.img = Math.min(
                minVis.img,
                visOf(item?.querySelector("img")),
              );
              minVis.preview = Math.min(
                minVis.preview,
                visOf(
                  item?.querySelector(
                    `button[aria-label*="${pfx}"], button[aria-label*="Preview"]`,
                  ),
                ),
              );
              minVis.annotate = Math.min(
                minVis.annotate,
                visOf(
                  item?.querySelector(
                    '[data-testid="composer-pending-image-annotate"]',
                  ),
                ),
              );
              minVis.remove = Math.min(
                minVis.remove,
                visOf(
                  item?.querySelector(
                    `button[aria-label*="${rfx}"], button[aria-label*="Remove"]`,
                  ),
                ),
              );
              if (frames >= 120) {
                resolve({ frames, minVis });
                return;
              }
              requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
          }),
        { pfx: previewPrefix, rfx: removePrefix },
      );

      assert.equal(frameSummary.frames, 120);
      for (const key of ["img", "preview", "annotate", "remove"]) {
        assert.ok(
          frameSummary.minVis[key] >= 0.999,
          `${label}: replaced item ${key} clipped across 120 frames (${JSON.stringify(frameSummary)})`,
        );
      }

      const after = await probeItemControls(
        page,
        1,
        previewPrefix,
        removePrefix,
      );
      for (const [name, p] of [
        ["img", after.img],
        ["preview", after.preview],
        ["annotate", after.annotate],
        ["remove", after.remove],
        ["send", after.send],
        ["toolsOrAttach", after.toolsOrAttach],
        ["jump", after.jump],
      ]) {
        assert.ok(p, `${label}: missing ${name}`);
        assert.equal(
          p.visFrac,
          1,
          `${label}: ${name} clipped (${JSON.stringify(p)})`,
        );
        assert.equal(
          p.hitsSelf,
          true,
          `${label}: ${name} occluded (${JSON.stringify(p)})`,
        );
      }
      const ratio = after.img.width / after.img.height;
      assert.ok(
        Math.abs(ratio - 4 / 3) < 0.08,
        `${label}: aspect ratio distorted (${after.img.width}x${after.img.height}, ratio=${ratio})`,
      );
      assert.ok(
        after.taHeight >= after.taLineHeight,
        `${label}: textarea shorter than one complete line (${after.taHeight} < ${after.taLineHeight})`,
      );

      // Real non-skipped interactive click outcomes on the replaced 2nd item!
      if (fullClicks) {
        await page.mouse.click(after.preview.cx, after.preview.cy);
        await expect(page.getByRole("dialog").first()).toBeVisible({
          timeout: 5_000,
        });
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toHaveCount(0, {
          timeout: 5_000,
        });
        await page.waitForTimeout(120);

        await replacedItem.hover();
        await page.waitForTimeout(100);
        await page.mouse.click(after.annotate.cx, after.annotate.cy);
        await expect(page.getByTestId("media-annotation-stage")).toBeVisible({
          timeout: 5_000,
        });
        await page.getByTestId("media-annotation-close").click();
        await expect(page.getByTestId("media-annotation-stage")).toHaveCount(
          0,
          { timeout: 5_000 },
        );
        await page.waitForTimeout(120);

        await replacedItem.hover();
        await page.waitForTimeout(100);
        await page.mouse.click(after.remove.cx, after.remove.cy);
        await expect(
          page.locator('.message-composer-box [role="region"] img'),
        ).toHaveCount(1, { timeout: 5_000 });
      }

      // Jump-to-Latest click -> distance to bottom <= 1px
      const jumpFresh = await probeItemControls(
        page,
        0,
        previewPrefix,
        removePrefix,
      );
      assert.equal(jumpFresh.jump?.visFrac, 1);
      await page.mouse.click(jumpFresh.jump.cx, jumpFresh.jump.cy);
      await expect(page.locator("button[data-agent-working]")).toBeHidden({
        timeout: 5_000,
      });
      await expect
        .poll(
          async () =>
            page.evaluate(() => {
              const tl = document.querySelector(".room-timeline");
              return tl
                ? Math.abs(tl.scrollHeight - tl.clientHeight - tl.scrollTop)
                : 9999;
            }),
          { timeout: 5_000 },
        )
        .toBeLessThanOrEqual(1);

      // Natural Send click -> exactly 1 mock POST
      if (fullClicks) {
        const sendFresh = await probeItemControls(
          page,
          0,
          previewPrefix,
          removePrefix,
        );
        assert.equal(sendFresh.send?.visFrac, 1);
        await page.mouse.click(sendFresh.send.cx, sendFresh.send.cy);
        await expect
          .poll(() => backend.getPosts().length, { timeout: 5_000 })
          .toBe(1);
      }

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      await context.close();
    }
  };

  // 11a. 420x300..305 Real Simple Web Top Slot (all 6 heights, 120 frames, full clicks at 300)
  for (const h of [300, 301, 302, 303, 304, 305]) {
    await runCompactPreviewReplacementScenario({
      desktopChrome: false,
      fullClicks: h === 300,
      height: h,
      interfaceMode: "simple",
      label: `simple-web-top-420x${h}`,
      notificationPosition: "top-right",
    });
  }

  // 11b. Remaining 5 combos of {expert, simple} x {web-top, desktop-bottom, user-bottom} at 420x300
  for (const combo of [
    {
      desktopChrome: false,
      fullClicks: true,
      interfaceMode: "expert",
      label: "expert-web-top-420x300",
      notificationPosition: "top-right",
    },
    {
      desktopChrome: "inset",
      fullClicks: false,
      interfaceMode: "expert",
      label: "expert-desktop-bottom-420x300",
      notificationPosition: "top-right",
    },
    {
      desktopChrome: false,
      fullClicks: false,
      interfaceMode: "expert",
      label: "expert-user-bottom-420x300",
      notificationPosition: "bottom",
    },
    {
      desktopChrome: "inset",
      fullClicks: true,
      interfaceMode: "simple",
      label: "simple-desktop-bottom-420x300",
      notificationPosition: "top-right",
    },
    {
      desktopChrome: false,
      fullClicks: false,
      interfaceMode: "simple",
      label: "simple-user-bottom-420x300",
      notificationPosition: "bottom",
    },
  ]) {
    await runCompactPreviewReplacementScenario({
      ...combo,
      height: 300,
    });
  }

  // 12. R9 Item 4: Auto long draft ARIA & ArrowUp non-shrinking across 520, 620,
  //     680, 1000, plus empty draft 40px, custom height, and double-click recovery!
  {
    backend.resetBaseline();
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      desktopChrome: false,
      interfaceMode: "expert",
      notificationPosition: "top-right",
      viewport: { height: 800, width: 1280 },
    });
    try {
      const handle = page.getByTestId("composer-resize-handle");
      await expect(handle).toBeVisible({ timeout: 10_000 });

      // Empty draft (40px): ARIA range includes 40 (40/40/440), ArrowDown no-op, ArrowUp -> 72, dblclick -> 40!
      await expect(handle).toHaveAttribute("aria-valuemin", "40");
      await expect(handle).toHaveAttribute("aria-valuenow", "40");
      await expect(handle).toHaveAttribute("aria-valuemax", "440");
      await handle.focus();
      await page.keyboard.press("ArrowDown");
      await expect(handle).toHaveAttribute("aria-valuenow", "40");
      await page.keyboard.press("ArrowUp");
      await expect(handle).toHaveAttribute("aria-valuenow", "72");
      await handle.dblclick();
      await expect(handle).toHaveAttribute("aria-valuemin", "40");
      await expect(handle).toHaveAttribute("aria-valuenow", "40");

      // Empty draft (40px): round-trip drag up 3px -> back, reverse out-of-bounds,
      // Escape cancel, genuine drag up 80px -> 120px, and double-click recovery!
      const readDragSnapshot = () =>
        page.evaluate(() => {
          const t = document.querySelector(".room-composer-dock textarea");
          const h = document.querySelector(
            '[data-testid="composer-resize-handle"]',
          );
          return {
            max: h?.getAttribute("aria-valuemax"),
            min: h?.getAttribute("aria-valuemin"),
            now: h?.getAttribute("aria-valuenow"),
            stored: window.localStorage.getItem(
              "lingerx.chat-ux.composer-height.v1",
            ),
            taH: t ? Math.round(t.getBoundingClientRect().height) : 0,
          };
        });
      const dragHandleSteps = async (deltasY, { escape = false } = {}) => {
        const hb = await handle.boundingBox();
        const cx = Math.round(hb.x + hb.width / 2);
        const sy = Math.round(hb.y + hb.height / 2);
        await page.mouse.move(cx, sy);
        await page.mouse.down();
        for (const dy of deltasY) {
          await page.mouse.move(cx, sy + dy, { steps: 4 });
          await page.waitForTimeout(50);
        }
        if (escape) {
          await page.keyboard.press("Escape");
        }
        await page.mouse.up();
        await page.waitForTimeout(120);
      };

      await dragHandleSteps([-3, 0]);
      assert.deepEqual(await readDragSnapshot(), {
        max: "440",
        min: "40",
        now: "40",
        stored: null,
        taH: 40,
      });
      await dragHandleSteps([-3, 20]);
      assert.equal((await readDragSnapshot()).stored, null);
      await dragHandleSteps([-20], { escape: true });
      assert.equal((await readDragSnapshot()).stored, null);
      await dragHandleSteps([-80]);
      assert.equal((await readDragSnapshot()).stored, "120");
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(handle).toBeVisible({ timeout: 10_000 });
      assert.equal((await readDragSnapshot()).stored, "120");
      assert.equal((await readDragSnapshot()).taH, 120);
      await handle.dblclick();
      await expect(handle).toHaveAttribute("aria-valuenow", "40");

      // Long auto draft across 520, 620, 680, 1000: ARIA matches real height & ArrowUp NEVER shrinks!
      const veryLong = Array.from(
        { length: 28 },
        (_, i) => `Line ${i + 1}: auto long draft resize ARIA check`,
      ).join("\n");
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill(veryLong);
      await page.waitForTimeout(300);

      // 1280x620 long auto (400px): down 59 -> 60 -> back to start, reverse up +20, Escape, then real drag to 300!
      await page.setViewportSize({ height: 620, width: 1280 });
      await page.waitForTimeout(300);
      await dragHandleSteps([59, 60, 0]);
      assert.deepEqual(await readDragSnapshot(), {
        max: "400",
        min: "72",
        now: "400",
        stored: null,
        taH: 400,
      });
      await dragHandleSteps([60, -20]);
      assert.equal((await readDragSnapshot()).stored, null);
      await dragHandleSteps([60], { escape: true });
      assert.equal((await readDragSnapshot()).stored, null);
      await dragHandleSteps([100]);
      assert.equal((await readDragSnapshot()).stored, "300");
      await handle.dblclick();
      await page.waitForTimeout(150);

      for (const vh of [520, 620, 680, 1000]) {
        await page.setViewportSize({ height: vh, width: 1280 });
        await page.waitForTimeout(300);
        const before = await page.evaluate(() => {
          const t = document.querySelector(".room-composer-dock textarea");
          const h = document.querySelector(
            '[data-testid="composer-resize-handle"]',
          );
          return {
            max: Number(h?.getAttribute("aria-valuemax")),
            min: Number(h?.getAttribute("aria-valuemin")),
            now: Number(h?.getAttribute("aria-valuenow")),
            taH: t ? Math.round(t.getBoundingClientRect().height) : 0,
          };
        });
        assert.equal(
          before.now,
          before.taH,
          `R9-Item4/1280x${vh}: aria-valuenow (${before.now}) must match real taHeight (${before.taH})`,
        );
        assert.ok(
          before.min <= before.now && before.now <= before.max,
          `R9-Item4/1280x${vh}: ARIA bounds violated (${JSON.stringify(before)})`,
        );

        await handle.focus();
        await page.keyboard.press("ArrowUp");
        await page.waitForTimeout(150);
        const afterUp = await page.evaluate(() => {
          const t = document.querySelector(".room-composer-dock textarea");
          return t ? Math.round(t.getBoundingClientRect().height) : 0;
        });
        assert.ok(
          afterUp >= before.taH,
          `R9-Item4/1280x${vh}: ArrowUp shrank editor (${before.taH} -> ${afterUp})`,
        );
        await handle.dblclick();
        await page.waitForTimeout(150);
      }

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      await context.close();
    }
  }

  // 13. R11: 503 upload-failure layout & Jump-to-Latest reachability regression.
  //     Proves in the FAILED state (before retry!) via real filechooser, center
  //     elementFromPoint, and natural mouse click that Jump-to-Latest never opens
  //     the sidebar and scrolls to <= 1px from bottom, error details stay
  //     accessible & keyboard-operable, retry/remove recover cleanly, and 420x340
  //     + no-notice controls keep standard full alert presentation.
  const LONG_SYNTH_503_ERROR =
    "Synthetic offline: upstream attachment object storage gateway timed out while validating multipart payload across multiple lines";

  const probeUploadFailureState = (page) =>
    page.evaluate(() => {
      const inspectEl = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        let left = Math.max(0, r.left);
        let top = Math.max(0, r.top);
        let right = Math.min(window.innerWidth, r.right);
        let bottom = Math.min(window.innerHeight, r.bottom);
        let cur = el.parentElement;
        while (cur) {
          const st = getComputedStyle(cur);
          if (/(hidden|clip|auto|scroll)/.test(st.overflowX)) {
            const pr = cur.getBoundingClientRect();
            left = Math.max(left, pr.left);
            right = Math.min(right, pr.right);
          }
          if (/(hidden|clip|auto|scroll)/.test(st.overflowY)) {
            const pr = cur.getBoundingClientRect();
            top = Math.max(top, pr.top);
            bottom = Math.min(bottom, pr.bottom);
          }
          cur = cur.parentElement;
        }
        const visW = Math.max(0, right - left);
        const visH = Math.max(0, bottom - top);
        const area = Math.max(0, r.width) * Math.max(0, r.height);
        const cx = Math.round(left + visW / 2);
        const cy = Math.round(top + visH / 2);
        const hit =
          visW > 0 && visH > 0 ? document.elementFromPoint(cx, cy) : null;
        return {
          cx,
          cy,
          h: Math.round(r.height * 10) / 10,
          hitLabel:
            hit?.closest("button")?.getAttribute("aria-label") ??
            hit?.tagName ??
            null,
          hitsSelf: Boolean(hit && (hit === el || el.contains(hit))),
          top: Math.round(r.top * 10) / 10,
          visFrac: area > 0 ? Number(((visW * visH) / area).toFixed(4)) : 0,
        };
      };
      const tl = document.querySelector(".room-timeline");
      const header = document.querySelector(".room-header");
      const ta = document.querySelector(".room-composer-dock textarea");
      const taCs = ta ? getComputedStyle(ta) : null;
      const alertEl = document.querySelector(
        '.message-composer-box [data-composer-attachment-error="true"]',
      );
      const failedChip = document.querySelector(
        '.message-composer-box [data-attachment-failed="true"]',
      );
      const retryBtn = failedChip?.querySelector("button") ?? null;
      const removeBtn = failedChip
        ? (Array.from(failedChip.querySelectorAll("button")).at(-1) ?? null)
        : null;
      const sidebarOpen = Boolean(
        document.querySelector(
          '.panel-sidebar[data-open="true"], .room-list-drawer, [role="dialog"]',
        ),
      );
      return {
        alertHeight: alertEl
          ? Math.round(alertEl.getBoundingClientRect().height * 10) / 10
          : 0,
        alertMode: alertEl?.getAttribute("data-compact-error-mode") ?? null,
        alertText: alertEl?.textContent?.trim() ?? null,
        bannerVisible: Boolean(
          document.querySelector('[data-testid="another-me-arrived-banner"]'),
        ),
        headerBottom: header
          ? Math.round(header.getBoundingClientRect().bottom * 10) / 10
          : 0,
        jump: inspectEl(document.querySelector("button[data-agent-working]")),
        removeBtn: inspectEl(removeBtn),
        retryBtn: inspectEl(retryBtn),
        retryDescribedBy: retryBtn?.getAttribute("aria-describedby") ?? null,
        retryTitle: retryBtn?.getAttribute("title") ?? null,
        sidebarOpen,
        taHeight: ta
          ? Math.round(ta.getBoundingClientRect().height * 10) / 10
          : 0,
        taLineHeight: taCs ? Number.parseFloat(taCs.lineHeight) || 20 : 20,
        taValue: ta?.value ?? "",
        timelineDist: tl
          ? Math.round(
              Math.abs(tl.scrollHeight - tl.clientHeight - tl.scrollTop),
            )
          : 9999,
        timelineHeight: tl
          ? Math.round(tl.getBoundingClientRect().height * 10) / 10
          : 0,
      };
    });

  const selectFileViaRealChooser = async (page, interfaceMode, name, buf) => {
    if (interfaceMode === "simple") {
      await page
        .locator('.room-composer-dock button[aria-haspopup="menu"]')
        .first()
        .click();
      await page.waitForTimeout(120);
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.locator('[role="menuitem"]').first().click(),
      ]);
      await chooser.setFiles({ buffer: buf, mimeType: "image/png", name });
    } else {
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.locator(".composer-attach-button").first().click(),
      ]);
      await chooser.setFiles({ buffer: buf, mimeType: "image/png", name });
    }
  };

  const runUploadFailureScenario = async ({
    arrivalCount,
    desktopChrome = false,
    errorMessage = "Synthetic offline",
    expectStandardAlert = false,
    height = 300,
    interfaceMode = "simple",
    label,
    notificationPosition = "top-right",
    replaceTwoToOneToTwo = false,
    verifyRetryAndRemove = false,
  }) => {
    backend.resetBaseline();
    backend.setUploadFailure(null);
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      desktopChrome,
      interfaceMode,
      notificationPosition,
      viewport: { height, width: 420 },
    });
    try {
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill("x");

      if (replaceTwoToOneToTwo) {
        const fileInput = page
          .locator('.room-composer-dock input[type="file"]')
          .first();
        await fileInput.setInputFiles([
          {
            buffer: SYNTH_RECT_PNG_BUFFER,
            mimeType: "image/png",
            name: `synth-${label}-keep.png`,
          },
          {
            buffer: SYNTH_RECT_PNG_ALT_BUFFER,
            mimeType: "image/png",
            name: `synth-${label}-drop.png`,
          },
        ]);
        await expect(
          page.locator('.message-composer-box [role="region"] img'),
        ).toHaveCount(2, { timeout: 10_000 });
      }

      await page.evaluate(() => {
        const tl = document.querySelector(".room-timeline");
        if (tl) {
          tl.scrollTop = 0;
          tl.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
      });
      await expect(page.locator("button[data-agent-working]")).toBeVisible({
        timeout: 5_000,
      });

      if (arrivalCount > 0) {
        backend.pushArrivals(`r11-${label}`, arrivalCount);
        await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible(
          { timeout: 10_000 },
        );
        await page.waitForTimeout(250);
      }

      if (replaceTwoToOneToTwo) {
        const secondItem = page
          .locator('.message-composer-box [role="region"] > div')
          .nth(1);
        await secondItem.hover();
        await page.waitForTimeout(120);
        const rmBox = await secondItem.locator("button").last().boundingBox();
        await page.mouse.click(
          rmBox.x + rmBox.width / 2,
          rmBox.y + rmBox.height / 2,
        );
        await expect(
          page.locator('.message-composer-box [role="region"] img'),
        ).toHaveCount(1, { timeout: 5_000 });
        await page.waitForTimeout(150);
      }

      // Trigger real 503 failure via real filechooser!
      backend.setUploadFailure(errorMessage);
      await selectFileViaRealChooser(
        page,
        interfaceMode,
        "synth-503.png",
        SYNTH_RECT_PNG_REPLACEMENT_BUFFER,
      );
      await expect(
        page.locator('.message-composer-box [data-attachment-failed="true"]'),
      ).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(350);

      // Verify FAILED STATE geometry, accessible error, & natural click on Jump-to-Latest BEFORE retry!
      const failed = await probeUploadFailureState(page);
      assert.ok(
        failed.timelineHeight >= 48,
        `${label}: timeline crushed in 503 failed state (${JSON.stringify(failed)})`,
      );
      assert.ok(
        failed.taHeight >= failed.taLineHeight,
        `${label}: textarea shorter than one line (${failed.taHeight} < ${failed.taLineHeight})`,
      );
      assert.equal(failed.taValue, "x", `${label}: draft text lost`);
      assert.equal(
        failed.bannerVisible,
        arrivalCount > 0,
        `${label}: notification visibility drifted`,
      );
      assert.ok(
        failed.alertText?.includes(errorMessage),
        `${label}: full error detail missing from role=alert (${failed.alertText})`,
      );
      assert.ok(
        failed.retryDescribedBy && failed.retryTitle?.includes(errorMessage),
        `${label}: failed chip missing accessible error linkage`,
      );
      assert.equal(
        failed.retryBtn?.visFrac,
        1,
        `${label}: retry button clipped (${JSON.stringify(failed.retryBtn)})`,
      );
      assert.equal(
        failed.retryBtn?.hitsSelf,
        true,
        `${label}: retry button occluded`,
      );
      assert.equal(
        failed.removeBtn?.visFrac,
        1,
        `${label}: remove button clipped (${JSON.stringify(failed.removeBtn)})`,
      );
      assert.equal(
        failed.removeBtn?.hitsSelf,
        true,
        `${label}: remove button occluded`,
      );
      if (expectStandardAlert) {
        assert.equal(
          failed.alertMode,
          null,
          `${label}: normal control should keep standard alert banner (${JSON.stringify(failed)})`,
        );
        assert.ok(
          failed.alertHeight >= 28,
          `${label}: standard alert height unexpectedly collapsed (${failed.alertHeight})`,
        );
      }
      assert.ok(
        failed.jump &&
          failed.jump.visFrac === 1 &&
          failed.jump.hitsSelf === true &&
          failed.jump.top >= failed.headerBottom,
        `${label}: Jump-to-Latest occluded in failed state (${JSON.stringify(failed)})`,
      );

      // Natural pointer click on Jump-to-Latest center in FAILED state:
      // MUST NOT open sidebar and MUST jump timeline to <= 1px from bottom!
      await page.mouse.click(failed.jump.cx, failed.jump.cy);
      await expect(page.locator("button[data-agent-working]")).toBeHidden({
        timeout: 5_000,
      });
      await expect
        .poll(async () => (await probeUploadFailureState(page)).timelineDist, {
          timeout: 5_000,
        })
        .toBeLessThanOrEqual(1);
      assert.equal(
        (await probeUploadFailureState(page)).sidebarOpen,
        false,
        `${label}: Jump-to-Latest click mistakenly opened sidebar!`,
      );

      // Verify keyboard Retry recovery (503 -> 201) & Remove recovery!
      if (verifyRetryAndRemove) {
        backend.setUploadFailure(null);
        const retryLocator = page
          .locator(
            '.message-composer-box [data-attachment-failed="true"] button',
          )
          .first();
        await retryLocator.focus();
        await page.keyboard.press("Enter");
        const expectedImgCount = replaceTwoToOneToTwo ? 2 : 1;
        await expect(
          page.locator('.message-composer-box [role="region"] img'),
        ).toHaveCount(expectedImgCount, { timeout: 10_000 });
        await expect(
          page.locator(
            '.message-composer-box [data-composer-attachment-error="true"]',
          ),
        ).toHaveCount(0, { timeout: 5_000 });

        // Re-trigger 503 and verify Remove recovers cleanly
        backend.setUploadFailure(errorMessage);
        await selectFileViaRealChooser(
          page,
          interfaceMode,
          "synth-503-remove.png",
          SYNTH_RECT_PNG_BUFFER,
        );
        await expect(
          page.locator('.message-composer-box [data-attachment-failed="true"]'),
        ).toBeVisible({ timeout: 10_000 });
        const rmState = await probeUploadFailureState(page);
        assert.equal(
          rmState.removeBtn?.hitsSelf,
          true,
          `${label}: re-failed chip remove button not reachable (${JSON.stringify(rmState.removeBtn)})`,
        );
        await page.mouse.click(rmState.removeBtn.cx, rmState.removeBtn.cy);
        await expect(
          page.locator('.message-composer-box [data-attachment-failed="true"]'),
        ).toHaveCount(0, { timeout: 5_000 });
        await expect(
          page.locator(
            '.message-composer-box [data-composer-attachment-error="true"]',
          ),
        ).toHaveCount(0, { timeout: 5_000 });
      } else {
        // Remove failed chip cleanly in every matrix combo
        const rmState = await probeUploadFailureState(page);
        assert.equal(
          rmState.removeBtn?.hitsSelf,
          true,
          `${label}: re-failed chip remove button not reachable (${JSON.stringify(rmState.removeBtn)})`,
        );
        await page.mouse.click(rmState.removeBtn.cx, rmState.removeBtn.cy);
        await expect(
          page.locator('.message-composer-box [data-attachment-failed="true"]'),
        ).toHaveCount(0, { timeout: 5_000 });
      }

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      backend.setUploadFailure(null);
      await context.close();
    }
  };

  // Full 24-combination matrix ({300, 305} x {1, 3} x {simple, expert} x {web-top, desktop-bottom, user-bottom})
  // in 6 fast browser contexts, proving >= 50px timeline, failed-state Jump-to-Latest <= 1px without opening sidebar,
  // draft preservation, Retry recovery (503 -> 201), Remove recovery, and Send recovery (POST /messages).
  for (const combo of [
    {
      desktopChrome: false,
      interfaceMode: "simple",
      label: "simple-web-top",
      notificationPosition: "top-right",
    },
    {
      desktopChrome: "inset",
      interfaceMode: "simple",
      label: "simple-desktop-bottom",
      notificationPosition: "top-right",
    },
    {
      desktopChrome: false,
      interfaceMode: "simple",
      label: "simple-user-bottom",
      notificationPosition: "bottom",
    },
    {
      desktopChrome: false,
      interfaceMode: "expert",
      label: "expert-web-top",
      notificationPosition: "top-right",
    },
    {
      desktopChrome: "inset",
      interfaceMode: "expert",
      label: "expert-desktop-bottom",
      notificationPosition: "top-right",
    },
    {
      desktopChrome: false,
      interfaceMode: "expert",
      label: "expert-user-bottom",
      notificationPosition: "bottom",
    },
  ]) {
    backend.resetBaseline();
    backend.resetPosts();
    backend.setUploadFailure(null);
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      desktopChrome: combo.desktopChrome,
      interfaceMode: combo.interfaceMode,
      notificationPosition: combo.notificationPosition,
      viewport: { height: 300, width: 420 },
    });
    try {
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill("x");
      backend.pushArrivals(`r12-24-${combo.label}-1`, 1);
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });
      backend.setUploadFailure("Synthetic offline");
      await selectFileViaRealChooser(
        page,
        combo.interfaceMode,
        "synth-503.png",
        SYNTH_RECT_PNG_REPLACEMENT_BUFFER,
      );
      await expect(
        page.locator('.message-composer-box [data-attachment-failed="true"]'),
      ).toHaveCount(1, { timeout: 10_000 });

      for (const alertPhase of [1, 3]) {
        if (alertPhase === 3) {
          backend.pushArrivals(`r12-24-${combo.label}-extra`, 2);
          await page.waitForTimeout(250);
        }
        for (const h of [300, 305]) {
          await page.setViewportSize({ height: h, width: 420 });
          await page.evaluate(() => {
            const tl = document.querySelector(".room-timeline");
            if (tl) {
              tl.scrollTop = 0;
              tl.dispatchEvent(new Event("scroll", { bubbles: true }));
            }
          });
          await expect(page.locator("button[data-agent-working]")).toBeVisible({
            timeout: 5_000,
          });
          await page.waitForTimeout(200);
          const tag = `${combo.label}-${h}-${alertPhase}alerts`;
          const failed = await probeUploadFailureState(page);
          assert.ok(
            failed.timelineHeight >= 50,
            `${tag}: timeline < 50px (${JSON.stringify(failed)})`,
          );
          assert.ok(
            failed.taHeight >= failed.taLineHeight && failed.taValue === "x",
            `${tag}: textarea/draft regressed (${JSON.stringify(failed)})`,
          );
          assert.ok(
            failed.jump &&
              failed.jump.visFrac === 1 &&
              failed.jump.hitsSelf === true &&
              failed.jump.top >= failed.headerBottom,
            `${tag}: Jump-to-Latest occluded (${JSON.stringify(failed)})`,
          );
          await page.mouse.click(failed.jump.cx, failed.jump.cy);
          await expect(page.locator("button[data-agent-working]")).toBeHidden({
            timeout: 5_000,
          });
          await expect
            .poll(
              async () => (await probeUploadFailureState(page)).timelineDist,
              { timeout: 5_000 },
            )
            .toBeLessThanOrEqual(1);
          assert.equal(
            (await probeUploadFailureState(page)).sidebarOpen,
            false,
            `${tag}: Jump-to-Latest click opened sidebar`,
          );
        }
      }

      // Keyboard Retry recovery (503 -> 201), Remove recovery, and real Send recovery (POST /messages)
      backend.setUploadFailure(null);
      const retryBtn = page
        .locator('.message-composer-box [data-attachment-failed="true"] button')
        .first();
      await retryBtn.focus();
      await page.keyboard.press("Enter");
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toHaveCount(1, { timeout: 10_000 });
      await expect(
        page.locator(
          '.message-composer-box [data-composer-attachment-error="true"]',
        ),
      ).toHaveCount(0, { timeout: 5_000 });

      // Remove attachment cleanly via hover + natural click and send draft "x" to prove Send recovers
      const imgItem = page
        .locator('.message-composer-box [role="region"] > div')
        .first();
      await imgItem.hover();
      await page.waitForTimeout(120);
      const rmBox = await imgItem.locator("button").last().boundingBox();
      await page.mouse.click(
        rmBox.x + rmBox.width / 2,
        rmBox.y + rmBox.height / 2,
      );
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toHaveCount(0, { timeout: 5_000 });
      const postsBefore = backend.getPosts().length;
      const sendBtn = page.getByTestId("composer-send-button");
      await expect(sendBtn).toBeEnabled({ timeout: 5_000 });
      await sendBtn.click();
      await expect
        .poll(() => backend.getPosts().length, { timeout: 5_000 })
        .toBe(postsBefore + 1);
      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      backend.setUploadFailure(null);
      await context.close();
    }
  }

  for (const scenario of [
    {
      arrivalCount: 3,
      errorMessage: LONG_SYNTH_503_ERROR,
      height: 300,
      interfaceMode: "simple",
      label: "420x300-simple-web-top-3alerts-long",
      verifyRetryAndRemove: true,
    },
    {
      arrivalCount: 1,
      expectStandardAlert: true,
      height: 340,
      interfaceMode: "simple",
      label: "420x340-simple-web-top-normal-control",
    },
    {
      arrivalCount: 0,
      expectStandardAlert: true,
      height: 300,
      interfaceMode: "simple",
      label: "420x300-simple-no-alert-short-control",
    },
    {
      arrivalCount: 0,
      errorMessage: LONG_SYNTH_503_ERROR,
      height: 300,
      interfaceMode: "simple",
      label: "420x300-simple-no-alert-long",
    },
    {
      arrivalCount: 3,
      height: 300,
      interfaceMode: "simple",
      label: "420x300-simple-web-top-2to1to2-fail",
      replaceTwoToOneToTwo: true,
      verifyRetryAndRemove: true,
    },
  ]) {
    await runUploadFailureScenario(scenario);
  }

  // ---------------------------------------------------------------------------
  // 14. R12 Regressions: Per-item AX descriptions, multi-failure width & focus
  //     horizontal reveal, and alert natural-height re-measurement on text/width
  // ---------------------------------------------------------------------------
  const ZH_RETRY_PREFIX = "\u91cd\u65b0\u4e0a\u4f20";
  const ZH_REMOVE_PREFIX = "\u79fb\u9664";
  const ZH_COLON = "\uff1a";

  const getAxRetryButtons = async (page) => {
    const cdp = await page.context().newCDPSession(page);
    try {
      const { nodes } = await cdp.send("Accessibility.getFullAXTree");
      return nodes
        .filter(
          (n) =>
            n.role?.value === "button" &&
            typeof n.name?.value === "string" &&
            n.name.value.startsWith(ZH_RETRY_PREFIX),
        )
        .map((n) => ({
          description: n.description?.value ?? null,
          name: n.name?.value ?? null,
        }));
    } finally {
      await cdp.detach().catch(() => {});
    }
  };

  const inspectStripControls = (page) =>
    page.evaluate(() => {
      const region = document.querySelector(
        '.message-composer-box [role="region"]',
      );
      const rRect = region?.getBoundingClientRect();
      const inspect = (el) => {
        if (!el) return null;
        const b = el.getBoundingClientRect();
        let left = Math.max(0, b.left);
        let top = Math.max(0, b.top);
        let right = Math.min(window.innerWidth, b.right);
        let bottom = Math.min(window.innerHeight, b.bottom);
        if (rRect && region?.contains(el)) {
          left = Math.max(left, rRect.left);
          top = Math.max(top, rRect.top);
          right = Math.min(right, rRect.right);
          bottom = Math.min(bottom, rRect.bottom);
        }
        const visW = Math.max(0, right - left);
        const visH = Math.max(0, bottom - top);
        const area = Math.max(1, b.width * b.height);
        const cx = Math.round(b.left + b.width / 2);
        const cy = Math.round(b.top + b.height / 2);
        const hit =
          cx >= 0 &&
          cy >= 0 &&
          cx < window.innerWidth &&
          cy < window.innerHeight
            ? document.elementFromPoint(cx, cy)
            : null;
        return {
          ariaLabel: el.getAttribute("aria-label"),
          cx,
          cy,
          hitsSelf: Boolean(hit && (hit === el || el.contains(hit))),
          visFrac: Math.round(((visW * visH) / area) * 10000) / 10000,
        };
      };
      const tl = document.querySelector(".room-timeline");
      return {
        active:
          document.activeElement instanceof HTMLElement
            ? inspect(document.activeElement)
            : null,
        buttons: region
          ? Array.from(region.querySelectorAll("button")).map(inspect)
          : [],
        regionClientWidth: region ? Math.round(region.clientWidth) : 0,
        regionScrollLeft: region ? Math.round(region.scrollLeft) : 0,
        regionScrollWidth: region ? Math.round(region.scrollWidth) : 0,
        timelineScrollTop: tl ? Math.round(tl.scrollTop) : 0,
        windowScrollY: Math.round(window.scrollY),
      };
    });

  // R12-1 (P2-1): Distinct AX descriptions per failed upload, cleared on retry/remove/replace
  {
    backend.resetBaseline();
    backend.setUploadFailure(null);
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      interfaceMode: "simple",
      viewport: { height: 300, width: 420 },
    });
    try {
      await page.locator(".room-composer-dock textarea").first().fill("x");
      backend.pushArrivals("r12-ax", 1);
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });

      backend.setUploadFailure("Offline A");
      await selectFileViaRealChooser(
        page,
        "simple",
        "r1.png",
        SYNTH_RECT_PNG_BUFFER,
      );
      await expect(
        page.locator('.message-composer-box [data-attachment-failed="true"]'),
      ).toHaveCount(1, { timeout: 10_000 });

      backend.setUploadFailure("Quota B");
      await selectFileViaRealChooser(
        page,
        "simple",
        "r2.png",
        SYNTH_RECT_PNG_ALT_BUFFER,
      );
      await expect(
        page.locator('.message-composer-box [data-attachment-failed="true"]'),
      ).toHaveCount(2, { timeout: 10_000 });
      await page.waitForTimeout(250);

      const ax = await getAxRetryButtons(page);
      assert.deepEqual(ax, [
        {
          description: `r1.png${ZH_COLON}Offline A`,
          name: `${ZH_RETRY_PREFIX} r1.png`,
        },
        {
          description: `r2.png${ZH_COLON}Quota B`,
          name: `${ZH_RETRY_PREFIX} r2.png`,
        },
      ]);
      const globalAlert = page.locator(
        '.message-composer-box [data-composer-attachment-error="true"]',
      );
      await expect(globalAlert).toHaveText(`r1.png${ZH_COLON}Offline A`);

      // Retry r1.png to success -> r1 loses failed description, r2 retains Quota B
      backend.setUploadFailure(null);
      await page
        .locator(
          `.message-composer-box button[aria-label="${ZH_RETRY_PREFIX} r1.png"]`,
        )
        .click();
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toHaveCount(1, { timeout: 10_000 });
      assert.deepEqual(await getAxRetryButtons(page), [
        {
          description: `r2.png${ZH_COLON}Quota B`,
          name: `${ZH_RETRY_PREFIX} r2.png`,
        },
      ]);
      await expect(globalAlert).toHaveText(`r2.png${ZH_COLON}Quota B`);

      // Remove r2.png -> zero failed AX descriptions and zero global alert
      await page
        .locator(
          `.message-composer-box button[aria-label="${ZH_REMOVE_PREFIX} r2.png"]`,
        )
        .click();
      assert.deepEqual(await getAxRetryButtons(page), []);
      await expect(globalAlert).toHaveCount(0, { timeout: 5_000 });
      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      backend.setUploadFailure(null);
      await context.close();
    }
  }

  // R12-2 (P2-2): Two ~260-char failures (420x300 Simple & 420x305 Expert) + 2 OK + 1 fail + 3 long failures
  const ERR_260_A =
    "Upload gateway 503 for r1: upstream attachment object storage timed out while verifying multipart checksum across edge relay node alpha-01; retry after transient saturation clears or remove this image to continue drafting immediately without blocking room timeline controls.";
  const ERR_260_B =
    "Upload quota 503 for r2: workspace attachment staging bucket reached burst concurrency limit on edge relay node beta-02; retry once pending multipart chunks settle or remove this attachment to keep keyboard navigation and jump-to-latest operable inside tight viewports.";
  const ERR_260_C =
    "Upload throttled 503 for r3: edge staging node gamma-03 rejected multipart upload due to burst cap; retry after backoff or remove this failed attachment while keeping previous attachments and jump-to-latest reachable without horizontal clipping or focus jumps.";

  for (const cfg of [
    { h: 300, im: "simple", label: "r12-2a-simple-420x300-2long" },
    { h: 305, im: "expert", label: "r12-2b-expert-420x305-2long" },
  ]) {
    backend.resetBaseline();
    backend.setUploadFailure(null);
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      interfaceMode: cfg.im,
      viewport: { height: cfg.h, width: 420 },
    });
    try {
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill("x");
      await page.evaluate(() => {
        const tl = document.querySelector(".room-timeline");
        if (tl) {
          tl.scrollTop = 0;
          tl.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
      });
      backend.pushArrivals(cfg.label, 3);
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });

      backend.setUploadFailure(ERR_260_A);
      await selectFileViaRealChooser(
        page,
        cfg.im,
        "r1.png",
        SYNTH_RECT_PNG_BUFFER,
      );
      backend.setUploadFailure(ERR_260_B);
      await selectFileViaRealChooser(
        page,
        cfg.im,
        "r2.png",
        SYNTH_RECT_PNG_ALT_BUFFER,
      );
      await expect(
        page.locator('.message-composer-box [data-attachment-failed="true"]'),
      ).toHaveCount(2, { timeout: 10_000 });
      await page.waitForTimeout(250);

      const initial = await inspectStripControls(page);
      assert.ok(
        initial.regionScrollWidth <= initial.regionClientWidth,
        `${cfg.label}: 2 failed chips overflowed strip (${initial.regionScrollWidth}/${initial.regionClientWidth})`,
      );
      for (const btn of initial.buttons) {
        assert.equal(
          btn.visFrac,
          1,
          `${cfg.label}: button clipped (${JSON.stringify(btn)})`,
        );
        assert.equal(
          btn.hitsSelf,
          true,
          `${cfg.label}: button occluded (${JSON.stringify(btn)})`,
        );
      }

      // Real Shift+Tab x4 from textarea to r1 Retry & Tab x4 forward -> every control 100% visible, 0 outer scroll
      await ta.focus();
      for (let i = 0; i < 4; i += 1) {
        await page.keyboard.press("Shift+Tab");
        await page.waitForTimeout(60);
        const st = await inspectStripControls(page);
        assert.equal(
          st.active?.visFrac,
          1,
          `${cfg.label}: Shift+Tab #${i + 1} clipped (${JSON.stringify(st.active)})`,
        );
        assert.equal(
          st.active?.hitsSelf,
          true,
          `${cfg.label}: Shift+Tab #${i + 1} occluded (${JSON.stringify(st.active)})`,
        );
        assert.equal(st.timelineScrollTop, initial.timelineScrollTop);
        assert.equal(st.windowScrollY, 0);
      }
      assert.equal(
        (await inspectStripControls(page)).active?.ariaLabel,
        `${ZH_RETRY_PREFIX} r1.png`,
      );

      // Space activates focused r1 Retry (503 -> 201), natural click removes r2
      backend.setUploadFailure(null);
      await page.keyboard.press("Space");
      await expect(
        page.locator('.message-composer-box [role="region"] img'),
      ).toHaveCount(1, { timeout: 10_000 });
      const afterRetry = await inspectStripControls(page);
      const r2Rm = afterRetry.buttons.find(
        (b) => b.ariaLabel === `${ZH_REMOVE_PREFIX} r2.png`,
      );
      assert.equal(r2Rm?.visFrac, 1);
      assert.equal(r2Rm?.hitsSelf, true);
      await page.mouse.click(r2Rm.cx, r2Rm.cy);
      await expect(
        page.locator('.message-composer-box [data-attachment-failed="true"]'),
      ).toHaveCount(0, { timeout: 5_000 });

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      backend.setUploadFailure(null);
      await context.close();
    }
  }

  // R12-2C/2D: Overflowing strips (2 OK + 1 fail AND 3 long failures) -> Shift+Tab & Tab reveal EVERY item cleanly
  for (const overflowKind of ["2ok-1fail", "3long-fail"]) {
    backend.resetBaseline();
    backend.setUploadFailure(null);
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      interfaceMode: "simple",
      viewport: { height: 300, width: 420 },
    });
    try {
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill("x");
      await page.evaluate(() => {
        const tl = document.querySelector(".room-timeline");
        if (tl) {
          tl.scrollTop = 0;
          tl.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
      });
      backend.pushArrivals(`r12-${overflowKind}`, 3);
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });

      if (overflowKind === "2ok-1fail") {
        backend.setUploadFailure(null);
        await selectFileViaRealChooser(
          page,
          "simple",
          "ok1.png",
          SYNTH_RECT_PNG_BUFFER,
        );
        await selectFileViaRealChooser(
          page,
          "simple",
          "ok2.png",
          SYNTH_RECT_PNG_ALT_BUFFER,
        );
        await expect(
          page.locator('.message-composer-box [role="region"] img'),
        ).toHaveCount(2, { timeout: 10_000 });
        backend.setUploadFailure(ERR_260_B);
        await selectFileViaRealChooser(
          page,
          "simple",
          "fail3.png",
          SYNTH_RECT_PNG_REPLACEMENT_BUFFER,
        );
        await expect(
          page.locator('.message-composer-box [data-attachment-failed="true"]'),
        ).toHaveCount(1, { timeout: 10_000 });
      } else {
        backend.setUploadFailure(ERR_260_A);
        await selectFileViaRealChooser(
          page,
          "simple",
          "r1.png",
          SYNTH_RECT_PNG_BUFFER,
        );
        backend.setUploadFailure(ERR_260_B);
        await selectFileViaRealChooser(
          page,
          "simple",
          "r2.png",
          SYNTH_RECT_PNG_ALT_BUFFER,
        );
        backend.setUploadFailure(ERR_260_C);
        await selectFileViaRealChooser(
          page,
          "simple",
          "r3.png",
          SYNTH_RECT_PNG_REPLACEMENT_BUFFER,
        );
        await expect(
          page.locator('.message-composer-box [data-attachment-failed="true"]'),
        ).toHaveCount(3, { timeout: 10_000 });
      }
      await page.waitForTimeout(250);

      const snap = await inspectStripControls(page);
      assert.ok(
        snap.regionScrollWidth > snap.regionClientWidth,
        `${overflowKind}: expected real horizontal overflow`,
      );
      const totalButtons = snap.buttons.length;
      await ta.focus();
      for (let step = 1; step <= totalButtons; step += 1) {
        await page.keyboard.press("Shift+Tab");
        await page.waitForTimeout(60);
        const st = await inspectStripControls(page);
        assert.equal(
          st.active?.visFrac,
          1,
          `${overflowKind}: Shift+Tab #${step} clipped (${JSON.stringify(st.active)})`,
        );
        assert.equal(
          st.active?.hitsSelf,
          true,
          `${overflowKind}: Shift+Tab #${step} occluded (${JSON.stringify(st.active)})`,
        );
        assert.equal(st.timelineScrollTop, snap.timelineScrollTop);
        assert.equal(st.windowScrollY, 0);
      }
      for (let step = 1; step < totalButtons; step += 1) {
        await page.keyboard.press("Tab");
        await page.waitForTimeout(60);
        const st = await inspectStripControls(page);
        assert.equal(
          st.active?.visFrac,
          1,
          `${overflowKind}: Tab #${step} clipped (${JSON.stringify(st.active)})`,
        );
        assert.equal(
          st.active?.hitsSelf,
          true,
          `${overflowKind}: Tab #${step} occluded (${JSON.stringify(st.active)})`,
        );
        assert.equal(st.timelineScrollTop, snap.timelineScrollTop);
        assert.equal(st.windowScrollY, 0);
      }
      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      backend.setUploadFailure(null);
      await context.close();
    }
  }

  // R12-3 (P2-3): Error text change + resize 420x300 -> 420x340 restores 36px banner;
  // 2083-char & unbroken token narrow -> 1280x800 matches direct 1280x800 and shrinks back cleanly.
  {
    backend.resetBaseline();
    backend.setUploadFailure(null);
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      interfaceMode: "simple",
      viewport: { height: 300, width: 420 },
    });
    try {
      await page.locator(".room-composer-dock textarea").first().fill("x");
      await page.evaluate(() => {
        const tl = document.querySelector(".room-timeline");
        if (tl) {
          tl.scrollTop = 0;
          tl.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
      });
      backend.pushArrivals("r12-3a", 3);
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });

      backend.setUploadFailure(`${"Transient server failure. ".repeat(9)}END`);
      await selectFileViaRealChooser(
        page,
        "simple",
        "r1.png",
        SYNTH_RECT_PNG_BUFFER,
      );
      backend.setUploadFailure("Synthetic offline");
      await selectFileViaRealChooser(
        page,
        "simple",
        "r2.png",
        SYNTH_RECT_PNG_ALT_BUFFER,
      );
      await expect(
        page.locator('.message-composer-box [data-attachment-failed="true"]'),
      ).toHaveCount(2, { timeout: 10_000 });

      // Keyboard delete r1.png, then expand to 420x340 -> must restore standard 36px alert banner!
      await page
        .locator(
          `.message-composer-box button[aria-label="${ZH_REMOVE_PREFIX} r1.png"]`,
        )
        .focus();
      await page.keyboard.press("Enter");
      await expect(
        page.locator('.message-composer-box [data-attachment-failed="true"]'),
      ).toHaveCount(1, { timeout: 5_000 });

      await page.setViewportSize({ height: 340, width: 420 });
      await page.waitForTimeout(350);
      const restored = await probeUploadFailureState(page);
      assert.equal(
        restored.alertMode,
        null,
        `r12-3a: standard banner not restored after deleting r1 and resizing to 420x340 (${JSON.stringify(restored)})`,
      );
      assert.ok(
        restored.alertHeight >= 34 && restored.alertHeight <= 40,
        `r12-3a: expected ~36px banner, got ${restored.alertHeight}`,
      );
      assert.ok(restored.timelineHeight >= 50);
      assert.equal(restored.jump?.hitsSelf, true);
      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      backend.setUploadFailure(null);
      await context.close();
    }
  }

  const ERR_2083 =
    `${"Long diagnostic upload payload line explaining upstream gateway saturation and multipart chunk validation failure across relay nodes. ".repeat(16)}TAIL_2083_END`.slice(
      0,
      2083,
    );
  const ERR_UNBROKEN = `UNBROKEN_TOKEN_${"X".repeat(240)}_END`;
  for (const longSpec of [
    { err: ERR_2083, label: "r12-3b-2083chars" },
    { err: ERR_UNBROKEN, label: "r12-3c-unbroken" },
  ]) {
    // Direct 1280x800 baseline
    backend.resetBaseline();
    let directAlertHeight;
    {
      const { context, page, pageErrors } = await openRoom({
        interfaceMode: "simple",
        viewport: { height: 800, width: 1280 },
      });
      try {
        await page.locator(".room-composer-dock textarea").first().fill("x");
        backend.setUploadFailure(longSpec.err);
        await selectFileViaRealChooser(
          page,
          "simple",
          "long.png",
          SYNTH_RECT_PNG_BUFFER,
        );
        await expect(
          page.locator('.message-composer-box [data-attachment-failed="true"]'),
        ).toHaveCount(1, { timeout: 10_000 });
        await page.waitForTimeout(250);
        const st = await probeUploadFailureState(page);
        assert.equal(st.alertMode, null);
        directAlertHeight = st.alertHeight;
        const overflowX = await page.evaluate(() => {
          const el = document.querySelector(
            '.message-composer-box [data-composer-attachment-error="true"]',
          );
          return el ? el.scrollWidth > el.clientWidth + 1 : false;
        });
        assert.equal(
          overflowX,
          false,
          `${longSpec.label}: direct 1280x800 alert overflowed horizontally`,
        );
        assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
      } finally {
        backend.setUploadFailure(null);
        await context.close();
      }
    }

    // Start 420x300 (3 alerts) -> expand 1280x800 -> shrink back 420x300
    backend.resetBaseline();
    {
      const { blockedOutbound, context, page, pageErrors } = await openRoom({
        interfaceMode: "simple",
        viewport: { height: 300, width: 420 },
      });
      try {
        await page.locator(".room-composer-dock textarea").first().fill("x");
        await page.evaluate(() => {
          const tl = document.querySelector(".room-timeline");
          if (tl) {
            tl.scrollTop = 0;
            tl.dispatchEvent(new Event("scroll", { bubbles: true }));
          }
        });
        backend.pushArrivals(longSpec.label, 3);
        await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible(
          { timeout: 10_000 },
        );
        backend.setUploadFailure(longSpec.err);
        await selectFileViaRealChooser(
          page,
          "simple",
          "long.png",
          SYNTH_RECT_PNG_BUFFER,
        );
        await expect(
          page.locator('.message-composer-box [data-attachment-failed="true"]'),
        ).toHaveCount(1, { timeout: 10_000 });
        await page.waitForTimeout(250);
        const narrow = await probeUploadFailureState(page);
        assert.equal(narrow.alertMode, "inline-in-chip");
        assert.ok(narrow.timelineHeight >= 50);
        assert.equal(narrow.jump?.hitsSelf, true);

        await page.setViewportSize({ height: 800, width: 1280 });
        await page.waitForTimeout(350);
        const wide = await probeUploadFailureState(page);
        assert.equal(
          wide.alertMode,
          null,
          `${longSpec.label}: stuck in compact mode after expanding to 1280x800`,
        );
        assert.ok(
          Math.abs(wide.alertHeight - directAlertHeight) <= 1,
          `${longSpec.label}: expanded 1280x800 height ${wide.alertHeight} !== direct ${directAlertHeight}`,
        );

        await page.setViewportSize({ height: 300, width: 420 });
        await page.waitForTimeout(350);
        const shrunk = await probeUploadFailureState(page);
        assert.equal(shrunk.alertMode, "inline-in-chip");
        assert.ok(shrunk.timelineHeight >= 50);
        assert.equal(shrunk.jump?.hitsSelf, true);
        assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
        assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
      } finally {
        backend.setUploadFailure(null);
        await context.close();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 15. R13 Focused-Resize Preservation: 8-case matrix ({Simple, Expert} x
  //     {all3fail, 2ok1fail} x {remove r3, retry r3}) + round-trip wide/narrow,
  //     opposite pre-scrolled direction, manual scroll, and focus-outside control
  // ---------------------------------------------------------------------------
  const selectThreeFilesViaRealChooser = async (page, interfaceMode) => {
    const files = [
      { buffer: SYNTH_RECT_PNG_BUFFER, mimeType: "image/png", name: "r1.png" },
      {
        buffer: SYNTH_RECT_PNG_ALT_BUFFER,
        mimeType: "image/png",
        name: "r2.png",
      },
      {
        buffer: SYNTH_RECT_PNG_REPLACEMENT_BUFFER,
        mimeType: "image/png",
        name: "r3.png",
      },
    ];
    if (interfaceMode === "simple") {
      await page
        .locator('.room-composer-dock button[aria-haspopup="menu"]')
        .first()
        .click();
      await page.waitForTimeout(120);
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.locator('[role="menuitem"]').first().click(),
      ]);
      await chooser.setFiles(files);
    } else {
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.locator(".composer-attach-button").first().click(),
      ]);
      await chooser.setFiles(files);
    }
  };

  const probeR13FocusedChip = (page) =>
    page.evaluate(() => {
      const region = document.querySelector(
        '.message-composer-box [role="region"]',
      );
      const active =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      const chip = active?.closest('[data-attachment-failed="true"]') ?? null;
      const retryBtn = chip?.querySelector("button:first-of-type") ?? null;
      const filenameSpan =
        retryBtn?.querySelector("span:first-of-type") ?? null;

      const visAcrossAncestors = (el) => {
        if (!el) return null;
        const b = el.getBoundingClientRect();
        if (b.width <= 0 || b.height <= 0) {
          return { hitsSelf: false, visFrac: 0 };
        }
        let left = Math.max(0, b.left);
        let top = Math.max(0, b.top);
        let right = Math.min(window.innerWidth, b.right);
        let bottom = Math.min(window.innerHeight, b.bottom);
        let cur = el.parentElement;
        while (cur) {
          const cs = getComputedStyle(cur);
          const clipX = /(auto|scroll|hidden|clip)/.test(cs.overflowX);
          const clipY = /(auto|scroll|hidden|clip)/.test(cs.overflowY);
          if (clipX || clipY) {
            const cr = cur.getBoundingClientRect();
            if (clipX) {
              left = Math.max(left, cr.left);
              right = Math.min(right, cr.right);
            }
            if (clipY) {
              top = Math.max(top, cr.top);
              bottom = Math.min(bottom, cr.bottom);
            }
          }
          cur = cur.parentElement;
        }
        const visW = Math.max(0, right - left);
        const visH = Math.max(0, bottom - top);
        const area = Math.max(1, b.width * b.height);
        const cx = Math.round(b.left + b.width / 2);
        const cy = Math.round(b.top + b.height / 2);
        const hit =
          cx >= 0 &&
          cy >= 0 &&
          cx < window.innerWidth &&
          cy < window.innerHeight
            ? document.elementFromPoint(cx, cy)
            : null;
        return {
          hitsSelf: Boolean(hit && (hit === el || el.contains(hit))),
          visFrac: Math.round(((visW * visH) / area) * 10000) / 10000,
        };
      };

      const tl = document.querySelector(".room-timeline");
      const ta = document.querySelector(".room-composer-dock textarea");
      const tracker = window.__r13FocusTracker;
      return {
        activeAriaLabel: active?.getAttribute("aria-label") ?? null,
        activeSameNode: tracker ? active === tracker.target : null,
        activeVis: visAcrossAncestors(active),
        blurCount: tracker?.blurCount ?? 0,
        chipVis: visAcrossAncestors(chip),
        extraFocusCount: tracker?.extraFocusCount ?? 0,
        filenameText: filenameSpan?.textContent ?? null,
        filenameVis: visAcrossAncestors(filenameSpan),
        regionClientWidth: region ? Math.round(region.clientWidth) : 0,
        regionScrollLeft: region ? Math.round(region.scrollLeft) : 0,
        regionScrollWidth: region ? Math.round(region.scrollWidth) : 0,
        taValue: ta?.value ?? "",
        timelineHeight: tl ? Math.round(tl.getBoundingClientRect().height) : 0,
        timelineScrollTop: tl ? Math.round(tl.scrollTop) : 0,
        windowScrollY: Math.round(window.scrollY),
      };
    });

  const sample120FramesStability = (page) =>
    page.evaluate(
      () =>
        new Promise((resolve) => {
          const region = document.querySelector(
            '.message-composer-box [role="region"]',
          );
          const tl = document.querySelector(".room-timeline");
          const tracker = window.__r13FocusTracker;
          const scrollLefts = [];
          const tlTops = [];
          let activeDrifted = false;
          let frame = 0;
          const step = () => {
            scrollLefts.push(region ? Math.round(region.scrollLeft) : 0);
            tlTops.push(tl ? Math.round(tl.scrollTop) : 0);
            if (tracker && document.activeElement !== tracker.target) {
              activeDrifted = true;
            }
            frame += 1;
            if (frame >= 120) {
              resolve({
                activeDrifted,
                frameCount: frame,
                scrollLeftSpread:
                  Math.max(...scrollLefts) - Math.min(...scrollLefts),
                tlScrollTopSpread: Math.max(...tlTops) - Math.min(...tlTops),
              });
              return;
            }
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }),
    );

  // 8-case matrix: {simple (420x300), expert (420x305)} x {all3fail, 2ok1fail} x {remove r3, retry r3}
  let r13CaseIndex = 0;
  for (const mode of ["simple", "expert"]) {
    const narrowHeight = mode === "simple" ? 300 : 305;
    for (const combo of ["all3fail", "2ok1fail"]) {
      for (const action of ["remove", "retry"]) {
        r13CaseIndex += 1;
        const tag = `r13-${mode}-${combo}-${action}`;
        const activateKey = r13CaseIndex % 2 === 0 ? "Enter" : "Space";
        backend.resetBaseline();
        backend.setUploadFailure((filename) => {
          if (combo === "all3fail") {
            if (filename === "r1.png") return ERR_260_A;
            if (filename === "r2.png") return ERR_260_B;
            return ERR_260_C;
          }
          return filename === "r3.png" ? ERR_260_C : null;
        });

        const { blockedOutbound, context, page, pageErrors } = await openRoom({
          interfaceMode: mode,
          viewport: { height: 800, width: 1280 },
        });
        try {
          const ta = page.locator(".room-composer-dock textarea").first();
          await ta.fill("x");
          await page.evaluate(() => {
            const tl = document.querySelector(".room-timeline");
            if (tl) {
              tl.scrollTop = 0;
              tl.dispatchEvent(new Event("scroll", { bubbles: true }));
            }
          });
          await expect(page.locator("button[data-agent-working]")).toBeVisible({
            timeout: 5_000,
          });
          backend.pushArrivals(tag, 3);
          await expect(
            page.getByTestId("another-me-arrived-banner"),
          ).toBeVisible({ timeout: 10_000 });

          await selectThreeFilesViaRealChooser(page, mode);
          const expectedFailedBefore = combo === "all3fail" ? 3 : 1;
          await expect(
            page.locator(
              '.message-composer-box [data-attachment-failed="true"]',
            ),
          ).toHaveCount(expectedFailedBefore, { timeout: 10_000 });
          if (combo === "2ok1fail") {
            await expect(
              page.locator('.message-composer-box [role="region"] img'),
            ).toHaveCount(2, { timeout: 10_000 });
          }
          await page.waitForTimeout(250);

          // Click textarea, then Shift+Tab x1 (remove r3) or x2 (retry r3)
          await ta.click();
          const shiftTabs = action === "remove" ? 1 : 2;
          for (let s = 0; s < shiftTabs; s += 1) {
            await page.keyboard.press("Shift+Tab");
            await page.waitForTimeout(60);
          }

          const expectedAria =
            action === "remove"
              ? `${ZH_REMOVE_PREFIX} r3.png`
              : `${ZH_RETRY_PREFIX} r3.png`;

          // Record exact focused DOM node + blur/focusin counters BEFORE resize
          await page.evaluate(() => {
            const region = document.querySelector(
              '.message-composer-box [role="region"]',
            );
            const target = document.activeElement;
            const tracker = {
              blurCount: 0,
              extraFocusCount: 0,
              target,
            };
            target?.addEventListener("blur", () => {
              tracker.blurCount += 1;
            });
            region?.addEventListener("focusin", () => {
              tracker.extraFocusCount += 1;
            });
            window.__r13FocusTracker = tracker;
          });

          const before = await probeR13FocusedChip(page);
          assert.equal(
            before.activeAriaLabel,
            expectedAria,
            `${tag}: pre-focus`,
          );
          assert.equal(before.activeVis?.visFrac, 1, `${tag}: pre-activeVis`);
          assert.equal(before.filenameVis?.visFrac, 1, `${tag}: pre-fileVis`);

          // Directly shrink viewport with ZERO Tab/mouse/extra focus calls
          await page.setViewportSize({ height: narrowHeight, width: 420 });
          await page.waitForTimeout(300);

          const after = await probeR13FocusedChip(page);
          assert.equal(
            after.activeSameNode,
            true,
            `${tag}: focus node drifted`,
          );
          assert.equal(
            after.activeAriaLabel,
            expectedAria,
            `${tag}: aria drifted`,
          );
          assert.equal(after.blurCount, 0, `${tag}: unexpected blur on resize`);
          assert.equal(
            after.extraFocusCount,
            0,
            `${tag}: unexpected focusin on resize`,
          );
          assert.equal(
            after.activeVis?.visFrac,
            1,
            `${tag}: focused button clipped (${JSON.stringify(after)})`,
          );
          assert.equal(
            after.activeVis?.hitsSelf,
            true,
            `${tag}: focused button occluded (${JSON.stringify(after)})`,
          );
          assert.equal(
            after.filenameVis?.visFrac,
            1,
            `${tag}: filename clipped (${JSON.stringify(after)})`,
          );
          assert.equal(
            after.filenameVis?.hitsSelf,
            true,
            `${tag}: filename occluded (${JSON.stringify(after)})`,
          );
          assert.equal(after.chipVis?.visFrac, 1, `${tag}: chip clipped`);
          assert.ok(
            after.regionScrollLeft > 0,
            `${tag}: expected minimal scrollLeft > 0`,
          );
          assert.equal(after.taValue, "x", `${tag}: draft changed`);
          assert.equal(after.windowScrollY, 0, `${tag}: window scrolled`);
          assert.ok(after.timelineHeight >= 50, `${tag}: timeline < 50px`);

          // Confirm 120-frame stability with zero oscillation or outer jump
          const stab = await sample120FramesStability(page);
          assert.equal(stab.frameCount, 120);
          assert.equal(
            stab.activeDrifted,
            false,
            `${tag}: focus drifted in 120f`,
          );
          assert.equal(
            stab.scrollLeftSpread,
            0,
            `${tag}: scrollLeft oscillated`,
          );
          assert.equal(
            stab.tlScrollTopSpread,
            0,
            `${tag}: timeline scrolled in 120f`,
          );

          // Only AFTER r3 is confirmed visible & stable, activate with real Space/Enter!
          if (action === "remove") {
            await page.keyboard.press(activateKey);
            await expect(
              page.locator(
                `.message-composer-box button[aria-label="${ZH_REMOVE_PREFIX} r3.png"]`,
              ),
            ).toHaveCount(0, { timeout: 5_000 });
            if (combo === "all3fail") {
              await expect(
                page.locator(
                  '.message-composer-box [data-attachment-failed="true"]',
                ),
              ).toHaveCount(2, { timeout: 5_000 });
            } else {
              await expect(
                page.locator('.message-composer-box [role="region"] img'),
              ).toHaveCount(2, { timeout: 5_000 });
              await expect(
                page.locator(
                  '.message-composer-box [data-attachment-failed="true"]',
                ),
              ).toHaveCount(0, { timeout: 5_000 });
            }
          } else {
            backend.setUploadFailure((filename) =>
              filename === "r3.png" ? null : ERR_260_A,
            );
            await page.keyboard.press(activateKey);
            const expectedImgsAfter = combo === "all3fail" ? 1 : 3;
            await expect(
              page.locator('.message-composer-box [role="region"] img'),
            ).toHaveCount(expectedImgsAfter, { timeout: 10_000 });
            const expectedFailedAfter = combo === "all3fail" ? 2 : 0;
            await expect(
              page.locator(
                '.message-composer-box [data-attachment-failed="true"]',
              ),
            ).toHaveCount(expectedFailedAfter, { timeout: 5_000 });
          }
          assert.equal(
            await ta.inputValue(),
            "x",
            `${tag}: draft lost after action`,
          );
          assert.deepEqual(
            blockedOutbound,
            [],
            "Zero outbound network requests",
          );
          assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
        } finally {
          backend.setUploadFailure(null);
          await context.close();
        }
      }
    }
  }

  // R13 Controls: (a) wide->narrow->wide->narrow round-trip + manual scroll at fixed width,
  // (b) opposite pre-scrolled direction (r1 focused, pre-scrolled right -> resize scrolls left),
  // (c) focus outside strip (textarea) keeps focus & manual scroll intact.
  {
    backend.resetBaseline();
    backend.setUploadFailure((filename) => {
      if (filename === "r1.png") return ERR_260_A;
      if (filename === "r2.png") return ERR_260_B;
      return ERR_260_C;
    });
    const { blockedOutbound, context, page, pageErrors } = await openRoom({
      interfaceMode: "simple",
      viewport: { height: 800, width: 1280 },
    });
    try {
      const ta = page.locator(".room-composer-dock textarea").first();
      await ta.fill("x");
      backend.pushArrivals("r13-controls", 3);
      await expect(page.getByTestId("another-me-arrived-banner")).toBeVisible({
        timeout: 10_000,
      });
      await selectThreeFilesViaRealChooser(page, "simple");
      await expect(
        page.locator('.message-composer-box [data-attachment-failed="true"]'),
      ).toHaveCount(3, { timeout: 10_000 });
      await page.waitForTimeout(250);

      // (a) Round-trip 1280x800 -> 420x300 -> 1280x800 -> 420x300 keeping focus on r3 Remove
      await ta.click();
      await page.keyboard.press("Shift+Tab");
      await page.setViewportSize({ height: 300, width: 420 });
      await page.waitForTimeout(250);
      assert.equal((await probeR13FocusedChip(page)).activeVis?.visFrac, 1);

      // Manual scroll at fixed 420x300 stays preserved
      await page.evaluate(() => {
        const region = document.querySelector(
          '.message-composer-box [role="region"]',
        );
        if (region) region.scrollLeft = 0;
      });
      await page.waitForTimeout(200);
      assert.equal((await probeR13FocusedChip(page)).regionScrollLeft, 0);

      // Widen -> narrow again re-reveals r3 cleanly
      await page.setViewportSize({ height: 800, width: 1280 });
      await page.waitForTimeout(250);
      await page.setViewportSize({ height: 300, width: 420 });
      await page.waitForTimeout(250);
      const afterRoundTrip = await probeR13FocusedChip(page);
      assert.equal(
        afterRoundTrip.activeAriaLabel,
        `${ZH_REMOVE_PREFIX} r3.png`,
      );
      assert.equal(afterRoundTrip.activeVis?.visFrac, 1);
      assert.equal(afterRoundTrip.filenameVis?.visFrac, 1);
      assert.equal(afterRoundTrip.activeVis?.hitsSelf, true);

      // (b) Opposite pre-scrolled direction: focus r1 Retry, manually scroll far right, then resize 420x300 -> 440x300 -> 420x300
      for (let s = 0; s < 5; s += 1) {
        await page.keyboard.press("Shift+Tab");
        await page.waitForTimeout(50);
      }
      assert.equal(
        (await probeR13FocusedChip(page)).activeAriaLabel,
        `${ZH_RETRY_PREFIX} r1.png`,
      );
      await page.evaluate(() => {
        const region = document.querySelector(
          '.message-composer-box [role="region"]',
        );
        if (region) region.scrollLeft = region.scrollWidth;
      });
      await page.setViewportSize({ height: 300, width: 440 });
      await page.waitForTimeout(250);
      const oppAfter = await probeR13FocusedChip(page);
      assert.equal(oppAfter.activeAriaLabel, `${ZH_RETRY_PREFIX} r1.png`);
      assert.equal(oppAfter.regionScrollLeft, 0);
      assert.equal(oppAfter.activeVis?.visFrac, 1);
      assert.equal(oppAfter.filenameVis?.visFrac, 1);
      assert.equal(oppAfter.activeVis?.hitsSelf, true);

      // (c) Focus outside strip (textarea): manual scrollLeft stays untouched across 440x300 -> 420x300 and focus stays in textarea
      await ta.focus();
      await page.evaluate(() => {
        const region = document.querySelector(
          '.message-composer-box [role="region"]',
        );
        if (region) region.scrollLeft = 40;
      });
      await page.setViewportSize({ height: 300, width: 420 });
      await page.waitForTimeout(250);
      const outside = await page.evaluate(() => {
        const region = document.querySelector(
          '.message-composer-box [role="region"]',
        );
        const taEl = document.querySelector(".room-composer-dock textarea");
        return {
          focusInTa: document.activeElement === taEl,
          scrollLeft: region ? Math.round(region.scrollLeft) : -1,
        };
      });
      assert.equal(outside.focusInTa, true);
      assert.equal(outside.scrollLeft, 40);

      assert.deepEqual(blockedOutbound, [], "Zero outbound network requests");
      assert.deepEqual(pageErrors, [], "Zero uncaught page errors");
    } finally {
      backend.setUploadFailure(null);
      await context.close();
    }
  }
});

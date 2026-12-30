import { describe } from "@e2e-dev/web";
import { expect } from "e2e";

import { test } from "./fixtures.ts";
import {
  MOCK_ANOTHER_ME_ROOM_ID,
  MOCK_DESIGN_ROOM_ID,
  MOCK_PRIMARY_ROOM_ID,
  MOCK_TENANT_ID,
  type MockTeamHub,
  type RecordedRequest,
} from "./support/mock-teamhub.ts";

interface RoomDeliveryDiagnostics {
  readonly alertTexts: readonly string[];
  readonly allMatchingArticleCount: number;
  readonly persistedMatchingArticleCount: number;
  readonly persistedRoomMessageCount: number;
  readonly postCount: number;
  readonly postIdempotencyKeys: readonly string[];
  readonly recentRequests: readonly string[];
}

function headerValue(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

const MISSING_IDEMPOTENCY_KEY = "<missing>";

function expectSingleNonEmptyIdempotencyKey(
  keys: readonly string[],
  expectedPostCount: number,
  context: string,
) {
  expect(keys.length, context).toBe(expectedPostCount);
  for (const key of keys) {
    expect(key, context).not.toBe(MISSING_IDEMPOTENCY_KEY);
    expect(key.trim().length, context).toBeGreaterThan(0);
  }
  expect(new Set(keys).size, context).toBe(1);
}

async function waitForGate<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface DiagnosticBrowser {
  evaluate: <T extends Record<string, unknown>, Arg extends string>(
    fn: (arg: Arg) => T,
    arg: Arg,
  ) => Promise<T>;
}

async function collectRoomDeliveryDiagnostics(
  browser: DiagnosticBrowser,
  teamhub: MockTeamHub,
  roomId: string,
  messageText: string,
): Promise<RoomDeliveryDiagnostics> {
  const dom = await browser.evaluate((needle: string) => {
    const articles = [...document.querySelectorAll("main article")];
    const matching = articles.filter((node) =>
      (node.textContent ?? "").includes(needle),
    );
    const persisted = matching.filter((node) =>
      Boolean(node.getAttribute("data-message-id")),
    );
    const alerts = [...document.querySelectorAll('main [role="alert"]')].map(
      (node) => (node.textContent ?? "").trim(),
    );
    return {
      alertTexts: alerts,
      allMatchingArticleCount: matching.length,
      persistedMatchingArticleCount: persisted.length,
    };
  }, messageText);
  const posts = teamhub.requestsTo(
    "POST",
    new RegExp(`^/v0/rooms/${roomId}/messages$`),
  );
  const persistedRoomMessageCount = (
    teamhub.messagesByRoom.get(roomId) ?? []
  ).filter((msg) => msg.raw_message.includes(messageText)).length;
  return {
    alertTexts: dom.alertTexts as string[],
    allMatchingArticleCount: dom.allMatchingArticleCount as number,
    persistedMatchingArticleCount: dom.persistedMatchingArticleCount as number,
    persistedRoomMessageCount,
    postCount: posts.length,
    postIdempotencyKeys: posts.map(
      (req) =>
        headerValue(req.headers, "idempotency-key") ?? MISSING_IDEMPOTENCY_KEY,
    ),
    recentRequests: teamhub.requests
      .slice(-10)
      .map((req: RecordedRequest) => `${req.method} ${req.path}`),
  };
}

async function withRoomDeliveryDiagnostics<T>(
  label: string,
  browser: DiagnosticBrowser,
  teamhub: MockTeamHub,
  roomId: string,
  messageText: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const diag = await collectRoomDeliveryDiagnostics(
      browser,
      teamhub,
      roomId,
      messageText,
    ).catch(() => null);
    const summary = diag ? JSON.stringify(diag) : "<diagnostics unavailable>";
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} failed (${detail}); diagnostics=${summary}`, {
      cause: error,
    });
  }
}

function createRoomDeliveryMonitor(
  browser: DiagnosticBrowser,
  teamhub: MockTeamHub,
  roomId: string,
  messageText: string,
) {
  return {
    collect: () =>
      collectRoomDeliveryDiagnostics(browser, teamhub, roomId, messageText),
    step: <T>(label: string, action: () => Promise<T>) =>
      withRoomDeliveryDiagnostics(
        label,
        browser,
        teamhub,
        roomId,
        messageText,
        action,
      ),
  };
}

describe("rooms and messaging journeys", { tags: ["rooms"] }, () => {
  test("navigates rooms, sends a message, and preserves it across reload", async ({
    app,
    authenticatedTeamhub,
    browser,
    screen,
  }) => {
    const messageText = "Ship verified build to staging";
    const monitor = createRoomDeliveryMonitor(
      browser,
      authenticatedTeamhub,
      MOCK_PRIMARY_ROOM_ID,
      messageText,
    );
    const membersPath = new RegExp(
      `^/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/members$`,
    );

    await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);
    await expect(
      screen.getByText(
        "Release checklist is ready for review before cutting the tag.",
      ),
    ).toBeVisible({ timeout: 10_000 });

    // Switch to another group Room and back.
    await screen.getByRole("link", "Design Critique", { exact: false }).tap();
    await expect(browser).toHaveURL(
      new RegExp(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_DESIGN_ROOM_ID}/chat$`),
    );
    await expect(
      screen.getByText("Updated typography tokens for compact sidebars."),
    ).toBeVisible();

    await screen.getByRole("link", "Release HQ", { exact: false }).tap();
    await expect(browser).toHaveURL(
      new RegExp(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat$`),
    );

    const membersBeforeSend = authenticatedTeamhub.requestsTo(
      "GET",
      membersPath,
    ).length;

    const composer = browser.locator('[aria-label="Message Room"]');
    await composer.tap();
    await composer.pressSequentially(messageText);
    await screen.getByRole("button", "Send message").tap();

    const persistedArticle = browser
      .locator("main article[data-message-id]")
      .getByText(messageText);
    await monitor.step("confirmed persistence pre-reload wait", async () => {
      await expect(persistedArticle).toBeVisible();
      await expect(browser.locator('main [role="alert"]')).toHaveCount(0);
    });

    const membersAfterSend = authenticatedTeamhub.requestsTo(
      "GET",
      membersPath,
    ).length;
    expect(
      membersAfterSend,
      `expected inline supports_membership_review without extra pre-send GET /members (before=${membersBeforeSend}, after=${membersAfterSend})`,
    ).toBe(membersBeforeSend);

    // Reload proves the authoritative persisted message is read back cleanly.
    await browser.reload();
    await monitor.step("confirmed persistence post-reload wait", async () => {
      await expect(persistedArticle).toBeVisible();
      await expect(browser.locator('main [role="alert"]')).toHaveCount(0);
    });

    const diag = await monitor.collect();
    const context = `confirmed persistence diagnostics: ${JSON.stringify(diag)}`;
    expect(diag.postCount, context).toBe(1);
    expectSingleNonEmptyIdempotencyKey(diag.postIdempotencyKeys, 1, context);
    expect(diag.persistedRoomMessageCount, context).toBe(1);
    expect(diag.persistedMatchingArticleCount, context).toBe(1);
    expect(diag.allMatchingArticleCount, context).toBe(1);
    expect(diag.alertTexts, context).toEqual([]);
  });

  test("reconciles an immediate reload in the 2B post-ack window with exactly-once delivery", async ({
    app,
    authenticatedTeamhub,
    browser,
    screen,
  }) => {
    const messageText = "Fast reload 2B receipt check";
    const monitor = createRoomDeliveryMonitor(
      browser,
      authenticatedTeamhub,
      MOCK_PRIMARY_ROOM_ID,
      messageText,
    );
    await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);
    await expect(
      screen.getByText(
        "Release checklist is ready for review before cutting the tag.",
      ),
    ).toBeVisible({ timeout: 10_000 });

    // Freeze post-201 IndexedDB outbox cleanup on this page so reload always
    // lands inside Window 2B (HTTP 201 acknowledged in JS, stale IDB sending
    // row still persisted on disk).
    await browser.evaluate(() => {
      const state = window as unknown as {
        __linger2bHeldCleanup?: boolean;
      };
      state.__linger2bHeldCleanup = false;
      const origPut = IDBObjectStore.prototype.put;
      const origDelete = IDBObjectStore.prototype.delete;
      const origGet = IDBObjectStore.prototype.get;
      const holdTransaction = (store: IDBObjectStore, deadline: number) => {
        const req = origGet.call(store, "__hold_2b_cleanup__");
        req.onsuccess = () => {
          if (Date.now() < deadline) {
            holdTransaction(store, deadline);
          }
        };
        return req;
      };
      IDBObjectStore.prototype.put = function (
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (
          this.name === "message-intents" &&
          typeof value === "object" &&
          value !== null &&
          "confirmedMessageId" in value &&
          Boolean(
            (value as { confirmedMessageId?: unknown }).confirmedMessageId,
          )
        ) {
          state.__linger2bHeldCleanup = true;
          return holdTransaction(
            this,
            Date.now() + 10_000,
          ) as IDBRequest<IDBValidKey>;
        }
        return key === undefined
          ? origPut.call(this, value)
          : origPut.call(this, value, key);
      };
      IDBObjectStore.prototype.delete = function (
        query: IDBValidKey | IDBKeyRange,
      ) {
        if (this.name === "message-intents") {
          state.__linger2bHeldCleanup = true;
          return holdTransaction(
            this,
            Date.now() + 10_000,
          ) as IDBRequest<undefined>;
        }
        return origDelete.call(this, query);
      };
    });

    const composer = browser.locator('[aria-label="Message Room"]');
    await composer.tap();
    await composer.pressSequentially(messageText);
    await screen.getByRole("button", "Send message").tap();

    const persistedArticle = browser
      .locator("main article[data-message-id]")
      .getByText(messageText);
    await monitor.step("2B pre-reload persisted article wait", async () => {
      await expect(persistedArticle).toBeVisible();
    });

    const preReloadStorage = await browser.evaluate((needle: string) => {
      const receiptKeys: string[] = [];
      const rawPayloads: string[] = [];
      for (let index = 0; index < window.sessionStorage.length; index += 1) {
        const key = window.sessionStorage.key(index);
        if (key && key.startsWith("linger.room-delivery-receipts.v1:")) {
          receiptKeys.push(key);
          rawPayloads.push(window.sessionStorage.getItem(key) ?? "");
        }
      }
      const state = window as unknown as {
        __linger2bHeldCleanup?: boolean;
      };
      return {
        containsBodyPii: rawPayloads.some((raw) => raw.includes(needle)),
        heldCleanup: Boolean(state.__linger2bHeldCleanup),
        receiptKeyCount: receiptKeys.length,
      };
    }, messageText);
    expect(
      preReloadStorage.receiptKeyCount,
      `expected synchronous sessionStorage receipt before 2B reload: ${JSON.stringify(preReloadStorage)}`,
    ).toBe(1);
    expect(
      preReloadStorage.containsBodyPii,
      `sessionStorage receipt must never contain message body PII: ${JSON.stringify(preReloadStorage)}`,
    ).toBe(false);
    expect(
      preReloadStorage.heldCleanup,
      `expected IDB cleanup to be held in Window 2B: ${JSON.stringify(preReloadStorage)}`,
    ).toBe(true);

    // Reload immediately inside Window 2B (fresh page has normal IDB).
    await browser.reload();
    await monitor.step("2B post-reload reconciliation wait", async () => {
      await expect(persistedArticle).toBeVisible();
      await expect(browser.locator('main [role="alert"]')).toHaveCount(0);
    });

    const postReloadCleanup = await browser.evaluate(async () => {
      const readOutboxCount = () =>
        new Promise<number>((resolve, reject) => {
          const open = indexedDB.open("linger-room-message-outbox-v1", 2);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction("message-intents", "readonly");
            const req = tx.objectStore("message-intents").count();
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
              const count = req.result;
              db.close();
              resolve(count);
            };
          };
        });
      let outboxCount = await readOutboxCount();
      for (let attempt = 0; attempt < 20 && outboxCount > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        outboxCount = await readOutboxCount();
      }
      let remainingReceiptKeys = 0;
      for (let index = 0; index < window.sessionStorage.length; index += 1) {
        const key = window.sessionStorage.key(index);
        if (key && key.startsWith("linger.room-delivery-receipts.v1:")) {
          remainingReceiptKeys += 1;
        }
      }
      return { outboxCount, remainingReceiptKeys };
    });

    const diag = await monitor.collect();
    const context = `2B reload diagnostics: ${JSON.stringify({ ...diag, ...postReloadCleanup })}`;
    expect(diag.postCount, context).toBe(1);
    expectSingleNonEmptyIdempotencyKey(diag.postIdempotencyKeys, 1, context);
    expect(diag.persistedRoomMessageCount, context).toBe(1);
    expect(diag.persistedMatchingArticleCount, context).toBe(1);
    expect(diag.allMatchingArticleCount, context).toBe(1);
    expect(diag.alertTexts, context).toEqual([]);
    expect(postReloadCleanup.outboxCount, context).toBe(0);
    expect(postReloadCleanup.remainingReceiptKeys, context).toBe(0);
  });

  test("recovers from an immediate reload interrupting an in-flight pre-commit POST without losing the message or duplicating it", async ({
    app,
    authenticatedTeamhub,
    browser,
    screen,
  }) => {
    const messageText = "Immediate reload pre-commit recovery";
    const monitor = createRoomDeliveryMonitor(
      browser,
      authenticatedTeamhub,
      MOCK_PRIMARY_ROOM_ID,
      messageText,
    );
    const messagesPath = new RegExp(
      `^/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages$`,
    );

    let firstPostAttempts = 0;
    let resolveFirstPost!: () => void;
    const firstPostReached = new Promise<void>((resolve) => {
      resolveFirstPost = resolve;
    });
    let releaseFirstPost!: () => void;
    const firstPostReleased = new Promise<void>((resolve) => {
      releaseFirstPost = resolve;
    });

    authenticatedTeamhub.override("POST", messagesPath, async () => {
      firstPostAttempts += 1;
      if (firstPostAttempts === 1) {
        // Abort attempt 1 before server commit when the immediate reload fires.
        resolveFirstPost();
        await firstPostReleased;
        return { abort: true };
      }
      return undefined;
    });

    await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);
    await expect(
      screen.getByText(
        "Release checklist is ready for review before cutting the tag.",
      ),
    ).toBeVisible({ timeout: 10_000 });

    const composer = browser.locator('[aria-label="Message Room"]');
    await composer.tap();
    await composer.pressSequentially(messageText);
    await screen.getByRole("button", "Send message").tap();

    // Never wait for HTTP 201: reload immediately as soon as the optimistic
    // article appears and the pre-commit POST is in flight.
    await monitor.step(
      "pre-commit immediate reload optimistic wait",
      async () => {
        await expect(
          browser.locator("main article").getByText(messageText),
        ).toBeVisible();
        await waitForGate(firstPostReached, "first POST /messages gate");
      },
    );

    await monitor.step("pre-commit immediate reload navigation", async () => {
      const reloading = browser.reload();
      releaseFirstPost();
      await waitForGate(reloading, "pre-commit reload");
    });

    // Cold load must restore a single interrupted row for explicit recovery
    // without duplicating articles or blindly auto-resending on mount.
    const retryButton = browser.locator(
      'main article [role="alert"] button[aria-label="Retry"]',
    );
    await monitor.step("pre-commit post-reload retry button wait", async () => {
      await expect(retryButton).toBeVisible();
    });

    const beforeRetryDiag = await monitor.collect();
    const beforeRetryContext = `pre-commit post-reload diagnostics: ${JSON.stringify(beforeRetryDiag)}`;
    expect(beforeRetryDiag.postCount, beforeRetryContext).toBe(1);
    expectSingleNonEmptyIdempotencyKey(
      beforeRetryDiag.postIdempotencyKeys,
      1,
      beforeRetryContext,
    );
    expect(beforeRetryDiag.persistedRoomMessageCount, beforeRetryContext).toBe(
      0,
    );
    expect(beforeRetryDiag.allMatchingArticleCount, beforeRetryContext).toBe(1);
    expect(
      beforeRetryDiag.persistedMatchingArticleCount,
      beforeRetryContext,
    ).toBe(0);
    expect(beforeRetryDiag.alertTexts.length, beforeRetryContext).toBe(1);

    await retryButton.tap();

    const persistedArticle = browser
      .locator("main article[data-message-id]")
      .getByText(messageText);
    await monitor.step(
      "pre-commit explicit retry settlement wait",
      async () => {
        await expect(browser.locator('main [role="alert"]')).toHaveCount(0);
        await expect(
          browser.locator("main article").getByText(messageText),
        ).toHaveCount(1);
        await expect(persistedArticle).toBeVisible();
      },
    );

    const afterRetryDiag = await monitor.collect();
    const retryContext = `immediate-reload recovery diagnostics: ${JSON.stringify(afterRetryDiag)}`;
    expect(afterRetryDiag.postCount, retryContext).toBe(2);
    expectSingleNonEmptyIdempotencyKey(
      afterRetryDiag.postIdempotencyKeys,
      2,
      retryContext,
    );
    expect(afterRetryDiag.persistedRoomMessageCount, retryContext).toBe(1);
    expect(afterRetryDiag.persistedMatchingArticleCount, retryContext).toBe(1);
    expect(afterRetryDiag.allMatchingArticleCount, retryContext).toBe(1);
    expect(afterRetryDiag.alertTexts, retryContext).toEqual([]);
  });

  test("recovers from an immediate reload after outbox persistence before POST reaches TeamHub", async ({
    app,
    authenticatedTeamhub,
    browser,
    screen,
  }) => {
    const messageText = "Immediate reload pre-POST outbox recovery";
    const monitor = createRoomDeliveryMonitor(
      browser,
      authenticatedTeamhub,
      MOCK_PRIMARY_ROOM_ID,
      messageText,
    );
    const membersPath = new RegExp(
      `^/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/members$`,
    );
    const messagesPath = new RegExp(
      `^/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages$`,
    );

    const primaryRoom = authenticatedTeamhub.rooms.find(
      (room) => room.id === MOCK_PRIMARY_ROOM_ID,
    );
    if (!primaryRoom) {
      throw new Error(`Missing mock room ${MOCK_PRIMARY_ROOM_ID}`);
    }
    primaryRoom.supports_membership_review = false;

    let resolveInitialMembers!: () => void;
    const initialMembersLoaded = new Promise<void>((resolve) => {
      resolveInitialMembers = resolve;
    });
    let awaitingPrePostMembers = false;
    let interceptedPrePostMembers = false;
    let resolvePrePostMembers!: () => void;
    const prePostMembersReached = new Promise<void>((resolve) => {
      resolvePrePostMembers = resolve;
    });
    let releasePrePostMembers!: () => void;
    const prePostMembersReleased = new Promise<void>((resolve) => {
      releasePrePostMembers = resolve;
    });

    authenticatedTeamhub.override(
      "GET",
      membersPath,
      async (_req, dispatch) => {
        if (!awaitingPrePostMembers || interceptedPrePostMembers) {
          const response = dispatch();
          resolveInitialMembers();
          return response;
        }
        interceptedPrePostMembers = true;
        resolvePrePostMembers();
        await prePostMembersReleased;
        return { abort: true };
      },
    );

    await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);
    await monitor.step("pre-POST initial members gate wait", async () => {
      await expect(
        screen.getByText(
          "Release checklist is ready for review before cutting the tag.",
        ),
      ).toBeVisible({ timeout: 10_000 });
      await waitForGate(initialMembersLoaded, "initial GET /members gate");
    });

    const composer = browser.locator('[aria-label="Message Room"]');
    await composer.tap();
    await composer.pressSequentially(messageText);

    awaitingPrePostMembers = true;
    await screen.getByRole("button", "Send message").tap();

    // Pause during legacy pre-POST GET /members: durable IDB outbox is already
    // persisted while POST /messages has not yet reached MockTeamHub.
    await monitor.step("pre-POST immediate reload gate wait", async () => {
      await expect(
        browser.locator("main article").getByText(messageText),
      ).toBeVisible();
      await waitForGate(prePostMembersReached, "pre-POST GET /members gate");
    });

    const preReloadOutboxCount = await browser.evaluate(
      () =>
        new Promise<number>((resolve, reject) => {
          const open = indexedDB.open("linger-room-message-outbox-v1", 2);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction("message-intents", "readonly");
            const req = tx.objectStore("message-intents").count();
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
              const count = req.result;
              db.close();
              resolve(count);
            };
          };
        }),
    );
    const preReloadPostCount = authenticatedTeamhub.requestsTo(
      "POST",
      messagesPath,
    ).length;
    expect(
      preReloadOutboxCount,
      `expected durable outbox row before pre-POST reload (postCount=${preReloadPostCount})`,
    ).toBe(1);
    expect(
      preReloadPostCount,
      `expected 0 POST /messages before pre-POST reload (outboxCount=${preReloadOutboxCount})`,
    ).toBe(0);

    primaryRoom.supports_membership_review = true;
    await monitor.step("pre-POST immediate reload navigation", async () => {
      try {
        await waitForGate(browser.reload(), "pre-POST reload");
      } finally {
        releasePrePostMembers();
      }
    });

    const alertBanner = browser.locator('main article [role="alert"]');
    const retryButton = browser.locator(
      'main article [role="alert"] button[aria-label="Retry"]',
    );
    await monitor.step("pre-POST post-reload unknown alert wait", async () => {
      await expect(
        alertBanner.getByText("It may have sent", { exact: false }),
      ).toBeVisible();
      await expect(retryButton).toBeVisible();
    });

    const beforeRetryDiag = await monitor.collect();
    const beforeRetryContext = `pre-POST post-reload diagnostics: ${JSON.stringify(beforeRetryDiag)}`;
    expect(beforeRetryDiag.postCount, beforeRetryContext).toBe(0);
    expect(beforeRetryDiag.persistedRoomMessageCount, beforeRetryContext).toBe(
      0,
    );
    expect(
      beforeRetryDiag.persistedMatchingArticleCount,
      beforeRetryContext,
    ).toBe(0);
    expect(beforeRetryDiag.allMatchingArticleCount, beforeRetryContext).toBe(1);
    expect(beforeRetryDiag.alertTexts.length, beforeRetryContext).toBe(1);
    expect(beforeRetryDiag.alertTexts[0], beforeRetryContext).toContain(
      "It may have sent",
    );

    await retryButton.tap();

    const persistedArticle = browser
      .locator("main article[data-message-id]")
      .getByText(messageText);
    await monitor.step("pre-POST explicit retry settlement wait", async () => {
      await expect(browser.locator('main [role="alert"]')).toHaveCount(0);
      await expect(
        browser.locator("main article").getByText(messageText),
      ).toHaveCount(1);
      await expect(persistedArticle).toBeVisible();
    });

    const afterRetryDiag = await monitor.collect();
    const retryContext = `pre-POST explicit retry diagnostics: ${JSON.stringify(afterRetryDiag)}`;
    expect(afterRetryDiag.postCount, retryContext).toBe(1);
    expectSingleNonEmptyIdempotencyKey(
      afterRetryDiag.postIdempotencyKeys,
      1,
      retryContext,
    );
    expect(afterRetryDiag.persistedRoomMessageCount, retryContext).toBe(1);
    expect(afterRetryDiag.persistedMatchingArticleCount, retryContext).toBe(1);
    expect(afterRetryDiag.allMatchingArticleCount, retryContext).toBe(1);
    expect(afterRetryDiag.alertTexts, retryContext).toEqual([]);
  });

  test("pins a message, jumps to it from Pinned messages, and unpins it", async ({
    app,
    browser,
    screen,
  }) => {
    await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);
    const targetArticle = browser.locator(
      'article[data-message-id="msg-release-1"]',
    );
    await expect(targetArticle).toBeVisible();

    await targetArticle.hover();
    await targetArticle.getByRole("button", "More message actions").tap();
    await screen.getByRole("menuitem", "Pin message").tap();

    await expect(screen.getByTestId("pinned-messages-count")).toHaveText("1");

    await screen.getByRole("button", "Pinned messages", { exact: false }).tap();
    const pinsDialog = screen.getByRole("dialog", "Pinned messages");
    await expect(pinsDialog).toBeVisible();
    await expect(
      pinsDialog.getByText(
        "Release checklist is ready for review before cutting the tag.",
      ),
    ).toBeVisible();

    await pinsDialog
      .getByRole("button", "Go to message", { exact: false })
      .tap();
    await expect(browser).toHaveURL(/message=msg-release-1/);

    await screen.getByRole("button", "Pinned messages", { exact: false }).tap();
    await expect(pinsDialog).toBeVisible();
    await pinsDialog.getByRole("button", "Unpin", { exact: false }).tap();
    await expect(pinsDialog.getByText("No pinned messages yet.")).toBeVisible();
    await pinsDialog.getByRole("button", "Close pinned messages").tap();
    await expect(pinsDialog).toBeHidden();
  });

  test("creates a Room, renames it in place, shares and revokes history, and archives/restores it", async ({
    app,
    browser,
    screen,
  }) => {
    await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);

    await screen.getByRole("button", "Create chat").tap();
    await screen.getByRole("menuitem", "Create Room").tap();

    await expect(browser).toHaveURL(
      new RegExp(`/t/${MOCK_TENANT_ID}/rooms/room-\\d+/chat$`),
    );
    await expect(screen.getByText("Add Room members")).toBeVisible();
    await browser.keyboard.press("Escape");
    await screen.getByRole("button", "Skip for now").tap();

    // Open details panel and rename the Room in place.
    await screen.getByRole("button", "Open New Room details").tap();
    const settingsPanel = screen.getByTestId("panel-room-settings");
    await expect(settingsPanel).toBeVisible();

    await settingsPanel.getByRole("button", "Rename New Room").tap();
    const nameInput = browser.locator('input[aria-label="Name"]');
    await nameInput.fill("Launch Readiness");
    await nameInput.press("Enter");
    await expect(
      screen.getByRole("button", "Close Launch Readiness details"),
    ).toBeVisible();

    // Share read-only history link and revoke via two-step confirmation.
    await settingsPanel.getByRole("button", "Share").tap();
    const shareDialog = screen.getByRole("dialog", "Share conversation");
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole("button", "Create share link").tap();
    await expect(browser.locator("#room-share-link")).toHaveValue(
      /\/shared-room-history#room_share_/,
    );

    const revokeButton = shareDialog.getByRole("button", /^Revoke\b/);
    await revokeButton.scrollIntoView();
    await revokeButton.tap();
    const confirmRevoke = shareDialog.getByRole("button", /^Confirm revoke\b/);
    await confirmRevoke.scrollIntoView();
    await confirmRevoke.tap();
    await expect(shareDialog.getByText("Revoked")).toBeVisible();
    await browser.keyboard.press("Escape");
    await expect(shareDialog).toBeHidden();

    // Archive and restore the Room.
    const archiveSection = screen.getByTestId("room-archive-section");
    await archiveSection.scrollIntoView();
    await archiveSection.getByRole("button", "Archive Room").tap();
    await expect(screen.getByTestId("room-archived-banner")).toBeVisible();
    await expect(
      screen.getByTestId("room-header-archived-badge"),
    ).toBeVisible();

    await archiveSection.getByRole("button", "Restore Room").tap();
    await expect(screen.getByTestId("room-archived-banner")).toBeHidden();
    await expect(screen.getByTestId("room-header-archived-badge")).toBeHidden();
  });

  test("filters Running rooms on Another Me direct chat and saves Pocket Notes", async ({
    app,
    authenticatedTeamhub,
    browser,
    screen,
  }) => {
    await app.open(
      `/t/${MOCK_TENANT_ID}/rooms/${MOCK_ANOTHER_ME_ROOM_ID}/chat`,
    );
    await expect(
      screen.getByText("Good morning! Everything is ready in your workspace."),
    ).toBeVisible();

    // Direct-room controls mount on Another Me's room with decluttered idle bar;
    // Privacy Shield stays hidden while idle and surfaces on sensitive draft text.
    await expect(screen.getByTestId("side-chat-create-button")).toBeVisible();
    await expect(browser.locator(".message-composer-toolbar")).toBeVisible();
    await expect(browser.locator(".agent-model-switch-trigger")).toBeVisible();
    await expect(
      screen.getByRole("button", "Privacy protection status and controls"),
    ).toBeHidden();

    const composer = screen.getByRole("textbox");
    await composer.tap();
    await composer.fill("Reach alice@example.com for details");
    await expect(
      screen.getByRole("button", "Privacy protection status and controls"),
    ).toBeVisible();
    await composer.fill("");
    await expect(
      screen.getByRole("button", "Privacy protection status and controls"),
    ).toBeHidden();

    // Running filter via the unified Filter & sort popover shows empty state when idle on Another Me's Room.
    await screen.getByTestId("sidebar-filter-sort-trigger").tap();
    await screen.getByRole("menuitemradio", "Running").tap();
    await expect(screen.getByText("No running Rooms")).toBeVisible();
    await expect(
      screen.getByTestId("sidebar-active-filter-chip"),
    ).toBeVisible();
    await screen.getByTestId("sidebar-active-filter-reset").tap();
    await expect(screen.getByTestId("sidebar-active-filter-chip")).toBeHidden();

    // Open floating Pocket Notes, write text, wait for Saved, and dismiss via Escape.
    await screen.getByRole("button", "Pocket Notes").tap();
    const notesDialog = screen.getByRole("dialog", "Pocket notes");
    await expect(notesDialog).toBeVisible();

    const editor = notesDialog.getByRole("textbox");
    await editor.tap();
    await editor.pressSequentially("Follow up on E2E coverage report");
    await expect(notesDialog.getByText("Saved")).toBeVisible();
    expect(authenticatedTeamhub.pocketNoteToday.text).toContain(
      "Follow up on E2E coverage report",
    );

    await browser.keyboard.press("Escape");
    await expect(notesDialog).toBeHidden();
  });

  test("adapts room layout cleanly on a narrow mobile viewport", async ({
    app,
    browser,
    screen,
  }) => {
    await browser.setViewport({ height: 844, width: 390 });
    await app.open(`/t/${MOCK_TENANT_ID}/rooms/${MOCK_PRIMARY_ROOM_ID}/chat`);

    await expect(
      screen.getByText(
        "Release checklist is ready for review before cutting the tag.",
      ),
    ).toBeVisible();
    await expect(browser.locator('[aria-label="Message Room"]')).toBeVisible();

    const overflowPx = await browser.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflowPx).toBeLessThanOrEqual(2);
  });
});

import { randomUUID } from "node:crypto";
import { expect, test as base } from "@playwright/test";

import {
  appendRoomDocumentText,
  authenticateRoomDocumentContext,
  blockExternalFonts,
  openRoomDocumentEditorInContext,
} from "./room-document-collaboration-test-support";
import {
  RoomDocumentE2EHarnessClient,
  type RoomDocumentE2EFixture,
} from "./room-document-e2e-harness-client";

const test = base.extend<{
  stack: {
    harness: RoomDocumentE2EHarnessClient;
    fixture: RoomDocumentE2EFixture;
  };
}>({
  stack: async ({ request }, use) => {
    const harness = new RoomDocumentE2EHarnessClient(request);
    try {
      await use({ harness, fixture: await harness.reset() });
    } finally {
      await harness.cleanup();
    }
  },
});

test("two edits during a held append survive a cold Document reopen", async ({
  browser,
  stack,
}) => {
  const { harness, fixture } = stack;
  const first = await browser.newContext();
  try {
    const second = await browser.newContext();
    try {
      const a = await openRoomDocumentEditorInContext(first, fixture);
      const b = await openRoomDocumentEditorInContext(second, fixture);
      const before = (await harness.state()).persisted_seq;
      await harness.holdAppends();
      try {
        await appendRoomDocumentText(a.editor, " alpha", a.surface);
        await a.waitForSaveStatus("Local pending");
        await expect(b.editor).toContainText("alpha");
        await appendRoomDocumentText(b.editor, " bravo", b.surface);
        await b.waitForSaveStatus("Local pending");
        await expect(a.editor).toContainText("bravo");
        expect((await harness.state()).persisted_seq).toBe(before);
      } finally {
        await harness.releaseAppends();
      }
      await a.waitForSaveStatus("Saved");
      await b.waitForSaveStatus("Saved");
      expect((await harness.state()).persisted_seq).toBeGreaterThan(before);
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
  }

  await harness.stopRuntime();
  await harness.startRuntime();
  const fresh = await browser.newContext();
  try {
    const reopened = await openRoomDocumentEditorInContext(fresh, fixture);
    await expect(reopened.editor).toContainText(
      "E2E initial state alpha bravo",
    );
    await reopened.waitForSaveStatus("Saved");
  } finally {
    await fresh.close();
  }
});

test("a same-frame double send creates a single durable Room message", async ({
  page,
  stack,
}) => {
  const { harness, fixture } = stack;
  await harness.connectOwnerComputer();
  await authenticateRoomDocumentContext(page.context());
  await blockExternalFonts(page);
  await page.goto(`/t/${fixture.tenant_id}/rooms/${fixture.room_id}/chat`);
  const body = `Delivery ${randomUUID()}`;
  const composer = page.getByRole("textbox", {
    name: "Message Room",
    exact: true,
  });
  await composer.fill(body);
  const path = `/v0/rooms/${fixture.room_id}/messages`;
  const writes: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() === "POST" && new URL(sent.url()).pathname === path)
      writes.push(sent.url());
  });
  const send = page.getByRole("button", { name: "Send message", exact: true });
  await expect(send).toBeEnabled();
  await send.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  const message = page
    .locator("article[data-message-id]")
    .filter({ hasText: body });
  await expect(message).toBeVisible();
  const history = async () => {
    const response = await page.request.get(path);
    expect(response.status()).toBe(200);
    const { items } = await response.json();
    return items.filter(
      (item: { raw_message: string }) => item.raw_message === body,
    );
  };
  await expect.poll(history).toHaveLength(1);
  await page.reload();
  await expect(message).toBeVisible();
  const saved = await history();
  expect(saved).toHaveLength(1);
  await expect(message).toHaveAttribute("data-message-id", saved[0].id);
  expect(writes).toHaveLength(1);
});

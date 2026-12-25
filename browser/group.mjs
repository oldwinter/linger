import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 1040, height: 860 },
  locale: "en-US",
  timezoneId: "UTC",
});
const page = await ctx.newPage();
page.setDefaultTimeout(15000);
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
try {
  await page.route("**/*", (r) =>
    r.request().url().startsWith("http://127.0.0.1:30967/") &&
    !r.request().url().includes("/v0/")
      ? r.continue()
      : r.abort(),
  );
  for (const concise of [true, false]) {
    await ctx.setOffline(false);
    await page.goto(
      "http://127.0.0.1:30967/test-results/lx-quote/current.html?group" +
        (concise ? "&concise" : ""),
    );
    const textbox = page.locator("textarea[data-chat-composer]");
    const draft = "Which checks should we repeat?";
    await textbox.fill(draft);
    const action = page.getByRole("button", { name: "Quote this table" });
    const remove = page.getByRole("button", { name: "Remove quoted block" });
    if (concise)
      await page
        .getByRole("button", { name: /table card/i })
        .nth(1)
        .click();
    else await page.locator(".message-mermaid-block").waitFor();
    await action.last().waitFor();
    await page.waitForTimeout(1050);
    const raw = await page.evaluate(() => window.blocks[1]);
    const check = async (name) => {
      const quote = action.last();
      const layout = await quote.evaluate((el) => {
        const wrapper = el.closest(".tiptap-table-scroll-wrapper");
        const thead = wrapper.querySelector("thead");
        return [
          getComputedStyle(wrapper, "::after").backgroundColor,
          getComputedStyle(thead.querySelector("th")).backgroundColor,
          parseFloat(getComputedStyle(wrapper, "::after").height),
          thead.getBoundingClientRect().height,
          el.getBoundingClientRect().left -
            wrapper
              .querySelector(".tiptap-table-scroll-viewport")
              .getBoundingClientRect().right,
        ];
      });
      console.log(name, "header alignment", layout);
      assert.equal(layout[0], layout[1]);
      assert(Math.abs(layout[2] - layout[3]) <= 1);
      assert(layout[4] >= 0);
      await ctx.setOffline(true);
      await quote.focus();
      await page.keyboard.press("Enter");
      await remove.waitFor();
      await page.waitForTimeout(330);
      assert.equal(
        await page.evaluate(() => window.readDraft().blockQuote.markdown),
        raw,
      );
      assert.equal(await textbox.inputValue(), draft);
      assert.equal(await page.evaluate(() => window.sent.length), 0);
      await page.screenshot({ path: name + ".png" });
    };
    if (concise) {
      await check("concise");
      await remove.click();
      await ctx.setOffline(false);
      await page.getByTestId("concise-expand-button").click();
      await page.locator(".message-mermaid-block").waitFor();
      await page.waitForTimeout(700);
    }
    await check(concise ? "expanded" : "group");
    await ctx.setOffline(false);
    await page.getByRole("button", { name: "Send message" }).click();
    await page.waitForFunction(() => window.sent.length === 1);
    const post = await page.evaluate(() => window.sent[0]);
    const expected = "> " + raw.replaceAll("\r\n", "\r\n> ") + "\n\n" + draft;
    assert.deepEqual(post, {
      raw_message: expected,
      segments: [{ type: "text", content: expected }],
    });
    console.log(
      "Offline keyboard and exact group body verified",
      concise,
      raw.length,
    );
  }
  assert.deepEqual(errors, []);
} catch (e) {
  console.log(errors);
  await page.screenshot({ path: "group-error.png" });
  throw e;
} finally {
  await ctx.close();
  await browser.close();
}

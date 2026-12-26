// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const html = readFileSync("public/index.html", "utf8");
const script = readFileSync("public/app.js", "utf8");
const element = (id: string) => document.getElementById(id)!;

function mount(unix: Promise<Response>, copy?: () => Promise<void>) {
  document.documentElement.innerHTML = html;
  runInNewContext(script, {
    window,
    document,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    navigator: { platform: "Linux", clipboard: { writeText: copy } },
    fetch: (url: string) => {
      if (url === "/install.sh") return unix;
      if (url === "/install.ps1")
        return Promise.resolve(new Response("Windows preview"));
      return Promise.resolve(Response.json({}));
    },
  });
}

it.each([200, 503])(
  "ignores a delayed Unix preview (%i) after switching to Windows",
  async (status) => {
    let release!: (response: Response) => void;
    mount(
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );
    element("preview-script-btn").click();
    element("tab-windows").click();
    const code = element("script-preview-code");
    await vi.waitFor(() => expect(code.textContent).toBe("Windows preview"));
    release(new Response("Unix preview", { status }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(element("script-preview-title").textContent).toBe("/install.ps1");
    expect(code.textContent).toBe("Windows preview");
  },
);

it("does not mark the new command copied when a previous copy completes", async () => {
  mount(Promise.resolve(new Response()), () => Promise.resolve());
  element("copy-cmd-btn").click();
  element("tab-windows").click();
  await Promise.resolve();
  expect(element("copy-cmd-label").textContent).toBe("Copy");
});

it("keeps the copy action available if the browser declines to copy", () => {
  mount(Promise.resolve(new Response()));
  const copy = vi.fn(() => false);
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: copy,
  });
  try {
    element("copy-cmd-btn").click();
    expect(copy).toHaveBeenCalledWith("copy");
    expect(element("copy-cmd-label").textContent).toBe("Copy");
  } finally {
    Reflect.deleteProperty(document, "execCommand");
  }
});

// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const html = readFileSync("public/index.html", "utf8");
const script = readFileSync("public/app.js", "utf8");
const element = (id: string) => document.getElementById(id)!;

function mount(
  unix: Promise<Response>,
  copy?: () => Promise<void>,
  device: {
    platform: string;
    userAgent?: string;
    userAgentData?: { platform: string; mobile?: boolean };
    maxTouchPoints?: number;
  } = { platform: "Linux" },
) {
  document.documentElement.innerHTML = html;
  runInNewContext(script, {
    window,
    document,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    navigator: { ...device, clipboard: { writeText: copy } },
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

it.each([
  { platform: "Linux armv8l", userAgent: "Linux; Android 14" },
  { platform: "Linux x86_64", userAgentData: { platform: "Android" } },
  { platform: "iPhone", userAgent: "iPhone; CPU iPhone OS like Mac OS X" },
  { platform: "MacIntel", userAgent: "Macintosh", maxTouchPoints: 5 },
])("points mobile visitors to both companion options ($platform)", (device) => {
  mount(Promise.resolve(new Response()), undefined, device);
  const primary = element("primary-download-btn");
  expect(primary.getAttribute("href")).toBe("#mobile-downloads");
  const card = element("mobile-downloads");
  expect(card.classList.contains("is-recommended")).toBe(true);
  expect(card.querySelector("#dl-android-apk")).toBeTruthy();
  expect(card.querySelector('a[href*="testflight.apple.com"]')).toBeTruthy();
  expect(element("detected-os-label").textContent).toBe("");
  expect(element("primary-download-ver").hidden).toBe(true);
  const english = primary.textContent;
  element("tab-windows").click();
  document.querySelector<HTMLButtonElement>('[data-lang-btn="zh"]')!.click();
  expect(primary.textContent).not.toBe(english);
  expect(primary.getAttribute("href")).toBe("#mobile-downloads");
  expect(element("view-script-link").getAttribute("href")).toBe("/install.ps1");
});

it.each([
  { platform: "" },
  { platform: "Linux aarch64", userAgentData: { platform: "Linux" } },
  { platform: "Linux armv7l" },
  { platform: "Linux i686" },
  { platform: "Linux x86" },
  { platform: "Linux mips64el" },
  { platform: "Linux x86_64", userAgent: "X11; CrOS x86_64" },
  { platform: "MacIntel", userAgentData: { platform: "Windows" } },
  { platform: "Win32", userAgent: "Linux; Android 14" },
])(
  "offers a package picker for unsupported or mixed signals ($platform)",
  (device) => {
    mount(Promise.resolve(new Response()), undefined, device);
    expect(element("primary-download-btn").getAttribute("href")).toBe(
      "#downloads",
    );
    expect(element("primary-download-ver").hidden).toBe(true);
    expect(element("detected-os-label").textContent).toBe("");
    expect(
      document.querySelector("[data-platform-card].is-recommended"),
    ).toBeNull();
    expect(element("all-downloads-btn").hidden).toBe(true);
  },
);

it.each([
  ["Win32", "Windows", "windows-x64-setup.exe", "/install.ps1"],
  ["MacIntel", "macOS", "macos-arm64.dmg", "/install.sh"],
  ["Linux x86_64", "Linux", "linux-x64.tar.gz", "/install.sh"],
])(
  "keeps the desktop package and shell for %s",
  (platform, os, target, path) => {
    mount(Promise.resolve(new Response()), undefined, { platform });
    expect(element("primary-download-btn").getAttribute("href")).toBe(
      "/download/" + target,
    );
    expect(element("primary-download-ver").hidden).toBe(false);
    expect(element("view-script-link").getAttribute("href")).toBe(path);
    expect(element("detected-os-label").textContent).toBe("Detected: " + os);
  },
);

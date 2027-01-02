// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import {
  localizePage,
  resolvePageMessages,
  type ResolvedPageMessages,
} from "../i18n/page.js";
import { gatewayMessages } from "./gateway.messages.js";

const shellFile = (name: string) =>
  readFileSync(path.join(import.meta.dirname, name), "utf8");
const button = (language: string) =>
  document.querySelector<HTMLButtonElement>(`[data-lang-val="${language}"]`)!;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.documentElement.innerHTML = "";
  document.documentElement.lang = "";
  document.documentElement.classList.remove("switching-theme");
  delete document.documentElement.dataset.theme;
});

async function mountGateway(
  lanBaseUrls?: string[],
  overrides: {
    networkGetSnapshot?: () => Promise<unknown[]>;
    getCatalog?: () => Promise<unknown>;
    rotateKey?: () => Promise<unknown>;
    getSecret?: () => Promise<unknown>;
  } = {},
) {
  vi.useFakeTimers();
  let receive: ((payload: ResolvedPageMessages) => void) | undefined;
  const update = vi.fn();
  const getStatus = vi.fn(async () => ({
    running: true,
    port: 23333,
    lanEnabled: Boolean(lanBaseUrls),
    lanBaseUrls,
  }));
  const networkGetSnapshot = vi.fn(
    overrides.networkGetSnapshot ?? (async () => []),
  );
  const settings = { theme: "dark", language: "en" };
  vi.stubGlobal("lingerGatewayConsole", {
    settings: {
      get: async () => settings,
      update,
      onLanguageChanged: (fn: typeof receive) => {
        receive = fn;
      },
    },
    gatewayMode: {
      getState: async () => ({
        appMode: "gateway",
        phase: "gateway",
        installKind: "standalone",
      }),
      onState: vi.fn(),
    },
    airgap: {
      getState: async () => ({ enabled: !lanBaseUrls }),
      onState: vi.fn(),
    },
    unifiedGateway: {
      getStatus,
      listModels: async () => [{ id: "one", name: "Test model" }],
      getMetrics: async () => ({}),
      ...(overrides.getCatalog ? { getCatalog: overrides.getCatalog } : {}),
      ...(overrides.rotateKey ? { rotateKey: overrides.rotateKey } : {}),
      ...(overrides.getSecret ? { getSecret: overrides.getSecret } : {}),
    },
    resources: { getSnapshot: async () => null },
    networkActivity: { getSnapshot: networkGetSnapshot },
  });
  document.documentElement.innerHTML = localizePage(
    shellFile("gateway.html"),
    shellFile("messages.html"),
    gatewayMessages,
    "en",
  );
  window.eval(document.querySelector("script:not([type])")!.textContent);
  await vi.advanceTimersByTimeAsync(0);
  return {
    update,
    settings,
    getStatus,
    networkGetSnapshot,
    switchTo: (language: "en" | "zh-CN") =>
      receive!(resolvePageMessages(gatewayMessages, language)),
    pushRawLanguage: (payload: unknown) =>
      receive!(payload as ResolvedPageMessages),
  };
}

it("keeps the last theme and keyboard focus when replies arrive out of order", async () => {
  const { update, settings, switchTo } = await mountGateway();
  const light = document.querySelector<HTMLButtonElement>(
    '[data-theme-val="light"]',
  )!;
  const dark = document.querySelector<HTMLButtonElement>(
    '[data-theme-val="dark"]',
  )!;
  let finishFirst!: (value: typeof settings) => void;
  update.mockReturnValueOnce(
    new Promise<typeof settings>((resolve) => {
      finishFirst = resolve;
    }),
  );
  update.mockResolvedValueOnce(settings);
  light.focus();
  light.click();
  expect(document.activeElement).toBe(light);
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(light.getAttribute("aria-pressed")).toBe("true");
  switchTo("zh-CN");
  expect(document.documentElement.dataset.theme).toBe("light");
  dark.focus();
  dark.click();
  dark.click();
  expect(update.mock.calls).toEqual([
    [{ theme: "light" }],
    [{ theme: "dark" }],
  ]);
  await vi.advanceTimersByTimeAsync(0);
  finishFirst({ ...settings, theme: "light" });
  await vi.advanceTimersByTimeAsync(0);
  expect(document.activeElement).toBe(dark);
  expect(dark.getAttribute("aria-pressed")).toBe("true");
  expect(light.getAttribute("aria-pressed")).toBe("false");
  expect(document.documentElement.dataset.theme).toBe("dark");
});

it("falls back to the earlier choice while its successful save is waiting for gateway status", async () => {
  const { update, settings } = await mountGateway();
  let finishFirst!: (value: typeof settings) => void;
  update
    .mockReturnValueOnce(
      new Promise<typeof settings>((resolve) => {
        finishFirst = resolve;
      }),
    )
    .mockRejectedValueOnce(new Error("write failed"));
  const light = document.querySelector<HTMLButtonElement>(
    '[data-theme-val="light"]',
  )!;
  const dark = document.querySelector<HTMLButtonElement>(
    '[data-theme-val="dark"]',
  )!;
  light.click();
  dark.focus();
  dark.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(document.activeElement).toBe(dark);
  finishFirst({ ...settings, theme: "light" });
  await vi.advanceTimersByTimeAsync(0);
  expect(light.getAttribute("aria-pressed")).toBe("true");
});

it("restores the saved theme on a rejected change without moving focus", async () => {
  const { update, switchTo } = await mountGateway();
  switchTo("zh-CN");
  const black = document.querySelector<HTMLButtonElement>(
    '[data-theme-val="black"]',
  )!;
  update.mockRejectedValueOnce(new Error("write failed"));
  black.focus();
  black.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.activeElement).toBe(black);
  expect(black.getAttribute("aria-pressed")).toBe("false");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(document.querySelector("#toast")?.textContent).toBe(
    zhCN.gatewayConsole.settingsThemeFailed,
  );
  switchTo("en");
  expect(document.querySelector("#toast")?.textContent).toBe(
    "Could not save the theme. Try again.",
  );
  update.mockResolvedValueOnce({ theme: "black" });
  black.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector("#toast")?.classList.contains("hidden")).toBe(
    true,
  );
  expect(document.documentElement.dataset.theme).toBe("black");
});

it("uses the same mode label in both places without a permanent local-only claim", async () => {
  const { switchTo } = await mountGateway(["http://192.0.2.1:23333/v1"]);
  for (const language of ["en", "zh-CN"] as const) {
    switchTo(language);
    expect(document.querySelector(".sidebar-foot")?.textContent).not.toContain(
      "Local Only",
    );
    const button = document.querySelector("#btn-airgap-top")!;
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.textContent?.trim()).toBe(
      document.querySelector("#settings-airgap-label")?.textContent?.trim(),
    );
  }
});

it("translates cached endpoint and LAN labels without replacing copy buttons", async () => {
  const { switchTo } = await mountGateway(["http://192.0.2.1:23333/v1"]);
  const copy = document.querySelector<HTMLButtonElement>(
    "#endpoint-list button",
  )!;
  const lanCopy = document.querySelector<HTMLButtonElement>(
    "#lan-urls-box button",
  )!;
  copy.focus();
  switchTo("zh-CN");
  expect(document.activeElement).toBe(copy);
  expect(copy.textContent).toBe(zhCN.gatewayConsole.actionCopy);
  expect(lanCopy.textContent).toBe(zhCN.gatewayConsole.actionCopy);
  expect(document.querySelector(".endpoint-name")?.textContent).toBe(
    zhCN.gatewayConsole.endpointBase,
  );
  expect(document.querySelector("#lan-urls-box .subtext")?.textContent).toBe(
    zhCN.gatewayConsole.lanAddressesLabel,
  );
  lanCopy.focus();
  switchTo("en");
  expect(document.activeElement).toBe(lanCopy);
  expect(lanCopy.textContent).toBe("Copy");
});

it("accepts a reversal as soon as the chosen language is displayed", async () => {
  const { update, switchTo, settings } = await mountGateway([]);
  let finishFirst!: (value: typeof settings) => void;
  update.mockReturnValueOnce(
    new Promise<typeof settings>((resolve) => {
      finishFirst = resolve;
    }),
  );
  update.mockReturnValueOnce(new Promise(() => {}));
  document.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();
  button("zh-CN").click();
  switchTo("zh-CN");
  button("en").click();
  expect(update).toHaveBeenNthCalledWith(2, { language: "en" });
  expect(document.querySelector("#lan-urls-box .subtext")?.textContent).toBe(
    zhCN.gatewayConsole.lanNoInterfaces,
  );
  finishFirst({ ...settings, language: "zh-CN" });
  await vi.advanceTimersByTimeAsync(0);
  button("en").click();
  expect(update).toHaveBeenCalledTimes(2);
  switchTo("en");
  expect(button("en").getAttribute("aria-pressed")).toBe("true");
  expect(button("zh-CN").getAttribute("aria-disabled")).toBe("false");
});

it("keeps the selected language, labels and keyboard focus together during a switch, retry and reversal", async () => {
  const { update, switchTo, settings, getStatus } = await mountGateway();
  const search = document.querySelector<HTMLInputElement>("#gw-model-search")!;
  search.value = "Test";
  search.dispatchEvent(new Event("input"));
  document.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();
  const firstModel = document.querySelector("#gw-models-list > *")!;
  const network = document.querySelector("#network-tbody")!;
  const en = button("en");
  const zh = button("zh-CN");
  let finishSwitch!: (value: typeof settings) => void;
  update.mockReturnValueOnce(
    new Promise<typeof settings>((resolve) => {
      finishSwitch = resolve;
    }),
  );
  zh.focus();
  zh.click();
  zh.click();
  expect(update).toHaveBeenCalledExactlyOnceWith({ language: "zh-CN" });
  expect(en.getAttribute("aria-pressed")).toBe("true");
  switchTo("zh-CN");
  finishSwitch({ ...settings, language: "zh-CN" });
  await vi.advanceTimersByTimeAsync(0);
  expect(document.activeElement).toBe(zh);
  expect(document.documentElement.lang).toBe("zh-CN");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(zh.getAttribute("aria-pressed")).toBe("true");
  expect(
    document.querySelector("#panel-settings.active .page-title")?.textContent,
  ).toBe(zhCN.gatewayConsole.settingsTitle);
  expect(document.querySelector("#gw-status-label")?.textContent).toBe(
    zhCN.gatewayConsole.statusRunning,
  );
  expect(document.querySelector("#btn-return-full-label")?.textContent).toBe(
    zhCN.gatewayConsole.upgradeToFull,
  );
  expect(search.title).toBe(zhCN.gatewayConsole.modelsSearchLabel);
  expect(search.value).toBe("Test");
  expect(firstModel.isConnected).toBe(true);
  expect(network.textContent).not.toBe(zhCN.gatewayConsole.networkEmpty);
  expect(
    document
      .querySelector("#switch-settings-airgap")
      ?.getAttribute("aria-checked"),
  ).toBe("true");
  zh.click();
  expect(update).toHaveBeenCalledTimes(1);
  update.mockRejectedValueOnce(new Error("test failure"));
  en.focus();
  en.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.activeElement).toBe(en);
  expect(zh.getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector("#toast")?.textContent).toBe(
    zhCN.gatewayConsole.settingsLanguageFailed,
  );
  // Cached rows must be translated before the new snapshot arrives.
  document.querySelector<HTMLButtonElement>('[data-tab="network"]')!.click();
  expect(network.textContent).toBe(zhCN.gatewayConsole.networkEmpty);
  document.querySelector<HTMLButtonElement>('[data-tab="gateway"]')!.click();
  expect(firstModel.isConnected).toBe(false);
  expect(document.querySelector("#gw-models-heading")?.textContent).toBe(
    zhCN.gatewayConsole.modelsSectionTitle.replace("{count}", "1"),
  );
  document.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();
  update.mockResolvedValueOnce(settings);
  en.click();
  search.value = "Still here";
  document.querySelector<HTMLButtonElement>('[data-tab="gateway"]')!.click();
  search.focus();
  switchTo("en");
  await vi.advanceTimersByTimeAsync(0);
  expect(document.activeElement).toBe(search);
  expect(search.value).toBe("Still here");
  expect(document.documentElement.lang).toBe("en");
  expect(en.getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector("#toast")?.classList.contains("hidden")).toBe(
    true,
  );
  expect(document.querySelector("#gw-status-label")?.textContent).toBe(
    "Running",
  );
  expect(getStatus).toHaveBeenCalledTimes(1);
});

it("re-localizes cached network failure fallback, cyclic catalog errors, and pending key rotation across live language switches", async () => {
  const cyclicCatalogError: Record<string, unknown> = {};
  cyclicCatalogError.error = cyclicCatalogError;
  let resolvePendingRotate!: (value: unknown) => void;
  const pendingRotate = new Promise<unknown>((resolve) => {
    resolvePendingRotate = resolve;
  });

  const bareNetworkFailure: unknown = { ok: false };
  const { switchTo, networkGetSnapshot } = await mountGateway(undefined, {
    networkGetSnapshot: vi
      .fn<() => Promise<unknown[]>>()
      .mockImplementationOnce(() => Promise.reject(bareNetworkFailure))
      .mockImplementation(() => new Promise(() => {})),
    getCatalog: async () => ({
      available: true,
      models: [
        {
          id: "cat-cyclic",
          name: "Cyclic Catalog Model",
          installed: false,
          error: cyclicCatalogError,
        },
      ],
    }),
    rotateKey: () => pendingRotate,
  });

  const network = document.querySelector("#network-tbody")!;
  expect(network.textContent).toBe(
    "Could not load network activity: Request failed.",
  );

  // Start key rotation, then switch language before rotation resolves.
  document.querySelector<HTMLButtonElement>("#btn-toggle-advanced")!.click();
  document.querySelector<HTMLButtonElement>("#btn-reset-key")!.click();
  document.querySelector<HTMLButtonElement>("#btn-confirm-reset-key")!.click();

  document.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();
  switchTo("zh-CN");
  document.querySelector<HTMLButtonElement>('[data-tab="network"]')!.click();
  expect(networkGetSnapshot).toHaveBeenCalledTimes(2);
  expect(network.textContent).toBe(
    zhCN.gatewayConsole.networkLoadFailed.replace(
      "{error}",
      zhCN.gatewayConsole.errUnknownAction,
    ),
  );

  // Switch back to English and to zh-CN again while snapshot remains pending.
  switchTo("en");
  expect(network.textContent).toBe(
    "Could not load network activity: Request failed.",
  );
  switchTo("zh-CN");
  expect(network.textContent).toBe(
    zhCN.gatewayConsole.networkLoadFailed.replace(
      "{error}",
      zhCN.gatewayConsole.errUnknownAction,
    ),
  );

  // Opening Models with a cyclic catalog error across languages never throws circular JSON.
  document.querySelector<HTMLButtonElement>('[data-tab="models"]')!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector("#catalog-models-list")?.textContent).toContain(
    zhCN.gatewayConsole.errUnknownAction,
  );
  switchTo("en");
  expect(document.querySelector("#catalog-models-list")?.textContent).toContain(
    "Request failed.",
  );

  // Completing the earlier pending rotation keeps the API key masked on return to Gateway.
  resolvePendingRotate({
    ok: true,
    data: { apiKey: "sk-lx-rotated-hidden" },
  });
  await vi.advanceTimersByTimeAsync(0);
  document.querySelector<HTMLButtonElement>('[data-tab="gateway"]')!.click();
  expect(document.querySelector("#api-key-display")?.textContent).not.toBe(
    "sk-lx-rotated-hidden",
  );
  expect(document.querySelector("#btn-reveal-key")?.textContent).toBe("Reveal");
});

it("preserves keyboard focus on the Settings language control or Docs modal Close button when a pending Reset settles late (R2 P3-C)", async () => {
  let resolveRotate!: (value: unknown) => void;
  const pendingRotate = new Promise<unknown>((resolve) => {
    resolveRotate = resolve;
  });
  const { update, switchTo, settings } = await mountGateway(undefined, {
    rotateKey: () => pendingRotate,
  });
  update.mockResolvedValue({ ...settings, language: "zh-CN" });

  const toggleAdvanced = document.querySelector<HTMLButtonElement>(
    "#btn-toggle-advanced",
  )!;
  const resetBtn = document.querySelector<HTMLButtonElement>("#btn-reset-key")!;
  const confirmBtn = document.querySelector<HTMLButtonElement>(
    "#btn-confirm-reset-key",
  )!;

  toggleAdvanced.click();
  resetBtn.focus();
  resetBtn.click();
  confirmBtn.click();
  await vi.advanceTimersByTimeAsync(0);

  document.querySelector<HTMLButtonElement>('[data-tab="settings"]')!.click();
  const zh = button("zh-CN");
  zh.focus();
  zh.click();
  switchTo("zh-CN");
  await vi.advanceTimersByTimeAsync(0);
  expect(document.activeElement).toBe(zh);

  resolveRotate({
    ok: true,
    data: { apiKey: "sk-lx-late-reset-key" },
  });
  await vi.advanceTimersByTimeAsync(0);

  expect(document.activeElement).toBe(zh);
  expect(resetBtn.disabled).toBe(false);
  expect(confirmBtn.disabled).toBe(false);

  // Also verify focus stays inside Docs modal when Docs is opened during a pending rotation.
  let resolveSecondRotate!: (value: unknown) => void;
  const secondMounted = await mountGateway(undefined, {
    rotateKey: () =>
      new Promise<unknown>((resolve) => {
        resolveSecondRotate = resolve;
      }),
  });
  expect(secondMounted).toBeDefined();
  document.querySelector<HTMLButtonElement>("#btn-toggle-advanced")!.click();
  const secondReset =
    document.querySelector<HTMLButtonElement>("#btn-reset-key")!;
  secondReset.focus();
  secondReset.click();
  document.querySelector<HTMLButtonElement>("#btn-confirm-reset-key")!.click();
  await vi.advanceTimersByTimeAsync(0);

  document.querySelector<HTMLButtonElement>("#btn-open-docs")!.click();
  const closeDocs =
    document.querySelector<HTMLButtonElement>("#btn-close-docs")!;
  expect(document.activeElement).toBe(closeDocs);

  resolveSecondRotate({
    ok: true,
    data: { apiKey: "sk-lx-docs-modal-key" },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(document.activeElement).toBe(closeDocs);
});

it("ignores malformed and non-BCP-47 language pushes before resetting revealed secrets or bumping secret epochs (#3710)", async () => {
  let resolveDocsSecret!: (value: unknown) => void;
  const getSecret = vi
    .fn<() => Promise<unknown>>()
    .mockResolvedValueOnce({
      ok: true,
      data: { apiKey: "sk-lx-visible-main-key" },
    })
    .mockImplementationOnce(
      () =>
        new Promise<unknown>((resolve) => {
          resolveDocsSecret = resolve;
        }),
    );

  const { pushRawLanguage } = await mountGateway(undefined, { getSecret });
  document.documentElement.lang = "en";

  // Reveal main gateway API key.
  document.querySelector<HTMLButtonElement>("#btn-toggle-advanced")!.click();
  document.querySelector<HTMLButtonElement>("#btn-reveal-key")!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector("#api-key-display")?.textContent).toBe(
    "sk-lx-visible-main-key",
  );

  // Open Docs modal and start an in-flight Docs reveal to observe secretEpoch/docsModalEpoch.
  document.querySelector<HTMLButtonElement>("#btn-open-docs")!.click();
  document.querySelector<HTMLButtonElement>("#btn-docs-reveal-key")!.click();

  const validZh = resolvePageMessages(gatewayMessages, "zh-CN").messages;
  const validEn = resolvePageMessages(gatewayMessages, "en").messages;
  for (const bad of [
    null,
    undefined,
    { language: "zh_CN", messages: validZh },
    { language: "zh-CN", messages: {} },
    { language: "zh-CN", messages: Object.create(null) },
    { language: "zh-CN", messages: { bogus: 123 } },
    // Canonical same-language tag ("EN" -> "en") must also no-op.
    { language: "EN", messages: validEn },
  ]) {
    expect(() => pushRawLanguage(bad)).not.toThrow();
  }

  // Main key stays revealed, <html lang> stays "en", and pending Docs reveal still completes (epochs untouched).
  expect(document.documentElement.lang).toBe("en");
  expect(document.querySelector("#api-key-display")?.textContent).toBe(
    "sk-lx-visible-main-key",
  );
  resolveDocsSecret({
    ok: true,
    data: { apiKey: "sk-lx-visible-docs-key" },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector("#docs-code")?.textContent).toContain(
    "sk-lx-visible-docs-key",
  );

  // A valid canonicalizable language switch still updates UI and clears both revealed secrets.
  pushRawLanguage({ language: "zh-cn", messages: validZh });
  expect(document.documentElement.lang).toBe("zh-CN");
  expect(document.querySelector("#api-key-display")?.textContent).not.toBe(
    "sk-lx-visible-main-key",
  );
  expect(document.querySelector("#docs-code")?.textContent).not.toContain(
    "sk-lx-visible-docs-key",
  );
  expect(document.querySelector("#gw-status-label")?.textContent).toBe(
    zhCN.gatewayConsole.statusRunning,
  );
});

it.each(["zh-CN", "en"] as const)(
  "rejects sparse, partial, and prototype-key language catalogs without wiping secrets or locking recovery (%s)",
  async (initialLanguage) => {
    const otherLanguage = initialLanguage === "zh-CN" ? "en" : "zh-CN";
    let resolveDocsSecret!: (value: unknown) => void;
    const getSecret = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({
        ok: true,
        data: { apiKey: "sk-lx-preserved-main-key" },
      })
      .mockImplementationOnce(
        () =>
          new Promise<unknown>((resolve) => {
            resolveDocsSecret = resolve;
          }),
      );

    const { switchTo, pushRawLanguage } = await mountGateway(undefined, {
      getSecret,
    });
    if (initialLanguage === "zh-CN") {
      switchTo("zh-CN");
    } else {
      document.documentElement.lang = "en";
    }

    // Reveal main gateway API key and start in-flight Docs modal key reveal.
    document.querySelector<HTMLButtonElement>("#btn-toggle-advanced")!.click();
    document.querySelector<HTMLButtonElement>("#btn-reveal-key")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector("#api-key-display")?.textContent).toBe(
      "sk-lx-preserved-main-key",
    );

    document.querySelector<HTMLButtonElement>("#btn-open-docs")!.click();
    document.querySelector<HTMLButtonElement>("#btn-docs-reveal-key")!.click();

    const validOther = resolvePageMessages(
      gatewayMessages,
      otherLanguage,
    ).messages;
    const partialMissingOne = { ...validOther } as Record<string, unknown>;
    delete partialMissingOne.statusRunning;
    const protoOnly = JSON.parse(
      `{"__proto__":["${otherLanguage}","x"],"constructor":["${otherLanguage}","x"]}`,
    ) as Record<string, unknown>;
    const fullWithProto = JSON.parse(
      JSON.stringify(validOther).replace(
        /^\{/u,
        `{"__proto__":["${otherLanguage}","x"],`,
      ),
    ) as Record<string, unknown>;

    for (const badMessages of [
      { bogusKey: [otherLanguage, "x"] },
      protoOnly,
      fullWithProto,
      partialMissingOne,
    ]) {
      expect(() =>
        pushRawLanguage({ language: otherLanguage, messages: badMessages }),
      ).not.toThrow();
    }

    // Language, localized copy, revealed key, and epochs remain completely intact.
    expect(document.documentElement.lang).toBe(initialLanguage);
    expect(document.querySelector("#gw-status-label")?.textContent).toBe(
      initialLanguage === "zh-CN"
        ? zhCN.gatewayConsole.statusRunning
        : "Running",
    );
    expect(document.querySelector("#api-key-display")?.textContent).toBe(
      "sk-lx-preserved-main-key",
    );

    resolveDocsSecret({
      ok: true,
      data: { apiKey: "sk-lx-preserved-docs-key" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector("#docs-code")?.textContent).toContain(
      "sk-lx-preserved-docs-key",
    );

    // Subsequent valid full catalog for the target language switches cleanly (no lockout).
    pushRawLanguage({ language: otherLanguage, messages: validOther });
    expect(document.documentElement.lang).toBe(otherLanguage);
    expect(document.querySelector("#gw-status-label")?.textContent).toBe(
      otherLanguage === "zh-CN" ? zhCN.gatewayConsole.statusRunning : "Running",
    );
    expect(document.querySelector("#api-key-display")?.textContent).not.toBe(
      "sk-lx-preserved-main-key",
    );
    expect(document.querySelector("#docs-code")?.textContent).not.toContain(
      "sk-lx-preserved-docs-key",
    );
  },
);

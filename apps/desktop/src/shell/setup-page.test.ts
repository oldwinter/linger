// @vitest-environment jsdom
import { minNvidiaDriverForCuda } from "@linger/service-kit/nvidia-driver";
import { beforeEach, describe, expect, it, vi } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { localizePage } from "../i18n/page.js";
import {
  NVIDIA_DRIVER_DOWNLOAD_URL,
  NVIDIA_DRIVER_GUIDE_URL,
  type SetupCommand,
  type SetupLocalModelsCheck,
  type SetupReason,
  type SetupState,
} from "../shared/setup.js";

import { setupMessages } from "./setup.messages.js";

import {
  rawPage,
  messagesRuntime,
  PASSWORD,
  state,
  openPage,
  $,
  GB,
  capable,
  small,
  TOOL_WORDS,
  reason,
  held,
  welcome,
  installed,
  rows,
  card,
  inRow,
  stage,
  open,
  button,
  resetSetupPage,
  setStopPage,
} from "./setup-page-test-helpers.js";

beforeEach(() => {
  resetSetupPage();
  document.body.innerHTML = "";
  for (const key of Object.keys(document.body.dataset))
    delete document.body.dataset[key];
});

describe("setup page finish screen", () => {
  it("shows a passwordless ready screen without exposing local sign-in credentials", async () => {
    const { push, run } = await openPage();
    push(state("ready", { email: "admin@gmail.com" }));
    expect(
      document.querySelector('section[data-step="ready"].active'),
    ).not.toBeNull();
    expect($("ready-title").textContent).toBe("LingerX is ready");
    expect(document.getElementById("ready-sub")).toBeNull();
    expect(document.getElementById("account")).toBeNull();
    expect(document.getElementById("account-toggle")).toBeNull();
    expect(document.getElementById("account-email")).toBeNull();
    expect(document.getElementById("account-password")).toBeNull();
    expect(document.getElementById("account-change")).toBeNull();
    expect(document.body.textContent).not.toContain("admin@gmail.com");
    expect(document.body.textContent).not.toContain(PASSWORD);

    $("open").click();
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith({ op: "finish" }));
  });

  it("keeps credentials hidden even when the backend reports an account notice", async () => {
    const { push } = await openPage();
    push(
      state("ready", {
        error:
          "The local account file must be private and owned by the current user (chmod 600).",
      }),
    );
    expect(document.getElementById("account")).toBeNull();
    expect(document.body.textContent).not.toContain("chmod 600");
    expect($("open")).not.toBeNull();
  });
});

describe("setup page two-step welcome", () => {
  it("names Claude Code and Codex with their vendors' marks", async () => {
    await openPage(welcome({ state: "checking" }), "welcome");
    expect(inRow("claude", ".tile svg.brand path").getAttribute("fill")).toBe(
      "#D97757",
    );
    expect(inRow("codex", ".tile img.brand").getAttribute("src")).toBe(
      "codex.png",
    );
  });

  it("keeps body unready until the first render so scene and topbar never flash first", async () => {
    resetSetupPage();
    expect(rawPage).toMatch(
      /body:not\(\[data-ready\]\)\s*\{\s*background:\s*var\(--wizard-canvas\);/,
    );
    expect(rawPage).toMatch(
      /body:not\(\[data-ready\]\)\s*\.scene,\s*body:not\(\[data-ready\]\)\s*\.topbar\s*\{\s*display:\s*none;/,
    );
    const page = localizePage(rawPage, messagesRuntime, setupMessages, "en");
    const [, body] = /<body[^>]*>([\s\S]*)<\/body>/.exec(page)!;
    const [, script] = /<script>([\s\S]*)<\/script>/.exec(body!)!;
    document.body.innerHTML = body!.replace(/<script>[\s\S]*<\/script>/, "");
    let resolveState!: (next: SetupState) => void;
    let listener: ((next: SetupState) => void) | undefined;
    Object.assign(window, {
      matchMedia: () => ({ matches: true }),
      lingerSetup: {
        introMs: 80,
        nvidiaDriverDownloadUrl: NVIDIA_DRIVER_DOWNLOAD_URL,
        nvidiaDriverGuideUrl: NVIDIA_DRIVER_GUIDE_URL,
        minDriverForCuda: minNvidiaDriverForCuda,
        getState: () =>
          new Promise<SetupState>((resolve) => {
            resolveState = resolve;
          }),
        onState: (callback: (next: SetupState) => void) => {
          listener = callback;
          return () => {};
        },
        run: vi.fn(async () => welcome({ state: "checking" })),
      },
    });
    const intervals: ReturnType<typeof setInterval>[] = [];
    const timeouts: ReturnType<typeof setTimeout>[] = [];
    setStopPage(() => {
      intervals.forEach(clearInterval);
      timeouts.forEach(clearTimeout);
    });
    new Function("setInterval", "setTimeout", script!)(
      (...args: Parameters<typeof setInterval>) => {
        const id = setInterval(...args);
        intervals.push(id);
        return id;
      },
      (...args: Parameters<typeof setTimeout>) => {
        const id = setTimeout(...args);
        timeouts.push(id);
        return id;
      },
    );
    expect(document.body.dataset.ready).toBeUndefined();
    expect(document.body.dataset.look).toBeUndefined();

    // The main process pushes a state when the window shows, often before
    // getState answers (it refreshes permissions and sign-in first). The
    // page has no step yet and must not draw that state.
    listener!({ ...welcome({ state: "checking" }), windowShown: true });
    expect(document.body.dataset.ready).toBeUndefined();
    expect(document.body.dataset.look).toBeUndefined();

    resolveState({ ...welcome({ state: "checking" }), windowShown: false });
    await vi.waitFor(() =>
      expect(
        document.querySelector('section[data-step="welcome"].active'),
      ).not.toBeNull(),
    );
    expect(document.body.dataset.ready).toBe("true");
    expect(document.body.dataset.look).toBe("wizard");
    expect(document.body.dataset.chrome).toBe("off");

    // Non-wizard steps keep data-ready="true" without data-look="wizard" so
    // scene and topbar display normally.
    document.querySelector<HTMLElement>('[data-go="server"]')?.click();
    listener!({
      ...welcome({ state: "checking" }),
      signedIn: true,
      enrolled: false,
    });
    expect(document.body.dataset.ready).toBe("true");
    expect(document.body.dataset.look).toBeUndefined();
  });

  it("holds the welcome intro until windowShown becomes true, then starts INTRO_MS and hands off", async () => {
    expect(rawPage).toMatch(
      /\.intro\[data-intro="waiting"\]\s*\{\s*opacity:\s*0;/,
    );
    const { push } = await openPage(
      { ...welcome({ state: "checking" }), windowShown: false },
      "welcome",
      "en",
      80,
    );
    expect(stage()).toBe("intro");
    expect($("welcome-checking").hidden).toBe(false);
    expect($("welcome-checking").dataset.intro).toBe("waiting");
    expect($("intro-title").textContent).toBe("Welcome to LingerX");
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(stage()).toBe("intro");
    expect($("welcome-checking").dataset.intro).toBe("waiting");
    push({ ...welcome({ state: "checking" }), windowShown: true });
    expect(stage()).toBe("intro");
    expect($("welcome-checking").dataset.intro).toBe("playing");
    await vi.waitFor(() => expect(stage()).toBe("choose"), { timeout: 2000 });
    expect($("welcome-checking").dataset.intro).toBeUndefined();
  });

  it("counts INTRO_MS from the intro's first frame, not from when it was asked to play", async () => {
    // A busy renderer: the intro's animations stay pending until a frame is
    // drawn, which here is when the test resolves `ready`.
    let firstFrame!: () => void;
    const ready = new Promise<void>((resolve) => {
      firstFrame = resolve;
    });
    const animate = vi.fn(() => ({
      ready,
      finished: new Promise(() => {}),
      cancel: () => {},
    }));
    const original = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "animate",
    );
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      value: animate,
    });
    try {
      await openPage(
        { ...welcome({ state: "checking" }), windowShown: true },
        "welcome",
        "en",
        80,
      );
      expect(stage()).toBe("intro");
      expect($("welcome-checking").dataset.intro).toBe("playing");
      expect(animate).toHaveBeenCalled();
      // Well past INTRO_MS with no frame drawn: the intro is still showing.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(stage()).toBe("intro");
      firstFrame();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stage()).toBe("intro");
      await vi.waitFor(() => expect(stage()).toBe("choose"), { timeout: 2000 });
    } finally {
      if (original)
        Object.defineProperty(Element.prototype, "animate", original);
      else delete (Element.prototype as { animate?: unknown }).animate;
    }
  });

  it("holds the welcome intro while hidden and starts once document visibility becomes visible", async () => {
    const original = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    let visibility: DocumentVisibilityState = "hidden";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    try {
      await openPage(
        { ...welcome({ state: "checking" }), windowShown: true },
        "welcome",
        "en",
        80,
      );
      expect(stage()).toBe("intro");
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(stage()).toBe("intro");
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(stage()).toBe("intro");
      await vi.waitFor(() => expect(stage()).toBe("choose"), { timeout: 2000 });
    } finally {
      if (original)
        Object.defineProperty(document, "visibilityState", original);
      else delete (document as { visibilityState?: unknown }).visibilityState;
    }
  });

  it("plays the welcome, then offers the three sources while the check still runs", async () => {
    const { run, push } = await openPage(
      welcome({ state: "checking" }),
      "welcome",
      "en",
      // Long enough to look at the intro on a busy machine.
      1500,
    );
    expect(stage()).toBe("intro");
    // The orb and a welcome: no words about the check.
    expect($("welcome-checking").hidden).toBe(false);
    expect($("intro-title").textContent).toBe("Welcome to LingerX");
    const shown = () =>
      $("welcome-checking")
        .textContent.replace($("intro-title").textContent, "")
        .trim();
    expect(shown()).toBe("");
    expect(document.getElementById("checking-skip")).toBeNull();
    expect(document.body.textContent).not.toContain("Choose now");
    expect($("welcome-checking").getAttribute("aria-label")).toBe(
      "Getting ready",
    );
    expect($("stage-bar").hidden).toBe(true);
    expect($("local-setup").hidden).toBe(true);
    expect($("step-label").textContent).toBe("");
    // The runtime rows are read once, for step 2.
    expect(run).toHaveBeenCalledWith({ op: "local.runtimes.check" });
    // The intro hands off by itself; the check is still running.
    await vi.waitFor(() => expect(stage()).toBe("choose"), { timeout: 5000 });
    expect($("step-label").textContent).toBe("Step 1 of 3");
    // No step marks in the corner; the step is read out, not drawn.
    expect(document.querySelector("#pips, .pips")).toBeNull();
    expect($("welcome-checking").hidden).toBe(true);
    expect($("source-grid").hidden).toBe(false);
    // The local model can be picked and says, quietly, that it is checked.
    expect(card("local").disabled).toBe(false);
    expect(card("local").dataset.pending).toBe("true");
    expect($("source-local-about").textContent).toBe("Checking this computer…");
    expect(card("byok").disabled).toBe(false);
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    expect($("plan-why").hidden).toBe(true);
    expect(card("local").querySelector(".spinner")).toBeNull();
    // The first run downloads the localmodels tool; no word of it.
    push(
      welcome({
        state: "checking",
        download: { completed: 12 * 1024 ** 2, total: 69 * 1024 ** 2 },
      }),
    );
    expect(document.body.textContent).not.toContain("setup tools");
    expect($("source-local-about").textContent).toBe("Checking this computer…");
    // The answer settles the advice once, onto the local model.
    push(welcome(capable));
    expect(card("local").getAttribute("aria-checked")).toBe("true");
    expect(card("local").dataset.pending).toBe("false");
    expect(card("local").tabIndex).toBe(0);
    expect(card("subscription").tabIndex).toBe(-1);
    // A title and one short line per card; no badges, no subtitle.
    expect(document.querySelector(".source-rec, .source-pill")).toBeNull();
    expect(
      document.querySelector(
        '[data-step="welcome"] :is(.eyebrow:not(.behind), .lead)',
      ),
    ).toBeNull();
    expect($("welcome-title").textContent).toBe("Create your first agent");
    expect($("welcome-lead").hidden).toBe(true);
    expect($("source-local-about").textContent).toBe(
      "Running AI models on this device",
    );
    expect(card("byok").querySelector("b")!.textContent).toBe("Model API key");
    expect($("source-byok-about").textContent).toBe(
      "Connect with your own model API key",
    );
    expect($("source-sub-about").textContent).toBe(
      "Use your existing AI subscription",
    );
    expect($("source-sub-about").textContent).not.toMatch(/ChatGPT|Claude/i);
    expect(document.body.textContent).not.toContain("BYOK");
    expect($("source-continue").hidden).toBe(false);
    expect($("local-install").hidden).toBe(true);
    expect($("plan-line").textContent).toBe("");
    // Step 1 offers no way off to a team server.
    expect(document.getElementById("team")).toBeNull();
    expect(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-step="welcome"] [data-go="server"]',
        ),
      ].filter((el) => !el.closest("[hidden]")),
    ).toEqual([]);
    expect(document.body.textContent).not.toContain("team server");
    // Settled: a later sign-in does not move it again.
    push(
      welcome(capable, {
        runtimes: rows({}, { installed: true, signedIn: true }),
      }),
    );
    expect(card("local").getAttribute("aria-checked")).toBe("true");
    expect(installed(run)).toEqual([]);
  });

  it("never moves a card the person picked when the check answers", async () => {
    const { push } = await openPage(welcome({ state: "checking" }), "welcome");
    expect(stage()).toBe("choose");
    card("byok").click();
    push(welcome(capable));
    expect(card("byok").getAttribute("aria-checked")).toBe("true");
    expect(card("local").getAttribute("aria-checked")).toBe("false");
  });

  it("goes on to the local model while it is checked, and fills its card in", async () => {
    const { run, push } = await openPage(
      welcome({ state: "checking" }),
      "welcome",
    );
    open("local");
    expect(stage()).toBe("settings");
    expect($("welcome-title").textContent).toBe("Local model");
    // The card's outline, quietly shimmering; nothing to change or install.
    expect($("local-row").dataset.pending).toBe("true");
    expect($("local-row").getAttribute("aria-busy")).toBe("true");
    expect($("local-model-name").textContent).toBe("");
    expect($("local-model-sub").textContent).toBe("Checking this computer…");
    expect($("local-model-why-row").hidden).toBe(true);
    expect(button("model-change").disabled).toBe(true);
    expect(button("local-install").disabled).toBe(true);
    push(welcome(capable));
    expect($("local-row").dataset.pending).toBe("false");
    expect($("local-model-name").textContent).toBe("qwen3-8b");
    expect(button("local-install").disabled).toBe(false);
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "local" }),
    );
  });

  it("keeps Continue off a local model the check turned down", async () => {
    const { push } = await openPage(welcome({ state: "checking" }), "welcome");
    card("local").click();
    expect(button("source-continue").disabled).toBe(false);
    push(welcome(small));
    // The pick stays where the person put it, and says why it can't go on.
    expect(card("local").getAttribute("aria-checked")).toBe("true");
    expect(card("local").disabled).toBe(true);
    expect($("source-local-about").textContent).toBe("Not available here");
    expect($("plan-why").hidden).toBe(false);
    expect(button("source-continue").disabled).toBe(true);
    card("subscription").click();
    expect(button("source-continue").disabled).toBe(false);
  });

  it("says briefly when the check failed, and the other sources still work", async () => {
    const { push, run } = await openPage(
      welcome({ state: "checking" }),
      "welcome",
    );
    push(
      welcome(
        { state: "unavailable" },
        { runtimes: rows({}, { installed: true, signedIn: true }) },
      ),
    );
    expect(card("local").disabled).toBe(true);
    expect(card("local").dataset.pending).toBe("false");
    expect($("plan-why").textContent).toBe("Couldn't check this computer.");
    expect(card("byok").disabled).toBe(false);
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    open("subscription");
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "subscription" }),
    );
  });

  it("lets BYOK and a subscription go on while the check runs", async () => {
    const { run } = await openPage(
      welcome(
        { state: "checking" },
        { runtimes: rows({}, { installed: true, signedIn: true }) },
      ),
      "welcome",
    );
    open("subscription");
    expect(stage()).toBe("settings");
    expect(button("local-install").disabled).toBe(false);
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "subscription" }),
    );
    expect(installed(run)[0]).not.toHaveProperty("model");
  });

  it("installs the local model with Pi from its settings", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    $("source-continue").click();
    expect(stage()).toBe("settings");
    expect($("step-label").textContent).toBe("Step 2 of 3");
    expect($("welcome-title").textContent).toBe("Local model");
    expect($("local-row").hidden).toBe(false);
    expect($("subscription-row").hidden).toBe(true);
    expect($("byok-row").hidden).toBe(true);
    expect($("local-model-name").textContent).toBe("qwen3-8b");
    expect($("plan-line").textContent).toBe("");
    expect(button("local-install").disabled).toBe(false);
    $("local-install").click();
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    const [command] = installed(run);
    expect(command).toMatchObject({ op: "local.start", runtime: "local" });
    // The installation makes its own sign-in account, as before.
    expect(command).not.toHaveProperty("account");
    expect(command).not.toHaveProperty("keys");
  });

  it("goes back to the sources with Back or Escape, and on with Enter", async () => {
    await openPage(welcome(capable), "welcome");
    open("subscription");
    expect(stage()).toBe("settings");
    expect($("welcome-title").textContent).toBe("Subscription");
    $("source-back").click();
    expect(stage()).toBe("choose");
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    card("subscription").dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(card("local").getAttribute("aria-checked")).toBe("true");
    card("local").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(stage()).toBe("settings");
    expect($("welcome-title").textContent).toBe("Local model");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(stage()).toBe("choose");
  });

  it("picks the subscription when a runtime is signed in already", async () => {
    await openPage(
      welcome(capable, {
        runtimes: rows({}, { installed: true, signedIn: true }),
      }),
      "welcome",
    );
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    expect($("source-sub-about").textContent).toBe(
      "Use your existing AI subscription",
    );
  });

  it("holds a local model that needs free memory and checks again on request", async () => {
    const { run } = await openPage(welcome(held), "welcome");
    expect(card("local").disabled).toBe(true);
    expect($("source-local-about").textContent).toBe("Temporarily unavailable");
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    expect($("plan-why").textContent).toBe(
      "Not enough free memory. Close other apps.",
    );
    expect($("local-card-item").contains($("plan-why"))).toBe(true);
    expect($("local-card-item").contains($("local-recheck"))).toBe(true);
    expect(card("local").contains($("local-recheck"))).toBe(false);
    expect(document.querySelector(".wz-aux")!.contains($("plan-why"))).toBe(
      false,
    );
    expect(
      document.querySelector(".wz-aux")!.contains($("local-recheck")),
    ).toBe(false);
    expect($("local-card-item").dataset.hasWhy).toBe("true");
    expect($("local-card-item").dataset.actions).toBe("recheck");
    expect($("local-recheck").hidden).toBe(false);
    $("local-recheck").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.recheck" }),
    );
    // The held reason stays on step 1.
    $("source-continue").click();
    expect($("plan-why").hidden).toBe(true);
    expect($("local-recheck").hidden).toBe(true);
  });

  it("says how much memory a held local model needs and how much is free", async () => {
    const withCounts = (reasons: SetupReason[]): SetupLocalModelsCheck => ({
      ...held,
      freeMemory: {
        ramAvailableBytes: 2899102924,
        ramRequiredBytes: 13689304433,
        vramFreeBytes: 3 * GB,
        vramRequiredBytes: 9 * GB,
      },
      reasons,
    });
    // The GPU and the RAM each name what is free and what the install needs.
    await openPage(
      welcome(
        withCounts([
          reason({
            code: "gpu-memory-required",
            gpuIndex: 1,
            freeBytes: 3 * GB,
            requiredBytes: 9 * GB,
          }),
          reason({
            code: "free-memory-required",
            freeBytes: 2899102924,
            requiredBytes: 13689304433,
          }),
        ]),
      ),
      "welcome",
    );
    expect($("plan-why").textContent).toBe(
      "Other programs are using GPU 1's memory (3.0 GB free, 9.0 GB needed). Close apps using the GPU. Not enough free memory (qwen3-8b needs 12.7 GB, 2.7 GB available). Close other apps and try again.",
    );
    expect($("source-local-about").textContent).toBe("Temporarily unavailable");
    expect(document.body.textContent).not.toContain(TOOL_WORDS);

    // Without a target model name, fall back to the generic free-memory copy.
    const { model: _omitModel, ...heldWithoutModel } = held;
    await openPage(
      welcome({
        ...heldWithoutModel,
        freeMemory: {
          ramAvailableBytes: 2899102924,
          ramRequiredBytes: 13689304433,
        },
        reasons: [
          reason({
            code: "free-memory-required",
            freeBytes: 2899102924,
            requiredBytes: 13689304433,
          }),
        ],
      }),
      "welcome",
    );
    expect($("plan-why").textContent).toBe(
      "Not enough free memory (2.7 GB free, 12.7 GB needed). Close other apps.",
    );

    // Localized zh-CN model-named memory message and fallback.
    await openPage(
      welcome({
        ...held,
        model: {
          name: "Spark X2.6 4B",
          library: "spark-x2.6-4b-q4km:Q4_K_M",
          downloadBytes: 3 * GB,
          diskBytes: 3 * GB,
          memoryBytes: Math.round(6.2 * GB),
        },
        freeMemory: {
          ramAvailableBytes: Math.round(5.5 * GB),
          ramRequiredBytes: Math.round(6.2 * GB),
        },
        reasons: [
          reason({
            code: "free-memory-required",
            freeBytes: Math.round(5.5 * GB),
            requiredBytes: Math.round(6.2 * GB),
          }),
        ],
      }),
      "welcome",
      "zh-CN",
    );
    expect($("plan-why").textContent).toBe(
      zhCN.setup.reasonFreeMemoryModel
        .replace("{model}", "Spark X2.6 4B")
        .replace("{needed}", "6.2 GB")
        .replace("{free}", "5.5 GB"),
    );
    expect($("local-recheck").hidden).toBe(false);
  });

  it("installs a promoted non-recommended fitting model, drops unfitting pickedModel on recheck, and surfaces why an unfitting option disables Continue", async () => {
    const promoted: SetupLocalModelsCheck = {
      state: "checked",
      eligible: true,
      memoryBytes: 16 * GB,
      totalMemoryBytes: 16 * GB,
      availableMemoryBytes: Math.round(8.3 * GB),
      diskFreeBytes: 200 * GB,
      model: {
        name: "Spark X2.6 4B",
        library: "spark-x2.6-4b-q4km:Q4_K_M",
        downloadBytes: Math.round(2.8 * GB),
        diskBytes: Math.round(2.8 * GB),
        memoryBytes: Math.round(4.8 * GB),
      },
      models: [
        {
          library: "ornith-1.5-9b:Q4_K_M",
          name: "Ornith 1.5 9B (Q4_K_M)",
          displayName: "Ornith 1.5 9B",
          quant: "Q4_K_M",
          downloadBytes: Math.round(5.5 * GB),
          memoryBytes: Math.round(9.5 * GB),
          fits: false,
          needsMemoryBytes: Math.round(12.4 * GB),
          recommended: true,
        },
        {
          library: "spark-x2.6-4b-q4km:Q4_K_M",
          name: "Spark X2.6 4B (Q4_K_M)",
          displayName: "Spark X2.6 4B",
          publisher: "XHToken",
          quant: "Q4_K_M",
          downloadBytes: Math.round(2.8 * GB),
          memoryBytes: Math.round(4.8 * GB),
          fits: true,
          quality: 44,
          decodeTokS: 82.4,
        },
        {
          library: "qwen3-4b:Q4_K_M",
          name: "Qwen3 4B (Q4_K_M)",
          displayName: "Qwen3 4B",
          publisher: "Qwen",
          quant: "Q4_K_M",
          downloadBytes: Math.round(2.6 * GB),
          memoryBytes: Math.round(4.5 * GB),
          fits: true,
          quality: 40,
          decodeTokS: 88,
        },
      ],
      recommendation: "local-models",
    };
    const base = welcome(promoted);
    const { run, push } = await openPage(base, "welcome");

    expect(card("local").disabled).toBe(false);
    expect($("plan-why").hidden).toBe(true);
    expect($("local-recheck").hidden).toBe(true);

    open("local");
    expect($("local-model-name").textContent).toBe("Spark X2.6 4B");
    expect($("local-model-why-row").hidden).toBe(true);
    expect(button("settings-continue").disabled).toBe(false);

    // Clicking Install on a promoted non-recommended model passes its library id.
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({
        op: "local.start",
        runtime: "local",
        model: "spark-x2.6-4b-q4km:Q4_K_M",
      }),
    );
    run.mockClear();

    // Pick Qwen3 4B in the picker, then simulate a recheck where Qwen3 4B no
    // longer fits and modelCheck was cleared: Step 2 must fall back to Spark.
    $("model-change").click();
    const qwenRow = document.querySelector<HTMLButtonElement>(
      '#model-list .mrow[data-library="qwen3-4b:Q4_K_M"]',
    )!;
    qwenRow.click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.model.check",
        model: "qwen3-4b:Q4_K_M",
      }),
    );
    expect($("local-model-name").textContent).toBe("Qwen3 4B");

    const afterRecheck: SetupLocalModelsCheck = {
      ...promoted,
      models: promoted.models!.map((option) =>
        option.library === "qwen3-4b:Q4_K_M"
          ? { ...option, fits: false, needsMemoryBytes: Math.round(9 * GB) }
          : option,
      ),
    };
    push({
      ...welcome(afterRecheck),
      localServer: {
        ...welcome(afterRecheck).localServer,
        modelCheck: undefined,
      },
    });
    expect($("local-model-name").textContent).toBe("Spark X2.6 4B");
    expect(button("settings-continue").disabled).toBe(false);
    expect($("local-model-why-row").hidden).toBe(true);
    run.mockClear();
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({
        op: "local.start",
        runtime: "local",
        model: "spark-x2.6-4b-q4km:Q4_K_M",
      }),
    );

    // If eligible: true arrives with zero fitting catalog options, Continue is
    // disabled AND #local-model-why-row explains the memory shortfall.
    const stackDisagrees: SetupLocalModelsCheck = {
      ...promoted,
      model: {
        name: "Ornith 1.5 9B",
        library: "ornith-1.5-9b:Q4_K_M",
        downloadBytes: Math.round(5.5 * GB),
        diskBytes: Math.round(5.5 * GB),
        memoryBytes: Math.round(9.5 * GB),
      },
      models: [promoted.models![0]!],
    };
    push(welcome(stackDisagrees));
    expect(button("settings-continue").disabled).toBe(true);
    expect($("local-model-why-row").hidden).toBe(false);
    expect($("local-model-why").textContent).toContain("12.4 GB");
  });

  it("shows the hold reason and disables Change on Step 2 when blockedNow arrives without a plan or alongside fitting catalog rows", async () => {
    const { push } = await openPage(welcome({ state: "checking" }), "welcome");
    // Enter Step 2 while inspection is still in flight.
    open("local");

    // 1. Plan-less blocked-now hold (e.g. gateway-port-in-use).
    push(
      welcome({
        state: "checked",
        eligible: false,
        blockedNow: true,
        memoryBytes: 16 * GB,
        diskFreeBytes: 200 * GB,
        reasons: [reason({ code: "gateway-port-in-use" })],
        recommendation: "codex",
      }),
    );
    expect(button("settings-continue").disabled).toBe(true);
    expect($("local-model-why-row").hidden).toBe(false);
    expect($("local-model-why").textContent).toContain("gateway port");
    expect(button("model-change").disabled).toBe(true);

    // 2. blocked-now hold with a model and fitting catalog rows (e.g. pre-fits_now
    // or non-memory blocker alongside fitting library builds).
    push(
      welcome({
        state: "checked",
        eligible: false,
        blockedNow: true,
        memoryBytes: 16 * GB,
        totalMemoryBytes: 16 * GB,
        availableMemoryBytes: Math.round(8.3 * GB),
        diskFreeBytes: 200 * GB,
        model: {
          name: "Spark X2.6 4B",
          library: "spark-x2.6-4b-q4km:Q4_K_M",
          downloadBytes: Math.round(2.8 * GB),
          diskBytes: Math.round(2.8 * GB),
          memoryBytes: Math.round(4.8 * GB),
        },
        models: [
          {
            library: "spark-x2.6-4b-q4km:Q4_K_M",
            name: "Spark X2.6 4B (Q4_K_M)",
            displayName: "Spark X2.6 4B",
            quant: "Q4_K_M",
            downloadBytes: Math.round(2.8 * GB),
            memoryBytes: Math.round(4.8 * GB),
            fits: true,
          },
          {
            library: "qwen3-4b:Q4_K_M",
            name: "Qwen3 4B (Q4_K_M)",
            displayName: "Qwen3 4B",
            quant: "Q4_K_M",
            downloadBytes: Math.round(2.6 * GB),
            memoryBytes: Math.round(4.5 * GB),
            fits: true,
          },
        ],
        reasons: [reason({ code: "gateway-port-in-use" })],
        recommendation: "codex",
      }),
    );
    expect(button("settings-continue").disabled).toBe(true);
    expect($("local-model-why-row").hidden).toBe(false);
    expect($("local-model-why").textContent).toContain("gateway port");
    expect(button("model-change").disabled).toBe(true);
  });

  it("holds local models without a plan for gateway-port-in-use, harness-unavailable, port-check-failed and ports-in-use and offers Check again", async () => {
    for (const [code, expectWhy] of [
      [
        "gateway-port-in-use",
        "Another program is using the local model gateway port.",
      ],
      [
        "harness-unavailable",
        "The Pi runtime required for local models isn't ready right now. Check your connection or permissions.",
      ],
      [
        "port-check-failed",
        "Couldn't check whether the ports local models need are free.",
      ],
      [
        "ports-in-use",
        "Some local ports that local models need are in use. Close the programs using them, then choose Check again.",
      ],
    ] as const) {
      const blockedWithoutPlan: SetupLocalModelsCheck = {
        state: "checked",
        eligible: false,
        blockedNow: true,
        memoryBytes: 64 * GB,
        diskFreeBytes: 400 * GB,
        reasons: [reason({ code })],
        recommendation: "codex",
      };
      const { run } = await openPage(welcome(blockedWithoutPlan), "welcome");
      expect($("plan-why").textContent).toBe(expectWhy);
      expect($("source-local-about").textContent).toBe(
        "Temporarily unavailable",
      );
      expect(card("local").disabled).toBe(true);
      $("local-recheck").click();
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith({ op: "local.recheck" }),
      );
      expect(document.body.textContent).not.toContain(TOOL_WORDS);
      // Not held, only the reason itself offers Check again.
      const { blockedNow: _held, ...unavailable } = blockedWithoutPlan;
      await openPage(welcome(unavailable), "welcome");
      expect($("plan-why").textContent).toBe(expectWhy);
      expect($("local-recheck").hidden).toBe(false);
    }
  });

  it("offers Check again for a port reason that follows another blocker", async () => {
    for (const [code, portWhy] of [
      [
        "ports-in-use",
        "Some local ports that local models need are in use. Close the programs using them, then choose Check again.",
      ],
      [
        "port-check-failed",
        "Couldn't check whether the ports local models need are free.",
      ],
    ] as const) {
      // Not held: gpu-sharing-required alone offers no Check again, so the
      // button comes from the second reason.
      const unavailable: SetupLocalModelsCheck = {
        state: "checked",
        eligible: false,
        memoryBytes: 64 * GB,
        diskFreeBytes: 400 * GB,
        reasons: [reason({ code: "gpu-sharing-required" }), reason({ code })],
        recommendation: "codex",
      };
      const { run } = await openPage(welcome(unavailable), "welcome");
      expect($("plan-why").textContent).toBe(
        `Another app is using the GPU. ${portWhy}`,
      );
      expect($("local-recheck").hidden).toBe(false);
      $("local-recheck").click();
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith({ op: "local.recheck" }),
      );
      expect(document.body.textContent).not.toContain(TOOL_WORDS);
    }
  });

  it("holds local models for blocked-now CUDA driver blockers without duplicating Check again", async () => {
    const blockedCuda: SetupLocalModelsCheck = {
      state: "checked",
      eligible: false,
      blockedNow: true,
      memoryBytes: 64 * GB,
      diskFreeBytes: 400 * GB,
      reasons: [
        reason({
          code: "cuda-driver-update-required",
          detectedCudaVersion: "12.1",
          requiredCudaVersion: "12.4",
          driverVersion: "535.98",
        }),
      ],
      recommendation: "codex",
    };
    const { run } = await openPage(welcome(blockedCuda), "welcome");
    expect($("plan-why").textContent).toBe(
      "Your NVIDIA driver supports CUDA 12.1, but local models require NVIDIA driver 550+ (CUDA 12.4). Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
    );
    expect(
      $("plan-why").textContent?.match(/choose Check again/g),
    ).toHaveLength(1);
    expect($("source-local-about").textContent).toBe("Temporarily unavailable");
    expect($("local-card-item").dataset.actions).toBe("driver");
    expect($("local-card-item").contains($("local-plan-actions"))).toBe(true);
    expect($("local-recheck").hidden).toBe(false);
    expect($("local-driver-action").hidden).toBe(false);
    expect($("local-driver-action").textContent).toBe("Download NVIDIA driver");
    expect($("local-driver-guide").hidden).toBe(false);
    $("local-driver-action").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "external.open",
        url: NVIDIA_DRIVER_DOWNLOAD_URL,
      }),
    );
    $("local-driver-guide").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "external.open",
        url: NVIDIA_DRIVER_GUIDE_URL,
      }),
    );
    $("local-recheck").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.recheck" }),
    );
    expect(document.body.textContent).not.toContain(TOOL_WORDS);
  });

  it("words every localmodels reason by its code, never the tool's message", async () => {
    const cases: [SetupLocalModelsCheck, string][] = [
      [
        { ...held, reasons: [reason({ code: "gpu-sharing-required" })] },
        "Another app is using the GPU.",
      ],
      [
        { ...held, reasons: [reason({ code: "plan-unavailable" })] },
        "Another app is using the memory it needs. Quit it.",
      ],
      [
        { ...small, reasons: [reason({ code: "gpu-ownership-unknown" })] },
        "Couldn't check which apps are using the GPU. Close GPU apps.",
      ],
      [
        { ...small, reasons: [reason({ code: "facts-unavailable" })] },
        "LingerX couldn't read this computer's memory, disk or GPU.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "cuda-driver-update-required",
              detectedCudaVersion: "12.1",
              requiredCudaVersion: "12.4",
              driverVersion: "535.98",
            }),
          ],
        },
        "Your NVIDIA driver supports CUDA 12.1, but local models require NVIDIA driver 550+ (CUDA 12.4). Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "cuda-driver-update-required",
              detectedCudaVersion: "11.4",
              requiredCudaVersion: "11.8",
            }),
          ],
        },
        "Your NVIDIA driver supports CUDA 11.4, but local models require CUDA 11.8 or newer. Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "cuda-driver-update-required",
              requiredCudaVersion: "12.4",
            }),
          ],
        },
        "Your NVIDIA driver is too old for local models (requires NVIDIA driver 550+ / CUDA 12.4). Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "cuda-driver-update-required",
              requiredCudaVersion: "11.8",
            }),
          ],
        },
        "Your NVIDIA driver is too old for local models (requires CUDA 11.8 or newer). Update your NVIDIA graphics driver (no CUDA Toolkit needed), then choose Check again.",
      ],
      [
        {
          ...small,
          reasons: [
            reason({
              code: "cuda-driver-version-unknown",
              requiredCudaVersion: "12.4",
            }),
          ],
        },
        "LingerX couldn't read the CUDA version from your NVIDIA driver (requires CUDA 12.4 or newer). Update or reinstall your NVIDIA driver, then choose Check again.",
      ],
      [
        {
          ...small,
          reasons: [reason({ code: "cuda-driver-version-unknown" })],
        },
        "LingerX couldn't read the CUDA version from your NVIDIA driver. Update or reinstall your NVIDIA driver, then choose Check again.",
      ],
      [
        { ...small, reasons: [reason({ code: "unsupported-platform" })] },
        "Local models don't run on this system.",
      ],
      [
        {
          ...small,
          reasons: [reason({ code: "gpu-unsupported", gpuVendor: "amd" })],
        },
        "AMD GPUs aren't supported for managed local models yet (NVIDIA GPU or Apple Silicon required). Use a model API key (including an existing local server) or Subscription instead.",
      ],
      [
        {
          ...small,
          reasons: [reason({ code: "gpu-unsupported", gpuVendor: "intel" })],
        },
        "Intel GPUs aren't supported for managed local models yet (NVIDIA GPU or Apple Silicon required). Use a model API key (including an existing local server) or Subscription instead.",
      ],
      [
        {
          ...small,
          reasons: [reason({ code: "gpu-unsupported", gpuVendor: "none" })],
        },
        "No supported GPU was detected for managed local models (NVIDIA GPU or Apple Silicon required). Use a model API key (including an existing local server) or Subscription instead.",
      ],
      [
        { ...small, reasons: [reason({ code: "gpu-unsupported" })] },
        "No supported GPU was detected for managed local models (NVIDIA GPU or Apple Silicon required). Use a model API key (including an existing local server) or Subscription instead.",
      ],
      [
        { ...small, reasons: [reason({ code: "a-new-code" })] },
        "This computer can't run a local model now.",
      ],
    ];
    for (const [check, words] of cases) {
      await openPage(welcome(check), "welcome");
      expect($("plan-why").textContent).toContain(words);
      expect(document.body.textContent).not.toContain(TOOL_WORDS);
    }
  });

  it("shows the Local model card disabled with the reason when none can run", async () => {
    await openPage(welcome(small), "welcome");
    expect(card("local").disabled).toBe(true);
    expect($("source-local-about").textContent).toBe("Not available here");
    expect($("plan-why").textContent).toBe(
      "No local model fits this computer.",
    );
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    await openPage(welcome({ state: "unavailable" }), "welcome");
    expect($("plan-why").textContent).toBe("Couldn't check this computer.");
    expect(card("local").disabled).toBe(true);
  });

  it("offers Open NVIDIA App on Windows when detected and names the required driver branch", async () => {
    const winState: SetupState = {
      ...welcome({
        ...small,
        blockedNow: true,
        reasons: [
          reason({
            code: "cuda-driver-update-required",
            detectedCudaVersion: "12.8",
            requiredCudaVersion: "13.0",
            driverVersion: "572.83",
          }),
        ],
        recommendation: "codex",
      }),
      platform: "win32",
      driverUpdate: { nvidiaApp: "nvidia_app" },
    };
    const { run } = await openPage(winState, "welcome");
    expect($("plan-why").textContent).toContain(
      "NVIDIA driver 580+ (CUDA 13.0)",
    );
    expect($("local-driver-action").hidden).toBe(false);
    expect($("local-driver-action").textContent).toBe("Open NVIDIA App");
    $("local-driver-action").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "driver.open-nvidia-app" }),
    );
  });

  it("keeps step 2 to the source and where it installs: no More options or app keys", async () => {
    await openPage(welcome(capable), "welcome");
    $("source-continue").click();
    expect(document.getElementById("local-customize")).toBeNull();
    expect(document.getElementById("local-options")).toBeNull();
    expect(document.getElementById("key-composio")).toBeNull();
    expect($("location-row").hidden).toBe(false);
    expect($("location-path").textContent).toBe("~/.simplexai");
    expect($("location-reset").hidden).toBe(true);
    expect(document.body.textContent).not.toContain("More options");
    expect(document.body.textContent).not.toContain("Private to this computer");
  });

  it("holds Install on a location without room and offers the defaults", async () => {
    const base = welcome(capable);
    const { run } = await openPage(
      {
        ...base,
        localServer: {
          ...base.localServer,
          location: {
            path: "D:\\Linger",
            custom: true,
            error: "Not enough free space on this drive.",
          },
        },
      },
      "welcome",
    );
    $("source-continue").click();
    expect(($("local-install") as HTMLButtonElement).disabled).toBe(true);
    // The row says what stops Install.
    expect($("location-row").dataset.warn).toBe("true");
    expect($("location-change").hidden).toBe(false);
    expect($("location-sub").textContent).toBe(
      "LingerX can't write to this folder. Choose another one.",
    );
    expect($("location-reset").hidden).toBe(false);
    $("location-reset").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.location.reset" }),
    );
  });
});

describe("setup page subscription runtimes", () => {
  it("enables Install only once Claude Code or Codex is signed in", async () => {
    const { run, push } = await openPage(
      welcome(small, { runtimes: rows({}, {}, {}) }),
      "welcome",
    );
    open("subscription");
    expect($("welcome-lead").hidden).toBe(false);
    expect($("welcome-lead").textContent).toBe(
      "Connect an AI tool on this device to power your agent.",
    );
    // Claude Code, Codex, and Antigravity only; Pi installs by itself when it is needed.
    expect(
      [...document.querySelectorAll<HTMLElement>(".choice.runtime")].map(
        (el) => el.dataset.runtime,
      ),
    ).toEqual(["claude", "codex", "antigravity"]);
    // A name and one status line each: no plans, versions or roles.
    for (const runtime of ["claude", "codex", "antigravity"])
      expect(inRow(runtime, "[data-runtime-sub]").textContent).toBe(
        "Not connected",
      );
    expect(inRow("claude", "[data-runtime-install]").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-install]").textContent).toBe(
      "Connect",
    );
    expect(inRow("claude", "[data-runtime-signin]").hidden).toBe(true);
    expect(button("local-install").disabled).toBe(true);
    expect($("plan-line").textContent).toBe("Connect at least one to continue");
    // Pi alone is not enough, and is not shown.
    push(welcome(small, { runtimes: rows({}, {}, { installed: true }) }));
    expect(button("local-install").disabled).toBe(true);
    // Installed but not connected: Connect (never "Sign in").
    push(
      welcome(small, {
        runtimes: rows({ installed: true, version: "2.1.0" }, {}, {}),
      }),
    );
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe(
      "Not connected",
    );
    expect(inRow("claude", "[data-runtime-signin]").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-signin]").textContent).toBe(
      "Connect",
    );
    expect($("subscription-row").textContent).not.toMatch(/sign in/i);
    expect(button("local-install").disabled).toBe(true);
    push(
      welcome(small, {
        runtimes: rows({ installed: true, signedIn: true }, {}, {}),
      }),
    );
    // Connected says so under the name; the tick only marks it.
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe("Connected");
    expect(inRow("claude", "[data-runtime-done]").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-done]").textContent).toBe("");
    expect(button("local-install").disabled).toBe(false);
    expect($("plan-line").textContent).toBe("");
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({
        op: "local.start",
        runtime: "subscription",
      }),
    );
  });

  it("installs a runtime with progress and can cancel it", async () => {
    const { run, push } = await openPage(
      welcome(small, { runtimes: rows() }),
      "welcome",
    );
    open("subscription");
    inRow("codex", "[data-runtime-install]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.install",
        runtime: "codex",
      }),
    );
    push(
      welcome(small, {
        runtimes: rows(
          {},
          { state: "installing", install: { completed: 40, total: 100 } },
        ),
      }),
    );
    const progress = inRow("codex", ".runtime-progress");
    expect(progress.hidden).toBe(false);
    expect(progress.getAttribute("aria-valuenow")).toBe("40");
    expect(progress.querySelector(".pct")!.textContent).toBe("40%");
    expect(progress.getAttribute("aria-label")).toBe("Preparing Codex");
    expect(inRow("codex", "[data-runtime-install]").hidden).toBe(true);
    expect(inRow("codex", "[data-runtime-sub]").textContent).toBe("Preparing…");
    // One at a time: Install waits for it.
    expect(button("local-install").disabled).toBe(true);
    expect($("plan-line").textContent).toBe("Waiting for Codex…");
    inRow("codex", "[data-runtime-cancel]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.cancel",
        runtime: "codex",
      }),
    );
    // A failed install says so and offers Try again.
    push(
      welcome(small, {
        runtimes: rows({}, { failed: "install", message: "npm exited 1" }),
      }),
    );
    expect(inRow("codex", "[data-runtime-sub]").textContent).toBe(
      "Couldn't connect",
    );
    expect(inRow("codex", "[data-runtime-sub]").dataset.warn).toBe("true");
    expect(inRow("codex", "[data-runtime-install]").textContent).toBe(
      "Try Again",
    );
  });

  it("auto-starts OAuth sign-in after a Connect-triggered install finishes", async () => {
    const { run, push } = await openPage(
      welcome(small, { runtimes: rows() }),
      "welcome",
    );
    open("subscription");
    inRow("claude", "[data-runtime-install]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.install",
        runtime: "claude",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    push(
      welcome(small, {
        runtimes: rows({
          state: "installing",
          install: { completed: 50, total: 100 },
        }),
      }),
    );
    push(
      welcome(small, {
        runtimes: rows({ installed: true, signedIn: false, state: "idle" }),
      }),
    );
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.signin",
        runtime: "claude",
      }),
    );
  });

  it("signs in in the browser, with the link, code and cancel at hand", async () => {
    const { run, push } = await openPage(
      welcome(small, {
        runtimes: rows({ installed: true }, { installed: true }),
      }),
      "welcome",
    );
    open("subscription");
    inRow("claude", "[data-runtime-signin]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.signin",
        runtime: "claude",
      }),
    );
    push(
      welcome(small, {
        runtimes: rows(
          {
            installed: true,
            state: "signing_in",
            signIn: { url: "https://claude.ai/oauth", acceptsCode: true },
          },
          { installed: true },
        ),
      }),
    );
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe(
      "Authorizing…",
    );
    expect(inRow("claude", ".runtime-wait").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-cancel]").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-extra]").hidden).toBe(false);
    expect(inRow("claude", "[data-runtime-paste]").hidden).toBe(false);
    inRow("claude", "[data-runtime-open]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.open",
        runtime: "claude",
      }),
    );
    inRow("claude", '[data-runtime-copy="url"]').click();
    await vi.waitFor(() =>
      expect(inRow("claude", '[data-runtime-copy="url"]').textContent).toBe(
        "Copied",
      ),
    );
    expect(run).toHaveBeenCalledWith({
      op: "local.runtime.copy",
      runtime: "claude",
      what: "url",
    });
    const input = inRow("claude", "[data-runtime-input]") as HTMLInputElement;
    input.value = " code-from-page ";
    inRow("claude", "[data-runtime-paste]").dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.code",
        runtime: "claude",
        code: "code-from-page",
      }),
    );
    expect(input.value).toBe("");
    // Codex: a device code for another device.
    inRow("codex", "[data-runtime-signin]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.signin",
        runtime: "codex",
      }),
    );
    // One command at a time: the next waits for this one's reply.
    await new Promise((resolve) => setTimeout(resolve, 0));
    push(
      welcome(small, {
        runtimes: rows(
          { installed: true },
          {
            installed: true,
            state: "signing_in",
            signIn: { url: "https://auth.openai.com/codex/device" },
          },
        ),
      }),
    );
    inRow("codex", "[data-runtime-device]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.signin",
        runtime: "codex",
        device: true,
      }),
    );
    push(
      welcome(small, {
        runtimes: rows(
          { installed: true },
          {
            installed: true,
            state: "signing_in",
            signIn: {
              url: "https://auth.openai.com/codex/device",
              deviceCode: "ABCD-1234",
            },
          },
        ),
      }),
    );
    expect(inRow("codex", "[data-runtime-code]").hidden).toBe(false);
    expect(inRow("codex", "[data-runtime-code-value]").textContent).toBe(
      "ABCD-1234",
    );
    expect(inRow("codex", "[data-runtime-device]").hidden).toBe(true);
    // The wait says what it waits for: the code, not a browser.
    expect(inRow("codex", ".runtime-wait").textContent).toBe(
      "Waiting for the code",
    );
    inRow("codex", "[data-runtime-cancel]").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.runtime.cancel",
        runtime: "codex",
      }),
    );
  });

  it("maps sign-in failure reasons through localized copy and falls back to message", async () => {
    const { push } = await openPage(
      welcome(small, {
        runtimes: rows(
          {
            installed: true,
            failed: "signin",
            reason: "timed_out",
            message: "The operation was aborted due to timeout",
          },
          {
            installed: true,
            failed: "signin",
            message: "Custom failure detail",
          },
        ),
      }),
      "welcome",
    );
    open("subscription");
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe(
      setupMessages.signInTimedOut.source,
    );
    expect(inRow("claude", "[data-runtime-sub]").dataset.warn).toBe("true");
    expect(inRow("codex", "[data-runtime-sub]").textContent).toBe(
      "Authorization didn't finish.",
    );
    push(
      welcome(small, {
        runtimes: rows(
          {
            installed: true,
            failed: "signin",
            reason: "ended",
            message: "Raw ended text",
          },
          {
            installed: true,
            failed: "signin",
            reason: "unavailable",
            message: "Raw unavailable text",
          },
        ),
      }),
    );
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe(
      setupMessages.signInEnded.source,
    );
    expect(inRow("codex", "[data-runtime-sub]").textContent).toBe(
      setupMessages.signInUnavailable.source,
    );
  });

  it("sets up both when both are signed in, Codex first", async () => {
    const { run } = await openPage(
      welcome(small, {
        runtimes: rows(
          { installed: true, signedIn: true },
          { installed: true, signedIn: true },
          {},
        ),
      }),
      "welcome",
    );
    open("subscription");
    expect(document.querySelector(".runtime-rec")).toBeNull();
    expect($("plan-line").textContent).toBe("Codex is the default");
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "subscription" }),
    );
  });

  it("offers no local model download beside a subscription", async () => {
    const { run } = await openPage(
      welcome(capable, {
        runtimes: rows({}, { installed: true, signedIn: true }),
      }),
      "welcome",
    );
    open("subscription");
    expect(document.getElementById("background-row")).toBeNull();
    expect(document.getElementById("background-model")).toBeNull();
    expect(document.body.textContent).not.toContain("Also download");
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "subscription" }),
    );
    expect(installed(run)[0]).not.toHaveProperty("background");
    expect(installed(run)[0]).not.toHaveProperty("model");
  });
});

describe("setup page BYOK", () => {
  // Types into a field as a person does.
  const type = (id: string, value: string) => {
    const input = $(id) as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  const withLocal = (
    base: SetupState,
    localServer: Partial<SetupState["localServer"]>,
  ): SetupState => ({
    ...base,
    localServer: { ...base.localServer, ...localServer },
  });

  // Answers Install's quiet test with this, and everything else as before.
  const answering = (
    run: ReturnType<
      typeof vi.fn<(command: SetupCommand) => Promise<SetupState>>
    >,
    base: SetupState,
    byokCheck: () => Promise<SetupState["localServer"]["byokCheck"]>,
  ) =>
    run.mockImplementation(async (command: SetupCommand) =>
      command.op === "local.byok.check"
        ? withLocal(base, { byokCheck: await byokCheck() })
        : base,
    );
  const ops = (run: ReturnType<typeof vi.fn>) =>
    run.mock.calls.map(([command]) => (command as SetupCommand).op);

  it.each(["en", "zh-CN"] as const)(
    "keeps BYOK answer.message details out of the rendered error (%s)",
    async (language) => {
      const leak = String.raw`127.0.0.1:18789 [::1]:18789 ws://127.0.0.1 http://0.0.0.0 http://10.0.0.5:8080 file:///home/demo/x /opt/secret/bin sk_live_synthetic token=secret_val api_key=secret_val`;
      const { run } = await openPage(welcome(small), "welcome", language);
      open("byok");
      type("byok-url", "https://api.example.com");
      type("byok-key", "sk-test");
      type("byok-model", "model");
      answering(run, welcome(small), async () => ({
        state: "failed",
        message: leak,
      }));
      $("local-install").click();
      await vi.waitFor(() =>
        expect($("byok-status").textContent).toBe(
          language === "zh-CN"
            ? zhCN.setup.noAnswer
            : "LingerX did not answer.",
        ),
      );
      expect(document.body.textContent).not.toMatch(
        /127\.0\.0\.1:18789|\[::1\]:18789|ws:\/\/127\.0\.0\.1|http:\/\/0\.0\.0\.0|10\.0\.0\.5:8080|file:\/\/\/home\/demo|\/opt\/secret\/bin|sk_live_synthetic|token=secret_val|api_key=secret_val/,
      );
    },
  );

  it("asks only for an address, a key and a model, and tests them quietly on Install", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    open("byok");
    expect($("welcome-title").textContent).toBe("Model API key");
    expect($("welcome-lead").hidden).toBe(false);
    expect($("welcome-lead").textContent).toBe(
      "Your key stays on this device and powers your agent.",
    );
    expect($("byok-row").hidden).toBe(false);
    expect($("local-row").hidden).toBe(true);
    expect($("subscription-row").hidden).toBe(true);
    // Three fields, with model discovery and Test inline (no separate path/endpoint inputs).
    expect(
      [...$("byok-fields").querySelectorAll("input")].map((input) => input.id),
    ).toEqual(["byok-url", "byok-key", "byok-model"]);
    for (const id of ["byok-path", "byok-endpoint"])
      expect(document.getElementById(id)).toBeNull();
    expect(button("byok-list").disabled).toBe(true);
    expect(button("byok-test").disabled).toBe(true);
    expect($("byok-status").hidden).toBe(true);
    expect(button("local-install").disabled).toBe(true);
    type("byok-url", "https://open.bigmodel.cn/api/paas/v4/");
    type("byok-key", " sk-top-secret ");
    expect(button("byok-list").disabled).toBe(false);
    expect(button("byok-test").disabled).toBe(true);
    expect(button("local-install").disabled).toBe(true);
    type("byok-model", "glm-4.6");
    expect(button("byok-test").disabled).toBe(false);
    expect(button("local-install").disabled).toBe(false);
    expect($("plan-line").textContent).toBe("");
    expect(document.getElementById("background-model")).toBeNull();

    let answer!: (check: SetupState["localServer"]["byokCheck"]) => void;
    answering(
      run,
      welcome(capable),
      () => new Promise((resolve) => (answer = resolve)),
    );
    $("local-install").click();
    // An address with a path is used as typed, with Pi's own format.
    const config = {
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      path: "",
      endpoint: "/chat/completions",
      protocol: "openai-chat",
      apiKey: "sk-top-secret",
      modelId: "glm-4.6",
      runtime: "pi",
    };
    expect(run).toHaveBeenCalledWith({ op: "local.byok.check", byok: config });
    await vi.waitFor(() =>
      expect($("local-install-label").textContent).toBe("Checking…"),
    );
    expect(button("local-install").disabled).toBe(true);
    answer({
      state: "ready",
      protocol: "openai-chat",
      url: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
      modelId: "glm-4.6",
      contextWindow: 204_800,
    });
    await vi.waitFor(() => {
      expect(installed(run)).toHaveLength(1);
      expect(($("byok-key") as HTMLInputElement).value).toBe("");
    });
    // A passing test says nothing; Install goes on.
    expect($("byok-status").hidden).toBe(true);
    expect(ops(run).indexOf("local.byok.check")).toBeLessThan(
      ops(run).indexOf("local.start"),
    );
    expect(installed(run)[0]).toEqual({
      op: "local.start",
      runtime: "pi",
      byok: config,
    });
  });

  it("keeps the usual defaults for a bare host or a whole request address, and shows only a failed test", async () => {
    const { run } = await openPage(welcome(small), "welcome");
    open("byok");
    type("byok-url", "https://llm.example.com");
    type("byok-model", "glm-4.6");
    answering(run, welcome(small), async () => ({
      state: "failed",
      message: "Nothing answered at https://llm.example.com/v1 (HTTP 404).",
    }));
    $("local-install").click();
    // A bare host gets /v1 and Pi's format.
    expect(run).toHaveBeenCalledWith({
      op: "local.byok.check",
      byok: {
        baseUrl: "https://llm.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        modelId: "glm-4.6",
        runtime: "pi",
      },
    });
    await vi.waitFor(() => expect($("byok-status").hidden).toBe(false));
    expect($("byok-status").textContent).toBe("LingerX did not answer.");
    expect($("byok-status").getAttribute("role")).toBe("alert");
    expect(installed(run)).toEqual([]);
    expect($("local-install-label").textContent).toBe("Set up workspace");
    expect(button("local-install").disabled).toBe(false);
    // The error goes once the fields change.
    type("byok-model", "glm-4.5-air");
    expect($("byok-status").hidden).toBe(true);

    // An ending that names a format picks it.
    type("byok-url", "https://api.anthropic.com/v1/messages");
    answering(run, welcome(small), async () => ({
      state: "ready",
      protocol: "anthropic",
      url: "https://api.anthropic.com/v1/messages",
      modelId: "glm-4.5-air",
      contextWindow: 131_072,
    }));
    $("local-install").click();
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    expect(installed(run)[0]).toMatchObject({
      runtime: "pi",
      byok: {
        baseUrl: "https://api.anthropic.com/v1",
        path: "",
        endpoint: "/messages",
        protocol: "anthropic",
        modelId: "glm-4.5-air",
      },
    });
  });

  it("says a usual BYOK failure in a few words", async () => {
    const { run } = await openPage(welcome(small), "welcome");
    open("byok");
    type("byok-url", "http://127.0.0.1:8090/v1");
    type("byok-model", "glm-4.6");
    for (const [code, shown] of [
      ["BYOK_UNREACHABLE", "Couldn't reach this URL."],
      ["BYOK_CHECK_TIMEOUT", "Couldn't reach this URL."],
      ["BYOK_AUTH_FAILED", "This API key was refused."],
      ["BYOK_NOT_FOUND", "This model wasn't found at this URL."],
      ["BYOK_UPSTREAM_REJECTED", "The endpoint refused the test request."],
      // Anything else uses the generic localized fallback.
      ["BYOK_INVALID_CONFIG", "LingerX did not answer."],
    ]) {
      answering(run, welcome(small), async () => ({
        state: "failed",
        code,
        message:
          code === "BYOK_INVALID_CONFIG"
            ? "An HTTPS endpoint needs an API key."
            : "Could not reach http://127.0.0.1:8090/v1/chat/completions (URLError).",
      }));
      $("local-install").click();
      await vi.waitFor(() => expect($("byok-status").textContent).toBe(shown));
      type("byok-model", "glm-4.6");
    }
    expect(installed(run)).toEqual([]);
  });

  it("offers the same BYOK fields inside the runtime sign-in dialog", async () => {
    const base = state("installing");
    const { run } = await openPage({
      ...base,
      localServer: {
        ...base.localServer,
        steps: ["prepare", "services", "signin", "connect", "agents"],
        step: "signin",
        signIn: { runtime: "claude", state: "required" },
      },
    });
    expect($("runtime-signin").hidden).toBe(false);
    expect($("runtime-signin-byok").hidden).toBe(true);
    $("runtime-signin-byok-toggle").click();
    expect($("runtime-signin-byok").hidden).toBe(false);
    expect(($("signin-byok-endpoint") as HTMLInputElement).value).toBe(
      "/messages",
    );
    type("signin-byok-url", "https://api.anthropic.com");
    type("signin-byok-key", "sk-ant-fallback");
    type("signin-byok-model", "claude-sonnet-4-6");
    $("runtime-signin-byok").dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.signin.byok",
        byok: {
          runtime: "pi",
          baseUrl: "https://api.anthropic.com",
          path: "/v1",
          endpoint: "/messages",
          protocol: "anthropic",
          apiKey: "sk-ant-fallback",
          modelId: "claude-sonnet-4-6",
        },
      }),
    );
    expect(($("signin-byok-key") as HTMLInputElement).value).toBe("");
  });

  it("shows localized actionable recovery guidance for LOCALMODELS_STATE_OWNER_UNSAFE across BYOK setup and sign-in fallback", async () => {
    const ownerCheck = {
      state: "failed" as const,
      code: "LOCALMODELS_STATE_OWNER_UNSAFE",
      message:
        "Runtime state has a foreign or unreadable owner. Reset ownership.",
    };
    const { run } = await openPage(welcome(small), "welcome");
    open("byok");
    type("byok-url", "https://api.openai.com");
    type("byok-model", "gpt-5.4");
    answering(run, welcome(small), async () => ownerCheck);
    $("local-install").click();
    await vi.waitFor(() =>
      expect($("byok-status").textContent).toContain(
        "Runtime state has a foreign or unreadable owner",
      ),
    );
    expect($("byok-status").textContent).toMatch(/ownership|Administrator/i);

    const { run: runZh } = await openPage(welcome(small), "welcome", "zh-CN");
    open("byok");
    type("byok-url", "https://api.openai.com");
    type("byok-model", "gpt-5.4");
    answering(runZh, welcome(small), async () => ownerCheck);
    $("local-install").click();
    const expectedZh = zhCN.setup.byokRuntimeStateOwner;
    expect(expectedZh).toBeTruthy();
    await vi.waitFor(() =>
      expect($("byok-status").textContent).toBe(expectedZh),
    );

    const base = state("installing");
    const signInBase: SetupState = {
      ...base,
      localServer: {
        ...base.localServer,
        steps: ["prepare", "services", "signin", "connect", "agents"],
        step: "signin",
        signIn: { runtime: "claude", state: "required" },
      },
    };
    const { run: signInRun } = await openPage(signInBase, undefined, "zh-CN");
    signInRun.mockImplementation(async (command: SetupCommand) => {
      if (command.op === "local.byok.models") {
        return {
          ...signInBase,
          localServer: {
            ...signInBase.localServer,
            byokModels: {
              state: "failed",
              code: "LOCALMODELS_STATE_OWNER_UNSAFE",
              message: "Runtime state has a foreign or unreadable owner.",
            },
          },
        };
      }
      if (command.op === "local.byok.check") {
        return {
          ...signInBase,
          localServer: {
            ...signInBase.localServer,
            byokCheck: ownerCheck,
          },
        };
      }
      return signInBase;
    });
    $("runtime-signin-byok-toggle").click();
    type("signin-byok-url", "https://api.anthropic.com");
    type("signin-byok-model", "claude-sonnet-4-6");
    $("signin-byok-list").click();
    await vi.waitFor(() =>
      expect($("signin-byok-status").textContent).toBe(expectedZh),
    );
    $("signin-byok-test").click();
    await vi.waitFor(() =>
      expect($("signin-byok-toast").textContent).toContain(expectedZh),
    );
  });
});

describe("setup page leaving the local model's wait", () => {
  const downloading = (): SetupState => {
    const base = state("installing");
    return {
      ...base,
      localServer: {
        ...base.localServer,
        source: "local",
        localModels: capable,
        transfer: {
          label: "Downloading the local model…",
          completed: 2 * GB,
          total: 6 * GB,
        },
      },
    };
  };

  it("offers another source while the model downloads, and keeps the model coming", async () => {
    const { run, push } = await openPage(downloading());
    expect($("local-model-leave").hidden).toBe(false);
    // It stays between downloads too: a step with no bytes moving does not
    // take it away while the local model installs.
    const quiet = downloading();
    push({
      ...quiet,
      localServer: { ...quiet.localServer, transfer: undefined },
    });
    expect($("local-model-leave").hidden).toBe(false);
    // Not for the other sources' installs.
    push(state("installing"));
    expect($("local-model-leave").hidden).toBe(true);
    push(downloading());
    const behind = welcome(capable, {
      runtimes: rows({}, { installed: true, signedIn: true }),
      backgroundModel: {
        model: "qwen3-8b",
        state: "downloading",
        completed: 42,
        total: 100,
      },
    });
    run.mockImplementationOnce(async () => behind);
    document.querySelector<HTMLButtonElement>('[data-leave="choose"]')!.click();
    await vi.waitFor(() =>
      expect(
        document.querySelector('section[data-step="welcome"].active'),
      ).not.toBeNull(),
    );
    expect(run).toHaveBeenCalledWith({ op: "local.leave-local" });
    // Back on step 1, the model still coming in its card.
    expect(stage()).toBe("choose");
    expect(card("local").disabled).toBe(true);
    expect($("source-local-about").textContent).toBe("Downloading · 42%");
    // The advice moves off the local model it left, without a shimmer.
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
    expect(card("local").dataset.pending).toBe("false");
    open("subscription");
    expect(stage()).toBe("settings");
    expect($("welcome-title").textContent).toBe("Subscription");
    expect($("model-behind").hidden).toBe(false);
    expect($("model-behind-text").textContent).toBe("Local model 42%");
    expect($("local-install-label").textContent).toBe("Continue setup");
    expect($("plan-line").textContent).toBe("");
    $("source-back").click();
    expect(card("local").disabled).toBe(true);
    expect($("source-local-about").textContent).toBe("Downloading · 42%");
    open("subscription");
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({ runtime: "subscription" }),
    );
  });

  it("says where a failed switch went wrong", async () => {
    const { run } = await openPage(downloading());
    run.mockRejectedValueOnce(new Error("The installer stopped answering."));
    document.querySelector<HTMLButtonElement>('[data-leave="choose"]')!.click();
    await vi.waitFor(() =>
      expect($("leave-error").textContent).toBe(
        "Couldn't reconnect to the installation.",
      ),
    );
    expect(
      document.querySelector('section[data-step="installing"].active'),
    ).not.toBeNull();
  });

  it("keeps the install line to the install while the model downloads", async () => {
    const base = state("installing");
    const background = {
      model: "qwen3-8b",
      state: "downloading" as const,
      completed: 1,
      total: 2,
    };
    const { push } = await openPage({
      ...base,
      localServer: { ...base.localServer, backgroundModel: background },
    });
    expect($("installing-step").textContent).toBe("Configuring your workspace");
    const ready = state("ready", { email: "admin@gmail.com" });
    push({
      ...ready,
      localServer: { ...ready.localServer, backgroundModel: background },
    });
    expect(document.getElementById("ready-lead")).toBeNull();
  });
});

describe("setup page sign-in account", () => {
  it("never asks for an account before Install", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    $("source-continue").click();
    for (const id of [
      "credentials-row",
      "credentials-sheet",
      "credentials-edit",
    ])
      expect(document.getElementById(id)).toBeNull();
    $("local-install").click();
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    expect(installed(run)[0]).not.toHaveProperty("account");
  });

  it("omits password management controls on the ready screen", async () => {
    const { push } = await openPage();
    push(state("ready", { email: "admin@gmail.com" }));
    for (const id of [
      "account",
      "account-toggle",
      "account-change",
      "account-change-open",
      "account-new-password",
    ])
      expect(document.getElementById(id)).toBeNull();
  });
});

describe("setup page permissions", () => {
  it("shows the lid result separately from the saved Keep online switch", async () => {
    const current = { ...welcome(capable), preventSleep: true };
    const { push } = await openPage(current, "welcome");
    push({ ...current, closedLid: "active" });
    expect($("sleep-hint").textContent).toContain("lid closed");
    push({ ...current, closedLid: "failed" });
    expect($("sleep-hint").textContent).toContain("Keep the lid open");
    expect($("sleep").getAttribute("aria-checked")).toBe("true");
    push({ ...current, preventSleep: false, closedLid: "failed" });
    expect($("sleep-hint").textContent).toContain("restore power settings");
  });

  it("names the menu bar on macOS and the system tray elsewhere", async () => {
    const permissions = () =>
      document.querySelector('[data-step="permissions"]')!.textContent;
    for (const [platform, place] of [
      ["darwin", "menu bar"],
      ["win32", "system tray"],
      ["linux", "system tray"],
    ] as const) {
      await openPage({ ...welcome(capable), platform }, "welcome");
      const words = permissions().replace(/\s+/g, " ");
      expect(words).toContain(`Change these later from the ${place} or`);
      expect(words).toContain(`Start in the ${place} when you log in.`);
      if (platform !== "darwin") expect(words).not.toContain("menu bar");
    }
  });
});

describe("setup page installing", () => {
  // A failure scrolls its actions into view, which jsdom lacks.
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
  });
  const withLocal = (
    phase: SetupState["localServer"]["phase"],
    fields: Partial<SetupState["localServer"]> = {},
  ): SetupState => {
    const base = state(phase);
    return { ...base, localServer: { ...base.localServer, ...fields } };
  };

  it("shows one bar and one line that changes with the step", async () => {
    const { push } = await openPage(withLocal("installing"));
    const section = document.querySelector('[data-step="installing"]')!;
    // No checklist, timings or second line.
    expect(section.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    for (const id of [
      "installing-checks",
      "installing-transfer",
      "installing-waiting",
      "installing-plan",
    ])
      expect(document.getElementById(id)).toBeNull();
    expect($("installing-title").textContent).toBe("Setting up your workspace");
    expect($("installing-lead").hidden).toBe(false);
    expect($("installing-lead").textContent).toBe(
      "Starting local services and preparing your first agent on this device.",
    );
    expect($("installing-step").textContent).toBe("Configuring your workspace");
    expect($("installing-count").textContent).toMatch(/^\d+%$/u);
    push(withLocal("installing", { step: "agents" }));
    expect($("installing-step").textContent).toBe("Creating your first agent");
    // The runtime lookup says what the bar waits on, in the same line.
    push(withLocal("installing", { waiting: "runtime" }));
    expect($("installing-step").textContent).toBe("Checking the AI runtime…");
    expect($("installing-actions").hidden).toBe(true);
  });

  it("draws LingerX's mark on install progress and uses three distinct source icons", async () => {
    const { push } = await openPage(withLocal("installing", { progress: 0.4 }));
    // The brand mark wedge and dot remain on the install progress scene.
    expect($("logo-wedge").getAttribute("d")).toMatch(/^M316\.285,237\.609c/u);
    expect($("logo-dot").getAttribute("d")).toMatch(/^M642,366c/u);
    // Each AI source card carries its own distinct semantic vector icon.
    const sourceIcons = [
      ...document.querySelectorAll(".source-card .src-icon"),
    ];
    expect(sourceIcons).toHaveLength(3);
    expect(
      sourceIcons.map((icon) => icon.getAttribute("data-source-icon")),
    ).toEqual(["local", "byok", "subscription"]);
    expect(document.querySelectorAll(".source-card .mk-fill")).toHaveLength(0);
    expect(document.querySelectorAll(".orb")).toHaveLength(0);
    // Installing shows 4 step milestones and tracks progress through them.
    const milestones = [
      ...document.querySelectorAll("#installing-milestones .sc-milestone"),
    ];
    expect(milestones).toHaveLength(4);
    push(withLocal("installing", { step: "download", progress: 0.1 }));
    expect(milestones[0]?.getAttribute("data-state")).toBe("active");
    push(withLocal("installing", { step: "agents", progress: 0.7 }));
    expect(milestones[0]?.getAttribute("data-state")).toBe("done");
    expect(milestones[1]?.getAttribute("data-state")).toBe("done");
    expect(milestones[2]?.getAttribute("data-state")).toBe("done");
    expect(milestones[3]?.getAttribute("data-state")).toBe("active");
    const mark = $("sc-mark");
    // The page's own .scene (the old top-bar art) is hidden in the wizard;
    // the install mark must not share that class.
    expect(mark.matches(".scene")).toBe(false);
    const trace = mark.querySelector<SVGPathElement>(".mk-trace")!;
    const traced = () => 100 - Number(trace.style.strokeDashoffset);
    const bar = () => Number($("installing-bar").getAttribute("aria-valuenow"));
    expect(bar()).toBeGreaterThanOrEqual(40);
    expect(traced()).toBe(bar());
    expect(mark.classList.contains("off")).toBe(false);
    push(withLocal("installing", { progress: 0.7 }));
    expect(bar()).toBeGreaterThanOrEqual(70);
    expect(traced()).toBe(bar());
    // A failure greys the mark; the trace stays with the bar, which stops
    // within the step that failed.
    push(
      withLocal("failed", { progress: 0.7, message: "Services did not start" }),
    );
    expect(mark.classList.contains("off")).toBe(true);
    expect(mark.classList.contains("breathe")).toBe(false);
    expect(traced()).toBe(bar());
  });

  it("reveals a View logs escape hatch after 18s while installing", async () => {
    vi.useFakeTimers();
    try {
      const { run } = await openPage(withLocal("installing"));
      expect($("installing-slow").hidden).toBe(true);
      vi.advanceTimersByTime(18_000);
      expect($("installing-slow").hidden).toBe(false);
      $("installing-logs").click();
      expect(run).toHaveBeenCalledWith({ op: "logs.open" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("folds a download into the same line, in its own words", async () => {
    // The installer's words name tools and timings; the line does not, and
    // it carries no file sizes: the bar says how far.
    const { push } = await openPage(
      withLocal("installing", {
        step: "download",
        progress: 0,
        transfer: {
          label: "Downloading private Go 1.26.5",
          completed: 26 * 1024 ** 2,
          total: 62 * 1024 ** 2,
          subject: "source",
        },
      }),
    );
    expect($("installing-step").textContent).toBe(
      "Preparing workspace components",
    );
    // The download moves the bar through its step: 26 of 62 MB of the
    // first of the install's steps.
    const steps = withLocal("installing").localServer.steps.length;
    const filled = Number($("installing-bar").getAttribute("aria-valuenow"));
    expect(filled).toBeGreaterThanOrEqual(Math.floor((26 / 62 / steps) * 98));
    expect(filled).toBeLessThan(Math.ceil(100 / steps));
    // Completing the engine download must leave room for the model.
    push(
      withLocal("installing", {
        source: "local",
        step: "services",
        progress: 0.25,
        transfer: {
          label: "Engine",
          completed: 100,
          total: 100,
          subject: "engine",
        },
      }),
    );
    const engine = Number($("installing-bar").getAttribute("aria-valuenow"));
    push(
      withLocal("installing", {
        source: "local",
        step: "services",
        progress: 0.25,
        transfer: {
          label: "Downloading the local model files…",
          completed: 12 * GB,
          total: 31 * GB,
          bytesPerSecond: 50 * 1024 ** 2,
          subject: "model",
        },
      }),
    );
    expect($("installing-step").textContent).toBe(
      "Downloading the local model · 38%",
    );
    expect(
      Number($("installing-bar").getAttribute("aria-valuenow")),
    ).toBeGreaterThan(engine);
    push(
      withLocal("installing", {
        source: "local",
        transfer: {
          label: "Downloading the local model files…",
          completed: 3 * GB,
          total: 4 * GB,
          partial: true,
          subject: "model",
        },
      }),
    );
    expect($("installing-step").textContent).toBe(
      "Downloading the local model",
    );
    push(withLocal("installing", { source: "local" }));
    expect($("installing-step").textContent).toBe("Configuring your workspace");
  });

  it("calls a copy from the package by its step, and names what it fetches", async () => {
    // PostgreSQL and the model tools ship inside the package: copying them
    // moves bytes but downloads nothing, so the line keeps the step's words.
    const { push } = await openPage(
      withLocal("installing", {
        step: "prepare",
        transfer: {
          label: "Unpacking PostgreSQL",
          completed: 20 * 1024 ** 2,
          total: 35 * 1024 ** 2,
          subject: "bundled",
        },
      }),
    );
    expect($("installing-step").textContent).toBe("Starting local services");
    const fetched = (
      subject: string,
      name?: string,
    ): ReturnType<typeof withLocal> =>
      withLocal("installing", {
        step: "services",
        transfer: {
          label: "Downloading…",
          completed: 1,
          total: 2,
          subject,
          ...(name ? { name } : {}),
        },
      } as never);
    for (const [subject, name, line] of [
      ["gateway", undefined, "Downloading the model gateway"],
      ["engine", undefined, "Downloading the inference engine"],
      ["kit", undefined, "Downloading the model tools"],
      ["dependency", undefined, "Downloading components"],
      ["harness", "codex", "Downloading the Codex runtime"],
      ["harness", "claude", "Downloading the Claude Code runtime"],
      ["harness", undefined, "Downloading the AI runtime"],
    ] as const) {
      push(fetched(subject, name));
      expect($("installing-step").textContent).toBe(line);
    }
  });

  it("says what went wrong, with Back to choices and Report issue", async () => {
    const { push } = await openPage(
      withLocal("failed", { message: "Services did not start" }),
    );
    expect($("installing-title").textContent).toBe("Setup stopped");
    expect($("installing-lead").hidden).toBe(true);
    expect($("installing-error").textContent).toBe(
      "Couldn't reconnect to the installation.",
    );
    expect($("installing-actions").hidden).toBe(false);
    const section = document.querySelector('[data-step="installing"]')!;
    const shown = [...section.querySelectorAll<HTMLButtonElement>("button")]
      .filter((el) => !el.closest("[hidden]"))
      .map((el) => el.id);
    expect(shown).toEqual(["install-back", "report-issue"]);
    expect($("install-back").textContent).toBe("Back to choices");
    expect($("report-issue").textContent).toBe("Report issue");
    for (const id of ["local-retry", "local-back", "send-diagnostics"])
      expect(document.getElementById(id)).toBeNull();
    // A runtime lookup that did not finish says so briefly.
    push(
      withLocal("failed", {
        message:
          "Checking the AI runtime on this computer did not finish in time.",
        failure: "runtime_lookup_timed_out",
      }),
    );
    expect($("installing-error").textContent).toBe(
      "Checking the AI runtime took too long.",
    );
  });

  it("returns to source choices from a failed install and installs the newly chosen source", async () => {
    const failedLocal = withLocal("failed", {
      source: "local",
      message:
        "This computer can't run the local model right now. Choose another AI runtime and try again.",
      localModels: {
        state: "checked",
        eligible: true,
        memoryBytes: 32_000_000_000,
        diskFreeBytes: 100_000_000_000,
        model: {
          library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          name: "Inkling 2 Mini",
          downloadBytes: 5_000_000_000,
          diskBytes: 5_000_000_000,
          memoryBytes: 6_000_000_000,
        },
        models: [
          {
            library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
            name: "Inkling 2 Mini",
            quant: "UD-Q3_K_XL",
            fits: true,
            recommended: true,
            downloadBytes: 5_000_000_000,
            memoryBytes: 6_000_000_000,
          },
        ],
      },
    });
    const { run } = await openPage(failedLocal);
    run.mockImplementation(async (command: SetupCommand) => {
      if (command.op === "local.byok.check")
        return {
          ...failedLocal,
          localServer: {
            ...failedLocal.localServer,
            byokCheck: {
              state: "ready",
              protocol: "openai-chat",
              url: "https://api.example.com/v1/chat/completions",
              modelId: "gpt-5",
              contextWindow: 128_000,
            },
          },
        };
      if (command.op === "local.start")
        return withLocal("installing", { source: "byok" });
      return failedLocal;
    });

    $("install-back").click();

    expect(
      document.querySelector('section[data-step="welcome"].active'),
    ).not.toBeNull();
    expect(
      (document.querySelector('section[data-step="welcome"]') as HTMLElement)
        .dataset.stage,
    ).toBe("choose");
    expect(document.body.dataset.scene).toBeUndefined();
    expect(document.body.dataset.failed).toBeUndefined();

    // Switch to BYOK and install: must test BYOK and start "pi", not replay the failed "local".
    card("byok").click();
    $("source-continue").click();
    ($("byok-url") as HTMLInputElement).value = "https://api.example.com";
    ($("byok-url") as HTMLInputElement).dispatchEvent(new Event("input"));
    ($("byok-key") as HTMLInputElement).value = "sk-test-123";
    ($("byok-key") as HTMLInputElement).dispatchEvent(new Event("input"));
    ($("byok-model") as HTMLInputElement).value = "gpt-5";
    ($("byok-model") as HTMLInputElement).dispatchEvent(new Event("input"));
    expect(($("local-install") as HTMLButtonElement).disabled).toBe(false);

    $("local-install").click();

    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "local.byok.check",
          byok: expect.objectContaining({ modelId: "gpt-5" }),
        }),
      ),
    );
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "local.start",
          runtime: "pi",
          byok: expect.objectContaining({ modelId: "gpt-5" }),
        }),
      ),
    );
    expect(
      document.querySelector('section[data-step="installing"].active'),
    ).not.toBeNull();
  });

  it("keeps the background local-model download bar and disabled local card after Back to choices", async () => {
    const failedWithBackground = withLocal("failed", {
      source: "byok",
      message: "BYOK provider returned HTTP 401",
      backgroundModel: {
        state: "downloading",
        model: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
        completed: 2_500_000_000,
        total: 5_000_000_000,
      },
      localModels: {
        state: "checked",
        eligible: true,
        memoryBytes: 32_000_000_000,
        diskFreeBytes: 100_000_000_000,
        model: {
          library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          name: "Inkling 2 Mini",
          downloadBytes: 5_000_000_000,
          diskBytes: 5_000_000_000,
          memoryBytes: 6_000_000_000,
        },
        models: [
          {
            library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
            name: "Inkling 2 Mini",
            quant: "UD-Q3_K_XL",
            fits: true,
            recommended: true,
            downloadBytes: 5_000_000_000,
            memoryBytes: 6_000_000_000,
          },
        ],
      },
    });
    await openPage(failedWithBackground);

    $("install-back").click();

    expect($("model-behind").hidden).toBe(false);
    expect($("model-behind-text").textContent).toContain("50%");
    expect(card("local").disabled).toBe(true);
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
  });

  it("words both in Chinese", async () => {
    const { push } = await openPage(
      withLocal("installing", { waiting: "runtime" }),
      "installing",
      "zh-CN",
    );
    expect($("installing-step").textContent).toBe(zhCN.setup.waitingRuntime);
    push(
      withLocal("failed", {
        message: "Lost the connection to the installer.",
        failure: "runtime_lookup_unreachable",
      }),
    );
    expect($("installing-error").textContent).toBe(
      zhCN.setup.runtimeLookupUnreachable,
    );
    expect($("install-back").textContent).toBe(zhCN.setup.backToChoices);
    expect($("report-issue").textContent).toBe(zhCN.setup.reportIssue);
  });

  it("says beside the install mark that Linger runs locally and is your own agent", async () => {
    for (const [language, want] of [
      [
        "en",
        [
          "Local",
          "Runs on your computer",
          "Personal agent",
          "Works just for you",
        ],
      ],
      [
        "zh-CN",
        [
          zhCN.setup.agentLocal,
          zhCN.setup.agentLocalAbout,
          zhCN.setup.agentPersonal,
          zhCN.setup.agentPersonalAbout,
        ],
      ],
    ] as const) {
      await openPage(withLocal("installing"), "installing", language);
      const cards = [...document.querySelectorAll("#floaters .agent")];
      expect(
        cards.flatMap((card) =>
          [...card.querySelectorAll("b, small")].map((el) => el.textContent),
        ),
      ).toEqual(want);
    }
  });

  it("words a lost installer without asking to try again", async () => {
    for (const [language, want] of [
      ["en", "Couldn't reconnect to the installation."],
      ["zh-CN", zhCN.setup.installerUnreachable],
    ] as const) {
      const { push } = await openPage(
        withLocal("installing"),
        "installing",
        language,
      );
      push(
        withLocal("failed", {
          message: "Couldn't reconnect to the installation.",
          failure: "installer_unreachable",
        }),
      );
      expect($("installing-error").textContent).toBe(want);
      expect($("installing-error").textContent).not.toMatch(/try again/i);
      const section = document.querySelector('[data-step="installing"]')!;
      const shown = [...section.querySelectorAll<HTMLButtonElement>("button")]
        .filter((el) => !el.closest("[hidden]"))
        .map((el) => el.id);
      expect(shown).toEqual(["install-back", "report-issue"]);
    }
  });

  it("words low free GPU memory in the page's language instead of the installer's English", async () => {
    for (const [language, want] of [
      [
        "en",
        "The graphics card doesn't have enough free memory for this local model. Close programs that use the GPU, then go back and try again, or choose another AI runtime.",
      ],
      ["zh-CN", zhCN.setup.localModelGpuMemory],
    ] as const) {
      const { push } = await openPage(
        withLocal("installing"),
        "installing",
        language,
      );
      push(
        withLocal("failed", {
          message:
            "The local model service didn't start or couldn't be verified. Details (STACK_VRAM_INSUFFICIENT): Local model installation or verification did not finish.",
          failure: "local_model_gpu_memory",
        }),
      );
      expect($("installing-error").textContent).toBe(want);
      expect($("installing-error").textContent).not.toMatch(
        /permission|STACK_/i,
      );
    }
  });

  it("says how much GPU memory was free and needed, in GiB with one decimal", async () => {
    for (const [language, want] of [
      [
        "en",
        "The graphics card doesn't have enough free memory for this local model (7.7 GB free, 6.0 GB needed). Close programs that use the GPU, then go back and try again, or choose another AI runtime.",
      ],
      [
        "zh-CN",
        zhCN.setup.localModelGpuMemoryCounts
          .replace("{free}", "7.7 GB")
          .replace("{needed}", "6.0 GB"),
      ],
    ] as const) {
      const { push } = await openPage(
        withLocal("installing"),
        "installing",
        language,
      );
      push(
        withLocal("failed", {
          message: "The local model service didn't start.",
          failure: "local_model_gpu_memory",
          gpuMemory: { freeBytes: 8_268_000_000, requiredBytes: 6_442_450_944 },
        }),
      );
      expect($("installing-error").textContent).toBe(want);
    }
  });
});

describe("#3600 setup error boundary contract", () => {
  it.each(["en", "zh-CN"] as const)(
    "sanitizes local, install, diagnostics, and sign-in errors and ignores malformed state (%s)",
    async (language) => {
      const leak = String.raw`127.0.0.1:18789 [::1]:18789 ws://127.0.0.1 http://0.0.0.0 http://10.0.0.5:8080 file:///home/demo/x /opt/secret/bin sk_live_synthetic token=secret_val api_key=secret_val SQLITE_CORRUPT DAEMON_UNREACHABLE C:\Users\demo\AppData\daemon.sock at ipc.js:142 Bearer sk_synthetic_placeholder`;
      const mounted = await openPage(
        state("installing"),
        "installing",
        language,
      );
      const malformed = [null, { bad: true }];
      for (const next of malformed) {
        expect(() =>
          (mounted.push as unknown as (value: unknown) => void)(next),
        ).not.toThrow();
      }
      const failedInstall = state("installing");
      mounted.push({
        ...failedInstall,
        localServer: {
          ...failedInstall.localServer,
          phase: "failed",
          failure: "INTERNAL_ERROR" as never,
          message: leak,
        },
      });
      expect($("installing-error").textContent).not.toMatch(
        /127\.0\.0\.1:18789|\[::1\]:18789|ws:\/\/127\.0\.0\.1|http:\/\/0\.0\.0\.0|10\.0\.0\.5:8080|file:\/\/\/home\/demo|\/opt\/secret\/bin|sk_live_synthetic|token=secret_val|api_key=secret_val|SQLITE_CORRUPT|DAEMON_UNREACHABLE|C:\\Users|file:\/\/\/etc|ipc\.js|Bearer|sk_synthetic_placeholder/,
      );
      mounted.push({
        ...failedInstall,
        diagnostics: {
          file: "report.zip",
          error: leak,
        },
      });
      expect($("diagnostics-note").textContent).not.toMatch(
        /127\.0\.0\.1:18789|\[::1\]:18789|ws:\/\/127\.0\.0\.1|http:\/\/0\.0\.0\.0|10\.0\.0\.5:8080|file:\/\/\/home\/demo|\/opt\/secret\/bin|sk_live_synthetic|token=secret_val|api_key=secret_val/,
      );
      const sendState = state("installing");
      mounted.push({
        ...sendState,
        diagnosticsSend: {
          phase: "failed",
          retry: false,
          code: "INTERNAL_ERROR",
          message: leak,
        },
      } as unknown as SetupState);
      mounted.run.mockRejectedValueOnce(new Error(leak));
      $("send-primary").click();
      await Promise.resolve();
      await Promise.resolve();
      expect($("send-error").textContent).toBe("");
      expect($("send-error").textContent).not.toMatch(
        /127\.0\.0\.1:18789|\[::1\]:18789|ws:\/\/127\.0\.0\.1|http:\/\/0\.0\.0\.0|10\.0\.0\.5:8080|file:\/\/\/home\/demo|\/opt\/secret\/bin|sk_live_synthetic|token=secret_val|api_key=secret_val|SQLITE_CORRUPT|DAEMON_UNREACHABLE|C:\\Users|file:\/\/\/etc|ipc\.js|Bearer|sk_synthetic_placeholder/,
      );
      const signInState = state("installing");
      mounted.push({
        ...signInState,
        localServer: {
          ...signInState.localServer,
          step: "signin",
          signIn: {
            runtime: "claude",
            state: "failed",
            reason: "UNKNOWN_REASON",
          },
        },
      } as unknown as SetupState);
      expect($("runtime-signin-error").textContent).not.toMatch(
        /\/run\/mock-host|daemon\.sock|ENOENT|Bearer|sk_synthetic_placeholder|ipc\.js/,
      );
      mounted.push({
        ...signInState,
        localServer: {
          ...signInState.localServer,
          step: "signin",
          signIn: {
            runtime: "claude",
            state: "failed",
            reason: "toString",
            message: leak,
          },
        },
      } as unknown as SetupState);
      expect($("runtime-signin-error").textContent).not.toMatch(
        /\/run\/mock-host|daemon\.sock|ENOENT|Bearer|sk_synthetic_placeholder|ipc\.js/,
      );
      expect(() => $("runtime-signin-start").click()).not.toThrow();
    },
  );
});

describe("#3672 nested malformed setup state and diagnosticsSend hardening", () => {
  it.each(["en", "zh-CN"] as const)(
    "rejects incomplete localServer states before mutating state and guards missing diagnosticsSend.files (%s)",
    async (language) => {
      const mounted = await openPage(state("idle"), "welcome", language);
      const pushRaw = mounted.push as unknown as (value: unknown) => void;

      const incompletePayloads = [
        { localServer: {} },
        { localServer: { localModels: null, steps: [], location: {} } },
        { localServer: { localModels: {}, steps: "bad", location: {} } },
        { localServer: { localModels: {}, steps: [], location: null } },
      ];
      for (const bad of incompletePayloads) {
        expect(() => pushRaw(bad)).not.toThrow();
      }

      // Clicking Continue on welcome must still advance cleanly to settings.
      expect(() => $("source-continue").click()).not.toThrow();
      expect(
        (document.querySelector('[data-step="welcome"]') as HTMLElement).dataset
          .stage,
      ).toBe("settings");

      // A run() resolution returning an incomplete state must not pollute state.
      mounted.run.mockResolvedValueOnce({
        localServer: {},
      } as unknown as SetupState);
      $("location-reset").click();
      await Promise.resolve();
      await Promise.resolve();
      expect(() => $("source-back").click()).not.toThrow();
      expect(
        (document.querySelector('[data-step="welcome"]') as HTMLElement).dataset
          .stage,
      ).toBe("choose");

      // Missing diagnosticsSend.files must render confirm modal cleanly with #send-files hidden.
      const installingWithIncompleteSend = {
        ...state("installing"),
        diagnosticsSend: {
          phase: "confirm",
          host: "h.local",
          bytes: 100,
        },
      } as unknown as SetupState;
      expect(() => mounted.push(installingWithIncompleteSend)).not.toThrow();
      expect($("send-modal").hidden).toBe(false);
      expect($("send-title").textContent).toContain("h.local");
      expect($("send-lead").textContent).toContain("1 KB");
      expect($("send-files").hidden).toBe(true);
      expect($("send-files").children.length).toBe(0);
      expect($("send-primary").hidden).toBe(false);
      expect($("send-close").hidden).toBe(false);

      // Empty or non-string-only diagnosticsSend.files must keep #send-files hidden.
      for (const badFiles of [[], [123, null, { bad: true }]]) {
        mounted.push({
          ...state("installing"),
          diagnosticsSend: {
            phase: "confirm",
            host: "h.local",
            files: badFiles,
            bytes: 100,
          },
        } as unknown as SetupState);
        expect($("send-files").hidden).toBe(true);
        expect($("send-files").children.length).toBe(0);
      }

      // Valid string filenames show #send-files and drop any non-string entries.
      mounted.push({
        ...state("installing"),
        diagnosticsSend: {
          phase: "confirm",
          host: "h.local",
          files: ["desktop.log", 42, "daemon.log", null],
          bytes: 2048,
        },
      } as unknown as SetupState);
      expect($("send-files").hidden).toBe(false);
      expect(
        [...$("send-files").querySelectorAll("li")].map((li) => li.textContent),
      ).toEqual(["desktop.log", "daemon.log"]);
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "guards byokAsk against malformed probe and model-list IPC responses without corrupting state (%s)",
    async (language) => {
      const mounted = await openPage(welcome(small), "welcome", language);
      open("byok");
      const setField = (id: string, value: string) => {
        const input = $(id) as HTMLInputElement;
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setField("byok-url", "https://api.example.com");
      setField("byok-key", "sk-test");
      setField("byok-model", "demo-model");

      const expectedNoAnswer =
        language === "zh-CN" ? zhCN.setup.noAnswer : "LingerX did not answer.";

      // Malformed { localServer: {} } from byok probe must not overwrite global state.
      mounted.run.mockResolvedValueOnce({
        localServer: {},
      } as unknown as SetupState);
      $("byok-test").click();
      await vi.waitFor(() =>
        expect($("byok-status").textContent).toBe(expectedNoAnswer),
      );
      expect(() => $("source-back").click()).not.toThrow();
      expect(stage()).toBe("choose");

      // Non-object response from byok model list must also degrade safely without locking renders.
      open("byok");
      mounted.run.mockResolvedValueOnce(null as unknown as SetupState);
      $("byok-list").click();
      await vi.waitFor(() =>
        expect($("byok-status").textContent).toBe(expectedNoAnswer),
      );
      expect(() => $("source-back").click()).not.toThrow();
      expect(stage()).toBe("choose");
    },
  );
});

describe("#3710 deep nested setup state validation and defensive consumers", () => {
  it.each(["en", "zh-CN"] as const)(
    "rejects all 8 malformed nested setup payloads before mutating global state (%s)",
    async (language) => {
      const initial = welcome(capable, {
        location: { path: "~/.lingerx", custom: false },
      });
      const mounted = await openPage(initial, "welcome", language);
      const pushRaw = mounted.push as unknown as (value: unknown) => void;
      const base = welcome(capable, {
        location: { path: "~/.lingerx", custom: false },
      });

      const missingFolders = { ...base } as Record<string, unknown>;
      delete missingFolders.folders;

      const malformedNestedPayloads: unknown[] = [
        // 1. location: {}
        {
          ...base,
          localServer: { ...base.localServer, location: {} },
        },
        // 2. location: { path: 12345 }
        {
          ...base,
          localServer: { ...base.localServer, location: { path: 12345 } },
        },
        // 3. localServer.steps: [] (and unrecognized steps)
        {
          ...base,
          localServer: {
            ...base.localServer,
            phase: "installing",
            steps: [],
          },
        },
        {
          ...base,
          localServer: {
            ...base.localServer,
            phase: "installing",
            steps: ["not-a-step"],
          },
        },
        // 4. missing state.folders
        missingFolders,
        // 5. state.folders: [null] / non-string label
        { ...base, folders: [null] },
        { ...base, folders: [{ grantId: "g1", label: 42, path: "/tmp" }] },
        // 6. localModels.reasons malformed or containing null
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              state: "checked",
              eligible: false,
              reasons: "bad",
            },
          },
        },
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              state: "checked",
              eligible: false,
              reasons: [null],
            },
          },
        },
        // 7. localModels.models malformed or containing null
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              state: "checked",
              eligible: true,
              models: "bad",
            },
          },
        },
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              state: "checked",
              eligible: true,
              models: [null],
            },
          },
        },
        // 8. localModels.runtimes malformed or containing null
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              state: "checked",
              eligible: false,
              runtimes: [null],
            },
          },
        },
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              state: "checked",
              eligible: false,
              runtimes: "bad",
            },
          },
        },
      ];

      for (const bad of malformedNestedPayloads) {
        expect(() => pushRaw(bad)).not.toThrow();
      }

      // Global state remains intact: Local model stays eligible and Continue advances to settings.
      expect(card("local").disabled).toBe(false);
      expect(() => $("source-continue").click()).not.toThrow();
      expect(stage()).toBe("settings");
      expect($("local-model-name").textContent).toBe("qwen3-8b");
      expect($("location-path").textContent).toBe("~/.lingerx");
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "guards simpleByok fetchModels when local.byok.models returns ready without a valid models array (%s)",
    async (language) => {
      const base = welcome(small);
      const mounted = await openPage(base, "welcome", language);
      open("byok");
      const setField = (id: string, value: string) => {
        const input = $(id) as HTMLInputElement;
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setField("byok-url", "https://api.example.com");
      setField("byok-key", "sk-test");

      const expectedNoAnswer =
        language === "zh-CN" ? zhCN.setup.noAnswer : "LingerX did not answer.";

      for (const badByokModels of [
        { state: "ready" },
        { state: "ready", models: "bad" },
        { state: "ready", models: [null] },
        {
          state: "ready",
          url: "https://api.example.com/v1/models",
          models: [{ id: "gpt-4o", name: 123 }],
        },
        {
          state: "ready",
          url: "https://api.example.com/v1/models",
          models: [{ id: "gpt-4o", name: null }],
        },
        // Malformed contextWindow values on byokModels entries must also be rejected cleanly.
        {
          state: "ready",
          url: "https://api.example.com/v1/models",
          models: [
            { id: "gpt-4o", contextWindow: { toString: null, valueOf: null } },
          ],
        },
        {
          state: "ready",
          url: "https://api.example.com/v1/models",
          models: [{ id: "gpt-4o", contextWindow: Number.POSITIVE_INFINITY }],
        },
      ]) {
        mounted.run.mockResolvedValueOnce({
          ...base,
          localServer: {
            ...base.localServer,
            byokModels: badByokModels,
          },
        } as unknown as SetupState);
        $("byok-list").click();
        await vi.waitFor(() =>
          expect($("byok-model-note").textContent).toBe(expectedNoAnswer),
        );
        expect($("byok-model-toggle").hidden).toBe(true);
        expect(document.body.textContent).not.toContain("InfinityM");
        // Typing into the model filter input must never throw item.name.toLowerCase TypeError.
        expect(() => setField("byok-model", "gpt")).not.toThrow();
      }

      // Non-terminal byokCheck ({ state: "checking" }) in welcome simpleByok unlocks #byok-test cleanly.
      setField("byok-model", "gpt-4o");
      mounted.run.mockResolvedValueOnce({
        ...base,
        localServer: {
          ...base.localServer,
          byokCheck: { state: "checking" },
        },
      } as unknown as SetupState);
      button("byok-test").click();
      await vi.waitFor(() => expect(button("byok-test").disabled).toBe(false));
      expect($("byok-status").textContent).toContain(expectedNoAnswer);

      // Reject non-string byokModels entry name in live pushed state too, then accept valid models & filter cleanly.
      const pushRaw = mounted.push as unknown as (value: unknown) => void;
      expect(() =>
        pushRaw({
          ...base,
          localServer: {
            ...base.localServer,
            byokModels: {
              state: "ready",
              url: "https://api.example.com/v1/models",
              models: [{ id: "gpt-4o", name: 123 }],
            },
          },
        }),
      ).not.toThrow();
      expect(() => setField("byok-model", "gpt-4")).not.toThrow();

      mounted.run.mockResolvedValueOnce({
        ...base,
        localServer: {
          ...base.localServer,
          byokModels: {
            state: "ready",
            url: "https://api.example.com/v1/models",
            models: [{ id: "gpt-4o", name: "GPT-4o" }, { id: "claude-sonnet" }],
          },
        },
      });
      $("byok-list").click();
      await vi.waitFor(() => expect($("byok-model-toggle").hidden).toBe(false));
      expect(() => setField("byok-model", "gpt")).not.toThrow();
      const options = [
        ...document.querySelectorAll('#byok-model-menu [role="option"]'),
      ].map((el) => el.textContent?.trim());
      expect(options).toEqual(["gpt-4o"]);

      expect(() => $("source-back").click()).not.toThrow();
      expect(stage()).toBe("choose");
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "rejects non-string localModels entry fields without locking the wizard and guards hostile coercion (%s)",
    async (language) => {
      const base = welcome(capable, {
        location: { path: "~/.lingerx", custom: false },
      });
      const mounted = await openPage(base, "welcome", language);
      const pushRaw = mounted.push as unknown as (value: unknown) => void;

      const badLocalModelPayloads: unknown[] = [
        // Non-string displayName (number and array) in blockedNow state where blockedModelName runs.
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              ...held,
              model: { ...held.model, library: "qwen3:8b" },
              models: [
                {
                  library: "qwen3:8b",
                  name: "Qwen 3 8B · PolyStrata",
                  displayName: 12345,
                  quant: "Q4",
                  engine: "polystrata",
                  downloadBytes: 6 * GB,
                  memoryBytes: 12 * GB,
                  fits: false,
                },
              ],
            },
          },
        },
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              ...held,
              model: { ...held.model, library: "qwen3:8b" },
              models: [
                {
                  library: "qwen3:8b",
                  name: "Qwen 3 8B · PolyStrata",
                  displayName: ["bad"],
                  quant: "Q4",
                  engine: "polystrata",
                  downloadBytes: 6 * GB,
                  memoryBytes: 12 * GB,
                  fits: false,
                },
              ],
            },
          },
        },
        // Non-string name on models[i] where stripEngineSuffix calls name.endsWith.
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              ...held,
              model: { ...held.model, library: "qwen3:8b" },
              models: [
                {
                  library: "qwen3:8b",
                  name: 12345,
                  quant: "Q4",
                  engine: "polystrata",
                  downloadBytes: 6 * GB,
                  memoryBytes: 12 * GB,
                  fits: false,
                },
              ],
            },
          },
        },
        // Non-string name on localModels.model.
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              ...held,
              model: {
                name: 12345,
                downloadBytes: 6 * GB,
                diskBytes: 8 * GB,
                memoryBytes: 12 * GB,
              },
            },
          },
        },
        // Hostile null-prototype / broken-coercion objects in localModels fields.
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              ...capable,
              model: {
                name: { toString: null, valueOf: null },
                library: Object.create(null),
                downloadBytes: 6 * GB,
                diskBytes: 8 * GB,
                memoryBytes: 12 * GB,
              },
            },
          },
        },
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              ...capable,
              models: [
                {
                  library: { toString: null, valueOf: null },
                  name: "Qwen 3",
                  quant: "Q4",
                  downloadBytes: 6 * GB,
                  memoryBytes: 12 * GB,
                  fits: true,
                },
              ],
            },
          },
        },
        // Hostile quantFidelity object & non-finite / hostile numeric fields & reasons.
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              ...capable,
              models: [
                {
                  library: "qwen3:8b",
                  name: "Qwen 3",
                  quant: "Q4",
                  quantFidelity: { toString: null, valueOf: null },
                  downloadBytes: 6 * GB,
                  memoryBytes: 12 * GB,
                  fits: true,
                },
              ],
            },
          },
        },
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              ...capable,
              models: [
                {
                  library: "qwen3:8b",
                  name: "Qwen 3",
                  quant: "Q4",
                  downloadBytes: { toString: null, valueOf: null },
                  memoryBytes: 12 * GB,
                  fits: true,
                },
              ],
            },
          },
        },
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              ...capable,
              models: [
                {
                  library: "qwen3:8b",
                  name: "Qwen 3",
                  quant: "Q4",
                  downloadBytes: 6 * GB,
                  memoryBytes: Infinity,
                  diskBytes: { toString: null, valueOf: null },
                  quality: Number.NaN,
                  decodeTokS: { toString: null, valueOf: null },
                  contextTokens: Infinity,
                  needsMemoryBytes: { toString: null, valueOf: null },
                  hostRamBytes: { toString: null, valueOf: null },
                  baselineComparison: {
                    referenceQuant: "Q4_K_M",
                    downloadSavedBytes: { toString: null, valueOf: null },
                    memorySavedBytes: 1 * GB,
                    contextDeltaTokens: 0,
                  },
                  fits: true,
                },
              ],
            },
          },
        },
        {
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              ...held,
              reasons: [
                {
                  code: "free-memory-required",
                  freeBytes: { toString: null, valueOf: null },
                  requiredBytes: 12 * GB,
                },
              ],
            },
          },
        },
      ];

      for (const bad of badLocalModelPayloads) {
        expect(() => pushRaw(bad)).not.toThrow();
      }

      // Wizard state remains clean and interactive across transitions.
      expect(stage()).toBe("choose");
      expect(card("local").disabled).toBe(false);
      expect(() => open("byok")).not.toThrow();
      expect(stage()).toBe("settings");
      expect(() => $("source-back").click()).not.toThrow();
      expect(stage()).toBe("choose");
      expect(() => open("local")).not.toThrow();
      expect(stage()).toBe("settings");
      expect($("local-model-name").textContent).toBe("qwen3-8b");

      // Valid string prototype-key quantFidelity / family / sourceOrg plus HTML special characters
      // flow through real quantFidelityText, resolveModelLogo, and esc() in mounted setup.html.
      const xssText = '<img src=x onerror="alert(1)">';
      expect(() =>
        pushRaw({
          ...base,
          localServer: {
            ...base.localServer,
            localModels: {
              ...capable,
              model: {
                name: xssText,
                library: "custom-model:q4",
                downloadBytes: 6 * GB,
                diskBytes: 8 * GB,
                memoryBytes: 12 * GB,
              },
              models: [
                {
                  library: "custom-model:q4",
                  name: xssText,
                  displayName: xssText,
                  publisher: xssText,
                  quant: "Q4",
                  quantFidelity: "constructor",
                  family: "constructor",
                  sourceOrg: "__proto__",
                  downloadBytes: 6 * GB,
                  memoryBytes: 12 * GB,
                  fits: true,
                  recommended: true,
                },
                {
                  library: "custom-model:q8",
                  name: "Custom Model Q8",
                  quant: "Q8",
                  quantFidelity: "toString",
                  family: "toString",
                  sourceOrg: "constructor",
                  downloadBytes: 8 * GB,
                  memoryBytes: 14 * GB,
                  fits: true,
                },
              ],
            },
          },
        }),
      ).not.toThrow();
      expect($("local-model-name").textContent).toBe(xssText);
      expect($("local-model-icon").dataset.brand).toBe("default");
      expect(document.querySelectorAll("img[onerror]").length).toBe(0);

      // TOCTOU getters that pass initial validation and yield hostile coercion objects on render
      // drive real safeString / esc / resolveModelLogo / quantFidelityText / size paths cleanly.
      const hostileCoercionValues: unknown[] = [
        { toString: null, valueOf: null },
        Object.create(null),
      ];
      for (const hostile of hostileCoercionValues) {
        let libraryReads = 0;
        let fidelityReads = 0;
        let downloadReads = 0;
        const toctouOption: Record<string, unknown> = {
          name: "Hostile Coercion Model",
          quant: "Q4",
          memoryBytes: 12 * GB,
          fits: true,
          recommended: true,
        };
        Object.defineProperty(toctouOption, "library", {
          enumerable: true,
          get() {
            libraryReads += 1;
            return libraryReads === 1 ? "qwen3:8b" : hostile;
          },
        });
        Object.defineProperty(toctouOption, "quantFidelity", {
          enumerable: true,
          get() {
            fidelityReads += 1;
            return fidelityReads === 1 ? "balanced" : hostile;
          },
        });
        Object.defineProperty(toctouOption, "downloadBytes", {
          enumerable: true,
          get() {
            downloadReads += 1;
            return downloadReads === 1 ? 6 * GB : hostile;
          },
        });
        expect(() =>
          pushRaw({
            ...base,
            localServer: {
              ...base.localServer,
              localModels: {
                ...capable,
                model: {
                  name: "Hostile Coercion Model",
                  library: "qwen3:8b",
                  downloadBytes: 6 * GB,
                  diskBytes: 8 * GB,
                  memoryBytes: 12 * GB,
                },
                models: [toctouOption],
              },
            },
          }),
        ).not.toThrow();
        expect(libraryReads).toBeGreaterThan(1);
        expect(fidelityReads).toBeGreaterThan(1);
        expect(downloadReads).toBeGreaterThan(1);
      }
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "sanitizes malformed localServer.byokCheck without stalling install or reopening, rejects non-terminal checking, and guards non-finite byokModels contextWindow (%s)",
    async (language) => {
      vi.useFakeTimers();
      try {
        const signInBase: SetupState = {
          ...state("installing"),
          localServer: {
            ...state("installing").localServer,
            step: "signin",
            signIn: { runtime: "codex", state: "required" },
          },
        };
        // Reopening setup with a malformed byokCheck (Infinity contextWindow) must still show() and render cleanly.
        const mounted = await openPage(
          {
            ...signInBase,
            localServer: {
              ...signInBase.localServer,
              byokCheck: {
                state: "ready",
                protocol: "anthropic",
                modelId: "claude-sonnet-4-6",
                contextWindow: Number.POSITIVE_INFINITY,
                url: "https://api.anthropic.com/v1/messages",
              },
            },
          } as unknown as SetupState,
          "installing",
          language,
        );
        const pushRaw = mounted.push as unknown as (value: unknown) => void;
        expect(
          document.querySelector('section[data-step="installing"].active'),
        ).not.toBeNull();

        // Live pushed SetupState with malformed byokCheck must strip only byokCheck and STILL advance install progress.
        expect(() =>
          pushRaw({
            ...signInBase,
            localServer: {
              ...signInBase.localServer,
              progress: 0.75,
              byokCheck: {
                state: "ready",
                modelId: "claude-sonnet-4-6",
                contextWindow: Number.POSITIVE_INFINITY,
                url: "https://api.anthropic.com/v1/messages",
              },
            },
          }),
        ).not.toThrow();
        expect($("installing-bar").getAttribute("aria-valuenow")).toBe("75");

        $("runtime-signin-byok-toggle").click();
        const byokRoot = $("runtime-signin-byok");
        expect(byokRoot.hidden).toBe(false);

        const setField = (id: string, value: string) => {
          const input = $(id) as HTMLInputElement;
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        };
        setField("signin-byok-url", "https://api.anthropic.com");
        setField("signin-byok-model", "claude-sonnet-4-6");

        const testBtn = button("signin-byok-test");
        const listBtn = button("signin-byok-list");
        const toastEl = $("signin-byok-toast");
        const expectedNoAnswer =
          language === "zh-CN"
            ? zhCN.setup.noAnswer
            : "LingerX did not answer.";
        const expectedCouldNotConnect =
          language === "zh-CN"
            ? zhCN.setup.couldNotConnect
            : "Couldn't connect";
        const expectedTestLabel =
          language === "zh-CN" ? zhCN.setup.test : "Test";

        const badByokChecks: unknown[] = [
          // Non-terminal checking state must not leave Test button permanently stuck on "Testing…".
          { state: "checking" },
          // Non-finite contextWindow
          {
            state: "ready",
            protocol: "anthropic",
            modelId: "claude-sonnet-4-6",
            contextWindow: Number.POSITIVE_INFINITY,
            url: "https://api.anthropic.com/v1/messages",
          },
          // Missing protocol
          {
            state: "ready",
            modelId: "claude-sonnet-4-6",
            contextWindow: 200_000,
            url: "https://api.anthropic.com/v1/messages",
          },
          // Unknown protocol
          {
            state: "ready",
            protocol: "invalid",
            modelId: "claude-sonnet-4-6",
            contextWindow: 200_000,
            url: "https://api.anthropic.com/v1/messages",
          },
          // Prototype keys
          {
            state: "ready",
            protocol: "constructor",
            modelId: "claude-sonnet-4-6",
            contextWindow: 200_000,
            url: "https://api.anthropic.com/v1/messages",
          },
          {
            state: "ready",
            protocol: "toString",
            modelId: "claude-sonnet-4-6",
            contextWindow: 200_000,
            url: "https://api.anthropic.com/v1/messages",
          },
          {
            state: "ready",
            protocol: "__proto__",
            modelId: "claude-sonnet-4-6",
            contextWindow: 200_000,
            url: "https://api.anthropic.com/v1/messages",
          },
        ];

        for (const badCheck of badByokChecks) {
          // Clicking Test when local.byok.check returns invalid/non-terminal byokCheck unlocks button & shows error toast.
          mounted.run.mockResolvedValueOnce({
            ...signInBase,
            localServer: {
              ...signInBase.localServer,
              byokCheck: badCheck,
            },
          } as unknown as SetupState);
          testBtn.click();
          await vi.advanceTimersByTimeAsync(0);
          // Advance past the 1s installing setInterval to confirm zero periodic exceptions.
          await vi.advanceTimersByTimeAsync(1500);

          expect(testBtn.disabled).toBe(false);
          expect(testBtn.textContent).toBe(expectedTestLabel);
          expect(toastEl.hidden).toBe(false);
          expect(toastEl.dataset.tone).toBe("err");
          expect(toastEl.textContent?.trim()).not.toBe("");
          expect(toastEl.textContent).toContain(expectedCouldNotConnect);
          expect(toastEl.textContent).toContain(expectedNoAnswer);
        }

        // Malformed byokModels contextWindow (hostile object or Infinity) is rejected and never renders InfinityM.
        for (const badContextWindow of [
          { toString: null, valueOf: null },
          Number.POSITIVE_INFINITY,
          0,
          -1024,
        ]) {
          mounted.run.mockResolvedValueOnce({
            ...signInBase,
            localServer: {
              ...signInBase.localServer,
              byokModels: {
                state: "ready",
                url: "https://api.anthropic.com/v1/models",
                models: [
                  {
                    id: "gpt-4o",
                    contextWindow: badContextWindow,
                  },
                ],
              },
            },
          } as unknown as SetupState);
          listBtn.click();
          await vi.advanceTimersByTimeAsync(0);
          expect($("signin-byok-status").textContent).toContain(
            expectedNoAnswer,
          );
          expect(document.body.textContent).not.toContain("InfinityM");
        }

        // Valid byokCheck still renders the connected toast cleanly.
        mounted.run.mockResolvedValueOnce({
          ...signInBase,
          localServer: {
            ...signInBase.localServer,
            byokCheck: {
              state: "ready",
              protocol: "anthropic",
              modelId: "claude-sonnet-4-6",
              contextWindow: 200_000,
              url: "https://api.anthropic.com/v1/messages",
            },
          },
        });
        testBtn.click();
        await vi.advanceTimersByTimeAsync(0);
        expect(toastEl.hidden).toBe(false);
        expect(toastEl.dataset.tone).toBe("ok");
        expect(toastEl.textContent).toContain("claude-sonnet-4-6");
        expect(toastEl.textContent).toContain("Anthropic Messages");
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

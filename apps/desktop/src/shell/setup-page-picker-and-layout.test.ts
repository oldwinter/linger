// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import {
  type SetupCommand,
  type SetupLocalModelsCheck,
  type SetupModelOption,
  type SetupState,
} from "../shared/setup.js";

import {
  rawPage,
  state,
  openPage,
  $,
  GB,
  capable,
  small,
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
  type CheckedLocalModels,
} from "./setup-page-test-helpers.js";

beforeEach(() => {
  resetSetupPage();
  document.body.innerHTML = "";
  for (const key of Object.keys(document.body.dataset))
    delete document.body.dataset[key];
});

describe("setup page Report issue", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
  });

  const failed = (
    diagnosticsSend?: SetupState["diagnosticsSend"],
  ): SetupState => {
    const base = state("failed");
    return {
      ...base,
      localServer: { ...base.localServer, message: "Services did not start" },
      ...(diagnosticsSend ? { diagnosticsSend } : {}),
    };
  };

  it("saves diagnostics to Downloads while no receiver is set up", async () => {
    const { run, push } = await openPage(failed());
    expect($("send-modal").hidden).toBe(true);
    $("report-issue").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "diagnostics.save" }),
    );
    push({
      ...failed(),
      diagnostics: { file: "linger-diagnostics.zip" },
    });
    expect($("diagnostics-note").textContent).toBe(
      "Saved linger-diagnostics.zip. Send it to LingerX support.",
    );
  });

  it("asks before sending and lists every file", async () => {
    const { run, push } = await openPage(failed({ phase: "idle" }));
    $("report-issue").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "diagnostics.send",
        action: "start",
      }),
    );
    push(failed({ phase: "preparing" }));
    expect($("send-modal").hidden).toBe(false);
    expect($("send-title").textContent).toBe("Preparing diagnostics");
    expect($("send-primary").hidden).toBe(true);
    push(
      failed({
        phase: "confirm",
        host: "diagnostics.example.com",
        files: ["summary.json", "desktop/logs/main.log"],
        bytes: 2048,
      }),
    );
    expect($("send-title").textContent).toBe(
      "Send diagnostics to diagnostics.example.com?",
    );
    expect($("send-lead").textContent).toContain("2 files, 2 KB");
    expect($("send-lead").textContent).toContain("home folder path");
    expect(
      [...$("send-files").querySelectorAll("li")].map((li) => li.textContent),
    ).toEqual(["summary.json", "desktop/logs/main.log"]);
    expect($("send-primary").textContent).toBe("Send");
    expect($("send-close").textContent).toBe("Cancel");
    $("send-primary").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenLastCalledWith({
        op: "diagnostics.send",
        action: "confirm",
      }),
    );
  });

  it("shows progress, then the report id to copy", async () => {
    const { run, push } = await openPage(failed({ phase: "idle" }));
    push(
      failed({
        phase: "sending",
        host: "diagnostics.example.com",
        sent: 512,
        total: 2048,
      }),
    );
    expect($("send-title").textContent).toBe("Sending diagnostics");
    expect($("send-lead").textContent).toBe(
      "Uploading to diagnostics.example.com… 25%",
    );
    expect($("send-track").hidden).toBe(false);
    expect($("send-fill").style.width).toBe("25%");
    expect($("send-close").hidden).toBe(true);
    push(
      failed({
        phase: "sent",
        host: "diagnostics.example.com",
        reportId: "LD-7K3Q9XPM",
      }),
    );
    expect($("send-report").hidden).toBe(false);
    expect($("send-report-id").textContent).toBe("LD-7K3Q9XPM");
    $("send-primary").click();
    await vi.waitFor(() =>
      expect($("send-primary").textContent).toBe("Copied"),
    );
    expect(run).toHaveBeenCalledWith({
      op: "diagnostics.send",
      action: "copy",
    });
    $("send-close").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenLastCalledWith({
        op: "diagnostics.send",
        action: "cancel",
      }),
    );
  });

  it("retries a send that can be retried, else saves it to Downloads", async () => {
    const { run, push } = await openPage(failed({ phase: "idle" }));
    push(failed({ phase: "failed", error: "Couldn't reach it", retry: true }));
    expect($("send-error").textContent).toBe("");
    expect($("send-primary").textContent).toBe("Try Again");
    $("send-primary").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenLastCalledWith({
        op: "diagnostics.send",
        action: "retry",
      }),
    );
    push(failed({ phase: "failed", error: "Too large", retry: false }));
    expect($("send-primary").textContent).toBe("Save to Downloads");
    expect($("send-close").textContent).toBe("Close");
    $("send-primary").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenLastCalledWith({ op: "diagnostics.save" }),
    );
    expect(run).toHaveBeenCalledWith({
      op: "diagnostics.send",
      action: "cancel",
    });
  });
});

describe("setup page in Chinese", () => {
  const zh = zhCN.setup;
  const fill = (text: string, values: Record<string, string>) =>
    text.replace(/\{(\w+)\}/gu, (_, name: string) => values[name]!);

  it("speaks the language it was served in", async () => {
    await openPage(welcome(capable), "welcome", "zh-CN");
    // The harness loads the body only; static text comes from data-t.
    expect($("intro-title").textContent).toBe(zh.welcomeTitle);
    expect($("welcome-title").textContent).toBe(zh.chooseTitle);
    expect($("welcome-lead").hidden).toBe(true);
    expect($("step-label").textContent).toBe(
      fill(zh.stepOf, { step: "1", total: "3" }),
    );
    expect($("source-local-about").textContent).toBe(zh.sourceLocalAbout);
    expect(card("byok").querySelector("b")!.textContent).toBe(zh.sourceByok);
    expect($("source-byok-about").textContent).toBe(zh.sourceByokAbout);
    expect($("source-sub-about").textContent).toBe(zh.sourceSubAbout);
    expect($("source-sub-about").textContent).not.toMatch(/ChatGPT|Claude/i);
    expect(document.body.textContent).not.toContain("BYOK");
    $("source-continue").click();
    expect($("step-label").textContent).toBe(
      fill(zh.stepOf, { step: "2", total: "3" }),
    );
    expect($("welcome-lead").hidden).toBe(false);
    expect($("welcome-lead").textContent).toBe(zh.settingsLeadLocal);
    expect($("plan-line").textContent).toBe("");
    expect($("local-install-label").textContent).toBe(zh.install);
    $("source-back").click();
    expect($("welcome-lead").hidden).toBe(true);
    open("byok");
    expect($("welcome-title").textContent).toBe(zh.sourceByok);
    expect($("welcome-lead").textContent).toBe(zh.settingsLeadByok);
  });

  it("words the subscription runtimes from the catalog", async () => {
    await openPage(
      welcome(small, {
        runtimes: rows(
          { installed: true },
          { installed: true, signedIn: true },
        ),
      }),
      "welcome",
      "zh-CN",
    );
    open("subscription");
    expect($("welcome-lead").textContent).toBe(zh.settingsLeadSub);
    expect(inRow("claude", "[data-runtime-sub]").textContent).toBe(
      zh.rtInstalledNotSignedIn,
    );
    expect(inRow("claude", "[data-runtime-signin]").textContent).toBe(
      zh.rtConnect,
    );
    expect(inRow("codex", "[data-runtime-sub]").textContent).toBe(
      zh.rtConnected,
    );
  });

  it("words a held local model from the catalog", async () => {
    await openPage(welcome(held), "welcome", "zh-CN");
    expect($("source-local-about").textContent).toBe(zh.onHold);
    expect($("plan-why").textContent).toBe(zh.reasonHeld);
    expect($("local-recheck").getAttribute("aria-label")).toBe(zh.checkAgain);
    expect($("local-recheck").getAttribute("title")).toBe(zh.checkAgain);
    expect($("local-card-item").contains($("plan-why"))).toBe(true);
    expect($("local-card-item").contains($("local-recheck"))).toBe(true);
  });

  it("names the download in its words", async () => {
    const base = state("installing");
    await openPage(
      {
        ...base,
        localServer: {
          ...base.localServer,
          source: "local",
          transfer: {
            label: "Downloading the local model files…",
            completed: 3 * GB,
            total: 4 * GB,
            partial: true,
            subject: "model",
          },
        },
      },
      "installing",
      "zh-CN",
    );
    expect($("installing-title").textContent).toBe(zh.installingTitle);
    expect($("installing-lead").textContent).toBe(zh.installingLead);
    expect($("installing-step").textContent).toBe(zh.stepModel);
  });

  it("words the loader and passwordless ready screen in Chinese", async () => {
    await openPage(welcome({ state: "checking" }), "welcome", "zh-CN");
    expect($("welcome-checking").getAttribute("aria-label")).toBe(
      zh.gettingReady,
    );
    expect($("source-local-about").textContent).toBe(zh.checkingComputer);
    const { push } = await openPage(undefined, undefined, "zh-CN");
    push(state("ready", { email: "admin@gmail.com" }));
    expect($("ready-title").textContent).toBe(zh.readyTitle);
    expect(document.getElementById("ready-sub")).toBeNull();
    expect(document.getElementById("account-toggle")).toBeNull();
  });
});

describe("setup page model picker", () => {
  // What the kit lists on a 36 GB Mac: two builds of one model, a smaller
  // and faster one, and one that needs more memory. The words stay the same
  // on every system.
  const option = (
    fields: Partial<SetupModelOption> & { library: string },
  ): SetupModelOption => ({
    name: "Inkling 2 Mini (UD-Q4_K_M)",
    publisher: "Thinking Machines",
    quant: "UD-Q4_K_M",
    family: "other",
    featured: true,
    downloadBytes: 16 * GB,
    memoryBytes: 18 * GB,
    fits: true,
    ...fields,
  });
  const listed: CheckedLocalModels = {
    ...capable,
    memoryBytes: 36 * GB,
    totalMemoryBytes: 36 * GB,
    availableMemoryBytes: 27 * GB,
    model: {
      name: "Inkling 2 Mini (UD-Q4_K_M)",
      library: "inkling-2-mini:UD-Q4_K_M",
      downloadBytes: 16 * GB,
      diskBytes: 17 * GB,
      memoryBytes: 18 * GB,
    },
    models: [
      option({
        library: "inkling-2-mini:UD-Q4_K_M",
        quality: 61,
        decodeTokS: 63.2,
        recommended: true,
        role: "smartest",
      }),
      option({
        library: "inkling-2-mini:IQ3_XXS",
        name: "Inkling 2 Mini (IQ3_XXS)",
        quant: "IQ3_XXS",
        downloadBytes: 11 * GB,
        memoryBytes: 13 * GB,
        quality: 58,
        decodeTokS: 71,
      }),
      option({
        library: "spark-x2.6-4b-q4km:Q4_K_M",
        name: "Spark X2.6 4B (Q4_K_M)",
        publisher: "XHToken",
        featured: undefined,
        downloadBytes: 3 * GB,
        memoryBytes: 5 * GB,
        quality: 44,
        decodeTokS: 140,
        role: "fastest",
      }),
      option({
        library: "qwen3.8-flash-next-iq2xs:IQ2_XS",
        name: "Qwen 3.8 Flash Next (IQ2_XS)",
        publisher: "Qwen",
        family: "qwen",
        featured: undefined,
        downloadBytes: 48 * GB,
        memoryBytes: 52 * GB,
        fits: false,
        tooLarge: true,
        needsMemoryBytes: 52 * GB,
      }),
    ],
  };
  const onMac = () => ({ ...welcome(listed), platform: "darwin" as const });
  const rowFor = (library: string) =>
    document.querySelector<HTMLButtonElement>(
      `#model-list .mrow[data-library="${library}"]`,
    )!;

  it("shows the kit's pick on the card with its estimates", async () => {
    await openPage(onMac(), "welcome");
    open("local");
    // Shows the kit's model name verbatim without synthesized suffixes.
    expect($("local-model-name").textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_M)",
    );
    // Who makes it, and nothing more: no parameter counts.
    expect($("local-model-sub").textContent).toBe("Thinking Machines");
    // Its maker's logo before the name, as on the Local models page.
    expect($("local-model-icon").dataset.brand).toBe("thinkingmachines");
    expect($("local-model-icon").dataset.fullBleed).toBe("true");
    expect(
      $("local-model-icon").querySelector("img")!.getAttribute("src"),
    ).toBe("model-logo/thinkingmachines.png");
    // No pitch line while the model fits.
    expect($("local-model-why-row").hidden).toBe(true);
    // Two estimates; the download size is not on the card.
    expect($("local-model-quality").textContent).toBe("≈ Sonnet 4.6");
    expect($("local-model-speed").textContent).toBe("~63 tok/s");
    expect(
      [...document.querySelectorAll("#local-facts > div")].map(
        (cell) => cell.querySelector("span")!.textContent,
      ),
    ).toEqual(["Quality", "Speed · est."]);
    expect(document.getElementById("local-model-needs")).toBeNull();
    expect($("local-model-mem").textContent).toBe("18 GB of 36 GB");
    // The bar: what macOS and apps hold now (36 - 27 GB), then the model,
    // then what is free, with a key for each.
    expect($("local-model-sys").style.width).toBe("25%");
    expect($("local-model-bar").style.width).toBe("50%");
    expect(
      [...document.querySelectorAll("#local-model-memory .memkey > span")].map(
        (key) => key.textContent,
      ),
    ).toEqual(["System & apps", "Inkling 2 Mini (UD-Q4_K_M)", "Free"]);
    expect($("model-change").hidden).toBe(false);
    expect($("model-sheet").hidden).toBe(true);
  });

  it("lists every model with its estimates, and dims one too large", async () => {
    await openPage(onMac(), "welcome");
    open("local");
    $("model-change").click();
    expect($("model-sheet").hidden).toBe(false);
    expect($("model-change").getAttribute("aria-expanded")).toBe("true");
    expect($("model-sheet-title").textContent).toBe("Models for this computer");
    // No subtitle: the estimates carry their own ≈ and ~.
    expect(document.querySelector("#model-sheet .head p")).toBeNull();
    const rows =
      document.querySelectorAll<HTMLButtonElement>("#model-list .mrow");
    expect(rows).toHaveLength(4);
    // What fits comes first; what cannot run here is last, dimmed.
    expect(rows[3]!.dataset.library).toBe("qwen3.8-flash-next-iq2xs:IQ2_XS");
    const best = rowFor("inkling-2-mini:UD-Q4_K_M");
    expect(best.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(best);
    expect(best.querySelector(".nm")!.textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_M)",
    );
    expect(best.querySelector(".tg")!.textContent).toBe("Thinking Machines");
    // Each row leads with its maker's logo: Inkling's, XHToken's for its
    // Spark id, and Qwen's for its family.
    expect(
      [...rows].map(
        (row) => row.querySelector<HTMLElement>(".m-ico")!.dataset.brand,
      ),
    ).toEqual(["thinkingmachines", "thinkingmachines", "xhtoken", "qwen"]);
    expect(
      [...rows].map((row) =>
        row.querySelector(".m-ico img")!.getAttribute("src"),
      ),
    ).toEqual([
      "model-logo/thinkingmachines.png",
      "model-logo/thinkingmachines.png",
      "model-logo/xhtoken.png",
      "model-logo/qwen.svg",
    ]);
    expect(
      [...rows].map((row) => row.querySelector(".tg")!.textContent),
    ).toEqual(["Thinking Machines", "Thinking Machines", "XHToken", "Qwen"]);
    expect([...best.querySelectorAll(".mc")].map((c) => c.textContent)).toEqual(
      ["16.0 GB", "Best fit"],
    );
    expect(
      [...best.querySelectorAll(".meter em")].map((c) => c.textContent),
    ).toEqual(["≈ Sonnet 4.6", "~63 tok/s"]);
    expect(
      rowFor("inkling-2-mini:IQ3_XXS").querySelector(".nm")!.textContent,
    ).toBe("Inkling 2 Mini (IQ3_XXS)");
    // Fastest only where the kit says so.
    expect(
      [...rowFor("spark-x2.6-4b-q4km:Q4_K_M").querySelectorAll(".mc")].map(
        (c) => c.textContent,
      ),
    ).toEqual(["3.0 GB", "Fastest"]);
    const large = rowFor("qwen3.8-flash-next-iq2xs:IQ2_XS");
    expect(large.disabled).toBe(true);
    expect(large.querySelector(".needs")!.textContent).toBe(
      "Needs 96 GB of memory",
    );
    expect(large.querySelector(".meter")).toBeNull();
    $("model-sheet").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect($("model-change").getAttribute("aria-expanded")).toBe("false");
    expect($("model-sheet").hidden).toBe(true);
    expect(stage()).toBe("settings");
  });

  it("presents the catalog's per-tier build first while the recommended one stays the pick", async () => {
    // An 8-16 GB card: localmodels marks the compact candidate as the build
    // to present first, and the UD build stays the recommended default.
    const tierListed: SetupLocalModelsCheck = {
      ...listed,
      models: [
        option({
          library: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
          name: "Inkling 2 Mini (UD-Q3_K_XL)",
          groupId: "inkling-2-mini",
          quant: "UD-Q3_K_XL",
          bestForHost: true,
          recommended: true,
          downloadBytes: 13 * GB,
          memoryBytes: 15 * GB,
          quality: 61,
          decodeTokS: 54.9,
        }),
        option({
          library: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
          name: "Inkling 2 Mini (GSQ-RCO-IQ3_S)",
          groupId: "inkling-2-mini",
          quant: "GSQ-RCO-IQ3_S",
          bestForTier: true,
          quantFidelity: "high_fidelity_compact",
          downloadBytes: 11 * GB,
          memoryBytes: 13 * GB,
          quality: 58,
          decodeTokS: 69.4,
        }),
      ],
    };
    await openPage(
      { ...welcome(tierListed), platform: "linux" as const },
      "welcome",
    );
    open("local");
    // The card still offers the recommended build to install.
    expect($("local-model-name").textContent).toBe(
      "Inkling 2 Mini (UD-Q3_K_XL)",
    );
    $("model-change").click();
    expect(
      [
        ...document.querySelectorAll<HTMLButtonElement>("#model-list .mrow"),
      ].map((row) => row.dataset.library),
    ).toEqual([
      "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
      "inkling-2-mini-q3-poly:UD-Q3_K_XL",
    ]);
    const tier = rowFor("inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S");
    const recommended = rowFor("inkling-2-mini-q3-poly:UD-Q3_K_XL");
    // The candidate is presented first, never labelled the pick.
    expect(tier.dataset.rec).toBe("false");
    expect(recommended.dataset.rec).toBe("true");
    expect(
      [...tier.querySelectorAll(".mc")].map((chip) => chip.textContent),
    ).toEqual(["11.0 GB", "High-fidelity compact"]);
    expect(
      [...recommended.querySelectorAll(".mc")].map((chip) => chip.textContent),
    ).toEqual(["13.0 GB", "Best fit"]);
    expect(recommended.getAttribute("aria-checked")).toBe("true");
  });

  it("finds each model's logo as the Local models page does", async () => {
    const other = (library: string, fields: Partial<SetupModelOption> = {}) =>
      option({ library, name: library, featured: undefined, ...fields });
    await openPage(
      {
        ...welcome({
          ...listed,
          models: [
            listed.models![0]!,
            other("llama-4-scout:Q4_K_M", { family: "llama" }),
            other("kimi-k3:Q4_K_M", { family: "kimi" }),
            other("starcoder-9b:Q4_K_M", { family: "starcoder" }),
            other("ornith-coder:Q4_K_M", { sourceOrg: "ornith-ai" }),
            other("ling-lite:Q4_K_M"),
            other("tiny-1b:Q4_K_M", { sourceOrg: "someone" }),
            other("minicpm5-15b-a2.5b:Q4_K_M", { sourceOrg: "bartowski" }),
            other("ternary-bonsai-2.5-27b:PTQ1_0", { family: "qwen" }),
            other("future-9b:Q4_K_M", { sourceOrg: "nvidia" }),
          ],
        }),
        platform: "darwin" as const,
      },
      "welcome",
    );
    open("local");
    $("model-change").click();
    const icons = [
      ...document.querySelectorAll<HTMLElement>("#model-list .mrow .m-ico"),
    ];
    expect(icons.map((icon) => icon.dataset.brand)).toEqual([
      "thinkingmachines",
      "meta",
      "kimi",
      // A family with no logo keeps the plain mark, as on that page.
      "default",
      "ornith",
      "inclusionai",
      "default",
      // The id names the publisher even when a re-quantizer hosts the weights.
      "openbmb",
      // A fine-tune keeps its publisher's mark over its base model's family.
      "prismml",
      "nvidia",
    ]);
    expect(icons.map((icon) => icon.dataset.fullBleed)).toEqual([
      "true",
      "false",
      "true",
      "false",
      "true",
      "true",
      "false",
      "false",
      "false",
      "false",
    ]);
    expect(icons[3]!.querySelector("img")).toBeNull();
    expect(icons[3]!.querySelector("svg path")).not.toBeNull();
  });

  it("changes the card to a picked model, checks it fits, and installs it", async () => {
    const { run, push } = await openPage(onMac(), "welcome");
    open("local");
    $("model-change").click();
    rowFor("spark-x2.6-4b-q4km:Q4_K_M").click();
    await vi.waitFor(() => expect($("model-sheet").hidden).toBe(true));
    expect($("local-model-name").textContent).toBe("Spark X2.6 4B (Q4_K_M)");
    expect($("local-model-sub").textContent).toBe("XHToken");
    expect($("local-model-icon").dataset.brand).toBe("xhtoken");
    expect($("local-model-icon").dataset.fullBleed).toBe("false");
    expect($("local-model-quality").textContent).toBe("≈ Gemini 2.5 Pro");
    expect(run).toHaveBeenCalledWith({
      op: "local.model.check",
      model: "spark-x2.6-4b-q4km:Q4_K_M",
    });
    const base = onMac();
    const priced = (modelCheck: SetupState["localServer"]["modelCheck"]) =>
      push({ ...base, localServer: { ...base.localServer, modelCheck } });
    priced({ library: "spark-x2.6-4b-q4km:Q4_K_M", state: "checking" });
    expect($("local-model-why").textContent).toBe(
      "Checking it fits this computer…",
    );
    expect(button("local-install").disabled).toBe(true);
    priced({
      library: "spark-x2.6-4b-q4km:Q4_K_M",
      state: "checked",
      fits: false,
      code: "MEMORY_INSUFFICIENT",
      memoryBytes: 30 * GB,
    });
    expect($("local-model-why").textContent).toBe(
      "Needs 30.0 GB of free memory.",
    );
    expect(button("local-install").disabled).toBe(true);
    priced({
      library: "spark-x2.6-4b-q4km:Q4_K_M",
      state: "checked",
      fits: true,
    });
    expect(button("local-install").disabled).toBe(false);
    $("local-install").click();
    await vi.waitFor(() =>
      expect(installed(run)[0]).toMatchObject({
        runtime: "local",
        model: "spark-x2.6-4b-q4km:Q4_K_M",
      }),
    );
  });

  it("words a picked model refused for its ports and checks it again when picked again", async () => {
    const library = "spark-x2.6-4b-q4km:Q4_K_M";
    for (const [code, expectWhy] of [
      [
        "PORTS_IN_USE",
        "Some local ports that local models need are in use. Close the programs using them, then pick this model again.",
      ],
      [
        "PORT_PROBE_FAILED",
        "Couldn't check whether the ports local models need are free. Wait a moment, then pick this model again.",
      ],
    ] as const) {
      const { run, push } = await openPage(onMac(), "welcome");
      open("local");
      $("model-change").click();
      rowFor(library).click();
      await vi.waitFor(() => expect($("model-sheet").hidden).toBe(true));
      const base = onMac();
      push({
        ...base,
        localServer: {
          ...base.localServer,
          modelCheck: { library, state: "checked", fits: false, code },
        },
      });
      expect($("local-model-why").textContent).toBe(expectWhy);
      expect(button("local-install").disabled).toBe(true);
      run.mockClear();
      $("model-change").click();
      rowFor(library).click();
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith({
          op: "local.model.check",
          model: library,
        }),
      );
    }
  });

  it("installs the kit's pick without a model when none was picked", async () => {
    const { run } = await openPage(onMac(), "welcome");
    open("local");
    $("local-install").click();
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    expect(installed(run)[0]).not.toHaveProperty("model");
    expect(run).not.toHaveBeenCalledWith(
      expect.objectContaining({ op: "local.model.check" }),
    );
  });

  it("offers no picker when the kit lists one model or none", async () => {
    await openPage(welcome(capable), "welcome");
    open("local");
    expect($("model-change").hidden).toBe(true);
    expect($("local-model-name").textContent).toBe("qwen3-8b");
  });

  it("keeps duplicate kit-returned names verbatim without Standard or Compact labels", async () => {
    await openPage(
      {
        ...welcome({
          ...listed,
          models: [
            option({
              library: "inkling-2-mini:UD-Q4_K_M",
              name: "Inkling 2 Mini",
              downloadBytes: 16 * GB,
              recommended: true,
            }),
            option({
              library: "inkling-2-mini:IQ3_XXS",
              name: "Inkling 2 Mini",
              quant: "IQ3_XXS",
              downloadBytes: 11 * GB,
            }),
          ],
        }),
        platform: "darwin" as const,
      },
      "welcome",
    );
    open("local");
    expect($("local-model-name").textContent).toBe("Inkling 2 Mini");
    expect($("local-model-key").textContent).toBe("Inkling 2 Mini");
    $("model-change").click();
    expect(
      [...document.querySelectorAll("#model-list .mrow .nm")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["Inkling 2 Mini", "Inkling 2 Mini"]);
  });

  it("shows engine chips in the picker and card subline only when multiple engines appear", async () => {
    await openPage(
      {
        ...welcome({
          ...listed,
          models: [
            option({
              library: "inkling-2-mini:UD-Q4_K_M",
              name: "Inkling 2 Mini (UD-Q4_K_M)",
              engine: "llama.cpp",
              engineLabel: "llama.cpp b12588 · Metal",
              downloadBytes: 16 * GB,
              recommended: true,
            }),
            option({
              library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
              name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
              quant: "UD-Q4_K_XL",
              engine: "polystrata",
              engineLabel: "PolyStrata 0.2.20-poly.9 · Metal",
              downloadBytes: 17 * GB,
            }),
          ],
        }),
        platform: "darwin" as const,
      },
      "welcome",
    );
    open("local");
    expect($("local-model-sub").textContent).toBe(
      "Thinking Machines · llama.cpp",
    );

    $("model-change").click();
    const llamaRow = rowFor("inkling-2-mini:UD-Q4_K_M");
    const polyRow = rowFor("inkling-2-mini-q4-poly:UD-Q4_K_XL");
    expect(
      [...llamaRow.querySelectorAll(".mc")].map((c) => c.textContent),
    ).toEqual(["16.0 GB", "llama.cpp", "Best fit"]);
    expect(llamaRow.querySelector(".nm")?.textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_M)",
    );
    expect(polyRow.querySelector(".nm")?.textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_XL)",
    );
    expect(
      [...polyRow.querySelectorAll(".mc")].map((c) => c.textContent),
    ).toEqual(["17.0 GB", "PolyStrata"]);
    const llamaChip = llamaRow.querySelector<HTMLElement>(
      '.mc[data-kind="engine"]',
    )!;
    expect(llamaChip.dataset.engine).toBe("llama.cpp");
    expect(llamaChip.dataset.accelerated).toBeUndefined();
    const polyChip = polyRow.querySelector<HTMLElement>(
      '.mc[data-kind="engine"]',
    )!;
    expect(polyChip.dataset.engine).toBe("polystrata");
    expect(polyChip.dataset.accelerated).toBe("true");
    expect(polyChip.title).toBe("PolyStrata 0.2.20-poly.9 · Metal");

    polyRow.click();
    await vi.waitFor(() => expect($("model-sheet").hidden).toBe(true));
    expect($("local-model-name").textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_XL)",
    );
    expect($("local-model-key").textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_XL)",
    );
    expect($("local-model-sub").textContent).toBe(
      "Thinking Machines · PolyStrata",
    );
    // Step 1 does not repeat "· PolyStrata" when a dev105+ option has no displayName.
    await openPage(
      {
        ...welcome({
          ...listed,
          model: {
            name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
            library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
            downloadBytes: 17 * GB,
            diskBytes: 18 * GB,
            memoryBytes: 17 * GB,
          },
          models: [
            option({
              library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
              name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
              quant: "UD-Q4_K_XL",
              engine: "polystrata",
              downloadBytes: 17 * GB,
              recommended: true,
            }),
          ],
        }),
        platform: "darwin" as const,
      },
      "welcome",
    );
    expect($("source-local-about").textContent).toBe(
      "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata · On this computer",
    );
  });

  it("shows PolyStrata, high-fidelity compact badges, context window, split VRAM + System RAM bars, grouped picker, and PolyStrata engine progress", async () => {
    const polyModels: SetupLocalModelsCheck = {
      ...capable,
      gpu: "RTX 4060 Ti 16GB",
      gpuTotalMemoryBytes: 16 * GB,
      gpuFreeMemoryBytes: 14 * GB,
      memoryBytes: 32 * GB,
      totalMemoryBytes: 32 * GB,
      availableMemoryBytes: 24 * GB,
      model: {
        name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
        library: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
        downloadBytes: 10.6 * GB,
        diskBytes: 11 * GB,
        memoryBytes: 8.9 * GB,
      },
      models: [
        option({
          library: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
          name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
          displayName: "Inkling 2 Mini",
          groupId: "inkling-2-mini",
          quant: "GSQ-RCO-IQ3_S",
          engine: "polystrata",
          engineDisplayName: "PolyStrata",
          engineLabel: "PolyStrata 0.2.20-poly.9 · CUDA",
          fit: "gpu",
          offloadMode: "hybrid_gpu_ram",
          hostRamBytes: 1.2 * GB,
          contextTokens: 131_072,
          quantMethod: "gsq_rco",
          quantFidelity: "high_fidelity_compact",
          baselineComparison: {
            referenceQuant: "UD-Q4_K_XL",
            downloadSavedBytes: 5.8 * GB,
            memorySavedBytes: 5.1 * GB,
            contextDeltaTokens: 0,
          },
          downloadBytes: 10.6 * GB,
          memoryBytes: 8.9 * GB,
          quality: 54,
          decodeTokS: 96,
          recommended: true,
          bestForHost: true,
        }),
        option({
          library: "inkling-2-mini:UD-Q4_K_M",
          name: "Inkling 2 Mini (UD-Q4_K_M)",
          displayName: "Inkling 2 Mini",
          groupId: "inkling-2-mini",
          quant: "UD-Q4_K_M",
          engine: "llama.cpp",
          engineDisplayName: "llama.cpp",
          fit: "gpu",
          contextTokens: 131_072,
          quantFidelity: "near_lossless",
          downloadBytes: 16.4 * GB,
          memoryBytes: 14 * GB,
          quality: 55,
          decodeTokS: 52,
        }),
        option({
          library: "inkling-2-mini-q2-poly:UD-Q2_K_XL",
          name: "Inkling 2 Mini (UD-Q2_K_XL)",
          displayName: "Inkling 2 Mini",
          groupId: "inkling-2-mini",
          quant: "UD-Q2_K_XL",
          engine: "polystrata",
          engineDisplayName: "PolyStrata",
          fit: "gpu",
          quantFidelity: "ultra_compact",
          downloadBytes: 8 * GB,
          memoryBytes: 7 * GB,
          quality: 38,
          decodeTokS: 108,
        }),
      ],
    };

    const { push } = await openPage(welcome(polyModels), "welcome");
    // Step 1 Local model card previews model + PolyStrata.
    expect($("source-local-about").textContent).toBe(
      "Inkling 2 Mini · PolyStrata · On this computer",
    );

    open("local");
    // Step 2 shows clean displayName + Recommended + High-fidelity compact (never Near-lossless) + PolyStrata.
    expect($("local-model-name").textContent).toBe("Inkling 2 Mini");
    expect($("local-model-badges").hidden).toBe(false);
    expect(
      [...$("local-model-badges").querySelectorAll(".m-badge")].map(
        (el) => el.textContent,
      ),
    ).toEqual([
      "Recommended",
      "High-fidelity compact · GSQ-RCO-IQ3_S",
      "PolyStrata",
    ]);
    expect($("local-model-badges").textContent).not.toContain("Near-lossless");
    expect($("local-model-savings").textContent).toBe(
      "Saves 5.8 GB download · 5.1 GB VRAM vs UD-Q4_K_XL",
    );
    // Specs include Quality, Speed, and Context (128K).
    expect($("local-facts").dataset.cols).toBe("3");
    expect(
      [...document.querySelectorAll("#local-facts > div")].map(
        (cell) => cell.querySelector("span")!.textContent,
      ),
    ).toEqual(["Quality", "Speed · est.", "Context"]);
    expect($("local-model-context").textContent).toBe("128K");
    // Hybrid VRAM + System RAM split bars instead of plotting VRAM against System RAM.
    expect($("local-model-memory").dataset.memoryMode).toBe("hybrid");
    expect($("local-model-mem-label").textContent).toBe("VRAM");
    expect($("local-model-mem").textContent).toBe("8.9 GB of 16 GB");
    expect($("local-model-ram").hidden).toBe(false);
    expect($("local-model-ram-mem").textContent).toBe("1.2 GB of 32 GB");

    // Step 2 Change picker groups siblings by groupId and differentiates ultra_compact from Sonnet 4.6.
    $("model-change").click();
    const groups = document.querySelectorAll("#model-list .mgroup");
    expect(groups).toHaveLength(1);
    expect(groups[0]!.getAttribute("data-group")).toBe("inkling-2-mini");
    expect(groups[0]!.querySelector(".mgroup-title")!.textContent).toBe(
      "Inkling 2 Mini",
    );
    expect(groups[0]!.querySelector(".mgroup-count")!.textContent).toBe(
      "3 builds",
    );
    const polyRow = rowFor("inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S");
    expect(
      [...polyRow.querySelectorAll(".mc")].map((c) => c.textContent),
    ).toEqual(["10.6 GB", "PolyStrata", "Best fit", "High-fidelity compact"]);
    expect(
      [...polyRow.querySelectorAll(".meter em")].map((c) => c.textContent),
    ).toEqual(["≈ Sonnet 4.6", "~96 tok/s"]);
    const q2Row = rowFor("inkling-2-mini-q2-poly:UD-Q2_K_XL");
    expect(q2Row.querySelector(".meter em")!.textContent).toBe("Capable");

    // Step 3 names PolyStrata while downloading the inference engine.
    const installing = state("installing");
    push({
      ...installing,
      localServer: {
        ...installing.localServer,
        localModels: polyModels,
        transfer: {
          label: "Downloading inference engine",
          subject: "engine",
          completed: 50 * 1024 ** 2,
          total: 200 * 1024 ** 2,
        },
      },
    });
    expect($("installing-step").textContent).toBe(
      "Downloading PolyStrata engine",
    );

    // Chinese locale verifies translated badges, savings, hybrid labels, and engine download line.
    const { push: pushZh } = await openPage(
      welcome(polyModels),
      "welcome",
      "zh-CN",
    );
    expect($("source-local-about").textContent).toBe(
      zhCN.setup.sourceLocalAboutModelEngine
        .replace("{model}", "Inkling 2 Mini")
        .replace("{engine}", "PolyStrata"),
    );
    open("local");
    expect($("local-model-badges").textContent).toContain(
      zhCN.setup.quantFidelityHighFidelityCompact,
    );
    expect($("local-model-mem-label").textContent).toBe(zhCN.setup.memoryVram);
    pushZh({
      ...installing,
      localServer: {
        ...installing.localServer,
        localModels: polyModels,
        transfer: {
          label: "Downloading inference engine",
          subject: "engine",
          completed: 50 * 1024 ** 2,
          total: 200 * 1024 ** 2,
        },
      },
    });
    expect($("installing-step").textContent).toBe(
      zhCN.setup.stepEngineNamed.replace("{engine}", "PolyStrata"),
    );
  });

  it("omits download savings when baselineComparison saves VRAM or memory only", async () => {
    const baseOption = option({
      library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      name: "Inkling 2 Mini (UD-Q4_K_XL)",
      displayName: "Inkling 2 Mini",
      groupId: "inkling-2-mini",
      quant: "UD-Q4_K_XL",
      engine: "polystrata",
      engineDisplayName: "PolyStrata",
      fit: "gpu",
      offloadMode: "hybrid_gpu_ram",
      baselineComparison: {
        referenceQuant: "UD-Q4_K_XL",
        downloadSavedBytes: 0,
        memorySavedBytes: 4 * GB,
        contextDeltaTokens: 0,
      },
      downloadBytes: 16 * GB,
      memoryBytes: 10 * GB,
      fits: true,
      recommended: true,
    });
    const vramOnlyModels: SetupLocalModelsCheck = {
      ...capable,
      model: {
        name: "Inkling 2 Mini (UD-Q4_K_XL)",
        library: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
        downloadBytes: 16 * GB,
        diskBytes: 18 * GB,
        memoryBytes: 10 * GB,
      },
      models: [baseOption],
    };

    await openPage(welcome(vramOnlyModels), "welcome");
    open("local");
    expect($("local-model-savings").hidden).toBe(false);
    expect($("local-model-savings").textContent).toBe(
      "Saves 4.0 GB VRAM vs UD-Q4_K_XL",
    );

    const unifiedOnlyModels: SetupLocalModelsCheck = {
      ...vramOnlyModels,
      models: [
        {
          ...baseOption,
          fit: "unified",
          offloadMode: "unified",
        },
      ],
    };
    await openPage(welcome(unifiedOnlyModels), "welcome");
    open("local");
    expect($("local-model-savings").textContent).toBe(
      "Saves 4.0 GB memory vs UD-Q4_K_XL",
    );

    await openPage(welcome(vramOnlyModels), "welcome", "zh-CN");
    open("local");
    expect($("local-model-savings").textContent).toBe(
      zhCN.setup.baselineSavingsVramOnly
        .replace("{memory}", "4.0 GB")
        .replace("{reference}", "UD-Q4_K_XL"),
    );

    await openPage(welcome(unifiedOnlyModels), "welcome", "zh-CN");
    open("local");
    expect($("local-model-savings").textContent).toBe(
      zhCN.setup.baselineSavingsMemoryOnly
        .replace("{memory}", "4.0 GB")
        .replace("{reference}", "UD-Q4_K_XL"),
    );
  });

  it("accounts for hardware-reserved host RAM tiers and shows GPU/VRAM reasons accurately", async () => {
    const WIN_64GB_RESERVED = 68_090_331_136; // 63.41 GiB
    const WIN_24GB_RESERVED = Math.round(23.41 * GB);
    const WIN_32GB_RESERVED = Math.round(31.4 * GB);
    const WIN_48GB_RESERVED = Math.round(47.4 * GB);
    const WIN_16GB_RESERVED = Math.round(15.4 * GB);

    const rtx4070Host = (
      totalMemoryBytes: number,
      extraModels: SetupModelOption[],
    ): SetupLocalModelsCheck => ({
      ...listed,
      memoryBytes: totalMemoryBytes,
      totalMemoryBytes,
      availableMemoryBytes: Math.round(totalMemoryBytes * 0.7),
      gpu: "NVIDIA GeForce RTX 4070 Laptop GPU",
      gpuTotalMemoryBytes: 8 * GB,
      gpuFreeMemoryBytes: 7 * GB,
      model: {
        name: "Spark X2.6 4B (Q4_K_M)",
        library: "spark-x2.6-4b-q4km:Q4_K_M",
        downloadBytes: 3 * GB,
        diskBytes: 4 * GB,
        memoryBytes: 4 * GB,
      },
      models: [
        option({
          library: "spark-x2.6-4b-q4km:Q4_K_M",
          name: "Spark X2.6 4B (Q4_K_M)",
          quant: "Q4_K_M",
          fit: "gpu",
          downloadBytes: 3 * GB,
          memoryBytes: 4 * GB,
          fits: true,
          recommended: true,
        }),
        ...extraModels,
      ],
    });

    const unavailableRows: SetupModelOption[] = [
      option({
        library: "vram-borderline:Q4_K_M",
        name: "VRAM Borderline (Q4_K_M)",
        fits: false,
        tooLarge: true,
        unavailableCode: "MEMORY_INSUFFICIENT",
        memoryKind: "vram",
        needsMemoryBytes: Math.round(7.6 * GB),
        memoryBytes: Math.round(7.6 * GB),
      }),
      option({
        library: "vram-12:Q4_K_M",
        name: "VRAM 12 (Q4_K_M)",
        fits: false,
        tooLarge: true,
        unavailableCode: "MEMORY_INSUFFICIENT",
        memoryKind: "vram",
        needsMemoryBytes: Math.round(11.4 * GB),
        memoryBytes: Math.round(11.4 * GB),
      }),
      option({
        library: "vram-24:Q4_K_M",
        name: "VRAM 24 (Q4_K_M)",
        fits: false,
        tooLarge: true,
        unavailableCode: "MEMORY_INSUFFICIENT",
        memoryKind: "vram",
        needsMemoryBytes: Math.round(21.4 * GB),
        memoryBytes: Math.round(21.4 * GB),
      }),
      option({
        library: "vram-free-now:Q4_K_M",
        name: "VRAM Free Now (Q4_K_M)",
        fits: false,
        unavailableCode: "MEMORY_INSUFFICIENT",
        memoryKind: "vram",
        needsMemoryBytes: Math.round(6.5 * GB),
        memoryBytes: Math.round(6.5 * GB),
      }),
      option({
        library: "ram-too-large:Q4_K_M",
        name: "RAM Too Large (Q4_K_M)",
        fits: false,
        tooLarge: true,
        unavailableCode: "MEMORY_INSUFFICIENT",
        memoryKind: "ram",
        needsMemoryBytes: 44 * GB,
        memoryBytes: 44 * GB,
      }),
      option({
        library: "gpu-unsupported:Q4_K_M",
        name: "GPU Unsupported (Q4_K_M)",
        fits: false,
        tooLarge: true,
        unavailableCode: "GPU_UNSUPPORTED",
        memoryBytes: 18 * GB,
      }),
      option({
        library: "driver-old:Q4_K_M",
        name: "Driver Old (Q4_K_M)",
        fits: false,
        tooLarge: true,
        unavailableCode: "DRIVER_UPDATE_REQUIRED",
        memoryBytes: 10 * GB,
      }),
      option({
        library: "disk-low:Q4_K_M",
        name: "Disk Low (Q4_K_M)",
        fits: false,
        tooLarge: true,
        unavailableCode: "DISK_INSUFFICIENT",
        needsMemoryBytes: Math.round(24.2 * GB),
        memoryBytes: 10 * GB,
      }),
      option({
        library: "disk-low-generic:Q4_K_M",
        name: "Disk Low Generic (Q4_K_M)",
        fits: false,
        tooLarge: true,
        unavailableCode: "DISK_INSUFFICIENT",
        memoryBytes: 10 * GB,
      }),
    ];

    // 63.41 GiB (64 GB PC with ~600 MiB iGPU reservation) matches exact 64.00 GiB
    // and never misreports "Needs 64 GB of memory".
    for (const hostTotal of [WIN_64GB_RESERVED, 64 * GB]) {
      await openPage(
        {
          ...welcome(rtx4070Host(hostTotal, unavailableRows)),
          platform: "win32" as const,
        },
        "welcome",
      );
      open("local");
      expect($("model-change").hidden).toBe(false);
      expect(button("model-change").disabled).toBe(false);
      $("model-change").click();
      expect($("model-sheet").hidden).toBe(false);
      expect(
        rowFor("vram-borderline:Q4_K_M").querySelector(".needs")!.textContent,
      ).toBe("Needs 12 GB of GPU memory");
      expect(
        rowFor("vram-12:Q4_K_M").querySelector(".needs")!.textContent,
      ).toBe("Needs 12 GB of GPU memory");
      expect(
        rowFor("vram-24:Q4_K_M").querySelector(".needs")!.textContent,
      ).toBe("Needs 24 GB of GPU memory");
      expect(
        rowFor("vram-free-now:Q4_K_M").querySelector(".needs")!.textContent,
      ).toBe("Needs more free GPU memory now");
      expect(
        rowFor("ram-too-large:Q4_K_M").querySelector(".needs")!.textContent,
      ).toBe("Needs 96 GB of memory");
      expect(
        rowFor("gpu-unsupported:Q4_K_M").querySelector(".needs")!.textContent,
      ).toBe("NVIDIA GPU or Apple Silicon required");
      expect(
        rowFor("driver-old:Q4_K_M").querySelector(".needs")!.textContent,
      ).toBe("NVIDIA driver update required");
      expect(
        rowFor("disk-low:Q4_K_M").querySelector(".needs")!.textContent,
      ).toBe("Needs 25 GB of disk space");
      expect(
        rowFor("disk-low-generic:Q4_K_M").querySelector(".needs")!.textContent,
      ).toBe("Not enough disk space");
    }

    // Chinese locale verifies translated GPU/VRAM/RAM copy on 63.41 GiB Windows host.
    await openPage(
      {
        ...welcome(rtx4070Host(WIN_64GB_RESERVED, unavailableRows)),
        platform: "win32" as const,
      },
      "welcome",
      "zh-CN",
    );
    open("local");
    $("model-change").click();
    expect(rowFor("vram-12:Q4_K_M").querySelector(".needs")!.textContent).toBe(
      zhCN.setup.needsGpuMemory.replace("{size}", "12"),
    );
    expect(rowFor("vram-24:Q4_K_M").querySelector(".needs")!.textContent).toBe(
      zhCN.setup.needsGpuMemory.replace("{size}", "24"),
    );
    expect(
      rowFor("vram-free-now:Q4_K_M").querySelector(".needs")!.textContent,
    ).toBe(zhCN.setup.needsFreeGpuMemory);
    expect(
      rowFor("ram-too-large:Q4_K_M").querySelector(".needs")!.textContent,
    ).toBe(zhCN.setup.needsComputer.replace("{size}", "96"));
    expect(
      rowFor("gpu-unsupported:Q4_K_M").querySelector(".needs")!.textContent,
    ).toBe(zhCN.setup.needsGpuUnsupported);
    expect(
      rowFor("disk-low-generic:Q4_K_M").querySelector(".needs")!.textContent,
    ).toBe(zhCN.setup.needsMoreDiskSpace);

    // Reserved-RAM tier tolerance across 16 / 24 / 32 / 48 GB machines (and exact 32 GB
    // does not over-snap to 36 GB).
    const tierCases: Array<[number, number, string]> = [
      [WIN_16GB_RESERVED, 11 * GB, "Needs 24 GB of memory"],
      [WIN_24GB_RESERVED, 16 * GB, "Needs 32 GB of memory"],
      [24 * GB, 16 * GB, "Needs 32 GB of memory"],
      [WIN_32GB_RESERVED, 22 * GB, "Needs 36 GB of memory"],
      [32 * GB, 22 * GB, "Needs 36 GB of memory"],
      [WIN_48GB_RESERVED, 34 * GB, "Needs 64 GB of memory"],
    ];
    for (const [hostTotal, needBytes, expectedText] of tierCases) {
      await openPage(
        {
          ...welcome(
            rtx4070Host(hostTotal, [
              option({
                library: "ram-check:Q4_K_M",
                name: "RAM Check (Q4_K_M)",
                fits: false,
                tooLarge: true,
                unavailableCode: "MEMORY_INSUFFICIENT",
                memoryKind: "ram",
                needsMemoryBytes: needBytes,
                memoryBytes: needBytes,
              }),
            ]),
          ),
          platform: "win32" as const,
        },
        "welcome",
      );
      open("local");
      $("model-change").click();
      expect(
        rowFor("ram-check:Q4_K_M").querySelector(".needs")!.textContent,
      ).toBe(expectedText);
    }
  });

  it("hides and disables Change and closes an open model sheet when inspection resolves ineligible", async () => {
    const WIN_64GB_RESERVED = 68_090_331_136;
    const unfittingCatalog: SetupModelOption[] = [
      option({
        library: "inkling-2-mini:UD-Q4_K_M",
        name: "Inkling 2 Mini (UD-Q4_K_M)",
        fits: false,
        tooLarge: true,
        unavailableCode: "GPU_UNSUPPORTED",
        memoryBytes: 18 * GB,
      }),
      option({
        library: "spark-x2.6-4b-q4km:Q4_K_M",
        name: "Spark X2.6 4B (Q4_K_M)",
        fits: false,
        tooLarge: true,
        unavailableCode: "GPU_UNSUPPORTED",
        memoryBytes: 5 * GB,
      }),
      option({
        library: "qwen3.6-35b-a3b:UD-Q4_K_M",
        name: "Qwen3.6 35B-A3B (UD-Q4_K_M)",
        fits: false,
        tooLarge: true,
        unavailableCode: "GPU_UNSUPPORTED",
        memoryBytes: 25 * GB,
      }),
    ];

    // 1. Race: user enters Step 2 while inspection is pending, then inspection resolves
    //    eligible: false with multiple unfitting models.
    const { push } = await openPage(
      { ...welcome({ state: "checking" }), platform: "win32" as const },
      "welcome",
    );
    open("local");
    expect(stage()).toBe("settings");
    expect(button("model-change").disabled).toBe(true);

    push({
      ...welcome({
        state: "checked",
        eligible: false,
        memoryBytes: WIN_64GB_RESERVED,
        totalMemoryBytes: WIN_64GB_RESERVED,
        diskFreeBytes: 300 * GB,
        reasons: [reason({ code: "gpu-unsupported", gpuVendor: "intel" })],
        recommendation: "codex",
        models: unfittingCatalog,
      }),
      platform: "win32" as const,
    });
    expect($("model-change").hidden).toBe(true);
    expect(button("model-change").disabled).toBe(true);
    expect(button("settings-continue").disabled).toBe(true);
    expect($("local-model-name").textContent).toBe("Not available here");
    expect($("local-model-why").textContent).toContain("Intel GPUs");
    $("model-change").click();
    expect($("model-sheet").hidden).toBe(true);

    // 2. If the model sheet was already open on an eligible host and a later update
    //    turns local models ineligible (or zero models fit), the sheet closes and
    //    Change hides/disables automatically.
    const { push: pushLive } = await openPage(onMac(), "welcome");
    open("local");
    $("model-change").click();
    expect($("model-sheet").hidden).toBe(false);
    expect($("model-change").getAttribute("aria-expanded")).toBe("true");

    pushLive(
      welcome({
        state: "checked",
        eligible: false,
        memoryBytes: WIN_64GB_RESERVED,
        totalMemoryBytes: WIN_64GB_RESERVED,
        diskFreeBytes: 300 * GB,
        reasons: [reason({ code: "plan-unavailable" })],
        recommendation: "codex",
        models: unfittingCatalog,
      }),
    );
    expect($("model-sheet").hidden).toBe(true);
    expect($("model-change").getAttribute("aria-expanded")).toBe("false");
    expect($("model-change").hidden).toBe(true);
    expect(button("model-change").disabled).toBe(true);
  });
});

describe("setup page local model plan", () => {
  it("names the model on step 2, and no badge or link", async () => {
    await openPage(
      welcome({
        ...capable,
        model: {
          name: "inkling-2-mini:Q4_K_M",
          downloadBytes: 15 * GB,
          diskBytes: 18 * GB,
          memoryBytes: 22 * GB,
        },
      }),
      "welcome",
    );
    expect(card("local").getAttribute("aria-checked")).toBe("true");
    expect($("source-local-about").textContent).toBe(
      "Running AI models on this device",
    );
    $("source-continue").click();
    expect($("local-model-name").textContent).toBe("inkling-2-mini:Q4_K_M");
    expect(
      document.querySelector(".featured-pill, .spotlight-link"),
    ).toBeNull();
  });

  it("does not offer a held Inkling 2 Mini", async () => {
    await openPage(
      welcome({
        ...held,
        model: {
          name: "inkling-2-mini:UD-Q4_K_M",
          downloadBytes: 15 * GB,
          diskBytes: 18 * GB,
          memoryBytes: 22 * GB,
        },
      }),
      "welcome",
    );
    expect(card("local").disabled).toBe(true);
    expect(card("subscription").getAttribute("aria-checked")).toBe("true");
  });

  it("offers one-click driver installation and renders live progress on Windows Setup", async () => {
    const driverBlocked: SetupLocalModelsCheck = {
      state: "checked",
      eligible: false,
      blockedNow: true,
      memoryBytes: 32 * GB,
      diskFreeBytes: 200 * GB,
      gpu: "NVIDIA GeForce RTX 5060",
      recommendation: "codex",
      reasons: [
        {
          code: "cuda-driver-update-required",
          detectedCudaVersion: "12.8",
          requiredCudaVersion: "13.0",
          driverVersion: "572.83",
        },
      ],
    };
    const base = {
      ...welcome(driverBlocked),
      platform: "win32" as const,
      driverUpdate: {
        nvidiaApp: "nvidia_app" as const,
        directInstallSupported: true,
        installState: { phase: "idle" as const },
      },
    };
    const { run, push } = await openPage(base, "welcome");

    expect($("local-driver-install").hidden).toBe(false);
    expect($("local-driver-install").textContent).toBe("Install driver update");
    $("local-driver-install").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "driver.start-install",
        requiredCuda: "13.0",
      }),
    );

    push({
      ...base,
      driverUpdate: {
        ...base.driverUpdate,
        installState: {
          phase: "downloading",
          version: "621.24",
          completedBytes: 512 * 1024 ** 2,
          totalBytes: 1024 * 1024 ** 2,
        },
      },
    });
    expect($("local-driver-status").hidden).toBe(false);
    expect($("local-driver-status").textContent).toContain(
      "Downloading NVIDIA driver 621.24",
    );
    expect(($("local-driver-install") as HTMLButtonElement).disabled).toBe(
      true,
    );

    push({
      ...base,
      driverUpdate: {
        ...base.driverUpdate,
        installState: {
          phase: "reboot_required",
          version: "621.24",
        },
      },
    });
    expect($("local-driver-status").textContent).toContain(
      "NVIDIA driver 621.24 installed. Restart Windows to finish",
    );
  });

  it("marks detected runtimes on the runtime sign-in switcher", async () => {
    const detectedCheck: SetupLocalModelsCheck = {
      ...small,
      recommendation: "claude",
      runtimes: [
        {
          runtime: "claude",
          installed: true,
          authenticated: true,
          ready: true,
        },
        {
          runtime: "codex",
          installed: false,
          authenticated: false,
          ready: false,
        },
        { runtime: "pi", installed: true, authenticated: true, ready: true },
      ],
    };
    const base = state("installing");
    await openPage({
      ...base,
      localServer: {
        ...base.localServer,
        localModels: detectedCheck,
        steps: ["prepare", "services", "signin", "connect", "agents"],
        step: "signin",
        signIn: { runtime: "claude", state: "required" },
      },
    });
    const switcher = (value: string) =>
      document.querySelector<HTMLButtonElement>(`[data-switch="${value}"]`);
    expect(switcher("claude")?.dataset.detected).toBe("true");
    expect(switcher("codex")?.dataset.detected).toBe("false");
    expect(switcher("pi")).toBeNull();
  });
});

describe("setup page install location and free space", () => {
  const fill = (text: string, values: Record<string, string>) =>
    text.replace(/\{(\w+)\}/gu, (_, name: string) => values[name]!);
  const withLocation = (
    localModels: SetupLocalModelsCheck,
    location: SetupState["localServer"]["location"],
  ): SetupState => welcome(localModels, { location });
  const type = (id: string, value: string) => {
    const input = $(id) as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  const roomy = {
    path: "~/.linger",
    custom: false,
    freeBytes: 80 * GB,
    minFreeBytes: 6 * GB,
  };

  const calm = () => {
    expect($("location-row").hidden).toBe(false);
    expect($("location-row").dataset.warn).toBe("false");
    expect($("location-sub").hidden).toBe(true);
    expect($("location-change").hidden).toBe(false);
  };

  it("shows where Linger installs for every source, quietly while the disk has room", async () => {
    for (const value of ["local", "byok", "subscription"]) {
      await openPage(withLocation(capable, roomy), "welcome");
      open(value);
      calm();
      expect($("location-path").textContent).toBe("~/.linger");
      expect($("location-path").title).toBe("~/.linger");
      // The default needs no Reset.
      expect($("location-reset").hidden).toBe(true);
    }

    const { run, push } = await openPage(
      withLocation(capable, roomy),
      "welcome",
    );
    open("local");
    expect(button("local-install").disabled).toBe(false);
    push(
      withLocation(capable, {
        path: "/Volumes/Data/Linger",
        custom: true,
        freeBytes: 120 * GB,
        minFreeBytes: 6 * GB,
      }),
    );
    calm();
    expect($("location-path").textContent).toBe("/Volumes/Data/Linger");
    expect($("location-reset").hidden).toBe(false);
    expect(button("local-install").disabled).toBe(false);
    expect(run).not.toHaveBeenCalledWith({ op: "local.location.pick" });
    $("location-change").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.location.pick" }),
    );
  });

  it("shortens a long Windows path in the middle and keeps all of it in the tooltip", async () => {
    const long =
      "D:\\Users\\someone.with.a.long.name\\AppData\\Local\\Programs\\Linger Workspace\\data";
    await openPage(
      {
        ...withLocation(small, {
          path: long,
          custom: true,
          freeBytes: 200 * GB,
          minFreeBytes: 6 * GB,
        }),
        platform: "win32",
      },
      "welcome",
    );
    open("byok");
    calm();
    const shown = $("location-path").textContent;
    expect(shown.length).toBeLessThan(long.length);
    expect(shown).toContain("…");
    expect(shown.startsWith("D:\\Users\\")).toBe(true);
    expect(shown.endsWith("\\data")).toBe(true);
    expect($("location-path").title).toBe(long);
    expect($("location-reset").hidden).toBe(false);
  });

  it("warns and holds Install when the disk is below what the services need, in EN and zh-CN", async () => {
    const low = {
      path: "C:\\Users\\demo\\.linger",
      custom: false,
      freeBytes: 3 * GB,
      minFreeBytes: 6 * GB,
    };
    const { run } = await openPage(withLocation(small, low), "welcome");
    open("byok");
    expect($("location-row").hidden).toBe(false);
    expect($("location-row").dataset.warn).toBe("true");
    expect($("location-path").textContent).toBe("C:\\Users\\demo\\.linger");
    expect($("location-sub").textContent).toBe(
      "Needs 6 GB free; this disk has 3 GB.",
    );
    type("byok-url", "https://api.example.com");
    type("byok-key", "sk-test");
    type("byok-model", "claude-sonnet-4-6");
    expect(button("local-install").disabled).toBe(true);
    expect($("location-reset").hidden).toBe(true);
    $("location-change").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.location.pick" }),
    );

    await openPage(withLocation(small, low), "welcome", "zh-CN");
    open("byok");
    expect($("location-sub").textContent).toBe(
      fill(zhCN.setup.locationSpaceLow, { needed: "6", free: "3" }),
    );
  });

  it("counts the picked local model's disk only while the local model is the source", async () => {
    const roomForServices = {
      path: "~/.linger",
      custom: false,
      freeBytes: 10 * GB,
      minFreeBytes: 6 * GB,
    };
    await openPage(withLocation(capable, roomForServices), "welcome");
    open("local");
    // 10 GB covers the 6 GB the services need, not 6 + 8 for the model.
    expect($("location-row").hidden).toBe(false);
    expect($("location-sub").textContent).toBe(
      "Needs 14 GB free; this disk has 10 GB.",
    );
    expect(button("local-install").disabled).toBe(true);

    await openPage(withLocation(capable, roomForServices), "welcome");
    open("byok");
    calm();
    type("byok-url", "https://api.example.com");
    type("byok-key", "sk-test");
    type("byok-model", "claude-sonnet-4-6");
    expect(button("local-install").disabled).toBe(false);
  });

  it("puts the folder's error first and shows the folder it refused, with Reset", async () => {
    const errorMessage =
      "LingerX can't write to this folder. Choose another one.";
    const { run, push } = await openPage(
      withLocation(capable, {
        ...roomy,
        freeBytes: 2 * GB,
        error: errorMessage,
        rejectedPath: "/Volumes/ReadOnly/Linger",
      }),
      "welcome",
    );
    open("local");
    expect($("location-row").hidden).toBe(false);
    // Beside Reset the path is shortened in the middle; the tooltip has it all.
    expect($("location-path").textContent).toBe("/Volumes/…dOnly/Linger");
    expect($("location-path").title).toBe("/Volumes/ReadOnly/Linger");
    expect($("location-sub").textContent).toBe(
      "LingerX can't write to this folder. Choose another one.",
    );
    expect($("location-reset").hidden).toBe(false);
    expect($("location-reset").textContent).toBe("Reset");
    expect(button("local-install").disabled).toBe(true);
    $("location-reset").click();
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "local.location.reset" }),
    );

    push(withLocation(capable, roomy));
    calm();
    expect($("location-path").textContent).toBe("~/.linger");
    expect($("location-reset").hidden).toBe(true);
    expect(button("local-install").disabled).toBe(false);
  });

  it("names Reset in Chinese for a custom folder without room", async () => {
    await openPage(
      withLocation(small, {
        path: "/Volumes/Data/Linger",
        custom: true,
        freeBytes: 0,
        minFreeBytes: 6 * GB,
      }),
      "welcome",
      "zh-CN",
    );
    open("byok");
    expect($("location-row").hidden).toBe(false);
    expect($("location-reset").hidden).toBe(false);
    expect($("location-reset").textContent).toBe(zhCN.setup.resetLocation);
    expect($("location-sub").textContent).toBe(
      fill(zhCN.setup.locationSpaceLow, { needed: "6", free: "0" }),
    );
  });

  it("handles snapshots without freeBytes or minFreeBytes", async () => {
    await openPage(
      withLocation(capable, { path: "~/.linger", custom: false }),
      "welcome",
    );
    open("local");
    calm();
    expect(button("local-install").disabled).toBe(false);
  });
});

describe("setup page layout guards", () => {
  const styleBlock = /<style>([\s\S]*?)<\/style>/u.exec(rawPage)?.[1] ?? "";

  it("exposes full model name, publisher, and legend text via title tooltips when truncated", async () => {
    const longName = "DeepSeek-R1-Distill-Qwen-32B-Instruct-Q4_K_M";
    const longPublisher = "DeepSeek AI / Hugging Face Community";
    const option: SetupModelOption = {
      library: "deepseek-r1-distill-qwen-32b-instruct:q4_k_m",
      name: longName,
      publisher: longPublisher,
      quant: "Q4_K_M",
      family: "deepseek",
      quality: 64,
      decodeTokS: 38.4,
      downloadBytes: 20 * GB,
      memoryBytes: 22 * GB,
      fits: true,
      recommended: true,
    };
    const { push } = await openPage(welcome({ state: "checking" }), "welcome");
    open("local");
    expect($("local-model-name").title).toBe("");
    expect($("local-model-sub").title).toBe("");

    push(
      welcome({
        state: "checked",
        eligible: true,
        memoryBytes: 24 * GB,
        totalMemoryBytes: 24 * GB,
        availableMemoryBytes: 18 * GB,
        diskFreeBytes: 100 * GB,
        recommendation: "local-models",
        model: {
          name: longName,
          library: option.library,
          downloadBytes: option.downloadBytes,
          diskBytes: 22 * GB,
          memoryBytes: option.memoryBytes,
        },
        models: [option],
      }),
    );

    expect($("local-model-name").textContent).toBe(longName);
    expect($("local-model-name").title).toBe(longName);
    expect($("local-model-sub").textContent).toBe(longPublisher);
    expect($("local-model-sub").title).toBe(longPublisher);
    expect($("local-model-key").textContent).toBe(longName);
    expect($("local-model-key").title).toBe(longName);
  });

  it("positions the source-card glider after driver actions update card heights", async () => {
    const driverHeld = welcome({
      state: "checked",
      eligible: false,
      blockedNow: true,
      memoryBytes: 24 * GB,
      diskFreeBytes: 100 * GB,
      gpu: "NVIDIA GeForce RTX 5090 Laptop GPU (24 GB VRAM)",
      reasons: [
        reason({
          code: "cuda-driver-update-required",
          detectedCudaVersion: "11.8",
          requiredCudaVersion: "12.8",
        }),
      ],
      recommendation: "codex",
    });
    const { push } = await openPage(
      { ...driverHeld, platform: "win32" },
      "welcome",
    );
    const subCard = card("subscription");
    Object.defineProperty(subCard, "offsetTop", {
      configurable: true,
      get: () => ($("local-plan-actions").hidden ? 228 : 188),
    });

    // Simulate transitioning from a clean check (actions hidden) to a driver-held
    // check (actions revealed in the same render pass).
    push(welcome(capable));
    expect($("local-plan-actions").hidden).toBe(true);
    push({
      ...driverHeld,
      platform: "win32",
      driverUpdate: {
        nvidiaApp: "none",
        directInstallSupported: true,
        installState: { phase: "idle" },
      },
    });

    expect($("local-plan-actions").hidden).toBe(false);
    expect($("glider").style.transform).toBe("translateY(188px)");
  });

  it("uses flow layout and responsive centering across wizard stages and modals", () => {
    resetSetupPage();
    // Stage uses centered flex flow rather than hardcoded 760px pixel offsets.
    expect(styleBlock).toMatch(
      /\.wz-stage\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*margin:\s*0 auto;/s,
    );
    expect(styleBlock).not.toMatch(/\.wz-stage\s*\{[^}]*left:\s*160px;/s);
    expect(styleBlock).not.toMatch(/\.sc-mark\s*\{[^}]*left:\s*320px;/s);
    expect(styleBlock).not.toMatch(/\.intro-mark\s*\{[^}]*left:\s*324px;/s);
    expect(styleBlock).not.toMatch(/\.agent\.a2\s*\{[^}]*left:\s*560px;/s);

    // Step 2 collapses the header mark and stretches .source-panel inside the
    // flex column .wz-body without duplicating the 3-branch :has() height rule.
    expect(styleBlock).toMatch(
      /\.wz-body\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/s,
    );
    expect(styleBlock).toMatch(
      /section\[data-stage="settings"\]:has\(\s*#location-row\[data-warn="true"\],\s*#subscription-row:not\(\[hidden\]\)\s+\.runtime-extra:not\(\[hidden\]\),\s*#local-row:not\(\[hidden\]\)\s+#local-model-why-row:not\(\[hidden\]\)\s*\)\s*\.wz-hd\s*\.slot\s*\{\s*display:\s*none;/s,
    );
    expect(styleBlock).toMatch(
      /\.source-panel:not\(\[hidden\]\)\s*\{[^}]*flex:\s*1;/s,
    );
    expect(styleBlock).not.toMatch(
      /\.source-panel:not\(\[hidden\]\)\s*\{[^}]*min-height:\s*(?:272|330)px;/s,
    );
    expect(styleBlock).toMatch(
      /\.source-panel\s*>\s*\.mcard\s*\{[^}]*flex:\s*1 0 auto;/s,
    );
    expect(styleBlock).toMatch(
      /#local-model-key\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s,
    );

    // Model picker sheet stays anchored to the viewport even if Step 2 scrolls.
    expect(styleBlock).toMatch(/\.msheet\s*\{[^}]*position:\s*fixed;/s);

    // Driver actions wrap inside the Local model card without shrinking Step 1
    // card heights to 84px or shifting .wz-stage on ordinary recheck states;
    // the sign-in modal scrolls on the overlay rather than clipping BYOK
    // combobox menus or Test toasts inside .sheet.
    expect(styleBlock).toMatch(
      /\.src-local-item\s+\.plan-actions\s*\{[^}]*flex-wrap:\s*wrap;/s,
    );
    expect(styleBlock).not.toMatch(/#local-plan-actions:not\(\[hidden\]\)/s);
    expect(styleBlock).not.toMatch(/height:\s*84px;/s);
    expect(styleBlock).toMatch(
      /section\[data-stage="choose"\]:has\(#local-driver-action:not\(\[hidden\]\)\)\s*\.wz-stage/s,
    );
    expect(styleBlock).toMatch(
      /\.signin-modal\s*\{[^}]*display:\s*flex;[^}]*padding:\s*16px;[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;/s,
    );
    expect(styleBlock).toMatch(
      /\.signin-modal\s+\.sheet\s*\{[^}]*width:\s*min\(340px,\s*100%\);[^}]*margin:\s*auto;/s,
    );
    expect(styleBlock).toMatch(
      /\.signin-modal\s+\.sheet:has\(\.signin-byok:not\(\[hidden\]\)\)\s*\{[^}]*width:\s*min\(448px,\s*100%\);/s,
    );
    expect(styleBlock).not.toMatch(
      /\.signin-modal\s+\.sheet\s*\{[^}]*(?:max-height:|overflow-x:|overflow-y:)/s,
    );
  });
});

describe("setup page dark mode, branding, and accessibility tokens", () => {
  it("renders crisp LingerX SVG brand mark without invert filter and defines Town Dark overrides for wizard and permissions", async () => {
    await openPage(state("idle"), "welcome");

    const brand = document.querySelector<HTMLElement>(".topbar .brand");
    expect(brand).not.toBeNull();
    expect(brand?.getAttribute("aria-label")).toBe("LingerX");
    expect(brand?.textContent?.trim()).toBe("LingerX");
    expect(brand?.querySelector("svg.brand-mark")).not.toBeNull();

    // Dark mode covers both :root and wizard look, avoids pre-ready white flash,
    // darkens .scene, and keeps folder chips and muted copy readable.
    expect(rawPage).not.toContain("filter: invert(1)");
    expect(rawPage).toContain(
      "body:not([data-ready]) {\n        background: var(--wizard-canvas);",
    );
    expect(rawPage).toContain(':root,\n        body[data-look="wizard"] {');
    expect(rawPage).toContain("--wizard-canvas: #07080a;");
    expect(rawPage).toContain("--surface: #121316;");
    expect(rawPage).toContain("--field: #191b20;");
    expect(rawPage).toContain("--chip-ink: #c7cad1;");
    expect(rawPage).toContain("color: var(--chip-ink);");
    expect(rawPage).toContain(
      "background: var(--surface);\n        box-shadow: var(--sh-agent);",
    );
  });
});

describe("setup page intent-triggered Pi prewarm", () => {
  const prewarmCalls = (run: ReturnType<typeof vi.fn>) =>
    run.mock.calls
      .map(([command]) => command as SetupCommand)
      .filter((command) => command.op === "local.pi.prewarm");

  it("never prewarms Pi on initial load, auto-advice, subscription selection, or Codex/Claude actions", async () => {
    const base = welcome(capable);
    const { run } = await openPage(
      {
        ...base,
        localServer: {
          ...base.localServer,
          runtimes: rows(
            { installed: false, signedIn: false, state: "idle" },
            { installed: true, signedIn: false, state: "idle" },
          ),
        },
      },
      "welcome",
    );

    // Auto-advice selected Local model on load, but user has not acted yet.
    expect(prewarmCalls(run)).toEqual([]);

    // Explicit Subscription flow + Codex/Claude install & sign-in must stay untouched.
    card("subscription").click();
    $("source-continue").click();
    expect(stage()).toBe("settings");
    inRow("claude", "[data-runtime-install]").click();
    inRow("codex", "[data-runtime-signin]").click();
    expect(prewarmCalls(run)).toEqual([]);
  });

  it("prewarms Pi once when clicking the BYOK card and deduplicates repeated clicks and Continue", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    expect(prewarmCalls(run)).toEqual([]);

    card("byok").click();
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);

    card("local").click();
    card("byok").click();
    $("source-continue").click();
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);
  });

  it("prewarms Pi when explicitly continuing into auto-advised Local model settings", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    expect(prewarmCalls(run)).toEqual([]);

    $("source-continue").click();
    expect(stage()).toBe("settings");
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "local" },
    ]);

    $("source-back").click();
    $("source-continue").click();
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "local" },
    ]);
  });

  it("prewarms Pi once when opening BYOK inside the runtime sign-in dialog", async () => {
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
    expect(prewarmCalls(run)).toEqual([]);

    $("runtime-signin-byok-toggle").click();
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);

    // Closing and reopening does not emit another prewarm command.
    $("runtime-signin-byok-toggle").click();
    $("runtime-signin-byok-toggle").click();
    expect(prewarmCalls(run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);
  });

  it("never prewarms Pi when traversing past BYOK with arrow keys to Subscription", async () => {
    const { run } = await openPage(welcome(capable), "welcome");
    expect(prewarmCalls(run)).toEqual([]);

    const keyDown = (element: HTMLElement, key: string) =>
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );

    // Start on auto-advised Local model and press ArrowDown twice: local -> byok -> subscription.
    keyDown(card("local"), "ArrowDown");
    expect(prewarmCalls(run)).toEqual([]);
    keyDown(card("byok"), "ArrowDown");
    expect(prewarmCalls(run)).toEqual([]);

    // Continuing into Subscription still never prewarms Pi.
    $("source-continue").click();
    expect(stage()).toBe("settings");
    expect(prewarmCalls(run)).toEqual([]);
  });

  it("prewarms Pi once when arrow-keying to BYOK and committing with Enter or Continue", async () => {
    const keyDown = (element: HTMLElement, key: string) =>
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );

    // Commit with Enter on BYOK.
    const enterFlow = await openPage(welcome(capable), "welcome");
    keyDown(card("local"), "ArrowDown");
    expect(prewarmCalls(enterFlow.run)).toEqual([]);
    keyDown(card("byok"), "Enter");
    expect(stage()).toBe("settings");
    expect(prewarmCalls(enterFlow.run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);

    // Commit with Continue button after arrow-keying to BYOK.
    const continueFlow = await openPage(welcome(capable), "welcome");
    keyDown(card("local"), "ArrowDown");
    expect(prewarmCalls(continueFlow.run)).toEqual([]);
    $("source-continue").click();
    expect(stage()).toBe("settings");
    expect(prewarmCalls(continueFlow.run)).toEqual([
      { op: "local.pi.prewarm", source: "byok" },
    ]);
  });

  it("localizes rejected install folder errors under zh-CN and wraps wizard BYOK error text", async () => {
    const base = welcome(capable, {
      location: {
        path: "~/.simplexai",
        custom: false,
        error: "LingerX can't write to this folder. Choose another one.",
        errorDetail: { code: "not_writable" },
        rejectedPath: "/readonly/linger",
      },
    });
    const page = await openPage(base, "welcome", "zh-CN");
    expect($("location-sub").textContent).toBe(zhCN.setup.locationNotWritable);

    page.push(
      welcome(capable, {
        location: {
          path: "~/.simplexai",
          custom: false,
          error: "Needs 15 GB free; this disk has 4 GB.",
          errorDetail: { code: "space_low", neededGb: 15, freeGb: 4 },
          rejectedPath: "/small/linger",
        },
      }),
    );
    expect($("location-sub").textContent).toBe(
      zhCN.setup.locationSpaceLow
        .replace("{needed}", "15")
        .replace("{free}", "4"),
    );

    const byokRule =
      /body\[data-look="wizard"\]\s+\.fld\s+\.byok-status\s*\{([^}]*)\}/.exec(
        rawPage,
      )?.[1];
    expect(byokRule).toBeDefined();
    expect(byokRule).toContain("white-space: normal");
    expect(byokRule).toContain("overflow-wrap: anywhere");
    expect(byokRule).not.toContain("white-space: nowrap");
    const badFieldRule = /\.fld\[data-bad="true"\]\s*\{([^}]*)\}/.exec(
      rawPage,
    )?.[1];
    expect(badFieldRule).toBeDefined();
    expect(badFieldRule).toContain("height: auto");
    expect(badFieldRule).toContain("min-height: 64px");
  });

  it("ignores ArrowDown and Enter in combobox inputs during CJK IME composition", async () => {
    const base = state("installing");
    await openPage(
      {
        ...base,
        localServer: {
          ...base.localServer,
          steps: ["prepare", "services", "signin", "connect", "agents"],
          step: "signin",
          signIn: { runtime: "claude", state: "required" },
        },
      },
      "installing",
      "zh-CN",
    );
    $("runtime-signin-byok-toggle").click();

    const input = document.getElementById(
      "signin-byok-model",
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    input.value = "  gpt-5  ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(input.getAttribute("aria-expanded")).toBe("false");

    // IME ArrowDown must not open the dropdown.
    const imeArrow = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    input.dispatchEvent(imeArrow);
    expect(imeArrow.defaultPrevented).toBe(false);
    expect(input.getAttribute("aria-expanded")).toBe("false");

    // Normal ArrowDown opens the dropdown.
    const normalArrow = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(normalArrow);
    expect(normalArrow.defaultPrevented).toBe(true);
    expect(input.getAttribute("aria-expanded")).toBe("true");

    // IME Enter (isComposing or legacy keyCode 229) must not commit or close the menu.
    const imeEnterComposing = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    input.dispatchEvent(imeEnterComposing);
    expect(imeEnterComposing.defaultPrevented).toBe(false);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.value).toBe("  gpt-5  ");

    const imeEnter229 = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(imeEnter229);
    expect(imeEnter229.defaultPrevented).toBe(false);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.value).toBe("  gpt-5  ");

    // Non-composing Enter commits (trims modelId) and closes the combobox menu.
    const normalEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(normalEnter);
    expect(normalEnter.defaultPrevented).toBe(true);
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.value).toBe("gpt-5");
  });

  it("hides the API key visibility toggle when the key input is empty and resets visibility when cleared", async () => {
    await openPage(welcome(capable), "welcome");
    open("byok");
    const keyInput = $("byok-key") as HTMLInputElement;
    const eyeBtn = $("byok-fields").querySelector(
      'button[aria-label="Show key"]',
    ) as HTMLButtonElement;
    expect(eyeBtn).not.toBeNull();
    expect(eyeBtn.hidden).toBe(true);
    expect(eyeBtn.disabled).toBe(true);
    expect(keyInput.type).toBe("password");

    const setKey = (value: string) => {
      keyInput.value = value;
      keyInput.dispatchEvent(new Event("input", { bubbles: true }));
    };

    setKey("sk-demo-key");
    expect(eyeBtn.hidden).toBe(false);
    expect(eyeBtn.disabled).toBe(false);
    expect(eyeBtn.dataset.icon).toBe("off");

    eyeBtn.click();
    expect(keyInput.type).toBe("text");
    expect(eyeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(eyeBtn.getAttribute("aria-label")).toBe("Hide key");
    expect(eyeBtn.dataset.icon).toBe("open");

    setKey("");
    expect(eyeBtn.hidden).toBe(true);
    expect(eyeBtn.disabled).toBe(true);
    expect(keyInput.type).toBe("password");
    expect(eyeBtn.getAttribute("aria-pressed")).toBe("false");
    expect(eyeBtn.getAttribute("aria-label")).toBe("Show key");
    expect(eyeBtn.dataset.icon).toBe("off");
  });

  it("discovers models manually and automatically, filters and picks via keyboard/mouse, and handles listing errors", async () => {
    const base = welcome(capable);
    const patchLocal = (
      patch: Partial<SetupState["localServer"]>,
    ): SetupState => ({
      ...base,
      localServer: { ...base.localServer, ...patch },
    });
    const { run } = await openPage(base, "welcome");
    open("byok");
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    run.mockImplementation(async (command: SetupCommand) => {
      if (command.op === "local.byok.models") {
        return patchLocal({
          byokModels: {
            state: "ready",
            url: "https://api.openai.com/v1/models",
            models: [
              { id: "gpt-5.4", name: "GPT-5.4", contextWindow: 128_000 },
              {
                id: "gpt-5-mini",
                name: "GPT-5 Mini",
                contextWindow: 128_000,
              },
              {
                id: "claude-sonnet-4-6",
                name: "Claude Sonnet 4.6",
                contextWindow: 200_000,
              },
            ],
          },
        });
      }
      return base;
    });

    fill("byok-url", "https://api.openai.com");
    fill("byok-key", "sk-list-test");
    // Blurring the API key field triggers automatic model discovery once.
    $("byok-key").dispatchEvent(new FocusEvent("blur"));
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith({
        op: "local.byok.models",
        byok: {
          baseUrl: "https://api.openai.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          apiKey: "sk-list-test",
        },
      }),
    );
    await vi.waitFor(() => expect($("byok-model-toggle").hidden).toBe(false));

    // Clicking refresh opens the portaled listbox with all models.
    button("byok-list").click();
    const menu = $("byok-model-menu");
    await vi.waitFor(() => expect(menu.hidden).toBe(false));
    expect(menu.parentElement).toBe(document.body);
    expect(menu.children).toHaveLength(3);
    expect(
      [...menu.querySelectorAll('[role="option"]')].map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(["gpt-5.4", "gpt-5-mini", "claude-sonnet-4-6"]);

    // Filtering narrows the options live.
    fill("byok-model", "mini");
    expect(menu.hidden).toBe(false);
    expect(
      [...menu.querySelectorAll('[role="option"]')].map(
        (el) => (el as HTMLElement).dataset.value,
      ),
    ).toEqual(["gpt-5-mini"]);

    // Escape closes the combobox without navigating back to step 1.
    const modelInput = $("byok-model") as HTMLInputElement;
    modelInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(menu.hidden).toBe(true);
    expect(
      document.querySelector<HTMLElement>('[data-step="welcome"]')?.dataset
        .stage,
    ).toBe("settings");
    expect($("byok-row").hidden).toBe(false);

    // ArrowDown reopens and highlights the first option; IME Enter is ignored, real Enter selects.
    modelInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    expect(menu.hidden).toBe(false);
    modelInput.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
      }),
    );
    expect(menu.hidden).toBe(false);
    modelInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(menu.hidden).toBe(true);
    expect(modelInput.value).toBe("gpt-5.4");

    // A listing failure shows a quiet note under the model row without blocking manual input.
    run.mockImplementation(async (command: SetupCommand) =>
      command.op === "local.byok.models"
        ? patchLocal({
            byokModels: {
              state: "failed",
              message: "Endpoint does not expose /models.",
            },
          })
        : base,
    );
    button("byok-list").click();
    await vi.waitFor(() => expect($("byok-model-note").hidden).toBe(false));
    expect($("byok-model-note").textContent).toBe("LingerX did not answer.");
    fill("byok-model", "custom-model-id");
    expect(button("byok-test").disabled).toBe(false);
    expect(button("local-install").disabled).toBe(false);
  });

  it("tests BYOK connection inline with success/failure states and clears stale status on edit", async () => {
    const base = welcome(capable);
    const patchLocal = (
      patch: Partial<SetupState["localServer"]>,
    ): SetupState => ({
      ...base,
      localServer: { ...base.localServer, ...patch },
    });
    const { run } = await openPage(base, "welcome");
    open("byok");
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const mockCheck = (
      fn: () => Promise<SetupState["localServer"]["byokCheck"]>,
    ) =>
      run.mockImplementation(async (command: SetupCommand) =>
        command.op === "local.byok.check"
          ? patchLocal({ byokCheck: await fn() })
          : base,
      );

    fill("byok-url", "https://api.openai.com/v1");
    fill("byok-key", "sk-good-key");
    fill("byok-model", "gpt-5.4");

    let resolveCheck!: (check: SetupState["localServer"]["byokCheck"]) => void;
    mockCheck(() => new Promise((resolve) => (resolveCheck = resolve)));

    button("byok-test").click();
    expect(button("byok-test").disabled).toBe(true);
    expect(button("byok-test").textContent).toBe("Testing…");
    expect(button("local-install").disabled).toBe(true);

    resolveCheck({
      state: "ready",
      protocol: "openai-chat",
      url: "https://api.openai.com/v1/chat/completions",
      modelId: "gpt-5.4",
      contextWindow: 131_072,
    });

    await vi.waitFor(() => expect($("byok-check-ok").hidden).toBe(false));
    expect($("byok-check-ok").textContent?.trim()).toBe("Connected");
    expect($("byok-status").hidden).toBe(true);
    expect(button("byok-test").disabled).toBe(false);
    expect(button("byok-test").textContent).toBe("Test");

    // Editing any field clears the previous Connected status.
    fill("byok-model", "gpt-5-mini");
    expect($("byok-check-ok").hidden).toBe(true);

    // Failed test highlights the matching field (key for BYOK_AUTH_FAILED).
    mockCheck(async () => ({
      state: "failed",
      code: "BYOK_AUTH_FAILED",
      message: "HTTP 401 Unauthorized",
    }));
    button("byok-test").click();
    await vi.waitFor(() => expect($("byok-status").hidden).toBe(false));
    expect($("byok-status").textContent).toBe("This API key was refused.");
    expect($("byok-key").closest(".fld")?.getAttribute("data-bad")).toBe(
      "true",
    );
    expect($("byok-check-ok").hidden).toBe(true);

    // Updating the key clears the error.
    fill("byok-key", "sk-new-key");
    expect($("byok-status").hidden).toBe(true);
    expect($("byok-key").closest(".fld")?.getAttribute("data-bad")).toBe(
      "false",
    );
  });

  it("ignores auto model-list failures when only base URL is entered, and shows errors on manual refresh or with API key", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    const open = (which: string) => {
      card(which).click();
      $("source-continue").click();
    };
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    open("byok");

    let nextModels: SetupState["localServer"]["byokModels"] = {
      state: "failed",
      message:
        "rejected the API key (HTTP 401): no API key was sent in Authorization header",
    };
    run.mockImplementation(async (command) => {
      if (command.op === "local.byok.models") {
        return {
          ...base,
          localServer: { ...base.localServer, byokModels: nextModels },
        };
      }
      return base;
    });

    // Only base URL entered (empty API key) -> auto fetch fails with 401 -> silent!
    fill("byok-url", "http://192.168.10.118:3425");
    $("byok-url").dispatchEvent(new FocusEvent("blur"));
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({ op: "local.byok.models" }),
      ),
    );
    await vi.waitFor(() => expect(button("byok-list").disabled).toBe(false));
    expect($("byok-model-note").hidden).toBe(true);
    expect($("byok-model-note").textContent).toBe("");

    // Manual refresh click without key -> error IS shown.
    button("byok-list").click();
    await vi.waitFor(() => expect($("byok-model-note").hidden).toBe(false));
    expect($("byok-model-note").textContent).toContain(
      "LingerX did not answer.",
    );

    // Typing into API key immediately clears the previous model list error.
    fill("byok-key", "sk-partial");
    expect($("byok-model-note").hidden).toBe(true);
    expect($("byok-model-note").textContent).toBe("");

    // Auto fetch with a key that still fails -> error IS shown.
    $("byok-key").dispatchEvent(new FocusEvent("blur"));
    await vi.waitFor(() => expect($("byok-model-note").hidden).toBe(false));
    expect($("byok-model-note").textContent).toContain(
      "LingerX did not answer.",
    );

    // Local endpoint with empty key that succeeds -> models populate normally.
    nextModels = {
      state: "ready",
      url: "http://127.0.0.1:11434/v1/models",
      models: [{ id: "qwen3:8b" }],
    };
    fill("byok-key", "");
    fill("byok-url", "http://127.0.0.1:11434");
    $("byok-url").dispatchEvent(new FocusEvent("blur"));
    await vi.waitFor(() => expect($("byok-model-toggle").hidden).toBe(false));
    expect($("byok-model-note").hidden).toBe(true);
  });

  it("walks through the profile step with letter avatar preview, preserves state, and submits profile on install", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");

    // Step 1 -> Step 2 (Local model)
    $("source-continue").click();
    expect(stage()).toBe("settings");
    expect($("settings-continue").hidden).toBe(false);
    expect($("local-install").hidden).toBe(true);
    expect($("profile-panel").hidden).toBe(true);

    // Step 2 -> Step 3 (Profile)
    $("settings-continue").click();
    expect(stage()).toBe("profile");
    expect($("step-label").textContent).toBe("Step 3 of 3");
    expect($("profile-panel").hidden).toBe(false);
    expect($("source-panel").hidden).toBe(true);
    expect($("source-back").hidden).toBe(false);
    expect($("settings-continue").hidden).toBe(true);
    expect($("local-install").hidden).toBe(false);

    // Custom avatar picker/upload are removed; letter-avatar preview follows the product's initials logic.
    expect($("profile-avatars")).toBeNull();
    expect($("profile-upload")).toBeNull();
    const preview = $("profile-avatar-preview");
    expect(preview.textContent).toBe("?");

    // Auto-focuses name input on entering profile and keeps Install disabled until non-empty.
    const nameInput = $("profile-name") as HTMLInputElement;
    expect(document.activeElement).toBe(nameInput);
    expect(nameInput.placeholder).toBe("Enter your name");
    expect(button("local-install").disabled).toBe(true);

    // Whitespace-only name still keeps Install disabled and blocks Enter submit.
    nameInput.value = "   ";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(button("local-install").disabled).toBe(true);
    expect(preview.textContent).toBe("?");
    nameInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(installed(run)).toHaveLength(0);

    // Enter a display name enables Install and updates the letter-avatar initials.
    nameInput.value = "Alex Rivera";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(button("local-install").disabled).toBe(false);
    expect(preview.textContent).toBe("AR");

    // Going back to settings and returning to profile preserves name & letter preview.
    $("source-back").click();
    expect(stage()).toBe("settings");
    $("settings-continue").click();
    expect(stage()).toBe("profile");
    expect(($("profile-name") as HTMLInputElement).value).toBe("Alex Rivera");
    expect(preview.textContent).toBe("AR");

    // IME composition Enter does not submit.
    nameInput.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
      }),
    );
    expect(installed(run)).toHaveLength(0);

    // Plain Enter in name input submits local.start with only { name }.
    nameInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    expect(installed(run)[0]).toMatchObject({
      op: "local.start",
      runtime: "local",
      profile: { name: "Alex Rivera" },
    });
    expect(
      (installed(run)[0] as { profile?: Record<string, unknown> }).profile,
    ).toEqual({ name: "Alex Rivera" });
  });

  it("enforces the 120-byte UTF-8 profile name limit on step 3", async () => {
    const base = welcome(capable);
    await openPage(base, "welcome");
    $("source-continue").click();
    $("settings-continue").click();
    expect(stage()).toBe("profile");

    const nameInput = $("profile-name") as HTMLInputElement;
    // 40 three-byte characters = 120 UTF-8 bytes (allowed).
    nameInput.value = "\u4e2d".repeat(40);
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(button("local-install").disabled).toBe(false);
    expect($("profile-name-error").hidden).toBe(true);
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();

    // 41 three-byte characters = 123 UTF-8 bytes (rejected client-side).
    nameInput.value = "\u4e2d".repeat(41);
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(button("local-install").disabled).toBe(true);
    expect($("profile-name-error").hidden).toBe(false);
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
  });

  it("uploads a custom avatar on step 3, preserves it across navigation, and validates invalid files", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    $("source-continue").click();
    $("settings-continue").click();
    expect(stage()).toBe("profile");

    const avatarBtn = button("profile-avatar-btn");
    const avatarInput = $("profile-avatar-input") as HTMLInputElement;
    const avatarImg = $("profile-avatar-img") as HTMLImageElement;
    const avatarPreview = $("profile-avatar-preview");
    const avatarError = $("profile-avatar-error");

    expect(avatarBtn.getAttribute("aria-label")).toBe("Upload profile photo");
    expect(avatarImg.hidden).toBe(true);
    expect(avatarPreview.hidden).toBe(false);
    expect(avatarError.hidden).toBe(true);

    const inputClick = vi
      .spyOn(avatarInput, "click")
      .mockImplementation(() => {});
    avatarBtn.click();
    expect(inputClick).toHaveBeenCalledTimes(1);
    inputClick.mockRestore();

    const selectFile = (file: File) => {
      Object.defineProperty(avatarInput, "files", {
        configurable: true,
        value: [file],
      });
      avatarInput.dispatchEvent(new Event("change", { bubbles: true }));
    };

    // Unsupported MIME type shows error and keeps letter preview usable.
    selectFile(new File(["gif"], "avatar.gif", { type: "image/gif" }));
    await vi.waitFor(() => expect(avatarError.hidden).toBe(false));
    expect(avatarError.textContent).toBe("Choose a JPEG, PNG, or WebP image.");
    expect(avatarImg.hidden).toBe(true);
    expect(avatarPreview.hidden).toBe(false);

    // Oversized file (> 5 MB) shows size error.
    const huge = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "huge.png", {
      type: "image/png",
    });
    selectFile(huge);
    await vi.waitFor(() =>
      expect(avatarError.textContent).toBe("Choose an image under 5 MB."),
    );
    expect(avatarImg.hidden).toBe(true);

    // Valid image is scaled to <= 512px, encoded as JPEG, and shown in preview.
    const sampleDataUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
    const closeBitmap = vi.fn();
    const fillRect = vi.fn();
    const drawImage = vi.fn();
    const origCreateImageBitmap = (
      globalThis as { createImageBitmap?: unknown }
    ).createImageBitmap;
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi
      .fn()
      .mockResolvedValue({
        width: 1024,
        height: 512,
        close: closeBitmap,
      });
    let drawnWidth = 0;
    let drawnHeight = 0;
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(function (this: HTMLCanvasElement) {
        drawnWidth = this.width;
        drawnHeight = this.height;
        return {
          fillStyle: "",
          fillRect,
          drawImage,
        } as unknown as CanvasRenderingContext2D;
      });
    const toDataUrlSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockReturnValue(sampleDataUrl);

    try {
      // Encoded JPEG still exceeding the 512 KiB data URL cap shows the too-detailed error.
      const tooDetailedDataUrl = `data:image/jpeg;base64,${"A".repeat(524_289)}`;
      toDataUrlSpy.mockReturnValueOnce(tooDetailedDataUrl);
      toDataUrlSpy.mockReturnValueOnce(tooDetailedDataUrl);
      toDataUrlSpy.mockReturnValueOnce(tooDetailedDataUrl);
      selectFile(new File(["png"], "dense.png", { type: "image/png" }));
      await vi.waitFor(() =>
        expect(avatarError.textContent).toBe(
          "That image is too large after compression. Try a smaller one.",
        ),
      );
      expect(avatarImg.hidden).toBe(true);
      expect(closeBitmap).toHaveBeenCalledTimes(1);
      closeBitmap.mockClear();

      selectFile(new File(["png"], "photo.png", { type: "image/png" }));
      await vi.waitFor(() => expect(avatarImg.hidden).toBe(false));
      expect(avatarImg.getAttribute("src")).toBe(sampleDataUrl);
      expect(avatarPreview.hidden).toBe(true);
      expect(avatarError.hidden).toBe(true);
      expect(avatarInput.value).toBe("");
      expect(drawnWidth).toBe(512);
      expect(drawnHeight).toBe(256);
      expect(closeBitmap).toHaveBeenCalledTimes(1);

      // Preserved across Step 3 -> Step 2 -> Step 3 navigation.
      $("source-back").click();
      expect(stage()).toBe("settings");
      $("settings-continue").click();
      expect(stage()).toBe("profile");
      expect(avatarImg.hidden).toBe(false);
      expect(avatarImg.getAttribute("src")).toBe(sampleDataUrl);

      // Submitting local.start carries both name and avatarImage.
      const nameInput = $("profile-name") as HTMLInputElement;
      nameInput.value = "Alex Rivera";
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      button("local-install").click();
      await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
      expect(installed(run)[0]).toMatchObject({
        op: "local.start",
        runtime: "local",
        profile: {
          name: "Alex Rivera",
          avatarImage: sampleDataUrl,
        },
      });
    } finally {
      getContextSpy.mockRestore();
      toDataUrlSpy.mockRestore();
      if (origCreateImageBitmap === undefined) {
        delete (globalThis as { createImageBitmap?: unknown })
          .createImageBitmap;
      } else {
        (globalThis as { createImageBitmap?: unknown }).createImageBitmap =
          origCreateImageBitmap;
      }
    }
  });

  it.each(["en", "zh-CN"] as const)(
    "localizes allowlisted avatar validation errors and collapses unknown or prototype errors to unreadable (%s)",
    async (language) => {
      const base = welcome(capable);
      await openPage(base, "welcome", language);
      $("source-continue").click();
      $("settings-continue").click();
      expect(stage()).toBe("profile");

      const expected =
        language === "zh-CN"
          ? {
              unsupported: zhCN.setup.profileAvatarTypeUnsupported,
              tooLarge: zhCN.setup.profileAvatarTooLarge,
              tooDetailed: zhCN.setup.profileAvatarTooDetailed,
              unreadable: zhCN.setup.profileAvatarUnreadable,
            }
          : {
              unsupported: "Choose a JPEG, PNG, or WebP image.",
              tooLarge: "Choose an image under 5 MB.",
              tooDetailed:
                "That image is too large after compression. Try a smaller one.",
              unreadable: "Could not read that image.",
            };

      const avatarInput = $("profile-avatar-input") as HTMLInputElement;
      const avatarError = $("profile-avatar-error");
      const selectFile = (file: File) => {
        Object.defineProperty(avatarInput, "files", {
          configurable: true,
          value: [file],
        });
        avatarInput.dispatchEvent(new Event("change", { bubbles: true }));
      };

      const globalWithBitmap: { createImageBitmap?: unknown } = globalThis;
      const origCreateImageBitmap = globalWithBitmap.createImageBitmap;
      const createBitmapMock = vi.fn().mockResolvedValue({
        width: 256,
        height: 256,
        close: vi.fn(),
      });
      globalWithBitmap.createImageBitmap = createBitmapMock;
      const getContextSpy = vi
        .spyOn(HTMLCanvasElement.prototype, "getContext")
        .mockImplementation(
          () =>
            ({
              fillStyle: "",
              fillRect: vi.fn(),
              drawImage: vi.fn(),
            }) as unknown as CanvasRenderingContext2D,
        );
      const toDataUrlSpy = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL");

      try {
        selectFile(new File(["gif"], "avatar.gif", { type: "image/gif" }));
        await vi.waitFor(() =>
          expect(avatarError.textContent).toBe(expected.unsupported),
        );

        selectFile(
          new File([new Uint8Array(5 * 1024 * 1024 + 1)], "huge.png", {
            type: "image/png",
          }),
        );
        await vi.waitFor(() =>
          expect(avatarError.textContent).toBe(expected.tooLarge),
        );

        toDataUrlSpy.mockReturnValue(
          `data:image/jpeg;base64,${"A".repeat(524_289)}`,
        );
        selectFile(new File(["png"], "dense.png", { type: "image/png" }));
        await vi.waitFor(() =>
          expect(avatarError.textContent).toBe(expected.tooDetailed),
        );

        const leakPattern =
          /127\.0\.0\.1:18789|file:\/\/\/Users\/demo|\/opt\/secret\/bin|sk_live_synthetic|token=secret_val|raw_canvas_failure/;
        const untrustedThrowables: unknown[] = [
          new Error(
            "raw_canvas_failure 127.0.0.1:18789 file:///Users/demo/avatar.png /opt/secret/bin Bearer sk_live_synthetic token=secret_val",
          ),
          new Error("profileAvatarTypeUnsupported"),
          Object.assign(new Error("raw_canvas_failure proto"), {
            code: "__proto__",
            key: "__proto__",
            avatarErrorKey: "__proto__",
          }),
          Object.assign(new Error("raw_canvas_failure ctor"), {
            code: "constructor",
            key: "constructor",
            avatarErrorKey: "constructor",
          }),
          Object.assign(new Error("raw_canvas_failure toString"), {
            code: "toString",
            key: "toString",
            avatarErrorKey: "toString",
          }),
          Object.assign(new Error("raw_canvas_failure byok"), {
            code: "BYOK_AUTH_FAILED",
            errorCode: "INTERNAL_ERROR",
          }),
          Object.create({
            code: "profileAvatarTypeUnsupported",
            key: "profileAvatarTypeUnsupported",
          }),
          "profileAvatarTypeUnsupported /opt/secret/bin",
        ];

        for (const thrown of untrustedThrowables) {
          selectFile(new File(["gif"], "reset.gif", { type: "image/gif" }));
          await vi.waitFor(() =>
            expect(avatarError.textContent).toBe(expected.unsupported),
          );

          toDataUrlSpy.mockImplementationOnce(() => {
            throw thrown;
          });
          selectFile(new File(["png"], "broken.png", { type: "image/png" }));
          await vi.waitFor(() =>
            expect(avatarError.textContent).toBe(expected.unreadable),
          );
          expect(avatarError.hidden).toBe(false);
          expect(document.body.textContent).not.toMatch(leakPattern);
        }

        selectFile(
          new File(["gif"], "reset-decode.gif", { type: "image/gif" }),
        );
        await vi.waitFor(() =>
          expect(avatarError.textContent).toBe(expected.unsupported),
        );
        createBitmapMock.mockRejectedValueOnce(
          new Error("raw_canvas_failure /opt/secret/bin sk_live_synthetic"),
        );
        selectFile(new File(["png"], "corrupt.png", { type: "image/png" }));
        await vi.waitFor(() =>
          expect(avatarError.textContent).toBe(expected.unreadable),
        );
        expect(document.body.textContent).not.toMatch(leakPattern);
      } finally {
        getContextSpy.mockRestore();
        toDataUrlSpy.mockRestore();
        if (origCreateImageBitmap === undefined) {
          delete globalWithBitmap.createImageBitmap;
        } else {
          globalWithBitmap.createImageBitmap = origCreateImageBitmap;
        }
      }
    },
  );

  it("blocks advancing from BYOK settings to profile when endpoint check fails, then advances without a second probe on install", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    card("byok").click();
    $("source-continue").click();
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    fill("byok-url", "https://api.openai.com/v1");
    fill("byok-key", "sk-bad-key");
    fill("byok-model", "gpt-5.4");

    let checkCalls = 0;
    let checkResult: SetupState["localServer"]["byokCheck"] = {
      state: "failed",
      code: "BYOK_AUTH_FAILED",
      message: "HTTP 401",
    };
    run.mockImplementation(async (command) => {
      if (command.op === "local.byok.check") {
        checkCalls += 1;
        return {
          ...base,
          localServer: { ...base.localServer, byokCheck: checkResult },
        };
      }
      return base;
    });

    $("settings-continue").click();
    await vi.waitFor(() => expect($("byok-status").hidden).toBe(false));
    expect(stage()).toBe("settings");
    expect(checkCalls).toBe(1);

    checkResult = {
      state: "ready",
      protocol: "openai-chat",
      url: "https://api.openai.com/v1/chat/completions",
      modelId: "gpt-5.4",
      contextWindow: 128_000,
    };
    fill("byok-key", "sk-good-key");
    $("settings-continue").click();
    await vi.waitFor(() => expect(stage()).toBe("profile"));
    expect(checkCalls).toBe(2);

    // Submitting install on step 3 reuses the verification from Continue.
    fill("profile-name", "Ada");
    $("local-install").click();
    await vi.waitFor(() => expect(installed(run)).toHaveLength(1));
    expect(checkCalls).toBe(2);
  });

  it("disables Back and ignores Escape while BYOK Continue check is in flight", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    card("byok").click();
    $("source-continue").click();
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    fill("byok-url", "https://api.openai.com/v1");
    fill("byok-key", "sk-live");
    fill("byok-model", "gpt-5.4");

    let resolveCheck!: (state: SetupState) => void;
    run.mockImplementation(async (command) => {
      if (command.op === "local.byok.check") {
        return new Promise<SetupState>((resolve) => {
          resolveCheck = resolve;
        });
      }
      return base;
    });

    $("settings-continue").click();
    await vi.waitFor(() => expect(button("source-back").disabled).toBe(true));

    // Escape and Back click must not leave settings while probing.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    $("source-back").click();
    expect(stage()).toBe("settings");

    resolveCheck({
      ...base,
      localServer: {
        ...base.localServer,
        byokCheck: {
          state: "ready",
          protocol: "openai-chat",
          url: "https://api.openai.com/v1/chat/completions",
          modelId: "gpt-5.4",
          contextWindow: 128_000,
        },
      },
    });
    await vi.waitFor(() => expect(stage()).toBe("profile"));
    expect(button("source-back").disabled).toBe(false);
  });

  it("clears stale BYOK connected status and model list when returning after an install attempt", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    card("byok").click();
    $("source-continue").click();
    const fill = (id: string, value: string) => {
      const input = $(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    fill("byok-url", "https://api.openai.com/v1");
    fill("byok-key", "sk-live");
    fill("byok-model", "gpt-5.4");

    run.mockImplementation(async (command) => {
      if (command.op === "local.byok.models") {
        return {
          ...base,
          localServer: {
            ...base.localServer,
            byokModels: {
              state: "ready",
              url: "https://api.openai.com/v1/models",
              models: [{ id: "gpt-5.4" }],
            },
          },
        };
      }
      if (command.op === "local.byok.check") {
        return {
          ...base,
          localServer: {
            ...base.localServer,
            byokCheck: {
              state: "ready",
              protocol: "openai-chat",
              url: "https://api.openai.com/v1/chat/completions",
              modelId: "gpt-5.4",
              contextWindow: 128_000,
            },
          },
        };
      }
      if (command.op === "local.start") {
        return {
          ...base,
          localServer: {
            ...base.localServer,
            phase: "failed",
            message: "Disk full",
          },
        };
      }
      return base;
    });

    $("byok-list").click();
    await vi.waitFor(() => expect($("byok-model-toggle").hidden).toBe(false));
    $("byok-test").click();
    await vi.waitFor(() => expect($("byok-check-ok").hidden).toBe(false));

    $("settings-continue").click();
    expect(stage()).toBe("profile");
    fill("profile-name", "Ada");
    $("local-install").click();
    await vi.waitFor(() => {
      expect(installed(run)).toHaveLength(1);
      expect(
        document.querySelector('section[data-step="installing"].active'),
      ).not.toBeNull();
    });

    // Return to BYOK settings after clearKeys() ran: Connected banner and model list must be cleared.
    $("install-back").click();
    card("byok").click();
    $("source-continue").click();
    expect(($("byok-key") as HTMLInputElement).value).toBe("");
    expect($("byok-check-ok").hidden).toBe(true);
    expect($("byok-model-toggle").hidden).toBe(true);
    expect($("byok-model-menu").hidden).toBe(true);
  });

  it("does not open an empty dropdown when /models returns an empty list", async () => {
    const base = welcome(capable);
    const { run } = await openPage(base, "welcome");
    card("byok").click();
    $("source-continue").click();
    const urlInput = $("byok-url") as HTMLInputElement;
    urlInput.value = "https://api.openai.com/v1";
    urlInput.dispatchEvent(new Event("input", { bubbles: true }));

    run.mockImplementation(async (command) => {
      if (command.op === "local.byok.models") {
        return {
          ...base,
          localServer: {
            ...base.localServer,
            byokModels: {
              state: "ready",
              url: "https://api.openai.com/v1/models",
              models: [],
            },
          },
        };
      }
      return base;
    });

    $("byok-list").click();
    await vi.waitFor(() =>
      expect(run.mock.calls.some(([c]) => c.op === "local.byok.models")).toBe(
        true,
      ),
    );
    expect($("byok-model-toggle").hidden).toBe(true);
    expect($("byok-model-menu").hidden).toBe(true);
    expect($("byok-model").getAttribute("aria-expanded")).toBe("false");
  });

  it("does not auto-trigger subscription OAuth or block other sources after leaving Subscription settings", async () => {
    const base = welcome(capable);
    const installingState: SetupState = {
      ...base,
      localServer: {
        ...base.localServer,
        runtimes: [
          {
            runtime: "codex",
            installed: false,
            signedIn: false,
            state: "installing",
          },
          {
            runtime: "claude",
            installed: false,
            signedIn: false,
            state: "idle",
          },
        ],
      },
    };
    const { run, push } = await openPage(base, "welcome");
    card("subscription").click();
    $("source-continue").click();

    run.mockImplementation(async (command) => {
      if (command.op === "local.runtime.install") return installingState;
      return base;
    });

    const codexRow = document.querySelector(
      '.choice.runtime[data-runtime="codex"]',
    ) as HTMLElement;
    (
      codexRow.querySelector("[data-runtime-install]") as HTMLButtonElement
    ).click();
    await vi.waitFor(() =>
      expect(
        run.mock.calls.some(([c]) => c.op === "local.runtime.install"),
      ).toBe(true),
    );

    // Leave Subscription settings and switch to Local model while codex is still installing.
    $("source-back").click();
    card("local").click();
    $("source-continue").click();
    expect(stage()).toBe("settings");
    // Background subscription install must not block Local model Continue button.
    expect(button("settings-continue").disabled).toBe(false);

    // When codex finishes installing in the background, OAuth signin must NOT fire.
    push({
      ...base,
      localServer: {
        ...base.localServer,
        runtimes: [
          {
            runtime: "codex",
            installed: true,
            signedIn: false,
            state: "idle",
          },
          {
            runtime: "claude",
            installed: false,
            signedIn: false,
            state: "idle",
          },
        ],
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(run.mock.calls.some(([c]) => c.op === "local.runtime.signin")).toBe(
      false,
    );
  });

  it("renders standalone local model gateway entry on fresh setup and hides it during standalone upgrade", async () => {
    const fresh = state("idle");
    const { run } = await openPage(fresh, "welcome", "en");
    const entry = $("btn-standalone-gateway") as HTMLButtonElement;
    expect($("standalone-gw-wrap").hidden).toBe(false);
    expect($("standalone-upgrade-note").hidden).toBe(true);
    expect(entry.textContent).toContain("Start the local model gateway only");
    expect(entry.textContent).toContain(
      "No account or workspace needed. You can set up full LingerX later.",
    );

    entry.click();
    await vi.waitFor(() =>
      expect(
        run.mock.calls.some(([cmd]) => cmd.op === "gateway.start-standalone"),
      ).toBe(true),
    );

    const upgrading: SetupState = { ...fresh, standaloneUpgrade: true };
    await openPage(upgrading, "welcome", "zh-CN");
    expect($("standalone-gw-wrap").hidden).toBe(true);
    expect($("standalone-upgrade-note").hidden).toBe(false);
    expect($("standalone-upgrade-note").textContent).toBe(
      zhCN.setup.standaloneUpgradeBanner,
    );
  });
});

// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Language } from "../i18n/language.js";
import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { localizePage } from "../i18n/page.js";
import { offlineMessages } from "./offline.messages.js";

const shellFile = (name: string) =>
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), name),
    "utf8",
  );
const rawPage = shellFile("offline.html");
const messagesRuntime = shellFile("messages.html");

let stopPage = () => {};

interface OpenedOfflinePage {
  readonly navigations: string[];
  readonly submissions: ReadonlyArray<{
    readonly action: string;
    readonly method: string;
    readonly fields: Record<string, string>;
  }>;
  readonly flushTimers: () => void;
}

const TEST_OFFLINE_TOKEN = "a".repeat(64);

const openOfflinePage = (
  search = "",
  language: Language = "zh-CN",
): OpenedOfflinePage => {
  stopPage();
  const intervals: ReturnType<typeof setInterval>[] = [];
  const timeouts: ReturnType<typeof setTimeout>[] = [];
  const windowListeners: Array<{
    type: string;
    listener: EventListenerOrEventListenerObject;
    options?: boolean | AddEventListenerOptions;
  }> = [];
  const submissions: Array<{
    action: string;
    method: string;
    fields: Record<string, string>;
  }> = [];

  const originalAdd = window.addEventListener.bind(window);
  window.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    windowListeners.push({ type, listener, options });
    originalAdd(type, listener, options);
  }) as typeof window.addEventListener;

  const originalSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function (this: HTMLFormElement) {
    const fields: Record<string, string> = {};
    for (const el of this.querySelectorAll("input")) {
      if (el.name) fields[el.name] = el.value;
    }
    const action = this.getAttribute("action") ?? this.action;
    const method = (this.getAttribute("method") ?? this.method).toLowerCase();
    submissions.push({ action, method, fields });
    const query = fields.server
      ? `?server=${encodeURIComponent(fields.server)}`
      : "";
    navigations.push(`${action}${query}`);
  };

  stopPage = () => {
    HTMLFormElement.prototype.submit = originalSubmit;
    intervals.forEach(clearInterval);
    timeouts.forEach(clearTimeout);
    for (const entry of windowListeners) {
      window.removeEventListener(entry.type, entry.listener, entry.options);
    }
    windowListeners.length = 0;
  };

  const page = localizePage(
    rawPage,
    messagesRuntime,
    offlineMessages,
    language,
  ).replaceAll("__LINGER_OFFLINE_TOKEN__", TEST_OFFLINE_TOKEN);
  const [, headContent] = /<head>([\s\S]*)<\/head>/u.exec(page)!;
  const tokenMeta = headContent!.match(
    /<meta name="linger-offline-token"[^>]*>/u,
  )?.[0];
  document.head.innerHTML = tokenMeta ?? "";
  const [, bodyTag, bodyContent] = /<body([^>]*)>([\s\S]*)<\/body>/u.exec(
    page,
  )!;
  const [, script] = /<script>([\s\S]*)<\/script>/u.exec(bodyContent!)!;
  document.body.className = "";
  for (const attr of [...document.body.attributes]) {
    document.body.removeAttribute(attr.name);
  }
  const modeMatch = /data-mode="([^"]+)"/u.exec(bodyTag!);
  if (modeMatch?.[1]) document.body.dataset.mode = modeMatch[1];
  document.body.innerHTML = bodyContent!.replace(
    /<script>[\s\S]*<\/script>/u,
    "",
  );

  const navigations: string[] = [];
  let currentHref = `app://offline/${search}`;
  const fakeLocation = {
    search,
    get href() {
      return currentHref;
    },
    set href(next: string) {
      currentHref = next;
      navigations.push(next);
    },
  };

  const trackInterval = ((...args: Parameters<typeof setInterval>) => {
    const id = setInterval(...args);
    intervals.push(id);
    return id;
  }) as typeof setInterval;
  const trackTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const id = setTimeout(...args);
    timeouts.push(id);
    return id;
  }) as typeof setTimeout;

  try {
    new Function("location", "setInterval", "setTimeout", script!)(
      fakeLocation,
      trackInterval,
      trackTimeout,
    );
  } finally {
    window.addEventListener = originalAdd;
  }

  return {
    navigations,
    submissions,
    flushTimers: () => {
      intervals.forEach(clearInterval);
      timeouts.forEach(clearTimeout);
    },
  };
};

describe("offline.html", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    stopPage();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shows live progress copy and reveals Show Logs after 15s during starting", () => {
    vi.useFakeTimers();
    openOfflinePage("?starting=1", "en");

    expect(document.body.dataset.mode).toBe("starting");
    expect(document.getElementById("title")?.textContent).toBe(
      "Starting LingerX",
    );
    expect(document.getElementById("phase")?.textContent).toBe(
      "Starting local services…",
    );
    expect(document.getElementById("slow-escape")?.hidden).toBe(true);

    vi.advanceTimersByTime(14_999);
    expect(document.getElementById("slow-escape")?.hidden).toBe(true);

    vi.advanceTimersByTime(1);
    expect(document.getElementById("slow-escape")?.hidden).toBe(false);
    expect(document.getElementById("slow-hint")?.textContent).toBe(
      "Taking longer than expected?",
    );
    expect(document.getElementById("starting-logs")?.textContent).toBe(
      "Show Logs",
    );
  });

  it("shows localized updating progress copy in zh-CN and reveals Show Logs after 15s", () => {
    vi.useFakeTimers();
    openOfflinePage("?updating=1", "zh-CN");

    expect(document.body.dataset.mode).toBe("updating");
    expect(document.getElementById("title")?.textContent).toBe(
      zhCN.offline.updatingTitle,
    );
    expect(document.getElementById("progress-status")?.textContent).toBe(
      `${zhCN.offline.updating} · 18%`,
    );
    expect(document.getElementById("slow-escape")?.hidden).toBe(true);

    vi.advanceTimersByTime(15_000);
    expect(document.getElementById("slow-escape")?.hidden).toBe(false);
    expect(document.getElementById("slow-hint")?.textContent).toBe(
      zhCN.offline.takingLonger,
    );
    expect(document.getElementById("starting-logs")?.textContent).toBe(
      zhCN.offline.showLogs,
    );
  });

  it("includes OS dark mode, accessible code ink contrast, and reduced-motion rules", () => {
    expect(rawPage).toContain("@media (prefers-color-scheme: dark)");
    expect(rawPage).toContain("@media (prefers-reduced-motion: reduce)");
    expect(rawPage).toContain("<title>LingerX</title>");
    expect(rawPage).toContain("--code-ink: #595959;");
    expect(rawPage).toContain("color: var(--code-ink);");
  });

  it("uses dark-mode-safe CSS tokens for primary/secondary buttons, keycap, halo, input focus, and updating mode", () => {
    const styleMatch = rawPage.match(/<style>([\s\S]*?)<\/style>/);
    expect(styleMatch).not.toBeNull();
    const css = styleMatch![1]!;

    const readRule = (selectorPattern: RegExp): string => {
      const match = css.match(selectorPattern);
      expect(
        match,
        `Missing CSS rule matching ${selectorPattern}`,
      ).not.toBeNull();
      return match![1]!;
    };

    const ctaPrimary = readRule(/\.cta-primary\s*\{([^}]*)\}/);
    expect(ctaPrimary).toContain("background: var(--cta-primary-bg);");
    expect(ctaPrimary).toContain("color: var(--cta-primary-ink);");
    expect(ctaPrimary).not.toMatch(/color:\s*#fff/i);
    expect(ctaPrimary).not.toContain("background: var(--app-ink);");

    const ctaPrimaryHover = readRule(
      /\.cta-primary:hover:not\(:disabled\)\s*\{([^}]*)\}/,
    );
    expect(ctaPrimaryHover).toContain(
      "background: var(--cta-primary-bg-hover);",
    );
    expect(ctaPrimaryHover).not.toContain("#2c2b28");

    const ctaPorcelainHover = readRule(
      /\.cta-porcelain:hover:not\(:disabled\)\s*\{([^}]*)\}/,
    );
    expect(ctaPorcelainHover).toContain(
      "background: var(--cta-porcelain-hover);",
    );
    expect(ctaPorcelainHover).not.toMatch(/#fff/i);

    const keycap = readRule(/\.keycap\s*\{([^}]*)\}/);
    expect(keycap).toContain("border: 1px solid var(--keycap-border);");
    expect(keycap).toContain("background: var(--keycap-bg);");
    expect(keycap).toContain("color: var(--keycap-ink);");
    expect(keycap).not.toContain("rgba(255, 255, 255");

    const halo = readRule(/\.halo\s*\{([^}]*)\}/);
    expect(halo).toContain("background: var(--halo-bg);");
    expect(halo).not.toContain("radial-gradient(");

    const haloRetrying = readRule(
      /\.stage\[data-state="retrying"\]\s+\.halo\s*\{([^}]*)\}/,
    );
    expect(haloRetrying).toContain("background: var(--halo-retrying-bg);");
    expect(haloRetrying).not.toContain("radial-gradient(");

    const inputFocus = readRule(/input:focus\s*\{([^}]*)\}/);
    expect(inputFocus).toContain("var(--input-focus-ring)");

    const updatingBody = readRule(/body\[data-mode="updating"\]\s*\{([^}]*)\}/);
    expect(updatingBody).toContain("background: var(--updating-bg);");

    const updatingHeading = readRule(
      /body\[data-mode="updating"\]\s+h1\s*\{([^}]*)\}/,
    );
    expect(updatingHeading).toContain("color: var(--app-ink);");

    const progressTrack = readRule(/\n\s*\.progress-track\s*\{([^}]*)\}/);
    expect(progressTrack).toContain("background: var(--updating-track);");

    const progressFill = readRule(/\n\s*\.progress-fill\s*\{([^}]*)\}/);
    expect(progressFill).toContain("background: var(--app-ink);");

    const progressStatus = readRule(/\n\s*\.progress-status\s*\{([^}]*)\}/);
    expect(progressStatus).toContain("color: var(--app-muted);");

    const darkBlockMatch = css.match(
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}\s*\}/,
    );
    expect(darkBlockMatch).not.toBeNull();
    const darkTokens = darkBlockMatch![1]!;
    for (const token of [
      "--town-primary:",
      "--town-primary-foreground:",
      "--cta-primary-bg-hover:",
      "--cta-porcelain-hover:",
      "--keycap-border:",
      "--keycap-bg:",
      "--keycap-ink:",
      "--halo-bg:",
      "--halo-retrying-bg:",
      "--input-focus-ring:",
      "--updating-bg:",
      "--updating-track:",
      "--updating-shimmer:",
      "--updating-rollback:",
    ]) {
      expect(darkTokens).toContain(token);
    }

    // Verify dark primary background and foreground lightness stay high-contrast (>= 80% delta).
    const darkPrimaryLightness = Number(
      darkTokens.match(/--town-primary:\s*[\d.]+\s+[\d.]+%\s+([\d.]+)%/)?.[1],
    );
    const darkPrimaryFgLightness = Number(
      darkTokens.match(
        /--town-primary-foreground:\s*[\d.]+\s+[\d.]+%\s+([\d.]+)%/,
      )?.[1],
    );
    expect(
      Math.abs(darkPrimaryLightness - darkPrimaryFgLightness),
    ).toBeGreaterThanOrEqual(80);
  });

  it("cancels server URL editing when Escape is pressed", () => {
    openOfflinePage(
      "?managed=1&server=http%3A%2F%2F127.0.0.1%3A3000&error=ERR_CONNECTION_REFUSED",
      "en",
    );

    const editBtn = document.getElementById("edit") as HTMLButtonElement;
    editBtn.click();
    expect(document.body.classList.contains("editing")).toBe(true);

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(document.body.classList.contains("editing")).toBe(false);
    expect(document.activeElement).toBe(editBtn);
  });

  it("renders failed mode with calming hero copy, 2 top-level actions, and folded error details", () => {
    const rawReason =
      "Native teamhub stopped during startup.\nLog: ~/Library/Application Support/Linger/native/logs/teamhub.log";
    const { navigations } = openOfflinePage(
      `?failed=${encodeURIComponent(rawReason)}&send=1`,
      "zh-CN",
    );

    expect(document.body.dataset.mode).toBe("failed");
    expect(document.getElementById("title")!.textContent).toBe(
      zhCN.offline.failedTitle,
    );
    expect(document.getElementById("reason")!.textContent).toBe(
      zhCN.offline.failedDescription,
    );
    expect(document.getElementById("reason")!.textContent).not.toContain(
      "teamhub.log",
    );

    // Strictly 2 top-level CTAs when diagnostics upload is enabled.
    const sendBtn = document.getElementById("send") as HTMLButtonElement;
    expect(sendBtn.hidden).toBe(false);
    expect(document.getElementById("retry-label")!.textContent).toBe(
      zhCN.offline.tryAgain,
    );

    // Raw error path stays in the collapsed progressive disclosure drawer.
    const disclosure = document.getElementById("disclosure")!;
    const disclosureBtn = document.getElementById("disclosure-btn")!;
    const drawer = document.getElementById("diag-drawer")!;
    expect(disclosure.dataset.open).toBe("false");
    expect(disclosureBtn.getAttribute("aria-expanded")).toBe("false");
    expect(drawer.hasAttribute("inert")).toBe(true);
    expect(document.getElementById("err-pre")!.textContent).toBe(
      zhCN.offline.failedDescription,
    );

    // Toggling the drawer expands error details and secondary troubleshooting actions.
    disclosureBtn.click();
    expect(disclosure.dataset.open).toBe("true");
    expect(disclosureBtn.getAttribute("aria-expanded")).toBe("true");
    expect(drawer.hasAttribute("inert")).toBe(false);

    document.getElementById("logs")!.click();
    document.getElementById("diagnostics")!.click();
    sendBtn.click();
    expect(navigations).toEqual([
      "app://offline/logs",
      "app://offline/diagnostics",
      "app://offline/send",
    ]);
  });

  it("hides Send Diagnostics when send query param is absent and hides empty error log block", () => {
    openOfflinePage("?failed=", "en");

    expect((document.getElementById("send") as HTMLButtonElement).hidden).toBe(
      true,
    );
    expect(document.getElementById("err-block")!.hidden).toBe(true);
    expect(document.getElementById("title")!.textContent).toBe(
      "LingerX couldn't start on this computer",
    );
    expect(document.getElementById("reason")!.textContent).toContain(
      "account and local data are safely retained",
    );
  });

  it("guards Reset Setup behind a confirmation modal that traps focus and marks the background stage inert", () => {
    const { navigations } = openOfflinePage(
      "?failed=Service+failed&send=1",
      "zh-CN",
    );

    const stage = document.getElementById("stage")!;
    const backdrop = document.getElementById("reset-backdrop")!;
    const resetClose = document.getElementById("reset-close")!;
    const resetCancel = document.getElementById("reset-cancel")!;
    const resetConfirm = document.getElementById("reset-confirm")!;

    document.getElementById("disclosure-btn")!.click();
    document.getElementById("reset")!.click();

    expect(backdrop.classList.contains("open")).toBe(true);
    expect(stage.hasAttribute("inert")).toBe(true);
    expect(stage.getAttribute("aria-hidden")).toBe("true");
    expect(document.activeElement).toBe(resetCancel);
    expect(navigations).toEqual([]);
    expect(document.getElementById("reset-dlg-body")!.textContent).toBe(
      zhCN.offline.resetConfirmBody,
    );

    // Tab wraps from the last dialog control back to the first; Shift+Tab wraps back to the last.
    resetConfirm.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    expect(document.activeElement).toBe(resetClose);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true }),
    );
    expect(document.activeElement).toBe(resetConfirm);

    // Escape dismisses without resetting and clears background inertness.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(backdrop.classList.contains("open")).toBe(false);
    expect(stage.hasAttribute("inert")).toBe(false);
    expect(stage.hasAttribute("aria-hidden")).toBe(false);
    expect(document.activeElement).toBe(document.getElementById("reset"));
    expect(navigations).toEqual([]);

    // Reopen and cancel via button.
    document.getElementById("reset")!.click();
    expect(backdrop.classList.contains("open")).toBe(true);
    resetCancel.click();
    expect(backdrop.classList.contains("open")).toBe(false);
    expect(stage.hasAttribute("inert")).toBe(false);
    expect(navigations).toEqual([]);

    // Reopen and confirm.
    document.getElementById("reset")!.click();
    resetConfirm.click();
    expect(backdrop.classList.contains("open")).toBe(false);
    expect(stage.hasAttribute("inert")).toBe(false);
    expect(navigations).toEqual(["app://offline/reset"]);
  });

  it("switches to retrying UI without a synthetic timeout failure and auto-expands details if startup fails again", () => {
    vi.useFakeTimers();
    try {
      const { navigations } = openOfflinePage(
        "?failed=Native+teamhub+stopped&send=1",
        "zh-CN",
      );

      // Enter on body triggers Retry in failed mode.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      expect(navigations).toEqual(["app://offline/restart"]);
      expect(document.getElementById("stage")!.dataset.state).toBe("retrying");
      expect(
        (document.getElementById("retry") as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(document.getElementById("retry-spinner")!.hidden).toBe(false);
      expect(document.getElementById("retry-label")!.textContent).toBe(
        zhCN.offline.retryingNow,
      );
      expect(
        (document.getElementById("send") as HTMLButtonElement).hidden,
      ).toBe(true);

      // Long-running resume (>10s) must stay in retrying state without synthesizing a failure shake.
      vi.advanceTimersByTime(30_000);
      expect(document.getElementById("stage")!.dataset.state).toBe("retrying");
      expect(document.getElementById("disclosure")!.dataset.open).toBe("false");
      expect(
        document.getElementById("centerpiece")!.classList.contains("is-shake"),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    // Subsequent failed load shortly after retry auto-expands the drawer once.
    openOfflinePage("?failed=Native+teamhub+stopped&send=1", "zh-CN");
    expect(document.getElementById("disclosure")!.dataset.open).toBe("true");
    expect(document.getElementById("diag-drawer")!.hasAttribute("inert")).toBe(
      false,
    );

    // A fresh failed load afterwards starts collapsed again.
    openOfflinePage("?failed=Native+teamhub+stopped&send=1", "zh-CN");
    expect(document.getElementById("disclosure")!.dataset.open).toBe("false");
  });

  it("copies error details with clipboard API and restores focus cleanly in execCommand fallback", async () => {
    const { navigations } = openOfflinePage(
      "?failed=Config+parse+error+at+line+24",
      "zh-CN",
    );
    document.getElementById("disclosure-btn")!.click();

    const copyButton = document.getElementById("copy-details")!;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    copyButton.focus();
    copyButton.click();
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(zhCN.offline.failedDescription);
      expect(document.getElementById("toast")!.textContent).toBe(
        zhCN.offline.detailsCopied,
      );
      expect(document.getElementById("toast")!.classList.contains("show")).toBe(
        true,
      );
    });

    // Fallback when navigator.clipboard rejects: textarea allows text selection and restores focus.
    writeText.mockRejectedValueOnce(new Error("denied"));
    let seenUserSelect = "";
    document.execCommand = vi.fn(() => {
      const area = document.querySelector("textarea");
      seenUserSelect = area?.style.userSelect ?? "";
      return true;
    });
    copyButton.focus();
    copyButton.click();
    await vi.waitFor(() => {
      expect(document.execCommand).toHaveBeenCalledWith("copy");
      expect(seenUserSelect).toBe("text");
      expect(document.activeElement).toBe(copyButton);
    });

    // Pressing Enter while focused on #copy-details must not fall through to the global Retry shortcut.
    copyButton.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(navigations).toEqual([]);
  });

  it("preserves updating progress updates, starting mode, and unreachable server editing without live-region countdown chatter", () => {
    openOfflinePage("?updating=1&percent=20&detail=Stopping", "en");
    expect(document.body.dataset.mode).toBe("updating");
    expect(document.getElementById("progress-fill")!.style.width).toBe("20%");
    const setProgress = (
      window as unknown as {
        __lingerSetUpdateProgress: (state: {
          title: string;
          detail: string;
          percent: number;
          tone: "normal" | "rollback";
        }) => void;
      }
    ).__lingerSetUpdateProgress;
    setProgress({
      title: "Updating services",
      detail: "Rolling back…",
      percent: 55,
      tone: "rollback",
    });
    expect(document.body.dataset.tone).toBe("rollback");
    expect(document.getElementById("progress-fill")!.style.width).toBe("55%");
    expect(document.getElementById("progress-status")!.textContent).toBe(
      "LingerX is restarting on this computer with the new version. This takes about a minute.",
    );

    openOfflinePage("?starting=1", "en");
    expect(document.body.dataset.mode).toBe("starting");
    expect(document.getElementById("stage")!.dataset.state).toBe("retrying");

    const { navigations } = openOfflinePage(
      "?server=https%3A%2F%2Fteam.example.com&error=ERR_CONNECTION_REFUSED",
      "en",
    );
    expect(document.body.dataset.mode).toBe("offline");
    expect(
      document.getElementById("centerpiece")!.hasAttribute("aria-live"),
    ).toBe(false);
    expect(
      document.getElementById("countdown")!.getAttribute("aria-live"),
    ).toBe("off");
    expect(document.getElementById("reason")!.textContent).toContain(
      "team.example.com",
    );
    expect(document.getElementById("code")!.textContent).toBe(
      "ERR_CONNECTION_REFUSED",
    );
    document.getElementById("edit")!.click();
    expect(document.body.classList.contains("editing")).toBe(true);
    document.getElementById("cancel")!.click();
    expect(document.body.classList.contains("editing")).toBe(false);
    document.getElementById("retry")!.click();
    expect(navigations).toEqual([
      "app://offline/connect?server=https%3A%2F%2Fteam.example.com",
    ]);
  });

  it.each(["localhost", "127.0.0.1"])(
    "reconnects an external %s server and allows another attempt",
    (hostname) => {
      vi.useFakeTimers();
      const server = "http://" + hostname + ":41000";
      const { navigations } = openOfflinePage(
        "?managed=0&server=" + encodeURIComponent(server),
        "en",
      );
      const retry = document.getElementById("retry") as HTMLButtonElement;
      retry.click();
      retry.click();
      const connect =
        "app://offline/connect?server=" + encodeURIComponent(server);
      expect(navigations).toEqual([connect]);
      vi.advanceTimersByTime(60_000);
      retry.click();
      expect(navigations).toEqual([connect, connect]);
    },
  );

  it("renders the full LingerX brand lockup and recovery controls for a managed server", () => {
    const { navigations } = openOfflinePage(
      "?managed=1&server=http%3A%2F%2F127.0.0.1%3A3000&error=ERR_CONNECTION_REFUSED",
      "en",
    );

    expect(document.querySelector(".brand-top span")?.textContent).toBe(
      "LingerX",
    );
    expect(document.body.dataset.localHost).toBe("true");
    expect(document.getElementById("title")!.textContent).toBe(
      "Local service is not responding",
    );
    expect(document.getElementById("reason")!.textContent).toContain(
      "local service",
    );
    expect(document.getElementById("reason")!.textContent).not.toContain("VPN");
    expect(document.getElementById("retry-label")!.textContent).toBe(
      "Restart local service",
    );
    const localLogs = document.getElementById(
      "local-logs",
    ) as HTMLButtonElement;
    expect(localLogs.hidden).toBe(false);

    document.getElementById("retry")!.click();
    localLogs.click();
    expect(navigations).toEqual([
      "app://offline/restart",
      "app://offline/logs",
    ]);
  });

  it("submits offline actions via POST forms carrying the embedded per-render CSRF token", () => {
    const { submissions } = openOfflinePage(
      "?server=https%3A%2F%2Fteam.example.com&error=ERR_CONNECTION_REFUSED",
      "en",
    );

    const form = document.getElementById("form") as HTMLFormElement;
    expect(form.method.toLowerCase()).toBe("post");
    expect(
      (document.getElementById("form-token") as HTMLInputElement).value,
    ).toBe(TEST_OFFLINE_TOKEN);

    document.getElementById("retry")!.click();
    expect(submissions).toEqual([
      {
        action: "app://offline/connect",
        method: "post",
        fields: {
          server: "https://team.example.com",
          token: TEST_OFFLINE_TOKEN,
        },
      },
    ]);
  });

  it("never runs the 15s auto-reconnect countdown in localUnreachable mode and keeps the main CTA row to 1 primary + 1 secondary", () => {
    vi.useFakeTimers();
    const { navigations } = openOfflinePage(
      "?managed=1&server=http%3A%2F%2F127.0.0.1%3A3000&error=ERR_CONNECTION_REFUSED",
      "en",
    );

    // Main CTA row contains strictly 1 primary (#retry) + 1 secondary (#local-logs).
    const visibleMainCtas = [
      ...document.querySelectorAll<HTMLButtonElement>("#cta-row button"),
    ]
      .filter((btn) => !btn.hidden)
      .map((btn) => btn.id);
    expect(visibleMainCtas).toEqual(["retry", "local-logs"]);

    // Switch server (#edit) is demoted outside the main CTA bar as a quiet secondary link.
    const editBtn = document.getElementById("edit") as HTMLButtonElement;
    expect(editBtn.closest("#cta-row")).toBeNull();
    expect(editBtn.closest("#secondary-actions")).not.toBeNull();
    expect(editBtn.className).toBe("mini-btn");

    // No countdown runs while idle or after restarting the local service.
    expect(document.getElementById("countdown")!.textContent).toBe("");
    vi.advanceTimersByTime(60_000);
    expect(navigations).toEqual([]);

    document.getElementById("retry")!.click();
    expect(navigations).toEqual(["app://offline/restart"]);
    expect(document.getElementById("secondary-actions")!.hidden).toBe(true);

    vi.advanceTimersByTime(60_000);
    expect(navigations).toEqual(["app://offline/restart"]);
    document.getElementById("retry")!.click();
    expect(navigations).toEqual([
      "app://offline/restart",
      "app://offline/restart",
    ]);
  });

  it("clears the 15s reconnect countdown on manual retry for remote unreachable servers", () => {
    vi.useFakeTimers();
    const { navigations } = openOfflinePage(
      "?server=https%3A%2F%2Fteam.example.com&error=ERR_CONNECTION_REFUSED",
      "en",
    );

    expect(document.getElementById("countdown")!.textContent).toContain("14");
    document.getElementById("retry")!.click();
    expect(navigations).toEqual([
      "app://offline/connect?server=https%3A%2F%2Fteam.example.com",
    ]);
    expect(document.getElementById("countdown")!.textContent).toBe("");

    vi.advanceTimersByTime(30_000);
    expect(navigations).toEqual([
      "app://offline/connect?server=https%3A%2F%2Fteam.example.com",
    ]);
  });

  it("ignores IME keyCode 229 and composition Escape while editing server URL", () => {
    openOfflinePage(
      "?managed=1&server=http%3A%2F%2F127.0.0.1%3A3000&error=ERR_CONNECTION_REFUSED",
      "zh-CN",
    );

    const editBtn = document.getElementById("edit") as HTMLButtonElement;
    editBtn.click();
    expect(document.body.classList.contains("editing")).toBe(true);

    const imeEsc = new KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: false,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(imeEsc, "keyCode", { value: 229 });
    window.dispatchEvent(imeEsc);
    expect(document.body.classList.contains("editing")).toBe(true);

    window.dispatchEvent(new Event("compositionstart"));
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.body.classList.contains("editing")).toBe(true);

    window.dispatchEvent(new Event("compositionend"));
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.body.classList.contains("editing")).toBe(false);

    // Null update payload does not throw.
    expect(() =>
      (
        window as unknown as {
          __lingerSetUpdateProgress: (payload: unknown) => void;
        }
      ).__lingerSetUpdateProgress(null),
    ).not.toThrow();
  });
});

it.each(["en", "zh-CN"] as const)(
  "sanitizes arbitrary query errors while preserving the offline allowlist (%s)",
  (language) => {
    const leak = encodeURIComponent("ENOENT: open /run/mock-host/daemon.sock");
    openOfflinePage(
      `?lang=${language}&server=http://127.0.0.1:48210&error=${leak}`,
      language,
    );
    expect(document.getElementById("code")?.textContent).not.toMatch(
      /ENOENT|daemon\.sock|\/run\/mock-host/,
    );
    expect(document.getElementById("hint")?.textContent).not.toMatch(
      /ENOENT|daemon\.sock|\/run\/mock-host/,
    );

    openOfflinePage(
      "?server=http://127.0.0.1:48210&error=invalid-server",
      language,
    );
    expect(document.getElementById("code")?.textContent).toBe("invalid-server");
    expect(document.getElementById("hint")?.textContent).toBe(
      language === "zh-CN"
        ? zhCN.offline.invalidServer
        : offlineMessages.invalidServer.source,
    );

    openOfflinePage(
      "?server=http://127.0.0.1:48210&error=-ERR_CONNECTION_REFUSED",
      language,
    );
    expect(document.getElementById("code")?.textContent).toBe(
      "-ERR_CONNECTION_REFUSED",
    );
    expect(document.body.classList.contains("editing")).toBe(false);
  },
);

describe("#3600 strict query error redaction", () => {
  it.each(["en", "zh-CN"] as const)(
    "does not expose failed, title, or detail query text (%s)",
    (language) => {
      const failed = "file:///home/x";
      const title = "sk_live_123";
      const detail = "127.0.0.1:18789";
      openOfflinePage(
        `?failed=${encodeURIComponent(failed)}&title=${encodeURIComponent(title)}&detail=${encodeURIComponent(detail)}`,
        language,
      );
      const text = document.body.textContent ?? "";
      expect(text).not.toContain(failed);
      expect(text).not.toContain(title);
      expect(text).not.toContain(detail);
      expect(document.getElementById("err-pre")?.textContent).not.toContain(
        failed,
      );
      expect(document.getElementById("title")?.textContent).not.toContain(
        title,
      );
      expect(
        document.getElementById("progress-status")?.textContent,
      ).not.toContain(detail);
    },
  );
});

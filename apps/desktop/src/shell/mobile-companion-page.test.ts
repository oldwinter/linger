// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Language } from "../i18n/language.js";
import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { localizePage } from "../i18n/page.js";
import type {
  LingerMobileCompanionApi,
  MobileCompanionCommand,
  MobileCompanionState,
} from "../shared/mobile-companion.js";
import { mobileCompanionMessages } from "./mobile-companion.messages.js";

const shellFile = (name: string): string =>
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), name),
    "utf8",
  );

const rawPage = shellFile("mobile-companion.html");
const messagesRuntime = shellFile("messages.html");

const SAMPLE_QR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" shape-rendering="crispEdges"><rect width="29" height="29" fill="#ffffff"/><path fill="#1a1a16" d="M4 4h7v1h-7z"/></svg>';

function makeState(
  overrides: Partial<MobileCompanionState> = {},
): MobileCompanionState {
  const now = Date.now();
  return {
    running: true,
    hostId: "host_1",
    hostName: "Studio Mac",
    desktopVersion: "0.16.20",
    tlsFingerprint: "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE",
    shortFingerprint: "A1B2-C3D4-E5F6-0718",
    addresses: {
      lan: ["192.168.1.42"],
      tailscale: ["100.64.12.8"],
    },
    listenPort: 48210,
    mdnsActive: true,
    config: {
      enabled: true,
      port: 48210,
      advertiseMdns: true,
      tls: true,
      customHost: "mac.tailnet.ts.net",
    },
    pairing: {
      pairId: "pair_1",
      pin: "482910",
      pairingUri:
        "lingerx://pair?v=1&host=mac.tailnet.ts.net&port=48210&tls=1&fp=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE&code=secret",
      qrSvg: SAMPLE_QR_SVG,
      expiresAt: now + 5 * 60 * 1000,
    },
    devices: [
      {
        deviceId: "dev_1",
        deviceName: "Alex's iPhone 16 Pro",
        platform: "ios",
        appVersion: "1.2.0",
        createdAt: new Date(now - 3_600_000).toISOString(),
        lastSeenAt: new Date(now - 10_000).toISOString(),
        sessionMode: "dedicated",
        activeSse: true,
        activeConnections: 1,
      },
      {
        deviceId: "dev_2",
        deviceName: "Pixel 9",
        platform: "android",
        appVersion: "1.2.0",
        createdAt: new Date(now - 7_200_000).toISOString(),
        lastSeenAt: new Date(now - 180_000).toISOString(),
        sessionMode: "delegated",
        activeSse: false,
        activeConnections: 0,
      },
    ],
    ...overrides,
  };
}

interface MountedPage {
  readonly run: ReturnType<typeof vi.fn>;
  readonly getState: ReturnType<typeof vi.fn>;
  readonly pushState: (state: MobileCompanionState) => void;
  readonly clipboardWrite: ReturnType<typeof vi.fn>;
}

async function mountPage(
  options: {
    readonly language?: Language;
    readonly initialState?: MobileCompanionState;
    readonly runImpl?: (
      command: MobileCompanionCommand,
    ) => Promise<MobileCompanionState>;
    readonly getStateImpl?: () => Promise<MobileCompanionState>;
    readonly clipboardImpl?: (text: string) => Promise<void>;
  } = {},
): Promise<MountedPage> {
  const language = options.language ?? "en";
  let current = options.initialState ?? makeState();
  let stateListener: ((state: MobileCompanionState) => void) | undefined;

  const getState = vi.fn(options.getStateImpl ?? (async () => current));
  const run = vi.fn(
    options.runImpl ??
      (async (command: MobileCompanionCommand) => {
        if (command.op === "device.revoke") {
          current = {
            ...current,
            devices: current.devices.filter(
              (device) => device.deviceId !== command.deviceId,
            ),
          };
        } else if (command.op === "device.revokeAll") {
          current = { ...current, devices: [] };
        } else if (command.op === "pairing.close") {
          const { pairing: _removed, ...rest } = current;
          current = rest;
        } else if (command.op === "pairing.open") {
          current = {
            ...current,
            pairing: {
              pairId: "pair_new",
              pin: "654321",
              pairingUri: "lingerx://pair?v=1&host=mac.tailnet.ts.net",
              qrSvg: SAMPLE_QR_SVG,
              expiresAt: Date.now() + 5 * 60 * 1000,
            },
          };
        } else if (command.op === "config.update") {
          const customHost =
            command.patch.customHost === undefined
              ? current.config.customHost
              : command.patch.customHost || undefined;
          const enabled = command.patch.enabled ?? current.config.enabled;
          current = {
            ...current,
            running: enabled,
            listenPort: command.patch.port ?? current.config.port,
            config: {
              enabled,
              port: command.patch.port ?? current.config.port,
              tls: command.patch.tls ?? current.config.tls,
              advertiseMdns:
                command.patch.advertiseMdns ?? current.config.advertiseMdns,
              ...(customHost ? { customHost } : {}),
            },
          };
        }
        return current;
      }),
  );

  const api: LingerMobileCompanionApi = {
    getState,
    onState: (listener) => {
      stateListener = listener;
      return () => {
        if (stateListener === listener) stateListener = undefined;
      };
    },
    run,
  };
  (
    window as unknown as { lingerMobileCompanion: LingerMobileCompanionApi }
  ).lingerMobileCompanion = api;

  const clipboardWrite = vi.fn(options.clipboardImpl ?? (async () => {}));
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: clipboardWrite },
  });

  const page = localizePage(
    rawPage,
    messagesRuntime,
    mobileCompanionMessages,
    language,
  );
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/u.exec(page);
  expect(bodyMatch).not.toBeNull();
  const body = bodyMatch![1]!;
  const jsonMatch =
    /<script type="application\/json" id="linger-messages">([\s\S]*?)<\/script>/u.exec(
      body,
    );
  expect(jsonMatch).not.toBeNull();

  const scriptMatch = /<script>([\s\S]*)<\/script>/u.exec(body);
  expect(scriptMatch).not.toBeNull();

  document.body.innerHTML = body.replace(/<script[\s\S]*<\/script>/u, "");
  const json = document.createElement("script");
  json.type = "application/json";
  json.id = "linger-messages";
  json.textContent = jsonMatch![1]!;
  document.body.appendChild(json);

  new Function(scriptMatch![1]!)();

  await Promise.resolve();
  await Promise.resolve();

  return {
    run,
    getState,
    clipboardWrite,
    pushState: (next) => {
      current = next;
      stateListener?.(next);
    },
  };
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-26T12:00:00.000Z"));
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("mobile-companion.html UX, accessibility, security, and dark mode", () => {
  it("requires explicit inline confirmation for Revoke and Revoke All, supports Cancel and Escape, and manages focus", async () => {
    const mounted = await mountPage();

    const revokeBtn = document.querySelector<HTMLButtonElement>(
      'button[data-revoke-device-id="dev_1"]',
    )!;
    expect(revokeBtn).not.toBeNull();
    revokeBtn.click();

    // First click must never revoke immediately.
    expect(mounted.run).not.toHaveBeenCalled();
    const confirmGroup = document.querySelector(".device-confirm");
    expect(confirmGroup?.textContent).toContain("Revoke Alex's iPhone 16 Pro?");
    const cancelBtn = document.querySelector<HTMLButtonElement>(
      'button[data-confirm-cancel="device"]',
    )!;
    expect(document.activeElement).toBe(cancelBtn);

    // Clicking Cancel sends no command and restores focus to the device Revoke trigger.
    cancelBtn.click();
    expect(mounted.run).not.toHaveBeenCalled();
    expect(document.querySelector(".device-confirm")).toBeNull();
    expect(document.activeElement).toBe(
      document.querySelector('button[data-revoke-device-id="dev_1"]'),
    );

    // Re-open confirmation and cancel via Escape key.
    document
      .querySelector<HTMLButtonElement>(
        'button[data-revoke-device-id="dev_1"]',
      )!
      .click();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(mounted.run).not.toHaveBeenCalled();
    expect(document.querySelector(".device-confirm")).toBeNull();
    expect(document.activeElement).toBe(
      document.querySelector('button[data-revoke-device-id="dev_1"]'),
    );

    // Confirm Revoke executes device.revoke.
    document
      .querySelector<HTMLButtonElement>(
        'button[data-revoke-device-id="dev_1"]',
      )!
      .click();
    document
      .querySelector<HTMLButtonElement>(
        'button[data-confirm-revoke-device-id="dev_1"]',
      )!
      .click();
    await flushMicrotasks();
    expect(mounted.run).toHaveBeenCalledWith({
      op: "device.revoke",
      deviceId: "dev_1",
    });

    // Revoke All names the exact remaining count (1 -> singular) and requires confirmation.
    const revokeAllBtn = document.getElementById(
      "revoke-all-btn",
    ) as HTMLButtonElement;
    revokeAllBtn.click();
    expect(mounted.run).toHaveBeenCalledTimes(1);
    const revokeAllConfirm = document.getElementById("revoke-all-confirm")!;
    expect(revokeAllConfirm.classList.contains("hidden")).toBe(false);
    expect(
      document.getElementById("revoke-all-confirm-text")?.textContent,
    ).toBe("Revoke 1 paired device? It will lose access immediately.");
    expect(document.activeElement).toBe(
      document.getElementById("cancel-revoke-all-btn"),
    );

    // Escape cancels Revoke All and restores focus to Revoke All button.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(revokeAllConfirm.classList.contains("hidden")).toBe(true);
    expect(document.activeElement).toBe(revokeAllBtn);
    expect(mounted.run).toHaveBeenCalledTimes(1);

    // Confirm Revoke All executes device.revokeAll.
    revokeAllBtn.click();
    document.getElementById("confirm-revoke-all-btn")!.click();
    await flushMicrotasks();
    expect(mounted.run).toHaveBeenLastCalledWith({ op: "device.revokeAll" });
    expect(document.getElementById("devices-count")?.textContent).toBe("0");
  });

  it("locks controls with busy copy during in-flight commands and restores enabled state in finally even on rejection", async () => {
    let rejectRun!: (reason: Error) => void;
    const mounted = await mountPage({
      runImpl: () =>
        new Promise<MobileCompanionState>((_resolve, reject) => {
          rejectRun = reject;
        }),
    });

    // Make settings dirty so Save Settings is enabled.
    const portInput = document.getElementById("input-port") as HTMLInputElement;
    portInput.value = "48215";
    portInput.dispatchEvent(new Event("input"));

    const saveBtn = document.getElementById(
      "save-settings-btn",
    ) as HTMLButtonElement;
    const openPairBtn = document.getElementById(
      "open-pair-btn",
    ) as HTMLButtonElement;
    const toggle = document.getElementById(
      "toggle-enabled",
    ) as HTMLInputElement;

    saveBtn.click();
    expect(mounted.run).toHaveBeenCalledTimes(1);
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.textContent).toBe("Saving\u2026");
    expect(openPairBtn.disabled).toBe(true);
    expect(toggle.disabled).toBe(true);
    expect(portInput.disabled).toBe(true);

    // Conflicting concurrent clicks are ignored while in flight.
    openPairBtn.click();
    expect(mounted.run).toHaveBeenCalledTimes(1);

    // Rejecting the IPC promise restores controls and surfaces sanitized error without discarding edits.
    rejectRun(new Error("Port already in use"));
    await flushMicrotasks();

    expect(saveBtn.disabled).toBe(false);
    expect(saveBtn.textContent).toBe("Save Settings");
    expect(openPairBtn.disabled).toBe(false);
    expect(toggle.disabled).toBe(false);
    expect(portInput.disabled).toBe(false);
    expect(portInput.value).toBe("48215");
    expect(document.getElementById("error-banner")?.textContent).toBe(
      "Action failed. Please try again.",
    );
    expect(
      document.getElementById("unsaved-badge")?.classList.contains("hidden"),
    ).toBe(false);
  });

  it("reverts gateway switch state cleanly when toggle command rejects", async () => {
    await mountPage({
      runImpl: async () => {
        throw new Error("Gateway failed to stop");
      },
    });

    const toggle = document.getElementById(
      "toggle-enabled",
    ) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    toggle.checked = false;
    toggle.dispatchEvent(new Event("change"));
    await flushMicrotasks();

    expect(toggle.checked).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.disabled).toBe(false);
    expect(document.getElementById("error-banner")?.textContent).toBe(
      "Action failed. Please try again.",
    );
  });

  it("provides one-click Copy PIN, Copy TLS Pin, and Copy Pairing Link with Copied feedback, aria-live announcements, and failure handling", async () => {
    const mounted = await mountPage();
    const liveStatus = document.getElementById("live-status")!;
    const copyPinBtn = document.getElementById(
      "copy-pin-btn",
    ) as HTMLButtonElement;
    const copyTlsBtn = document.getElementById(
      "copy-tls-pin-btn",
    ) as HTMLButtonElement;
    const copyUriBtn = document.getElementById(
      "copy-uri-btn",
    ) as HTMLButtonElement;

    // Copy PIN writes raw 6-digit PIN without space and announces politely.
    copyPinBtn.click();
    await flushMicrotasks();
    expect(mounted.clipboardWrite).toHaveBeenCalledWith("482910");
    expect(copyPinBtn.textContent).toBe("Copied");
    expect(liveStatus.textContent).toBe("Pairing PIN copied to clipboard.");

    vi.advanceTimersByTime(1600);
    expect(copyPinBtn.textContent).toBe("Copy PIN");

    // Copy TLS Pin writes the full base64url SPKI digest (tlsFingerprint).
    copyTlsBtn.click();
    await flushMicrotasks();
    expect(mounted.clipboardWrite).toHaveBeenLastCalledWith(
      "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE",
    );
    expect(copyTlsBtn.textContent).toBe("Copied");
    expect(liveStatus.textContent).toBe("TLS Pin copied to clipboard.");

    vi.advanceTimersByTime(1600);
    expect(copyTlsBtn.textContent).toBe("Copy TLS Pin");

    // Copy Pairing Link succeeds through IPC.
    copyUriBtn.click();
    await flushMicrotasks();
    expect(mounted.run).toHaveBeenCalledWith({ op: "pairing.copyUri" });
    expect(copyUriBtn.textContent).toBe("Copied");
    expect(liveStatus.textContent).toBe("Pairing link copied to clipboard.");

    // Clipboard failure shows error banner and does NOT flash Copied.
    mounted.clipboardWrite.mockRejectedValueOnce(new Error("denied"));
    copyPinBtn.click();
    await flushMicrotasks();
    expect(copyPinBtn.textContent).toBe("Copy PIN");
    expect(document.getElementById("error-banner")?.textContent).toBe(
      "Could not copy to clipboard.",
    );
  });

  it("tracks settingsDirty accurately against saved state and shows TLS disabled warning immediately", async () => {
    const mounted = await mountPage();

    const unsavedBadge = document.getElementById("unsaved-badge")!;
    const saveBtn = document.getElementById(
      "save-settings-btn",
    ) as HTMLButtonElement;
    const tlsCheckbox = document.getElementById(
      "input-tls",
    ) as HTMLInputElement;
    const tlsWarning = document.getElementById("tls-warning")!;
    const portInput = document.getElementById("input-port") as HTMLInputElement;

    // Clean on initial load.
    expect(unsavedBadge.classList.contains("hidden")).toBe(true);
    expect(saveBtn.disabled).toBe(true);
    expect(tlsWarning.classList.contains("hidden")).toBe(true);

    // Unchecking Require TLS 1.3 immediately reveals warning and marks settings dirty.
    tlsCheckbox.checked = false;
    tlsCheckbox.dispatchEvent(new Event("change"));
    expect(tlsWarning.classList.contains("hidden")).toBe(false);
    expect(tlsWarning.textContent).toContain("will not be encrypted");
    expect(unsavedBadge.classList.contains("hidden")).toBe(false);
    expect(saveBtn.disabled).toBe(false);

    // Re-checking restores clean state automatically.
    tlsCheckbox.checked = true;
    tlsCheckbox.dispatchEvent(new Event("change"));
    expect(tlsWarning.classList.contains("hidden")).toBe(true);
    expect(unsavedBadge.classList.contains("hidden")).toBe(true);
    expect(saveBtn.disabled).toBe(true);

    // Invalid port blocks save with error message.
    portInput.value = "80";
    portInput.dispatchEvent(new Event("input"));
    expect(saveBtn.disabled).toBe(false);
    saveBtn.click();
    expect(mounted.run).not.toHaveBeenCalled();
    expect(document.getElementById("error-banner")?.textContent).toBe(
      "Port must be an integer between 1024 and 65535.",
    );

    // Valid edit saves and clears dirty badge.
    portInput.value = "48300";
    portInput.dispatchEvent(new Event("input"));
    saveBtn.click();
    await flushMicrotasks();
    expect(mounted.run).toHaveBeenCalledWith({
      op: "config.update",
      patch: {
        port: 48300,
        tls: true,
        advertiseMdns: true,
        customHost: "mac.tailnet.ts.net",
      },
    });
    expect(unsavedBadge.classList.contains("hidden")).toBe(true);
    expect(saveBtn.disabled).toBe(true);
  });

  it("renders human-readable sessionMode labels and shows calm pairing expiry explanation instead of hiding silently", async () => {
    const mounted = await mountPage();

    const listText = document.getElementById("device-list")?.textContent ?? "";
    expect(listText).toContain("Dedicated device session");
    expect(listText).toContain("Shared desktop session");
    expect(listText).not.toContain("delegated");

    const pairingBox = document.getElementById("pairing-box")!;
    const expiredBox = document.getElementById("pairing-expired-box")!;
    const openPairBtn = document.getElementById(
      "open-pair-btn",
    ) as HTMLButtonElement;

    expect(pairingBox.classList.contains("hidden")).toBe(false);
    expect(expiredBox.classList.contains("hidden")).toBe(true);
    expect(openPairBtn.textContent).toBe("Rotate Pairing Code");

    // Advance past the 5-minute expiry window: expired notice appears calmly.
    vi.advanceTimersByTime(5 * 60 * 1000 + 1000);
    expect(pairingBox.classList.contains("hidden")).toBe(true);
    expect(expiredBox.classList.contains("hidden")).toBe(false);
    expect(expiredBox.textContent).toContain("Pairing code expired");
    expect(openPairBtn.textContent).toBe("Open Pairing");

    // Main-process push with pairing removed keeps the expired notice visible.
    const { pairing: _dropped, ...withoutPairing } = makeState();
    mounted.pushState(withoutPairing);
    expect(expiredBox.classList.contains("hidden")).toBe(false);

    // Opening a new pairing clears the expired notice.
    openPairBtn.click();
    await flushMicrotasks();
    expect(expiredBox.classList.contains("hidden")).toBe(true);
    expect(pairingBox.classList.contains("hidden")).toBe(false);

    // Closing pairing manually does NOT show the expired notice.
    document.getElementById("close-pair-btn")!.click();
    await flushMicrotasks();
    expect(pairingBox.classList.contains("hidden")).toBe(true);
    expect(expiredBox.classList.contains("hidden")).toBe(true);
  });

  it("enforces switch ARIA semantics, strips unsafe QR SVG tags, and localizes all new UI strings in zh-CN", async () => {
    const xssSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>window.__xss=1</script><rect width="10" height="10" fill="#fff" onclick="alert(1)"/><path fill="#000" d="M1 1h2v2h-2z"/></svg>';
    await mountPage({
      language: "zh-CN",
      initialState: makeState({
        pairing: {
          pairId: "pair_zh",
          pin: "908172",
          pairingUri: "lingerx://pair?v=1",
          qrSvg: xssSvg,
          expiresAt: Date.now() + 60_000,
        },
        devices: [
          {
            deviceId: "dev_xss",
            deviceName: '<img src=x onerror="window.__xss=2">',
            platform: "ios",
            createdAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString(),
            sessionMode: "dedicated",
            activeSse: true,
            activeConnections: 1,
          },
        ],
      }),
    });

    // Switch accessibility semantics.
    const toggle = document.getElementById(
      "toggle-enabled",
    ) as HTMLInputElement;
    expect(toggle.getAttribute("role")).toBe("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe(
      zhCN.mobileCompanion.toggleGatewayTitle,
    );

    // XSS defenses: zero <script> or <img> elements injected.
    const qrFrame = document.getElementById("qr-frame")!;
    expect(qrFrame.querySelector("script")).toBeNull();
    expect(qrFrame.querySelector("rect")?.getAttribute("onclick")).toBeNull();
    expect(qrFrame.querySelector("path")).not.toBeNull();
    expect(
      document.getElementById("device-list")?.querySelector("img"),
    ).toBeNull();
    expect(document.querySelector(".device-name")?.textContent).toBe(
      '<img src=x onerror="window.__xss=2">',
    );

    // zh-CN localized copy across all new surfaces.
    expect(document.getElementById("copy-pin-btn")?.textContent).toBe(
      zhCN.mobileCompanion.copyPin,
    );
    expect(document.getElementById("copy-tls-pin-btn")?.textContent).toBe(
      zhCN.mobileCompanion.copyTlsPin,
    );
    expect(document.getElementById("device-list")?.textContent).toContain(
      zhCN.mobileCompanion.sessionDedicated,
    );
    expect(document.getElementById("unsaved-badge")?.textContent).toBe(
      zhCN.mobileCompanion.unsavedChanges,
    );
    expect(document.getElementById("tls-warning")?.textContent).toContain(
      zhCN.mobileCompanion.tlsDisableWarning,
    );

    // Structural CSS & CSP invariants.
    expect(rawPage).toContain("default-src 'none'");
    expect(rawPage).toContain("@media (prefers-color-scheme: dark)");
    expect(rawPage).toContain("--canvas: #07080a;");
    expect(rawPage).toContain("--surface: #121316;");
    expect(rawPage).toContain("--ink: #f5f5f7;");
    expect(rawPage).toContain(".switch input:focus-visible + .track");
    expect(rawPage).toContain("@media (prefers-reduced-motion: reduce)");
  });

  it("falls back to execCommand copy when navigator.clipboard.writeText rejects", async () => {
    const mounted = await mountPage({
      clipboardImpl: async () => {
        throw new Error("not focused");
      },
    });
    const prevExecCommand = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    });
    try {
      const copyPinBtn = document.getElementById(
        "copy-pin-btn",
      ) as HTMLButtonElement;
      const liveStatus = document.getElementById("live-status")!;

      copyPinBtn.click();
      await flushMicrotasks();

      expect(mounted.clipboardWrite).toHaveBeenCalledWith("482910");
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(copyPinBtn.textContent).toBe("Copied");
      expect(liveStatus.textContent).toBe("Pairing PIN copied to clipboard.");
      expect(
        document.getElementById("error-banner")?.classList.contains("hidden"),
      ).toBe(true);
    } finally {
      if (prevExecCommand) {
        Object.defineProperty(document, "execCommand", prevExecCommand);
      } else {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it("preserves open inline Revoke confirmation and dirty Gateway Settings during background state pushes, and announces restart error instead of saved", async () => {
    const mounted = await mountPage({
      runImpl: async (command) => {
        if (command.op === "config.update") {
          return makeState({
            running: false,
            config: {
              enabled: true,
              port: command.patch.port ?? 48210,
              tls: command.patch.tls ?? true,
              advertiseMdns: command.patch.advertiseMdns ?? true,
              customHost: command.patch.customHost ?? undefined,
            },
            error: "Address already in use on port 48444",
          });
        }
        return makeState();
      },
    });

    // Open inline Revoke confirmation and edit Gateway port.
    document
      .querySelector<HTMLButtonElement>(
        'button[data-revoke-device-id="dev_1"]',
      )!
      .click();
    const portInput = document.getElementById("input-port") as HTMLInputElement;
    portInput.value = "48444";
    portInput.dispatchEvent(new Event("input"));

    // Push a background state refresh from main process.
    mounted.pushState(makeState({ listenPort: 48210 }));

    // Open confirmation AND dirty form value must survive background refresh!
    expect(document.querySelector(".device-confirm")?.textContent).toContain(
      "Revoke Alex's iPhone 16 Pro?",
    );
    expect(portInput.value).toBe("48444");
    expect(
      document.getElementById("unsaved-badge")?.classList.contains("hidden"),
    ).toBe(false);

    // Save Settings when main process reports a gateway restart error in state.error.
    document.getElementById("save-settings-btn")!.click();
    await flushMicrotasks();

    expect(document.getElementById("error-banner")?.textContent).toBe(
      "Action failed. Please try again.",
    );
    expect(document.getElementById("live-status")?.textContent).toBe(
      "Action failed. Please try again.",
    );
    expect(document.getElementById("live-status")?.textContent).not.toContain(
      "Gateway settings saved.",
    );
  });

  it("formats platform labels as iOS/Android, maps EADDRINUSE errors cleanly in en and zh-CN, and keeps WCAG AA contrast colors", async () => {
    await mountPage({
      language: "en",
      initialState: makeState({
        running: false,
        error: "listen EADDRINUSE: address already in use 0.0.0.0:48210",
      }),
    });

    const listText = document.getElementById("device-list")?.textContent ?? "";
    expect(listText).toContain("iOS · v1.2.0");
    expect(listText).toContain("Android · v1.2.0");
    expect(listText).not.toContain("ios · v1.2.0");
    expect(listText).not.toContain("android · v1.2.0");

    expect(document.getElementById("error-banner")?.textContent).toBe(
      "Port 48210 is already in use by another app. Change Listen Port in Gateway Settings below and click Save Settings.",
    );

    await mountPage({
      language: "zh-CN",
      initialState: makeState({
        running: false,
        error: "listen EADDRINUSE: address already in use 0.0.0.0:48210",
      }),
    });
    expect(document.getElementById("error-banner")?.textContent).toBe(
      zhCN.mobileCompanion.errPortInUse.replace("{port}", "48210"),
    );

    expect(rawPage).toContain("--ok: #166528;");
    expect(rawPage).toContain("--danger-solid: #c83717;");
  });

  it("shows pairing completion and success without flashing expired, and surfaces locked/session_unavailable/disabled/loopback guidance", async () => {
    const mounted = await mountPage({
      initialState: makeState({
        reachableUrls: [
          "https://mac.tailnet.ts.net:48210",
          "https://192.168.1.42:48210",
        ],
      }),
    });

    // Switch label explicitly shows On, and full https URL is copyable.
    expect(document.getElementById("toggle-label")?.textContent).toBe("On");
    expect(document.getElementById("addresses")?.textContent).toContain(
      "https://mac.tailnet.ts.net:48210",
    );
    const copyAddrBtn = document.getElementById(
      "copy-address-btn",
    ) as HTMLButtonElement;
    expect(copyAddrBtn.classList.contains("hidden")).toBe(false);
    copyAddrBtn.click();
    await flushMicrotasks();
    expect(mounted.clipboardWrite).toHaveBeenCalledWith(
      "https://mac.tailnet.ts.net:48210",
    );

    const outcomeBox = document.getElementById("pairing-outcome-box")!;
    const expiredBox = document.getElementById("pairing-expired-box")!;

    // Transition 1: pairing in progress (minting session) shows completing notice, NOT expired.
    const { pairing: _drop1, ...completingBase } = makeState({
      pairingInProgress: true,
    });
    mounted.pushState(completingBase);
    expect(outcomeBox.classList.contains("hidden")).toBe(false);
    expect(outcomeBox.textContent).toContain("Completing pairing");
    expect(expiredBox.classList.contains("hidden")).toBe(true);

    // Transition 2: pairing succeeds shows positive success notice, NEVER expired.
    const { pairing: _drop2, ...succeededBase } = makeState({
      pairingInProgress: false,
      lastPairingOutcome: {
        kind: "paired",
        at: Date.now(),
        deviceName: "Alex's iPhone 16 Pro",
      },
    });
    mounted.pushState(succeededBase);
    expect(outcomeBox.classList.contains("hidden")).toBe(false);
    expect(outcomeBox.classList.contains("notice-ok")).toBe(true);
    expect(outcomeBox.textContent).toContain(
      "Paired with Alex's iPhone 16 Pro.",
    );
    expect(expiredBox.classList.contains("hidden")).toBe(true);

    // Locked outcome shows locked notice, not expired.
    const { pairing: _drop3, ...lockedBase } = makeState({
      lastPairingOutcome: { kind: "locked", at: Date.now() },
    });
    mounted.pushState(lockedBase);
    expect(outcomeBox.classList.contains("hidden")).toBe(false);
    expect(outcomeBox.textContent).toContain("Pairing locked");
    expect(expiredBox.classList.contains("hidden")).toBe(true);

    // Session unavailable shows sign-in guidance, not expired.
    const { pairing: _drop4, ...unavailBase } = makeState({
      lastPairingOutcome: { kind: "session_unavailable", at: Date.now() },
    });
    mounted.pushState(unavailBase);
    expect(outcomeBox.classList.contains("hidden")).toBe(false);
    expect(outcomeBox.textContent).toContain("Sign in to LingerX");
    expect(expiredBox.classList.contains("hidden")).toBe(true);

    // Loopback-only disables Open Pairing and explains how to make host reachable.
    const { pairing: _drop5, ...loopbackBase } = makeState({
      addresses: { lan: [], tailscale: [] },
      reachableUrls: [],
      config: {
        enabled: true,
        port: 48210,
        advertiseMdns: true,
        tls: true,
      },
    });
    mounted.pushState(loopbackBase);
    expect(
      (document.getElementById("open-pair-btn") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      document
        .getElementById("pair-unreachable-hint")
        ?.classList.contains("hidden"),
    ).toBe(false);
    expect(
      document.getElementById("pair-unreachable-hint")?.textContent,
    ).toContain("No LAN or Tailscale address detected");

    // Disabled gateway shows Off label and inline enable guidance.
    const { pairing: _drop6, ...disabledBase } = makeState({
      running: false,
      config: {
        enabled: false,
        port: 48210,
        advertiseMdns: true,
        tls: true,
      },
    });
    mounted.pushState(disabledBase);
    expect(document.getElementById("toggle-label")?.textContent).toBe("Off");
    expect(
      document
        .getElementById("pair-disabled-hint")
        ?.classList.contains("hidden"),
    ).toBe(false);
    expect(
      document.getElementById("pair-disabled-hint")?.textContent,
    ).toContain("Turn on Mobile Companion above to start pairing.");
  });

  it("keeps engineering connection details collapsed by default so pairing and devices stay above the fold", async () => {
    await mountPage();

    const details = document.getElementById(
      "connection-details",
    ) as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.querySelector("#host-name")?.textContent).toBe("Studio Mac");
    expect(details.querySelector("#addresses")?.textContent).toContain(
      "192.168.1.42",
    );
    expect(details.querySelector("#fingerprint")?.textContent).toContain(
      "A1B2-C3D4-E5F6-0718",
    );
    expect(document.getElementById("status-badge")?.textContent).toBe(
      "Ready to pair",
    );
  });

  it.each(["en", "zh-CN"] as const)(
    "#3544 (%s): sanitizes raw IPC Error/string rejections and INTERNAL_ERROR banners while preserving known safe localized errors",
    async (language) => {
      const SYNTHETIC_LEAK =
        "ENOENT: no such file or directory, open '/var/folders/xx/synthetic-sandbox/daemon.sock' at connectLocalSocket (/app/internal/ipc.js:142:11)";
      const LEAK_TOKENS = [
        "/var/folders",
        "daemon.sock",
        "ENOENT",
        "/app/internal/",
        "connectLocalSocket",
        "ipc.js:142",
      ];
      const expectedGeneric =
        language === "zh-CN"
          ? "\u64cd\u4f5c\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\u3002"
          : "Action failed. Please try again.";
      const expectedEnable =
        language === "zh-CN"
          ? zhCN.mobileCompanion.errEnableBeforePairing
          : String(mobileCompanionMessages.errEnableBeforePairing.source);
      const expectedNoReachable =
        language === "zh-CN"
          ? zhCN.mobileCompanion.errNoReachableAddress
          : String(mobileCompanionMessages.errNoReachableAddress.source);
      const expectedNotOpen =
        language === "zh-CN"
          ? zhCN.mobileCompanion.errPairingNotOpen
          : String(mobileCompanionMessages.errPairingNotOpen.source);
      const expectedPortInUse = (
        language === "zh-CN"
          ? zhCN.mobileCompanion.errPortInUse
          : String(mobileCompanionMessages.errPortInUse.source)
      ).replace("{port}", "48210");

      const consoleErrorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);

      let nextRunBehavior: () => Promise<MobileCompanionState> = async () => {
        throw new Error(SYNTHETIC_LEAK);
      };
      let nextGetStateBehavior: () => Promise<MobileCompanionState> =
        async () => makeState();

      const mounted = await mountPage({
        language,
        initialState: makeState(),
        runImpl: async () => nextRunBehavior(),
        getStateImpl: async () => nextGetStateBehavior(),
      });

      const banner = document.getElementById("error-banner")!;
      const liveStatus = document.getElementById("live-status")!;
      const openPairBtn = document.getElementById(
        "open-pair-btn",
      ) as HTMLButtonElement;
      const refreshBtn = document.getElementById(
        "refresh-btn",
      ) as HTMLButtonElement;
      const copyUriBtn = document.getElementById(
        "copy-uri-btn",
      ) as HTMLButtonElement;

      const assertSanitizedBanner = (expectedText: string) => {
        expect(banner.classList.contains("hidden")).toBe(false);
        expect(banner.textContent).toBe(expectedText);
        for (const token of LEAK_TOKENS) {
          expect(banner.textContent).not.toContain(token);
          expect(liveStatus.textContent).not.toContain(token);
        }
      };

      // Benign initial render stays clean with hidden banner.
      expect(banner.classList.contains("hidden")).toBe(true);

      // 1. run() rejects with raw Error containing host path, Unix socket, and stack trace.
      openPairBtn.click();
      await flushMicrotasks();
      assertSanitizedBanner(expectedGeneric);

      const rejectNonError = (reason: unknown): Promise<MobileCompanionState> =>
        Reflect.apply(Promise.reject, Promise, [reason]);

      // 2. run() rejects with raw string.
      nextRunBehavior = () => rejectNonError(SYNTHETIC_LEAK);
      openPairBtn.click();
      await flushMicrotasks();
      assertSanitizedBanner(expectedGeneric);

      // 3. run() rejects with structured INTERNAL_ERROR or unmapped code object.
      nextRunBehavior = () =>
        rejectNonError({ code: "INTERNAL_ERROR", message: SYNTHETIC_LEAK });
      openPairBtn.click();
      await flushMicrotasks();
      assertSanitizedBanner(expectedGeneric);

      nextRunBehavior = () =>
        rejectNonError({ code: "UNKNOWN_IPC_FAULT", message: SYNTHETIC_LEAK });
      openPairBtn.click();
      await flushMicrotasks();
      assertSanitizedBanner(expectedGeneric);

      // 4. refreshState() (getState rejection) also sanitizes raw Error.
      nextGetStateBehavior = async () => {
        throw new Error(SYNTHETIC_LEAK);
      };
      refreshBtn.click();
      await flushMicrotasks();
      assertSanitizedBanner(expectedGeneric);

      // 5. copyUriBtn catch block sanitizes raw Error in both #error-banner and aria-live status.
      nextRunBehavior = async () => {
        throw new Error(SYNTHETIC_LEAK);
      };
      copyUriBtn.click();
      await flushMicrotasks();
      assertSanitizedBanner(expectedGeneric);
      expect(liveStatus.textContent).toBe(expectedGeneric);

      // Successful refresh clears localError before testing state.error sanitization.
      nextGetStateBehavior = async () => makeState();
      refreshBtn.click();
      await flushMicrotasks();
      expect(banner.classList.contains("hidden")).toBe(true);

      // 6. state.error with raw host path/socket/stack trace is sanitized too.
      mounted.pushState(
        makeState({
          running: false,
          error: SYNTHETIC_LEAK,
        }),
      );
      assertSanitizedBanner(expectedGeneric);

      // Restore live running state before testing known safe errors.
      mounted.pushState(makeState());
      expect(banner.classList.contains("hidden")).toBe(true);

      // 7. Known safe localized errors (including Electron IPC-wrapped messages & EADDRINUSE) still render cleanly.
      for (const [thrown, expectedText] of [
        [
          new Error(
            `Error invoking remote method 'mobile-companion.run': Error: ${expectedEnable}`,
          ),
          expectedEnable,
        ],
        [
          new Error(
            `Error invoking remote method 'mobile-companion.run': Error: ${expectedNoReachable}`,
          ),
          expectedNoReachable,
        ],
        [
          new Error(
            `Error invoking remote method 'mobile-companion.run': Error: ${expectedNotOpen}`,
          ),
          expectedNotOpen,
        ],
        [
          new Error("listen EADDRINUSE: address already in use 0.0.0.0:48210"),
          expectedPortInUse,
        ],
      ] as const) {
        nextRunBehavior = async () => {
          throw thrown;
        };
        openPairBtn.click();
        await flushMicrotasks();
        assertSanitizedBanner(expectedText);
      }

      // Main-process pre-formatted errPortInUse in state.error is preserved verbatim.
      mounted.pushState(
        makeState({
          running: false,
          error: expectedPortInUse,
        }),
      );
      assertSanitizedBanner(expectedPortInUse);

      expect(consoleErrorSpy).not.toHaveBeenCalled();
    },
  );
});

describe("#3600 malformed mobile companion state contract", () => {
  it.each(["en", "zh-CN"] as const)(
    "keeps rendering and controls usable for malformed state pushes (%s)",
    async (language) => {
      const consoleErrors: unknown[] = [];
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation((...args: unknown[]) => consoleErrors.push(args));
      const mounted = await mountPage({ language });
      const malformed = [
        null,
        [null],
        { bad: true },
        { config: null, devices: [] },
        { ...makeState(), devices: [null] },
      ];
      for (const next of malformed) {
        expect(() =>
          mounted.pushState(next as unknown as MobileCompanionState),
        ).not.toThrow();
      }
      const refresh = document.getElementById(
        "refresh-btn",
      ) as HTMLButtonElement;
      expect(() => refresh.click()).not.toThrow();
      await flushMicrotasks();
      expect(
        document.getElementById("toggle-enabled")?.hasAttribute("disabled"),
      ).toBe(false);
      expect(consoleErrors).toHaveLength(0);
      consoleError.mockRestore();
    },
  );
});

describe("#3600 mobile EADDRINUSE port validation", () => {
  it.each(["en", "zh-CN"] as const)(
    "rejects path-bearing ports and preserves numeric port-in-use copy (%s)",
    async (language) => {
      const malicious = {
        code: "EADDRINUSE",
        port: "ENOENT: open '/run/mock-host/daemon.sock' at ipc.js:142",
      };
      const mounted = await mountPage({
        language,
        initialState: makeState({
          running: false,
          error: malicious as unknown as MobileCompanionState["error"],
        }),
      });
      const banner = document.getElementById("error-banner")!;
      const live = document.getElementById("live-status")!;
      expect(`${banner.textContent} ${live.textContent}`).not.toMatch(
        /\/run\/mock-host|daemon\.sock|ENOENT|ipc\.js/,
      );
      expect(banner.textContent).toBe(
        language === "zh-CN"
          ? "\u64cd\u4f5c\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\u3002"
          : "Action failed. Please try again.",
      );
      mounted.pushState(
        makeState({
          running: false,
          error: {
            code: "EADDRINUSE",
            port: 48210,
          } as unknown as MobileCompanionState["error"],
        }),
      );
      expect(banner.textContent).toContain("48210");
      mounted.pushState(
        makeState({
          running: false,
          error: {
            code: "EADDRINUSE",
            port: "48210",
          } as unknown as MobileCompanionState["error"],
        }),
      );
      expect(banner.textContent).toContain("48210");
    },
  );
});

describe("#3672 nested malformed mobile companion payload hardening", () => {
  it.each(["en", "zh-CN"] as const)(
    "normalizes non-string customHost, address entries, and pairing.pin without polluting currentState (%s)",
    async (language) => {
      const consoleErrors: unknown[] = [];
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation((...args: unknown[]) => consoleErrors.push(args));
      const mounted = await mountPage({ language });

      const malformedNested = makeState({
        config: {
          enabled: true,
          port: 48210,
          advertiseMdns: true,
          tls: true,
          customHost: 12345 as unknown as string,
        },
        addresses: {
          lan: [123, null, "192.168.1.42"] as unknown as string[],
          tailscale: [{ bad: true }, "100.64.12.8"] as unknown as string[],
        },
        pairing: {
          pairId: "pair_1",
          pin: null as unknown as string,
          pairingUri: "lingerx://pair?v=1",
          qrSvg: SAMPLE_QR_SVG,
          expiresAt: Date.now() + 300_000,
        },
      });

      expect(() => mounted.pushState(malformedNested)).not.toThrow();

      const addressesText =
        document.getElementById("addresses")?.textContent ?? "";
      expect(addressesText).toContain("https://192.168.1.42:48210");
      expect(addressesText).toContain("https://100.64.12.8:48210");
      expect(addressesText).not.toContain("12345");
      expect(addressesText).not.toContain("[object Object]");
      expect(document.getElementById("pin-display")?.textContent).toBe("");
      const pinRow = document.getElementById("pin-display")?.parentElement;
      const copyPinBtn = document.getElementById(
        "copy-pin-btn",
      ) as HTMLButtonElement;
      expect(pinRow?.classList.contains("hidden")).toBe(true);
      expect(copyPinBtn.classList.contains("hidden")).toBe(true);
      expect(copyPinBtn.disabled).toBe(true);
      expect(
        (document.getElementById("input-custom-host") as HTMLInputElement)
          .value,
      ).toBe("");

      // Subsequent null state push and control sync must not throw from polluted state.
      expect(() =>
        mounted.pushState(null as unknown as MobileCompanionState),
      ).not.toThrow();
      const customHostInput = document.getElementById(
        "input-custom-host",
      ) as HTMLInputElement;
      customHostInput.value = "next.tailnet.ts.net";
      expect(() =>
        customHostInput.dispatchEvent(new Event("input", { bubbles: true })),
      ).not.toThrow();
      expect(
        document.getElementById("toggle-enabled")?.hasAttribute("disabled"),
      ).toBe(false);

      // Recovery with a valid state restores PIN formatting, PIN row visibility, and customHost.
      expect(() => mounted.pushState(makeState())).not.toThrow();
      expect(document.getElementById("pin-display")?.textContent).toBe(
        "482 910",
      );
      expect(pinRow?.classList.contains("hidden")).toBe(false);
      expect(copyPinBtn.classList.contains("hidden")).toBe(false);
      expect(copyPinBtn.disabled).toBe(false);
      expect(consoleErrors).toHaveLength(0);
      consoleError.mockRestore();
    },
  );
});

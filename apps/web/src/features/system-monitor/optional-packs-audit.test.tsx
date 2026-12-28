import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { browserRecords } from "@/features/teamhub/network-observation";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  getTranslation,
  resetLanguageForTest,
  setLanguage,
} from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import optionalPacksAuditUxZhCN from "@/i18n/locales/lingerx/optional-packs-audit-ux.zh-CN.json";
import NetworkActivityPanel from "./network-activity-panel";
import type {
  OptionalPackPlanView,
  OptionalPacksSnapshotView,
} from "./optional-packs-audit-section";
import {
  formatOptionalPackDuration,
  OptionalPacksAuditSection,
} from "./optional-packs-audit-section";

interface TestDesktopWindow {
  lingerDesktop?: {
    optionalPacks?: {
      getSnapshot: () => Promise<OptionalPacksSnapshotView | null>;
      previewInstall: (
        packId: "voice" | "computer-use" | "windows-shell",
      ) => Promise<OptionalPackPlanView | null>;
      install: (
        packId: "voice" | "computer-use" | "windows-shell",
        confirmed: boolean,
      ) => Promise<unknown>;
      cancel: (
        packId: "voice" | "computer-use" | "windows-shell",
      ) => Promise<boolean>;
    };
  };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  browserRecords(true);
  delete (window as TestDesktopWindow).lingerDesktop;
});

describe("OptionalPacksAuditSection in NetworkActivityPanel", () => {
  it("formats optional pack durations across all ranges in English and Chinese", async () => {
    const english = getTranslation().t;
    expect(formatOptionalPackDuration(0, english)).toBe("0 ms");
    expect(formatOptionalPackDuration(-1, english)).toBe("0 ms");
    expect(formatOptionalPackDuration(Number.NaN, english)).toBe("0 ms");
    expect(formatOptionalPackDuration(350, english)).toBe("350 ms");
    expect(formatOptionalPackDuration(999.6, english)).toBe("1s");
    expect(formatOptionalPackDuration(1000, english)).toBe("1s");
    expect(formatOptionalPackDuration(12400, english)).toBe("12.4s");
    expect(formatOptionalPackDuration(59960, english)).toBe("1m");
    expect(formatOptionalPackDuration(60000, english)).toBe("1m");
    expect(formatOptionalPackDuration(160782, english)).toBe("2m 41s");
    expect(formatOptionalPackDuration(3599600, english)).toBe("1h");
    expect(formatOptionalPackDuration(3900000, english)).toBe("1h 5m");
    expect(formatOptionalPackDuration(Number.POSITIVE_INFINITY, english)).toBe(
      "0 ms",
    );

    await setLanguage("zh-CN");
    const chinese = getTranslation().t;
    expect(formatOptionalPackDuration(0, chinese)).toBe("0 ms");
    expect(formatOptionalPackDuration(-1, chinese)).toBe("0 ms");
    expect(formatOptionalPackDuration(Number.NaN, chinese)).toBe("0 ms");
    expect(formatOptionalPackDuration(350, chinese)).toBe("350 ms");
    expect(formatOptionalPackDuration(999.6, chinese)).toBe("1 \u79d2");
    expect(formatOptionalPackDuration(1000, chinese)).toBe("1 \u79d2");
    expect(formatOptionalPackDuration(12400, chinese)).toBe("12.4 \u79d2");
    expect(formatOptionalPackDuration(59960, chinese)).toBe("1 \u5206\u949f");
    expect(formatOptionalPackDuration(60000, chinese)).toBe("1 \u5206\u949f");
    expect(formatOptionalPackDuration(160782, chinese)).toBe(
      "2 \u5206 41 \u79d2",
    );
    expect(formatOptionalPackDuration(3599600, chinese)).toBe("1 \u5c0f\u65f6");
    expect(formatOptionalPackDuration(3900000, chinese)).toBe(
      "1 \u5c0f\u65f6 5 \u5206\u949f",
    );
    expect(formatOptionalPackDuration(Number.POSITIVE_INFINITY, chinese)).toBe(
      "0 ms",
    );
  });

  it("scopes optional pack actions to their localized pack names", async () => {
    const snapshot: OptionalPacksSnapshotView = {
      profile: "slim",
      target: "darwin-arm64",
      packs: [
        {
          id: "voice",
          label: "Voice Calls & Meeting Recorder",
          description: "Voice runtime",
          mode: "expert",
          required: false,
          state: "not-installed",
          supported: true,
          extractTo: "extensions/voice",
          requiresCodesignVerification: false,
        },
        {
          id: "computer-use",
          label: "Computer-Use & Browser Agent",
          description: "Browser agent",
          mode: "expert",
          required: false,
          state: "downloading",
          supported: true,
          extractTo: "extensions/computer-use",
          requiresCodesignVerification: true,
        },
      ],
      installAudit: null,
      downloadHistory: [],
    };
    (window as TestDesktopWindow).lingerDesktop = {
      optionalPacks: {
        getSnapshot: vi.fn(async () => snapshot),
        previewInstall: vi.fn(async () => null),
        install: vi.fn(async () => ({})),
        cancel: vi.fn(async () => true),
      },
    };

    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <OptionalPacksAuditSection local />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const section = await screen.findByTestId("optional-packs-audit");
    const voiceCard = within(section).getByTestId("optional-pack-voice");
    const computerCard = within(section).getByTestId(
      "optional-pack-computer-use",
    );
    const reviewButton = within(voiceCard).getByRole("button", {
      name: "Review & install Voice Calls & Meeting Recorder",
    });
    const cancelButton = within(computerCard).getByRole("button", {
      name: "Cancel installing Computer-Use & Browser Agent",
    });
    expect(reviewButton.textContent).toBe("Review & install");
    expect(cancelButton.textContent).toBe("Cancel");
    expect(reviewButton.getAttribute("data-voice-risk")).toBe("never");
    expect(cancelButton.getAttribute("data-voice-risk")).toBe("never");
  });

  it("renders slim profile, pack statuses, Wave 3 install-audit.json, and pre-download transparency confirmation", async () => {
    const voicePlan: OptionalPackPlanView = {
      packId: "voice",
      label: "Voice Calls & Meeting Recorder",
      description: "LiveKit SFU, FFmpeg, and voice runtime.",
      mode: "expert",
      required: false,
      version: "0.16.20",
      target: "darwin-arm64",
      primaryDomain: "github.com",
      primaryUrl:
        "https://github.com/oldwinter/linger/releases/download/v0.16.20/voice-darwin-arm64.tar.zst",
      mirrorDomains: ["cdn.npmmirror.com"],
      mirrorUrls: [
        "https://cdn.npmmirror.com/linger/voice-darwin-arm64.tar.zst",
      ],
      sizeBytes: 29_800_000,
      sha256: "a".repeat(64),
      format: "tar.zst",
      extractTo: "extensions/voice",
      ed25519Verified: true,
      publicKeyFingerprint: "b".repeat(64),
      requiresCodesignVerification: false,
    };

    const snapshot: OptionalPacksSnapshotView = {
      profile: "slim",
      target: "darwin-arm64",
      packs: [
        {
          id: "voice",
          label: "Voice Calls & Meeting Recorder",
          description: "LiveKit SFU, FFmpeg, and voice runtime.",
          mode: "expert",
          required: false,
          state: "not-installed",
          supported: true,
          version: "0.16.20",
          sizeBytes: 29_800_000,
          extractTo: "extensions/voice",
          sourceDomain: "github.com",
          requiresCodesignVerification: false,
        },
        {
          id: "computer-use",
          label: "Computer-Use & Browser Agent",
          description: "CuaDriver and Playwright MCP.",
          mode: "expert",
          required: false,
          state: "installed",
          supported: true,
          version: "0.16.20",
          sizeBytes: 24_500_000,
          extractTo: "extensions/computer-use",
          sourceDomain: "github.com",
          sha256Verified: true,
          codesignVerified: true,
          requiresCodesignVerification: true,
          codesignTeamId: "YCK386LBJ7",
        },
      ],
      downloadHistory: [
        {
          id: "dl-1",
          at: Date.now(),
          packId: "computer-use",
          label: "Computer-Use & Browser Agent",
          version: "0.16.20",
          url: "https://github.com/oldwinter/linger/releases/download/v0.16.20/computer-use-darwin-arm64.tar.zst",
          domain: "github.com",
          boundary: "internet",
          sizeBytes: 24_500_000,
          receivedBytes: 24_500_000,
          resumedBytes: 0,
          expectedSha256: "c".repeat(64),
          actualSha256: "c".repeat(64),
          sha256Verified: true,
          codesignVerified: true,
          durationMs: 160782,
          status: "completed",
        },
      ],
      installAudit: {
        schema: "linger.web-installer-audit/v1",
        installerVersion: "0.16.20",
        startedAt: "2026-12-13T08:00:00Z",
        completedAt: "2026-12-13T08:00:10Z",
        platform: "darwin-arm64",
        installMode: "simple",
        mirrorMode: "cn",
        installDir: "/Applications/LingerX.app",
        status: "succeeded",
        manifest: {
          url: "https://github.com/oldwinter/linger/releases/download/channel-stable/app-manifest.json",
          signatureUrl:
            "https://github.com/oldwinter/linger/releases/download/channel-stable/app-manifest.json.sig",
          domain: "github.com",
          schema: 3,
          version: "0.16.20",
          channel: "stable",
          sha256: "d".repeat(64),
          ed25519Verified: true,
          publicKeyFingerprint: "e".repeat(64),
          usesBuiltInKey: true,
        },
        components: [
          {
            id: "core-shell",
            label: "LingerX Desktop Shell (Simple Mode)",
            mode: "simple",
            required: true,
            version: "0.16.20",
            url: "https://github.com/oldwinter/linger/releases/download/v0.16.20/LingerX-darwin-arm64.tar.zst",
            domain: "github.com",
            sizeBytes: 98_000_000,
            expectedSha256: "f".repeat(64),
            actualSha256: "f".repeat(64),
            sha256Verified: true,
            resumedBytes: 0,
            durationMs: 8200,
            extractTo: ".",
            status: "installed",
          },
        ],
        networkEvents: [],
      },
    };

    const previewInstall = vi.fn(async () => voicePlan);
    const install = vi.fn(async () => ({
      ...snapshot.packs[0]!,
      state: "installed",
      sha256Verified: true,
    }));

    (window as TestDesktopWindow).lingerDesktop = {
      optionalPacks: {
        getSnapshot: vi.fn(async () => snapshot),
        previewInstall,
        install,
        cancel: vi.fn(async () => true),
      },
    };

    const client = createHttpTeamHubClient({
      baseUrl: "http://127.0.0.1",
      fetchRequest: async () =>
        Response.json({ events: [], pending: [], confirm: false }),
    });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <NetworkActivityPanel tenantId="t" client={client} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const section = await screen.findByTestId("optional-packs-audit");
    expect(within(section).getByText(/Minimal \(Slim\)/)).toBeTruthy();
    expect(within(section).getByText(/Apple Team ID YCK386LBJ7/)).toBeTruthy();
    expect(
      within(section).getByTestId("web-installer-audit").textContent,
    ).toContain("LingerX Desktop Shell (Simple Mode)");
    expect(
      within(section).getByTestId("pack-download-history").textContent,
    ).toContain("2m 41s");

    // Clicking Review & install reveals source domain, URL, size, and SHA-256 before downloading.
    const reviewButton = within(section).getByRole("button", {
      name: "Review & install Voice Calls & Meeting Recorder",
    });
    expect(reviewButton.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(reviewButton);

    const preview = await screen.findByTestId("pack-install-preview");
    expect(preview.textContent).toContain(voicePlan.primaryUrl);
    expect(preview.textContent).toContain("Ed25519 manifest verified");
    expect(install).not.toHaveBeenCalled();

    const confirmBtn = within(preview).getByRole("button", {
      name: "Confirm & download",
    });
    expect(confirmBtn.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(install).toHaveBeenCalledWith("voice", true));
  });

  it("does not query desktop optional packs when connected to a remote TeamHub", async () => {
    const getSnapshot = vi.fn(async () => null);
    (window as TestDesktopWindow).lingerDesktop = {
      optionalPacks: {
        getSnapshot,
        previewInstall: vi.fn(async () => null),
        install: vi.fn(async () => ({})),
        cancel: vi.fn(async () => false),
      },
    };
    const client = createHttpTeamHubClient({
      baseUrl: "https://remote.example",
      fetchRequest: vi.fn<typeof fetch>(),
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <NetworkActivityPanel tenantId="t" client={client} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText(/This browser only/);
    expect(getSnapshot).not.toHaveBeenCalled();
    expect(screen.queryByTestId("optional-packs-audit")).toBeNull();
  });

  it("omits empty bootstrap audit fragments and localizes capability pack copy in zh-CN (#1458)", async () => {
    await setLanguage("zh-CN");
    const incompleteSnapshot: OptionalPacksSnapshotView = {
      profile: "slim",
      target: "darwin-arm64",
      packs: [
        {
          id: "voice",
          label: "Voice Calls & Meeting Recorder",
          description:
            "LiveKit SFU, audio-minimal FFmpeg/FFprobe, @livekit/rtc-ffi-bindings, sharp/libvips, and @linger/voice-runtime.",
          mode: "expert",
          required: false,
          state: "not-installed",
          supported: true,
          extractTo: "extensions/voice",
          requiresCodesignVerification: false,
        },
        {
          id: "computer-use",
          label: "Computer-Use & Browser Agent",
          description:
            "CuaDriver desktop GUI automation, Playwright MCP browser agent, photon-node, and quickjs-wasi.",
          mode: "expert",
          required: false,
          state: "downloading",
          supported: true,
          extractTo: "extensions/computer-use",
          requiresCodesignVerification: true,
        },
      ],
      downloadHistory: [
        {
          id: "dl-zh-160782",
          at: Date.now(),
          packId: "computer-use",
          label: "Computer-Use & Browser Agent",
          version: "0.7.1",
          url: "https://github.com/oldwinter/linger/releases/download/v0.7.1/computer-use-darwin-arm64.tar.zst",
          domain: "github.com",
          boundary: "internet",
          sizeBytes: 24_500_000,
          receivedBytes: 24_500_000,
          resumedBytes: 0,
          expectedSha256: "c".repeat(64),
          actualSha256: "c".repeat(64),
          sha256Verified: true,
          durationMs: 160782,
          status: "completed",
        },
      ],
      installAudit: {
        schema: "linger.web-installer-audit/v1",
        installerVersion: "0.7.1",
        startedAt: "2026-12-15T00:00:00Z",
        completedAt: "2026-12-15T00:00:02Z",
        platform: "darwin-arm64",
        installMode: "simple",
        mirrorMode: "cn",
        installDir: "/Applications/LingerX.app",
        status: "signature_failed",
        manifest: {
          url: "",
          signatureUrl: "",
          domain: "",
          schema: 3,
          version: "",
          channel: "stable",
          sha256: "",
          ed25519Verified: false,
          publicKeyFingerprint: "",
          usesBuiltInKey: true,
        },
        components: [],
        networkEvents: [],
      },
    };

    (window as TestDesktopWindow).lingerDesktop = {
      optionalPacks: {
        getSnapshot: vi.fn(async () => incompleteSnapshot),
        previewInstall: vi.fn(async () => null),
        install: vi.fn(async () => ({})),
        cancel: vi.fn(async () => false),
      },
    };
    const client = createHttpTeamHubClient({
      baseUrl: "http://127.0.0.1",
      fetchRequest: async () =>
        Response.json({ events: [], pending: [], confirm: false }),
    });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <NetworkActivityPanel tenantId="t" client={client} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const section = await screen.findByTestId("optional-packs-audit");
    expect(
      within(section).getByText(zhCN.networkActivity.packVoiceLabel),
    ).toBeVisible();
    expect(
      within(
        within(section).getByTestId("optional-pack-computer-use"),
      ).getByText(zhCN.networkActivity.packComputerUseLabel),
    ).toBeVisible();
    expect(section.textContent).not.toContain("@livekit/rtc-ffi-bindings");
    expect(section.textContent).not.toContain("quickjs-wasi");

    const reviewButton = within(section).getByRole("button", {
      name: optionalPacksAuditUxZhCN.optionalPacksAuditUx.reviewInstallAria.replace(
        "{packName}",
        zhCN.networkActivity.packVoiceLabel,
      ),
    });
    const cancelButton = within(section).getByRole("button", {
      name: optionalPacksAuditUxZhCN.optionalPacksAuditUx.cancelInstallAria.replace(
        "{packName}",
        zhCN.networkActivity.packComputerUseLabel,
      ),
    });
    expect(reviewButton).toHaveTextContent(
      zhCN.networkActivity.packReviewInstall,
    );
    expect(cancelButton).toHaveTextContent(
      zhCN.networkActivity.packCancelAction,
    );
    expect(section.textContent).toContain(
      optionalPacksAuditUxZhCN.optionalPacksAuditUx.durationMinutesSeconds
        .replace("{minutes}", "2")
        .replace("{seconds}", "41"),
    );

    const auditBox = within(section).getByTestId("web-installer-audit");
    expect(auditBox.textContent).toContain(
      zhCN.networkActivity.installModeSimple,
    );
    expect(auditBox.textContent).toContain(
      zhCN.networkActivity.auditStatusSignatureFailed,
    );
    expect(auditBox.textContent).not.toContain("simple · v");
    expect(auditBox.textContent).not.toContain("fp:");
    expect(auditBox.textContent).not.toContain("· —");
  });

  it("locks Review & install, Confirm & download, and Cancel against rapid double-clicks and releases after rejection and success (#3036)", async () => {
    const voicePlan: OptionalPackPlanView = {
      packId: "voice",
      label: "Voice Calls & Meeting Recorder",
      description: "Voice runtime",
      mode: "expert",
      required: false,
      version: "0.16.20",
      target: "darwin-arm64",
      primaryDomain: "github.com",
      primaryUrl: "https://github.com/oldwinter/linger/voice.tar.zst",
      mirrorDomains: [],
      mirrorUrls: [],
      sizeBytes: 20_000_000,
      sha256: "a".repeat(64),
      format: "tar.zst",
      extractTo: "extensions/voice",
      ed25519Verified: true,
      requiresCodesignVerification: false,
    };

    const snapshot: OptionalPacksSnapshotView = {
      profile: "slim",
      target: "darwin-arm64",
      packs: [
        {
          id: "voice",
          label: "Voice Calls & Meeting Recorder",
          description: "Voice runtime",
          mode: "expert",
          required: false,
          state: "not-installed",
          supported: true,
          extractTo: "extensions/voice",
          requiresCodesignVerification: false,
        },
        {
          id: "computer-use",
          label: "Computer-Use & Browser Agent",
          description: "Browser agent",
          mode: "expert",
          required: false,
          state: "downloading",
          supported: true,
          extractTo: "extensions/computer-use",
          requiresCodesignVerification: true,
        },
      ],
      installAudit: null,
      downloadHistory: [],
    };

    let rejectPreview!: (err: Error) => void;
    let resolvePreview!: (plan: OptionalPackPlanView | null) => void;
    const previewInstall = vi
      .fn<
        (
          packId: "voice" | "computer-use" | "windows-shell",
        ) => Promise<OptionalPackPlanView | null>
      >()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectPreview = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePreview = resolve;
          }),
      );

    let rejectInstall!: (err: Error) => void;
    let resolveInstall!: (val: unknown) => void;
    const install = vi
      .fn<
        (
          packId: "voice" | "computer-use" | "windows-shell",
          confirmed: boolean,
        ) => Promise<unknown>
      >()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectInstall = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInstall = resolve;
          }),
      );

    let rejectCancel!: (err: Error) => void;
    let resolveCancel!: (val: boolean) => void;
    const cancel = vi
      .fn<
        (packId: "voice" | "computer-use" | "windows-shell") => Promise<boolean>
      >()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectCancel = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCancel = resolve;
          }),
      );

    (window as TestDesktopWindow).lingerDesktop = {
      optionalPacks: {
        getSnapshot: vi.fn(async () => snapshot),
        previewInstall,
        install,
        cancel,
      },
    };

    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <OptionalPacksAuditSection local />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const section = await screen.findByTestId("optional-packs-audit");

    // 1. Rapid double-click on Review & install -> 1 IPC call; unlocks after rejection and succeeds next.
    const reviewBtn = within(section).getByRole("button", {
      name: "Review & install Voice Calls & Meeting Recorder",
    });
    fireEvent.click(reviewBtn);
    fireEvent.click(reviewBtn);
    await waitFor(() => expect(previewInstall).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(previewInstall).toHaveBeenCalledTimes(1);

    rejectPreview(new Error("preview network blip"));
    await screen.findByRole("alert");

    fireEvent.click(reviewBtn);
    fireEvent.click(reviewBtn);
    await waitFor(() => expect(previewInstall).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(previewInstall).toHaveBeenCalledTimes(2);
    resolvePreview(voicePlan);

    // 2. Rapid double-click on Confirm & download -> 1 IPC call; unlocks after rejection and succeeds next.
    const previewBox = await screen.findByTestId("pack-install-preview");
    const confirmBtn = within(previewBox).getByRole("button", {
      name: "Confirm & download",
    });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(install).toHaveBeenCalledTimes(1);

    rejectInstall(new Error("download failed"));
    await screen.findByRole("alert");

    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(install).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(install).toHaveBeenCalledTimes(2);
    resolveInstall({ ...snapshot.packs[0]!, state: "installed" });
    await waitFor(() =>
      expect(screen.queryByTestId("pack-install-preview")).toBeNull(),
    );

    // 3. Rapid double-click on Cancel -> 1 IPC call; unlocks after rejection and succeeds next.
    const cancelBtn = within(section).getByRole("button", {
      name: "Cancel installing Computer-Use & Browser Agent",
    });
    fireEvent.click(cancelBtn);
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledTimes(1);

    rejectCancel(new Error("cancel failed"));
    await waitFor(() => expect(cancelBtn).not.toBeDisabled());

    fireEvent.click(cancelBtn);
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledTimes(2);
    resolveCancel(true);
    await waitFor(() => expect(cancelBtn).not.toBeDisabled());
  });

  it("preserves another pack's open install preview when a different pack install finishes", async () => {
    const voicePlan: OptionalPackPlanView = {
      packId: "voice",
      label: "Voice Calls & Meeting Recorder",
      description: "Voice runtime",
      mode: "expert",
      required: false,
      version: "0.16.20",
      target: "darwin-arm64",
      primaryDomain: "github.com",
      primaryUrl: "https://github.com/oldwinter/linger/voice.tar.zst",
      mirrorDomains: [],
      mirrorUrls: [],
      sizeBytes: 20_000_000,
      sha256: "a".repeat(64),
      format: "tar.zst",
      extractTo: "extensions/voice",
      ed25519Verified: true,
      requiresCodesignVerification: false,
    };

    const snapshot: OptionalPacksSnapshotView = {
      profile: "slim",
      target: "darwin-arm64",
      packs: [
        {
          id: "voice",
          label: "Voice Calls & Meeting Recorder",
          description: "Voice runtime",
          mode: "expert",
          required: false,
          state: "not-installed",
          supported: true,
          extractTo: "extensions/voice",
          requiresCodesignVerification: false,
        },
        {
          id: "computer-use",
          label: "Computer-Use & Browser Agent",
          description: "Browser agent",
          mode: "expert",
          required: false,
          state: "not-installed",
          supported: true,
          extractTo: "extensions/computer-use",
          requiresCodesignVerification: true,
        },
      ],
      installAudit: null,
      downloadHistory: [],
    };

    let resolveInstall!: (val: unknown) => void;
    const install = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveInstall = resolve;
        }),
    );
    const previewInstall = vi.fn(
      async (packId: "voice" | "computer-use" | "windows-shell") => ({
        ...voicePlan,
        packId,
        primaryUrl: `https://github.com/oldwinter/linger/${packId}.tar.zst`,
      }),
    );

    (window as TestDesktopWindow).lingerDesktop = {
      optionalPacks: {
        getSnapshot: vi.fn(async () => snapshot),
        previewInstall,
        install,
        cancel: vi.fn(async () => true),
      },
    };

    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <OptionalPacksAuditSection local />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // Start installing pack A (voice).
    const voiceRow = await screen.findByTestId("optional-pack-voice");
    fireEvent.click(within(voiceRow).getByRole("button"));
    fireEvent.click(await screen.findByText("Confirm & download"));
    await waitFor(() => expect(install).toHaveBeenCalledTimes(1));

    // Open preview for pack B (computer-use) while pack A is still installing.
    const cuaRow = await screen.findByTestId("optional-pack-computer-use");
    fireEvent.click(within(cuaRow).getByRole("button"));
    await screen.findByText(
      "https://github.com/oldwinter/linger/computer-use.tar.zst",
    );

    // Completing pack A must NOT wipe out pack B's open preview.
    resolveInstall({ ...snapshot.packs[0]!, state: "installed" });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(screen.queryByTestId("pack-install-preview")).toBeTruthy();
    expect(
      screen.getByText(
        "https://github.com/oldwinter/linger/computer-use.tar.zst",
      ),
    ).toBeVisible();
  });
});

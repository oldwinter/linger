import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AmbientRecallPage } from "./ambient-recall-page";
import type { AmbientRecallApi } from "./api";
import type {
  CompiledRule,
  RecallRecord,
  RecallSearchQuery,
  ScreenRecallSnapshot,
  SentinelSnapshot,
  SentinelTriggerRecord,
} from "./types";

function createFakeAmbientRecallApi(options?: {
  readonly sentinelEnabled?: boolean;
  readonly recallEnabled?: boolean;
}) {
  let sentinelState: SentinelSnapshot = {
    config: {
      enabled: options?.sentinelEnabled ?? false,
      sources: {
        clipboard: false,
        downloads: true,
        terminal: false,
        browser: false,
      },
      localModelUrl: "http://127.0.0.1:11434/v1/chat/completions",
      localModelId: "qwen2.5:1.5b",
      modelTimeoutMs: 6_000,
      confidenceThreshold: 0.65,
      defaultRuleCooldownMs: 300_000,
      maxTriggersPerHour: 12,
      minTriggerGapMs: 30_000,
      quietHours: { enabled: false, start: "22:00", end: "08:00" },
      maxLedgerEntries: 200,
    },
    paused: false,
    pausedUntil: null,
    running: options?.sentinelEnabled ?? false,
    activeSources: options?.sentinelEnabled ? ["downloads"] : [],
    rules: [
      {
        id: "rule-invoice",
        name: "Invoice Archival",
        naturalCondition: "When a new invoice .pdf is downloaded",
        preferredAction: "quick_note_prompt",
        enabled: true,
        cooldownMs: 300_000,
        predicates: {
          sources: ["downloads"],
          keywords: ["invoice"],
          keywordGroups: [["invoice"]],
          regexSources: [],
          fileExtensions: [".pdf"],
          urlDomains: [],
          requireTerminalError: false,
        },
        compiledAt: "2026-12-01T10:00:00Z",
      },
    ],
    stats: {
      eventsSeen: 400,
      silentlyDropped: 384,
      stage2Evaluated: 16,
      triggered: 4,
      quietHoursSuppressed: 0,
      cooldownSuppressed: 2,
      rateLimited: 0,
      cloudCallsAvoided: 400,
      lastEventAt: "2026-12-01T14:55:00Z",
      lastTriggerAt: "2026-12-01T14:50:00Z",
    },
    recentTriggers: [
      {
        id: "trig-1",
        createdAt: "2026-12-01T14:50:00Z",
        source: "downloads",
        ruleId: "rule-invoice",
        ruleName: "Invoice Archival",
        decision: "quick_note_prompt",
        confidence: 0.91,
        summary: "New invoice downloaded: acme-nov-invoice.pdf",
        suggestedAction: "Save invoice summary to today's Quick Note",
        reason: "Matched PDF invoice rule",
        matchedSignals: ["ext:.pdf", "kw:invoice"],
        status: "pending",
      },
    ],
  };

  let recallRecords: RecallRecord[] = [
    {
      id: "mem-1",
      captured_at: "2026-12-01T14:40:00Z",
      app_name: "Figma",
      window_title: "LingerX Ambient Recall Mockups",
      summary: "Reviewing warm monochrome screen recall timeline layout",
      extracted_text: "100% Local Zero Cloud Upload Pause 30m",
      visual_tags: ["design", "timeline"],
      dominant_colors: ["terracotta", "cream"],
      urls: ["https://figma.com/file/ambient-recall"],
      frame_hash: "h-1",
      raw_frame_path: "/tmp/frames/mem-1.png",
      raw_frame_purged_at: null,
      capture_reason: "window_switch",
    },
    {
      id: "mem-2",
      captured_at: "2026-12-01T11:15:00Z",
      app_name: "VS Code",
      window_title: "capture-pipeline.ts — linger",
      summary: "Implementing change-gated visual delta detector",
      extracted_text: "export function computePerceptualSignature",
      visual_tags: ["code", "typescript"],
      dominant_colors: ["slate", "blue"],
      urls: [],
      frame_hash: "h-2",
      raw_frame_path: null,
      raw_frame_purged_at: "2026-12-01T11:15:01Z",
      capture_reason: "visual_delta",
    },
  ];

  let recallState: ScreenRecallSnapshot = {
    config: {
      enabled: options?.recallEnabled ?? false,
      checkIntervalMs: 5_000,
      minCaptureGapMs: 4_000,
      visualDeltaThreshold: 0.12,
      rawFrameRetentionHours: 24,
      maxRecords: 2_000,
      indexingMode: "native_ocr",
      localVlmUrl: "http://127.0.0.1:8000/v1/chat/completions",
      localVlmModelId: "auto",
      localOcrUrl: null,
      inferenceTimeoutMs: 15_000,
      exclusions: {
        blockedApps: ["KeepassXC"],
        blockedTitlePatterns: ["Payroll"],
      },
    },
    paused: false,
    pausedUntil: null,
    running: options?.recallEnabled ?? false,
    stats: {
      framesEvaluated: 80,
      framesCaptured: 2,
      skippedUnchanged: 72,
      skippedPrivacy: 6,
      rawFramesPurged: 1,
      recordsIndexed: 2,
      lastCapturedAt: "2026-12-01T14:40:00Z",
      lastPurgedAt: "2026-12-01T11:15:01Z",
    },
    builtinProtections: [
      {
        id: "password_managers",
        label: "Password Managers & Keychains",
        examples: ["1Password", "Bitwarden", "Keychain Access"],
      },
      {
        id: "private_browsing",
        label: "Private & Incognito Browser Windows",
        examples: ["Incognito", "InPrivate", "Private Window"],
      },
      {
        id: "banking_and_auth",
        label: "Banking, Payment & Authentication Prompts",
        examples: ["Online Banking", "2FA / Authenticator"],
      },
    ],
    currentContext: {
      available: true,
      captured_at: "2026-12-01T14:40:00Z",
      app_name: "Figma",
      window_title: "LingerX Ambient Recall Mockups",
      summary: "Reviewing warm monochrome screen recall timeline layout",
      extracted_text_excerpt: "100% Local Zero Cloud Upload Pause 30m",
      visual_tags: ["design", "timeline"],
      urls: ["https://figma.com/file/ambient-recall"],
      stale: false,
    },
    recentRecords: recallRecords,
    availableApps: ["Figma", "VS Code"],
    availableTags: ["code", "design", "timeline", "typescript"],
    availableColors: ["blue", "cream", "slate", "terracotta"],
  };

  const searchSpy = vi.fn(async (query: RecallSearchQuery) => {
    const q = query.query?.toLowerCase();
    const filtered = recallRecords.filter((rec) => {
      if (query.appName && rec.app_name !== query.appName) return false;
      if (query.color && !rec.dominant_colors.includes(query.color))
        return false;
      if (query.tag && !rec.visual_tags.includes(query.tag)) return false;
      if (q) {
        const hay =
          `${rec.app_name} ${rec.window_title} ${rec.summary} ${rec.extracted_text} ${rec.visual_tags.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return {
      items: filtered,
      total: filtered.length,
      availableApps: recallState.availableApps,
      availableTags: recallState.availableTags,
      availableColors: recallState.availableColors,
    };
  });

  const api: AmbientRecallApi = {
    isAvailable: () => true,
    sentinel: {
      getSnapshot: async () => sentinelState,
      updateConfig: async (patch) => {
        const nextConfig = {
          ...sentinelState.config,
          ...patch,
          sources: {
            ...sentinelState.config.sources,
            ...(patch.sources ?? {}),
          },
          quietHours: {
            ...sentinelState.config.quietHours,
            ...(patch.quietHours ?? {}),
          },
        };
        sentinelState = {
          ...sentinelState,
          config: nextConfig,
          running: nextConfig.enabled && !sentinelState.paused,
        };
        return nextConfig;
      },
      addRule: async (draft) => {
        const compiled: CompiledRule = {
          id: draft.id,
          name: draft.name,
          naturalCondition: draft.naturalCondition,
          preferredAction: draft.preferredAction,
          enabled: draft.enabled,
          cooldownMs: 300_000,
          predicates: {
            sources: ["terminal"],
            keywords: ["build"],
            keywordGroups: [["build"]],
            regexSources: [],
            fileExtensions: [],
            urlDomains: [],
            requireTerminalError: true,
          },
          compiledAt: "2026-12-01T15:00:00Z",
        };
        sentinelState = {
          ...sentinelState,
          rules: [...sentinelState.rules, compiled],
        };
        return compiled;
      },
      toggleRule: async (ruleId, enabled) => {
        sentinelState = {
          ...sentinelState,
          rules: sentinelState.rules.map((r) =>
            r.id === ruleId ? { ...r, enabled } : r,
          ),
        };
        return sentinelState.rules.find((r) => r.id === ruleId) ?? null;
      },
      removeRule: async (ruleId) => {
        sentinelState = {
          ...sentinelState,
          rules: sentinelState.rules.filter((r) => r.id !== ruleId),
        };
        return true;
      },
      pause: async () => {
        sentinelState = { ...sentinelState, paused: true, running: false };
      },
      resume: async () => {
        sentinelState = {
          ...sentinelState,
          paused: false,
          running: sentinelState.config.enabled,
        };
      },
      updateTriggerStatus: async (triggerId, status) => {
        sentinelState = {
          ...sentinelState,
          recentTriggers: sentinelState.recentTriggers.map((item) =>
            item.id === triggerId ? { ...item, status } : item,
          ),
        };
        return (
          sentinelState.recentTriggers.find((item) => item.id === triggerId) ??
          null
        );
      },
    },
    screenRecall: {
      getSnapshot: async () => ({
        ...recallState,
        recentRecords: recallRecords,
      }),
      updateConfig: async (patch) => {
        const nextConfig = {
          ...recallState.config,
          ...patch,
          exclusions: {
            ...recallState.config.exclusions,
            ...(patch.exclusions ?? {}),
          },
        };
        recallState = {
          ...recallState,
          config: nextConfig,
          running: nextConfig.enabled && !recallState.paused,
        };
        return nextConfig;
      },
      search: searchSpy,
      addBlockedApp: async (appName) => {
        recallState = {
          ...recallState,
          config: {
            ...recallState.config,
            exclusions: {
              ...recallState.config.exclusions,
              blockedApps: [
                ...recallState.config.exclusions.blockedApps,
                appName,
              ],
            },
          },
        };
        return recallState.config;
      },
      removeBlockedApp: async (appName) => {
        recallState = {
          ...recallState,
          config: {
            ...recallState.config,
            exclusions: {
              ...recallState.config.exclusions,
              blockedApps: recallState.config.exclusions.blockedApps.filter(
                (item) => item !== appName,
              ),
            },
          },
        };
        return recallState.config;
      },
      addBlockedTitlePattern: async (pattern) => {
        recallState = {
          ...recallState,
          config: {
            ...recallState.config,
            exclusions: {
              ...recallState.config.exclusions,
              blockedTitlePatterns: [
                ...recallState.config.exclusions.blockedTitlePatterns,
                pattern,
              ],
            },
          },
        };
        return recallState.config;
      },
      removeBlockedTitlePattern: async (pattern) => {
        recallState = {
          ...recallState,
          config: {
            ...recallState.config,
            exclusions: {
              ...recallState.config.exclusions,
              blockedTitlePatterns:
                recallState.config.exclusions.blockedTitlePatterns.filter(
                  (item) => item !== pattern,
                ),
            },
          },
        };
        return recallState.config;
      },
      pause: async (durationMs) => {
        recallState = {
          ...recallState,
          paused: true,
          pausedUntil: durationMs
            ? new Date(Date.now() + durationMs).toISOString()
            : null,
          running: false,
        };
      },
      resume: async () => {
        recallState = {
          ...recallState,
          paused: false,
          pausedUntil: null,
          running: recallState.config.enabled,
        };
      },
      deleteLastHour: async () => {
        recallRecords = recallRecords.filter((item) => item.id !== "mem-1");
        recallState = { ...recallState, recentRecords: recallRecords };
        return { deletedRecords: 1, deletedFiles: 1 };
      },
      deleteRecord: async (recordId) => {
        recallRecords = recallRecords.filter((item) => item.id !== recordId);
        recallState = { ...recallState, recentRecords: recallRecords };
        return true;
      },
    },
  };

  return {
    api,
    searchSpy,
    getRecallState: () => recallState,
    getSentinelState: () => sentinelState,
  };
}

function renderPage(props?: {
  readonly api?: AmbientRecallApi;
  readonly initialTab?: "sentinel" | "screen-recall";
  readonly onTriggerQuickAction?: (
    trigger: SentinelTriggerRecord,
    action: "quick_note_prompt" | "wake_another_me",
  ) => void;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AmbientRecallPage
        api={props?.api}
        initialTab={props?.initialTab}
        onTriggerQuickAction={props?.onTriggerQuickAction}
      />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("AmbientRecallPage", () => {
  it("shows an honest desktop-only state without touching localStorage when Desktop bridge is absent", () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    renderPage();

    expect(
      screen.getByText("Available in the LingerX Desktop app"),
    ).toBeVisible();
    expect(getItemSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();

    getItemSpy.mockRestore();
    setItemSpy.mockRestore();
  });

  it("renders Ambient Sentinel controls, efficiency metrics, compiled rules, and trigger quick actions", async () => {
    const { api, getSentinelState } = createFakeAmbientRecallApi({
      sentinelEnabled: false,
    });
    const onQuickAction = vi.fn();

    renderPage({ api, onTriggerQuickAction: onQuickAction });

    expect(
      await screen.findByText("24/7 Local Ambient Sentinel"),
    ).toBeVisible();
    expect(screen.getByText("Off (Opt-In)")).toBeVisible();
    expect(screen.getByText("96% filtered locally")).toBeVisible();
    expect(screen.getByText("384")).toBeVisible();
    expect(screen.getAllByText("400")).toHaveLength(2);

    // Master opt-in switch enables Sentinel and unlocks per-source switches.
    const masterSwitch = screen.getByRole("switch", {
      name: "Enable Ambient Sentinel",
    });
    fireEvent.click(masterSwitch);

    await waitFor(() => {
      expect(getSentinelState().config.enabled).toBe(true);
    });

    const clipboardSwitch = screen.getByRole("switch", {
      name: "Clipboard Watcher",
    });
    await waitFor(() => {
      expect(clipboardSwitch).not.toBeDisabled();
    });
    fireEvent.click(clipboardSwitch);
    await waitFor(() => {
      expect(getSentinelState().config.sources.clipboard).toBe(true);
    });

    // Compile and add a new natural-language rule.
    fireEvent.change(screen.getByLabelText("Rule name"), {
      target: { value: "Build Crash Alert" },
    });
    fireEvent.change(screen.getByLabelText("Natural condition"), {
      target: { value: "Terminal build fails 3 times in 10 minutes" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Compile & Add Rule/i }),
    );
    expect(await screen.findByText("Build Crash Alert")).toBeVisible();

    // Quick Action button on pending trigger calls callback and marks trigger accepted.
    fireEvent.click(
      screen.getByRole("button", { name: /Save to Quick Note/i }),
    );
    await waitFor(() => {
      expect(onQuickAction).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Acted on")).toBeVisible();
    });
  });

  it("renders 100% Local Screen Recall timeline, search, panic buttons, retention TTL, and privacy exclusions", async () => {
    const { api, searchSpy, getRecallState } = createFakeAmbientRecallApi({
      recallEnabled: true,
    });

    renderPage({ api, initialTab: "screen-recall" });

    expect(await screen.findByText("100% Local Screen Recall")).toBeVisible();
    expect(screen.getByText("100% Local — Zero Cloud Upload")).toBeVisible();
    expect(screen.getByText("LingerX Ambient Recall Mockups")).toBeVisible();
    expect(screen.getByText("capture-pipeline.ts — linger")).toBeVisible();

    // Natural query search narrows timeline results.
    const searchInput = screen.getByRole("searchbox", {
      name: "Search screen recall memory",
    });
    fireEvent.change(searchInput, { target: { value: "terracotta" } });
    fireEvent.change(searchInput, { target: { value: "Figma" } });

    await waitFor(() => {
      expect(searchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ query: "Figma" }),
      );
      expect(
        screen.queryByText("capture-pipeline.ts — linger"),
      ).not.toBeInTheDocument();
    });

    // Clear search filters restores full timeline.
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(
      await screen.findByText("capture-pipeline.ts — linger"),
    ).toBeVisible();

    // Pause 30m and Resume controls work.
    fireEvent.click(screen.getByRole("button", { name: /Pause 30m/i }));
    await waitFor(() => {
      expect(getRecallState().paused).toBe(true);
    });
    fireEvent.click(screen.getByRole("button", { name: /Resume/i }));
    await waitFor(() => {
      expect(getRecallState().paused).toBe(false);
    });

    // Delete Last Hour panic button carries voice-risk guard and requires modal confirmation.
    const deleteHourButton = screen.getByRole("button", {
      name: /Delete Last Hour/i,
    });
    expect(deleteHourButton).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(deleteHourButton);
    const deleteHourDialog = screen.getByRole("dialog", {
      name: "Delete last hour of screen recall?",
    });
    expect(deleteHourDialog).toHaveTextContent("This action cannot be undone.");
    // Cancel leaves records intact.
    fireEvent.click(
      within(deleteHourDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.getByText("LingerX Ambient Recall Mockups")).toBeVisible();

    // Confirm executes the batch deletion.
    fireEvent.click(deleteHourButton);
    const secondDeleteHourDialog = screen.getByRole("dialog", {
      name: "Delete last hour of screen recall?",
    });
    fireEvent.click(
      within(secondDeleteHourDialog).getByRole("button", {
        name: "Delete last hour",
      }),
    );
    expect(
      await screen.findByText(
        "Deleted 1 recall records and 1 local raw frames from the last hour.",
      ),
    ).toBeVisible();
    await waitFor(() => {
      expect(
        screen.queryByText("LingerX Ambient Recall Mockups"),
      ).not.toBeInTheDocument();
    });

    // Privacy exclusions: built-in protections visible, plus add/remove custom app & pattern.
    expect(screen.getByText("Password Managers & Keychains")).toBeVisible();
    const appInput = screen.getByLabelText("Blocked Apps");
    fireEvent.change(appInput, { target: { value: "Signal" } });
    fireEvent.submit(appInput.closest("form")!);
    expect(await screen.findByText("Signal")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Remove Signal" }));
    await waitFor(() => {
      expect(screen.queryByText("Signal")).not.toBeInTheDocument();
    });

    const patternInput = screen.getByLabelText("Blocked Window Title Patterns");
    fireEvent.change(patternInput, { target: { value: "Confidential" } });
    fireEvent.submit(patternInput.closest("form")!);
    expect(await screen.findByText("Confidential")).toBeVisible();
  });

  it("switches between Ambient Sentinel and Screen Recall tabs and updates raw-frame retention TTL", async () => {
    const { api, getRecallState } = createFakeAmbientRecallApi({
      sentinelEnabled: true,
      recallEnabled: true,
    });

    renderPage({ api, initialTab: "sentinel" });

    expect(
      await screen.findByText("24/7 Local Ambient Sentinel"),
    ).toBeVisible();
    // Stale preview banner is removed now that desktop clipboard/downloads collectors are live.
    expect(
      document.querySelector('[data-sentinel-preview-notice="true"]'),
    ).toBeNull();
    // Only implemented desktop collectors (clipboard & downloads) count toward enabled totals.
    expect(screen.getByText("1 of 2 enabled")).toBeVisible();
    expect(
      screen.getByRole("switch", { name: "Clipboard Watcher" }),
    ).not.toBeDisabled();
    expect(
      screen.getByRole("switch", { name: "Downloads Directory" }),
    ).not.toBeDisabled();
    expect(
      screen.getByRole("switch", { name: "Terminal Errors (herdr-core)" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("switch", { name: "Browser Context" }),
    ).toBeDisabled();
    expect(screen.getAllByText("Not yet available")).toHaveLength(2);

    fireEvent.click(screen.getByRole("tab", { name: "Screen Recall" }));
    expect(await screen.findByText("100% Local Screen Recall")).toBeVisible();

    // Switch indexing engine from zero-GPU native OCR to experimental Local VLM.
    const engineSelect = screen.getByRole("combobox", {
      name: "Indexing engine",
    });
    fireEvent.click(engineSelect);
    const vlmOption = await screen.findByRole("option", {
      name: "Local VLM (Experimental · Uses GPU)",
    });
    fireEvent.click(vlmOption);

    await waitFor(() => {
      expect(getRecallState().config.indexingMode).toBe("local_vlm");
    });

    // Open Raw-frame retention TTL select and choose 0h immediate purge.
    const ttlSelect = screen.getByRole("combobox", {
      name: "Raw-frame retention TTL",
    });
    fireEvent.click(ttlSelect);
    const immediateOption = await screen.findByRole("option", {
      name: "0h — Delete immediately after indexing",
    });
    fireEvent.click(immediateOption);

    await waitFor(() => {
      expect(getRecallState().config.rawFrameRetentionHours).toBe(0);
    });
  });

  it("wires default Sentinel quick actions to Pocket Notes and Another Me and refuses silent no-ops on failure", async () => {
    // 1. Without runtime or callback, clicking quick action shows error and leaves trigger Pending.
    const { api: standaloneApi, getSentinelState: getStandaloneState } =
      createFakeAmbientRecallApi({ sentinelEnabled: true });
    const firstRender = renderPage({ api: standaloneApi });
    await screen.findByText("New invoice downloaded: acme-nov-invoice.pdf");
    fireEvent.click(
      screen.getByRole("button", { name: /Save to Quick Note/i }),
    );
    expect(
      await screen.findByText(
        "Quick action is unavailable outside a connected workspace session.",
      ),
    ).toBeVisible();
    expect(getStandaloneState().recentTriggers[0]?.status).toBe("pending");
    firstRender.unmount();

    // 2. With TeamHub runtime, Save to Quick Note writes today's Pocket Note and marks trigger accepted.
    const runtime = createTestTeamHubRuntime();
    const putPocketNote = vi.fn(({ body }: { body: unknown }) => ({
      date: "2026-12-01",
      text:
        typeof body === "object" &&
        body !== null &&
        "text" in body &&
        typeof (body as { text?: unknown }).text === "string"
          ? (body as { text: string }).text
          : "",
      updated_at: "2026-12-01T15:00:00Z",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: [],
      page: { has_more: false },
      today: "2026-12-01",
    }));
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/me/pocket-notes/today",
      putPocketNote,
    );

    const { api: connectedApi, getSentinelState: getConnectedState } =
      createFakeAmbientRecallApi({ sentinelEnabled: true });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/ambient-recall"]}
          >
            <Routes>
              <Route
                element={<AmbientRecallPage api={connectedApi} />}
                path="/t/:tenantId/settings/ambient-recall"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("New invoice downloaded: acme-nov-invoice.pdf");
    fireEvent.click(
      screen.getByRole("button", { name: /Save to Quick Note/i }),
    );
    await waitFor(() => {
      expect(putPocketNote).toHaveBeenCalledOnce();
      expect(getConnectedState().recentTriggers[0]?.status).toBe("accepted");
    });
  });

  it("localizes built-in privacy categories and pluralizes moment counts cleanly across locales", async () => {
    const { api } = createFakeAmbientRecallApi({ recallEnabled: true });
    renderPage({ api, initialTab: "screen-recall" });

    expect(await screen.findByText("2 moments")).toBeVisible();
    // Filter to 1 result to verify singular pluralization.
    const searchInput = screen.getByRole("searchbox", {
      name: "Search screen recall memory",
    });
    fireEvent.change(searchInput, { target: { value: "Figma" } });
    expect(await screen.findByText("1 moment")).toBeVisible();

    cleanup();
    await setLanguage("zh-CN");
    renderPage({ api, initialTab: "screen-recall" });

    expect(
      await screen.findByText(zhCN.ambientRecall.builtinPasswordManagers),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.ambientRecall.builtinPrivateBrowsing),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.ambientRecall.builtinBankingAndAuth),
    ).toBeVisible();
  });

  it("surfaces mutation errors instead of swallowing them silently", async () => {
    const { api } = createFakeAmbientRecallApi({ sentinelEnabled: true });
    const failingApi: AmbientRecallApi = {
      ...api,
      sentinel: {
        ...api.sentinel,
        pause: vi
          .fn()
          .mockRejectedValue(new Error("Sentinel bridge timed out")),
      },
    };
    renderPage({ api: failingApi, initialTab: "sentinel" });

    const pauseBtn = await screen.findByRole("button", { name: "Pause" });
    expect(pauseBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(pauseBtn);
    expect(await screen.findByText("Sentinel bridge timed out")).toBeVisible();
  });

  it("requires confirmation before deleting a single recall record or a sentinel rule and performs zero side effects on cancel", async () => {
    const { api } = createFakeAmbientRecallApi({
      sentinelEnabled: true,
      recallEnabled: true,
    });
    const deleteRecordSpy = vi.spyOn(api.screenRecall, "deleteRecord");
    const removeRuleSpy = vi.spyOn(api.sentinel, "removeRule");

    // 1. Sentinel rule delete confirmation.
    renderPage({ api, initialTab: "sentinel" });
    const removeRuleButton = await screen.findByRole("button", {
      name: "Remove Invoice Archival",
    });

    fireEvent.click(removeRuleButton);
    expect(removeRuleSpy).not.toHaveBeenCalled();

    const ruleDialog = screen.getByRole("dialog", {
      name: "Delete sentinel rule?",
    });
    expect(ruleDialog).toHaveTextContent("Invoice Archival");
    fireEvent.click(within(ruleDialog).getByRole("button", { name: "Cancel" }));
    expect(removeRuleSpy).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Remove Invoice Archival" }),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Remove Invoice Archival" }),
    );
    const secondRuleDialog = screen.getByRole("dialog", {
      name: "Delete sentinel rule?",
    });
    fireEvent.click(
      within(secondRuleDialog).getByRole("button", { name: "Delete rule" }),
    );
    await waitFor(() => {
      expect(removeRuleSpy).toHaveBeenCalledWith("rule-invoice");
      expect(
        screen.queryByRole("button", { name: "Remove Invoice Archival" }),
      ).not.toBeInTheDocument();
    });

    // 2. Single recall record delete confirmation.
    fireEvent.click(screen.getByRole("tab", { name: "Screen Recall" }));
    expect(
      await screen.findByText("capture-pipeline.ts — linger"),
    ).toBeVisible();

    const deleteItemButton = screen.getByRole("button", {
      name: "Delete memory capture-pipeline.ts — linger",
    });
    fireEvent.click(deleteItemButton);
    expect(deleteRecordSpy).not.toHaveBeenCalled();

    const itemDialog = screen.getByRole("dialog", {
      name: "Delete this visual memory?",
    });
    expect(itemDialog).toHaveTextContent("VS Code");
    fireEvent.click(within(itemDialog).getByRole("button", { name: "Cancel" }));
    expect(deleteRecordSpy).not.toHaveBeenCalled();
    expect(screen.getByText("capture-pipeline.ts — linger")).toBeVisible();

    fireEvent.click(deleteItemButton);
    const secondItemDialog = screen.getByRole("dialog", {
      name: "Delete this visual memory?",
    });
    fireEvent.click(
      within(secondItemDialog).getByRole("button", { name: "Delete memory" }),
    );
    await waitFor(() => {
      expect(deleteRecordSpy).toHaveBeenCalledWith("mem-2");
      expect(
        screen.queryByText("capture-pipeline.ts — linger"),
      ).not.toBeInTheDocument();
    });
  });

  it("wraps sentinel and recall toggle switches in accessible touch targets and uses a distinct Local Trigger Rules heading", async () => {
    const { api } = createFakeAmbientRecallApi({
      sentinelEnabled: true,
      recallEnabled: true,
    });
    renderPage({ api, initialTab: "sentinel" });

    const sentinelSwitches = await screen.findAllByRole("switch");
    expect(sentinelSwitches.length).toBeGreaterThanOrEqual(6);
    for (const toggle of sentinelSwitches) {
      expect(toggle).toHaveClass("h-10", "min-w-11", "md:h-9", "md:min-w-11");
      expect(toggle).not.toHaveClass("h-5", "w-9");
    }

    expect(
      screen.getByRole("heading", { name: "Local Trigger Rules" }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Screen Recall" }));
    const recallSwitch = await screen.findByRole("switch", {
      name: "Enable Local Screen Recall",
    });
    expect(recallSwitch).toHaveClass(
      "h-10",
      "min-w-11",
      "md:h-9",
      "md:min-w-11",
    );
    expect(recallSwitch).not.toHaveClass("h-5", "w-9");

    // Distinct from Settings > My Rules so navigation labels do not collide.
    expect(zhCN.ambientRecall.rulesHeading).not.toContain(
      zhCN.settings.myRules,
    );
    expect(zhCN.ambientRecall.rulesHeading).not.toContain("My Rules");
    expect(zhCN.ambientRecall.rulesHeading).toBe(
      "\u672c\u673a\u89e6\u53d1\u89c4\u5219",
    );
  });

  it("hides Pause 30m when Screen Recall is off and reveals it once enabled", async () => {
    const { api } = createFakeAmbientRecallApi({
      sentinelEnabled: false,
      recallEnabled: false,
    });
    renderPage({ api, initialTab: "screen-recall" });

    const recallSwitch = await screen.findByRole("switch", {
      name: "Enable Local Screen Recall",
    });
    expect(recallSwitch).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByRole("button", { name: "Pause 30m" })).toBeNull();

    fireEvent.click(recallSwitch);
    expect(
      await screen.findByRole("button", { name: "Pause 30m" }),
    ).toBeVisible();
  });

  it("renders Screen Recall safely when a partial desktop snapshot omits optional arrays", async () => {
    const { api } = createFakeAmbientRecallApi({ recallEnabled: true });
    const partialApi: AmbientRecallApi = {
      ...api,
      screenRecall: {
        ...api.screenRecall,
        getSnapshot: async () => {
          const base = await api.screenRecall.getSnapshot();
          return {
            ...base,
            config: {
              ...base.config,
              exclusions: {} as ScreenRecallSnapshot["config"]["exclusions"],
            },
            builtinProtections:
              undefined as unknown as ScreenRecallSnapshot["builtinProtections"],
            recentRecords: [
              {
                ...base.recentRecords[0]!,
                visual_tags: undefined as unknown as readonly string[],
                dominant_colors: undefined as unknown as readonly string[],
                urls: undefined as unknown as readonly string[],
              },
            ],
            availableApps: undefined as unknown as readonly string[],
            availableColors: undefined as unknown as readonly string[],
            availableTags: undefined as unknown as readonly string[],
          };
        },
        search: async () => ({
          items: undefined as unknown as readonly RecallRecord[],
          total: 0,
          availableApps: undefined as unknown as readonly string[],
          availableColors: undefined as unknown as readonly string[],
          availableTags: undefined as unknown as readonly string[],
        }),
      },
    };

    renderPage({ api: partialApi, initialTab: "screen-recall" });
    expect(await screen.findByText("100% Local Screen Recall")).toBeVisible();
    expect(screen.getByText("No custom blocked apps added.")).toBeVisible();
  });

  it("renders Ambient Sentinel safely when rule predicates contain null arrays or triggers use unknown source enums (#607)", async () => {
    const { api } = createFakeAmbientRecallApi({ sentinelEnabled: true });
    const partialApi: AmbientRecallApi = {
      ...api,
      sentinel: {
        ...api.sentinel,
        getSnapshot: async () => {
          const base = await api.sentinel.getSnapshot();
          return {
            ...base,
            rules: [
              {
                ...base.rules[0]!,
                predicates: {
                  ...base.rules[0]!.predicates,
                  fileExtensions: null as unknown as readonly string[],
                  urlDomains: null as unknown as readonly string[],
                  keywords: null as unknown as readonly string[],
                  regexSources: null as unknown as readonly string[],
                },
              },
            ],
            recentTriggers: [
              {
                ...base.recentTriggers[0]!,
                source: "calendar" as never,
              },
            ],
          };
        },
      },
    };

    renderPage({ api: partialApi, initialTab: "sentinel" });
    expect(
      await screen.findByText("24/7 Local Ambient Sentinel"),
    ).toBeVisible();
    expect(
      screen.getByText("New invoice downloaded: acme-nov-invoice.pdf"),
    ).toBeVisible();
  });

  it("filters non-http(s) Screen Recall URLs, renders custom retention TTL fallback, and uses touch-sized chip remove buttons (#668, #669)", async () => {
    const { api } = createFakeAmbientRecallApi({ recallEnabled: true });
    const customApi: AmbientRecallApi = {
      ...api,
      screenRecall: {
        ...api.screenRecall,
        getSnapshot: async () => {
          const base = await api.screenRecall.getSnapshot();
          const unsafeUrls = [
            "https://docs.example.com/guide",
            "https://docs.example.com/guide",
            "javascript:window.__r13_xss=true",
            "file:///etc/passwd",
          ];
          return {
            ...base,
            config: {
              ...base.config,
              rawFrameRetentionHours: 12,
            },
            recentRecords: [
              {
                ...base.recentRecords[0]!,
                urls: unsafeUrls,
              },
            ],
          };
        },
        search: async () => ({
          items: [
            {
              ...(await api.screenRecall.getSnapshot()).recentRecords[0]!,
              urls: [
                "https://docs.example.com/guide",
                "https://docs.example.com/guide",
                "javascript:window.__r13_xss=true",
                "file:///etc/passwd",
              ],
            },
          ],
          total: 1,
          availableApps: ["Figma"],
          availableTags: ["design"],
          availableColors: ["cream"],
        }),
      },
    };

    renderPage({ api: customApi, initialTab: "screen-recall" });
    expect(await screen.findByText("100% Local Screen Recall")).toBeVisible();

    const safeLinks = screen.getAllByRole("link", {
      name: "https://docs.example.com/guide",
    });
    expect(safeLinks).toHaveLength(2);
    expect(safeLinks[0]).toHaveAttribute(
      "href",
      "https://docs.example.com/guide",
    );

    expect(
      screen.queryByRole("link", { name: "file:///etc/passwd" }),
    ).toBeNull();
    expect(
      screen.queryByRole("link", { name: "javascript:window.__r13_xss=true" }),
    ).toBeNull();
    expect(screen.getByText("file:///etc/passwd").tagName).toBe("SPAN");
    expect(screen.getByText("javascript:window.__r13_xss=true").tagName).toBe(
      "SPAN",
    );

    const ttlSelect = screen.getByRole("combobox", {
      name: "Raw-frame retention TTL",
    });
    expect(ttlSelect).toHaveTextContent("12h");

    const removeAppBtn = screen.getByRole("button", {
      name: "Remove KeepassXC",
    });
    const removePatternBtn = screen.getByRole("button", {
      name: "Remove Payroll",
    });
    expect(removeAppBtn.className).toContain("size-11");
    expect(removePatternBtn.className).toContain("size-11");
  });
});

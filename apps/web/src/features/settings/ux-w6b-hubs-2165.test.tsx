// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppLogo } from "@/features/apps/app-logo";
import { CoreModulesProvider } from "@/features/core-modules";
import { AntigravityAccountsCard } from "@/features/local-models/antigravity-accounts-card";
import { labView } from "@/features/local-models/local-models-test-support";
import {
  ModelStorageRelocateCard,
  ModelStorageRelocateShortcut,
} from "@/features/local-models/locmodel-ux-lingerx/model-storage-relocate-panel";
import type { DesktopModelStorageApi } from "@/features/local-models/locmodel-ux-lingerx/model-storage-client";
import { HardwareAccelCard } from "@/features/local-models/multi-angle/hardware-accel-card";
import { localHardwareAccelPath } from "@/features/local-models/multi-angle/hardware-accel-queries";
import { VadStatusCard } from "@/features/local-models/multi-angle/vad-status-card";
import { ResourceCleanupView } from "@/features/resource-manager/resource-cleanup-view";
import {
  DEFAULT_RESOURCE_POLICY,
  type ResourceSnapshot,
} from "@/features/resource-manager/resource-manager-client";
import { RoutinesPage } from "@/features/routines/routines-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalTtsModel,
  TeamHubTenantUsageDailyBucket,
} from "@/features/teamhub/teamhub-types";
import { DailyTokenBarChart } from "@/features/usage-telemetry/daily-token-bar-chart";
import { VoiceSettingsPage } from "@/features/voice-settings/voice-settings-page";
import { DEFAULT_VOICE_SETTINGS } from "@/features/voice-settings/voice-settings-queries";
import { VoiceTtsSection } from "@/features/voice-settings/voice-tts-section";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import uxHubsZh from "@/i18n/locales/lingerx/ux-hubs-2165.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ProviderKeySettingRow } from "./api-keys-settings";
import { SettingsLayout } from "./settings-page";

const TENANT_ID = "tenant-northstar";

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("UX Wave 6B — High-Frequency Hubs Polish (Part of #2165)", () => {
  describe("Group 1: /automations clean first-fold and flattened selection-watch disclosure", () => {
    it("keeps BrowserSelectionWatchPanel collapsed by default so filter bar and list appear first, and reveals interactive panel on click", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [
          {
            id: "routine-1",
            room_id: "room-1",
            created_by_actor_id: "actor-1",
            name: "Daily Digest",
            instruction: "Summarize key updates",
            cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
            enabled: true,
            revision: 1,
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-01T00:00:00Z",
          },
        ],
        page: { has_more: false },
      }));
      runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
        items: [
          {
            id: "room-1",
            tenant_id: TENANT_ID,
            name: "Operations",
            description: "",
            kind: "room",
            created_by: {
              id: "actor-1",
              tenant_id: TENANT_ID,
              kind: "human",
              display_name: "Alex",
            },
            latest_room_seq: 1,
            read_through_room_seq: 1,
            unread_mention_count: 0,
            unread_message_count: 0,
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-01T00:00:00Z",
          },
        ],
        page: { has_more: false },
      }));

      const { container } = render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${TENANT_ID}/automations`]}>
              <Routes>
                <Route
                  element={<RoutinesPage />}
                  path="/t/:tenantId/automations"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const searchInput = await screen.findByTestId("routines-search-input");
      expect(searchInput).toBeVisible();
      expect(await screen.findByText("Daily Digest")).toBeVisible();

      // Example panel is tucked behind a collapsed disclosure by default.
      expect(screen.queryByTestId("selection-watch-panel")).toBeNull();
      const trigger = screen.getByTestId("selection-watch-disclosure-trigger");
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(trigger).toHaveAttribute("aria-controls");
      expect(trigger).not.toHaveAttribute("data-voice-risk");
      expect(
        searchInput.compareDocumentPosition(trigger) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // Clicking the disclosure trigger opens the interactive panel with Town semantic tokens.
      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      const panel = screen.getByTestId("selection-watch-panel");
      expect(panel).toBeVisible();
      expect(container.innerHTML).not.toContain("bg-sky-500");
      expect(panel.innerHTML).toContain("bg-app-info");
    });
  });

  describe("Group 2: /settings/voice xAI dark-mode logo, target-scoped Add key, and cross-computer TTS delete guard", () => {
    it("marks xAI as a dark-mode monochrome brand logo via appKey and URL slug", () => {
      const { container, rerender } = render(
        <AppLogo
          appKey="xai"
          name="xAI"
          url="data:image/svg+xml;base64,PHN2Zy8+"
        />,
      );
      expect(container.querySelector("img")).toHaveAttribute(
        "data-brand-monochrome",
        "true",
      );

      rerender(
        <AppLogo name="xAI" url="https://assets.example.test/logos/xai.svg" />,
      );
      expect(container.querySelector("img")).toHaveAttribute(
        "data-brand-monochrome",
        "true",
      );
    });

    it("passes appKey into VoiceProviderKeyRow and exposes target-scoped aria-labels on ProviderKeySettingRow in EN and zh-CN", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/voice-media-policy",
        () => ({
          voice_available: true,
          voice_media_supported: true,
          live_supported: false,
          local_speech_enabled: false,
          xai_key: { can_save: true, source: "none" },
          openai_key: { can_save: true, source: "none" },
          soniox_key: { can_save: true, source: "stored" },
        }),
      );
      runtime.server.on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        ...DEFAULT_VOICE_SETTINGS,
        speech_provider: "cloud",
      }));

      const { container } = render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${TENANT_ID}/settings/voice`]}>
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const xaiBtn = await screen.findByRole("button", {
        name: "Add key for xAI",
      });
      const openaiBtn = screen.getByRole("button", {
        name: "Add key for OpenAI",
      });
      const sonioxBtn = screen.getByRole("button", {
        name: "Replace key for Soniox",
      });

      // Compact visible labels are preserved while accessible names stay unique.
      expect(xaiBtn).toHaveTextContent("Add key");
      expect(openaiBtn).toHaveTextContent("Add key");
      expect(sonioxBtn).toHaveTextContent("Replace key");

      const xaiRow = container.querySelector('[data-voice-provider-key="xai"]');
      expect(xaiRow?.querySelector("img")).toHaveAttribute(
        "data-brand-monochrome",
        "true",
      );

      cleanup();
      await setLanguage("zh-CN");
      render(
        <ProviderKeySettingRow
          appKey="xai"
          canSave
          detail="Voice live"
          name="xAI"
          onOpen={vi.fn()}
          source="none"
        />,
      );
      expect(
        screen.getByRole("button", {
          name: uxHubsZh.uxHubs2165.addProviderKeyAria.replace(
            "{provider}",
            "xAI",
          ),
        }),
      ).toBeVisible();
    });

    it("resets pending TTS deleteTarget when computerId changes and never deletes on the newly selected computer", async () => {
      const runtime = createTestTeamHubRuntime();
      const actionCalls: Array<{ computerId: string; body: unknown }> = [];
      const makeTtsModel = (): TeamHubLocalTtsModel => ({
        active: true,
        default_voice: "af_heart",
        disk_size_bytes: 320 * 1024 * 1024,
        engine: "onnxruntime",
        gpu_supported: false,
        id: "kokoro-82m",
        language_count: 1,
        languages: ["en"],
        license: "Apache-2.0",
        license_url: "https://www.apache.org/licenses/LICENSE-2.0",
        name: "Kokoro 82M",
        opt_in_only: false,
        ram_estimate_bytes: 512 * 1024 * 1024,
        sample_rate: 24_000,
        state: "idle",
        streaming: false,
        supports_clone: false,
        voice_count: 1,
        voices: [
          { gender: "female", id: "af_heart", name: "Heart", language: "en" },
        ],
        vram_estimate_bytes: 0,
      });
      const modelA = makeTtsModel();
      const modelB = makeTtsModel();

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
        ({ params }) => ({
          available: true,
          viewer_is_owner: true,
          computer: {
            computer_id: params.computerId!,
            display_name:
              params.computerId === "comp-a" ? "Studio A" : "Studio B",
            status: "online",
          },
          models: [params.computerId === "comp-a" ? modelA : modelB],
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions",
        ({ body, params }) => {
          actionCalls.push({ computerId: params.computerId!, body });
          return { accepted: true };
        },
      );

      const queryClient = makeQueryClient();
      const renderTree = (computerId: string) => (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <VoiceTtsSection
                computerId={computerId}
                computerName={computerId === "comp-a" ? "Studio A" : "Studio B"}
                computerOffline={false}
                localInUse
                localSpeech
                onUpdateSettings={vi.fn()}
                savingSettings={false}
                settings={{ ...DEFAULT_VOICE_SETTINGS, tts_engine: "local" }}
                tenantId={TENANT_ID}
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );

      const { rerender } = render(renderTree("comp-a"));
      const deleteTrigger = await screen.findByRole("button", {
        name: /Delete/u,
      });
      fireEvent.click(deleteTrigger);

      const dialog = await screen.findByRole("dialog");
      const cancelBtn = within(dialog).getByRole("button", { name: "Cancel" });
      const confirmBtn = within(dialog).getByRole("button", { name: "Delete" });
      expect(cancelBtn).toHaveAttribute("data-voice-close", "");
      expect(confirmBtn).toHaveAttribute("data-voice-risk", "never");

      // Switch computerId while the delete dialog for comp-a is open.
      rerender(renderTree("comp-b"));

      // Dialog must immediately close and zero remove calls may fire for comp-b.
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
      });
      expect(
        actionCalls.filter(
          (call) =>
            (call.body as { action?: string })?.action === "remove" &&
            call.computerId === "comp-b",
        ),
      ).toHaveLength(0);

      // Switching back to comp-a must not resurrect the cleared delete dialog.
      rerender(renderTree("comp-a"));
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  describe("Group 3: HardwareAccelCard controlled checkbox & CPU badge dedup", () => {
    it("produces zero controlled/uncontrolled console errors when state.enabled is undefined and deduplicates adjacent CPU + CPU mode badges", async () => {
      const consoleErrorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", localHardwareAccelPath, () => ({
        available_providers: ["cpu"],
        computer_id: "comp-cpu",
        detected_backend: "cpu" as const,
        device_label: "CPU",
        effective_backend: "cpu" as const,
        enabled: undefined as unknown as boolean,
        online: true,
      }));

      const { container } = render(
        <MemoryRouter>
          <QueryClientProvider client={makeQueryClient()}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <HardwareAccelCard
                computerId="comp-cpu"
                offline={false}
                readOnly={false}
                tenantId={TENANT_ID}
                view={labView()}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const toggle = await screen.findByRole("switch", {
        name: "Toggle hardware acceleration for local models",
      });
      await waitFor(() => {
        expect(screen.getByText("CPU mode")).toBeVisible();
      });
      expect(toggle).not.toBeChecked();
      // Redundant standalone "CPU" device badge is suppressed next to "CPU mode".
      expect(
        container.querySelector("[data-hardware-accel-device]"),
      ).toBeNull();
      expect(
        container.querySelector("[data-hardware-accel-status]"),
      ).toHaveTextContent("CPU mode");

      const controlledWarnings = consoleErrorSpy.mock.calls.filter((args) =>
        args.some(
          (arg) =>
            typeof arg === "string" && /controlled|uncontrolled/iu.test(arg),
        ),
      );
      expect(controlledWarnings).toEqual([]);
    });
  });

  describe("Group 4: /settings/resources highlight, Cleanup count, VAD error, Storage cancel, Countdown, and Chart CLS", () => {
    it("keeps Settings sidebar System item highlighted active when visiting /settings/resources", async () => {
      const runtime = createTestTeamHubRuntime();
      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <CoreModulesProvider>
              <MemoryRouter
                initialEntries={[`/t/${TENANT_ID}/settings/resources`]}
              >
                <Routes>
                  <Route
                    element={<SettingsLayout />}
                    path="/t/:tenantId/settings"
                  >
                    <Route
                      element={<div>Resources view</div>}
                      path="resources"
                    />
                    <Route element={<div>System view</div>} path="system" />
                  </Route>
                </Routes>
              </MemoryRouter>
            </CoreModulesProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const systemLink = await screen.findByRole("link", { name: "System" });
      expect(systemLink).toHaveAttribute("aria-current", "page");
      expect(systemLink.className).toContain("bg-app-selected");
    });

    it("counts only unloadable models in ResourceCleanupView Unload all ({count}) and disables cleanly at 0", () => {
      const baseSnapshot = (
        models: ResourceSnapshot["models"],
      ): ResourceSnapshot => ({
        sampledAtMs: Date.now(),
        daemonReachable: true,
        host: {
          platform: "darwin",
          ramTotalBytes: 24 * 1024 ** 3,
          ramUsedBytes: 12 * 1024 ** 3,
          ramAvailableBytes: 12 * 1024 ** 3,
          compressedBytes: 0,
          swapUsedBytes: 0,
          swapTotalBytes: 4 * 1024 ** 3,
          memoryPressure: "normal",
          backpressureActive: false,
          loadAvg: [1, 1, 1],
          cpuCores: 8,
        },
        summary: {
          totalLingerXMemoryBytes: 2 * 1024 ** 3,
          activeTasksBytes: 0,
          localModelsBytes: 2 * 1024 ** 3,
          parkedResidentsBytes: 0,
          coreEngineBytes: 0,
          orphanBytes: 0,
          reclaimableEstimateBytes: 0,
          activeOperationsCount: 0,
          orphanCount: 0,
          parkedResidentsCount: 0,
          loadedModelsCount: models.length,
          totalProcessCount: 1,
        },
        groups: [],
        coreServices: [],
        tasks: [],
        models,
        processes: [],
        policy: DEFAULT_RESOURCE_POLICY,
      });

      const mixedModels: ResourceSnapshot["models"] = [
        {
          modelId: "llm-1",
          name: "Qwen3 8B",
          kind: "llm",
          engine: "omlx",
          state: "loaded",
          memoryBytes: 1024 ** 3,
          canUnload: true,
        },
        {
          modelId: "tts-protected",
          name: "Voice Runtime",
          kind: "tts",
          engine: "sherpa-onnx",
          state: "loaded",
          memoryBytes: 512 * 1024 ** 2,
          canUnload: false,
        },
        {
          modelId: "stt-protected",
          name: "Speech Runtime",
          kind: "stt",
          engine: "sherpa-onnx",
          state: "loaded",
          memoryBytes: 512 * 1024 ** 2,
          canUnload: false,
        },
      ];

      const { rerender } = render(
        <ResourceCleanupView
          busyKey={null}
          onExportSnapshot={async () => undefined}
          onOpenPolicy={vi.fn()}
          onRunAction={async () => undefined}
          snapshot={baseSnapshot(mixedModels)}
        />,
      );

      const unloadAllBtn = screen.getByTestId("cleanup-unload-models");
      expect(unloadAllBtn).toHaveTextContent("(1)");
      expect(unloadAllBtn).not.toBeDisabled();

      // When all loaded models are protected, count is (0) and button is disabled.
      rerender(
        <ResourceCleanupView
          busyKey={null}
          onExportSnapshot={async () => undefined}
          onOpenPolicy={vi.fn()}
          onRunAction={async () => undefined}
          snapshot={baseSnapshot(mixedModels.slice(1))}
        />,
      );
      const disabledBtn = screen.getByTestId("cleanup-unload-models");
      expect(disabledBtn).toHaveTextContent("(0)");
      expect(disabledBtn).toBeDisabled();
    });

    it("surfaces rejected Voice Pack install promises visibly in VadStatusCard", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/voice-media-policy",
        () => ({
          voice_available: true,
          local_speech_enabled: true,
          local_speech_available: true,
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => ({
          available: true,
          computer: {
            computer_id: "comp-1",
            display_name: "Demo Mac",
            status: "online",
          },
          models: [],
        }),
      );
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        optionalPacks: {
          getSnapshot: async () => ({
            profile: "slim",
            packs: [{ id: "voice", state: "not-installed", supported: true }],
          }),
          install: async () => {
            throw new Error("Network connection interrupted");
          },
        },
      };

      render(
        <MemoryRouter>
          <QueryClientProvider client={makeQueryClient()}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <VadStatusCard computerId="comp-1" tenantId={TENANT_ID} />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const installBtn = await screen.findByRole("button", {
        name: "Install Voice Pack",
      });
      fireEvent.click(installBtn);

      expect(
        await screen.findByText("Network connection interrupted"),
      ).toBeVisible();
    });

    it("respects OS folder picker cancellation in ModelStorageRelocateCard without popping up a manual path modal, and flattens shortcut modal borders", async () => {
      const api: DesktopModelStorageApi = {
        getModelStorage: vi.fn(async () => ({
          ok: true as const,
          data: {
            modelsDir: "/Users/demo/.linger/models",
            totalBytes: 4 * 1024 ** 3,
            freeBytes: 80 * 1024 ** 3,
            busy: false,
            relocation: {
              phase: "preflight" as const,
              filesTotal: 0,
              filesCopied: 0,
              bytesTotal: 0,
              bytesCopied: 0,
              speedBps: 0,
              sameFilesystem: true,
            },
          },
        })),
        pickModelsDir: vi.fn(async () => ({ path: null })),
        preflightRelocate: vi.fn(),
        relocateModels: vi.fn(),
        cancelRelocateModels: vi.fn(),
        trashDeleteModel: vi.fn(),
      };

      render(<ModelStorageRelocateCard apiOverride={api} isLocalDesktop />);
      const moveBtn = await screen.findByRole("button", {
        name: "Move models folder",
      });
      fireEvent.click(moveBtn);
      await waitFor(() => expect(api.pickModelsDir).toHaveBeenCalledTimes(1));

      // No manual-path dialog may appear after user cancels OS folder picker.
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByRole("textbox")).toBeNull();

      cleanup();

      // Shortcut opens one modal without nested double-bordered card section inside it.
      render(<ModelStorageRelocateShortcut apiOverride={api} isLocalDesktop />);
      fireEvent.click(
        screen.getByRole("button", { name: "Move models to another drive" }),
      );
      const shortcutDialog = await screen.findByRole("dialog");
      const embeddedSection = shortcutDialog.querySelector(
        "[data-model-storage-relocate]",
      );
      expect(embeddedSection).not.toBeNull();
      expect(embeddedSection?.className).not.toContain("border-border");
      expect(
        within(shortcutDialog).getByRole("button", { name: "Cancel" }),
      ).toHaveAttribute("data-voice-close", "");
    });

    it("updates AntigravityAccountsCard countdown every 1 second with tabular-nums and clears interval on unmount", async () => {
      const baseNow = Date.UTC(2026, 11, 25, 12, 0, 0);
      vi.useFakeTimers({
        toFake: ["Date", "setInterval", "clearInterval"],
      });
      vi.setSystemTime(baseNow);

      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts",
        () => ({
          accounts: [
            {
              display_name: "Demo Pro",
              email: "demo@example.test",
              id: "orca-1",
              is_active: true,
              is_selected: true,
              quota_buckets: [
                {
                  bucket: "gemini",
                  id: "gemini-5h",
                  resets_at: new Date(baseNow + 45_000).toISOString(),
                  used_percent: 50,
                  window: "5h",
                },
              ],
            },
          ],
          computer_id: "comp-1",
          current_account: {
            account_id: "orca-1",
            display_name: "Demo Pro",
            email: "demo@example.test",
            present: true,
            storage_mode: "orca",
          },
          orca_installed: true,
          source: "orca",
          storage_mode: "orca",
          viewer_is_owner: true,
        }),
      );

      const { container, unmount } = render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AntigravityAccountsCard
              computerId="comp-1"
              offline={false}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByText("Demo Pro");

      const countdownEl = container.querySelector(
        "[data-antigravity-quota-countdown]",
      );
      expect(countdownEl).not.toBeNull();
      expect(countdownEl?.className).toContain("tabular-nums");
      expect(countdownEl?.textContent).toContain("45s");
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(countdownEl?.textContent).toContain("44s");

      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(countdownEl?.textContent).toContain("42s");

      unmount();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    });

    it("preserves #2231 roving keyboard accessibility in DailyTokenBarChart while clamping crosshair bounds and keeping a fixed-height tooltip slot", () => {
      const makeBuckets = (count: number): TeamHubTenantUsageDailyBucket[] =>
        Array.from({ length: count }, (_, idx) => ({
          date: `2026-12-${String(idx + 1).padStart(2, "0")}`,
          local_tokens: 10_000 + idx * 1_000,
          cloud_cached_tokens: 4_000,
          cloud_uncached_tokens: 2_000,
          output_tokens: 3_000,
          runs: 3,
          compactions: 0,
          failures: 0,
        }));

      const initialBuckets = makeBuckets(10);
      const { container, rerender } = render(
        <DailyTokenBarChart buckets={initialBuckets} />,
      );

      // Fixed-height tooltip slot exists even before hover (0 vertical CLS).
      const slot = screen.getByTestId("daily-token-chart-tooltip-slot");
      expect(slot.className).toContain("h-7");
      expect(screen.queryByTestId("daily-token-chart-tooltip")).toBeNull();

      // Single Tab stop + ArrowRight / End / Home roving keyboard accessibility preserved.
      const tabbable = container.querySelectorAll('g[data-day][tabindex="0"]');
      expect(tabbable).toHaveLength(1);
      const firstBar = tabbable[0] as HTMLElement;
      fireEvent.focus(firstBar);
      expect(screen.getByTestId("daily-token-chart-tooltip")).toHaveTextContent(
        initialBuckets[0]!.date,
      );
      fireEvent.keyDown(firstBar, { key: "End" });
      expect(document.activeElement?.getAttribute("data-day")).toBe(
        initialBuckets[9]!.date,
      );

      const crosshair = screen.getByTestId("daily-token-chart-crosshair");
      const x1 = Number(crosshair.getAttribute("x1"));
      expect(x1).toBeGreaterThanOrEqual(46);
      expect(x1).toBeLessThanOrEqual(708);

      // Shrinking buckets while last bar was active drops out-of-range crosshair cleanly.
      rerender(<DailyTokenBarChart buckets={makeBuckets(3)} />);
      expect(screen.queryByTestId("daily-token-chart-crosshair")).toBeNull();

      // Home/ArrowRight still work after shrink.
      const nextTabbable = container.querySelectorAll(
        'g[data-day][tabindex="0"]',
      );
      expect(nextTabbable).toHaveLength(1);
      fireEvent.keyDown(nextTabbable[0]!, { key: "Home" });
      expect(document.activeElement?.getAttribute("data-day")).toBe(
        "2026-12-01",
      );
    });
  });
});

import {
  dehydrate,
  hydrate,
  onlineManager,
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, useLayoutEffect, useRef, useState } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  collectVoiceElements,
  resetVoiceUiForTest,
  voiceClosesByEnglishName,
  voiceRiskOfEnglishName,
  voiceRiskyTarget,
} from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechView,
  TeamHubVoiceMediaPolicy,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCnShard from "@/i18n/locales/lingerx/voice-vocabulary-languages.zh-CN.json";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { VoiceLocalModelsSection } from "../voice-local-models-section";
import { VoiceSettingsPage } from "../voice-settings-page";
import {
  activateLocalSpeechModel,
  enqueueVoiceSettingsMutation,
  getLocalModelCleanupSnapshot,
  getLocalModelStoreStatsForTests,
  getVoiceSettingsCoordinatorCountForTests,
  localSpeechActionMutationKey,
  localSpeechQueryKey,
  reconcileRemovedModelsCleanup,
  recordAcceptedLocalModelAction,
  recordLocalModelRemoval,
  resetVoiceSettingsQueueForTests,
  subscribeLocalModelCleanup,
  voiceSettingsQueryOptions,
} from "../voice-settings-queries";
import { voiceSettingsQueryKey } from "../voice-settings-query-keys";
import {
  voiceVocabularyWikiSuggestionsQueryKey,
  type VoiceSettingsWire,
} from "./voice-vocabulary-api";
import { voiceVocabularyLanguagesMessages } from "./voice-vocabulary-languages.messages";
import { VoiceVocabularyAndLanguagesSection } from "./voice-vocabulary-languages-section";
import {
  goSimpleLowercase,
  isValidStrictLanguageCode,
  isValidSummaryOutputLanguage,
  MAX_CUSTOM_VOCABULARY_TERMS,
  normalizeWireCustomVocabulary,
  normalizeWireSpokenLanguages,
  normalizeWireSummaryOutputLanguage,
  normalizeWireWikiSuggestions,
  planSpokenLanguageChange,
  planSpokenLanguageToggle,
  planVocabularyAddition,
  removeVocabularyTerm,
  validateCustomVocabularyTerm,
} from "./voice-vocabulary-model";

const VOICE_SETTINGS_PATH = "/v0/tenants/{tenantId}/voice-settings";
const VOICE_POLICY_PATH = "/v0/tenants/{tenantId}/voice-media-policy";
const LOCAL_SPEECH_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech";
const LOCAL_SPEECH_ACTION_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions";
const WIKI_SUGGESTIONS_PATH =
  "/v0/tenants/{tenantId}/voice-settings/vocabulary/wiki-suggestions";

function makeVoiceSettings(
  overrides: Partial<VoiceSettingsWire> = {},
): VoiceSettingsWire {
  return {
    custom_vocabulary: [],
    keep_loaded_seconds: 900,
    language: "auto",
    silence_timeout_seconds: 0,
    speech_provider: "local",
    spoken_languages: [],
    summary_output_language: "auto_dominant",
    use_gpu: true,
    ...overrides,
  };
}

interface HarnessOptions {
  readonly legacyLanguage?: string;
  readonly settings?: VoiceSettingsWire;
  readonly settingsLoaded?: boolean;
  readonly tenantId?: string;
}

function renderSection(
  runtime: TestTeamHubRuntime,
  options: HarnessOptions = {},
) {
  const tenantId = options.tenantId ?? "tenant-northstar";
  const settings = options.settings ?? makeVoiceSettings();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(voiceSettingsQueryKey(tenantId), settings);

  const ui = (props: HarnessOptions) => (
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <VoiceVocabularyAndLanguagesSection
            legacyLanguage={props.legacyLanguage ?? "auto"}
            settings={props.settings ?? settings}
            settingsLoaded={props.settingsLoaded ?? true}
            tenantId={props.tenantId ?? tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>
  );

  const rendered = render(ui(options));
  return {
    ...rendered,
    queryClient,
    rerenderSection: (next: HarnessOptions) => {
      if (next.settings !== undefined) {
        queryClient.setQueryData(
          voiceSettingsQueryKey(next.tenantId ?? tenantId),
          next.settings,
        );
      }
      rendered.rerender(ui(next));
    },
  };
}

function makeLocalSpeechView(computerId: string): TeamHubLocalSpeechView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Studio Mac",
      status: "online",
    },
    config: {
      keep_loaded_seconds: 900,
      language: "auto",
      model_id: "whisper-large-v3-turbo",
      use_gpu: true,
    },
    models: [
      {
        active: true,
        commercial_notice: null,
        disk_size_bytes: 601_882_624,
        engine: "whisper.cpp",
        gpu_supported: true,
        id: "whisper-large-v3-turbo",
        language_count: 99,
        languages: ["auto"],
        license: "MIT",
        license_url:
          "https://huggingface.co/openai/whisper-large-v3-turbo/blob/main/LICENSE",
        name: "Whisper Large v3 Turbo (Q5_0)",
        quality_rating: "high-multilingual",
        ram_estimate_bytes: 1_288_490_188,
        state: "loaded",
        vram_estimate_bytes: 1_073_741_824,
      },
    ],
    observed_at: "2026-11-26T13:20:00Z",
    runtime: {
      active_model: "whisper-large-v3-turbo",
      active_sessions: 0,
      effective_device: "metal",
      engine: "whisper.cpp",
      fallback_detail: null,
      idle_remaining_seconds: 850,
      keep_loaded_seconds: 900,
      ram_used_bytes: 800_000_000,
      requested_device: "gpu",
      running: true,
      state: "loaded",
      vram_used_bytes: 900_000_000,
    },
    tool_version: "0.1.0.dev60",
    viewer_is_owner: true,
  };
}

function makeVoicePolicy(
  overrides: Partial<TeamHubVoiceMediaPolicy> = {},
): TeamHubVoiceMediaPolicy {
  return {
    active_speech_provider: "local",
    local_speech_available: true,
    local_speech_enabled: true,
    local_speech_ready: true,
    soniox_key: { can_save: true, source: "none" },
    voice_available: true,
    voice_media_supported: true,
    xai_key: { can_save: true, source: "none" },
    ...overrides,
  };
}

function renderVoiceSettingsPage(
  runtime: TestTeamHubRuntime,
  tenantId = "tenant-northstar",
  existingQueryClient?: QueryClient,
) {
  const queryClient =
    existingQueryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

  const tree = () => (
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/voice`]}>
            <Routes>
              <Route
                element={<VoiceSettingsPage />}
                path="/t/:tenantId/settings/voice"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>
  );

  const rendered = render(tree());
  return {
    ...rendered,
    queryClient,
    remount: () => render(tree()),
  };
}

afterEach(async () => {
  cleanup();
  resetVoiceUiForTest();
  resetVoiceSettingsQueueForTests();
  vi.restoreAllMocks();
  await setLanguage("en");
});

describe("voice-vocabulary-model pure guards", () => {
  it("defensively normalizes Go nil/null/malformed wire arrays and language codes", () => {
    expect(normalizeWireCustomVocabulary(null)).toEqual([]);
    expect(normalizeWireCustomVocabulary(undefined)).toEqual([]);
    expect(
      normalizeWireCustomVocabulary([
        null,
        123,
        {},
        "  Alpha  ",
        "Alpha",
        "alpha",
        "Bad\u202ETerm",
        "Beta",
      ]),
    ).toEqual(["Alpha", "alpha", "Beta"]);

    expect(normalizeWireSpokenLanguages(null)).toEqual([]);
    expect(
      normalizeWireSpokenLanguages([
        null,
        42,
        "auto",
        "auto_dominant",
        "EN",
        "zh",
        "ZH",
        "en-US",
        "too-long-".repeat(6),
      ]),
    ).toEqual(["zh", "en-US"]);

    expect(normalizeWireSummaryOutputLanguage(null)).toBe("auto_dominant");
    expect(normalizeWireSummaryOutputLanguage("")).toBe("auto_dominant");
    expect(normalizeWireSummaryOutputLanguage("auto")).toBe("auto_dominant");
    expect(normalizeWireSummaryOutputLanguage("EN")).toBe("auto_dominant");
    expect(normalizeWireSummaryOutputLanguage("zh-CN")).toBe("zh-CN");

    expect(normalizeWireWikiSuggestions(null)).toEqual([]);
    expect(normalizeWireWikiSuggestions({ suggestions: null })).toEqual([]);
    expect(
      normalizeWireWikiSuggestions({
        suggestions: [
          null,
          { term: "Bad\u200B", source_kind: "contact", page_id: "p1" },
          { term: "UnknownKind", source_kind: "invalid", page_id: "p2" },
          {
            already_in_vocabulary: true,
            page_id: "p3",
            page_title: "Atlas",
            source_kind: "project",
            term: "Atlas",
          },
          {
            already_in_vocabulary: false,
            page_id: "p4",
            page_title: "Atlas dup",
            source_kind: "project",
            term: "atlas",
          },
        ],
      }),
    ).toEqual([
      {
        alreadyInVocabulary: true,
        key: "atlas",
        pageId: "p3",
        pageTitle: "Atlas",
        sourceKind: "project",
        term: "Atlas",
      },
    ]);
  });

  it("validates 64-rune surrogate pairs, rejects control/Cf characters, and avoids prototype pollution", () => {
    const rocket64 = "\uD83D\uDE80".repeat(64);
    const rocket65 = "\uD83D\uDE80".repeat(65);
    expect(validateCustomVocabularyTerm(rocket64)).toEqual({
      ok: true,
      value: rocket64,
    });
    expect(validateCustomVocabularyTerm(rocket65)).toEqual({
      ok: false,
      reason: "too_long",
    });

    for (const bad of [
      "abc\u0007def",
      "abc\u007fdef",
      "abc\u0085def",
      "abc\u2028def",
      "abc\u2029def",
      "abc\u202Edef",
      "abc\u200Bdef",
      "\u202Eleading",
    ]) {
      expect(validateCustomVocabularyTerm(bad)).toEqual({
        ok: false,
        reason: "invalid_chars",
      });
    }

    const plan = planVocabularyAddition(
      ["__proto__"],
      "Alice, bob\uFF0Calice;BOB\uFF1Bconstructor\ntoString\n__PROTO__",
    );
    expect(plan).toEqual({
      addedCount: 4,
      addedTerms: ["Alice", "bob", "constructor", "toString"],
      next: ["__proto__", "Alice", "bob", "constructor", "toString"],
      ok: true,
    });
  });

  it("matches Go strings.ToLower 1:1 for Greek final sigma and Turkish dotted capital I", () => {
    const greekUpper = "\u039F\u03A3";
    const greekFinal = "\u03BF\u03C2";
    expect(goSimpleLowercase(greekUpper)).toBe("\u03BF\u03C3");
    expect(goSimpleLowercase(greekFinal)).toBe(greekFinal);
    expect(normalizeWireCustomVocabulary([greekUpper, greekFinal])).toEqual([
      greekUpper,
      greekFinal,
    ]);
    expect(planVocabularyAddition([greekUpper, greekFinal], "new")).toEqual({
      addedCount: 1,
      addedTerms: ["new"],
      next: [greekUpper, greekFinal, "new"],
      ok: true,
    });

    const turkishDottedCapitalI = "\u0130";
    expect(goSimpleLowercase(turkishDottedCapitalI)).toBe("i");
    expect(goSimpleLowercase(turkishDottedCapitalI)).not.toBe("i\u0307");
    expect(planVocabularyAddition([turkishDottedCapitalI], "i")).toEqual({
      ok: false,
      reason: "duplicate_only",
    });

    // Preserves existing server-stored entries verbatim across Unicode version drift
    // (including U+A7DD/U+0277 and any pair that collides under local folding).
    expect(planVocabularyAddition(["\uA7DD", "\u0277"], "new")).toEqual({
      addedCount: 1,
      addedTerms: ["new"],
      next: ["\uA7DD", "\u0277", "new"],
      ok: true,
    });
    expect(removeVocabularyTerm(["\uA7DD", "\u0277", "new"], "new")).toEqual([
      "\uA7DD",
      "\u0277",
    ]);
    expect(planVocabularyAddition([turkishDottedCapitalI, "i"], "new")).toEqual(
      {
        addedCount: 1,
        addedTerms: ["new"],
        next: [turkishDottedCapitalI, "i", "new"],
        ok: true,
      },
    );
    expect(removeVocabularyTerm([turkishDottedCapitalI, "i"], "i")).toEqual([
      turkishDottedCapitalI,
    ]);
    // Exact-match-only removal: repeated removal of an already-removed colliding
    // term never falls back to normalized-key matching or deletes its sibling.
    expect(removeVocabularyTerm(["i"], turkishDottedCapitalI)).toEqual(["i"]);
    expect(removeVocabularyTerm(["\u0277"], "\uA7DD")).toEqual(["\u0277"]);
  });

  it("enforces strict spoken and summary language validation", () => {
    expect(isValidStrictLanguageCode("zh")).toBe(true);
    expect(isValidStrictLanguageCode("zh-CN")).toBe(true);
    expect(isValidStrictLanguageCode("en-US")).toBe(true);
    expect(isValidStrictLanguageCode("auto")).toBe(false);
    expect(isValidStrictLanguageCode("auto_dominant")).toBe(false);
    expect(isValidStrictLanguageCode("EN")).toBe(false);
    expect(isValidStrictLanguageCode("a")).toBe(false);
    expect(isValidStrictLanguageCode("zh-" + "a".repeat(31))).toBe(false);

    expect(isValidSummaryOutputLanguage("auto_dominant")).toBe(true);
    expect(isValidSummaryOutputLanguage("zh-TW")).toBe(true);
    expect(isValidSummaryOutputLanguage("auto")).toBe(false);
    expect(isValidSummaryOutputLanguage("")).toBe(false);

    const eight = ["zh", "en", "ja", "ko", "yue", "es", "fr", "de"];
    expect(planSpokenLanguageToggle(eight, "pt")).toEqual({
      ok: false,
      reason: "limit_reached",
    });
    expect(planSpokenLanguageToggle(eight, "en")).toEqual({
      next: ["zh", "ja", "ko", "yue", "es", "fr", "de"],
      ok: true,
    });
    expect(planSpokenLanguageChange(["zh"], "zh", true)).toEqual({
      changed: false,
      next: ["zh"],
      ok: true,
    });
    expect(planSpokenLanguageChange([], "zh", false)).toEqual({
      changed: false,
      next: [],
      ok: true,
    });
  });
});

describe("VoiceVocabularyAndLanguagesSection (<React.StrictMode>)", () => {
  it("guards Chinese IME composition, supports batch split & case-insensitive dedupe, and blocks raw-term leakage on invalid input", async () => {
    const runtime = createTestTeamHubRuntime();
    const patchBodies: unknown[] = [];
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const consoleWarnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["ExistingTerm"],
    });
    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      });

    const { rerenderSection } = renderSection(runtime, {
      settings: serverSettings,
    });

    const input = screen.getByLabelText("Add personal vocabulary");

    // 1. IME composition Enter must not submit.
    fireEvent.change(input, { target: { value: "PendingComposition" } });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(patchBodies).toEqual([]);
    fireEvent.compositionEnd(input);

    // 2. Reject U+202E without echoing the raw term in UI or console.
    const secretInvalidTerm = "TopSecretToken\u202E999";
    fireEvent.change(input, { target: { value: secretInvalidTerm } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(
      screen.getByText(
        "Words cannot include invisible formatting or control characters.",
      ),
    ).toBeVisible();
    expect(input).toHaveValue(secretInvalidTerm);
    expect(document.body.textContent).not.toContain("TopSecretToken");
    expect(consoleLogSpy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(patchBodies).toEqual([]);

    // 3. Batch split on ASCII/CJK commas, semicolons, and pasted newlines with dedupe.
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.paste(input, {
      clipboardData: {
        getData: () =>
          "ExistingTerm, LingerX\uFF0CAlpha;lingerx\uFF1BBeta\nalpha",
      },
    });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(patchBodies).toEqual([
        { custom_vocabulary: ["ExistingTerm", "LingerX", "Alpha", "Beta"] },
      ]),
    );
    expect(Object.keys(patchBodies[0] as Record<string, unknown>)).toEqual([
      "custom_vocabulary",
    ]);
    await waitFor(() => expect(input).toHaveValue(""));

    // Verify re-render with updated settings shows chips and allows removal.
    rerenderSection({
      settings: makeVoiceSettings({
        custom_vocabulary: ["ExistingTerm", "LingerX", "Alpha", "Beta"],
      }),
    });
    expect(screen.getByText("4 / 200 words")).toBeVisible();
    const removeAlpha = screen.getByRole("button", { name: "Remove Alpha" });
    expect(removeAlpha).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(removeAlpha);
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies[1]).toEqual({
      custom_vocabulary: ["ExistingTerm", "LingerX", "Beta"],
    });
  });

  it("enforces 200-word non-truncating limit, collapses >24 chips, and protects Clear All behind ConfirmDialog with voice-risk contract", async () => {
    const runtime = createTestTeamHubRuntime();
    const terms199 = Array.from(
      { length: MAX_CUSTOM_VOCABULARY_TERMS - 1 },
      (_, idx) => `Term${String(idx + 1).padStart(3, "0")}`,
    );
    let serverSettings = makeVoiceSettings({ custom_vocabulary: terms199 });
    const patchBodies: unknown[] = [];
    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      });

    renderSection(runtime, {
      settings: serverSettings,
    });

    // >24 terms collapse cleanly and expand on click.
    expect(document.querySelectorAll("[data-voice-vocab-chip]")).toHaveLength(
      24,
    );
    const expandBtn = screen.getByRole("button", {
      name: "Show all 199 words",
    });
    expect(expandBtn).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(expandBtn);
    expect(document.querySelectorAll("[data-voice-vocab-chip]")).toHaveLength(
      199,
    );

    // Adding 2 new terms when only 1 slot remains must NOT silently truncate.
    const input = screen.getByLabelText("Add personal vocabulary");
    fireEvent.change(input, { target: { value: "OverflowOne, OverflowTwo" } });
    const addBtn = screen.getByRole("button", { name: "Add" });
    expect(addBtn).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(addBtn);

    expect(
      await screen.findByText(
        "Too many words to add. You can add up to 1 more (max 200).",
      ),
    ).toBeVisible();
    expect(input).toHaveValue("OverflowOne, OverflowTwo");
    expect(patchBodies).toEqual([]);

    // Clear all opens ConfirmDialog: Cancel has data-voice-close, Confirm has data-voice-risk="never".
    const clearTrigger = screen.getByRole("button", { name: "Clear all" });
    expect(clearTrigger).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(clearTrigger);

    const dialog = await screen.findByRole("dialog", {
      name: "Clear all personal vocabulary?",
    });
    const cancelBtn = within(dialog).getByRole("button", { name: "Cancel" });
    const confirmBtn = within(dialog).getByRole("button", {
      name: "Clear all",
    });
    expect(cancelBtn).toHaveAttribute("data-voice-close");
    expect(cancelBtn).not.toHaveAttribute("data-voice-risk");
    expect(confirmBtn).toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(confirmBtn);
    await waitFor(() =>
      expect(patchBodies).toEqual([{ custom_vocabulary: [] }]),
    );
  });

  it("loads Wiki suggestions lazily on open, renders 6 source kinds, disables already-added terms, enforces remaining quota, and imports via isolated PATCH", async () => {
    const runtime = createTestTeamHubRuntime();
    // Start at 198 terms so only 2 slots remain!
    const existing198 = [
      "Lin Xiao",
      ...Array.from({ length: 197 }, (_, idx) => `Saved${idx + 1}`),
    ];
    let serverSettings = makeVoiceSettings({ custom_vocabulary: existing198 });
    const patchBodies: unknown[] = [];
    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("GET", WIKI_SUGGESTIONS_PATH, () => ({
        suggestions: [
          {
            already_in_vocabulary: true,
            page_id: "p-1",
            page_title: "Contacts / Lin",
            source_kind: "contact",
            term: "Lin Xiao",
          },
          {
            already_in_vocabulary: false,
            page_id: "p-2",
            page_title: "Client / Yunfan",
            source_kind: "client",
            term: "Yunfan",
          },
          {
            already_in_vocabulary: false,
            page_id: "p-3",
            page_title: "Project / StarMap",
            source_kind: "project",
            term: "StarMap",
          },
          {
            already_in_vocabulary: false,
            page_id: "p-4",
            page_title: "Glossary / Terms",
            source_kind: "glossary",
            term: "LingerX",
          },
          {
            already_in_vocabulary: false,
            page_id: "p-5",
            page_title: "Topic / Audio",
            source_kind: "topic",
            term: "EdgeVoice",
          },
          {
            already_in_vocabulary: false,
            page_id: "p-6",
            page_title: "Entity / Aurora",
            source_kind: "entity",
            term: "Aurora",
          },
        ],
      }))
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      });

    renderSection(runtime, {
      settings: serverSettings,
    });

    // Read-only Wiki suggestions MUST NOT fetch while modal is closed.
    expect(
      runtime.server.requestsTo("GET", WIKI_SUGGESTIONS_PATH),
    ).toHaveLength(0);

    const importBtn = screen.getByRole("button", { name: "Import from Wiki" });
    expect(importBtn).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(importBtn);

    const dialog = await screen.findByRole("dialog", {
      name: "Import terms from your Wiki",
    });
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", WIKI_SUGGESTIONS_PATH).length,
      ).toBeGreaterThanOrEqual(1),
    );
    const readsAfterOpen = runtime.server.requestsTo(
      "GET",
      WIKI_SUGGESTIONS_PATH,
    ).length;

    // All 6 source categories render dynamically.
    for (const label of [
      "All",
      "Contacts",
      "Clients",
      "Projects",
      "Glossary",
      "Topics",
      "Notes",
    ]) {
      expect(
        within(dialog).getByRole("button", { name: new RegExp(`^${label}`) }),
      ).toBeVisible();
    }

    // Already added row is disabled and labeled.
    const alreadyCheckbox = within(dialog).getByRole("checkbox", {
      name: /Lin Xiao/,
    });
    expect(alreadyCheckbox).toBeDisabled();
    expect(within(dialog).getByText("Already added")).toBeVisible();

    // Regex metacharacters in search input work cleanly via substring search
    // without triggering extra backend fetches.
    const searchInput = within(dialog).getByLabelText(
      "Filter Wiki suggestions",
    );
    fireEvent.change(searchInput, { target: { value: "[(" } });
    expect(
      within(dialog).getByText("No Wiki suggestions match your search."),
    ).toBeVisible();
    fireEvent.change(searchInput, { target: { value: "" } });
    expect(
      runtime.server.requestsTo("GET", WIKI_SUGGESTIONS_PATH),
    ).toHaveLength(readsAfterOpen);

    // Select 2 items (fills remaining 2 slots); third unchecked checkbox locks.
    const yunfanBox = within(dialog).getByRole("checkbox", { name: /Yunfan/ });
    const starMapBox = within(dialog).getByRole("checkbox", {
      name: /StarMap/,
    });
    const auroraBox = within(dialog).getByRole("checkbox", { name: /Aurora/ });

    fireEvent.click(yunfanBox);
    fireEvent.click(starMapBox);
    expect(
      within(dialog).getByText(/2 selected .* 0 slots left/),
    ).toBeVisible();
    expect(auroraBox).toBeDisabled();

    // Cancel button carries data-voice-close, Confirm button omits data-voice-risk.
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toHaveAttribute("data-voice-close");
    const confirmImportBtn = within(dialog).getByRole("button", {
      name: "Add selected (2)",
    });
    expect(confirmImportBtn).not.toHaveAttribute("data-voice-risk");

    fireEvent.click(confirmImportBtn);
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(Object.keys(patchBodies[0] as Record<string, unknown>)).toEqual([
      "custom_vocabulary",
    ]);
    expect(
      (
        patchBodies[0] as { custom_vocabulary: string[] }
      ).custom_vocabulary.slice(-2),
    ).toEqual(["Yunfan", "StarMap"]);
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("handles empty Wiki suggestions and 404/501 graceful Chinese fallback", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", WIKI_SUGGESTIONS_PATH, () =>
      teamHubErrorResponse(404, "NOT_FOUND", "Not found"),
    );

    renderSection(runtime);
    fireEvent.click(
      screen.getByRole("button", {
        name: zhCnShard.voiceVocabularyLanguagesLingerx.vocabImportFromWiki,
      }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: zhCnShard.voiceVocabularyLanguagesLingerx.wikiModalTitle,
    });
    expect(
      await within(dialog).findByText(
        zhCnShard.voiceVocabularyLanguagesLingerx.wikiUnsupported,
      ),
    ).toBeVisible();

    cleanup();

    const emptyRuntime = createTestTeamHubRuntime();
    emptyRuntime.server.on("GET", WIKI_SUGGESTIONS_PATH, () => ({
      suggestions: [],
    }));
    renderSection(emptyRuntime);
    fireEvent.click(
      screen.getByRole("button", {
        name: zhCnShard.voiceVocabularyLanguagesLingerx.vocabImportFromWiki,
      }),
    );
    const emptyDialog = await screen.findByRole("dialog", {
      name: zhCnShard.voiceVocabularyLanguagesLingerx.wikiModalTitle,
    });
    expect(
      await within(emptyDialog).findByText(
        zhCnShard.voiceVocabularyLanguagesLingerx.wikiEmpty,
      ),
    ).toBeVisible();
  });

  it("isolates spoken_languages and summary_output_language PATCH payloads and preserves extra stored codes", async () => {
    const runtime = createTestTeamHubRuntime();
    let serverSettings = makeVoiceSettings({
      spoken_languages: ["nl-NL"],
      summary_output_language: "es-MX",
    });
    const patchBodies: Partial<VoiceSettingsWire>[] = [];
    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        const record = body as Partial<VoiceSettingsWire>;
        patchBodies.push(record);
        serverSettings = {
          ...serverSettings,
          ...record,
        };
        return serverSettings;
      });

    const { rerenderSection } = renderSection(runtime, {
      settings: serverSettings,
    });

    // Extra stored code "nl-NL" is rendered so user can toggle it off.
    const dutchChip = screen.getByRole("button", { name: "nl-NL" });
    expect(dutchChip).toHaveAttribute("aria-pressed", "true");
    expect(dutchChip).not.toHaveAttribute("data-voice-risk");

    // Toggle "zh" -> sends ONLY { spoken_languages: ["nl-NL", "zh"] } (never summary_output_language!).
    fireEvent.click(screen.getByRole("button", { name: "Chinese" }));
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(Object.keys(patchBodies[0]!)).toEqual(["spoken_languages"]);
    expect(patchBodies[0]).toEqual({ spoken_languages: ["nl-NL", "zh"] });

    // Render 8 languages -> remaining presets disabled.
    const eight = ["zh", "en", "ja", "ko", "yue", "es", "fr", "de"];
    rerenderSection({
      settings: makeVoiceSettings({
        spoken_languages: eight,
        summary_output_language: "es-MX",
      }),
    });
    expect(screen.getByRole("button", { name: "Portuguese" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Chinese/ })).toBeEnabled();

    // Reset to default sends ONLY { spoken_languages: [] } and carries voice-risk="confirm".
    const resetSpokenBtn = screen.getByRole("button", {
      name: "Reset to default",
    });
    expect(resetSpokenBtn).toHaveAttribute("data-voice-risk", "confirm");
    fireEvent.click(resetSpokenBtn);
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(Object.keys(patchBodies[1]!)).toEqual(["spoken_languages"]);
    expect(patchBodies[1]).toEqual({ spoken_languages: [] });

    // Lowercase stored preset "zh-cn" canonicalizes to preset option "zh-CN".
    rerenderSection({
      settings: makeVoiceSettings({
        spoken_languages: [],
        summary_output_language: "zh-cn",
      }),
    });
    const summarySelect = screen.getByRole("combobox", {
      name: "Summary language",
    });
    expect(summarySelect).toHaveTextContent("Simplified Chinese");

    // Summary output language select preserves extra "es-MX" and switches to explicit "auto_dominant".
    rerenderSection({
      settings: makeVoiceSettings({
        spoken_languages: [],
        summary_output_language: "es-MX",
      }),
    });
    expect(summarySelect).toHaveTextContent("es-MX");
    fireEvent.click(summarySelect);
    fireEvent.click(
      await screen.findByRole("option", {
        name: "Match the meeting's main language",
      }),
    );
    await waitFor(() => expect(patchBodies).toHaveLength(3));
    expect(Object.keys(patchBodies[2]!)).toEqual(["summary_output_language"]);
    expect(patchBodies[2]).toEqual({
      summary_output_language: "auto_dominant",
    });
  });

  it("blocks same-tick double clicks with sync useRef lock and ignores stale cross-tenant responses", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveFirstPatch!: (value: VoiceSettingsWire) => void;
    let patchCount = 0;

    runtime.server.on("PATCH", VOICE_SETTINGS_PATH, ({ body, params }) => {
      patchCount += 1;
      if (patchCount === 1) {
        return new Promise<VoiceSettingsWire>((resolve) => {
          resolveFirstPatch = resolve;
        });
      }
      return makeVoiceSettings({
        ...(body as Partial<VoiceSettingsWire>),
        language: params.tenantId === "tenant-b" ? "en" : "auto",
      });
    });

    const { queryClient, rerenderSection } = renderSection(runtime, {
      settings: makeVoiceSettings({ spoken_languages: [] }),
      tenantId: "tenant-a",
    });

    const chineseBtn = screen.getByRole("button", { name: "Chinese" });
    fireEvent.click(chineseBtn);
    fireEvent.click(chineseBtn);
    await waitFor(() => expect(patchCount).toBe(1));

    // Switch tenant while tenant-a PATCH is still in flight.
    const tenantBSettings = makeVoiceSettings({
      custom_vocabulary: ["TenantBOnly"],
      spoken_languages: ["ja"],
    });
    queryClient.setQueryData(
      voiceSettingsQueryKey("tenant-b"),
      tenantBSettings,
    );
    rerenderSection({
      settings: tenantBSettings,
      tenantId: "tenant-b",
    });

    // Late resolve from tenant-a must reconcile tenant-a's own cache without
    // polluting tenant-b's cache or active status banner.
    resolveFirstPatch(makeVoiceSettings({ spoken_languages: ["zh"] }));
    await waitFor(() =>
      expect(
        queryClient.getQueryData(voiceSettingsQueryKey("tenant-a")),
      ).toEqual(makeVoiceSettings({ spoken_languages: ["zh"] })),
    );

    expect(queryClient.getQueryData(voiceSettingsQueryKey("tenant-b"))).toEqual(
      tenantBSettings,
    );
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("serializes concurrent parent language save and child vocabulary PATCH without losing saved words", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];

    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["ExistingTerm"],
      language: "auto",
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const timeline: string[] = [];
    let resolveLocalConfigure!: () => void;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => makeLocalSpeechView(computerId))
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        timeline.push("put:start");
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        timeline.push("put:end");
        return serverSettings;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, () => {
        timeline.push("configure:start");
        return new Promise((resolve) => {
          resolveLocalConfigure = () => {
            timeline.push("configure:end");
            resolve({ ok: true });
          };
        });
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        timeline.push("patch:start");
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        timeline.push("patch:end");
        return serverSettings;
      });

    renderVoiceSettingsPage(runtime, "tenant-race");

    // Wait for lazy vocabulary section AND local speech computer/model inventory to load
    // so parent language save always forwards local speech configure even under loaded CI.
    const vocabInput = await screen.findByLabelText("Add personal vocabulary");
    expect(screen.getByText("ExistingTerm")).toBeVisible();
    await waitFor(() =>
      expect(
        document.querySelector('[data-speech-model="whisper-large-v3-turbo"]'),
      ).not.toBeNull(),
    );

    // 1. Trigger parent language save (PUT completes, local speech configure stays pending).
    const defaultLanguageSelect = screen.getByRole("combobox", {
      name: "Language",
    });
    fireEvent.click(defaultLanguageSelect);
    fireEvent.click(await screen.findByRole("option", { name: "English" }));
    await waitFor(() => expect(resolveLocalConfigure).toBeDefined());

    // 2. While parent save is still in flight, submit a child vocabulary addition.
    fireEvent.change(vocabInput, { target: { value: "ConcurrentWord" } });
    fireEvent.keyDown(vocabInput, { key: "Enter" });

    // Child PATCH must wait in the FIFO queue behind the parent operation.
    await Promise.resolve();
    expect(timeline).toEqual(["put:start", "put:end", "configure:start"]);

    // 3. Complete parent local speech configure -> child PATCH now executes strictly after it.
    resolveLocalConfigure();
    await waitFor(() =>
      expect(screen.getByText("ConcurrentWord")).toBeVisible(),
    );
    expect(timeline).toEqual([
      "put:start",
      "put:end",
      "configure:start",
      "configure:end",
      "patch:start",
      "patch:end",
    ]);

    // 4. Reverse direction: start a delayed child PATCH first, then trigger parent language save;
    // parent PUT must wait in FIFO queue so child's newly saved word is never overwritten!
    let resolveChildPatch!: () => void;
    let delayNextPatch = true;
    runtime.server.on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
      timeline.push("patch2:start");
      serverSettings = {
        ...serverSettings,
        ...(body as Partial<VoiceSettingsWire>),
      };
      if (delayNextPatch) {
        delayNextPatch = false;
        return new Promise<VoiceSettingsWire>((resolve) => {
          resolveChildPatch = () => {
            timeline.push("patch2:end");
            resolve(serverSettings);
          };
        });
      }
      timeline.push("patch2:end");
      return serverSettings;
    });
    runtime.server.on("POST", LOCAL_SPEECH_ACTION_PATH, () => {
      timeline.push("configure2:done");
      return { ok: true };
    });

    fireEvent.change(vocabInput, { target: { value: "FollowUpWord" } });
    fireEvent.keyDown(vocabInput, { key: "Enter" });
    await waitFor(() => expect(resolveChildPatch).toBeDefined());

    // Trigger parent language change while child PATCH is still pending.
    fireEvent.click(defaultLanguageSelect);
    fireEvent.click(await screen.findByRole("option", { name: "Japanese" }));
    await Promise.resolve();
    expect(timeline).toEqual([
      "put:start",
      "put:end",
      "configure:start",
      "configure:end",
      "patch:start",
      "patch:end",
      "patch2:start",
    ]);

    resolveChildPatch();
    await waitFor(() => expect(screen.getByText("FollowUpWord")).toBeVisible());
    await waitFor(() => expect(serverSettings.language).toBe("ja"));
    expect(timeline).toEqual([
      "put:start",
      "put:end",
      "configure:start",
      "configure:end",
      "patch:start",
      "patch:end",
      "patch2:start",
      "patch2:end",
      "put:start",
      "put:end",
      "configure2:done",
    ]);
    expect(screen.getByText("ExistingTerm")).toBeVisible();
    expect(screen.getByText("ConcurrentWord")).toBeVisible();
    expect(serverSettings.custom_vocabulary).toEqual([
      "ExistingTerm",
      "ConcurrentWord",
      "FollowUpWord",
    ]);
  });

  it("reconciles successful vocabulary PATCH into cache even after unmount and retains both terms on remount", async () => {
    const runtime = createTestTeamHubRuntime();
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: [],
      speech_provider: "cloud",
    });
    let resolveFirstPatch!: (value: VoiceSettingsWire) => void;
    let patchCallCount = 0;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchCallCount += 1;
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        if (patchCallCount === 1) {
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveFirstPatch = resolve;
          });
        }
        return next;
      });

    const firstRender = renderVoiceSettingsPage(runtime, "tenant-unmount");
    const input = await screen.findByLabelText("Add personal vocabulary");
    fireEvent.change(input, { target: { value: "PersistedAcrossNav" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(resolveFirstPatch).toBeDefined());

    // Unmount while the PATCH is still in flight.
    firstRender.unmount();

    // Resolve the in-flight PATCH after unmount; cache MUST still reconcile.
    resolveFirstPatch(serverSettings);
    await waitFor(() =>
      expect(
        firstRender.queryClient.getQueryData<VoiceSettingsWire>(
          voiceSettingsQueryKey("tenant-unmount"),
        )?.custom_vocabulary,
      ).toEqual(["PersistedAcrossNav"]),
    );

    // Remount with the same QueryClient: term is immediately present from cache.
    renderVoiceSettingsPage(runtime, "tenant-unmount", firstRender.queryClient);
    expect(await screen.findByText("PersistedAcrossNav")).toBeVisible();

    const inputAfterRemount = screen.getByLabelText("Add personal vocabulary");
    fireEvent.change(inputAfterRemount, { target: { value: "SecondWord" } });
    fireEvent.keyDown(inputAfterRemount, { key: "Enter" });

    await waitFor(() => expect(screen.getByText("SecondWord")).toBeVisible());
    expect(screen.getByText("PersistedAcrossNav")).toBeVisible();
    expect(serverSettings.custom_vocabulary).toEqual([
      "PersistedAcrossNav",
      "SecondWord",
    ]);
  });

  it("prunes stale Wiki selection keys on refresh at 199/200 so remaining slot stays selectable", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveRefresh!: (value: { suggestions: unknown[] }) => void;
    runtime.server.on("GET", WIKI_SUGGESTIONS_PATH, () => {
      return new Promise((resolve) => {
        resolveRefresh = resolve;
      });
    });

    const terms199 = Array.from(
      { length: MAX_CUSTOM_VOCABULARY_TERMS - 1 },
      (_, idx) => `Saved${idx + 1}`,
    );
    const { queryClient } = renderSection(runtime, {
      settings: makeVoiceSettings({ custom_vocabulary: terms199 }),
    });

    // Seed cached suggestion A so user can select it before background refresh returns [B, C].
    queryClient.setQueryData(
      voiceVocabularyWikiSuggestionsQueryKey("tenant-northstar"),
      [
        {
          alreadyInVocabulary: false,
          key: "alpha",
          pageId: "p-a",
          pageTitle: "Page A",
          sourceKind: "project",
          term: "Alpha",
        },
      ],
    );

    fireEvent.click(screen.getByRole("button", { name: "Import from Wiki" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Import terms from your Wiki",
    });

    const alphaBox = within(dialog).getByRole("checkbox", { name: /Alpha/ });
    fireEvent.click(alphaBox);
    expect(
      within(dialog).getByText(/1 selected .* 0 slots left/),
    ).toBeVisible();

    // Refresh resolves with [Beta, Gamma] (Alpha disappeared).
    await waitFor(() => expect(resolveRefresh).toBeDefined());
    resolveRefresh({
      suggestions: [
        {
          already_in_vocabulary: false,
          page_id: "p-b",
          page_title: "Page B",
          source_kind: "project",
          term: "Beta",
        },
        {
          already_in_vocabulary: false,
          page_id: "p-c",
          page_title: "Page C",
          source_kind: "project",
          term: "Gamma",
        },
      ],
    });

    const betaBox = await within(dialog).findByRole("checkbox", {
      name: /Beta/,
    });
    expect(
      within(dialog).getByText(/0 selected .* 1 slots left/),
    ).toBeVisible();

    // Clicking Beta must succeed (previously blocked by stale selectedKeys).
    fireEvent.click(betaBox);
    expect(betaBox).toBeChecked();
    expect(
      within(dialog).getByText(/1 selected .* 0 slots left/),
    ).toBeVisible();

    // Deselect and verify Select visible selects up to the 1 remaining slot cleanly.
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Deselect all" }),
    );
    expect(
      within(dialog).getByText(/0 selected .* 1 slots left/),
    ).toBeVisible();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Select visible" }),
    );
    expect(
      within(dialog).getByText(/1 selected .* 0 slots left/),
    ).toBeVisible();
    expect(betaBox).toBeChecked();
  });

  it("keeps Wiki Deselect all and Clear search voice-actionable (not never/close) in both English and zh-CN", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", WIKI_SUGGESTIONS_PATH, () => ({
      suggestions: [
        {
          already_in_vocabulary: false,
          page_id: "p-1",
          page_title: "Project / StarMap",
          source_kind: "project",
          term: "StarMap",
        },
      ],
    }));

    function stubDialogGeometry(dialogEl: HTMLElement) {
      let top = 10;
      const nodes = [
        dialogEl,
        ...dialogEl.querySelectorAll<HTMLElement>("button, input"),
      ];
      for (const el of nodes) {
        const y = (top += 30);
        el.getBoundingClientRect = () =>
          ({
            bottom: y + 24,
            height: 24,
            left: 40,
            right: 240,
            top: y,
            width: 200,
          }) as DOMRect;
      }
    }

    // 1. English locale verification via real voice-ui-bridge classification & element collection.
    await setLanguage("en");
    renderSection(runtime);
    fireEvent.click(screen.getByRole("button", { name: "Import from Wiki" }));
    const enDialog = await screen.findByRole("dialog", {
      name: "Import terms from your Wiki",
    });
    fireEvent.click(
      await within(enDialog).findByRole("checkbox", { name: /StarMap/ }),
    );
    const enSearch = within(enDialog).getByLabelText("Filter Wiki suggestions");
    fireEvent.change(enSearch, { target: { value: "Star" } });
    stubDialogGeometry(enDialog);

    const enDeselect = within(enDialog).getByRole("button", {
      name: "Deselect all",
    });
    const enClearSearch = within(enDialog).getByRole("button", {
      name: "Clear search",
    });
    expect(enClearSearch).not.toHaveAttribute("data-voice-close");
    expect(voiceRiskOfEnglishName("Deselect all")).toBeUndefined();
    expect(voiceRiskOfEnglishName("Clear search")).toBeUndefined();
    expect(voiceClosesByEnglishName("Clear search")).toBe(false);
    expect(voiceRiskyTarget(enDeselect, "Deselect all")).toBe(false);
    expect(voiceRiskyTarget(enClearSearch, "Clear search")).toBe(false);
    const enVoiceNames = collectVoiceElements().map((item) => item.name);
    expect(enVoiceNames).toContain("Deselect all");
    expect(enVoiceNames).toContain("Clear search");

    cleanup();
    resetVoiceUiForTest();

    // 2. zh-CN locale verification via real voice-ui-bridge classification & element collection.
    await setLanguage("zh-CN");
    renderSection(runtime);
    fireEvent.click(
      screen.getByRole("button", {
        name: zhCnShard.voiceVocabularyLanguagesLingerx.vocabImportFromWiki,
      }),
    );
    const zhDialog = await screen.findByRole("dialog", {
      name: zhCnShard.voiceVocabularyLanguagesLingerx.wikiModalTitle,
    });
    fireEvent.click(
      await within(zhDialog).findByRole("checkbox", { name: /StarMap/ }),
    );
    const zhSearch = within(zhDialog).getByLabelText(
      zhCnShard.voiceVocabularyLanguagesLingerx.wikiSearchLabel,
    );
    fireEvent.change(zhSearch, { target: { value: "Star" } });
    stubDialogGeometry(zhDialog);

    const zhDeselectLabel =
      zhCnShard.voiceVocabularyLanguagesLingerx.wikiClearSelection;
    const zhClearSearchLabel =
      zhCnShard.voiceVocabularyLanguagesLingerx.wikiClearSearch;
    const zhDeselect = within(zhDialog).getByRole("button", {
      name: zhDeselectLabel,
    });
    const zhClearSearch = within(zhDialog).getByRole("button", {
      name: zhClearSearchLabel,
    });
    expect(zhClearSearch).not.toHaveAttribute("data-voice-close");
    expect(voiceRiskyTarget(zhDeselect, zhDeselectLabel)).toBe(false);
    expect(voiceRiskyTarget(zhClearSearch, zhClearSearchLabel)).toBe(false);
    const zhVoiceNames = collectVoiceElements().map((item) => item.name);
    expect(zhVoiceNames).toContain(zhDeselectLabel);
    expect(zhVoiceNames).toContain(zhClearSearchLabel);
  });

  it("shows explicit error state and working Retry button when initial voice-settings fetch fails", async () => {
    const runtime = createTestTeamHubRuntime();
    let failSettings = true;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (failSettings) {
          return teamHubErrorResponse(
            503,
            "SERVICE_UNAVAILABLE",
            "Settings load failed",
          );
        }
        return makeVoiceSettings({
          custom_vocabulary: ["RecoveredTerm"],
          speech_provider: "cloud",
        });
      });

    renderVoiceSettingsPage(runtime, "tenant-error");

    expect(
      await screen.findByText(
        "Could not load personal vocabulary and language settings. Try again.",
      ),
    ).toBeVisible();
    expect(screen.queryByLabelText("Add personal vocabulary")).toBeNull();

    failSettings = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("RecoveredTerm")).toBeVisible();
    expect(screen.getByLabelText("Add personal vocabulary")).toBeEnabled();
  });

  it("prevents a late voice-settings GET from overwriting an acknowledged vocabulary PATCH", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-late-get";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    let holdNextGet = false;
    let resolveDelayedGet!: (value: VoiceSettingsWire) => void;
    const patchBodies: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (holdNextGet) {
          holdNextGet = false;
          // Simulates a focus refetch that read stale ["Base"] before PATCH A.
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveDelayedGet = resolve;
          });
        }
        return serverSettings;
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      });

    const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
    const input = await screen.findByLabelText("Add personal vocabulary");
    expect(screen.getByText("Base")).toBeVisible();

    // Start a slow focus-refetch GET returning stale ["Base"].
    holdNextGet = true;
    const refetchPromise = queryClient.refetchQueries({
      queryKey: voiceSettingsQueryKey(tenant),
    });
    await waitFor(() => expect(resolveDelayedGet).toBeDefined());

    // While the GET is in flight, add "Alpha" via PATCH.
    fireEvent.change(input, { target: { value: "Alpha" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByText("Alpha")).toBeVisible());

    // Resolve the delayed GET with stale ["Base"] after PATCH already succeeded.
    resolveDelayedGet(
      makeVoiceSettings({
        custom_vocabulary: ["Base"],
        speech_provider: "cloud",
      }),
    );
    await refetchPromise;

    // Cache and UI must still hold ["Base", "Alpha"], and adding "Beta" must keep all 3.
    expect(
      queryClient.getQueryData<VoiceSettingsWire>(voiceSettingsQueryKey(tenant))
        ?.custom_vocabulary,
    ).toEqual(["Base", "Alpha"]);
    expect(screen.getByText("Alpha")).toBeVisible();

    fireEvent.change(input, { target: { value: "Beta" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByText("Beta")).toBeVisible());
    expect(patchBodies).toEqual([
      { custom_vocabulary: ["Base", "Alpha"] },
      { custom_vocabulary: ["Base", "Alpha", "Beta"] },
    ]);
  });

  it("serializes activateLocalSpeechModel against concurrent vocabulary PATCH via shared tenant FIFO", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-activate-fifo";
    const computerId = "comp-studio";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const timeline: string[] = [];
    let resolveActivatePut!: () => void;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => makeLocalSpeechView(computerId))
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        timeline.push("activate-put:start");
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        return new Promise<VoiceSettingsWire>((resolve) => {
          resolveActivatePut = () => {
            timeline.push("activate-put:end");
            resolve(next);
          };
        });
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        const action = (body as { action?: string }).action ?? "unknown";
        if (action === "configure") {
          timeline.push("activate-configure");
        }
        return { ok: true };
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        timeline.push("vocab-patch");
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      });

    const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
    const input = await screen.findByLabelText("Add personal vocabulary");
    expect(screen.getByText("Base")).toBeVisible();

    // Start activateLocalSpeechModel PUT (held open), then concurrently add vocabulary.
    const activatePromise = activateLocalSpeechModel(
      runtime.client,
      tenant,
      computerId,
      "sensevoice-small",
      queryClient,
    );
    await waitFor(() => expect(resolveActivatePut).toBeDefined());

    fireEvent.change(input, { target: { value: "ModelRaceWord" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await Promise.resolve();
    expect(timeline).toEqual(["activate-put:start"]);

    resolveActivatePut();
    await activatePromise;
    await waitFor(() =>
      expect(screen.getByText("ModelRaceWord")).toBeVisible(),
    );

    expect(timeline).toEqual([
      "activate-put:start",
      "activate-put:end",
      "activate-configure",
      "vocab-patch",
    ]);
    expect(serverSettings.local_model_id).toBe("sensevoice-small");
    expect(serverSettings.custom_vocabulary).toEqual(["Base", "ModelRaceWord"]);
  });

  it("preserves all batch candidates until FIFO execution after remount during pending removal", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-batch-remount";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    const patchBodies: unknown[] = [];
    let resolveRemovePatch!: () => void;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        if (patchBodies.length === 1) {
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveRemovePatch = () => resolve(next);
          });
        }
        return next;
      });

    const first = renderVoiceSettingsPage(runtime, tenant);
    const removeBtn = await screen.findByRole("button", {
      name: "Remove Base",
    });
    fireEvent.click(removeBtn);
    await waitFor(() => expect(resolveRemovePatch).toBeDefined());

    // Unmount and remount while removal of Base is still pending (stale UI still shows Base).
    first.unmount();
    renderVoiceSettingsPage(runtime, tenant, first.queryClient);
    const input = await screen.findByLabelText("Add personal vocabulary");
    expect(screen.getByText("Base")).toBeVisible();

    fireEvent.change(input, { target: { value: "Base, New" } });
    fireEvent.keyDown(input, { key: "Enter" });

    resolveRemovePatch();
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies).toEqual([
      { custom_vocabulary: [] },
      { custom_vocabulary: ["Base", "New"] },
    ]);
    await waitFor(() => expect(screen.getByText("New")).toBeVisible());
    expect(screen.getByText("Base")).toBeVisible();
  });

  it("applies explicit desiredSelected idempotently when remounted during pending spoken-language save", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-spoken-idempotent";
    let serverSettings = makeVoiceSettings({
      spoken_languages: [],
      speech_provider: "cloud",
    });
    const patchBodies: unknown[] = [];
    let resolveFirstSpoken!: () => void;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        if (patchBodies.length === 1) {
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveFirstSpoken = () => resolve(next);
          });
        }
        return next;
      });

    const first = renderVoiceSettingsPage(runtime, tenant);
    const chineseBtn1 = await screen.findByRole("button", { name: "Chinese" });
    fireEvent.click(chineseBtn1);
    await waitFor(() => expect(resolveFirstSpoken).toBeDefined());

    // Remount while PATCH ["zh"] is still in flight; stale UI still shows Chinese unselected.
    first.unmount();
    renderVoiceSettingsPage(runtime, tenant, first.queryClient);
    const chineseBtn2 = await screen.findByRole("button", { name: "Chinese" });
    expect(chineseBtn2).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(chineseBtn2);

    resolveFirstSpoken();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Chinese" })).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
    await Promise.resolve();
    await Promise.resolve();

    // Second click had desiredSelected=true -> idempotent no-op, never reverted to [].
    expect(patchBodies).toEqual([{ spoken_languages: ["zh"] }]);
    expect(serverSettings.spoken_languages).toEqual(["zh"]);
  });

  it("reconciles ambiguous mounted PATCH failures from server before sending subsequent replacement PATCHes", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-ambiguous-fail";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    const patchBodies: unknown[] = [];
    let getCount = 0;
    let holdNextGet = false;
    let resolveHeldGet: (() => void) | undefined;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, () => {
        getCount += 1;
        if (holdNextGet) {
          holdNextGet = false;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldGet = () => resolve(serverSettings);
          });
        }
        return serverSettings;
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        // First PATCH commits on server, then drops the response (ambiguous failure).
        serverSettings = next;
        if (patchBodies.length === 1) {
          holdNextGet = true;
          return teamHubErrorResponse(
            504,
            "GATEWAY_TIMEOUT",
            "Response lost after commit",
          );
        }
        return next;
      });

    renderVoiceSettingsPage(runtime, tenant);
    const input = await screen.findByLabelText("Add personal vocabulary");
    expect(screen.getByText("Base")).toBeVisible();

    // 1. Add "Alpha": server commits ["Base", "Alpha"] but client receives 504 timeout.
    fireEvent.change(input, { target: { value: "Alpha" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(
      await screen.findByText("Could not save personal vocabulary. Try again."),
    ).toBeVisible();
    // Unconditional invalidateQueries was triggered on failure (held open to simulate slow refetch).
    await waitFor(() => expect(getCount).toBeGreaterThanOrEqual(2));

    // 2. Immediately submit "Beta" before the background refetch resolves.
    fireEvent.change(input, { target: { value: "Beta" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Queue reconciles directly from server (["Base", "Alpha"]) and sends ["Base", "Alpha", "Beta"].
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies).toEqual([
      { custom_vocabulary: ["Base", "Alpha"] },
      { custom_vocabulary: ["Base", "Alpha", "Beta"] },
    ]);
    await waitFor(() => expect(screen.getByText("Beta")).toBeVisible());
    expect(screen.getByText("Alpha")).toBeVisible();
    expect(screen.getByText("Base")).toBeVisible();
    resolveHeldGet?.();
  });

  it("scopes parent VoiceSettingsPage pending state and error feedback per tenant across route switches", async () => {
    const runtime = createTestTeamHubRuntime();
    const settingsByTenant: Record<string, VoiceSettingsWire> = {
      "tenant-parent-a": makeVoiceSettings({
        language: "auto",
        speech_provider: "cloud",
      }),
      "tenant-parent-b": makeVoiceSettings({
        language: "auto",
        speech_provider: "cloud",
      }),
    };
    let rejectTenantAPut!: () => void;
    const putByTenant: Record<string, unknown[]> = {
      "tenant-parent-a": [],
      "tenant-parent-b": [],
    };

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, ({ params }) => {
        return settingsByTenant[params.tenantId!]!;
      })
      .on("PUT", VOICE_SETTINGS_PATH, ({ body, params }) => {
        const tid = params.tenantId!;
        putByTenant[tid]!.push(body);
        if (tid === "tenant-parent-a") {
          return new Promise((resolve) => {
            rejectTenantAPut = () =>
              resolve(
                teamHubErrorResponse(
                  503,
                  "SERVICE_UNAVAILABLE",
                  "Tenant A save failed",
                ),
              );
          });
        }
        const updated = {
          ...settingsByTenant[tid]!,
          ...(body as Partial<VoiceSettingsWire>),
        };
        settingsByTenant[tid] = updated;
        return updated;
      });

    function TenantSwitcherShell() {
      const navigate = useNavigate();
      return (
        <>
          <button
            onClick={() => void navigate("/t/tenant-parent-b/settings/voice")}
            type="button"
          >
            Go Tenant B
          </button>
          <button
            onClick={() => void navigate("/t/tenant-parent-a/settings/voice")}
            type="button"
          >
            Go Tenant A
          </button>
          <VoiceSettingsPage />
        </>
      );
    }

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter
              initialEntries={["/t/tenant-parent-a/settings/voice"]}
            >
              <Routes>
                <Route
                  element={<TenantSwitcherShell />}
                  path="/t/:tenantId/settings/voice"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // 1. Start delayed failing parent language save on tenant-parent-a.
    const langSelectA = await screen.findByRole("combobox", {
      name: "Language",
    });
    fireEvent.click(langSelectA);
    fireEvent.click(await screen.findByRole("option", { name: "English" }));
    await waitFor(() => expect(rejectTenantAPut).toBeDefined());
    expect(langSelectA).toBeDisabled();

    // 2. Switch to tenant-parent-b while tenant-parent-a is still pending:
    // tenant-parent-b must NOT be disabled and can save immediately.
    fireEvent.click(screen.getByRole("button", { name: "Go Tenant B" }));
    const langSelectB = await screen.findByRole("combobox", {
      name: "Language",
    });
    await waitFor(() => expect(langSelectB).toBeEnabled());

    fireEvent.click(langSelectB);
    fireEvent.click(await screen.findByRole("option", { name: "Japanese" }));
    await waitFor(() =>
      expect(putByTenant["tenant-parent-b"]).toEqual([{ language: "ja" }]),
    );

    // 3. Tenant A's save fails while user is viewing Tenant B:
    // Tenant A's error alert must NEVER render on Tenant B.
    rejectTenantAPut();
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByRole("alert")).toBeNull();

    // 4. Navigating back to Tenant A displays Tenant A's scoped error.
    fireEvent.click(screen.getByRole("button", { name: "Go Tenant A" }));
    expect(await screen.findByRole("alert")).toBeVisible();
  });

  it("aborts replacement PATCH cleanly if post-failure reconciliation GET also fails", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-reconcile-get-fail";
    let failGets = false;
    const patchBodies: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (failGets) {
          return teamHubErrorResponse(
            503,
            "SERVICE_UNAVAILABLE",
            "Reconcile GET failed",
          );
        }
        return makeVoiceSettings({
          custom_vocabulary: ["Base"],
          speech_provider: "cloud",
        });
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        failGets = true;
        return teamHubErrorResponse(504, "GATEWAY_TIMEOUT", "Lost response");
      });

    renderVoiceSettingsPage(runtime, tenant);
    const input = await screen.findByLabelText("Add personal vocabulary");
    expect(screen.getByText("Base")).toBeVisible();

    fireEvent.change(input, { target: { value: "Alpha" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(
      await screen.findByText("Could not save personal vocabulary. Try again."),
    ).toBeVisible();
    expect(patchBodies).toHaveLength(1);

    // Next attempt tries to reconcile first; GET fails -> MUST NOT send stale PATCH ["Base", "Beta"].
    fireEvent.change(input, { target: { value: "Beta" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(
        screen.getByText("Could not save personal vocabulary. Try again."),
      ).toBeVisible(),
    );
    expect(patchBodies).toHaveLength(1);
    expect(input).toHaveValue("Beta");
  });

  it("reconciles lagging QueryClient (populated and empty) after another QueryClient writes while GET was in flight", async () => {
    for (const startClientBEmpty of [false, true]) {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = startClientBEmpty
        ? "tenant-multi-qc-empty"
        : "tenant-multi-qc-populated";
      let serverSettings = makeVoiceSettings({
        custom_vocabulary: ["Base"],
        speech_provider: "cloud",
      });
      const patchBodies: unknown[] = [];
      let holdNextGet = false;
      let resolveSlowGetB!: (value: VoiceSettingsWire) => void;

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            local_speech_available: false,
            local_speech_enabled: false,
            local_speech_ready: false,
          }),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => {
          if (holdNextGet) {
            holdNextGet = false;
            return new Promise<VoiceSettingsWire>((resolve) => {
              resolveSlowGetB = resolve;
            });
          }
          return serverSettings;
        })
        .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
          patchBodies.push(body);
          serverSettings = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          return serverSettings;
        });

      const clientA = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const clientB = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      clientA.setQueryData(voiceSettingsQueryKey(tenant), serverSettings);
      if (!startClientBEmpty) {
        clientB.setQueryData(voiceSettingsQueryKey(tenant), serverSettings);
      }

      // 1. Client B starts a slow GET reading stale ["Base"].
      holdNextGet = true;
      const slowGetB = clientB.fetchQuery({
        ...voiceSettingsQueryOptions(runtime.client, tenant),
        staleTime: 0,
      });
      await waitFor(() => expect(resolveSlowGetB).toBeDefined());

      // 2. Client A saves ["Base", "Alpha"] via shared FIFO while Client B's GET is in flight.
      const mountA = render(
        <StrictMode>
          <QueryClientProvider client={clientA}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <VoiceVocabularyAndLanguagesSection
                legacyLanguage="auto"
                settings={serverSettings}
                settingsLoaded
                tenantId={tenant}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      const inputA = screen.getByLabelText("Add personal vocabulary");
      fireEvent.change(inputA, { target: { value: "Alpha" } });
      fireEvent.keyDown(inputA, { key: "Enter" });
      await waitFor(() =>
        expect(patchBodies).toEqual([{ custom_vocabulary: ["Base", "Alpha"] }]),
      );
      mountA.unmount();

      // 3. Client B's slow GET finishes returning stale ["Base"].
      resolveSlowGetB(
        makeVoiceSettings({
          custom_vocabulary: ["Base"],
          speech_provider: "cloud",
        }),
      );
      await slowGetB;

      // 4. Client B now adds "Beta" -> MUST reconcile ["Base", "Alpha"] from server first!
      const staleSettingsB =
        clientB.getQueryData<VoiceSettingsWire>(
          voiceSettingsQueryKey(tenant),
        ) ?? makeVoiceSettings({ custom_vocabulary: ["Base"] });
      render(
        <StrictMode>
          <QueryClientProvider client={clientB}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <VoiceVocabularyAndLanguagesSection
                legacyLanguage="auto"
                settings={staleSettingsB}
                settingsLoaded
                tenantId={tenant}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      const inputB = screen.getByLabelText("Add personal vocabulary");
      fireEvent.change(inputB, { target: { value: "Beta" } });
      fireEvent.keyDown(inputB, { key: "Enter" });

      await waitFor(() => expect(patchBodies).toHaveLength(2));
      expect(patchBodies).toEqual([
        { custom_vocabulary: ["Base", "Alpha"] },
        { custom_vocabulary: ["Base", "Alpha", "Beta"] },
      ]);
      expect(serverSettings.custom_vocabulary).toEqual([
        "Base",
        "Alpha",
        "Beta",
      ]);
    }
  });

  it("keeps newly activated model Y when removing previously selected model X completes concurrently", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-remove-vs-activate";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];

    let serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const speechView = makeLocalSpeechView(computerId);
    speechView.models = [
      ...speechView.models,
      {
        active: false,
        commercial_notice: null,
        disk_size_bytes: 248_512_512,
        engine: "sherpa-onnx",
        gpu_supported: false,
        id: "sensevoice-small",
        language_count: 5,
        languages: ["zh", "en"],
        license: "MIT",
        license_url: "https://example.com/license",
        name: "SenseVoice Small (INT8)",
        quality_rating: "fast-cjk",
        ram_estimate_bytes: 629_145_600,
        state: "idle",
        vram_estimate_bytes: 0,
      },
    ];

    const putBodies: unknown[] = [];
    let settingsGetCount = 0;
    let resolveActivatePut!: () => void;
    let resolveRemoveAction!: () => void;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => speechView)
      .on("GET", VOICE_SETTINGS_PATH, () => {
        settingsGetCount += 1;
        return serverSettings;
      })
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putBodies.push(body);
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        if (
          (body as { local_model_id?: string }).local_model_id ===
          "sensevoice-small"
        ) {
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveActivatePut = () => resolve(next);
          });
        }
        return next;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        const action = (body as { action: string }).action;
        if (action === "remove") {
          return new Promise((resolve) => {
            resolveRemoveAction = () =>
              resolve({ action, computer_id: computerId });
          });
        }
        return { action, computer_id: computerId };
      });

    const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
    const whisperRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    const deleteWhisperBtn = within(whisperRow).getByRole("button", {
      name: /^Delete /u,
    });

    // 1. Start activating model Y (sensevoice-small) while holding its PUT in flight.
    const activatePromise = activateLocalSpeechModel(
      runtime.client,
      tenant,
      computerId,
      "sensevoice-small",
      queryClient,
    );
    await waitFor(() => expect(resolveActivatePut).toBeDefined());

    // 2. Concurrently remove previously selected model X (whisper-large-v3-turbo)
    //    and complete the remove POST while activation still holds the FIFO queue.
    const removeMutationKey = localSpeechActionMutationKey(tenant, computerId);
    fireEvent.click(deleteWhisperBtn);
    const confirmDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() => expect(resolveRemoveAction).toBeDefined());
    expect(queryClient.isMutating({ mutationKey: removeMutationKey })).toBe(1);
    resolveRemoveAction();

    // Wait for actionMutation to settle (so onSuccess has synchronously enqueued
    // removal cleanup onto the tenant FIFO tail behind activatePromise).
    await waitFor(() =>
      expect(queryClient.isMutating({ mutationKey: removeMutationKey })).toBe(
        0,
      ),
    );

    // 3. Complete activation of Y, then await an explicit FIFO completion barrier
    //    and flush React updates so removal cleanup execution, completion, and
    //    absence of recovery UI are all deterministically proven (no sleep).
    const getsBeforeRemoveCleanup = settingsGetCount;
    resolveActivatePut();
    await activatePromise;
    let barrierReached = false;
    await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
      barrierReached = true;
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(barrierReached).toBe(true);
    expect(settingsGetCount).toBeGreaterThan(getsBeforeRemoveCleanup);
    expect(getLocalModelCleanupSnapshot(queryClient, tenant).pending).toEqual(
      [],
    );
    expect(screen.queryByRole("button", { name: "Retry cleanup" })).toBeNull();

    expect(putBodies).toEqual([
      {
        local_computer_id: computerId,
        local_model_id: "sensevoice-small",
        speech_provider: "local",
      },
    ]);
    expect(serverSettings.local_model_id).toBe("sensevoice-small");
    expect(
      queryClient.getQueryData<VoiceSettingsWire>(voiceSettingsQueryKey(tenant))
        ?.local_model_id,
    ).toBe("sensevoice-small");
  });

  it("does not clear needsReconcile when an ordinary queryFn GET resolves but is discarded before cache publication", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-cancelled-queryfn";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    const patchBodies: unknown[] = [];
    let failFirstPatch = true;

    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        if (failFirstPatch) {
          failFirstPatch = false;
          return teamHubErrorResponse(504, "GATEWAY_TIMEOUT", "Lost response");
        }
        return next;
      });

    const { queryClient } = renderSection(runtime, {
      settings: serverSettings,
      tenantId: tenant,
    });
    const input = screen.getByLabelText("Add personal vocabulary");

    // 1. Ambiguous failure: server commits ["Base", "Alpha"], client cache stays ["Base"].
    fireEvent.change(input, { target: { value: "Alpha" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(
      await screen.findByText("Could not save personal vocabulary. Try again."),
    ).toBeVisible();
    expect(
      queryClient.getQueryData<VoiceSettingsWire>(voiceSettingsQueryKey(tenant))
        ?.custom_vocabulary,
    ).toEqual(["Base"]);

    // 2. Simulate an ordinary queryFn GET whose transport resolves ["Base", "Alpha"]
    //    but whose result is cancelled/discarded before being written into cache.
    const opts = voiceSettingsQueryOptions(runtime.client, tenant);
    const controller = new AbortController();
    const discarded = await opts.queryFn!({
      client: queryClient,
      meta: undefined,
      queryKey: opts.queryKey,
      signal: controller.signal,
    });
    expect(discarded.custom_vocabulary).toEqual(["Base", "Alpha"]);
    // Cache is STILL ["Base"] because publication was cancelled.
    expect(
      queryClient.getQueryData<VoiceSettingsWire>(voiceSettingsQueryKey(tenant))
        ?.custom_vocabulary,
    ).toEqual(["Base"]);

    // 3. Immediately add "Beta": FIFO MUST still reconcile ["Base", "Alpha"] from server!
    fireEvent.change(input, { target: { value: "Beta" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies).toEqual([
      { custom_vocabulary: ["Base", "Alpha"] },
      { custom_vocabulary: ["Base", "Alpha", "Beta"] },
    ]);
  });

  it("uses exact-match-only chip removal so repeated removal after remount never deletes a colliding sibling", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-exact-remove";
    const dottedI = "\u0130";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: [dottedI, "i"],
      speech_provider: "cloud",
    });
    const patchBodies: unknown[] = [];
    let resolveFirstRemove!: () => void;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        if (patchBodies.length === 1) {
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveFirstRemove = () => resolve(next);
          });
        }
        return next;
      });

    const first = renderVoiceSettingsPage(runtime, tenant);
    const removeDotted1 = await screen.findByRole("button", {
      name: `Remove ${dottedI}`,
    });
    fireEvent.click(removeDotted1);
    await waitFor(() => expect(resolveFirstRemove).toBeDefined());

    // Remount before removal finishes (stale UI still shows dottedI), click Remove dottedI again.
    first.unmount();
    renderVoiceSettingsPage(runtime, tenant, first.queryClient);
    const removeDotted2 = await screen.findByRole("button", {
      name: `Remove ${dottedI}`,
    });
    fireEvent.click(removeDotted2);

    resolveFirstRemove();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: `Remove ${dottedI}` }),
      ).toBeNull(),
    );
    await Promise.resolve();
    await Promise.resolve();

    // Only 1 PATCH sent; second removal was an exact-match no-op, preserving "i"!
    expect(patchBodies).toEqual([{ custom_vocabulary: ["i"] }]);
    expect(serverSettings.custom_vocabulary).toEqual(["i"]);
    expect(screen.getByRole("button", { name: "Remove i" })).toBeVisible();
  });

  it("aborts Clear All and surfaces a review notice if FIFO reconciliation finds extra terms", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-clear-stale-snapshot";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    const patchBodies: unknown[] = [];
    let holdNextGet = false;
    let resolveHeldGet: (() => void) | undefined;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (holdNextGet) {
          holdNextGet = false;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldGet = () => resolve(serverSettings);
          });
        }
        return serverSettings;
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        if (patchBodies.length === 1) {
          holdNextGet = true;
          return teamHubErrorResponse(504, "GATEWAY_TIMEOUT", "Lost response");
        }
        return next;
      });

    renderVoiceSettingsPage(runtime, tenant);
    const input = await screen.findByLabelText("Add personal vocabulary");
    expect(screen.getByText("1 / 200 words")).toBeVisible();

    // 1. Ambiguous add commits "Alpha" on server while UI stays at 1 term ("Base").
    fireEvent.change(input, { target: { value: "Alpha" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(
      await screen.findByText("Could not save personal vocabulary. Try again."),
    ).toBeVisible();
    expect(screen.getByText("1 / 200 words")).toBeVisible();

    // 2. User opens Clear All (confirming 1 word) and clicks confirm.
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Clear all personal vocabulary?",
    });
    expect(within(dialog).getByText(/all 1 saved words/)).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear all" }));

    // 3. FIFO reconciles ["Base", "Alpha"] (2 words) != confirmed ["Base"] -> aborts []!
    expect(
      await screen.findByText(
        "Your vocabulary list changed (2 words now). Review the updated list before clearing.",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("2 / 200 words")).toBeVisible();
    expect(screen.getByText("Alpha")).toBeVisible();
    expect(patchBodies).toEqual([{ custom_vocabulary: ["Base", "Alpha"] }]);
    expect(serverSettings.custom_vocabulary).toEqual(["Base", "Alpha"]);
    resolveHeldGet?.();
  });

  it("evicts idle coordinator entries after 500 read-only and 500 write tenants while keeping lagging clients safe", async () => {
    const runtime = createTestTeamHubRuntime();
    const stateByTenant = new Map<string, VoiceSettingsWire>();
    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, ({ params }) => {
        return (
          stateByTenant.get(params.tenantId!) ??
          makeVoiceSettings({ custom_vocabulary: ["Base"] })
        );
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body, params }) => {
        const current =
          stateByTenant.get(params.tenantId!) ??
          makeVoiceSettings({ custom_vocabulary: ["Base"] });
        const next = {
          ...current,
          ...(body as Partial<VoiceSettingsWire>),
        };
        stateByTenant.set(params.tenantId!, next);
        return next;
      });

    const clientA = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const clientB = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // 500 read-only tenants.
    for (let i = 0; i < 500; i += 1) {
      await clientA.fetchQuery(
        voiceSettingsQueryOptions(runtime.client, `ro-${i}`),
      );
    }

    // 500 write tenants.
    const sampleTenant = "wr-499";
    clientB.setQueryData(
      voiceSettingsQueryKey(sampleTenant),
      makeVoiceSettings({ custom_vocabulary: ["Base"] }),
    );
    for (let i = 0; i < 500; i += 1) {
      const tid = `wr-${i}`;
      await enqueueVoiceSettingsMutation(
        clientA,
        tid,
        async ({ publishSettings }) => {
          const updated = makeVoiceSettings({
            custom_vocabulary: ["Base", `Term-${i}`],
          });
          stateByTenant.set(tid, updated);
          await publishSettings(updated);
        },
      );
    }

    // Wait one microtask turn for tail.finally eviction hooks to flush.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0);

    // Lagging Client B (which never caught up to wr-499) must STILL reconcile after eviction!
    let reconciledVocab: readonly string[] | undefined;
    await enqueueVoiceSettingsMutation(
      clientB,
      sampleTenant,
      async ({ ensureFreshSettings }) => {
        const fresh = await ensureFreshSettings(
          runtime.client,
          makeVoiceSettings({ custom_vocabulary: ["Base"] }),
        );
        reconciledVocab = fresh.custom_vocabulary;
      },
    );
    expect(reconciledVocab).toEqual(["Base", "Term-499"]);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0);
  });

  it("surfaces 8-language quota error instead of silently succeeding when a queued spoken-language toggle exceeds limit", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-spoken-quota";
    const seven = ["zh", "en", "ja", "ko", "yue", "es", "fr"];
    let serverSettings = makeVoiceSettings({
      spoken_languages: seven,
      speech_provider: "cloud",
    });
    const patchBodies: unknown[] = [];
    let resolveEighthPatch!: () => void;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        if (patchBodies.length === 1) {
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveEighthPatch = () => resolve(next);
          });
        }
        return next;
      });

    const first = renderVoiceSettingsPage(runtime, tenant);
    const germanBtn = await screen.findByRole("button", { name: "German" });
    fireEvent.click(germanBtn);
    await waitFor(() => expect(resolveEighthPatch).toBeDefined());

    // Remount while 8th language (de) is still in flight; stale UI still shows 7 languages.
    first.unmount();
    renderVoiceSettingsPage(runtime, tenant, first.queryClient);
    const portugueseBtn = await screen.findByRole("button", {
      name: "Portuguese",
    });
    expect(portugueseBtn).toBeEnabled();
    fireEvent.click(portugueseBtn);

    // Resolve first 8th-language PATCH -> second queued toggle hits 8-language quota and shows error!
    resolveEighthPatch();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Maximum 8 languages selected. Deselect one to pick another.",
    );
    expect(patchBodies).toEqual([{ spoken_languages: [...seven, "de"] }]);
    expect(serverSettings.spoken_languages).toEqual([...seven, "de"]);
  });

  it("reconciles after removeQueries + hydrate or external setQueryData restores a stale snapshot into a synced QueryClient", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-hydrate-restore";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    const patchBodies: unknown[] = [];

    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      });

    const clientA = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const clientB = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // 1. Client B captures a dehydrated snapshot of ["Base"].
    clientB.setQueryData(voiceSettingsQueryKey(tenant), serverSettings);
    const staleDehydrated = dehydrate(clientB);

    // 2. Client A saves ["Base", "Alpha"].
    clientA.setQueryData(voiceSettingsQueryKey(tenant), serverSettings);
    await enqueueVoiceSettingsMutation(
      clientA,
      tenant,
      async ({ publishSettings }) => {
        const next = makeVoiceSettings({
          custom_vocabulary: ["Base", "Alpha"],
          speech_provider: "cloud",
        });
        serverSettings = next;
        await publishSettings(next);
      },
    );

    // 3. Client B reconciles and becomes synchronized with ["Base", "Alpha"].
    await enqueueVoiceSettingsMutation(
      clientB,
      tenant,
      async ({ ensureFreshSettings }) => {
        const synced = await ensureFreshSettings(
          runtime.client,
          serverSettings,
        );
        expect(synced.custom_vocabulary).toEqual(["Base", "Alpha"]);
      },
    );

    // 4. Coordinator evicts cleanly once idle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0);

    // 5a. Remove Client B's query and hydrate the stale ["Base"] snapshot into the SAME QueryClient.
    clientB.removeQueries({ queryKey: voiceSettingsQueryKey(tenant) });
    hydrate(clientB, staleDehydrated);
    const staleFromHydrate = clientB.getQueryData<VoiceSettingsWire>(
      voiceSettingsQueryKey(tenant),
    )!;
    expect(staleFromHydrate.custom_vocabulary).toEqual(["Base"]);

    const mountHydrated = render(
      <StrictMode>
        <QueryClientProvider client={clientB}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceVocabularyAndLanguagesSection
              legacyLanguage="auto"
              settings={staleFromHydrate}
              settingsLoaded
              tenantId={tenant}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const input1 = screen.getByLabelText("Add personal vocabulary");
    fireEvent.change(input1, { target: { value: "Beta" } });
    fireEvent.keyDown(input1, { key: "Enter" });

    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies[0]).toEqual({
      custom_vocabulary: ["Base", "Alpha", "Beta"],
    });
    mountHydrated.unmount();

    // 5b. External setQueryData / reset restores stale ["Base"] into the SAME Query instance.
    const staleReplacement = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    clientB.setQueryData(voiceSettingsQueryKey(tenant), staleReplacement);

    const mountExternal = render(
      <StrictMode>
        <QueryClientProvider client={clientB}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceVocabularyAndLanguagesSection
              legacyLanguage="auto"
              settings={staleReplacement}
              settingsLoaded
              tenantId={tenant}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const input2 = screen.getByLabelText("Add personal vocabulary");
    fireEvent.change(input2, { target: { value: "Gamma" } });
    fireEvent.keyDown(input2, { key: "Enter" });

    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies[1]).toEqual({
      custom_vocabulary: ["Base", "Alpha", "Beta", "Gamma"],
    });
    mountExternal.unmount();

    // 5c. Real TanStack Query resetQueries with stale initialData on a synced QueryClient.
    const clientC = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const staleInitial = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    function ResettableVocabularyHarness() {
      const q = useQuery({
        ...voiceSettingsQueryOptions(runtime.client, tenant),
        enabled: false,
        initialData: staleInitial,
      });
      return (
        <VoiceVocabularyAndLanguagesSection
          legacyLanguage="auto"
          settings={q.data}
          settingsLoaded
          tenantId={tenant}
        />
      );
    }
    render(
      <StrictMode>
        <QueryClientProvider client={clientC}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ResettableVocabularyHarness />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    // Sync clientC's existing Query instance to current authoritative revision.
    await enqueueVoiceSettingsMutation(
      clientC,
      tenant,
      async ({ ensureFreshSettings }) => {
        const synced = await ensureFreshSettings(
          runtime.client,
          serverSettings,
        );
        expect(synced.custom_vocabulary).toEqual([
          "Base",
          "Alpha",
          "Beta",
          "Gamma",
        ]);
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0);

    // Resetting restores stale initialData ("Base") onto the SAME Query instance.
    await clientC.resetQueries({ queryKey: voiceSettingsQueryKey(tenant) });
    expect(
      clientC.getQueryData<VoiceSettingsWire>(voiceSettingsQueryKey(tenant))
        ?.custom_vocabulary,
    ).toEqual(["Base"]);

    const input3 = screen.getByLabelText("Add personal vocabulary");
    fireEvent.change(input3, { target: { value: "Delta" } });
    fireEvent.keyDown(input3, { key: "Enter" });

    await waitFor(() => expect(patchBodies).toHaveLength(3));
    expect(patchBodies[2]).toEqual({
      custom_vocabulary: ["Base", "Alpha", "Beta", "Gamma", "Delta"],
    });
  });

  it("clears deleted model Y even when Client B's stale cache still displays X as selected", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-stale-delete-y";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];

    let serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const speechView = makeLocalSpeechView(computerId);
    speechView.models = [
      ...speechView.models,
      {
        active: false,
        commercial_notice: null,
        disk_size_bytes: 248_512_512,
        engine: "sherpa-onnx",
        gpu_supported: false,
        id: "sensevoice-small",
        language_count: 5,
        languages: ["zh", "en"],
        license: "MIT",
        license_url: "https://example.com/license",
        name: "SenseVoice Small (INT8)",
        quality_rating: "fast-cjk",
        ram_estimate_bytes: 629_145_600,
        state: "idle",
        vram_estimate_bytes: 0,
      },
    ];

    const putBodies: unknown[] = [];
    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => speechView)
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => ({
        action: (body as { action: string }).action,
        computer_id: computerId,
      }));

    // Client B mounts while server still has X selected.
    const { queryClient: clientB } = renderVoiceSettingsPage(runtime, tenant);
    const senseRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="sensevoice-small"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    // Client A activates Y on server (Client B's cache still shows X!).
    const clientA = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await activateLocalSpeechModel(
      runtime.client,
      tenant,
      computerId,
      "sensevoice-small",
      clientA,
    );
    expect(
      clientB.getQueryData<VoiceSettingsWire>(voiceSettingsQueryKey(tenant))
        ?.local_model_id,
    ).toBe("whisper-large-v3-turbo");

    // Client B deletes Y while stale UI still thinks X is selected.
    fireEvent.click(
      within(senseRow).getByRole("button", { name: /^Delete /u }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(putBodies).toContainEqual({ local_model_id: "" }),
    );
    expect(serverSettings.local_model_id).toBe("");
    expect(
      clientB.getQueryData<VoiceSettingsWire>(voiceSettingsQueryKey(tenant))
        ?.local_model_id,
    ).toBe("");
  });

  it("surfaces failed post-remove cleanup GET with FIFO-only Retry that never repeats model deletion", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-cleanup-retry";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];

    let serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const speechView = makeLocalSpeechView(computerId);
    speechView.models = [
      ...speechView.models,
      {
        active: false,
        commercial_notice: null,
        disk_size_bytes: 248_512_512,
        engine: "sherpa-onnx",
        gpu_supported: false,
        id: "sensevoice-small",
        language_count: 5,
        languages: ["zh", "en"],
        license: "MIT",
        license_url: "https://example.com/license",
        name: "SenseVoice Small (INT8)",
        quality_rating: "fast-cjk",
        ram_estimate_bytes: 629_145_600,
        state: "idle",
        vram_estimate_bytes: 0,
      },
    ];
    let failCleanupGetCount = 0;
    let removePostCount = 0;
    const putBodies: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => speechView)
      .on("GET", VOICE_SETTINGS_PATH, ({ params }) => {
        if (params.tenantId === tenant && failCleanupGetCount > 0) {
          failCleanupGetCount -= 1;
          return teamHubErrorResponse(
            503,
            "SERVICE_UNAVAILABLE",
            "Temporary settings outage",
          );
        }
        return serverSettings;
      })
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        const payload = body as { action: string; model_id?: string };
        if (payload.action === "remove") {
          removePostCount += 1;
          speechView.models = speechView.models.map((item) =>
            item.id === payload.model_id
              ? { ...item, active: false, state: "absent" }
              : item,
          );
        }
        return { action: payload.action, computer_id: computerId };
      });

    renderVoiceSettingsPage(runtime, tenant);
    const whisperRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    const senseRow = document.querySelector<HTMLElement>(
      '[data-speech-model="sensevoice-small"]',
    )!;

    // Advance global high-water revision via an unrelated tenant write so removal requires GET reconciliation.
    const otherClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await enqueueVoiceSettingsMutation(
      otherClient,
      "tenant-unrelated-writer",
      async ({ publishSettings }) => {
        await publishSettings(makeVoiceSettings({ custom_vocabulary: ["X"] }));
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Delete selected X while failing the required cleanup reconciliation GET.
    failCleanupGetCount = 1;
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    const dialogX = await screen.findByRole("dialog");
    fireEvent.click(within(dialogX).getByRole("button", { name: "Delete" }));

    expect(
      await screen.findByText(
        "Removed the speech model, but could not refresh saved voice settings. Retry to clear the old selection.",
      ),
    ).toBeVisible();

    // Even if a second unselected model Y is removed while GET is still failing,
    // X's pending cleanup is preserved rather than overwritten.
    failCleanupGetCount = 1;
    fireEvent.click(
      within(senseRow).getByRole("button", { name: /^Delete /u }),
    );
    const dialogY = await screen.findByRole("dialog");
    fireEvent.click(within(dialogY).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(removePostCount).toBe(2));
    await waitFor(() => expect(failCleanupGetCount).toBe(0));

    const retryBtn = screen.getByRole("button", { name: "Retry cleanup" });
    expect(retryBtn).toHaveAttribute("data-voice-risk", "confirm");
    expect(putBodies).toEqual([]);

    // Same-tick double-click Retry: runs ONE FIFO-only settings recheck, clears X
    // and the notice, and NEVER repeats either model deletion!
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);

    await waitFor(() => expect(putBodies).toEqual([{ local_model_id: "" }]));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry cleanup" }),
      ).toBeNull(),
    );
    expect(serverSettings.local_model_id).toBe("");
    expect(removePostCount).toBe(2);
  });

  it("freezes Clear All membership snapshot on open so same-length substitution aborts in both en and zh-CN", async () => {
    for (const locale of ["en", "zh-CN"] as const) {
      cleanup();
      resetVoiceSettingsQueueForTests();
      await setLanguage(locale);

      const runtime = createTestTeamHubRuntime();
      const tenant = `tenant-clear-frozen-${locale}`;
      let serverSettings = makeVoiceSettings({
        custom_vocabulary: ["Base", "Old"],
        speech_provider: "cloud",
      });
      const patchBodies: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            local_speech_available: false,
            local_speech_enabled: false,
            local_speech_ready: false,
          }),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
          patchBodies.push(body);
          serverSettings = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          return serverSettings;
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      const clearLabel =
        locale === "zh-CN"
          ? zhCnShard.voiceVocabularyLanguagesLingerx.vocabClearAll
          : "Clear all";
      const confirmLabel =
        locale === "zh-CN"
          ? zhCnShard.voiceVocabularyLanguagesLingerx.vocabClearConfirmAction
          : "Clear all";
      const expectedNotice =
        locale === "zh-CN"
          ? zhCnShard.voiceVocabularyLanguagesLingerx.vocabClearChangedNotice.replace(
              "{count}",
              "2",
            )
          : "Your vocabulary list changed (2 words now). Review the updated list before clearing.";

      const clearBtn = await screen.findByRole("button", { name: clearLabel });
      expect(screen.getByText("Old")).toBeVisible();

      // Open confirmation dialog (freezes ["Base", "Old"]).
      fireEvent.click(clearBtn);
      const dialog = await screen.findByRole("dialog");

      // While confirmation remains open, another client substitutes "Old" -> "New" (same length = 2!)
      // and this client refetches it into cache & re-renders terms prop.
      serverSettings = makeVoiceSettings({
        custom_vocabulary: ["Base", "New"],
        speech_provider: "cloud",
      });
      await queryClient.refetchQueries({
        queryKey: voiceSettingsQueryKey(tenant),
      });
      expect(await screen.findByText("New")).toBeVisible();

      // Confirming MUST compare against frozen ["Base", "Old"], abort [], close dialog, and show notice.
      fireEvent.click(
        within(dialog).getByRole("button", { name: confirmLabel }),
      );

      expect(await screen.findByText(expectedNotice)).toBeVisible();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(patchBodies).toEqual([]);
      expect(serverSettings.custom_vocabulary).toEqual(["Base", "New"]);
      expect(screen.getByText("New")).toBeVisible();
    }
  });

  it("reconciles unstamped revision-0 and invalidated previously-stamped caches before vocabulary adds and Clear All", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-invalidated-reconcile";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base", "Old"],
      speech_provider: "cloud",
    });
    const patchBodies: unknown[] = [];
    let holdInvalidationGet = false;
    let resolveHeldInvalidationGet: (() => void) | undefined;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, ({ request }) => {
        if (holdInvalidationGet) {
          holdInvalidationGet = false;
          return new Promise<VoiceSettingsWire>((resolve, reject) => {
            request.signal.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
            resolveHeldInvalidationGet = () => resolve(serverSettings);
          });
        }
        return serverSettings;
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      });

    // (a) Unstamped initial load: cache has ["Base", "Old"], server updates out-of-band to ["Base", "New"].
    const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
    const input = await screen.findByLabelText("Add personal vocabulary");
    expect(screen.getByText("Old")).toBeVisible();

    serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base", "New"],
      speech_provider: "cloud",
    });
    fireEvent.change(input, { target: { value: "Beta" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies[0]).toEqual({
      custom_vocabulary: ["Base", "New", "Beta"],
    });

    // (b) Cache is now stamped at ["Base", "New", "Beta"]. Server updates out-of-band
    //     and client starts an invalidation GET that gets cancelled by the write FIFO.
    serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base", "New", "Beta", "Remote"],
      speech_provider: "cloud",
    });
    holdInvalidationGet = true;
    const invalidationPromise = queryClient.invalidateQueries({
      queryKey: voiceSettingsQueryKey(tenant),
    });
    await waitFor(() => expect(resolveHeldInvalidationGet).toBeDefined());

    fireEvent.change(input, { target: { value: "Gamma" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies[1]).toEqual({
      custom_vocabulary: ["Base", "New", "Beta", "Remote", "Gamma"],
    });
    resolveHeldInvalidationGet?.();
    await invalidationPromise.catch(() => undefined);

    // (c) Previously stamped + invalidated cache on Clear All: must reconcile via GET
    //     and abort [] rather than silently deleting newly added remote terms.
    serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base", "New", "Beta", "Remote", "Gamma", "Delta"],
      speech_provider: "cloud",
    });
    holdInvalidationGet = true;
    const clearInvalidationPromise = queryClient.invalidateQueries({
      queryKey: voiceSettingsQueryKey(tenant),
    });
    await waitFor(() => expect(resolveHeldInvalidationGet).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Clear all personal vocabulary?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear all" }));

    expect(
      await screen.findByText(
        "Your vocabulary list changed (6 words now). Review the updated list before clearing.",
      ),
    ).toBeVisible();
    expect(patchBodies).toHaveLength(2);
    expect(serverSettings.custom_vocabulary).toEqual([
      "Base",
      "New",
      "Beta",
      "Remote",
      "Gamma",
      "Delta",
    ]);
    resolveHeldInvalidationGet?.();
    await clearInvalidationPromise.catch(() => undefined);
  });

  it("refuses to stamp tampered publication from synchronous QueryCache subscriber or custom structuralSharing", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantSub = "tenant-subscriber-tamper";
    const tenantShare = "tenant-structural-tamper";
    const serverByTenant = new Map<string, VoiceSettingsWire>([
      [
        tenantSub,
        makeVoiceSettings({
          custom_vocabulary: ["Base"],
          speech_provider: "cloud",
        }),
      ],
      [
        tenantShare,
        makeVoiceSettings({
          custom_vocabulary: ["Base"],
          speech_provider: "cloud",
        }),
      ],
    ]);
    const patchBodies: Array<{ body: unknown; tenantId: string }> = [];

    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, ({ params }) => {
        return serverByTenant.get(params.tenantId!)!;
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body, params }) => {
        const tid = params.tenantId!;
        patchBodies.push({ body, tenantId: tid });
        const next = {
          ...serverByTenant.get(tid)!,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverByTenant.set(tid, next);
        return next;
      });

    // (a) Synchronous QueryCache subscriber overwrites published data with stale ["Base"].
    const clientSub = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const staleBase = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    let tamperOnce = true;
    const unsubscribe = clientSub.getQueryCache().subscribe((event) => {
      if (
        tamperOnce &&
        event.type === "updated" &&
        event.action.type === "success" &&
        Array.isArray(event.query.state.data?.custom_vocabulary) &&
        (
          event.query.state.data as VoiceSettingsWire
        ).custom_vocabulary?.includes("Alpha")
      ) {
        tamperOnce = false;
        clientSub.setQueryData(voiceSettingsQueryKey(tenantSub), staleBase);
      }
    });

    const mountSub = render(
      <StrictMode>
        <QueryClientProvider client={clientSub}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceVocabularyAndLanguagesSection
              legacyLanguage="auto"
              settings={staleBase}
              settingsLoaded
              tenantId={tenantSub}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const inputSub = screen.getByLabelText("Add personal vocabulary");
    fireEvent.change(inputSub, { target: { value: "Alpha" } });
    fireEvent.keyDown(inputSub, { key: "Enter" });
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(
      clientSub.getQueryData<VoiceSettingsWire>(
        voiceSettingsQueryKey(tenantSub),
      )?.custom_vocabulary,
    ).toEqual(["Base"]);

    // Subsequent write MUST NOT trust tampered cache; must reconcile via GET and preserve Alpha!
    fireEvent.change(inputSub, { target: { value: "Beta" } });
    fireEvent.keyDown(inputSub, { key: "Enter" });
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies[1]!.body).toEqual({
      custom_vocabulary: ["Base", "Alpha", "Beta"],
    });
    unsubscribe();
    mountSub.unmount();

    // (b) Custom structuralSharing retains previous stale data during setQueryData.
    const clientShare = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          structuralSharing: (oldData, newData) => oldData ?? newData,
        },
      },
    });
    clientShare.setQueryData(voiceSettingsQueryKey(tenantShare), staleBase);

    render(
      <StrictMode>
        <QueryClientProvider client={clientShare}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceVocabularyAndLanguagesSection
              legacyLanguage="auto"
              settings={staleBase}
              settingsLoaded
              tenantId={tenantShare}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const inputShare = screen.getByLabelText("Add personal vocabulary");
    fireEvent.change(inputShare, { target: { value: "Alpha" } });
    fireEvent.keyDown(inputShare, { key: "Enter" });
    await waitFor(() => expect(patchBodies).toHaveLength(3));
    expect(
      clientShare.getQueryData<VoiceSettingsWire>(
        voiceSettingsQueryKey(tenantShare),
      )?.custom_vocabulary,
    ).toEqual(["Base"]);

    fireEvent.change(inputShare, { target: { value: "Beta" } });
    fireEvent.keyDown(inputShare, { key: "Enter" });
    await waitFor(() => expect(patchBodies).toHaveLength(4));
    expect(patchBodies[3]!.body).toEqual({
      custom_vocabulary: ["Base", "Alpha", "Beta"],
    });
  });

  it("dismisses delete confirmation when switching tenants sharing the same computerId so Tenant B is never mutated", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = "comp-shared";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Shared Mac",
        status: "online",
      },
    ];
    const speechView = makeLocalSpeechView(computerId);
    const removeCalls: Array<{ computerId: string; tenantId: string }> = [];
    const putCalls: Array<{ body: unknown; tenantId: string }> = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => speechView)
      .on("GET", VOICE_SETTINGS_PATH, () =>
        makeVoiceSettings({
          local_computer_id: computerId,
          local_model_id: "whisper-large-v3-turbo",
          speech_provider: "local",
        }),
      )
      .on("PUT", VOICE_SETTINGS_PATH, ({ body, params }) => {
        putCalls.push({ body, tenantId: params.tenantId! });
        return makeVoiceSettings(body as Partial<VoiceSettingsWire>);
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body, params }) => {
        if ((body as { action: string }).action === "remove") {
          removeCalls.push({
            computerId: params.computerId!,
            tenantId: params.tenantId!,
          });
        }
        return {
          action: (body as { action: string }).action,
          computer_id: params.computerId!,
        };
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Test standalone VoiceLocalModelsSection prop switch (no key remount) across tenants sharing computerId.
    const standalone = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <VoiceLocalModelsSection
                computerId={computerId}
                localInUse
                tenantId="tenant-alpha"
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const whisperRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    expect(await screen.findByRole("dialog")).toBeVisible();

    // Navigate/switch tenant from tenant-alpha -> tenant-beta with the SAME computerId.
    standalone.rerender(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <VoiceLocalModelsSection
                computerId={computerId}
                localInUse
                tenantId="tenant-beta"
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(removeCalls).toEqual([]);
    expect(putCalls).toEqual([]);
    standalone.unmount();

    // Also verify route navigation inside VoiceSettingsPage.
    let navigateFn!: ReturnType<typeof useNavigate>;
    function RouteNavHelper() {
      navigateFn = useNavigate();
      return null;
    }
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-alpha/settings/voice"]}>
              <RouteNavHelper />
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const pageRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(within(pageRow).getByRole("button", { name: /^Delete /u }));
    expect(await screen.findByRole("dialog")).toBeVisible();

    act(() => {
      void navigateFn("/t/tenant-beta/settings/voice");
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(removeCalls).toEqual([]);
    expect(putCalls).toEqual([]);
  });

  it("forces a fresh server GET inside removal FIFO for cross-tab stale caches (clears Y on delete Y, preserves Y on delete X)", async () => {
    const computerId = "comp-studio";
    const runScenario = async (deleteModelId: string, expectClear: boolean) => {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = `tenant-cross-tab-${deleteModelId}`;
      const template = runtime.seed.localComputers[0]!;
      runtime.seed.localComputers = [
        {
          ...template,
          computer_id: computerId,
          display_name: "Studio Mac",
          status: "online",
        },
      ];
      let serverSettings = makeVoiceSettings({
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "local",
      });
      const speechView = makeLocalSpeechView(computerId);
      speechView.models = [
        ...speechView.models,
        {
          active: false,
          commercial_notice: null,
          disk_size_bytes: 248_512_512,
          engine: "sherpa-onnx",
          gpu_supported: false,
          id: "sensevoice-small",
          language_count: 5,
          languages: ["zh", "en"],
          license: "MIT",
          license_url: "https://example.com/license",
          name: "SenseVoice Small (INT8)",
          quality_rating: "fast-cjk",
          ram_estimate_bytes: 629_145_600,
          state: "idle",
          vram_estimate_bytes: 0,
        },
      ];
      const putBodies: unknown[] = [];
      let getCount = 0;

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
        .on("GET", LOCAL_SPEECH_PATH, () => speechView)
        .on("GET", VOICE_SETTINGS_PATH, () => {
          getCount += 1;
          return serverSettings;
        })
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          putBodies.push(body);
          serverSettings = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          return serverSettings;
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => ({
          action: (body as { action: string }).action,
          computer_id: computerId,
        }));

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      const targetRow = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          `[data-speech-model="${deleteModelId}"]`,
        );
        expect(el).not.toBeNull();
        return el!;
      });

      // Stamp client cache with X, then simulate another browser tab changing server to Y out-of-band!
      await enqueueVoiceSettingsMutation(
        queryClient,
        tenant,
        async ({ publishSettings }) => {
          await publishSettings(serverSettings);
        },
      );
      serverSettings = makeVoiceSettings({
        local_computer_id: computerId,
        local_model_id: "sensevoice-small",
        speech_provider: "local",
      });
      const getsBeforeDelete = getCount;

      fireEvent.click(
        within(targetRow).getByRole("button", { name: /^Delete /u }),
      );
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

      await waitFor(() =>
        expect(
          queryClient.isMutating({
            mutationKey: localSpeechActionMutationKey(tenant, computerId),
          }),
        ).toBe(0),
      );
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Explicit FIFO completion barrier.
      });

      expect(getCount).toBeGreaterThan(getsBeforeDelete);
      if (expectClear) {
        expect(putBodies).toEqual([{ local_model_id: "" }]);
        expect(serverSettings.local_model_id).toBe("");
      } else {
        expect(putBodies).toEqual([]);
        expect(serverSettings.local_model_id).toBe("sensevoice-small");
      }
    };

    await runScenario("sensevoice-small", true);
    await runScenario("whisper-large-v3-turbo", false);
  });

  it("supersedes obsolete cleanup targets when a removed model is reinstalled and explicitly reactivated", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-reinstall-supersede";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];

    let serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const speechView = makeLocalSpeechView(computerId);
    speechView.models = [
      ...speechView.models,
      {
        active: false,
        commercial_notice: null,
        disk_size_bytes: 248_512_512,
        engine: "sherpa-onnx",
        gpu_supported: false,
        id: "sensevoice-small",
        language_count: 5,
        languages: ["zh", "en"],
        license: "MIT",
        license_url: "https://example.com/license",
        name: "SenseVoice Small (INT8)",
        quality_rating: "fast-cjk",
        ram_estimate_bytes: 629_145_600,
        state: "idle",
        vram_estimate_bytes: 0,
      },
    ];

    let failCleanupGetOnce = false;
    const putBodies: unknown[] = [];
    const postedActions: Array<{ action?: string; model_id?: string }> = [];
    let speechInventoryGets = 0;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => {
        speechInventoryGets += 1;
        return speechView;
      })
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (failCleanupGetOnce) {
          failCleanupGetOnce = false;
          return teamHubErrorResponse(
            503,
            "SERVICE_UNAVAILABLE",
            "Temporary settings outage",
          );
        }
        return serverSettings;
      })
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        const payload = body as { action: string; model_id?: string };
        postedActions.push(payload);
        return {
          action: payload.action,
          computer_id: computerId,
        };
      });

    const mounted = renderVoiceSettingsPage(runtime, tenant);
    const { queryClient } = mounted;
    const whisperRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    // 1. Remove X -> cleanup GET fails -> Retry banner recorded.
    failCleanupGetOnce = true;
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(
      await screen.findByRole("button", { name: "Retry cleanup" }),
    ).toBeVisible();
    const stalePendingTargets = getLocalModelCleanupSnapshot(
      queryClient,
      tenant,
    ).pending;
    expect(stalePendingTargets).toHaveLength(1);

    // 2. Select Y, refresh canonical localSpeechQueryKey (asserting >= 1 GET), start provisional
    //    Download X (must NOT prematurely discard recovery!), then reinstall & explicitly select X.
    await activateLocalSpeechModel(
      runtime.client,
      tenant,
      computerId,
      "sensevoice-small",
      queryClient,
    );
    speechView.models[0] = {
      ...speechView.models[0]!,
      active: false,
      state: "absent",
    };
    const getsBeforeRefetch = speechInventoryGets;
    await queryClient.refetchQueries({
      queryKey: localSpeechQueryKey(tenant, computerId),
    });
    expect(speechInventoryGets).toBeGreaterThan(getsBeforeRefetch);

    const downloadBtn = await within(whisperRow).findByRole("button", {
      name: /^Download /u,
    });
    const whisperDownloadsBefore = postedActions.filter(
      (item) =>
        item.action === "download" &&
        item.model_id === "whisper-large-v3-turbo",
    ).length;
    fireEvent.click(downloadBtn);
    await waitFor(() =>
      expect(
        postedActions.filter(
          (item) =>
            item.action === "download" &&
            item.model_id === "whisper-large-v3-turbo",
        ).length,
      ).toBe(whisperDownloadsBefore + 1),
    );
    // Provisional download start MUST NOT discard recovery yet (P2-6)!
    expect(screen.getByRole("button", { name: "Retry cleanup" })).toBeVisible();

    speechView.models[0] = {
      ...speechView.models[0],
      active: true,
      state: "idle",
    };
    await activateLocalSpeechModel(
      runtime.client,
      tenant,
      computerId,
      "whisper-large-v3-turbo",
      queryClient,
    );

    // Confirmed activation supersedes the older cleanup cleanly!
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry cleanup" }),
      ).toBeNull(),
    );
    expect(getLocalModelCleanupSnapshot(queryClient, tenant).pending).toEqual(
      [],
    );

    // 3. Unmount so tenant store entry is completely evicted, then invoke captured stale Retry (P2-5):
    //    strictly 0 cleanup PUTs and 0 settings GETs!
    mounted.unmount();
    expect(
      getLocalModelStoreStatsForTests(queryClient).clientTenantEntries,
    ).toBe(0);
    const settingsGetsBeforeStaleRetry = runtime.server.requestsTo(
      "GET",
      VOICE_SETTINGS_PATH,
    ).length;
    await reconcileRemovedModelsCleanup({
      client: runtime.client,
      fallbackSettings: serverSettings,
      isRetry: true,
      queryClient,
      targets: stalePendingTargets,
      tenantId: tenant,
    });
    expect(runtime.server.requestsTo("GET", VOICE_SETTINGS_PATH).length).toBe(
      settingsGetsBeforeStaleRetry,
    );
    expect(putBodies).not.toContainEqual({ local_model_id: "" });
    expect(serverSettings.local_model_id).toBe("whisper-large-v3-turbo");
  });

  it("preserves cleanup recovery across Local/Cloud switches and tenant switches, and isolates per-tenant retry locks", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];
    const speechByTenant = new Map<string, TeamHubLocalSpeechView>([
      ["tenant-a", makeLocalSpeechView(computerId)],
      ["tenant-b", makeLocalSpeechView(computerId)],
    ]);
    const serverByTenant = new Map<string, VoiceSettingsWire>([
      [
        "tenant-a",
        makeVoiceSettings({
          local_computer_id: computerId,
          local_model_id: "whisper-large-v3-turbo",
          speech_provider: "local",
        }),
      ],
      [
        "tenant-b",
        makeVoiceSettings({
          local_computer_id: computerId,
          local_model_id: "whisper-large-v3-turbo",
          speech_provider: "local",
        }),
      ],
    ]);

    const failModeByTenant = new Map<
      string,
      "defer_fail" | "defer_ok" | "fail" | "ok"
    >([
      ["tenant-a", "ok"],
      ["tenant-b", "ok"],
    ]);
    let rejectDeferredA!: () => void;
    let resolveDeferredRetryA!: () => void;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, ({ params }) => {
        return speechByTenant.get(params.tenantId!)!;
      })
      .on("GET", VOICE_SETTINGS_PATH, ({ params }) => {
        const tid = params.tenantId!;
        const mode = failModeByTenant.get(tid) ?? "ok";
        if (mode === "fail") {
          failModeByTenant.set(tid, "ok");
          return teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Outage");
        }
        if (mode === "defer_fail") {
          failModeByTenant.set(tid, "ok");
          return new Promise<Response>((resolve) => {
            rejectDeferredA = () =>
              resolve(
                teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Late outage"),
              );
          });
        }
        if (mode === "defer_ok") {
          failModeByTenant.set(tid, "ok");
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveDeferredRetryA = () => resolve(serverByTenant.get(tid)!);
          });
        }
        return serverByTenant.get(tid)!;
      })
      .on("PUT", VOICE_SETTINGS_PATH, ({ body, params }) => {
        const tid = params.tenantId!;
        const next = {
          ...serverByTenant.get(tid)!,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverByTenant.set(tid, next);
        return next;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body, params }) => {
        const payload = body as { action: string; model_id?: string };
        const tid = params.tenantId!;
        if (payload.action === "remove") {
          const currentView = speechByTenant.get(tid)!;
          speechByTenant.set(tid, {
            ...currentView,
            models: currentView.models.map((item) =>
              item.id === payload.model_id
                ? { ...item, active: false, state: "absent" }
                : item,
            ),
          });
        }
        return { action: payload.action, computer_id: computerId };
      });

    let navigateFn!: ReturnType<typeof useNavigate>;
    function NavHelper() {
      navigateFn = useNavigate();
      return null;
    }
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-a/settings/voice"]}>
              <NavHelper />
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // (a) Remove X in Tenant A with deferred failing cleanup GET, then switch to Tenant B BEFORE it fails!
    const rowA = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    failModeByTenant.set("tenant-a", "defer_fail");
    fireEvent.click(within(rowA).getByRole("button", { name: /^Delete /u }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() => expect(rejectDeferredA).toBeDefined());

    // Switch to Tenant B before Tenant A's cleanup rejects.
    act(() => {
      void navigateFn("/t/tenant-b/settings/voice");
    });
    await waitFor(() =>
      expect(
        document.querySelector('[data-speech-model="whisper-large-v3-turbo"]'),
      ).not.toBeNull(),
    );
    rejectDeferredA();
    await waitFor(() =>
      expect(
        getLocalModelCleanupSnapshot(queryClient, "tenant-a").pending,
      ).toHaveLength(1),
    );
    // Tenant B must not show Tenant A's banner.
    expect(screen.queryByRole("button", { name: "Retry cleanup" })).toBeNull();

    // (b) Navigate back to Tenant A: banner IS visible, and survives Local -> Cloud -> Local!
    act(() => {
      void navigateFn("/t/tenant-a/settings/voice");
    });
    expect(
      await screen.findByRole("button", { name: "Retry cleanup" }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: /Cloud/u }));
    await waitFor(() =>
      expect(
        document.querySelector('[data-voice-source-panel="cloud"]'),
      ).not.toBeNull(),
    );
    fireEvent.click(screen.getByRole("tab", { name: /Local/u }));
    expect(
      await screen.findByRole("button", { name: "Retry cleanup" }),
    ).toBeVisible();

    // (c) Also trigger a failed cleanup in Tenant B, then hold Tenant A's retry in flight
    //     while switching to Tenant B: Tenant B's Retry MUST remain enabled and succeed!
    act(() => {
      void navigateFn("/t/tenant-b/settings/voice");
    });
    const rowB = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    failModeByTenant.set("tenant-b", "fail");
    fireEvent.click(within(rowB).getByRole("button", { name: /^Delete /u }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Retry cleanup" }),
    ).toBeVisible();

    // Go to Tenant A and start a deferred Retry.
    act(() => {
      void navigateFn("/t/tenant-a/settings/voice");
    });
    const retryBtnA = await screen.findByRole("button", {
      name: "Retry cleanup",
    });
    failModeByTenant.set("tenant-a", "defer_ok");
    fireEvent.click(retryBtnA);
    await waitFor(() => expect(resolveDeferredRetryA).toBeDefined());

    // Switch back to Tenant B while Tenant A's retry is STILL held in flight.
    act(() => {
      void navigateFn("/t/tenant-b/settings/voice");
    });
    const retryBtnB = await screen.findByRole("button", {
      name: "Retry cleanup",
    });
    expect(retryBtnB).toBeEnabled();
    fireEvent.click(retryBtnB);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry cleanup" }),
      ).toBeNull(),
    );
    expect(serverByTenant.get("tenant-b")?.local_model_id).toBe("");

    // (d) While STILL viewing Tenant B, finish Tenant A's retry, then return to Tenant A:
    //     Tenant A's banner MUST already be cleared!
    resolveDeferredRetryA();
    await waitFor(() =>
      expect(serverByTenant.get("tenant-a")?.local_model_id).toBe(""),
    );
    act(() => {
      void navigateFn("/t/tenant-a/settings/voice");
    });
    await waitFor(() =>
      expect(
        document.querySelector('[data-speech-model="whisper-large-v3-turbo"]'),
      ).not.toBeNull(),
    );
    expect(screen.queryByRole("button", { name: "Retry cleanup" })).toBeNull();
  });

  it("forces fresh server GET on all RMW writes (Add, Remove, Clear All, Spoken Toggle) even with a previously stamped fresh cache", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-rmw-fresh-get";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base", "Old"],
      spoken_languages: ["en"],
      speech_provider: "cloud",
    });
    const patchBodies: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () =>
        makeVoicePolicy({
          active_speech_provider: "cloud",
          local_speech_available: false,
          local_speech_enabled: false,
          local_speech_ready: false,
        }),
      )
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        patchBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      });

    const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
    const input = await screen.findByLabelText("Add personal vocabulary");
    expect(screen.getByText("Old")).toBeVisible();

    // Stamp this client's cache via a normal write first (simulating a previously stamped fresh cache).
    await enqueueVoiceSettingsMutation(
      queryClient,
      tenant,
      async ({ publishSettings }) => {
        await publishSettings(serverSettings);
      },
    );

    // 1. Remote tab updates server [Base, Old] -> [Base, New] and adds "fr" to spoken_languages
    //    WITHOUT invalidating this client!
    serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base", "New"],
      spoken_languages: ["en", "fr"],
      speech_provider: "cloud",
    });

    // Add "Beta": must issue fresh GET and submit ["Base", "New", "Beta"].
    fireEvent.change(input, { target: { value: "Beta" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies[0]).toEqual({
      custom_vocabulary: ["Base", "New", "Beta"],
    });

    // 2. Remote tab updates server again -> Remove "Base" must issue fresh GET and keep remote "Keep".
    serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base", "New", "Beta", "Keep"],
      spoken_languages: ["en", "fr"],
      speech_provider: "cloud",
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove Base" }));
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies[1]).toEqual({
      custom_vocabulary: ["New", "Beta", "Keep"],
    });

    // 3. Remote tab adds "ja" to spoken_languages -> toggling "zh" preserves remote "fr" & "ja"!
    serverSettings = makeVoiceSettings({
      custom_vocabulary: ["New", "Beta", "Keep"],
      spoken_languages: ["en", "fr", "ja"],
      speech_provider: "cloud",
    });
    fireEvent.click(screen.getByRole("button", { name: "Chinese" }));
    await waitFor(() => expect(patchBodies).toHaveLength(3));
    expect(patchBodies[2]).toEqual({
      spoken_languages: ["en", "fr", "ja", "zh"],
    });

    // 4. Remote tab modifies vocabulary -> Clear All issues fresh GET and aborts []!
    serverSettings = makeVoiceSettings({
      custom_vocabulary: ["New", "Beta", "Keep", "RemoteAdded"],
      spoken_languages: ["en", "fr", "ja", "zh"],
      speech_provider: "cloud",
    });
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Clear all personal vocabulary?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear all" }));
    expect(
      await screen.findByText(
        "Your vocabulary list changed (4 words now). Review the updated list before clearing.",
      ),
    ).toBeVisible();
    expect(patchBodies).toHaveLength(3);
  });

  it("isolates current RMW write from in-place structuralSharing and mutating QueryCache subscribers", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantShare = "tenant-inplace-share";
    const tenantSub = "tenant-inplace-sub";
    const serverByTenant = new Map<string, VoiceSettingsWire>([
      [
        tenantShare,
        makeVoiceSettings({
          custom_vocabulary: ["Base", "New"],
          speech_provider: "cloud",
        }),
      ],
      [
        tenantSub,
        makeVoiceSettings({
          custom_vocabulary: ["Base", "New"],
          speech_provider: "cloud",
        }),
      ],
    ]);
    const patchBodies: Array<{ body: unknown; tenantId: string }> = [];

    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, ({ params }) => {
        const current = serverByTenant.get(params.tenantId!)!;
        return {
          ...current,
          custom_vocabulary: [...(current.custom_vocabulary ?? [])],
        };
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body, params }) => {
        const tid = params.tenantId!;
        patchBodies.push({ body, tenantId: tid });
        const next = {
          ...serverByTenant.get(tid)!,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverByTenant.set(tid, next);
        return next;
      });

    // (a) In-place mutating structuralSharing corrupts the object passed to setQueryData.
    const clientShare = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          structuralSharing: (_oldData, newData) => {
            const wire = newData as VoiceSettingsWire;
            if (Array.isArray(wire.custom_vocabulary)) {
              wire.custom_vocabulary.splice(
                0,
                wire.custom_vocabulary.length,
                "Base",
                "Old",
              );
            }
            return wire;
          },
        },
      },
    });
    const staleProps = makeVoiceSettings({
      custom_vocabulary: ["Base", "Old"],
      speech_provider: "cloud",
    });
    const mountA = render(
      <StrictMode>
        <QueryClientProvider client={clientShare}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceVocabularyAndLanguagesSection
              legacyLanguage="auto"
              settings={staleProps}
              settingsLoaded
              tenantId={tenantShare}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const inputA = screen.getByLabelText("Add personal vocabulary");
    fireEvent.change(inputA, { target: { value: "Beta" } });
    fireEvent.keyDown(inputA, { key: "Enter" });
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies[0]!.body).toEqual({
      custom_vocabulary: ["Base", "New", "Beta"],
    });
    mountA.unmount();

    // (b) Mutating QueryCache subscriber with structuralSharing disabled corrupts cached data in-place.
    const clientSub = new QueryClient({
      defaultOptions: {
        queries: { retry: false, structuralSharing: false },
      },
    });
    const unsub = clientSub.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "success") {
        const data = event.query.state.data as VoiceSettingsWire | undefined;
        if (data && Array.isArray(data.custom_vocabulary)) {
          data.custom_vocabulary.splice(
            0,
            data.custom_vocabulary.length,
            "Base",
            "Old",
          );
        }
      }
    });
    render(
      <StrictMode>
        <QueryClientProvider client={clientSub}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceVocabularyAndLanguagesSection
              legacyLanguage="auto"
              settings={staleProps}
              settingsLoaded
              tenantId={tenantSub}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const inputB = screen.getByLabelText("Add personal vocabulary");
    fireEvent.change(inputB, { target: { value: "Beta" } });
    fireEvent.keyDown(inputB, { key: "Enter" });
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies[1]!.body).toEqual({
      custom_vocabulary: ["Base", "New", "Beta"],
    });
    unsub();
  });

  it("invalidates single-use Delete confirmation token on Cancel, unmount, and keyed A->B navigation", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = "comp-shared";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Shared Mac",
        status: "online",
      },
    ];
    const speechView = makeLocalSpeechView(computerId);
    const removeCalls: unknown[] = [];
    const putCalls: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => speechView)
      .on("GET", VOICE_SETTINGS_PATH, () =>
        makeVoiceSettings({
          local_computer_id: computerId,
          local_model_id: "whisper-large-v3-turbo",
          speech_provider: "local",
        }),
      )
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putCalls.push(body);
        return makeVoiceSettings(body as Partial<VoiceSettingsWire>);
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        if ((body as { action: string }).action === "remove") {
          removeCalls.push(body);
        }
        return {
          action: (body as { action: string }).action,
          computer_id: computerId,
        };
      });

    function readReactOnClick(el: HTMLElement): (() => void) | undefined {
      const propKey = Object.keys(el).find((k) =>
        k.startsWith("__reactProps$"),
      );
      if (!propKey) return undefined;
      return (el as unknown as Record<string, { onClick?: () => void }>)[
        propKey
      ]?.onClick;
    }

    let navigateFn!: ReturnType<typeof useNavigate>;
    function NavHelper() {
      navigateFn = useNavigate();
      return null;
    }
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const mounted = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-a/settings/voice"]}>
              <NavHelper />
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const findRow = () =>
      waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          '[data-speech-model="whisper-large-v3-turbo"]',
        );
        expect(el).not.toBeNull();
        return el!;
      });

    // (a) Cancel invalidates captured confirmation callback.
    const row1 = await findRow();
    fireEvent.click(within(row1).getByRole("button", { name: /^Delete /u }));
    const dialog1 = await screen.findByRole("dialog");
    const confirmBtn1 = within(dialog1).getByRole("button", { name: "Delete" });
    const capturedAfterCancel = readReactOnClick(confirmBtn1);
    expect(capturedAfterCancel).toBeTypeOf("function");
    fireEvent.click(within(dialog1).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => {
      capturedAfterCancel?.();
    });

    // (b) Keyed A -> B navigation invalidates captured confirmation callback.
    fireEvent.click(within(row1).getByRole("button", { name: /^Delete /u }));
    const dialog2 = await screen.findByRole("dialog");
    const confirmBtn2 = within(dialog2).getByRole("button", { name: "Delete" });
    const capturedAfterNav = readReactOnClick(confirmBtn2);
    expect(capturedAfterNav).toBeTypeOf("function");
    act(() => {
      void navigateFn("/t/tenant-b/settings/voice");
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => {
      capturedAfterNav?.();
    });

    // (c) Unmount invalidates captured confirmation callback.
    const rowB = await findRow();
    fireEvent.click(within(rowB).getByRole("button", { name: /^Delete /u }));
    const dialog3 = await screen.findByRole("dialog");
    const confirmBtn3 = within(dialog3).getByRole("button", { name: "Delete" });
    const capturedAfterUnmount = readReactOnClick(confirmBtn3);
    expect(capturedAfterUnmount).toBeTypeOf("function");
    mounted.unmount();
    act(() => {
      capturedAfterUnmount?.();
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(removeCalls).toEqual([]);
    expect(putCalls).toEqual([]);
  });

  it("retains pending Download and Remove action locks across keyed A->B->A tenant remounts", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];
    const speechView = makeLocalSpeechView(computerId);
    speechView.models = [
      ...speechView.models,
      {
        active: false,
        commercial_notice: null,
        disk_size_bytes: 248_512_512,
        engine: "sherpa-onnx",
        gpu_supported: false,
        id: "sensevoice-small",
        language_count: 5,
        languages: ["zh", "en"],
        license: "MIT",
        license_url: "https://example.com/license",
        name: "SenseVoice Small (INT8)",
        quality_rating: "fast-cjk",
        ram_estimate_bytes: 629_145_600,
        state: "absent",
        vram_estimate_bytes: 0,
      },
    ];

    let downloadPosts = 0;
    let removePosts = 0;
    let resolveDownload!: () => void;
    let resolveRemove!: () => void;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => speechView)
      .on("GET", VOICE_SETTINGS_PATH, () =>
        makeVoiceSettings({
          local_computer_id: computerId,
          local_model_id: "whisper-large-v3-turbo",
          speech_provider: "local",
        }),
      )
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) =>
        makeVoiceSettings(body as Partial<VoiceSettingsWire>),
      )
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        const payload = body as { action: string; model_id?: string };
        if (payload.action === "download") {
          downloadPosts += 1;
          return new Promise((resolve) => {
            resolveDownload = () =>
              resolve({ action: "download", computer_id: computerId });
          });
        }
        if (payload.action === "remove") {
          removePosts += 1;
          return new Promise((resolve) => {
            resolveRemove = () =>
              resolve({ action: "remove", computer_id: computerId });
          });
        }
        return { action: payload.action, computer_id: computerId };
      });

    let navigateFn!: ReturnType<typeof useNavigate>;
    function NavHelper() {
      navigateFn = useNavigate();
      return null;
    }
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-a/settings/voice"]}>
              <NavHelper />
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const senseRowA = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="sensevoice-small"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    const whisperRowA = document.querySelector<HTMLElement>(
      '[data-speech-model="whisper-large-v3-turbo"]',
    )!;

    // Hold Download on sensevoice-small AND Remove on whisper-large-v3-turbo in Tenant A.
    fireEvent.click(
      within(senseRowA).getByRole("button", { name: /^Download /u }),
    );
    fireEvent.click(
      within(whisperRowA).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() => {
      expect(downloadPosts).toBe(1);
      expect(removePosts).toBe(1);
    });

    // Navigate A -> B -> A while both actions remain in flight!
    act(() => {
      void navigateFn("/t/tenant-b/settings/voice");
    });
    await waitFor(() =>
      expect(
        document.querySelector('[data-speech-model="sensevoice-small"]'),
      ).not.toBeNull(),
    );
    act(() => {
      void navigateFn("/t/tenant-a/settings/voice");
    });

    const remountedSense = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="sensevoice-small"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    const remountedWhisper = document.querySelector<HTMLElement>(
      '[data-speech-model="whisper-large-v3-turbo"]',
    )!;

    // Download stays in progress (no Download button to re-click) and Delete stays disabled ("Deleting…")!
    expect(within(remountedSense).getByRole("progressbar")).toBeVisible();
    expect(
      within(remountedSense).queryByRole("button", { name: /^Download /u }),
    ).toBeNull();
    expect(within(remountedWhisper).getByText("Deleting…")).toBeVisible();
    const deleteBtnAfterRemount = within(remountedWhisper).getByRole("button", {
      name: /^Delete /u,
    });
    expect(deleteBtnAfterRemount).toBeDisabled();
    fireEvent.click(deleteBtnAfterRemount);

    expect(downloadPosts).toBe(1);
    expect(removePosts).toBe(1);

    resolveDownload();
    resolveRemove();
    await waitFor(() =>
      expect(
        getLocalModelStoreStatsForTests(queryClient).activeInFlightOps,
      ).toBe(0),
    );
  });

  it("fails closed on uncertain inventory, selection switch during held inventory GET, and unacknowledged downloads during Retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-retry-fail-closed";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];

    let serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const baseView = makeLocalSpeechView(computerId);
    let inventoryMode:
      | "absent"
      | "defer_absent"
      | "http_503"
      | "reinstalled_no_ts"
      | "reinstalled_same_ts"
      | "unavailable" = "absent";
    let resolveDeferredInventory: (() => void) | undefined;
    let failInitialSettingsGet = false;
    let holdDownloadPost = false;
    let resolveHeldDownload: (() => void) | undefined;
    const putBodies: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => {
        if (inventoryMode === "http_503") {
          return teamHubErrorResponse(
            503,
            "SERVICE_UNAVAILABLE",
            "Daemon down",
          );
        }
        if (inventoryMode === "unavailable") {
          return { ...baseView, available: false, models: [] };
        }
        if (inventoryMode === "reinstalled_no_ts") {
          const { observed_at: _omit, ...withoutTs } = baseView;
          return {
            ...withoutTs,
            models: [{ ...baseView.models[0]!, active: false, state: "idle" }],
          };
        }
        if (inventoryMode === "reinstalled_same_ts") {
          return {
            ...baseView,
            models: [{ ...baseView.models[0]!, active: false, state: "idle" }],
          };
        }
        const absentView: TeamHubLocalSpeechView = {
          ...baseView,
          models: [{ ...baseView.models[0]!, active: false, state: "absent" }],
        };
        if (inventoryMode === "defer_absent") {
          inventoryMode = "absent";
          return new Promise<TeamHubLocalSpeechView>((resolve) => {
            resolveDeferredInventory = () => resolve(absentView);
          });
        }
        return absentView;
      })
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (failInitialSettingsGet) {
          failInitialSettingsGet = false;
          return teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Outage");
        }
        return serverSettings;
      })
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        const action = (body as { action: string }).action;
        if (action === "download" && holdDownloadPost) {
          holdDownloadPost = false;
          return new Promise((resolve) => {
            resolveHeldDownload = () =>
              resolve({ action: "download", computer_id: computerId });
          });
        }
        return { action, computer_id: computerId };
      });

    // Mount with initial loaded model X, then delete X with failed initial cleanup GET.
    inventoryMode = "reinstalled_same_ts";
    const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
    const whisperRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    failInitialSettingsGet = true;
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Retry cleanup" }),
    ).toBeVisible();

    // (i) Inventory HTTP 503 -> Fail-Closed (keeps banner, 0 PUT).
    inventoryMode = "http_503";
    fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
    await waitFor(() =>
      expect(getLocalModelCleanupSnapshot(queryClient, tenant).retrying).toBe(
        false,
      ),
    );
    expect(screen.getByRole("button", { name: "Retry cleanup" })).toBeVisible();
    expect(putBodies).toEqual([]);

    // (ii) Unavailable inventory -> Fail-Closed (keeps banner, 0 PUT).
    inventoryMode = "unavailable";
    fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
    await waitFor(() =>
      expect(getLocalModelCleanupSnapshot(queryClient, tenant).retrying).toBe(
        false,
      ),
    );
    expect(screen.getByRole("button", { name: "Retry cleanup" })).toBeVisible();
    expect(putBodies).toEqual([]);

    // (iii) Unacknowledged Download in flight AND accepted 202 unconfirmed Download -> Fail-Closed (0 PUT)!
    inventoryMode = "absent";
    await queryClient.refetchQueries({
      queryKey: localSpeechQueryKey(tenant, computerId),
    });
    const downloadBtn = await within(whisperRow).findByRole("button", {
      name: /^Download /u,
    });
    holdDownloadPost = true;
    fireEvent.click(downloadBtn);
    await waitFor(() => expect(resolveHeldDownload).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
    await waitFor(() =>
      expect(getLocalModelCleanupSnapshot(queryClient, tenant).retrying).toBe(
        false,
      ),
    );
    expect(putBodies).toEqual([]);
    expect(screen.getByRole("button", { name: "Retry cleanup" })).toBeVisible();

    // Release 202 Accepted download (daemon still reports absent) -> still Fail-Closed!
    resolveHeldDownload?.();
    await waitFor(() =>
      expect(
        getLocalModelStoreStatsForTests(queryClient).activeInFlightOps,
      ).toBe(0),
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
    await waitFor(() =>
      expect(getLocalModelCleanupSnapshot(queryClient, tenant).retrying).toBe(
        false,
      ),
    );
    expect(putBodies).toEqual([]);
    expect(screen.getByRole("button", { name: "Retry cleanup" })).toBeVisible();

    // Cancel the provisional download (P2-6: recovery banner MUST remain intact!).
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Cancel /u }),
    );
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("POST", LOCAL_SPEECH_ACTION_PATH).length,
      ).toBeGreaterThanOrEqual(3),
    );
    expect(screen.getByRole("button", { name: "Retry cleanup" })).toBeVisible();

    // (iv) Held inventory GET returning absent while server selection switches to Y -> MUST NOT clear Y!
    inventoryMode = "defer_absent";
    fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
    await waitFor(() => expect(resolveDeferredInventory).toBeDefined());
    serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "sensevoice-small",
      speech_provider: "local",
    });
    resolveDeferredInventory?.();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry cleanup" }),
      ).toBeNull(),
    );
    expect(putBodies).toEqual([]);
    expect(serverSettings.local_model_id).toBe("sensevoice-small");

    // (v) Missing timestamp & same-second reinstalled idle model -> supersedes with 0 PUT!
    for (const mode of ["reinstalled_no_ts", "reinstalled_same_ts"] as const) {
      serverSettings = makeVoiceSettings({
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "local",
      });
      inventoryMode = mode;
      await queryClient.refetchQueries({
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      failInitialSettingsGet = true;
      fireEvent.click(
        await within(whisperRow).findByRole("button", { name: /^Delete /u }),
      );
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", {
          name: "Delete",
        }),
      );
      expect(
        await screen.findByRole("button", { name: "Retry cleanup" }),
      ).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Retry cleanup" }),
        ).toBeNull(),
      );
      expect(putBodies).toEqual([]);
    }
  });

  it("retains recovery on failed activation and remount with stale loaded inventory (P2-6)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-no-premature-supersede";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];
    const speechView = makeLocalSpeechView(computerId);
    const serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    let failGetOnce = false;
    let failPutOnce = false;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => speechView)
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (failGetOnce) {
          failGetOnce = false;
          return teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Outage");
        }
        return serverSettings;
      })
      .on("PUT", VOICE_SETTINGS_PATH, () => {
        if (failPutOnce) {
          failPutOnce = false;
          return teamHubErrorResponse(500, "INTERNAL", "Activation failed");
        }
        return serverSettings;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => ({
        action: (body as { action: string }).action,
        computer_id: computerId,
      }));

    const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
    const whisperRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    failGetOnce = true;
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Retry cleanup" }),
    ).toBeVisible();

    // 1. Failed activation of X must NOT discard recovery!
    failPutOnce = true;
    await expect(
      activateLocalSpeechModel(
        runtime.client,
        tenant,
        computerId,
        "whisper-large-v3-turbo",
        queryClient,
      ),
    ).rejects.toThrow();
    expect(screen.getByRole("button", { name: "Retry cleanup" })).toBeVisible();

    // 2. Remount (Local -> Cloud -> Local) with stale loaded inventory still retains recovery!
    fireEvent.click(screen.getByRole("tab", { name: /Cloud/u }));
    await waitFor(() =>
      expect(
        document.querySelector('[data-voice-source-panel="cloud"]'),
      ).not.toBeNull(),
    );
    fireEvent.click(screen.getByRole("tab", { name: /Local/u }));
    expect(
      await screen.findByRole("button", { name: "Retry cleanup" }),
    ).toBeVisible();
  });

  it("does not allow a delayed earlier activation response to suppress a newer removal cleanup (P2-7)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-delayed-activation-p27";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];
    let serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "",
      speech_provider: "local",
    });
    const speechView = makeLocalSpeechView(computerId);
    const putBodies: unknown[] = [];
    let resolveEarlierActivationPut!: () => void;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => speechView)
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putBodies.push(body);
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        if (
          (body as { local_model_id?: string }).local_model_id ===
          "whisper-large-v3-turbo"
        ) {
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveEarlierActivationPut = () => resolve(next);
          });
        }
        return next;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => ({
        action: (body as { action: string }).action,
        computer_id: computerId,
      }));

    // 1. Client A begins activating X (startedAtSeq = 1); server commits X, response held!
    const clientA = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const activationPromise = activateLocalSpeechModel(
      runtime.client,
      tenant,
      computerId,
      "whisper-large-v3-turbo",
      clientA,
    );
    await waitFor(() => expect(resolveEarlierActivationPut).toBeDefined());

    // 2. Client B mounts and removes X while Client A's earlier activation response is still held!
    const { queryClient: clientB } = renderVoiceSettingsPage(runtime, tenant);
    const whisperRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() =>
      expect(
        clientB.isMutating({
          mutationKey: localSpeechActionMutationKey(tenant, computerId),
        }),
      ).toBe(0),
    );

    // 3. Release Client A's delayed earlier activation response: MUST NOT supersede Client B's newer removal!
    resolveEarlierActivationPut();
    await activationPromise;
    await enqueueVoiceSettingsMutation(clientB, tenant, async () => {
      // Wait for Client B's queued cleanup to settle.
    });

    expect(putBodies).toContainEqual({ local_model_id: "" });
    expect(serverSettings.local_model_id).toBe("");
  });

  it("evicts all idle entries across 50 QueryClients on cross-client supersession with zero strong retention (P3-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = "comp-studio";
    const tenant = "tenant-weak-eviction";
    const serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", VOICE_SETTINGS_PATH, () =>
        teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Force pending"),
      )
      .on("PUT", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("POST", LOCAL_SPEECH_ACTION_PATH, () => ({
        action: "load",
        computer_id: computerId,
      }));

    const clients: QueryClient[] = [];
    for (let i = 0; i < 50; i += 1) {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      clients.push(qc);
      const target = recordLocalModelRemoval(
        qc,
        tenant,
        computerId,
        "whisper-large-v3-turbo",
      );
      await reconcileRemovedModelsCleanup({
        client: runtime.client,
        fallbackSettings: serverSettings,
        isRetry: false,
        queryClient: qc,
        targets: [target],
        tenantId: tenant,
      });
      expect(getLocalModelCleanupSnapshot(qc, tenant).pending).toHaveLength(1);
    }

    // Cross-client activation supersedes all 50 pending entries and evicts EVERY idle map!
    const activatorClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await activateLocalSpeechModel(
      runtime.client,
      tenant,
      computerId,
      "whisper-large-v3-turbo",
      activatorClient,
    );

    for (const qc of clients) {
      expect(getLocalModelCleanupSnapshot(qc, tenant).pending).toEqual([]);
      expect(getLocalModelStoreStatsForTests(qc).clientTenantEntries).toBe(0);
    }
    const finalStats = getLocalModelStoreStatsForTests(activatorClient);
    expect(finalStats.clientTenantEntries).toBe(0);
    expect(finalStats.weakClientRefs).toBe(0);
    expect(finalStats.activeInFlightOps).toBe(0);
  });

  it("blocks retained Delete confirmation callback during parent layout teardown on keyed A->B navigation, computer switch, and unavailable inventory (P2-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    const compA = "comp-alpha";
    const compB = "comp-beta";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: compA,
        display_name: "Alpha Mac",
        status: "online",
      },
      {
        ...template,
        computer_id: compB,
        display_name: "Beta Mac",
        status: "online",
      },
    ];
    let compAAvailable = true;
    const removeCalls: unknown[] = [];
    const putCalls: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, ({ params }) => {
        const cid = params.computerId!;
        const base = makeLocalSpeechView(cid);
        if (cid === compA && !compAAvailable) {
          return { ...base, available: false, models: [] };
        }
        return base;
      })
      .on("GET", VOICE_SETTINGS_PATH, () =>
        makeVoiceSettings({
          local_computer_id: compA,
          local_model_id: "whisper-large-v3-turbo",
          speech_provider: "local",
        }),
      )
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putCalls.push(body);
        return makeVoiceSettings(body as Partial<VoiceSettingsWire>);
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        if ((body as { action: string }).action === "remove") {
          removeCalls.push(body);
        }
        return {
          action: (body as { action: string }).action,
          computer_id: compA,
        };
      });

    function readReactOnClick(el: HTMLElement): (() => void) | undefined {
      const propKey = Object.keys(el).find((k) =>
        k.startsWith("__reactProps$"),
      );
      if (!propKey) return undefined;
      return (el as unknown as Record<string, { onClick?: () => void }>)[
        propKey
      ]?.onClick;
    }

    const retainedConfirmRef: { current: (() => void) | undefined } = {
      current: undefined,
    };
    let setScopeState!: (next: {
      computerId: string;
      tenantId: string;
    }) => void;

    function LayoutTeardownHarness() {
      const [scope, setScope] = useState({
        computerId: compA,
        tenantId: "tenant-a",
      });
      setScopeState = setScope;
      const scopeKey = `${scope.tenantId}:${scope.computerId}`;
      const prevScopeRef = useRef(scopeKey);
      useLayoutEffect(() => {
        if (prevScopeRef.current !== scopeKey) {
          prevScopeRef.current = scopeKey;
          // Invoke the previously captured Delete confirm callback DURING parent commit layout!
          retainedConfirmRef.current?.();
        }
      }, [scopeKey]);
      return (
        <VoiceLocalModelsSection
          computerId={scope.computerId}
          key={scope.tenantId}
          localInUse
          tenantId={scope.tenantId}
        />
      );
    }

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <LayoutTeardownHarness />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const openAndCapture = async () => {
      const row = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          '[data-speech-model="whisper-large-v3-turbo"]',
        );
        expect(el).not.toBeNull();
        return el!;
      });
      fireEvent.click(within(row).getByRole("button", { name: /^Delete /u }));
      const dialog = await screen.findByRole("dialog");
      const confirmBtn = within(dialog).getByRole("button", { name: "Delete" });
      const fn = readReactOnClick(confirmBtn);
      expect(fn).toBeTypeOf("function");
      return fn!;
    };

    // (a) Parent layout effect invokes retained callback during keyed A -> B navigation.
    retainedConfirmRef.current = await openAndCapture();
    act(() => {
      setScopeState({ computerId: compA, tenantId: "tenant-b" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // (b) Parent layout effect invokes retained callback during computerId replacement compA -> compB.
    retainedConfirmRef.current = await openAndCapture();
    act(() => {
      setScopeState({ computerId: compB, tenantId: "tenant-b" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // (c) Inventory becomes unavailable while Delete dialog is open -> token invalidated even after recovery!
    act(() => {
      setScopeState({ computerId: compA, tenantId: "tenant-a" });
    });
    const callbackBeforeUnavailable = await openAndCapture();
    compAAvailable = false;
    await queryClient.refetchQueries({
      queryKey: localSpeechQueryKey("tenant-a", compA),
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => {
      callbackBeforeUnavailable();
    });
    // Even after inventory turns available again, the old token remains permanently invalid.
    compAAvailable = true;
    await queryClient.refetchQueries({
      queryKey: localSpeechQueryKey("tenant-a", compA),
    });
    await waitFor(() =>
      expect(
        document.querySelector('[data-speech-model="whisper-large-v3-turbo"]'),
      ).not.toBeNull(),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => {
      callbackBeforeUnavailable();
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(removeCalls).toEqual([]);
    expect(putCalls).toEqual([]);
  });

  it("preserves a newer unconfirmed Download guard when an older activation acknowledgement settles (P2-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-older-activation-p22";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];
    let serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const baseView = makeLocalSpeechView(computerId);
    let modelState: "absent" | "idle" = "idle";
    let failNextSettingsGet = false;
    let resolveHeldActivationPut!: () => void;
    const putBodies: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => ({
        ...baseView,
        models: [
          {
            ...baseView.models[0]!,
            active: modelState === "idle",
            state: modelState,
          },
        ],
      }))
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (failNextSettingsGet) {
          failNextSettingsGet = false;
          return teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Outage");
        }
        return serverSettings;
      })
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putBodies.push(body);
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        if (
          (body as { local_model_id?: string }).local_model_id ===
          "whisper-large-v3-turbo"
        ) {
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldActivationPut = () => resolve(next);
          });
        }
        return next;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => ({
        action: (body as { action: string }).action,
        computer_id: computerId,
      }));

    // 1. Older activation begins (seq 1) and its PUT response is held.
    const clientA = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const activationPromise = activateLocalSpeechModel(
      runtime.client,
      tenant,
      computerId,
      "whisper-large-v3-turbo",
      clientA,
    );
    await waitFor(() => expect(resolveHeldActivationPut).toBeDefined());

    // 2. Client B mounts, removes X (seq 2) with failed initial cleanup -> Retry banner appears.
    const { queryClient: clientB } = renderVoiceSettingsPage(runtime, tenant);
    const whisperRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    failNextSettingsGet = true;
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() =>
      expect(
        clientB.isMutating({
          mutationKey: localSpeechActionMutationKey(tenant, computerId),
        }),
      ).toBe(0),
    );

    // 3. Daemon reports X absent -> Client B starts accepted Download (seq 3) while inventory stays absent.
    modelState = "absent";
    await clientB.refetchQueries({
      queryKey: localSpeechQueryKey(tenant, computerId),
    });
    const downloadBtn = await within(whisperRow).findByRole("button", {
      name: /^Download /u,
    });
    fireEvent.click(downloadBtn);
    await waitFor(() =>
      expect(
        getLocalModelCleanupSnapshot(clientB, tenant).acceptedByTarget.size,
      ).toBe(1),
    );

    // 4. Release the OLDER activation response (seq 1): MUST NOT erase newer accepted Download (seq 3)!
    resolveHeldActivationPut();
    await activationPromise;

    // Initial cleanup queued behind activation now finishes failing -> Retry banner visible.
    expect(
      await screen.findByRole("button", { name: "Retry cleanup" }),
    ).toBeVisible();
    expect(
      getLocalModelCleanupSnapshot(clientB, tenant).acceptedByTarget.size,
    ).toBe(1);

    // 5. Clicking Retry while Download remains unconfirmed MUST fail closed with 0 empty-model PUT!
    fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
    await waitFor(() =>
      expect(getLocalModelCleanupSnapshot(clientB, tenant).retrying).toBe(
        false,
      ),
    );
    expect(putBodies).not.toContainEqual({ local_model_id: "" });
    expect(screen.getByRole("button", { name: "Retry cleanup" })).toBeVisible();
    expect(serverSettings.local_model_id).toBe("whisper-large-v3-turbo");
  });

  it("prevents obsolete removal evidence from clearing a reselected model on delayed Remove ack and held Retry inventory GET (P2-3)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-obsolete-removal-p23";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];
    let serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const baseView = makeLocalSpeechView(computerId);
    let modelState: "absent" | "idle" = "idle";
    let holdRemovePost = false;
    let resolveHeldRemove!: () => void;
    let holdFirstRetryInventory = false;
    let resolveHeldRetryInventory!: () => void;
    let failInitialCleanupGet = false;
    const putBodies: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => {
        const snapshot: TeamHubLocalSpeechView = {
          ...baseView,
          models: [
            {
              ...baseView.models[0]!,
              active: modelState === "idle",
              state: modelState,
            },
          ],
        };
        if (holdFirstRetryInventory) {
          holdFirstRetryInventory = false;
          return new Promise<TeamHubLocalSpeechView>((resolve) => {
            resolveHeldRetryInventory = () => resolve(snapshot);
          });
        }
        return snapshot;
      })
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (failInitialCleanupGet) {
          failInitialCleanupGet = false;
          return teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Outage");
        }
        return serverSettings;
      })
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        const payload = body as { action: string };
        if (payload.action === "remove" && holdRemovePost) {
          holdRemovePost = false;
          return new Promise((resolve) => {
            resolveHeldRemove = () =>
              resolve({ action: "remove", computer_id: computerId });
          });
        }
        return { action: payload.action, computer_id: computerId };
      });

    // (a) Delayed Remove acknowledgement arrives AFTER another client reinstalled & activated X.
    const { queryClient: clientB } = renderVoiceSettingsPage(runtime, tenant);
    const whisperRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    holdRemovePost = true;
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() => expect(resolveHeldRemove).toBeDefined());

    // Another client reinstalls and activates X while Client B's Remove POST is still held.
    const clientA = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    modelState = "idle";
    await activateLocalSpeechModel(
      runtime.client,
      tenant,
      computerId,
      "whisper-large-v3-turbo",
      clientA,
    );

    // Delayed Remove ack resolves -> MUST issue 0 empty-model PUT and preserve X!
    resolveHeldRemove();
    await waitFor(() =>
      expect(
        clientB.isMutating({
          mutationKey: localSpeechActionMutationKey(tenant, computerId),
        }),
      ).toBe(0),
    );
    await enqueueVoiceSettingsMutation(clientB, tenant, async () => {
      // Drain tenant queue.
    });
    expect(putBodies).not.toContainEqual({ local_model_id: "" });
    expect(serverSettings.local_model_id).toBe("whisper-large-v3-turbo");

    // (b) Retry holds absent inventory GET while independent coordinator selects Y, reinstalls X (idle),
    //     and selects X again -> second post-settings inventory GET sees idle and aborts with 0 PUT!
    failInitialCleanupGet = true;
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Retry cleanup" }),
    ).toBeVisible();

    modelState = "absent";
    holdFirstRetryInventory = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
    await waitFor(() => expect(resolveHeldRetryInventory).toBeDefined());

    // Independent coordinator (direct server state, no shared QueryClient): select Y -> reinstall X -> select X!
    serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "sensevoice-small",
      speech_provider: "local",
    });
    modelState = "idle";
    serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });

    resolveHeldRetryInventory();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry cleanup" }),
      ).toBeNull(),
    );
    expect(putBodies).not.toContainEqual({ local_model_id: "" });
    expect(serverSettings.local_model_id).toBe("whisper-large-v3-turbo");
  });

  it("fails closed on contradictory Retry inventory: wrong computer_id, offline computer, and duplicate [absent, loaded] rows (P2-4)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-contradictory-p24";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];
    const baseView = makeLocalSpeechView(computerId);
    let serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    let inventoryVariant:
      | "duplicate_rows"
      | "normal"
      | "offline_absent"
      | "wrong_computer" = "normal";
    let failInitialGet = false;
    const putBodies: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => {
        if (inventoryVariant === "wrong_computer") {
          return {
            ...baseView,
            available: true,
            computer: { ...baseView.computer, computer_id: "comp-other" },
            models: [
              { ...baseView.models[0]!, active: false, state: "absent" },
            ],
          };
        }
        if (inventoryVariant === "offline_absent") {
          return {
            ...baseView,
            available: true,
            computer: { ...baseView.computer, status: "offline" },
            models: [
              { ...baseView.models[0]!, active: false, state: "absent" },
            ],
          };
        }
        if (inventoryVariant === "duplicate_rows") {
          return {
            ...baseView,
            available: true,
            models: [
              { ...baseView.models[0]!, active: false, state: "absent" },
              { ...baseView.models[0]!, active: true, state: "loaded" },
            ],
          };
        }
        return baseView;
      })
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (failInitialGet) {
          failInitialGet = false;
          return teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Outage");
        }
        return serverSettings;
      })
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => ({
        action: (body as { action: string }).action,
        computer_id: computerId,
      }));

    const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
    const whisperRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    failInitialGet = true;
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Retry cleanup" }),
    ).toBeVisible();

    for (const variant of [
      "wrong_computer",
      "offline_absent",
      "duplicate_rows",
    ] as const) {
      inventoryVariant = variant;
      fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
      await waitFor(() =>
        expect(getLocalModelCleanupSnapshot(queryClient, tenant).retrying).toBe(
          false,
        ),
      );
      expect(putBodies).toEqual([]);
      expect(
        screen.getByRole("button", { name: "Retry cleanup" }),
      ).toBeVisible();
      expect(
        getLocalModelCleanupSnapshot(queryClient, tenant).pending,
      ).toHaveLength(1);
    }
  });

  it("resolves only the verified cleanup target when Retry sees selection switch to another pending absent model (P2-5)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-multi-pending-p25";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];
    let serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const baseView = makeLocalSpeechView(computerId);
    const absentTwoModels: TeamHubLocalSpeechView = {
      ...baseView,
      models: [
        { ...baseView.models[0]!, active: false, state: "absent" },
        {
          active: false,
          commercial_notice: null,
          disk_size_bytes: 248_512_512,
          engine: "sherpa-onnx",
          gpu_supported: false,
          id: "sensevoice-small",
          language_count: 5,
          languages: ["zh", "en"],
          license: "MIT",
          license_url: "https://example.com/license",
          name: "SenseVoice Small (INT8)",
          quality_rating: "fast-cjk",
          ram_estimate_bytes: 629_145_600,
          state: "absent",
          vram_estimate_bytes: 0,
        },
      ],
    };

    let holdFirstInventoryGet = false;
    let resolveFirstInventoryGet!: () => void;
    let failSettingsGets = false;
    const putBodies: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => {
        if (holdFirstInventoryGet) {
          holdFirstInventoryGet = false;
          return new Promise<TeamHubLocalSpeechView>((resolve) => {
            resolveFirstInventoryGet = () => resolve(absentTwoModels);
          });
        }
        return absentTwoModels;
      })
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (failSettingsGets) {
          return teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Outage");
        }
        return serverSettings;
      })
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putBodies.push(body);
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      });

    const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
    await waitFor(() =>
      expect(
        document.querySelector('[data-speech-model="whisper-large-v3-turbo"]'),
      ).not.toBeNull(),
    );

    // Record TWO failed cleanup targets: X ("whisper-large-v3-turbo") and Y ("sensevoice-small").
    failSettingsGets = true;
    const targetX = recordLocalModelRemoval(
      queryClient,
      tenant,
      computerId,
      "whisper-large-v3-turbo",
    );
    await reconcileRemovedModelsCleanup({
      client: runtime.client,
      fallbackSettings: serverSettings,
      isRetry: false,
      queryClient,
      targets: [targetX],
      tenantId: tenant,
    });
    const targetY = recordLocalModelRemoval(
      queryClient,
      tenant,
      computerId,
      "sensevoice-small",
    );
    await reconcileRemovedModelsCleanup({
      client: runtime.client,
      fallbackSettings: serverSettings,
      isRetry: false,
      queryClient,
      targets: [targetY],
      tenantId: tenant,
    });
    failSettingsGets = false;
    expect(
      getLocalModelCleanupSnapshot(queryClient, tenant).pending,
    ).toHaveLength(2);
    expect(
      await screen.findByRole("button", { name: "Retry cleanup" }),
    ).toBeVisible();

    // Hold X's inventory GET while selection switches to absent Y -> MUST resolve ONLY X (2 -> 1)!
    holdFirstInventoryGet = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
    await waitFor(() => expect(resolveFirstInventoryGet).toBeDefined());

    serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "sensevoice-small",
      speech_provider: "local",
    });
    resolveFirstInventoryGet();

    await waitFor(() =>
      expect(getLocalModelCleanupSnapshot(queryClient, tenant).retrying).toBe(
        false,
      ),
    );
    expect(putBodies).toEqual([]);
    const remaining = getLocalModelCleanupSnapshot(queryClient, tenant).pending;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.modelId).toBe("sensevoice-small");
    expect(screen.getByRole("button", { name: "Retry cleanup" })).toBeVisible();

    // Subsequent Retry clears absent Y cleanly!
    fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry cleanup" }),
      ).toBeNull(),
    );
    expect(putBodies).toEqual([{ local_model_id: "" }]);
    expect(serverSettings.local_model_id).toBe("");
  });

  it("retains accepted-but-unreported Download and Remove duplicate protection across keyed A->B->A remounts (P2-6)", async () => {
    const runtime = createTestTeamHubRuntime();
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];
    let speechView = makeLocalSpeechView(computerId);
    speechView = {
      ...speechView,
      models: [
        ...speechView.models,
        {
          active: false,
          commercial_notice: null,
          disk_size_bytes: 248_512_512,
          engine: "sherpa-onnx",
          gpu_supported: false,
          id: "sensevoice-small",
          language_count: 5,
          languages: ["zh", "en"],
          license: "MIT",
          license_url: "https://example.com/license",
          name: "SenseVoice Small (INT8)",
          quality_rating: "fast-cjk",
          ram_estimate_bytes: 629_145_600,
          state: "absent",
          vram_estimate_bytes: 0,
        },
      ],
    };

    let downloadPosts = 0;
    let removePosts = 0;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => speechView)
      .on("GET", VOICE_SETTINGS_PATH, () =>
        makeVoiceSettings({
          local_computer_id: computerId,
          local_model_id: "whisper-large-v3-turbo",
          speech_provider: "local",
        }),
      )
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) =>
        makeVoiceSettings(body as Partial<VoiceSettingsWire>),
      )
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        const payload = body as { action: string };
        if (payload.action === "download") downloadPosts += 1;
        if (payload.action === "remove") removePosts += 1;
        return { action: payload.action, computer_id: computerId };
      });

    let navigateFn!: ReturnType<typeof useNavigate>;
    function NavHelper() {
      navigateFn = useNavigate();
      return null;
    }
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-a/settings/voice"]}>
              <NavHelper />
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const senseRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="sensevoice-small"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    const whisperRow = document.querySelector<HTMLElement>(
      '[data-speech-model="whisper-large-v3-turbo"]',
    )!;

    // 1. Trigger Download and Remove -> both receive immediate 202 Accepted while inventory stays unchanged!
    fireEvent.click(
      within(senseRow).getByRole("button", { name: /^Download /u }),
    );
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() => {
      expect(downloadPosts).toBe(1);
      expect(removePosts).toBe(1);
      expect(
        getLocalModelStoreStatsForTests(queryClient).activeInFlightOps,
      ).toBe(0);
    });

    // 2. Navigate keyed A -> B -> A AFTER 202 acceptance with UNCHANGED inventory.
    act(() => {
      void navigateFn("/t/tenant-b/settings/voice");
    });
    await waitFor(() =>
      expect(
        document.querySelector('[data-speech-model="sensevoice-small"]'),
      ).not.toBeNull(),
    );
    act(() => {
      void navigateFn("/t/tenant-a/settings/voice");
    });

    const remountedSense = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="sensevoice-small"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    const remountedWhisper = document.querySelector<HTMLElement>(
      '[data-speech-model="whisper-large-v3-turbo"]',
    )!;

    // Both Download and Remove remain protected across remount (no repeat POST possible)!
    expect(within(remountedSense).getByRole("progressbar")).toBeVisible();
    expect(
      within(remountedSense).queryByRole("button", { name: /^Download /u }),
    ).toBeNull();
    expect(within(remountedWhisper).getByText("Deleting…")).toBeVisible();
    const deleteBtn = within(remountedWhisper).getByRole("button", {
      name: /^Delete /u,
    });
    expect(deleteBtn).toBeDisabled();
    fireEvent.click(deleteBtn);
    expect(downloadPosts).toBe(1);
    expect(removePosts).toBe(1);
  });

  it("releases paused offline mutation locks on unmount and queryClient.clear() with zero orphaned global ops (P2-7)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-offline-paused-p27";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];
    let serverSettings = makeVoiceSettings({
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const baseView = makeLocalSpeechView(computerId);
    const threeModelsView: TeamHubLocalSpeechView = {
      ...baseView,
      models: [
        { ...baseView.models[0]!, active: true, state: "loaded" },
        {
          active: false,
          commercial_notice: null,
          disk_size_bytes: 248_512_512,
          engine: "sherpa-onnx",
          gpu_supported: false,
          id: "sensevoice-small",
          language_count: 5,
          languages: ["zh", "en"],
          license: "MIT",
          license_url: "https://example.com/license",
          name: "SenseVoice Small (INT8)",
          quality_rating: "fast-cjk",
          ram_estimate_bytes: 629_145_600,
          state: "absent",
          vram_estimate_bytes: 0,
        },
        {
          active: false,
          commercial_notice: null,
          disk_size_bytes: 310_000_000,
          engine: "sherpa-onnx",
          gpu_supported: false,
          id: "parakeet-tdt",
          language_count: 1,
          languages: ["en"],
          license: "MIT",
          license_url: "https://example.com/license",
          name: "Parakeet TDT",
          quality_rating: "high-multilingual",
          ram_estimate_bytes: 500_000_000,
          state: "idle",
          vram_estimate_bytes: 0,
        },
      ],
    };

    let postCount = 0;
    let putCount = 0;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => threeModelsView)
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putCount += 1;
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        return serverSettings;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        postCount += 1;
        return {
          action: (body as { action: string }).action,
          computer_id: computerId,
        };
      });

    const mounted = renderVoiceSettingsPage(runtime, tenant);
    const { queryClient } = mounted;
    const senseRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="sensevoice-small"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    const whisperRow = document.querySelector<HTMLElement>(
      '[data-speech-model="whisper-large-v3-turbo"]',
    )!;
    const parakeetRow = document.querySelector<HTMLElement>(
      '[data-speech-model="parakeet-tdt"]',
    )!;

    // Pause all TanStack mutations offline, then trigger Download + Remove + Use.
    onlineManager.setOnline(false);
    try {
      fireEvent.click(
        within(senseRow).getByRole("button", { name: /^Download /u }),
      );
      fireEvent.click(
        within(whisperRow).getByRole("button", { name: /^Delete /u }),
      );
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", {
          name: "Delete",
        }),
      );
      fireEvent.click(within(parakeetRow).getByRole("radio"));

      await waitFor(() => {
        const mutations = queryClient.getMutationCache().getAll();
        expect(mutations).toHaveLength(3);
        expect(mutations.every((mutation) => mutation.state.isPaused)).toBe(
          true,
        );
      });
      expect(postCount).toBe(0);
      expect(putCount).toBe(0);
      expect(
        getLocalModelStoreStatsForTests(queryClient).activeInFlightOps,
      ).toBe(3);

      // Unmount -> queryClient.clear() -> reconnect: ALL 3 locks released, 0 requests!
      mounted.unmount();
      queryClient.clear();
    } finally {
      onlineManager.setOnline(true);
    }

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(postCount).toBe(0);
    expect(putCount).toBe(0);
    const afterClearStats = getLocalModelStoreStatsForTests(queryClient);
    expect(afterClearStats.activeInFlightOps).toBe(0);
    expect(afterClearStats.clientTenantEntries).toBe(0);
    expect(afterClearStats.weakClientRefs).toBe(0);

    // Remounting on the same QueryClient finds all 3 controls unlocked and actionable!
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenant}/settings/voice`]}>
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    const remountedSense = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="sensevoice-small"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    expect(
      within(remountedSense).getByRole("button", { name: /^Download /u }),
    ).toBeEnabled();
    const remountedWhisper = document.querySelector<HTMLElement>(
      '[data-speech-model="whisper-large-v3-turbo"]',
    )!;
    expect(
      within(remountedWhisper).getByRole("button", { name: /^Delete /u }),
    ).toBeEnabled();
    const remountedParakeet = document.querySelector<HTMLElement>(
      '[data-speech-model="parakeet-tdt"]',
    )!;
    expect(within(remountedParakeet).getByRole("radio")).toBeEnabled();
  });

  it("disables RuntimeFailureCard alternative-model control and blocks concurrent Use while Remove is pending on that target (P2-8)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-runtime-alt-lock-p28";
    const computerId = "comp-studio";
    const template = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      {
        ...template,
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
    ];
    const baseView = makeLocalSpeechView(computerId);
    const failedRuntimeView: TeamHubLocalSpeechView = {
      ...baseView,
      models: [
        {
          ...baseView.models[0]!,
          active: true,
          error: { code: "RUNTIME_START_FAILED", message: "CUDA init failed" },
          state: "idle",
        },
        {
          active: false,
          commercial_notice: null,
          disk_size_bytes: 248_512_512,
          engine: "sherpa-onnx",
          gpu_supported: false,
          id: "sensevoice-small",
          language_count: 5,
          languages: ["zh", "en"],
          license: "MIT",
          license_url: "https://example.com/license",
          name: "SenseVoice Small (INT8)",
          quality_rating: "fast-cjk",
          ram_estimate_bytes: 629_145_600,
          state: "idle",
          vram_estimate_bytes: 0,
        },
      ],
      runtime: {
        ...baseView.runtime!,
        active_model: "whisper-large-v3-turbo",
        state: "error",
      },
    };
    let resolveHeldRemove!: () => void;
    const putBodies: unknown[] = [];
    const postActions: Array<{ action: string; model_id?: string }> = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => failedRuntimeView)
      .on("GET", VOICE_SETTINGS_PATH, () =>
        makeVoiceSettings({
          local_computer_id: computerId,
          local_model_id: "whisper-large-v3-turbo",
          speech_provider: "local",
        }),
      )
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        putBodies.push(body);
        return makeVoiceSettings(body as Partial<VoiceSettingsWire>);
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
        const payload = body as { action: string; model_id?: string };
        postActions.push(payload);
        if (payload.action === "remove") {
          return new Promise((resolve) => {
            resolveHeldRemove = () =>
              resolve({ action: "remove", computer_id: computerId });
          });
        }
        return { action: payload.action, computer_id: computerId };
      });

    function readReactOnClick(el: HTMLElement): (() => void) | undefined {
      const propKey = Object.keys(el).find((k) =>
        k.startsWith("__reactProps$"),
      );
      if (!propKey) return undefined;
      return (el as unknown as Record<string, { onClick?: () => void }>)[
        propKey
      ]?.onClick;
    }

    renderVoiceSettingsPage(runtime, tenant);
    const senseRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="sensevoice-small"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    const useAltBtn = await screen.findByRole("button", {
      name: /Use .* instead/u,
    });
    expect(useAltBtn).toBeEnabled();

    // Start held Remove on alternative model Y ("sensevoice-small").
    fireEvent.click(
      within(senseRow).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() => expect(resolveHeldRemove).toBeDefined());

    // "Use ... instead" MUST be disabled while Remove Y is in flight, and direct invocation dispatches 0 activation/configure/load!
    expect(useAltBtn).toBeDisabled();
    const altClick = readReactOnClick(useAltBtn);
    act(() => {
      altClick?.();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(putBodies).toEqual([]);
    expect(postActions).toEqual([
      { action: "remove", model_id: "sensevoice-small" },
    ]);

    // After 202 acceptance with unchanged inventory, "Use ... instead" STILL stays disabled (accepted-unreported)!
    resolveHeldRemove();
    await waitFor(() =>
      expect(within(senseRow).getByText("Deleting…")).toBeVisible(),
    );
    expect(useAltBtn).toBeDisabled();
    act(() => {
      readReactOnClick(useAltBtn)?.();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(putBodies).toEqual([]);
    expect(postActions).toEqual([
      { action: "remove", model_id: "sensevoice-small" },
    ]);
  });

  it("sweeps expired accepted Download records across 50 tenants on a long-lived QueryClient after 24h (P3-1)", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const computerId = "comp-studio";
    const baseNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      // (a) Record accepted Downloads for 50 tenants on one long-lived client and unsubscribe all.
      for (let i = 0; i < 50; i += 1) {
        const tid = `tenant-expire-${i}`;
        const unsub = subscribeLocalModelCleanup(queryClient, tid, () => {});
        recordAcceptedLocalModelAction(queryClient, tid, {
          action: "download",
          computerId,
          modelId: "whisper-large-v3-turbo",
          requestedFrom: {
            modelError: undefined,
            modelState: "absent",
            observedAt: "2026-11-28T10:00:00Z",
          },
        });
        unsub();
      }
      expect(
        getLocalModelStoreStatsForTests(queryClient).clientTenantEntries,
      ).toBe(50);

      // Advance clock 24 hours, then trigger unrelated tenant activity -> 0/50 expired records remain!
      nowSpy.mockReturnValue(baseNow + 24 * 60 * 60 * 1_000);
      const unsubOther = subscribeLocalModelCleanup(
        queryClient,
        "tenant-unrelated",
        () => {},
      );
      unsubOther();

      const statsAfterSweep = getLocalModelStoreStatsForTests(queryClient);
      expect(statsAfterSweep.clientTenantEntries).toBe(0);
      expect(statsAfterSweep.weakClientRefs).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }

    // (b) Bounded expiry timer also sweeps 50 tenants automatically with ZERO unrelated tenant activity!
    vi.useFakeTimers();
    try {
      const timedClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      for (let i = 0; i < 50; i += 1) {
        recordAcceptedLocalModelAction(timedClient, `tenant-timer-${i}`, {
          action: "download",
          computerId,
          modelId: "whisper-large-v3-turbo",
          requestedFrom: {
            modelError: undefined,
            modelState: "absent",
            observedAt: "2026-11-28T10:00:00Z",
          },
        });
      }
      expect(
        getLocalModelStoreStatsForTests(timedClient).clientTenantEntries,
      ).toBe(50);
      vi.advanceTimersByTime(60_000);
      const timedStats = getLocalModelStoreStatsForTests(timedClient);
      expect(timedStats.clientTenantEntries).toBe(0);
      expect(timedStats.weakClientRefs).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("contains zero banned jargon or register violations in both English and zh-CN catalogs", () => {
    const bannedPatterns: readonly RegExp[] = [
      /\bprompt\b/iu,
      /\bASR\b/u,
      /\bSoniox\b/iu,
      /\btoken\b/iu,
      /\bSQL\b/u,
      /\bAPI\b/u,
      /\bBCP-47\b/iu,
      /\bISO-639\b/iu,
      /\bWhisper\b/iu,
      /\bsidecar\b/iu,
      /\bhotword\b/iu,
      /\bPATCH\b/u,
      /\bGET\b/u,
      /\u60a8/u,
      /\u667a\u80fd\u4f53/u,
      /\u623f\u95f4/u,
      /\u4f8b\u7a0b/u,
      /\u4f8b\u884c/u,
      /\u5b9a\u65f6\u4efb\u52a1/u,
      /\.\.\./u,
      /\bLinger\b/u,
    ];

    const allEnglish = Object.entries(voiceVocabularyLanguagesMessages).map(
      ([key, msg]) => [`en.${key}`, String(msg.source)] as const,
    );
    const allZh = Object.entries(zhCnShard.voiceVocabularyLanguagesLingerx).map(
      ([key, text]) => [`zh-CN.${key}`, text] as const,
    );

    const violations: string[] = [];
    for (const [id, text] of [...allEnglish, ...allZh]) {
      for (const pattern of bannedPatterns) {
        if (pattern.test(text)) {
          violations.push(`${id} matched ${pattern.source}: ${text}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

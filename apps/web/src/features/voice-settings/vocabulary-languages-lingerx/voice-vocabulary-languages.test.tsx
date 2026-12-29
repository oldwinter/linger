import {
  dehydrate,
  hydrate,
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
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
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
  TeamHubLocalTtsView,
  TeamHubVoiceMediaPolicy,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCnShard from "@/i18n/locales/lingerx/voice-vocabulary-languages.zh-CN.json";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { VoiceSettingsPage } from "../voice-settings-page";
import {
  activateLocalSpeechModel,
  enqueueVoiceSettingsMutation,
  getVoiceSettingsCoordinatorCountForTests,
  localSpeechActionMutationKey,
  localSpeechQueryKey,
  localTtsQueryKey,
  resetVoiceSettingsQueueForTests,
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
const LOCAL_TTS_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts";
const LOCAL_TTS_ACTION_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions";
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
    for (const [status, code, message] of [
      [404, "NOT_FOUND", "Not found"],
      [501, "NOT_IMPLEMENTED", "Not implemented"],
    ] as const) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", WIKI_SUGGESTIONS_PATH, () =>
        teamHubErrorResponse(status, code, message),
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
    }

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
    expect(within(dialog).getByText(/0 selected .* 1 slot left/)).toBeVisible();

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
    expect(within(dialog).getByText(/0 selected .* 1 slot left/)).toBeVisible();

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
    expect(within(dialog).getByText(/removes 1 saved word\b/)).toBeVisible();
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
          ? zhCnShard.voiceVocabularyLanguagesLingerx.vocabClearChangedNotice.other.replace(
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

    // Verify route navigation inside VoiceSettingsPage (key={tenantId} remounts cleanly).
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

  it("serializes post-remove local_model_id cleanup with concurrent vocabulary PATCH without losing saved words", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-remove-vs-vocab";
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
      local_computer_id: computerId,
      local_model_id: "whisper-large-v3-turbo",
      speech_provider: "local",
    });
    const speechView = makeLocalSpeechView(computerId);
    const timeline: string[] = [];
    let resolveCleanupPut!: () => void;

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => speechView)
      .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
        timeline.push("cleanup_put:start");
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        return new Promise<VoiceSettingsWire>((resolve) => {
          resolveCleanupPut = () => {
            timeline.push("cleanup_put:end");
            resolve(next);
          };
        });
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        timeline.push("vocab_patch:start");
        serverSettings = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        timeline.push("vocab_patch:end");
        return serverSettings;
      })
      .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => ({
        action: (body as { action: string }).action,
        computer_id: computerId,
      }));

    renderVoiceSettingsPage(runtime, tenant);
    const vocabInput = await screen.findByLabelText("Add personal vocabulary");
    const whisperRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="whisper-large-v3-turbo"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    // 1. Delete selected model X -> cleanup PUT enters FIFO queue and stays pending.
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    await waitFor(() => expect(resolveCleanupPut).toBeDefined());

    // 2. While cleanup PUT is in flight, add a personal vocabulary term.
    fireEvent.change(vocabInput, { target: { value: "DuringRemoveWord" } });
    fireEvent.keyDown(vocabInput, { key: "Enter" });
    await Promise.resolve();
    expect(timeline).toEqual(["cleanup_put:start"]);

    // 3. Complete cleanup PUT -> vocabulary PATCH runs strictly after it and preserves all words + empty model.
    resolveCleanupPut();
    await waitFor(() =>
      expect(screen.getByText("DuringRemoveWord")).toBeVisible(),
    );
    expect(timeline).toEqual([
      "cleanup_put:start",
      "cleanup_put:end",
      "vocab_patch:start",
      "vocab_patch:end",
    ]);
    expect(serverSettings.local_model_id).toBe("");
    expect(serverSettings.custom_vocabulary).toEqual([
      "ExistingTerm",
      "DuringRemoveWord",
    ]);
  });

  it("reconciles overlapping Client B read after Client A FIFO write completes without leaving stale cache fresh (P2-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-overlap-reconcile-p21";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    let resolveClientAPatch!: () => void;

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
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        return new Promise<VoiceSettingsWire>((resolve) => {
          resolveClientAPatch = () => resolve(next);
        });
      });

    // Mount Client B settings page showing ["Base"].
    const { queryClient: clientB } = renderVoiceSettingsPage(runtime, tenant);
    expect(await screen.findByText("Base")).toBeVisible();
    expect(screen.queryByText("Alpha")).toBeNull();

    // Client A starts FIFO PATCH committing ["Base", "Alpha"] on server, response held!
    const clientA = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const clientAWrite = enqueueVoiceSettingsMutation(
      clientA,
      tenant,
      async ({ publishSettings }) => {
        const resp = await runtime.client.api.PATCH(VOICE_SETTINGS_PATH, {
          body: { custom_vocabulary: ["Base", "Alpha"] },
          params: { path: { tenantId: tenant } },
        });
        await publishSettings(resp.data!);
        return resp.data!;
      },
    );
    await waitFor(() => expect(resolveClientAPatch).toBeDefined());

    // Client B fetches during Client A's active write: write-epoch guard returns cached ["Base"],
    // and registers Client B for post-write reconciliation.
    await clientB.refetchQueries({ queryKey: voiceSettingsQueryKey(tenant) });
    expect(
      clientB.getQueryData<VoiceSettingsWire>(voiceSettingsQueryKey(tenant))
        ?.custom_vocabulary,
    ).toEqual(["Base"]);

    // Release Client A's PATCH -> Client B reconciles automatically and renders both Base & Alpha!
    resolveClientAPatch();
    await clientAWrite;
    expect(await screen.findByText("Alpha")).toBeVisible();
    expect(screen.getByText("Base")).toBeVisible();
    // Also verify Scenario B: Client B's overlapping GET resolves AFTER Client A already finished.
    let resolveDelayedBGet!: () => void;
    let delayNextGet = false;
    runtime.server.on("GET", VOICE_SETTINGS_PATH, () => {
      if (delayNextGet) {
        delayNextGet = false;
        const staleSnapshot = makeVoiceSettings({
          custom_vocabulary: ["Base", "Alpha"],
          speech_provider: "cloud",
        });
        return new Promise<VoiceSettingsWire>((resolve) => {
          resolveDelayedBGet = () => resolve(staleSnapshot);
        });
      }
      return serverSettings;
    });

    let resolveClientAPatch2!: () => void;
    runtime.server.on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
      const next = {
        ...serverSettings,
        ...(body as Partial<VoiceSettingsWire>),
      };
      serverSettings = next;
      return new Promise<VoiceSettingsWire>((resolve) => {
        resolveClientAPatch2 = () => resolve(next);
      });
    });

    const clientAWrite2 = enqueueVoiceSettingsMutation(
      clientA,
      tenant,
      async ({ publishSettings }) => {
        const resp = await runtime.client.api.PATCH(VOICE_SETTINGS_PATH, {
          body: { custom_vocabulary: ["Base", "Alpha", "Beta"] },
          params: { path: { tenantId: tenant } },
        });
        await publishSettings(resp.data!);
        return resp.data!;
      },
    );
    await waitFor(() => expect(resolveClientAPatch2).toBeDefined());

    delayNextGet = true;
    const overlappingRefetchB = clientB.refetchQueries({
      queryKey: voiceSettingsQueryKey(tenant),
    });
    await waitFor(() => expect(resolveDelayedBGet).toBeDefined());

    // Client A finishes BEFORE Client B's overlapping GET resolves.
    resolveClientAPatch2();
    await clientAWrite2;
    // Now Client B's overlapping GET resolves -> must still reconcile to include Beta!
    resolveDelayedBGet();
    await overlappingRefetchB;

    expect(await screen.findByText("Beta")).toBeVisible();
    expect(
      clientB.getQueryData<VoiceSettingsWire>(voiceSettingsQueryKey(tenant))
        ?.custom_vocabulary,
    ).toEqual(["Base", "Alpha", "Beta"]);
    expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0);
  });

  it("surfaces scoped action error when post-remove authoritative settings GET fails with 503 (P2-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-remove-get-503-p22";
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
      local_model_id: "sensevoice-small",
      speech_provider: "local",
    });
    const baseView = makeLocalSpeechView(computerId);
    let modelState: "absent" | "idle" = "idle";
    let failNextSettingsGet = false;
    const putBodies: unknown[] = [];

    runtime.server
      .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
      .on("GET", LOCAL_SPEECH_PATH, () => ({
        ...baseView,
        models: [
          {
            active: modelState === "idle",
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
            state: modelState,
            vram_estimate_bytes: 0,
          },
        ],
      }))
      .on("GET", VOICE_SETTINGS_PATH, () => {
        if (failNextSettingsGet) {
          failNextSettingsGet = false;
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
        const payload = body as { action: string };
        if (payload.action === "remove") {
          modelState = "absent";
        }
        return Response.json(
          { action: payload.action, computer_id: computerId },
          { status: 202 },
        );
      });

    renderVoiceSettingsPage(runtime, tenant);
    const senseRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-speech-model="sensevoice-small"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    failNextSettingsGet = true;
    fireEvent.click(
      within(senseRow).getByRole("button", { name: /^Delete /u }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete",
      }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not save voice settings. Try again.",
    );
    expect(putBodies).toEqual([]);
    expect(serverSettings.local_model_id).toBe("sensevoice-small");
  });

  it("rechecks latest speech inventory before forwarding queued language save configure when computer becomes Remote Kit (P2-3)", async () => {
    for (const viewerIsOwner of [true, false]) {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = `tenant-queued-remote-${viewerIsOwner ? "owner" : "member"}`;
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
      let speechView: TeamHubLocalSpeechView = makeLocalSpeechView(computerId);
      let resolveHeldVocabPatch!: () => void;
      const configurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
        .on("GET", LOCAL_SPEECH_PATH, () => speechView)
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldVocabPatch = () => resolve(next);
          });
        })
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          serverSettings = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          return serverSettings;
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          if ((body as { action: string }).action === "configure") {
            configurePosts.push(body);
          }
          return { action: (body as { action: string }).action };
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      const vocabInput = await screen.findByLabelText(
        "Add personal vocabulary",
      );
      await waitFor(() =>
        expect(
          document.querySelector(
            '[data-speech-model="whisper-large-v3-turbo"]',
          ),
        ).not.toBeNull(),
      );

      // 1. Hold vocabulary PATCH in FIFO queue.
      fireEvent.change(vocabInput, { target: { value: "QueuedWord" } });
      fireEvent.keyDown(vocabInput, { key: "Enter" });
      await waitFor(() => expect(resolveHeldVocabPatch).toBeDefined());

      // 2. Queue parent language save while computer is still local.
      fireEvent.click(screen.getByRole("combobox", { name: "Language" }));
      fireEvent.click(await screen.findByRole("option", { name: "English" }));

      // 3. Before vocabulary PATCH completes, refresh speech inventory to Remote Kit.
      speechView = {
        ...speechView,
        remote: true,
        viewer_is_owner: viewerIsOwner,
      };
      await queryClient.refetchQueries({
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      expect(
        await screen.findByText(
          "Recordings are sent to the self-hosted LingerX Model Runtime for transcription. Manage models on its host.",
        ),
      ).toBeVisible();

      // 4. Release PATCH -> language PUT succeeds, but configure POST MUST NOT be sent!
      resolveHeldVocabPatch();
      await waitFor(() => expect(serverSettings.language).toBe("en"));
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain queue.
      });
      expect(configurePosts).toEqual([]);
      expect(serverSettings.custom_vocabulary).toEqual([
        "ExistingTerm",
        "QueuedWord",
      ]);
    }
  });

  it("unwinds writer count and evicts coordinator when a QueryCache subscriber throws synchronously during cancelQueries (P3-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-cancel-throw-p31";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Stale"],
      speech_provider: "cloud",
    });
    let resolveHeldGet!: () => void;
    let holdFirstGet = true;

    runtime.server.on("GET", VOICE_SETTINGS_PATH, () => {
      if (holdFirstGet) {
        holdFirstGet = false;
        return new Promise<VoiceSettingsWire>((resolve) => {
          resolveHeldGet = () => resolve(serverSettings);
        });
      }
      return serverSettings;
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(voiceSettingsQueryKey(tenant), serverSettings);

    // Start a forced fetch so cancelQueries actually cancels an active fetch and notifies subscribers.
    const opts = voiceSettingsQueryOptions(runtime.client, tenant);
    const heldFetch = queryClient
      .fetchQuery({ ...opts, staleTime: 0 })
      .catch(() => undefined);
    await waitFor(() => expect(resolveHeldGet).toBeDefined());

    let throwOnNextUpdate = true;
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (throwOnNextUpdate && event.type === "updated") {
        throwOnNextUpdate = false;
        throw new Error("boom in QueryCache subscriber");
      }
    });

    await expect(
      enqueueVoiceSettingsMutation(queryClient, tenant, async () => "ok"),
    ).rejects.toThrow("boom in QueryCache subscriber");

    unsubscribe();
    resolveHeldGet();
    await heldFetch;

    // Wait for tail cleanup microtask and verify coordinator is evicted (0 leak).
    await waitFor(() =>
      expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0),
    );

    // Subsequent fresh read MUST return updated server data (NOT stuck on cached "Stale")!
    serverSettings = makeVoiceSettings({
      custom_vocabulary: ["FreshAfterThrow"],
      speech_provider: "cloud",
    });
    const fresh = await queryClient.fetchQuery({ ...opts, staleTime: 0 });
    expect(fresh.custom_vocabulary).toEqual(["FreshAfterThrow"]);
    expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0);
  });

  it("renders grammatically correct English singular and plural counts for clear-all and Wiki quota messages (P3-2)", async () => {
    await setLanguage("en");
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-plural-check-p32";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Alpha", "Beta"],
      speech_provider: "cloud",
    });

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
      .on("GET", WIKI_SUGGESTIONS_PATH, () => ({
        suggestions: [
          {
            already_in_vocabulary: false,
            page_id: "p-1",
            page_title: "Page 1",
            source_kind: "glossary",
            term: "Gamma",
          },
          {
            already_in_vocabulary: false,
            page_id: "p-2",
            page_title: "Page 2",
            source_kind: "glossary",
            term: "Delta",
          },
        ],
      }));

    const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
    const clearBtn = await screen.findByRole("button", { name: "Clear all" });

    // Plural Clear All dialog (2 words) -> singular changed notice (1 word now)!
    fireEvent.click(clearBtn);
    const dialogPlural = await screen.findByRole("dialog", {
      name: "Clear all personal vocabulary?",
    });
    expect(within(dialogPlural).getByText(/all 2 saved words/)).toBeVisible();

    serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Alpha"],
      speech_provider: "cloud",
    });
    fireEvent.click(
      within(dialogPlural).getByRole("button", { name: "Clear all" }),
    );
    expect(
      await screen.findByText(
        "Your vocabulary list changed (1 word now). Review the updated list before clearing.",
      ),
    ).toBeVisible();

    // Singular Clear All dialog (1 word) -> "removes 1 saved word" (NOT "all 1 saved words").
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    const dialogSingular = await screen.findByRole("dialog", {
      name: "Clear all personal vocabulary?",
    });
    expect(
      within(dialogSingular).getByText(
        "This removes 1 saved word from your personal space. You can add or import it again anytime.",
      ),
    ).toBeVisible();
    fireEvent.click(
      within(dialogSingular).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Wiki quota summary with 2 remaining slots -> "2 slots left", then 1 selected -> "1 slot left"!
    serverSettings = makeVoiceSettings({
      custom_vocabulary: Array.from({ length: 198 }, (_, idx) => `Word${idx}`),
      speech_provider: "cloud",
    });
    await queryClient.refetchQueries({
      queryKey: voiceSettingsQueryKey(tenant),
    });
    expect(await screen.findByText("198 / 200 words")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Import from Wiki" }));
    const wikiDialog = await screen.findByRole("dialog", {
      name: "Import terms from your Wiki",
    });
    expect(
      await within(wikiDialog).findByText(/0 selected .* 2 slots left/),
    ).toBeVisible();
    fireEvent.click(
      within(wikiDialog).getByRole("checkbox", { name: /Gamma/ }),
    );
    expect(
      within(wikiDialog).getByText(/1 selected .* 1 slot left/),
    ).toBeVisible();
  });

  it("rechecks latest local computers cache before forwarding queued language save configure when computer goes offline or is removed (R12 P2-1)", async () => {
    for (const mode of ["offline", "removed"] as const) {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = `tenant-queued-computer-${mode}`;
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
      // Keep speech inventory cached as online & available to prove the guard
      // checks localComputersQueryKey independently of localSpeechQueryKey.
      const cachedOnlineSpeechView = makeLocalSpeechView(computerId);
      let resolveHeldVocabPatch!: () => void;
      const configurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
        .on("GET", LOCAL_SPEECH_PATH, () => cachedOnlineSpeechView)
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldVocabPatch = () => resolve(next);
          });
        })
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          serverSettings = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          return serverSettings;
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          if ((body as { action: string }).action === "configure") {
            configurePosts.push(body);
          }
          return { action: (body as { action: string }).action };
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      const vocabInput = await screen.findByLabelText(
        "Add personal vocabulary",
      );
      await waitFor(() =>
        expect(
          document.querySelector(
            '[data-speech-model="whisper-large-v3-turbo"]',
          ),
        ).not.toBeNull(),
      );

      // 1. Hold vocabulary PATCH in FIFO queue.
      fireEvent.change(vocabInput, { target: { value: "QueuedWord" } });
      fireEvent.keyDown(vocabInput, { key: "Enter" });
      await waitFor(() => expect(resolveHeldVocabPatch).toBeDefined());

      // 2. Queue parent language save while Computer is still online.
      fireEvent.click(screen.getByRole("combobox", { name: "Language" }));
      fireEvent.click(await screen.findByRole("option", { name: "English" }));

      // 3. Refresh computersQuery so Computer becomes offline or removed while
      // localSpeechQueryKey stays cached and online.
      runtime.seed.localComputers =
        mode === "offline"
          ? [
              {
                ...template,
                computer_id: computerId,
                display_name: "Studio Mac",
                status: "offline",
              },
            ]
          : [];
      await queryClient.refetchQueries({
        queryKey: localComputersQueryKey(tenant),
      });

      // 4. Release PATCH -> language PUT succeeds, strictly 0 configure POSTs!
      resolveHeldVocabPatch();
      await waitFor(() => expect(serverSettings.language).toBe("en"));
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain queue.
      });
      expect(configurePosts).toEqual([]);
      expect(serverSettings.custom_vocabulary).toEqual([
        "ExistingTerm",
        "QueuedWord",
      ]);
    }
  });

  it("keeps post-remove cleanup error alert visible when inventory transitions to unavailable or offline and across Refresh clicks (R12 P2-2)", async () => {
    for (const viewMode of ["unavailable", "offline"] as const) {
      for (const failureStage of ["get-503", "put-503"] as const) {
        cleanup();
        resetVoiceSettingsQueueForTests();
        const runtime = createTestTeamHubRuntime();
        const tenant = `tenant-remove-early-return-${viewMode}-${failureStage}`;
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
          local_model_id: "sensevoice-small",
          speech_provider: "local",
        });
        const baseView = makeLocalSpeechView(computerId);
        let removed = false;
        let failCleanupGet = false;
        let refreshPosts = 0;

        const unavailableSpeechView = (): TeamHubLocalSpeechView => ({
          ...baseView,
          available: false,
          models: [],
          reason: { code: "TOOL_NOT_INSTALLED", detail: "Missing" },
        });
        const offlineSpeechView = (): TeamHubLocalSpeechView => ({
          ...baseView,
          available: true,
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: "offline",
          },
          models: [],
        });

        runtime.server
          .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
          .on("GET", LOCAL_SPEECH_PATH, () => {
            if (removed) {
              return viewMode === "unavailable"
                ? unavailableSpeechView()
                : offlineSpeechView();
            }
            return {
              ...baseView,
              models: [
                {
                  active: true,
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
            };
          })
          .on("POST", LOCAL_SPEECH_PATH, () => {
            refreshPosts += 1;
            return unavailableSpeechView();
          })
          .on("GET", VOICE_SETTINGS_PATH, () => {
            if (failCleanupGet) {
              failCleanupGet = false;
              return teamHubErrorResponse(
                503,
                "SERVICE_UNAVAILABLE",
                "Temporary settings outage",
              );
            }
            return serverSettings;
          })
          .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
            if (failureStage === "put-503") {
              return teamHubErrorResponse(
                503,
                "SERVICE_UNAVAILABLE",
                "Temporary settings write outage",
              );
            }
            serverSettings = {
              ...serverSettings,
              ...(body as Partial<VoiceSettingsWire>),
            };
            return serverSettings;
          })
          .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
            const payload = body as { action: string };
            if (payload.action === "remove") {
              removed = true;
              if (failureStage === "get-503") {
                failCleanupGet = true;
              }
              if (viewMode === "offline") {
                runtime.seed.localComputers = [
                  {
                    ...template,
                    computer_id: computerId,
                    display_name: "Studio Mac",
                    status: "offline",
                  },
                ];
              }
            }
            return Response.json(
              { action: payload.action, computer_id: computerId },
              { status: 202 },
            );
          });

        renderVoiceSettingsPage(runtime, tenant);
        const senseRow = await waitFor(() => {
          const el = document.querySelector<HTMLElement>(
            '[data-speech-model="sensevoice-small"]',
          );
          expect(el).not.toBeNull();
          return el!;
        });

        fireEvent.click(
          within(senseRow).getByRole("button", { name: /^Delete /u }),
        );
        fireEvent.click(
          within(await screen.findByRole("dialog")).getByRole("button", {
            name: "Delete",
          }),
        );

        // Verify the early-return branch actually replaced the model list AND
        // the scoped cleanup error alert remains visible inside Speech to text!
        await waitFor(() =>
          expect(
            document.querySelector('[data-speech-model="sensevoice-small"]'),
          ).toBeNull(),
        );
        const speechSection = screen
          .getByRole("heading", { name: "Speech to text" })
          .closest("section");
        expect(speechSection).not.toBeNull();
        const alert = await within(speechSection!).findByRole("alert");
        expect(alert).toHaveTextContent(
          "Could not save voice settings. Try again.",
        );
        expect(serverSettings.local_model_id).toBe("sensevoice-small");

        if (viewMode === "unavailable") {
          const refreshButton = await within(speechSection!).findByRole(
            "button",
            {
              name: "Refresh",
            },
          );
          fireEvent.click(refreshButton);
          await waitFor(() => expect(refreshPosts).toBe(1));
          await waitFor(() => expect(refreshButton).toBeEnabled());
          expect(within(speechSection!).getByRole("alert")).toHaveTextContent(
            "Could not save voice settings. Try again.",
          );
        }
      }
    }
  });

  it("coalesces overlapping Client B reads to one reconciliation GET and does not restart explicitly cancelled reads (R12 P3-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-reconcile-coalesce-cancel-p31";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    let getCount = 0;
    let delayNextGet = false;
    let resolveDelayedGet: (() => void) | undefined;
    let resolveClientAPatch: (() => void) | undefined;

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
        if (delayNextGet) {
          delayNextGet = false;
          const staleSnapshot = {
            ...serverSettings,
            custom_vocabulary: [...(serverSettings.custom_vocabulary ?? [])],
          };
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveDelayedGet = () => resolve(staleSnapshot);
          });
        }
        return serverSettings;
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        return new Promise<VoiceSettingsWire>((resolve) => {
          resolveClientAPatch = () => resolve(next);
        });
      });

    const { queryClient: clientB } = renderVoiceSettingsPage(runtime, tenant);
    expect(await screen.findByText("Base")).toBeVisible();
    const queryKey = voiceSettingsQueryKey(tenant);
    await waitFor(() =>
      expect(clientB.getQueryState(queryKey)?.fetchStatus).toBe("idle"),
    );

    const clientA = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Case A: Client B completes overlapping read #1, then starts delayed read #2,
    // Client A finishes, then read #2 settles normally -> strictly ONE reconcile GET!
    resolveClientAPatch = undefined;
    const clientAWrite1 = enqueueVoiceSettingsMutation(
      clientA,
      tenant,
      async ({ publishSettings }) => {
        const resp = await runtime.client.api.PATCH(VOICE_SETTINGS_PATH, {
          body: { custom_vocabulary: ["Base", "Alpha"] },
          params: { path: { tenantId: tenant } },
        });
        await publishSettings(resp.data!);
        return resp.data!;
      },
    );
    await waitFor(() => expect(resolveClientAPatch).toBeDefined());

    // Overlapping read #1 completes while Client A is in flight.
    await clientB.refetchQueries({ queryKey });

    // Delayed overlapping read #2 starts while Client A is still in flight.
    delayNextGet = true;
    resolveDelayedGet = undefined;
    const read2Promise = clientB.refetchQueries({ queryKey });
    await waitFor(() => expect(resolveDelayedGet).toBeDefined());
    const getCountBeforeSettle = getCount;

    // Client A completes while read #2 is still fetching.
    resolveClientAPatch!();
    await clientAWrite1;
    expect(getCount).toBe(getCountBeforeSettle);

    // Resolve read #2 -> coalesced post-read reconcile fires ONCE (NOT twice!).
    resolveDelayedGet!();
    await read2Promise;
    expect(await screen.findByText("Alpha")).toBeVisible();
    await waitFor(() =>
      expect(clientB.getQueryState(queryKey)?.fetchStatus).toBe("idle"),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(getCount - getCountBeforeSettle).toBe(1);
    expect(
      clientB.getQueryData<VoiceSettingsWire>(queryKey)?.custom_vocabulary,
    ).toEqual(["Base", "Alpha"]);
    expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0);

    // Case B1: Client B explicitly cancels delayed read #2 AFTER Client A finishes
    // -> strictly ZERO restarted GETs and fetchStatus stays "idle".
    resolveClientAPatch = undefined;
    const clientAWrite2 = enqueueVoiceSettingsMutation(
      clientA,
      tenant,
      async ({ publishSettings }) => {
        const resp = await runtime.client.api.PATCH(VOICE_SETTINGS_PATH, {
          body: { custom_vocabulary: ["Base", "Alpha", "Beta"] },
          params: { path: { tenantId: tenant } },
        });
        await publishSettings(resp.data!);
        return resp.data!;
      },
    );
    await waitFor(() => expect(resolveClientAPatch).toBeDefined());

    await clientB.refetchQueries({ queryKey });
    delayNextGet = true;
    resolveDelayedGet = undefined;
    const cancelledReadAfterWrite = clientB
      .refetchQueries({ queryKey })
      .catch(() => undefined);
    await waitFor(() => expect(resolveDelayedGet).toBeDefined());

    resolveClientAPatch!();
    await clientAWrite2;
    const getCountBeforeCancel1 = getCount;

    await clientB.cancelQueries({ queryKey });
    resolveDelayedGet!();
    await cancelledReadAfterWrite;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(getCount).toBe(getCountBeforeCancel1);
    expect(clientB.getQueryState(queryKey)?.fetchStatus).toBe("idle");
    expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0);

    // Case B2: Client B explicitly cancels delayed read #2 BEFORE Client A finishes
    // -> strictly ZERO restarted GETs when Client A later completes.
    resolveClientAPatch = undefined;
    const clientAWrite3 = enqueueVoiceSettingsMutation(
      clientA,
      tenant,
      async ({ publishSettings }) => {
        const resp = await runtime.client.api.PATCH(VOICE_SETTINGS_PATH, {
          body: { custom_vocabulary: ["Base", "Alpha", "Beta", "Gamma"] },
          params: { path: { tenantId: tenant } },
        });
        await publishSettings(resp.data!);
        return resp.data!;
      },
    );
    await waitFor(() => expect(resolveClientAPatch).toBeDefined());

    await clientB.refetchQueries({ queryKey });
    delayNextGet = true;
    resolveDelayedGet = undefined;
    const cancelledReadBeforeWrite = clientB
      .refetchQueries({ queryKey })
      .catch(() => undefined);
    await waitFor(() => expect(resolveDelayedGet).toBeDefined());
    const getCountBeforeCancel2 = getCount;

    await clientB.cancelQueries({ queryKey });
    resolveClientAPatch!();
    await clientAWrite3;
    resolveDelayedGet!();
    await cancelledReadBeforeWrite;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(getCount).toBe(getCountBeforeCancel2);
    expect(clientB.getQueryState(queryKey)?.fetchStatus).toBe("idle");
    expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0);
  });

  it("rechecks captured computer online state across speech inventory fetch, speech configure, and missing computer cache (R13 P2-1)", async () => {
    // Case A: Computer goes offline while speech inventory GET (fetchQuery) is pending -> 0 speech configure POSTs.
    {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = "tenant-r13-p21-pending-speech-get";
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
      const cachedOnlineSpeechView = makeLocalSpeechView(computerId);
      let resolveHeldVocabPatch!: () => void;
      let holdNextSpeechGet = false;
      let resolvePendingSpeechGet: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
        .on("GET", LOCAL_SPEECH_PATH, () => {
          if (holdNextSpeechGet) {
            holdNextSpeechGet = false;
            return new Promise<TeamHubLocalSpeechView>((resolve) => {
              resolvePendingSpeechGet = () => resolve(cachedOnlineSpeechView);
            });
          }
          return cachedOnlineSpeechView;
        })
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldVocabPatch = () => resolve(next);
          });
        })
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          serverSettings = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          return serverSettings;
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          if ((body as { action: string }).action === "configure") {
            speechConfigurePosts.push(body);
          }
          return { action: (body as { action: string }).action };
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      const vocabInput = await screen.findByLabelText(
        "Add personal vocabulary",
      );
      await waitFor(() =>
        expect(
          document.querySelector(
            '[data-speech-model="whisper-large-v3-turbo"]',
          ),
        ).not.toBeNull(),
      );

      // Hold vocabulary PATCH, queue language save, and invalidate speech inventory
      // so settingsMutation awaits a fresh GET /local-speech.
      fireEvent.change(vocabInput, { target: { value: "PendingGetWord" } });
      fireEvent.keyDown(vocabInput, { key: "Enter" });
      await waitFor(() => expect(resolveHeldVocabPatch).toBeDefined());

      fireEvent.click(screen.getByRole("combobox", { name: "Language" }));
      fireEvent.click(await screen.findByRole("option", { name: "English" }));

      holdNextSpeechGet = true;
      queryClient.removeQueries({
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      resolveHeldVocabPatch();
      await waitFor(() => expect(resolvePendingSpeechGet).toBeDefined());

      // While speech inventory GET is pending, Computer transitions to offline.
      runtime.seed.localComputers = [
        {
          ...template,
          computer_id: computerId,
          display_name: "Studio Mac",
          status: "offline",
        },
      ];
      await queryClient.refetchQueries({
        queryKey: localComputersQueryKey(tenant),
      });

      // Stale online speech GET resolves -> speech configure MUST NOT fire!
      resolvePendingSpeechGet!();
      await waitFor(() => expect(serverSettings.language).toBe("en"));
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      expect(speechConfigurePosts).toEqual([]);
    }

    // Case B: Computer goes offline or is removed while speech configure POST is pending -> 0 TTS configure POSTs.
    for (const mode of ["offline", "removed"] as const) {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = `tenant-r13-p21-pending-speech-cfg-${mode}`;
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
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "cloud",
        tts_engine: "local",
      });
      const cachedOnlineSpeechView = makeLocalSpeechView(computerId);
      const localTtsView: TeamHubLocalTtsView = {
        available: true,
        computer: {
          computer_id: computerId,
          display_name: "Studio Mac",
          status: "online",
        },
        config: {
          keep_loaded_seconds: 600,
          language: "auto",
          model_id: "kokoro-v1.0-int8",
          response_format: "wav",
          speed: 1,
          use_gpu: false,
          voice: "af_heart",
        },
        models: [
          {
            active: false,
            default_voice: "af_heart",
            disk_size_bytes: 135_251_465,
            engine: "onnxruntime",
            gpu_supported: false,
            id: "kokoro-v1.0-int8",
            language_count: 2,
            languages: ["zh", "en"],
            license: "Apache-2.0",
            license_url: "https://www.apache.org/licenses/LICENSE-2.0",
            name: "Kokoro v1.0 INT8",
            opt_in_only: false,
            ram_estimate_bytes: 1_342_177_280,
            sample_rate: 24_000,
            state: "idle",
            streaming: false,
            supports_clone: false,
            voice_count: 20,
            voices: [
              {
                gender: "female",
                id: "af_heart",
                language: "en",
                name: "Heart",
              },
            ],
            vram_estimate_bytes: 0,
          },
        ],
        observed_at: "2026-12-01T12:00:00Z",
        runtime: {
          active_model: "kokoro-v1.0-int8",
          active_sessions: 0,
          default_voice: "af_heart",
          effective_device: "cpu",
          engine: "onnxruntime",
          keep_loaded_seconds: 600,
          ram_used_bytes: 390_000_000,
          requested_device: "cpu",
          running: true,
          state: "loaded",
          vram_used_bytes: 0,
        },
        viewer_is_owner: true,
      };
      let resolveSpeechConfigure: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];
      const ttsConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            speech_provider: "cloud",
          }),
        )
        .on("GET", LOCAL_SPEECH_PATH, () => cachedOnlineSpeechView)
        .on("GET", LOCAL_TTS_PATH, () => localTtsView)
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          serverSettings = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          return serverSettings;
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") {
            speechConfigurePosts.push(body);
            return new Promise<Response>((resolve) => {
              resolveSpeechConfigure = () =>
                resolve(
                  Response.json(
                    { action, computer_id: computerId },
                    { status: 202 },
                  ),
                );
            });
          }
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        })
        .on("POST", LOCAL_TTS_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") {
            ttsConfigurePosts.push(body);
          }
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      const localTab = await screen.findByRole("tab", { name: /Local/u });
      fireEvent.click(localTab);

      const speakingRegion = await screen.findByRole("region", {
        name: "Text to speech",
      });
      const kokoroRadio = await within(speakingRegion).findByRole("radio");
      fireEvent.click(kokoroRadio);

      await waitFor(() => expect(resolveSpeechConfigure).toBeDefined());
      expect(speechConfigurePosts).toHaveLength(1);

      // While speech configure POST is pending, Computer goes offline or is removed.
      runtime.seed.localComputers =
        mode === "offline"
          ? [
              {
                ...template,
                computer_id: computerId,
                display_name: "Studio Mac",
                status: "offline",
              },
            ]
          : [];
      await queryClient.refetchQueries({
        queryKey: localComputersQueryKey(tenant),
      });

      resolveSpeechConfigure!();
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      expect(ttsConfigurePosts).toEqual([]);
    }

    // Case C: Missing/evicted computer-list cache entry MUST NOT fall back to true -> 0 configure POSTs.
    {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = "tenant-r13-p21-evicted-computers-cache";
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
      const cachedOnlineSpeechView = makeLocalSpeechView(computerId);
      let resolveHeldVocabPatch!: () => void;
      const speechConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
        .on("GET", LOCAL_SPEECH_PATH, () => cachedOnlineSpeechView)
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldVocabPatch = () => resolve(next);
          });
        })
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          serverSettings = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          return serverSettings;
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          if ((body as { action: string }).action === "configure") {
            speechConfigurePosts.push(body);
          }
          return { action: (body as { action: string }).action };
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      const vocabInput = await screen.findByLabelText(
        "Add personal vocabulary",
      );
      await waitFor(() =>
        expect(
          document.querySelector(
            '[data-speech-model="whisper-large-v3-turbo"]',
          ),
        ).not.toBeNull(),
      );

      fireEvent.change(vocabInput, { target: { value: "EvictedCacheWord" } });
      fireEvent.keyDown(vocabInput, { key: "Enter" });
      await waitFor(() => expect(resolveHeldVocabPatch).toBeDefined());

      fireEvent.click(screen.getByRole("combobox", { name: "Language" }));
      fireEvent.click(await screen.findByRole("option", { name: "English" }));

      // Evict the localComputers query cache entry and ensure it stays absent.
      const listComputersSpy = vi
        .spyOn(runtime.client, "listTenantLocalComputers")
        .mockReturnValue(new Promise(() => undefined));
      queryClient.removeQueries({
        exact: true,
        queryKey: localComputersQueryKey(tenant),
      });
      expect(
        queryClient.getQueryData(localComputersQueryKey(tenant)),
      ).toBeUndefined();

      resolveHeldVocabPatch();
      await waitFor(() => expect(serverSettings.language).toBe("en"));
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      expect(
        queryClient.getQueryData(localComputersQueryKey(tenant)),
      ).toBeUndefined();
      expect(speechConfigurePosts).toEqual([]);
      listComputersSpy.mockRestore();
    }
  });

  it("keeps refresh errors separate from cleanup errors and clears refresh errors on subsequent Refresh 200 (R13 P3-1)", async () => {
    // Case A: Cleanup PUT 503 -> Refresh 503 (does NOT overwrite cleanup error) -> Refresh 200 (clears refresh error, preserves cleanup error).
    {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = "tenant-r13-p31-cleanup-and-refresh";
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
      const serverSettings = makeVoiceSettings({
        local_computer_id: computerId,
        local_model_id: "sensevoice-small",
        speech_provider: "local",
      });
      const baseView = makeLocalSpeechView(computerId);
      let removed = false;
      let refreshAttempt = 0;

      const unavailableView = (): TeamHubLocalSpeechView => ({
        ...baseView,
        available: false,
        models: [],
        reason: { code: "TOOL_NOT_INSTALLED", detail: "Missing" },
      });

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
        .on("GET", LOCAL_SPEECH_PATH, () =>
          removed
            ? unavailableView()
            : {
                ...baseView,
                models: [
                  {
                    active: true,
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
              },
        )
        .on("POST", LOCAL_SPEECH_PATH, () => {
          refreshAttempt += 1;
          if (refreshAttempt === 1) {
            return teamHubErrorResponse(
              503,
              "LOCAL_SPEECH_SERVICE_UNAVAILABLE",
              "Refresh outage",
            );
          }
          return unavailableView();
        })
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, () =>
          teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Cleanup outage"),
        )
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const payload = body as { action: string };
          if (payload.action === "remove") {
            removed = true;
          }
          return Response.json(
            { action: payload.action, computer_id: computerId },
            { status: 202 },
          );
        });

      renderVoiceSettingsPage(runtime, tenant);
      const senseRow = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          '[data-speech-model="sensevoice-small"]',
        );
        expect(el).not.toBeNull();
        return el!;
      });

      fireEvent.click(
        within(senseRow).getByRole("button", { name: /^Delete /u }),
      );
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", {
          name: "Delete",
        }),
      );

      await waitFor(() =>
        expect(
          document.querySelector('[data-speech-model="sensevoice-small"]'),
        ).toBeNull(),
      );
      const speechSection = screen
        .getByRole("heading", { name: "Speech to text" })
        .closest("section")!;
      expect(await within(speechSection).findByRole("alert")).toHaveTextContent(
        "Could not save voice settings. Try again.",
      );

      // Refresh #1 fails with 503 -> cleanup error MUST stay visible alongside refresh error.
      const refreshButton = within(speechSection).getByRole("button", {
        name: "Refresh",
      });
      fireEvent.click(refreshButton);
      await waitFor(() => expect(refreshAttempt).toBe(1));
      await waitFor(() =>
        expect(within(speechSection).getAllByRole("alert")).toHaveLength(2),
      );
      const twoAlertTexts = within(speechSection)
        .getAllByRole("alert")
        .map((node) => node.textContent);
      expect(twoAlertTexts).toContain(
        "Could not save voice settings. Try again.",
      );
      expect(twoAlertTexts).toContain(
        "Local speech management is temporarily unavailable. Try again.",
      );

      // Refresh #2 succeeds with 200 -> refresh error cleared, cleanup error preserved!
      fireEvent.click(refreshButton);
      await waitFor(() => expect(refreshAttempt).toBe(2));
      await waitFor(() => expect(refreshButton).toBeEnabled());
      await waitFor(() =>
        expect(within(speechSection).getAllByRole("alert")).toHaveLength(1),
      );
      expect(within(speechSection).getByRole("alert")).toHaveTextContent(
        "Could not save voice settings. Try again.",
      );
    }

    // Case B: Initially unavailable -> Refresh 503 -> Refresh 200 (available with model) -> 0 residual alerts!
    {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = "tenant-r13-p31-unavailable-then-recovered";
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
      const serverSettings = makeVoiceSettings({
        local_computer_id: computerId,
        speech_provider: "local",
      });
      const baseView = makeLocalSpeechView(computerId);
      let available = false;
      let refreshAttempt = 0;

      const unavailableView = (): TeamHubLocalSpeechView => ({
        ...baseView,
        available: false,
        models: [],
        reason: { code: "TOOL_NOT_INSTALLED", detail: "Missing" },
      });

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
        .on("GET", LOCAL_SPEECH_PATH, () =>
          available ? baseView : unavailableView(),
        )
        .on("POST", LOCAL_SPEECH_PATH, () => {
          refreshAttempt += 1;
          if (refreshAttempt === 1) {
            return teamHubErrorResponse(
              503,
              "LOCAL_SPEECH_SERVICE_UNAVAILABLE",
              "Refresh outage",
            );
          }
          available = true;
          return baseView;
        })
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings);

      renderVoiceSettingsPage(runtime, tenant);
      const speechSection = (
        await screen.findByRole("heading", { name: "Speech to text" })
      ).closest("section")!;
      const refreshButton = await within(speechSection).findByRole("button", {
        name: "Refresh",
      });

      // Refresh #1 fails with 503 -> refresh alert visible.
      fireEvent.click(refreshButton);
      await waitFor(() => expect(refreshAttempt).toBe(1));
      expect(await within(speechSection).findByRole("alert")).toHaveTextContent(
        "Local speech management is temporarily unavailable. Try again.",
      );

      // Refresh #2 succeeds with 200 and inventory becomes available -> 0 residual alerts!
      fireEvent.click(refreshButton);
      await waitFor(() => expect(refreshAttempt).toBe(2));
      await waitFor(() =>
        expect(
          document.querySelector(
            '[data-speech-model="whisper-large-v3-turbo"]',
          ),
        ).not.toBeNull(),
      );
      expect(within(speechSection).queryAllByRole("alert")).toEqual([]);
    }
  });

  it("reconciles owed Client B update when delayed overlapping read rejects with HTTP 503 while still suppressing cancelQueries restarts (R13 P3-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = "tenant-r13-p32-error-reconcile-and-cancel";
    let serverSettings = makeVoiceSettings({
      custom_vocabulary: ["Base"],
      speech_provider: "cloud",
    });
    let getCount = 0;
    let failNextGetWith503Deferred = false;
    let rejectDelayedGet503: (() => void) | undefined;
    let resolveDelayedGetOk: (() => void) | undefined;
    let delayNextGetOk = false;
    let resolveClientAPatch: (() => void) | undefined;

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
        if (failNextGetWith503Deferred) {
          failNextGetWith503Deferred = false;
          return new Promise<Response>((resolve) => {
            rejectDelayedGet503 = () =>
              resolve(
                teamHubErrorResponse(
                  503,
                  "SERVICE_UNAVAILABLE",
                  "Temporary read outage",
                ),
              );
          });
        }
        if (delayNextGetOk) {
          delayNextGetOk = false;
          const staleSnapshot = {
            ...serverSettings,
            custom_vocabulary: [...(serverSettings.custom_vocabulary ?? [])],
          };
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveDelayedGetOk = () => resolve(staleSnapshot);
          });
        }
        return serverSettings;
      })
      .on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
        const next = {
          ...serverSettings,
          ...(body as Partial<VoiceSettingsWire>),
        };
        serverSettings = next;
        return new Promise<VoiceSettingsWire>((resolve) => {
          resolveClientAPatch = () => resolve(next);
        });
      });

    const { queryClient: clientB } = renderVoiceSettingsPage(runtime, tenant);
    expect(await screen.findByText("Base")).toBeVisible();
    const queryKey = voiceSettingsQueryKey(tenant);
    await waitFor(() =>
      expect(clientB.getQueryState(queryKey)?.fetchStatus).toBe("idle"),
    );

    const clientA = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Case A: Client A holds PATCH -> Client B completes overlapping read 1 ->
    // Client B starts delayed read 2 -> Client A commits ["Base", "Alpha"] ->
    // Read 2 settles with genuine HTTP 503 -> strictly 1 owed reconciliation GET runs and renders "Alpha"!
    resolveClientAPatch = undefined;
    const clientAWrite1 = enqueueVoiceSettingsMutation(
      clientA,
      tenant,
      async ({ publishSettings }) => {
        const resp = await runtime.client.api.PATCH(VOICE_SETTINGS_PATH, {
          body: { custom_vocabulary: ["Base", "Alpha"] },
          params: { path: { tenantId: tenant } },
        });
        await publishSettings(resp.data!);
        return resp.data!;
      },
    );
    await waitFor(() => expect(resolveClientAPatch).toBeDefined());

    await clientB.refetchQueries({ queryKey });

    failNextGetWith503Deferred = true;
    rejectDelayedGet503 = undefined;
    const failingRead2 = clientB
      .refetchQueries({ queryKey })
      .catch(() => undefined);
    await waitFor(() => expect(rejectDelayedGet503).toBeDefined());
    const getCountBefore503 = getCount;

    resolveClientAPatch!();
    await clientAWrite1;
    expect(getCount).toBe(getCountBefore503);

    rejectDelayedGet503!();
    await failingRead2;

    expect(await screen.findByText("Alpha")).toBeVisible();
    await waitFor(() =>
      expect(clientB.getQueryState(queryKey)?.fetchStatus).toBe("idle"),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(getCount - getCountBefore503).toBe(1);
    expect(
      clientB.getQueryData<VoiceSettingsWire>(queryKey)?.custom_vocabulary,
    ).toEqual(["Base", "Alpha"]);
    expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0);

    // Case B: Explicit cancelQueries (both default revert: true and revert: false)
    // on delayed read 2 AFTER Client A commits MUST STILL trigger strictly 0 restarted GETs!
    for (const revert of [true, false]) {
      resolveClientAPatch = undefined;
      const nextWord = revert ? "Beta" : "Gamma";
      const nextVocab = [...(serverSettings.custom_vocabulary ?? []), nextWord];
      const clientAWrite = enqueueVoiceSettingsMutation(
        clientA,
        tenant,
        async ({ publishSettings }) => {
          const resp = await runtime.client.api.PATCH(VOICE_SETTINGS_PATH, {
            body: { custom_vocabulary: nextVocab },
            params: { path: { tenantId: tenant } },
          });
          await publishSettings(resp.data!);
          return resp.data!;
        },
      );
      await waitFor(() => expect(resolveClientAPatch).toBeDefined());

      await clientB.refetchQueries({ queryKey });
      delayNextGetOk = true;
      resolveDelayedGetOk = undefined;
      const cancelledRead = clientB
        .refetchQueries({ queryKey })
        .catch(() => undefined);
      await waitFor(() => expect(resolveDelayedGetOk).toBeDefined());

      resolveClientAPatch!();
      await clientAWrite;
      const getCountBeforeCancel = getCount;

      await clientB.cancelQueries({ queryKey }, { revert });
      resolveDelayedGetOk!();
      await cancelledRead;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(getCount).toBe(getCountBeforeCancel);
      expect(clientB.getQueryState(queryKey)?.fetchStatus).toBe("idle");
      expect(getVoiceSettingsCoordinatorCountForTests()).toBe(0);
    }
  });

  it("blocks TTS and speech configure when newer speech or TTS inventory reports offline while invalidated computer list is still pending, while allowing online and newer-computer-list controls (R14 P2-1)", async () => {
    const makeLocalTtsFixture = (
      computerId: string,
      status: "offline" | "online" = "online",
    ): TeamHubLocalTtsView => ({
      available: true,
      computer: {
        computer_id: computerId,
        display_name: "Studio Mac",
        status,
      },
      config: {
        keep_loaded_seconds: 600,
        language: "auto",
        model_id: "kokoro-v1.0-int8",
        response_format: "wav",
        speed: 1,
        use_gpu: false,
        voice: "af_heart",
      },
      models: [
        {
          active: false,
          default_voice: "af_heart",
          disk_size_bytes: 135_251_465,
          engine: "onnxruntime",
          gpu_supported: false,
          id: "kokoro-v1.0-int8",
          language_count: 2,
          languages: ["zh", "en"],
          license: "Apache-2.0",
          license_url: "https://www.apache.org/licenses/LICENSE-2.0",
          name: "Kokoro v1.0 INT8",
          opt_in_only: false,
          ram_estimate_bytes: 1_342_177_280,
          sample_rate: 24_000,
          state: "idle",
          streaming: false,
          supports_clone: false,
          voice_count: 20,
          voices: [
            {
              gender: "female",
              id: "af_heart",
              language: "en",
              name: "Heart",
            },
          ],
          vram_estimate_bytes: 0,
        },
      ],
      observed_at: "2026-12-01T12:00:00Z",
      runtime: {
        active_model: "kokoro-v1.0-int8",
        active_sessions: 0,
        default_voice: "af_heart",
        effective_device: "cpu",
        engine: "onnxruntime",
        keep_loaded_seconds: 600,
        ram_used_bytes: 390_000_000,
        requested_device: "cpu",
        running: true,
        state: "loaded",
        vram_used_bytes: 0,
      },
      viewer_is_owner: true,
    });

    // Variant 1: Held settings PUT + invalidated pending computer list (cached online) +
    // newer speech & TTS inventories resolving offline -> 0 speech configure & 0 TTS configure POSTs.
    {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = "tenant-r14-p21-held-put-offline-inv";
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
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "cloud",
        tts_engine: "local",
      });
      let speechStatus: "offline" | "online" = "online";
      let ttsStatus: "offline" | "online" = "online";
      let resolveHeldPut: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];
      const ttsConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            speech_provider: "cloud",
          }),
        )
        .on("GET", LOCAL_SPEECH_PATH, () => ({
          ...makeLocalSpeechView(computerId),
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: speechStatus,
          },
        }))
        .on("GET", LOCAL_TTS_PATH, () =>
          makeLocalTtsFixture(computerId, ttsStatus),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldPut = () => resolve(next);
          });
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") speechConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        })
        .on("POST", LOCAL_TTS_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") ttsConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      fireEvent.click(await screen.findByRole("tab", { name: /Local/u }));
      const speakingRegion = await screen.findByRole("region", {
        name: "Text to speech",
      });
      fireEvent.click(await within(speakingRegion).findByRole("radio"));
      await waitFor(() => expect(resolveHeldPut).toBeDefined());

      // Match event-sync.tsx: invalidate computer list (keep refetch pending with cached "online")
      // while speech and TTS inventories resolve with newer "offline" timestamps.
      const listComputersSpy = vi
        .spyOn(runtime.client, "listTenantLocalComputers")
        .mockReturnValue(new Promise(() => undefined));
      await new Promise((resolve) => setTimeout(resolve, 10));
      void queryClient.invalidateQueries({
        queryKey: localComputersQueryKey(tenant),
      });
      speechStatus = "offline";
      ttsStatus = "offline";
      await Promise.all([
        queryClient.refetchQueries({
          queryKey: localSpeechQueryKey(tenant, computerId),
        }),
        queryClient.refetchQueries({
          queryKey: localTtsQueryKey(tenant, computerId),
        }),
      ]);

      resolveHeldPut!();
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      expect(speechConfigurePosts).toEqual([]);
      expect(ttsConfigurePosts).toEqual([]);
      listComputersSpy.mockRestore();
    }

    // Variant 2: Held speech configure POST + invalidated pending computer list (cached online) +
    // newer offline inventory (tested for both TTS-only offline and speech-only offline) -> 0 TTS configure POSTs.
    for (const offlineSource of ["tts", "speech"] as const) {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = `tenant-r14-p21-held-speech-cfg-${offlineSource}`;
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
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "cloud",
        tts_engine: "local",
      });
      let speechStatus: "offline" | "online" = "online";
      let ttsStatus: "offline" | "online" = "online";
      let resolveSpeechConfigure: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];
      const ttsConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            speech_provider: "cloud",
          }),
        )
        .on("GET", LOCAL_SPEECH_PATH, () => ({
          ...makeLocalSpeechView(computerId),
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: speechStatus,
          },
        }))
        .on("GET", LOCAL_TTS_PATH, () =>
          makeLocalTtsFixture(computerId, ttsStatus),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          serverSettings = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          return serverSettings;
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") {
            speechConfigurePosts.push(body);
            return new Promise<Response>((resolve) => {
              resolveSpeechConfigure = () =>
                resolve(
                  Response.json(
                    { action, computer_id: computerId },
                    { status: 202 },
                  ),
                );
            });
          }
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        })
        .on("POST", LOCAL_TTS_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") ttsConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      fireEvent.click(await screen.findByRole("tab", { name: /Local/u }));
      const speakingRegion = await screen.findByRole("region", {
        name: "Text to speech",
      });
      fireEvent.click(await within(speakingRegion).findByRole("radio"));
      await waitFor(() => expect(resolveSpeechConfigure).toBeDefined());
      expect(speechConfigurePosts).toHaveLength(1);

      const listComputersSpy = vi
        .spyOn(runtime.client, "listTenantLocalComputers")
        .mockReturnValue(new Promise(() => undefined));
      await new Promise((resolve) => setTimeout(resolve, 10));
      void queryClient.invalidateQueries({
        queryKey: localComputersQueryKey(tenant),
      });
      if (offlineSource === "tts") {
        ttsStatus = "offline";
        await queryClient.refetchQueries({
          queryKey: localTtsQueryKey(tenant, computerId),
        });
      } else {
        speechStatus = "offline";
        await queryClient.refetchQueries({
          queryKey: localSpeechQueryKey(tenant, computerId),
        });
      }

      resolveSpeechConfigure!();
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      expect(ttsConfigurePosts).toEqual([]);
      listComputersSpy.mockRestore();
    }

    // Variant 3: Online controls (a) online inventories AND (b) older offline TTS inventory
    // superseded by a strictly newer online computer-list refresh -> 1 TTS configure POST each!
    for (const controlMode of [
      "online-inventories",
      "older-offline-superseded",
    ] as const) {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = `tenant-r14-p21-control-${controlMode}`;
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
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "cloud",
        tts_engine: "local",
      });
      let resolveSpeechConfigure: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];
      const ttsConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            speech_provider: "cloud",
          }),
        )
        .on("GET", LOCAL_SPEECH_PATH, () => makeLocalSpeechView(computerId))
        .on("GET", LOCAL_TTS_PATH, () =>
          makeLocalTtsFixture(computerId, "online"),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          serverSettings = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          return serverSettings;
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") {
            speechConfigurePosts.push(body);
            return new Promise<Response>((resolve) => {
              resolveSpeechConfigure = () =>
                resolve(
                  Response.json(
                    { action, computer_id: computerId },
                    { status: 202 },
                  ),
                );
            });
          }
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        })
        .on("POST", LOCAL_TTS_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") ttsConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      fireEvent.click(await screen.findByRole("tab", { name: /Local/u }));
      const speakingRegion = await screen.findByRole("region", {
        name: "Text to speech",
      });
      fireEvent.click(await within(speakingRegion).findByRole("radio"));
      await waitFor(() => expect(resolveSpeechConfigure).toBeDefined());

      if (controlMode === "older-offline-superseded") {
        // Seed an older offline TTS cache snapshot, then advance time and
        // refresh localComputers online so computersUpdatedAt > ttsUpdatedAt.
        queryClient.setQueryData(
          localTtsQueryKey(tenant, computerId),
          makeLocalTtsFixture(computerId, "offline"),
          { updatedAt: Date.now() - 5_000 },
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
        await queryClient.refetchQueries({
          queryKey: localComputersQueryKey(tenant),
        });
      }

      resolveSpeechConfigure!();
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      expect(speechConfigurePosts).toHaveLength(1);
      expect(ttsConfigurePosts).toHaveLength(1);
    }
  });

  it("dispatches both speech and TTS configure when a strictly newer online computer-list refresh supersedes an older offline speech inventory (R15 P2-1)", async () => {
    const makeLocalTtsFixture = (
      computerId: string,
      status: "offline" | "online" = "online",
    ): TeamHubLocalTtsView => ({
      available: true,
      computer: {
        computer_id: computerId,
        display_name: "Studio Mac",
        status,
      },
      config: {
        keep_loaded_seconds: 600,
        language: "auto",
        model_id: "kokoro-v1.0-int8",
        response_format: "wav",
        speed: 1,
        use_gpu: false,
        voice: "af_heart",
      },
      models: [
        {
          active: false,
          default_voice: "af_heart",
          disk_size_bytes: 135_251_465,
          engine: "onnxruntime",
          gpu_supported: false,
          id: "kokoro-v1.0-int8",
          language_count: 2,
          languages: ["zh", "en"],
          license: "Apache-2.0",
          license_url: "https://www.apache.org/licenses/LICENSE-2.0",
          name: "Kokoro v1.0 INT8",
          opt_in_only: false,
          ram_estimate_bytes: 1_342_177_280,
          sample_rate: 24_000,
          state: "idle",
          streaming: false,
          supports_clone: false,
          voice_count: 20,
          voices: [
            {
              gender: "female",
              id: "af_heart",
              language: "en",
              name: "Heart",
            },
          ],
          vram_estimate_bytes: 0,
        },
      ],
      observed_at: "2026-12-01T12:00:00Z",
      runtime: {
        active_model: "kokoro-v1.0-int8",
        active_sessions: 0,
        default_voice: "af_heart",
        effective_device: "cpu",
        engine: "onnxruntime",
        keep_loaded_seconds: 600,
        ram_used_bytes: 390_000_000,
        requested_device: "cpu",
        running: true,
        state: "loaded",
        vram_used_bytes: 0,
      },
      viewer_is_owner: true,
    });

    for (const offlineScope of ["speech-only", "speech-and-tts"] as const) {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = `tenant-r15-p21-${offlineScope}`;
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
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "cloud",
        tts_engine: "local",
      });
      let speechStatus: "offline" | "online" = "online";
      let ttsStatus: "offline" | "online" = "online";
      let resolveHeldPut: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];
      const ttsConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            speech_provider: "cloud",
          }),
        )
        .on("GET", LOCAL_SPEECH_PATH, () => ({
          ...makeLocalSpeechView(computerId),
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: speechStatus,
          },
        }))
        .on("GET", LOCAL_TTS_PATH, () =>
          makeLocalTtsFixture(computerId, ttsStatus),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldPut = () => resolve(next);
          });
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") speechConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        })
        .on("POST", LOCAL_TTS_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") ttsConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      fireEvent.click(await screen.findByRole("tab", { name: /Local/u }));
      const speakingRegion = await screen.findByRole("region", {
        name: "Text to speech",
      });
      fireEvent.click(await within(speakingRegion).findByRole("radio"));
      await waitFor(() => expect(resolveHeldPut).toBeDefined());

      // Refresh speech (and optionally TTS) inventory to offline.
      speechStatus = "offline";
      await queryClient.refetchQueries({
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      if (offlineScope === "speech-and-tts") {
        ttsStatus = "offline";
        await queryClient.refetchQueries({
          queryKey: localTtsQueryKey(tenant, computerId),
        });
      }

      // Complete a strictly newer computer-list refresh confirming "online".
      await new Promise((resolve) => setTimeout(resolve, 10));
      await queryClient.refetchQueries({
        queryKey: localComputersQueryKey(tenant),
      });

      // Release PUT -> BOTH speech configure (1/1) AND TTS configure (1/1) MUST fire!
      resolveHeldPut!();
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      expect(speechConfigurePosts).toHaveLength(1);
      expect(ttsConfigurePosts).toHaveLength(1);
    }
  });

  it("allows invalidated or errored offline speech inventory to recover via fetchQuery before dispatching speech and TTS configure (R15 P2-2)", async () => {
    const makeLocalTtsFixture = (
      computerId: string,
      status: "offline" | "online" = "online",
    ): TeamHubLocalTtsView => ({
      available: true,
      computer: {
        computer_id: computerId,
        display_name: "Studio Mac",
        status,
      },
      config: {
        keep_loaded_seconds: 600,
        language: "auto",
        model_id: "kokoro-v1.0-int8",
        response_format: "wav",
        speed: 1,
        use_gpu: false,
        voice: "af_heart",
      },
      models: [
        {
          active: false,
          default_voice: "af_heart",
          disk_size_bytes: 135_251_465,
          engine: "onnxruntime",
          gpu_supported: false,
          id: "kokoro-v1.0-int8",
          language_count: 2,
          languages: ["zh", "en"],
          license: "Apache-2.0",
          license_url: "https://www.apache.org/licenses/LICENSE-2.0",
          name: "Kokoro v1.0 INT8",
          opt_in_only: false,
          ram_estimate_bytes: 1_342_177_280,
          sample_rate: 24_000,
          state: "idle",
          streaming: false,
          supports_clone: false,
          voice_count: 20,
          voices: [
            {
              gender: "female",
              id: "af_heart",
              language: "en",
              name: "Heart",
            },
          ],
          vram_estimate_bytes: 0,
        },
      ],
      observed_at: "2026-12-01T12:00:00Z",
      runtime: {
        active_model: "kokoro-v1.0-int8",
        active_sessions: 0,
        default_voice: "af_heart",
        effective_device: "cpu",
        engine: "onnxruntime",
        keep_loaded_seconds: 600,
        ram_used_bytes: 390_000_000,
        requested_device: "cpu",
        running: true,
        state: "loaded",
        vram_used_bytes: 0,
      },
      viewer_is_owner: true,
    });

    // Variant A: Cloud -> Local TTS switch with invalidated offline speech inventory + held recovery GET.
    {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = "tenant-r15-p22-invalidated-speech-recovery";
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
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "cloud",
        tts_engine: "local",
      });
      let speechStatus: "offline" | "online" = "online";
      let holdNextSpeechGet = false;
      let resolvePendingSpeechGet: (() => void) | undefined;
      let resolveHeldPut: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];
      const ttsConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            speech_provider: "cloud",
          }),
        )
        .on("GET", LOCAL_SPEECH_PATH, () => {
          if (holdNextSpeechGet) {
            holdNextSpeechGet = false;
            return new Promise<TeamHubLocalSpeechView>((resolve) => {
              resolvePendingSpeechGet = () =>
                resolve({
                  ...makeLocalSpeechView(computerId),
                  computer: {
                    computer_id: computerId,
                    display_name: "Studio Mac",
                    status: "online",
                  },
                });
            });
          }
          return {
            ...makeLocalSpeechView(computerId),
            computer: {
              computer_id: computerId,
              display_name: "Studio Mac",
              status: speechStatus,
            },
          };
        })
        .on("GET", LOCAL_TTS_PATH, () =>
          makeLocalTtsFixture(computerId, "online"),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldPut = () => resolve(next);
          });
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") speechConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        })
        .on("POST", LOCAL_TTS_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") ttsConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      fireEvent.click(await screen.findByRole("tab", { name: /Local/u }));
      const speakingRegion = await screen.findByRole("region", {
        name: "Text to speech",
      });
      fireEvent.click(await within(speakingRegion).findByRole("radio"));
      await waitFor(() => expect(resolveHeldPut).toBeDefined());

      // Refresh speech inventory offline, then invalidate & hold the next speech GET.
      speechStatus = "offline";
      await queryClient.refetchQueries({
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      holdNextSpeechGet = true;
      void queryClient.invalidateQueries({
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      await waitFor(() => expect(resolvePendingSpeechGet).toBeDefined());

      // Release PUT -> FIFO MUST wait for pending speech GET instead of draining early!
      resolveHeldPut!();
      let fifoDrained = false;
      const drainPromise = enqueueVoiceSettingsMutation(
        queryClient,
        tenant,
        async () => {
          fifoDrained = true;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(fifoDrained).toBe(false);

      // Resolve speech GET online -> BOTH speech configure (1/1) AND TTS configure (1/1) dispatch!
      resolvePendingSpeechGet!();
      await drainPromise;
      expect(speechConfigurePosts).toHaveLength(1);
      expect(ttsConfigurePosts).toHaveLength(1);
    }

    // Variant B: Failed speech inventory refetch (503) followed by healthy online endpoint.
    {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = "tenant-r15-p22-errored-speech-recovery";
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
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "cloud",
        tts_engine: "local",
      });
      let speechMode: "error" | "offline" | "online" = "online";
      let resolveHeldPut: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];
      const ttsConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            speech_provider: "cloud",
          }),
        )
        .on("GET", LOCAL_SPEECH_PATH, () => {
          if (speechMode === "error") {
            return teamHubErrorResponse(
              503,
              "SERVICE_UNAVAILABLE",
              "Speech inventory error",
            );
          }
          return {
            ...makeLocalSpeechView(computerId),
            computer: {
              computer_id: computerId,
              display_name: "Studio Mac",
              status: speechMode,
            },
          };
        })
        .on("GET", LOCAL_TTS_PATH, () =>
          makeLocalTtsFixture(computerId, "online"),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldPut = () => resolve(next);
          });
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") speechConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        })
        .on("POST", LOCAL_TTS_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") ttsConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      fireEvent.click(await screen.findByRole("tab", { name: /Local/u }));
      const speakingRegion = await screen.findByRole("region", {
        name: "Text to speech",
      });
      fireEvent.click(await within(speakingRegion).findByRole("radio"));
      await waitFor(() => expect(resolveHeldPut).toBeDefined());

      speechMode = "offline";
      await queryClient.refetchQueries({
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      speechMode = "error";
      await queryClient
        .refetchQueries({
          queryKey: localSpeechQueryKey(tenant, computerId),
        })
        .catch(() => undefined);
      expect(
        queryClient.getQueryState(localSpeechQueryKey(tenant, computerId))
          ?.status,
      ).toBe("error");

      // Endpoint recovers online before PUT completes.
      speechMode = "online";
      resolveHeldPut!();
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      expect(speechConfigurePosts).toHaveLength(1);
      expect(ttsConfigurePosts).toHaveLength(1);
    }

    // Variant C: Local-mode English language save with invalidated offline speech inventory + held recovery GET.
    {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = "tenant-r15-p22-language-save-recovery";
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
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "local",
      });
      let speechStatus: "offline" | "online" = "online";
      let holdNextSpeechGet = false;
      let resolvePendingSpeechGet: (() => void) | undefined;
      let resolveHeldPut: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () => makeVoicePolicy())
        .on("GET", LOCAL_SPEECH_PATH, () => {
          if (holdNextSpeechGet) {
            holdNextSpeechGet = false;
            return new Promise<TeamHubLocalSpeechView>((resolve) => {
              resolvePendingSpeechGet = () =>
                resolve({
                  ...makeLocalSpeechView(computerId),
                  computer: {
                    computer_id: computerId,
                    display_name: "Studio Mac",
                    status: "online",
                  },
                });
            });
          }
          return {
            ...makeLocalSpeechView(computerId),
            computer: {
              computer_id: computerId,
              display_name: "Studio Mac",
              status: speechStatus,
            },
          };
        })
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldPut = () => resolve(next);
          });
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") speechConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient } = renderVoiceSettingsPage(runtime, tenant);
      await waitFor(() =>
        expect(
          document.querySelector(
            '[data-speech-model="whisper-large-v3-turbo"]',
          ),
        ).not.toBeNull(),
      );

      fireEvent.click(screen.getByRole("combobox", { name: "Language" }));
      fireEvent.click(await screen.findByRole("option", { name: "English" }));
      await waitFor(() => expect(resolveHeldPut).toBeDefined());

      speechStatus = "offline";
      await queryClient.refetchQueries({
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      holdNextSpeechGet = true;
      void queryClient.invalidateQueries({
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      await waitFor(() => expect(resolvePendingSpeechGet).toBeDefined());

      resolveHeldPut!();
      let fifoDrained = false;
      const drainPromise = enqueueVoiceSettingsMutation(
        queryClient,
        tenant,
        async () => {
          fifoDrained = true;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(fifoDrained).toBe(false);

      resolvePendingSpeechGet!();
      await drainPromise;
      expect(serverSettings.language).toBe("en");
      expect(speechConfigurePosts).toHaveLength(1);
    }
  });

  it("preserves captured speech freshness precedence when speech cache is evicted during speech configure (R16 P2-1)", async () => {
    const makeLocalTtsFixture = (
      computerId: string,
      status: "offline" | "online" = "online",
    ): TeamHubLocalTtsView => ({
      available: true,
      computer: {
        computer_id: computerId,
        display_name: "Studio Mac",
        status,
      },
      config: {
        keep_loaded_seconds: 600,
        language: "auto",
        model_id: "kokoro-v1.0-int8",
        response_format: "wav",
        speed: 1,
        use_gpu: false,
        voice: "af_heart",
      },
      models: [
        {
          active: false,
          default_voice: "af_heart",
          disk_size_bytes: 135_251_465,
          engine: "onnxruntime",
          gpu_supported: false,
          id: "kokoro-v1.0-int8",
          language_count: 2,
          languages: ["zh", "en"],
          license: "Apache-2.0",
          license_url: "https://www.apache.org/licenses/LICENSE-2.0",
          name: "Kokoro v1.0 INT8",
          opt_in_only: false,
          ram_estimate_bytes: 1_342_177_280,
          sample_rate: 24_000,
          state: "idle",
          streaming: false,
          supports_clone: false,
          voice_count: 20,
          voices: [
            {
              gender: "female",
              id: "af_heart",
              language: "en",
              name: "Heart",
            },
          ],
          vram_estimate_bytes: 0,
        },
      ],
      observed_at: "2026-12-01T12:00:00Z",
      runtime: {
        active_model: "kokoro-v1.0-int8",
        active_sessions: 0,
        default_voice: "af_heart",
        effective_device: "cpu",
        engine: "onnxruntime",
        keep_loaded_seconds: 600,
        ram_used_bytes: 390_000_000,
        requested_device: "cpu",
        running: true,
        state: "loaded",
        vram_used_bytes: 0,
      },
      viewer_is_owner: true,
    });

    // Cases 1-3: Older offline speech snapshot superseded by strictly newer online computer list,
    // then speech cache (and optionally TTS cache) is evicted during pending speech configure -> 1/1!
    for (const evictionMode of [
      "speech-evicted",
      "speech-and-tts-evicted",
      "evicted-then-computers-refreshed",
    ] as const) {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = `tenant-r16-p21-${evictionMode}`;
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
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "cloud",
        tts_engine: "local",
      });
      let speechStatus: "offline" | "online" = "online";
      let resolveHeldPut: (() => void) | undefined;
      let resolveSpeechConfigure: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];
      const ttsConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            speech_provider: "cloud",
          }),
        )
        .on("GET", LOCAL_SPEECH_PATH, () => ({
          ...makeLocalSpeechView(computerId),
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: speechStatus,
          },
        }))
        .on("GET", LOCAL_TTS_PATH, () =>
          makeLocalTtsFixture(computerId, "online"),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldPut = () => resolve(next);
          });
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") {
            speechConfigurePosts.push(body);
            return new Promise<Response>((resolve) => {
              resolveSpeechConfigure = () =>
                resolve(
                  Response.json(
                    { action, computer_id: computerId },
                    { status: 202 },
                  ),
                );
            });
          }
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        })
        .on("POST", LOCAL_TTS_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") ttsConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient, unmount } = renderVoiceSettingsPage(runtime, tenant);
      fireEvent.click(await screen.findByRole("tab", { name: /Local/u }));
      const speakingRegion = await screen.findByRole("region", {
        name: "Text to speech",
      });
      fireEvent.click(await within(speakingRegion).findByRole("radio"));
      await waitFor(() => expect(resolveHeldPut).toBeDefined());

      // Refresh speech inventory to offline, then complete strictly newer online computer-list refresh.
      speechStatus = "offline";
      await queryClient.refetchQueries({
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await queryClient.refetchQueries({
        queryKey: localComputersQueryKey(tenant),
      });

      // Release PUT -> speech configure starts and is held.
      resolveHeldPut!();
      await waitFor(() => expect(resolveSpeechConfigure).toBeDefined());
      expect(speechConfigurePosts).toHaveLength(1);

      // Unmount (simulating GC after unmount) and evict speech (and optionally TTS) query cache
      // while retaining the newer online computer list.
      unmount();
      queryClient.removeQueries({
        exact: true,
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      if (evictionMode === "speech-and-tts-evicted") {
        queryClient.removeQueries({
          exact: true,
          queryKey: localTtsQueryKey(tenant, computerId),
        });
      }
      if (evictionMode === "evicted-then-computers-refreshed") {
        await new Promise((resolve) => setTimeout(resolve, 10));
        await queryClient.refetchQueries({
          queryKey: localComputersQueryKey(tenant),
        });
      }
      expect(
        queryClient.getQueryState(localSpeechQueryKey(tenant, computerId)),
      ).toBeUndefined();

      resolveSpeechConfigure!();
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      expect(speechConfigurePosts).toHaveLength(1);
      expect(ttsConfigurePosts).toHaveLength(1);
    }

    // Case 4: Genuinely newer offline speech fetch evicted immediately after fetchQuery still vetoes speech & TTS (0/0)!
    {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = "tenant-r16-p21-newer-offline-evicted";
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
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "cloud",
        tts_engine: "local",
      });
      let speechStatus: "offline" | "online" = "online";
      let resolveHeldPut: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];
      const ttsConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            speech_provider: "cloud",
          }),
        )
        .on("GET", LOCAL_SPEECH_PATH, () => ({
          ...makeLocalSpeechView(computerId),
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: speechStatus,
          },
        }))
        .on("GET", LOCAL_TTS_PATH, () =>
          makeLocalTtsFixture(computerId, "online"),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldPut = () => resolve(next);
          });
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") speechConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        })
        .on("POST", LOCAL_TTS_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") ttsConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient, unmount } = renderVoiceSettingsPage(runtime, tenant);
      fireEvent.click(await screen.findByRole("tab", { name: /Local/u }));
      const speakingRegion = await screen.findByRole("region", {
        name: "Text to speech",
      });
      fireEvent.click(await within(speakingRegion).findByRole("radio"));
      await waitFor(() => expect(resolveHeldPut).toBeDefined());

      // Unmount and remove cached speech so PUT triggers a fresh fetchQuery returning
      // a strictly newer offline snapshot, then immediately evict that cache entry!
      unmount();
      queryClient.removeQueries({
        exact: true,
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      speechStatus = "offline";
      await new Promise((resolve) => setTimeout(resolve, 10));
      let evictedOnce = false;
      const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (
          !evictedOnce &&
          event.type === "updated" &&
          event.action.type === "success" &&
          JSON.stringify(event.query.queryKey) ===
            JSON.stringify(localSpeechQueryKey(tenant, computerId))
        ) {
          evictedOnce = true;
          queryClient.removeQueries({
            exact: true,
            queryKey: localSpeechQueryKey(tenant, computerId),
          });
        }
      });

      resolveHeldPut!();
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      unsubscribe();
      expect(evictedOnce).toBe(true);
      expect(
        queryClient.getQueryState(localSpeechQueryKey(tenant, computerId)),
      ).toBeUndefined();
      expect(speechConfigurePosts).toEqual([]);
      expect(ttsConfigurePosts).toEqual([]);
    }
  });

  it("preserves newer offline speech or TTS evidence observed during held speech configure even after cache eviction (R17 P2-1)", async () => {
    const makeLocalTtsFixture = (
      computerId: string,
      status: "offline" | "online" = "online",
    ): TeamHubLocalTtsView => ({
      available: true,
      computer: {
        computer_id: computerId,
        display_name: "Studio Mac",
        status,
      },
      config: {
        keep_loaded_seconds: 600,
        language: "auto",
        model_id: "kokoro-v1.0-int8",
        response_format: "wav",
        speed: 1,
        use_gpu: false,
        voice: "af_heart",
      },
      models: [
        {
          active: false,
          default_voice: "af_heart",
          disk_size_bytes: 135_251_465,
          engine: "onnxruntime",
          gpu_supported: false,
          id: "kokoro-v1.0-int8",
          language_count: 2,
          languages: ["zh", "en"],
          license: "Apache-2.0",
          license_url: "https://www.apache.org/licenses/LICENSE-2.0",
          name: "Kokoro v1.0 INT8",
          opt_in_only: false,
          ram_estimate_bytes: 1_342_177_280,
          sample_rate: 24_000,
          state: "idle",
          streaming: false,
          supports_clone: false,
          voice_count: 20,
          voices: [
            {
              gender: "female",
              id: "af_heart",
              language: "en",
              name: "Heart",
            },
          ],
          vram_estimate_bytes: 0,
        },
      ],
      observed_at: "2026-12-01T12:00:00Z",
      runtime: {
        active_model: "kokoro-v1.0-int8",
        active_sessions: 0,
        default_voice: "af_heart",
        effective_device: "cpu",
        engine: "onnxruntime",
        keep_loaded_seconds: 600,
        ram_used_bytes: 390_000_000,
        requested_device: "cpu",
        running: true,
        state: "loaded",
        vram_used_bytes: 0,
      },
      viewer_is_owner: true,
    });

    for (const mode of [
      "speech-evicted",
      "speech-and-tts-evicted",
      "tts-offline-evicted",
    ] as const) {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = `tenant-r17-p21-${mode}`;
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
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "cloud",
        tts_engine: "local",
      });
      let speechStatus: "offline" | "online" = "online";
      let ttsStatus: "offline" | "online" = "online";
      let resolveHeldPut: (() => void) | undefined;
      let resolveSpeechConfigure: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];
      const ttsConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            speech_provider: "cloud",
          }),
        )
        .on("GET", LOCAL_SPEECH_PATH, () => ({
          ...makeLocalSpeechView(computerId),
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: speechStatus,
          },
        }))
        .on("GET", LOCAL_TTS_PATH, () =>
          makeLocalTtsFixture(computerId, ttsStatus),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldPut = () => resolve(next);
          });
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") {
            speechConfigurePosts.push(body);
            return new Promise<Response>((resolve) => {
              resolveSpeechConfigure = () =>
                resolve(
                  Response.json(
                    { action, computer_id: computerId },
                    { status: 202 },
                  ),
                );
            });
          }
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        })
        .on("POST", LOCAL_TTS_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") ttsConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient, unmount } = renderVoiceSettingsPage(runtime, tenant);
      fireEvent.click(await screen.findByRole("tab", { name: /Local/u }));
      const speakingRegion = await screen.findByRole("region", {
        name: "Text to speech",
      });
      fireEvent.click(await within(speakingRegion).findByRole("radio"));
      await waitFor(() => expect(resolveHeldPut).toBeDefined());

      // t=0: speech offline -> t=10: online computer list -> release PUT & hold speech configure.
      speechStatus = "offline";
      await queryClient.refetchQueries({
        queryKey: localSpeechQueryKey(tenant, computerId),
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await queryClient.refetchQueries({
        queryKey: localComputersQueryKey(tenant),
      });

      resolveHeldPut!();
      await waitFor(() => expect(resolveSpeechConfigure).toBeDefined());
      expect(speechConfigurePosts).toHaveLength(1);

      // t=50: newer offline observation arrives during pending speech configure, then gets evicted/GC'd!
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (mode === "tts-offline-evicted") {
        ttsStatus = "offline";
        await queryClient.refetchQueries({
          queryKey: localTtsQueryKey(tenant, computerId),
        });
        unmount();
        queryClient.removeQueries({
          exact: true,
          queryKey: localTtsQueryKey(tenant, computerId),
        });
        expect(
          queryClient.getQueryState(localTtsQueryKey(tenant, computerId)),
        ).toBeUndefined();
      } else {
        speechStatus = "offline";
        await queryClient.refetchQueries({
          queryKey: localSpeechQueryKey(tenant, computerId),
        });
        unmount();
        queryClient.removeQueries({
          exact: true,
          queryKey: localSpeechQueryKey(tenant, computerId),
        });
        if (mode === "speech-and-tts-evicted") {
          queryClient.removeQueries({
            exact: true,
            queryKey: localTtsQueryKey(tenant, computerId),
          });
        }
        expect(
          queryClient.getQueryState(localSpeechQueryKey(tenant, computerId)),
        ).toBeUndefined();
      }

      resolveSpeechConfigure!();
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      expect(speechConfigurePosts).toHaveLength(1);
      expect(ttsConfigurePosts).toEqual([]);
    }
  });

  it("preserves exact speech timestamp and invalidation priority when speech query is synchronously evicted before fetchQuery continuation (R17 P2-2)", async () => {
    const makeLocalTtsFixture = (
      computerId: string,
      status: "offline" | "online" = "online",
    ): TeamHubLocalTtsView => ({
      available: true,
      computer: {
        computer_id: computerId,
        display_name: "Studio Mac",
        status,
      },
      config: {
        keep_loaded_seconds: 600,
        language: "auto",
        model_id: "kokoro-v1.0-int8",
        response_format: "wav",
        speed: 1,
        use_gpu: false,
        voice: "af_heart",
      },
      models: [
        {
          active: false,
          default_voice: "af_heart",
          disk_size_bytes: 135_251_465,
          engine: "onnxruntime",
          gpu_supported: false,
          id: "kokoro-v1.0-int8",
          language_count: 2,
          languages: ["zh", "en"],
          license: "Apache-2.0",
          license_url: "https://www.apache.org/licenses/LICENSE-2.0",
          name: "Kokoro v1.0 INT8",
          opt_in_only: false,
          ram_estimate_bytes: 1_342_177_280,
          sample_rate: 24_000,
          state: "idle",
          streaming: false,
          supports_clone: false,
          voice_count: 20,
          voices: [
            {
              gender: "female",
              id: "af_heart",
              language: "en",
              name: "Heart",
            },
          ],
          vram_estimate_bytes: 0,
        },
      ],
      observed_at: "2026-12-01T12:00:00Z",
      runtime: {
        active_model: "kokoro-v1.0-int8",
        active_sessions: 0,
        default_voice: "af_heart",
        effective_device: "cpu",
        engine: "onnxruntime",
        keep_loaded_seconds: 600,
        ram_used_bytes: 390_000_000,
        requested_device: "cpu",
        running: true,
        state: "loaded",
        vram_used_bytes: 0,
      },
      viewer_is_owner: true,
    });

    const cases = [
      {
        expectedCount: 1,
        fetchedSpeechStatus: "offline" as const,
        name: "offline-speech-then-newer-online-list" as const,
      },
      {
        expectedCount: 1,
        fetchedSpeechStatus: "offline" as const,
        name: "invalidated-offline-speech-tied-with-online-list" as const,
      },
      {
        expectedCount: 0,
        fetchedSpeechStatus: "online" as const,
        name: "online-speech-then-newer-offline-tts" as const,
      },
      {
        expectedCount: 0,
        fetchedSpeechStatus: "online" as const,
        name: "invalidated-online-speech-after-offline-tts" as const,
      },
    ];

    for (const tc of cases) {
      cleanup();
      resetVoiceSettingsQueueForTests();
      const runtime = createTestTeamHubRuntime();
      const tenant = `tenant-r17-p22-${tc.name}`;
      const computerId = "comp-studio";
      const template = runtime.seed.localComputers[0]!;
      const onlineComputerPage = {
        items: [
          {
            ...template,
            computer_id: computerId,
            display_name: "Studio Mac",
            status: "online" as const,
          },
        ],
        next_cursor: null,
      };
      runtime.seed.localComputers = onlineComputerPage.items;
      let serverSettings = makeVoiceSettings({
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "cloud",
        tts_engine: "local",
      });
      let speechStatus: "offline" | "online" = "online";
      let resolveHeldPut: (() => void) | undefined;
      const speechConfigurePosts: unknown[] = [];
      const ttsConfigurePosts: unknown[] = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () =>
          makeVoicePolicy({
            active_speech_provider: "cloud",
            speech_provider: "cloud",
          }),
        )
        .on("GET", LOCAL_SPEECH_PATH, () => ({
          ...makeLocalSpeechView(computerId),
          computer: {
            computer_id: computerId,
            display_name: "Studio Mac",
            status: speechStatus,
          },
        }))
        .on("GET", LOCAL_TTS_PATH, () =>
          makeLocalTtsFixture(computerId, "online"),
        )
        .on("GET", VOICE_SETTINGS_PATH, () => serverSettings)
        .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => {
          const next = {
            ...serverSettings,
            ...(body as Partial<VoiceSettingsWire>),
          };
          serverSettings = next;
          return new Promise<VoiceSettingsWire>((resolve) => {
            resolveHeldPut = () => resolve(next);
          });
        })
        .on("POST", LOCAL_SPEECH_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") speechConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        })
        .on("POST", LOCAL_TTS_ACTION_PATH, ({ body }) => {
          const action = (body as { action: string }).action;
          if (action === "configure") ttsConfigurePosts.push(body);
          return Response.json(
            { action, computer_id: computerId },
            { status: 202 },
          );
        });

      const { queryClient, unmount } = renderVoiceSettingsPage(runtime, tenant);
      fireEvent.click(await screen.findByRole("tab", { name: /Local/u }));
      const speakingRegion = await screen.findByRole("region", {
        name: "Text to speech",
      });
      fireEvent.click(await within(speakingRegion).findByRole("radio"));
      await waitFor(() => expect(resolveHeldPut).toBeDefined());

      const speechKey = localSpeechQueryKey(tenant, computerId);
      const ttsKey = localTtsQueryKey(tenant, computerId);
      const computersKey = localComputersQueryKey(tenant);

      unmount();
      queryClient.removeQueries({ exact: true, queryKey: speechKey });
      speechStatus = tc.fetchedSpeechStatus;

      const baseNow = Date.now();
      if (tc.name === "offline-speech-then-newer-online-list") {
        queryClient.setQueryData(computersKey, onlineComputerPage, {
          updatedAt: baseNow - 10,
        });
      } else if (tc.name === "online-speech-then-newer-offline-tts") {
        queryClient.setQueryData(computersKey, onlineComputerPage, {
          updatedAt: baseNow - 100,
        });
        queryClient.setQueryData(
          ttsKey,
          makeLocalTtsFixture(computerId, "offline"),
          { updatedAt: baseNow - 10 },
        );
      } else if (tc.name === "invalidated-online-speech-after-offline-tts") {
        queryClient.setQueryData(computersKey, onlineComputerPage, {
          updatedAt: baseNow - 100,
        });
        queryClient.setQueryData(
          ttsKey,
          makeLocalTtsFixture(computerId, "offline"),
          { updatedAt: baseNow - 10 },
        );
      }

      let intercepted = false;
      const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (
          intercepted ||
          event.type !== "updated" ||
          event.action.type !== "success" ||
          JSON.stringify(event.query.queryKey) !== JSON.stringify(speechKey)
        ) {
          return;
        }
        intercepted = true;
        if (tc.name === "offline-speech-then-newer-online-list") {
          queryClient.setQueryData(
            speechKey,
            {
              ...makeLocalSpeechView(computerId),
              computer: {
                computer_id: computerId,
                display_name: "Studio Mac",
                status: "offline",
              },
            },
            { updatedAt: baseNow - 50 },
          );
          queryClient.removeQueries({ exact: true, queryKey: speechKey });
        } else if (
          tc.name === "invalidated-offline-speech-tied-with-online-list"
        ) {
          queryClient.setQueryData(computersKey, onlineComputerPage, {
            updatedAt: event.query.state.dataUpdatedAt,
          });
          void queryClient.invalidateQueries({
            exact: true,
            queryKey: speechKey,
          });
          queryClient.removeQueries({ exact: true, queryKey: speechKey });
        } else if (tc.name === "online-speech-then-newer-offline-tts") {
          queryClient.setQueryData(
            speechKey,
            {
              ...makeLocalSpeechView(computerId),
              computer: {
                computer_id: computerId,
                display_name: "Studio Mac",
                status: "online",
              },
            },
            { updatedAt: baseNow - 50 },
          );
          queryClient.removeQueries({ exact: true, queryKey: speechKey });
        } else if (tc.name === "invalidated-online-speech-after-offline-tts") {
          void queryClient.invalidateQueries({
            exact: true,
            queryKey: speechKey,
          });
          queryClient.removeQueries({ exact: true, queryKey: speechKey });
        }
      });

      resolveHeldPut!();
      await enqueueVoiceSettingsMutation(queryClient, tenant, async () => {
        // Drain FIFO queue.
      });
      unsubscribe();
      expect(intercepted).toBe(true);
      expect(queryClient.getQueryState(speechKey)).toBeUndefined();
      expect(speechConfigurePosts).toHaveLength(tc.expectedCount);
      expect(ttsConfigurePosts).toHaveLength(tc.expectedCount);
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

    const flattenForms = (
      prefix: string,
      entries: readonly [string, string | Record<string, string>][],
    ): Array<readonly [string, string]> =>
      entries.flatMap(([key, value]) =>
        typeof value === "string"
          ? ([[`${prefix}.${key}`, value]] as const)
          : Object.entries(value).map(
              ([form, text]) => [`${prefix}.${key}.${form}`, text] as const,
            ),
      );

    const allEnglish = flattenForms(
      "en",
      Object.entries(voiceVocabularyLanguagesMessages).map(
        ([key, msg]) =>
          [key, msg.source as string | Record<string, string>] as const,
      ),
    );
    const allZh = flattenForms(
      "zh-CN",
      Object.entries(zhCnShard.voiceVocabularyLanguagesLingerx),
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

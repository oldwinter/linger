import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import zhCnShard from "@/i18n/locales/lingerx/voice-vocabulary-languages.zh-CN.json";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { voiceSettingsQueryKey } from "../voice-settings-query-keys";
import type { VoiceSettingsWire } from "./voice-vocabulary-api";
import { voiceVocabularyLanguagesMessages } from "./voice-vocabulary-languages.messages";
import { VoiceVocabularyAndLanguagesSection } from "./voice-vocabulary-languages-section";
import {
  isValidStrictLanguageCode,
  isValidSummaryOutputLanguage,
  MAX_CUSTOM_VOCABULARY_TERMS,
  normalizeWireCustomVocabulary,
  normalizeWireSpokenLanguages,
  normalizeWireSummaryOutputLanguage,
  normalizeWireWikiSuggestions,
  planSpokenLanguageToggle,
  planVocabularyAddition,
  validateCustomVocabularyTerm,
} from "./voice-vocabulary-model";

const VOICE_SETTINGS_PATH = "/v0/tenants/{tenantId}/voice-settings";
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
    rerenderSection: (next: HarnessOptions) => rendered.rerender(ui(next)),
  };
}

afterEach(async () => {
  cleanup();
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
        "alpha",
        "Bad\u202ETerm",
        "Beta",
      ]),
    ).toEqual(["Alpha", "Beta"]);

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
      next: ["__proto__", "Alice", "bob", "constructor", "toString"],
      ok: true,
    });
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

    runtime.server.on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
      patchBodies.push(body);
      return makeVoiceSettings(body as Partial<VoiceSettingsWire>);
    });

    const { rerenderSection } = renderSection(runtime, {
      settings: makeVoiceSettings({ custom_vocabulary: ["ExistingTerm"] }),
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
    const patchBodies: unknown[] = [];
    runtime.server.on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
      patchBodies.push(body);
      return makeVoiceSettings(body as Partial<VoiceSettingsWire>);
    });

    const terms199 = Array.from(
      { length: MAX_CUSTOM_VOCABULARY_TERMS - 1 },
      (_, idx) => `Term${String(idx + 1).padStart(3, "0")}`,
    );
    renderSection(runtime, {
      settings: makeVoiceSettings({ custom_vocabulary: terms199 }),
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
      screen.getByText(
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
    const patchBodies: unknown[] = [];
    runtime.server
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
        return makeVoiceSettings(body as Partial<VoiceSettingsWire>);
      });

    // Start at 198 terms so only 2 slots remain!
    const existing198 = [
      "Lin Xiao",
      ...Array.from({ length: 197 }, (_, idx) => `Saved${idx + 1}`),
    ];
    renderSection(runtime, {
      settings: makeVoiceSettings({ custom_vocabulary: existing198 }),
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
    const patchBodies: Partial<VoiceSettingsWire>[] = [];
    runtime.server.on("PATCH", VOICE_SETTINGS_PATH, ({ body }) => {
      const record = body as Partial<VoiceSettingsWire>;
      patchBodies.push(record);
      return makeVoiceSettings(record);
    });

    const { rerenderSection } = renderSection(runtime, {
      settings: makeVoiceSettings({
        spoken_languages: ["nl-NL"],
        summary_output_language: "es-MX",
      }),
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

    // Reset to auto sends ONLY { spoken_languages: [] } and carries voice-risk="confirm".
    const resetSpokenBtn = screen.getByRole("button", {
      name: "Reset to auto",
    });
    expect(resetSpokenBtn).toHaveAttribute("data-voice-risk", "confirm");
    fireEvent.click(resetSpokenBtn);
    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(Object.keys(patchBodies[1]!)).toEqual(["spoken_languages"]);
    expect(patchBodies[1]).toEqual({ spoken_languages: [] });

    // Summary output language select preserves extra "es-MX" and switches to explicit "auto_dominant".
    const summarySelect = screen.getByRole("combobox", {
      name: "Summary language",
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

    // Late resolve from tenant-a must not pollute tenant-b cache or status banner.
    resolveFirstPatch(makeVoiceSettings({ spoken_languages: ["zh"] }));
    await Promise.resolve();
    await Promise.resolve();

    expect(queryClient.getQueryData(voiceSettingsQueryKey("tenant-b"))).toEqual(
      tenantBSettings,
    );
    expect(screen.queryByRole("status")).toBeNull();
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

import { defineMessages } from "@/i18n/messages";

export const voiceVocabularyLanguagesMessages = defineMessages(
  "voiceVocabularyLanguagesLingerx",
  {
    sectionTitle: "Personal vocabulary & languages",
    vocabTitle: "Personal vocabulary",
    vocabDescription:
      "Add names, projects, and acronyms so transcripts and meeting summaries spell them your way.",
    vocabInputLabel: "Add personal vocabulary",
    vocabInputPlaceholder:
      "Type a word and press Enter, or separate multiple with commas\u2026",
    vocabAddAction: "Add",
    vocabCount: "{count} / {max} words",
    vocabImportFromWiki: "Import from Wiki",
    vocabClearAll: "Clear all",
    vocabEmptyHint:
      "No custom words yet. Type one above or import from your Personal Wiki.",
    vocabShowMore: "Show all {count} words",
    vocabShowLess: "Show fewer",
    vocabRemoveAria: "Remove {term}",
    vocabClearConfirmTitle: "Clear all personal vocabulary?",
    vocabClearConfirmDescription: {
      one: "This removes {count} saved word from your personal space. You can add or import it again anytime.",
      other:
        "This removes all {count} saved words from your personal space. You can add or import them again anytime.",
    },
    vocabClearConfirmAction: "Clear all",
    vocabClearChangedNotice: {
      one: "Your vocabulary list changed ({count} word now). Review the updated list before clearing.",
      other:
        "Your vocabulary list changed ({count} words now). Review the updated list before clearing.",
    },
    vocabErrorEmpty: "Enter at least one word before adding.",
    vocabErrorInvalidChars:
      "Words cannot include invisible formatting or control characters.",
    vocabErrorTooLong: "Each word must be {max} characters or fewer.",
    vocabErrorDuplicateOnly: "Those words are already in your vocabulary.",
    vocabErrorLimitReached:
      "Vocabulary is full ({max} / {max}). Remove some words before adding more.",
    vocabErrorExceedsLimit:
      "Too many words to add. You can add up to {remaining} more (max {max}).",
    vocabSavedAdded: "Added {count} to personal vocabulary.",
    vocabSavedRemoved: "Removed from personal vocabulary.",
    vocabSavedCleared: "Cleared personal vocabulary.",
    vocabSaveFailed: "Could not save personal vocabulary. Try again.",
    settingsLoadFailed:
      "Could not load personal vocabulary and language settings. Try again.",
    wikiModalTitle: "Import terms from your Wiki",
    wikiModalDescription:
      "Suggested from your Personal Wiki (read-only). Nothing changes until you confirm.",
    wikiSearchLabel: "Filter Wiki suggestions",
    wikiCategoryFilterLabel: "Filter Wiki suggestions by source",
    wikiSearchPlaceholder: "Search terms or Wiki pages\u2026",
    wikiClearSearch: "Clear search",
    wikiSourceAll: "All",
    wikiSourceContact: "Contacts",
    wikiSourceClient: "Clients",
    wikiSourceProject: "Projects",
    wikiSourceGlossary: "Glossary",
    wikiSourceTopic: "Topics",
    wikiSourceEntity: "Notes",
    wikiAlreadyAdded: "Already added",
    wikiSelectAllVisible: "Select visible",
    wikiClearSelection: "Deselect all",
    wikiQuotaSummary: {
      one: "{selected} selected \u00b7 {count} slot left",
      other: "{selected} selected \u00b7 {count} slots left",
    },
    wikiConfirmImport: "Add selected ({count})",
    wikiImporting: "Importing\u2026",
    wikiLoading: "Reading suggestions from your Personal Wiki\u2026",
    wikiEmpty:
      "No suggested words found in your Personal Wiki yet. You can still type words manually.",
    wikiNoMatches: "No Wiki suggestions match your search.",
    wikiUnsupported:
      "Wiki suggestions are not supported on this server version yet. You can still add words manually.",
    wikiUnauthorized:
      "Sign in again to load suggestions from your Personal Wiki.",
    wikiLoadFailed: "Could not load Wiki suggestions right now. Try again.",
    wikiRetryAction: "Retry",
    wikiQuotaFullNote:
      "Vocabulary is full ({max} / {max}). Remove existing words to import more.",
    spokenTitle: "Spoken languages",
    spokenDescription:
      "Select up to {max} languages you speak in meetings (great for mixed-language chats). Leave empty to use the default language above or auto-detect.",
    spokenEmptyFallback: "Using the default language above or auto-detect",
    spokenOrderedHint: "Selected {count} / {max} \u00b7 Primary language first",
    spokenSingleHint: "Selected {count} / {max}",
    spokenLimitHint:
      "Maximum {max} languages selected. Deselect one to pick another.",
    spokenClearAll: "Reset to default",
    spokenSaved: "Updated spoken languages.",
    spokenSaveFailed: "Could not save spoken languages. Try again.",
    summaryLanguageTitle: "Summary language",
    summaryLanguageDescription:
      "Choose which language meeting summaries are written in, independent of spoken languages.",
    summaryLanguageAutoDominant: "Match the meeting's main language",
    summaryLanguageSaved: "Updated summary language.",
    summaryLanguageSaveFailed: "Could not save summary language. Try again.",
    crossSourceFooterNote:
      "Applies across both Local and Cloud voice, and stays private to your account.",
    langZh: "Chinese",
    langZhCn: "Simplified Chinese",
    langZhTw: "Traditional Chinese",
    langEn: "English",
    langJa: "Japanese",
    langKo: "Korean",
    langYue: "Cantonese",
    langEs: "Spanish",
    langFr: "French",
    langDe: "German",
    langPt: "Portuguese",
    langRu: "Russian",
    langAr: "Arabic",
    langHi: "Hindi",
  },
);

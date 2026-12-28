import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useMemo } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { SettingRow } from "@/features/settings/settings-ui";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { voiceVocabularyLanguagesMessages as m } from "./voice-vocabulary-languages.messages";
import {
  MAX_SPOKEN_LANGUAGES,
  planSpokenLanguageToggle,
  SPOKEN_LANGUAGE_PRESETS,
  SUMMARY_LANGUAGE_PRESETS,
} from "./voice-vocabulary-model";

const LANGUAGE_LABELS = new Map<string, Message<string>>([
  ["auto_dominant", m.summaryLanguageAutoDominant],
  ["zh", m.langZh],
  ["zh-cn", m.langZhCn],
  ["zh-tw", m.langZhTw],
  ["en", m.langEn],
  ["ja", m.langJa],
  ["ko", m.langKo],
  ["yue", m.langYue],
  ["es", m.langEs],
  ["fr", m.langFr],
  ["de", m.langDe],
  ["pt", m.langPt],
  ["ru", m.langRu],
  ["ar", m.langAr],
  ["hi", m.langHi],
]);

const SUMMARY_PRESET_BY_LOWER = new Map<string, string>(
  SUMMARY_LANGUAGE_PRESETS.map((code) => [code.toLowerCase(), code]),
);

function canonicalizeSummaryOutputLanguage(code: string): string {
  return SUMMARY_PRESET_BY_LOWER.get(code.toLowerCase()) ?? code;
}

function formatLanguageOptionLabel(code: string, t: Translate): string {
  const message = LANGUAGE_LABELS.get(code.toLowerCase());
  return message ? t(message) : code;
}

export interface VoiceLanguagesSectionProps {
  readonly busy: boolean;
  readonly legacyLanguage: string;
  readonly onClearSpokenLanguages: () => Promise<boolean>;
  readonly onToggleSpokenLanguage: (code: string) => Promise<boolean>;
  readonly onUpdateSummaryOutputLanguage: (
    nextLanguage: string,
  ) => Promise<boolean>;
  readonly settingsLoaded: boolean;
  readonly spokenLanguages: readonly string[];
  readonly summaryOutputLanguage: string;
}

export function VoiceLanguagesSection({
  busy,
  legacyLanguage,
  onClearSpokenLanguages,
  onToggleSpokenLanguage,
  onUpdateSummaryOutputLanguage,
  settingsLoaded,
  spokenLanguages,
  summaryOutputLanguage,
}: VoiceLanguagesSectionProps) {
  const t = useT();
  const controlsDisabled = busy || !settingsLoaded;

  const selectedOrderMap = useMemo(() => {
    const order = new Map<string, number>();
    spokenLanguages.forEach((code, index) => {
      order.set(code.toLowerCase(), index + 1);
    });
    return order;
  }, [spokenLanguages]);

  const displayedSpokenOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: string[] = [];
    for (const preset of SPOKEN_LANGUAGE_PRESETS) {
      seen.add(preset.toLowerCase());
      options.push(preset);
    }
    // Preserve any valid backend-stored language outside presets so it remains
    // visible and can be deselected cleanly.
    for (const stored of spokenLanguages) {
      const key = stored.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        options.push(stored);
      }
    }
    return options;
  }, [spokenLanguages]);

  const canonicalSummaryOutputLanguage = useMemo(
    () => canonicalizeSummaryOutputLanguage(summaryOutputLanguage),
    [summaryOutputLanguage],
  );

  const displayedSummaryOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: string[] = [];
    for (const preset of SUMMARY_LANGUAGE_PRESETS) {
      seen.add(preset.toLowerCase());
      options.push(preset);
    }
    if (!seen.has(canonicalSummaryOutputLanguage.toLowerCase())) {
      options.push(canonicalSummaryOutputLanguage);
    }
    return options;
  }, [canonicalSummaryOutputLanguage]);

  const atSpokenLimit = spokenLanguages.length >= MAX_SPOKEN_LANGUAGES;
  const legacyNoteSuffix =
    legacyLanguage && legacyLanguage !== "auto"
      ? ` (${formatLanguageOptionLabel(legacyLanguage, t)})`
      : "";

  function handleToggleSpoken(code: string) {
    if (controlsDisabled) return;
    const plan = planSpokenLanguageToggle(spokenLanguages, code);
    if (!plan.ok) return;
    void onToggleSpokenLanguage(code);
  }

  return (
    <>
      <div
        className="space-y-3 px-4 py-3.5"
        data-voice-spoken-languages-block=""
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 basis-56">
            <p className="text-sm font-medium text-foreground">
              {t(m.spokenTitle)}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {t(m.spokenDescription, { max: MAX_SPOKEN_LANGUAGES })}
            </p>
          </div>
          {spokenLanguages.length > 0 ? (
            <Button
              data-voice-risk="confirm"
              disabled={controlsDisabled}
              onClick={() => {
                void onClearSpokenLanguages();
              }}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.spokenClearAll)}
            </Button>
          ) : null}
        </div>

        <div
          aria-label={t(m.spokenTitle)}
          className="flex flex-wrap items-center gap-1.5"
          role="group"
        >
          {displayedSpokenOptions.map((code) => {
            const order = selectedOrderMap.get(code.toLowerCase());
            const selected = order !== undefined;
            const disabled = controlsDisabled || (!selected && atSpokenLimit);
            return (
              <button
                aria-pressed={selected}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45 motion-reduce:transition-none ${
                  selected
                    ? "border-primary/40 bg-primary/10 text-foreground"
                    : "border-border bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
                data-spoken-language={code}
                disabled={disabled}
                key={code}
                onClick={() => handleToggleSpoken(code)}
                type="button"
              >
                {selected ? (
                  spokenLanguages.length >= 2 ? (
                    <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-[10px] font-medium leading-none text-primary-foreground tabular-nums">
                      {order}
                    </span>
                  ) : (
                    <Icon
                      className="shrink-0 text-foreground"
                      icon={Tick02Icon}
                      size={12}
                    />
                  )
                ) : null}
                <span>{formatLanguageOptionLabel(code, t)}</span>
              </button>
            );
          })}
        </div>

        <p className="text-xs text-muted-foreground tabular-nums">
          {spokenLanguages.length === 0
            ? `${t(m.spokenEmptyFallback)}${legacyNoteSuffix}`
            : atSpokenLimit
              ? t(m.spokenLimitHint, { max: MAX_SPOKEN_LANGUAGES })
              : spokenLanguages.length >= 2
                ? t(m.spokenOrderedHint, {
                    count: spokenLanguages.length,
                    max: MAX_SPOKEN_LANGUAGES,
                  })
                : t(m.spokenSingleHint, {
                    count: spokenLanguages.length,
                    max: MAX_SPOKEN_LANGUAGES,
                  })}
        </p>
      </div>

      <SettingRow
        data-voice-summary-language-row=""
        description={t(m.summaryLanguageDescription)}
        label={t(m.summaryLanguageTitle)}
      >
        <div className="min-w-0 sm:max-w-64">
          <Select
            align="right"
            aria-label={t(m.summaryLanguageTitle)}
            disabled={controlsDisabled}
            onValueChange={(nextValue) => {
              if (
                nextValue.toLowerCase() ===
                canonicalSummaryOutputLanguage.toLowerCase()
              ) {
                return;
              }
              void onUpdateSummaryOutputLanguage(nextValue);
            }}
            value={canonicalSummaryOutputLanguage}
            variant="pill"
          >
            {displayedSummaryOptions.map((code) => (
              <SelectItem key={code} value={code}>
                {formatLanguageOptionLabel(code, t)}
              </SelectItem>
            ))}
          </Select>
        </div>
      </SettingRow>
    </>
  );
}

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { voiceSettingsQueryKey } from "../voice-settings-query-keys";
import {
  describeVocabularyAddError,
  enqueueStandaloneVoiceSettingsSave,
  patchCustomVocabulary,
  patchSpokenLanguages,
  patchSummaryOutputLanguage,
  type VoiceSettingsSaveQueue,
  type VoiceSettingsWire,
} from "./voice-vocabulary-api";
import { VoiceLanguagesSection } from "./voice-languages-section";
import { voiceVocabularyLanguagesMessages as m } from "./voice-vocabulary-languages.messages";
import {
  normalizeWireCustomVocabulary,
  normalizeWireSpokenLanguages,
  normalizeWireSummaryOutputLanguage,
  planSpokenLanguageToggle,
  planVocabularyMerge,
  removeVocabularyTerm,
} from "./voice-vocabulary-model";
import { VoiceVocabularySection } from "./voice-vocabulary-section";

export interface VoiceVocabularyAndLanguagesSectionProps {
  readonly enqueueSave?: VoiceSettingsSaveQueue;
  readonly legacyLanguage: string;
  readonly onRetryLoadSettings?: () => void;
  readonly settings: VoiceSettingsWire;
  readonly settingsError?: boolean;
  readonly settingsLoaded: boolean;
  readonly settingsRetrying?: boolean;
  readonly tenantId: string;
}

interface FeedbackState {
  readonly message: string;
  readonly tone: "danger" | "success";
}

type PlannedPatch =
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "noop" }
  | {
      readonly kind: "patch";
      readonly run: () => Promise<VoiceSettingsWire>;
      readonly successMessage: string;
    };

export function VoiceVocabularyAndLanguagesSection({
  enqueueSave = enqueueStandaloneVoiceSettingsSave,
  legacyLanguage,
  onRetryLoadSettings,
  settings,
  settingsError = false,
  settingsLoaded,
  settingsRetrying = false,
  tenantId,
}: VoiceVocabularyAndLanguagesSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);

  const mountedRef = useRef(true);
  const activeTenantRef = useRef(tenantId);
  const saveLockRef = useRef(false);
  const saveSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    activeTenantRef.current = tenantId;
    return () => {
      mountedRef.current = false;
    };
  }, [tenantId]);

  const customVocabulary = useMemo(
    () => normalizeWireCustomVocabulary(settings.custom_vocabulary),
    [settings.custom_vocabulary],
  );
  const spokenLanguages = useMemo(
    () => normalizeWireSpokenLanguages(settings.spoken_languages),
    [settings.spoken_languages],
  );
  const summaryOutputLanguage = useMemo(
    () => normalizeWireSummaryOutputLanguage(settings.summary_output_language),
    [settings.summary_output_language],
  );

  async function runSerializedPatch(
    planAction: (
      requestTenantId: string,
      latestSettings: VoiceSettingsWire,
    ) => PlannedPatch,
    errorMessage: string,
  ): Promise<boolean> {
    if (saveLockRef.current || !settingsLoaded) {
      return false;
    }
    const requestTenantId = tenantId;
    const seq = ++saveSeqRef.current;
    const queryKey = voiceSettingsQueryKey(requestTenantId);
    saveLockRef.current = true;
    setBusy(true);
    setFeedback(null);

    try {
      const outcome = await enqueueSave(requestTenantId, async () => {
        const latestSettings =
          queryClient.getQueryData<VoiceSettingsWire>(queryKey) ?? settings;
        const planned = planAction(requestTenantId, latestSettings);
        if (planned.kind !== "patch") {
          return planned;
        }
        const updated = await planned.run();
        // Always reconcile successful writes into the tenant cache even if this
        // section unmounted while the request was in flight.
        queryClient.setQueryData(queryKey, updated);
        return {
          kind: "saved" as const,
          successMessage: planned.successMessage,
        };
      });

      const isCurrentView =
        mountedRef.current &&
        activeTenantRef.current === requestTenantId &&
        saveSeqRef.current === seq;
      if (outcome.kind === "error") {
        if (isCurrentView) {
          setFeedback({ message: outcome.message, tone: "danger" });
        }
        return false;
      }
      if (outcome.kind === "noop") {
        return isCurrentView;
      }
      if (isCurrentView) {
        setFeedback({ message: outcome.successMessage, tone: "success" });
      }
      return isCurrentView;
    } catch {
      const isCurrentView =
        mountedRef.current &&
        activeTenantRef.current === requestTenantId &&
        saveSeqRef.current === seq;
      if (isCurrentView) {
        setFeedback({ message: errorMessage, tone: "danger" });
      } else {
        void queryClient.invalidateQueries({ queryKey });
      }
      return false;
    } finally {
      if (saveSeqRef.current === seq) {
        saveLockRef.current = false;
      }
      setBusy(false);
    }
  }

  function handleAddVocabulary(
    candidateTerms: readonly string[],
  ): Promise<boolean> {
    return runSerializedPatch((requestTenantId, latestSettings) => {
      const latestTerms = normalizeWireCustomVocabulary(
        latestSettings.custom_vocabulary,
      );
      const plan = planVocabularyMerge(latestTerms, candidateTerms);
      if (!plan.ok) {
        if (plan.reason === "duplicate_only") {
          return { kind: "noop" };
        }
        return {
          kind: "error",
          message: describeVocabularyAddError(plan, t),
        };
      }
      return {
        kind: "patch",
        run: () => patchCustomVocabulary(client, requestTenantId, plan.next),
        successMessage: t(m.vocabSavedAdded, { count: plan.addedCount }),
      };
    }, t(m.vocabSaveFailed));
  }

  function handleRemoveVocabulary(term: string): Promise<boolean> {
    return runSerializedPatch((requestTenantId, latestSettings) => {
      const latestTerms = normalizeWireCustomVocabulary(
        latestSettings.custom_vocabulary,
      );
      const next = removeVocabularyTerm(latestTerms, term);
      return {
        kind: "patch",
        run: () => patchCustomVocabulary(client, requestTenantId, next),
        successMessage: t(m.vocabSavedRemoved),
      };
    }, t(m.vocabSaveFailed));
  }

  function handleClearVocabulary(): Promise<boolean> {
    return runSerializedPatch(
      (requestTenantId) => ({
        kind: "patch",
        run: () => patchCustomVocabulary(client, requestTenantId, []),
        successMessage: t(m.vocabSavedCleared),
      }),
      t(m.vocabSaveFailed),
    );
  }

  function handleToggleSpokenLanguage(code: string): Promise<boolean> {
    return runSerializedPatch((requestTenantId, latestSettings) => {
      const latestSpoken = normalizeWireSpokenLanguages(
        latestSettings.spoken_languages,
      );
      const plan = planSpokenLanguageToggle(latestSpoken, code);
      if (!plan.ok) {
        return { kind: "noop" };
      }
      return {
        kind: "patch",
        run: () => patchSpokenLanguages(client, requestTenantId, plan.next),
        successMessage: t(m.spokenSaved),
      };
    }, t(m.spokenSaveFailed));
  }

  function handleClearSpokenLanguages(): Promise<boolean> {
    return runSerializedPatch(
      (requestTenantId) => ({
        kind: "patch",
        run: () => patchSpokenLanguages(client, requestTenantId, []),
        successMessage: t(m.spokenSaved),
      }),
      t(m.spokenSaveFailed),
    );
  }

  function handleUpdateSummaryOutputLanguage(
    nextLanguage: string,
  ): Promise<boolean> {
    return runSerializedPatch(
      (requestTenantId) => ({
        kind: "patch",
        run: () =>
          patchSummaryOutputLanguage(client, requestTenantId, nextLanguage),
        successMessage: t(m.summaryLanguageSaved),
      }),
      t(m.summaryLanguageSaveFailed),
    );
  }

  return (
    <SettingsSection
      data-voice-vocab-languages-section=""
      title={t(m.sectionTitle)}
    >
      <SettingsCard>
        {settingsError ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5"
            data-voice-vocab-load-error=""
          >
            <FormFeedback tone="danger">{t(m.settingsLoadFailed)}</FormFeedback>
            {onRetryLoadSettings ? (
              <Button
                loading={settingsRetrying}
                onClick={onRetryLoadSettings}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(m.wikiRetryAction)}
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            <VoiceVocabularySection
              busy={busy}
              onAddVocabulary={handleAddVocabulary}
              onClearVocabulary={handleClearVocabulary}
              onRemoveVocabulary={handleRemoveVocabulary}
              settingsLoaded={settingsLoaded}
              tenantId={tenantId}
              terms={customVocabulary}
            />
            <VoiceLanguagesSection
              busy={busy}
              legacyLanguage={legacyLanguage}
              onClearSpokenLanguages={handleClearSpokenLanguages}
              onToggleSpokenLanguage={handleToggleSpokenLanguage}
              onUpdateSummaryOutputLanguage={handleUpdateSummaryOutputLanguage}
              settingsLoaded={settingsLoaded}
              spokenLanguages={spokenLanguages}
              summaryOutputLanguage={summaryOutputLanguage}
            />
          </>
        )}
      </SettingsCard>

      {feedback ? (
        <div className="px-1">
          <FormFeedback tone={feedback.tone}>{feedback.message}</FormFeedback>
        </div>
      ) : null}

      <p className="px-1 text-xs text-muted-foreground">
        {t(m.crossSourceFooterNote)}
      </p>
    </SettingsSection>
  );
}

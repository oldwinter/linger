import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { FormFeedback } from "@/components/ui/form-feedback";
import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { voiceSettingsQueryKey } from "../voice-settings-query-keys";
import {
  patchCustomVocabulary,
  patchSpokenLanguages,
  patchSummaryOutputLanguage,
  type VoiceSettingsWire,
} from "./voice-vocabulary-api";
import { VoiceLanguagesSection } from "./voice-languages-section";
import { voiceVocabularyLanguagesMessages as m } from "./voice-vocabulary-languages.messages";
import {
  normalizeWireCustomVocabulary,
  normalizeWireSpokenLanguages,
  normalizeWireSummaryOutputLanguage,
} from "./voice-vocabulary-model";
import { VoiceVocabularySection } from "./voice-vocabulary-section";

export interface VoiceVocabularyAndLanguagesSectionProps {
  readonly legacyLanguage: string;
  readonly settings: VoiceSettingsWire;
  readonly settingsLoaded: boolean;
  readonly tenantId: string;
}

interface FeedbackState {
  readonly message: string;
  readonly tone: "danger" | "success";
}

export function VoiceVocabularyAndLanguagesSection({
  legacyLanguage,
  settings,
  settingsLoaded,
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
    action: (requestTenantId: string) => Promise<VoiceSettingsWire>,
    successMessage: string,
    errorMessage: string,
  ): Promise<boolean> {
    if (saveLockRef.current || !settingsLoaded) {
      return false;
    }
    const requestTenantId = tenantId;
    const seq = ++saveSeqRef.current;
    saveLockRef.current = true;
    setBusy(true);
    setFeedback(null);

    try {
      const updated = await action(requestTenantId);
      if (
        !mountedRef.current ||
        activeTenantRef.current !== requestTenantId ||
        saveSeqRef.current !== seq
      ) {
        return false;
      }
      queryClient.setQueryData(voiceSettingsQueryKey(requestTenantId), updated);
      setFeedback({ message: successMessage, tone: "success" });
      return true;
    } catch {
      if (
        mountedRef.current &&
        activeTenantRef.current === requestTenantId &&
        saveSeqRef.current === seq
      ) {
        setFeedback({ message: errorMessage, tone: "danger" });
      }
      return false;
    } finally {
      if (saveSeqRef.current === seq) {
        saveLockRef.current = false;
      }
      setBusy(false);
    }
  }

  function handleSaveVocabulary(
    nextTerms: readonly string[],
    successMessage: string,
  ): Promise<boolean> {
    return runSerializedPatch(
      (requestTenantId) =>
        patchCustomVocabulary(client, requestTenantId, nextTerms),
      successMessage,
      t(m.vocabSaveFailed),
    );
  }

  function handleUpdateSpokenLanguages(
    nextLanguages: readonly string[],
  ): Promise<boolean> {
    return runSerializedPatch(
      (requestTenantId) =>
        patchSpokenLanguages(client, requestTenantId, nextLanguages),
      t(m.spokenSaved),
      t(m.spokenSaveFailed),
    );
  }

  function handleUpdateSummaryOutputLanguage(
    nextLanguage: string,
  ): Promise<boolean> {
    return runSerializedPatch(
      (requestTenantId) =>
        patchSummaryOutputLanguage(client, requestTenantId, nextLanguage),
      t(m.summaryLanguageSaved),
      t(m.summaryLanguageSaveFailed),
    );
  }

  return (
    <SettingsSection
      data-voice-vocab-languages-section=""
      title={t(m.sectionTitle)}
    >
      <SettingsCard>
        <VoiceVocabularySection
          busy={busy}
          onSaveVocabulary={handleSaveVocabulary}
          settingsLoaded={settingsLoaded}
          tenantId={tenantId}
          terms={customVocabulary}
        />
        <VoiceLanguagesSection
          busy={busy}
          legacyLanguage={legacyLanguage}
          onUpdateSpokenLanguages={handleUpdateSpokenLanguages}
          onUpdateSummaryOutputLanguage={handleUpdateSummaryOutputLanguage}
          settingsLoaded={settingsLoaded}
          spokenLanguages={spokenLanguages}
          summaryOutputLanguage={summaryOutputLanguage}
        />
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

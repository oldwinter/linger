import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { enqueueVoiceSettingsMutation } from "../voice-settings-queries";
import {
  describeVocabularyAddError,
  patchCustomVocabulary,
  patchSpokenLanguages,
  patchSummaryOutputLanguage,
  type VocabularyMutationOutcome,
  type VoiceSettingsWire,
} from "./voice-vocabulary-api";
import { VoiceLanguagesSection } from "./voice-languages-section";
import { voiceVocabularyLanguagesMessages as m } from "./voice-vocabulary-languages.messages";
import {
  haveSameVocabularyTerms,
  MAX_SPOKEN_LANGUAGES,
  normalizeWireCustomVocabulary,
  normalizeWireSpokenLanguages,
  normalizeWireSummaryOutputLanguage,
  planSpokenLanguageChange,
  planVocabularyMerge,
  removeVocabularyTerm,
} from "./voice-vocabulary-model";
import { VoiceVocabularySection } from "./voice-vocabulary-section";

export interface VoiceVocabularyAndLanguagesSectionProps {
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
  | {
      readonly closeDialog?: boolean;
      readonly kind: "feedback_error";
      readonly message: string;
    }
  | { readonly kind: "validation_error"; readonly message: string }
  | { readonly kind: "noop" }
  | {
      readonly kind: "patch";
      readonly run: () => Promise<VoiceSettingsWire>;
      readonly successMessage: string;
    };

function planAddVocabularyPatch(
  client: TeamHubClient,
  requestTenantId: string,
  latestSettings: VoiceSettingsWire,
  candidateTerms: readonly string[],
  t: Translate,
): PlannedPatch {
  const latestTerms = normalizeWireCustomVocabulary(
    latestSettings.custom_vocabulary,
  );
  const plan = planVocabularyMerge(latestTerms, candidateTerms);
  if (!plan.ok) {
    return {
      kind: "validation_error",
      message: describeVocabularyAddError(plan, t),
    };
  }
  return {
    kind: "patch",
    run: () => patchCustomVocabulary(client, requestTenantId, plan.next),
    successMessage: t(m.vocabSavedAdded, { count: plan.addedCount }),
  };
}

function planRemoveVocabularyPatch(
  client: TeamHubClient,
  requestTenantId: string,
  latestSettings: VoiceSettingsWire,
  term: string,
  t: Translate,
): PlannedPatch {
  const latestTerms = normalizeWireCustomVocabulary(
    latestSettings.custom_vocabulary,
  );
  const next = removeVocabularyTerm(latestTerms, term);
  if (next.length === latestTerms.length) {
    return { kind: "noop" };
  }
  return {
    kind: "patch",
    run: () => patchCustomVocabulary(client, requestTenantId, next),
    successMessage: t(m.vocabSavedRemoved),
  };
}

function planClearVocabularyPatch(
  client: TeamHubClient,
  requestTenantId: string,
  latestSettings: VoiceSettingsWire,
  confirmedTerms: readonly string[],
  t: Translate,
): PlannedPatch {
  const latestTerms = normalizeWireCustomVocabulary(
    latestSettings.custom_vocabulary,
  );
  if (latestTerms.length === 0) {
    return { kind: "noop" };
  }
  if (!haveSameVocabularyTerms(latestTerms, confirmedTerms)) {
    return {
      closeDialog: true,
      kind: "feedback_error",
      message: t(m.vocabClearChangedNotice, {
        count: latestTerms.length,
      }),
    };
  }
  return {
    kind: "patch",
    run: () => patchCustomVocabulary(client, requestTenantId, []),
    successMessage: t(m.vocabSavedCleared),
  };
}

function planToggleSpokenLanguagePatch(
  client: TeamHubClient,
  requestTenantId: string,
  latestSettings: VoiceSettingsWire,
  code: string,
  desiredSelected: boolean,
  t: Translate,
): PlannedPatch {
  const latestSpoken = normalizeWireSpokenLanguages(
    latestSettings.spoken_languages,
  );
  const plan = planSpokenLanguageChange(latestSpoken, code, desiredSelected);
  if (!plan.ok) {
    if (plan.reason === "limit_reached") {
      return {
        kind: "feedback_error",
        message: t(m.spokenLimitHint, { max: MAX_SPOKEN_LANGUAGES }),
      };
    }
    return { kind: "noop" };
  }
  if (!plan.changed) {
    return { kind: "noop" };
  }
  return {
    kind: "patch",
    run: () => patchSpokenLanguages(client, requestTenantId, plan.next),
    successMessage: t(m.spokenSaved),
  };
}

export function VoiceVocabularyAndLanguagesSection({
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

  function setBusyIfMounted(next: boolean) {
    if (mountedRef.current) {
      setBusy(next);
    }
  }

  async function runSerializedPatch(
    planAction: (
      requestTenantId: string,
      latestSettings: VoiceSettingsWire,
    ) => PlannedPatch,
    errorMessage: string,
    options?: {
      readonly forceFresh?: boolean;
      readonly skipEnsureFresh?: boolean;
    },
  ): Promise<VocabularyMutationOutcome> {
    if (saveLockRef.current || !settingsLoaded) {
      return { ok: false };
    }
    const requestTenantId = tenantId;
    const seq = ++saveSeqRef.current;
    saveLockRef.current = true;
    setBusyIfMounted(true);
    setFeedback(null);

    try {
      const outcome = await enqueueVoiceSettingsMutation(
        queryClient,
        requestTenantId,
        async ({ ensureFreshSettings, publishSettings }) => {
          const latestSettings = options?.skipEnsureFresh
            ? settings
            : await ensureFreshSettings(client, settings, {
                forceFresh: options?.forceFresh,
              });
          const planned = planAction(requestTenantId, latestSettings);
          if (planned.kind !== "patch") {
            return planned;
          }
          const updated = await planned.run();
          // Always reconcile successful writes into the tenant cache even if
          // this section unmounted while the request was in flight.
          await publishSettings(updated);
          return {
            kind: "saved" as const,
            successMessage: planned.successMessage,
          };
        },
      );

      const isCurrentView =
        mountedRef.current &&
        activeTenantRef.current === requestTenantId &&
        saveSeqRef.current === seq;
      if (outcome.kind === "validation_error") {
        return { errorMessage: outcome.message, ok: false };
      }
      if (outcome.kind === "feedback_error") {
        if (isCurrentView) {
          setFeedback({ message: outcome.message, tone: "danger" });
        }
        return {
          closeDialog: outcome.closeDialog,
          errorMessage: outcome.message,
          ok: false,
        };
      }
      if (outcome.kind === "noop") {
        return { ok: isCurrentView };
      }
      if (isCurrentView) {
        setFeedback({ message: outcome.successMessage, tone: "success" });
      }
      return { ok: isCurrentView };
    } catch {
      const isCurrentView =
        mountedRef.current &&
        activeTenantRef.current === requestTenantId &&
        saveSeqRef.current === seq;
      if (isCurrentView) {
        setFeedback({ message: errorMessage, tone: "danger" });
      }
      return { ok: false };
    } finally {
      if (saveSeqRef.current === seq) {
        saveLockRef.current = false;
      }
      setBusyIfMounted(false);
    }
  }

  function handleAddVocabulary(
    candidateTerms: readonly string[],
  ): Promise<VocabularyMutationOutcome> {
    return runSerializedPatch(
      (requestTenantId, latestSettings) =>
        planAddVocabularyPatch(
          client,
          requestTenantId,
          latestSettings,
          candidateTerms,
          t,
        ),
      t(m.vocabSaveFailed),
    );
  }

  async function handleRemoveVocabulary(term: string): Promise<boolean> {
    const outcome = await runSerializedPatch(
      (requestTenantId, latestSettings) =>
        planRemoveVocabularyPatch(
          client,
          requestTenantId,
          latestSettings,
          term,
          t,
        ),
      t(m.vocabSaveFailed),
    );
    return outcome.ok;
  }

  function handleClearVocabulary(
    confirmedTerms: readonly string[],
  ): Promise<VocabularyMutationOutcome> {
    return runSerializedPatch(
      (requestTenantId, latestSettings) =>
        planClearVocabularyPatch(
          client,
          requestTenantId,
          latestSettings,
          confirmedTerms,
          t,
        ),
      t(m.vocabSaveFailed),
      { forceFresh: true },
    );
  }

  async function handleToggleSpokenLanguage(
    code: string,
    desiredSelected: boolean,
  ): Promise<boolean> {
    const outcome = await runSerializedPatch(
      (requestTenantId, latestSettings) =>
        planToggleSpokenLanguagePatch(
          client,
          requestTenantId,
          latestSettings,
          code,
          desiredSelected,
          t,
        ),
      t(m.spokenSaveFailed),
    );
    return outcome.ok;
  }

  async function handleClearSpokenLanguages(): Promise<boolean> {
    const outcome = await runSerializedPatch(
      (requestTenantId) => ({
        kind: "patch",
        run: () => patchSpokenLanguages(client, requestTenantId, []),
        successMessage: t(m.spokenSaved),
      }),
      t(m.spokenSaveFailed),
      { skipEnsureFresh: true },
    );
    return outcome.ok;
  }

  async function handleUpdateSummaryOutputLanguage(
    nextLanguage: string,
  ): Promise<boolean> {
    const outcome = await runSerializedPatch(
      (requestTenantId) => ({
        kind: "patch",
        run: () =>
          patchSummaryOutputLanguage(client, requestTenantId, nextLanguage),
        successMessage: t(m.summaryLanguageSaved),
      }),
      t(m.summaryLanguageSaveFailed),
      { skipEnsureFresh: true },
    );
    return outcome.ok;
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

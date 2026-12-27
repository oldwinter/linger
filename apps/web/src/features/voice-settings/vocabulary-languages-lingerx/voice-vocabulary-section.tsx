import {
  Add01Icon,
  BookOpen01Icon,
  Cancel01Icon,
} from "@hugeicons/core-free-icons";
import {
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { voiceVocabularyLanguagesMessages as m } from "./voice-vocabulary-languages.messages";
import {
  MAX_CUSTOM_VOCABULARY_TERM_RUNES,
  MAX_CUSTOM_VOCABULARY_TERMS,
  planVocabularyAddition,
  planVocabularyMerge,
  removeVocabularyTerm,
  VOCABULARY_COLLAPSE_THRESHOLD,
  VOCABULARY_WARNING_THRESHOLD,
} from "./voice-vocabulary-model";

import { WikiVocabularyImportDialog } from "./wiki-vocabulary-import-dialog";

export interface VoiceVocabularySectionProps {
  readonly busy: boolean;
  readonly onSaveVocabulary: (
    nextTerms: readonly string[],
    feedbackMessage: string,
  ) => Promise<boolean>;
  readonly settingsLoaded: boolean;
  readonly tenantId: string;
  readonly terms: readonly string[];
}

export function VoiceVocabularySection({
  busy,
  onSaveVocabulary,
  settingsLoaded,
  tenantId,
  terms,
}: VoiceVocabularySectionProps) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [wikiOpen, setWikiOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  const isComposingRef = useRef(false);

  const count = terms.length;
  const nearLimit = count >= VOCABULARY_WARNING_THRESHOLD;
  const controlsDisabled = busy || !settingsLoaded;
  const visibleTerms =
    expanded || count <= VOCABULARY_COLLAPSE_THRESHOLD
      ? terms
      : terms.slice(0, VOCABULARY_COLLAPSE_THRESHOLD);

  async function handleAddDraft() {
    if (controlsDisabled) return;
    const plan = planVocabularyAddition(terms, draft);
    if (!plan.ok) {
      switch (plan.reason) {
        case "empty":
          setValidationError(t(m.vocabErrorEmpty));
          return;
        case "invalid_chars":
          setValidationError(t(m.vocabErrorInvalidChars));
          return;
        case "too_long":
          setValidationError(
            t(m.vocabErrorTooLong, { max: MAX_CUSTOM_VOCABULARY_TERM_RUNES }),
          );
          return;
        case "duplicate_only":
          setValidationError(t(m.vocabErrorDuplicateOnly));
          return;
        case "limit_reached":
          setValidationError(
            t(m.vocabErrorLimitReached, { max: MAX_CUSTOM_VOCABULARY_TERMS }),
          );
          return;
        case "exceeds_limit":
          setValidationError(
            t(m.vocabErrorExceedsLimit, {
              max: MAX_CUSTOM_VOCABULARY_TERMS,
              remaining: plan.remaining ?? 0,
            }),
          );
          return;
        default: {
          const _exhaustive: never = plan.reason;
          return _exhaustive;
        }
      }
    }

    setValidationError(null);
    const saved = await onSaveVocabulary(
      plan.next,
      t(m.vocabSavedAdded, { count: plan.addedCount }),
    );
    if (saved) {
      setDraft("");
    }
  }

  function handleDraftKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter") return;
    if (
      event.nativeEvent.isComposing ||
      isComposingRef.current ||
      event.keyCode === 229
    ) {
      return;
    }
    event.preventDefault();
    void handleAddDraft();
  }

  function handleDraftPaste(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData?.getData("text/plain") ?? "";
    if (!/[\r\n]/u.test(pasted)) return;
    event.preventDefault();
    const normalized = pasted.replace(/[\r\n]+/gu, ", ");
    const input = event.currentTarget;
    const start = input.selectionStart ?? draft.length;
    const end = input.selectionEnd ?? draft.length;
    const nextDraft = `${draft.slice(0, start)}${normalized}${draft.slice(end)}`;
    setDraft(nextDraft);
    if (validationError) setValidationError(null);
  }

  async function handleRemoveTerm(term: string) {
    if (controlsDisabled) return;
    setValidationError(null);
    const next = removeVocabularyTerm(terms, term);
    await onSaveVocabulary(next, t(m.vocabSavedRemoved));
  }

  async function handleConfirmWikiImport(
    chosenTerms: readonly string[],
  ): Promise<boolean> {
    const plan = planVocabularyMerge(terms, chosenTerms);
    if (!plan.ok) {
      return false;
    }
    setValidationError(null);
    return onSaveVocabulary(
      plan.next,
      t(m.vocabSavedAdded, { count: plan.addedCount }),
    );
  }

  async function handleConfirmClearAll() {
    if (controlsDisabled) return;
    setClearError(null);
    const saved = await onSaveVocabulary([], t(m.vocabSavedCleared));
    if (saved) {
      setClearOpen(false);
      setExpanded(false);
    } else {
      setClearError(t(m.vocabSaveFailed));
    }
  }

  return (
    <div className="space-y-3 px-4 py-3.5" data-voice-vocabulary-block="">
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1 basis-56">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-medium text-foreground">
              {t(m.vocabTitle)}
            </p>
            <span
              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                nearLimit
                  ? "border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-app-warning"
                  : "bg-muted text-muted-foreground"
              }`}
              data-voice-vocab-counter=""
            >
              {t(m.vocabCount, {
                count,
                max: MAX_CUSTOM_VOCABULARY_TERMS,
              })}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {t(m.vocabDescription)}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            disabled={controlsDisabled}
            onClick={() => {
              setValidationError(null);
              setWikiOpen(true);
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={BookOpen01Icon} size={14} />
            <span>{t(m.vocabImportFromWiki)}</span>
          </Button>
          {count > 0 ? (
            <Button
              disabled={controlsDisabled}
              onClick={() => {
                setClearError(null);
                setClearOpen(true);
              }}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.vocabClearAll)}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
        <input
          aria-invalid={validationError ? true : undefined}
          aria-label={t(m.vocabInputLabel)}
          className="ui-field-control min-w-0 flex-1 text-sm text-foreground placeholder:text-app-placeholder disabled:cursor-not-allowed disabled:opacity-50"
          disabled={controlsDisabled}
          onChange={(event) => {
            setDraft(event.target.value);
            if (validationError) setValidationError(null);
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onKeyDown={handleDraftKeyDown}
          onPaste={handleDraftPaste}
          placeholder={t(m.vocabInputPlaceholder)}
          type="text"
          value={draft}
        />
        <Button
          disabled={controlsDisabled || draft.trim().length === 0}
          loading={busy}
          onClick={() => {
            void handleAddDraft();
          }}
          size="compact"
          tone="secondary"
          type="button"
        >
          <Icon icon={Add01Icon} size={14} />
          <span>{t(m.vocabAddAction)}</span>
        </Button>
      </div>

      {validationError ? (
        <FormFeedback tone="danger">{validationError}</FormFeedback>
      ) : null}

      {count === 0 ? (
        <p className="text-xs text-muted-foreground">{t(m.vocabEmptyHint)}</p>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {visibleTerms.map((term) => (
              <span
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-muted/45 py-1 pl-2.5 pr-1.5 text-xs text-foreground"
                data-voice-vocab-chip=""
                key={term}
              >
                <span className="max-w-[220px] truncate">{term}</span>
                <button
                  aria-label={t(m.vocabRemoveAria, { term })}
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none"
                  disabled={controlsDisabled}
                  onClick={() => {
                    void handleRemoveTerm(term);
                  }}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={11} />
                </button>
              </span>
            ))}
          </div>

          {count > VOCABULARY_COLLAPSE_THRESHOLD ? (
            <button
              className="text-xs font-medium text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
              onClick={() => setExpanded((current) => !current)}
              type="button"
            >
              {expanded ? t(m.vocabShowLess) : t(m.vocabShowMore, { count })}
            </button>
          ) : null}
        </div>
      )}

      {wikiOpen ? (
        <WikiVocabularyImportDialog
          existingTerms={terms}
          onClose={() => setWikiOpen(false)}
          onConfirmImport={handleConfirmWikiImport}
          tenantId={tenantId}
        />
      ) : null}

      {clearOpen ? (
        <ConfirmDialog
          confirmLabel={t(m.vocabClearConfirmAction)}
          confirmTone="danger"
          description={t(m.vocabClearConfirmDescription, { count })}
          error={clearError}
          onCancel={() => {
            setClearError(null);
            setClearOpen(false);
          }}
          onConfirm={() => {
            void handleConfirmClearAll();
          }}
          pending={busy}
          title={t(m.vocabClearConfirmTitle)}
          voiceRisk="never"
        />
      ) : null}
    </div>
  );
}

import {
  Add01Icon,
  Delete02Icon,
  Link01Icon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { documentDetailPath } from "@/features/rooms/files/document-detail-routes";
import { roomChatPath } from "@/features/rooms/room-routes";
import { cn } from "@/lib/cn";
import { useT } from "@/i18n/use-translation";

import {
  createLocalId,
  createInitialDecisionDraft,
  decisionLabel,
  ensureDecisionCell,
  evaluateDecisionDraft,
  type DecisionCell,
  type DecisionCriterion,
  type DecisionDraft,
  type DecisionDraftSource,
  type DecisionEvidenceKind,
  type DecisionMetricDirection,
  type DecisionOption,
  type DecisionSelectionInput,
} from "./decision-draft-model";
import {
  readLocalDecisionDrafts,
  saveLocalDecisionDraft,
} from "./decision-draft-storage";
import { decisionDraftMessages as m } from "./decision-draft.messages";

const INPUT_CLASS =
  "w-full rounded-lg border border-input bg-card px-2.5 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const SMALL_INPUT_CLASS =
  "rounded-lg border border-input bg-card px-2 py-1.5 text-sm text-foreground focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const SELECT_CLASS = `${SMALL_INPUT_CLASS} min-w-0`;

export function DecisionDraftDialog({
  initialSelection,
  tenantId,
  onClose,
}: {
  readonly initialSelection: DecisionSelectionInput;
  readonly tenantId: string;
  readonly onClose: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<DecisionDraft>(() =>
    createInitialDecisionDraft(initialSelection),
  );
  const [history, setHistory] = useState<readonly DecisionDraft[]>([]);
  const [savedDrafts, setSavedDrafts] = useState<readonly DecisionDraft[]>(() =>
    readLocalDecisionDrafts({ tenantId }),
  );
  const [newSourceQuote, setNewSourceQuote] = useState("");
  const [savedNotice, setSavedNotice] = useState("");
  const result = useMemo(() => evaluateDecisionDraft(draft), [draft]);
  const evaluations = useMemo(
    () =>
      new Map(
        result.evaluations.map((evaluation) => [
          evaluation.optionId,
          evaluation,
        ]),
      ),
    [result.evaluations],
  );
  const totalWeight = draft.criteria.reduce(
    (sum, criterion) => sum + Math.max(0, criterion.weight),
    0,
  );

  function updateDraft(change: (current: DecisionDraft) => DecisionDraft) {
    setSavedNotice("");
    const next = change({ ...draft, updatedAt: new Date().toISOString() });
    setHistory((current) => [...current, draft].slice(-30));
    setDraft(next);
  }

  function undo() {
    const previous = history.at(-1);
    if (!previous) return;
    setHistory((current) => current.slice(0, -1));
    setDraft(previous);
    setSavedNotice("");
  }

  function clearDraft() {
    updateDraft((current) => ({
      ...current,
      criteria: [],
      options: [],
      snapshots: [],
      sources: [],
      title: "",
      question: "",
      unresolvedItems: "",
    }));
  }

  function openSavedDraft(saved: DecisionDraft) {
    setHistory([]);
    setDraft(saved);
    setSavedNotice("");
  }

  function updateCriterion(id: string, patch: Partial<DecisionCriterion>) {
    updateDraft((current) => ({
      ...current,
      criteria: current.criteria.map((criterion) =>
        criterion.id === id ? { ...criterion, ...patch } : criterion,
      ),
    }));
  }

  function updateOption(id: string, patch: Partial<DecisionOption>) {
    updateDraft((current) => ({
      ...current,
      options: current.options.map((option) =>
        option.id === id ? { ...option, ...patch } : option,
      ),
    }));
  }

  function updateCell(
    optionId: string,
    criterionId: string,
    patch: Partial<DecisionCell>,
  ) {
    updateDraft((current) => ({
      ...current,
      options: current.options.map((option) => {
        if (option.id !== optionId) return option;
        const cell = ensureDecisionCell(
          option,
          criterionId,
          current.sources[0]?.id,
        );
        return {
          ...option,
          cells: { ...option.cells, [criterionId]: { ...cell, ...patch } },
        };
      }),
    }));
  }

  function addCriterion() {
    const id = createLocalId("metric");
    updateDraft((current) => ({
      ...current,
      criteria: [
        ...current.criteria,
        {
          direction: "higher",
          hardConstraint: false,
          id,
          label: "New metric",
          threshold: null,
          weight: 0,
        },
      ],
      options: current.options.map((option) => ({
        ...option,
        cells: {
          ...option.cells,
          [id]: {
            evidence: "unknown",
            sourceId: current.sources[0]?.id ?? "",
            value: null,
          },
        },
      })),
    }));
  }

  function addOption() {
    const id = createLocalId("option");
    updateDraft((current) => ({
      ...current,
      options: [
        ...current.options,
        {
          cells: Object.fromEntries(
            current.criteria.map((criterion) => [
              criterion.id,
              {
                evidence: "unknown" as const,
                sourceId: current.sources[0]?.id ?? "",
                value: null,
              },
            ]),
          ),
          id,
          label: `Option ${String.fromCharCode(65 + current.options.length)}`,
        },
      ],
    }));
  }

  function addSource() {
    const quote = newSourceQuote.trim();
    if (!quote) return;
    const source: DecisionDraftSource = {
      id: createLocalId("source"),
      label: "Added quote",
      quote,
    };
    updateDraft((current) => ({
      ...current,
      sources: [...current.sources, source],
    }));
    setNewSourceQuote("");
  }

  function saveDraft() {
    const saved = saveLocalDecisionDraft(draft, { tenantId });
    if (saved) {
      setSavedDrafts(readLocalDecisionDrafts({ tenantId }));
      setSavedNotice(t(m.draftSaved));
    } else {
      setSavedNotice(t(m.saveFailed));
    }
  }

  function saveSnapshot() {
    const snapshot = {
      createdAt: new Date().toISOString(),
      decisionLabel: decisionLabel(draft, result),
      evaluations: result.evaluations,
      id: createLocalId("snapshot"),
      unresolvedItems: draft.unresolvedItems,
    };
    const next = {
      ...draft,
      updatedAt: new Date().toISOString(),
      snapshots: [snapshot, ...draft.snapshots].slice(0, 10),
    };
    if (saveLocalDecisionDraft(next, { tenantId })) {
      setDraft(next);
      setHistory((current) => [...current, draft].slice(-30));
      setSavedDrafts(readLocalDecisionDrafts({ tenantId }));
      setSavedNotice(t(m.snapshotSaved));
    } else {
      setSavedNotice(t(m.saveFailed));
    }
  }

  return (
    <ModalDialog
      className="w-[min(96vw,1120px)] px-5"
      description={t(m.localOnly)}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {savedNotice ? (
            <span className="mr-auto text-xs text-app-muted" role="status">
              {savedNotice}
            </span>
          ) : null}
          <Button data-voice-close onClick={onClose} tone="ghost">
            {t(m.close)}
          </Button>
          <Button onClick={saveDraft} tone="secondary">
            {t(m.saveDraft)}
          </Button>
          <Button onClick={saveSnapshot}>{t(m.saveSnapshot)}</Button>
        </div>
      }
      headerActions={
        <>
          <Button
            aria-label={t(m.undo)}
            disabled={history.length === 0}
            onClick={undo}
            size="compact"
            tone="ghost"
          >
            {t(m.undo)}
          </Button>
          <Button
            aria-label={t(m.clear)}
            onClick={clearDraft}
            size="compact"
            tone="ghost"
          >
            {t(m.clear)}
          </Button>
        </>
      }
      onClose={onClose}
      size="xl"
      title={t(m.title)}
    >
      <div
        className="max-h-[72vh] space-y-5 overflow-y-auto px-5 pr-1"
        data-testid="decision-draft-dialog"
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-xs font-medium text-app-muted">
            <span>{t(m.title)}</span>
            <input
              aria-label={t(m.title)}
              className={INPUT_CLASS}
              onChange={(event) =>
                updateDraft((current) => ({
                  ...current,
                  title: event.target.value,
                }))
              }
              value={draft.title}
            />
          </label>
          <label className="space-y-1 text-xs font-medium text-app-muted">
            <span>{t(m.questionLabel)}</span>
            <input
              aria-label={t(m.questionLabel)}
              className={INPUT_CLASS}
              onChange={(event) =>
                updateDraft((current) => ({
                  ...current,
                  question: event.target.value,
                }))
              }
              value={draft.question}
            />
          </label>
        </div>

        <section
          className="rounded-xl border border-border bg-muted/20 p-3"
          aria-labelledby="decision-sources-heading"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold" id="decision-sources-heading">
              {t(m.quoteLabel)}
            </h3>
            <span className="text-xs text-app-muted">
              {t(
                draft.sources.length === 1
                  ? m.sourceCountSingular
                  : m.sourceCount,
                { count: draft.sources.length },
              )}
            </span>
          </div>
          <div className="space-y-2">
            {draft.sources.map((source, index) => (
              <SourceQuote
                key={source.id}
                index={index + 1}
                onRemove={() =>
                  updateDraft((current) => ({
                    ...current,
                    sources: current.sources.filter(
                      (candidate) => candidate.id !== source.id,
                    ),
                  }))
                }
                source={source}
                tenantId={tenantId}
              />
            ))}
          </div>
          <div className="mt-3 flex gap-2">
            <input
              aria-label={t(m.sourceQuotePlaceholder)}
              className={INPUT_CLASS}
              onChange={(event) => setNewSourceQuote(event.target.value)}
              placeholder={t(m.sourceQuotePlaceholder)}
              value={newSourceQuote}
            />
            <Button
              disabled={!newSourceQuote.trim()}
              onClick={addSource}
              tone="secondary"
            >
              <Icon icon={Add01Icon} size={15} />
              {t(m.addSource)}
            </Button>
          </div>
        </section>

        {savedDrafts.length > 0 ? (
          <section
            className="rounded-xl border border-border bg-muted/20 p-3"
            aria-labelledby="decision-saved-drafts-heading"
          >
            <h3
              className="mb-2 text-sm font-semibold"
              id="decision-saved-drafts-heading"
            >
              {t(m.savedDrafts)}
            </h3>
            <div className="space-y-2">
              {savedDrafts.slice(0, 5).map((saved) => (
                <div
                  className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-card px-3 py-2"
                  key={saved.id}
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">
                      {saved.title || t(m.title)}
                    </div>
                    <div className="truncate text-xs text-app-muted">
                      {saved.question}
                    </div>
                  </div>
                  <Button
                    onClick={() => openSavedDraft(saved)}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.reopen)}
                  </Button>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        <section
          className="space-y-3"
          aria-labelledby="decision-metrics-heading"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3
                className="text-sm font-semibold"
                id="decision-metrics-heading"
              >
                {t(m.metricsAndGates)}
              </h3>
              <p className="text-xs text-app-muted">{t(m.costBenefitHint)}</p>
            </div>
            <Button onClick={addCriterion} size="compact" tone="secondary">
              <Icon icon={Add01Icon} size={15} />
              {t(m.addMetric)}
            </Button>
          </div>
          <div className="overflow-x-auto rounded-xl border border-border">
            <table
              className="min-w-[760px] w-full text-left text-xs"
              data-testid="decision-metrics-table"
            >
              <thead className="bg-muted/40 text-app-muted">
                <tr>
                  <th className="px-3 py-2 font-medium">{t(m.metricLabel)}</th>
                  <th className="px-3 py-2 font-medium">{t(m.metricWeight)}</th>
                  <th className="px-3 py-2 font-medium">{t(m.direction)}</th>
                  <th className="px-3 py-2 font-medium">{t(m.minimumScore)}</th>
                  <th className="px-3 py-2 font-medium">
                    {t(m.hardConstraint)}
                  </th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {draft.criteria.map((criterion) => (
                  <tr className="border-t border-border/70" key={criterion.id}>
                    <td className="px-3 py-2">
                      <input
                        aria-label={`${t(m.metricLabel)} ${criterion.id}`}
                        className={SMALL_INPUT_CLASS}
                        onChange={(event) =>
                          updateCriterion(criterion.id, {
                            label: event.target.value,
                          })
                        }
                        value={criterion.label}
                      />
                    </td>
                    <td className="px-3 py-2">
                      <input
                        aria-label={`${t(m.metricWeight)} ${criterion.id}`}
                        className={`${SMALL_INPUT_CLASS} w-20`}
                        min={0}
                        onChange={(event) =>
                          updateCriterion(criterion.id, {
                            weight: Number(event.target.value) || 0,
                          })
                        }
                        type="number"
                        value={criterion.weight}
                      />
                    </td>
                    <td className="px-3 py-2">
                      <Select
                        aria-label={`Direction ${criterion.id}`}
                        className={SELECT_CLASS}
                        onValueChange={(value) =>
                          updateCriterion(criterion.id, {
                            direction: value as DecisionMetricDirection,
                          })
                        }
                        value={criterion.direction}
                      >
                        <SelectItem value="higher">
                          {t(m.metricDirectionHigher)}
                        </SelectItem>
                        <SelectItem value="lower">
                          {t(m.metricDirectionLower)}
                        </SelectItem>
                      </Select>
                    </td>
                    <td className="px-3 py-2">
                      <input
                        aria-label={`${t(m.minimumScore)} ${criterion.id}`}
                        className={`${SMALL_INPUT_CLASS} w-20`}
                        min={0}
                        max={100}
                        onChange={(event) =>
                          updateCriterion(criterion.id, {
                            threshold:
                              event.target.value === ""
                                ? null
                                : Number(event.target.value),
                          })
                        }
                        placeholder="—"
                        type="number"
                        value={criterion.threshold ?? ""}
                      />
                    </td>
                    <td className="px-3 py-2">
                      <input
                        aria-label={`${t(m.hardConstraint)} ${criterion.id}`}
                        checked={criterion.hardConstraint}
                        onChange={(event) =>
                          updateCriterion(criterion.id, {
                            hardConstraint: event.target.checked,
                          })
                        }
                        type="checkbox"
                      />
                    </td>
                    <td className="px-3 py-2 text-right">
                      <button
                        aria-label={`Remove metric ${criterion.label}`}
                        className="rounded-md p-1 text-app-muted hover:bg-muted hover:text-foreground"
                        disabled={draft.criteria.length <= 1}
                        onClick={() =>
                          updateDraft((current) => ({
                            ...current,
                            criteria: current.criteria.filter(
                              (item) => item.id !== criterion.id,
                            ),
                          }))
                        }
                        type="button"
                      >
                        <Icon icon={Delete02Icon} size={15} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <label className="flex items-center gap-2 text-xs text-app-muted">
            <span>{t(m.minimumScore)}</span>
            <input
              aria-label={t(m.minimumScore)}
              className={`${SMALL_INPUT_CLASS} w-20`}
              max={100}
              min={0}
              onChange={(event) =>
                updateDraft((current) => ({
                  ...current,
                  minimumScore:
                    event.target.value === ""
                      ? null
                      : Number(event.target.value),
                }))
              }
              type="number"
              value={draft.minimumScore ?? ""}
            />
            {totalWeight <= 0 ? (
              <span className="text-amber-700">{t(m.weightWarning)}</span>
            ) : null}
          </label>
        </section>

        <section
          className="space-y-3"
          aria-labelledby="decision-options-heading"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold" id="decision-options-heading">
              {t(m.optionsAndEvidence)}
            </h3>
            <Button onClick={addOption} size="compact" tone="secondary">
              <Icon icon={Add01Icon} size={15} />
              {t(m.addOption)}
            </Button>
          </div>
          <div className="grid gap-3 xl:grid-cols-2">
            {draft.options.map((option) => {
              const evaluation = evaluations.get(option.id);
              return (
                <article
                  className="rounded-xl border border-border bg-card p-3"
                  data-testid={`decision-option-${option.id}`}
                  key={option.id}
                >
                  <div className="mb-3 flex items-center gap-2">
                    <input
                      aria-label={`${t(m.optionLabel)} ${option.id}`}
                      className={`${INPUT_CLASS} font-semibold`}
                      onChange={(event) =>
                        updateOption(option.id, { label: event.target.value })
                      }
                      value={option.label}
                    />
                    <span
                      className={cn(
                        "shrink-0 rounded-full px-2 py-1 text-xs font-medium",
                        evaluation?.gate === "pass"
                          ? "bg-emerald-100 text-emerald-800"
                          : "bg-muted text-app-muted",
                      )}
                    >
                      {evaluation?.score === null ||
                      evaluation?.score === undefined
                        ? "—"
                        : `${evaluation.score}/100`}
                    </span>
                  </div>
                  <div className="space-y-2">
                    {draft.criteria.map((criterion) => {
                      const cell = ensureDecisionCell(
                        option,
                        criterion.id,
                        draft.sources[0]?.id,
                      );
                      return (
                        <div
                          className="grid grid-cols-[minmax(100px,1fr)_80px_minmax(110px,0.9fr)] gap-2"
                          key={criterion.id}
                        >
                          <label
                            className="sr-only"
                            htmlFor={`decision-score-${option.id}-${criterion.id}`}
                          >
                            {criterion.label} score
                          </label>
                          <input
                            aria-label={`${criterion.label} score for ${option.label}`}
                            className={SMALL_INPUT_CLASS}
                            id={`decision-score-${option.id}-${criterion.id}`}
                            max={100}
                            min={0}
                            onChange={(event) =>
                              updateCell(option.id, criterion.id, {
                                value:
                                  event.target.value === ""
                                    ? null
                                    : Number(event.target.value),
                              })
                            }
                            placeholder="Unknown"
                            type="number"
                            value={cell.value ?? ""}
                          />
                          <Select
                            aria-label={`${t(m.evidenceKind)} for ${criterion.label} ${option.label}`}
                            className={SELECT_CLASS}
                            onValueChange={(value) =>
                              updateCell(option.id, criterion.id, {
                                evidence: value as DecisionEvidenceKind,
                              })
                            }
                            value={cell.evidence}
                          >
                            <SelectItem value="measured">
                              {t(m.evidenceMeasured)}
                            </SelectItem>
                            <SelectItem value="subjective">
                              {t(m.evidenceSubjective)}
                            </SelectItem>
                            <SelectItem value="unknown">
                              {t(m.evidenceUnknown)}
                            </SelectItem>
                          </Select>
                          <input
                            aria-label={`${t(m.sourceId)} for ${criterion.label} ${option.label}`}
                            className={SMALL_INPUT_CLASS}
                            onChange={(event) =>
                              updateCell(option.id, criterion.id, {
                                sourceId: event.target.value,
                              })
                            }
                            placeholder={t(m.cellSourcePlaceholder)}
                            value={cell.sourceId}
                          />
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-2 text-xs text-app-muted">
                    <span>
                      {evaluation?.gate === "hard_constraint"
                        ? t(m.hardConstraintFailed)
                        : evaluation?.gate === "threshold"
                          ? t(m.belowMinimum)
                          : evaluation?.gate === "unknown"
                            ? t(m.needsEvidence)
                            : t(m.passesGates)}
                    </span>
                    {draft.options.length > 1 ? (
                      <button
                        className="rounded-md p-1 text-app-muted hover:bg-muted hover:text-foreground"
                        onClick={() =>
                          updateDraft((current) => ({
                            ...current,
                            options: current.options.filter(
                              (item) => item.id !== option.id,
                            ),
                          }))
                        }
                        type="button"
                      >
                        <Icon icon={Delete02Icon} size={15} />
                        <span className="sr-only">Remove {option.label}</span>
                      </button>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        <section className="grid gap-3 lg:grid-cols-[1fr_1fr]">
          <label className="space-y-1 text-xs font-medium text-app-muted">
            <span>{t(m.unresolvedItems)}</span>
            <textarea
              aria-label={t(m.unresolvedItems)}
              className={`${INPUT_CLASS} min-h-24 resize-y`}
              onChange={(event) =>
                updateDraft((current) => ({
                  ...current,
                  unresolvedItems: event.target.value,
                }))
              }
              placeholder={t(m.unresolvedPlaceholder)}
              value={draft.unresolvedItems}
            />
          </label>
          <div className="rounded-xl border border-border bg-muted/20 p-3">
            <div className="mb-2 text-xs font-semibold text-app-muted">
              {t(m.decisionLabel)}
            </div>
            <div className="text-sm font-medium">
              {decisionLabel(draft, result)}
            </div>
            {result.hasTie ? (
              <p className="mt-1 text-xs text-amber-700">{t(m.tieWarning)}</p>
            ) : null}
            {result.evaluations.some(
              (evaluation) => evaluation.unknownCriteria.length > 0,
            ) ? (
              <p className="mt-1 text-xs text-app-muted">
                {t(m.unknownValuesHint)}
              </p>
            ) : null}
            {draft.snapshots.length > 0 ? (
              <div className="mt-3 space-y-1 border-t border-border/70 pt-2 text-xs text-app-muted">
                <div className="font-semibold">
                  {t(m.snapshots)} ({draft.snapshots.length})
                </div>
                {draft.snapshots.slice(0, 3).map((snapshot) => (
                  <div key={snapshot.id}>{snapshot.decisionLabel}</div>
                ))}
              </div>
            ) : null}
          </div>
        </section>
      </div>
    </ModalDialog>
  );
}

function SourceQuote({
  index,
  onRemove,
  source,
  tenantId,
}: {
  readonly index: number;
  readonly onRemove: () => void;
  readonly source: DecisionDraftSource;
  readonly tenantId: string;
}) {
  const t = useT();
  const href =
    source.roomId && source.messageId
      ? `${roomChatPath(tenantId, source.roomId)}?message=${encodeURIComponent(source.messageId)}`
      : source.documentId
        ? documentDetailPath({ documentId: source.documentId, tenantId })
        : undefined;
  return (
    <div className="rounded-lg border border-border/70 bg-card px-3 py-2 text-sm">
      <div className="flex items-center gap-2 text-xs text-app-muted">
        <span className="font-semibold">
          [{index}] {source.label}
        </span>
        {href ? (
          <Link
            aria-label={`Open source ${index}`}
            className="text-app-link"
            to={href}
          >
            <Icon icon={Link01Icon} size={14} />
          </Link>
        ) : null}
        <button
          aria-label={`${t(m.removeSource)} ${index}`}
          data-voice-risk="never"
          className="ml-auto rounded-md p-1 hover:bg-muted hover:text-foreground"
          onClick={onRemove}
          type="button"
        >
          <Icon icon={Delete02Icon} size={14} />
        </button>
      </div>
      <blockquote className="mt-1 whitespace-pre-wrap text-foreground/90">
        “{source.quote}”
      </blockquote>
    </div>
  );
}

import {
  AlertCircleIcon,
  Archive02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Delete02Icon,
  Flag01Icon,
  LockIcon,
  PencilEdit01Icon,
  PlusSignIcon,
  RefreshIcon,
  Shield01Icon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Link } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import { personalPulseMessages as m } from "../personal-pulse.messages";
import type {
  PersonalGoal,
  PersonalGoalCadence,
  PersonalGoalCheckpoint,
  PersonalIdea,
  PersonalIdeaSuggestionCategory,
  useCreatePersonalGoal,
  useUpdatePersonalGoal,
} from "../queries";
import { personalPulseV2Messages as v2m } from "./personal-pulse-v2.messages";
import {
  GOAL_EVIDENCE_NOTE_MAX_CODE_POINTS,
  normalizeGoalCheckpointsInput,
  normalizeSuggestionCategory,
  resolveEvidenceRoutePath,
  safeCheckpoints,
  safeEvidenceRefs,
  safeScalarString,
  safeStringList,
  suggestionCategoryMessage,
  truncateCodePoints,
} from "./personal-pulse-v2-model";

const CATEGORY_DOT_COLORS: Record<PersonalIdeaSuggestionCategory, string> = {
  connection: "bg-lake-500",
  errand: "bg-grass-500",
  manual: "bg-foreground/70",
  unblock: "bg-sun-500",
  wiki_gap: "bg-bluebell-500",
};

function isPersonalGoalCadence(value: string): value is PersonalGoalCadence {
  return (
    value === "daily" ||
    value === "weekly" ||
    value === "on_change" ||
    value === "manual"
  );
}

export interface IdeaCardState {
  readonly busy: boolean;
  readonly deleting: boolean;
  readonly editing: boolean;
  readonly expanded: boolean;
  readonly lifeAlchemyEnabled: boolean;
  readonly promoting: boolean;
}

function IdeaEvidencePanel({
  collapseEvidenceLabel,
  compactTitle,
  evidence,
  expanded,
  lifeAlchemyEnabled,
  onToggle,
  suggestedFirstStep,
  tenantId,
}: {
  readonly collapseEvidenceLabel: string;
  readonly compactTitle: string;
  readonly evidence: ReturnType<typeof safeEvidenceRefs>;
  readonly expanded: boolean;
  readonly lifeAlchemyEnabled: boolean;
  readonly onToggle: () => void;
  readonly suggestedFirstStep?: string;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="min-w-0 rounded-lg border border-border/70 bg-app-surface-soft/50 px-3 py-2">
      <button
        aria-expanded={expanded}
        aria-label={
          compactTitle
            ? t(
                expanded
                  ? uxa.collapseIdeaEvidenceTarget
                  : uxa.expandIdeaEvidenceTarget,
                { title: compactTitle },
              )
            : undefined
        }
        className="flex w-full items-center justify-between gap-2 rounded text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-voice-readonly=""
        onClick={onToggle}
        type="button"
      >
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {expanded
            ? collapseEvidenceLabel
            : t(v2m.ideaSourcesToggle, {
                count: Math.max(evidence.length, 1),
              })}
        </span>
        <Icon
          className="shrink-0"
          icon={expanded ? ArrowUp01Icon : ArrowDown01Icon}
          size={12}
        />
      </button>

      {expanded ? (
        <div className="mt-2 flex min-w-0 flex-col gap-2 border-t border-border/60 pt-2 text-xs">
          {suggestedFirstStep ? (
            <p className="leading-relaxed text-foreground [overflow-wrap:anywhere]">
              {suggestedFirstStep}
            </p>
          ) : null}
          {evidence.length > 0 ? (
            <div className="flex min-w-0 flex-wrap gap-1.5">
              {evidence.map((ev) => {
                const href = resolveEvidenceRoutePath(
                  tenantId,
                  ev,
                  lifeAlchemyEnabled,
                );
                const label = `${ev.label}${ev.date ? ` · ${ev.date}` : ""}`;
                const stableKey = `${ev.kind}:${ev.ref ?? ev.label}:${ev.date ?? ""}`;
                return href ? (
                  <Link
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/80 bg-card px-2 py-0.5 text-[11px] font-medium text-foreground hover:underline [overflow-wrap:anywhere]"
                    key={stableKey}
                    to={href}
                  >
                    {label}
                    <Icon
                      className="shrink-0"
                      icon={ArrowRight01Icon}
                      size={10}
                    />
                  </Link>
                ) : (
                  <span
                    className="max-w-full rounded-md border border-border/70 bg-card px-2 py-0.5 text-[11px] text-muted-foreground [overflow-wrap:anywhere]"
                    key={stableKey}
                  >
                    {label}
                  </span>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function IdeaCardV2({
  cardState,
  collapseEvidenceLabel,
  dismissAriaLabel,
  editFormSlot,
  errorMessage,
  idea,
  onDeleteRequest,
  onDismiss,
  onDismissError,
  onPromote,
  onRestore,
  onStartEdit,
  onToggleEvidence,
  renderRunAction,
  tenantId,
}: {
  readonly cardState: IdeaCardState;
  readonly collapseEvidenceLabel: string;
  readonly dismissAriaLabel: string;
  readonly editFormSlot?: ReactNode;
  readonly errorMessage?: string;
  readonly idea: PersonalIdea;
  readonly onDeleteRequest: (idea: PersonalIdea) => void;
  readonly onDismiss: (idea: PersonalIdea) => void;
  readonly onDismissError?: (ideaId: string) => void;
  readonly onPromote: (idea: PersonalIdea) => void;
  readonly onRestore: (idea: PersonalIdea) => void;
  readonly onStartEdit: (idea: PersonalIdea) => void;
  readonly onToggleEvidence: (ideaId: string) => void;
  readonly renderRunAction: (idea: PersonalIdea) => ReactNode;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  const category = normalizeSuggestionCategory(idea);
  const evidence = safeEvidenceRefs(idea.evidence);
  const tags = safeStringList(idea.tags);
  const safeTitle = safeScalarString(idea.title);
  const safeSummary = safeScalarString(idea.summary);
  const safeWhyNow = safeScalarString(idea.why_now);
  const safeFirstStep = safeScalarString(idea.suggested_first_step);
  const compactTitle = compactAriaTarget(safeTitle);

  return (
    <article
      className="flex min-w-0 flex-col justify-between gap-4 overflow-hidden rounded-xl border border-border bg-card p-5 transition-colors hover:border-border-hover"
      data-testid={`idea-card-${idea.id}`}
    >
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-md bg-app-surface-soft px-2 py-0.5 text-[11px] font-medium text-foreground">
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 rounded-full",
                CATEGORY_DOT_COLORS[category],
              )}
            />
            {t(suggestionCategoryMessage(category))}
          </span>

          <div className="flex shrink-0 items-center gap-1">
            {idea.status !== "promoted" && !cardState.editing ? (
              <button
                aria-label={
                  compactTitle
                    ? t(uxa.editIdeaTarget, { title: compactTitle })
                    : t(m.ideaEditButton)
                }
                className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                data-voice-readonly=""
                disabled={cardState.busy}
                onClick={() => onStartEdit(idea)}
                type="button"
              >
                <Icon icon={PencilEdit01Icon} size={14} />
              </button>
            ) : null}
            <button
              aria-label={
                compactTitle
                  ? t(uxa.deleteIdeaTarget, { title: compactTitle })
                  : t(m.delete)
              }
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              data-voice-risk="never"
              disabled={cardState.busy || cardState.deleting}
              onClick={() => onDeleteRequest(idea)}
              type="button"
            >
              <Icon icon={Delete02Icon} size={14} />
            </button>
          </div>
        </div>

        {cardState.editing && editFormSlot ? (
          editFormSlot
        ) : (
          <div className="min-w-0">
            <h2 className="text-base font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
              {safeTitle}
            </h2>
            {safeSummary ? (
              <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                {safeSummary}
              </p>
            ) : null}
          </div>
        )}

        {!cardState.editing && safeWhyNow ? (
          <p className="rounded-lg bg-app-surface-soft/80 px-3 py-2 text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]">
            <span className="font-medium text-muted-foreground">
              {t(v2m.ideaWhyNowPrefix)}{" "}
            </span>
            {safeWhyNow}
          </p>
        ) : null}

        {!cardState.editing && (evidence.length > 0 || safeFirstStep) ? (
          <IdeaEvidencePanel
            collapseEvidenceLabel={collapseEvidenceLabel}
            compactTitle={compactTitle}
            evidence={evidence}
            expanded={cardState.expanded}
            lifeAlchemyEnabled={cardState.lifeAlchemyEnabled}
            onToggle={() => onToggleEvidence(idea.id)}
            suggestedFirstStep={safeFirstStep}
            tenantId={tenantId}
          />
        ) : null}

        {tags.length > 0 || idea.last_run_room_id ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {tags.map((tag) => (
              <span
                className="max-w-full rounded-md bg-app-surface-soft px-2 py-0.5 text-[11px] text-muted-foreground [overflow-wrap:anywhere]"
                key={tag}
              >
                #{tag}
              </span>
            ))}
            {idea.last_run_room_id ? (
              <Link
                className="inline-flex max-w-full items-center gap-1 rounded-md bg-app-surface-soft px-2 py-0.5 text-[11px] font-medium text-foreground hover:underline"
                to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(idea.last_run_room_id)}/chat`}
              >
                {t(m.ideaContinueChat)}
                <Icon className="shrink-0" icon={ArrowRight01Icon} size={10} />
              </Link>
            ) : null}
          </div>
        ) : null}
      </div>

      {errorMessage ? (
        <div
          className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
          role="alert"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
            <Icon className="shrink-0" icon={AlertCircleIcon} size={13} />
            {errorMessage}
          </span>
          {onDismissError ? (
            <button
              aria-label={t(m.close)}
              className="inline-flex size-5 shrink-0 items-center justify-center rounded text-current opacity-70 hover:opacity-100"
              data-voice-close=""
              onClick={() => onDismissError(idea.id)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3.5">
        {idea.status === "promoted" && idea.promoted_goal_id ? (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <StatusPill tone="success">{t(v2m.ideaPromotedNotice)}</StatusPill>
            <Link
              className={buttonClassName({
                className: "rounded-lg",
                size: "compact",
                tone: "primary",
              })}
              to={`/t/${encodeURIComponent(tenantId)}/goals?goal=${encodeURIComponent(idea.promoted_goal_id)}`}
            >
              <Icon icon={Flag01Icon} size={13} />
              {t(v2m.ideaViewGoalLink)}
              <Icon icon={ArrowRight01Icon} size={12} />
            </Link>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              {renderRunAction(idea)}
              <Button
                aria-label={
                  compactTitle
                    ? t(uxa.promoteIdeaTarget, { title: compactTitle })
                    : undefined
                }
                className="rounded-lg"
                data-testid="idea-promote-btn"
                data-voice-risk="confirm"
                disabled={cardState.busy}
                loading={cardState.promoting}
                onClick={() => onPromote(idea)}
                size="compact"
                tone="secondary"
                type="button"
              >
                {cardState.promoting ? null : (
                  <Icon icon={Flag01Icon} size={13} />
                )}
                {t(v2m.ideaPromoteButton)}
              </Button>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {idea.status === "dismissed" ? (
                <button
                  aria-label={
                    compactTitle
                      ? t(uxa.moveIdeaFreshTarget, { title: compactTitle })
                      : t(v2m.ideaRestoreButton)
                  }
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  data-voice-risk="confirm"
                  disabled={cardState.busy}
                  onClick={() => onRestore(idea)}
                  type="button"
                >
                  <Icon icon={RefreshIcon} size={12} />
                  {t(v2m.ideaRestoreButton)}
                </button>
              ) : (
                <button
                  aria-label={dismissAriaLabel}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  data-testid="idea-dismiss-btn"
                  data-voice-risk="never"
                  disabled={cardState.busy}
                  onClick={() => onDismiss(idea)}
                  type="button"
                >
                  <Icon icon={Archive02Icon} size={12} />
                  {t(v2m.ideaNotNowButton)}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </article>
  );
}

export function GoalQuickCreate({
  isSubmitting,
  onCreate,
  tenantId,
}: {
  readonly isSubmitting: boolean;
  readonly onCreate: (
    body: Parameters<
      ReturnType<typeof useCreatePersonalGoal>["mutateAsync"]
    >[0],
  ) => Promise<boolean>;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [outcome, setOutcome] = useState("");
  const [cadence, setCadence] = useState<PersonalGoalCadence>("weekly");
  const [targetDate, setTargetDate] = useState("");
  const [stepsText, setStepsText] = useState("");
  const submitInFlightRef = useRef(false);
  const composingRef = useRef(false);
  const activeTenantRef = useRef(tenantId);
  const draftGenRef = useRef(0);

  useEffect(() => {
    activeTenantRef.current = tenantId;
    submitInFlightRef.current = false;
    draftGenRef.current += 1;
    return () => {
      activeTenantRef.current = "";
      submitInFlightRef.current = false;
    };
  }, [tenantId]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (composingRef.current || submitInFlightRef.current || isSubmitting) {
      return;
    }
    const trimmedTitle = truncateCodePoints(title, 140);
    if (!trimmedTitle) return;
    submitInFlightRef.current = true;
    const reqTenant = tenantId;
    const submittedGen = draftGenRef.current;
    const steps = normalizeGoalCheckpointsInput(
      stepsText
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => ({ kind: "manual" as const, title: line })),
    );
    const cleanedOutcome = truncateCodePoints(outcome, 800);
    try {
      const ok = await onCreate({
        cadence,
        checkpoints: steps.length > 0 ? steps : undefined,
        contract_locked: false,
        outcome: cleanedOutcome || undefined,
        target_date: targetDate.trim() || undefined,
        title: trimmedTitle,
      });
      if (
        ok &&
        activeTenantRef.current === reqTenant &&
        draftGenRef.current === submittedGen
      ) {
        setTitle("");
        setOutcome("");
        setTargetDate("");
        setStepsText("");
        setExpanded(false);
      }
    } finally {
      if (activeTenantRef.current === reqTenant) {
        submitInFlightRef.current = false;
      }
    }
  }

  return (
    <form
      className="rounded-xl border border-border bg-card p-3 transition-colors focus-within:border-border-hover"
      data-testid="goal-quick-create"
      onSubmit={(event) => void handleSubmit(event)}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-2.5 pl-1.5">
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={Flag01Icon}
            size={16}
          />
          <input
            className="w-full min-w-0 bg-transparent text-sm text-foreground placeholder:text-app-placeholder focus:outline-none"
            data-testid="goal-quick-create-input"
            maxLength={140}
            onChange={(event) => {
              draftGenRef.current += 1;
              setTitle(event.target.value);
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            placeholder={t(v2m.goalsQuickCreatePlaceholder)}
            type="text"
            value={title}
          />
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <button
            aria-expanded={expanded}
            className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-app-surface-soft px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-voice-readonly=""
            onClick={() => setExpanded((current) => !current)}
            type="button"
          >
            {t(
              expanded
                ? v2m.goalsQuickCreateDetailsFold
                : v2m.goalsQuickCreateDetailsToggle,
            )}
            <Icon icon={expanded ? ArrowUp01Icon : ArrowDown01Icon} size={12} />
          </button>
          <Button
            className="rounded-lg"
            data-testid="goal-quick-create-submit"
            data-voice-risk="confirm"
            disabled={!title.trim()}
            loading={isSubmitting}
            size="compact"
            tone="primary"
            type="submit"
          >
            {isSubmitting ? null : <Icon icon={PlusSignIcon} size={13} />}
            {t(v2m.goalsQuickCreateSubmit)}
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="mt-3 grid gap-2.5 border-t border-border/70 pt-3 sm:grid-cols-2">
          <input
            className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none sm:col-span-2"
            maxLength={800}
            onChange={(event) => {
              draftGenRef.current += 1;
              setOutcome(event.target.value);
            }}
            placeholder={t(v2m.goalsQuickCreateOutcomePlaceholder)}
            type="text"
            value={outcome}
          />
          <label className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground">
            {t(m.fieldTargetDateLabel)}
            <input
              className="rounded-lg border border-border bg-app-surface px-3 py-1.5 text-xs text-foreground focus:border-foreground focus:outline-none"
              onChange={(event) => {
                draftGenRef.current += 1;
                setTargetDate(event.target.value);
              }}
              type="date"
              value={targetDate}
            />
          </label>
          <label className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground">
            {t(m.fieldCadenceLabel)}
            <Select
              aria-label={t(m.fieldCadenceLabel)}
              className="w-full !border-border bg-card text-xs"
              disabled={isSubmitting}
              onValueChange={(value) => {
                if (isPersonalGoalCadence(value)) {
                  draftGenRef.current += 1;
                  setCadence(value);
                }
              }}
              value={cadence}
            >
              <SelectItem value="daily">{t(m.goalCadenceDaily)}</SelectItem>
              <SelectItem value="weekly">{t(m.goalCadenceWeekly)}</SelectItem>
              <SelectItem value="on_change">
                {t(m.goalCadenceOnChange)}
              </SelectItem>
              <SelectItem value="manual">{t(m.goalCadenceManual)}</SelectItem>
            </Select>
          </label>
          <textarea
            className="min-h-16 rounded-lg border border-border bg-app-surface px-3 py-2 text-xs leading-relaxed text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none sm:col-span-2"
            onChange={(event) => {
              draftGenRef.current += 1;
              setStepsText(event.target.value);
            }}
            placeholder={t(v2m.goalsQuickCreateStepsPlaceholder)}
            value={stepsText}
          />
        </div>
      ) : null}
    </form>
  );
}

interface BoundariesDraft {
  readonly budgetCap: string;
  readonly contractRevision: number;
  readonly notes: string;
  readonly quietHours: string;
  readonly writePolicy: string;
}

type GoalUpdateBody = Parameters<
  ReturnType<typeof useUpdatePersonalGoal>["mutateAsync"]
>[0]["body"];

function GoalBoundariesPanel({
  goal,
  isMutating,
  onUpdate,
}: {
  readonly goal: PersonalGoal;
  readonly isMutating: boolean;
  readonly onUpdate: (body: GoalUpdateBody) => Promise<PersonalGoal | null>;
}) {
  const { t } = useTranslation();
  const boundaries = goal.boundaries ?? {};
  const [draft, setDraft] = useState<BoundariesDraft | null>(null);
  const saveInFlightRef = useRef(false);
  const draftGenRef = useRef(0);
  const activeGoalIdRef = useRef(goal.id);

  useEffect(() => {
    activeGoalIdRef.current = goal.id;
    saveInFlightRef.current = false;
    draftGenRef.current += 1;
    return () => {
      activeGoalIdRef.current = "";
      saveInFlightRef.current = false;
      draftGenRef.current += 1;
    };
  }, [goal.id]);

  function openBoundariesEditor() {
    draftGenRef.current += 1;
    setDraft({
      budgetCap: safeScalarString(boundaries.budget_cap),
      contractRevision: goal.contract_revision,
      notes: safeScalarString(boundaries.notes),
      quietHours: safeScalarString(boundaries.quiet_hours),
      writePolicy: safeScalarString(boundaries.write_policy),
    });
  }

  function updateBoundariesDraft(patch: Partial<BoundariesDraft>) {
    draftGenRef.current += 1;
    setDraft((cur) => (cur ? { ...cur, ...patch } : cur));
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    if (
      !draft ||
      goal.contract_locked ||
      isMutating ||
      saveInFlightRef.current
    ) {
      return;
    }
    saveInFlightRef.current = true;
    const reqGoalId = goal.id;
    const submittedGen = draftGenRef.current;
    const submittedRevision = draft.contractRevision;
    try {
      const savedGoal = await onUpdate({
        boundaries: {
          budget_cap: truncateCodePoints(draft.budgetCap, 120) || undefined,
          notes: truncateCodePoints(draft.notes, 400) || undefined,
          quiet_hours: truncateCodePoints(draft.quietHours, 80) || undefined,
          write_policy: truncateCodePoints(draft.writePolicy, 120) || undefined,
        },
        expected_contract_revision: submittedRevision,
      });
      if (savedGoal && activeGoalIdRef.current === reqGoalId) {
        if (draftGenRef.current === submittedGen) {
          setDraft(null);
        } else {
          // Propagate our own committed contract_revision into a newer local
          // draft whose baseline was submittedRevision, while keeping genuine
          // external revision bumps visible as conflicts.
          setDraft((cur) =>
            cur && cur.contractRevision === submittedRevision
              ? { ...cur, contractRevision: savedGoal.contract_revision }
              : cur,
          );
        }
      }
    } finally {
      if (activeGoalIdRef.current === reqGoalId) {
        saveInFlightRef.current = false;
      }
    }
  }

  const isStaleDraft =
    draft !== null && goal.contract_revision > draft.contractRevision;

  return (
    <div className="rounded-xl border border-border bg-card p-3.5">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-medium text-foreground">
          {t(v2m.goalAdvancedBoundariesTitle)}
        </h4>
        {!goal.contract_locked && !draft ? (
          <button
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            data-testid="goal-boundaries-edit-btn"
            data-voice-readonly=""
            onClick={openBoundariesEditor}
            type="button"
          >
            <Icon icon={PencilEdit01Icon} size={11} />
            {t(m.ideaEditButton)}
          </button>
        ) : null}
      </div>

      {draft && !goal.contract_locked ? (
        <form
          className="mt-3 flex flex-col gap-2.5"
          onSubmit={(event) => void handleSave(event)}
        >
          {isStaleDraft ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
              role="alert"
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {t(v2m.goalDraftStaleRevisionBanner, {
                  newRev: goal.contract_revision,
                  oldRev: draft.contractRevision,
                })}
              </span>
              <button
                className="shrink-0 rounded font-medium underline underline-offset-2"
                data-voice-readonly=""
                onClick={openBoundariesEditor}
                type="button"
              >
                {t(v2m.goalDraftLoadLatestButton)}
              </button>
            </div>
          ) : null}
          <label className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground">
            {t(m.fieldWritePolicyLabel)}
            <input
              className="ui-field-control w-full text-xs text-foreground"
              maxLength={120}
              onChange={(event) =>
                updateBoundariesDraft({ writePolicy: event.target.value })
              }
              type="text"
              value={draft.writePolicy}
            />
          </label>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground">
              {t(m.fieldBudgetCapLabel)}
              <input
                className="ui-field-control w-full text-xs text-foreground placeholder:text-app-placeholder"
                maxLength={120}
                onChange={(event) =>
                  updateBoundariesDraft({ budgetCap: event.target.value })
                }
                placeholder={t(m.fieldBudgetCapPlaceholder)}
                type="text"
                value={draft.budgetCap}
              />
            </label>
            <label className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground">
              {t(m.fieldQuietHoursLabel)}
              <input
                className="ui-field-control w-full text-xs text-foreground"
                maxLength={80}
                onChange={(event) =>
                  updateBoundariesDraft({ quietHours: event.target.value })
                }
                type="text"
                value={draft.quietHours}
              />
            </label>
          </div>
          <label className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground">
            {t(m.fieldNotesLabel)}
            <textarea
              className="ui-field-control min-h-14 w-full text-xs text-foreground placeholder:text-app-placeholder"
              maxLength={400}
              onChange={(event) =>
                updateBoundariesDraft({ notes: event.target.value })
              }
              placeholder={t(m.fieldNotesPlaceholder)}
              value={draft.notes}
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button
              className="rounded-lg"
              disabled={isMutating}
              onClick={() => {
                draftGenRef.current += 1;
                setDraft(null);
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.cancel)}
            </Button>
            <Button
              className="rounded-lg"
              data-voice-risk="confirm"
              loading={isMutating}
              size="compact"
              tone="primary"
              type="submit"
            >
              {t(m.save)}
            </Button>
          </div>
        </form>
      ) : (
        <dl className="mt-2.5 grid gap-2 text-xs sm:grid-cols-2">
          <div>
            <dt className="text-[11px] text-muted-foreground">
              {t(m.boundaryWritePolicyLabel)}
            </dt>
            <dd className="mt-0.5 text-foreground [overflow-wrap:anywhere]">
              {boundaries.write_policy || t(m.boundaryWritePolicyDefault)}
            </dd>
          </div>
          <div>
            <dt className="text-[11px] text-muted-foreground">
              {t(m.boundaryQuietHoursLabel)}
            </dt>
            <dd className="mt-0.5 text-foreground [overflow-wrap:anywhere]">
              {boundaries.quiet_hours || t(m.boundaryQuietHoursDefault)}
            </dd>
          </div>
          {boundaries.budget_cap ? (
            <div>
              <dt className="text-[11px] text-muted-foreground">
                {t(m.boundaryBudgetCapLabel)}
              </dt>
              <dd className="mt-0.5 text-foreground [overflow-wrap:anywhere]">
                {boundaries.budget_cap}
              </dd>
            </div>
          ) : null}
          {boundaries.notes ? (
            <div className="sm:col-span-2">
              <dt className="text-[11px] text-muted-foreground">
                {t(m.boundaryNotesLabel)}
              </dt>
              <dd className="mt-0.5 text-foreground [overflow-wrap:anywhere]">
                {boundaries.notes}
              </dd>
            </div>
          ) : null}
        </dl>
      )}
    </div>
  );
}

export function GoalAdvancedConstraints({
  goal,
  isMutating,
  onUpdate,
  onVerifyCheckpoint,
}: {
  readonly goal: PersonalGoal;
  readonly isMutating: boolean;
  readonly onUpdate: (body: GoalUpdateBody) => Promise<PersonalGoal | null>;
  readonly onVerifyCheckpoint: (input: {
    readonly checkpointId: string;
    readonly evidenceNote?: string;
    readonly verified: boolean;
  }) => Promise<PersonalGoal | null>;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [verifying, setVerifying] = useState<{
    readonly id: string;
    readonly note: string;
  } | null>(null);
  const lockInFlightRef = useRef(false);
  const verifyingDraftGenRef = useRef(0);
  const verifyingTargetIdRef = useRef<string | null>(null);
  const activeGoalIdRef = useRef(goal.id);
  const checkpoints = safeCheckpoints(goal.checkpoints);

  useEffect(() => {
    activeGoalIdRef.current = goal.id;
    lockInFlightRef.current = false;
    verifyingDraftGenRef.current += 1;
    verifyingTargetIdRef.current = null;
    return () => {
      activeGoalIdRef.current = "";
      lockInFlightRef.current = false;
      verifyingDraftGenRef.current += 1;
      verifyingTargetIdRef.current = null;
    };
  }, [goal.id]);

  async function handleToggleLock() {
    if (lockInFlightRef.current || isMutating) return;
    lockInFlightRef.current = true;
    const reqGoalId = goal.id;
    try {
      await onUpdate({
        contract_locked: !goal.contract_locked,
        expected_contract_revision: goal.contract_revision,
      });
    } finally {
      if (activeGoalIdRef.current === reqGoalId) {
        lockInFlightRef.current = false;
      }
    }
  }

  async function handleConfirmEvidence(cp: PersonalGoalCheckpoint) {
    if (!verifying || isMutating) {
      return;
    }
    const reqGoalId = goal.id;
    const submittedGen = verifyingDraftGenRef.current;
    const submittedId = verifying.id;
    const evidenceNote =
      truncateCodePoints(verifying.note, GOAL_EVIDENCE_NOTE_MAX_CODE_POINTS) ||
      undefined;
    const ok = await onVerifyCheckpoint({
      checkpointId: cp.id,
      evidenceNote,
      verified: true,
    });
    if (
      ok &&
      activeGoalIdRef.current === reqGoalId &&
      verifyingDraftGenRef.current === submittedGen &&
      verifyingTargetIdRef.current === submittedId
    ) {
      verifyingTargetIdRef.current = null;
      setVerifying(null);
    }
  }

  return (
    <div
      className="rounded-xl border border-border/80 bg-app-surface-soft/50"
      data-testid="goal-advanced-constraints"
    >
      <button
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-2 rounded-xl px-4 py-3 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="goal-advanced-constraints-toggle"
        data-voice-readonly=""
        onClick={() => setExpanded((current) => !current)}
        type="button"
      >
        <span className="inline-flex items-center gap-2">
          <span>{t(v2m.goalAdvancedToggle)}</span>
          {goal.contract_locked ? (
            <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
              <Icon icon={LockIcon} size={10} />
              {t(v2m.goalAdvancedLockedTag)}
            </span>
          ) : null}
        </span>
        <Icon icon={expanded ? ArrowUp01Icon : ArrowDown01Icon} size={13} />
      </button>

      {expanded ? (
        <div className="flex flex-col gap-4 border-t border-border/70 px-4 py-4">
          <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3.5 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <span
                className={cn(
                  "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg",
                  goal.contract_locked
                    ? "bg-foreground text-background"
                    : "bg-muted text-foreground",
                )}
              >
                <Icon
                  icon={goal.contract_locked ? ShieldCheckIcon : Shield01Icon}
                  size={15}
                />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="text-xs font-medium text-foreground">
                    {t(v2m.goalAdvancedLockTitle)}
                  </h4>
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    {t(v2m.goalAdvancedRevisionLabel, {
                      revision: goal.contract_revision,
                    })}
                  </span>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  {t(v2m.goalAdvancedLockDescription)}
                </p>
              </div>
            </div>

            <Button
              className="shrink-0 rounded-lg"
              data-testid="goal-advanced-lock-toggle"
              data-voice-risk="confirm"
              disabled={isMutating}
              onClick={() => void handleToggleLock()}
              size="compact"
              tone={goal.contract_locked ? "secondary" : "primary"}
              type="button"
            >
              <Icon icon={LockIcon} size={12} />
              {t(
                goal.contract_locked
                  ? v2m.goalAdvancedUnlockButton
                  : v2m.goalAdvancedLockButton,
              )}
            </Button>
          </div>

          <GoalBoundariesPanel
            goal={goal}
            isMutating={isMutating}
            onUpdate={onUpdate}
          />

          {checkpoints.length > 0 ? (
            <div className="rounded-xl border border-border bg-card p-3.5">
              <h4 className="text-xs font-medium text-foreground">
                {t(v2m.goalAdvancedEvidenceTitle)}
              </h4>
              <ul className="mt-2.5 flex flex-col divide-y divide-border/60 text-xs">
                {checkpoints.map((cp) => (
                  <li
                    className="flex flex-col gap-1.5 py-2 first:pt-0 last:pb-0"
                    key={cp.id}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                        {cp.title}
                      </span>
                      {!cp.verified && verifying?.id !== cp.id ? (
                        <button
                          className="rounded-md border border-border bg-app-surface-soft px-2 py-0.5 text-[11px] font-medium text-foreground hover:border-foreground"
                          data-voice-risk="confirm"
                          disabled={isMutating}
                          onClick={() => {
                            verifyingDraftGenRef.current += 1;
                            verifyingTargetIdRef.current = cp.id;
                            setVerifying({
                              id: cp.id,
                              note: cp.evidence_note ?? "",
                            });
                          }}
                          type="button"
                        >
                          {t(v2m.goalAdvancedEvidenceConfirm)}
                        </button>
                      ) : null}
                    </div>
                    {cp.evidence_note ? (
                      <p className="text-muted-foreground [overflow-wrap:anywhere]">
                        {cp.evidence_note}
                      </p>
                    ) : null}
                    {cp.evidence_digest ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span>{t(v2m.goalAdvancedDigestLabel)}</span>
                        <span className="rounded bg-app-surface-soft px-1.5 py-0.5 font-mono text-[10px] [overflow-wrap:anywhere]">
                          {cp.evidence_digest}
                        </span>
                      </div>
                    ) : null}
                    {verifying?.id === cp.id ? (
                      <div className="mt-1 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-app-surface-soft p-2">
                        <input
                          className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-app-placeholder focus:outline-none"
                          maxLength={320}
                          onChange={(event) => {
                            verifyingDraftGenRef.current += 1;
                            setVerifying((cur) =>
                              cur ? { ...cur, note: event.target.value } : cur,
                            );
                          }}
                          placeholder={t(
                            v2m.goalAdvancedEvidenceNotePlaceholder,
                          )}
                          type="text"
                          value={verifying.note}
                        />
                        <button
                          aria-label={t(m.cancel)}
                          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                          data-voice-close=""
                          onClick={() => {
                            verifyingDraftGenRef.current += 1;
                            verifyingTargetIdRef.current = null;
                            setVerifying(null);
                          }}
                          type="button"
                        >
                          <Icon icon={Cancel01Icon} size={12} />
                        </button>
                        <Button
                          className="rounded-lg"
                          data-voice-risk="confirm"
                          loading={isMutating}
                          onClick={() => void handleConfirmEvidence(cp)}
                          size="compact"
                          tone="primary"
                          type="button"
                        >
                          {t(v2m.goalAdvancedEvidenceConfirm)}
                        </Button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

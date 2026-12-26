import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  FileCodeIcon,
  LockIcon,
  PlusSignIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { redactInlineSecrets } from "./privacy-mask";
import { TeachTaskSurfaceCard } from "./teach-task-card";
import {
  deriveValidSkillSlug,
  serializeDraftToSkillMarkdown,
} from "./skill-draft-generator";
import { teachTaskMessages as m } from "./teach-task.messages";
import {
  TEACH_TASK_MASK_PLACEHOLDER,
  type TeachTaskDraftStep,
  type TeachTaskSkillDraft,
} from "./types";

export function TeachTaskDraftEditor({
  agents,
  draft,
  onChange,
  onPolish,
  onSaveSkill,
  polishing,
  saveError,
  saving,
}: {
  readonly agents: readonly TeamHubTenantAgent[];
  readonly draft: TeachTaskSkillDraft;
  readonly onChange: (next: TeachTaskSkillDraft) => void;
  readonly onPolish?: () => void;
  readonly onSaveSkill: () => void;
  readonly polishing: boolean;
  readonly saveError: string | null;
  readonly saving: boolean;
}) {
  const t = useT();
  const previewId = useId();
  const [showMarkdownPreview, setShowMarkdownPreview] = useState(false);
  const [newSuccessItem, setNewSuccessItem] = useState("");
  const [newFallbackItem, setNewFallbackItem] = useState("");
  const [newCustomRedline, setNewCustomRedline] = useState("");
  const [editingStepId, setEditingStepId] = useState<string | null>(null);
  const nextRowKeyRef = useRef(0);
  const [successRowKeys, setSuccessRowKeys] = useState<readonly string[]>(() =>
    draft.successCriteria.map((_, index) => `success-${index}`),
  );
  const [fallbackRowKeys, setFallbackRowKeys] = useState<readonly string[]>(
    () => draft.fallbackHandling.map((_, index) => `fallback-${index}`),
  );
  const [customRedlineRowKeys, setCustomRedlineRowKeys] = useState<
    readonly string[]
  >(() =>
    draft.approvalRedlines.customRules.map((_, index) => `redline-${index}`),
  );

  const previewMarkdown = useMemo(
    () => (showMarkdownPreview ? serializeDraftToSkillMarkdown(draft, t) : ""),
    [draft, showMarkdownPreview, t],
  );

  function patchDraft(patch: Partial<TeachTaskSkillDraft>) {
    onChange({
      ...draft,
      ...patch,
      updatedAtIso: new Date().toISOString(),
    });
  }

  function updateStep(index: number, patch: Partial<TeachTaskDraftStep>) {
    const nextSteps = draft.steps.map((step, i) =>
      i === index
        ? {
            ...step,
            ...patch,
            title:
              patch.title !== undefined
                ? redactInlineSecrets(patch.title)
                : step.title,
            detail:
              patch.detail !== undefined
                ? redactInlineSecrets(patch.detail)
                : step.detail,
          }
        : step,
    );
    patchDraft({ steps: nextSteps });
  }

  function moveStep(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= draft.steps.length) return;
    const next = [...draft.steps];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item!);
    patchDraft({ steps: next });
  }

  function removeStep(index: number) {
    patchDraft({
      steps: draft.steps.filter((_, i) => i !== index),
    });
  }

  function addStep() {
    const id = `step-${Date.now().toString(36)}-${draft.steps.length + 1}`;
    const nextStep: TeachTaskDraftStep = {
      id,
      title: t(m.section3StepTitlePlaceholder),
      detail: "",
      kind: "checkpoint",
      targetLabel: t(m.section3StepTitlePlaceholder),
      masked: false,
      riskFlags: [],
    };
    patchDraft({ steps: [...draft.steps, nextStep] });
    setEditingStepId(id);
  }

  function addAccountItem() {
    patchDraft({
      requiredAccounts: [
        ...draft.requiredAccounts,
        {
          id: `acct-${Date.now().toString(36)}`,
          label: t(m.section2DefaultAccountLabel),
          placeholder: TEACH_TASK_MASK_PLACEHOLDER,
          note: t(m.section2DefaultAccountNote),
        },
      ],
    });
  }

  function allocateRowKey(prefix: string): string {
    nextRowKeyRef.current += 1;
    return `${prefix}-${Date.now().toString(36)}-${nextRowKeyRef.current}`;
  }

  function addStringItem(
    field: "successCriteria" | "fallbackHandling",
    raw: string,
    clear: () => void,
  ) {
    const clean = redactInlineSecrets(raw.trim());
    if (!clean) return;
    if (field === "successCriteria") {
      setSuccessRowKeys((prev) => [
        ...prev.slice(0, draft.successCriteria.length),
        allocateRowKey("success"),
      ]);
    } else {
      setFallbackRowKeys((prev) => [
        ...prev.slice(0, draft.fallbackHandling.length),
        allocateRowKey("fallback"),
      ]);
    }
    patchDraft({ [field]: [...draft[field], clean] });
    clear();
  }

  function addCustomRedline() {
    const clean = redactInlineSecrets(newCustomRedline.trim());
    if (!clean) return;
    setCustomRedlineRowKeys((prev) => [
      ...prev.slice(0, draft.approvalRedlines.customRules.length),
      allocateRowKey("redline"),
    ]);
    patchDraft({
      approvalRedlines: {
        ...draft.approvalRedlines,
        customRules: [...draft.approvalRedlines.customRules, clean],
      },
    });
    setNewCustomRedline("");
  }

  return (
    <div className="flex flex-col gap-4" data-testid="teach-task-draft-editor">
      {/* Top identity & save strip */}
      <TeachTaskSurfaceCard>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.draftTitleLabel)}
            </span>
            <input
              className="h-9 rounded-lg border border-border bg-background px-3 text-sm font-medium text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="teach-task-draft-title"
              onChange={(event) => {
                const nextTitle = event.target.value;
                patchDraft({
                  title: nextTitle,
                  slug: deriveValidSkillSlug(nextTitle),
                });
              }}
              value={draft.title}
            />
          </label>

          <div className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.draftTargetAgentLabel)}
            </span>
            <Select
              aria-label={t(m.draftTargetAgentLabel)}
              className="h-9 w-full text-sm font-normal"
              onValueChange={(nextValue) =>
                patchDraft({ targetAgentActorId: nextValue })
              }
              value={draft.targetAgentActorId}
            >
              {agents.map((agent) => (
                <SelectItem key={agent.actor.id} value={agent.actor.id}>
                  {agent.actor.display_name}
                </SelectItem>
              ))}
            </Select>
          </div>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-foreground">
            {t(m.draftSummaryLabel)}
          </span>
          <input
            className="h-9 rounded-lg border border-border bg-background px-3 text-xs text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="teach-task-draft-summary"
            onChange={(event) => patchDraft({ summary: event.target.value })}
            value={draft.summary}
          />
        </label>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            {onPolish ? (
              <Button
                disabled={polishing || saving}
                onClick={onPolish}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={SparklesIcon} size={14} />
                <span>
                  {polishing
                    ? t(m.draftPolishing)
                    : t(m.draftPolishWithAssistant)}
                </span>
              </Button>
            ) : null}
            <Button
              aria-controls={previewId}
              aria-expanded={showMarkdownPreview}
              onClick={() => setShowMarkdownPreview((prev) => !prev)}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon icon={FileCodeIcon} size={14} />
              <span>
                {showMarkdownPreview
                  ? t(m.draftHidePreviewToggle)
                  : t(m.draftPreviewToggle)}
              </span>
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {draft.savedSkill ? (
              <div
                className="flex flex-wrap items-center gap-1.5"
                data-testid="teach-task-saved-skill-status"
              >
                <StatusPill tone="success">
                  <Icon icon={CheckmarkCircle02Icon} size={12} />
                  <span>
                    {t(m.draftSavedSkillBadge, {
                      slug: draft.savedSkill.skillSlug,
                      version: draft.savedSkill.manifestVersion,
                    })}
                  </span>
                </StatusPill>
                <StatusPill
                  tone={
                    draft.savedSkill.vaultMirrorSynced ? "success" : "neutral"
                  }
                >
                  <span>
                    {draft.savedSkill.vaultMirrorSynced
                      ? t(m.draftVaultMirrorSynced)
                      : t(m.draftVaultMirrorPending)}
                  </span>
                </StatusPill>
              </div>
            ) : null}
            <Button
              data-testid="teach-task-save-skill-button"
              data-voice-risk="never"
              disabled={saving || !draft.targetAgentActorId}
              onClick={onSaveSkill}
              size="compact"
              tone="primary"
              type="button"
            >
              <span>
                {saving ? t(m.draftSavingSkill) : t(m.draftSaveSkillButton)}
              </span>
            </Button>
          </div>
        </div>

        {saveError ? (
          <p className="text-xs text-destructive" role="alert">
            {saveError}
          </p>
        ) : null}

        {showMarkdownPreview ? (
          <pre
            className="max-h-56 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-foreground"
            data-testid="teach-task-markdown-preview"
            id={previewId}
          >
            {previewMarkdown}
          </pre>
        ) : null}
      </TeachTaskSurfaceCard>

      {/* Section 1: Scenario & Preconditions */}
      <section
        className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4"
        data-testid="teach-task-section-1"
      >
        <h3 className="text-sm font-medium text-foreground">
          {t(m.section1Title)}
        </h3>
        <textarea
          className="min-h-18 w-full resize-y rounded-lg border border-border bg-background p-2.5 text-xs leading-5 text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onChange={(event) =>
            patchDraft({ scenarioAndTriggers: event.target.value })
          }
          placeholder={t(m.section1Placeholder)}
          rows={2}
          value={draft.scenarioAndTriggers}
        />
      </section>

      {/* Section 2: Required Accounts & Materials */}
      <section
        className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-4"
        data-testid="teach-task-section-2"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium text-foreground">
              {t(m.section2Title)}
            </h3>
            <p className="text-xs text-muted-foreground">{t(m.section2Hint)}</p>
          </div>
          <Button
            onClick={addAccountItem}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={PlusSignIcon} size={13} />
            <span>{t(m.section2AddAccount)}</span>
          </Button>
        </div>

        {draft.requiredAccounts.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t(m.section2Empty)}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {draft.requiredAccounts.map((item, idx) => (
              <li
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border/80 bg-background px-3 py-2"
                key={item.id}
              >
                <Icon icon={LockIcon} size={14} />
                <input
                  aria-label={t(m.section2Title)}
                  className="h-7 min-w-0 flex-1 rounded border border-transparent bg-transparent px-1.5 text-xs font-medium text-foreground outline-none hover:border-border focus:border-ring focus:bg-card"
                  onChange={(event) => {
                    const next = draft.requiredAccounts.map((entry, i) =>
                      i === idx
                        ? {
                            ...entry,
                            label: redactInlineSecrets(event.target.value),
                          }
                        : entry,
                    );
                    patchDraft({ requiredAccounts: next });
                  }}
                  value={item.label}
                />
                <code className="rounded bg-muted px-2 py-0.5 font-mono text-[11px] text-foreground">
                  {item.placeholder || TEACH_TASK_MASK_PLACEHOLDER}
                </code>
                <button
                  aria-label={t(m.removeItemAria)}
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-voice-risk="never"
                  onClick={() =>
                    patchDraft({
                      requiredAccounts: draft.requiredAccounts.filter(
                        (_, i) => i !== idx,
                      ),
                    })
                  }
                  type="button"
                >
                  <Icon icon={Delete02Icon} size={13} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Section 3: Editable Step-by-Step Playbook */}
      <section
        className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-4"
        data-testid="teach-task-section-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium text-foreground">
              {t(m.section3Title)}
            </h3>
            <p className="text-xs text-muted-foreground">{t(m.section3Hint)}</p>
          </div>
          <Button
            data-testid="teach-task-add-step-button"
            onClick={addStep}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={PlusSignIcon} size={13} />
            <span>{t(m.section3AddStep)}</span>
          </Button>
        </div>

        <ol className="flex flex-col gap-2">
          {draft.steps.map((step, index) => {
            const isEditing = editingStepId === step.id;
            return (
              <li
                className="flex flex-col gap-2 rounded-lg border border-border/80 bg-background p-3"
                data-testid={`teach-task-draft-step-${index}`}
                key={step.id}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-muted text-[11px] font-semibold tabular-nums text-foreground">
                      {index + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      {isEditing ? (
                        <div className="flex flex-col gap-1.5">
                          <input
                            aria-label={t(m.section3StepTitlePlaceholder)}
                            className="h-8 w-full rounded-md border border-ring bg-card px-2.5 text-xs font-medium text-foreground outline-none"
                            onChange={(event) =>
                              updateStep(index, { title: event.target.value })
                            }
                            placeholder={t(m.section3StepTitlePlaceholder)}
                            value={step.title}
                          />
                          <input
                            aria-label={t(m.section3StepDetailPlaceholder)}
                            className="h-8 w-full rounded-md border border-border bg-card px-2.5 text-xs text-muted-foreground outline-none focus:border-ring focus:text-foreground"
                            onChange={(event) =>
                              updateStep(index, { detail: event.target.value })
                            }
                            placeholder={t(m.section3StepDetailPlaceholder)}
                            value={step.detail}
                          />
                        </div>
                      ) : (
                        <button
                          className="w-full rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => setEditingStepId(step.id)}
                          type="button"
                        >
                          <p className="text-xs font-medium text-foreground">
                            {step.title}
                          </p>
                          {step.detail ? (
                            <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
                              {step.detail}
                            </p>
                          ) : null}
                        </button>
                      )}
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {step.masked ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-(--app-status-success-surface) px-2 py-0.5 text-[10px] font-medium text-(--app-status-success-text)">
                            <Icon icon={ShieldCheckIcon} size={11} />
                            <span>{t(m.stepMaskedTag)}</span>
                          </span>
                        ) : null}
                        {step.riskFlags.includes("outbound_send") ? (
                          <StatusPill tone="warning">
                            {t(m.stepRiskOutbound)}
                          </StatusPill>
                        ) : null}
                        {step.riskFlags.includes("form_submit") ? (
                          <StatusPill tone="warning">
                            {t(m.stepRiskSubmit)}
                          </StatusPill>
                        ) : null}
                        {step.riskFlags.includes("payment") ? (
                          <StatusPill tone="danger">
                            {t(m.stepRiskPayment)}
                          </StatusPill>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      aria-label={t(m.section3MoveUp)}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                      disabled={index === 0}
                      onClick={() => moveStep(index, -1)}
                      type="button"
                    >
                      <Icon icon={ArrowUp01Icon} size={13} />
                    </button>
                    <button
                      aria-label={t(m.section3MoveDown)}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                      disabled={index === draft.steps.length - 1}
                      onClick={() => moveStep(index, 1)}
                      type="button"
                    >
                      <Icon icon={ArrowDown01Icon} size={13} />
                    </button>
                    <button
                      aria-label={t(m.section3DeleteStep)}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-voice-risk="never"
                      onClick={() => removeStep(index)}
                      type="button"
                    >
                      <Icon icon={Delete02Icon} size={13} />
                    </button>
                  </div>
                </div>

                {step.screenshotAnchor &&
                typeof step.screenshotAnchor.dataUrl === "string" &&
                /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(
                  step.screenshotAnchor.dataUrl.trim(),
                ) ? (
                  <img
                    alt={step.title}
                    className="max-h-24 w-auto self-start rounded border border-border object-contain"
                    src={step.screenshotAnchor.dataUrl.trim()}
                  />
                ) : null}
              </li>
            );
          })}
        </ol>
      </section>

      {/* Section 4: Success Criteria */}
      <section
        className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-4"
        data-testid="teach-task-section-4"
      >
        <div>
          <h3 className="text-sm font-medium text-foreground">
            {t(m.section4Title)}
          </h3>
          <p className="text-xs text-muted-foreground">{t(m.section4Hint)}</p>
        </div>
        <ul className="flex flex-col gap-1.5">
          {draft.successCriteria.map((item, idx) => (
            <li
              className="flex items-center gap-2"
              key={successRowKeys[idx] ?? `success-slot-${idx}`}
            >
              <input
                aria-label={t(m.section4Title)}
                className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
                onChange={(event) => {
                  const next = draft.successCriteria.map((entry, i) =>
                    i === idx ? redactInlineSecrets(event.target.value) : entry,
                  );
                  patchDraft({ successCriteria: next });
                }}
                value={item}
              />
              <button
                aria-label={t(m.removeItemAria)}
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                data-voice-risk="never"
                onClick={() => {
                  setSuccessRowKeys((prev) => prev.filter((_, i) => i !== idx));
                  patchDraft({
                    successCriteria: draft.successCriteria.filter(
                      (_, i) => i !== idx,
                    ),
                  });
                }}
                type="button"
              >
                <Icon icon={Delete02Icon} size={13} />
              </button>
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-2">
          <input
            aria-label={t(m.section4Placeholder)}
            className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
            onChange={(event) => setNewSuccessItem(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !isImeComposition(event)) {
                event.preventDefault();
                addStringItem("successCriteria", newSuccessItem, () =>
                  setNewSuccessItem(""),
                );
              }
            }}
            placeholder={t(m.section4Placeholder)}
            value={newSuccessItem}
          />
          <Button
            disabled={!newSuccessItem.trim()}
            onClick={() =>
              addStringItem("successCriteria", newSuccessItem, () =>
                setNewSuccessItem(""),
              )
            }
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.section4AddItem)}
          </Button>
        </div>
      </section>

      {/* Section 5: Recovery & Page-Change Fallbacks */}
      <section
        className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-4"
        data-testid="teach-task-section-5"
      >
        <div>
          <h3 className="text-sm font-medium text-foreground">
            {t(m.section5Title)}
          </h3>
          <p className="text-xs text-muted-foreground">{t(m.section5Hint)}</p>
        </div>
        <ul className="flex flex-col gap-1.5">
          {draft.fallbackHandling.map((item, idx) => (
            <li
              className="flex items-center gap-2"
              key={fallbackRowKeys[idx] ?? `fallback-slot-${idx}`}
            >
              <input
                aria-label={t(m.section5Title)}
                className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
                onChange={(event) => {
                  const next = draft.fallbackHandling.map((entry, i) =>
                    i === idx ? redactInlineSecrets(event.target.value) : entry,
                  );
                  patchDraft({ fallbackHandling: next });
                }}
                value={item}
              />
              <button
                aria-label={t(m.removeItemAria)}
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                data-voice-risk="never"
                onClick={() => {
                  setFallbackRowKeys((prev) =>
                    prev.filter((_, i) => i !== idx),
                  );
                  patchDraft({
                    fallbackHandling: draft.fallbackHandling.filter(
                      (_, i) => i !== idx,
                    ),
                  });
                }}
                type="button"
              >
                <Icon icon={Delete02Icon} size={13} />
              </button>
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-2">
          <input
            aria-label={t(m.section5Placeholder)}
            className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
            onChange={(event) => setNewFallbackItem(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !isImeComposition(event)) {
                event.preventDefault();
                addStringItem("fallbackHandling", newFallbackItem, () =>
                  setNewFallbackItem(""),
                );
              }
            }}
            placeholder={t(m.section5Placeholder)}
            value={newFallbackItem}
          />
          <Button
            disabled={!newFallbackItem.trim()}
            onClick={() =>
              addStringItem("fallbackHandling", newFallbackItem, () =>
                setNewFallbackItem(""),
              )
            }
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.section5AddItem)}
          </Button>
        </div>
      </section>

      {/* Section 6: Mandatory Approval Redlines */}
      <section
        className="flex flex-col gap-2.5 rounded-xl border border-(--app-status-warning-text)/30 bg-card p-4"
        data-testid="teach-task-section-6"
      >
        <div>
          <h3 className="text-sm font-medium text-foreground">
            {t(m.section6Title)}
          </h3>
          <p className="text-xs text-muted-foreground">{t(m.section6Hint)}</p>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {(
            [
              ["confirmExternalSend", m.redlineExternalSend],
              ["confirmFormSubmit", m.redlineFormSubmit],
              ["confirmPayment", m.redlinePayment],
              ["confirmDestructive", m.redlineDestructive],
            ] as const
          ).map(([key, msg]) => (
            <label
              className="flex items-start gap-2 rounded-lg border border-border/80 bg-background px-3 py-2 text-xs text-foreground"
              key={key}
            >
              <input
                checked={draft.approvalRedlines[key]}
                className="mt-0.5 size-3.5 accent-primary"
                data-testid={`teach-task-redline-${key}`}
                onChange={(event) =>
                  patchDraft({
                    approvalRedlines: {
                      ...draft.approvalRedlines,
                      [key]: event.target.checked,
                    },
                  })
                }
                type="checkbox"
              />
              <span>{t(msg)}</span>
            </label>
          ))}
        </div>

        {draft.approvalRedlines.customRules.length > 0 ? (
          <ul className="flex flex-col gap-1.5">
            {draft.approvalRedlines.customRules.map((rule, idx) => (
              <li
                className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-background px-3 py-1.5 text-xs text-foreground"
                key={customRedlineRowKeys[idx] ?? `redline-slot-${idx}`}
              >
                <span>{rule}</span>
                <button
                  aria-label={t(m.removeItemAria)}
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-voice-risk="never"
                  onClick={() => {
                    setCustomRedlineRowKeys((prev) =>
                      prev.filter((_, i) => i !== idx),
                    );
                    patchDraft({
                      approvalRedlines: {
                        ...draft.approvalRedlines,
                        customRules: draft.approvalRedlines.customRules.filter(
                          (_, i) => i !== idx,
                        ),
                      },
                    });
                  }}
                  type="button"
                >
                  <Icon icon={Delete02Icon} size={13} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        <div className="flex items-center gap-2">
          <input
            aria-label={t(m.redlineCustomPlaceholder)}
            className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
            onChange={(event) => setNewCustomRedline(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !isImeComposition(event)) {
                event.preventDefault();
                addCustomRedline();
              }
            }}
            placeholder={t(m.redlineCustomPlaceholder)}
            value={newCustomRedline}
          />
          <Button
            disabled={!newCustomRedline.trim()}
            onClick={addCustomRedline}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.redlineCustomAdd)}
          </Button>
        </div>
      </section>
    </div>
  );
}

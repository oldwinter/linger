import { useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { fieldControlClassName } from "@/components/ui/field";
import { Select, SelectItem } from "@/components/ui/select";
import { idempotencyHeader, teamHubData } from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  TeamHubError,
} from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";

import { collaborationMessages as m } from "./collaboration.messages";
import {
  readWorkflowTemplateStorage,
  workflowTemplateStorageKey,
  writeWorkflowTemplateStorage,
} from "./workflow-template-storage";
import {
  artifactIdForStep,
  cancelWorkflowRun,
  confirmWorkflowStep,
  createWorkflowRun,
  markWorkflowStepCompleted,
  markWorkflowStepFailed,
  markWorkflowStepRunning,
  pauseWorkflowRun,
  previewWorkflowDataFlow,
  readyWorkflowStepIds,
  resumeWorkflowRun,
  retryWorkflowStep,
  startWorkflowRun,
  type WorkflowRun,
  type WorkflowStep,
  type WorkflowTemplate,
  validateWorkflowTemplate,
} from "./workflow-template";

function newId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function makeStep(
  index: number,
  assistantId: string,
  dependsOn: string[] = [],
): WorkflowStep {
  const id = `step-${index}`;
  return {
    id,
    name: index === 1 ? "Research" : `Step ${index}`,
    assistantId,
    input:
      index === 1
        ? "Gather the relevant facts for the request."
        : "Use the confirmed upstream result.",
    output: index === 1 ? "Research brief" : `Step ${index} result`,
    requiresHumanConfirmation: index > 1,
    dependsOn,
    selectedArtifactIds: dependsOn.map(artifactIdForStep),
  };
}

function makeStarterTemplate(
  agents: readonly TeamHubActorRef[],
): WorkflowTemplate {
  const assistantIds = agents
    .filter((actor) => actor.kind === "agent")
    .map((actor) => actor.id);
  const first = assistantIds[0] ?? "";
  const second = assistantIds[1] ?? first;
  return {
    id: newId("template"),
    name: "Research and review",
    steps: [
      makeStep(1, first),
      {
        ...makeStep(2, second, ["step-1"]),
        name: "Review",
        output: "Review notes",
      },
      {
        ...makeStep(3, first, ["step-1", "step-2"]),
        name: "Synthesize",
        output: "Decision brief",
        requiresHumanConfirmation: true,
        selectedArtifactIds: [artifactIdForStep("step-2")],
      },
    ],
  };
}

function readTemplates(
  key: string,
  agents: readonly TeamHubActorRef[],
): WorkflowTemplate[] {
  try {
    const parsed = readWorkflowTemplateStorage(key);
    if (!parsed) return [makeStarterTemplate(agents)];
    if (!Array.isArray(parsed)) return [makeStarterTemplate(agents)];
    const templates = parsed.filter((item): item is WorkflowTemplate => {
      if (!item || typeof item !== "object") return false;
      const candidate = item as Partial<WorkflowTemplate>;
      return (
        typeof candidate.id === "string" &&
        typeof candidate.name === "string" &&
        Array.isArray(candidate.steps)
      );
    });
    return templates.length > 0 ? templates : [makeStarterTemplate(agents)];
  } catch {
    return [makeStarterTemplate(agents)];
  }
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof TeamHubError ? error.message : fallback;
}

function updateStep(
  template: WorkflowTemplate,
  stepId: string,
  update: Partial<WorkflowStep>,
): WorkflowTemplate {
  return {
    ...template,
    steps: template.steps.map((step) =>
      step.id === stepId ? { ...step, ...update } : step,
    ),
  };
}

export function WorkflowTemplatesPanel({
  actors,
  hidden,
  roomId,
  tenantId,
}: {
  actors: TeamHubActorRef[];
  hidden: boolean;
  roomId: string;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const agents = useMemo(
    () => actors.filter((actor) => actor.kind === "agent"),
    [actors],
  );
  const key = useMemo(
    () => workflowTemplateStorageKey(tenantId, roomId),
    [roomId, tenantId],
  );
  const [templates, setTemplates] = useState<WorkflowTemplate[]>(() =>
    readTemplates(key, agents),
  );
  const [selectedId, setSelectedId] = useState(() => templates[0]?.id ?? "");
  const [draft, setDraft] = useState<WorkflowTemplate>(
    () => templates[0] ?? makeStarterTemplate(agents),
  );
  const [previewOpen, setPreviewOpen] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [run, setRun] = useState<WorkflowRun | null>(null);

  useEffect(() => {
    const next = readTemplates(key, agents);
    setTemplates(next);
    setSelectedId(next[0]?.id ?? "");
    setDraft(next[0] ?? makeStarterTemplate(agents));
    setPreviewOpen(false);
    setRun(null);
  }, [agents, key]);

  const validation = useMemo(() => validateWorkflowTemplate(draft), [draft]);
  const flow = useMemo(() => previewWorkflowDataFlow(draft), [draft]);
  const outputs = useMemo(
    () =>
      new Map(draft.steps.map((step) => [artifactIdForStep(step.id), step])),
    [draft.steps],
  );

  function persist(next: WorkflowTemplate[]) {
    setTemplates(next);
    writeWorkflowTemplateStorage(key, next);
  }

  function saveTemplate() {
    const result = validateWorkflowTemplate(draft);
    setValidationErrors(result.errors);
    if (!result.valid) return;
    const next = templates.some((template) => template.id === draft.id)
      ? templates.map((template) =>
          template.id === draft.id ? draft : template,
        )
      : [...templates, draft];
    persist(next);
    setSelectedId(draft.id);
  }

  function newTemplate() {
    const next = makeStarterTemplate(agents);
    setSelectedId(next.id);
    setDraft(next);
    setValidationErrors([]);
    setPreviewOpen(false);
    setRun(null);
  }

  function selectTemplate(id: string) {
    const next = templates.find((template) => template.id === id);
    if (!next) return;
    setSelectedId(id);
    setDraft(structuredClone(next));
    setValidationErrors([]);
    setPreviewOpen(false);
    setRun(null);
  }

  function deleteTemplate() {
    const next = templates.filter((template) => template.id !== draft.id);
    const fallback = next[0] ?? makeStarterTemplate(agents);
    persist(next.length > 0 ? next : [fallback]);
    setSelectedId(fallback.id);
    setDraft(fallback);
    setPreviewOpen(false);
    setRun(null);
  }

  function addStep() {
    const last = draft.steps[draft.steps.length - 1];
    const nextIndex = draft.steps.length + 1;
    const next = makeStep(
      nextIndex,
      agents[0]?.id ?? "",
      last ? [last.id] : [],
    );
    setDraft({
      ...draft,
      steps: [...draft.steps, next],
    });
  }

  function removeStep(stepId: string) {
    const steps = draft.steps
      .filter((step) => step.id !== stepId)
      .map((step) => ({
        ...step,
        dependsOn: step.dependsOn.filter((dependency) => dependency !== stepId),
        selectedArtifactIds: step.selectedArtifactIds.filter(
          (artifactId) => artifactId !== artifactIdForStep(stepId),
        ),
      }));
    setDraft({ ...draft, steps });
  }

  async function dispatchQueued(current: WorkflowRun) {
    let next = current;
    for (const stepId of readyWorkflowStepIds(next)) {
      const step = next.steps.find((candidate) => candidate.id === stepId);
      if (!step) continue;
      try {
        const selectedArtifacts = step.selectedArtifactIds
          .map((artifactId) => outputs.get(artifactId))
          .filter((source): source is WorkflowStep => Boolean(source))
          .map((source) => `${source.name}: ${source.output}`);
        const description = [
          `Workflow template: ${draft.name}`,
          `Input: ${step.input}`,
          `Expected output: ${step.output}`,
          selectedArtifacts.length > 0
            ? `Selected upstream artifacts: ${selectedArtifacts.join(", ")}`
            : "Selected upstream artifacts: none",
          "Human confirmation and native approval cards remain authoritative.",
        ].join("\n");
        const created = await teamHubData(
          client.api.POST("/v0/tenants/{tenantId}/work-items", {
            params: {
              path: { tenantId },
              header: idempotencyHeader(createTeamHubIdempotencyKey()),
            },
            body: {
              assignee_actor_ids: step.assistantId
                ? [step.assistantId]
                : undefined,
              description,
              deliverables: [
                {
                  kind: "report",
                  label: step.output,
                  summary: `Output from workflow step ${step.name}`,
                },
              ],
              kind: "issue",
              origin_room_id: roomId,
              priority: "medium",
              title: step.name,
            },
          }),
        );
        next = markWorkflowStepRunning(
          next,
          stepId,
          created.id,
          created.version,
        );
      } catch (error) {
        next = markWorkflowStepFailed(
          next,
          stepId,
          errorMessage(error, t(m.workflowDispatchFailed)),
        );
      }
      setRun(next);
      if (next.status === "failed") break;
    }
  }

  async function beginRun() {
    const result = validateWorkflowTemplate(draft);
    setValidationErrors(result.errors);
    if (!result.valid) return;
    const next = startWorkflowRun(createWorkflowRun(draft));
    setRun(next);
    setPreviewOpen(false);
    await dispatchQueued(next);
  }

  async function transitionWorkItem(
    current: WorkflowRun,
    step: WorkflowRun["steps"][number],
    state: "waiting" | "in_progress" | "resolved",
    resolution?: "completed" | "not_planned",
  ) {
    if (!step.workItemId || !step.workItemVersion) return current;
    const updated = await teamHubData(
      client.api.POST("/v0/work-items/{workItemId}/transitions", {
        params: {
          path: { workItemId: step.workItemId },
          header: idempotencyHeader(createTeamHubIdempotencyKey()),
        },
        body: {
          expected_version: step.workItemVersion,
          resolution,
          state,
        },
      }),
    );
    return {
      ...current,
      steps: current.steps.map((candidate) =>
        candidate.id === step.id
          ? { ...candidate, workItemVersion: updated.version }
          : candidate,
      ),
    };
  }

  async function confirmStep(stepId: string) {
    if (!run) return;
    const next = confirmWorkflowStep(run, stepId);
    setRun(next);
    await dispatchQueued(next);
  }

  async function confirmResult(stepId: string) {
    if (!run) return;
    const step = run.steps.find((candidate) => candidate.id === stepId);
    if (!step) return;
    try {
      const transitioned = await transitionWorkItem(
        run,
        step,
        "resolved",
        "completed",
      );
      const next = markWorkflowStepCompleted(transitioned, stepId);
      setRun(next);
      await dispatchQueued(next);
    } catch (error) {
      setRun(
        markWorkflowStepFailed(
          run,
          stepId,
          errorMessage(error, t(m.workflowDispatchFailed)),
        ),
      );
    }
  }

  async function pauseRun() {
    if (!run) return;
    let next = run;
    for (const step of run.steps.filter(
      (candidate) => candidate.status === "running",
    )) {
      try {
        next = await transitionWorkItem(next, step, "waiting");
      } catch (error) {
        next = markWorkflowStepFailed(
          next,
          step.id,
          errorMessage(error, t(m.workflowDispatchFailed)),
        );
      }
    }
    setRun(pauseWorkflowRun(next));
  }

  async function cancelRun() {
    if (!run) return;
    let next = run;
    for (const step of run.steps.filter(
      (candidate) => candidate.status === "running",
    )) {
      try {
        next = await transitionWorkItem(next, step, "resolved", "not_planned");
      } catch (error) {
        next = markWorkflowStepFailed(
          next,
          step.id,
          errorMessage(error, t(m.workflowDispatchFailed)),
        );
      }
    }
    setRun(cancelWorkflowRun(next));
  }

  async function resumeRun() {
    if (!run) return;
    let next = resumeWorkflowRun(run);
    for (const step of next.steps.filter(
      (candidate) => candidate.status === "running" && candidate.workItemId,
    )) {
      try {
        next = await transitionWorkItem(next, step, "in_progress");
      } catch (error) {
        next = markWorkflowStepFailed(
          next,
          step.id,
          errorMessage(error, t(m.workflowDispatchFailed)),
        );
      }
    }
    setRun(next);
    await dispatchQueued(next);
  }

  async function retryStep(stepId: string) {
    if (!run) return;
    const next = retryWorkflowStep(run, stepId);
    setRun(next);
    await dispatchQueued(next);
  }

  const runLabel = run
    ? {
        needs_confirmation: t(m.workflowRunNeedsConfirmation),
        running: t(m.workflowRunRunning),
        paused: t(m.workflowRunPaused),
        completed: t(m.workflowRunCompleted),
        failed: t(m.workflowRunFailed),
        canceled: t(m.workflowRunCanceled),
      }[run.status]
    : null;

  return (
    <section
      aria-label={t(m.workflowTitle)}
      className={
        hidden
          ? "hidden"
          : "workspace-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto bg-app-surface"
      }
      data-testid="workflow-templates-panel"
      hidden={hidden}
    >
      <div className="border-b border-app-border px-4 py-3.5">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-app-ink">
              {t(m.workflowTitle)}
            </h2>
            <p className="mt-1 text-xs leading-5 text-app-muted">
              {t(m.workflowDescription)}
            </p>
          </div>
          <Button
            onClick={newTemplate}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.workflowNewTemplate)}
          </Button>
        </div>
        <p className="mt-2 text-[11px] text-app-muted">
          {t(m.workflowSavedLocally)}
        </p>
      </div>

      <div className="flex flex-col gap-4 p-4">
        <label className="ui-field">
          <span className="mb-1.5 block text-xs font-medium text-app-muted">
            {t(m.workflowTemplateName)}
          </span>
          <input
            className={fieldControlClassName}
            onChange={(event) =>
              setDraft({ ...draft, name: event.target.value })
            }
            placeholder={t(m.workflowTemplateNamePlaceholder)}
            value={draft.name}
          />
        </label>
        {templates.length > 0 ? (
          <div className="flex items-center gap-2">
            <Select
              aria-label={t(m.workflowTitle)}
              className="min-w-0 flex-1"
              onValueChange={selectTemplate}
              value={selectedId}
            >
              {templates.map((template) => (
                <SelectItem key={template.id} value={template.id}>
                  {template.name}
                </SelectItem>
              ))}
            </Select>
            <Button
              data-voice-risk="never"
              onClick={deleteTemplate}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.workflowDeleteTemplate)}
            </Button>
          </div>
        ) : null}

        {draft.steps.map((step, index) => (
          <WorkflowStepEditor
            actors={actors}
            allSteps={draft.steps}
            index={index}
            key={step.id}
            onChange={(update) => setDraft(updateStep(draft, step.id, update))}
            onRemove={() => removeStep(step.id)}
            step={step}
          />
        ))}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            onClick={addStep}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.workflowAddStep)}
          </Button>
          <Button
            onClick={saveTemplate}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.workflowSaveTemplate)}
          </Button>
          <Button
            disabled={!validation.valid || agents.length === 0}
            onClick={() => {
              setValidationErrors(validation.errors);
              if (validation.valid) setPreviewOpen(true);
            }}
            size="compact"
            tone="primary"
            type="button"
          >
            {t(m.workflowReviewFlow)}
          </Button>
        </div>

        {agents.length === 0 ? (
          <p className="text-xs text-app-muted" role="status">
            {t(m.workflowNoAgents)}
          </p>
        ) : null}
        {validationErrors.length > 0 ? (
          <div
            className="rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3 text-xs text-(--app-status-danger-text)"
            role="alert"
          >
            <p className="font-medium">{t(m.workflowInvalid)}</p>
            <ul className="mt-1 list-disc pl-4">
              {validationErrors.map((error) => (
                <li key={error}>{error}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {previewOpen ? (
          <div
            className="rounded-xl border border-app-border bg-card p-3"
            data-testid="workflow-preview"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-app-ink">
                  {t(m.workflowPreviewTitle)}
                </h3>
                <p className="mt-1 text-xs leading-5 text-app-muted">
                  {t(m.workflowPreviewDescription)}
                </p>
              </div>
              <Button
                onClick={() => setPreviewOpen(false)}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(m.workflowBackToEdit)}
              </Button>
            </div>
            <div className="mt-3 flex flex-col gap-2">
              {flow.map((row, index) => (
                <div className="rounded-lg bg-app-surface p-3" key={row.stepId}>
                  <div className="flex items-center gap-2 text-xs font-medium text-app-ink">
                    <span className="grid size-5 place-items-center rounded-full bg-app-hover text-[11px]">
                      {index + 1}
                    </span>
                    <span>{row.name}</span>
                  </div>
                  <div className="mt-2 grid gap-1 text-[11px] text-app-muted">
                    <span>
                      <strong className="text-app-ink">
                        {t(m.workflowFlowInput)}:
                      </strong>{" "}
                      {row.input}
                    </span>
                    <span>
                      <strong className="text-app-ink">
                        {t(m.workflowFlowOutput)}:
                      </strong>{" "}
                      {row.output}
                    </span>
                    <span>
                      <strong className="text-app-ink">
                        {t(m.workflowFlowArtifacts)}:
                      </strong>{" "}
                      {row.selectedArtifacts.length > 0
                        ? row.selectedArtifacts.join(", ")
                        : t(m.workflowNoArtifacts)}
                    </span>
                    {row.blockedBy.length > 0 ? (
                      <span className="text-app-danger">
                        {t(m.workflowBlocked, {
                          steps: row.blockedBy.join(", "),
                        })}
                      </span>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
            <p className="mt-3 rounded-lg bg-app-hover px-3 py-2 text-[11px] leading-4 text-app-muted">
              {t(m.workflowNativeApprovals)}
            </p>
            <Button
              className="mt-3 w-full"
              data-voice-risk="never"
              onClick={() => void beginRun()}
              size="compact"
              tone="primary"
              type="button"
            >
              {t(m.workflowConfirmDispatch)}
            </Button>
          </div>
        ) : null}

        {run ? (
          <WorkflowRunView
            onCancel={() => void cancelRun()}
            onConfirmResult={(stepId) => void confirmResult(stepId)}
            onConfirmStep={(stepId) => void confirmStep(stepId)}
            onPause={() => void pauseRun()}
            onResume={() => void resumeRun()}
            onRetry={(stepId) => void retryStep(stepId)}
            run={run}
            runLabel={runLabel ?? ""}
            t={t}
          />
        ) : null}
      </div>
    </section>
  );
}

function WorkflowStepEditor({
  actors,
  allSteps,
  index,
  onChange,
  onRemove,
  step,
}: {
  actors: readonly TeamHubActorRef[];
  allSteps: readonly WorkflowStep[];
  index: number;
  onChange: (update: Partial<WorkflowStep>) => void;
  onRemove: () => void;
  step: WorkflowStep;
}) {
  const t = useT();
  const upstream = allSteps.filter((candidate) => candidate.id !== step.id);
  return (
    <fieldset className="rounded-xl border border-app-border bg-card p-3">
      <div className="mb-3 flex items-center justify-between gap-2">
        <legend className="text-xs font-semibold text-app-ink">
          {t(m.workflowStep, { number: index + 1 })}
        </legend>
        {allSteps.length > 1 ? (
          <Button
            data-voice-risk="never"
            onClick={onRemove}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(m.workflowRemoveStep)}
          </Button>
        ) : null}
      </div>
      <div className="grid gap-3">
        <label className="ui-field">
          <span className="mb-1 block text-[11px] font-medium text-app-muted">
            {t(m.workflowStepName)}
          </span>
          <input
            className={fieldControlClassName}
            onChange={(event) => onChange({ name: event.target.value })}
            placeholder={t(m.workflowStepNamePlaceholder)}
            value={step.name}
          />
        </label>
        <label className="ui-field">
          <span className="mb-1 block text-[11px] font-medium text-app-muted">
            {t(m.workflowAssistant)}
          </span>
          <Select
            aria-label={t(m.workflowAssistant)}
            className="w-full"
            onValueChange={(value) => onChange({ assistantId: value })}
            value={step.assistantId}
            placeholder={t(m.workflowChooseAssistant)}
          >
            <SelectItem value="">{t(m.workflowChooseAssistant)}</SelectItem>
            {actors
              .filter((actor) => actor.kind === "agent")
              .map((actor) => (
                <SelectItem key={actor.id} value={actor.id}>
                  {actor.display_name}
                </SelectItem>
              ))}
          </Select>
        </label>
        <label className="ui-field">
          <span className="mb-1 block text-[11px] font-medium text-app-muted">
            {t(m.workflowInput)}
          </span>
          <textarea
            className={`${fieldControlClassName} min-h-16 resize-y`}
            onChange={(event) => onChange({ input: event.target.value })}
            placeholder={t(m.workflowInputPlaceholder)}
            value={step.input}
          />
        </label>
        <label className="ui-field">
          <span className="mb-1 block text-[11px] font-medium text-app-muted">
            {t(m.workflowOutput)}
          </span>
          <input
            className={fieldControlClassName}
            onChange={(event) => onChange({ output: event.target.value })}
            placeholder={t(m.workflowOutputPlaceholder)}
            value={step.output}
          />
        </label>
        <label className="flex items-start gap-2 text-xs text-app-muted">
          <input
            checked={step.requiresHumanConfirmation}
            className="mt-0.5"
            onChange={(event) =>
              onChange({ requiresHumanConfirmation: event.target.checked })
            }
            type="checkbox"
          />
          <span>{t(m.workflowHumanConfirmation)}</span>
        </label>
        <div>
          <span className="mb-1.5 block text-[11px] font-medium text-app-muted">
            {t(m.workflowDependsOn)}
          </span>
          {upstream.length === 0 ? (
            <p className="text-[11px] text-app-muted">
              {t(m.workflowNoDependencies)}
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {upstream.map((candidate) => {
                const checked = step.dependsOn.includes(candidate.id);
                return (
                  <label
                    className="inline-flex items-center gap-1.5 rounded-md bg-app-surface px-2 py-1 text-[11px] text-app-muted"
                    key={candidate.id}
                  >
                    <input
                      checked={checked}
                      onChange={(event) => {
                        const dependsOn = event.target.checked
                          ? [...step.dependsOn, candidate.id]
                          : step.dependsOn.filter((id) => id !== candidate.id);
                        const selectedArtifactIds =
                          step.selectedArtifactIds.filter((id) =>
                            dependsOn.includes(id.replace(":output", "")),
                          );
                        onChange({ dependsOn, selectedArtifactIds });
                      }}
                      type="checkbox"
                    />
                    {candidate.name}
                  </label>
                );
              })}
            </div>
          )}
        </div>
        {step.dependsOn.length > 0 ? (
          <div>
            <span className="mb-1.5 block text-[11px] font-medium text-app-muted">
              {t(m.workflowSelectArtifacts)}
            </span>
            <div className="flex flex-col gap-1.5">
              {step.dependsOn.map((dependency) => {
                const candidate = allSteps.find(
                  (item) => item.id === dependency,
                );
                if (!candidate) return null;
                const artifactId = artifactIdForStep(candidate.id);
                return (
                  <label
                    className="inline-flex items-center gap-1.5 text-[11px] text-app-muted"
                    key={artifactId}
                  >
                    <input
                      checked={step.selectedArtifactIds.includes(artifactId)}
                      onChange={(event) =>
                        onChange({
                          selectedArtifactIds: event.target.checked
                            ? [...step.selectedArtifactIds, artifactId]
                            : step.selectedArtifactIds.filter(
                                (id) => id !== artifactId,
                              ),
                        })
                      }
                      type="checkbox"
                    />
                    {candidate.name} · {candidate.output}
                  </label>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </fieldset>
  );
}

function WorkflowRunView({
  onCancel,
  onConfirmResult,
  onConfirmStep,
  onPause,
  onResume,
  onRetry,
  run,
  runLabel,
  t,
}: {
  onCancel: () => void;
  onConfirmResult: (stepId: string) => void;
  onConfirmStep: (stepId: string) => void;
  onPause: () => void;
  onResume: () => void;
  onRetry: (stepId: string) => void;
  run: WorkflowRun;
  runLabel: string;
  t: ReturnType<typeof useT>;
}) {
  const stepLabels = {
    pending: t(m.workflowStepPending),
    queued: t(m.workflowStepQueued),
    awaiting_confirmation: t(m.workflowWaitingForConfirmation),
    running: t(m.workflowStepRunning),
    completed: t(m.workflowStepCompleted),
    failed: t(m.workflowStepFailed),
    paused: t(m.workflowRunPaused),
    canceled: t(m.workflowStepCanceled),
  } as const;
  return (
    <section
      className="rounded-xl border border-app-border bg-card p-3"
      data-testid="workflow-run"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-app-ink">
            {t(m.workflowRunTitle)}
          </h3>
          <p className="mt-1 text-xs text-app-muted">{runLabel}</p>
        </div>
        <div className="flex gap-1.5">
          {run.status === "running" ? (
            <Button
              data-voice-risk="never"
              onClick={onPause}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.workflowPause)}
            </Button>
          ) : null}
          {run.status === "paused" ? (
            <Button
              data-voice-risk="never"
              onClick={onResume}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.workflowResume)}
            </Button>
          ) : null}
          {run.status !== "completed" && run.status !== "canceled" ? (
            <Button
              data-voice-risk="never"
              onClick={onCancel}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.workflowCancel)}
            </Button>
          ) : null}
        </div>
      </div>
      <ol className="mt-3 flex flex-col gap-2">
        {run.steps.map((step, index) => (
          <li className="rounded-lg bg-app-surface p-3" key={step.id}>
            <div className="flex items-center gap-2 text-xs">
              <span className="grid size-5 place-items-center rounded-full bg-app-hover text-[11px]">
                {index + 1}
              </span>
              <span className="min-w-0 flex-1 truncate font-medium text-app-ink">
                {step.name}
              </span>
              <span className="text-app-muted">{stepLabels[step.status]}</span>
            </div>
            {step.error ? (
              <p className="mt-2 text-[11px] text-app-danger">{step.error}</p>
            ) : null}
            <div className="mt-2 flex flex-wrap gap-1.5">
              {step.status === "awaiting_confirmation" ? (
                <Button
                  aria-label={
                    compactAriaTarget(step.name)
                      ? t(uxa.confirmWorkflowStepTarget, {
                          step: compactAriaTarget(step.name),
                        })
                      : undefined
                  }
                  data-voice-risk="never"
                  onClick={() => onConfirmStep(step.id)}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.workflowConfirmStep)}
                </Button>
              ) : null}
              {step.status === "running" ? (
                <Button
                  aria-label={
                    compactAriaTarget(step.name)
                      ? t(uxa.confirmWorkflowResultTarget, {
                          step: compactAriaTarget(step.name),
                        })
                      : undefined
                  }
                  data-voice-risk="never"
                  onClick={() => onConfirmResult(step.id)}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.workflowConfirmResult)}
                </Button>
              ) : null}
              {step.status === "failed" ? (
                <Button
                  aria-label={
                    compactAriaTarget(step.name)
                      ? t(uxa.retryWorkflowStepTarget, {
                          step: compactAriaTarget(step.name),
                        })
                      : undefined
                  }
                  data-voice-risk="never"
                  onClick={() => onRetry(step.id)}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.workflowRetryStep)}
                </Button>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

export type WorkflowRunStatus =
  | "needs_confirmation"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "canceled";

export type WorkflowStepStatus =
  | "pending"
  | "queued"
  | "awaiting_confirmation"
  | "running"
  | "completed"
  | "failed"
  | "paused"
  | "canceled";

export interface WorkflowStep {
  id: string;
  name: string;
  assistantId: string;
  input: string;
  output: string;
  requiresHumanConfirmation: boolean;
  dependsOn: string[];
  selectedArtifactIds: string[];
}

export interface WorkflowTemplate {
  id: string;
  name: string;
  steps: WorkflowStep[];
}

export interface WorkflowStepRun extends WorkflowStep {
  status: WorkflowStepStatus;
  workItemId?: string;
  workItemVersion?: number;
  error?: string;
}

export interface WorkflowRun {
  id: string;
  templateId: string;
  status: WorkflowRunStatus;
  steps: WorkflowStepRun[];
  confirmedStepIds: string[];
}

export interface WorkflowValidation {
  valid: boolean;
  errors: string[];
}

export interface WorkflowDataFlowRow {
  stepId: string;
  name: string;
  input: string;
  output: string;
  dependsOn: string[];
  selectedArtifacts: string[];
  blockedBy: string[];
}

export function artifactIdForStep(stepId: string): string {
  return `${stepId}:output`;
}

export function validateWorkflowTemplate(
  template: WorkflowTemplate,
): WorkflowValidation {
  const errors: string[] = [];
  if (!template.name.trim()) errors.push("Template name is required.");
  if (template.steps.length === 0) errors.push("Add at least one step.");

  const stepIds = new Set<string>();
  for (const step of template.steps) {
    if (!step.id.trim()) errors.push("Every step needs an id.");
    if (stepIds.has(step.id)) errors.push(`Duplicate step id: ${step.id}.`);
    stepIds.add(step.id);
    if (!step.name.trim()) errors.push(`Step ${step.id || "?"} needs a name.`);
    if (!step.assistantId.trim()) {
      errors.push(`Step ${step.name || step.id || "?"} needs an Assistant.`);
    }
    if (!step.input.trim())
      errors.push(`Step ${step.name || step.id || "?"} needs input.`);
    if (!step.output.trim())
      errors.push(`Step ${step.name || step.id || "?"} needs output.`);
    if (step.dependsOn.includes(step.id)) {
      errors.push(`Step ${step.name || step.id} cannot depend on itself.`);
    }
    for (const dependency of step.dependsOn) {
      if (
        !stepIds.has(dependency) &&
        !template.steps.some((candidate) => candidate.id === dependency)
      ) {
        errors.push(`Step ${step.name || step.id} depends on an unknown step.`);
      }
    }
    const availableArtifacts = new Set(
      step.dependsOn.map((dependency) => artifactIdForStep(dependency)),
    );
    for (const artifactId of step.selectedArtifactIds) {
      if (!availableArtifacts.has(artifactId)) {
        errors.push(
          `Step ${step.name || step.id} selects an unavailable artifact.`,
        );
      }
    }
  }

  if (stepIds.size === template.steps.length && template.steps.length > 0) {
    const indegree = new Map<string, number>(
      template.steps.map((step) => [step.id, step.dependsOn.length]),
    );
    const dependents = new Map<string, string[]>();
    for (const step of template.steps) {
      for (const dependency of step.dependsOn) {
        const children = dependents.get(dependency) ?? [];
        children.push(step.id);
        dependents.set(dependency, children);
      }
    }
    const queue = template.steps
      .filter((step) => indegree.get(step.id) === 0)
      .map((step) => step.id);
    let visited = 0;
    while (queue.length > 0) {
      const stepId = queue.shift()!;
      visited += 1;
      for (const child of dependents.get(stepId) ?? []) {
        const next = (indegree.get(child) ?? 0) - 1;
        indegree.set(child, next);
        if (next === 0) queue.push(child);
      }
    }
    if (visited !== template.steps.length)
      errors.push("Workflow steps contain a dependency cycle.");
  }

  return { valid: errors.length === 0, errors };
}

export function topologicalWorkflowStepIds(
  template: WorkflowTemplate,
): string[] {
  const validation = validateWorkflowTemplate(template);
  if (!validation.valid) return [];
  const indegree = new Map(
    template.steps.map((step) => [step.id, step.dependsOn.length]),
  );
  const dependents = new Map<string, string[]>();
  for (const step of template.steps) {
    for (const dependency of step.dependsOn) {
      const children = dependents.get(dependency) ?? [];
      children.push(step.id);
      dependents.set(dependency, children);
    }
  }
  const queue = template.steps
    .filter((step) => indegree.get(step.id) === 0)
    .map((step) => step.id);
  const ordered: string[] = [];
  while (queue.length > 0) {
    const stepId = queue.shift()!;
    ordered.push(stepId);
    for (const child of dependents.get(stepId) ?? []) {
      const next = (indegree.get(child) ?? 0) - 1;
      indegree.set(child, next);
      if (next === 0) queue.push(child);
    }
  }
  return ordered;
}

export function previewWorkflowDataFlow(
  template: WorkflowTemplate,
): WorkflowDataFlowRow[] {
  const byId = new Map(template.steps.map((step) => [step.id, step]));
  const ids = topologicalWorkflowStepIds(template);
  const ordered =
    ids.length === template.steps.length
      ? ids.map((id) => byId.get(id)!).filter(Boolean)
      : template.steps;
  return ordered.map((step) => ({
    stepId: step.id,
    name: step.name,
    input: step.input,
    output: step.output,
    dependsOn: [...step.dependsOn],
    selectedArtifacts: step.selectedArtifactIds.map((artifactId) => {
      const sourceId = artifactId.endsWith(":output")
        ? artifactId.slice(0, -":output".length)
        : artifactId;
      const source = byId.get(sourceId);
      return source ? `${source.name} · ${source.output}` : artifactId;
    }),
    blockedBy: step.dependsOn.filter((dependency) => !byId.has(dependency)),
  }));
}

export function createWorkflowRun(template: WorkflowTemplate): WorkflowRun {
  return {
    id: `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    templateId: template.id,
    status: "needs_confirmation",
    steps: template.steps.map((step) => ({ ...step, status: "pending" })),
    confirmedStepIds: [],
  };
}

function withQueuedReadySteps(run: WorkflowRun): WorkflowRun {
  const completed = new Set(
    run.steps
      .filter((step) => step.status === "completed")
      .map((step) => step.id),
  );
  const steps = run.steps.map((step) => {
    if (step.status !== "pending") return step;
    if (!step.dependsOn.every((dependency) => completed.has(dependency)))
      return step;
    return step.requiresHumanConfirmation &&
      !run.confirmedStepIds.includes(step.id)
      ? { ...step, status: "awaiting_confirmation" as const }
      : { ...step, status: "queued" as const };
  });
  return { ...run, steps };
}

export function startWorkflowRun(run: WorkflowRun): WorkflowRun {
  return withQueuedReadySteps({ ...run, status: "running" });
}

export function confirmWorkflowStep(
  run: WorkflowRun,
  stepId: string,
): WorkflowRun {
  const step = run.steps.find((candidate) => candidate.id === stepId);
  if (!step || step.status !== "awaiting_confirmation") return run;
  const confirmedStepIds = run.confirmedStepIds.includes(stepId)
    ? run.confirmedStepIds
    : [...run.confirmedStepIds, stepId];
  return withQueuedReadySteps({
    ...run,
    confirmedStepIds,
    steps: run.steps.map((candidate) =>
      candidate.id === stepId ? { ...candidate, status: "queued" } : candidate,
    ),
  });
}

export function readyWorkflowStepIds(run: WorkflowRun): string[] {
  const completed = new Set(
    run.steps
      .filter((step) => step.status === "completed")
      .map((step) => step.id),
  );
  return run.steps
    .filter(
      (step) =>
        step.status === "queued" &&
        step.dependsOn.every((dependency) => completed.has(dependency)),
    )
    .map((step) => step.id);
}

export function markWorkflowStepRunning(
  run: WorkflowRun,
  stepId: string,
  workItemId: string,
  workItemVersion?: number,
): WorkflowRun {
  return {
    ...run,
    steps: run.steps.map((step) =>
      step.id === stepId
        ? {
            ...step,
            status: "running",
            workItemId,
            workItemVersion,
            error: undefined,
          }
        : step,
    ),
  };
}

export function markWorkflowStepCompleted(
  run: WorkflowRun,
  stepId: string,
): WorkflowRun {
  const next = withQueuedReadySteps({
    ...run,
    steps: run.steps.map((step) =>
      step.id === stepId
        ? { ...step, status: "completed", error: undefined }
        : step,
    ),
  });
  return next.steps.every((step) => step.status === "completed")
    ? { ...next, status: "completed" }
    : next;
}

export function markWorkflowStepFailed(
  run: WorkflowRun,
  stepId: string,
  error: string,
): WorkflowRun {
  return {
    ...run,
    status: "failed",
    steps: run.steps.map((step) =>
      step.id === stepId ? { ...step, status: "failed", error } : step,
    ),
  };
}

export function pauseWorkflowRun(run: WorkflowRun): WorkflowRun {
  if (run.status !== "running") return run;
  return {
    ...run,
    status: "paused",
    steps: run.steps.map((step) =>
      step.status === "queued" ||
      step.status === "awaiting_confirmation" ||
      step.status === "running"
        ? { ...step, status: "paused" as const }
        : step,
    ),
  };
}

export function resumeWorkflowRun(run: WorkflowRun): WorkflowRun {
  if (run.status !== "paused") return run;
  return withQueuedReadySteps({
    ...run,
    status: "running",
    steps: run.steps.map((step) =>
      step.status === "paused"
        ? {
            ...step,
            status: step.workItemId
              ? ("running" as const)
              : step.requiresHumanConfirmation &&
                  !run.confirmedStepIds.includes(step.id)
                ? ("awaiting_confirmation" as const)
                : ("pending" as const),
          }
        : step,
    ),
  });
}

export function cancelWorkflowRun(run: WorkflowRun): WorkflowRun {
  return {
    ...run,
    status: "canceled",
    steps: run.steps.map((step) =>
      step.status === "completed"
        ? step
        : { ...step, status: "canceled" as const },
    ),
  };
}

export function retryWorkflowStep(
  run: WorkflowRun,
  stepId: string,
): WorkflowRun {
  const step = run.steps.find((candidate) => candidate.id === stepId);
  if (!step || (step.status !== "failed" && step.status !== "canceled"))
    return run;
  return withQueuedReadySteps({
    ...run,
    status: "running",
    steps: run.steps.map((candidate) =>
      candidate.id === stepId
        ? {
            ...candidate,
            status: "pending",
            workItemId: undefined,
            workItemVersion: undefined,
            error: undefined,
          }
        : candidate,
    ),
  });
}

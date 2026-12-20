import { describe, expect, it } from "vitest";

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
  type WorkflowTemplate,
  validateWorkflowTemplate,
} from "./workflow-template";

function template(overrides: Partial<WorkflowTemplate> = {}): WorkflowTemplate {
  return {
    id: "template-1",
    name: "Research flow",
    steps: [
      {
        id: "research",
        name: "Research",
        assistantId: "agent-a",
        input: "Find facts",
        output: "Research brief",
        requiresHumanConfirmation: false,
        dependsOn: [],
        selectedArtifactIds: [],
      },
      {
        id: "review",
        name: "Review",
        assistantId: "agent-b",
        input: "Check the brief",
        output: "Review notes",
        requiresHumanConfirmation: true,
        dependsOn: ["research"],
        selectedArtifactIds: [artifactIdForStep("research")],
      },
    ],
    ...overrides,
  };
}

describe("workflow template model", () => {
  it("rejects dependency cycles and unknown artifact selections", () => {
    const cyclic = template({
      steps: [
        { ...template().steps[0]!, dependsOn: ["review"] },
        { ...template().steps[1]!, selectedArtifactIds: ["missing:output"] },
      ],
    });
    const result = validateWorkflowTemplate(cyclic);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(
      expect.arrayContaining([
        "Workflow steps contain a dependency cycle.",
        "Step Review selects an unavailable artifact.",
      ]),
    );
  });

  it("previews only selected upstream artifacts in dependency order", () => {
    const flow = previewWorkflowDataFlow(template());
    expect(flow.map((row) => row.stepId)).toEqual(["research", "review"]);
    expect(flow[1]?.selectedArtifacts).toEqual(["Research · Research brief"]);
    expect(flow[1]?.dependsOn).toEqual(["research"]);
  });

  it("queues independent steps after workflow confirmation and gates human steps", () => {
    const run = startWorkflowRun(createWorkflowRun(template()));
    expect(run.status).toBe("running");
    expect(readyWorkflowStepIds(run)).toEqual(["research"]);
    expect(run.steps.find((step) => step.id === "review")?.status).toBe(
      "pending",
    );

    const research = markWorkflowStepRunning(run, "research", "wi-1", 1);
    const next = markWorkflowStepCompleted(research, "research");
    expect(next.steps.find((step) => step.id === "review")?.status).toBe(
      "awaiting_confirmation",
    );
    expect(readyWorkflowStepIds(next)).toEqual([]);

    const confirmed = confirmWorkflowStep(next, "review");
    expect(readyWorkflowStepIds(confirmed)).toEqual(["review"]);
  });

  it("supports pause, resume, failure retry, and cancellation without losing confirmed steps", () => {
    const started = startWorkflowRun(createWorkflowRun(template()));
    const running = markWorkflowStepRunning(started, "research", "wi-1", 1);
    const paused = pauseWorkflowRun(running);
    expect(paused.status).toBe("paused");
    expect(paused.steps[0]?.status).toBe("paused");

    const resumed = resumeWorkflowRun(paused);
    expect(resumed.status).toBe("running");
    expect(resumed.steps[0]?.status).toBe("running");
    expect(resumed.steps[0]?.workItemId).toBe("wi-1");

    const failed = markWorkflowStepFailed(resumed, "research", "Agent blocked");
    expect(failed.status).toBe("failed");
    const retried = retryWorkflowStep(failed, "research");
    expect(retried.status).toBe("running");
    expect(retried.steps[0]?.status).toBe("queued");

    const canceled = cancelWorkflowRun(retried);
    expect(canceled.status).toBe("canceled");
    expect(canceled.steps[0]?.status).toBe("canceled");
  });
});

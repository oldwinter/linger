import { expect, vi } from "vitest";

import type {
  TaskEffect,
  TaskExecution,
  TaskWorkerLease,
  TaskWorkerTransitionInput,
  TeamHubTaskWorkerClient,
} from "../../../src/agent/task-manager/index.js";

interface ScriptedStep {
  readonly transition: TaskWorkerTransitionInput["transition"];
  readonly response: TaskExecution;
  readonly releaseLease?: boolean;
}

export const scriptedClient = (
  initial: TaskExecution,
  steps: readonly ScriptedStep[],
): {
  readonly client: TeamHubTaskWorkerClient;
  readonly transitions: TaskWorkerTransitionInput[];
  remainingSteps(): number;
} => {
  const lease = taskLease();
  const queue = [...steps];
  const transitions: TaskWorkerTransitionInput[] = [];
  return {
    transitions,
    remainingSteps: () => queue.length,
    client: {
      claim: vi.fn(async () => ({ claimed: { lease, execution: initial } })),
      get: vi.fn(async () => {
        throw new Error("Unexpected Task Worker GET");
      }),
      heartbeat: vi.fn(async () => lease),
      transition: vi.fn(async (input) => {
        // Runtime-focused scenarios script only meaningful state changes. The
        // unconditional domain drain is a read of this server fixture until it
        // has a scripted advance result.
        if (
          input.transition === "advance" &&
          queue[0]?.transition !== "advance"
        ) {
          return { lease, execution: input.execution };
        }
        transitions.push(input);
        const next = queue.shift();
        if (!next) throw new Error(`Unexpected ${input.transition} transition`);
        expect(input.transition).toBe(next.transition);
        expect(input.lease).toBe(lease);
        return next.releaseLease
          ? { execution: next.response }
          : { lease, execution: next.response };
      }),
    },
  };
};

export const step = (
  transition: ScriptedStep["transition"],
  response: TaskExecution,
  releaseLease = false,
): ScriptedStep => ({ transition, response, releaseLease });

export const participant = (
  actorId: string,
  agentId: string,
): TaskExecution["participants"][number] => ({
  actor_id: actorId,
  agent_id: agentId,
  execution_context_ref: {
    kind: "alter_ego",
    agentId,
    taskId: "task-1",
  },
});

export const submitEffect = (input: {
  readonly id: string;
  readonly recipients: readonly string[];
  readonly messageId: string;
  readonly text: string;
  readonly segments?: readonly Readonly<Record<string, unknown>>[];
  readonly inputManifest?: Readonly<Record<string, unknown>>;
  readonly feedbackMessageId?: string;
  readonly routed?: boolean;
}): TaskEffect => {
  const publicContextMessage = (): Readonly<Record<string, unknown>> => ({
    message_id: input.messageId,
    raw_message: input.text,
    segments: input.segments ?? [{ type: "text", content: input.text }],
    author: {
      actor_id: "actor-public-author",
      kind: "human",
      display_name: "Public Author",
    },
  });
  const recipientWakes = (): readonly Readonly<Record<string, unknown>>[] =>
    input.recipients.map((actorId) => ({
      actor_id: actorId,
      author_actor_id: "actor-sponsor",
      meta_seq: 1,
      public_message_ids: [input.messageId],
      message: {
        message_id: `wake-${actorId}`,
        raw_message: "A new Task input is available in the shared Task Inbox.",
        segments: [
          {
            type: "text",
            content: "A new Task input is available in the shared Task Inbox.",
          },
        ],
      },
    }));
  const inputManifest = input.routed
    ? {
        ...(input.inputManifest ?? {}),
        public_message_ids: [input.messageId],
        public_context_message: publicContextMessage(),
        recipient_wakes: recipientWakes(),
        wake_author_actor_id: "actor-sponsor",
      }
    : input.inputManifest;
  return {
    id: input.id,
    root_operation_id: `root-${input.id}`,
    operation: "submit_agent_turn",
    status: "pending",
    dispatch_sequence: 1,
    payload: {
      attempt_id: "attempt-1",
      input_revision: 3,
      recipient_actor_ids: input.recipients,
      ...(inputManifest === undefined ? {} : { input_manifest: inputManifest }),
      ...(input.feedbackMessageId === undefined
        ? {}
        : { feedback_message_id: input.feedbackMessageId }),
      message: publicContextMessage(),
      ...(input.routed
        ? {
            public_context_message: publicContextMessage(),
            recipient_wakes: recipientWakes(),
          }
        : {}),
    },
    payload_hash: `hash-${input.id}`,
    created_at: "2030-01-01T00:00:00Z",
  };
};

export const execution = (input: {
  readonly status?: TaskExecution["status"];
  readonly revision?: number;
  readonly participants: TaskExecution["participants"];
  readonly effects: TaskEffect[];
  readonly facts?: TaskExecution["execution_facts"];
  readonly desiredControl?: TaskExecution["desired_control"];
  readonly controlRevision?: number;
  readonly controlSettledRevision?: number;
}): TaskExecution => ({
  task_id: "task-1",
  generation: 1,
  status: input.status ?? "running",
  execution_revision: input.revision ?? 7,
  desired_control: input.desiredControl ?? "run",
  control_revision: input.controlRevision ?? 1,
  control_settled_revision: input.controlSettledRevision ?? 1,
  run_spec: {
    schema_version: 1,
    result_agent_actor_id: "actor-result",
    attempt_policy: {
      policy_version: 1,
      timeout_seconds: 1_800,
      max_retries: 3,
      retry_on_agent_failure: true,
      retry_on_timeout: true,
    },
  },
  participants: input.participants,
  pending_effects: input.effects,
  execution_facts: input.facts ?? [],
  execution_updated_at: "2030-01-01T00:00:00Z",
});

export const taskLease = (): TaskWorkerLease => ({
  task_id: "task-1",
  worker_id: "worker-test",
  lease_token: "a".repeat(43),
  lease_generation: 1,
  lease_expires_at: "2030-01-01T00:00:15Z",
});

export const cancelLocalRunMock = () => vi.fn(async () => "not_found" as const);

export const cancelTrustedTurnMock = () =>
  vi.fn(async () => ({
    agentRunRef: "unused-local-run",
    cancelStatus: "not_found" as const,
  }));

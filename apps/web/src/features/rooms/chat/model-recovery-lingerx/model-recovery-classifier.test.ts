import { describe, expect, it } from "vitest";

import type { LocalModelsView } from "@/features/local-models/local-models-queries";
import type {
  TeamHubMessage,
  TeamHubRoom,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import type { LocalComputer } from "../../members/agent-move-target";
import type { RuntimeExecutionFailure } from "../../runtime-status/runtime-presentation-events";
import {
  buildRecoveryModelCandidates,
  classifyModelRecoveryFailure,
  isLocalModelTarget,
  MAX_TRIGGER_MESSAGE_AGE_MS,
  type ModelRecoveryReasonCategory,
  resolveLatestRecoverableFailedTurn,
  resolveLatestTerminalFailureKey,
  resolveQueueBlockingRunState,
} from "./model-recovery-classifier";
import {
  clearAllModelRecoveryTurnState,
  getOrFreezeFailureOrigin,
} from "./model-recovery-turn-store";

const TENANT_ID = "tenant-1";
const ROOM_ID = "room-1";
const HUMAN_ID = "actor-human";
const AGENT_ID = "actor-agent";

function makeRoom(overrides: Partial<TeamHubRoom> = {}): TeamHubRoom {
  return {
    created_at: "2026-12-20T00:00:00Z",
    created_by: {
      display_name: "Alice",
      id: HUMAN_ID,
      kind: "human",
      tenant_id: TENANT_ID,
    },
    direct_peer: {
      display_name: "Sol",
      id: AGENT_ID,
      kind: "agent",
      tenant_id: TENANT_ID,
    },
    id: ROOM_ID,
    kind: "direct",
    name: "Sol",
    participation: "joined",
    tenant_id: TENANT_ID,
    updated_at: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<TeamHubTenantAgent> = {},
): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-20T00:00:00Z",
      display_name: "Sol",
      id: AGENT_ID,
      kind: "agent",
      tenant_id: TENANT_ID,
    },
    agent_management_id: "mgmt-1",
    agent_type: "general",
    configuration_revision: 4,
    created_at: "2026-12-20T00:00:00Z",
    created_by: {
      display_name: "Alice",
      id: HUMAN_ID,
      kind: "human",
      tenant_id: TENANT_ID,
    },
    description: "Test assistant",
    instructions: "",
    runtime: {
      model: "claude-opus-4-6",
      placement: {
        computer_id: "comp-1",
        runtime_type: "claude",
        type: "local",
        workspace_grant_id: "grant-1",
      },
      reasoning_effort: "medium",
    },
    skill_bindings: [],
    status: "active",
    updated_at: "2026-12-20T00:00:00Z",
    visibility_scope: "sponsor",
    ...overrides,
  };
}

function makeRun(overrides: Partial<TeamHubRunStatus> = {}): TeamHubRunStatus {
  return {
    agent: { display_name: "Sol", id: AGENT_ID, kind: "agent" },
    created_at: "2026-12-23T12:00:05Z",
    finished_at: "2026-12-23T12:00:10Z",
    id: "rs-1",
    replied: false,
    revision: 3,
    room_id: ROOM_ID,
    run_id: "run-1",
    status: "aborted",
    updated_at: "2026-12-23T12:00:10Z",
    ...overrides,
  };
}

function makeMessage(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Alice",
      id: HUMAN_ID,
      kind: "human",
      tenant_id: TENANT_ID,
    },
    created_at: "2026-12-23T12:00:00Z",
    id: "msg-1",
    message_kind: "conversation",
    raw_message: "Summarize today's release notes",
    room_id: ROOM_ID,
    segments: [{ content: "Summarize today's release notes", type: "text" }],
    tenant_id: TENANT_ID,
    ...overrides,
  };
}

function makeComputer(overrides: Partial<LocalComputer> = {}): LocalComputer {
  return {
    active_operations: 0,
    computer_id: "comp-1",
    display_name: "Studio Mac",
    runtimes: [
      {
        health: {
          communication: {
            evidence: "catalog_available",
            failure_reason: "none",
            next: "none",
            state: "healthy",
          },
          execution: {
            evidence: "default_execution_marker",
            failure_reason: "none",
            next: "none",
            state: "healthy",
          },
          files: {
            evidence: "scratch_round_trip",
            failure_reason: "none",
            next: "none",
            state: "healthy",
          },
          model: {
            evidence: "catalog_available",
            failure_reason: "none",
            next: "none",
            state: "healthy",
          },
          overall_state: "healthy",
          permissions: {
            evidence: "read_only_denial_missing",
            failure_reason: "none",
            next: "none",
            state: "healthy",
          },
          trigger: "startup",
        },
        models: [
          { id: "claude-opus-4-6", is_default: true, label: "Claude Opus 4.6" },
          { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
        ],
        status: "ready",
        type: "claude",
      },
      {
        models: [
          {
            id: "localmodels-library/qwen3-coder-30b",
            label: "Qwen3 Coder 30B",
          },
          {
            id: "localmodels-library/gemma-3-27b",
            label: "Gemma 3 27B",
          },
          {
            id: "localmodels-byok/deepseek/deepseek-chat",
            label: "DeepSeek Chat",
          },
        ],
        status: "ready",
        type: "pi",
      },
      {
        models: [
          {
            allowed_reasoning_effort: ["low", "medium", "high"],
            default_reasoning_effort: "medium",
            id: "gpt-5.4",
            is_default: true,
            label: "GPT-5.4",
          },
        ],
        status: "ready",
        type: "codex",
      },
      {
        models: [
          {
            id: "gemini-2.5-pro",
            is_default: true,
            label: "Gemini 2.5 Pro",
          },
        ],
        status: "ready",
        type: "gemini",
      },
    ],
    status: "online",
    upgrade_required: false,
    workspace_grants: [
      { grant_id: "grant-1", label: "Workspace", mode: "workspace-write" },
    ],
    ...overrides,
  };
}

function makeLocalModelsView(
  states: Readonly<
    Record<
      string,
      "loaded" | "idle" | "absent" | "downloading" | "failed" | "loading"
    >
  >,
  available = true,
): LocalModelsView {
  return {
    available,
    computer: {
      computer_id: "comp-1",
      display_name: "Studio Mac",
      status: "online",
    },
    models: Object.entries(states).map(([id, state]) => ({
      model: {
        context_tokens: 32768,
        display_name: id.includes("qwen") ? "Qwen3 Coder 30B" : "Gemma 3 27B",
        engine: "omlx",
        id,
        name: id,
        pi_model: `localmodels-library/${id}`,
        quant: "Q4_K_M",
        state,
      } as unknown as LocalModelsView["models"][number]["model"],
      used_by: [],
    })),
    pools: [],
    viewer_is_owner: true,
  } as unknown as LocalModelsView;
}

describe("classifyModelRecoveryFailure", () => {
  const positiveCases: readonly (readonly [
    RuntimeExecutionFailure["code"],
    ModelRecoveryReasonCategory,
  ])[] = [
    ["rate_limited", "rate_limited"],
    ["model_service_error", "service_busy"],
    ["timeout", "service_busy"],
    ["authentication_required", "auth_failed"],
    ["byok_authentication_failed", "auth_failed"],
    ["model_unavailable", "model_unavailable"],
    ["model_not_offered", "model_unavailable"],
    ["network_error", "network_offline"],
    ["airgap_cloud_model_blocked", "airgap_blocked"],
    ["local_model_unavailable", "local_engine_unavailable"],
    ["model_gateway_unavailable", "local_engine_unavailable"],
  ];

  const negativeCases: readonly RuntimeExecutionFailure["code"][] = [
    "interrupted",
    "execution_failed",
    "execution_outcome_unknown",
    "waiting_background_timeout",
    "context_too_long",
    "response_too_large",
    "session_not_found",
    "protocol_incompatible",
    "reply_undelivered",
    "reply_not_sent",
    "computer_unavailable",
    "cleanup_unconfirmed",
    "unclassified",
  ];

  it.each(positiveCases)(
    "classifies recoverable code %s as %s",
    (code, expectedCategory) => {
      expect(classifyModelRecoveryFailure({ code })).toEqual({
        category: expectedCategory,
        code,
      });
    },
  );

  it.each(negativeCases)(
    "strictly rejects non-model/non-switchable failure code %s",
    (code) => {
      expect(classifyModelRecoveryFailure({ code })).toBeNull();
    },
  );

  it("returns null when failure is undefined", () => {
    expect(classifyModelRecoveryFailure(undefined)).toBeNull();
  });
});

describe("resolveLatestRecoverableFailedTurn", () => {
  it("resolves a recoverable failure and extracts the latest resendable prompt", () => {
    const result = resolveLatestRecoverableFailedTurn({
      agentWorking: false,
      currentActorId: HUMAN_ID,
      directAgentRegistration: makeAgent(),
      orderedMessages: [makeMessage()],
      room: makeRoom(),
      runStatuses: [makeRun({ failure: { code: "rate_limited" } })],
    });
    expect(result).not.toBeNull();
    expect(result?.category).toBe("rate_limited");
    expect(result?.resendablePromptText).toBe(
      "Summarize today's release notes",
    );
    expect(result?.resendableMessageId).toBe("msg-1");
  });

  it("reads structured failure from presentation stopped event when runStatus.failure is absent", () => {
    const events: Readonly<
      Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
    > = {
      "rs-1": [
        {
          event: {
            failure: { code: "model_service_error" },
            outcome: "failed",
            status: "stopped",
            type: "status.changed",
          },
          event_ordinal: "1",
          segment_id: "seg-1",
        },
      ],
    };
    const result = resolveLatestRecoverableFailedTurn({
      agentWorking: false,
      currentActorId: HUMAN_ID,
      directAgentRegistration: makeAgent(),
      eventsByRunStatusId: events,
      orderedMessages: [makeMessage()],
      room: makeRoom(),
      runStatuses: [makeRun({ failure: undefined })],
    });
    expect(result?.category).toBe("service_busy");
  });

  it("strictly hides on user cancel/abort, interrupted, resumable, archived, read-only, or no permission", () => {
    const base = {
      agentWorking: false,
      currentActorId: HUMAN_ID,
      directAgentRegistration: makeAgent(),
      orderedMessages: [makeMessage()],
      room: makeRoom(),
      runStatuses: [makeRun({ failure: { code: "rate_limited" } })],
    };

    // User abort without failure
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        runStatuses: [makeRun({ failure: undefined, stop_reason: "canceled" })],
      }),
    ).toBeNull();

    // Canceled outcome in presentation event even if failure carried
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        eventsByRunStatusId: {
          "rs-1": [
            {
              event: {
                outcome: "canceled",
                status: "stopped",
                type: "status.changed",
              },
              event_ordinal: "1",
              segment_id: "seg-1",
            },
          ],
        },
      }),
    ).toBeNull();

    // Interrupted / restart-resumable
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        runStatuses: [makeRun({ failure: { code: "interrupted" } })],
      }),
    ).toBeNull();
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        runStatuses: [
          makeRun({
            failure: { code: "rate_limited" },
            resume_available: true,
          }),
        ],
      }),
    ).toBeNull();

    // Tool permission / policy execution failure
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        runStatuses: [makeRun({ failure: { code: "execution_failed" } })],
      }),
    ).toBeNull();

    // Archived room / archived peer / channel / left room
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        room: makeRoom({ archived_at: "2026-12-23T12:01:00Z" }),
      }),
    ).toBeNull();
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        room: makeRoom({ direct_peer_archived: true }),
      }),
    ).toBeNull();
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        room: makeRoom({ channel: "imessage" }),
      }),
    ).toBeNull();
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        room: makeRoom({ participation: "left" }),
      }),
    ).toBeNull();

    // No model-switch permission (another user created this agent)
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        currentActorId: "actor-viewer-not-owner",
      }),
    ).toBeNull();

    // Active working or already replied
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        agentWorking: true,
      }),
    ).toBeNull();
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        runStatuses: [
          makeRun({ failure: { code: "rate_limited" }, replied: true }),
        ],
      }),
    ).toBeNull();

    // Dismissed current failure key
    const first = resolveLatestRecoverableFailedTurn(base);
    expect(first).not.toBeNull();
    expect(
      resolveLatestRecoverableFailedTurn({
        ...base,
        dismissedFailureKey: first!.failureKey,
      }),
    ).toBeNull();
  });

  it("hides when a newer agent reply or newer user message superseded the failed run", () => {
    expect(
      resolveLatestRecoverableFailedTurn({
        agentWorking: false,
        currentActorId: HUMAN_ID,
        directAgentRegistration: makeAgent(),
        orderedMessages: [
          makeMessage(),
          makeMessage({
            author: {
              display_name: "Sol",
              id: AGENT_ID,
              kind: "agent",
              tenant_id: TENANT_ID,
            },
            created_at: "2026-12-23T12:01:00Z",
            id: "msg-reply",
            raw_message: "Here is the summary",
          }),
        ],
        room: makeRoom(),
        runStatuses: [makeRun({ failure: { code: "rate_limited" } })],
      }),
    ).toBeNull();
  });

  it("resolveLatestTerminalFailureKey and resolveQueueBlockingRunState pause on interrupted, resumable, detail-less stopped, and late failures while ignoring user cancels", () => {
    expect(
      resolveLatestTerminalFailureKey({
        agentId: AGENT_ID,
        runStatuses: [makeRun({ failure: { code: "execution_failed" } })],
      }),
    ).toContain("execution_failed");

    // P1-7: interrupted / resumable runs MUST pause the follow-up queue.
    expect(
      resolveQueueBlockingRunState({
        agentId: AGENT_ID,
        runStatuses: [
          makeRun({
            failure: { code: "interrupted" },
            resume_available: true,
          }),
        ],
      }),
    ).toMatchObject({
      kind: "failed_or_unconfirmed",
      pauseReason: "reply_failed",
    });

    // P1-7: detail-less aborted/stopped run without replied MUST pause queue.
    expect(
      resolveQueueBlockingRunState({
        agentId: AGENT_ID,
        runStatuses: [
          makeRun({
            failure: undefined,
            replied: false,
            status: "aborted",
            stop_reason: "error",
          }),
        ],
      }),
    ).toMatchObject({
      kind: "failed_or_unconfirmed",
      pauseReason: "reply_failed",
    });

    // User cancel is classified distinctly as user_canceled (not succeeded).
    expect(
      resolveQueueBlockingRunState({
        agentId: AGENT_ID,
        runStatuses: [makeRun({ failure: undefined, stop_reason: "canceled" })],
      }),
    ).toMatchObject({ kind: "user_canceled" });

    // P1-7: active/replied MUST remain working (NOT succeeded) while tools run.
    expect(
      resolveQueueBlockingRunState({
        agentId: AGENT_ID,
        runStatuses: [
          makeRun({
            failure: undefined,
            replied: true,
            status: "active",
          }),
        ],
      }),
    ).toMatchObject({ kind: "working" });

    // P1-7: non-user-canceled aborted run EVEN WITH replied: true MUST pause (NOT succeeded).
    expect(
      resolveQueueBlockingRunState({
        agentId: AGENT_ID,
        runStatuses: [
          makeRun({
            failure: undefined,
            replied: true,
            status: "aborted",
            stop_reason: "error",
          }),
        ],
      }),
    ).toMatchObject({
      kind: "failed_or_unconfirmed",
      pauseReason: "reply_failed",
    });

    // Only completed + replied + no failure/resume_available is succeeded.
    expect(
      resolveQueueBlockingRunState({
        agentId: AGENT_ID,
        runStatuses: [
          makeRun({
            failure: undefined,
            replied: true,
            status: "completed",
          }),
        ],
      }),
    ).toMatchObject({ kind: "succeeded" });
  });

  it("enforces 0ms forward tolerance so +500ms follow-ups never hijack the real triggering prompt and degrades to Switch-only on ambiguity (P1-4)", () => {
    const followUpTurn = resolveLatestRecoverableFailedTurn({
      agentWorking: false,
      currentActorId: HUMAN_ID,
      directAgentRegistration: makeAgent(),
      orderedMessages: [
        makeMessage({
          created_at: "2026-12-23T12:00:04.000Z",
          id: "msg-original",
          raw_message: "Original triggering prompt",
        }),
        makeMessage({
          created_at: "2026-12-23T12:00:05.500Z",
          id: "msg-followup-plus-500ms",
          raw_message: "Unrelated +500ms follow-up",
        }),
      ],
      room: makeRoom(),
      runStatuses: [
        makeRun({
          created_at: "2026-12-23T12:00:05.000Z",
          failure: { code: "rate_limited" },
          finished_at: "2026-12-23T12:00:10.000Z",
          updated_at: "2026-12-23T12:00:10.000Z",
        }),
      ],
    });
    expect(followUpTurn?.resendablePromptText).toBe(
      "Original triggering prompt",
    );
    expect(followUpTurn?.resendableMessageId).toBe("msg-original");

    // When ONLY a +500ms post-run message exists (no pre-run trigger), safely degrade to Switch-only.
    const onlyPostRunTurn = resolveLatestRecoverableFailedTurn({
      agentWorking: false,
      currentActorId: HUMAN_ID,
      directAgentRegistration: makeAgent(),
      orderedMessages: [
        makeMessage({
          created_at: "2026-12-23T12:00:05.500Z",
          id: "msg-only-after-start",
          raw_message: "Sent +500ms after run created",
        }),
      ],
      room: makeRoom(),
      runStatuses: [
        makeRun({
          created_at: "2026-12-23T12:00:05.000Z",
          failure: { code: "rate_limited" },
          finished_at: "2026-12-23T12:00:10.000Z",
          updated_at: "2026-12-23T12:00:10.000Z",
        }),
      ],
    });
    expect(onlyPostRunTurn).not.toBeNull();
    expect(onlyPostRunTurn?.resendablePromptText).toBeUndefined();

    // Two concurrent same-second human prompts before run start -> ambiguous -> Switch-only.
    const concurrentTurn = resolveLatestRecoverableFailedTurn({
      agentWorking: false,
      currentActorId: HUMAN_ID,
      directAgentRegistration: makeAgent(),
      orderedMessages: [
        makeMessage({
          created_at: "2026-12-23T12:00:04.100Z",
          id: "msg-c1",
          raw_message: "First concurrent prompt",
        }),
        makeMessage({
          created_at: "2026-12-23T12:00:04.700Z",
          id: "msg-c2",
          raw_message: "Second concurrent prompt",
        }),
      ],
      room: makeRoom(),
      runStatuses: [
        makeRun({
          created_at: "2026-12-23T12:00:05.000Z",
          failure: { code: "rate_limited" },
          finished_at: "2026-12-23T12:00:10.000Z",
          updated_at: "2026-12-23T12:00:10.000Z",
        }),
      ],
    });
    expect(concurrentTurn).not.toBeNull();
    expect(concurrentTurn?.resendablePromptText).toBeUndefined();
  });

  it("ignores background runs, strips duplicate @Agent prefix on resend, and safely degrades to Switch-only when trigger attribution is uncertain (P1-4)", () => {
    // Background run failure must NEVER trigger the foreground recovery strip.
    expect(
      resolveLatestRecoverableFailedTurn({
        agentWorking: false,
        currentActorId: HUMAN_ID,
        directAgentRegistration: makeAgent(),
        orderedMessages: [makeMessage()],
        room: makeRoom(),
        runStatuses: [
          makeRun({
            failure: { code: "rate_limited" },
            visibility_kind: "background_routine",
          }),
        ],
      }),
    ).toBeNull();

    // A message sent even 2 seconds AFTER the failure supersedes it (never mis-attributed).
    expect(
      resolveLatestRecoverableFailedTurn({
        agentWorking: false,
        currentActorId: HUMAN_ID,
        directAgentRegistration: makeAgent(),
        orderedMessages: [
          makeMessage({
            created_at: "2026-12-23T12:00:12Z",
            id: "msg-after-fail",
            raw_message: "Brand new message sent 2s after fail",
          }),
        ],
        room: makeRoom(),
        runStatuses: [
          makeRun({
            created_at: "2026-12-23T12:00:05Z",
            failure: { code: "rate_limited" },
            finished_at: "2026-12-23T12:00:10Z",
            updated_at: "2026-12-23T12:00:10Z",
          }),
        ],
      }),
    ).toBeNull();

    // A stale message 1 day old must NOT be attached as resendablePromptText (degrades to Switch-only).
    const staleDate = new Date(
      Date.parse("2026-12-23T12:00:05Z") - MAX_TRIGGER_MESSAGE_AGE_MS - 60_000,
    ).toISOString();
    const staleTurn = resolveLatestRecoverableFailedTurn({
      agentWorking: false,
      currentActorId: HUMAN_ID,
      directAgentRegistration: makeAgent(),
      orderedMessages: [
        makeMessage({
          created_at: staleDate,
          id: "msg-yesterday",
          raw_message: "Yesterday prompt",
        }),
      ],
      room: makeRoom(),
      runStatuses: [makeRun({ failure: { code: "rate_limited" } })],
    });
    expect(staleTurn).not.toBeNull();
    expect(staleTurn?.resendablePromptText).toBeUndefined();

    // Direct-room `@Sol hello` strips the leading peer mention to prevent `@Sol @Sol hello`.
    const prefixedTurn = resolveLatestRecoverableFailedTurn({
      agentWorking: false,
      currentActorId: HUMAN_ID,
      directAgentRegistration: makeAgent(),
      orderedMessages: [
        makeMessage({
          raw_message: "@Sol hello world",
          segments: [
            {
              content: "@Sol",
              target: AGENT_ID,
              target_type: "agent",
              type: "reference",
            },
            { content: " hello world", type: "text" },
          ],
        }),
      ],
      room: makeRoom(),
      runStatuses: [makeRun({ failure: { code: "rate_limited" } })],
    });
    expect(prefixedTurn?.resendablePromptText).toBe("hello world");

    const plainPrefixedTurn = resolveLatestRecoverableFailedTurn({
      agentWorking: false,
      currentActorId: HUMAN_ID,
      directAgentRegistration: makeAgent(),
      orderedMessages: [
        makeMessage({
          raw_message: "@Sol hello again",
          segments: [{ content: "@Sol hello again", type: "text" }],
        }),
      ],
      room: makeRoom(),
      runStatuses: [makeRun({ failure: { code: "rate_limited" } })],
    });
    expect(plainPrefixedTurn?.resendablePromptText).toBe("hello again");
  });
});

describe("buildRecoveryModelCandidates", () => {
  it("ranks ready local models (loaded before idle) ahead of healthy cross-runtime cloud models", () => {
    const result = buildRecoveryModelCandidates({
      computers: [makeComputer()],
      localModelsView: makeLocalModelsView({
        "gemma-3-27b": "loaded",
        "qwen3-coder-30b": "idle",
      }),
      registration: makeAgent(),
      strictLocalOnly: false,
      t: translate,
    });

    expect(result.originIsLocal).toBe(false);
    expect(result.candidates).toHaveLength(3);
    // Loaded local model #1, idle local model #2, diverse healthy cloud model #3
    expect(result.candidates[0]).toMatchObject({
      isLocal: true,
      label: "Gemma 3 27B",
      localLoaded: true,
      requiresCloudDisclosure: false,
    });
    expect(result.candidates[1]).toMatchObject({
      isLocal: true,
      label: "Qwen3 Coder 30B",
      localLoaded: false,
      requiresCloudDisclosure: false,
    });
    expect(result.candidates[2]?.isLocal).toBe(false);
    expect(result.candidates[2]?.runtimeType).not.toBe("claude");
    expect(result.candidates[2]?.requiresCloudDisclosure).toBe(false);
  });

  it("excludes non-ready local models (absent, downloading, failed) and unhealthy runtimes", () => {
    const computer = makeComputer({
      runtimes: [
        ...makeComputer().runtimes.filter((r) => r.type !== "codex"),
        {
          health: {
            communication: {
              evidence: "catalog_available",
              failure_reason: "none",
              next: "none",
              state: "healthy",
            },
            execution: {
              evidence: "default_execution_marker",
              failure_reason: "none",
              next: "none",
              state: "healthy",
            },
            files: {
              evidence: "scratch_round_trip",
              failure_reason: "none",
              next: "none",
              state: "healthy",
            },
            model: {
              evidence: "catalog_missing",
              failure_reason: "model_unavailable",
              next: "refresh_runtime_model_catalog",
              state: "failed",
            },
            overall_state: "failed",
            permissions: {
              evidence: "read_only_denial_missing",
              failure_reason: "none",
              next: "none",
              state: "healthy",
            },
            trigger: "manual",
          },
          models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
          status: "ready",
          type: "codex",
        },
      ],
    });

    const result = buildRecoveryModelCandidates({
      computers: [computer],
      localModelsView: makeLocalModelsView({
        "gemma-3-27b": "downloading",
        "qwen3-coder-30b": "absent",
      }),
      registration: makeAgent(),
      strictLocalOnly: false,
      t: translate,
    });

    expect(result.candidates.every((c) => !c.isLocal)).toBe(true);
    expect(result.candidates.some((c) => c.runtimeType === "codex")).toBe(
      false,
    );
  });

  it("strictly enforces Air-Gap / offline local-only guard (0 cloud models)", () => {
    const withLocal = buildRecoveryModelCandidates({
      computers: [makeComputer()],
      localModelsView: makeLocalModelsView({
        "gemma-3-27b": "absent",
        "qwen3-coder-30b": "loaded",
      }),
      registration: makeAgent(),
      strictLocalOnly: true,
      t: translate,
    });

    expect(withLocal.candidates).toHaveLength(1);
    expect(withLocal.candidates[0]?.isLocal).toBe(true);
    expect(withLocal.candidates[0]?.label).toBe("Qwen3 Coder 30B");

    const withNoLocal = buildRecoveryModelCandidates({
      computers: [makeComputer()],
      localModelsView: makeLocalModelsView({
        "gemma-3-27b": "absent",
        "qwen3-coder-30b": "downloading",
      }),
      registration: makeAgent(),
      strictLocalOnly: true,
      t: translate,
    });

    expect(withNoLocal.candidates).toEqual([]);
  });

  it("marks cloud candidates with requiresCloudDisclosure when the failed model was local", () => {
    const localAgent = makeAgent({
      runtime: {
        model: "localmodels-library/qwen3-coder-30b",
        placement: {
          computer_id: "comp-1",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-1",
        },
      },
    });

    expect(
      isLocalModelTarget("pi", "localmodels-library/qwen3-coder-30b"),
    ).toBe(true);
    expect(
      isLocalModelTarget(
        "pi",
        "localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B",
      ),
    ).toBe(true);
    expect(isLocalModelTarget("pi", "ollama/test", [])).toBe(false);
    expect(isLocalModelTarget("pi", "ollama/qwen3", [{ id: "qwen3" }])).toBe(
      true,
    );
    expect(isLocalModelTarget("pi", "localmodels-byok/openai/gpt-5.4")).toBe(
      false,
    );
    expect(isLocalModelTarget("claude", "claude-opus-4-6")).toBe(false);

    const result = buildRecoveryModelCandidates({
      computers: [makeComputer()],
      localModelsView: makeLocalModelsView({
        "gemma-3-27b": "absent",
        "qwen3-coder-30b": "failed",
      }),
      registration: localAgent,
      strictLocalOnly: false,
      t: translate,
    });

    expect(result.originIsLocal).toBe(true);
    expect(result.candidates.length).toBeGreaterThan(0);
    for (const candidate of result.candidates) {
      expect(candidate.isLocal).toBe(false);
      expect(candidate.requiresCloudDisclosure).toBe(true);
      expect(candidate.providerShortName.length).toBeGreaterThan(0);
    }
  });

  it("rejects empty catalogs, unverified ollama/test, stale library IDs, and offline computers with cached ready runtimes (P1-1)", () => {
    const computerWithStaleAndOllama = makeComputer({
      runtimes: [
        {
          models: [
            { id: "ollama/test", label: "Ollama Test" },
            { id: "localmodels-library/expired-model", label: "Expired Model" },
          ],
          status: "ready",
          type: "pi",
        },
        {
          models: [{ id: "gpt-5.4", is_default: true, label: "GPT-5.4" }],
          status: "ready",
          type: "codex",
        },
      ],
    });

    const emptyCatalogResult = buildRecoveryModelCandidates({
      computers: [computerWithStaleAndOllama],
      localModelsView: makeLocalModelsView({}),
      registration: makeAgent(),
      strictLocalOnly: true,
      t: translate,
    });
    expect(emptyCatalogResult.candidates).toEqual([]);

    const missingCatalogResult = buildRecoveryModelCandidates({
      computers: [computerWithStaleAndOllama],
      localModelsView: undefined,
      registration: makeAgent(),
      strictLocalOnly: true,
      t: translate,
    });
    expect(missingCatalogResult.candidates).toEqual([]);

    const offlineComputer = makeComputer({ status: "offline" });
    const offlineResult = buildRecoveryModelCandidates({
      computers: [offlineComputer],
      localModelsView: makeLocalModelsView({
        "gemma-3-27b": "loaded",
        "qwen3-coder-30b": "idle",
      }),
      registration: makeAgent(),
      strictLocalOnly: false,
      t: translate,
    });
    expect(offlineResult.candidates).toEqual([]);
  });

  it("preserves frozen local origin disclosure and excludes original failed model after registration mutates on same turn (P1-3)", () => {
    const mutatedToCloudRegistration = makeAgent({
      runtime: {
        model: "gpt-5.4",
        placement: {
          computer_id: "comp-1",
          runtime_type: "codex",
          type: "local",
          workspace_grant_id: "grant-1",
        },
      },
    });
    const result = buildRecoveryModelCandidates({
      computers: [makeComputer()],
      frozenOrigin: {
        originIsLocal: true,
        originModelId: "localmodels-library/qwen3-coder-30b",
        originRuntimeType: "pi",
      },
      localModelsView: makeLocalModelsView({
        "gemma-3-27b": "absent",
        "qwen3-coder-30b": "loaded",
      }),
      registration: mutatedToCloudRegistration,
      strictLocalOnly: false,
      t: translate,
    });

    expect(result.originIsLocal).toBe(true);
    expect(
      result.candidates.some((c) => c.modelId.includes("qwen3-coder-30b")),
    ).toBe(false);
    const cloudChips = result.candidates.filter((c) => !c.isLocal);
    expect(cloudChips.length).toBeGreaterThan(0);
    for (const chip of cloudChips) {
      expect(chip.requiresCloudDisclosure).toBe(true);
    }
  });

  it("strictly rejects retired managed local selectors that only share a provider prefix with a ready catalog entry (P1-1)", () => {
    const computerWithRetiredVariant = makeComputer({
      runtimes: [
        {
          models: [
            { id: "localmodels-lib-qwen/retired", label: "Qwen Retired" },
          ],
          status: "ready",
          type: "pi",
        },
        {
          models: [{ id: "gpt-5.4", is_default: true, label: "GPT-5.4" }],
          status: "ready",
          type: "codex",
        },
      ],
    });

    const readyCatalogServingCurrent: LocalModelsView = {
      available: true,
      computer: {
        computer_id: "comp-1",
        display_name: "Studio Mac",
        status: "online",
      },
      models: [
        {
          model: {
            context_tokens: 32768,
            display_name: "Qwen Current",
            engine: "omlx",
            id: "qwen",
            name: "Qwen Current",
            pi_model: "localmodels-lib-qwen/current",
            quant: "Q4_K_M",
            state: "loaded",
          } as unknown as LocalModelsView["models"][number]["model"],
          used_by: [],
        },
      ],
      pools: [],
      viewer_is_owner: true,
    } as unknown as LocalModelsView;

    const result = buildRecoveryModelCandidates({
      computers: [computerWithRetiredVariant],
      localModelsView: readyCatalogServingCurrent,
      registration: makeAgent(),
      strictLocalOnly: true,
      t: translate,
    });

    expect(
      result.candidates.some(
        (c) => c.modelId === "localmodels-lib-qwen/retired",
      ),
    ).toBe(false);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.modelId).toBe("localmodels-lib-qwen/current");
  });

  it("does not prematurely freeze cold-loaded ollama origin as non-local and upgrades disclosure once catalog hydrates (P1-3)", () => {
    clearAllModelRecoveryTurnState();
    const ollamaAgent = makeAgent({
      runtime: {
        model: "ollama/qwen3",
        placement: {
          computer_id: "comp-1",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-1",
        },
      },
    });
    const turnKey = "scope-cold-ollama::turn-1";

    const coldResult = buildRecoveryModelCandidates({
      computers: [makeComputer()],
      localModelsView: undefined,
      registration: ollamaAgent,
      strictLocalOnly: false,
      t: translate,
    });
    expect(coldResult.computedOrigin.originEvidenceFinal).toBe(false);
    const frozenCold = getOrFreezeFailureOrigin(
      turnKey,
      coldResult.computedOrigin,
    );
    expect(frozenCold.originEvidenceFinal).toBe(false);

    const hydratedCatalog: LocalModelsView = {
      available: true,
      computer: {
        computer_id: "comp-1",
        display_name: "Studio Mac",
        status: "online",
      },
      models: [
        {
          model: {
            context_tokens: 32768,
            display_name: "Qwen 3",
            engine: "ollama",
            id: "qwen3",
            name: "Qwen 3",
            pi_model: "ollama/qwen3",
            state: "failed",
          } as unknown as LocalModelsView["models"][number]["model"],
          used_by: [],
        },
      ],
      pools: [],
      viewer_is_owner: true,
    } as unknown as LocalModelsView;

    const hydratedResult = buildRecoveryModelCandidates({
      computers: [makeComputer()],
      frozenOrigin: frozenCold,
      localModelsView: hydratedCatalog,
      registration: makeAgent({
        runtime: {
          model: "gpt-5.4",
          placement: {
            computer_id: "comp-1",
            runtime_type: "codex",
            type: "local",
            workspace_grant_id: "grant-1",
          },
        },
      }),
      strictLocalOnly: false,
      t: translate,
    });
    const upgraded = getOrFreezeFailureOrigin(
      turnKey,
      hydratedResult.computedOrigin,
    );
    expect(upgraded.originIsLocal).toBe(true);
    expect(upgraded.originEvidenceFinal).toBe(true);
    expect(hydratedResult.originIsLocal).toBe(true);
    const cloudChips = hydratedResult.candidates.filter((c) => !c.isLocal);
    expect(cloudChips.length).toBeGreaterThan(0);
    for (const chip of cloudChips) {
      expect(chip.requiresCloudDisclosure).toBe(true);
    }
    clearAllModelRecoveryTurnState();
  });
});

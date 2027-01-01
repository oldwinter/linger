import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, type ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { loadTranslation, setLanguage } from "@/i18n/language";
import type { RuntimeActivityProgress } from "../../runtime-status/runtime-presentation-events";
import { RoomExecutionDock } from "../agent-streaming-status-dock";
import { deriveCalmRunProgress } from "../live-run-lingerx/live-run-calm-model";
import {
  buildLocalPrefillContext,
  countUserInputChars,
  detectSilentPrefillCandidate,
  estimateLatestUserInputChars,
  extractRealPrefillProgress,
  isAgentLocalModelRuntime,
  isExplicitLoopbackInferenceEndpoint,
  LOCAL_PREFILL_SILENT_THRESHOLD_MS,
  reconcileLocalPrefillTracking,
  resolveLocalPrefillProgressView,
  type LocalPrefillComputerLike,
} from "./local-prefill-progress-model";

const JARGON_PATTERN =
  /\b(?:prefill(?:ing)?|ttft|kv\s*cache|prompt_tokens?)\b/iu;

function makeRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: { display_name: "Linger", id: "agent-local-1", kind: "agent" },
    created_at: "2026-12-26T10:00:00.000Z",
    id: "run-status-1",
    replied: false,
    revision: 1,
    room_id: "room-1",
    run_id: "run-1",
    status: "active",
    updated_at: "2026-12-26T10:00:00.000Z",
    ...overrides,
  };
}

function makeStatusEvent(
  ordinal: string,
  status: "queued" | "working" | "thinking" | "waiting_background",
  createdAt?: string,
  stage?: "loading_local_model" | "yielded",
): TeamHubRuntimePresentationEventRecord {
  return {
    ...(createdAt ? { created_at: createdAt } : {}),
    event: {
      ...(stage ? { stage } : {}),
      status,
      type: "status.changed",
    },
    event_ordinal: ordinal,
    segment_id: "segment-1",
  };
}

function makeActivityStartedEvent(
  ordinal: string,
  activityId: string,
  kind:
    | "command"
    | "interaction"
    | "read"
    | "recovery"
    | "response"
    | "review"
    | "tool",
  title: string,
  options: {
    readonly createdAt?: string;
    readonly progress?: RuntimeActivityProgress;
  } = {},
): TeamHubRuntimePresentationEventRecord {
  return {
    ...(options.createdAt ? { created_at: options.createdAt } : {}),
    event: {
      activity_id: activityId,
      kind,
      ...(options.progress ? { progress: options.progress } : {}),
      title,
      type: "activity.started",
    },
    event_ordinal: ordinal,
    segment_id: "segment-1",
  };
}

function makeActivityUpdatedEvent(
  ordinal: string,
  activityId: string,
  detail: string,
  options: {
    readonly createdAt?: string;
    readonly progress?: RuntimeActivityProgress;
  } = {},
): TeamHubRuntimePresentationEventRecord {
  return {
    ...(options.createdAt ? { created_at: options.createdAt } : {}),
    event: {
      activity_id: activityId,
      detail,
      ...(options.progress ? { progress: options.progress } : {}),
      type: "activity.updated",
    },
    event_ordinal: ordinal,
    segment_id: "segment-1",
  };
}

function makeActivityFinishedEvent(
  ordinal: string,
  activityId: string,
  outcome: "succeeded" | "failed" | "canceled" = "succeeded",
  createdAt?: string,
): TeamHubRuntimePresentationEventRecord {
  return {
    ...(createdAt ? { created_at: createdAt } : {}),
    event: {
      activity_id: activityId,
      outcome,
      type: "activity.finished",
    },
    event_ordinal: ordinal,
    segment_id: "segment-1",
  };
}

function makeOutputCreatedEvent(
  ordinal: string,
  outputId = "msg-out-1",
  createdAt?: string,
): TeamHubRuntimePresentationEventRecord {
  return {
    ...(createdAt ? { created_at: createdAt } : {}),
    event: {
      output_id: outputId,
      output_kind: "message",
      surface: "room_timeline",
      type: "presentation.output_created",
    },
    event_ordinal: ordinal,
    segment_id: "segment-1",
  };
}

function makeAgent(
  id: string,
  runtimeType: "pi" | "claude" | "codex" | "gemini" | "dsh",
  model: string,
  computerId = "comp-mac-1",
): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-25T00:00:00.000Z",
      display_name: "Linger",
      handle: `@${id}`,
      id,
      kind: "agent",
      tenant_id: "tenant-1",
    },
    agent_management_id: `mgmt-${id}`,
    agent_type: "general",
    configuration_revision: 1,
    created_at: "2026-12-25T00:00:00.000Z",
    created_by: {
      display_name: "Owner",
      id: "human-1",
      kind: "human",
      tenant_id: "tenant-1",
    },
    description: "",
    instructions: "",
    runtime: {
      model,
      placement: {
        computer_id: computerId,
        runtime_type: runtimeType,
        type: "local",
        workspace_grant_id: "grant-1",
      },
    },
    skill_bindings: [],
    updated_at: "2026-12-25T00:00:00.000Z",
    visibility_scope: "sponsor",
  };
}

function makeHumanMessage(
  id: string,
  rawMessage: string,
  createdAt: string,
  authorId = "human-1",
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Owner",
      id: authorId,
      kind: "human",
      tenant_id: "tenant-1",
    },
    created_at: createdAt,
    id,
    message_kind: "conversation",
    raw_message: rawMessage,
    room_id: "room-1",
    segments: [{ content: rawMessage, type: "text" }],
    tenant_id: "tenant-1",
  };
}

function renderWithProviders(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>{ui}</MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

afterEach(async () => {
  vi.useRealTimers();
  await setLanguage("en");
});

describe("local-prefill-progress-model", () => {
  it("classifies managed local models and local engines while excluding cloud, BYOK, and subscription models", () => {
    const cachedComputers: readonly LocalPrefillComputerLike[] = [
      {
        computer_id: "comp-mac-1",
        runtimes: [
          {
            models: [
              {
                id: "localmodels-lib-qwen3/Qwen3-30B-A3B",
                is_default: true,
              },
            ],
            type: "pi",
          },
        ],
      },
      {
        computer_id: "comp-byok-1",
        runtimes: [
          {
            models: [
              {
                id: "localmodels-byok/openai/gpt-5.4",
                is_default: true,
              },
            ],
            type: "pi",
          },
        ],
      },
    ];

    expect(
      isAgentLocalModelRuntime(
        makeAgent("a1", "pi", "localmodels-lib-qwen3/Qwen3-30B-A3B").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("a2", "pi", "localmodels-library/localmodels-lib-gemma/gemma")
          .runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("a3", "pi", "localmodels/localmodels-agent").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("a4", "pi", "ollama/qwen3:32b").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("a5", "pi", "omlx/qwen3-coder").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("a6", "pi", "mlx/llama-3.3-70b").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(makeAgent("a7", "pi", "llamacpp/qwen3").runtime),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("a8", "pi", "pi-default", "comp-mac-1").runtime,
        cachedComputers,
      ),
    ).toBe(true);

    // Explicit loopback local inference endpoints (Ollama / LM Studio / llama.cpp OpenAI-compatible servers)
    // must be recognized as local when placement.type === "local".
    expect(
      isAgentLocalModelRuntime(
        makeAgent("l1", "pi", "http://127.0.0.1:11434/v1").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("l2", "pi", "https://127.0.0.1:8443/v1").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("l3", "pi", "http://localhost:11434/v1").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("l4", "pi", "http://[::1]:8080/v1").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("l5", "pi", "http://omlx.localhost:8000/v1").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("l6", "pi", "localhost:11434/qwen3").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("l7", "pi", "127.0.0.1:11434/v1").runtime,
      ),
    ).toBe(true);
    expect(
      isAgentLocalModelRuntime(makeAgent("l8", "pi", "[::1]:8080/v1").runtime),
    ).toBe(true);

    // Cloud, BYOK, subscription, spoofed hostnames, and unresolved defaults must never be treated as local.
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c1", "pi", "pi-default", "comp-byok-1").runtime,
        cachedComputers,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(makeAgent("c2", "pi", "pi-default").runtime),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c3", "pi", "localmodels-byok/openai/gpt-5.4").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c3b", "pi", "localmodels-byok-custom/qwen3").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c4", "claude", "claude-sonnet-4-6").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(makeAgent("c5", "codex", "gpt-5.4").runtime),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c6", "gemini", "gemini-2.5-pro").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c7", "dsh", "deepseek-official/deepseek-chat").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c8", "pi", "openai/gpt-4-local-test").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c9", "pi", "gpt-4-local-test").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c10", "pi", "https://api.openai.com/v1").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c11", "pi", "http://localhost@api.openai.com/v1").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c12", "pi", "https://localhost.evil.com/v1").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c13", "pi", "http://127.0.0.1.evil.com/v1").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c14", "pi", "http://127.999.0.1:11434/v1").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime(
        makeAgent("c15", "pi", "ftp://localhost:11434/v1").runtime,
      ),
    ).toBe(false);
    expect(
      isAgentLocalModelRuntime({ model: "http://127.0.0.1:11434/v1" }),
    ).toBe(false);
    expect(
      isExplicitLoopbackInferenceEndpoint("http://127.0.0.1:11434/v1"),
    ).toBe(true);
    expect(isExplicitLoopbackInferenceEndpoint("openai/gpt-4-local-test")).toBe(
      false,
    );
  });

  it("returns 0 when the latest human turn is empty instead of borrowing an earlier turn's character count", () => {
    const messagesWithEmptyLatest: TeamHubMessage[] = [
      makeHumanMessage("m1", "10 chars!!", "2026-12-26T09:59:00.000Z"),
      makeHumanMessage("m2", "", "2026-12-26T10:00:00.000Z"),
    ];
    expect(
      estimateLatestUserInputChars({
        currentActorId: "human-1",
        messages: messagesWithEmptyLatest,
      }),
    ).toBe(0);

    const messagesWithWhitespaceLatest: TeamHubMessage[] = [
      makeHumanMessage("m1", "10 chars!!", "2026-12-26T09:59:00.000Z"),
      makeHumanMessage("m2", "   \n\t  ", "2026-12-26T10:00:00.000Z"),
    ];
    expect(
      estimateLatestUserInputChars({
        currentActorId: "human-1",
        messages: messagesWithWhitespaceLatest,
      }),
    ).toBe(0);

    const messagesWithNewerEmptyOutgoing: TeamHubMessage[] = [
      makeHumanMessage("m1", "10 chars!!", "2026-12-26T09:59:00.000Z"),
    ];
    expect(
      estimateLatestUserInputChars({
        currentActorId: "human-1",
        messages: messagesWithNewerEmptyOutgoing,
        outgoingMessages: [{ body: "", createdAt: "2026-12-26T10:00:00.000Z" }],
      }),
    ).toBe(0);

    const multiHumanEmptyLatest: TeamHubMessage[] = [
      makeHumanMessage(
        "m1",
        "10 chars!!",
        "2026-12-26T09:59:00.000Z",
        "human-1",
      ),
      makeHumanMessage("m2", "", "2026-12-26T10:00:00.000Z", "human-2"),
    ];
    expect(
      estimateLatestUserInputChars({
        currentActorId: "human-1",
        messages: multiHumanEmptyLatest,
      }),
    ).toBe(0);
  });

  it("excludes status.changed events in loading_local_model or yielded stage even when status is working", () => {
    const startIso = "2026-12-26T10:00:00.000Z";
    const thinkingIso = "2026-12-26T10:00:12.000Z";
    const run = makeRunStatus({ created_at: startIso });
    const ctx = {
      inputCharCount: 12_400,
      isLocalModelByActorId: { "agent-local-1": true },
    };

    expect(
      detectSilentPrefillCandidate(
        {
          activities: [],
          outputsCount: 0,
          records: [
            makeStatusEvent("1", "working", startIso, "loading_local_model"),
          ],
          runKey: "run:run-1",
          runStatus: run,
          state: "Working",
        },
        ctx,
      ),
    ).toBeNull();

    expect(
      detectSilentPrefillCandidate(
        {
          activities: [],
          outputsCount: 0,
          records: [makeStatusEvent("1", "working", startIso, "yielded")],
          runKey: "run:run-1",
          runStatus: run,
          state: "Working",
        },
        ctx,
      ),
    ).toBeNull();

    // Leaving loading_local_model re-anchors freshly at the new thinking timestamp.
    const afterLoad = detectSilentPrefillCandidate(
      {
        activities: [],
        outputsCount: 0,
        records: [
          makeStatusEvent("1", "working", startIso, "loading_local_model"),
          makeStatusEvent("2", "thinking", thinkingIso),
        ],
        runKey: "run:run-1",
        runStatus: run,
        state: "Thinking",
      },
      ctx,
    );
    expect(afterLoad).toMatchObject({
      anchorKey: "status:2",
      runKey: "run:run-1",
      serverSinceMs: Date.parse(thinkingIso),
    });
  });

  it("resets anchor, serverSinceMs, and monotonic progress when a second prefilling_context cycle starts in the same run", () => {
    const t0Iso = "2026-12-26T10:00:00.000Z";
    const t4Iso = "2026-12-26T10:00:04.000Z";
    const t6Iso = "2026-12-26T10:00:06.000Z";
    const run = makeRunStatus({ created_at: t0Iso });
    const ctx = {
      inputCharCount: 12_000,
      isLocalModelByActorId: { "agent-local-1": true },
    };

    const round1Records = [
      makeStatusEvent("1", "working", t0Iso),
      makeActivityStartedEvent("2", "p1", "response", "prefilling_context", {
        createdAt: t0Iso,
        progress: { done: 8_000, percent: 80, total: 10_000 },
      }),
    ];
    const round1Candidate = detectSilentPrefillCandidate(
      {
        activities: [
          {
            activityId: "p1",
            kind: "response",
            progress: { done: 8_000, percent: 80, total: 10_000 },
            title: "prefilling_context",
          },
        ],
        outputsCount: 0,
        records: round1Records,
        runKey: "run:run-1",
        runStatus: run,
        state: "Working",
      },
      ctx,
    );
    expect(round1Candidate).toMatchObject({
      anchorKey: "status:1",
      realProgress: { activityId: "p1", percent: 80 },
      serverSinceMs: Date.parse(t0Iso),
    });

    const trackedRound1 = reconcileLocalPrefillTracking(
      {},
      "room-1",
      "room-1",
      round1Candidate ? [round1Candidate] : [],
      Date.parse(t0Iso),
    );

    const round2Records = [
      ...round1Records,
      makeActivityFinishedEvent("3", "p1", "succeeded", t4Iso),
      makeActivityStartedEvent("4", "p2", "response", "prefilling_context", {
        createdAt: t6Iso,
        progress: { done: 2_000, percent: 20, total: 10_000 },
      }),
    ];
    const round2Candidate = detectSilentPrefillCandidate(
      {
        activities: [
          {
            activityId: "p1",
            kind: "response",
            outcome: "succeeded",
            title: "prefilling_context",
          },
          {
            activityId: "p2",
            kind: "response",
            progress: { done: 2_000, percent: 20, total: 10_000 },
            title: "prefilling_context",
          },
        ],
        outputsCount: 0,
        records: round2Records,
        runKey: "run:run-1",
        runStatus: run,
        state: "Working",
      },
      ctx,
    );
    expect(round2Candidate).toMatchObject({
      anchorKey: "activity:p2:4",
      realProgress: { activityId: "p2", percent: 20 },
      serverSinceMs: Date.parse(t6Iso),
    });

    const trackedRound2 = reconcileLocalPrefillTracking(
      trackedRound1,
      "room-1",
      "room-1",
      round2Candidate ? [round2Candidate] : [],
      Date.parse(t6Iso),
    );
    expect(trackedRound2["run:run-1"]).toMatchObject({
      activityId: "p2",
      anchorKey: "activity:p2:4",
      maxPercent: 20,
      observedSinceMs: Date.parse(t6Iso),
    });
  });

  it("enforces exact millisecond threshold boundary (10,000ms is hidden, 10,001ms is immediately visible)", () => {
    const candidate = {
      anchorKey: "status:1",
      hasActivePrefillPhase: false,
      inputCharCount: 12_400,
      runKey: "run:run-1",
    };
    const tracked = {
      anchorKey: "status:1",
      observedSinceMs: 0,
    };

    expect(
      resolveLocalPrefillProgressView({
        candidate,
        hasExplicitClockOverride: false,
        nowMs: 10_000,
        thresholdMs: LOCAL_PREFILL_SILENT_THRESHOLD_MS,
        tracked,
      }),
    ).toBeNull();

    expect(
      resolveLocalPrefillProgressView({
        candidate,
        hasExplicitClockOverride: false,
        nowMs: 10_001,
        thresholdMs: LOCAL_PREFILL_SILENT_THRESHOLD_MS,
        tracked,
      }),
    ).toEqual({
      inputChars: 12_400,
      kind: "honest_wait",
      runKey: "run:run-1",
      waitSeconds: 10,
    });

    expect(
      resolveLocalPrefillProgressView({
        candidate,
        hasExplicitClockOverride: false,
        nowMs: 10_999,
        thresholdMs: LOCAL_PREFILL_SILENT_THRESHOLD_MS,
        tracked,
      }),
    ).toEqual({
      inputChars: 12_400,
      kind: "honest_wait",
      runKey: "run:run-1",
      waitSeconds: 10,
    });

    expect(
      resolveLocalPrefillProgressView({
        candidate,
        hasExplicitClockOverride: false,
        nowMs: 11_000,
        thresholdMs: LOCAL_PREFILL_SILENT_THRESHOLD_MS,
        tracked,
      }),
    ).toEqual({
      inputChars: 12_400,
      kind: "honest_wait",
      runKey: "run:run-1",
      waitSeconds: 11,
    });
  });

  it("counts Unicode code points safely and builds local prefill context from room messages", () => {
    expect(countUserInputChars("  hello \u{1F680} \u4f60\u597d\u0000  ")).toBe(
      10,
    );

    const messages: TeamHubMessage[] = [
      makeHumanMessage("m1", "short prompt", "2026-12-26T09:59:00.000Z"),
      makeHumanMessage("m2", "a".repeat(12_400), "2026-12-26T10:00:00.000Z"),
    ];
    expect(
      estimateLatestUserInputChars({ currentActorId: "human-1", messages }),
    ).toBe(12_400);

    const ctx = buildLocalPrefillContext({
      agents: [
        makeAgent("agent-local-1", "pi", "localmodels-lib-qwen3/Qwen3-30B-A3B"),
        makeAgent("agent-cloud-1", "claude", "claude-opus-4-6"),
      ],
      currentActorId: "human-1",
      messages,
    });
    expect(ctx.inputCharCount).toBe(12_400);
    expect(ctx.isLocalModelByActorId).toEqual({
      "agent-cloud-1": false,
      "agent-local-1": true,
    });
  });

  it("enforces percentage boundaries (0%, 99% incomplete cap, 100% complete) and rejects invalid payloads", () => {
    expect(
      extractRealPrefillProgress(
        "p1",
        { done: 0, percent: 0, total: 10_000 },
        12_000,
      ),
    ).toEqual({ activityId: "p1", percent: 0, remainingChars: 12_000 });

    expect(
      extractRealPrefillProgress(
        "p1",
        { done: 6_500, percent: 65, total: 10_000 },
        12_000,
      ),
    ).toEqual({ activityId: "p1", percent: 65, remainingChars: 4_200 });

    expect(
      extractRealPrefillProgress(
        "p1",
        { done: 9_999, percent: 99.9, total: 10_000 },
        12_000,
      ),
    ).toEqual({ activityId: "p1", percent: 99, remainingChars: 120 });

    expect(
      extractRealPrefillProgress(
        "p1",
        { done: 10_000, percent: 100, total: 10_000 },
        12_000,
      ),
    ).toEqual({ activityId: "p1", percent: 100 });

    expect(
      extractRealPrefillProgress("p1", { done: 50, total: 0 }, 12_000),
    ).toBeUndefined();
    expect(extractRealPrefillProgress("p1", undefined, 12_000)).toBeUndefined();
  });

  it("filters machine response phase titles out of calm run progress summaries", () => {
    expect(
      deriveCalmRunProgress([], "prefilling_context").activeStepSummary,
    ).toBeNull();
    expect(
      deriveCalmRunProgress([], "awaiting_model").activeStepSummary,
    ).toBeNull();
    expect(
      deriveCalmRunProgress([], "responding").activeStepSummary,
    ).toBeNull();
    expect(deriveCalmRunProgress([], "Reading schema").activeStepSummary).toBe(
      "Reading schema",
    );
  });
});

describe("RoomExecutionDock local prefill progress UX", () => {
  it("stays silent at or below 10 seconds and smoothly upgrades across the 10-second threshold (Branch B honest wait, no fake progress bar)", () => {
    vi.useFakeTimers();
    const startIso = "2026-12-26T10:00:00.000Z";
    vi.setSystemTime(new Date(startIso));

    const run = makeRunStatus({ created_at: startIso });
    const events = {
      [run.id]: [makeStatusEvent("1", "thinking", startIso)],
    };

    const { container } = renderWithProviders(
      <RoomExecutionDock
        localPrefillContext={{
          inputCharCount: 12_400,
          isLocalModelByActorId: { "agent-local-1": true },
        }}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={events}
        scopeKey={["teamhub", "tenant-1", "room-1"]}
      />,
    );

    // 0s -> strictly silent.
    expect(screen.queryByTestId("local-prefill-progress-pill")).toBeNull();

    // 10.000s (exact <= 10s boundary) -> still strictly silent.
    act(() => {
      vi.advanceTimersByTime(LOCAL_PREFILL_SILENT_THRESHOLD_MS);
    });
    expect(screen.queryByTestId("local-prefill-progress-pill")).toBeNull();

    // 10.001s (exact > 10s boundary) -> immediately surfaces in Branch B without waiting until 11s.
    act(() => {
      vi.advanceTimersByTime(1);
    });
    const pill = screen.getByTestId("local-prefill-progress-pill");
    const label = screen.getByTestId("local-prefill-progress-label");
    const liveRegion = screen.getByTestId("local-prefill-progress-live-region");
    expect(pill).toHaveAttribute("data-branch", "honest_wait");
    expect(pill).not.toHaveAttribute("aria-live");
    expect(pill).not.toHaveAttribute("role", "status");
    expect(liveRegion).toHaveAttribute("role", "status");
    expect(liveRegion).toHaveAttribute("aria-live", "polite");
    expect(liveRegion).toHaveAttribute("aria-atomic", "true");
    expect(liveRegion.className).toContain("sr-only");
    expect(label).toHaveTextContent(
      "Local model is reading your input (~12,400 chars) · Waiting 10s, still working",
    );

    // Advance 999ms to 11.000s -> ticks cleanly to 11s.
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(label).toHaveTextContent(
      "Local model is reading your input (~12,400 chars) · Waiting 11s, still working",
    );

    // Advance to 18s -> live tabular wait seconds update smoothly.
    act(() => {
      vi.advanceTimersByTime(7_000);
    });
    expect(label).toHaveTextContent(
      "Local model is reading your input (~12,400 chars) · Waiting 18s, still working",
    );
    expect(pill.querySelector(".tabular-nums")).not.toBeNull();

    // Strict honesty: NEVER renders a fake progress bar or percentage in Branch B.
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByTestId("local-prefill-progress-bar")).toBeNull();
    expect(pill.textContent).not.toContain("%");

    // Zero jargon and zero non-skeleton pulse animations.
    expect(container.textContent).not.toMatch(JARGON_PATTERN);
    expect(
      container.querySelectorAll(
        '[class*="animate-pulse"], [class*="animate-ping"]',
      ),
    ).toHaveLength(0);
  });

  it("renders Branch A real prefill progress monotonically without regression and clears jargon from the dock", () => {
    vi.useFakeTimers();
    const startIso = "2026-12-26T10:00:00.000Z";
    vi.setSystemTime(new Date(startIso));

    const run = makeRunStatus({ created_at: startIso });
    const renderDock = (
      records: readonly TeamHubRuntimePresentationEventRecord[],
      nowMs?: number,
    ) => (
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <MemoryRouter>
          <RoomExecutionDock
            localPrefillContext={{
              inputCharCount: 12_000,
              isLocalModelByActorId: { "agent-local-1": true },
            }}
            now={nowMs}
            runStatuses={[run]}
            runtimePresentationEventsByRunStatusId={{ [run.id]: records }}
            scopeKey={["teamhub", "tenant-1", "room-1"]}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );

    const t0 = Date.parse(startIso);
    const records65 = [
      makeStatusEvent("1", "working", startIso),
      makeActivityStartedEvent(
        "2",
        "phase-prefill",
        "response",
        "prefilling_context",
        {
          createdAt: startIso,
          progress: { done: 6_500, percent: 65, total: 10_000 },
        },
      ),
    ];

    const view = render(renderDock(records65, t0 + 18_000));
    const pill = screen.getByTestId("local-prefill-progress-pill");
    expect(pill).toHaveAttribute("data-branch", "real_progress");
    expect(pill).toHaveTextContent(
      "Reading long input (~65% read · ~4,200 chars left) · Waiting 18s",
    );

    const bar = screen.getByRole("progressbar", {
      name: "Long input reading progress",
    });
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(bar).toHaveAttribute("aria-valuenow", "65");
    expect(bar.firstElementChild).toHaveStyle({ transform: "scaleX(0.65)" });
    expect(bar.firstElementChild?.className).toContain(
      "motion-reduce:transition-none",
    );

    // Zero developer jargon anywhere in the dock once upgraded (>10s).
    expect(
      screen.getByTestId("agent-streaming-status-dock").textContent,
    ).not.toMatch(JARGON_PATTERN);

    // Regressing tick (58%) must NOT move percentage or remaining chars backward.
    const recordsRegressed = [
      ...records65,
      makeActivityUpdatedEvent("3", "phase-prefill", "working", {
        createdAt: "2026-12-26T10:00:19.000Z",
        progress: { done: 5_800, percent: 58, total: 10_000 },
      }),
    ];
    view.rerender(renderDock(recordsRegressed, t0 + 19_000));
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "65",
    );
    expect(screen.getByTestId("local-prefill-progress-pill")).toHaveTextContent(
      "Reading long input (~65% read · ~4,200 chars left) · Waiting 19s",
    );

    // Reaching 100% displays clean completion boundary without "0 chars left".
    const records100 = [
      ...recordsRegressed,
      makeActivityUpdatedEvent("4", "phase-prefill", "working", {
        createdAt: "2026-12-26T10:00:22.000Z",
        progress: { done: 10_000, percent: 100, total: 10_000 },
      }),
    ];
    view.rerender(renderDock(records100, t0 + 22_000));
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "100",
    );
    expect(screen.getByTestId("local-prefill-progress-pill")).toHaveTextContent(
      "Reading long input (100% read) · Waiting 22s",
    );

    // Minute formatting for > 60s waits and clean removal once prefill finishes into responding.
    view.rerender(renderDock(records100, t0 + 75_000));
    expect(screen.getByTestId("local-prefill-progress-pill")).toHaveTextContent(
      "Reading long input (100% read) · Waiting 1m 15s",
    );

    view.rerender(
      renderDock(
        [
          ...records100,
          makeActivityFinishedEvent(
            "5",
            "phase-prefill",
            "succeeded",
            "2026-12-26T10:01:15.000Z",
          ),
          makeActivityStartedEvent(
            "6",
            "phase-resp",
            "response",
            "responding",
            {
              createdAt: "2026-12-26T10:01:15.000Z",
            },
          ),
        ],
        t0 + 75_000,
      ),
    );
    expect(screen.queryByTestId("local-prefill-progress-pill")).toBeNull();
  });

  it("honestly degrades to Branch B without a progress bar when prefilling_context carries no numeric progress", () => {
    const startIso = "2026-12-26T10:00:00.000Z";
    const t0 = Date.parse(startIso);
    const run = makeRunStatus({ created_at: startIso });

    renderWithProviders(
      <RoomExecutionDock
        localPrefillContext={{
          inputCharCount: 8_500,
          isLocalModelByActorId: { "agent-local-1": true },
        }}
        now={t0 + 16_000}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={{
          [run.id]: [
            makeStatusEvent("1", "working", startIso),
            makeActivityStartedEvent(
              "2",
              "phase-prefill",
              "response",
              "prefilling_context",
              { createdAt: startIso },
            ),
          ],
        }}
        scopeKey={["teamhub", "tenant-1", "room-1"]}
      />,
    );

    const pill = screen.getByTestId("local-prefill-progress-pill");
    expect(pill).toHaveAttribute("data-branch", "honest_wait");
    expect(pill).toHaveTextContent(
      "Local model is reading your input (~8,500 chars) · Waiting 16s, still working",
    );
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("clears the pill and stops its timer immediately on first output token, cancellation, or room switch", () => {
    vi.useFakeTimers();
    const startIso = "2026-12-26T10:00:00.000Z";
    vi.setSystemTime(new Date(startIso));

    try {
      const run = makeRunStatus({ created_at: startIso });
      const thinkingRecords = [makeStatusEvent("1", "thinking", startIso)];
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      const renderDock = (
        records: readonly TeamHubRuntimePresentationEventRecord[],
        scopeKey: readonly string[] = ["teamhub", "tenant-1", "room-1"],
        runOverride: TeamHubRunStatus = run,
      ) => (
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <RoomExecutionDock
              localPrefillContext={{
                inputCharCount: 12_400,
                isLocalModelByActorId: { "agent-local-1": true },
              }}
              runStatuses={[runOverride]}
              runtimePresentationEventsByRunStatusId={{
                [runOverride.id]: records,
              }}
              scopeKey={scopeKey}
            />
          </MemoryRouter>
        </QueryClientProvider>
      );

      const view = render(renderDock(thinkingRecords));
      act(() => {
        vi.advanceTimersByTime(15_000);
      });
      expect(screen.getByTestId("local-prefill-progress-pill")).toBeVisible();

      const timersWhileSilent = vi.getTimerCount();

      // First streaming token arrives -> immediate disappearance & timer cleanup.
      view.rerender(
        renderDock([
          ...thinkingRecords,
          makeActivityStartedEvent(
            "2",
            "phase-resp",
            "response",
            "responding",
            {
              createdAt: "2026-12-26T10:00:15.000Z",
            },
          ),
        ]),
      );
      expect(screen.queryByTestId("local-prefill-progress-pill")).toBeNull();
      expect(vi.getTimerCount()).toBeLessThan(timersWhileSilent);

      // Also verify output_created immediately clears silent state.
      const run2 = makeRunStatus({
        created_at: "2026-12-26T10:00:15.000Z",
        id: "run-status-2",
        run_id: "run-2",
      });
      view.rerender(
        renderDock(
          [makeStatusEvent("1", "thinking", "2026-12-26T10:00:15.000Z")],
          ["teamhub", "tenant-1", "room-1"],
          run2,
        ),
      );
      act(() => {
        vi.advanceTimersByTime(12_000);
      });
      expect(screen.getByTestId("local-prefill-progress-pill")).toBeVisible();

      view.rerender(
        renderDock(
          [
            makeStatusEvent("1", "thinking", "2026-12-26T10:00:15.000Z"),
            makeOutputCreatedEvent(
              "2",
              "msg-out-1",
              "2026-12-26T10:00:27.000Z",
            ),
          ],
          ["teamhub", "tenant-1", "room-1"],
          run2,
        ),
      );
      expect(screen.queryByTestId("local-prefill-progress-pill")).toBeNull();

      // Switching rooms resets elapsed tracking cleanly for a fresh run without server timestamps.
      const run3 = makeRunStatus({
        created_at: "2026-12-26T10:00:27.000Z",
        id: "run-status-3",
        room_id: "room-2",
        run_id: "run-3",
      });
      view.rerender(
        renderDock(
          [makeStatusEvent("1", "thinking")],
          ["teamhub", "tenant-1", "room-2"],
          run3,
        ),
      );
      expect(screen.queryByTestId("local-prefill-progress-pill")).toBeNull();

      // Explicit unmount clears every timer cleanly (zero leaks).
      view.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never triggers for cloud models or non-reading phases (queued, loading local model, tool call)", () => {
    const startIso = "2026-12-26T10:00:00.000Z";
    const t0 = Date.parse(startIso);
    const cloudRun = makeRunStatus({
      agent: { display_name: "Claude", id: "agent-cloud-1", kind: "agent" },
      created_at: startIso,
      id: "run-cloud",
    });

    const view = renderWithProviders(
      <RoomExecutionDock
        localPrefillContext={{
          inputCharCount: 25_000,
          isLocalModelByActorId: {
            "agent-cloud-1": false,
            "agent-local-1": true,
          },
        }}
        now={t0 + 45_000}
        runStatuses={[cloudRun]}
        runtimePresentationEventsByRunStatusId={{
          [cloudRun.id]: [makeStatusEvent("1", "thinking", startIso)],
        }}
        scopeKey={["teamhub", "tenant-1", "room-1"]}
      />,
    );
    expect(screen.queryByTestId("local-prefill-progress-pill")).toBeNull();

    // Local model still loading weights (queued/loading_local_model or working/loading_local_model)
    // is not reading prompt yet.
    const localRun = makeRunStatus({ created_at: startIso });
    view.rerender(
      <QueryClientProvider client={view.queryClient}>
        <MemoryRouter>
          <RoomExecutionDock
            localPrefillContext={{
              inputCharCount: 25_000,
              isLocalModelByActorId: { "agent-local-1": true },
            }}
            now={t0 + 45_000}
            runStatuses={[localRun]}
            runtimePresentationEventsByRunStatusId={{
              [localRun.id]: [
                makeStatusEvent("1", "queued", startIso, "loading_local_model"),
              ],
            }}
            scopeKey={["teamhub", "tenant-1", "room-1"]}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("local-prefill-progress-pill")).toBeNull();

    view.rerender(
      <QueryClientProvider client={view.queryClient}>
        <MemoryRouter>
          <RoomExecutionDock
            localPrefillContext={{
              inputCharCount: 25_000,
              isLocalModelByActorId: { "agent-local-1": true },
            }}
            now={t0 + 45_000}
            runStatuses={[localRun]}
            runtimePresentationEventsByRunStatusId={{
              [localRun.id]: [
                makeStatusEvent(
                  "1",
                  "working",
                  startIso,
                  "loading_local_model",
                ),
              ],
            }}
            scopeKey={["teamhub", "tenant-1", "room-1"]}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("local-prefill-progress-pill")).toBeNull();

    // Active tool execution means first token already arrived.
    view.rerender(
      <QueryClientProvider client={view.queryClient}>
        <MemoryRouter>
          <RoomExecutionDock
            localPrefillContext={{
              inputCharCount: 25_000,
              isLocalModelByActorId: { "agent-local-1": true },
            }}
            now={t0 + 45_000}
            runStatuses={[localRun]}
            runtimePresentationEventsByRunStatusId={{
              [localRun.id]: [
                makeStatusEvent("1", "working", startIso),
                makeActivityStartedEvent(
                  "2",
                  "tool-1",
                  "read",
                  "Reading file",
                  {
                    createdAt: startIso,
                  },
                ),
              ],
            }}
            scopeKey={["teamhub", "tenant-1", "room-1"]}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("local-prefill-progress-pill")).toBeNull();
  });

  it("keeps the Stop button visible and clickable throughout long silent waits", () => {
    const startIso = "2026-12-26T10:00:00.000Z";
    const t0 = Date.parse(startIso);
    const run = makeRunStatus({ created_at: startIso });
    const cancelRoomRun = vi.fn(async () => ({
      agent_actor_id: run.agent.id,
      message_ids: [],
      run_id: run.run_id,
      status: "cancel_requested" as const,
    }));

    renderWithProviders(
      <RoomExecutionDock
        cancelRoomRun={cancelRoomRun}
        localPrefillContext={{
          inputCharCount: 12_400,
          isLocalModelByActorId: { "agent-local-1": true },
        }}
        now={t0 + 24_000}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={{
          [run.id]: [makeStatusEvent("1", "thinking", startIso)],
        }}
        scopeKey={["teamhub", "tenant-1", "room-1"]}
      />,
    );

    expect(screen.getByTestId("local-prefill-progress-pill")).toBeVisible();
    const stopButton = screen.getByRole("button", { name: /Stop/i });
    expect(stopButton).toBeVisible();
    expect(stopButton).toBeEnabled();

    fireEvent.click(stopButton);
    expect(cancelRoomRun).toHaveBeenCalledTimes(1);
    expect(cancelRoomRun).toHaveBeenCalledWith(run.run_id, expect.any(String));
  });

  it("renders natural Simplified Chinese copy for both Branch A and Branch B with zero jargon and responsive wrapping classes", async () => {
    await loadTranslation("zh-CN");
    await setLanguage("zh-CN");

    const startIso = "2026-12-26T10:00:00.000Z";
    const t0 = Date.parse(startIso);
    const run = makeRunStatus({ created_at: startIso });

    // Branch A in zh-CN
    const view = renderWithProviders(
      <RoomExecutionDock
        localPrefillContext={{
          inputCharCount: 12_000,
          isLocalModelByActorId: { "agent-local-1": true },
        }}
        now={t0 + 18_000}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={{
          [run.id]: [
            makeStatusEvent("1", "working", startIso),
            makeActivityStartedEvent(
              "2",
              "phase-prefill",
              "response",
              "prefilling_context",
              {
                createdAt: startIso,
                progress: { done: 6_500, percent: 65, total: 10_000 },
              },
            ),
          ],
        }}
        scopeKey={["teamhub", "tenant-1", "room-1"]}
      />,
    );

    const pillA = screen.getByTestId("local-prefill-progress-pill");
    // Expected zh-CN Branch A string (escaped to keep tests ASCII-only).
    expect(pillA).toHaveTextContent(
      "\u6b63\u5728\u9605\u8bfb\u957f\u5185\u5bb9\uff08\u5df2\u8bfb\u53d6\u7ea6 65% \u00b7 \u5269\u4f59\u7ea6 4,200 \u5b57\uff09\u00b7 \u5df2\u7b49\u5f85 18 \u79d2",
    );
    expect(pillA.className).toContain("max-w-full");
    expect(pillA.className).toContain("motion-reduce:transition-none");
    expect(pillA.querySelector(".break-words")).not.toBeNull();
    expect(
      screen.getByTestId("agent-streaming-status-dock").textContent,
    ).not.toMatch(JARGON_PATTERN);

    // Branch B in zh-CN
    view.rerender(
      <QueryClientProvider client={view.queryClient}>
        <MemoryRouter>
          <RoomExecutionDock
            localPrefillContext={{
              inputCharCount: 12_400,
              isLocalModelByActorId: { "agent-local-1": true },
            }}
            now={t0 + 18_000}
            runStatuses={[run]}
            runtimePresentationEventsByRunStatusId={{
              [run.id]: [makeStatusEvent("1", "thinking", startIso)],
            }}
            scopeKey={["teamhub", "tenant-1", "room-1"]}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const pillB = screen.getByTestId("local-prefill-progress-pill");
    // Expected zh-CN Branch B string (escaped to keep tests ASCII-only).
    expect(pillB).toHaveTextContent(
      "\u672c\u5730\u6a21\u578b\u6b63\u5728\u9605\u8bfb\u672c\u6b21\u8f93\u5165\uff08\u7ea6 12,400 \u5b57\uff09\u00b7 \u5df2\u7b49\u5f85 18 \u79d2\uff0c\u5c1a\u672a\u5361\u6b7b",
    );
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(
      screen.getByTestId("agent-streaming-status-dock").textContent,
    ).not.toMatch(JARGON_PATTERN);
  });

  it("throttles screen-reader live-region announcements to coarse milestones instead of repeating every second", () => {
    vi.useFakeTimers();
    const startIso = "2026-12-26T10:00:00.000Z";
    vi.setSystemTime(new Date(startIso));

    const run = makeRunStatus({ created_at: startIso });
    const events = {
      [run.id]: [makeStatusEvent("1", "thinking", startIso)],
    };

    const view = renderWithProviders(
      <RoomExecutionDock
        localPrefillContext={{
          inputCharCount: 12_400,
          isLocalModelByActorId: { "agent-local-1": true },
        }}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={events}
        scopeKey={["teamhub", "tenant-1", "room-1"]}
      />,
    );

    // Branch B: advancing 11s -> 12s -> 13s updates visible label every second,
    // while the sr-only aria-live node stays completely unchanged.
    act(() => {
      vi.advanceTimersByTime(11_000);
    });
    const label = screen.getByTestId("local-prefill-progress-label");
    const liveRegion = screen.getByTestId("local-prefill-progress-live-region");
    const initialAnnouncement = liveRegion.textContent;
    expect(label).toHaveTextContent("Waiting 11s");
    expect(initialAnnouncement).toBe(
      "Local model is reading your input (~12,400 chars), still working",
    );

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(label).toHaveTextContent("Waiting 12s");
    expect(liveRegion.textContent).toBe(initialAnnouncement);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(label).toHaveTextContent("Waiting 13s");
    expect(liveRegion.textContent).toBe(initialAnnouncement);

    // Still unchanged at 29s; updates once upon crossing the 30s milestone.
    act(() => {
      vi.advanceTimersByTime(16_000);
    });
    expect(label).toHaveTextContent("Waiting 29s");
    expect(liveRegion.textContent).toBe(initialAnnouncement);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(label).toHaveTextContent("Waiting 30s");
    expect(liveRegion.textContent).toBe(
      "Local model is still reading your input, waiting over 30s",
    );

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(label).toHaveTextContent("Waiting 31s");
    expect(liveRegion.textContent).toBe(
      "Local model is still reading your input, waiting over 30s",
    );

    // Branch A: announcements only update at 25% / 50% / 75% / 100% buckets, never per second.
    const t0 = Date.parse(startIso);
    const renderBranchA = (percent: number, nowMs: number) => (
      <QueryClientProvider client={view.queryClient}>
        <MemoryRouter>
          <RoomExecutionDock
            localPrefillContext={{
              inputCharCount: 12_000,
              isLocalModelByActorId: { "agent-local-1": true },
            }}
            now={nowMs}
            runStatuses={[run]}
            runtimePresentationEventsByRunStatusId={{
              [run.id]: [
                makeStatusEvent("1", "working", startIso),
                makeActivityStartedEvent(
                  "2",
                  "phase-a",
                  "response",
                  "prefilling_context",
                  {
                    createdAt: startIso,
                    progress: {
                      done: percent * 100,
                      percent,
                      total: 10_000,
                    },
                  },
                ),
              ],
            }}
            scopeKey={["teamhub", "tenant-1", "room-1"]}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );

    view.rerender(renderBranchA(10, t0 + 11_000));
    expect(
      screen.getByTestId("local-prefill-progress-live-region").textContent,
    ).toBe("Reading long input, still working");

    view.rerender(renderBranchA(18, t0 + 12_000));
    expect(
      screen.getByTestId("local-prefill-progress-label"),
    ).toHaveTextContent("Waiting 12s");
    expect(
      screen.getByTestId("local-prefill-progress-live-region").textContent,
    ).toBe("Reading long input, still working");

    view.rerender(renderBranchA(28, t0 + 13_000));
    expect(
      screen.getByTestId("local-prefill-progress-live-region").textContent,
    ).toBe("Reading long input, about 25% read");

    view.rerender(renderBranchA(49, t0 + 14_000));
    expect(
      screen.getByTestId("local-prefill-progress-live-region").textContent,
    ).toBe("Reading long input, about 25% read");

    view.rerender(renderBranchA(50, t0 + 15_000));
    expect(
      screen.getByTestId("local-prefill-progress-live-region").textContent,
    ).toBe("Reading long input, about 50% read");

    view.rerender(renderBranchA(100, t0 + 20_000));
    expect(
      screen.getByTestId("local-prefill-progress-live-region").textContent,
    ).toBe("Finished reading long input, preparing reply");
  });

  it("falls back to generic honest wait without stale character counts when the latest user message is empty", () => {
    const startIso = "2026-12-26T10:00:00.000Z";
    const t0 = Date.parse(startIso);
    const run = makeRunStatus({ created_at: startIso });
    const ctx = buildLocalPrefillContext({
      agents: [makeAgent("agent-local-1", "pi", "http://127.0.0.1:11434/v1")],
      currentActorId: "human-1",
      messages: [
        makeHumanMessage("m1", "10 chars!!", "2026-12-26T09:59:00.000Z"),
        makeHumanMessage("m2", "", startIso),
      ],
    });

    renderWithProviders(
      <RoomExecutionDock
        localPrefillContext={ctx}
        now={t0 + 18_000}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={{
          [run.id]: [makeStatusEvent("1", "thinking", startIso)],
        }}
        scopeKey={["teamhub", "tenant-1", "room-1"]}
      />,
    );

    const label = screen.getByTestId("local-prefill-progress-label");
    expect(label).toHaveTextContent(
      "Local model is reading your input · Waiting 18s, still working",
    );
    expect(label.textContent).not.toContain("10 chars");
    expect(label.textContent).not.toContain("0 chars");
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("starts a fresh silent timer and progress scale on a second prefilling_context cycle within the same run", () => {
    const t0Iso = "2026-12-26T10:00:00.000Z";
    const t15Iso = "2026-12-26T10:00:15.000Z";
    const t16Iso = "2026-12-26T10:00:16.000Z";
    const t0 = Date.parse(t0Iso);
    const run = makeRunStatus({ created_at: t0Iso });

    const round1Records = [
      makeStatusEvent("1", "working", t0Iso),
      makeActivityStartedEvent("2", "p1", "response", "prefilling_context", {
        createdAt: t0Iso,
        progress: { done: 8_000, percent: 80, total: 10_000 },
      }),
    ];
    const round2Records = [
      ...round1Records,
      makeActivityFinishedEvent("3", "p1", "succeeded", t15Iso),
      makeActivityStartedEvent("4", "p2", "response", "prefilling_context", {
        createdAt: t16Iso,
        progress: { done: 2_000, percent: 20, total: 10_000 },
      }),
    ];

    const view = renderWithProviders(
      <RoomExecutionDock
        localPrefillContext={{
          inputCharCount: 12_000,
          isLocalModelByActorId: { "agent-local-1": true },
        }}
        now={t0 + 14_000}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={{ [run.id]: round1Records }}
        scopeKey={["teamhub", "tenant-1", "room-1"]}
      />,
    );
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "80",
    );

    // 9s into Round 2 (T+25s) -> still below 10s for Round 2, so pill stays hidden.
    view.rerender(
      <QueryClientProvider client={view.queryClient}>
        <MemoryRouter>
          <RoomExecutionDock
            localPrefillContext={{
              inputCharCount: 12_000,
              isLocalModelByActorId: { "agent-local-1": true },
            }}
            now={t0 + 25_000}
            runStatuses={[run]}
            runtimePresentationEventsByRunStatusId={{
              [run.id]: round2Records,
            }}
            scopeKey={["teamhub", "tenant-1", "room-1"]}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("local-prefill-progress-pill")).toBeNull();

    // 10.001s into Round 2 (T+26.001s) -> surfaces fresh with Round 2's 20% and 10s wait.
    view.rerender(
      <QueryClientProvider client={view.queryClient}>
        <MemoryRouter>
          <RoomExecutionDock
            localPrefillContext={{
              inputCharCount: 12_000,
              isLocalModelByActorId: { "agent-local-1": true },
            }}
            now={t0 + 26_001}
            runStatuses={[run]}
            runtimePresentationEventsByRunStatusId={{
              [run.id]: round2Records,
            }}
            scopeKey={["teamhub", "tenant-1", "room-1"]}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "20",
    );
    expect(
      screen.getByTestId("local-prefill-progress-label"),
    ).toHaveTextContent(
      "Reading long input (~20% read · ~9,600 chars left) · Waiting 10s",
    );
  });

  it("guards null computers, runtimes, and models in isAgentLocalModelRuntime and StrictMode dock render (#2750)", () => {
    const malformedComputers = [
      null,
      {
        computer_id: "comp-1",
        runtimes: [
          null,
          {
            models: [
              null,
              {
                id: "localmodels-lib-qwen3-4b/Qwen3-4B",
                is_default: true,
              },
            ],
            type: "pi",
          },
        ],
      },
    ] as unknown as readonly LocalPrefillComputerLike[];

    const localPiRuntime = {
      model: "pi-default",
      placement: {
        computer_id: "comp-1",
        runtime_type: "pi" as const,
        type: "local" as const,
        workspace_grant_id: "grant-1",
      },
    };

    expect(isAgentLocalModelRuntime(localPiRuntime, malformedComputers)).toBe(
      true,
    );
    expect(
      isAgentLocalModelRuntime(
        localPiRuntime,
        "not-an-array" as unknown as readonly LocalPrefillComputerLike[],
      ),
    ).toBe(false);

    const startIso = "2026-12-26T10:00:00.000Z";
    const t0 = Date.parse(startIso);
    const run = makeRunStatus({ created_at: startIso });
    const ctx = buildLocalPrefillContext({
      agents: [
        {
          ...makeAgent("agent-local-1", "pi", "pi-default"),
          runtime: localPiRuntime,
        },
      ],
      computers: malformedComputers,
      currentActorId: "human-1",
      messages: [
        makeHumanMessage("m1", "Check malformed runtime list", startIso),
      ],
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <RoomExecutionDock
              localPrefillContext={ctx}
              now={t0 + 14_000}
              runStatuses={[run]}
              runtimePresentationEventsByRunStatusId={{
                [run.id]: [makeStatusEvent("1", "thinking", startIso)],
              }}
              scopeKey={["teamhub", "tenant-1", "room-1"]}
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(
      screen.getByTestId("local-prefill-progress-label"),
    ).toHaveTextContent("Waiting 14s");
  });
});

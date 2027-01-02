import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, type ComponentProps, type ContextType } from "react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StudioApprovalDrawer } from "@/features/live-studio/studio-approval-drawer";
import { voiceRiskyTarget } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage, translate } from "@/i18n/language";
import opsCanvasPhase3ZhCN from "@/i18n/locales/lingerx/ops-canvas-phase3.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { OpsCanvasHandoffApprovalCard } from "../ops-canvas-handoff-approval-card";
import { OpsCanvasHandoffConfigPopover } from "../ops-canvas-handoff-config-popover";
import { OpsCanvasHandoffInspector } from "../ops-canvas-handoff-inspector";
import {
  deriveHandoffWireVisualState,
  findPendingHandoffByApprovalId,
  findPendingHandoffForNode,
  formatHandoffReasonCode,
  formatOpsCanvasError,
  normalizeHandoffWire,
} from "../ops-canvas-handoff-model";
import { upsertWireInSnapshot } from "../ops-canvas-handoff-queries";
import type {
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffWire,
  OpsCanvasSnapshotResponse,
  OpsCanvasWorkflowDiffResponse,
  OpsCanvasWorkflowExportResponse,
  OpsCanvasWorkflowTemplate,
} from "../ops-canvas-types";
import OpsCanvasView from "../ops-canvas-view";
import { opsCanvasPhase3Messages } from "./ops-canvas-phase3.messages";
import { OpsCanvasWorkflowDiffView } from "./ops-canvas-workflow-diff-view";
import { WorkflowDrawerErrorBoundary } from "./ops-canvas-workflow-drawer-host";
import {
  OPS_CANVAS_HIGH_RISK_DIFF_REASON_CODES,
  OPS_CANVAS_WORKFLOW_MAX_BYTES,
  canApplyWorkflowDiff,
  clampSendBackLimit,
  describeWorkflowDiffReason,
  describeWorkflowValidationIssue,
  formatWorkflowDiffScope,
  formatWorkflowDiffValue,
  isActionableReviewOrApprovalRun,
  isElevatedWorkflowDiff,
  safeSendBackHistory,
  safeWorkflowDiffChanges,
  safeWorkflowDiffReasons,
  safeWorkflowValidationIssues,
  utf8ByteLength,
  validateSendBackFeedback,
} from "./ops-canvas-workflow-model";
import {
  downloadWorkflowYamlFile,
  sanitizeWorkflowDownloadFilename,
} from "./ops-canvas-workflow-queries";

let mobileMatchMedia = false;

function mockMediaQueries(mobile = false) {
  mobileMatchMedia = mobile;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches: query.includes("max-width: 767.98px") ? mobileMatchMedia : false,
      media: query,
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

const NOW = "2026-12-27T10:00:00Z";

function makeReviewRun(
  overrides: Partial<OpsCanvasHandoffRunReceipt> = {},
): OpsCanvasHandoffRunReceipt {
  return {
    approvalRequestId: "hwrev_1",
    circuitBreakerTripped: false,
    hopCount: 1,
    operationId: "hwop_rev_1",
    reasonCode: "you_review_required",
    sendBackCount: 1,
    sendBackHistory: [
      {
        attempt: 1,
        feedback: "Add key team decisions to section two.",
        reason: "Missing highlights",
        sendBackOperationId: "hwsb_prev_1",
        sentAt: NOW,
      },
    ],
    sendBackLimit: 3,
    status: "awaiting_review",
    updatedAt: NOW,
    ...overrides,
  };
}

function makeWire(
  overrides: Partial<OpsCanvasHandoffWire> = {},
): OpsCanvasHandoffWire {
  return {
    createdAt: NOW,
    enabled: true,
    handoffPromptTemplate:
      "Share the weekly team briefing once reviewed and approved.",
    lastRunReceipt: null,
    maxHops: 5,
    operationId: "hwui_p3_1",
    pendingRuns: [makeReviewRun()],
    requireOwnerApproval: true,
    sendBackLimit: 3,
    source: { id: "room-draft", kind: "room" },
    target: { id: "room-share", kind: "room" },
    trigger: "on_complete",
    updatedAt: NOW,
    wireId: "hwire_p3_1",
    workflowTemplateId: "weekly-briefing-flow",
    youReview: true,
    ...overrides,
  };
}

function makePhase3Snapshot(
  overrides: Partial<OpsCanvasSnapshotResponse> = {},
): OpsCanvasSnapshotResponse {
  return {
    conflicts: [],
    edges: [
      {
        fromNodeId: "room:room-draft",
        id: "edge:handoff_wire:hwire_p3_1",
        kind: "handoff_wire",
        toNodeId: "room:room-share",
      },
    ],
    generatedAt: NOW,
    handoffWires: [makeWire()],
    layout: {
      groups: [],
      nodes: {
        "approval:hwrev_1": { height: 140, width: 256, x: 360, y: 80 },
        "room:room-draft": { height: 140, width: 256, x: 80, y: 180 },
        "room:room-share": { height: 140, width: 256, x: 640, y: 180 },
      },
      updatedAt: NOW,
      version: 1,
      viewMode: "topology",
    },
    nodes: [
      {
        blockedBy: [],
        id: "room:room-draft",
        kind: "room",
        roomId: "room-draft",
        status: "working",
        summary: "Drafting weekly briefing",
        title: "Briefing Draft Room",
        triggers: [],
        updatedAt: NOW,
      },
      {
        blockedBy: [],
        id: "room:room-share",
        kind: "room",
        roomId: "room-share",
        status: "waiting",
        summary: "Waiting for reviewed briefing",
        title: "Team Sync Room",
        triggers: [],
        updatedAt: NOW,
      },
      {
        approvalId: "hwrev_1",
        blockedBy: [],
        id: "approval:hwrev_1",
        kind: "approval",
        roomId: "room-share",
        status: "needs_you",
        summary: "Waiting for your review",
        title: "Review Weekly Briefing",
        triggers: [],
        updatedAt: NOW,
      },
    ],
    queueRules: [],
    revision: "rev_p3_1",
    zones: [],
    ...overrides,
  };
}

const SAMPLE_TEMPLATE: OpsCanvasWorkflowTemplate = {
  description: "Draft, review, and share the weekly team update.",
  handoffs: [
    {
      from: "draft_brief",
      maxHops: 5,
      prompt: "Share the approved weekly brief with leadership.",
      sendBackLimit: 3,
      to: "share_brief",
      trigger: "on_complete",
      youReview: true,
    },
  ],
  id: "weekly-briefing-flow",
  name: "Weekly Executive Briefing",
  schemaVersion: "1",
  steps: [
    {
      agentRole: "writer",
      assigneeHint: "room:room-draft",
      description: "Gather weekly highlights into a concise note.",
      handIn: "note",
      id: "draft_brief",
      name: "Draft Weekly Brief",
      permissions: ["read_room", "write_draft"],
      prompt: "Summarize this week's highlights and follow-ups.",
      sendBackLimit: 3,
      tools: ["read_notes", "draft_note"],
      youReview: true,
    },
    {
      agentRole: "coordinator",
      assigneeHint: "room:room-share",
      description: "Share the approved brief with the team.",
      handIn: "document",
      id: "share_brief",
      name: "Share Team Brief",
      permissions: ["post_room_message"],
      prompt: "Post the approved weekly brief.",
      sendBackLimit: 3,
      tools: ["send_message"],
      youReview: false,
    },
  ],
};

const SAMPLE_YAML = `schema_version: "1"
id: weekly-briefing-flow
name: Weekly Executive Briefing
steps:
  - id: draft_brief
    name: Draft Weekly Brief
    hand_in: note
    you_review: true
    send_back_limit: 3
    prompt: Summarize this week's highlights.
  - id: share_brief
    name: Share Team Brief
    hand_in: document
    you_review: false
    send_back_limit: 3
    prompt: Post the approved weekly brief.
handoffs:
  - from: draft_brief
    to: share_brief
    trigger: on_complete
    you_review: true
    send_back_limit: 3
    max_hops: 5
`;

function StubApprovalDrawer(
  props: ComponentProps<typeof StudioApprovalDrawer>,
) {
  return (
    <div data-testid="stub-standard-approval-drawer">
      <span>{props.agent.display_name}</span>
      <button onClick={props.onClose} type="button">
        Close stub
      </button>
    </div>
  );
}

function renderPhase3Canvas({
  runtime,
  simple = false,
  tenantId = "tenant-a",
}: {
  readonly runtime: ReturnType<typeof createTestTeamHubRuntime>;
  readonly simple?: boolean;
  readonly tenantId?: string;
}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { gcTime: 0, retry: false },
    },
  });
  const utils = render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              {
                simple,
              } as unknown as NonNullable<ContextType<typeof InterfaceContext>>
            }
          >
            <MemoryRouter initialEntries={[`/t/${tenantId}/studio#canvas`]}>
              <Routes>
                <Route
                  element={
                    <>
                      <Link
                        data-testid="switch-tenant-b"
                        to="/t/tenant-b/studio#canvas"
                      >
                        Switch tenant
                      </Link>
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                    </>
                  }
                  path="/t/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
  return { ...utils, queryClient };
}

beforeEach(() => {
  mockMediaQueries(false);
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Ops Canvas Phase 3 model & 6 blind spots", () => {
  it("clamps sendBackLimit strictly to [1, 5] with default 3 and handles Go null slices safely", () => {
    expect(clampSendBackLimit(undefined)).toBe(3);
    expect(clampSendBackLimit(null)).toBe(3);
    expect(clampSendBackLimit(Number.NaN)).toBe(3);
    expect(clampSendBackLimit(0)).toBe(1);
    expect(clampSendBackLimit(-5)).toBe(1);
    expect(clampSendBackLimit(99)).toBe(5);
    expect(clampSendBackLimit(2.4)).toBe(2);

    expect(safeSendBackHistory(null)).toEqual([]);
    expect(safeWorkflowDiffReasons(null)).toEqual([]);
    expect(safeWorkflowDiffChanges(null)).toEqual([]);
    expect(safeWorkflowValidationIssues(null)).toEqual([]);

    const normalized = normalizeHandoffWire({
      ...makeWire(),
      pendingRuns: [
        {
          ...makeReviewRun(),
          sendBackHistory: null as unknown as undefined,
        },
      ],
      sendBackLimit: 9,
      youReview: true,
    });
    expect(normalized?.youReview).toBe(true);
    expect(normalized?.sendBackLimit).toBe(5);
    expect(normalized?.pendingRuns[0]?.sendBackHistory).toBeUndefined();
  });

  it("blind spot #1: upsertWireInSnapshot retains approval:hwrev_... nodes on awaiting_review and needs_you_escalated", () => {
    const initial = makePhase3Snapshot();
    const afterSendBack = upsertWireInSnapshot(
      initial,
      makeWire({
        pendingRuns: [
          makeReviewRun({
            reasonCode: "sent_back_for_revision",
            sendBackCount: 2,
            status: "awaiting_review",
          }),
        ],
      }),
    );
    expect(afterSendBack.nodes.some((n) => n.id === "approval:hwrev_1")).toBe(
      true,
    );

    const afterEscalation = upsertWireInSnapshot(
      afterSendBack,
      makeWire({
        pendingRuns: [
          makeReviewRun({
            circuitBreakerTripped: true,
            reasonCode: "send_back_limit_reached",
            sendBackCount: 3,
            status: "needs_you_escalated",
          }),
        ],
      }),
    );
    expect(afterEscalation.nodes.some((n) => n.id === "approval:hwrev_1")).toBe(
      true,
    );
  });

  it("blind spots #2 & #3: derives 3-state visual priority and resolves hwrev_... nodes for awaiting_review and needs_you_escalated", () => {
    const paused = makeWire({
      enabled: false,
      pendingRuns: [
        makeReviewRun({
          circuitBreakerTripped: true,
          status: "needs_you_escalated",
        }),
      ],
    });
    expect(deriveHandoffWireVisualState(paused)).toBe("paused");

    const escalated = makeWire({
      pendingRuns: [
        makeReviewRun({
          circuitBreakerTripped: true,
          status: "needs_you_escalated",
        }),
      ],
    });
    expect(deriveHandoffWireVisualState(escalated)).toBe("escalated");

    const awaitingReview = makeWire({
      pendingRuns: [makeReviewRun({ status: "awaiting_review" })],
    });
    expect(deriveHandoffWireVisualState(awaitingReview)).toBe(
      "awaiting_review",
    );

    expect(
      findPendingHandoffByApprovalId([awaitingReview], "hwrev_1")?.run.status,
    ).toBe("awaiting_review");
    expect(
      findPendingHandoffByApprovalId([escalated], "hwrev_1")?.run.status,
    ).toBe("needs_you_escalated");

    const snapshot = makePhase3Snapshot();
    const approvalNode = snapshot.nodes.find(
      (n) => n.id === "approval:hwrev_1",
    )!;
    expect(
      findPendingHandoffForNode([escalated], approvalNode)?.run.status,
    ).toBe("needs_you_escalated");
    expect(isActionableReviewOrApprovalRun(makeReviewRun())).toBe(true);
  });

  it("covers all 8 high-risk diff reason classes (11 hard-escalation rules), validation issues, and error/reason translations", () => {
    for (const code of OPS_CANVAS_HIGH_RISK_DIFF_REASON_CODES) {
      const described = describeWorkflowDiffReason(
        { code, message: "", severity: "elevated" },
        translate,
      );
      expect(described.isElevated).toBe(true);
      expect(described.title.length).toBeGreaterThan(3);
      expect(described.description.length).toBeGreaterThan(8);
    }

    const elevatedDiff: OpsCanvasWorkflowDiffResponse = {
      changes: [],
      nextSha256: "b".repeat(64),
      previousSha256: "a".repeat(64),
      reasons: [
        {
          code: "review_gate_removed",
          message: "Step draft_brief review gate disabled",
          severity: "elevated",
          stepId: "draft_brief",
        },
      ],
      riskLevel: "elevated",
      summary: {
        elevatedReasonCount: 1,
        handoffsAdded: 0,
        handoffsModified: 0,
        handoffsRemoved: 0,
        stepsAdded: 0,
        stepsModified: 1,
        stepsRemoved: 0,
      },
    };
    expect(isElevatedWorkflowDiff(elevatedDiff)).toBe(true);
    expect(canApplyWorkflowDiff(elevatedDiff, false)).toBe(false);
    expect(canApplyWorkflowDiff(elevatedDiff, true)).toBe(true);

    const lowDiff: OpsCanvasWorkflowDiffResponse = {
      ...elevatedDiff,
      reasons: [],
      riskLevel: "low",
      summary: { ...elevatedDiff.summary, elevatedReasonCount: 0 },
    };
    expect(isElevatedWorkflowDiff(lowDiff)).toBe(false);
    expect(canApplyWorkflowDiff(lowDiff, false)).toBe(true);

    for (const code of [
      "forbidden_vocabulary",
      "review_gate_bypass_forbidden",
      "workflow_cycle",
      "max_hops_exceeded",
    ]) {
      expect(
        describeWorkflowValidationIssue(
          { code, field: "steps[0]", message: "" },
          translate,
        ).length,
      ).toBeGreaterThan(5);
    }

    expect(
      formatOpsCanvasError(
        { code: "OPS_CANVAS_SEND_BACK_LIMIT_REACHED" },
        translate,
      ),
    ).toMatch(/Send-back limit/i);
    expect(
      formatOpsCanvasError(
        { code: "OPS_CANVAS_HANDOFF_RUN_NOT_AWAITING_REVIEW" },
        translate,
      ),
    ).toMatch(/review/i);
    expect(
      formatOpsCanvasError({ code: "OPS_CANVAS_WORKFLOW_INVALID" }, translate),
    ).toMatch(/validation/i);
    expect(
      formatHandoffReasonCode("circuit_breaker_tripped", translate),
    ).toMatch(/circuit breaker/i);

    // Surrogate-pair emoji counts as 1 codepoint (not 2 UTF-16 code units)
    const emoji2000 = "😀".repeat(2000);
    expect(validateSendBackFeedback(emoji2000).ok).toBe(true);
    expect(validateSendBackFeedback(`${emoji2000}😀`).error).toBe("too_long");
    expect(utf8ByteLength("a".repeat(OPS_CANVAS_WORKFLOW_MAX_BYTES + 1))).toBe(
      OPS_CANVAS_WORKFLOW_MAX_BYTES + 1,
    );
  });
});

describe("you_review wire configuration & inspector", () => {
  it("creates a wire with default youReview=false / sendBackLimit=3 and supports toggling youReview=true with limit 1..5", () => {
    const onSubmit = vi.fn();
    render(
      <StrictMode>
        <OpsCanvasHandoffConfigPopover
          draft={{
            canAlsoQueueAfter: false,
            fromNodeId: "room:room-draft",
            source: { id: "room-draft", kind: "room" },
            target: { id: "room-share", kind: "room" },
            toNodeId: "room:room-share",
          }}
          nodes={makePhase3Snapshot().nodes}
          onCancel={vi.fn()}
          onClearServerError={vi.fn()}
          onSubmit={onSubmit}
          onSwitchToQueueAfter={vi.fn()}
          readOnly={false}
          serverError={null}
          simple={false}
          sourceTitle="Briefing Draft Room"
          submitting={false}
          targetTitle="Team Sync Room"
          wires={[]}
        />
      </StrictMode>,
    );

    fireEvent.change(screen.getByTestId("ops-canvas-handoff-prompt-input"), {
      target: { value: "Review and share the weekly summary." },
    });
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-you-review"));
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-send-back-limit-4"));
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-config-submit"));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        sendBackLimit: 4,
        youReview: true,
      }),
    );
  });

  it("blind spot #5: inspector displays awaiting_review counter, latest send-back, locked-cap note, template provenance, and edits youReview/sendBackLimit", () => {
    const onSave = vi.fn();
    const wire = makeWire();
    render(
      <StrictMode>
        <OpsCanvasHandoffInspector
          nodes={makePhase3Snapshot().nodes}
          onClearServerError={vi.fn()}
          onClose={vi.fn()}
          onOpenApproval={vi.fn()}
          onRequestCutWire={vi.fn()}
          onSaveChanges={onSave}
          onToggleEnabled={vi.fn()}
          readOnly={false}
          saving={false}
          serverError={null}
          simple={false}
          sourceTitle="Briefing Draft Room"
          targetNodeId="room:room-share"
          targetTitle="Team Sync Room"
          toggling={false}
          wire={wire}
          wires={[wire]}
        />
      </StrictMode>,
    );

    expect(
      screen.getByTestId("ops-canvas-handoff-inspector-template-provenance"),
    ).toHaveTextContent("weekly-briefing-flow");
    expect(
      screen.getByTestId("ops-canvas-handoff-inspector-latest-sendback"),
    ).toHaveTextContent("Add key team decisions");
    expect(
      screen.getByTestId("ops-canvas-handoff-inspector-limit-locked-note"),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-inspector-send-back-limit-5"),
    );
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-inspector-save"));

    expect(onSave).toHaveBeenCalledWith(
      wire.wireId,
      expect.objectContaining({
        sendBackLimit: 5,
        youReview: true,
      }),
      expect.any(Function),
    );
  });
});

describe("OpsCanvasHandoffApprovalCard 3-state review, send-back, IME, and circuit breaker", () => {
  it("handles IME guard, last-chance hint, send-back key rotation, and zone paused error", () => {
    const onSendBack = vi.fn();
    const run = makeReviewRun({ sendBackCount: 2, sendBackLimit: 3 });
    const { rerender } = render(
      <StrictMode>
        <OpsCanvasHandoffApprovalCard
          approving={false}
          onApprove={vi.fn()}
          onClose={vi.fn()}
          onReject={vi.fn()}
          onSendBack={onSendBack}
          readOnly={false}
          rejecting={false}
          run={run}
          sendingBack={false}
          serverError={null}
          simple={false}
          sourceTitle="Briefing Draft Room"
          targetTitle="Team Sync Room"
          wire={makeWire({ pendingRuns: [run] })}
        />
      </StrictMode>,
    );

    expect(
      screen.getByTestId("ops-canvas-handoff-sendback-counter"),
    ).toHaveTextContent("2 / 3");

    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-sendback-toggle-btn"),
    );
    expect(
      screen.getByTestId("ops-canvas-handoff-sendback-last-chance"),
    ).toBeInTheDocument();

    const input = screen.getByTestId(
      "ops-canvas-handoff-sendback-feedback-input",
    );
    fireEvent.change(input, { target: { value: "Clarify Q4 milestones." } });

    // IME composition blocks submission
    fireEvent.compositionStart(input);
    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-sendback-submit-btn"),
    );
    expect(onSendBack).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input);
    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-sendback-submit-btn"),
    );
    expect(onSendBack).toHaveBeenCalledTimes(1);
    const firstKey = onSendBack.mock.calls[0]![0].sendBackOperationId;

    // Editing feedback rotates sendBackOperationId
    fireEvent.change(input, {
      target: { value: "Clarify Q4 milestones and owners." },
    });
    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-sendback-submit-btn"),
    );
    expect(onSendBack).toHaveBeenCalledTimes(2);
    const secondKey = onSendBack.mock.calls[1]![0].sendBackOperationId;
    expect(secondKey).not.toBe(firstKey);

    // 409 OPS_CANVAS_ZONE_PAUSED displays paused-zone honest message
    rerender(
      <StrictMode>
        <OpsCanvasHandoffApprovalCard
          approving={false}
          onApprove={vi.fn()}
          onClose={vi.fn()}
          onReject={vi.fn()}
          onSendBack={onSendBack}
          readOnly={false}
          rejecting={false}
          run={run}
          sendingBack={false}
          serverError={{ code: "OPS_CANVAS_ZONE_PAUSED" }}
          simple={false}
          sourceTitle="Briefing Draft Room"
          targetTitle="Team Sync Room"
          wire={makeWire({ pendingRuns: [run] })}
        />
      </StrictMode>,
    );
    expect(
      screen.getByTestId("ops-canvas-handoff-approval-error"),
    ).toHaveTextContent(/zone is paused/i);
  });

  it("renders red circuit-breaker takeover card on needs_you_escalated: hides approve/send-back, shows history, allows only reject", () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const onSendBack = vi.fn();
    const escalatedRun = makeReviewRun({
      circuitBreakerTripped: true,
      reasonCode: "send_back_limit_reached",
      sendBackCount: 3,
      sendBackLimit: 3,
      status: "needs_you_escalated",
    });

    render(
      <StrictMode>
        <OpsCanvasHandoffApprovalCard
          approving={false}
          onApprove={onApprove}
          onClose={vi.fn()}
          onReject={onReject}
          onSendBack={onSendBack}
          readOnly={false}
          rejecting={false}
          run={escalatedRun}
          sendingBack={false}
          serverError={null}
          simple={false}
          sourceTitle="Briefing Draft Room"
          targetTitle="Team Sync Room"
          wire={makeWire({ pendingRuns: [escalatedRun] })}
        />
      </StrictMode>,
    );

    expect(
      screen.getByTestId("ops-canvas-handoff-circuit-breaker-banner"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("ops-canvas-handoff-sendback-history"),
    ).toHaveTextContent("Add key team decisions");
    expect(
      screen.queryByTestId("ops-canvas-handoff-approve-btn"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("ops-canvas-handoff-sendback-toggle-btn"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("ops-canvas-handoff-reject-btn"));
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onApprove).not.toHaveBeenCalled();
    expect(onSendBack).not.toHaveBeenCalled();
  });
});

describe("OpsCanvasView end-to-end Phase 3 integration under React.StrictMode", () => {
  it("runs send-back with Idempotency-Key + double-click lock, escalates on 409 OPS_CANVAS_SEND_BACK_LIMIT_REACHED, and closes via reject", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentSnapshot = makePhase3Snapshot();
    const sendBackRequests: {
      readonly headerKey: string | null;
      readonly body: unknown;
    }[] = [];
    let sendBackAttempt = 0;
    let resolveFirstSendBack: (() => void) | null = null;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () => {
        return currentSnapshot;
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/send-back",
        async ({ body, request }) => {
          sendBackRequests.push({
            body,
            headerKey: request.headers.get("Idempotency-Key"),
          });
          sendBackAttempt += 1;
          if (sendBackAttempt === 1) {
            await new Promise<void>((resolve) => {
              resolveFirstSendBack = resolve;
            });
            const updatedRun = makeReviewRun({
              reasonCode: "sent_back_for_revision",
              sendBackCount: 2,
              status: "awaiting_review",
            });
            const updatedWire = makeWire({ pendingRuns: [updatedRun] });
            currentSnapshot = makePhase3Snapshot({
              handoffWires: [updatedWire],
            });
            return {
              circuitBreakerTripped: false,
              idempotentReplay: false,
              receipt: updatedRun,
              remainingSendBacks: 1,
              sendBackCount: 2,
              sendBackLimit: 3,
              wire: updatedWire,
            };
          }
          // 2nd send-back hits circuit breaker (409)
          const escalatedRun = makeReviewRun({
            circuitBreakerTripped: true,
            reasonCode: "send_back_limit_reached",
            sendBackCount: 3,
            sendBackLimit: 3,
            status: "needs_you_escalated",
          });
          currentSnapshot = makePhase3Snapshot({
            handoffWires: [makeWire({ pendingRuns: [escalatedRun] })],
          });
          return teamHubErrorResponse(
            409,
            "OPS_CANVAS_SEND_BACK_LIMIT_REACHED",
            "Send-back limit reached",
          );
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/reject",
        () => {
          const cancelledWire = makeWire({ pendingRuns: [] });
          currentSnapshot = makePhase3Snapshot({
            handoffWires: [cancelledWire],
            nodes: currentSnapshot.nodes.filter(
              (n) => n.id !== "approval:hwrev_1",
            ),
          });
          return {
            idempotentReplay: false,
            receipt: makeReviewRun({
              reasonCode: "owner_rejected",
              status: "cancelled",
            }),
            wire: cancelledWire,
          };
        },
      );

    renderPhase3Canvas({ runtime });

    // Blind spot #4: wire pill renders awaiting_review and opens approval card
    const reviewPillBtn = await screen.findByTestId(
      "ops-canvas-handoff-review-hwire_p3_1",
    );
    fireEvent.click(reviewPillBtn);

    expect(
      await screen.findByTestId("ops-canvas-handoff-approval-card"),
    ).toHaveAttribute("data-handoff-run-status", "awaiting_review");

    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-sendback-toggle-btn"),
    );
    fireEvent.change(
      screen.getByTestId("ops-canvas-handoff-sendback-feedback-input"),
      { target: { value: "Include owner action items." } },
    );

    const submitBtn = screen.getByTestId(
      "ops-canvas-handoff-sendback-submit-btn",
    );
    // Double-click synchronously -> ref lock allows only 1 network request
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    await waitFor(() => expect(sendBackRequests).toHaveLength(1));
    expect(sendBackRequests[0]!.headerKey).toBeTruthy();
    expect(
      (sendBackRequests[0]!.body as { sendBackOperationId: string })
        .sendBackOperationId,
    ).toBe(sendBackRequests[0]!.headerKey);

    await act(async () => {
      resolveFirstSendBack?.();
    });

    // Approval node remains visible after send-back (blind spot #1)
    await waitFor(() =>
      expect(
        screen.getByTestId("ops-canvas-handoff-sendback-counter"),
      ).toHaveTextContent("2 / 3"),
    );

    // Next send-back trips circuit breaker (409) -> snapshot refreshes into needs_you_escalated
    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-sendback-toggle-btn"),
    );
    fireEvent.change(
      screen.getByTestId("ops-canvas-handoff-sendback-feedback-input"),
      { target: { value: "One more revision request." } },
    );
    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-sendback-submit-btn"),
    );

    await waitFor(() =>
      expect(
        screen.getByTestId("ops-canvas-handoff-circuit-breaker-banner"),
      ).toBeInTheDocument(),
    );
    expect(
      screen.queryByTestId("ops-canvas-handoff-approve-btn"),
    ).not.toBeInTheDocument();

    // Dismiss escalated run via reject
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-reject-btn"));
    await waitFor(() =>
      expect(
        screen.queryByTestId("ops-canvas-handoff-approval-card"),
      ).not.toBeInTheDocument(),
    );
  });

  it("covers all 4 workflow endpoints: export + download revokeObjectURL, >256 KiB pre-check, validate errors, low vs elevated diff gate, dryRun vs live import, and tenant switch isolation", async () => {
    const runtime = createTestTeamHubRuntime();
    let snapshotReads = 0;
    let validateCalls = 0;
    const importRequests: {
      readonly headerKey: string | null;
      readonly body: Record<string, unknown>;
    }[] = [];

    const exportPayload: OpsCanvasWorkflowExportResponse = {
      filename: "weekly-briefing.linger-workflow.yaml",
      sha256: "1234567890abcdef".repeat(4),
      sizeBytes: utf8ByteLength(SAMPLE_YAML),
      template: SAMPLE_TEMPLATE,
      yaml: SAMPLE_YAML,
    };

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () => {
        snapshotReads += 1;
        return makePhase3Snapshot();
      })
      .on(
        "GET",
        "/v0/tenants/{tenantId}/ops-canvas/workflow/export",
        () => exportPayload,
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/ops-canvas/workflow/validate",
        ({ body }) => {
          validateCalls += 1;
          const yaml = String((body as { yaml?: string })?.yaml ?? "");
          if (yaml.includes("BAD_TEMPLATE")) {
            return {
              errors: [
                {
                  code: "forbidden_vocabulary",
                  field: "steps[0].prompt",
                  message: "Disallowed engineering term found",
                },
                {
                  code: "review_gate_bypass_forbidden",
                  field: "handoffs[0].you_review",
                  message: "Cannot bypass source review gate",
                },
                {
                  code: "workflow_cycle",
                  field: "handoffs",
                  message: "Cycle detected",
                },
                {
                  code: "max_hops_exceeded",
                  field: "handoffs",
                  message: "Chain exceeds 5 hops",
                },
              ],
              sizeBytes: utf8ByteLength(yaml),
              valid: false,
            };
          }
          return {
            errors: null as unknown as [],
            normalizedYaml: SAMPLE_YAML,
            sha256: "a".repeat(64),
            sizeBytes: utf8ByteLength(yaml),
            template: SAMPLE_TEMPLATE,
            valid: true,
          };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/ops-canvas/workflow/diff",
        ({ body }) => {
          const nextYaml = String(
            (body as { nextYaml?: string })?.nextYaml ?? "",
          );
          if (nextYaml.includes("ELEVATED_TEMPLATE")) {
            return {
              changes: [
                {
                  afterValue: "false",
                  beforeValue: "true",
                  field: "you_review",
                  kind: "step_modified",
                  message: "Review gate turned off on draft_brief",
                  riskImpact: "elevated",
                  stepId: "draft_brief",
                },
              ],
              nextSha256: "b".repeat(64),
              previousSha256: "a".repeat(64),
              reasons: [
                {
                  code: "review_gate_removed",
                  field: "you_review",
                  message: "Review gate removed",
                  severity: "elevated",
                  stepId: "draft_brief",
                },
                {
                  code: "external_egress_added",
                  field: "prompt",
                  message: "External webhook URL added",
                  severity: "elevated",
                  stepId: "share_brief",
                },
              ],
              riskLevel: "elevated",
              summary: {
                elevatedReasonCount: 2,
                handoffsAdded: 0,
                handoffsModified: 0,
                handoffsRemoved: 0,
                stepsAdded: 0,
                stepsModified: 2,
                stepsRemoved: 0,
              },
            };
          }
          return {
            changes: null as unknown as [],
            nextSha256: "c".repeat(64),
            previousSha256: "a".repeat(64),
            reasons: null as unknown as [],
            riskLevel: "low",
            summary: {
              elevatedReasonCount: 0,
              handoffsAdded: 0,
              handoffsModified: 0,
              handoffsRemoved: 0,
              stepsAdded: 0,
              stepsModified: 1,
              stepsRemoved: 0,
            },
          };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/ops-canvas/workflow/import",
        ({ body, request }) => {
          const parsed = body as Record<string, unknown>;
          importRequests.push({
            body: parsed,
            headerKey: request.headers.get("Idempotency-Key"),
          });
          return {
            createdWireCount: 1,
            dryRun: Boolean(parsed.dryRun),
            idempotentReplay: false,
            normalizedYaml: SAMPLE_YAML,
            removedWireCount: 0,
            sha256: "b".repeat(64),
            template: SAMPLE_TEMPLATE,
            updatedWireCount: 0,
            wires: [makeWire()],
          };
        },
      );

    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:workflow-test");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);

    const localStorageSetSpy = vi.spyOn(Storage.prototype, "setItem");

    renderPhase3Canvas({ runtime });

    const workflowBtn = await screen.findByTestId("ops-canvas-workflow-btn");
    fireEvent.click(workflowBtn);

    const drawer = await screen.findByTestId("ops-canvas-workflow-drawer");
    expect(drawer).toBeInTheDocument();

    // 1. Export tab -> export + download revokes object URL
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-export-refresh"));
    expect(
      await screen.findByTestId("ops-canvas-workflow-export-filename"),
    ).toHaveTextContent("weekly-briefing.linger-workflow.yaml");
    expect(
      screen.getByTestId("ops-canvas-workflow-export-sha"),
    ).toHaveTextContent("1234567890ab");

    fireEvent.click(screen.getByTestId("ops-canvas-workflow-export-download"));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:workflow-test");
    expect(downloadWorkflowYamlFile(SAMPLE_YAML, "test")).toBe(true);

    // 2. Switch to Import & Compare tab -> > 256 KiB pre-check blocks with 0 network calls
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-tab-import"));
    const yamlInput = screen.getByTestId("ops-canvas-workflow-yaml-input");
    fireEvent.change(yamlInput, {
      target: { value: "x".repeat(OPS_CANVAS_WORKFLOW_MAX_BYTES + 10) },
    });
    expect(
      screen.getByTestId("ops-canvas-workflow-validate-btn"),
    ).toBeDisabled();
    expect(validateCalls).toBe(0);

    // 3. Validation failures render all 4 structured codes
    fireEvent.change(yamlInput, { target: { value: "BAD_TEMPLATE" } });
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
    const errorsBox = await screen.findByTestId(
      "ops-canvas-workflow-validation-errors",
    );
    expect(errorsBox).toHaveTextContent(/everyday team templates/i);
    expect(errorsBox).toHaveTextContent(/review gate/i);
    expect(errorsBox).toHaveTextContent(/loop/i);
    expect(errorsBox).toHaveTextContent(/5-hop/i);

    // 4. Low-risk diff allows immediate apply without confirmation checkbox
    fireEvent.change(yamlInput, { target: { value: SAMPLE_YAML } });
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
    const lowDiffView = await screen.findByTestId(
      "ops-canvas-workflow-diff-view",
    );
    expect(lowDiffView).toHaveAttribute("data-diff-risk", "low");
    expect(
      screen.getByTestId("ops-canvas-workflow-apply-btn"),
    ).not.toBeDisabled();

    // 5. Elevated-risk diff disables Apply until explicit confirmation checkbox is ticked
    fireEvent.change(yamlInput, {
      target: { value: `${SAMPLE_YAML}\n# ELEVATED_TEMPLATE` },
    });
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
    const elevatedDiffView = await screen.findByTestId(
      "ops-canvas-workflow-diff-view",
    );
    expect(elevatedDiffView).toHaveAttribute("data-diff-risk", "elevated");
    expect(
      screen.getByTestId("ops-canvas-workflow-diff-reason-review_gate_removed"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId(
        "ops-canvas-workflow-diff-reason-external_egress_added",
      ),
    ).toBeInTheDocument();

    const applyBtn = screen.getByTestId("ops-canvas-workflow-apply-btn");
    expect(applyBtn).toBeDisabled();

    // Dry-run does NOT trigger snapshot invalidation
    const readsBeforeDryRun = snapshotReads;
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-dryrun-btn"));
    expect(
      await screen.findByTestId("ops-canvas-workflow-dryrun-result"),
    ).toBeInTheDocument();
    expect(snapshotReads).toBe(readsBeforeDryRun);

    // Tick mandatory confirmation checkbox -> Apply becomes enabled and sends Idempotency-Key
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-elevated-confirm"));
    expect(applyBtn).not.toBeDisabled();
    fireEvent.click(applyBtn);

    await waitFor(() =>
      expect(
        screen.queryByTestId("ops-canvas-workflow-drawer"),
      ).not.toBeInTheDocument(),
    );
    const liveImport = importRequests.find((req) => req.body.dryRun === false);
    expect(liveImport?.headerKey).toBeTruthy();
    expect(liveImport?.body.operationId).toBe(liveImport?.headerKey);
    await waitFor(() =>
      expect(snapshotReads).toBeGreaterThan(readsBeforeDryRun),
    );

    // Zero localStorage persistence from Phase 3 workflow drawer
    expect(localStorageSetSpy).not.toHaveBeenCalled();

    // 6. Cross-tenant switch cleanly unmounts & resets workflow drawer
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-btn"));
    await screen.findByTestId("ops-canvas-workflow-drawer");
    fireEvent.click(screen.getByTestId("switch-tenant-b"));
    await waitFor(() =>
      expect(
        screen.queryByTestId("ops-canvas-workflow-drawer"),
      ).not.toBeInTheDocument(),
    );
  });

  it("blind spot #6: 390px mobile outline surfaces awaiting_review & needs_you_escalated and opens approval/workflow overlays cleanly", async () => {
    mockMediaQueries(true);
    const runtime = createTestTeamHubRuntime();
    const escalatedRun = makeReviewRun({
      circuitBreakerTripped: true,
      reasonCode: "send_back_limit_reached",
      sendBackCount: 3,
      sendBackLimit: 3,
      status: "needs_you_escalated",
    });
    const escalatedWire = makeWire({ pendingRuns: [escalatedRun] });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
        makePhase3Snapshot({ handoffWires: [escalatedWire] }),
      )
      .on("GET", "/v0/tenants/{tenantId}/ops-canvas/mobile-outline", () => ({
        activeItems: [],
        counts: {
          activeItemCount: 0,
          needsYouCount: 1,
          pausedZoneCount: 0,
          truncated: false,
          zoneCount: 0,
        },
        generatedAt: NOW,
        needsYouApprovals: [
          {
            approvalId: "hwrev_1",
            kind: "handoff_approval",
            nodeId: "approval:hwrev_1",
            operationId: "hwop_rev_1",
            roomId: "room-share",
            summary: "Review send-back limit reached",
            title: "Review Weekly Briefing",
            updatedAt: NOW,
            wireId: "hwire_p3_1",
          },
        ],
        revision: "rev_mob_1",
        sectionOrder: ["needs_you_approvals", "zones", "active_items"],
        zones: [],
      }));

    renderPhase3Canvas({ runtime });

    const mobileSection = await screen.findByTestId(
      "ops-canvas-mobile-section-needs-you",
    );
    expect(mobileSection).toHaveTextContent(/Send-back limit reached/i);

    const mobileItem = screen.getByTestId(
      "ops-canvas-mobile-approval-approval:hwrev_1",
    );
    fireEvent.click(within(mobileItem).getByRole("button"));

    expect(
      await screen.findByTestId("ops-canvas-handoff-circuit-breaker-banner"),
    ).toBeInTheDocument();

    // Mobile workflow button opens the lazy-loaded drawer
    fireEvent.click(screen.getByTestId("ops-canvas-mobile-workflow-btn"));
    expect(
      await screen.findByTestId("ops-canvas-workflow-drawer"),
    ).toBeInTheDocument();
  });

  it("enforces zero dev jargon and 100% EN/ZH key parity for Phase 3 messages", () => {
    const enKeys = Object.keys(opsCanvasPhase3Messages).sort();
    const zhCatalog = opsCanvasPhase3ZhCN.opsCanvasPhase3Lingerx as Record<
      string,
      string
    >;
    const zhKeys = Object.keys(zhCatalog).sort();
    expect(zhKeys).toEqual(enKeys);

    const forbiddenJargon = /\b(git|worktree|project|daemon)\b/i;
    for (const key of enKeys) {
      const msg =
        opsCanvasPhase3Messages[key as keyof typeof opsCanvasPhase3Messages];
      expect(
        msg.source,
        `EN key ${key} contains forbidden dev jargon`,
      ).not.toMatch(forbiddenJargon);
      expect(zhCatalog[key], `ZH key ${key} must be non-empty`).toBeTruthy();
    }
  });

  it("preserves ARIA controls/regions, focus continuity on workflow drawer, and recovers cleanly via WorkflowDrawerErrorBoundary", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makePhase3Snapshot(),
    );

    renderPhase3Canvas({ runtime });

    const workflowBtn = await screen.findByTestId("ops-canvas-workflow-btn");
    workflowBtn.focus();
    fireEvent.click(workflowBtn);

    const drawer = await screen.findByTestId("ops-canvas-workflow-drawer");
    expect(drawer).toBeInTheDocument();
    expect(document.activeElement).toBe(drawer);

    const exportTab = screen.getByTestId("ops-canvas-workflow-tab-export");
    const panelId = exportTab.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    expect(screen.getByRole("tabpanel")).toHaveAttribute("id", panelId);

    fireEvent.click(screen.getByTestId("ops-canvas-workflow-drawer-close"));
    await waitFor(() =>
      expect(
        screen.queryByTestId("ops-canvas-workflow-drawer"),
      ).not.toBeInTheDocument(),
    );
    expect(document.activeElement).toBe(workflowBtn);

    // ErrorBoundary fallback catches drawer crash and recovers via Retry
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      let shouldThrow = true;
      function CrashingChild() {
        if (shouldThrow) throw new Error("chunk failed");
        return <div data-testid="recovered-drawer-child">Recovered</div>;
      }
      const onClose = vi.fn();
      let retryCount = 0;
      const { rerender } = render(
        <WorkflowDrawerErrorBoundary
          onClose={onClose}
          onRetry={() => {
            shouldThrow = false;
            retryCount += 1;
          }}
          resetKey={`tenant-a:${retryCount}`}
        >
          <CrashingChild />
        </WorkflowDrawerErrorBoundary>,
      );

      expect(
        screen.getByTestId("ops-canvas-workflow-drawer-error"),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("ops-canvas-workflow-drawer-retry"));
      rerender(
        <WorkflowDrawerErrorBoundary
          onClose={onClose}
          onRetry={() => undefined}
          resetKey={`tenant-a:${retryCount}`}
        >
          <CrashingChild />
        </WorkflowDrawerErrorBoundary>,
      );
      expect(screen.getByTestId("recovered-drawer-child")).toBeInTheDocument();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("P1-1: discards stale in-flight validate/diff results when YAML draft is edited or a new file is picked", async () => {
    let resolveValidate!: (value: {
      errors: [];
      template: OpsCanvasWorkflowTemplate;
      valid: boolean;
    }) => void;
    let resolveDiff!: (value: OpsCanvasWorkflowDiffResponse) => void;
    let validateCount = 0;
    let importCount = 0;

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
        makePhase3Snapshot(),
      )
      .on("POST", "/v0/tenants/{tenantId}/ops-canvas/workflow/validate", () => {
        validateCount += 1;
        return new Promise((resolve) => {
          resolveValidate = resolve;
        });
      })
      .on("POST", "/v0/tenants/{tenantId}/ops-canvas/workflow/diff", () => {
        return new Promise((resolve) => {
          resolveDiff = resolve;
        });
      })
      .on("POST", "/v0/tenants/{tenantId}/ops-canvas/workflow/import", () => {
        importCount += 1;
        return {
          createdWireCount: 1,
          dryRun: false,
          idempotentReplay: false,
          removedWireCount: 0,
          updatedWireCount: 0,
        };
      });

    renderPhase3Canvas({ runtime });

    fireEvent.click(await screen.findByTestId("ops-canvas-workflow-btn"));
    await screen.findByTestId("ops-canvas-workflow-drawer");
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-tab-import"));

    const yamlInput = screen.getByTestId("ops-canvas-workflow-yaml-input");
    fireEvent.change(yamlInput, { target: { value: SAMPLE_YAML } });
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
    await waitFor(() => expect(validateCount).toBe(1));

    // Edit textarea while validate is still in flight
    fireEvent.change(yamlInput, {
      target: { value: `${SAMPLE_YAML}\n# tampered-mid-flight` },
    });

    await act(async () => {
      resolveValidate({
        errors: [],
        template: SAMPLE_TEMPLATE,
        valid: true,
      });
      await Promise.resolve();
    });

    expect(
      screen.queryByTestId("ops-canvas-workflow-diff-view"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("ops-canvas-workflow-apply-btn"),
    ).not.toBeInTheDocument();

    // Start a second check, resolve validate, then pick a new file while diff is in flight
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
    await waitFor(() => expect(validateCount).toBe(2));

    await act(async () => {
      resolveValidate({
        errors: [],
        template: SAMPLE_TEMPLATE,
        valid: true,
      });
      await Promise.resolve();
    });

    const fileInput = screen.getByTestId("ops-canvas-workflow-file-input");
    const replacementFile = new File(
      [`${SAMPLE_YAML}\n# replaced-by-file`],
      "new-flow.yaml",
      { type: "text/yaml" },
    );
    Object.defineProperty(replacementFile, "text", {
      value: () => Promise.resolve(`${SAMPLE_YAML}\n# replaced-by-file`),
    });
    fireEvent.change(fileInput, { target: { files: [replacementFile] } });

    await act(async () => {
      resolveDiff({
        changes: [],
        nextSha256: "b".repeat(64),
        previousSha256: "a".repeat(64),
        reasons: [],
        riskLevel: "low",
        summary: {
          elevatedReasonCount: 0,
          handoffsAdded: 0,
          handoffsModified: 0,
          handoffsRemoved: 0,
          stepsAdded: 0,
          stepsModified: 0,
          stepsRemoved: 0,
        },
      });
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(yamlInput).toHaveValue(`${SAMPLE_YAML}\n# replaced-by-file`),
    );
    expect(
      screen.queryByTestId("ops-canvas-workflow-diff-view"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("ops-canvas-workflow-apply-btn"),
    ).not.toBeInTheDocument();
    expect(importCount).toBe(0);
  });

  it("P1-2: resets elevatedConfirmed and dryRunResult when toggling replaceExisting or changing a step binding", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
        makePhase3Snapshot(),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/ops-canvas/workflow/validate",
        () => ({
          errors: [],
          template: {
            ...SAMPLE_TEMPLATE,
            steps: [
              {
                agentRole: "writer",
                assigneeHint: "agent:unbound_step_actor",
                handIn: "note",
                id: "draft_brief",
                name: "Draft Weekly Brief",
                sendBackLimit: 3,
                youReview: true,
              },
            ],
          },
          valid: true,
        }),
      )
      .on("POST", "/v0/tenants/{tenantId}/ops-canvas/workflow/diff", () => ({
        changes: [
          {
            afterValue: "5",
            beforeValue: "3",
            field: "send_back_limit",
            kind: "step_modified",
            message: "send_back_limit raised from 3 to 5",
            riskImpact: "elevated",
            stepId: "draft_brief",
          },
        ],
        reasons: [
          {
            code: "send_back_limit_raised",
            field: "send_back_limit",
            message: "send_back_limit raised from 3 to 5",
            severity: "elevated",
            stepId: "draft_brief",
          },
        ],
        riskLevel: "elevated",
        summary: {
          elevatedReasonCount: 1,
          handoffsAdded: 0,
          handoffsModified: 0,
          handoffsRemoved: 0,
          stepsAdded: 0,
          stepsModified: 1,
          stepsRemoved: 0,
        },
      }))
      .on("POST", "/v0/tenants/{tenantId}/ops-canvas/workflow/import", () => ({
        createdWireCount: 1,
        dryRun: true,
        idempotentReplay: false,
        removedWireCount: 0,
        updatedWireCount: 0,
      }));

    renderPhase3Canvas({ runtime });

    fireEvent.click(await screen.findByTestId("ops-canvas-workflow-btn"));
    await screen.findByTestId("ops-canvas-workflow-drawer");
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-tab-import"));
    fireEvent.change(screen.getByTestId("ops-canvas-workflow-yaml-input"), {
      target: { value: SAMPLE_YAML },
    });
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));

    await screen.findByTestId("ops-canvas-workflow-diff-view");
    const applyBtn = screen.getByTestId("ops-canvas-workflow-apply-btn");
    const confirmBox = screen.getByTestId(
      "ops-canvas-workflow-elevated-confirm",
    );
    expect(applyBtn).toBeDisabled();

    // Run dry-run and confirm elevated risk
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-dryrun-btn"));
    await screen.findByTestId("ops-canvas-workflow-dryrun-result");
    fireEvent.click(confirmBox);
    expect(confirmBox).toBeChecked();
    expect(applyBtn).not.toBeDisabled();

    // 1. Toggling replaceExisting resets elevatedConfirmed & dryRunResult and disables Apply
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-replace-existing"));
    expect(confirmBox).not.toBeChecked();
    expect(
      screen.queryByTestId("ops-canvas-workflow-dryrun-result"),
    ).not.toBeInTheDocument();
    expect(applyBtn).toBeDisabled();

    // 2. Re-run dry-run and re-confirm, then change step binding -> resets both again
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-dryrun-btn"));
    await screen.findByTestId("ops-canvas-workflow-dryrun-result");
    fireEvent.click(confirmBox);
    expect(confirmBox).toBeChecked();
    expect(applyBtn).not.toBeDisabled();

    const bindingSelect = within(
      screen.getByTestId("ops-canvas-workflow-step-bindings"),
    ).getByRole("combobox");
    fireEvent.click(bindingSelect);
    const option = await screen.findByRole("option", {
      name: /Briefing Draft Room/i,
    });
    fireEvent.click(option);

    expect(confirmBox).not.toBeChecked();
    expect(
      screen.queryByTestId("ops-canvas-workflow-dryrun-result"),
    ).not.toBeInTheDocument();
    expect(applyBtn).toBeDisabled();
  });

  it("P1-3 & P1-4: guarantees runtime voiceRiskyTarget EN/ZH parity across Phase 3 controls", async () => {
    const snapshot = makePhase3Snapshot();
    const inspectControls = async (lang: "en" | "zh-CN") => {
      await setLanguage(lang);
      const popover = render(
        <OpsCanvasHandoffConfigPopover
          draft={{
            canAlsoQueueAfter: false,
            fromNodeId: "room:room-draft",
            source: { id: "room-draft", kind: "room" },
            target: { id: "room-share", kind: "room" },
            toNodeId: "room:room-share",
          }}
          nodes={snapshot.nodes}
          onCancel={vi.fn()}
          onClearServerError={vi.fn()}
          onSubmit={vi.fn()}
          onSwitchToQueueAfter={vi.fn()}
          readOnly={false}
          serverError={null}
          simple
          sourceTitle="Briefing Draft Room"
          submitting={false}
          targetTitle="Team Sync Room"
          wires={[]}
        />,
      );
      const youReviewBox = popover.getByTestId("ops-canvas-handoff-you-review");
      const requireApprovalBox = popover.getByTestId(
        "ops-canvas-handoff-require-approval",
      );
      const submitBtn = popover.getByTestId("ops-canvas-handoff-config-submit");
      const popoverResults = {
        requireApproval: voiceRiskyTarget(
          requireApprovalBox,
          requireApprovalBox.closest("label")?.textContent ?? "",
        ),
        submit: voiceRiskyTarget(submitBtn, submitBtn.textContent ?? ""),
        youReview: voiceRiskyTarget(
          youReviewBox,
          youReviewBox.closest("label")?.textContent ?? "",
        ),
      };
      popover.unmount();

      const inspector = render(
        <OpsCanvasHandoffInspector
          nodes={snapshot.nodes}
          onClearServerError={vi.fn()}
          onClose={vi.fn()}
          onOpenApproval={vi.fn()}
          onRequestCutWire={vi.fn()}
          onSaveChanges={vi.fn()}
          onToggleEnabled={vi.fn()}
          readOnly={false}
          saving={false}
          serverError={null}
          simple
          sourceTitle="Briefing Draft Room"
          targetNodeId="room:room-share"
          targetTitle="Team Sync Room"
          toggling={false}
          wire={makeWire()}
          wires={[makeWire()]}
        />,
      );
      const inspYouReview = inspector.getByTestId(
        "ops-canvas-handoff-inspector-you-review",
      );
      const inspCheckboxes = inspector.getAllByRole("checkbox");
      const inspRequireApproval = inspCheckboxes.find(
        (el) => el !== inspYouReview,
      )!;
      const inspSave = inspector.getByTestId(
        "ops-canvas-handoff-inspector-save",
      );
      const inspectorResults = {
        requireApproval: voiceRiskyTarget(
          inspRequireApproval,
          inspRequireApproval.closest("label")?.textContent ?? "",
        ),
        save: voiceRiskyTarget(inspSave, inspSave.textContent ?? ""),
        youReview: voiceRiskyTarget(
          inspYouReview,
          inspYouReview.closest("label")?.textContent ?? "",
        ),
      };
      inspector.unmount();

      return { inspectorResults, popoverResults };
    };

    try {
      const en = await inspectControls("en");
      const zh = await inspectControls("zh-CN");
      expect(en).toEqual(zh);
      expect(en.popoverResults.youReview).toBe(false);
      expect(en.popoverResults.requireApproval).toBe(false);
      expect(en.popoverResults.submit).toBe(true);
      expect(en.inspectorResults.youReview).toBe(false);
      expect(en.inspectorResults.requireApproval).toBe(false);
      expect(en.inspectorResults.save).toBe(true);
    } finally {
      await setLanguage("en");
    }
  });

  it("P2-1, P2-2, P2-3: renders 100% localized Chinese simple-mode validation, diff, and bindings without raw English leaks", async () => {
    const zh = opsCanvasPhase3ZhCN.opsCanvasPhase3Lingerx;
    let validateMode: "invalid" | "elevated" | "low" = "invalid";
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
        makePhase3Snapshot(),
      )
      .on("POST", "/v0/tenants/{tenantId}/ops-canvas/workflow/validate", () => {
        if (validateMode === "invalid") {
          return {
            errors: [
              {
                code: "forbidden_vocabulary",
                field: "steps[0].prompt",
                message: "Raw English validation error should never appear",
              },
              {
                code: "unknown_future_code",
                field: "handoffs[0].max_hops",
                message: "Another raw English backend sentence",
              },
            ],
            valid: false,
          };
        }
        return {
          errors: [],
          template: {
            ...SAMPLE_TEMPLATE,
            steps: [
              {
                agentRole: "writer",
                assigneeHint: "agent:unbound_step_actor",
                handIn: "note",
                id: "draft_brief",
                name: "Draft Weekly Brief",
                sendBackLimit: 5,
                youReview: true,
              },
            ],
          },
          valid: true,
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/ops-canvas/workflow/diff", () => {
        if (validateMode === "low") {
          return {
            changes: [
              {
                afterValue: "true",
                beforeValue: "false",
                field: "steps[0].prompt",
                kind: "step_modified",
                message: "Modified step prompt in raw English",
                riskImpact: "low",
                stepId: "draft_brief",
              },
            ],
            reasons: [],
            riskLevel: "low",
            summary: {
              elevatedReasonCount: 0,
              handoffsAdded: 0,
              handoffsModified: 0,
              handoffsRemoved: 0,
              stepsAdded: 0,
              stepsModified: 1,
              stepsRemoved: 0,
            },
          };
        }
        return {
          changes: [
            {
              afterValue: "5",
              beforeValue: "3",
              field: "send_back_limit",
              kind: "step_modified",
              message: "send_back_limit raised from 3 to 5",
              riskImpact: "elevated",
              stepId: "draft_brief",
            },
          ],
          reasons: [
            {
              code: "send_back_limit_raised",
              field: "send_back_limit",
              message: "send_back_limit raised from 3 to 5",
              severity: "elevated",
              stepId: "draft_brief",
            },
            {
              code: "unknown_future_reason",
              message: "Raw future backend risk message",
              severity: "elevated",
            },
          ],
          riskLevel: "elevated",
          summary: {
            elevatedReasonCount: 2,
            handoffsAdded: 0,
            handoffsModified: 0,
            handoffsRemoved: 0,
            stepsAdded: 0,
            stepsModified: 1,
            stepsRemoved: 0,
          },
        };
      });

    await setLanguage("zh-CN");
    try {
      renderPhase3Canvas({ runtime, simple: true });
      fireEvent.click(await screen.findByTestId("ops-canvas-workflow-btn"));
      await screen.findByTestId("ops-canvas-workflow-drawer");
      fireEvent.click(screen.getByTestId("ops-canvas-workflow-tab-import"));

      const yamlInput = screen.getByTestId("ops-canvas-workflow-yaml-input");

      // 1. Validation error box: zero raw message & zero raw steps[0].prompt
      fireEvent.change(yamlInput, { target: { value: "invalid: true" } });
      fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
      const errorsBox = await screen.findByTestId(
        "ops-canvas-workflow-validation-errors",
      );
      expect(errorsBox).toHaveTextContent(zh.valIssueForbiddenVocabulary);
      expect(errorsBox).toHaveTextContent(zh.valIssueGeneric);
      expect(errorsBox).toHaveTextContent(zh.fieldCategoryPrompt);
      expect(errorsBox.textContent).not.toContain("Raw English validation");
      expect(errorsBox.textContent).not.toContain("Another raw English");
      expect(errorsBox.textContent).not.toContain("steps[0].prompt");
      expect(errorsBox.textContent).not.toContain("handoffs[0].max_hops");

      // 2. Low-risk diff: localized low pill, zero raw "low" / "step_modified" / English prose
      validateMode = "low";
      fireEvent.change(yamlInput, { target: { value: SAMPLE_YAML } });
      fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
      const lowDiff = await screen.findByTestId(
        "ops-canvas-workflow-diff-view",
      );
      expect(lowDiff).toHaveTextContent(zh.diffRiskBadgeLow);
      expect(lowDiff.textContent).not.toMatch(/\blow\b/i);
      expect(lowDiff.textContent).not.toContain("step_modified");
      expect(lowDiff.textContent).not.toContain("Modified step prompt");

      // 3. Elevated-risk diff + bindings: localized elevated pill, zero raw English & zero (agent)/(room)/(task)
      validateMode = "elevated";
      fireEvent.change(yamlInput, {
        target: { value: `${SAMPLE_YAML}\n# elevated` },
      });
      fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
      const elevatedDiff = await screen.findByTestId(
        "ops-canvas-workflow-diff-view",
      );
      expect(elevatedDiff).toHaveTextContent(zh.diffRiskBadgeElevated);
      expect(elevatedDiff).toHaveTextContent(zh.diffReasonGenericDesc);
      expect(elevatedDiff.textContent).not.toMatch(/\belevated\b/i);
      expect(elevatedDiff.textContent).not.toContain(
        "send_back_limit raised from 3 to 5",
      );
      expect(elevatedDiff.textContent).not.toContain(
        "Raw future backend risk message",
      );
      expect(elevatedDiff.textContent).not.toContain("step_modified");

      const bindingSelect = within(
        screen.getByTestId("ops-canvas-workflow-step-bindings"),
      ).getByRole("combobox");
      fireEvent.click(bindingSelect);
      const listbox = await screen.findByRole("listbox");
      expect(listbox.textContent).not.toContain("(agent)");
      expect(listbox.textContent).not.toContain("(room)");
      expect(listbox.textContent).not.toContain("(task)");
    } finally {
      await setLanguage("en");
    }
  });

  it("P3-1: sanitizes workflow download filenames against traversal, bad chars, leading dots, and duplicate suffixes", () => {
    expect(
      sanitizeWorkflowDownloadFilename("weekly-briefing.linger-workflow.yaml"),
    ).toBe("weekly-briefing.linger-workflow.yaml");
    expect(sanitizeWorkflowDownloadFilename("../../etc/passwd")).toBe(
      "passwd.linger-workflow.yaml",
    );
    expect(
      sanitizeWorkflowDownloadFilename("folder\\sub\\my flow!@#.yaml.yaml"),
    ).toBe("my-flow.yaml");
    expect(sanitizeWorkflowDownloadFilename(".hidden.yaml")).toBe(
      "hidden.yaml",
    );
    expect(sanitizeWorkflowDownloadFilename("team-flow.yml")).toBe(
      "team-flow.yaml",
    );
    expect(sanitizeWorkflowDownloadFilename("team-flow")).toBe(
      "team-flow.linger-workflow.yaml",
    );
    expect(sanitizeWorkflowDownloadFilename("")).toBe(
      "linger-ops-canvas.linger-workflow.yaml",
    );
    expect(sanitizeWorkflowDownloadFilename("...")).toBe(
      "linger-ops-canvas.linger-workflow.yaml",
    );
    expect(sanitizeWorkflowDownloadFilename("../../../.yaml")).toBe(
      "linger-ops-canvas.linger-workflow.yaml",
    );
    expect(sanitizeWorkflowDownloadFilename("..")).toBe(
      "linger-ops-canvas.linger-workflow.yaml",
    );
  });

  it("R3 P2-1: clears checking when file.text() rejects during an in-flight validate and ignores stale file.text() rejections", async () => {
    let resolveValidate!: (value: {
      errors: [];
      template: OpsCanvasWorkflowTemplate;
      valid: boolean;
    }) => void;
    let validateCalls = 0;

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
        makePhase3Snapshot(),
      )
      .on("POST", "/v0/tenants/{tenantId}/ops-canvas/workflow/validate", () => {
        validateCalls += 1;
        return new Promise((resolve) => {
          resolveValidate = resolve;
        });
      });

    renderPhase3Canvas({ runtime });

    fireEvent.click(await screen.findByTestId("ops-canvas-workflow-btn"));
    await screen.findByTestId("ops-canvas-workflow-drawer");
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-tab-import"));

    const yamlInput = screen.getByTestId("ops-canvas-workflow-yaml-input");
    const uploadBtn = screen.getByTestId("ops-canvas-workflow-upload-btn");
    const validateBtn = screen.getByTestId("ops-canvas-workflow-validate-btn");
    const fileInput = screen.getByTestId("ops-canvas-workflow-file-input");

    // 1. Start an in-flight validate
    fireEvent.change(yamlInput, { target: { value: SAMPLE_YAML } });
    fireEvent.click(validateBtn);
    await waitFor(() => expect(validateCalls).toBe(1));
    expect(uploadBtn).toBeDisabled();
    expect(validateBtn).toBeDisabled();

    // 2. Pick a file whose file.text() will reject while validate is in flight
    let rejectFirstFile!: (reason: Error) => void;
    const brokenFile = new File(["broken"], "broken.yaml", {
      type: "text/yaml",
    });
    Object.defineProperty(brokenFile, "text", {
      value: () =>
        new Promise<string>((_resolve, reject) => {
          rejectFirstFile = reject;
        }),
    });
    fireEvent.change(fileInput, { target: { files: [brokenFile] } });

    // Synchronously cancelled in-flight check -> buttons are immediately unblocked
    expect(uploadBtn).not.toBeDisabled();
    expect(validateBtn).not.toBeDisabled();

    // Settle stale validate FIRST, then reject file.text()
    await act(async () => {
      resolveValidate({
        errors: [],
        template: SAMPLE_TEMPLATE,
        valid: true,
      });
      await Promise.resolve();
    });
    expect(
      screen.queryByTestId("ops-canvas-workflow-diff-view"),
    ).not.toBeInTheDocument();

    await act(async () => {
      rejectFirstFile(new Error("Disk read failed"));
      await Promise.resolve();
    });

    expect(
      await screen.findByTestId("ops-canvas-workflow-import-error"),
    ).toBeInTheDocument();
    expect(uploadBtn).not.toBeDisabled();
    expect(validateBtn).not.toBeDisabled();

    // 3. Rapid double file pick: pick #1 rejects AFTER pick #2 succeeds -> stale rejection ignored
    let rejectSlowPick!: (reason: Error) => void;
    const slowBrokenFile = new File(["slow"], "slow.yaml", {
      type: "text/yaml",
    });
    Object.defineProperty(slowBrokenFile, "text", {
      value: () =>
        new Promise<string>((_resolve, reject) => {
          rejectSlowPick = reject;
        }),
    });
    const goodFile = new File([`${SAMPLE_YAML}\n# fresh-file-2`], "good.yaml", {
      type: "text/yaml",
    });
    Object.defineProperty(goodFile, "text", {
      value: () => Promise.resolve(`${SAMPLE_YAML}\n# fresh-file-2`),
    });

    fireEvent.change(fileInput, { target: { files: [slowBrokenFile] } });
    fireEvent.change(fileInput, { target: { files: [goodFile] } });

    await waitFor(() =>
      expect(yamlInput).toHaveValue(`${SAMPLE_YAML}\n# fresh-file-2`),
    );
    expect(
      screen.queryByTestId("ops-canvas-workflow-import-error"),
    ).not.toBeInTheDocument();

    await act(async () => {
      rejectSlowPick(new Error("Stale file read error"));
      await Promise.resolve();
    });

    expect(yamlInput).toHaveValue(`${SAMPLE_YAML}\n# fresh-file-2`);
    expect(
      screen.queryByTestId("ops-canvas-workflow-import-error"),
    ).not.toBeInTheDocument();
    expect(uploadBtn).not.toBeDisabled();
    expect(validateBtn).not.toBeDisabled();
  });

  it("R3 P3-1: localizes known backend enum tokens and handoff scope badges in diff view while leaving free-form user text untouched", async () => {
    const zh = opsCanvasPhase3ZhCN.opsCanvasPhase3Lingerx;
    await setLanguage("zh-CN");
    try {
      // Direct helper coverage across tools, permissions, hand_in, triggers, booleans, scope badges, and free-form text
      expect(
        formatWorkflowDiffValue("read_notes, send_message", translate, "tools"),
      ).toBe(`${zh.diffToolReadNotes}, ${zh.diffToolSendMessage}`);
      expect(
        formatWorkflowDiffValue(
          "read_room, send_external_message",
          translate,
          "permissions",
        ),
      ).toBe(`${zh.diffPermReadRoom}, ${zh.diffPermSendExternalMessage}`);
      expect(formatWorkflowDiffValue("note", translate, "hand_in")).toBe(
        zh.diffHandInNote,
      );
      expect(formatWorkflowDiffValue("document", translate, "hand_in")).toBe(
        zh.diffHandInDocument,
      );
      expect(formatWorkflowDiffValue("outcome", translate, "hand_in")).toBe(
        zh.diffHandInOutcome,
      );
      expect(formatWorkflowDiffValue("on_complete", translate, "trigger")).toBe(
        zh.diffTriggerOnComplete,
      );
      expect(formatWorkflowDiffValue("on_approval", translate, "trigger")).toBe(
        zh.diffTriggerOnApproval,
      );
      expect(
        formatWorkflowDiffScope(
          "draft_brief->share_brief:on_complete",
          translate,
        ),
      ).toBe(`draft_brief → share_brief · ${zh.diffTriggerOnComplete}`);
      expect(
        formatWorkflowDiffScope(
          "draft_brief->share_brief:on_approval",
          translate,
        ),
      ).toBe(`draft_brief → share_brief · ${zh.diffTriggerOnApproval}`);
      // Free-form user text and numbers must stay untouched
      expect(formatWorkflowDiffValue("summarize", translate, "name")).toBe(
        "summarize",
      );
      expect(
        formatWorkflowDiffValue("Weekly Executive Briefing", translate, "name"),
      ).toBe("Weekly Executive Briefing");
      expect(formatWorkflowDiffValue("5", translate, "send_back_limit")).toBe(
        "5",
      );

      // Rendered Chinese OpsCanvasWorkflowDiffView coverage
      const diff: OpsCanvasWorkflowDiffResponse = {
        changes: [
          {
            afterValue: "read_notes, send_message",
            beforeValue: "read_notes",
            field: "tools",
            kind: "step_modified",
            message: "Step draft_brief tools updated",
            riskImpact: "elevated",
            stepId: "draft_brief",
          },
          {
            afterValue: "read_room, send_external_message",
            beforeValue: "read_room",
            field: "permissions",
            kind: "step_modified",
            message: "Step draft_brief permissions updated",
            riskImpact: "elevated",
            stepId: "draft_brief",
          },
          {
            afterValue: "document",
            beforeValue: "note",
            field: "hand_in",
            kind: "step_modified",
            message: "Step draft_brief hand_in changed",
            riskImpact: "low",
            stepId: "draft_brief",
          },
          {
            afterValue: "draft_brief->share_brief:on_complete",
            field: "",
            handoffKey: "draft_brief->share_brief:on_complete",
            kind: "handoff_added",
            message: "Added handoff draft_brief->share_brief:on_complete",
            riskImpact: "elevated",
            stepId: "draft_brief",
          },
          {
            afterValue: "Custom team weekly prompt",
            beforeValue: "Previous prompt",
            field: "prompt",
            kind: "step_modified",
            message: "Step draft_brief prompt updated",
            riskImpact: "low",
            stepId: "draft_brief",
          },
        ],
        nextSha256: "b".repeat(64),
        previousSha256: "a".repeat(64),
        reasons: [
          {
            code: "unreviewed_handoff_added",
            field: "you_review",
            handoffKey: "draft_brief->share_brief:on_complete",
            message: "Added handoff without you_review",
            severity: "elevated",
            stepId: "draft_brief",
          },
        ],
        riskLevel: "elevated",
        summary: {
          elevatedReasonCount: 1,
          handoffsAdded: 1,
          handoffsModified: 0,
          handoffsRemoved: 0,
          stepsAdded: 0,
          stepsModified: 1,
          stepsRemoved: 0,
        },
      };

      const { unmount } = render(
        <OpsCanvasWorkflowDiffView
          diff={diff}
          elevatedConfirmed={false}
          onElevatedConfirmedChange={vi.fn()}
        />,
      );
      try {
        const view = screen.getByTestId("ops-canvas-workflow-diff-view");
        expect(view).toHaveTextContent(zh.diffToolReadNotes);
        expect(view).toHaveTextContent(zh.diffToolSendMessage);
        expect(view).toHaveTextContent(zh.diffPermSendExternalMessage);
        expect(view).toHaveTextContent(zh.diffHandInNote);
        expect(view).toHaveTextContent(zh.diffHandInDocument);
        expect(view).toHaveTextContent(
          `draft_brief → share_brief · ${zh.diffTriggerOnComplete}`,
        );
        expect(view).toHaveTextContent("Custom team weekly prompt");
        // No raw backend enum tokens or trigger suffixes leaked
        expect(view.textContent).not.toContain(":on_complete");
        expect(view.textContent).not.toContain("send_message");
        expect(view.textContent).not.toContain("send_external_message");
        expect(view.textContent).not.toContain("read_notes");
      } finally {
        unmount();
      }
    } finally {
      await setLanguage("en");
    }
  });

  it("R4 P1-1 & P3-1: resists prototype-key lookups, preserves free-text booleans and empty-field step names, and renders safely in DiffView", async () => {
    const zh = opsCanvasPhase3ZhCN.opsCanvasPhase3Lingerx;
    await setLanguage("zh-CN");
    try {
      const protoKeys = [
        "constructor",
        "toString",
        "valueOf",
        "__proto__",
        "hasOwnProperty",
      ] as const;
      const fields = [
        "",
        "tools",
        "permissions",
        "hand_in",
        "trigger",
        "name",
        "you_review",
      ] as const;

      // 1. Prototype keys never throw and always render verbatim across every field & scope
      for (const key of protoKeys) {
        for (const field of fields) {
          expect(formatWorkflowDiffValue(key, translate, field)).toBe(key);
        }
        expect(formatWorkflowDiffScope(`a->b:${key}`, translate)).toBe(
          `a->b:${key}`,
        );
      }

      expect(
        formatWorkflowDiffValue(
          "send_message, constructor, __proto__",
          translate,
          "tools",
        ),
      ).toBe(`${zh.diffToolSendMessage}, constructor, __proto__`);

      // 2. Booleans localize ONLY for `you_review`, never for free-text fields or empty/unknown fields
      expect(formatWorkflowDiffValue("true", translate, "name")).toBe("true");
      expect(formatWorkflowDiffValue("false", translate, "prompt")).toBe(
        "false",
      );
      expect(formatWorkflowDiffValue("false", translate, "description")).toBe(
        "false",
      );
      expect(formatWorkflowDiffValue("true", translate, "")).toBe("true");
      expect(formatWorkflowDiffValue("true", translate, "you_review")).toBe(
        zh.diffValueEnabled,
      );
      expect(formatWorkflowDiffValue("false", translate, "you_review")).toBe(
        zh.diffValueDisabled,
      );

      // 3. Empty `field` (step_added / step_removed step names) preserves enum-like words verbatim
      //    while `hand_in` and `handoff_added` handoff keys localize cleanly
      expect(formatWorkflowDiffValue("summarize", translate, "")).toBe(
        "summarize",
      );
      expect(formatWorkflowDiffValue("note", translate, "")).toBe("note");
      expect(formatWorkflowDiffValue("document", translate, "")).toBe(
        "document",
      );
      expect(formatWorkflowDiffValue("outcome", translate, "")).toBe("outcome");
      expect(formatWorkflowDiffValue("constructor", translate, "")).toBe(
        "constructor",
      );
      expect(formatWorkflowDiffValue("note", translate, "hand_in")).toBe(
        zh.diffHandInNote,
      );
      expect(
        formatWorkflowDiffValue("draft->review:on_complete", translate, ""),
      ).toBe(`draft → review · ${zh.diffTriggerOnComplete}`);

      // 4. Rendered OpsCanvasWorkflowDiffView handles prototype keys & step names cleanly without crashing
      const diff: OpsCanvasWorkflowDiffResponse = {
        changes: [
          {
            afterValue: "constructor",
            field: "",
            kind: "step_added",
            message: "Added step constructor",
            riskImpact: "low",
            stepId: "step_ctor",
          },
          {
            afterValue: "toString",
            field: "",
            kind: "step_added",
            message: "Added step toString",
            riskImpact: "low",
            stepId: "step_tostr",
          },
          {
            afterValue: "a->b:constructor",
            field: "",
            handoffKey: "a->b:constructor",
            kind: "handoff_added",
            message: "Added handoff a->b:constructor",
            riskImpact: "elevated",
            stepId: "a",
          },
          {
            afterValue: "constructor, toString",
            beforeValue: "read_notes",
            field: "tools",
            kind: "step_modified",
            message: "Updated tools",
            riskImpact: "elevated",
            stepId: "step_tools",
          },
        ],
        nextSha256: "b".repeat(64),
        previousSha256: "a".repeat(64),
        reasons: [
          {
            code: "unreviewed_handoff_added",
            field: "you_review",
            handoffKey: "a->b:constructor",
            message: "Added unreviewed handoff",
            severity: "elevated",
            stepId: "a",
          },
        ],
        riskLevel: "elevated",
        summary: {
          elevatedReasonCount: 1,
          handoffsAdded: 1,
          handoffsModified: 0,
          handoffsRemoved: 0,
          stepsAdded: 2,
          stepsModified: 1,
          stepsRemoved: 0,
        },
      };

      const { unmount } = render(
        <OpsCanvasWorkflowDiffView
          diff={diff}
          elevatedConfirmed={false}
          onElevatedConfirmedChange={vi.fn()}
        />,
      );
      try {
        const view = screen.getByTestId("ops-canvas-workflow-diff-view");
        expect(view).toHaveTextContent("constructor");
        expect(view).toHaveTextContent("toString");
        expect(view).toHaveTextContent("a->b:constructor");
        expect(view).toHaveTextContent("constructor, toString");
        expect(view).toHaveTextContent(zh.diffToolReadNotes);
      } finally {
        unmount();
      }
    } finally {
      await setLanguage("en");
    }
  });
});

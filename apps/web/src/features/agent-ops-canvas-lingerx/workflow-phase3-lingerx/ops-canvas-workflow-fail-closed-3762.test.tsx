import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setLanguage } from "@/i18n/language";
import opsCanvasPhase3ZhCN from "@/i18n/locales/lingerx/ops-canvas-phase3.zh-CN.json";

import type { OpsCanvasWorkflowDiffResponse } from "../ops-canvas-types";
import { OpsCanvasWorkflowDiffView } from "./ops-canvas-workflow-diff-view";
import {
  INITIAL_IMPORT_STATE,
  getStepBinding,
  workflowImportReducer,
} from "./ops-canvas-workflow-drawer-state";
import {
  canApplyWorkflowDiff,
  isElevatedWorkflowDiff,
  isValidWorkflowDiffResponse,
  safeWorkflowDiffChanges,
} from "./ops-canvas-workflow-model";

afterEach(async () => {
  vi.restoreAllMocks();
  await setLanguage("en");
});

describe("P0-1: Fail-closed workflow diff risk gate (#3762)", () => {
  const validLowSummary = {
    elevatedReasonCount: 0,
    handoffsAdded: 0,
    handoffsModified: 0,
    handoffsRemoved: 0,
    stepsAdded: 0,
    stepsModified: 1,
    stepsRemoved: 0,
  };

  it("normalizes unknown/higher/missing change riskImpact fail-closed to elevated and skips malformed entries", () => {
    const normalized = safeWorkflowDiffChanges([
      null,
      42,
      { kind: "step_modified", riskImpact: "low" },
      { kind: "step_modified", riskImpact: "elevated" },
      { kind: "step_modified", riskImpact: "high" },
      { kind: "step_modified", riskImpact: "critical" },
      { kind: "step_modified", riskImpact: "unknown" },
      { kind: "step_modified" },
      { kind: "step_modified", riskImpact: 123 },
    ]);
    expect(normalized.map((c) => c.riskImpact)).toEqual([
      "low",
      "elevated",
      "elevated",
      "elevated",
      "elevated",
      "elevated",
      "elevated",
    ]);
  });

  it("treats unknown/higher riskLevel, elevated change impact, non-empty reasons, and malformed/empty diffs fail-closed", () => {
    const validLow: OpsCanvasWorkflowDiffResponse = {
      changes: [
        { kind: "step_modified", message: "", riskImpact: "low", stepId: "s1" },
      ],
      nextSha256: "b".repeat(64),
      previousSha256: "a".repeat(64),
      reasons: [],
      riskLevel: "low",
      summary: validLowSummary,
    };
    expect(isValidWorkflowDiffResponse(validLow)).toBe(true);
    expect(isElevatedWorkflowDiff(validLow)).toBe(false);
    expect(canApplyWorkflowDiff(validLow, false)).toBe(true);

    // Higher / unknown risk levels stay valid elevated diffs requiring explicit confirmation
    for (const level of ["elevated", "high", "critical", "unknown"]) {
      const candidate = {
        ...validLow,
        riskLevel: level,
      } as unknown as OpsCanvasWorkflowDiffResponse;
      expect(isValidWorkflowDiffResponse(candidate), level).toBe(true);
      expect(isElevatedWorkflowDiff(candidate), level).toBe(true);
      expect(canApplyWorkflowDiff(candidate, false), level).toBe(false);
      expect(canApplyWorkflowDiff(candidate, true), level).toBe(true);
    }

    // riskLevel="low" with elevated/critical change, non-empty reasons, or elevatedReasonCount > 0
    for (const elevatedCase of [
      {
        ...validLow,
        changes: [
          { kind: "step_modified", message: "", riskImpact: "elevated" },
        ],
      },
      {
        ...validLow,
        changes: [
          { kind: "step_modified", message: "", riskImpact: "critical" },
        ],
      },
      {
        ...validLow,
        reasons: [{ code: "custom", message: "", severity: "low" }],
      },
      {
        ...validLow,
        summary: { ...validLowSummary, elevatedReasonCount: 1 },
      },
    ] as unknown as OpsCanvasWorkflowDiffResponse[]) {
      expect(isElevatedWorkflowDiff(elevatedCase)).toBe(true);
      expect(canApplyWorkflowDiff(elevatedCase, false)).toBe(false);
    }

    // Empty 200 {}, null, missing riskLevel/summary, or malformed list items block Apply unconditionally
    for (const malformed of [
      null,
      undefined,
      {},
      { ...validLow, riskLevel: undefined },
      { ...validLow, riskLevel: "" },
      { ...validLow, summary: undefined },
      { ...validLow, changes: "bad" },
      { ...validLow, changes: [null] },
      { ...validLow, reasons: ["something"] },
    ] as unknown as OpsCanvasWorkflowDiffResponse[]) {
      expect(isValidWorkflowDiffResponse(malformed)).toBe(false);
      expect(isElevatedWorkflowDiff(malformed)).toBe(true);
      expect(canApplyWorkflowDiff(malformed, false)).toBe(false);
      expect(canApplyWorkflowDiff(malformed, true)).toBe(false);
    }
  });

  it("renders fail-closed blocked card for empty 200 {} diff in zh-CN with zero raw placeholders and no low-risk badge", async () => {
    const zh = opsCanvasPhase3ZhCN.opsCanvasPhase3Lingerx;
    await setLanguage("zh-CN");
    const { unmount } = render(
      <OpsCanvasWorkflowDiffView
        diff={{} as OpsCanvasWorkflowDiffResponse}
        elevatedConfirmed={true}
        onElevatedConfirmedChange={vi.fn()}
      />,
    );
    const view = screen.getByTestId("ops-canvas-workflow-diff-view");
    expect(view).toHaveAttribute("data-diff-risk", "invalid");
    expect(view).toHaveTextContent(zh.diffMalformedTitle);
    expect(view).toHaveTextContent(zh.diffMalformedBlockedHint);
    expect(view.textContent).not.toContain(zh.diffLowRiskTitle);
    expect(view.textContent).not.toMatch(/\{added\}|\{removed\}|\{modified\}/);
    expect(
      screen.queryByTestId("ops-canvas-workflow-elevated-confirm"),
    ).not.toBeInTheDocument();
    unmount();
  });

  it("resets stepBindings and elevatedConfirmed across reducer transitions and resists prototype keys", () => {
    let state = workflowImportReducer(INITIAL_IMPORT_STATE, {
      source: { id: "room-draft", kind: "room" },
      stepId: "__proto__",
      type: "set_binding",
    });
    state = workflowImportReducer(state, {
      source: { id: "room-share", kind: "room" },
      stepId: "constructor",
      type: "set_binding",
    });
    expect(Object.getPrototypeOf(state.stepBindings)).toBeNull();
    expect(getStepBinding(state.stepBindings, "__proto__")).toEqual({
      id: "room-draft",
      kind: "room",
    });
    expect(getStepBinding(state.stepBindings, "toString")).toBeUndefined();
    expect(({} as Record<string, unknown>).id).toBeUndefined();

    state = workflowImportReducer(state, {
      confirmed: true,
      type: "set_elevated_confirmed",
    });
    for (const resetAction of [
      { seq: 1, type: "set_yaml" as const, yaml: "name: next" },
      { error: "err", seq: 2, type: "set_local_error" as const },
      { seq: 3, type: "cancel_check" as const },
      { seq: 4, type: "check_start" as const },
    ]) {
      const next = workflowImportReducer(state, resetAction);
      expect(Object.keys(next.stepBindings)).toEqual([]);
      expect(next.elevatedConfirmed).toBe(false);
    }

    const withCheckErr = workflowImportReducer(
      { ...state, checkSeq: 5, yamlDraft: "name: err" },
      {
        error: { code: "OPS_CANVAS_UNAVAILABLE" },
        seq: 5,
        type: "check_error",
        yaml: "name: err",
      },
    );
    expect(Object.keys(withCheckErr.stepBindings)).toEqual([]);
    expect(withCheckErr.elevatedConfirmed).toBe(false);

    const withImportErr = workflowImportReducer(state, {
      error: { code: "OPS_CANVAS_UNAVAILABLE" },
      type: "import_error",
    });
    expect(withImportErr.elevatedConfirmed).toBe(false);
  });
});

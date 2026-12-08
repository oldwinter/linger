import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { translate } from "@/i18n/language";

import {
  HYBRID_TASK_KINDS,
  type HybridTaskKind,
  type TaskRoutingPolicy,
} from "./api";
import { HybridRoutingMatrix } from "./hybrid-routing-matrix";
import { privacyRouterStrings as m } from "./privacy-router.messages";

// Covers commit 8bfa6475d (hybrid-routing-strict-numeric-threshold-parsing).

function buildPolicies(): Record<HybridTaskKind, TaskRoutingPolicy> {
  const entries = HYBRID_TASK_KINDS.map((kind) => [
    kind,
    {
      latencyBudgetMs: 1200,
      maxConsecutiveToolErrors: 3,
      maxSchemaRetries: 2,
      minConfidence: 0.8,
      requirePrivacyAirlockOnCloud: true,
      taskKind: kind,
      tier: kind === "interactive_chat" ? "local_first_escalate" : "local_only",
    } satisfies TaskRoutingPolicy,
  ]);
  return Object.fromEntries(entries) as Record<
    HybridTaskKind,
    TaskRoutingPolicy
  >;
}

function expectedStrictInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

function expectedStrictDecimal(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

describe("HybridRoutingMatrix strict numeric threshold parsing [8bfa6475d]", () => {
  afterEach(() => {
    cleanup();
  });

  it("enforces strict integer/decimal parsing and range guards on threshold save, rejecting trailing garbage, floats-in-int, scientific notation, and unsafe integers", () => {
    const onUpdatePolicy = vi.fn();
    const policies = buildPolicies();

    render(
      <HybridRoutingMatrix
        onUpdatePolicy={onUpdatePolicy}
        policies={policies}
      />,
    );

    const toggleSelector =
      '[data-routing-thresholds-toggle="interactive_chat"]';
    const editorSelector =
      '[data-routing-thresholds-editor="interactive_chat"]';

    const ensureExpanded = () => {
      if (!document.querySelector(editorSelector)) {
        const toggle =
          document.querySelector<HTMLButtonElement>(toggleSelector)!;
        fireEvent.click(toggle);
      }
    };

    const latencyArb = fc.oneof(
      fc.integer({ min: 500, max: 60_000 }).map(String),
      fc.constantFrom(
        "499",
        "0",
        "-500",
        "500.5",
        "500.0",
        "1e3",
        "5e2",
        "9007199254740993",
        "0x200",
        "500ms",
        "NaN",
        "Infinity",
        "",
      ),
    );

    const confidenceArb = fc.oneof(
      fc.integer({ min: 0, max: 100 }).map(String),
      fc.double({ min: 0, max: 100, noNaN: true }).map((n) => n.toFixed(2)),
      fc.constantFrom(
        "-0.1",
        "-1",
        "100.01",
        "101",
        "1e2",
        "8e1",
        "80%",
        "1e400",
        "NaN",
        "Infinity",
        "",
        ".5",
        "50.",
      ),
    );

    const toolErrorsArb = fc.oneof(
      fc.integer({ min: 1, max: 20 }).map(String),
      fc.constantFrom(
        "0",
        "-1",
        "1.5",
        "2.0",
        "1e1",
        "9007199254740993",
        "2errs",
        "",
      ),
    );

    fc.assert(
      fc.property(
        latencyArb,
        confidenceArb,
        toolErrorsArb,
        (latencyRaw, confidenceRaw, toolErrorsRaw) => {
          onUpdatePolicy.mockClear();
          ensureExpanded();

          const latencyInput = screen.getByLabelText<HTMLInputElement>(
            translate(m.latencyBudgetLabel),
          );
          const confidenceInput = screen.getByLabelText<HTMLInputElement>(
            translate(m.minConfidenceLabel),
          );
          const toolErrorsInput = screen.getByLabelText<HTMLInputElement>(
            translate(m.maxToolErrorsLabel),
          );

          fireEvent.change(latencyInput, { target: { value: latencyRaw } });
          fireEvent.change(confidenceInput, {
            target: { value: confidenceRaw },
          });
          fireEvent.change(toolErrorsInput, {
            target: { value: toolErrorsRaw },
          });

          // Evaluate oracle against exact string delivered to React state
          const parsedLatency = expectedStrictInteger(latencyInput.value);
          const parsedConfidence = expectedStrictDecimal(confidenceInput.value);
          const parsedToolErrors = expectedStrictInteger(toolErrorsInput.value);

          const latencyValid = parsedLatency !== null && parsedLatency >= 500;
          const confidenceValid =
            parsedConfidence !== null &&
            parsedConfidence >= 0 &&
            parsedConfidence <= 100;
          const toolErrorsValid =
            parsedToolErrors !== null && parsedToolErrors >= 1;

          fireEvent.click(
            screen.getByRole("button", {
              name: translate(m.saveThresholdsAction),
            }),
          );

          if (latencyValid && confidenceValid && toolErrorsValid) {
            expect(onUpdatePolicy).toHaveBeenCalledTimes(1);
            expect(onUpdatePolicy).toHaveBeenCalledWith("interactive_chat", {
              latencyBudgetMs: parsedLatency,
              maxConsecutiveToolErrors: parsedToolErrors,
              minConfidence: Math.round(parsedConfidence) / 100,
            });
            // Editor collapses on successful save
            expect(document.querySelector(editorSelector)).toBeNull();
          } else {
            expect(onUpdatePolicy).not.toHaveBeenCalled();
            expect(document.querySelector(editorSelector)).not.toBeNull();
            expect(
              screen.getByText(translate(m.thresholdsValidationSummary)),
            ).toBeInTheDocument();
            if (!latencyValid) {
              expect(
                screen.getByText(translate(m.latencyBudgetError)),
              ).toBeInTheDocument();
            }
            if (!confidenceValid) {
              expect(
                screen.getByText(translate(m.minConfidenceError)),
              ).toBeInTheDocument();
            }
            if (!toolErrorsValid) {
              expect(
                screen.getByText(translate(m.maxToolErrorsError)),
              ).toBeInTheDocument();
            }
          }
        },
      ),
      { numRuns: 45 },
    );
  });
});

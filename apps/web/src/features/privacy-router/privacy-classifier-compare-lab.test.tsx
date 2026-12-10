import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createPrivacyRouterClient,
  type PrivacyClassifierCompareResponse,
  type PrivacyPolicyState,
} from "./api";
import { PrivacyClassifierCompareLab } from "./privacy-classifier-compare-lab";

afterEach(cleanup);

function makePolicy(
  overrides: Partial<PrivacyPolicyState> = {},
): PrivacyPolicyState {
  return {
    mode: "standard",
    block_categories: ["PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"],
    max_high_risk_before_block: 0,
    local_classifier_enabled: false,
    classifier_engine: "l1_only",
    ...overrides,
  };
}

function makeCompareResponse(): PrivacyClassifierCompareResponse {
  return {
    input_chars: 72,
    classifier_status: {
      active_engine: "l1_only",
      hot_llm_available: true,
      hot_llm_model: "qwen3.5-9b-mlx",
      ner_available: true,
      ner_model: "gliner-multi-pii-v1-onnx",
      ner_backend: "gliner_onnx",
      ner_rss_mb: 224.2,
      ner_endpoint: "http://127.0.0.1:18421",
    },
    diff: {
      l1_baseline_count: 1,
      agreed_count: 1,
      only_hot_llm_count: 1,
      only_dedicated_ner_count: 1,
    },
    tracks: {
      l1_only: {
        engine: "l1_only",
        available: true,
        degraded: false,
        model_id: "deterministic-l1",
        latency_ms: 0.4,
        finding_count: 1,
        entity_counts: { PHONE: 1 },
        spans: [
          {
            start_utf16: 58,
            end_utf16: 69,
            category: "PHONE",
            label: "CN_MOBILE",
            placeholder: "{{PHONE_1}}",
            risk: "medium",
            confidence: 0.99,
            source: "deterministic",
          },
        ],
        masked_text:
          "Ask Lin Wei at Northstar Holdings on Project Helios (call {{PHONE_1}}).",
      },
      hot_llm: {
        engine: "hot_llm",
        available: true,
        degraded: false,
        model_id: "qwen3.5-9b-mlx",
        latency_ms: 482.5,
        finding_count: 3,
        entity_counts: { PERSON: 1, CUSTOM_TERM: 1, PHONE: 1 },
        spans: [
          {
            start_utf16: 4,
            end_utf16: 11,
            category: "PERSON",
            label: "LOCAL_CLASSIFIER_PERSON",
            placeholder: "{{PERSON_1}}",
            risk: "medium",
            confidence: 0.9,
            source: "local_llm",
          },
          {
            start_utf16: 37,
            end_utf16: 51,
            category: "CUSTOM_TERM",
            label: "LOCAL_CLASSIFIER_CUSTOM_TERM",
            placeholder: "{{CUSTOM_TERM_1}}",
            risk: "high",
            confidence: 0.88,
            source: "local_llm",
          },
          {
            start_utf16: 58,
            end_utf16: 69,
            category: "PHONE",
            label: "CN_MOBILE",
            placeholder: "{{PHONE_1}}",
            risk: "medium",
            confidence: 0.99,
            source: "deterministic",
          },
        ],
        masked_text:
          "Ask {{PERSON_1}} at Northstar Holdings on {{CUSTOM_TERM_1}} (call {{PHONE_1}}).",
      },
      dedicated_ner: {
        engine: "dedicated_ner",
        available: true,
        degraded: false,
        model_id: "gliner-multi-pii-v1-onnx",
        latency_ms: 42.1,
        finding_count: 3,
        entity_counts: { PERSON: 1, COMPANY: 1, PHONE: 1 },
        spans: [
          {
            start_utf16: 4,
            end_utf16: 11,
            category: "PERSON",
            label: "NER_PERSON",
            placeholder: "{{PERSON_1}}",
            risk: "medium",
            confidence: 0.95,
            source: "dedicated_ner",
          },
          {
            start_utf16: 15,
            end_utf16: 33,
            category: "COMPANY",
            label: "NER_COMPANY",
            placeholder: "{{COMPANY_1}}",
            risk: "medium",
            confidence: 0.93,
            source: "dedicated_ner",
          },
          {
            start_utf16: 58,
            end_utf16: 69,
            category: "PHONE",
            label: "CN_MOBILE",
            placeholder: "{{PHONE_1}}",
            risk: "medium",
            confidence: 0.99,
            source: "deterministic",
          },
        ],
        masked_text:
          "Ask {{PERSON_1}} at {{COMPANY_1}} on Project Helios (call {{PHONE_1}}).",
      },
      cascade: {
        engine: "cascade",
        available: true,
        degraded: false,
        model_id: "gliner-multi-pii-v1-onnx + qwen3.5-9b-mlx",
        latency_ms: 485.0,
        finding_count: 4,
        entity_counts: { PERSON: 1, COMPANY: 1, CUSTOM_TERM: 1, PHONE: 1 },
        spans: [],
        masked_text:
          "Ask {{PERSON_1}} at {{COMPANY_1}} on {{CUSTOM_TERM_1}} (call {{PHONE_1}}).",
      },
    },
  };
}

describe("PrivacyClassifierCompareLab", () => {
  it("displays engine status, shows sidecar setup hint when offline, and switches active engine", () => {
    const onSelectEngine = vi.fn();
    const onRunCompare = vi.fn();

    render(
      <PrivacyClassifierCompareLab
        classifierStatus={{
          active_engine: "l1_only",
          hot_llm_available: true,
          hot_llm_model: "qwen3.5-9b-mlx",
          ner_available: false,
          ner_endpoint: "http://127.0.0.1:18421",
        }}
        onRunCompare={onRunCompare}
        onSelectEngine={onSelectEngine}
        policy={makePolicy()}
      />,
    );

    expect(screen.getByText("qwen3.5-9b-mlx")).toBeTruthy();
    expect(screen.getByText(/uv run server\.py/)).toBeTruthy();

    const nerOption = document.querySelector<HTMLButtonElement>(
      '[data-classifier-engine-option="dedicated_ner"]',
    );
    expect(nerOption).toBeTruthy();
    fireEvent.click(nerOption!);
    expect(onSelectEngine).toHaveBeenCalledWith("dedicated_ner");
  });

  it("runs side-by-side comparison and renders highlighted spans, masked text, and diff summary", () => {
    const onSelectEngine = vi.fn();
    const onRunCompare = vi.fn();
    const sample =
      "Ask Lin Wei at Northstar Holdings on Project Helios (call 13800138000).";

    const { rerender } = render(
      <PrivacyClassifierCompareLab
        onRunCompare={onRunCompare}
        onSelectEngine={onSelectEngine}
        policy={makePolicy()}
      />,
    );

    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: sample } });
    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-privacy-compare-run="true"]',
      )!,
    );
    expect(onRunCompare).toHaveBeenCalledWith(sample);

    rerender(
      <PrivacyClassifierCompareLab
        compareResult={makeCompareResponse()}
        onRunCompare={onRunCompare}
        onSelectEngine={onSelectEngine}
        policy={makePolicy()}
      />,
    );

    expect(
      document.querySelector('[data-compare-track="hot_llm"]'),
    ).toBeTruthy();
    expect(
      document.querySelector('[data-compare-track="dedicated_ner"]'),
    ).toBeTruthy();
    expect(
      document.querySelector('[data-compare-masked="hot_llm"]')?.textContent,
    ).toContain("{{CUSTOM_TERM_1}}");
    expect(
      document.querySelector('[data-compare-masked="dedicated_ner"]')
        ?.textContent,
    ).toContain("{{COMPANY_1}}");

    // Highlighted spans use Town semantic status ring tokens, not raw palette rings.
    const nerHighlight = document.querySelector(
      '[data-compare-highlighted="dedicated_ner"] mark',
    );
    expect(nerHighlight).not.toBeNull();
    expect(nerHighlight!.className).toContain(
      "ring-(--app-status-warning-border)",
    );
    expect(nerHighlight!.className).not.toContain("ring-amber-");

    // Clicking "Use this engine" on the Dedicated NER card selects dedicated_ner.
    const nerTrack = document.querySelector(
      '[data-compare-track="dedicated_ner"]',
    )!;
    const useButton = nerTrack.querySelector("button");
    expect(useButton).toBeTruthy();
    fireEvent.click(useButton!);
    expect(onSelectEngine).toHaveBeenCalledWith("dedicated_ner");
  });

  it("createPrivacyRouterClient posts text to /privacy-router/compare", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(makeCompareResponse()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const client = createPrivacyRouterClient({
      tenantId: "t1",
      computerId: "c1",
      baseUrl: "http://127.0.0.1:4100",
      fetchImpl: mockFetch,
    });

    const result = await client.compareClassifiers?.("hello world");
    expect(result?.diff.agreed_count).toBe(1);
    expect(mockFetch).toHaveBeenCalledWith(
      "http://127.0.0.1:4100/v0/tenants/t1/local-computers/c1/privacy-router/compare",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ text: "hello world" }),
      }),
    );
  });

  it("renders the Smart Hybrid cloud partner Select with crisp borders and updates partner on selection", async () => {
    const onUpdateHybridEscalation = vi.fn();

    render(
      <PrivacyClassifierCompareLab
        onRunCompare={vi.fn()}
        onSelectEngine={vi.fn()}
        onUpdateHybridEscalation={onUpdateHybridEscalation}
        policy={makePolicy({
          hybrid_escalation: {
            enabled: true,
            cloud_partner_runtime: "claude",
            cloud_partner_model: "",
            auto_escalate_complex: true,
            silent_level1: true,
          },
        })}
      />,
    );

    const partnerSelect = screen.getByRole("combobox", {
      name: "Select cloud partner runtime for Smart Hybrid escalation",
    });
    expect(partnerSelect).toHaveClass(
      "border",
      "border-border",
      "bg-background",
    );

    fireEvent.click(partnerSelect);
    fireEvent.click(
      await waitFor(() => screen.getByRole("option", { name: "Codex" })),
    );
    expect(onUpdateHybridEscalation).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        cloud_partner_runtime: "codex",
      }),
    );
  });
});

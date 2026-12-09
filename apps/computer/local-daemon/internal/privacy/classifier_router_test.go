package privacy

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestDedicatedNERClientRejectsNonLoopbackAndMapsUnicodeOffsets(t *testing.T) {
	t.Parallel()

	if _, err := NewDedicatedNERClient(DedicatedNERConfig{
		BaseURL: "https://ner.example.com",
	}); err == nil {
		t.Fatalf("expected non-loopback NER endpoint to be rejected")
	}

	// Include multi-byte UTF-8 characters (via escapes to keep repo ASCII/English-only)
	// before the entity to verify rune-to-byte offset alignment.
	cjkPrefix := "\u5ba2\u6237 " // two CJK characters + space = 3 runes, 7 UTF-8 bytes
	text := cjkPrefix + "Dr. Lin Wei at Starlight Holdings"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ready":    true,
				"model_id": "gliner-multi-pii-v1",
				"backend":  "gliner_onnx",
				"rss_mb":   295.4,
			})
		case "/v1/detect":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"model_id":   "gliner-multi-pii-v1",
				"runtime_ms": 28.4,
				"entities": []map[string]any{
					{
						"text":       "Dr. Lin Wei",
						"start_rune": 3,
						"end_rune":   14,
						"category":   "PERSON",
						"label":      "GLINER_PERSON",
						"risk":       "medium",
						"confidence": 0.93,
					},
					{
						"text":       "Starlight Holdings",
						"start_rune": 18,
						"end_rune":   36,
						"category":   "COMPANY",
						"label":      "GLINER_COMPANY",
						"risk":       "medium",
						"confidence": 0.89,
					},
					{
						// Below threshold -> must be dropped.
						"text":       "at",
						"start_rune": 15,
						"end_rune":   17,
						"category":   "CUSTOM_TERM",
						"risk":       "low",
						"confidence": 0.20,
					},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client, err := NewDedicatedNERClient(DedicatedNERConfig{
		BaseURL:   srv.URL,
		Threshold: 0.45,
		Timeout:   time.Second,
	})
	if err != nil {
		t.Fatalf("NewDedicatedNERClient: %v", err)
	}

	health, err := client.Health(context.Background())
	if err != nil {
		t.Fatalf("Health: %v", err)
	}
	if !health.Ready || health.ModelID != "gliner-multi-pii-v1" || health.RSSMB < 290 {
		t.Fatalf("unexpected NER health: %+v", health)
	}

	findings, err := client.Classify(context.Background(), text)
	if err != nil {
		t.Fatalf("Classify: %v", err)
	}
	if len(findings) != 2 {
		t.Fatalf("expected 2 findings, got %+v", findings)
	}
	if findings[0].Value != "Dr. Lin Wei" || text[findings[0].Start:findings[0].End] != "Dr. Lin Wei" || findings[0].Source != SourceDedicatedNER {
		t.Fatalf("unexpected first finding byte span: %+v (slice=%q)", findings[0], text[findings[0].Start:findings[0].End])
	}
	if findings[1].Value != "Starlight Holdings" || text[findings[1].Start:findings[1].End] != "Starlight Holdings" {
		t.Fatalf("unexpected second finding byte span: %+v", findings[1])
	}
}

type funcClassifier func(ctx context.Context, text string) ([]Finding, error)

func (f funcClassifier) Classify(ctx context.Context, text string) ([]Finding, error) {
	return f(ctx, text)
}

func TestDualClassifierModesAndCompareEngines(t *testing.T) {
	t.Parallel()

	text := "Email alice@acme.internal about Dr. Maya Lin and Northstar Corp under NDA clause 4.2"
	findRange := func(sub string) (int, int) {
		idx := strings.Index(text, sub)
		if idx < 0 {
			t.Fatalf("substring %q not found", sub)
		}
		return idx, idx + len(sub)
	}

	mayaStart, mayaEnd := findRange("Dr. Maya Lin")
	corpStart, corpEnd := findRange("Northstar Corp")
	ndaStart, ndaEnd := findRange("NDA clause 4.2")

	hotLLM := funcClassifier(func(_ context.Context, _ string) ([]Finding, error) {
		return []Finding{
			{Start: mayaStart, End: mayaEnd, Category: CategoryPerson, Label: "LLM_PERSON", Value: "Dr. Maya Lin", Risk: RiskMedium, Confidence: 0.91, Source: SourceLocalClassifier},
			{Start: ndaStart, End: ndaEnd, Category: CategoryContract, Label: "LLM_CONTRACT", Value: "NDA clause 4.2", Risk: RiskCritical, Confidence: 0.87, Source: SourceLocalClassifier},
		}, nil
	})
	dedicatedNER := funcClassifier(func(_ context.Context, _ string) ([]Finding, error) {
		return []Finding{
			{Start: mayaStart, End: mayaEnd, Category: CategoryPerson, Label: "NER_PERSON", Value: "Dr. Maya Lin", Risk: RiskMedium, Confidence: 0.95, Source: SourceDedicatedNER},
			{Start: corpStart, End: corpEnd, Category: CategoryCompany, Label: "NER_COMPANY", Value: "Northstar Corp", Risk: RiskMedium, Confidence: 0.92, Source: SourceDedicatedNER},
		}, nil
	})

	// Test DualClassifier routing across all 4 modes.
	dual := NewDualClassifier(ClassifierEngineL1Only, hotLLM, dedicatedNER)
	if got, err := dual.Classify(context.Background(), text); err != nil || len(got) != 0 {
		t.Fatalf("l1_only: got (%+v, %v), want empty", got, err)
	}

	dual.SetEngine(ClassifierEngineHotLLM)
	if got, err := dual.Classify(context.Background(), text); err != nil || len(got) != 2 {
		t.Fatalf("hot_llm: got %d findings (%v), want 2", len(got), err)
	}

	dual.SetEngine(ClassifierEngineDedicatedNER)
	if got, err := dual.Classify(context.Background(), text); err != nil || len(got) != 2 {
		t.Fatalf("dedicated_ner: got %d findings (%v), want 2", len(got), err)
	}

	dual.SetEngine(ClassifierEngineCascade)
	if got, err := dual.Classify(context.Background(), text); err != nil || len(got) != 4 {
		t.Fatalf("cascade raw merge: got %d findings (%v), want 4 before dedup", len(got), err)
	}

	// CompareEngines produces all 4 tracks with accurate UTF-16 offsets, masked previews, and diff stats.
	base := NewHybridDetector(DetectorConfig{EnableHighEntropy: true})
	report := CompareEngines(
		context.Background(),
		base,
		hotLLM,
		CompareEngineMeta{Available: true, ModelID: "qwen3-4b"},
		dedicatedNER,
		CompareEngineMeta{Available: true, ModelID: "gliner-multi-pii-v1"},
		text,
	)

	if report.Tracks[ClassifierEngineL1Only].FindingCount != 1 {
		t.Fatalf("l1 track findings = %d, want 1 (email)", report.Tracks[ClassifierEngineL1Only].FindingCount)
	}
	if report.Tracks[ClassifierEngineHotLLM].FindingCount != 3 {
		t.Fatalf("hot_llm track findings = %d, want 3", report.Tracks[ClassifierEngineHotLLM].FindingCount)
	}
	if report.Tracks[ClassifierEngineDedicatedNER].FindingCount != 3 {
		t.Fatalf("dedicated_ner track findings = %d, want 3", report.Tracks[ClassifierEngineDedicatedNER].FindingCount)
	}
	if report.Tracks[ClassifierEngineCascade].FindingCount != 4 {
		t.Fatalf("cascade track findings = %d, want 4", report.Tracks[ClassifierEngineCascade].FindingCount)
	}
	if report.Diff.L1BaselineCount != 1 || report.Diff.AgreedCount != 1 || report.Diff.OnlyHotLLMCount != 1 || report.Diff.OnlyDedicatedNERCount != 1 {
		t.Fatalf("unexpected diff summary: %+v", report.Diff)
	}
	if !strings.Contains(report.Tracks[ClassifierEngineCascade].MaskedText, "{{EMAIL_1}}") ||
		!strings.Contains(report.Tracks[ClassifierEngineCascade].MaskedText, "{{PERSON_1}}") ||
		!strings.Contains(report.Tracks[ClassifierEngineCascade].MaskedText, "{{COMPANY_1}}") ||
		!strings.Contains(report.Tracks[ClassifierEngineCascade].MaskedText, "{{CONTRACT_1}}") {
		t.Fatalf("unexpected cascade masked text: %q", report.Tracks[ClassifierEngineCascade].MaskedText)
	}
}

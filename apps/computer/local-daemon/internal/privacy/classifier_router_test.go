package privacy

import (
	"context"
	"strings"
	"testing"
)

type funcClassifier func(ctx context.Context, text string) ([]Finding, error)

func (f funcClassifier) Classify(ctx context.Context, text string) ([]Finding, error) {
	return f(ctx, text)
}

func TestNormalizeAndParseClassifierEngineBackwardCompatibility(t *testing.T) {
	t.Parallel()

	if !ValidClassifierEngine("l1_only") || !ValidClassifierEngine("hot_llm") {
		t.Fatal("expected l1_only and hot_llm to be valid classifier engines")
	}
	if ValidClassifierEngine("dedicated_ner") || ValidClassifierEngine("cascade") || ValidClassifierEngine("unknown") {
		t.Fatal("expected legacy and unknown classifier engines to not be valid canonical engines")
	}

	cases := []struct {
		raw      string
		fallback bool
		want     ClassifierEngine
		parseOK  bool
	}{
		{raw: "l1_only", fallback: true, want: ClassifierEngineL1Only, parseOK: true},
		{raw: "hot_llm", fallback: false, want: ClassifierEngineHotLLM, parseOK: true},
		{raw: "dedicated_ner", fallback: false, want: ClassifierEngineHotLLM, parseOK: true},
		{raw: "cascade", fallback: false, want: ClassifierEngineHotLLM, parseOK: true},
		{raw: "", fallback: true, want: ClassifierEngineHotLLM, parseOK: false},
		{raw: "", fallback: false, want: ClassifierEngineL1Only, parseOK: false},
		{raw: "cloud_gpt", fallback: false, want: ClassifierEngineL1Only, parseOK: false},
	}

	for _, tc := range cases {
		got := NormalizeClassifierEngine(tc.raw, tc.fallback)
		if got != tc.want {
			t.Fatalf("NormalizeClassifierEngine(%q, %v) = %q, want %q", tc.raw, tc.fallback, got, tc.want)
		}
		parsed, ok := ParseClassifierEngine(tc.raw)
		if ok != tc.parseOK {
			t.Fatalf("ParseClassifierEngine(%q) ok = %v, want %v", tc.raw, ok, tc.parseOK)
		}
		if ok && parsed != tc.want {
			t.Fatalf("ParseClassifierEngine(%q) = %q, want %q", tc.raw, parsed, tc.want)
		}
	}
}

func TestClassifierRouterModesAndCompareEngines(t *testing.T) {
	t.Parallel()

	text := "Email alice@acme.internal about Dr. Maya Lin under NDA clause 4.2"
	findRange := func(sub string) (int, int) {
		idx := strings.Index(text, sub)
		if idx < 0 {
			t.Fatalf("substring %q not found", sub)
		}
		return idx, idx + len(sub)
	}

	mayaStart, mayaEnd := findRange("Dr. Maya Lin")
	ndaStart, ndaEnd := findRange("NDA clause 4.2")

	hotLLM := funcClassifier(func(_ context.Context, _ string) ([]Finding, error) {
		return []Finding{
			{Start: mayaStart, End: mayaEnd, Category: CategoryPerson, Label: "LLM_PERSON", Value: "Dr. Maya Lin", Risk: RiskMedium, Confidence: 0.91, Source: SourceLocalClassifier},
			{Start: ndaStart, End: ndaEnd, Category: CategoryContract, Label: "LLM_CONTRACT", Value: "NDA clause 4.2", Risk: RiskCritical, Confidence: 0.87, Source: SourceLocalClassifier},
		}, nil
	})

	// Test ClassifierRouter routing across l1_only and hot_llm modes.
	router := NewClassifierRouter(ClassifierEngineL1Only, hotLLM)
	if got, err := router.Classify(context.Background(), text); err != nil || len(got) != 0 {
		t.Fatalf("l1_only: got (%+v, %v), want empty", got, err)
	}

	router.SetEngine(ClassifierEngineHotLLM)
	if got, err := router.Classify(context.Background(), text); err != nil || len(got) != 2 {
		t.Fatalf("hot_llm: got %d findings (%v), want 2", len(got), err)
	}

	// Unavailable hot LLM gracefully degrades to empty without error.
	unavailRouter := NewClassifierRouter(ClassifierEngineHotLLM, funcClassifier(func(context.Context, string) ([]Finding, error) {
		return nil, ErrClassifierUnavailable
	}))
	if got, err := unavailRouter.Classify(context.Background(), text); err != nil || len(got) != 0 {
		t.Fatalf("unavailable hot_llm: got (%+v, %v), want (nil, nil)", got, err)
	}

	// CompareEngines produces strictly l1_only and hot_llm tracks with accurate UTF-16 offsets, masked previews, and diff stats.
	base := NewHybridDetector(DetectorConfig{EnableHighEntropy: true})
	report := CompareEngines(
		context.Background(),
		base,
		hotLLM,
		CompareEngineMeta{Available: true, ModelID: "qwen3-4b"},
		text,
	)

	if len(report.Tracks) != 2 {
		t.Fatalf("expected strictly 2 compare tracks, got %d (%+v)", len(report.Tracks), report.Tracks)
	}
	if report.Tracks[ClassifierEngineL1Only].FindingCount != 1 {
		t.Fatalf("l1 track findings = %d, want 1 (email)", report.Tracks[ClassifierEngineL1Only].FindingCount)
	}
	if report.Tracks[ClassifierEngineHotLLM].FindingCount != 3 {
		t.Fatalf("hot_llm track findings = %d, want 3", report.Tracks[ClassifierEngineHotLLM].FindingCount)
	}
	if report.Diff.L1BaselineCount != 1 || report.Diff.HotLLMCount != 3 || report.Diff.OnlyHotLLMCount != 2 {
		t.Fatalf("unexpected diff summary: %+v", report.Diff)
	}
	if !strings.Contains(report.Tracks[ClassifierEngineHotLLM].MaskedText, "{{EMAIL_1}}") ||
		!strings.Contains(report.Tracks[ClassifierEngineHotLLM].MaskedText, "{{PERSON_1}}") ||
		!strings.Contains(report.Tracks[ClassifierEngineHotLLM].MaskedText, "{{CONTRACT_1}}") {
		t.Fatalf("unexpected hot_llm masked text: %q", report.Tracks[ClassifierEngineHotLLM].MaskedText)
	}
}

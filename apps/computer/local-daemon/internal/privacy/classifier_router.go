package privacy

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

// ErrClassifierUnavailable signals that a classifier engine is currently not loaded/running
// (distinct from an active runtime error) so CompareEngines can display an honest status.
var ErrClassifierUnavailable = errors.New("privacy classifier engine unavailable")

// ClassifierRouter gates L2 Hot Local LLM privacy classification according to
// the active ClassifierEngine mode (l1_only vs hot_llm).
type ClassifierRouter struct {
	mu     sync.RWMutex
	engine ClassifierEngine
	hotLLM LocalClassifier
}

// NewClassifierRouter builds a thread-safe ClassifierRouter.
func NewClassifierRouter(engine ClassifierEngine, hotLLM LocalClassifier) *ClassifierRouter {
	if parsed, ok := ParseClassifierEngine(string(engine)); ok {
		engine = parsed
	} else {
		engine = ClassifierEngineL1Only
	}
	return &ClassifierRouter{
		engine: engine,
		hotLLM: hotLLM,
	}
}

// SetEngine atomically updates the active ClassifierEngine selection.
func (r *ClassifierRouter) SetEngine(engine ClassifierEngine) {
	if parsed, ok := ParseClassifierEngine(string(engine)); ok {
		engine = parsed
	} else {
		engine = ClassifierEngineL1Only
	}
	r.mu.Lock()
	r.engine = engine
	r.mu.Unlock()
}

// Engine returns the currently configured ClassifierEngine.
func (r *ClassifierRouter) Engine() ClassifierEngine {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.engine
}

// SetHotLLM updates the hot local LLM classifier implementation.
func (r *ClassifierRouter) SetHotLLM(c LocalClassifier) {
	r.mu.Lock()
	r.hotLLM = c
	r.mu.Unlock()
}

// Classify implements LocalClassifier according to the active ClassifierEngine.
func (r *ClassifierRouter) Classify(ctx context.Context, text string) ([]Finding, error) {
	if r == nil || text == "" {
		return nil, nil
	}
	r.mu.RLock()
	engine := r.engine
	hotLLM := r.hotLLM
	r.mu.RUnlock()

	if engine != ClassifierEngineHotLLM || hotLLM == nil {
		return nil, nil
	}
	findings, err := hotLLM.Classify(ctx, text)
	if errors.Is(err, ErrClassifierUnavailable) {
		return nil, nil
	}
	return findings, err
}

// CompareSpan describes one detected span in a side-by-side privacy comparison run.
// Offsets are UTF-16 code-unit indices so JavaScript/React UIs can slice strings directly.
type CompareSpan struct {
	StartUTF16  int             `json:"start_utf16"`
	EndUTF16    int             `json:"end_utf16"`
	Category    EntityCategory  `json:"category"`
	Label       string          `json:"label"`
	Placeholder string          `json:"placeholder"`
	Risk        RiskLevel       `json:"risk"`
	Confidence  float64         `json:"confidence"`
	Source      DetectionSource `json:"source"`
}

// EngineCompareTrack summarizes one engine configuration's result during a comparison run.
type EngineCompareTrack struct {
	Engine       ClassifierEngine `json:"engine"`
	Available    bool             `json:"available"`
	Degraded     bool             `json:"degraded"`
	ModelID      string           `json:"model_id,omitempty"`
	Detail       string           `json:"detail,omitempty"`
	LatencyMs    float64          `json:"latency_ms"`
	FindingCount int              `json:"finding_count"`
	EntityCounts map[string]int   `json:"entity_counts"`
	Spans        []CompareSpan    `json:"spans"`
	MaskedText   string           `json:"masked_text"`
}

// CompareDiffSummary quantifies what the Hot Local LLM catches beyond the L1 deterministic baseline.
type CompareDiffSummary struct {
	L1BaselineCount int `json:"l1_baseline_count"`
	HotLLMCount     int `json:"hot_llm_count"`
	OnlyHotLLMCount int `json:"only_hot_llm_count"`
}

// ClassifierCompareReport is the side-by-side dry-run output comparing L1 deterministic
// rules against L1 + Hot Local LLM. It lives strictly in memory for the single request
// and is never written to logs or disk.
type ClassifierCompareReport struct {
	InputChars int                                     `json:"input_chars"`
	Tracks     map[ClassifierEngine]EngineCompareTrack `json:"tracks"`
	Diff       CompareDiffSummary                      `json:"diff"`
}

// CompareEngineMeta supplies optional display metadata (model ID / status detail) for a track.
type CompareEngineMeta struct {
	Available bool
	ModelID   string
	Detail    string
}

// CompareEngines runs L1 and L1+HotLLM in parallel on text without mutating any live
// session vault or persisting any raw input.
func CompareEngines(
	ctx context.Context,
	baseDetector *HybridDetector,
	hotLLM LocalClassifier,
	hotMeta CompareEngineMeta,
	text string,
) ClassifierCompareReport {
	var glossary []GlossaryEntry
	enableEntropy := true
	if baseDetector != nil {
		glossary = baseDetector.Glossary()
	}

	var (
		wg          sync.WaitGroup
		llmFindings []Finding
		llmErr      error
		llmMs       float64
	)
	if hotLLM != nil && hotMeta.Available {
		wg.Add(1)
		go func() {
			defer wg.Done()
			start := time.Now()
			llmFindings, llmErr = hotLLM.Classify(ctx, text)
			llmMs = float64(time.Since(start).Microseconds()) / 1000.0
		}()
	}

	l1Detector := NewHybridDetector(DetectorConfig{
		Glossary:          glossary,
		EnableHighEntropy: enableEntropy,
	})
	l1Start := time.Now()
	l1Res := l1Detector.Detect(ctx, text)
	l1Ms := float64(time.Since(l1Start).Microseconds()) / 1000.0
	l1Track := buildCompareTrack(ClassifierEngineL1Only, text, l1Res.Findings, l1Ms, CompareEngineMeta{
		Available: true,
		ModelID:   "deterministic-l1",
	}, false)

	wg.Wait()

	excluded := placeholderRanges(text)
	filterExcluded := func(raw []Finding) []Finding {
		out := make([]Finding, 0, len(raw))
		for _, f := range raw {
			if overlapsRange(f.Start, f.End, excluded) {
				continue
			}
			out = append(out, f)
		}
		return out
	}

	llmAvailable := hotLLM != nil && hotMeta.Available && !errors.Is(llmErr, ErrClassifierUnavailable)
	llmDegraded := llmErr != nil && !errors.Is(llmErr, ErrClassifierUnavailable)
	llmMetaOut := hotMeta
	llmMetaOut.Available = llmAvailable
	if llmDegraded {
		llmMetaOut.Detail = llmErr.Error()
	}
	llmRaw := append([]Finding(nil), l1Res.Findings...)
	llmRaw = append(llmRaw, llmFindings...)
	llmMerged := normalizeSpans(filterExcluded(llmRaw), len(text))
	llmTrack := buildCompareTrack(ClassifierEngineHotLLM, text, llmMerged, l1Ms+llmMs, llmMetaOut, llmDegraded)

	diff := computeL2Diff(l1Res.Findings, llmMerged)

	return ClassifierCompareReport{
		InputChars: utf8.RuneCountInString(text),
		Tracks: map[ClassifierEngine]EngineCompareTrack{
			ClassifierEngineL1Only: l1Track,
			ClassifierEngineHotLLM: llmTrack,
		},
		Diff: diff,
	}
}

func buildCompareTrack(
	engine ClassifierEngine,
	text string,
	findings []Finding,
	latencyMs float64,
	meta CompareEngineMeta,
	degraded bool,
) EngineCompareTrack {
	tempVault := NewVault(VaultConfig{})
	maskedText, _ := tempVault.Pseudonymize("compare", text, findings)
	counts := make(map[string]int)
	spans := make([]CompareSpan, 0, len(findings))

	byteToUTF16 := buildByteToUTF16Map(text)
	for _, f := range findings {
		if f.Start < 0 || f.End > len(text) || f.Start >= f.End {
			continue
		}
		counts[string(f.Category)]++
		placeholder := tempVault.GetOrCreatePlaceholder("compare", f.Category, text[f.Start:f.End])
		spans = append(spans, CompareSpan{
			StartUTF16:  byteToUTF16[f.Start],
			EndUTF16:    byteToUTF16[f.End],
			Category:    f.Category,
			Label:       f.Label,
			Placeholder: placeholder,
			Risk:        f.Risk,
			Confidence:  f.Confidence,
			Source:      f.Source,
		})
	}
	return EngineCompareTrack{
		Engine:       engine,
		Available:    meta.Available,
		Degraded:     degraded,
		ModelID:      meta.ModelID,
		Detail:       meta.Detail,
		LatencyMs:    roundTwoDecimals(latencyMs),
		FindingCount: len(spans),
		EntityCounts: counts,
		Spans:        spans,
		MaskedText:   maskedText,
	}
}

func buildByteToUTF16Map(s string) []int {
	m := make([]int, len(s)+1)
	utf16Pos := 0
	for byteIdx, r := range s {
		m[byteIdx] = utf16Pos
		utf16Pos += utf16.RuneLen(r)
	}
	m[len(s)] = utf16Pos
	return m
}

func roundTwoDecimals(v float64) float64 {
	return float64(int(v*100+0.5)) / 100.0
}

func computeL2Diff(l1, llmAll []Finding) CompareDiffSummary {
	spanKey := func(f Finding) string {
		return fmt.Sprintf("%d:%d", f.Start, f.End)
	}
	l1Set := make(map[string]struct{}, len(l1))
	for _, f := range l1 {
		l1Set[spanKey(f)] = struct{}{}
	}
	onlyLLM := 0
	for _, f := range llmAll {
		if _, inL1 := l1Set[spanKey(f)]; !inL1 {
			onlyLLM++
		}
	}
	return CompareDiffSummary{
		L1BaselineCount: len(l1),
		HotLLMCount:     len(llmAll),
		OnlyHotLLMCount: onlyLLM,
	}
}

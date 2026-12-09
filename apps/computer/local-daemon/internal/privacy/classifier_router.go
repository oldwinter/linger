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

// DualClassifier routes L2 privacy classification across Hot Local LLM and
// Dedicated Lightweight ONNX NER engines according to the active ClassifierEngine mode.
type DualClassifier struct {
	mu           sync.RWMutex
	engine       ClassifierEngine
	hotLLM       LocalClassifier
	dedicatedNER LocalClassifier
}

// NewDualClassifier builds a thread-safe DualClassifier.
func NewDualClassifier(engine ClassifierEngine, hotLLM, dedicatedNER LocalClassifier) *DualClassifier {
	if !ValidClassifierEngine(string(engine)) {
		engine = ClassifierEngineL1Only
	}
	return &DualClassifier{
		engine:       engine,
		hotLLM:       hotLLM,
		dedicatedNER: dedicatedNER,
	}
}

// SetEngine atomically updates the active ClassifierEngine selection.
func (d *DualClassifier) SetEngine(engine ClassifierEngine) {
	if !ValidClassifierEngine(string(engine)) {
		engine = ClassifierEngineL1Only
	}
	d.mu.Lock()
	d.engine = engine
	d.mu.Unlock()
}

// Engine returns the currently configured ClassifierEngine.
func (d *DualClassifier) Engine() ClassifierEngine {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.engine
}

// SetHotLLM updates the hot local LLM classifier implementation.
func (d *DualClassifier) SetHotLLM(c LocalClassifier) {
	d.mu.Lock()
	d.hotLLM = c
	d.mu.Unlock()
}

// SetDedicatedNER updates the dedicated lightweight ONNX NER classifier implementation.
func (d *DualClassifier) SetDedicatedNER(c LocalClassifier) {
	d.mu.Lock()
	d.dedicatedNER = c
	d.mu.Unlock()
}

// Classify implements LocalClassifier according to the active ClassifierEngine.
func (d *DualClassifier) Classify(ctx context.Context, text string) ([]Finding, error) {
	if d == nil || text == "" {
		return nil, nil
	}
	d.mu.RLock()
	engine := d.engine
	hotLLM := d.hotLLM
	dedicatedNER := d.dedicatedNER
	d.mu.RUnlock()

	switch engine {
	case ClassifierEngineL1Only:
		return nil, nil
	case ClassifierEngineHotLLM:
		if hotLLM == nil {
			return nil, nil
		}
		findings, err := hotLLM.Classify(ctx, text)
		if errors.Is(err, ErrClassifierUnavailable) {
			return nil, nil
		}
		return findings, err
	case ClassifierEngineDedicatedNER:
		if dedicatedNER == nil {
			return nil, nil
		}
		findings, err := dedicatedNER.Classify(ctx, text)
		if errors.Is(err, ErrClassifierUnavailable) {
			return nil, nil
		}
		return findings, err
	case ClassifierEngineCascade:
		var (
			wg          sync.WaitGroup
			nerFindings []Finding
			nerErr      error
			llmFindings []Finding
			llmErr      error
		)
		if dedicatedNER != nil {
			wg.Add(1)
			go func() {
				defer wg.Done()
				nerFindings, nerErr = dedicatedNER.Classify(ctx, text)
			}()
		}
		if hotLLM != nil {
			wg.Add(1)
			go func() {
				defer wg.Done()
				llmFindings, llmErr = hotLLM.Classify(ctx, text)
			}()
		}
		wg.Wait()

		merged := make([]Finding, 0, len(nerFindings)+len(llmFindings))
		merged = append(merged, nerFindings...)
		merged = append(merged, llmFindings...)

		// Only treat real transport/inference errors as degradation; "unavailable" is an
		// expected graceful skip (e.g. no hot LLM currently loaded).
		if nerErr != nil && !errors.Is(nerErr, ErrClassifierUnavailable) &&
			llmErr != nil && !errors.Is(llmErr, ErrClassifierUnavailable) {
			return merged, fmt.Errorf("cascade classifiers failed: ner=%w; llm=%w", nerErr, llmErr)
		}
		if len(merged) == 0 {
			if nerErr != nil && !errors.Is(nerErr, ErrClassifierUnavailable) {
				return nil, nerErr
			}
			if llmErr != nil && !errors.Is(llmErr, ErrClassifierUnavailable) {
				return nil, llmErr
			}
		}
		return merged, nil
	default:
		return nil, nil
	}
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

// CompareDiffSummary quantifies overlap and disagreement between Hot LLM and Dedicated NER.
type CompareDiffSummary struct {
	AgreedCount           int `json:"agreed_count"`
	OnlyHotLLMCount       int `json:"only_hot_llm_count"`
	OnlyDedicatedNERCount int `json:"only_dedicated_ner_count"`
	L1BaselineCount       int `json:"l1_baseline_count"`
}

// ClassifierCompareReport is the complete side-by-side dry-run output for the Comparison Lab.
// It lives strictly in memory for the single request and is never written to logs or disk.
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

// CompareEngines runs L1, L1+HotLLM, L1+DedicatedNER, and Cascade in parallel on text
// without mutating any live session vault or persisting any raw input.
func CompareEngines(
	ctx context.Context,
	baseDetector *HybridDetector,
	hotLLM LocalClassifier,
	hotMeta CompareEngineMeta,
	dedicatedNER LocalClassifier,
	nerMeta CompareEngineMeta,
	text string,
) ClassifierCompareReport {
	var glossary []GlossaryEntry
	enableEntropy := true
	if baseDetector != nil {
		glossary = baseDetector.Glossary()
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

	var (
		wg          sync.WaitGroup
		llmFindings []Finding
		llmErr      error
		llmMs       float64
		nerFindings []Finding
		nerErr      error
		nerMs       float64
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

	if dedicatedNER != nil && nerMeta.Available {
		wg.Add(1)
		go func() {
			defer wg.Done()
			start := time.Now()
			nerFindings, nerErr = dedicatedNER.Classify(ctx, text)
			nerMs = float64(time.Since(start).Microseconds()) / 1000.0
		}()
	}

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
	llmMerged := normalizeSpans(filterExcluded(append(append([]Finding(nil), l1Res.Findings...), llmFindings...)), len(text))
	llmTrack := buildCompareTrack(ClassifierEngineHotLLM, text, llmMerged, l1Ms+llmMs, llmMetaOut, llmDegraded)

	nerAvailable := dedicatedNER != nil && nerMeta.Available && !errors.Is(nerErr, ErrClassifierUnavailable)
	nerDegraded := nerErr != nil && !errors.Is(nerErr, ErrClassifierUnavailable)
	nerMetaOut := nerMeta
	nerMetaOut.Available = nerAvailable
	if nerDegraded {
		nerMetaOut.Detail = nerErr.Error()
	}
	nerMerged := normalizeSpans(filterExcluded(append(append([]Finding(nil), l1Res.Findings...), nerFindings...)), len(text))
	nerTrack := buildCompareTrack(ClassifierEngineDedicatedNER, text, nerMerged, l1Ms+nerMs, nerMetaOut, nerDegraded)

	cascadeRaw := append([]Finding(nil), l1Res.Findings...)
	cascadeRaw = append(cascadeRaw, nerFindings...)
	cascadeRaw = append(cascadeRaw, llmFindings...)
	cascadeMerged := normalizeSpans(filterExcluded(cascadeRaw), len(text))
	cascadeLatency := l1Ms + max(llmMs, nerMs)
	cascadeTrack := buildCompareTrack(ClassifierEngineCascade, text, cascadeMerged, cascadeLatency, CompareEngineMeta{
		Available: llmAvailable || nerAvailable,
		ModelID:   combineModelIDs(nerMetaOut.ModelID, llmMetaOut.ModelID),
	}, llmDegraded && nerDegraded)

	diff := computeL2Diff(l1Res.Findings, llmMerged, nerMerged)

	return ClassifierCompareReport{
		InputChars: utf8.RuneCountInString(text),
		Tracks: map[ClassifierEngine]EngineCompareTrack{
			ClassifierEngineL1Only:       l1Track,
			ClassifierEngineHotLLM:       llmTrack,
			ClassifierEngineDedicatedNER: nerTrack,
			ClassifierEngineCascade:      cascadeTrack,
		},
		Diff: diff,
	}
}

func combineModelIDs(a, b string) string {
	switch {
	case a != "" && b != "":
		return a + " + " + b
	case a != "":
		return a
	default:
		return b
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

func computeL2Diff(l1, llmAll, nerAll []Finding) CompareDiffSummary {
	spanKey := func(f Finding) string {
		return fmt.Sprintf("%d:%d", f.Start, f.End)
	}
	l1Set := make(map[string]struct{}, len(l1))
	for _, f := range l1 {
		l1Set[spanKey(f)] = struct{}{}
	}
	llmExtra := make(map[string]struct{})
	for _, f := range llmAll {
		k := spanKey(f)
		if _, inL1 := l1Set[k]; !inL1 {
			llmExtra[k] = struct{}{}
		}
	}
	nerExtra := make(map[string]struct{})
	for _, f := range nerAll {
		k := spanKey(f)
		if _, inL1 := l1Set[k]; !inL1 {
			nerExtra[k] = struct{}{}
		}
	}
	agreed := 0
	onlyLLM := 0
	for k := range llmExtra {
		if _, ok := nerExtra[k]; ok {
			agreed++
		} else {
			onlyLLM++
		}
	}
	onlyNER := 0
	for k := range nerExtra {
		if _, ok := llmExtra[k]; !ok {
			onlyNER++
		}
	}
	return CompareDiffSummary{
		AgreedCount:           agreed,
		OnlyHotLLMCount:       onlyLLM,
		OnlyDedicatedNERCount: onlyNER,
		L1BaselineCount:       len(l1),
	}
}

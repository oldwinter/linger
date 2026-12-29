package edgemodel

import (
	"context"
	"hash/fnv"
	"math"
	"strings"
	"time"
	"unicode"
)

// BuiltinEngine is a zero-CGO pure-Go deterministic inference backend that powers
// compact multilingual embeddings, TF-IDF/concept projection, and instant offline
// text operations with zero external downloads.
type BuiltinEngine struct {
	dim int
}

// NewBuiltinEngine creates a BuiltinEngine with the requested embedding dimensionality.
func NewBuiltinEngine(dim int) *BuiltinEngine {
	if dim <= 0 {
		dim = DefaultEmbeddingDim
	}
	return &BuiltinEngine{dim: dim}
}

// Name reports BackendBuiltin.
func (e *BuiltinEngine) Name() BackendKind {
	return BackendBuiltin
}

// Probe always succeeds immediately for the built-in pure-Go engine.
func (e *BuiltinEngine) Probe(_ context.Context) (ProbeResult, error) {
	return ProbeResult{
		Reachable: true,
		Backend:   BackendBuiltin,
		Models: []string{
			string(ModelTinyText05B),
			string(ModelEdgeChat15B),
			string(ModelEmbedMultilingual),
			string(ModelASRWhisperTiny),
		},
		LatencyMs: 0,
	}, nil
}

// GenerateText performs a concise deterministic extractive condensation when called
// directly via the generic Engine interface.
func (e *BuiltinEngine) GenerateText(_ context.Context, req TextRequest) (TextResponse, error) {
	start := time.Now()
	src := strings.TrimSpace(req.Prompt)
	if src == "" && len(req.Messages) > 0 {
		for i := len(req.Messages) - 1; i >= 0; i-- {
			if normalizeChatRole(req.Messages[i].Role) == "user" && strings.TrimSpace(req.Messages[i].Content) != "" {
				src = strings.TrimSpace(req.Messages[i].Content)
				break
			}
		}
	}
	cleaned := strings.Join(strings.Fields(src), " ")
	if req.MaxTokens > 0 {
		maxRunes := req.MaxTokens * 4
		if runes := []rune(cleaned); len(runes) > maxRunes {
			cleaned = strings.TrimSpace(string(runes[:maxRunes])) + "..."
		}
	}
	return TextResponse{
		Text:      cleaned,
		Backend:   BackendBuiltin,
		Model:     string(req.Model),
		LatencyMs: time.Since(start).Milliseconds(),
	}, nil
}

// StreamText emits the deterministic BuiltinEngine result through onDelta.
func (e *BuiltinEngine) StreamText(ctx context.Context, req TextRequest, onDelta TextStreamCallback) (TextResponse, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return TextResponse{}, err
		}
	}
	resp, err := e.GenerateText(ctx, req)
	if err != nil {
		return TextResponse{}, err
	}
	if onDelta != nil {
		if err := onDelta(TextStreamDelta{
			Delta:        resp.Text,
			FinishReason: "stop",
			Model:        resp.Model,
			Backend:      BackendBuiltin,
			Done:         true,
		}); err != nil {
			return TextResponse{}, err
		}
	}
	return resp, nil
}

// Embed produces L2-normalized compact semantic vectors using dual-sign feature
// hashing across word stems, character trigrams, Unicode script bigrams, and
// lightweight software/productivity concept clusters.
func (e *BuiltinEngine) Embed(_ context.Context, texts []string) ([][]float32, error) {
	out := make([][]float32, len(texts))
	for i, text := range texts {
		out[i] = e.embedOne(text)
	}
	return out, nil
}

func (e *BuiltinEngine) embedOne(text string) []float32 {
	vec := make([]float64, e.dim)
	norm := strings.ToLower(strings.TrimSpace(text))
	if norm == "" {
		return make([]float32, e.dim)
	}

	tokens := tokenizeSemantic(norm)
	for _, tok := range tokens {
		if tok == "" {
			continue
		}
		if _, stop := englishStopwords[tok]; stop {
			continue
		}
		stem := lightStem(tok)
		// Word-level feature projection (strongest weight).
		addHashedFeature(vec, "w:"+stem, 2.2)
		if stem != tok {
			addHashedFeature(vec, "raw:"+tok, 0.9)
		}
		// Semantic concept cluster expansion bridges synonyms offline.
		if concepts, ok := semanticConceptMap[stem]; ok {
			for _, concept := range concepts {
				addHashedFeature(vec, "c:"+concept, 2.6)
			}
		} else if concepts, ok := semanticConceptMap[tok]; ok {
			for _, concept := range concepts {
				addHashedFeature(vec, "c:"+concept, 2.6)
			}
		}
		// Subword character n-grams support fuzzy prefix/typo/morphology matching.
		runes := []rune(tok)
		if len(runes) >= 3 && !isUnspacedScriptToken(runes) {
			for i := 0; i <= len(runes)-3; i++ {
				addHashedFeature(vec, "g3:"+string(runes[i:i+3]), 0.45)
			}
		} else if isUnspacedScriptToken(runes) {
			for i := 0; i < len(runes); i++ {
				addHashedFeature(vec, "u1:"+string(runes[i]), 1.1)
				if i+1 < len(runes) {
					addHashedFeature(vec, "u2:"+string(runes[i:i+2]), 1.6)
				}
			}
		}
	}

	// Token bigrams preserve phrase semantics ("rate limit", "deploy prod", "tls pin").
	for i := 0; i+1 < len(tokens); i++ {
		if _, s1 := englishStopwords[tokens[i]]; s1 {
			continue
		}
		if _, s2 := englishStopwords[tokens[i+1]]; s2 {
			continue
		}
		addHashedFeature(vec, "bg:"+lightStem(tokens[i])+"_"+lightStem(tokens[i+1]), 1.35)
	}

	return l2Normalize(vec)
}

func addHashedFeature(vec []float64, feat string, weight float64) {
	if len(vec) == 0 {
		return
	}
	// Dual independent projections reduce hash collision variance in compact 64d space.
	h1 := fnv64a(feat)
	idx1 := int(h1 % uint64(len(vec)))
	sign1 := 1.0
	if (h1>>63)&1 == 1 {
		sign1 = -1.0
	}
	vec[idx1] += sign1 * weight

	h2 := fnv64a("#" + feat)
	idx2 := int(h2 % uint64(len(vec)))
	sign2 := 1.0
	if (h2>>62)&1 == 1 {
		sign2 = -1.0
	}
	vec[idx2] += sign2 * (weight * 0.65)
}

func fnv64a(s string) uint64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(s))
	return h.Sum64()
}

func l2Normalize(vec []float64) []float32 {
	var sumSq float64
	for _, v := range vec {
		sumSq += v * v
	}
	out := make([]float32, len(vec))
	if sumSq == 0 {
		return out
	}
	inv := 1.0 / math.Sqrt(sumSq)
	for i, v := range vec {
		out[i] = float32(v * inv)
	}
	return out
}

func isUnspacedScriptRune(r rune) bool {
	return unicode.Is(unicode.Han, r) ||
		unicode.Is(unicode.Hiragana, r) ||
		unicode.Is(unicode.Katakana, r) ||
		unicode.Is(unicode.Hangul, r)
}

func isUnspacedScriptToken(runes []rune) bool {
	for _, r := range runes {
		if isUnspacedScriptRune(r) {
			return true
		}
	}
	return false
}

func tokenizeSemantic(text string) []string {
	var out []string
	var cur []rune
	curUnspaced := false
	flush := func() {
		if len(cur) > 0 {
			out = append(out, string(cur))
			cur = cur[:0]
		}
	}
	for _, r := range text {
		switch {
		case isUnspacedScriptRune(r):
			if !curUnspaced {
				flush()
				curUnspaced = true
			}
			cur = append(cur, r)
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			if curUnspaced {
				flush()
				curUnspaced = false
			}
			cur = append(cur, unicode.ToLower(r))
		default:
			flush()
			curUnspaced = false
		}
	}
	flush()
	return out
}

func lightStem(w string) string {
	if len(w) <= 3 {
		return w
	}
	for _, suf := range []string{"ation", "ment", "ness", "ing", "ied", "ies", "ers", "ed", "es", "ly", "s"} {
		if len(w) > len(suf)+2 && strings.HasSuffix(w, suf) {
			base := w[:len(w)-len(suf)]
			if suf == "ies" || suf == "ied" {
				return base + "y"
			}
			return base
		}
	}
	return w
}

var englishStopwords = map[string]struct{}{
	"a": {}, "an": {}, "the": {}, "and": {}, "or": {}, "but": {}, "if": {},
	"in": {}, "on": {}, "at": {}, "to": {}, "for": {}, "of": {}, "with": {},
	"by": {}, "from": {}, "as": {}, "is": {}, "are": {}, "was": {}, "were": {},
	"be": {}, "been": {}, "being": {}, "it": {}, "its": {}, "this": {}, "that": {},
	"these": {}, "those": {}, "my": {}, "your": {}, "our": {}, "their": {},
	"we": {}, "you": {}, "i": {}, "me": {}, "he": {}, "she": {}, "they": {},
	"do": {}, "does": {}, "did": {}, "can": {}, "could": {}, "would": {}, "will": {},
	"have": {}, "has": {}, "had": {}, "what": {}, "when": {}, "where": {}, "who": {},
	"how": {}, "why": {}, "about": {}, "into": {}, "over": {}, "after": {},
}

// semanticConceptMap maps common work, engineering, and personal-assistant stems
// to shared latent concept clusters so offline semantic search surfaces related
// notes, wiki pages, and messages even when exact FTS5 keywords differ.
var semanticConceptMap = map[string][]string{
	"deploy":       {"release_ops"},
	"deployment":   {"release_ops"},
	"release":      {"release_ops"},
	"rollout":      {"release_ops"},
	"ship":         {"release_ops"},
	"publish":      {"release_ops"},
	"launch":       {"release_ops"},
	"checklist":    {"release_ops", "task_plan"},
	"prod":         {"production_env"},
	"production":   {"production_env"},
	"cluster":      {"production_env"},
	"server":       {"production_env"},
	"auth":         {"security_auth"},
	"token":        {"security_auth"},
	"secret":       {"security_auth"},
	"credential":   {"security_auth"},
	"password":     {"security_auth"},
	"key":          {"security_auth"},
	"apikey":       {"security_auth"},
	"tls":          {"security_auth", "network_transport"},
	"cert":         {"security_auth", "network_transport"},
	"certificate":  {"security_auth", "network_transport"},
	"pin":          {"security_auth"},
	"spki":         {"security_auth"},
	"rotate":       {"security_auth"},
	"rotation":     {"security_auth"},
	"security":     {"security_auth"},
	"firewall":     {"security_auth"},
	"meet":         {"meeting_sync"},
	"meeting":      {"meeting_sync"},
	"standup":      {"meeting_sync"},
	"sync":         {"meeting_sync"},
	"call":         {"meeting_sync"},
	"agenda":       {"meeting_sync"},
	"recap":        {"meeting_sync"},
	"transcript":   {"meeting_sync", "voice_audio"},
	"voice":        {"voice_audio"},
	"audio":        {"voice_audio"},
	"mic":          {"voice_audio"},
	"record":       {"voice_audio"},
	"dictat":       {"voice_audio"},
	"bug":          {"incident_debug"},
	"error":        {"incident_debug"},
	"crash":        {"incident_debug"},
	"fail":         {"incident_debug"},
	"failure":      {"incident_debug"},
	"fix":          {"incident_debug"},
	"patch":        {"incident_debug"},
	"incident":     {"incident_debug"},
	"outage":       {"incident_debug"},
	"debug":        {"incident_debug"},
	"database":     {"data_storage"},
	"db":           {"data_storage"},
	"sql":          {"data_storage"},
	"sqlite":       {"data_storage"},
	"postgres":     {"data_storage"},
	"migrat":       {"data_storage"},
	"migration":    {"data_storage"},
	"schema":       {"data_storage"},
	"backup":       {"data_storage"},
	"cache":        {"data_storage"},
	"schedule":     {"routine_time"},
	"routine":      {"routine_time"},
	"remind":       {"routine_time"},
	"reminder":     {"routine_time"},
	"calendar":     {"routine_time"},
	"daily":        {"routine_time"},
	"weekly":       {"routine_time"},
	"morning":      {"routine_time"},
	"cron":         {"routine_time"},
	"todo":         {"task_plan"},
	"task":         {"task_plan"},
	"action":       {"task_plan"},
	"followup":     {"task_plan"},
	"note":         {"knowledge_notes"},
	"memo":         {"knowledge_notes"},
	"pocket":       {"knowledge_notes"},
	"wiki":         {"knowledge_notes"},
	"memory":       {"knowledge_notes"},
	"journal":      {"knowledge_notes"},
	"doc":          {"knowledge_notes"},
	"document":     {"knowledge_notes"},
	"spec":         {"knowledge_notes"},
	"perf":         {"perf_resource"},
	"performance":  {"perf_resource"},
	"latency":      {"perf_resource"},
	"memorybudget": {"perf_resource"},
	"battery":      {"perf_resource"},
	"thermal":      {"perf_resource"},
	"cpu":          {"perf_resource"},
	"gpu":          {"perf_resource"},
	"model":        {"local_ai"},
	"llm":          {"local_ai"},
	"embed":        {"local_ai"},
	"embedding":    {"local_ai"},
	"vector":       {"local_ai"},
	"offline":      {"offline_mobile"},
	"commute":      {"offline_mobile"},
	"mobile":       {"offline_mobile"},
	"flight":       {"offline_mobile"},
	"airplane":     {"offline_mobile"},
	"network":      {"network_transport"},
	"tailscale":    {"network_transport"},
	"mdns":         {"network_transport"},
	"lan":          {"network_transport"},
	"wifi":         {"network_transport"},
	"budget":       {"finance_plan"},
	"invoice":      {"finance_plan"},
	"cost":         {"finance_plan"},
	"pricing":      {"finance_plan"},
	"travel":       {"travel_logistics"},
	"hotel":        {"travel_logistics"},
	"ticket":       {"travel_logistics"},
	"train":        {"travel_logistics"},
}

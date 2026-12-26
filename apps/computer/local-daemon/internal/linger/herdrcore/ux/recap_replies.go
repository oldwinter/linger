package ux

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// RecapMinAwayDuration requires at least 5 minutes away before generating an
// automatic return recap (unless explicitly forced via POST .../recap).
const RecapMinAwayDuration = 5 * time.Minute

// RecapInput carries bounded, redactable context for generating a return recap.
type RecapInput struct {
	Address     string
	StatusState string
	StatusMsg   string
	AwaySeconds int64
	Force       bool
	Items       []transcript.Item
	ExtraMeta   map[string]any
}

// RecapResult is returned by GET|POST .../herdr-core/recap.
type RecapResult struct {
	Address     string `json:"address"`
	Eligible    bool   `json:"eligible"`
	Summary     string `json:"summary"`
	AwaySeconds int64  `json:"away_seconds"`
	GeneratedAt string `json:"generated_at"`
}

// RepliesInput carries bounded, redactable context for quick reply suggestions.
type RepliesInput struct {
	Address     string
	Turn        uint64
	StatusState string
	StatusMsg   string
	Items       []transcript.Item
	ExtraMeta   map[string]any
}

// RepliesResult is returned by POST .../herdr-core/replies.
type RepliesResult struct {
	Address     string   `json:"address"`
	Turn        uint64   `json:"turn"`
	Replies     []string `json:"replies"`
	Deduped     bool     `json:"deduped,omitempty"`
	GeneratedAt string   `json:"generated_at"`
}

type repliesFlight struct {
	done   chan struct{}
	result RepliesResult
}

// RecapRepliesService provides strictly redacted return recaps, singleflight-
// deduplicated quick replies (0-3 items), and grounded turn naming.
type RecapRepliesService struct {
	now          func() time.Time
	mu           sync.Mutex
	inFlight     map[string]*repliesFlight
	recentCache  map[string]RepliesResult
	replyBuilder func(ctx context.Context, input RepliesInput) []string
}

// NewRecapRepliesService constructs a RecapRepliesService.
func NewRecapRepliesService(now func() time.Time, replyBuilder func(ctx context.Context, input RepliesInput) []string) *RecapRepliesService {
	if now == nil {
		now = time.Now
	}
	return &RecapRepliesService{
		now:          now,
		inFlight:     make(map[string]*repliesFlight),
		recentCache:  make(map[string]RepliesResult),
		replyBuilder: replyBuilder,
	}
}

// BuildRecap produces a 1-2 sentence redacted return recap when away >= 5m
// (or when input.Force is true).
func (s *RecapRepliesService) BuildRecap(input RecapInput) RecapResult {
	now := s.now().UTC()
	addr := strings.TrimSpace(input.Address)
	if !input.Force && time.Duration(input.AwaySeconds)*time.Second < RecapMinAwayDuration {
		return RecapResult{
			Address:     addr,
			Eligible:    false,
			Summary:     "",
			AwaySeconds: input.AwaySeconds,
			GeneratedAt: now.Format(time.RFC3339),
		}
	}

	// Recursively redact any extra metadata map before inspecting.
	if input.ExtraMeta != nil {
		_ = redact.InputMap(input.ExtraMeta)
	}

	lastAssistant := ""
	lastTool := ""
	for i := len(input.Items) - 1; i >= 0; i-- {
		it := input.Items[i]
		if lastAssistant == "" && it.Kind == transcript.KindAssistant {
			if txt := strings.TrimSpace(redact.Text(it.Text)); txt != "" {
				lastAssistant = firstSentence(txt, 160)
			}
		}
		if lastTool == "" && it.Kind == transcript.KindTool && it.Tool != nil {
			if sum := strings.TrimSpace(redact.Text(it.Tool.Summary)); sum != "" {
				lastTool = clipRunes(sum, 100)
			} else if name := strings.TrimSpace(redact.Text(it.Tool.Name)); name != "" {
				lastTool = clipRunes(name, 80)
			}
		}
		if lastAssistant != "" && lastTool != "" {
			break
		}
	}

	statusMsg := strings.TrimSpace(redact.Text(input.StatusMsg))
	var sentences []string
	if lastAssistant != "" {
		sentences = append(sentences, ensurePeriod(lastAssistant))
	} else if lastTool != "" {
		sentences = append(sentences, ensurePeriod("Last tool activity: "+lastTool))
	}
	switch strings.ToLower(strings.TrimSpace(input.StatusState)) {
	case "blocked":
		if statusMsg != "" {
			sentences = append(sentences, ensurePeriod("Waiting for your input: "+clipRunes(statusMsg, 120)))
		} else {
			sentences = append(sentences, "The terminal is waiting for your confirmation.")
		}
	case "working":
		sentences = append(sentences, "The agent is still working in the background.")
	case "error":
		if statusMsg != "" {
			sentences = append(sentences, ensurePeriod("Stopped with error: "+clipRunes(statusMsg, 120)))
		} else {
			sentences = append(sentences, "The last step reported an error.")
		}
	default:
		if len(sentences) == 0 {
			sentences = append(sentences, "The session is idle and ready for your next instruction.")
		}
	}
	if len(sentences) > 2 {
		sentences = sentences[:2]
	}

	return RecapResult{
		Address:     addr,
		Eligible:    true,
		Summary:     redact.Text(strings.Join(sentences, " ")),
		AwaySeconds: input.AwaySeconds,
		GeneratedAt: now.Format(time.RFC3339),
	}
}

// SuggestReplies produces 0-3 concise user-voiced quick replies with
// singleflight deduplication per (address, turn) and strict secret redaction.
func (s *RecapRepliesService) SuggestReplies(ctx context.Context, input RepliesInput) RepliesResult {
	addr := strings.TrimSpace(input.Address)
	flightKey := fmt.Sprintf("%s#%d", addr, input.Turn)

	s.mu.Lock()
	if existing, ok := s.inFlight[flightKey]; ok {
		s.mu.Unlock()
		select {
		case <-existing.done:
			res := existing.result
			res.Deduped = true
			return res
		case <-ctx.Done():
			return RepliesResult{Address: addr, Turn: input.Turn, Replies: []string{}, GeneratedAt: s.now().UTC().Format(time.RFC3339)}
		}
	}
	flight := &repliesFlight{done: make(chan struct{})}
	s.inFlight[flightKey] = flight
	s.mu.Unlock()

	// Redact inputs before passing to any builder.
	cleanInput := input
	if input.ExtraMeta != nil {
		cleanInput.ExtraMeta = redact.InputMap(input.ExtraMeta)
	}
	cleanInput.StatusMsg = redact.Text(input.StatusMsg)
	if len(input.Items) > 0 {
		cleanItems := make([]transcript.Item, len(input.Items))
		for i, it := range input.Items {
			it.Text = redact.Text(it.Text)
			if it.Tool != nil {
				tc := *it.Tool
				tc.Summary = redact.Text(tc.Summary)
				tc.Result = redact.Text(tc.Result)
				tc.Diff = redact.Text(tc.Diff)
				if tc.Input != nil {
					tc.Input = redact.InputMap(tc.Input)
				}
				it.Tool = &tc
			}
			cleanItems[i] = it
		}
		cleanInput.Items = cleanItems
	}

	var rawReplies []string
	if s.replyBuilder != nil {
		rawReplies = s.replyBuilder(ctx, cleanInput)
	} else {
		rawReplies = defaultQuickReplies(cleanInput)
	}

	cleanReplies := make([]string, 0, 3)
	seen := make(map[string]struct{}, 3)
	for _, r := range rawReplies {
		r = clipRunes(strings.TrimSpace(redact.Text(r)), 80)
		if r == "" {
			continue
		}
		lower := strings.ToLower(r)
		if _, dup := seen[lower]; dup {
			continue
		}
		seen[lower] = struct{}{}
		cleanReplies = append(cleanReplies, r)
		if len(cleanReplies) >= 3 {
			break
		}
	}

	res := RepliesResult{
		Address:     addr,
		Turn:        input.Turn,
		Replies:     cleanReplies,
		GeneratedAt: s.now().UTC().Format(time.RFC3339),
	}

	s.mu.Lock()
	flight.result = res
	close(flight.done)
	delete(s.inFlight, flightKey)
	s.recentCache[flightKey] = res
	if len(s.recentCache) > 128 {
		for k := range s.recentCache {
			delete(s.recentCache, k)
			break
		}
	}
	s.mu.Unlock()
	return res
}

func defaultQuickReplies(input RepliesInput) []string {
	state := strings.ToLower(strings.TrimSpace(input.StatusState))
	switch state {
	case "blocked":
		return []string{"Yes, go ahead", "Show the diff first", "Stop and explain the tradeoff"}
	case "error":
		return []string{"Inspect the failing test output", "Revert the last edit and retry"}
	case "done", "idle":
		return []string{"Run the verification checks", "Summarize what changed"}
	default:
		return []string{}
	}
}

// GroundTurnName derives a short, grounded turn title from user messages and
// workspace context. It filters short non-substantive filler messages
// (language-agnostic structural filter + short acknowledgment filter) and
// verifies every significant term is grounded in actual turn/context evidence
// to prevent hallucinated titles.
func GroundTurnName(userMessages []string, fallbackContext string) string {
	var selected string
	for i := len(userMessages) - 1; i >= 0; i-- {
		candidate := strings.TrimSpace(redact.Text(userMessages[i]))
		if isFillerTurnMessage(candidate) {
			continue
		}
		selected = candidate
		break
	}
	if selected == "" {
		selected = strings.TrimSpace(redact.Text(fallbackContext))
	}
	if selected == "" {
		return ""
	}
	firstLine, _, _ := strings.Cut(selected, "\n")
	title := clipRunes(strings.Join(strings.Fields(firstLine), " "), 72)

	// Anti-hallucination grounding verification: ensure title tokens exist in source evidence.
	evidence := FoldAccentNFD(strings.Join(userMessages, " ") + " " + fallbackContext)
	if !IsNameGrounded(title, evidence) {
		return ""
	}
	return title
}

// IsNameGrounded verifies that at least one substantive token of candidateName
// (and every long identifier token >= 4 runes) appears in evidence so generated
// titles cannot hallucinate unrelated topics.
func IsNameGrounded(candidateName, evidence string) bool {
	foldedName := FoldAccentNFD(strings.TrimSpace(candidateName))
	if foldedName == "" {
		return false
	}
	foldedEvidence := FoldAccentNFD(evidence)
	tokens := extractSignificantTokens(foldedName)
	if len(tokens) == 0 {
		return strings.Contains(foldedEvidence, foldedName)
	}
	matched := 0
	for _, tok := range tokens {
		if strings.Contains(foldedEvidence, tok) {
			matched++
		} else if len([]rune(tok)) >= 4 {
			return false
		}
	}
	return matched > 0
}

// isFillerTurnMessage filters brief non-substantive acknowledgments (such as
// "ok", "yes", "continue", or short unspaced 1-2 glyph confirmations) without
// relying on per-language keyword lists.
func isFillerTurnMessage(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return true
	}
	// Strip surrounding punctuation/whitespace to inspect lexical substance.
	stripped := strings.TrimFunc(trimmed, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsPunct(r) || unicode.IsSymbol(r)
	})
	if stripped == "" {
		return true
	}
	runes := []rune(stripped)
	// Any message containing path separators, code punctuation, or >= 16 runes has substance.
	if strings.ContainsAny(stripped, "/\\._:-`()") || len(runes) >= 16 {
		return false
	}
	// Short single-word / 2-glyph acknowledgments without symbols are filler.
	fields := strings.Fields(stripped)
	if len(fields) == 1 && len(runes) <= 3 {
		return true
	}
	lower := strings.ToLower(stripped)
	switch lower {
	case "ok", "okay", "yes", "yep", "yeah", "sure", "continue", "go", "go ahead",
		"proceed", "thanks", "thank you", "lgtm", "sounds good", "done", "next",
		"\u7ee7\u7eed", "\u597d\u7684", "\u53ef\u4ee5", "\u786e\u8ba4":
		return true
	}
	return false
}

func extractSignificantTokens(folded string) []string {
	var out []string
	var cur strings.Builder
	flush := func() {
		if cur.Len() > 0 {
			tok := cur.String()
			if len([]rune(tok)) >= 3 {
				out = append(out, tok)
			}
			cur.Reset()
		}
	}
	for _, r := range folded {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			cur.WriteRune(r)
		} else {
			flush()
		}
	}
	flush()
	return out
}

func firstSentence(raw string, maxRunes int) string {
	collapsed := strings.Join(strings.Fields(raw), " ")
	for _, sep := range []string{". ", "! ", "? "} {
		if idx := strings.Index(collapsed, sep); idx > 0 && idx < maxRunes {
			return collapsed[:idx+1]
		}
	}
	return clipRunes(collapsed, maxRunes)
}

func ensurePeriod(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	last := s[len(s)-1]
	if last == '.' || last == '!' || last == '?' {
		return s
	}
	return s + "."
}

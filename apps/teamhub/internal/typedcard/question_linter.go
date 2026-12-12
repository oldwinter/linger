package typedcard

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	// AskLintRuleProseChoices flags prose-embedded option lists instead of structured options.
	AskLintRuleProseChoices = "prose_choices"
	// AskLintRuleNoQuestion flags prompts that do not end with a question mark.
	AskLintRuleNoQuestion = "no_question"
	// AskLintRuleLongQuestion flags prompts longer than 140 runes.
	AskLintRuleLongQuestion = "long_question"
	// AskLintRuleLongContext flags inline context longer than 300 runes or 5 lines.
	AskLintRuleLongContext = "long_context"
	// AskLintRuleJargon flags raw hex hashes, UUIDs, or internal IDs in human-facing text.
	AskLintRuleJargon = "jargon"

	maxAskQuestionRunes = 140
	maxAskContextRunes  = 300
	maxAskContextLines  = 5
)

var (
	fencedBacktickRe = regexp.MustCompile("(?s)```.*?```")
	fencedTildeRe    = regexp.MustCompile("(?s)~~~.*?~~~")
	markdownLinkRe   = regexp.MustCompile(`\[([^\]]+)\]\([^)]+\)`)
	rawURLRe         = regexp.MustCompile(`https?://[^\s)\]>]+`)

	proseReplyChoiceRe = regexp.MustCompile(`(?i)\b(?:reply|respond|answer|choose|pick)\s+(?:with\s+)?(?:[a-d1-4]\s*/\s*[a-d1-4]|a\s+or\s+b|1\s+or\s+2)\b`)
	proseOptionsHdrRe  = regexp.MustCompile(`(?i)\boptions?\s*:\s*(?:\([a-z1-9]\)|[a-z1-9]\)|[a-z1-9]\.)`)
	proseParenListRe   = regexp.MustCompile(`(?i)\(a\)[^(\n]{1,80}\(b\)`)
	proseRecommendedRe = regexp.MustCompile(`(?i)\(recommended\)`)

	jargonUUIDRe       = regexp.MustCompile(`(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`)
	jargonHexHashRe    = regexp.MustCompile(`(?i)\b[0-9a-f]{12,}\b`)
	jargonInternalIDRe = regexp.MustCompile(`\b(?:ctx|task|msg|run|wf)_[A-Za-z0-9_-]{2,}\b`)
)

// AskLintTip is one non-blocking phrasing recommendation returned alongside a
// question decision card so agents learn to write crisp, scannable prompts.
type AskLintTip struct {
	Rule    string `json:"rule"`
	Message string `json:"message"`
}

// LintQuestionDecision evaluates all 5 Orca ask-phrasing rules on one question
// prompt, optional context block, and structured option labels after stripping
// fenced code blocks, markdown link targets, and raw URLs.
func LintQuestionDecision(prompt, context string, options []string) []AskLintTip {
	_ = options
	cleanPrompt := stripAskLintNoise(prompt)
	cleanContext := stripAskLintNoise(context)

	tips := make([]AskLintTip, 0, 5)

	if hasProseChoices(cleanPrompt) || hasProseChoices(cleanContext) {
		tips = append(tips, AskLintTip{
			Rule:    AskLintRuleProseChoices,
			Message: "Put choices in structured options instead of prose lists like 'Reply A/B', 'Options: (a)', or '(recommended)'.",
		})
	}

	if cleanPrompt != "" && !endsWithQuestionMark(cleanPrompt) {
		tips = append(tips, AskLintTip{
			Rule:    AskLintRuleNoQuestion,
			Message: "End the question prompt with a question mark ('?', '？', or '؟') so the decision reads as a direct question.",
		})
	}

	if utf8.RuneCountInString(cleanPrompt) > maxAskQuestionRunes {
		tips = append(tips, AskLintTip{
			Rule:    AskLintRuleLongQuestion,
			Message: "Keep the question prompt at 140 characters or fewer so it scans cleanly on one line.",
		})
	}

	if cleanContext != "" && (utf8.RuneCountInString(cleanContext) > maxAskContextRunes || countLines(cleanContext) > maxAskContextLines) {
		tips = append(tips, AskLintTip{
			Rule:    AskLintRuleLongContext,
			Message: "Keep inline context within 300 characters and 5 lines; move longer background details into the thread or a document.",
		})
	}

	if hasJargonIdentifier(cleanPrompt) || hasJargonIdentifier(cleanContext) {
		tips = append(tips, AskLintTip{
			Rule:    AskLintRuleJargon,
			Message: "Avoid raw hex hashes, UUIDs, or internal ctx_/task_/msg_/run_/wf_ IDs in human-facing question text.",
		})
	}

	return tips
}

// LintQuestionCard runs the 5-rule Ask Linter across a question card's title
// and questions, returning at most one non-blocking tip per rule.
func LintQuestionCard(title string, questions []DecisionQuestion) []AskLintTip {
	seen := make(map[string]struct{}, 5)
	merged := make([]AskLintTip, 0, 5)
	appendTips := func(candidates []AskLintTip) {
		for _, tip := range candidates {
			if _, exists := seen[tip.Rule]; exists {
				continue
			}
			seen[tip.Rule] = struct{}{}
			merged = append(merged, tip)
		}
	}

	for _, q := range questions {
		prompt, extraContext := splitPromptAndContext(q.Prompt)
		contextText := strings.TrimSpace(extraContext)
		if contextText == "" && strings.TrimSpace(title) != "" && strings.TrimSpace(title) != prompt {
			contextText = strings.TrimSpace(title)
		} else if strings.TrimSpace(title) != "" && strings.TrimSpace(title) != prompt {
			contextText = strings.TrimSpace(title) + "\n" + contextText
		}
		labels := make([]string, 0, len(q.Options))
		for _, opt := range q.Options {
			labels = append(labels, opt.Label)
		}
		appendTips(LintQuestionDecision(prompt, contextText, labels))
	}

	return merged
}

func stripAskLintNoise(text string) string {
	cleaned := fencedBacktickRe.ReplaceAllString(text, " ")
	cleaned = fencedTildeRe.ReplaceAllString(cleaned, " ")
	cleaned = markdownLinkRe.ReplaceAllString(cleaned, "$1")
	cleaned = rawURLRe.ReplaceAllString(cleaned, "")
	return strings.TrimSpace(cleaned)
}

func splitPromptAndContext(raw string) (prompt, extraContext string) {
	trimmed := strings.TrimSpace(raw)
	head, tail, hasNewline := strings.Cut(trimmed, "\n")
	if !hasNewline {
		return trimmed, ""
	}
	return strings.TrimSpace(head), strings.TrimSpace(tail)
}

func hasProseChoices(text string) bool {
	if text == "" {
		return false
	}
	return proseReplyChoiceRe.MatchString(text) ||
		proseOptionsHdrRe.MatchString(text) ||
		proseParenListRe.MatchString(text) ||
		proseRecommendedRe.MatchString(text)
}

func endsWithQuestionMark(text string) bool {
	trimmed := strings.TrimRight(strings.TrimSpace(text), "\"'”’)]")
	trimmed = strings.TrimSpace(trimmed)
	if trimmed == "" {
		return false
	}
	lastRune, _ := utf8.DecodeLastRuneInString(trimmed)
	return lastRune == '?' || lastRune == '？' || lastRune == '؟'
}

func countLines(text string) int {
	if text == "" {
		return 0
	}
	return strings.Count(text, "\n") + 1
}

func hasJargonIdentifier(text string) bool {
	if text == "" {
		return false
	}
	return jargonUUIDRe.MatchString(text) ||
		jargonHexHashRe.MatchString(text) ||
		jargonInternalIDRe.MatchString(text)
}

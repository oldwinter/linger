package herdrcore

import (
	"regexp"
	"strings"
)

// ScreenBoxMatch describes a genuine interactive approval or question UI box
// detected in the trailing terminal viewport without false-positives on
// ordinary numbered lists in assistant prose.
type ScreenBoxMatch struct {
	Detected bool
	Kind     string // BlockedKindPermission | BlockedKindQuestion | BlockedKindAuth
	Summary  string
}

var (
	boxTopBorderRe    = regexp.MustCompile(`^\s*[┌╭╔][─━═]{4,}[┐╮╗]?\s*$`)
	boxBottomBorderRe = regexp.MustCompile(`^\s*[└╰╚][─━═]{4,}[┘╯╝]?\s*$`)
	boxSideLineRe     = regexp.MustCompile(`^\s*[│┃║].*[│┃║]\s*$`)
	selectorOptionRe  = regexp.MustCompile(`^\s*(?:[│┃║]\s*)?[❯▸►>]\s*(?:\d+[.)]\s*)?(.+?)\s*(?:[│┃║])?\s*$`)
	actionFooterRe    = regexp.MustCompile(`(?i)\b(?:enter\s+to\s+(?:confirm|select|submit)|esc\s+to\s+cancel|allow\s+once|always\s+allow|yes,\s*allow|approve|deny|use\s+arrow\s+keys|tab\s+to\s+switch)\b`)
	authPromptRe      = regexp.MustCompile(`(?i)\b(?:sign\s+in\s+to\s+continue|authentication\s+required|paste\s+(?:your\s+)?(?:api\s+key|token)|enter\s+otp|oauth\s+login)\b`)
	approvalHeadingRe = regexp.MustCompile(`(?i)\b(?:allow\s+(?:command|tool|edit|write|bash|execution)|do\s+you\s+want\s+to\s+(?:proceed|allow|run|continue)|confirm\s+(?:tool|command|action)|permission\s+required|approve\s+(?:tool|command))\b`)
	questionHeadingRe = regexp.MustCompile(`(?i)\b(?:select\s+an?\s+option|choose\s+(?:one|an?\s+option)|which\s+option|waiting\s+for\s+your\s+answer)\b`)
)

// DetectScreenBox inspects the trailing terminal screen text (ANSI-stripped)
// for a real interactive pi/omp/claude/codex approval or question dialog.
// Plain numbered lists in assistant prose (for example "1. Step one\n2. Step two")
// without structural box borders or an interactive confirmation footer return
// Detected=false.
func DetectScreenBox(rawScreen string) ScreenBoxMatch {
	if strings.TrimSpace(rawScreen) == "" {
		return ScreenBoxMatch{}
	}
	cleaned := stripANSI(rawScreen)
	allLines := nonEmptyLines(cleaned)
	if len(allLines) == 0 {
		return ScreenBoxMatch{}
	}
	// Inspect only the bottom interactive viewport (last 18 non-empty lines).
	start := max(0, len(allLines)-18)
	tailLines := allLines[start:]
	tailBlock := strings.Join(tailLines, "\n")

	// Auth prompt box / explicit login gate.
	if authPromptRe.MatchString(tailBlock) && (hasInteractiveFooter(tailLines) || hasBoxFrame(tailLines)) {
		return ScreenBoxMatch{
			Detected: true,
			Kind:     BlockedKindAuth,
			Summary:  clip(RedactSecrets(extractBoxSummary(tailLines, "Authentication required")), 240),
		}
	}

	hasBox := hasBoxFrame(tailLines)
	hasFooter := hasInteractiveFooter(tailLines)
	hasSelector := hasSelectorLine(tailLines)
	hasApproval := approvalHeadingRe.MatchString(tailBlock)
	hasQuestion := questionHeadingRe.MatchString(tailBlock)

	// Require strong structural evidence:
	//  - Framed box (top+bottom borders or >=2 side-bordered rows) AND (footer OR selector OR approval/question heading), OR
	//  - Explicit interactive action footer (e.g. "Enter to confirm · Esc to cancel") paired with a selector or approval/question heading.
	// Plain numbered lists without a box frame and interactive footer never match.
	framedPrompt := hasBox && (hasFooter || hasSelector || hasApproval || hasQuestion)
	unframedInteractivePrompt := hasFooter && (hasSelector || hasApproval || hasQuestion)

	if !framedPrompt && !unframedInteractivePrompt {
		return ScreenBoxMatch{}
	}

	kind := BlockedKindPermission
	if hasQuestion && !hasApproval {
		kind = BlockedKindQuestion
	}
	return ScreenBoxMatch{
		Detected: true,
		Kind:     kind,
		Summary:  clip(RedactSecrets(extractBoxSummary(tailLines, "Waiting for confirmation")), 240),
	}
}

func hasBoxFrame(lines []string) bool {
	hasTop := false
	hasBottom := false
	sideCount := 0
	for _, line := range lines {
		if boxTopBorderRe.MatchString(line) {
			hasTop = true
		}
		if boxBottomBorderRe.MatchString(line) {
			hasBottom = true
		}
		if boxSideLineRe.MatchString(line) {
			sideCount++
		}
	}
	return (hasTop && hasBottom) || (hasTop && sideCount >= 2) || sideCount >= 3
}

func hasInteractiveFooter(lines []string) bool {
	// Footer controls live in the bottom 6 lines of the viewport.
	start := max(0, len(lines)-6)
	for _, line := range lines[start:] {
		if actionFooterRe.MatchString(line) {
			return true
		}
	}
	return false
}

func hasSelectorLine(lines []string) bool {
	for _, line := range lines {
		if selectorOptionRe.MatchString(line) {
			return true
		}
	}
	return false
}

func extractBoxSummary(lines []string, fallback string) string {
	for _, line := range lines {
		trimmed := strings.TrimSpace(strings.Trim(line, "│┃║┌┐└┘╭╮╰╯╔╗╚╝─━═ "))
		if trimmed == "" {
			continue
		}
		if approvalHeadingRe.MatchString(trimmed) || questionHeadingRe.MatchString(trimmed) || authPromptRe.MatchString(trimmed) {
			return trimmed
		}
	}
	for _, line := range lines {
		if m := selectorOptionRe.FindStringSubmatch(line); len(m) >= 2 {
			candidate := strings.TrimSpace(m[1])
			if candidate != "" {
				return candidate
			}
		}
	}
	return fallback
}

// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package activitysummary

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// MaxSummaryRunes caps a cleaned single-line summary so collapsed headers never
// carry runaway prose.
const MaxSummaryRunes = 80

var (
	reHTMLTag         = regexp.MustCompile(`<[^>]+>`)
	reMarkdownLink    = regexp.MustCompile(`\[([^\]]+)\]\([^)]+\)`)
	reMarkdownPrefix  = regexp.MustCompile(`^(?:[#>\-\*\+\x{2022}]+\s+)+`)
	reWhitespace      = regexp.MustCompile(`\s+`)
	reGenericEnglish  = regexp.MustCompile(`(?i)^(?:\d+\s+)?(?:ran\s+tools?|ran\s+a\s+tool|run\s+tools?|running\s+tools?|executed\s+tools?|called\s+tools?|tool\s+calls?|tool\s+use|other\s+steps?|more\s+steps?|various\s+steps?|multiple\s+steps?|completed\s+steps?|finished\s+steps?|performed\s+(?:actions?|steps?)|activity\s+updates?|agent\s+activity|assistant\s+activity|background\s+activity|progress\s+updates?|updates?|steps?|actions?|working|processing|in\s+progress|done|completed|finished)$`)
	reGenericChinese  = regexp.MustCompile(`^(?:\d+\s*(?:\x{4e2a}|\x{9879}|\x{6b21}|\x{6761})?\s*)?(?:\x{5de5}\x{5177}\x{8c03}\x{7528}|\x{8c03}\x{7528}\x{5de5}\x{5177}|\x{6267}\x{884c}\x{5de5}\x{5177}|\x{8fd0}\x{884c}\x{5de5}\x{5177}|\x{5176}\x{4ed6}\x{6b65}\x{9aa4}|\x{5176}\x{5b83}\x{6b65}\x{9aa4}|\x{591a}\x{4e2a}\x{6b65}\x{9aa4}|\x{5b8c}\x{6210}\x{6b65}\x{9aa4}|\x{6267}\x{884c}\x{6b65}\x{9aa4}|\x{64cd}\x{4f5c}\x{6b65}\x{9aa4}|\x{6b65}\x{9aa4}\x{66f4}\x{65b0}|\x{6d3b}\x{52a8}\x{66f4}\x{65b0}|\x{540e}\x{53f0}\x{6d3b}\x{52a8}|\x{8fdb}\x{5c55}\x{66f4}\x{65b0}|\x{9879}\x{8fdb}\x{5c55}|\x{6b65}\x{9aa4}|\x{5904}\x{7406}\x{4e2d}|\x{6267}\x{884c}\x{4e2d}|\x{5df2}\x{5b8c}\x{6210})$`)
	mdDecorationChars = strings.NewReplacer("**", "", "__", "", "~~", "", "`", "")
)

const (
	wrapQuotes = "\"'`\u201c\u201d\u2018\u2019\u300c\u300d\u300e\u300f"
	trailPunct = ".!?;:\u3002\uff01\uff1f\uff1b\uff1a"
)

// CleanSummary strips HTML, Markdown, wrapping quotes, and trailing sentence
// punctuation, rejects generic filler phrases, and truncates to MaxSummaryRunes.
// It returns "" when the output is empty, too short, or generic filler.
func CleanSummary(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = reHTMLTag.ReplaceAllString(s, " ")
	s = reMarkdownLink.ReplaceAllString(s, "$1")
	s = mdDecorationChars.Replace(s)
	s = reWhitespace.ReplaceAllString(s, " ")
	s = strings.TrimSpace(s)
	s = reMarkdownPrefix.ReplaceAllString(s, "")
	s = strings.TrimSpace(s)
	s = trimWrapping(s)
	s = strings.TrimRight(s, trailPunct)
	s = trimWrapping(s)
	s = reWhitespace.ReplaceAllString(s, " ")
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) < 2 {
		return ""
	}
	if reGenericEnglish.MatchString(s) || reGenericChinese.MatchString(s) {
		return ""
	}
	return truncateRunes(s, MaxSummaryRunes)
}

func trimWrapping(s string) string {
	for {
		trimmed := strings.TrimSpace(strings.Trim(s, wrapQuotes))
		if trimmed == s {
			return trimmed
		}
		s = trimmed
	}
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	var out strings.Builder
	out.Grow(len(s))
	count := 0
	for _, r := range s {
		if count >= maxRunes {
			break
		}
		out.WriteRune(r)
		count++
	}
	return strings.TrimSpace(out.String())
}

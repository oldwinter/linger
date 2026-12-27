package personalpulse

import (
	"sort"
	"strconv"
	"strings"
	"unicode"
)

// Locale identifies the normalized output language for Personal Pulse synthesis.
type Locale string

const (
	// LocaleEn is English (default fallback).
	LocaleEn Locale = "en"
	// LocaleZhCN is Simplified Chinese.
	LocaleZhCN Locale = "zh-CN"
)

// IsChinese reports whether the locale requests Simplified Chinese output.
func (l Locale) IsChinese() bool {
	return l == LocaleZhCN
}

// String returns the canonical BCP-47 tag ("en" or "zh-CN").
func (l Locale) String() string {
	if l == LocaleZhCN {
		return string(LocaleZhCN)
	}
	return string(LocaleEn)
}

// NormalizeLocale maps an explicit BCP-47 tag or language shorthand to a
// supported Personal Pulse locale, returning "" when unrecognized or empty.
func NormalizeLocale(raw string) Locale {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	cleaned = strings.ReplaceAll(cleaned, "_", "-")
	if cleaned == "" {
		return ""
	}
	// Strip optional quality suffix if callers pass an unsplit header fragment.
	if idx := strings.IndexByte(cleaned, ';'); idx >= 0 {
		cleaned = strings.TrimSpace(cleaned[:idx])
	}
	switch {
	case cleaned == "zh" || strings.HasPrefix(cleaned, "zh-") || cleaned == "chinese" || cleaned == "cn":
		return LocaleZhCN
	case cleaned == "en" || strings.HasPrefix(cleaned, "en-") || cleaned == "english":
		return LocaleEn
	default:
		return ""
	}
}

type langPreference struct {
	locale Locale
	q      float64
	order  int
}

// ParseAcceptLanguage extracts the highest-priority supported locale from an
// HTTP Accept-Language header, honoring q-weights and declaration order.
func ParseAcceptLanguage(header string) Locale {
	header = strings.TrimSpace(header)
	if header == "" {
		return ""
	}
	parts := strings.Split(header, ",")
	prefs := make([]langPreference, 0, len(parts))
	for idx, rawPart := range parts {
		part := strings.TrimSpace(rawPart)
		if part == "" {
			continue
		}
		segments := strings.Split(part, ";")
		tag := strings.TrimSpace(segments[0])
		loc := NormalizeLocale(tag)
		if loc == "" {
			continue
		}
		q := 1.0
		for _, param := range segments[1:] {
			param = strings.TrimSpace(param)
			if strings.HasPrefix(strings.ToLower(param), "q=") {
				if parsed, err := strconv.ParseFloat(strings.TrimSpace(param[2:]), 64); err == nil {
					q = parsed
				}
			}
		}
		if q <= 0 {
			continue
		}
		prefs = append(prefs, langPreference{locale: loc, q: q, order: idx})
	}
	if len(prefs) == 0 {
		return ""
	}
	sort.SliceStable(prefs, func(i, j int) bool {
		if prefs[i].q != prefs[j].q {
			return prefs[i].q > prefs[j].q
		}
		return prefs[i].order < prefs[j].order
	})
	return prefs[0].locale
}

// DetectContentLocale infers zh-CN when workspace signals contain meaningful
// Chinese (Han) prose; otherwise it falls back to English.
func DetectContentLocale(texts ...string) Locale {
	hanCount := 0
	latinCount := 0
	for _, text := range texts {
		for _, r := range text {
			switch {
			case unicode.Is(unicode.Han, r):
				hanCount++
			case unicode.Is(unicode.Latin, r):
				latinCount++
			}
		}
	}
	if hanCount == 0 {
		return LocaleEn
	}
	// Each Chinese character carries ~2-3x the semantic density of a Latin letter.
	if hanCount >= 4 && (hanCount*3 >= latinCount || (hanCount+latinCount > 0 && float64(hanCount)/float64(hanCount+latinCount) >= 0.18)) {
		return LocaleZhCN
	}
	if hanCount >= 2 && latinCount == 0 {
		return LocaleZhCN
	}
	return LocaleEn
}

// ResolveLocale resolves the target Personal Pulse locale using strict
// precedence: explicit locale parameter > Accept-Language header > detected
// workspace content language > default English.
func ResolveLocale(explicitLocale, acceptLanguage string, sampleTexts ...string) Locale {
	return ResolveLocaleWithAccount(explicitLocale, "", acceptLanguage, sampleTexts...)
}

// ResolveLocaleWithAccount resolves the target Personal Pulse locale honoring
// the account's persisted generation_language preference:
// explicit locale > accounts.generation_language > Accept-Language > content > en.
func ResolveLocaleWithAccount(explicitLocale, accountLanguage, acceptLanguage string, sampleTexts ...string) Locale {
	if loc := NormalizeLocale(explicitLocale); loc != "" {
		return loc
	}
	if loc := NormalizeLocale(accountLanguage); loc != "" {
		return loc
	}
	if loc := ParseAcceptLanguage(acceptLanguage); loc != "" {
		return loc
	}
	if len(sampleTexts) > 0 {
		return DetectContentLocale(sampleTexts...)
	}
	return LocaleEn
}

var englishTemplateLeakPrefixes = []string{
	"good morning.",
	"good afternoon.",
	"good evening.",
	"here is your ",
	"action needed:",
	"ready to verify:",
	"rhythm alert:",
	"top fresh spark:",
	"completed recently:",
	"high-signal ",
	"cross-source overlap",
	"ask another me to",
	"this is pure english",
	"english leaked",
	"you have ",
}

func hasEnglishTemplatePrefix(text string) bool {
	lower := strings.ToLower(strings.TrimSpace(text))
	for _, prefix := range englishTemplateLeakPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

// OutputMatchesLocale verifies that LLM-generated text actually honors the
// requested locale so an off-language model reply cannot leak English template
// prose into a Chinese UI (or vice versa), while permitting natural Chinese
// prose mixed with English technical identifiers (e.g. TypeScript, PostgreSQL,
// GitHub, LingerX, PR #2645, Notion).
func OutputMatchesLocale(locale Locale, texts ...string) bool {
	hanCount := 0
	latinCount := 0
	nonEmpty := 0
	for _, text := range texts {
		trimmed := strings.TrimSpace(text)
		if trimmed == "" {
			continue
		}
		nonEmpty++
		if locale.IsChinese() && hasEnglishTemplatePrefix(trimmed) {
			return false
		}
		for _, r := range trimmed {
			switch {
			case unicode.Is(unicode.Han, r):
				hanCount++
			case unicode.Is(unicode.Latin, r):
				latinCount++
			}
		}
	}
	if nonEmpty == 0 {
		return false
	}
	if locale.IsChinese() {
		// Allow natural Chinese mixed with English technical terms and PR/repo
		// identifiers without imposing an artificial Han-to-Latin ratio cap.
		return hanCount >= 2
	}
	// For English output, reject predominantly Chinese responses.
	return latinCount >= 3 && hanCount*2 <= latinCount
}

package worldradio

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"
	"unicode"
)

// AITuneRequest is the input body for POST /v0/world-radio/ai-tune.
type AITuneRequest struct {
	Prompt        string   `json:"prompt"`
	NowUTCISO     string   `json:"now_utc_iso"`
	UserLanguages []string `json:"user_languages"`
}

// AITuneResponse is the structured radio filter recommendation returned by
// POST /v0/world-radio/ai-tune (100% local, zero external bytes).
type AITuneResponse struct {
	UTCOffsetMin       *float64 `json:"utc_offset_min,omitempty"`
	UTCOffsetMax       *float64 `json:"utc_offset_max,omitempty"`
	Tags               []string `json:"tags"`
	ExcludeLanguages   []string `json:"exclude_languages"`
	WhitelistLanguages []string `json:"whitelist_languages"`
	CountryCodes       []string `json:"country_codes"`
	MinBitrateKbps     *int     `json:"min_bitrate_kbps,omitempty"`
	MoodLabel          string   `json:"mood_label"`
	Explanation        string   `json:"explanation"`
	UsedLocalLLM       bool     `json:"used_local_llm"`
	LLMModel           string   `json:"llm_model,omitempty"`
	ExternalBytes      int64    `json:"external_bytes"`
}

type timeBand struct {
	label      string
	localStart float64
	localEnd   float64
	enTerms    []string
	zhTerms    []string
}

var aiTuneTimeBands = []timeBand{
	{
		label:      "Late Night",
		localStart: 22.0,
		localEnd:   4.0,
		enTerms:    []string{"late night", "midnight", "night owl", "after hours", "insomnia", "sleep", "bedtime", "overnight"},
		zhTerms:    []string{"\u6df1\u591c", "\u5348\u591c", "\u534a\u591c", "\u51cc\u6668", "\u5931\u7720", "\u7761\u524d", "\u591c\u95f4", "\u591c\u665a"},
	},
	{
		label:      "Morning",
		localStart: 5.0,
		localEnd:   9.0,
		enTerms:    []string{"early morning", "morning", "sunrise", "dawn", "breakfast", "wake up"},
		zhTerms:    []string{"\u6e05\u6668", "\u65e9\u6668", "\u65e9\u4e0a", "\u9ece\u660e", "\u65e5\u51fa", "\u65e9\u5b89"},
	},
	{
		label:      "Afternoon",
		localStart: 13.0,
		localEnd:   17.0,
		enTerms:    []string{"afternoon", "siesta", "tea time"},
		zhTerms:    []string{"\u4e0b\u5348", "\u5348\u540e"},
	},
	{
		label:      "Evening",
		localStart: 18.0,
		localEnd:   21.0,
		enTerms:    []string{"evening", "sunset", "dusk", "twilight"},
		zhTerms:    []string{"\u508d\u665a", "\u9ec4\u660f", "\u65e5\u843d", "\u665a\u4e0a"},
	},
}

type tagRule struct {
	tags    []string
	label   string
	enTerms []string
	zhTerms []string
}

var aiTuneTagRules = []tagRule{
	{
		tags:    []string{"jazz"},
		label:   "Jazz",
		enTerms: []string{"jazz", "bebop", "swing", "bossa nova", "bossa"},
		zhTerms: []string{"\u7235\u58eb"},
	},
	{
		tags:    []string{"lofi"},
		label:   "Lo-Fi",
		enTerms: []string{"lo-fi", "lofi", "chillhop", "study beats"},
		zhTerms: []string{"\u4f4e\u4fdd\u771f", "\u5b66\u4e60\u97f3\u4e50"},
	},
	{
		tags:    []string{"classical"},
		label:   "Classical",
		enTerms: []string{"classical", "symphony", "piano", "baroque", "opera", "orchestra"},
		zhTerms: []string{"\u53e4\u5178", "\u4ea4\u54cd", "\u94a2\u7434", "\u6b4c\u5267"},
	},
	{
		tags:    []string{"ambient"},
		label:   "Ambient",
		enTerms: []string{"ambient", "drone", "soundscape", "chillout", "chill", "downtempo", "relax", "calm", "meditation", "rain", "focus"},
		zhTerms: []string{"\u6c1b\u56f4", "\u653e\u677e", "\u51a5\u60f3", "\u52a9\u7720", "\u4e13\u6ce8", "\u6cbb\u6108", "\u8f7b\u97f3\u4e50"},
	},
	{
		tags:    []string{"news", "talk"},
		label:   "Talk & News",
		enTerms: []string{"public radio", "news", "talk", "podcast", "interview", "spoken", "chatter"},
		zhTerms: []string{"\u8c08\u8bdd", "\u65b0\u95fb", "\u64ad\u5ba2", "\u804a\u5929", "\u8bbf\u8c08", "\u5e7f\u64ad\u5267", "\u4eba\u58f0"},
	},
	{
		tags:    []string{"rock"},
		label:   "Rock",
		enTerms: []string{"rock", "indie", "alternative", "punk", "metal"},
		zhTerms: []string{"\u6447\u6eda", "\u72ec\u7acb"},
	},
	{
		tags:    []string{"electronic"},
		label:   "Electronic",
		enTerms: []string{"electronic", "techno", "house", "synthwave", "edm", "trance", "dub"},
		zhTerms: []string{"\u7535\u5b50", "\u7535\u97f3", "\u5408\u6210\u5668"},
	},
	{
		tags:    []string{"pop"},
		label:   "Pop",
		enTerms: []string{"city pop", "j-pop", "k-pop", "pop", "hits"},
		zhTerms: []string{"\u6d41\u884c"},
	},
	{
		tags:    []string{"folk"},
		label:   "Folk & Soul",
		enTerms: []string{"folk", "acoustic", "blues", "soul", "funk"},
		zhTerms: []string{"\u6c11\u8c23", "\u84dd\u8c03", "\u7075\u9b42\u4e50"},
	},
}

type languageRule struct {
	canonical string
	iso2      string
	label     string
	enTerms   []string
	zhTerms   []string
}

var aiTuneLanguageRules = []languageRule{
	{
		canonical: "japanese",
		iso2:      "ja",
		label:     "Japanese",
		enTerms:   []string{"japanese", "nihongo"},
		zhTerms:   []string{"\u65e5\u8bed", "\u65e5\u6587"},
	},
	{
		canonical: "french",
		iso2:      "fr",
		label:     "French",
		enTerms:   []string{"french", "francais"},
		zhTerms:   []string{"\u6cd5\u8bed", "\u6cd5\u6587"},
	},
	{
		canonical: "spanish",
		iso2:      "es",
		label:     "Spanish",
		enTerms:   []string{"spanish", "espanol"},
		zhTerms:   []string{"\u897f\u73ed\u7259\u8bed", "\u897f\u8bed"},
	},
	{
		canonical: "german",
		iso2:      "de",
		label:     "German",
		enTerms:   []string{"german", "deutsch"},
		zhTerms:   []string{"\u5fb7\u8bed", "\u5fb7\u6587"},
	},
	{
		canonical: "korean",
		iso2:      "ko",
		label:     "Korean",
		enTerms:   []string{"korean"},
		zhTerms:   []string{"\u97e9\u8bed", "\u97e9\u6587"},
	},
	{
		canonical: "portuguese",
		iso2:      "pt",
		label:     "Portuguese",
		enTerms:   []string{"portuguese"},
		zhTerms:   []string{"\u8461\u8404\u7259\u8bed", "\u8461\u8bed"},
	},
	{
		canonical: "italian",
		iso2:      "it",
		label:     "Italian",
		enTerms:   []string{"italian"},
		zhTerms:   []string{"\u610f\u5927\u5229\u8bed", "\u610f\u8bed"},
	},
	{
		canonical: "english",
		iso2:      "en",
		label:     "English",
		enTerms:   []string{"english"},
		zhTerms:   []string{"\u82f1\u8bed", "\u82f1\u6587"},
	},
	{
		canonical: "chinese",
		iso2:      "zh",
		label:     "Chinese",
		enTerms:   []string{"chinese", "mandarin", "cantonese"},
		zhTerms:   []string{"\u4e2d\u6587", "\u6c49\u8bed", "\u56fd\u8bed", "\u666e\u901a\u8bdd", "\u7ca4\u8bed"},
	},
	{
		canonical: "arabic",
		iso2:      "ar",
		label:     "Arabic",
		enTerms:   []string{"arabic"},
		zhTerms:   []string{"\u963f\u62c9\u4f2f\u8bed"},
	},
	{
		canonical: "russian",
		iso2:      "ru",
		label:     "Russian",
		enTerms:   []string{"russian"},
		zhTerms:   []string{"\u4fc4\u8bed"},
	},
	{
		canonical: "icelandic",
		iso2:      "is",
		label:     "Icelandic",
		enTerms:   []string{"icelandic"},
		zhTerms:   []string{"\u51b0\u5c9b\u8bed"},
	},
}

var aiTuneUnfamiliarEnTerms = []string{
	"unfamiliar", "don't understand", "dont understand", "cannot understand",
	"can't understand", "cant understand", "foreign language", "unknown language",
	"other language", "non-native",
}

var aiTuneUnfamiliarZhTerms = []string{
	"\u542c\u4e0d\u61c2", "\u964c\u751f\u8bed\u8a00", "\u5916\u8bed",
	"\u5c0f\u8bed\u79cd", "\u542c\u4e0d\u660e\u767d",
}

type countryRule struct {
	code    string
	label   string
	enTerms []string
	zhTerms []string
}

var aiTuneCountryRules = []countryRule{
	{code: "JP", label: "Japan", enTerms: []string{"tokyo", "japan", "osaka", "kyoto"}, zhTerms: []string{"\u4e1c\u4eac", "\u65e5\u672c", "\u5927\u962a", "\u4eac\u90fd"}},
	{code: "FR", label: "France", enTerms: []string{"paris", "france", "lyon"}, zhTerms: []string{"\u5df4\u9ece", "\u6cd5\u56fd"}},
	{code: "IS", label: "Iceland", enTerms: []string{"reykjavik", "iceland"}, zhTerms: []string{"\u96f7\u514b\u96c5\u672a\u514b", "\u51b0\u5c9b"}},
	{code: "PT", label: "Portugal", enTerms: []string{"lisbon", "portugal", "porto"}, zhTerms: []string{"\u91cc\u65af\u672c", "\u8461\u8404\u7259"}},
	{code: "KR", label: "South Korea", enTerms: []string{"south korea", "seoul", "korea", "busan"}, zhTerms: []string{"\u9996\u5c14", "\u97e9\u56fd"}},
	{code: "GB", label: "United Kingdom", enTerms: []string{"united kingdom", "london", "britain", "england", "uk", "bbc"}, zhTerms: []string{"\u4f26\u6566", "\u82f1\u56fd"}},
	{code: "BR", label: "Brazil", enTerms: []string{"sao paulo", "brazil", "rio"}, zhTerms: []string{"\u5df4\u897f", "\u91cc\u7ea6"}},
	{code: "EC", label: "Ecuador", enTerms: []string{"quito", "ecuador"}, zhTerms: []string{"\u57fa\u591a", "\u5384\u74dc\u591a\u5c14"}},
	{code: "US", label: "United States", enTerms: []string{"new york", "san francisco", "los angeles", "united states", "nyc", "chicago", "seattle", "usa", "america"}, zhTerms: []string{"\u7ebd\u7ea6", "\u65e7\u91d1\u5c71", "\u6d1b\u6749\u77f6", "\u7f8e\u56fd"}},
	{code: "DE", label: "Germany", enTerms: []string{"berlin", "germany", "munich"}, zhTerms: []string{"\u67cf\u6797", "\u5fb7\u56fd"}},
	{code: "IT", label: "Italy", enTerms: []string{"rome", "milan", "italy"}, zhTerms: []string{"\u7f57\u9a6c", "\u7c73\u5170", "\u610f\u5927\u5229"}},
	{code: "ES", label: "Spain", enTerms: []string{"madrid", "barcelona", "spain"}, zhTerms: []string{"\u9a6c\u5fb7\u91cc", "\u5df4\u585e\u7f57\u90a3", "\u897f\u73ed\u7259"}},
	{code: "AU", label: "Australia", enTerms: []string{"sydney", "melbourne", "australia"}, zhTerms: []string{"\u6089\u5c3c", "\u58a8\u5c14\u672c", "\u6fb3\u5927\u5229\u4e9a", "\u6fb3\u6d32"}},
	{code: "CA", label: "Canada", enTerms: []string{"toronto", "vancouver", "montreal", "canada"}, zhTerms: []string{"\u591a\u4f26\u591a", "\u6e29\u54e5\u534e", "\u52a0\u62ff\u5927"}},
	{code: "NL", label: "Netherlands", enTerms: []string{"amsterdam", "netherlands", "holland"}, zhTerms: []string{"\u963f\u59c6\u65af\u7279\u4e39", "\u8377\u5170"}},
	{code: "SE", label: "Sweden", enTerms: []string{"stockholm", "sweden"}, zhTerms: []string{"\u65af\u5fb7\u54e5\u5c14\u6469", "\u745e\u5178"}},
	{code: "NO", label: "Norway", enTerms: []string{"oslo", "norway"}, zhTerms: []string{"\u5965\u65af\u9646", "\u632a\u5a01"}},
	{code: "CH", label: "Switzerland", enTerms: []string{"zurich", "geneva", "switzerland"}, zhTerms: []string{"\u82cf\u9ece\u4e16", "\u745e\u58eb"}},
	{code: "MX", label: "Mexico", enTerms: []string{"mexico city", "mexico"}, zhTerms: []string{"\u58a8\u897f\u54e5"}},
	{code: "AR", label: "Argentina", enTerms: []string{"buenos aires", "argentina"}, zhTerms: []string{"\u963f\u6839\u5ef7", "\u5e03\u5b9c\u8bfa\u65af\u827e\u5229\u65af"}},
	{code: "CN", label: "China", enTerms: []string{"beijing", "shanghai", "china"}, zhTerms: []string{"\u5317\u4eac", "\u4e0a\u6d77", "\u4e2d\u56fd"}},
	{code: "TW", label: "Taiwan", enTerms: []string{"taipei", "taiwan"}, zhTerms: []string{"\u53f0\u5317", "\u53f0\u6e7e"}},
	{code: "HK", label: "Hong Kong", enTerms: []string{"hong kong"}, zhTerms: []string{"\u9999\u6e2f"}},
}

var aiTuneHiFiEnTerms = []string{"hi-fi", "hifi", "high quality", "lossless", "flac", "hq", "hd"}
var aiTuneHiFiZhTerms = []string{"\u9ad8\u97f3\u8d28", "\u65e0\u635f", "\u9ad8\u7801\u7387"}

// parseAITuneDeterministic provides a zero-dependency bilingual (English and
// Chinese) offline parser when no hot loopback LLM is loaded or available.
func parseAITuneDeterministic(req AITuneRequest, nowUTC time.Time) AITuneResponse {
	prompt := strings.TrimSpace(req.Prompt)
	lower := strings.ToLower(prompt)

	res := AITuneResponse{
		Tags:               []string{},
		ExcludeLanguages:   []string{},
		WhitelistLanguages: []string{},
		CountryCodes:       []string{},
		UsedLocalLLM:       false,
		ExternalBytes:      0,
	}

	var moodParts []string
	var explanationParts []string

	// 1. Time-of-day band converted relative to nowUTC.
	for _, band := range aiTuneTimeBands {
		if matchAnyEnTerm(lower, band.enTerms) || matchAnySubstring(prompt, band.zhTerms) {
			minOff, maxOff := computeUTCOffsetBand(nowUTC, band.localStart, band.localEnd)
			res.UTCOffsetMin = &minOff
			res.UTCOffsetMax = &maxOff
			moodParts = append(moodParts, band.label)
			explanationParts = append(explanationParts, fmt.Sprintf("local %s window (UTC%+.1f to UTC%+.1f)", strings.ToLower(band.label), minOff, maxOff))
			break
		}
	}

	// 2. Genres / tags.
	tagSet := map[string]struct{}{}
	for _, rule := range aiTuneTagRules {
		if matchAnyEnTerm(lower, rule.enTerms) || matchAnySubstring(prompt, rule.zhTerms) {
			for _, tag := range rule.tags {
				if _, exists := tagSet[tag]; !exists {
					tagSet[tag] = struct{}{}
					res.Tags = append(res.Tags, tag)
				}
			}
			if len(moodParts) < 3 {
				moodParts = append(moodParts, rule.label)
			}
		}
	}
	if len(res.Tags) > 0 {
		explanationParts = append(explanationParts, "genres: "+strings.Join(res.Tags, ", "))
	}

	// 3. Explicit language whitelist and unfamiliar-language exclusion.
	langSet := map[string]struct{}{}
	langISOByCanonical := map[string]string{}
	for _, rule := range aiTuneLanguageRules {
		if matchAnyEnTerm(lower, rule.enTerms) || matchAnySubstring(prompt, rule.zhTerms) {
			if _, exists := langSet[rule.canonical]; !exists {
				langSet[rule.canonical] = struct{}{}
				langISOByCanonical[rule.canonical] = rule.iso2
				res.WhitelistLanguages = append(res.WhitelistLanguages, rule.canonical)
			}
		}
	}
	if matchAnyEnTerm(lower, aiTuneUnfamiliarEnTerms) || matchAnySubstring(prompt, aiTuneUnfamiliarZhTerms) {
		seen := map[string]struct{}{}
		for _, ul := range req.UserLanguages {
			norm := strings.ToLower(strings.TrimSpace(ul))
			if norm == "" {
				continue
			}
			if isLanguageWhitelisted(norm, langSet, langISOByCanonical) {
				continue
			}
			if _, dup := seen[norm]; !dup {
				seen[norm] = struct{}{}
				res.ExcludeLanguages = append(res.ExcludeLanguages, norm)
			}
		}
		if len(res.ExcludeLanguages) > 0 {
			if len(moodParts) < 3 {
				moodParts = append(moodParts, "Unfamiliar")
			}
			explanationParts = append(explanationParts, "excluding familiar languages ("+strings.Join(res.ExcludeLanguages, ", ")+")")
		}
	}
	if len(res.WhitelistLanguages) > 0 {
		explanationParts = append(explanationParts, "languages: "+strings.Join(res.WhitelistLanguages, ", "))
	}

	// 4. Countries / cities.
	countrySet := map[string]struct{}{}
	var countryLabels []string
	for _, rule := range aiTuneCountryRules {
		if matchAnyEnTerm(lower, rule.enTerms) || matchCountryZhTerms(prompt, rule.zhTerms) {
			if _, exists := countrySet[rule.code]; !exists {
				countrySet[rule.code] = struct{}{}
				res.CountryCodes = append(res.CountryCodes, rule.code)
				countryLabels = append(countryLabels, rule.label)
			}
		}
	}
	if len(res.CountryCodes) > 0 {
		if len(moodParts) < 3 {
			moodParts = append(moodParts, countryLabels[0])
		}
		explanationParts = append(explanationParts, "regions: "+strings.Join(res.CountryCodes, ", "))
	}

	// 5. Audio quality / bitrate hint.
	if matchAnyEnTerm(lower, aiTuneHiFiEnTerms) || matchAnySubstring(prompt, aiTuneHiFiZhTerms) {
		bitrate := 192
		res.MinBitrateKbps = &bitrate
		explanationParts = append(explanationParts, "minimum 192 kbps audio quality")
	}

	if len(moodParts) == 0 {
		res.MoodLabel = "World Radio Mix"
	} else {
		res.MoodLabel = strings.Join(moodParts, " ")
	}
	if len(explanationParts) == 0 {
		res.Explanation = "Matched general global broadcast discovery using the offline rule parser."
	} else {
		res.Explanation = "Tuned offline for " + strings.Join(explanationParts, "; ") + "."
	}
	return res
}

// computeUTCOffsetBand maps a target local-hour window [localStart, localEnd]
// (wrapping past midnight when localEnd <= localStart) to a UTC offset band in
// [-12, 14] at nowUTC. When min > max, the band wraps across the dateline.
func computeUTCOffsetBand(nowUTC time.Time, localStart, localEnd float64) (float64, float64) {
	utcHour := float64(nowUTC.UTC().Hour()) + float64(nowUTC.UTC().Minute())/60.0
	end := localEnd
	if end <= localStart {
		end += 24.0
	}
	midLocal := (localStart + end) / 2.0
	halfSpan := (end - localStart) / 2.0

	center := wrapOffsetHour(midLocal - utcHour)
	minOff := center - halfSpan
	maxOff := center + halfSpan

	if minOff < -12.0 {
		if maxOff+24.0 <= 14.0 {
			minOff += 24.0
			maxOff += 24.0
		} else {
			minOff += 24.0
		}
	} else if maxOff > 14.0 {
		if minOff-24.0 >= -12.0 {
			minOff -= 24.0
			maxOff -= 24.0
		} else {
			maxOff -= 24.0
		}
	}
	return roundHalfHour(minOff), roundHalfHour(maxOff)
}

func wrapOffsetHour(offset float64) float64 {
	for offset > 12.0 {
		offset -= 24.0
	}
	for offset < -12.0 {
		offset += 24.0
	}
	return offset
}

func roundHalfHour(v float64) float64 {
	return math.Round(v*2.0) / 2.0
}

func isLanguageWhitelisted(userLang string, canonicalSet map[string]struct{}, isoByCanonical map[string]string) bool {
	if _, ok := canonicalSet[userLang]; ok {
		return true
	}
	primary, _, _ := strings.Cut(userLang, "-")
	for canonical, iso2 := range isoByCanonical {
		if userLang == iso2 || primary == iso2 || primary == canonical {
			return true
		}
	}
	return false
}

func matchAnySubstring(text string, terms []string) bool {
	for _, term := range terms {
		if term != "" && strings.Contains(text, term) {
			return true
		}
	}
	return false
}

// matchCountryZhTerms avoids matching a country name when it immediately
// precedes the Chinese character for "language" (\u8bed), such as matching
// Spain inside "Spanish language".
func matchCountryZhTerms(text string, terms []string) bool {
	const langSuffix = "\u8bed"
	for _, term := range terms {
		if term == "" {
			continue
		}
		search := text
		for {
			idx := strings.Index(search, term)
			if idx < 0 {
				break
			}
			after := search[idx+len(term):]
			if !strings.HasPrefix(after, langSuffix) {
				return true
			}
			search = after
		}
	}
	return false
}

func matchAnyEnTerm(lower string, terms []string) bool {
	for _, term := range terms {
		if containsWordTerm(lower, term) {
			return true
		}
	}
	return false
}

func containsWordTerm(lower, term string) bool {
	if term == "" {
		return false
	}
	offset := 0
	for {
		idx := strings.Index(lower[offset:], term)
		if idx < 0 {
			return false
		}
		start := offset + idx
		end := start + len(term)
		leftOK := start == 0 || !isASCIIWordByte(lower[start-1])
		rightOK := end == len(lower) || !isASCIIWordByte(lower[end])
		if leftOK && rightOK {
			return true
		}
		offset = start + 1
	}
}

func isASCIIWordByte(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
}

func tryAITuneWithLocalLLM(ctx context.Context, llm LocalLLM, req AITuneRequest, nowUTC time.Time) (AITuneResponse, bool) {
	if llm == nil || !llm.Available() {
		return AITuneResponse{}, false
	}
	systemPrompt := "You are a local World Radio tuning assistant. Convert the user's mood, time-of-day, region, genre, or language request into strict JSON filter parameters. Return ONLY a single JSON object with keys: utc_offset_min (number or null, -12..14), utc_offset_max (number or null, -12..14), tags (array of lowercase genre tags), exclude_languages (array of lowercase language names/codes), whitelist_languages (array of lowercase language names), country_codes (array of uppercase 2-letter ISO-3166 codes), min_bitrate_kbps (integer or null), mood_label (short 2-4 word title), explanation (1 concise sentence)."
	userPayload, _ := json.Marshal(map[string]any{
		"prompt":         strings.TrimSpace(req.Prompt),
		"now_utc_iso":    nowUTC.UTC().Format(time.RFC3339),
		"user_languages": req.UserLanguages,
	})
	completion, err := llm.Complete(ctx, LLMCompletionRequest{
		SystemPrompt: systemPrompt,
		UserPrompt:   string(userPayload),
		JSONSchema:   aiTuneJSONSchema(),
	})
	if err != nil || strings.TrimSpace(completion.Content) == "" {
		return AITuneResponse{}, false
	}
	parsed, ok := parseAITuneLLMJSON(completion.Content)
	if !ok {
		return AITuneResponse{}, false
	}
	parsed.UsedLocalLLM = true
	parsed.LLMModel = completion.Model
	parsed.ExternalBytes = 0
	return parsed, true
}

func aiTuneJSONSchema() map[string]any {
	return map[string]any{
		"name":   "world_radio_ai_tune",
		"strict": true,
		"schema": map[string]any{
			"type":                 "object",
			"additionalProperties": false,
			"required": []string{
				"utc_offset_min",
				"utc_offset_max",
				"tags",
				"exclude_languages",
				"whitelist_languages",
				"country_codes",
				"min_bitrate_kbps",
				"mood_label",
				"explanation",
			},
			"properties": map[string]any{
				"utc_offset_min":      map[string]any{"type": []string{"number", "null"}},
				"utc_offset_max":      map[string]any{"type": []string{"number", "null"}},
				"tags":                map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
				"exclude_languages":   map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
				"whitelist_languages": map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
				"country_codes":       map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
				"min_bitrate_kbps":    map[string]any{"type": []string{"integer", "null"}},
				"mood_label":          map[string]any{"type": "string"},
				"explanation":         map[string]any{"type": "string"},
			},
		},
	}
}

func parseAITuneLLMJSON(raw string) (AITuneResponse, bool) {
	cleaned := extractJSONObject(raw)
	if cleaned == "" {
		return AITuneResponse{}, false
	}
	var wire struct {
		UTCOffsetMin       *float64 `json:"utc_offset_min"`
		UTCOffsetMax       *float64 `json:"utc_offset_max"`
		Tags               []string `json:"tags"`
		ExcludeLanguages   []string `json:"exclude_languages"`
		WhitelistLanguages []string `json:"whitelist_languages"`
		CountryCodes       []string `json:"country_codes"`
		MinBitrateKbps     *int     `json:"min_bitrate_kbps"`
		MoodLabel          string   `json:"mood_label"`
		Explanation        string   `json:"explanation"`
	}
	if err := json.Unmarshal([]byte(cleaned), &wire); err != nil {
		return AITuneResponse{}, false
	}
	res := AITuneResponse{
		Tags:               sanitizeLowerTokens(wire.Tags, 8),
		ExcludeLanguages:   sanitizeLowerTokens(wire.ExcludeLanguages, 8),
		WhitelistLanguages: sanitizeLowerTokens(wire.WhitelistLanguages, 8),
		CountryCodes:       sanitizeCountryCodes(wire.CountryCodes, 8),
		MoodLabel:          strings.TrimSpace(wire.MoodLabel),
		Explanation:        strings.TrimSpace(wire.Explanation),
	}
	if wire.UTCOffsetMin != nil && wire.UTCOffsetMax != nil &&
		!math.IsNaN(*wire.UTCOffsetMin) && !math.IsInf(*wire.UTCOffsetMin, 0) &&
		!math.IsNaN(*wire.UTCOffsetMax) && !math.IsInf(*wire.UTCOffsetMax, 0) &&
		*wire.UTCOffsetMin >= -12 && *wire.UTCOffsetMin <= 14 &&
		*wire.UTCOffsetMax >= -12 && *wire.UTCOffsetMax <= 14 {
		minV := roundHalfHour(*wire.UTCOffsetMin)
		maxV := roundHalfHour(*wire.UTCOffsetMax)
		res.UTCOffsetMin = &minV
		res.UTCOffsetMax = &maxV
	}
	if wire.MinBitrateKbps != nil && *wire.MinBitrateKbps >= 16 && *wire.MinBitrateKbps <= 1411 {
		v := *wire.MinBitrateKbps
		res.MinBitrateKbps = &v
	}
	if res.MoodLabel == "" && len(res.Tags) == 0 && len(res.CountryCodes) == 0 &&
		len(res.WhitelistLanguages) == 0 && len(res.ExcludeLanguages) == 0 && res.UTCOffsetMin == nil {
		return AITuneResponse{}, false
	}
	if res.MoodLabel == "" {
		res.MoodLabel = "AI Tuned Radio"
	}
	if res.Explanation == "" {
		res.Explanation = "Tuned on-device with the local LLM."
	}
	return res, true
}

func extractJSONObject(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimPrefix(trimmed, "```json")
	trimmed = strings.TrimPrefix(trimmed, "```")
	trimmed = strings.TrimSuffix(trimmed, "```")
	trimmed = strings.TrimSpace(trimmed)
	start := strings.IndexByte(trimmed, '{')
	end := strings.LastIndexByte(trimmed, '}')
	if start < 0 || end < start {
		return ""
	}
	return trimmed[start : end+1]
}

func sanitizeLowerTokens(items []string, maxCount int) []string {
	out := make([]string, 0, min(len(items), maxCount))
	seen := make(map[string]struct{}, len(items))
	for _, raw := range items {
		norm := strings.ToLower(strings.TrimSpace(raw))
		if norm == "" || len(norm) > 32 {
			continue
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
		if len(out) >= maxCount {
			break
		}
	}
	return out
}

func sanitizeCountryCodes(items []string, maxCount int) []string {
	out := make([]string, 0, min(len(items), maxCount))
	seen := make(map[string]struct{}, len(items))
	for _, raw := range items {
		norm := strings.ToUpper(strings.TrimSpace(raw))
		if len(norm) != 2 || !unicode.IsLetter(rune(norm[0])) || !unicode.IsLetter(rune(norm[1])) {
			continue
		}
		if norm[0] < 'A' || norm[0] > 'Z' || norm[1] < 'A' || norm[1] > 'Z' {
			continue
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
		if len(out) >= maxCount {
			break
		}
	}
	return out
}

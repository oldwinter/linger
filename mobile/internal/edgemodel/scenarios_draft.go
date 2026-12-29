package edgemodel

import (
	"context"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
)

// --- Scenario D: Pre-Send Polish & Local Secret Guard ---

type secretRule struct {
	kind     string
	label    string
	severity string
	re       *regexp.Regexp
}

var secretRules = []secretRule{
	{"private_key", "Private Key", "high", regexp.MustCompile(`-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----`)},
	{"openai_key", "OpenAI API Key", "high", regexp.MustCompile(`\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b`)},
	{"anthropic_key", "Anthropic API Key", "high", regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{16,}\b`)},
	{"github_token", "GitHub Token", "high", regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b`)},
	{"aws_access_key", "AWS Access Key", "high", regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`)},
	{"slack_token", "Slack Token", "high", regexp.MustCompile(`\bxox[baprs]-[A-Za-z0-9-]{10,}\b`)},
	{"google_api_key", "Google API Key", "high", regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}\b`)},
	{"stripe_key", "Stripe Live Key", "high", regexp.MustCompile(`\b(?:sk|rk)_live_[0-9a-zA-Z]{16,}\b`)},
	{"companion_token", "LingerX Companion Token", "high", regexp.MustCompile(`\blmc_[A-Za-z0-9_-]{16,}\b`)},
	{"jwt_token", "JWT Bearer Token", "high", regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`)},
	{"bearer_header", "Bearer Authorization", "high", regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b`)},
	{"credential_url", "Credential URL", "high", regexp.MustCompile(`\b(?:postgres|postgresql|mysql|mongodb|redis|https?)://[^/\s:@]+:[^/\s@]{4,}@[^\s]+`)},
	{"generic_secret", "Secret Assignment", "medium", regexp.MustCompile(`(?i)\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|db_pass)\s*[:=]\s*["']?[^\s"']{8,}["']?`)},
}

//nolint:misspell // intentional mobile typo correction dictionary keys
var mobileTypoDict = map[string]string{
	"teh":         "the",
	"becuase":     "because",
	"beacuse":     "because",
	"thier":       "their",
	"recieve":     "receive",
	"seperate":    "separate",
	"occured":     "occurred",
	"definately":  "definitely",
	"acheive":     "achieve",
	"untill":      "until",
	"wierd":       "weird",
	"adress":      "address",
	"enviroment":  "environment",
	"deply":       "deploy",
	"deployemnt":  "deployment",
	"dont":        "don't",
	"cant":        "can't",
	"wont":        "won't",
	"didnt":       "didn't",
	"doesnt":      "doesn't",
	"isnt":        "isn't",
	"arent":       "aren't",
	"wasnt":       "wasn't",
	"werent":      "weren't",
	"shouldnt":    "shouldn't",
	"wouldnt":     "wouldn't",
	"couldnt":     "couldn't",
	"im":          "I'm",
	"ive":         "I've",
	"id":          "id",
	"thats":       "that's",
	"theres":      "there's",
	"lets":        "let's",
	"pls":         "please",
	"plz":         "please",
	"thx":         "thanks",
	"tommorrow":   "tomorrow",
	"tomorow":     "tomorrow",
	"calender":    "calendar",
	"mesage":      "message",
	"repsonse":    "response",
	"permisson":   "permission",
	"docuemnt":    "document",
	"succesfully": "successfully",
}

// GuardAndPolishDraft checks an outgoing chat draft locally for accidental secrets
// and produces both a redacted copy and an offline typo/punctuation polish suggestion.
func (m *EdgeModel) GuardAndPolishDraft(ctx context.Context, draft string) (DraftGuardResult, error) {
	start := time.Now()
	prefs := m.Preferences()
	findings := detectSecrets(draft)
	redacted := redactSecrets(draft, findings)
	polished, notes := polishDraftOffline(draft)

	backend := BackendBuiltin
	// Never send a draft containing detected secrets even to a local bridge unless redacted.
	if len(findings) == 0 && strings.TrimSpace(draft) != "" {
		bCtx, cancel := context.WithTimeout(ctx, 1600*time.Millisecond)
		defer cancel()
		if bridge, kind, release := m.acquireBridgeForModel(bCtx, ModelTinyText05B); bridge != nil {
			defer release()
			req := m.buildScenarioTextRequest(
				ModelTinyText05B,
				"Fix typos and polish tone concisely while preserving @mentions, /skills, URLs, and code verbatim. Return only the polished message.",
				draft,
				240,
				0.1,
			)
			resp, err := bridge.GenerateText(bCtx, req)
			cleanedResp := cleanScenarioCompletion(resp.Text, req.Stop)
			if err == nil && cleanedResp != "" {
				polished = cleanedResp
				backend = kind
				if polished != strings.TrimSpace(draft) && len(notes) == 0 {
					notes = append(notes, "Tone & clarity refined on-device")
				}
			}
		}
	}

	mode := prefs.EffectiveSecretGuardMode()
	blocked := len(findings) > 0 && mode != "warn"
	warnOnly := len(findings) > 0 && mode == "warn"

	return DraftGuardResult{
		Original:      draft,
		Polished:      polished,
		Redacted:      redacted,
		PolishChanged: strings.TrimSpace(polished) != strings.TrimSpace(draft),
		PolishNotes:   notes,
		Findings:      findings,
		Blocked:       blocked,
		WarnOnly:      warnOnly,
		Backend:       backend,
		LatencyMs:     time.Since(start).Milliseconds(),
	}, nil
}

func detectSecrets(text string) []SecretFinding {
	if strings.TrimSpace(text) == "" {
		return nil
	}
	var raw []SecretFinding
	for _, rule := range secretRules {
		locs := rule.re.FindAllStringIndex(text, -1)
		for _, loc := range locs {
			snippet := text[loc[0]:loc[1]]
			raw = append(raw, SecretFinding{
				Kind:     rule.kind,
				Label:    rule.label,
				Masked:   maskSecretValue(snippet),
				Start:    loc[0],
				End:      loc[1],
				Severity: rule.severity,
			})
		}
	}
	if len(raw) == 0 {
		return nil
	}
	// Sort by start offset and drop overlapping lower-priority spans.
	sort.Slice(raw, func(i, j int) bool {
		if raw[i].Start != raw[j].Start {
			return raw[i].Start < raw[j].Start
		}
		return (raw[i].End - raw[i].Start) > (raw[j].End - raw[j].Start)
	})
	var out []SecretFinding
	for _, f := range raw {
		if len(out) > 0 && f.Start < out[len(out)-1].End {
			continue
		}
		out = append(out, f)
	}
	return out
}

func redactSecrets(text string, findings []SecretFinding) string {
	if len(findings) == 0 {
		return text
	}
	var b strings.Builder
	cursor := 0
	for _, f := range findings {
		if f.Start < cursor || f.End > len(text) {
			continue
		}
		b.WriteString(text[cursor:f.Start])
		b.WriteString("[REDACTED:")
		b.WriteString(strings.ToUpper(f.Kind))
		b.WriteByte(']')
		cursor = f.End
	}
	b.WriteString(text[cursor:])
	return b.String()
}

func maskSecretValue(s string) string {
	s = strings.TrimSpace(s)
	if len(s) <= 8 {
		return "****"
	}
	if strings.HasPrefix(s, "-----BEGIN") {
		return "-----BEGIN ... PRIVATE KEY-----"
	}
	return s[:4] + "..." + s[len(s)-4:]
}

func polishDraftOffline(draft string) (string, []string) {
	trimmed := strings.TrimSpace(draft)
	if trimmed == "" {
		return "", nil
	}
	var notes []string
	fixedTypos := 0
	collapsedSpaces := false
	capitalized := false

	// Preserve inline code spans verbatim by splitting on backticks.
	segments := strings.Split(trimmed, "`")
	for si := 0; si < len(segments); si += 2 {
		lines := strings.Split(segments[si], "\n")
		for li, line := range lines {
			origLine := line
			if strings.Contains(line, "  ") {
				line = multiSpaceRe.ReplaceAllString(line, " ")
				if line != origLine {
					collapsedSpaces = true
				}
			}
			tokens := strings.Split(line, " ")
			for ti, tok := range tokens {
				if tok == "" || strings.HasPrefix(tok, "@") || strings.HasPrefix(tok, "/") ||
					strings.HasPrefix(tok, "http://") || strings.HasPrefix(tok, "https://") ||
					strings.Contains(tok, "://") {
					continue
				}
				lead, core, trail := splitPunctuation(tok)
				if core == "" {
					continue
				}
				low := strings.ToLower(core)
				if repl, ok := mobileTypoDict[low]; ok && repl != low {
					tokens[ti] = lead + matchWordCase(core, repl) + trail
					fixedTypos++
				} else if core == "i" && (ti > 0 || len(tokens) > 1) {
					tokens[ti] = lead + "I" + trail
					fixedTypos++
				}
			}
			joined := strings.TrimSpace(strings.Join(tokens, " "))
			if joined != "" && li == 0 && si == 0 && !strings.HasPrefix(joined, "@") && !strings.HasPrefix(joined, "/") && !strings.HasPrefix(joined, "http") {
				capLine := capitalizeFirst(joined)
				if capLine != joined {
					joined = capLine
					capitalized = true
				}
			}
			lines[li] = joined
		}
		segments[si] = strings.Join(lines, "\n")
	}

	out := strings.Join(segments, "`")
	// Add clean terminal period for multi-word plain prose sentences (never touching slash commands or URLs).
	if len(strings.Fields(out)) >= 4 && !strings.HasPrefix(out, "/") && !strings.HasSuffix(out, "`") {
		last := out[len(out)-1]
		if !strings.ContainsRune(".!?:;)\"'", rune(last)) && !strings.Contains(out[maxInt(0, len(out)-20):], "http") {
			out += "."
			notes = append(notes, "Added terminal punctuation")
		}
	}
	if fixedTypos > 0 {
		notes = append(notes, fmt.Sprintf("Fixed %d typo(s)", fixedTypos))
	}
	if collapsedSpaces {
		notes = append(notes, "Normalized extra spacing")
	}
	if capitalized {
		notes = append(notes, "Capitalized sentence start")
	}
	return out, notes
}

func splitPunctuation(tok string) (lead, core, trail string) {
	runes := []rune(tok)
	start := 0
	for start < len(runes) && !unicode.IsLetter(runes[start]) && !unicode.IsDigit(runes[start]) {
		start++
	}
	end := len(runes)
	for end > start && !unicode.IsLetter(runes[end-1]) && !unicode.IsDigit(runes[end-1]) {
		end--
	}
	return string(runes[:start]), string(runes[start:end]), string(runes[end:])
}

func matchWordCase(orig, repl string) string {
	runes := []rune(orig)
	if len(runes) == 0 {
		return repl
	}
	if unicode.IsUpper(runes[0]) && !strings.HasPrefix(repl, "I'") {
		return capitalizeFirst(repl)
	}
	return repl
}

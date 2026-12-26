package agentpackage

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

type secretRule struct {
	name            string
	severity        string
	pattern         *regexp.Regexp
	literalHints    []string
	lowerHints      []string
	requireAssignOp bool
}

func (r secretRule) mightMatch(line, lowerLine string, hasAssignOp bool) bool {
	if r.requireAssignOp && !hasAssignOp {
		return false
	}
	if len(r.literalHints) > 0 {
		matched := false
		for _, h := range r.literalHints {
			if strings.Contains(line, h) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	if len(r.lowerHints) > 0 {
		matched := false
		for _, h := range r.lowerHints {
			if strings.Contains(lowerLine, h) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func isTokenBodyByte(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') ||
		b == '+' || b == '/' || b == '_' || b == '-'
}

func findTokenSpans(s string, minBody, maxEq int) [][2]int {
	var out [][2]int
	n := len(s)
	for i := 0; i < n; {
		if !isTokenBodyByte(s[i]) {
			i++
			continue
		}
		start := i
		for i < n && isTokenBodyByte(s[i]) {
			i++
		}
		if i-start < minBody {
			continue
		}
		eq := 0
		for i < n && s[i] == '=' && (maxEq < 0 || eq < maxEq) {
			i++
			eq++
		}
		out = append(out, [2]int{start, i})
	}
	return out
}

func asciiLowerString(s string) string {
	for i := 0; i < len(s); i++ {
		if s[i] >= 'A' && s[i] <= 'Z' {
			b := []byte(s)
			for j := i; j < len(b); j++ {
				if b[j] >= 'A' && b[j] <= 'Z' {
					b[j] += 'a' - 'A'
				}
			}
			return string(b)
		}
	}
	return s
}

var secretRules = []secretRule{
	{
		name:       "pem_private_key",
		severity:   "critical",
		pattern:    regexp.MustCompile(`(?i)-----(?:BEGIN|END) [A-Z0-9 _-]*(?:PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----|PuTTY-User-Key-File-[23]:`),
		lowerHints: []string{"-----", "putty-user-key-file-"},
	},
	{
		name:         "url_credentials",
		severity:     "critical",
		pattern:      regexp.MustCompile(`(?i)\b(?:https?|wss?|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?|ftps?|sftp|ssh|smtps?|imaps?|ldaps?)://[^/\s:@"'` + "`" + `]+:[^/\s@"'` + "`" + `]+@`),
		literalHints: []string{"://"},
	},
	{
		name:         "anthropic_api_key",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{12,}`),
		literalHints: []string{"sk-ant-"},
	},
	{
		name:         "openai_api_key",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}`),
		literalHints: []string{"sk-"},
	},
	{
		name:         "stripe_secret_key",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\b(?:sk_live_|rk_live_|whsec_)[A-Za-z0-9_]{12,}`),
		literalHints: []string{"sk_live_", "rk_live_", "whsec_"},
	},
	{
		name:         "github_token",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}`),
		literalHints: []string{"ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"},
	},
	{
		name:         "gitlab_token",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\bglpat-[A-Za-z0-9_-]{16,}`),
		literalHints: []string{"glpat-"},
	},
	{
		name:         "slack_token",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\b(?:xox[bpeaors]|xapp)-[A-Za-z0-9-]{10,}`),
		literalHints: []string{"xox", "xapp-"},
	},
	{
		name:       "slack_webhook_url",
		severity:   "critical",
		pattern:    regexp.MustCompile(`(?i)https?://hooks\.slack\.com/services/[A-Za-z0-9/_-]{12,}`),
		lowerHints: []string{"hooks.slack.com/services/"},
	},
	{
		name:       "discord_webhook_url",
		severity:   "critical",
		pattern:    regexp.MustCompile(`(?i)https?://(?:canary\.|ptb\.)?discord(?:app)?\.com/api/webhooks/\d{16,}/[A-Za-z0-9_-]{20,}`),
		lowerHints: []string{"/api/webhooks/"},
	},
	{
		name:         "aws_access_key",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`),
		literalHints: []string{"AKIA", "ASIA"},
	},
	{
		name:         "google_api_key",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}`),
		literalHints: []string{"AIza"},
	},
	{
		name:         "google_oauth_credential",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\b(?:ya29\.[0-9A-Za-z._-]{20,}|1//[0-9A-Za-z_-]{20,}|GOCSPX-[0-9A-Za-z_-]{20,})`),
		literalHints: []string{"ya29.", "1//", "GOCSPX-"},
	},
	{
		name:         "telegram_bot_token",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\b\d{8,10}:[A-Za-z0-9_-]{35}\b`),
		literalHints: []string{":"},
	},
	{
		name:         "sendgrid_api_key",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b`),
		literalHints: []string{"SG."},
	},
	{
		name:         "huggingface_token",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\bhf_[A-Za-z0-9]{20,}\b`),
		literalHints: []string{"hf_"},
	},
	{
		name:         "npm_token",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\bnpm_[A-Za-z0-9]{20,}\b`),
		literalHints: []string{"npm_"},
	},
	{
		name:         "pypi_token",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\bpypi-[A-Za-z0-9_-]{20,}\b`),
		literalHints: []string{"pypi-"},
	},
	{
		name:         "linear_api_key",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\blin_api_[A-Za-z0-9]{20,}\b`),
		literalHints: []string{"lin_api_"},
	},
	{
		name:         "linger_credential",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\b(?:th_agent_|th_run_|th_sess_|th_svc_)[A-Za-z0-9._-]{16,}\b`),
		literalHints: []string{"th_agent_", "th_run_", "th_sess_", "th_svc_"},
	},
	{
		name:         "jwt_token",
		severity:     "critical",
		pattern:      regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`),
		literalHints: []string{"eyJ"},
	},
	{
		name:       "bearer_token",
		severity:   "high",
		pattern:    regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*`),
		lowerHints: []string{"bearer"},
	},
	{
		name:       "basic_auth_header",
		severity:   "high",
		pattern:    regexp.MustCompile(`(?i)\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}`),
		lowerHints: []string{"basic"},
	},
	{
		name:            "env_secret_assignment",
		severity:        "high",
		pattern:         regexp.MustCompile(`(?i)(?:^|[\s,{(\[;\x60|])["']?(?:[A-Z0-9_-]*?(?:api[_-]?key|api[_-]?token|api[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|oauth[_-]?(?:token|secret)|bot[_-]?token|session[_-]?token|client[_-]?secret|app[_-]?secret|webhook[_-]?secret|signing[_-]?secret|signing[_-]?key|encryption[_-]?key|master[_-]?key|private[_-]?key|secret[_-]?key|secret[_-]?access[_-]?key|password|passwd|pgpassword|passphrase|mnemonic|(?:seed|recovery|secret)[_\s-]?phrase|bearer[_-]?token))["']?\s*[:=]\s*(?:"([^"\r\n]{8,})"|'([^'\r\n]{8,})'|(\$\{[A-Za-z_][A-Za-z0-9_]*\}|[^\s"'\x60,;)}\]]{8,}))`),
		lowerHints:      []string{"key", "token", "secret", "pass", "mnemonic", "phrase"},
		requireAssignOp: true,
	},
}

var (
	unquotedPassphraseLinePattern = regexp.MustCompile(`(?i)^\s*(?:[-*]\s+)?(?:export\s+)?(?:(?:master|backup|wallet|vault|db|database|ssh|gpg|pgp|root|admin|login|account|encryption)\s+)?([A-Z0-9_-]*?(?:password|passwd|pgpassword|passphrase|mnemonic|(?:seed|recovery|secret)[_\s-]?phrase))\s*([:=])\s*([^\s"'\x60][^#\r\n]*\s+[^\s"'\x60][^#\r\n]*)$`)

	benignProseInstructionHints = []string{
		"keychain", "secret manager", "secrets manager", "1password", "bitwarden", "hashicorp",
		"read from", "load from", "fetch from", "pull from", "get from", "obtain from", "set from",
		"stored in", "configured in", "managed by", "provided by", "supplied by", "injected ",
		"never commit", "do not commit", "don't commit", "never share", "do not share", "don't share", "share in chat",
		"ask the ", "ask user", "prompt user", "at runtime", "before running", "during setup",
		"environment variable", "env var", "see docs", "refer to", "contact admin", "rotate every",
	}

	passphraseOrMnemonicKeySubstrings = []string{
		"password", "passwd", "pgpassword", "passphrase", "mnemonic",
		"seed_phrase", "seed-phrase", "seed phrase",
		"recovery_phrase", "recovery-phrase", "recovery phrase",
		"secret_phrase", "secret-phrase", "secret phrase",
	}
)

var (
	urlExtractorPattern    = regexp.MustCompile(`(?i)(?:https?|wss?|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?|ftps?|sftp)://[^\s"'` + "`" + `<>)\]]+`)
	percentEncodedPattern  = regexp.MustCompile(`[^\s"'` + "`" + `<>)\]]*%[0-9A-Fa-f]{2}[^\s"'` + "`" + `<>)\]]*`)
	inlineEscapePattern    = regexp.MustCompile(`\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|/)`)
	envVarTemplatePattern  = regexp.MustCompile(`^\$(?:[A-Z_][A-Z0-9_]{0,63}|\{(?:[A-Z_][A-Z0-9_]{0,63}|[a-z_][a-z0-9_]{0,63})\})$`)
	bracketTemplatePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.\s-]{0,63}$`)
	multilineBase64Line    = regexp.MustCompile(`^[A-Za-z0-9+/_-]{16,}={0,2}$`)
	uuidPattern            = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	pureHexPattern         = regexp.MustCompile(`(?i)^[0-9a-f]+$`)
	sriHashPattern         = regexp.MustCompile(`(?i)^sha(?:256|384|512)-[A-Za-z0-9+/_-]{24,}=*$`)
	assignmentKeyPattern   = regexp.MustCompile(`([A-Za-z0-9_.-]+)["']?\s*[:=]\s*["'\x60]?$`)
	markdownFencePattern   = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})")

	// Precise credential query parameter names; bare "key" is excluded to avoid
	// false positives on benign parameters such as project_key or cache_key.
	secretQueryKeyFragments = []string{
		"api_key", "apikey", "access_key", "secret_key", "private_key",
		"auth_key", "client_key", "app_key", "session_key", "signing_key",
		"encryption_key", "master_key", "token", "access_token", "auth_token",
		"refresh_token", "id_token", "secret", "password", "passwd",
		"auth", "sig", "signature", "x-api-key", "x_api_key",
		"x-amz-security-token", "x-amz-signature", "x-goog-signature", "x-goog-credential",
	}

	exactBenignPlaceholders = map[string]bool{
		"unset": true,
		"none":  true,
		"null":  true,
		"false": true,
		"true":  true,
	}

	benignPlaceholderSubstrings = []string{
		"redacted", "placeholder", "example", "changeme", "your_", "your-",
		"replace_me", "replace-me", "dummy", "sample",
	}

	fencedCodePlaceholderSubstrings = []string{
		"demo", "fake", "mock", "test_key", "test-key", "test_token", "test-token",
		"1234567890", "abcdef",
	}

	knownBenignVendorExamples = map[string]bool{
		"akiaiosfodnn7example": true,
	}

	vendorRulePrefixes = map[string][]string{
		"anthropic_api_key":       {"sk-ant-"},
		"openai_api_key":          {"sk-proj-", "sk-svcacct-", "sk-admin-", "sk-"},
		"stripe_secret_key":       {"sk_live_", "rk_live_", "whsec_"},
		"github_token":            {"github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_"},
		"gitlab_token":            {"glpat-"},
		"slack_token":             {"xoxb-", "xoxp-", "xoxe-", "xoxa-", "xoxo-", "xoxr-", "xoxs-", "xapp-"},
		"aws_access_key":          {"AKIA", "ASIA"},
		"google_api_key":          {"AIza"},
		"google_oauth_credential": {"ya29.", "1//", "GOCSPX-"},
		"sendgrid_api_key":        {"SG."},
		"huggingface_token":       {"hf_"},
		"npm_token":               {"npm_"},
		"pypi_token":              {"pypi-"},
		"linear_api_key":          {"lin_api_"},
		"linger_credential":       {"th_agent_", "th_run_", "th_sess_", "th_svc_"},
	}

	benignHashAndResourceKeys = map[string]bool{
		"sha":             true,
		"sha1":            true,
		"sha256":          true,
		"sha384":          true,
		"sha512":          true,
		"commit":          true,
		"commit_sha":      true,
		"baseline":        true,
		"baseline_commit": true,
		"checksum":        true,
		"digest":          true,
		"etag":            true,
		"fingerprint":     true,
		"integrity":       true,
		"sri":             true,
		"rev":             true,
		"revision":        true,
		"head":            true,
		"ref":             true,
		"content_hash":    true,
		"doc_id":          true,
		"sheet_id":        true,
		"spreadsheet_id":  true,
		"drive_id":        true,
		"folder_id":       true,
		"file_id":         true,
		"figma_id":        true,
		"figma_file_key":  true,
		"youtube_id":      true,
		"video_id":        true,
		"presentation_id": true,
		"document_id":     true,
		"page_id":         true,
		"database_id":     true,
		"notion_id":       true,
		"calendar_id":     true,
		"workspace_id":    true,
		"project_id":      true,
		"channel_id":      true,
		"message_id":      true,
		"thread_id":       true,
		"room_id":         true,
		"actor_id":        true,
		"tenant_id":       true,
		"agent_id":        true,
		"computer_id":     true,
		"grant_id":        true,
		"run_id":          true,
		"task_id":         true,
		"work_item_id":    true,
	}

	benignResourceHosts = []string{
		"docs.google.com",
		"sheets.google.com",
		"slides.google.com",
		"drive.google.com",
		"figma.com",
		"www.figma.com",
		"youtube.com",
		"www.youtube.com",
		"youtu.be",
		"notion.so",
		"www.notion.so",
		"github.com",
		"gitlab.com",
		"linear.app",
	}

	benignResourceLineHints = []string{
		"google doc", "google sheet", "google drive", "google slide",
		"spreadsheet", "figma", "youtube", "youtu.be", "sri hash", "integrity=",
	}

	secretKeySubstrings = []string{
		"secret", "token", "password", "passwd", "passphrase", "mnemonic",
		"seed_phrase", "recovery_phrase", "api_key", "apikey",
		"auth", "private_key", "access_key", "signing_key", "encryption_key",
		"master_key", "credential", "bearer", "cookie",
	}
)

type lineSecretMatch struct {
	start       int
	end         int
	redactStart int
	redactEnd   int
	rule        string
	severity    string
	matchLen    int
}

// ScanFiles runs the multi-pattern and high-entropy secret scanner across every
// text file in deterministic path order, skipping validated binary assets.
// Findings never contain matched secret values.
func ScanFiles(files map[string][]byte) []SecretFinding {
	paths := make([]string, 0, len(files))
	for name := range files {
		paths = append(paths, name)
	}
	slices.Sort(paths)

	findings := make([]SecretFinding, 0)
	for _, file := range paths {
		raw := files[file]
		if isPDFBinaryAsset(file, raw) {
			findings = append(findings, scanPDFContent(file, raw)...)
			continue
		}
		if shouldSkipBinaryScan(file, raw) {
			continue
		}
		findings = append(findings, ScanContent(file, string(raw))...)
	}
	return findings
}

// RedactFiles replaces detected secret values in text files with
// "[REDACTED:<rule>]" inside a fresh in-memory copy of files without mutating
// the input map or any live database state.
func RedactFiles(files map[string][]byte) (map[string][]byte, []RedactionItem) {
	paths := make([]string, 0, len(files))
	for name := range files {
		paths = append(paths, name)
	}
	slices.Sort(paths)

	out := make(map[string][]byte, len(files))
	redactions := make([]RedactionItem, 0)
	for _, file := range paths {
		raw := files[file]
		if shouldSkipBinaryScan(file, raw) || isPDFBinaryAsset(file, raw) {
			out[file] = append([]byte(nil), raw...)
			continue
		}
		redacted, items := redactContent(file, string(raw))
		out[file] = []byte(redacted)
		redactions = append(redactions, items...)
	}
	return out, redactions
}

// ScanContent scans one UTF-8 file line-by-line for credentials, secret URLs,
// private keys, JWTs, bearer/basic headers, env-style assignments, and
// high-entropy opaque secrets. Returned findings strictly omit secret values
// while providing safe redacted line context.
func ScanContent(file, content string) []SecretFinding {
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	findings := make([]SecretFinding, 0)
	seen := make(map[string]struct{})

	record := func(lineNo, col int, rule, severity string, matchLen int, snippet string) {
		key := fmt.Sprintf("%s:%d:%d:%s", file, lineNo, col, rule)
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		findings = append(findings, SecretFinding{
			File:            file,
			Line:            lineNo,
			Column:          col,
			Rule:            rule,
			Severity:        severity,
			MaskedLocation:  fmt.Sprintf("%s:%d:%d [redacted %d chars]", file, lineNo, col, matchLen),
			RedactedSnippet: snippet,
		})
	}

	pemBlocks := findPEMPrivateKeyBlocks(lines)
	pemInteriorLines := make(map[int]bool)
	scanLines := slices.Clone(lines)
	for _, blk := range pemBlocks {
		prefix := strings.TrimSpace(scanLines[blk.startLine][:min(blk.startCol, len(scanLines[blk.startLine]))])
		snippet := "[REDACTED]"
		if prefix != "" {
			snippet = prefix + " [REDACTED]"
		}
		record(blk.startLine+1, blk.startCol+1, "pem_private_key", "critical", blk.length, snippet)
		if blk.startLine == blk.endLine {
			scanLines[blk.startLine] = scanLines[blk.startLine][:blk.startCol] + "[REDACTED:pem_private_key]" + scanLines[blk.startLine][blk.endCol:]
		} else {
			scanLines[blk.startLine] = scanLines[blk.startLine][:blk.startCol] + "[REDACTED:pem_private_key]"
			for ln := blk.startLine + 1; ln < blk.endLine; ln++ {
				pemInteriorLines[ln] = true
				scanLines[ln] = ""
			}
			scanLines[blk.endLine] = scanLines[blk.endLine][min(blk.endCol, len(scanLines[blk.endLine])):]
			if strings.TrimSpace(scanLines[blk.endLine]) == "" {
				pemInteriorLines[blk.endLine] = true
			}
		}
	}

	inFence := false
	fenceChar := byte(0)
	fenceLen := 0
	for idx, lineText := range scanLines {
		lineNo := idx + 1
		if m := markdownFencePattern.FindStringSubmatch(lines[idx]); len(m) == 2 {
			marker := m[1]
			if !inFence {
				inFence = true
				fenceChar = marker[0]
				fenceLen = len(marker)
			} else if closesFence(lines[idx], marker, fenceChar, fenceLen, len(m[0])) {
				inFence = false
				fenceChar = 0
				fenceLen = 0
			}
		}
		if pemInteriorLines[idx] {
			continue
		}
		matches := scanLineMatches(lineText, true, true, inFence)
		for i, m := range matches {
			snippet := buildRedactedSnippet(lineText, matches, i)
			record(lineNo, m.start+1, m.rule, m.severity, m.matchLen, snippet)
		}
	}

	// Join consecutive wrapped Base64 lines so line-wrapped encoded secrets
	// (e.g., 76-column Base64 blocks) cannot evade single-line Base64 detection.
	for _, block := range findMultilineBase64SecretBlocks(scanLines) {
		record(block.startLine, 1, "encoded_secret", "critical", block.length, "[REDACTED]")
	}

	// Scan decoded JSON strings and key=value pairs so JSON Unicode/backslash
	// escapes (such as \u0026, \u002d, \u005f, or \/) cannot evade scanning.
	trimmedContent := strings.TrimSpace(strings.TrimPrefix(content, "\uFEFF"))
	if strings.HasPrefix(trimmedContent, "{") || strings.HasPrefix(trimmedContent, "[") {
		var parsed any
		if json.Unmarshal([]byte(trimmedContent), &parsed) == nil {
			for _, decodedLine := range collectDecodedJSONScanLines(parsed) {
				matches := scanLineMatches(decodedLine, true, true, false)
				for i, m := range matches {
					snippet := buildRedactedSnippet(decodedLine, matches, i)
					record(1, m.start+1, m.rule, m.severity, m.matchLen, snippet)
				}
			}
		}
	}

	return findings
}

type multilineB64Block struct {
	startLine int // 1-based inclusive
	endLine   int // 1-based inclusive
	length    int
}

func findMultilineBase64SecretBlocks(lines []string) []multilineB64Block {
	var blocks []multilineB64Block
	var b64Buf strings.Builder
	startLine := 0
	lineCount := 0
	flush := func(endLine int) {
		if lineCount >= 2 {
			joined := b64Buf.String()
			if decoded, ok := decodePrintableBase64(joined); ok && matchesConcreteSecret(decoded) {
				blocks = append(blocks, multilineB64Block{
					startLine: startLine,
					endLine:   endLine,
					length:    len(joined),
				})
			}
		}
		b64Buf.Reset()
		startLine = 0
		lineCount = 0
	}
	for idx, lineText := range lines {
		trimmed := strings.TrimSpace(lineText)
		if multilineBase64Line.MatchString(trimmed) && b64Buf.Len()+len(trimmed) <= 256*1024 {
			if lineCount == 0 {
				startLine = idx + 1
			}
			b64Buf.WriteString(trimmed)
			lineCount++
			continue
		}
		flush(idx)
	}
	flush(len(lines))
	return blocks
}

func scanLineMatches(lineText string, allowEncoded, allowHighEntropy, inCodeFence bool) []lineSecretMatch {
	if strings.TrimSpace(lineText) == "" {
		return nil
	}
	matches := make([]lineSecretMatch, 0)
	lineHasRuleMatch := false
	lowerLine := asciiLowerString(lineText)
	hasAssignOp := strings.ContainsAny(lineText, ":=")

	// 1. Multi-pattern rules.
	for _, rule := range secretRules {
		if !rule.mightMatch(lineText, lowerLine, hasAssignOp) {
			continue
		}
		if rule.name == "env_secret_assignment" {
			found := rule.pattern.FindAllStringSubmatchIndex(lineText, -1)
			for _, loc := range found {
				val, valStart, valEnd := extractSubmatchWithSpan(lineText, loc, 1, 2, 3)
				if isBenignPlaceholder(val) {
					continue
				}
				if inCodeFence && isFencedCodePlaceholder(val) {
					continue
				}
				key, op := extractAssignmentKeyAndOp(lineText[loc[0]:valStart])
				if !(op == '=' && isPassphraseOrMnemonicKey(key)) && isNaturalLanguageProse(val) {
					continue
				}
				matches = append(matches, lineSecretMatch{
					start:       loc[0],
					end:         loc[1],
					redactStart: valStart,
					redactEnd:   valEnd,
					rule:        rule.name,
					severity:    rule.severity,
					matchLen:    loc[1] - loc[0],
				})
				lineHasRuleMatch = true
			}
			if !lineHasRuleMatch {
				if m := unquotedPassphraseLinePattern.FindStringSubmatchIndex(lineText); m != nil {
					key := strings.ToLower(strings.TrimSpace(lineText[m[2]:m[3]]))
					op := lineText[m[4]]
					rawVal := lineText[m[6]:m[7]]
					val := strings.TrimSpace(rawVal)
					if len(val) >= 8 && !isBenignPlaceholder(val) && !(inCodeFence && isFencedCodePlaceholder(val)) {
						if op == '=' && isPassphraseOrMnemonicKey(key) || !isNaturalLanguageProse(val) {
							leadSpaces := len(rawVal) - len(strings.TrimLeft(rawVal, " \t"))
							valStart := m[6] + leadSpaces
							valEnd := valStart + len(val)
							matches = append(matches, lineSecretMatch{
								start:       m[0],
								end:         valEnd,
								redactStart: valStart,
								redactEnd:   valEnd,
								rule:        rule.name,
								severity:    rule.severity,
								matchLen:    valEnd - m[0],
							})
							lineHasRuleMatch = true
						}
					}
				}
			}
			continue
		}
		found := rule.pattern.FindAllStringIndex(lineText, -1)
		for _, loc := range found {
			matched := lineText[loc[0]:loc[1]]
			if rule.name == "bearer_token" || rule.name == "basic_auth_header" {
				parts := strings.Fields(matched)
				if len(parts) >= 2 && (isBenignPlaceholder(parts[1]) || (inCodeFence && isFencedCodePlaceholder(parts[1]))) {
					continue
				}
				rStart, rEnd := loc[0], loc[1]
				if len(parts) >= 2 {
					if idx := strings.Index(matched, parts[1]); idx >= 0 {
						rStart = loc[0] + idx
						rEnd = rStart + len(parts[1])
					}
				}
				matches = append(matches, lineSecretMatch{
					start:       loc[0],
					end:         loc[1],
					redactStart: rStart,
					redactEnd:   rEnd,
					rule:        rule.name,
					severity:    rule.severity,
					matchLen:    loc[1] - loc[0],
				})
				lineHasRuleMatch = true
				continue
			}
			if rule.name != "pem_private_key" && rule.name != "url_credentials" &&
				isVendorBenignPlaceholder(rule.name, matched, inCodeFence) {
				continue
			}
			rStart, rEnd := loc[0], loc[1]
			if rule.name == "url_credentials" {
				// Redact only the userinfo credentials between "://" and "@".
				if sep := strings.Index(matched, "://"); sep >= 0 {
					userinfo := matched[sep+3 : len(matched)-1]
					if isRedactedMarker(userinfo) {
						continue
					}
					rStart = loc[0] + sep + 3
					rEnd = loc[1] - 1 // keep '@'
				}
			}
			matches = append(matches, lineSecretMatch{
				start:       loc[0],
				end:         loc[1],
				redactStart: rStart,
				redactEnd:   rEnd,
				rule:        rule.name,
				severity:    rule.severity,
				matchLen:    loc[1] - loc[0],
			})
			lineHasRuleMatch = true
		}
	}

	// 2. Credential-bearing URL userinfo, query parameters, and #fragment parameters.
	if strings.Contains(lineText, "://") {
		for _, loc := range urlExtractorPattern.FindAllStringIndex(lineText, -1) {
			rawURL := strings.TrimRight(lineText[loc[0]:loc[1]], ".,;:")
			urlEnd := loc[0] + len(rawURL)
			parsed, err := url.Parse(rawURL)
			if err != nil {
				continue
			}
			if parsed.User != nil {
				if _, hasPass := parsed.User.Password(); hasPass {
					rStart, rEnd := loc[0], urlEnd
					skipRedacted := false
					if sep := strings.Index(rawURL, "://"); sep >= 0 {
						if at := strings.Index(rawURL[sep+3:], "@"); at >= 0 {
							userinfo := rawURL[sep+3 : sep+3+at]
							if isRedactedMarker(userinfo) {
								skipRedacted = true
							}
							rStart = loc[0] + sep + 3
							rEnd = rStart + at
						}
					}
					if !skipRedacted {
						matches = append(matches, lineSecretMatch{
							start:       loc[0],
							end:         urlEnd,
							redactStart: rStart,
							redactEnd:   rEnd,
							rule:        "url_credentials",
							severity:    "critical",
							matchLen:    loc[1] - loc[0],
						})
						lineHasRuleMatch = true
					}
				}
			}
			for key, vals := range parsed.Query() {
				if !isSecretQueryKey(key) {
					continue
				}
				for _, val := range vals {
					trimmed := strings.TrimSpace(val)
					if len(trimmed) >= 8 && !isBenignPlaceholder(trimmed) && !(inCodeFence && isFencedCodePlaceholder(trimmed)) {
						rStart, rEnd := locateParamValueSpan(lineText, loc[0], urlEnd, key, trimmed)
						matches = append(matches, lineSecretMatch{
							start:       loc[0],
							end:         urlEnd,
							redactStart: rStart,
							redactEnd:   rEnd,
							rule:        "url_secret_query_param",
							severity:    "high",
							matchLen:    len(trimmed),
						})
						lineHasRuleMatch = true
					}
				}
			}
			if strings.Contains(parsed.Fragment, "=") {
				if fragVals, fragErr := url.ParseQuery(parsed.Fragment); fragErr == nil {
					for key, vals := range fragVals {
						if !isSecretQueryKey(key) {
							continue
						}
						for _, val := range vals {
							trimmed := strings.TrimSpace(val)
							if len(trimmed) >= 8 && !isBenignPlaceholder(trimmed) && !(inCodeFence && isFencedCodePlaceholder(trimmed)) {
								rStart, rEnd := locateParamValueSpan(lineText, loc[0], urlEnd, key, trimmed)
								matches = append(matches, lineSecretMatch{
									start:       loc[0],
									end:         urlEnd,
									redactStart: rStart,
									redactEnd:   rEnd,
									rule:        "url_secret_query_param",
									severity:    "high",
									matchLen:    len(trimmed),
								})
								lineHasRuleMatch = true
							}
						}
					}
				}
			}
		}
	}

	// 3. Percent-encoded, Base64-encoded, and inline Unicode/hex-escaped credentials.
	if allowEncoded {
		if strings.ContainsRune(lineText, '%') {
			for _, loc := range percentEncodedPattern.FindAllStringIndex(lineText, -1) {
				tok := lineText[loc[0]:loc[1]]
				if matchesPercentEncodedSecret(tok) {
					matches = append(matches, lineSecretMatch{
						start:       loc[0],
						end:         loc[1],
						redactStart: loc[0],
						redactEnd:   loc[1],
						rule:        "encoded_secret",
						severity:    "critical",
						matchLen:    loc[1] - loc[0],
					})
					lineHasRuleMatch = true
				}
			}
		}
		for _, loc := range findTokenSpans(lineText, 20, 2) {
			tok := lineText[loc[0]:loc[1]]
			if decoded, ok := decodePrintableBase64(tok); ok && matchesConcreteSecret(decoded) {
				matches = append(matches, lineSecretMatch{
					start:       loc[0],
					end:         loc[1],
					redactStart: loc[0],
					redactEnd:   loc[1],
					rule:        "encoded_secret",
					severity:    "critical",
					matchLen:    loc[1] - loc[0],
				})
				lineHasRuleMatch = true
			}
		}
		if strings.ContainsRune(lineText, '\\') && inlineEscapePattern.MatchString(lineText) {
			if unescaped, changed := decodeInlineEscapes(lineText); changed && matchesConcreteSecret(unescaped) {
				matches = append(matches, lineSecretMatch{
					start:       0,
					end:         len(lineText),
					redactStart: 0,
					redactEnd:   len(lineText),
					rule:        "encoded_secret",
					severity:    "critical",
					matchLen:    len(lineText),
				})
				lineHasRuleMatch = true
			}
		}
	}

	// 4. High-entropy secret detection for opaque unlabeled credentials.
	if allowHighEntropy && !lineHasRuleMatch {
		for _, loc := range findTokenSpans(lineText, 24, -1) {
			token := lineText[loc[0]:loc[1]]
			if isHighEntropySecretCandidate(lineText, loc[0], loc[1], token) {
				matches = append(matches, lineSecretMatch{
					start:       loc[0],
					end:         loc[1],
					redactStart: loc[0],
					redactEnd:   loc[1],
					rule:        "high_entropy_secret",
					severity:    "high",
					matchLen:    len(token),
				})
			}
		}
	}

	return matches
}

func asciiLowerByte(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

// indexASCIIFold returns the byte index of the first occurrence of needle in s
// using ASCII-only case folding on raw UTF-8 bytes. Because UTF-8 multi-byte
// sequences never contain bytes in [0x00, 0x7f] and ASCII folding never changes
// byte lengths, the returned offset is always safe for slicing s directly
// (unlike strings.ToLower on expanding/shrinking runes such as Ⱥ, Ⱦ, or İ).
func indexASCIIFold(s, needle string) int {
	n := len(needle)
	if n == 0 {
		return 0
	}
	if n > len(s) {
		return -1
	}
	limit := len(s) - n
	for i := 0; i <= limit; i++ {
		matched := true
		for j := 0; j < n; j++ {
			if asciiLowerByte(s[i+j]) != asciiLowerByte(needle[j]) {
				matched = false
				break
			}
		}
		if matched {
			return i
		}
	}
	return -1
}

func locateParamValueSpan(lineText string, urlStart, urlEnd int, key, rawVal string) (int, int) {
	if urlStart < 0 || urlEnd > len(lineText) || urlStart >= urlEnd {
		return urlStart, urlEnd
	}
	segment := lineText[urlStart:urlEnd]
	needle := key + "="
	searchFrom := 0
	for searchFrom < len(segment) {
		idx := indexASCIIFold(segment[searchFrom:], needle)
		if idx < 0 {
			break
		}
		valPos := searchFrom + idx + len(needle)
		if valPos > len(segment) {
			break
		}
		endPos := valPos
		for endPos < len(segment) && segment[endPos] != '&' && segment[endPos] != '#' {
			endPos++
		}
		candidate := segment[valPos:endPos]
		unescaped, _ := url.QueryUnescape(candidate)
		if strings.TrimSpace(candidate) == rawVal || strings.TrimSpace(unescaped) == rawVal {
			return urlStart + valPos, urlStart + endPos
		}
		searchFrom = valPos
	}
	if idx := strings.Index(segment, rawVal); idx >= 0 {
		return urlStart + idx, urlStart + idx + len(rawVal)
	}
	return urlStart, urlEnd
}

func matchesConcreteSecret(text string) bool {
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		lowerLine := asciiLowerString(line)
		hasAssignOp := strings.ContainsAny(line, ":=")
		for _, rule := range secretRules {
			if !rule.mightMatch(line, lowerLine, hasAssignOp) {
				continue
			}
			if rule.name == "env_secret_assignment" {
				for _, match := range rule.pattern.FindAllStringSubmatchIndex(line, -1) {
					val, valStart, _ := extractSubmatchWithSpan(line, match, 1, 2, 3)
					key, op := extractAssignmentKeyAndOp(line[match[0]:valStart])
					if !isBenignPlaceholder(val) && ((op == '=' && isPassphraseOrMnemonicKey(key)) || !isNaturalLanguageProse(val)) {
						return true
					}
				}
				if m := unquotedPassphraseLinePattern.FindStringSubmatchIndex(line); m != nil {
					key := strings.ToLower(strings.TrimSpace(line[m[2]:m[3]]))
					op := line[m[4]]
					val := strings.TrimSpace(line[m[6]:m[7]])
					if len(val) >= 8 && !isBenignPlaceholder(val) && ((op == '=' && isPassphraseOrMnemonicKey(key)) || !isNaturalLanguageProse(val)) {
						return true
					}
				}
				continue
			}
			for _, match := range rule.pattern.FindAllStringIndex(line, -1) {
				matched := line[match[0]:match[1]]
				if rule.name == "url_credentials" {
					if sep := strings.Index(matched, "://"); sep >= 0 && isRedactedMarker(matched[sep+3:len(matched)-1]) {
						continue
					}
				}
				if rule.name == "bearer_token" || rule.name == "basic_auth_header" {
					parts := strings.Fields(matched)
					if len(parts) >= 2 && isBenignPlaceholder(parts[1]) {
						continue
					}
				} else if rule.name != "pem_private_key" && rule.name != "url_credentials" &&
					isVendorBenignPlaceholder(rule.name, matched, false) {
					continue
				}
				return true
			}
		}
		if strings.Contains(line, "://") {
			for _, loc := range urlExtractorPattern.FindAllStringIndex(line, -1) {
				rawURL := strings.TrimRight(line[loc[0]:loc[1]], ".,;:")
				parsed, err := url.Parse(rawURL)
				if err != nil {
					continue
				}
				if parsed.User != nil {
					if _, hasPass := parsed.User.Password(); hasPass {
						skipRedacted := false
						if sep := strings.Index(rawURL, "://"); sep >= 0 {
							if at := strings.Index(rawURL[sep+3:], "@"); at >= 0 && isRedactedMarker(rawURL[sep+3:sep+3+at]) {
								skipRedacted = true
							}
						}
						if !skipRedacted {
							return true
						}
					}
				}
				for key, vals := range parsed.Query() {
					if !isSecretQueryKey(key) {
						continue
					}
					for _, val := range vals {
						if trimmed := strings.TrimSpace(val); len(trimmed) >= 8 && !isBenignPlaceholder(trimmed) {
							return true
						}
					}
				}
				if strings.Contains(parsed.Fragment, "=") {
					if fragVals, fragErr := url.ParseQuery(parsed.Fragment); fragErr == nil {
						for key, vals := range fragVals {
							if !isSecretQueryKey(key) {
								continue
							}
							for _, val := range vals {
								if trimmed := strings.TrimSpace(val); len(trimmed) >= 8 && !isBenignPlaceholder(trimmed) {
									return true
								}
							}
						}
					}
				}
			}
		}
	}
	return false
}

func matchesPercentEncodedSecret(token string) bool {
	seen := map[string]struct{}{token: {}}
	frontier := []string{token}
	for range 2 {
		next := make([]string, 0, len(frontier)*2)
		for _, cur := range frontier {
			for _, fn := range []func(string) (string, error){url.QueryUnescape, url.PathUnescape} {
				decoded, err := fn(cur)
				if err != nil || decoded == cur {
					continue
				}
				if _, dup := seen[decoded]; dup {
					continue
				}
				seen[decoded] = struct{}{}
				if matchesConcreteSecret(decoded) {
					return true
				}
				next = append(next, decoded)
			}
		}
		if len(next) == 0 {
			break
		}
		frontier = next
	}
	return false
}

func decodeInlineEscapes(line string) (string, bool) {
	changed := false
	out := inlineEscapePattern.ReplaceAllStringFunc(line, func(seq string) string {
		if seq == `\/` {
			changed = true
			return "/"
		}
		if len(seq) == 6 && seq[1] == 'u' {
			if code, err := strconv.ParseUint(seq[2:], 16, 32); err == nil {
				r := rune(code)
				if r >= 0x20 && r != 0x7f && utf8.ValidRune(r) {
					changed = true
					return string(r)
				}
			}
		}
		if len(seq) == 4 && seq[1] == 'x' {
			if code, err := strconv.ParseUint(seq[2:], 16, 8); err == nil {
				r := rune(code)
				if r >= 0x20 && r != 0x7f {
					changed = true
					return string(r)
				}
			}
		}
		return seq
	})
	return out, changed
}

func decodePrintableBase64(token string) (string, bool) {
	if len(token) < 20 || len(token) > 256*1024 {
		return "", false
	}
	encodings := []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	}
	for _, enc := range encodings {
		// Quick prefix printability check avoids decoding large non-printable
		// payloads (e.g. 256 KiB repeated ASCII blocks).
		if len(token) > 64 {
			if head, err := enc.DecodeString(token[:64]); err == nil && len(head) >= 12 {
				prefixOK := true
				for _, b := range head[:len(head)-3] {
					if (b < 0x20 && b != '\n' && b != '\r' && b != '\t') || b == 0x7f {
						prefixOK = false
						break
					}
				}
				if !prefixOK {
					continue
				}
			}
		}
		decoded, err := enc.DecodeString(token)
		if err != nil || len(decoded) < 12 || !utf8.Valid(decoded) {
			continue
		}
		printable := true
		for _, r := range string(decoded) {
			if r != '\n' && r != '\r' && r != '\t' && !unicode.IsPrint(r) {
				printable = false
				break
			}
		}
		if printable {
			return string(decoded), true
		}
	}
	return "", false
}

func collectDecodedJSONScanLines(value any) []string {
	var out []string
	var walk func(v any)
	walk = func(v any) {
		switch node := v.(type) {
		case map[string]any:
			keys := make([]string, 0, len(node))
			for k := range node {
				keys = append(keys, k)
			}
			slices.Sort(keys)
			for _, k := range keys {
				child := node[k]
				if strVal, ok := child.(string); ok {
					out = append(out, strings.Split(strings.ReplaceAll(strVal, "\r\n", "\n"), "\n")...)
					if !strings.ContainsAny(strVal, "\r\n") && strings.TrimSpace(k) != "" {
						out = append(out, k+": "+strconv.Quote(strVal))
					}
					continue
				}
				walk(child)
			}
		case []any:
			for _, child := range node {
				walk(child)
			}
		case string:
			out = append(out, strings.Split(strings.ReplaceAll(node, "\r\n", "\n"), "\n")...)
		}
	}
	walk(value)
	return out
}

func extractSubmatchWithSpan(s string, loc []int, groups ...int) (string, int, int) {
	for _, g := range groups {
		startIdx := 2 * g
		endIdx := startIdx + 1
		if endIdx < len(loc) && loc[startIdx] >= 0 && loc[endIdx] >= 0 {
			return s[loc[startIdx]:loc[endIdx]], loc[startIdx], loc[endIdx]
		}
	}
	return "", loc[0], loc[1]
}

func isSecretQueryKey(key string) bool {
	lower := strings.ToLower(strings.TrimSpace(key))
	if lower == "" {
		return false
	}
	for _, frag := range secretQueryKeyFragments {
		if lower == frag || strings.HasSuffix(lower, "_"+frag) || strings.HasSuffix(lower, "-"+frag) {
			return true
		}
	}
	return false
}

func isBenignPlaceholder(value string) bool {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return true
	}
	// Environment variable template references like $API_KEY, ${API_KEY}, {{API_KEY}}, <API_KEY>.
	if envVarTemplatePattern.MatchString(trimmed) {
		return true
	}
	for _, pair := range [][2]string{{"{{", "}}"}, {"<", ">"}, {"[", "]"}} {
		if strings.HasPrefix(trimmed, pair[0]) && strings.HasSuffix(trimmed, pair[1]) {
			inner := strings.TrimSpace(trimmed[len(pair[0]) : len(trimmed)-len(pair[1])])
			if inner == "" {
				return true
			}
			// Allow "[REDACTED:<rule>]" markers produced by auto-redaction.
			if strings.HasPrefix(strings.ToUpper(inner), "REDACTED:") {
				return true
			}
			if bracketTemplatePattern.MatchString(inner) && !looksLikeHighEntropyToken(inner) && !matchesConcreteSecret(inner) {
				return true
			}
			return false
		}
	}
	lower := strings.ToLower(trimmed)
	if exactBenignPlaceholders[lower] {
		return true
	}
	// Avoid letting a real high-entropy credential bypass detection simply
	// because it happens to contain a placeholder word like "example".
	if !looksLikeHighEntropyToken(trimmed) {
		for _, benign := range benignPlaceholderSubstrings {
			if strings.Contains(lower, benign) {
				return true
			}
		}
	}
	// Repeated single character like "xxxxxxxxxxxx" or "000000000000".
	if allSameRune(trimmed) {
		return true
	}
	return false
}

func isFencedCodePlaceholder(value string) bool {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" || looksLikeHighEntropyToken(trimmed) {
		return false
	}
	lower := strings.ToLower(trimmed)
	for _, hint := range fencedCodePlaceholderSubstrings {
		if strings.Contains(lower, hint) {
			return true
		}
	}
	return false
}

func isVendorBenignPlaceholder(ruleName, matched string, inCodeFence bool) bool {
	lower := strings.ToLower(strings.TrimSpace(matched))
	if knownBenignVendorExamples[lower] {
		return true
	}
	if isBenignPlaceholder(matched) {
		return true
	}
	if inCodeFence && isFencedCodePlaceholder(matched) {
		return true
	}
	if prefixes, ok := vendorRulePrefixes[ruleName]; ok {
		for _, prefix := range prefixes {
			if strings.HasPrefix(matched, prefix) {
				body := matched[len(prefix):]
				if isBenignPlaceholder(body) || (inCodeFence && isFencedCodePlaceholder(body)) {
					return true
				}
				break
			}
		}
	}
	return false
}

func isRedactedMarker(value string) bool {
	trimmed := strings.TrimSpace(value)
	return strings.HasPrefix(trimmed, "[REDACTED:") && strings.HasSuffix(trimmed, "]")
}

func extractAssignmentKeyAndOp(prefix string) (string, byte) {
	trimmed := strings.TrimRight(prefix, " \t\"'`")
	if trimmed == "" {
		return "", 0
	}
	op := trimmed[len(trimmed)-1]
	if op != '=' && op != ':' {
		return "", 0
	}
	keyPart := strings.TrimRight(trimmed[:len(trimmed)-1], " \t\"'`")
	keyPart = strings.TrimLeft(keyPart, " \t,{([;`|\"'")
	return strings.ToLower(strings.TrimSpace(keyPart)), op
}

func isPassphraseOrMnemonicKey(lowerKey string) bool {
	if lowerKey == "" {
		return false
	}
	for _, sub := range passphraseOrMnemonicKeySubstrings {
		if strings.Contains(lowerKey, sub) {
			return true
		}
	}
	return false
}

func hasBenignProseInstructionHint(val string) bool {
	lower := strings.ToLower(val)
	for _, hint := range benignProseInstructionHints {
		if strings.Contains(lower, hint) {
			return true
		}
	}
	return false
}

func isNaturalLanguageProse(val string) bool {
	if !strings.ContainsAny(val, " \t") {
		return false
	}
	fields := strings.Fields(val)
	if len(fields) < 2 {
		return false
	}
	// Only treat multi-word text as benign documentation prose when it clearly
	// expresses secret-handling guidance rather than a diceware passphrase or
	// seed/mnemonic phrase.
	if !hasBenignProseInstructionHint(val) {
		return false
	}
	// If any token inside the sentence is a concrete vendor secret or opaque
	// high-entropy credential, never treat it as prose.
	for _, field := range fields {
		cleaned := strings.Trim(field, `"'`+"`.,;:()[]{}")
		if looksLikeHighEntropyToken(cleaned) {
			return false
		}
	}
	// Check concrete vendor rules (excluding env_secret_assignment itself to avoid recursion).
	for _, rule := range secretRules {
		if rule.name == "env_secret_assignment" {
			continue
		}
		for _, loc := range rule.pattern.FindAllStringIndex(val, -1) {
			matched := val[loc[0]:loc[1]]
			if rule.name == "url_credentials" {
				if sep := strings.Index(matched, "://"); sep >= 0 && isRedactedMarker(matched[sep+3:len(matched)-1]) {
					continue
				}
			}
			if rule.name == "bearer_token" || rule.name == "basic_auth_header" {
				parts := strings.Fields(matched)
				if len(parts) >= 2 && isBenignPlaceholder(parts[1]) {
					continue
				}
			} else if rule.name != "pem_private_key" && rule.name != "url_credentials" &&
				isVendorBenignPlaceholder(rule.name, matched, false) {
				continue
			}
			return false
		}
	}
	return true
}

func looksLikeHighEntropyToken(token string) bool {
	if len(token) < 28 || strings.ContainsAny(token, " \t\r\n") {
		return false
	}
	var hasUpper, hasLower bool
	digitCount := 0
	for _, r := range token {
		switch {
		case unicode.IsUpper(r):
			hasUpper = true
		case unicode.IsLower(r):
			hasLower = true
		case unicode.IsDigit(r):
			digitCount++
		}
	}
	return hasUpper && hasLower && digitCount >= 3 && shannonEntropy(token) >= 4.0
}

func allSameRune(s string) bool {
	var first rune
	for i, r := range s {
		if i == 0 {
			first = r
			continue
		}
		if r != first {
			return false
		}
	}
	return true
}

func isHighEntropySecretCandidate(lineText string, start, end int, token string) bool {
	if len(token) < 28 || isBenignPlaceholder(token) || uuidPattern.MatchString(token) {
		return false
	}
	// Exempt Subresource Integrity (SRI) digests such as sha256-... / sha384-... / sha512-...
	if sriHashPattern.MatchString(token) {
		return false
	}
	prefix := lineText[:start]
	lowerPrefix := strings.ToLower(strings.TrimSpace(prefix))
	if strings.HasSuffix(lowerPrefix, "sha256-") || strings.HasSuffix(lowerPrefix, "sha384-") || strings.HasSuffix(lowerPrefix, "sha512-") {
		return false
	}
	// Skip URL path segments and file paths that happen to contain long slugs.
	if start > 0 && lineText[start-1] == '/' {
		return false
	}
	if isInsideBenignResourceURL(lineText, start, end) {
		return false
	}
	if strings.Contains(token, "/") && strings.Count(token, "/") >= 2 {
		segPrefix := prefix
		if lastSpace := strings.LastIndexAny(segPrefix, " \t\"'("); lastSpace >= 0 {
			segPrefix = segPrefix[lastSpace+1:]
		}
		if strings.HasPrefix(strings.ToLower(segPrefix), "http://") || strings.HasPrefix(strings.ToLower(segPrefix), "https://") {
			return false
		}
	}

	assignKey := precedingAssignmentKey(prefix)
	if isBenignResourceOrHashKey(assignKey) {
		return false
	}

	// Require at least 3 character classes (upper, lower, digit) to avoid prose or kebab-case slugs.
	var hasUpper, hasLower, hasDigit bool
	for _, r := range token {
		switch {
		case unicode.IsUpper(r):
			hasUpper = true
		case unicode.IsLower(r):
			hasLower = true
		case unicode.IsDigit(r):
			hasDigit = true
		}
	}
	if !(hasUpper && hasLower && hasDigit) {
		if pureHexPattern.MatchString(token) {
			// Standard 40-char Git SHA-1 and 64-char SHA-256 hex digests are benign
			// unless explicitly assigned to a secret-sounding key.
			if (len(token) == 40 || len(token) == 64) && !isSecretKeyName(assignKey) {
				return false
			}
			if len(token) >= 40 && isAssignmentContext(prefix) && isSecretKeyName(assignKey) {
				return shannonEntropy(token) >= 3.6
			}
		}
		return false
	}
	// Avoid false positives on known Google Docs/Sheets/Drive/Figma/YouTube resource IDs
	// mentioned in natural-language reference lines without a secret key.
	if !isSecretKeyName(assignKey) && hasBenignResourceLineContext(lineText) {
		return false
	}
	// Avoid false positives on long CamelCase identifiers (e.g. Go/TypeScript symbol names)
	// by checking digit density and entropy threshold.
	digitCount := 0
	for _, r := range token {
		if unicode.IsDigit(r) {
			digitCount++
		}
	}
	if digitCount < 3 {
		return false
	}
	entropy := shannonEntropy(token)
	if isAssignmentContext(prefix) {
		return entropy >= 4.0
	}
	return len(token) >= 32 && entropy >= 4.4
}

func precedingAssignmentKey(prefix string) string {
	m := assignmentKeyPattern.FindStringSubmatch(prefix)
	if len(m) != 2 {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(m[1]))
}

func isSecretKeyName(lowerKey string) bool {
	if lowerKey == "" {
		return false
	}
	for _, sub := range secretKeySubstrings {
		if strings.Contains(lowerKey, sub) {
			return true
		}
	}
	return false
}

func isBenignResourceOrHashKey(lowerKey string) bool {
	if lowerKey == "" || isSecretKeyName(lowerKey) {
		return false
	}
	if benignHashAndResourceKeys[lowerKey] {
		return true
	}
	if strings.HasSuffix(lowerKey, "_id") || strings.HasSuffix(lowerKey, "-id") ||
		strings.HasSuffix(lowerKey, "_sha") || strings.HasSuffix(lowerKey, "_sha256") ||
		strings.HasSuffix(lowerKey, "_hash") || strings.HasSuffix(lowerKey, "_digest") ||
		strings.HasSuffix(lowerKey, "_commit") {
		return true
	}
	return false
}

func isInsideBenignResourceURL(lineText string, start, end int) bool {
	for _, loc := range urlExtractorPattern.FindAllStringIndex(lineText, -1) {
		if start < loc[0] || end > loc[1] {
			continue
		}
		rawURL := strings.TrimRight(lineText[loc[0]:loc[1]], ".,;:")
		parsed, err := url.Parse(rawURL)
		if err != nil {
			return false
		}
		host := strings.ToLower(parsed.Hostname())
		if !slices.Contains(benignResourceHosts, host) {
			return false
		}
		// Never exempt if the token belongs to a secret query parameter.
		for key := range parsed.Query() {
			if isSecretQueryKey(key) {
				return false
			}
		}
		return true
	}
	return false
}

func hasBenignResourceLineContext(lineText string) bool {
	lower := strings.ToLower(lineText)
	for _, hint := range benignResourceLineHints {
		if strings.Contains(lower, hint) {
			return true
		}
	}
	return false
}

func isAssignmentContext(prefix string) bool {
	trimmed := strings.TrimRight(prefix, " \t\"'`")
	return strings.HasSuffix(trimmed, "=") || strings.HasSuffix(trimmed, ":")
}

func shannonEntropy(s string) float64 {
	if len(s) == 0 {
		return 0
	}
	counts := make(map[byte]int, 64)
	for i := range len(s) {
		counts[s[i]]++
	}
	length := float64(len(s))
	entropy := 0.0
	for _, count := range counts {
		p := float64(count) / length
		entropy -= p * math.Log2(p)
	}
	return entropy
}

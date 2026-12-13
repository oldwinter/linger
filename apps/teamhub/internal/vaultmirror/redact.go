package vaultmirror

import (
	"fmt"
	"net/url"
	"path"
	"regexp"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
)

var (
	redactionPlaceholderPattern = regexp.MustCompile(`\[REDACTED(?::[A-Za-z0-9_]+)?\]`)

	inlineRedactPatterns = []struct {
		rule    string
		pattern *regexp.Regexp
	}{
		{"pem_private_key", regexp.MustCompile(`(?is)-----BEGIN [A-Z0-9 _-]*(?:PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----(?:.*?-----END [A-Z0-9 _-]*(?:PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----|(?:\r?\n[A-Za-z0-9+/= \t]+)*)`)},
		{"anthropic_api_key", regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{12,}`)},
		{"openai_api_key", regexp.MustCompile(`\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}`)},
		{"stripe_secret_key", regexp.MustCompile(`\b(?:sk_live_|rk_live_|whsec_)[A-Za-z0-9_]{12,}`)},
		{"github_token", regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}`)},
		{"gitlab_token", regexp.MustCompile(`\bglpat-[A-Za-z0-9_-]{16,}`)},
		{"slack_token", regexp.MustCompile(`\b(?:xox[bpeaors]|xapp)-[A-Za-z0-9-]{10,}`)},
		{"slack_webhook_url", regexp.MustCompile(`(?i)https?://hooks\.slack\.com/services/[A-Za-z0-9/_-]{12,}`)},
		{"discord_webhook_url", regexp.MustCompile(`(?i)https?://(?:canary\.|ptb\.)?discord(?:app)?\.com/api/webhooks/\d{16,}/[A-Za-z0-9_-]{20,}`)},
		{"aws_access_key", regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`)},
		{"google_api_key", regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}`)},
		{"google_oauth_credential", regexp.MustCompile(`\b(?:ya29\.[0-9A-Za-z._-]{20,}|1//[0-9A-Za-z_-]{20,}|GOCSPX-[0-9A-Za-z_-]{20,})`)},
		{"telegram_bot_token", regexp.MustCompile(`\b\d{8,10}:[A-Za-z0-9_-]{35}\b`)},
		{"sendgrid_api_key", regexp.MustCompile(`\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b`)},
		{"huggingface_token", regexp.MustCompile(`\bhf_[A-Za-z0-9]{20,}\b`)},
		{"npm_token", regexp.MustCompile(`\bnpm_[A-Za-z0-9]{20,}\b`)},
		{"pypi_token", regexp.MustCompile(`\bpypi-[A-Za-z0-9_-]{20,}\b`)},
		{"linear_api_key", regexp.MustCompile(`\blin_api_[A-Za-z0-9]{20,}\b`)},
		{"linger_credential", regexp.MustCompile(`\b(?:th_agent_|th_run_|th_sess_|th_svc_)[A-Za-z0-9._-]{16,}\b`)},
		{"jwt_token", regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`)},
		{"bearer_token", regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*`)},
		{"basic_auth_header", regexp.MustCompile(`(?i)\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}`)},
	}

	urlScanPattern          = regexp.MustCompile(`(?i)(?:https?|wss?|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?|ftps?|sftp|ssh|smtps?|imaps?|ldaps?)://[^\s"'` + "`" + `<>)\]]+`)
	secretQueryKeyFragments = []string{
		"api_key",
		"apikey",
		"token",
		"secret",
		"password",
		"passwd",
		"auth",
		"sig",
		"signature",
		"access_key",
		"private_key",
		"key",
	}
	sensitiveFlagNames = map[string]bool{
		"--token": true, "--api-key": true, "--apikey": true, "--password": true,
		"--passwd": true, "--secret": true, "--auth": true, "--authorization": true,
		"-h": true, "--header": true,
	}
	sensitiveBaseNames = map[string]bool{
		"api-key": true, "byok.json": true, "gateway.json": true, "daemon-identity.json": true,
		"caller.key": true, "control.key": true, "credential.json": true, "credentials.json": true,
		".credentials.json": true, "launch.html": true, "local-account.json": true,
		"postgres-password": true, "auth.json": true, "cookies": true, "cookies-journal": true,
		"devices.json": true, "device-sessions.json": true, "tls-key.pem": true,
		"id_rsa": true, "id_ed25519": true, "id_ecdsa": true, "id_dsa": true,
		".netrc": true, ".npmrc": true, ".pypirc": true, ".git-credentials": true,
		"secrets.json": true, "secrets.yaml": true, "secrets.yml": true,
	}
	sensitiveExtPattern = regexp.MustCompile(`\.(?:key|pem|p12|pfx|jks|kdbx|sqlite|sqlite-wal|sqlite-shm|db|dump)$`)
	multilineB64Line    = regexp.MustCompile(`^[A-Za-z0-9+/_-]{16,}={0,2}$`)
)

// IsSensitiveFilename reports whether relPath matches a sensitive key,
// credential, database, or environment filename that must never be mirrored.
func IsSensitiveFilename(relPath string) bool {
	cleaned := strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/")
	for _, seg := range strings.Split(cleaned, "/") {
		lower := strings.ToLower(strings.TrimSpace(seg))
		if lower == "" {
			continue
		}
		if sensitiveBaseNames[lower] {
			return true
		}
		if strings.HasPrefix(lower, ".env") || strings.HasSuffix(lower, ".env") {
			return true
		}
		if strings.HasSuffix(lower, ".input.json") || sensitiveExtPattern.MatchString(lower) {
			return true
		}
		if strings.Contains(lower, "credential") || strings.Contains(lower, "secret") {
			return true
		}
	}
	base := strings.ToLower(path.Base(cleaned))
	return sensitiveBaseNames[base]
}

// ContainsRedactionPlaceholder reports whether text still holds a mirror
// redaction marker so redacted files cannot be applied back over authority.
func ContainsRedactionPlaceholder(content string) bool {
	return redactionPlaceholderPattern.MatchString(content)
}

// SanitizeURL removes embedded userinfo credentials and masks secret-bearing
// query or fragment parameter values without mutating safe public URLs.
func SanitizeURL(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return trimmed, false
	}
	changed := false
	if parsed.User != nil {
		parsed.User = nil
		changed = true
	}
	if parsed.RawQuery != "" {
		q := parsed.Query()
		qChanged := false
		for key, vals := range q {
			if !isSecretKeyName(key) {
				continue
			}
			for i, v := range vals {
				if strings.TrimSpace(v) != "" {
					vals[i] = "REDACTED"
					qChanged = true
				}
			}
			q[key] = vals
		}
		if qChanged {
			parsed.RawQuery = q.Encode()
			changed = true
		}
	}
	if strings.Contains(parsed.Fragment, "=") {
		if frag, fragErr := url.ParseQuery(parsed.Fragment); fragErr == nil {
			fChanged := false
			for key, vals := range frag {
				if !isSecretKeyName(key) {
					continue
				}
				for i, v := range vals {
					if strings.TrimSpace(v) != "" {
						vals[i] = "REDACTED"
						fChanged = true
					}
				}
				frag[key] = vals
			}
			if fChanged {
				parsed.Fragment = frag.Encode()
				changed = true
			}
		}
	}
	if !changed {
		return trimmed, false
	}
	return parsed.String(), true
}

// SanitizeCommandArgs masks secret-bearing flag values and KEY=VALUE assignments
// in stdio MCP command arguments before mirroring.
func SanitizeCommandArgs(args []string) []string {
	if len(args) == 0 {
		return nil
	}
	out := make([]string, len(args))
	maskNext := false
	for i, arg := range args {
		if maskNext {
			out[i] = "[REDACTED:arg_secret]"
			maskNext = false
			continue
		}
		lower := strings.ToLower(strings.TrimSpace(arg))
		if sensitiveFlagNames[lower] {
			out[i] = arg
			maskNext = true
			continue
		}
		if eq := strings.IndexByte(arg, '='); eq > 0 {
			key := arg[:eq]
			if isSecretKeyName(key) || sensitiveFlagNames[strings.ToLower(strings.TrimSpace(key))] {
				out[i] = key + "=[REDACTED:arg_secret]"
				continue
			}
		}
		if scrubbed, changed := SanitizeURL(arg); changed {
			out[i] = scrubbed
			continue
		}
		if len(agentpackage.ScanContent("mcp_arg", arg)) > 0 {
			out[i] = "[REDACTED:arg_secret]"
			continue
		}
		out[i] = arg
	}
	return out
}

// RedactContent scans content using TeamHub's hard secret scanner and
// fail-closed redacts every detected credential span before any bytes are
// persisted to disk, exported in a ZIP archive, or saved as a recovery blob.
// Returned findings strictly omit secret values.
func RedactContent(relPath, content string) (string, []RedactionFinding) {
	initial := agentpackage.ScanContent(relPath, content)
	if len(initial) == 0 {
		return content, nil
	}

	recorded := convertFindings(initial)
	redacted := strings.ReplaceAll(content, "\r\n", "\n")

	// Pass 1: inline replacement for concrete tokens and credential-bearing URLs.
	for _, pat := range inlineRedactPatterns {
		placeholder := fmt.Sprintf("[REDACTED:%s]", pat.rule)
		redacted = pat.pattern.ReplaceAllString(redacted, placeholder)
	}
	redacted = urlScanPattern.ReplaceAllStringFunc(redacted, func(match string) string {
		trimmed := strings.TrimRight(match, ".,;:")
		suffix := match[len(trimmed):]
		if cleaned, changed := SanitizeURL(trimmed); changed {
			return cleaned + suffix
		}
		return match
	})

	// Pass 2..4: fail-closed line redaction for any surviving findings (env
	// assignments, base64/percent/unicode encoded secrets, high-entropy keys).
	for pass := 0; pass < 3; pass++ {
		remaining := agentpackage.ScanContent(relPath, redacted)
		if len(remaining) == 0 {
			return redacted, recorded
		}
		lines := strings.Split(redacted, "\n")
		for _, finding := range remaining {
			idx := finding.Line - 1
			if idx < 0 || idx >= len(lines) {
				continue
			}
			placeholder := fmt.Sprintf("[REDACTED:%s]", finding.Rule)
			// If a wrapped Base64 block triggered encoded_secret, scrub the
			// entire contiguous Base64 block so no fragment remains on disk.
			if finding.Rule == "encoded_secret" && multilineB64Line.MatchString(strings.TrimSpace(lines[idx])) {
				lines[idx] = placeholder
				for next := idx + 1; next < len(lines); next++ {
					if !multilineB64Line.MatchString(strings.TrimSpace(lines[next])) {
						break
					}
					lines[next] = placeholder
				}
				continue
			}
			lines[idx] = redactLinePreservingKey(lines[idx], placeholder)
		}
		redacted = strings.Join(lines, "\n")
	}

	// Final fail-closed fallback: never allow any unredacted finding to survive.
	if remaining := agentpackage.ScanContent(relPath, redacted); len(remaining) > 0 {
		return "[REDACTED:secret_blocked]\n", recorded
	}
	return redacted, recorded
}

// ScanLocalEdit runs the strict secret scanner and redaction-placeholder check
// against an external edit before allowing apply-back into TeamHub.
func ScanLocalEdit(relPath, content string) []RedactionFinding {
	findings := convertFindings(agentpackage.ScanContent(relPath, content))
	if ContainsRedactionPlaceholder(content) {
		lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
		for idx, line := range lines {
			loc := redactionPlaceholderPattern.FindStringIndex(line)
			if loc == nil {
				continue
			}
			findings = append(findings, RedactionFinding{
				File:           relPath,
				Line:           idx + 1,
				Column:         loc[0] + 1,
				Rule:           "redaction_placeholder",
				Severity:       "high",
				MaskedLocation: fmt.Sprintf("%s:%d:%d", relPath, idx+1, loc[0]+1),
			})
		}
	}
	return findings
}

func redactLinePreservingKey(line, placeholder string) string {
	// Keep YAML/env key names intact while replacing the value side so the
	// file stays readable without leaking any credential character.
	if idx := strings.IndexAny(line, ":="); idx > 0 {
		prefix := line[:idx+1]
		if !strings.Contains(prefix, "://") && len(strings.TrimSpace(prefix)) <= 64 {
			return prefix + " " + placeholder
		}
	}
	return placeholder
}

func convertFindings(in []agentpackage.SecretFinding) []RedactionFinding {
	if len(in) == 0 {
		return nil
	}
	out := make([]RedactionFinding, 0, len(in))
	for _, f := range in {
		out = append(out, RedactionFinding{
			File:           f.File,
			Line:           f.Line,
			Column:         f.Column,
			Rule:           f.Rule,
			Severity:       f.Severity,
			MaskedLocation: f.MaskedLocation,
		})
	}
	return out
}

func isSecretKeyName(key string) bool {
	lower := strings.ToLower(strings.TrimSpace(key))
	if lower == "" {
		return false
	}
	for _, frag := range secretQueryKeyFragments {
		if strings.Contains(lower, frag) {
			return true
		}
	}
	return false
}

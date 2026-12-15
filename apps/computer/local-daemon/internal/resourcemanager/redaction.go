package resourcemanager

import (
	"path/filepath"
	"regexp"
	"strings"
)

const (
	maxCommandSummaryLen  = 160
	maxCommandSummaryArgs = 6
)

var (
	urlCredsRe       = regexp.MustCompile(`(?i)([a-z][a-z0-9+.-]*://)([^\s/@:]+(?::[^\s/@]*)?@)`)
	inlineSecretRe   = regexp.MustCompile(`(?i)(bearer\s+[a-z0-9._~+/=-]+|basic\s+[a-z0-9+/=]{6,}|eyJ[a-z0-9_-]{8,}\.eyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_]{8,}|github_pat_[a-z0-9_]{12,}|xox[baprs]-[a-z0-9-]{8,}|AIza[0-9a-z_-]{20,}|AKIA[0-9A-Z]{16}|hf_[a-z0-9]{12,}|npm_[a-z0-9]{12,})`)
	querySecretRe    = regexp.MustCompile(`(?i)([?&](?:api[_-]?key|apikey|token|access[_-]?token|auth|secret|password|passwd|key|session|cookie|sig|signature)=)([^&\s]+)`)
	sensitivePathRe  = regexp.MustCompile(`(?i)(?:/Users/[^/\s]+|/home/[^/\s]+|[A-Za-z]:\\Users\\[^\\\s]+|/Volumes/[^/\s]+|/private/var/folders/[^\s]+|/var/folders/[^\s]+)`)
	nonHomeAbsPathRe = regexp.MustCompile(`^/(?:opt|srv|mnt|etc|var|private|data|workspace|workspaces|root)/`)
)

var sensitiveKeyFragments = []string{
	"token",
	"secret",
	"password",
	"passwd",
	"apikey",
	"api_key",
	"api-key",
	"access_key",
	"access-key",
	"private_key",
	"private-key",
	"signing_key",
	"signing-key",
	"authorization",
	"bearer",
	"cookie",
	"session",
	"credential",
	"auth",
	"private",
}

var exactSensitiveFlags = map[string]bool{
	"-p":             true,
	"-u":             true,
	"-b":             true,
	"--user":         true,
	"--proxy-user":   true,
	"--proxy-pass":   true,
	"--key":          true,
	"--pwd":          true,
	"--pass":         true,
	"--passphrase":   true,
	"--client-id":    false,
	"--bearer":       true,
	"--cookie":       true,
	"--set-cookie":   true,
	"--auth":         true,
	"--token":        true,
	"--secret":       true,
	"--password":     true,
	"--passwd":       true,
	"--api-key":      true,
	"--apikey":       true,
	"--access-key":   true,
	"--private-key":  true,
	"--credential":   true,
	"--credentials":  true,
	"--session":      true,
	"--x-api-key":    true,
	"--signing-key":  true,
	"--oauth-token":  true,
	"--access-token": true,
}

var headerFlagNames = map[string]bool{
	"-h":             true,
	"--header":       true,
	"--proxy-header": true,
}

// sanitizeCommandSummary performs token-aware redaction BEFORE joining argv so
// space-separated secret flags (`--token secret`, `-H "Authorization: Bearer ..."`)
// and URL credentials cannot leak across argument boundaries.
func (s *Service) sanitizeCommandSummary(p rawOSProcess) string {
	var execName string
	if len(p.Args) > 0 && strings.TrimSpace(p.Args[0]) != "" {
		execName = filepath.Base(strings.TrimSpace(p.Args[0]))
	} else if strings.TrimSpace(p.ExecPath) != "" {
		execName = filepath.Base(strings.TrimSpace(p.ExecPath))
	} else {
		execName = strings.TrimSpace(p.Name)
	}
	execName = s.redactTokenText(execName)

	if len(p.Args) <= 1 {
		return clipSummary(execName)
	}

	tokens := make([]string, 0, min(len(p.Args), maxCommandSummaryArgs+1))
	if execName != "" {
		tokens = append(tokens, execName)
	}

	args := p.Args[1:]
	for i := 0; i < len(args) && len(tokens) < maxCommandSummaryArgs+1; i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}

		// Handle header flags (`-H "Authorization: Bearer ..."` or `--header=...` or `-HAuthorization:...`).
		lowerTok := strings.ToLower(tok)
		if headerFlagNames[lowerTok] {
			if i+1 < len(args) {
				i++
				tokens = append(tokens, tok, s.sanitizeHeaderArg(args[i]))
			} else {
				tokens = append(tokens, tok)
			}
			continue
		}
		if strings.HasPrefix(lowerTok, "--header=") || strings.HasPrefix(lowerTok, "--proxy-header=") {
			flagPart, headerVal, _ := strings.Cut(tok, "=")
			tokens = append(tokens, flagPart+"="+s.sanitizeHeaderArg(headerVal))
			continue
		}
		if len(tok) > 2 && (strings.HasPrefix(tok, "-H") || strings.HasPrefix(tok, "-h")) && strings.Contains(tok[2:], ":") {
			tokens = append(tokens, tok[:2]+s.sanitizeHeaderArg(tok[2:]))
			continue
		}

		// Handle `--flag=value` or `ENV_KEY=VALUE` (never split URLs containing `?key=val`).
		if !strings.Contains(tok, "://") {
			if keyPart, valPart, hasEq := strings.Cut(tok, "="); hasEq && !strings.ContainsAny(keyPart, "?/&") {
				if isSensitiveFlagOrKey(keyPart) {
					tokens = append(tokens, keyPart+"=[REDACTED]")
					continue
				}
				// Even for non-sensitive flags, scrub embedded secrets/paths from the value.
				tokens = append(tokens, keyPart+"="+s.redactTokenText(valPart))
				continue
			}
		}

		// Handle space-separated sensitive flags (`--token <secret>`, `--api-key <secret>`, `-p <pass>`).
		if isSensitiveFlag(tok) {
			if i+1 < len(args) {
				i++
				tokens = append(tokens, tok, "[REDACTED]")
			} else {
				tokens = append(tokens, tok)
			}
			continue
		}

		// Handle attached short auth flags (`-uuser:pass`, `-psecret`).
		if len(tok) > 2 && (strings.HasPrefix(tok, "-p") || strings.HasPrefix(tok, "-u")) {
			tokens = append(tokens, tok[:2]+"[REDACTED]")
			continue
		}

		tokens = append(tokens, s.redactTokenText(tok))
	}

	return clipSummary(strings.Join(tokens, " "))
}

func (s *Service) sanitizeHeaderArg(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if name, _, ok := strings.Cut(trimmed, ":"); ok {
		cleanName := strings.TrimSpace(name)
		if isSensitiveKeyName(cleanName) {
			return cleanName + ": [REDACTED]"
		}
		return cleanName + ": " + s.redactTokenText(strings.TrimSpace(trimmed[len(name)+1:]))
	}
	return "[REDACTED]"
}

func isSensitiveFlag(tok string) bool {
	if !strings.HasPrefix(tok, "-") {
		return false
	}
	lower := strings.ToLower(strings.TrimSpace(tok))
	if exact, known := exactSensitiveFlags[lower]; known {
		return exact
	}
	return isSensitiveKeyName(strings.TrimLeft(lower, "-"))
}

func isSensitiveFlagOrKey(keyPart string) bool {
	lower := strings.ToLower(strings.TrimSpace(keyPart))
	if exact, known := exactSensitiveFlags[lower]; known {
		return exact
	}
	return isSensitiveKeyName(strings.TrimLeft(lower, "-"))
}

func isSensitiveKeyName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return false
	}
	for _, frag := range sensitiveKeyFragments {
		if strings.Contains(lower, frag) {
			return true
		}
	}
	return lower == "key" || lower == "pwd" || lower == "pass"
}

func (s *Service) redactTokenText(token string) string {
	cleaned := strings.TrimSpace(token)
	if cleaned == "" {
		return ""
	}
	cleaned = urlCredsRe.ReplaceAllString(cleaned, "${1}[REDACTED]@")
	cleaned = querySecretRe.ReplaceAllString(cleaned, "${1}[REDACTED]")
	cleaned = inlineSecretRe.ReplaceAllString(cleaned, "[REDACTED]")
	if s.homeDir != "" {
		cleaned = strings.ReplaceAll(cleaned, s.homeDir, "~")
	}
	cleaned = sensitivePathRe.ReplaceAllString(cleaned, "~")
	if nonHomeAbsPathRe.MatchString(cleaned) {
		cleaned = "<path>/" + filepath.Base(cleaned)
	}
	return strings.Join(strings.Fields(cleaned), " ")
}

func clipSummary(s string) string {
	cleaned := strings.Join(strings.Fields(s), " ")
	if len(cleaned) > maxCommandSummaryLen {
		return cleaned[:maxCommandSummaryLen-1] + "…"
	}
	return cleaned
}

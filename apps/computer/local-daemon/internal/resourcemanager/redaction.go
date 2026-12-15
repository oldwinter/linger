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
	"--header":       true,
	"--proxy-header": true,
}

var inlineScriptFlags = map[string]bool{
	"-c":              true,
	"-lc":             true,
	"-ec":             true,
	"-xc":             true,
	"-ic":             true,
	"-pc":             true,
	"-cl":             true,
	"-ce":             true,
	"-cx":             true,
	"-cp":             true,
	"-euoc":           true,
	"/c":              true,
	"/k":              true,
	"-command":        true,
	"-encodedcommand": true,
	"-enc":            true,
	"-e":              true,
	"--eval":          true,
	"-eval":           true,
	"--exec":          true,
}

var inlineScriptEqPrefixes = []string{
	"--eval=",
	"-eval=",
	"--exec=",
	"-command=",
	"-encodedcommand=",
	"-enc=",
}

type shellContextKind int

const (
	shellKindNone shellContextKind = iota
	shellKindPOSIX
	shellKindPowerShell
	shellKindCmd
	shellKindInterpreter
)

var posixShellNames = map[string]bool{
	"sh":   true,
	"bash": true,
	"zsh":  true,
	"dash": true,
	"ash":  true,
	"ksh":  true,
	"csh":  true,
	"tcsh": true,
	"fish": true,
}

var interpreterNames = map[string]bool{
	"node":      true,
	"deno":      true,
	"bun":       true,
	"python":    true,
	"python2":   true,
	"python3":   true,
	"ruby":      true,
	"perl":      true,
	"php":       true,
	"lua":       true,
	"osascript": true,
}

func normalizeExecBase(name string) string {
	trimmed := strings.TrimSpace(name)
	if idx := strings.LastIndexAny(trimmed, "/\\"); idx >= 0 {
		trimmed = trimmed[idx+1:]
	}
	base := strings.ToLower(trimmed)
	base = strings.TrimPrefix(base, "-")
	base = strings.TrimSuffix(base, ".exe")
	return base
}

func classifyShellOrInterpreter(name string) shellContextKind {
	base := normalizeExecBase(name)
	if posixShellNames[base] {
		return shellKindPOSIX
	}
	if base == "pwsh" || base == "powershell" {
		return shellKindPowerShell
	}
	if base == "cmd" {
		return shellKindCmd
	}
	if interpreterNames[base] || strings.HasPrefix(base, "python3.") || strings.HasPrefix(base, "python2.") {
		return shellKindInterpreter
	}
	return shellKindNone
}

func isInlineScriptFlag(tok string, kind shellContextKind) bool {
	lower := strings.ToLower(strings.TrimSpace(tok))
	if inlineScriptFlags[lower] {
		return true
	}
	// Combined POSIX short shell option clusters containing 'c' (e.g. -pc, -lc,
	// -ec, -xc, -euoc, -elc). Scoped to POSIX shells so PowerShell long single-
	// dash flags like -ExecutionPolicy are never misclassified as inline scripts.
	if kind == shellKindPOSIX && len(lower) >= 2 && lower[0] == '-' && lower[1] != '-' {
		hasC := false
		for _, ch := range lower[1:] {
			if ch < 'a' || ch > 'z' {
				return false
			}
			if ch == 'c' {
				hasC = true
			}
		}
		return hasC
	}
	return false
}

func redactAttachedInlineScriptFlag(tok string, kind shellContextKind) (string, bool) {
	lower := strings.ToLower(tok)
	for _, prefix := range inlineScriptEqPrefixes {
		if strings.HasPrefix(lower, prefix) {
			flagPart, _, _ := strings.Cut(tok, "=")
			return flagPart + "=[REDACTED_SCRIPT]", true
		}
	}
	if len(tok) > 2 && (strings.HasPrefix(tok, "-c") || strings.HasPrefix(tok, "-e") || strings.HasPrefix(lower, "/c") || strings.HasPrefix(lower, "/k")) {
		rest := tok[2:]
		if kind != shellKindNone || strings.ContainsAny(rest, " \t\n;|$&'\"`()=") {
			return tok[:2] + "[REDACTED_SCRIPT]", true
		}
	}
	return "", false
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
	shellKind := classifyShellOrInterpreter(execName)
	for i := 0; i < len(args) && len(tokens) < maxCommandSummaryArgs+1; i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if shellKind == shellKindNone && !strings.HasPrefix(tok, "-") {
			if detected := classifyShellOrInterpreter(tok); detected != shellKindNone {
				shellKind = detected
			}
		}
		inShellContext := shellKind != shellKindNone

		// Handle header flags (`-H "Authorization: Bearer ..."` or `--header=...` or `-HAuthorization:...`).
		// Never treat `-H` or `-h` as an HTTP header flag inside shell/interpreter contexts
		// (e.g. `bash -H -c ...` or `bash -h -c ...`).
		lowerTok := strings.ToLower(tok)
		if headerFlagNames[lowerTok] || (!inShellContext && tok == "-H") {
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
		if !inShellContext && len(tok) > 2 && strings.HasPrefix(tok, "-H") && strings.Contains(tok[2:], ":") {
			tokens = append(tokens, tok[:2]+s.sanitizeHeaderArg(tok[2:]))
			continue
		}

		// Handle inline shell/interpreter script flags (`-c`, `-pc`, `-lc`, `-ec`,
		// `-xc`, `/c`, `/k`, `-Command`, `-EncodedCommand`, `-e`, `--eval`) and
		// attached forms. Collapse the ENTIRE command tail (all remaining tokens)
		// into a single `[REDACTED_SCRIPT]` so multi-token invocations like
		// `pwsh -Command Write-Output SECRET` or `cmd /c echo SECRET & set K=1`
		// never leak trailing arguments.
		if isInlineScriptFlag(tok, shellKind) {
			if i+1 < len(args) {
				tokens = append(tokens, tok, "[REDACTED_SCRIPT]")
			} else {
				tokens = append(tokens, tok)
			}
			break
		}
		if redactedScript, ok := redactAttachedInlineScriptFlag(tok, shellKind); ok {
			tokens = append(tokens, redactedScript)
			break
		}

		// Handle `--flag=value` or `ENV_KEY=VALUE` BEFORE URL checks so sensitive
		// keys holding URL values (e.g. `--token=https://...`, `API_KEY=https://...`)
		// are always redacted in full rather than falling through to URL redaction.
		// Bare URLs contain `:` before `=` and are excluded by the keyPart check.
		if keyPart, valPart, hasEq := strings.Cut(tok, "="); hasEq && keyPart != "" && !strings.ContainsAny(keyPart, ":/?&") {
			if isSensitiveFlagOrKey(keyPart) {
				tokens = append(tokens, keyPart+"=[REDACTED]")
				continue
			}
			// Even for non-sensitive flags, scrub embedded secrets/paths from the value.
			tokens = append(tokens, keyPart+"="+s.redactTokenText(valPart))
			continue
		}

		// Handle space-separated sensitive flags (`--token <secret>`, `--api-key <secret>`, `-p <pass>`).
		// In shell/interpreter contexts, short POSIX flags `-p`, `-u`, `-b` are
		// shell options (privileged/unbuffered/nounset/notify) and must never
		// swallow a following `-c` / `-e` script flag.
		if isSensitiveFlag(tok, inShellContext) {
			if i+1 < len(args) {
				i++
				tokens = append(tokens, tok, "[REDACTED]")
			} else {
				tokens = append(tokens, tok)
			}
			continue
		}

		// Handle attached short auth flags (`-uuser:pass`, `-psecret`) outside
		// shell/interpreter contexts.
		if !inShellContext && len(tok) > 2 && (strings.HasPrefix(tok, "-p") || strings.HasPrefix(tok, "-u")) {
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

func isSensitiveFlag(tok string, inShellContext bool) bool {
	if !strings.HasPrefix(tok, "-") {
		return false
	}
	lower := strings.ToLower(strings.TrimSpace(tok))
	if inShellContext && (lower == "-p" || lower == "-u" || lower == "-b") {
		return false
	}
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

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

type commandKind int

const (
	cmdKindGeneric commandKind = iota
	cmdKindPOSIXShell
	cmdKindPowerShell
	cmdKindCmd
	cmdKindJSRuntime
	cmdKindPython
	cmdKindRubyPerl
	cmdKindPHP
	cmdKindLua
)

const maxWrapperDepth = 8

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

var jsRuntimeNames = map[string]bool{
	"node":   true,
	"nodejs": true,
	"deno":   true,
	"bun":    true,
}

var rubyPerlNames = map[string]bool{
	"ruby":      true,
	"perl":      true,
	"osascript": true,
}

var envArgFlags = map[string]bool{
	"-u":               true,
	"--unset":          true,
	"-C":               true,
	"--chdir":          true,
	"-P":               true,
	"-a":               true,
	"--argv0":          true,
	"--block-signal":   true,
	"--default-signal": true,
	"--ignore-signal":  true,
}

var sudoArgFlags = map[string]bool{
	"-u":                true,
	"--user":            true,
	"-g":                true,
	"--group":           true,
	"-h":                true,
	"--host":            true,
	"-p":                true,
	"--prompt":          true,
	"-r":                true,
	"--role":            true,
	"-t":                true,
	"--type":            true,
	"-C":                true,
	"--close-from":      true,
	"-D":                true,
	"--chdir":           true,
	"-R":                true,
	"--chroot":          true,
	"-T":                true,
	"--command-timeout": true,
	"-U":                true,
	"--other-user":      true,
}

var ioniceArgFlags = map[string]bool{
	"-c":          true,
	"--class":     true,
	"-n":          true,
	"--classdata": true,
	"-p":          true,
	"-P":          true,
	"-u":          true,
}

var timeArgFlags = map[string]bool{
	"-f":       true,
	"--format": true,
	"-o":       true,
	"--output": true,
}

var timeoutArgFlags = map[string]bool{
	"-k":           true,
	"--kill-after": true,
	"-s":           true,
	"--signal":     true,
}

var stdbufArgFlags = map[string]bool{
	"-i":       true,
	"--input":  true,
	"-o":       true,
	"--output": true,
	"-e":       true,
	"--error":  true,
}

var pythonBoolShortFlags = map[byte]bool{
	'u': true, 'B': true, 'E': true, 'I': true, 'O': true,
	'P': true, 'S': true, 's': true, 'q': true, 'v': true,
	'i': true, 'b': true, 'd': true, 't': true, 'x': true,
}

var jsRuntimeEqPrefixes = []string{
	"--print=",
	"--eval=",
	"--exec=",
	"-p=",
	"-e=",
}

var rubyPerlEqPrefixes = []string{
	"--eval=",
	"-eval=",
	"--exec=",
	"-e=",
}

var powerShellEqPrefixes = []string{
	"-command=",
	"-c=",
	"-encodedcommand=",
	"-ec=",
	"-enc=",
	"-e=",
}

var powerShellInlineFlags = map[string]bool{
	"-command":        true,
	"-c":              true,
	"-encodedcommand": true,
	"-ec":             true,
	"-enc":            true,
	"-e":              true,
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

func classifyCommandKind(name string) commandKind {
	base := normalizeExecBase(name)
	switch {
	case posixShellNames[base]:
		return cmdKindPOSIXShell
	case base == "pwsh" || base == "powershell":
		return cmdKindPowerShell
	case base == "cmd":
		return cmdKindCmd
	case jsRuntimeNames[base]:
		return cmdKindJSRuntime
	case base == "python" || base == "python2" || base == "python3" || strings.HasPrefix(base, "python3.") || strings.HasPrefix(base, "python2."):
		return cmdKindPython
	case rubyPerlNames[base]:
		return cmdKindRubyPerl
	case base == "php":
		return cmdKindPHP
	case base == "lua":
		return cmdKindLua
	default:
		return cmdKindGeneric
	}
}

func isEnvAssignment(tok string) bool {
	key, _, hasEq := strings.Cut(tok, "=")
	if !hasEq || key == "" || strings.HasPrefix(key, "-") {
		return false
	}
	return !strings.ContainsAny(key, "/\\:?&")
}

func skipWrapperOptions(args []string, start int, argFlags map[string]bool, allowEnvAssign bool) int {
	i := start
	endOpts := false
	for i < len(args) {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			i++
			continue
		}
		if !endOpts {
			if tok == "--" {
				endOpts = true
				i++
				continue
			}
			if argFlags != nil && argFlags[tok] {
				i += 2
				continue
			}
			if strings.HasPrefix(tok, "-") && tok != "-" {
				i++
				continue
			}
		}
		if allowEnvAssign && isEnvAssignment(tok) {
			i++
			continue
		}
		return i
	}
	return len(args)
}

func skipEnvWrapper(args []string, start int) (nextIdx int, splitStringIdx int, stop bool) {
	i := start
	endOpts := false
	for i < len(args) {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			i++
			continue
		}
		if !endOpts {
			if tok == "--" {
				endOpts = true
				i++
				continue
			}
			if tok == "-" {
				i++
				continue
			}
			if tok == "-S" || tok == "--split-string" {
				if i+1 < len(args) && strings.ContainsAny(args[i+1], " \t\n\r") {
					return i, i, true
				}
				i++
				continue
			}
			if strings.HasPrefix(tok, "--split-string=") || (len(tok) > 2 && strings.HasPrefix(tok, "-S")) {
				return i, i, true
			}
			if envArgFlags[tok] {
				i += 2
				continue
			}
			if strings.HasPrefix(tok, "-") {
				i++
				continue
			}
		}
		if isEnvAssignment(tok) {
			i++
			continue
		}
		return i, -1, false
	}
	return len(args), -1, true
}

func resolveEffectiveCommand(args []string, fallbackExec string) (cmdIdx int, cmdBase string, cmdKind commandKind, envSplitIdx int) {
	envSplitIdx = -1
	if len(args) == 0 {
		base := normalizeExecBase(fallbackExec)
		return -1, base, classifyCommandKind(fallbackExec), -1
	}

	idx := 0
	for depth := 0; depth < maxWrapperDepth && idx < len(args); depth++ {
		rawTok := strings.TrimSpace(args[idx])
		if rawTok == "" {
			if idx == 0 {
				rawTok = fallbackExec
			} else {
				idx++
				continue
			}
		}
		base := normalizeExecBase(rawTok)
		switch base {
		case "env":
			next, splitIdx, stop := skipEnvWrapper(args, idx+1)
			if stop {
				return len(args), "", cmdKindGeneric, splitIdx
			}
			idx = next
		case "sudo":
			idx = skipWrapperOptions(args, idx+1, sudoArgFlags, true)
		case "nohup":
			idx = skipWrapperOptions(args, idx+1, nil, false)
		case "nice":
			idx = skipWrapperOptions(args, idx+1, map[string]bool{"-n": true, "--adjustment": true}, false)
		case "ionice":
			idx = skipWrapperOptions(args, idx+1, ioniceArgFlags, false)
		case "time":
			idx = skipWrapperOptions(args, idx+1, timeArgFlags, false)
		case "timeout":
			next := skipWrapperOptions(args, idx+1, timeoutArgFlags, false)
			// Skip the mandatory positional <duration> operand after timeout flags.
			if next < len(args) {
				next++
			}
			idx = next
		case "stdbuf":
			idx = skipWrapperOptions(args, idx+1, stdbufArgFlags, false)
		case "exec":
			idx = skipWrapperOptions(args, idx+1, map[string]bool{"-a": true}, false)
		case "command":
			idx = skipWrapperOptions(args, idx+1, nil, false)
		default:
			return idx, base, classifyCommandKind(rawTok), -1
		}
	}

	if idx >= len(args) {
		return len(args), "", cmdKindGeneric, envSplitIdx
	}
	rawTok := strings.TrimSpace(args[idx])
	if rawTok == "" && idx == 0 {
		rawTok = fallbackExec
	}
	return idx, normalizeExecBase(rawTok), classifyCommandKind(rawTok), envSplitIdx
}

func isASCIIShortClusterContaining(tok string, targets string, allowUpper bool) bool {
	if len(tok) < 2 || tok[0] != '-' || tok[1] == '-' {
		return false
	}
	matched := false
	for i := 1; i < len(tok); i++ {
		ch := tok[i]
		isLower := ch >= 'a' && ch <= 'z'
		isUpper := allowUpper && ch >= 'A' && ch <= 'Z'
		if !isLower && !isUpper {
			return false
		}
		if strings.IndexByte(targets, ch) >= 0 {
			matched = true
		}
	}
	return matched
}

func isInlineScriptFlag(tok string, kind commandKind, cmdBase string) bool {
	trimmed := strings.TrimSpace(tok)
	lower := strings.ToLower(trimmed)
	switch kind {
	case cmdKindPOSIXShell:
		return trimmed == "-c" || isASCIIShortClusterContaining(trimmed, "c", true)
	case cmdKindJSRuntime:
		if lower == "-p" || lower == "--print" || lower == "-e" || lower == "--eval" {
			return true
		}
		if cmdBase == "deno" && lower == "eval" {
			return true
		}
		return isASCIIShortClusterContaining(trimmed, "ep", false)
	case cmdKindPython:
		if trimmed == "-c" {
			return true
		}
		if len(trimmed) >= 2 && trimmed[0] == '-' && trimmed[1] != '-' && trimmed[len(trimmed)-1] == 'c' {
			for i := 1; i < len(trimmed)-1; i++ {
				if !pythonBoolShortFlags[trimmed[i]] {
					return false
				}
			}
			return true
		}
		return false
	case cmdKindRubyPerl:
		if lower == "-e" || lower == "--eval" || lower == "--exec" {
			return true
		}
		if (cmdBase == "ruby" || cmdBase == "perl") && len(trimmed) >= 2 && trimmed[0] == '-' && trimmed[1] != '-' && trimmed[len(trimmed)-1] == 'e' {
			return isASCIIShortClusterContaining(trimmed, "e", true)
		}
		return false
	case cmdKindPHP:
		return trimmed == "-r" || lower == "--run" || trimmed == "-R" || trimmed == "-B" || trimmed == "-E"
	case cmdKindLua:
		return trimmed == "-e"
	case cmdKindPowerShell:
		return powerShellInlineFlags[lower]
	case cmdKindCmd:
		return lower == "/c" || lower == "/k"
	default:
		return false
	}
}

func matchEqPrefix(tok, lower string, prefixes []string) (string, bool) {
	for _, prefix := range prefixes {
		if strings.HasPrefix(lower, prefix) {
			flagPart, _, _ := strings.Cut(tok, "=")
			return flagPart + "=[REDACTED_SCRIPT]", true
		}
	}
	return "", false
}

func redactAttachedInlineScriptFlag(tok string, kind commandKind) (string, bool) {
	lower := strings.ToLower(tok)
	switch kind {
	case cmdKindPOSIXShell:
		if len(tok) > 2 && strings.HasPrefix(tok, "-c") {
			return "-c[REDACTED_SCRIPT]", true
		}
	case cmdKindJSRuntime:
		if redacted, ok := matchEqPrefix(tok, lower, jsRuntimeEqPrefixes); ok {
			return redacted, true
		}
		if len(tok) > 2 && (strings.HasPrefix(tok, "-p") || strings.HasPrefix(tok, "-e")) {
			return tok[:2] + "[REDACTED_SCRIPT]", true
		}
	case cmdKindPython:
		if strings.HasPrefix(lower, "-c=") {
			return "-c=[REDACTED_SCRIPT]", true
		}
		if len(tok) > 2 && strings.HasPrefix(tok, "-c") {
			return "-c[REDACTED_SCRIPT]", true
		}
		if len(tok) > 2 && tok[0] == '-' && tok[1] != '-' {
			for i := 1; i < len(tok)-1; i++ {
				if tok[i] == 'c' {
					return tok[:i+1] + "[REDACTED_SCRIPT]", true
				}
				if !pythonBoolShortFlags[tok[i]] {
					break
				}
			}
		}
	case cmdKindRubyPerl:
		if redacted, ok := matchEqPrefix(tok, lower, rubyPerlEqPrefixes); ok {
			return redacted, true
		}
		if len(tok) > 2 && strings.HasPrefix(tok, "-e") {
			return "-e[REDACTED_SCRIPT]", true
		}
	case cmdKindPHP:
		if redacted, ok := matchEqPrefix(tok, lower, []string{"--run=", "-r="}); ok {
			return redacted, true
		}
		if len(tok) > 2 && (strings.HasPrefix(tok, "-r") || strings.HasPrefix(tok, "-R") || strings.HasPrefix(tok, "-B") || strings.HasPrefix(tok, "-E")) {
			return tok[:2] + "[REDACTED_SCRIPT]", true
		}
	case cmdKindLua:
		if strings.HasPrefix(lower, "-e=") {
			return "-e=[REDACTED_SCRIPT]", true
		}
		if len(tok) > 2 && strings.HasPrefix(tok, "-e") {
			return "-e[REDACTED_SCRIPT]", true
		}
	case cmdKindPowerShell:
		return matchEqPrefix(tok, lower, powerShellEqPrefixes)
	case cmdKindCmd:
		if len(tok) > 2 && (strings.HasPrefix(lower, "/c") || strings.HasPrefix(lower, "/k")) {
			return tok[:2] + "[REDACTED_SCRIPT]", true
		}
	}
	return "", false
}

// sanitizeCommandSummary performs token-aware redaction BEFORE joining argv so
// space-separated secret flags (`--token secret`, `-H "Authorization: Bearer ..."`)
// and URL credentials cannot leak across argument boundaries.
func (s *Service) sanitizeCommandSummary(p rawOSProcess) string {
	var rawExec string
	if len(p.Args) > 0 && strings.TrimSpace(p.Args[0]) != "" {
		rawExec = strings.TrimSpace(p.Args[0])
	} else if strings.TrimSpace(p.ExecPath) != "" {
		rawExec = strings.TrimSpace(p.ExecPath)
	} else {
		rawExec = strings.TrimSpace(p.Name)
	}
	execName := s.redactTokenText(filepath.Base(rawExec))

	if len(p.Args) <= 1 {
		return clipSummary(execName)
	}

	tokens := make([]string, 0, min(len(p.Args), maxCommandSummaryArgs+1))
	if execName != "" {
		tokens = append(tokens, execName)
	}

	cmdIdx, cmdBase, cmdKind, envSplitIdx := resolveEffectiveCommand(p.Args, rawExec)
	args := p.Args[1:]
	for i := 0; i < len(args) && len(tokens) < maxCommandSummaryArgs+1; i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		argIdx := i + 1

		// Redact combined `env -S "<cmd string>"` strings cleanly without leaking inline code.
		if envSplitIdx >= 0 && argIdx == envSplitIdx {
			lowerTok := strings.ToLower(tok)
			if strings.HasPrefix(lowerTok, "--split-string=") {
				flagPart, _, _ := strings.Cut(tok, "=")
				tokens = append(tokens, flagPart+"=[REDACTED_SCRIPT]")
				break
			}
			if len(tok) > 2 && strings.HasPrefix(tok, "-S") {
				tokens = append(tokens, "-S[REDACTED_SCRIPT]")
				break
			}
			if i+1 < len(args) {
				tokens = append(tokens, tok, "[REDACTED_SCRIPT]")
			} else {
				tokens = append(tokens, tok)
			}
			break
		}

		// The resolved executable slot itself (after wrappers like env/sudo/timeout)
		// is never treated as a flag or sensitive value.
		if argIdx == cmdIdx {
			tokens = append(tokens, s.redactTokenText(tok))
			continue
		}

		activeKind := cmdKindGeneric
		activeBase := ""
		if argIdx > cmdIdx {
			activeKind = cmdKind
			activeBase = cmdBase
		}
		isPOSIXShell := activeKind == cmdKindPOSIXShell
		nextTok := ""
		if i+1 < len(args) {
			nextTok = strings.TrimSpace(args[i+1])
		}
		// Never allow a wrapper option before cmdIdx to consume the resolved command token.
		canConsumeNext := i+1 < len(args) && (argIdx > cmdIdx || argIdx+1 < cmdIdx)

		// Handle header flags (`-H "Authorization: Bearer ..."` or `--header=...` or `-HAuthorization:...`).
		// Never treat `-H` as an HTTP header flag inside POSIX shells (e.g. `bash -H -c ...`).
		lowerTok := strings.ToLower(tok)
		if headerFlagNames[lowerTok] || (!isPOSIXShell && tok == "-H") {
			if canConsumeNext {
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
		if !isPOSIXShell && len(tok) > 2 && strings.HasPrefix(tok, "-H") && strings.Contains(tok[2:], ":") {
			tokens = append(tokens, tok[:2]+s.sanitizeHeaderArg(tok[2:]))
			continue
		}

		// Handle inline shell/interpreter script flags strictly scoped to activeKind.
		// Collapse the ENTIRE remaining tail into a single `[REDACTED_SCRIPT]`.
		if isInlineScriptFlag(tok, activeKind, activeBase) {
			if i+1 < len(args) {
				tokens = append(tokens, tok, "[REDACTED_SCRIPT]")
			} else {
				tokens = append(tokens, tok)
			}
			break
		}
		if redactedScript, ok := redactAttachedInlineScriptFlag(tok, activeKind); ok {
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

		// Handle space-separated sensitive flags (`--token <secret>`, `--api-key <secret>`, `-p <pass>`, `-u <user:pass>`).
		if isSensitiveFlag(tok, activeKind, nextTok) {
			if canConsumeNext {
				i++
				tokens = append(tokens, tok, "[REDACTED]")
			} else {
				tokens = append(tokens, tok)
			}
			continue
		}

		// Handle attached short auth flags (`-uuser:pass`, `-psecret`) outside POSIX shells.
		if !isPOSIXShell && len(tok) > 2 && (strings.HasPrefix(tok, "-p") || strings.HasPrefix(tok, "-u")) {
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

func isSensitiveFlag(tok string, kind commandKind, nextTok string) bool {
	if !strings.HasPrefix(tok, "-") {
		return false
	}
	lower := strings.ToLower(strings.TrimSpace(tok))
	switch kind {
	case cmdKindPOSIXShell:
		if lower == "-p" || lower == "-u" || lower == "-b" {
			return false
		}
	case cmdKindPython:
		if (lower == "-u" || lower == "-b") && strings.HasPrefix(nextTok, "-") {
			return false
		}
	case cmdKindRubyPerl:
		if lower == "-p" && strings.HasPrefix(nextTok, "-") {
			return false
		}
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

// sanitizeBinaryName derives a safe, path-free executable basename for UI icon
// and runtime attribution even when OS P_comm truncates Name to 15-16 chars.
func (s *Service) sanitizeBinaryName(p rawOSProcess) string {
	var candidate string
	switch {
	case strings.TrimSpace(p.ExecPath) != "":
		candidate = strings.TrimSpace(p.ExecPath)
	case len(p.Args) > 0 && strings.TrimSpace(p.Args[0]) != "":
		candidate = strings.TrimSpace(p.Args[0])
	default:
		candidate = strings.TrimSpace(p.Name)
	}
	if candidate == "" {
		return ""
	}
	if idx := strings.LastIndexAny(candidate, "/\\"); idx >= 0 {
		candidate = candidate[idx+1:]
	}
	cleaned := s.redactTokenText(candidate)
	if idx := strings.LastIndexAny(cleaned, "/\\"); idx >= 0 {
		cleaned = cleaned[idx+1:]
	}
	cleaned = strings.TrimSpace(cleaned)
	if len(cleaned) > 64 {
		return cleaned[:64]
	}
	return cleaned
}

func clipSummary(s string) string {
	cleaned := strings.Join(strings.Fields(s), " ")
	if len(cleaned) > maxCommandSummaryLen {
		return cleaned[:maxCommandSummaryLen-1] + "…"
	}
	return cleaned
}

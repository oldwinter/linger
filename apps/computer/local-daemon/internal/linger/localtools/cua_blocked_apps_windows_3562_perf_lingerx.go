package localtools

import (
	"encoding/base64"
	"strings"
	"sync"
	"unicode/utf16"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const (
	maxPowerShellEncodedBase64Bytes  = 128 * 1024
	maxPowerShellEncodedDecodedBytes = 96 * 1024
)

// decodePowerShellEncodedCommandStrict decodes PowerShell `-EncodedCommand`
// payloads supporting full Windows CreateProcess lengths (up to 128 KiB Base64)
// and unconditionally decoding even-length Base64 as UTF-16LE (removing the
// fail-open ASCII-ratio heuristic that broke on non-ASCII comments). Returns
// ok=false on any malformed, empty, or oversized payload so callers fail closed.
func decodePowerShellEncodedCommandStrict(raw string) (string, bool) {
	cleaned := cleanPowerShellEncodedBase64(raw)
	if cleaned == "" || len(cleaned) > maxPowerShellEncodedBase64Bytes {
		return "", false
	}
	var decoded []byte
	var err error
	if decoded, err = base64.StdEncoding.DecodeString(cleaned); err != nil {
		if decoded, err = base64.RawStdEncoding.DecodeString(cleaned); err != nil {
			return "", false
		}
	}
	if len(decoded) == 0 || len(decoded) > maxPowerShellEncodedDecodedBytes {
		return "", false
	}
	if len(decoded)%2 != 0 {
		return "", false
	}
	units := make([]uint16, len(decoded)/2)
	for i := range units {
		units[i] = uint16(decoded[i*2]) | uint16(decoded[i*2+1])<<8
	}
	if len(units) > 0 && units[0] == 0xFEFF {
		units = units[1:]
	}
	text := strings.TrimSpace(strings.TrimLeft(string(utf16.Decode(units)), "\uFEFF"))
	if text == "" {
		return "", false
	}
	return text, true
}

// extractWindowsPowerShellEncodedCommandArgs inspects PowerShell CLI arguments
// (both multi-arg and single-string forms) for `-EncodedCommand` / `-ec` / `-e`
// and decodes it strictly. When an encoded-command flag is present and cannot
// be decoded cleanly, failClosed=true is returned.
func extractWindowsPowerShellEncodedCommandArgs(args []string) (decoded string, found bool, failClosed bool) {
	toks := args
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		raw := normalizePowerShellCommandText(strings.TrimSpace(args[0]))
		if len(raw) >= 2 && (raw[0] == '-' || raw[0] == '/' || raw[0] == '"') {
			toks = splitWindowsWTArgTokens(raw)
		}
	}
	for i := 0; i < len(toks); i++ {
		tok := normalizePowerShellToken(toks[i])
		if tok == "" {
			continue
		}
		if inlineB64, ok := extractPowerShellEncodedCommandInline(tok); ok {
			dec, decOK := decodePowerShellEncodedCommandStrict(inlineB64)
			return dec, true, !decOK
		}
		if isPowerShellEncodedCommandFlag(tok) {
			if i+1 >= len(toks) {
				return "", true, true
			}
			dec, decOK := decodePowerShellEncodedCommandStrict(toks[i+1])
			return dec, true, !decOK
		}
		low := asciiLowerString(tok)
		if matched, _, _, _ := matchPowerShellCommandFlag(tok); matched {
			return "", false, false
		}
		if ok, takesVal := isWindowsPowerShellBenignStartupFlag(low); ok {
			if takesVal && i+1 < len(toks) {
				i++
			}
			continue
		}
		if low[0] != '-' && low[0] != '/' {
			return "", false, false
		}
	}
	return "", false, false
}

// stripPowerShellBlockComments removes `<# ... #>` block comments outside
// quotes so non-ASCII or obfuscated block comments cannot mask following
// commands in PowerShell payloads.
func stripPowerShellBlockComments(raw string) string {
	if !strings.Contains(raw, "<#") {
		return raw
	}
	var b strings.Builder
	b.Grow(len(raw))
	n := len(raw)
	inQuote := byte(0)
	for i := 0; i < n; i++ {
		ch := raw[i]
		if inQuote != 0 {
			b.WriteByte(ch)
			if ch == '`' && inQuote == '"' && i+1 < n {
				b.WriteByte(raw[i+1])
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < n && raw[i+1] == inQuote {
					b.WriteByte(raw[i+1])
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			b.WriteByte(ch)
			continue
		}
		if ch == '<' && i+1 < n && raw[i+1] == '#' {
			end := strings.Index(raw[i+2:], "#>")
			if end < 0 {
				break
			}
			b.WriteByte(' ')
			i = i + 2 + end + 1
			continue
		}
		b.WriteByte(ch)
	}
	return b.String()
}

// computePowerShellParenMatches precomputes matching `)` indices for every `(`
// in normalized PowerShell text in a single O(N) stack pass (respecting single
// and double quotes and backtick escapes), preventing O(N^2) rescans on
// thousands of unmatched `.AddCommand(` calls.
func computePowerShellParenMatches(s string) []int {
	if strings.IndexByte(s, '(') < 0 || strings.IndexByte(s, ')') < 0 {
		return nil
	}
	n := len(s)
	matches := make([]int, n)
	for i := range matches {
		matches[i] = -1
	}
	var stack []int
	inQuote := byte(0)
	for i := 0; i < n; i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < n {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < n && s[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '`' && i+1 < n {
			i++
			continue
		}
		switch ch {
		case '\'', '"':
			inQuote = ch
		case '(':
			stack = append(stack, i)
		case ')':
			if len(stack) > 0 {
				openIdx := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				matches[openIdx] = i
			}
		}
	}
	return matches
}

type psCmdParenFrame struct {
	start    int
	eligible bool
	inQuote  byte
}

// extractPowerShellCommandParensLinear extracts outermost balanced inline
// `(...)` and `@(...)` expressions (excluding `$()` and method-call argument
// lists) in a single O(N) stack pass, eliminating O(N^2) blowup on unmatched `(`.
func extractPowerShellCommandParensLinear(raw string) []string {
	if !strings.ContainsRune(raw, '(') || !strings.ContainsRune(raw, ')') {
		return nil
	}
	n := len(raw)
	stack := make([]psCmdParenFrame, 1, 16)
	var spans []psSubexprSpan
	for i := 0; i < n; i++ {
		ch := raw[i]
		cur := &stack[len(stack)-1]
		if cur.inQuote != 0 {
			if ch == '`' && cur.inQuote == '"' && i+1 < n {
				i++
				continue
			}
			if ch == cur.inQuote {
				if i+1 < n && raw[i+1] == cur.inQuote {
					i++
					continue
				}
				cur.inQuote = 0
			}
			continue
		}
		if ch == '`' && i+1 < n {
			i++
			continue
		}
		switch ch {
		case '\'', '"':
			cur.inQuote = ch
		case '(':
			eligible := true
			if i > 0 {
				prev := raw[i-1]
				if prev == '$' || isASCIIIdentChar(prev) || prev == '\'' || prev == '"' || prev == ']' || prev == ')' {
					eligible = false
				}
			}
			stack = append(stack, psCmdParenFrame{start: i + 1, eligible: eligible})
		case ')':
			if len(stack) > 1 {
				top := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				if top.eligible {
					for len(spans) > 0 && spans[len(spans)-1].start > top.start {
						spans = spans[:len(spans)-1]
					}
					if i > top.start {
						spans = append(spans, psSubexprSpan{start: top.start, end: i})
					}
				}
			}
		}
	}
	if len(spans) == 0 {
		return nil
	}
	out := make([]string, 0, len(spans))
	for _, sp := range spans {
		if inner := strings.TrimSpace(raw[sp.start:sp.end]); inner != "" {
			out = append(out, inner)
		}
	}
	return out
}

type posixCmdSubFrame struct {
	start    int
	isCmdSub bool
	inArith  bool
	inSingle bool
	inDouble bool
}

// extractPosixCommandSubstitutionsLinear extracts outermost balanced `$(...)`,
// `<(...)`, `>(...)`, and backtick command substitutions in a single O(N) stack
// pass, eliminating O(N^2) blowup on tens of thousands of unmatched `$(`.
func extractPosixCommandSubstitutionsLinear(raw string) []string {
	if !strings.ContainsAny(raw, "$`<>") {
		return nil
	}
	n := len(raw)
	stack := make([]posixCmdSubFrame, 1, 16)
	cmdSubDepth := 0
	var spans []psSubexprSpan
	var backticks []string
	for i := 0; i < n; i++ {
		ch := raw[i]
		cur := &stack[len(stack)-1]
		if cur.inSingle {
			if ch == '\'' {
				cur.inSingle = false
			}
			continue
		}
		if ch == '\\' && i+1 < n {
			i++
			continue
		}
		if ch == '`' {
			if cmdSubDepth == 0 {
				inner, closeIdx, closed := scanPosixBacktickSpan(raw, i, cur.inDouble, true)
				if trimmed := strings.TrimSpace(inner); trimmed != "" {
					backticks = append(backticks, trimmed)
				}
				if !closed {
					break
				}
				i = closeIdx
				continue
			}
			_, closeIdx, closed := scanPosixBacktickSpan(raw, i, cur.inDouble, false)
			if !closed {
				break
			}
			i = closeIdx
			continue
		}
		if !cur.inDouble && ch == '$' && i+1 < n && raw[i+1] == '\'' {
			i += 2
			for i < n {
				if raw[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if raw[i] == '\'' {
					break
				}
				i++
			}
			continue
		}
		if ch == '"' {
			cur.inDouble = !cur.inDouble
			continue
		}
		if !cur.inDouble && ch == '\'' {
			cur.inSingle = true
			continue
		}
		isProcSub := !cur.inDouble && !cur.inArith && (ch == '<' || ch == '>')
		if (ch == '$' || isProcSub) && i+1 < n && raw[i+1] == '(' {
			isArith := ch == '$' && i+2 < n && raw[i+2] == '('
			stack = append(stack, posixCmdSubFrame{start: i + 2, isCmdSub: true, inArith: isArith})
			cmdSubDepth++
			i++
			continue
		}
		if !cur.inDouble && ch == '(' {
			isArith := cur.inArith || (i+1 < n && raw[i+1] == '(')
			stack = append(stack, posixCmdSubFrame{start: i + 1, isCmdSub: false, inArith: isArith})
			continue
		}
		if !cur.inDouble && ch == ')' && len(stack) > 1 {
			top := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if top.isCmdSub {
				cmdSubDepth--
				for len(spans) > 0 && spans[len(spans)-1].start > top.start {
					spans = spans[:len(spans)-1]
				}
				spans = append(spans, psSubexprSpan{start: top.start, end: i})
			}
			continue
		}
	}
	if len(spans) == 0 && len(backticks) == 0 {
		return nil
	}
	out := make([]string, 0, len(spans)+len(backticks))
	for _, sp := range spans {
		if inner := strings.TrimSpace(raw[sp.start:sp.end]); inner != "" {
			out = append(out, inner)
		}
	}
	out = append(out, backticks...)
	return out
}

type braceExpFrame struct {
	isParamExp    bool
	hasCommaOrSeq bool
}

// tokenHasBraceExpansionSyntaxLinear detects bash brace expansion syntax
// (`{a,b}`, `{1P,}`, `{a..z}`) outside `${...}` parameter expansions in a
// single O(N) stack pass, eliminating O(N^2) blowup on unmatched `{` runs.
func tokenHasBraceExpansionSyntaxLinear(tok string) bool {
	if !strings.ContainsRune(tok, '{') || !strings.ContainsRune(tok, '}') {
		return false
	}
	stack := make([]braceExpFrame, 0, 8)
	n := len(tok)
	for i := 0; i < n; i++ {
		switch tok[i] {
		case '{':
			isParam := i > 0 && tok[i-1] == '$'
			stack = append(stack, braceExpFrame{isParamExp: isParam})
		case ',':
			if len(stack) > 0 {
				stack[len(stack)-1].hasCommaOrSeq = true
			}
		case '.':
			if len(stack) > 0 && i+1 < n && tok[i+1] == '.' {
				stack[len(stack)-1].hasCommaOrSeq = true
				i++
			}
		case '}':
			if len(stack) > 0 {
				top := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				if !top.isParamExp && top.hasCommaOrSeq {
					return true
				}
			}
		}
	}
	return false
}

// stripWindowsShellEscapesFast strips `^` and backtick escapes in a single
// byte loop without allocating a strings.Replacer.
func stripWindowsShellEscapesFast(tok string) string {
	if strings.IndexByte(tok, '^') < 0 && strings.IndexByte(tok, '`') < 0 {
		return tok
	}
	var b strings.Builder
	b.Grow(len(tok))
	for i := 0; i < len(tok); i++ {
		c := tok[i]
		if c == '^' || c == '`' {
			continue
		}
		b.WriteByte(c)
	}
	return b.String()
}

// hasPowerShellProviderVarAssign detects PowerShell provider-variable
// assignment syntax (`$function:x = ...`, `${function:x} = ...`,
// `$function:global:x = ...`, `$alias:x = ...`, `${alias:x} = ...`).

func extractPowerShellEncodedCommandCandidatesAt(items []string, idx, depth int, allowTailFallback bool) ([]*permission.Desktop, int, bool) {
	return extractPowerShellEncodedCommandCandidatesAtMode(items, idx, depth, allowTailFallback, false)
}

func extractPowerShellEncodedCommandCandidatesAtMode(items []string, idx, depth int, allowTailFallback bool, failClosed bool) ([]*permission.Desktop, int, bool) {
	if inlineB64, ok := extractPowerShellEncodedCommandInline(items[idx]); ok {
		if decoded, decOK := decodePowerShellEncodedCommandStrict(inlineB64); decOK {
			return extractWindowsPowerShellCommandCandidatesWithFallback(decoded, depth, allowTailFallback), idx, true
		}
		if failClosed || !strings.EqualFold(strings.TrimLeft(normalizePowerShellToken(items[idx]), "-/"), "e") {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("undecodable PowerShell -EncodedCommand payload")}, idx, true
		}
		return nil, idx, true
	}
	if isPowerShellEncodedCommandFlag(items[idx]) {
		if idx+1 >= len(items) {
			if failClosed {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("missing PowerShell -EncodedCommand payload")}, idx, true
			}
			return nil, idx, false
		}
		if decoded, decOK := decodePowerShellEncodedCommandStrict(items[idx+1]); decOK {
			return extractWindowsPowerShellCommandCandidatesWithFallback(decoded, depth, allowTailFallback), idx + 1, true
		}
		flagBody := asciiLowerString(strings.TrimLeft(normalizePowerShellToken(items[idx]), "-/"))
		if failClosed || len(flagBody) >= 2 {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("undecodable PowerShell -EncodedCommand payload")}, idx + 1, true
		}
		return nil, idx + 1, true
	}
	return nil, idx, false
}

type canonicalWindowsAUMIDPrefixEntry struct {
	prefix string
	spec   *canonicalWindowsAppSpec
}

var (
	canonicalWindowsAppIndexOnce sync.Once
	canonicalWindowsAppAliasMap  map[string]*canonicalWindowsAppSpec
	canonicalWindowsAppPrefixes  []canonicalWindowsAUMIDPrefixEntry
	canonicalWindowsAppMaxAlias  int
	canonicalWindowsAppMaxPrefix int
)

func initCanonicalWindowsAppIndex() {
	canonicalWindowsAppAliasMap = make(map[string]*canonicalWindowsAppSpec, 64)
	for i := range canonicalWindowsApps {
		spec := &canonicalWindowsApps[i]
		for _, prefix := range spec.aumidPrefixes {
			canonicalWindowsAppPrefixes = append(canonicalWindowsAppPrefixes, canonicalWindowsAUMIDPrefixEntry{
				prefix: prefix,
				spec:   spec,
			})
			if len(prefix) > canonicalWindowsAppMaxPrefix {
				canonicalWindowsAppMaxPrefix = len(prefix)
			}
		}
		for _, alias := range spec.aliases {
			if _, exists := canonicalWindowsAppAliasMap[alias]; !exists {
				canonicalWindowsAppAliasMap[alias] = spec
			}
			if len(alias) > canonicalWindowsAppMaxAlias {
				canonicalWindowsAppMaxAlias = len(alias)
			}
		}
	}
}

func resolveCanonicalWindowsAppSpecFast(raw string) *canonicalWindowsAppSpec {
	trimmed := strings.Trim(strings.TrimSpace(raw), `"'`)
	if trimmed == "" {
		return nil
	}
	canonicalWindowsAppIndexOnce.Do(initCanonicalWindowsAppIndex)
	if strings.ContainsRune(trimmed[:min(len(trimmed), 24)], ':') {
		if aumid := permission.ExtractWindowsShellAppsFolderAUMID(trimmed); aumid != "" {
			trimmed = aumid
		}
		if colon := strings.IndexByte(trimmed[:min(len(trimmed), 24)], ':'); colon > 1 {
			schemeRaw := trimmed[:colon]
			if !strings.ContainsAny(schemeRaw, `/\ `) {
				scheme := asciiLowerString(schemeRaw)
				if scheme == "ms-settings" || scheme == "calculator" || scheme == "ms-calculator" || scheme == "ms-photos" {
					trimmed = scheme
				}
			}
		}
	}
	headLen := min(len(trimmed), canonicalWindowsAppMaxPrefix+2)
	if strings.ContainsRune(trimmed[:headLen], '.') {
		headLow := asciiLowerString(trimmed[:headLen])
		for _, entry := range canonicalWindowsAppPrefixes {
			p := entry.prefix
			if len(trimmed) == len(p) && headLow == p {
				return entry.spec
			}
			if len(headLow) > len(p) && headLow[:len(p)] == p && (headLow[len(p)] == '_' || headLow[len(p)] == '!') {
				return entry.spec
			}
		}
	}
	s := trimmed
	if strings.ContainsAny(s, `/\`) {
		if base := permission.NormalizeWindowsAppPathBase(s); base != "" {
			s = base
		}
	}
	s = strings.TrimSuffix(strings.TrimSpace(s), ":")
	for {
		s = strings.TrimRight(s, ". \t")
		if len(s) >= 4 && (strings.EqualFold(s[len(s)-4:], ".exe") || strings.EqualFold(s[len(s)-4:], ".app")) {
			s = s[:len(s)-4]
			continue
		}
		break
	}
	if s == "" {
		return nil
	}
	var b strings.Builder
	b.Grow(min(len(s), canonicalWindowsAppMaxAlias+1))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == ' ' || c == '-' || c == '_' || c == '\t' {
			continue
		}
		if c >= 0x80 {
			return nil
		}
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		b.WriteByte(c)
		if b.Len() > canonicalWindowsAppMaxAlias {
			return nil
		}
	}
	return canonicalWindowsAppAliasMap[b.String()]
}

func windowsWrapperKindForExeFast(raw string) windowsWrapperKind {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return winWrapperNone
	}
	base := normalizeWindowsLauncherBase(trimmed)
	switch base {
	case "cmd", "commandprompt":
		return winWrapperCmd
	case "powershell", "pwsh", "windowspowershell", "powershell_ise", "powershellise":
		return winWrapperPowerShell
	case "start":
		return winWrapperStart
	case "conhost":
		return winWrapperConhost
	case "wt", "windowsterminal", "windowsterminalpreview":
		return winWrapperWT
	case "pcalua":
		return winWrapperPcalua
	case "wsl":
		return winWrapperWSL
	case "bash", "rbash", "sh", "dash", "zsh", "ksh", "mksh", "ash", "git-bash", "gitbash":
		return winWrapperPosixShell
	}
	if isWindowsComSpecToken(trimmed) {
		return winWrapperCmd
	}
	if spec := resolveCanonicalWindowsLauncherSpec(trimmed); spec != nil {
		switch spec.canonicalName {
		case "Command Prompt":
			return winWrapperCmd
		case "PowerShell":
			return winWrapperPowerShell
		case "Windows Terminal":
			return winWrapperWT
		}
	}
	if isWindowsPowerShellAUMID(trimmed) || matchesWindows83LauncherPrefix(base, "powers~") {
		return winWrapperPowerShell
	}
	if matchesWindows83LauncherPrefix(base, "conhos~") {
		return winWrapperConhost
	}
	if len(trimmed) <= 64 {
		if isWindowsPowerShellLauncher(trimmed) {
			return winWrapperPowerShell
		}
		if isWindowsTerminalAUMIDOrAlias(trimmed) {
			return winWrapperWT
		}
	}
	return winWrapperNone
}

func isPowerShellAddCommandComplexTarget(folded string) bool {
	if isSimpleASCIIAlnumToken(folded) {
		base := asciiLowerString(folded)
		if windowsStructuredLauncherKindForBase(base) != winStructuredLauncherNone ||
			windowsIndirectLauncherTokens[base] ||
			base == "forfiles" || base == "git" || base == "mshta" || base == "rundll32" {
			return true
		}
		return isPosixScriptInterpreter(base) || isPosixExternalWrapper(base) || isPosixExecTool3603(base)
	}
	if isDynamicWindowsCmdExecutableHead(folded) {
		return true
	}
	base := normalizeWindowsLauncherBase(folded)
	if base != "" {
		if windowsStructuredLauncherKindForBase(base) != winStructuredLauncherNone ||
			windowsIndirectLauncherTokens[base] ||
			base == "forfiles" || base == "git" || base == "mshta" || base == "rundll32" {
			return true
		}
		if isPosixScriptInterpreter(base) || isPosixExternalWrapper(base) || isPosixExecTool3603(base) {
			return true
		}
	}
	if strings.ContainsAny(folded, " \t!~%$:") {
		return windowsStructuredLauncherKindForExe(folded) != winStructuredLauncherNone ||
			windowsWrapperKindForExeFast(folded) != winWrapperNone ||
			isWindowsIndirectLauncher(folded)
	}
	return false
}

func windowsDesktopCandidatesFromStringBounded(raw string, expandCanonical bool) []*permission.Desktop {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	if len(trimmed) > 512 && strings.IndexByte(trimmed, '/') < 0 && strings.IndexByte(trimmed, '\\') < 0 && strings.IndexByte(trimmed, ':') < 0 && strings.IndexByte(trimmed, '!') < 0 {
		return nil
	}
	return windowsDesktopCandidatesFromString(trimmed, expandCanonical)
}

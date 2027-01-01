package localtools

import (
	"net/url"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// hasPowerShellProviderVarAssign detects PowerShell provider-variable
// assignment syntax anywhere in a statement outside quotes (`$function:x = ...`,
// `${function:x} = ...`, `$a, $function:x = 1, $sb`, `[void](${function:x} = $sb)`,
// `$a, $alias:x = 1, ('Start-'+'Process')`).
func hasPowerShellProviderVarAssign(raw string) bool {
	if !strings.ContainsRune(raw, '$') || !strings.ContainsRune(raw, ':') || !strings.ContainsRune(raw, '=') {
		return false
	}
	s := unescapePowerShellBackticks(normalizePowerShellCommandText(raw))
	low := asciiLowerString(s)
	if !strings.Contains(low, "function:") && !strings.Contains(low, "alias:") {
		return false
	}
	n := len(s)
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
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		if ch != '$' {
			continue
		}
		j := i + 1
		braced := false
		if j < n && s[j] == '{' {
			braced = true
			j++
		}
		var matchedLen int
		switch {
		case strings.HasPrefix(low[j:], "function:"):
			matchedLen = len("function:")
		case strings.HasPrefix(low[j:], "alias:"):
			matchedLen = len("alias:")
		default:
			continue
		}
		j += matchedLen
		if braced {
			endB := strings.IndexByte(s[j:], '}')
			if endB < 0 {
				continue
			}
			j += endB + 1
		} else {
			for j < n && (isASCIIIdentChar(s[j]) || s[j] == ':' || s[j] == '-' || s[j] == '.') {
				j++
			}
		}
		// Scan forward outside quotes at the same statement level for an unquoted `=` assignment.
		scanQ := byte(0)
		for k := j; k < n; k++ {
			c := s[k]
			if scanQ != 0 {
				if c == '`' && scanQ == '"' && k+1 < n {
					k++
					continue
				}
				if c == scanQ {
					if k+1 < n && s[k+1] == scanQ {
						k++
						continue
					}
					scanQ = 0
				}
				continue
			}
			if c == '`' && k+1 < n {
				k++
				continue
			}
			if c == '\'' || c == '"' {
				scanQ = c
				continue
			}
			if c == ';' || c == '{' || c == '}' || c == '\n' || c == '\r' {
				break
			}
			if c == '=' {
				prev := byte(0)
				if k > 0 {
					prev = s[k-1]
				}
				next := byte(0)
				if k+1 < n {
					next = s[k+1]
				}
				if prev != '=' && prev != '!' && prev != '<' && prev != '>' && next != '=' {
					return true
				}
			}
		}
	}
	return false
}

func extractPowerShellHashtableFieldExpr(htRaw string, wantKeyLow string) (string, bool) {
	s := strings.TrimSpace(htRaw)
	if !strings.HasPrefix(s, "@{") || !isBalancedPowerShellOuterPair(s[1:], '{', '}') {
		return "", false
	}
	inner := strings.TrimSpace(s[2 : len(s)-1])
	start := 0
	inQuote := byte(0)
	parenDepth := 0
	braceDepth := 0
	entries := make([]string, 0, 4)
	for i := 0; i < len(inner); i++ {
		ch := inner[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < len(inner) {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < len(inner) && inner[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		switch ch {
		case '\'', '"':
			inQuote = ch
		case '(':
			parenDepth++
		case ')':
			if parenDepth > 0 {
				parenDepth--
			}
		case '{':
			braceDepth++
		case '}':
			if braceDepth > 0 {
				braceDepth--
			}
		case ';', '\n', '\r':
			if parenDepth == 0 && braceDepth == 0 {
				entries = append(entries, strings.TrimSpace(inner[start:i]))
				start = i + 1
			}
		}
	}
	if tail := strings.TrimSpace(inner[start:]); tail != "" {
		entries = append(entries, tail)
	}
	for _, entry := range entries {
		k, v, hasEq := strings.Cut(entry, "=")
		if !hasEq {
			continue
		}
		key := asciiLowerString(unwrapMatchingQuotes(strings.TrimSpace(k)))
		if key == wantKeyLow {
			return strings.TrimSpace(v), true
		}
	}
	return "", false
}

// isPowerShellPipedAliasOrProviderSink detects pipeline-bound mutations into
// `Set-Alias`/`New-Alias`/`sal`/`nal` or `Set-Item`/`New-Item`/`si`/`ni`/
// `Copy-Item`/`Move-Item` (e.g. `@{Path='Function:x'; Value=...} | Set-Item`
// or `@{Name='x'; Value='Start-Process'} | Set-Alias`), while allowing benign
// `"text" | Set-Content C:\Temp\out.txt` when a static non-provider path is given.
func isPowerShellPipedAliasOrProviderSink(raw string, candidates []string) (string, bool) {
	for _, cand := range candidates {
		if isWindowsPowerShellAliasCreationCmdlet(cand) {
			return "piped PowerShell alias creation target", true
		}
	}
	head, rest := stripPowerShellRawCmdHead(raw)
	if !isWindowsPowerShellProviderItemCmdlet(head) {
		return "", false
	}
	headLow := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(head))))
	if idx := strings.LastIndexByte(headLow, '\\'); idx >= 0 {
		headLow = headLow[idx+1:]
	}
	toks := tokenizePowerShellRawArgs(rest)
	if len(toks) == 0 {
		return "piped PowerShell PSProvider item mutation target", true
	}
	for _, tok := range toks {
		if d := classifyPowerShellProviderDrive(tok); d != "" {
			return "piped PowerShell " + d + ": PSProvider mutation target", true
		}
	}
	if hasPowerShellSplatToken(toks) {
		return "piped PowerShell PSProvider splatting mutation target", true
	}
	// `Set-Content`/`Copy-Item`/`Move-Item` (and aliases `sc`/`cp`/`mv`/`cpi`/`mi`)
	// with an explicit non-provider path argument stay benign (e.g.
	// `"hello" | Set-Content $outFile`), while `Set-Item`/`New-Item` and
	// path-less pipeline bindings (`@{Path='Function:x'; Value=...} | Set-Content`)
	// stay fail-closed.
	isSetOrNewItem := headLow == "new-item" || headLow == "ni" || headLow == "set-item" || headLow == "si"
	if !isSetOrNewItem {
		hasExplicitPathArg := false
		for i := 0; i < len(toks); i++ {
			t := strings.TrimSpace(toks[i])
			if t == "" {
				continue
			}
			if strings.HasPrefix(t, "{") {
				return "piped PowerShell PSProvider scriptblock mutation target", true
			}
			norm := normalizePowerShellToken(t)
			if strings.HasPrefix(norm, "-") {
				flagPart, inlineVal, hasColon := strings.Cut(norm[1:], ":")
				lowFlag := asciiLowerString(flagPart)
				if isUnambiguousOptionPrefix(lowFlag, "path", 1) ||
					isUnambiguousOptionPrefix(lowFlag, "literalpath", 2) ||
					isUnambiguousOptionPrefix(lowFlag, "destination", 1) {
					val := inlineVal
					if !hasColon && i+1 < len(toks) {
						i++
						val = toks[i]
					}
					if strings.TrimSpace(val) != "" {
						hasExplicitPathArg = true
					}
				}
				continue
			}
			hasExplicitPathArg = true
		}
		if hasExplicitPathArg {
			return "", false
		}
	}
	return "piped PowerShell PSProvider item mutation target", true
}

func isPowerShellSafeStaticFileItemType(val string) bool {
	switch asciiLowerString(strings.TrimSpace(val)) {
	case "file", "directory", "symboliclink", "hardlink", "junction":
		return true
	default:
		return false
	}
}

// analyzePowerShell3562Primitives inspects issue #3562 PowerShell bypasses:
//   - `$function:x = ...` / `${function:x} = ...` / `$alias:x = ...`
//   - `[Diagnostics.ProcessStartInfo]@{FileName=...}` and
//     `[Diagnostics.Process]@{StartInfo=$si}` hashtable/variable casts
//   - `(Get-WmiObject -List Win32_Process).Create(...)` / `gwmi -List ...`
func analyzePowerShell3562Primitives(s, low string, dotIdx *psDotMethodIndex, parenMatches []int, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	var out []*permission.Desktop
	handled := false

	// 1. Provider-variable assignment `$function:x = ...` / `${function:x} = ...`.
	if hasPowerShellProviderVarAssign(s) {
		handled = true
		out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell Function:/Alias: variable-syntax provider mutation"))
	}

	// 1b. .NET CIM / WMI `.InvokeMethod(...)` execution (`CimSession::Create(...).InvokeMethod`).
	if len(dotIdx.byName["invokemethod"]) > 0 {
		handled = true
		out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell .NET/CIM InvokeMethod execution"))
	}

	// 2. `[Diagnostics.ProcessStartInfo]@{...}` / `[Diagnostics.Process]@{...}` casts.
	if strings.ContainsRune(s, '[') && strings.Contains(low, "process") {
		for pos := 0; pos < len(s); {
			lb := strings.IndexByte(s[pos:], '[')
			if lb < 0 {
				break
			}
			lb += pos
			rb := strings.IndexByte(s[lb+1:], ']')
			if rb < 0 {
				break
			}
			rb += lb + 1
			pos = rb + 1
			typeLow := strings.TrimSpace(asciiLowerString(s[lb+1 : rb]))
			if !isPowerShellDangerousProcessType(typeLow) {
				continue
			}
			after := skipASCIIHorizSpace(s, rb+1)
			if after >= len(s) {
				continue
			}
			// Static method call `[Process]::Start(...)` is already handled by
			// analyzePowerShellDotNetProcessStart / analyzePowerShellStaticCalls.
			if after+1 < len(s) && s[after] == ':' && s[after+1] == ':' {
				continue
			}
			if after+1 < len(s) && s[after] == '@' && s[after+1] == '{' {
				handled = true
				closeB := findBalancedPowerShellClose(s, after+1, '{', '}')
				if closeB <= after+1 {
					out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell .NET Process hashtable cast"))
					continue
				}
				htRaw := s[after : closeB+1]
				if _, hasSI := extractPowerShellHashtableFieldExpr(htRaw, "startinfo"); hasSI {
					out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell .NET Process StartInfo hashtable cast"))
					continue
				}
				fnExpr, hasFN := extractPowerShellHashtableFieldExpr(htRaw, "filename")
				if !hasFN {
					out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell .NET Process/ProcessStartInfo hashtable cast"))
					continue
				}
				foldedExe, staticExe := foldPowerShellStringExpr(fnExpr)
				if !staticExe {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell ProcessStartInfo FileName cast"))
					continue
				}
				var argItems []string
				if argExpr, hasArg := extractPowerShellHashtableFieldExpr(htRaw, "arguments"); hasArg {
					if foldedArg, staticArg := foldPowerShellStringExpr(argExpr); staticArg {
						if foldedArg != "" {
							argItems = append(argItems, foldedArg)
						}
					} else if windowsStructuredLauncherKindForExe(foldedExe) != winStructuredLauncherNone ||
						windowsWrapperKindForExe(foldedExe) != winWrapperNone ||
						isWindowsIndirectLauncher(foldedExe) {
						out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell ProcessStartInfo Arguments cast"))
					}
				}
				if subCands, subHandled := analyzeWindowsUnwrappedTargetWithFallback(foldedExe, argItems, nil, depth+1, allowTailFallback); subHandled {
					out = append(out, subCands...)
				} else {
					out = append(out, windowsDesktopCandidatesFromString(foldedExe, true)...)
				}
				continue
			}
			// Cast from a variable or parenthesized expression (`[ProcessStartInfo]$ht`).
			if s[after] == '$' || s[after] == '(' {
				handled = true
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell .NET Process/ProcessStartInfo cast"))
			}
		}
	}

	// 3. `Get-WmiObject` / `gwmi` with `-List` or `.Create(...)`.
	if strings.Contains(low, "get-wmiobject") || containsIdentWord(low, "gwmi") {
		hasCreate := len(dotIdx.byName["create"]) > 0
		hasListFlag := false
		for pos := 0; pos < len(low); {
			idx := strings.IndexByte(low[pos:], '-')
			if idx < 0 {
				break
			}
			p := pos + idx
			pos = p + 1
			if p > 0 && isASCIIIdentChar(low[p-1]) {
				continue
			}
			end := p + 1
			for end < len(low) && isASCIIIdentChar(low[end]) {
				end++
			}
			flag := low[p+1 : end]
			if flag == "list" || flag == "lis" || flag == "li" {
				hasListFlag = true
				break
			}
		}
		if hasCreate {
			handled = true
			for _, ci := range dotIdx.byName["create"] {
				call := dotIdx.calls[ci]
				closeIdx := -1
				if call.openParen < len(parenMatches) {
					closeIdx = parenMatches[call.openParen]
				}
				if closeIdx <= call.openParen {
					out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell Get-WmiObject.Create call"))
					continue
				}
				args := splitPowerShellTopLevelCommas(s[call.openParen+1 : closeIdx])
				if len(args) == 0 {
					out = append(out, windowsFailClosedBlockedAppDesktop("empty PowerShell Get-WmiObject.Create call"))
					continue
				}
				foldedCmd, staticCmd := foldPowerShellStringExpr(args[0])
				if !staticCmd {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Get-WmiObject.Create CommandLine"))
					continue
				}
				out = append(out, extractWindowsCommandArgCandidatesWithFallback(foldedCmd, true, depth+1, allowTailFallback)...)
			}
		} else if hasListFlag && (strings.Contains(low, "win32_process") || strings.ContainsRune(s, '$') || strings.ContainsRune(s, '+') || strings.ContainsRune(s, '@')) {
			handled = true
			out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell Get-WmiObject -List Win32_Process class lookup"))
		}
	}

	return out, handled
}

// isWindowsRundll32Launcher reports whether exe is rundll32.exe (including
// 8.3 short name `rundll~*`).
func isWindowsRundll32Launcher(exe string) bool {
	base := normalizeWindowsLauncherBase(exe)
	return base == "rundll32" || matchesWindows83LauncherPrefix(base, "rundll~")
}

// normalizeWindowsScriptProtocolArg extracts quote-split or caret-split script
// protocol prefixes (`vb"s"cript:...`, `j"s"cript:...`, `java"s"cript:...`,
// `about:...`, `mshtml:...`) and returns canonical scheme + payload.
func normalizeWindowsScriptProtocolArg(raw string) (scheme string, payload string, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", "", false
	}
	unwrapped := unwrapMatchingQuotes(trimmed)
	colon := strings.IndexByte(unwrapped, ':')
	if colon <= 0 || colon > 40 {
		return "", "", false
	}
	rawHead := unwrapped[:colon]
	normHead := asciiLowerString(stripWindowsShellEscapesFast(stripQuoteChars(strings.TrimSpace(rawHead))))
	switch normHead {
	case "vbscript", "jscript", "javascript", "about", "mshtml":
		return normHead, unwrapped[colon+1:], true
	default:
		return "", "", false
	}
}

// analyzeWindowsRundll32ArgsWithFallback inspects `rundll32.exe` invocations
// for `javascript:` / `jscript:` / `vbscript:` / `mshtml,RunHTMLApplication`
// script execution, `ShellExec_RunDLL` / `FileProtocolHandler` /
// `LaunchApplication` / `RouteTheCall` launcher entrypoints, and quote-split or
// dynamic cmd targets while keeping benign calls (`user32.dll,LockWorkStation`)
// zero-FP.
func analyzeWindowsRundll32ArgsWithFallback(args []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	var out []*permission.Desktop
	joined := strings.TrimSpace(strings.Join(args, " "))
	if joined == "" {
		return nil, true
	}
	// Check both individual arguments and joined command tail for script protocols.
	checkScriptArg := func(candidate string) bool {
		scheme, payload, ok := normalizeWindowsScriptProtocolArg(candidate)
		if !ok {
			return false
		}
		if unesc, err := url.PathUnescape(payload); err == nil && unesc != "" {
			payload = unesc
		}
		switch scheme {
		case "javascript", "jscript":
			out = append(out, windowsFailClosedBlockedAppDesktop("Windows rundll32 "+scheme+": script execution"))
			out = append(out, analyzeWindowsMshtaScriptPayload(payload, depth, allowTailFallback)...)
			out = append(out, analyzePosixNodeCode(payload)...)
			return true
		case "vbscript", "about", "mshtml":
			out = append(out, windowsFailClosedBlockedAppDesktop("Windows rundll32 "+scheme+": script execution"))
			out = append(out, analyzeWindowsMshtaScriptPayload(payload, depth, allowTailFallback)...)
			return true
		}
		return false
	}
	if checkScriptArg(joined) {
		return out, true
	}
	for i, arg := range args {
		if checkScriptArg(arg) || (i+1 < len(args) && checkScriptArg(strings.Join(args[i:], " "))) {
			return out, true
		}
	}

	lowJoined := asciiLowerString(stripWindowsShellEscapesFast(stripQuoteChars(joined)))
	if strings.Contains(lowJoined, "runhtmlapplication") ||
		strings.Contains(lowJoined, "javascript:") ||
		strings.Contains(lowJoined, "jscript:") ||
		strings.Contains(lowJoined, "vbscript:") ||
		strings.Contains(lowJoined, "launchinfsection") ||
		strings.Contains(lowJoined, "setupinfobjectinstallaction") {
		out = append(out, windowsFailClosedBlockedAppDesktop("Windows rundll32 script/HTML/INF execution entrypoint"))
		out = append(out, analyzeWindowsMshtaScriptPayload(joined, depth, allowTailFallback)...)
		return out, true
	}
	for _, ep := range []string{"shellexec_rundll", "fileprotocolhandler", "launchapplication", "routethecall"} {
		if idx := strings.Index(lowJoined, ep); idx >= 0 {
			tail := strings.TrimSpace(joined[min(len(joined), idx+len(ep)):])
			if tail != "" {
				out = append(out, extractWindowsCommandArgCandidatesWithFallback(tail, true, depth+1, allowTailFallback)...)
			}
			for _, a := range args[1:] {
				folded := foldWindowsInlineDoubleQuotes(a)
				out = append(out, windowsDesktopCandidatesFromString(folded, true)...)
			}
			return out, true
		}
	}
	for _, a := range args {
		folded := foldWindowsInlineDoubleQuotes(a)
		if folded != "" {
			out = append(out, windowsDesktopCandidatesFromString(folded, true)...)
		}
	}
	return out, true
}

// extractCmdSetVarBinding parses `set name=val` / `set "name=val"` /
// `set /a name=val` bindings inside cmd.exe segments.
func extractCmdSetVarBinding(argv []string) (nameLow string, val string, ok bool) {
	if len(argv) < 2 || !strings.EqualFold(strings.TrimSpace(argv[0]), "set") {
		return "", "", false
	}
	idx := 1
	for idx < len(argv) {
		low := asciiLowerString(strings.TrimSpace(argv[idx]))
		if low == "/a" || low == "/p" {
			idx++
			continue
		}
		break
	}
	if idx >= len(argv) {
		return "", "", false
	}
	raw := unwrapMatchingQuotes(strings.Join(argv[idx:], " "))
	k, v, hasEq := strings.Cut(raw, "=")
	k = strings.TrimSpace(k)
	if !hasEq || k == "" {
		return "", "", false
	}
	return asciiLowerString(k), strings.TrimSpace(v), true
}

// expandCmdVarsInToken substitutes tracked cmd.exe `set` bindings into `!var!`,
// `%%var%%`, and `%var%` references inside an argument token.
func expandCmdVarsInToken(tok string, cmdVars map[string]string) string {
	if len(cmdVars) == 0 || !strings.ContainsAny(tok, "%!") {
		return tok
	}
	var b strings.Builder
	b.Grow(len(tok) + 16)
	n := len(tok)
	for i := 0; i < n; {
		if tok[i] == '!' {
			if end := strings.IndexByte(tok[i+1:], '!'); end >= 1 {
				nameLow := asciiLowerString(tok[i+1 : i+1+end])
				if val, exists := cmdVars[nameLow]; exists {
					b.WriteString(val)
					i = i + 1 + end + 1
					continue
				}
			}
		}
		if tok[i] == '%' {
			if i+1 < n && tok[i+1] == '%' {
				if end := strings.Index(tok[i+2:], "%%"); end >= 1 {
					nameLow := asciiLowerString(tok[i+2 : i+2+end])
					if val, exists := cmdVars[nameLow]; exists {
						b.WriteString(val)
						i = i + 2 + end + 2
						continue
					}
				}
			}
			if end := strings.IndexByte(tok[i+1:], '%'); end >= 1 {
				nameLow := asciiLowerString(tok[i+1 : i+1+end])
				if val, exists := cmdVars[nameLow]; exists {
					b.WriteString(val)
					i = i + 1 + end + 1
					continue
				}
			}
		}
		b.WriteByte(tok[i])
		i++
	}
	return b.String()
}

// analyzeCmdIndirectLOLBinDynamicArgs inspects arguments passed to cmd.exe
// indirect LOLBins (`wmic`, `explorer`, `pcwrun`, `mshta`, `rundll32`, etc.)
// for delayed `!var!`, `for %i` loop variables, `call %%var%%`, and `set`
// variable expansions (both expanding tracked `set` vars AND failing closed on
// unresolved dynamic expansions, while keeping benign `%USERPROFILE%\Documents`
// paths allowed).
func analyzeCmdIndirectLOLBinDynamicArgs(headExe string, argv []string, quoted []bool, cmdVars map[string]string, mutatedSafeDirs map[string]bool, depth int, allowTailFallback bool) []*permission.Desktop {
	if len(argv) <= 1 || !isWindowsIndirectLauncher(headExe) {
		return nil
	}
	// Structured launchers (`ssh`, `sftp`, `scp`, `tar`, `sudo`) use their own
	// single-`%` format tokens (such as OpenSSH `ssh -W %h:%p bastion`) and
	// already undergo dedicated flag parsing; only inspect delayed `!var!`,
	// doubled `%%var%%`, and tracked `set` bindings on them.
	isStructured := windowsStructuredLauncherKindForExe(headExe) != winStructuredLauncherNone ||
		windowsWrapperKindForExe(headExe) != winWrapperNone
	var out []*permission.Desktop
	checkToken := func(rawTok string, wasQuoted bool) {
		tok := foldWindowsInlineDoubleQuotes(rawTok)
		tok = unescapeWindowsCmdTokenCarets(tok, wasQuoted)
		if tok == "" || !strings.ContainsAny(tok, "%!") {
			return
		}
		expanded := expandCmdVarsInToken(tok, cmdVars)
		if expanded != tok {
			out = append(out, windowsDesktopCandidatesFromString(expanded, true)...)
			if strings.ContainsRune(expanded, ',') {
				for _, part := range strings.Split(expanded, ",") {
					if p := strings.TrimSpace(part); p != "" {
						out = append(out, windowsDesktopCandidatesFromString(p, true)...)
					}
				}
			}
			if strings.ContainsAny(expanded, " \t") {
				out = append(out, extractWindowsCommandArgCandidatesWithFallback(expanded, true, depth+1, allowTailFallback)...)
			}
		}
		if isStructured {
			if hasWindowsCmdDelayedBangExpansion(tok) || strings.Contains(tok, "%%") {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic cmd.exe variable expansion in structured launcher argument"))
			}
			return
		}
		// Check whether a known safe dir env var was mutated earlier via `set`.
		if len(mutatedSafeDirs) > 0 && tok[0] == '%' {
			if closePct := strings.IndexByte(tok[1:], '%'); closePct >= 1 {
				envName := asciiLowerString(tok[1 : 1+closePct])
				if mutatedSafeDirs[envName] {
					out = append(out, windowsFailClosedBlockedAppDesktop("mutated cmd.exe env var in indirect launcher argument"))
					return
				}
			}
		}
		if isDynamicWindowsCmdExecutableHead(tok) {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic cmd.exe variable expansion in indirect launcher argument"))
			return
		}
		if strings.ContainsRune(tok, ',') {
			for _, part := range strings.Split(tok, ",") {
				if p := strings.TrimSpace(part); p != "" && isDynamicWindowsCmdExecutableHead(p) {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic cmd.exe variable expansion in indirect launcher argument"))
					return
				}
			}
		}
	}
	for i := 1; i < len(argv); i++ {
		checkToken(argv[i], i < len(quoted) && quoted[i])
	}
	return out
}

package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func hasPowerShellWmiClassType(low string) bool {
	return strings.Contains(low, "[wmiclass]") ||
		strings.Contains(low, "[system.management.managementclass]") ||
		strings.Contains(low, "[management.managementclass]") ||
		strings.Contains(low, "[managementclass]")
}

func hasPowerShellWmiClassReference(raw string) bool {
	if !strings.ContainsRune(raw, '[') {
		return false
	}
	low := asciiLowerString(unescapePowerShellBackticks(normalizePowerShellCommandText(raw)))
	return hasPowerShellWmiClassType(low)
}

func analyzePowerShellWmiClassReferenceRaw(raw string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	s := unescapePowerShellBackticks(normalizePowerShellCommandText(raw))
	low := asciiLowerString(s)
	if !hasPowerShellWmiClassType(low) {
		return nil, false
	}
	if openIdx, _, ok := findPowerShellDotMethodCallQuoted(s, low, "create", 0); ok {
		closeIdx := findBalancedPowerShellClose(s, openIdx, '(', ')')
		if closeIdx <= openIdx {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic PowerShell wmiclass Create invocation")}, true
		}
		args := splitPowerShellTopLevelCommas(s[openIdx+1 : closeIdx])
		if len(args) == 0 {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("empty PowerShell wmiclass Create invocation")}, true
		}
		foldedCmd, static := foldPowerShellStringExpr(args[0])
		if !static {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic PowerShell wmiclass Create CommandLine")}, true
		}
		return extractWindowsCommandArgCandidatesWithFallback(foldedCmd, true, depth+1, allowTailFallback), true
	}
	// Cross-statement construction such as `$w=[wmiclass]'Win32_Process'; $w.Create(...)`:
	// fail closed when targeting Win32_Process or a dynamic/non-literal class name.
	if strings.Contains(low, "win32_process") {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic PowerShell WMI Win32_Process class reference")}, true
	}
	for _, marker := range []string{"[wmiclass]", "[system.management.managementclass]", "[management.managementclass]", "[managementclass]"} {
		idx := strings.Index(low, marker)
		if idx < 0 {
			continue
		}
		tail := strings.TrimSpace(s[idx+len(marker):])
		if strings.HasPrefix(tail, "::") {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic PowerShell ManagementClass static invocation")}, true
		}
		if tail == "" {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic PowerShell ManagementClass cast")}, true
		}
		folded, static := foldPowerShellStringExpr(tail)
		if !static || strings.Contains(asciiLowerString(folded), "win32_process") {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic PowerShell ManagementClass target")}, true
		}
	}
	return nil, true
}

func isWindowsPowerShellAliasCreationCmdlet(raw string) bool {
	low := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(raw))))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 {
		if low[:idx] != "microsoft.powershell.utility" {
			return false
		}
		low = low[idx+1:]
	}
	return low == "sal" || low == "set-alias" || low == "nal" || low == "new-alias"
}

func isWindowsPowerShellJobCmdlet(raw string) bool {
	low := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(raw))))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 {
		prefix := low[:idx]
		if prefix != "microsoft.powershell.core" && prefix != "threadjob" {
			return false
		}
		low = low[idx+1:]
	}
	return low == "start-job" || low == "sajb" || low == "start-threadjob"
}

func isWindowsPowerShellAddTypeCmdlet(raw string) bool {
	low := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(raw))))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 {
		if low[:idx] != "microsoft.powershell.utility" {
			return false
		}
		low = low[idx+1:]
	}
	return low == "add-type"
}

func isPowerShellDangerousAliasTarget(target string) bool {
	low := asciiLowerString(strings.TrimSpace(target))
	if low == "" {
		return false
	}
	return isWindowsPowerShellStartProcessCmdlet(low) ||
		isWindowsPowerShellIEXCmdlet(low) ||
		isWindowsPowerShellInvokeItemCmdlet(low) ||
		isWindowsPowerShellInvokeCommandCmdlet(low) ||
		isWindowsPowerShellCimWmiCmdlet(low) ||
		isWindowsPowerShellAliasCreationCmdlet(low) ||
		isWindowsPowerShellJobCmdlet(low) ||
		isWindowsPowerShellAddTypeCmdlet(low) ||
		isPowerShellForEachCmdlet(low) ||
		low == "new-object" ||
		normalizeWindowsLauncherBase(low) == "forfiles" ||
		windowsStructuredLauncherKindForExe(low) != winStructuredLauncherNone ||
		windowsWrapperKindForExe(low) != winWrapperNone ||
		isWindowsIndirectLauncher(low) ||
		isPosixScriptInterpreter(low) ||
		isPosixExternalWrapper(low)
}

func analyzePowerShellAliasCreationRaw(rawSegment string) ([]*permission.Desktop, bool) {
	head, rest := stripPowerShellRawCmdHead(rawSegment)
	if !isWindowsPowerShellAliasCreationCmdlet(head) {
		return nil, false
	}
	toks := tokenizePowerShellRawArgs(rest)
	out := windowsDesktopCandidatesFromResolvedPath(head, true)
	if len(toks) == 0 {
		return out, true
	}
	if hasPowerShellSplatToken(toks) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell alias splatting"))
		return out, true
	}
	var (
		valExpr     string
		hasVal      bool
		positionals []string
	)
	for i := 0; i < len(toks); i++ {
		tok := strings.TrimSpace(toks[i])
		if tok == "" {
			continue
		}
		wasQuoted := len(tok) >= 2 && ((tok[0] == '"' && tok[len(tok)-1] == '"') || (tok[0] == '\'' && tok[len(tok)-1] == '\''))
		normTok := normalizePowerShellToken(tok)
		if !wasQuoted && strings.HasPrefix(normTok, "-") {
			flagPart, inlineVal, hasColon := strings.Cut(normTok[1:], ":")
			lowFlag := asciiLowerString(flagPart)
			consumeVal := func() string {
				if hasColon {
					return inlineVal
				}
				if i+1 < len(toks) {
					i++
					return toks[i]
				}
				return ""
			}
			switch {
			case isUnambiguousOptionPrefix(lowFlag, "value", 1):
				valExpr = consumeVal()
				hasVal = true
			case isUnambiguousOptionPrefix(lowFlag, "name", 1),
				isUnambiguousOptionPrefix(lowFlag, "description", 1),
				isUnambiguousOptionPrefix(lowFlag, "option", 1),
				isUnambiguousOptionPrefix(lowFlag, "scope", 1),
				lowFlag == "ea", isUnambiguousOptionPrefix(lowFlag, "erroraction", 6),
				lowFlag == "wa", isUnambiguousOptionPrefix(lowFlag, "warningaction", 8):
				_ = consumeVal()
			case isUnambiguousOptionPrefix(lowFlag, "force", 1),
				isUnambiguousOptionPrefix(lowFlag, "passthru", 1),
				isUnambiguousOptionPrefix(lowFlag, "whatif", 2),
				isUnambiguousOptionPrefix(lowFlag, "confirm", 2):
			default:
				out = append(out, windowsFailClosedBlockedAppDesktop("unknown PowerShell alias creation parameter"))
				return out, true
			}
			continue
		}
		positionals = append(positionals, tok)
	}
	if !hasVal && len(positionals) >= 2 {
		valExpr = positionals[1]
		hasVal = true
	}
	if !hasVal || strings.TrimSpace(valExpr) == "" {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell alias target"))
		return out, true
	}
	folded, static := foldPowerShellStringExpr(valExpr)
	if !static || isPowerShellDangerousAliasTarget(folded) {
		out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell alias binding to execution cmdlet or dynamic target"))
		return out, true
	}
	out = append(out, windowsDesktopCandidatesFromString(folded, true)...)
	return out, true
}

func analyzePowerShellAddTypeRaw(rawSegment string) ([]*permission.Desktop, bool) {
	head, rest := stripPowerShellRawCmdHead(rawSegment)
	if !isWindowsPowerShellAddTypeCmdlet(head) {
		return nil, false
	}
	toks := tokenizePowerShellRawArgs(rest)
	out := windowsDesktopCandidatesFromResolvedPath(head, true)
	if len(toks) == 0 {
		return out, true
	}
	if hasPowerShellSplatToken(toks) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Add-Type splatting"))
		return out, true
	}
	hasAssemblyOnly := false
	for i := 0; i < len(toks); i++ {
		tok := strings.TrimSpace(toks[i])
		if tok == "" {
			continue
		}
		wasQuoted := len(tok) >= 2 && ((tok[0] == '"' && tok[len(tok)-1] == '"') || (tok[0] == '\'' && tok[len(tok)-1] == '\''))
		normTok := normalizePowerShellToken(tok)
		if !wasQuoted && strings.HasPrefix(normTok, "-") {
			flagPart, inlineVal, hasColon := strings.Cut(normTok[1:], ":")
			lowFlag := asciiLowerString(flagPart)
			switch {
			case isUnambiguousOptionPrefix(lowFlag, "assemblyname", 1), lowFlag == "an":
				asmExpr := inlineVal
				if !hasColon && i+1 < len(toks) {
					i++
					asmExpr = toks[i]
				}
				foldedAsm, staticAsm := foldPowerShellStringExpr(asmExpr)
				if !staticAsm || isPowerShellDangerousAddTypeAssembly(asciiLowerString(strings.TrimSpace(foldedAsm))) {
					out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell Add-Type dangerous or dynamic assembly load"))
					return out, true
				}
				hasAssemblyOnly = true
			case isUnambiguousOptionPrefix(lowFlag, "passthru", 2),
				isUnambiguousOptionPrefix(lowFlag, "ignorewarnings", 1),
				lowFlag == "ea", isUnambiguousOptionPrefix(lowFlag, "erroraction", 6),
				lowFlag == "wa", isUnambiguousOptionPrefix(lowFlag, "warningaction", 8):
				if !hasColon && (lowFlag == "ea" || lowFlag == "wa" || strings.HasPrefix(lowFlag, "error") || strings.HasPrefix(lowFlag, "warn")) && i+1 < len(toks) {
					i++
				}
			default:
				out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell Add-Type inline code compilation"))
				return out, true
			}
			continue
		}
		// Any positional argument to Add-Type binds to -TypeDefinition.
		out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell Add-Type inline code compilation"))
		return out, true
	}
	if !hasAssemblyOnly {
		out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell Add-Type inline code compilation"))
	}
	return out, true
}

func analyzePowerShellJobCmdletRaw(rawSegment string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	head, rest := stripPowerShellRawCmdHead(rawSegment)
	if !isWindowsPowerShellJobCmdlet(head) {
		return nil, false
	}
	toks := tokenizePowerShellRawArgs(rest)
	out := windowsDesktopCandidatesFromResolvedPath(head, true)
	if len(toks) == 0 {
		return out, true
	}
	if hasPowerShellSplatToken(toks) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Start-Job splatting target"))
		return out, true
	}
	var (
		scriptBlockExpr string
		initScriptExpr  string
		filePathExpr    string
		positionals     []string
	)
	for i := 0; i < len(toks); i++ {
		tok := strings.TrimSpace(toks[i])
		if tok == "" {
			continue
		}
		wasQuoted := len(tok) >= 2 && ((tok[0] == '"' && tok[len(tok)-1] == '"') || (tok[0] == '\'' && tok[len(tok)-1] == '\''))
		normTok := normalizePowerShellToken(tok)
		if !wasQuoted && strings.HasPrefix(normTok, "-") {
			flagPart, inlineVal, hasColon := strings.Cut(normTok[1:], ":")
			lowFlag := asciiLowerString(flagPart)
			consumeVal := func() string {
				if hasColon {
					return inlineVal
				}
				if i+1 < len(toks) {
					i++
					return toks[i]
				}
				return ""
			}
			switch {
			case isUnambiguousOptionPrefix(lowFlag, "scriptblock", 2), lowFlag == "sb":
				scriptBlockExpr = consumeVal()
			case isUnambiguousOptionPrefix(lowFlag, "initializationscript", 2):
				initScriptExpr = consumeVal()
			case isUnambiguousOptionPrefix(lowFlag, "filepath", 2):
				filePathExpr = consumeVal()
			case isUnambiguousOptionPrefix(lowFlag, "name", 1),
				isUnambiguousOptionPrefix(lowFlag, "argumentlist", 2),
				isUnambiguousOptionPrefix(lowFlag, "workingdirectory", 2),
				isUnambiguousOptionPrefix(lowFlag, "credential", 2),
				lowFlag == "ea", isUnambiguousOptionPrefix(lowFlag, "erroraction", 6),
				lowFlag == "wa", isUnambiguousOptionPrefix(lowFlag, "warningaction", 8):
				_ = consumeVal()
			}
			continue
		}
		positionals = append(positionals, tok)
	}
	if scriptBlockExpr == "" && filePathExpr == "" && len(positionals) > 0 {
		scriptBlockExpr = positionals[0]
	}
	if filePathExpr != "" {
		folded, static := foldPowerShellStringExpr(filePathExpr)
		if !static {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Start-Job FilePath target"))
			return out, true
		}
		out = append(out, windowsDesktopCandidatesFromString(folded, true)...)
	}
	inspectBlock := func(expr, label string) {
		sb := strings.TrimSpace(expr)
		if sb == "" {
			return
		}
		if strings.HasPrefix(sb, "{") && isBalancedPowerShellOuterPair(sb, '{', '}') {
			inner := strings.TrimSpace(sb[1 : len(sb)-1])
			if inner != "" {
				if blockCands, handled := resolveStructuredWindowsShellStringWithFallback(inner, winShellDialectPowerShell, depth+1, allowTailFallback); handled {
					out = append(out, blockCands...)
				} else {
					out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(inner, true, 0, allowTailFallback)...)
				}
			}
			return
		}
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Start-Job "+label+" target"))
	}
	inspectBlock(initScriptExpr, "InitializationScript")
	inspectBlock(scriptBlockExpr, "ScriptBlock")
	return out, true
}

func isPowerShellReflectionSensitiveType(typeLow string) bool {
	return isPowerShellDangerousProcessType(typeLow) ||
		isPowerShellScriptBlockType(typeLow) ||
		isPowerShellRunspaceType(typeLow) ||
		isPowerShellActivatorOrTypeProgID(typeLow) ||
		typeLow == "wmiclass" ||
		typeLow == "system.management.managementclass" ||
		typeLow == "management.managementclass" ||
		typeLow == "managementclass" ||
		typeLow == "system.reflection.assembly" ||
		typeLow == "reflection.assembly" ||
		typeLow == "assembly" ||
		isPowerShellParserType(typeLow) ||
		isPowerShellCimSessionType(typeLow)
}

// analyzePowerShellDotNetReflection fails closed on .NET reflection lookup or
// invocation calls (`.GetMethod`, `.GetMethods`, `.GetMember`, `.GetMembers`,
// `.GetConstructor`, `.GetConstructors`, `.InvokeMember`) targeting sensitive
// execution types or dynamic receivers.
func analyzePowerShellDotNetReflection(s, low string, dotIdx *psDotMethodIndex) ([]*permission.Desktop, bool) {
	if !strings.Contains(low, "getmethod") &&
		!strings.Contains(low, "getmember") &&
		!strings.Contains(low, "getconstructor") &&
		!strings.Contains(low, "invokemember") {
		return nil, false
	}
	var out []*permission.Desktop
	handled := false
	for _, meth := range []string{"getmethod", "getmethods", "getmember", "getmembers", "getconstructor", "getconstructors", "invokemember"} {
		for _, ci := range dotIdx.byName[meth] {
			dotPos := dotIdx.calls[ci].dotPos
			recvEnd := skipASCIIHorizSpaceBack(s, dotPos-1)
			sensitive := false
			if recvEnd >= 0 {
				switch s[recvEnd] {
				case ']':
					if lb := strings.LastIndexByte(s[:recvEnd], '['); lb >= 0 {
						typeLow := strings.TrimSpace(asciiLowerString(s[lb+1 : recvEnd]))
						if isPowerShellReflectionSensitiveType(typeLow) {
							sensitive = true
						}
					}
				case ')', '}':
					sensitive = true
				default:
					if isASCIIIdentChar(s[recvEnd]) {
						sensitive = true
					}
				}
			}
			if meth == "invokemember" {
				sensitive = true
			}
			if sensitive {
				handled = true
				out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell .NET reflection "+meth+" invocation"))
				break
			}
		}
	}
	return out, handled
}

// extractAllWindowsCmdForFSubcommands extracts every `for /f ... in ('...')`
// or backtick-delimited subcommand in a raw cmd.exe command string before
// `&`/`|` splitting so caret-escaped `^&`/`^|` inside the subcommand are
// preserved intact, in a single O(N) advancing cursor scan.
func extractAllWindowsCmdForFSubcommands(raw string) []string {
	if !strings.ContainsAny(raw, "fF") {
		return nil
	}
	s := strings.TrimLeft(strings.TrimSpace(unescapeWindowsCmdCarets(raw)), "@(,;=")
	low := asciiLowerString(s)
	if !strings.Contains(low, "for") {
		return nil
	}
	var subs []string
	searchFrom := 0
	inDQ := false
	for searchFrom < len(s) {
		sub, nextPos, nextDQ, ok := extractNextWindowsCmdForFSubcommand(s, low, searchFrom, inDQ)
		if !ok {
			break
		}
		if sub != "" {
			subs = append(subs, sub)
		}
		if nextPos <= searchFrom {
			break
		}
		searchFrom = nextPos
		inDQ = nextDQ
	}
	return subs
}

func extractNextWindowsCmdForFSubcommand(s, low string, startFrom int, inDQ bool) (sub string, nextPos int, outDQ bool, ok bool) {
	forStart := -1
	for i := startFrom; i < len(low); i++ {
		if s[i] == '"' {
			inDQ = !inDQ
			continue
		}
		if inDQ {
			continue
		}
		if i+5 <= len(low) && low[i:i+3] == "for" {
			prevOK := i == 0 || strings.IndexByte(" \t(@,;=|&", s[i-1]) >= 0
			after := low[i+3]
			nextOK := strings.IndexByte(" \t/,=;", after) >= 0
			if prevOK && nextOK {
				j := i + 3
				for j < len(low) && strings.IndexByte(" \t,=;", low[j]) >= 0 {
					j++
				}
				if j+2 <= len(low) && low[j] == '/' && low[j+1] == 'f' && (j+2 == len(low) || !isASCIIIdentChar(low[j+2])) {
					forStart = i
					break
				}
			}
		}
	}
	if forStart < 0 {
		return "", len(s), inDQ, false
	}
	restStart := forStart + 3
	for restStart < len(s) && strings.IndexByte(" \t,=;", s[restStart]) >= 0 {
		restStart++
	}
	inQuote := false
	inPos := -1
	for i := restStart + 2; i < len(s); i++ {
		if s[i] == '"' {
			inQuote = !inQuote
			continue
		}
		if inQuote {
			continue
		}
		if i+2 <= len(low) && low[i] == 'i' && low[i+1] == 'n' {
			prevOK := i == restStart || strings.IndexByte(" \t,=;", s[i-1]) >= 0
			nextOK := i+2 < len(s) && strings.IndexByte(" \t(,=;", s[i+2]) >= 0
			if prevOK && nextOK {
				inPos = i + 2
				break
			}
		}
	}
	if inPos < 0 {
		return "", restStart + 2, inDQ, false
	}
	parenStart := inPos
	for parenStart < len(s) && strings.IndexByte(" \t,=;", s[parenStart]) >= 0 {
		parenStart++
	}
	if parenStart >= len(s) || s[parenStart] != '(' {
		return "", inPos, inDQ, false
	}
	depth := 0
	innerQuote := byte(0)
	parenEnd := -1
	for i := parenStart; i < len(s); i++ {
		ch := s[i]
		if innerQuote != 0 {
			if ch == innerQuote {
				innerQuote = 0
			}
			continue
		}
		switch ch {
		case '\'', '`', '"':
			innerQuote = ch
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				parenEnd = i
			}
		}
		if parenEnd >= 0 {
			break
		}
	}
	if parenEnd <= parenStart+1 {
		return "", parenStart + 1, inDQ, false
	}
	inner := strings.TrimSpace(s[parenStart+1 : parenEnd])
	if len(inner) >= 2 && ((inner[0] == '\'' && inner[len(inner)-1] == '\'') || (inner[0] == '`' && inner[len(inner)-1] == '`')) {
		return strings.TrimSpace(inner[1 : len(inner)-1]), parenEnd + 1, false, true
	}
	return "", parenEnd + 1, false, true
}

func isPowerShellExplicitNonStdinInvocation(args []string) bool {
	for i := 0; i < len(args); i++ {
		tok := normalizePowerShellToken(args[i])
		low := asciiLowerString(tok)
		if _, ok := extractPowerShellEncodedCommandInline(tok); ok || isPowerShellEncodedCommandFlag(low) {
			return true
		}
		if len(low) >= 2 && (low[0] == '-' || low[0] == '/') {
			flagPart, inlineVal, hasColon := strings.Cut(low[1:], ":")
			if isUnambiguousOptionPrefix(flagPart, "file", 1) {
				val := inlineVal
				if !hasColon && i+1 < len(args) {
					val = args[i+1]
				}
				return strings.TrimSpace(val) != "" && !isPosixStdinDevicePath(val)
			}
		}
	}
	return false
}

// isStdinExecutingCommand reports whether argv invokes a shell or interpreter
// that executes commands/code read from standard input.
func isStdinExecutingCommand(argv []string) bool {
	if len(argv) == 0 {
		return false
	}
	cur := stripPosixEnvAndPrefixes(argv)
	if len(cur) == 0 {
		return false
	}
	base := normalizeWindowsLauncherBase(cur[0])
	if base == "busybox" && len(cur) >= 2 {
		next := cur[1:]
		if strings.TrimSpace(next[0]) == "--" {
			next = next[1:]
		}
		if len(next) > 0 {
			return isStdinExecutingCommand(next)
		}
	}
	switch base {
	case "sh", "bash", "rbash", "dash", "zsh", "ash", "ksh", "mksh", "git-bash", "gitbash":
		posixCmd, directExe, _, ok := unwrapWindowsPosixShellTarget(cur[1:])
		if !ok {
			return true
		}
		return posixCmd == "" && isPosixFDOrStdinDevicePath(directExe)
	case "cmd", "commandprompt":
		_, _, ok := extractWindowsCmdWrappedRestQuoted(cur[1:], nil)
		return !ok
	case "powershell", "pwsh", "windowspowershell":
		if isPowerShellExplicitNonStdinInvocation(cur[1:]) {
			return false
		}
		_, unresolved, ok := extractWindowsPowerShellCommandRest(cur[1:])
		return !ok && !unresolved
	case "wsl":
		exe, rest, posixCmd, ok := unwrapWindowsWSLTarget(cur[1:])
		if !ok {
			return true
		}
		if exe != "" {
			return isStdinExecutingCommand(append([]string{exe}, rest...))
		}
		if posixCmd != "" {
			segs := splitPosixShellSegments(posixCmd)
			if len(segs) == 1 && len(segs[0].argv) > 0 {
				return isStdinExecutingCommand(segs[0].argv)
			}
		}
		return false
	case "perl":
		return isPosixPerlStdinExec(cur[1:])
	case "awk", "gawk", "mawk", "nawk":
		return isPosixAwkStdinProgram(cur[1:])
	case "sed", "gsed":
		return isPosixSedStdinScript(cur[1:])
	case "python", "python2", "python3", "py", "pythonw", "node", "nodejs", "ruby", "php":
		return isPosixGeneralInterpStdinExec(base, cur[1:])
	case "expect":
		return isPosixExpectStdinExec(cur[1:])
	case "tclsh":
		return isPosixTclshStdinExec(cur[1:])
	case "gdb":
		return isPosixGdbStdinExec(cur[1:])
	case "make", "gmake":
		return isPosixMakeStdinExec(cur[1:])
	case "sqlite3":
		return isPosixSqlite3StdinExec(cur[1:])
	case "m4", "gm4":
		return isPosixM4StdinExec(cur[1:])
	case "ed":
		return isPosixEdStdinExec(cur[1:])
	case "tmux":
		return isPosixTmuxStdinExec(cur[1:])
	default:
		if isPosixVimToolBase(base) {
			return isPosixVimStdinExec(base, cur[1:])
		}
		if strings.HasPrefix(base, "python3.") || strings.HasPrefix(base, "python2.") {
			return isPosixGeneralInterpStdinExec(base, cur[1:])
		}
		return false
	}
}

func isPipedStdinExecSegment(seg windowsShellSegment, dialect windowsShellDialect) bool {
	if len(seg.argv) == 0 {
		return false
	}
	argv := seg.argv
	if dialect == winShellDialectCmd {
		argv, _ = stripWindowsCmdCommandPrefixes(argv, nil)
	} else {
		argv, _ = stripPowerShellInvocationPrefixes(argv, nil)
		argv, _, _ = stripPowerShellAssignmentPrefix(argv, nil)
		argv, _ = stripPowerShellInvocationPrefixes(argv, nil)
		argv, _ = stripPowerShellStopParsingArgs(argv, nil)
	}
	if len(argv) == 0 {
		return false
	}
	return isStdinExecutingCommand(argv)
}

package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// isPowerShellSplatToken reports whether an unquoted PowerShell argument token
// uses parameter splatting (`@var`, `@script:var`, `@$var`) rather than an
// array literal (`@(...)`), hashtable literal (`@{...}`), or email address.
func isPowerShellSplatToken(rawTok string) bool {
	tok := strings.TrimSpace(rawTok)
	if len(tok) < 2 || tok[0] != '@' {
		return false
	}
	next := tok[1]
	if next == '(' || next == '{' || next == '\'' || next == '"' {
		return false
	}
	return isASCIIIdentChar(next) || next == '$'
}

func hasPowerShellSplatToken(toks []string) bool {
	for _, tok := range toks {
		if isPowerShellSplatToken(tok) {
			return true
		}
	}
	return false
}

func hasPowerShellSplatInArgs(argv []string, quoted []bool) bool {
	for i, tok := range argv {
		if i < len(quoted) && quoted[i] {
			continue
		}
		if isPowerShellSplatToken(tok) {
			return true
		}
	}
	return false
}

func isWindowsPowerShellInvokeCommandCmdlet(raw string) bool {
	low := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(raw))))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 {
		if low[:idx] != "microsoft.powershell.core" {
			return false
		}
		low = low[idx+1:]
	}
	return low == "icm" || low == "invoke-command"
}

func analyzePowerShellInvokeCommandRaw(rawSegment string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	head, rest := stripPowerShellRawCmdHead(rawSegment)
	if !isWindowsPowerShellInvokeCommandCmdlet(head) {
		return nil, false
	}
	toks := tokenizePowerShellRawArgs(rest)
	if len(toks) == 0 {
		return nil, false
	}
	out := windowsDesktopCandidatesFromResolvedPath(head, true)
	if hasPowerShellSplatToken(toks) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Invoke-Command splatting target"))
		return out, true
	}
	var (
		scriptBlockExpr string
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
			case isUnambiguousOptionPrefix(lowFlag, "filepath", 2):
				filePathExpr = consumeVal()
			case isUnambiguousOptionPrefix(lowFlag, "computername", 2),
				isUnambiguousOptionPrefix(lowFlag, "session", 2),
				isUnambiguousOptionPrefix(lowFlag, "argumentlist", 2),
				isUnambiguousOptionPrefix(lowFlag, "credential", 2),
				isUnambiguousOptionPrefix(lowFlag, "configurationname", 2),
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
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Invoke-Command FilePath target"))
			return out, true
		}
		out = append(out, windowsDesktopCandidatesFromString(folded, true)...)
	}
	sb := strings.TrimSpace(scriptBlockExpr)
	if sb == "" {
		return out, true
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
		return out, true
	}
	if dynCands, handled := analyzePowerShellDynamicExecPrimitives(sb, depth+1, allowTailFallback); handled {
		out = append(out, dynCands...)
		return out, true
	}
	out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Invoke-Command ScriptBlock target"))
	return out, true
}

func isPowerShellForEachCmdlet(raw string) bool {
	low := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(raw))))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 {
		if low[:idx] != "microsoft.powershell.core" {
			return false
		}
		low = low[idx+1:]
	}
	return low == "%" || low == "foreach" || low == "foreach-object"
}

func isPowerShellPipedInvokeMember(raw string) bool {
	low := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(raw))))
	switch low {
	case "invoke", "invokereturnasis", "invokewithcontext", "start", "run", "exec", "shellexecute":
		return true
	default:
		return false
	}
}

// isPipedPowerShellExecSink inspects a PowerShell segment receiving piped
// input after unescaping backticks and stripping `&` / `.` call operators
// (including folded dynamic call expressions such as `& ('i'+'ex')`), catching
// piped `iex`/`Invoke-Expression`, `ii`/`Invoke-Item`, and `% Invoke`.
func isPipedPowerShellExecSink(seg windowsShellSegment) (string, bool) {
	raw := unescapePowerShellBackticks(normalizePowerShellCommandText(seg.rawText))
	candidates := make([]string, 0, 4)
	if head, _ := stripPowerShellRawCmdHead(raw); head != "" {
		candidates = append(candidates, head)
	}
	if folded, ok := foldPowerShellDynamicCallOperator(raw); ok {
		if fHead, _ := stripPowerShellRawCmdHead(folded); fHead != "" {
			candidates = append(candidates, fHead)
		}
	}
	if len(seg.argv) > 0 {
		argv, _ := stripPowerShellInvocationPrefixes(seg.argv, nil)
		argv, _, _ = stripPowerShellAssignmentPrefix(argv, nil)
		argv, _ = stripPowerShellInvocationPrefixes(argv, nil)
		if len(argv) > 0 {
			candidates = append(candidates, unescapePowerShellBackticks(argv[0]))
		}
	}
	for _, cand := range candidates {
		if isWindowsPowerShellIEXCmdlet(cand) {
			return "piped PowerShell Invoke-Expression target", true
		}
		if isWindowsPowerShellInvokeItemCmdlet(cand) {
			return "piped PowerShell Invoke-Item target", true
		}
	}
	if reason, ok := isPowerShellPipedAliasOrProviderSink(raw, candidates); ok {
		return reason, true
	}
	head, rest := stripPowerShellRawCmdHead(raw)
	if isPowerShellForEachCmdlet(head) {
		toks := tokenizePowerShellRawArgs(rest)
		for i := 0; i < len(toks); i++ {
			tok := strings.TrimSpace(toks[i])
			if tok == "" || strings.HasPrefix(tok, "{") {
				continue
			}
			normTok := normalizePowerShellToken(tok)
			if strings.HasPrefix(normTok, "-") {
				flagPart, inlineVal, hasColon := strings.Cut(normTok[1:], ":")
				lowFlag := asciiLowerString(flagPart)
				switch {
				case isUnambiguousOptionPrefix(lowFlag, "membername", 1):
					val := inlineVal
					if !hasColon && i+1 < len(toks) {
						i++
						val = toks[i]
					}
					if folded, static := foldPowerShellStringExpr(val); !static || isPowerShellPipedInvokeMember(folded) {
						return "piped PowerShell ForEach-Object Invoke target", true
					}
				case lowFlag == "ea", isUnambiguousOptionPrefix(lowFlag, "erroraction", 6),
					lowFlag == "ev", isUnambiguousOptionPrefix(lowFlag, "errorvariable", 6),
					lowFlag == "wa", isUnambiguousOptionPrefix(lowFlag, "warningaction", 8),
					lowFlag == "wv", isUnambiguousOptionPrefix(lowFlag, "warningvariable", 8),
					lowFlag == "infa", isUnambiguousOptionPrefix(lowFlag, "informationaction", 12),
					lowFlag == "iv", isUnambiguousOptionPrefix(lowFlag, "informationvariable", 12),
					lowFlag == "ov", isUnambiguousOptionPrefix(lowFlag, "outvariable", 4),
					lowFlag == "ob", isUnambiguousOptionPrefix(lowFlag, "outbuffer", 4),
					lowFlag == "pv", isUnambiguousOptionPrefix(lowFlag, "pipelinevariable", 2),
					isUnambiguousOptionPrefix(lowFlag, "inputobject", 2),
					isUnambiguousOptionPrefix(lowFlag, "argumentlist", 2),
					isUnambiguousOptionPrefix(lowFlag, "throttlelimit", 2):
					if !hasColon && i+1 < len(toks) {
						i++
					}
				}
				continue
			}
			if folded, static := foldPowerShellStringExpr(tok); !static {
				if !strings.HasPrefix(tok, "{") {
					return "piped PowerShell ForEach-Object dynamic member target", true
				}
			} else if isPowerShellPipedInvokeMember(folded) {
				return "piped PowerShell ForEach-Object Invoke target", true
			}
		}
	}
	return "", false
}

func skipASCIIHorizSpace(s string, pos int) int {
	for pos < len(s) && (s[pos] == ' ' || s[pos] == '\t') {
		pos++
	}
	return pos
}

func skipASCIIHorizSpaceBack(s string, pos int) int {
	for pos >= 0 && (s[pos] == ' ' || s[pos] == '\t') {
		pos--
	}
	return pos
}

// findPowerShellDotMethodCall locates a `.methodName(` call in normalized
// PowerShell text (allowing optional whitespace around `.` and before `(`) and
// returns the index of `(` and the next search offset.
func findPowerShellDotMethodCall(s, low, methodLower string, from int) (openParen int, nextFrom int, ok bool) {
	return findPowerShellDotMethodCallQuoted(s, low, methodLower, from)
}

func isPowerShellDangerousProcessType(typeLow string) bool {
	switch typeLow {
	case "system.diagnostics.process", "diagnostics.process", "process",
		"system.diagnostics.processstartinfo", "diagnostics.processstartinfo", "processstartinfo":
		return true
	default:
		return false
	}
}

func isPowerShellScriptBlockType(typeLow string) bool {
	switch typeLow {
	case "scriptblock", "management.automation.scriptblock", "system.management.automation.scriptblock":
		return true
	default:
		return false
	}
}

func isPowerShellRunspaceType(typeLow string) bool {
	switch typeLow {
	case "powershell", "management.automation.powershell", "system.management.automation.powershell",
		"runspacefactory", "runspaces.runspacefactory", "management.automation.runspaces.runspacefactory", "system.management.automation.runspaces.runspacefactory",
		"initialsessionstate", "runspaces.initialsessionstate", "management.automation.runspaces.initialsessionstate", "system.management.automation.runspaces.initialsessionstate":
		return true
	default:
		return false
	}
}

func isPowerShellParserType(typeLow string) bool {
	switch typeLow {
	case "parser", "language.parser", "automation.language.parser",
		"management.automation.language.parser", "system.management.automation.language.parser":
		return true
	default:
		return false
	}
}

func isPowerShellCimSessionType(typeLow string) bool {
	switch typeLow {
	case "cimsession", "infrastructure.cimsession",
		"management.infrastructure.cimsession", "microsoft.management.infrastructure.cimsession":
		return true
	default:
		return false
	}
}

func isPowerShellActivatorOrTypeProgID(typeLow string) bool {
	switch typeLow {
	case "activator", "system.activator", "type", "system.type":
		return true
	default:
		return false
	}
}

func isPowerShellDangerousCOMProgID(progIDLow string) bool {
	switch progIDLow {
	case "wscript.shell", "wscript.shell.1",
		"shell.application", "shell.application.1",
		"mmc20.application", "mmc20.application.1",
		"shellwindows", "shellbrowserwindow",
		"schedule.service", "schedule.service.1",
		"internetexplorer.application", "internetexplorer.application.1",
		"wbemscripting.swbemlocator", "wbemscripting.swbemlocator.1",
		"msscriptcontrol.scriptcontrol", "scriptcontrol":
		return true
	default:
		return false
	}
}

// hasPowerShellDynamicExecPrimitive performs a fast linear scan to report
// whether raw PowerShell text references dynamic script, process, type-var
// static, reflection, or COM execution primitives.
func hasPowerShellDynamicExecPrimitive(raw string) bool {
	if hasPowerShellProviderVarAssign(raw) {
		return true
	}
	if !hasNonASCIIByte(raw) && !strings.ContainsAny(raw, ":.-`&[") {
		return false
	}
	s := unescapePowerShellBackticks(normalizePowerShellCommandText(raw))
	low := asciiLowerString(s)
	if strings.ContainsRune(s, '[') && strings.Contains(low, "process") {
		if strings.Contains(low, "processstartinfo") || strings.Contains(low, "[diagnostics.process]") ||
			strings.Contains(low, "[system.diagnostics.process]") || strings.Contains(low, "[process]") {
			return true
		}
	}
	if strings.Contains(low, "get-wmiobject") || containsIdentWord(low, "gwmi") {
		return true
	}
	if strings.ContainsRune(s, '(') && strings.ContainsAny(s, "&.") {
		if hasPowerShellParenCallOp(s) {
			return true
		}
	}
	if strings.Contains(low, "::") {
		if strings.Contains(low, "scriptblock") ||
			strings.Contains(low, "powershell") ||
			strings.Contains(low, "runspacefactory") ||
			strings.Contains(low, "initialsessionstate") ||
			strings.Contains(low, "visualbasic") ||
			strings.Contains(low, "interaction") ||
			strings.Contains(low, "::shell") ||
			strings.Contains(low, "codedomprovider") ||
			strings.Contains(low, "process") ||
			strings.Contains(low, "activator") ||
			strings.Contains(low, "gettypefromprogid") ||
			strings.Contains(low, "gettypefromclsid") ||
			strings.Contains(low, "gettype") ||
			strings.Contains(low, "$") ||
			strings.Contains(low, ")::") {
			return true
		}
	}
	if strings.Contains(s, ".(") || strings.Contains(s, ".$") {
		return true
	}
	if strings.Contains(low, "invokescript") ||
		strings.Contains(low, "newscriptblock") ||
		strings.Contains(low, "expandstring") ||
		strings.Contains(low, "invokecommand") ||
		strings.Contains(low, "addscript") ||
		strings.Contains(low, "addcommand") ||
		strings.Contains(low, "createrunspace") ||
		strings.Contains(low, "createpipeline") ||
		strings.Contains(low, "createnestedpipeline") ||
		strings.Contains(low, "runspacefactory") ||
		strings.Contains(low, "csharpcodeprovider") ||
		strings.Contains(low, "vbcodeprovider") ||
		strings.Contains(low, "codedomprovider") ||
		strings.Contains(low, "compileassemblyfrom") ||
		strings.Contains(low, "startinfo") ||
		strings.Contains(low, "shellexecute") ||
		strings.Contains(low, "new-object") ||
		strings.Contains(low, "add-type") ||
		strings.Contains(low, "getmethod") ||
		strings.Contains(low, "getmember") ||
		strings.Contains(low, "getconstructor") ||
		strings.Contains(low, "invokemember") ||
		strings.Contains(low, "gettypeinfo") ||
		strings.Contains(low, "declaredmethods") ||
		strings.Contains(low, "getdeclaredmethod") ||
		strings.Contains(low, "declaredconstructors") ||
		strings.Contains(low, "runtimereflectionextensions") ||
		strings.Contains(low, "introspectionextensions") ||
		strings.Contains(low, "getruntimemethod") ||
		strings.Contains(low, "createdelegate") ||
		strings.Contains(low, "wbemscripting") ||
		strings.Contains(low, "managementclass") ||
		strings.Contains(low, "wmiclass") ||
		strings.Contains(low, "parseinput") ||
		strings.Contains(low, "parsefile") ||
		strings.Contains(low, "getscriptblock") ||
		strings.Contains(low, "cimsession") ||
		strings.Contains(low, "cimmethodparameter") ||
		strings.Contains(low, "invokemethod") {
		return true
	}
	return false
}

func analyzePowerShellExecCallArgs(argsRaw string, isShellCommand bool, depth int, allowTailFallback bool) []*permission.Desktop {
	args := splitPowerShellTopLevelCommas(argsRaw)
	if len(args) == 0 {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("empty dynamic PowerShell execution call")}
	}
	folded0, static0 := foldPowerShellStringExpr(args[0])
	if !static0 {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic PowerShell execution call argument")}
	}
	if isShellCommand {
		return extractWindowsPowerShellCommandCandidatesWithFallback(folded0, depth+1, allowTailFallback)
	}
	var argItems []string
	var out []*permission.Desktop
	if len(args) >= 2 {
		folded1, static1 := foldPowerShellStringExpr(args[1])
		if static1 {
			if folded1 != "" {
				argItems = append(argItems, folded1)
			}
		} else if windowsStructuredLauncherKindForExe(folded0) != winStructuredLauncherNone ||
			windowsWrapperKindForExe(folded0) != winWrapperNone ||
			isWindowsIndirectLauncher(folded0) {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell execution secondary argument"))
		}
	}
	if len(argItems) == 0 && strings.ContainsAny(folded0, " \t") {
		out = append(out, extractWindowsCommandArgCandidatesWithFallback(folded0, true, depth+1, allowTailFallback)...)
		return out
	}
	if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(folded0, argItems, nil, depth+1, allowTailFallback); handled {
		out = append(out, subCands...)
	} else {
		out = append(out, extractWindowsCommandArgCandidatesWithFallback(folded0, true, depth+1, allowTailFallback)...)
	}
	return out
}

func analyzePowerShellStaticCalls(s, low string, dotIdx *psDotMethodIndex, parenMatches []int, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	lookupParenClose := func(openIdx int) int {
		if openIdx >= 0 && openIdx < len(parenMatches) {
			return parenMatches[openIdx]
		}
		return -1
	}
	var out []*permission.Desktop
	handled := false
	for searchFrom := 0; searchFrom < len(low); {
		idx := strings.Index(low[searchFrom:], "::")
		if idx < 0 {
			break
		}
		colonPos := searchFrom + idx
		searchFrom = colonPos + 2
		rb := skipASCIIHorizSpaceBack(s, colonPos-1)
		if rb < 0 {
			continue
		}
		after := skipASCIIHorizSpace(s, colonPos+2)
		if after >= len(s) {
			continue
		}
		// Read bare, quoted, parenthesized, or dynamic method identifier after `::`.
		methodLow, mEnd, isQuotedOrExpr, isDynMethod, parsed := readPowerShellMemberName(s, after)
		if !parsed {
			continue
		}
		openParen := skipASCIIHorizSpace(s, mEnd)
		hasParen := openParen < len(s) && s[openParen] == '('

		// Case 1: Literal `[Type]::Method(...)`.
		if s[rb] == ']' {
			lb := strings.LastIndexByte(s[:rb], '[')
			if lb < 0 {
				continue
			}
			typeLow := strings.TrimSpace(asciiLowerString(s[lb+1 : rb]))
			switch {
			case isPowerShellScriptBlockType(typeLow):
				handled = true
				if methodLow == "create" && hasParen {
					closeIdx := lookupParenClose(openParen)
					if closeIdx <= openParen {
						out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell ScriptBlock::Create call"))
						return out, true
					}
					out = append(out, analyzePowerShellExecCallArgs(s[openParen+1:closeIdx], true, depth, allowTailFallback)...)
				} else if isDynMethod || isQuotedOrExpr || methodLow == "new" {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell ScriptBlock static invocation"))
				}
			case isPowerShellParserType(typeLow):
				handled = true
				out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell AST Parser static invocation"))
			case isPowerShellCimSessionType(typeLow):
				handled = true
				out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell .NET CimSession static invocation"))
			case isPowerShellRunspaceType(typeLow):
				handled = true
				if strings.Contains(typeLow, "runspacefactory") || strings.Contains(typeLow, "initialsessionstate") {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell RunspaceFactory execution"))
				} else if methodLow == "create" || methodLow == "new" || isDynMethod || isQuotedOrExpr {
					hasAddScript := dotIdx.hasMethodAfter("addscript", searchFrom)
					hasAddCmd := dotIdx.hasMethodAfter("addcommand", searchFrom)
					if !hasAddScript && !hasAddCmd {
						out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell runspace instantiation"))
					}
				}
			case isPowerShellVisualBasicInteractionType(typeLow):
				if methodLow == "shell" && hasParen {
					handled = true
					closeIdx := lookupParenClose(openParen)
					if closeIdx <= openParen {
						out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell VisualBasic Interaction::Shell call"))
						return out, true
					}
					out = append(out, analyzePowerShellExecCallArgs(s[openParen+1:closeIdx], false, depth, allowTailFallback)...)
				} else if isDynMethod || isQuotedOrExpr || methodLow == "shell" {
					handled = true
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell VisualBasic Interaction static invocation"))
				}
			case isPowerShellCodeDomOrCompilerType(typeLow):
				handled = true
				out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell CodeDom dynamic compiler instantiation"))
			case isPowerShellDangerousProcessType(typeLow):
				if methodLow == "new" {
					handled = true
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic .NET Process/ProcessStartInfo instantiation"))
				} else if isDynMethod || (isQuotedOrExpr && methodLow != "start") {
					handled = true
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic .NET Process static method call"))
				}
			case isPowerShellActivatorOrTypeProgID(typeLow):
				if methodLow == "createinstance" || methodLow == "gettypefromprogid" || methodLow == "gettypefromclsid" || methodLow == "gettype" || isDynMethod || isQuotedOrExpr {
					handled = true
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Activator/COM type instantiation"))
				}
			}
			continue
		}

		// Case 2: Type-variable `$t::Start(...)`, `$t::Create(...)`, `$t::new(...)`,
		// `$t::$m(...)`, `$t::'...'`, or parenthesized expression `(...)::Start(...)`.
		isExprReceiver := s[rb] == ')'
		isVarReceiver := false
		if !isExprReceiver && (isASCIIIdentChar(s[rb]) || s[rb] == '}') {
			vStart := rb
			if s[rb] == '}' {
				if lb := strings.LastIndexByte(s[:rb], '{'); lb > 0 && s[lb-1] == '$' {
					isVarReceiver = true
				}
			} else {
				for vStart > 0 && (isASCIIIdentChar(s[vStart-1]) || s[vStart-1] == ':') {
					vStart--
				}
				if vStart > 0 && s[vStart-1] == '$' {
					isVarReceiver = true
				}
			}
		}
		if !isVarReceiver && !isExprReceiver {
			continue
		}
		switch {
		case isDynMethod:
			handled = true
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell type-variable static method call"))
		case methodLow == "start" && hasParen:
			handled = true
			closeIdx := lookupParenClose(openParen)
			if closeIdx <= openParen {
				out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell type-variable ::Start call"))
				return out, true
			}
			out = append(out, analyzePowerShellExecCallArgs(s[openParen+1:closeIdx], false, depth, allowTailFallback)...)
		case methodLow == "create" && hasParen:
			handled = true
			closeIdx := lookupParenClose(openParen)
			if closeIdx <= openParen {
				out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell type-variable ::Create call"))
				return out, true
			}
			if strings.TrimSpace(s[openParen+1:closeIdx]) == "" {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell type-variable ::Create() call"))
			} else {
				out = append(out, analyzePowerShellExecCallArgs(s[openParen+1:closeIdx], true, depth, allowTailFallback)...)
			}
		case methodLow == "new" && hasParen:
			handled = true
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell type-variable ::new() instantiation"))
		case methodLow == "shell" && hasParen:
			handled = true
			closeIdx := lookupParenClose(openParen)
			if closeIdx <= openParen {
				out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell type-variable ::Shell call"))
				return out, true
			}
			out = append(out, analyzePowerShellExecCallArgs(s[openParen+1:closeIdx], false, depth, allowTailFallback)...)
		case methodLow == "parseinput" || methodLow == "parsefile":
			handled = true
			out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell type-variable AST Parser invocation"))
		case methodLow == "createinstance" || methodLow == "gettypefromprogid" || methodLow == "gettypefromclsid" || methodLow == "gettype" ||
			methodLow == "createrunspace" || methodLow == "createrunspacepool" || methodLow == "createprovider":
			handled = true
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell type-variable Activator/COM/Runspace call"))
		case isQuotedOrExpr:
			handled = true
			out = append(out, windowsFailClosedBlockedAppDesktop("quoted PowerShell type-variable static method call"))
		}
	}
	return out, handled
}

func analyzePowerShellNewObjectAndCOM(s, low string, dotIdx *psDotMethodIndex, parenMatches []int, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	var out []*permission.Desktop
	handled := false

	// Inspect direct `.ShellExecute(...)` calls even across statement splits.
	for _, ci := range dotIdx.byName["shellexecute"] {
		call := dotIdx.calls[ci]
		handled = true
		closeIdx := -1
		if call.openParen >= 0 && call.openParen < len(parenMatches) {
			closeIdx = parenMatches[call.openParen]
		}
		if closeIdx <= call.openParen {
			out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell COM ShellExecute call"))
			break
		}
		out = append(out, analyzePowerShellExecCallArgs(s[call.openParen+1:closeIdx], false, depth, allowTailFallback)...)
	}

	if !strings.Contains(low, "new-object") {
		return out, handled
	}
	for searchFrom := 0; searchFrom < len(low); {
		idx := strings.Index(low[searchFrom:], "new-object")
		if idx < 0 {
			break
		}
		pos := searchFrom + idx
		searchFrom = pos + len("new-object")
		if pos > 0 && isASCIIIdentChar(low[pos-1]) {
			continue
		}
		if searchFrom < len(low) && isASCIIIdentChar(low[searchFrom]) {
			continue
		}
		// Extract the arguments belonging to this New-Object call (up to unmatched `)`).
		argEnd := len(s)
		parenDepth := 0
		inQuote := byte(0)
		for j := searchFrom; j < len(s); j++ {
			ch := s[j]
			if inQuote != 0 {
				if ch == '`' && inQuote == '"' && j+1 < len(s) {
					j++
					continue
				}
				if ch == inQuote {
					if j+1 < len(s) && s[j+1] == inQuote {
						j++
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
				if parenDepth == 0 {
					argEnd = j
					j = len(s)
				} else {
					parenDepth--
				}
			}
		}
		toks := tokenizePowerShellRawArgs(s[searchFrom:argEnd])
		var (
			comExpr      string
			typeNameExpr string
			sawCom       bool
		)
		for i := 0; i < len(toks); i++ {
			tok := strings.TrimSpace(toks[i])
			if tok == "" {
				continue
			}
			normTok := normalizePowerShellToken(tok)
			if strings.HasPrefix(normTok, "-") {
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
				case isUnambiguousOptionPrefix(lowFlag, "comobject", 1):
					sawCom = true
					comExpr = consumeVal()
				case isUnambiguousOptionPrefix(lowFlag, "typename", 1):
					typeNameExpr = consumeVal()
				case isUnambiguousOptionPrefix(lowFlag, "argumentlist", 1),
					lowFlag == "args",
					isUnambiguousOptionPrefix(lowFlag, "property", 1),
					lowFlag == "ea", isUnambiguousOptionPrefix(lowFlag, "erroraction", 6),
					lowFlag == "ev", isUnambiguousOptionPrefix(lowFlag, "errorvariable", 6),
					lowFlag == "wa", isUnambiguousOptionPrefix(lowFlag, "warningaction", 8),
					lowFlag == "wv", isUnambiguousOptionPrefix(lowFlag, "warningvariable", 8),
					lowFlag == "ov", isUnambiguousOptionPrefix(lowFlag, "outvariable", 4),
					lowFlag == "ob", isUnambiguousOptionPrefix(lowFlag, "outbuffer", 4),
					lowFlag == "pv", isUnambiguousOptionPrefix(lowFlag, "pipelinevariable", 2):
					_ = consumeVal()
				case isUnambiguousOptionPrefix(lowFlag, "strict", 1),
					lowFlag == "vb", isUnambiguousOptionPrefix(lowFlag, "verbose", 5),
					lowFlag == "db", isUnambiguousOptionPrefix(lowFlag, "debug", 2):
				default:
					handled = true
					out = append(out, windowsFailClosedBlockedAppDesktop("unknown PowerShell New-Object parameter"))
				}
				continue
			}
			if !sawCom && typeNameExpr == "" {
				typeNameExpr = tok
			}
		}
		if hasPowerShellSplatToken(toks) {
			handled = true
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell New-Object splatting"))
			continue
		}
		if sawCom {
			foldedCom, staticCom := foldPowerShellStringExpr(comExpr)
			if !staticCom {
				handled = true
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell New-Object -ComObject target"))
				continue
			}
			if isPowerShellDangerousCOMProgID(asciiLowerString(strings.TrimSpace(foldedCom))) {
				handled = true
				tailStart := argEnd
				if tailStart < len(s) && s[tailStart] == ')' {
					tailStart++
				}
				tail := s[tailStart:]
				tailLow := low[tailStart:]
				matchedCall := false
				for _, meth := range []string{"run", "exec", "shellexecute", "create"} {
					if openParen, _, ok := findPowerShellDotMethodCall(tail, tailLow, meth, 0); ok {
						matchedCall = true
						sOpen := tailStart + openParen
						closeIdx := -1
						if sOpen >= 0 && sOpen < len(parenMatches) && parenMatches[sOpen] > sOpen {
							closeIdx = parenMatches[sOpen] - tailStart
						}
						if closeIdx <= openParen {
							out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell COM execution call"))
						} else {
							out = append(out, analyzePowerShellExecCallArgs(tail[openParen+1:closeIdx], false, depth, allowTailFallback)...)
						}
					}
				}
				if !matchedCall || hasPowerShellDynamicDotMemberCall(tail) {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell COM shell object instantiation"))
				}
			}
			continue
		}
		if typeNameExpr != "" {
			foldedType, staticType := foldPowerShellStringExpr(typeNameExpr)
			if !staticType {
				handled = true
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell New-Object TypeName"))
				continue
			}
			lowType := asciiLowerString(strings.TrimSpace(foldedType))
			if isPowerShellDangerousProcessType(lowType) || isPowerShellCodeDomOrCompilerType(lowType) || isPowerShellRunspaceType(lowType) ||
				lowType == "system.management.managementclass" || lowType == "management.managementclass" || lowType == "managementclass" {
				handled = true
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell New-Object Process/CodeDom instantiation"))
			}
		}
	}
	return out, handled
}

// analyzePowerShellDynamicExecPrimitives inspects PowerShell dynamic script,
// runspace, .NET Process, type-variable static, CodeDom, reflection, and COM
// execution primitives in a single O(N) dot-call pass.
func analyzePowerShellDynamicExecPrimitives(raw string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if !hasPowerShellDynamicExecPrimitive(raw) {
		return nil, false
	}
	s := unescapePowerShellBackticks(normalizePowerShellCommandText(raw))
	low := asciiLowerString(s)
	dotIdx := indexPowerShellDotMethodCalls(s)
	parenMatches := computePowerShellParenMatches(s)
	var out []*permission.Desktop
	handled := false

	if cands, ok := analyzePowerShellExtraDotNet3453(low); ok {
		out = append(out, cands...)
		handled = true
	}
	if cands, ok := analyzePowerShell3562Primitives(s, low, &dotIdx, parenMatches, depth, allowTailFallback); ok {
		out = append(out, cands...)
		handled = true
	}
	if cands, ok := analyzePowerShellStaticCalls(s, low, &dotIdx, parenMatches, depth, allowTailFallback); ok {
		out = append(out, cands...)
		handled = true
	}
	if cands, ok := analyzePowerShellDotExecMethodsIndexed(s, low, &dotIdx, parenMatches, depth, allowTailFallback); ok {
		out = append(out, cands...)
		handled = true
	}
	if cands, ok := analyzePowerShellNewObjectAndCOM(s, low, &dotIdx, parenMatches, depth, allowTailFallback); ok {
		out = append(out, cands...)
		handled = true
	}
	if cands, ok := analyzePowerShellDotNetReflection(s, low, &dotIdx); ok {
		out = append(out, cands...)
		handled = true
	}
	if cands, ok := analyzePowerShellParenCallOps(s, depth, allowTailFallback); ok {
		out = append(out, cands...)
		handled = true
	}
	return out, handled
}

// analyzePowerShellExtraPrimitivesAndSplat dispatches Invoke-Command, alias/
// PSProvider/Add-Type/job/dynamic primitives, and splatted indirect launcher
// invocations from a single hook in analyzeWindowsShellSegmentWithFallback.
func analyzePowerShellExtraPrimitivesAndSplat(headExe string, argv []string, quoted []bool, rawText string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	var out []*permission.Desktop
	handled := false
	if isWindowsPowerShellInvokeCommandCmdlet(headExe) {
		if icmCands, ok := analyzePowerShellInvokeCommandRaw(rawText, depth, allowTailFallback); ok {
			out = append(out, icmCands...)
			handled = true
		}
	}
	if isWindowsPowerShellAliasCreationCmdlet(headExe) {
		if aliasCands, ok := analyzePowerShellAliasCreationRaw(rawText); ok {
			out = append(out, aliasCands...)
			handled = true
		}
	}
	if isWindowsPowerShellProviderItemCmdlet(headExe) {
		if provCands, ok := analyzePowerShellProviderItemRaw(rawText, depth, allowTailFallback); ok {
			out = append(out, provCands...)
			handled = true
		}
	}
	if isWindowsPowerShellAddTypeCmdlet(headExe) {
		if atCands, ok := analyzePowerShellAddTypeRaw(rawText); ok {
			out = append(out, atCands...)
			handled = true
		}
	}
	if isWindowsPowerShellJobCmdlet(headExe) {
		if jobCands, ok := analyzePowerShellJobCmdletRaw(rawText, depth, allowTailFallback); ok {
			out = append(out, jobCands...)
			handled = true
		}
	}
	if dynCands, ok := analyzePowerShellDynamicExecPrimitives(rawText, depth, allowTailFallback); ok {
		out = append(out, dynCands...)
		handled = true
	}
	if hasPowerShellSplatInArgs(argv[1:], quotedAfter(quoted, 1)) &&
		(normalizeWindowsLauncherBase(headExe) == "forfiles" ||
			isWindowsPowerShellJobCmdlet(headExe) ||
			isWindowsPowerShellAliasCreationCmdlet(headExe) ||
			isWindowsPowerShellAddTypeCmdlet(headExe) ||
			windowsStructuredLauncherKindForExe(headExe) != winStructuredLauncherNone ||
			windowsWrapperKindForExe(headExe) != winWrapperNone ||
			isWindowsIndirectLauncher(headExe) ||
			isPosixScriptInterpreter(headExe) ||
			isPosixExternalWrapper(headExe)) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell splatted launcher arguments"))
		handled = true
	}
	return out, handled
}

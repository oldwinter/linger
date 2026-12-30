package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// analyzePowerShellIEXRaw evaluates `iex` / `Invoke-Expression` directly from
// raw PowerShell segment text so dynamic string concatenation (`iex ('1Pass'+'word')`),
// curly quotes, and unresolved variables (`iex $x`) are folded or fail closed.
func analyzePowerShellIEXRaw(rawSegment string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	head, rest := stripPowerShellRawCmdHead(rawSegment)
	if !isWindowsPowerShellIEXCmdlet(head) {
		return nil, false
	}
	out := windowsDesktopCandidatesFromResolvedPath(head, true)
	toks := tokenizePowerShellRawArgs(rest)
	if hasPowerShellSplatToken(toks) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Invoke-Expression splatting target"))
		return out, true
	}
	idx := 0
	expr := ""
	for idx < len(toks) {
		normTok := normalizePowerShellToken(toks[idx])
		if matched, inlineVal, hasColon, _ := matchPowerShellCommandFlag(normTok); matched {
			if hasColon && inlineVal != "" {
				expr = strings.TrimSpace(inlineVal + " " + strings.Join(toks[idx+1:], " "))
				idx = len(toks)
				break
			}
			idx++
			continue
		}
		if strings.HasPrefix(normTok, "-") {
			idx++
			continue
		}
		break
	}
	if expr == "" && idx < len(toks) {
		expr = strings.TrimSpace(strings.Join(toks[idx:], " "))
	}
	if expr == "" {
		return nil, false
	}
	folded, static := foldPowerShellStringExpr(expr)
	if !static {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Invoke-Expression target"))
		return out, true
	}
	out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(folded, depth+1, allowTailFallback)...)
	return out, true
}

// analyzePowerShellStartProcessRaw evaluates `Start-Process` / `saps` / `start`
// directly from raw PowerShell segment text so Unicode dashes, curly quotes,
// constant string concatenation (`Start-Process ('1Pass'+'word')`), and dynamic
// variable targets (`Start-Process $x`) are handled structurally.
func analyzePowerShellStartProcessRaw(rawSegment string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	head, rest := stripPowerShellRawCmdHead(rawSegment)
	if !isWindowsPowerShellStartProcessCmdlet(head) {
		return nil, false
	}
	toks := tokenizePowerShellRawArgs(rest)
	if len(toks) == 0 {
		return nil, false
	}
	if hasPowerShellSplatToken(toks) {
		out := windowsDesktopCandidatesFromResolvedPath(head, true)
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Start-Process splatting target"))
		return out, true
	}
	var (
		rawFilePath string
		rawArgParts []string
		positionals []string
		hasFilePath bool
	)
	for i := 0; i < len(toks); i++ {
		tok := strings.TrimSpace(toks[i])
		if tok == "" {
			continue
		}
		wasQuoted := len(tok) >= 2 && ((tok[0] == '"' && tok[len(tok)-1] == '"') || (tok[0] == '\'' && tok[len(tok)-1] == '\''))
		normTok := normalizePowerShellToken(tok)
		if !wasQuoted && strings.HasPrefix(normTok, "-") {
			kind, inlineVal, hasColon := classifyWindowsPSStartProcessFlag(normTok)
			switch kind {
			case winPSStartFlagFilePath:
				if hasColon {
					rawFilePath = inlineVal
				} else if i+1 < len(toks) {
					i++
					rawFilePath = toks[i]
				} else {
					return nil, false
				}
				hasFilePath = true
			case winPSStartFlagArgList:
				if hasColon {
					rawArgParts = append(rawArgParts, inlineVal)
				} else if i+1 < len(toks) {
					i++
					argBuf := toks[i]
					for i+1 < len(toks) {
						nextTrim := strings.TrimSpace(toks[i+1])
						nextNorm := normalizePowerShellToken(nextTrim)
						if fKind, _, _ := classifyWindowsPSStartProcessFlag(nextNorm); fKind != winPSStartFlagUnknown {
							break
						}
						if !strings.HasSuffix(strings.TrimSpace(toks[i]), ",") && !strings.HasPrefix(nextTrim, ",") {
							break
						}
						i++
						argBuf += " " + toks[i]
					}
					rawArgParts = append(rawArgParts, argBuf)
				} else {
					return nil, false
				}
			case winPSStartFlagBenignValue:
				low := asciiLowerString(normTok)
				if !hasColon {
					if i+1 >= len(toks) {
						return nil, false
					}
					if low == "-w" && !isPowerShellWindowStyleValue(toks[i+1]) {
						return nil, false
					}
					if low == "-wa" && !isPowerShellActionPreference(toks[i+1]) {
						return nil, false
					}
					i++
				} else {
					if strings.HasPrefix(low, "-w:") && !isPowerShellWindowStyleValue(inlineVal) {
						return nil, false
					}
					if strings.HasPrefix(low, "-wa:") && !isPowerShellActionPreference(inlineVal) {
						return nil, false
					}
				}
			case winPSStartFlagBenignBool:
				continue
			default:
				return nil, false
			}
			continue
		}
		positionals = append(positionals, tok)
	}
	if !hasFilePath && len(positionals) > 0 {
		rawFilePath = positionals[0]
		positionals = positionals[1:]
		hasFilePath = true
	}
	if !hasFilePath || strings.TrimSpace(rawFilePath) == "" {
		return nil, false
	}
	out := windowsDesktopCandidatesFromResolvedPath(head, true)
	foldedExe, staticExe := foldPowerShellStringExpr(rawFilePath)
	if !staticExe {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Start-Process target"))
		return out, true
	}
	if strings.HasPrefix(strings.TrimSpace(foldedExe), "-") {
		return nil, false
	}
	if len(positionals) > 0 {
		rawArgParts = append(rawArgParts, strings.Join(positionals, " "))
	}
	var argItems []string
	hasDynamicArg := false
	for _, rawPart := range rawArgParts {
		unwrapped := unwrapPowerShellArrayExpr(rawPart)
		for _, itemExpr := range splitPowerShellTopLevelCommas(unwrapped) {
			if itemExpr == "" {
				continue
			}
			if foldedArg, staticArg := foldPowerShellStringExpr(itemExpr); staticArg {
				if foldedArg != "" {
					argItems = append(argItems, foldedArg)
				}
			} else {
				hasDynamicArg = true
			}
		}
	}
	if hasDynamicArg && (windowsStructuredLauncherKindForExe(foldedExe) != winStructuredLauncherNone ||
		windowsWrapperKindForExe(foldedExe) != winWrapperNone ||
		isWindowsIndirectLauncher(foldedExe)) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Start-Process argument for indirect launcher"))
	}
	if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(foldedExe, argItems, nil, depth+1, allowTailFallback); handled {
		out = append(out, subCands...)
		return out, true
	}
	return nil, false
}

func isWindowsPowerShellInvokeItemCmdlet(raw string) bool {
	low := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(raw))))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 {
		if low[:idx] != "microsoft.powershell.management" {
			return false
		}
		low = low[idx+1:]
	}
	return low == "ii" || low == "invoke-item"
}

func analyzePowerShellInvokeItemRaw(rawSegment string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	head, rest := stripPowerShellRawCmdHead(rawSegment)
	if !isWindowsPowerShellInvokeItemCmdlet(head) {
		return nil, false
	}
	toks := tokenizePowerShellRawArgs(rest)
	if len(toks) == 0 {
		return nil, false
	}
	if hasPowerShellSplatToken(toks) {
		out := windowsDesktopCandidatesFromResolvedPath(head, true)
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Invoke-Item splatting target"))
		return out, true
	}
	var targetExpr string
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
			case isUnambiguousOptionPrefix(lowFlag, "path", 2),
				lowFlag == "lp",
				isUnambiguousOptionPrefix(lowFlag, "literalpath", 3):
				if hasColon {
					targetExpr = inlineVal
				} else if i+1 < len(toks) {
					i++
					targetExpr = toks[i]
				}
			case isUnambiguousOptionPrefix(lowFlag, "filter", 2),
				isUnambiguousOptionPrefix(lowFlag, "include", 2),
				isUnambiguousOptionPrefix(lowFlag, "exclude", 2),
				lowFlag == "ea", isUnambiguousOptionPrefix(lowFlag, "erroraction", 6),
				lowFlag == "wa", isUnambiguousOptionPrefix(lowFlag, "warningaction", 8):
				if !hasColon && i+1 < len(toks) {
					i++
				}
			}
			continue
		}
		if targetExpr == "" {
			targetExpr = tok
		}
	}
	if strings.TrimSpace(targetExpr) == "" {
		return nil, false
	}
	out := windowsDesktopCandidatesFromResolvedPath(head, true)
	for _, itemExpr := range splitPowerShellTopLevelCommas(unwrapPowerShellArrayExpr(targetExpr)) {
		if itemExpr == "" {
			continue
		}
		folded, static := foldPowerShellStringExpr(itemExpr)
		if !static {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Invoke-Item target"))
			continue
		}
		if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(folded, nil, nil, depth+1, allowTailFallback); handled {
			out = append(out, subCands...)
		} else {
			out = append(out, windowsDesktopCandidatesFromString(folded, true)...)
		}
	}
	return out, true
}

func findPowerShellDotNetProcessCall(raw string) (methodRest string, isStaticStart bool, ok bool) {
	if !strings.Contains(raw, "::") {
		return "", false, false
	}
	s := normalizePowerShellCommandText(raw)
	low := asciiLowerString(s)
	searchFrom := 0
	for searchFrom < len(low) {
		idx := strings.Index(low[searchFrom:], "::")
		if idx < 0 {
			return "", false, false
		}
		colonPos := searchFrom + idx
		searchFrom = colonPos + 2
		// Walk backward from `::` skipping spaces to find `]`.
		rb := colonPos - 1
		for rb >= 0 && (s[rb] == ' ' || s[rb] == '\t') {
			rb--
		}
		if rb <= 0 || s[rb] != ']' {
			continue
		}
		lb := strings.LastIndexByte(s[:rb], '[')
		if lb < 0 {
			continue
		}
		typeName := strings.TrimSpace(asciiLowerString(s[lb+1 : rb]))
		if typeName != "system.diagnostics.process" && typeName != "diagnostics.process" && typeName != "process" {
			continue
		}
		after := strings.TrimSpace(s[colonPos+2:])
		afterLow := asciiLowerString(after)
		if strings.HasPrefix(afterLow, "start") {
			rem := strings.TrimSpace(after[5:])
			if strings.HasPrefix(rem, "(") {
				return rem, true, true
			}
		}
		if strings.HasPrefix(after, "(") || strings.HasPrefix(after, "$") {
			return after, false, true
		}
	}
	return "", false, false
}

func hasPowerShellDotNetProcessStart(raw string) bool {
	_, _, ok := findPowerShellDotNetProcessCall(raw)
	return ok
}

func analyzePowerShellDotNetProcessStart(raw string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	methodRest, isStaticStart, ok := findPowerShellDotNetProcessCall(raw)
	if !ok {
		return nil, false
	}
	if !isStaticStart {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic .NET Process static method invocation")}, true
	}
	closeIdx := findBalancedPowerShellClose(methodRest, 0, '(', ')')
	if closeIdx <= 0 {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("unbalanced .NET Process::Start arguments")}, true
	}
	argExprs := splitPowerShellTopLevelCommas(methodRest[1:closeIdx])
	if len(argExprs) == 0 {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("empty .NET Process::Start invocation")}, true
	}
	foldedExe, staticExe := foldPowerShellStringExpr(argExprs[0])
	if !staticExe {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic .NET Process::Start target")}, true
	}
	var argItems []string
	var out []*permission.Desktop
	if len(argExprs) >= 2 {
		foldedArg, staticArg := foldPowerShellStringExpr(argExprs[1])
		if staticArg {
			if foldedArg != "" {
				argItems = append(argItems, foldedArg)
			}
		} else if windowsStructuredLauncherKindForExe(foldedExe) != winStructuredLauncherNone ||
			windowsWrapperKindForExe(foldedExe) != winWrapperNone ||
			isWindowsIndirectLauncher(foldedExe) {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic .NET Process::Start arguments for indirect launcher"))
		}
	}
	if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(foldedExe, argItems, nil, depth+1, allowTailFallback); handled {
		out = append(out, subCands...)
	} else {
		out = append(out, windowsDesktopCandidatesFromString(foldedExe, true)...)
	}
	return out, true
}

func isWindowsPowerShellCimWmiCmdlet(raw string) bool {
	low := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(raw))))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 {
		prefix := low[:idx]
		if prefix != "cimcmdlets" && prefix != "microsoft.powershell.management" {
			return false
		}
		low = low[idx+1:]
	}
	switch low {
	case "invoke-cimmethod", "icim", "invoke-wmimethod", "iwmi":
		return true
	default:
		return false
	}
}

func hasPowerShellWmiClassCreate(raw string) bool {
	if !strings.ContainsRune(raw, '[') || !strings.ContainsRune(raw, '.') {
		return false
	}
	low := asciiLowerString(normalizePowerShellCommandText(raw))
	return strings.Contains(low, "[wmiclass]") && strings.Contains(low, ".create(")
}

func extractPowerShellHashtableCommandLineExpr(htRaw string) (string, bool) {
	s := strings.TrimSpace(htRaw)
	if !strings.HasPrefix(s, "@{") || !isBalancedPowerShellOuterPair(s[1:], '{', '}') {
		return "", false
	}
	inner := strings.TrimSpace(s[2 : len(s)-1])
	// Split top-level `;` or `\n` entries inside @{ ... }.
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
		if key == "commandline" {
			return strings.TrimSpace(v), true
		}
	}
	return "", false
}

func analyzePowerShellWmiClassCreateRaw(raw string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	s := normalizePowerShellCommandText(raw)
	low := asciiLowerString(s)
	if !strings.Contains(low, "[wmiclass]") {
		return nil, false
	}
	createIdx := strings.Index(low, ".create(")
	if createIdx < 0 {
		return nil, false
	}
	openIdx := createIdx + len(".create")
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

func analyzePowerShellCimWmiRaw(rawSegment string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if hasPowerShellWmiClassCreate(rawSegment) {
		return analyzePowerShellWmiClassCreateRaw(rawSegment, depth, allowTailFallback)
	}
	head, rest := stripPowerShellRawCmdHead(rawSegment)
	if !isWindowsPowerShellCimWmiCmdlet(head) {
		return nil, false
	}
	toks := tokenizePowerShellRawArgs(rest)
	if len(toks) == 0 {
		return nil, false
	}
	if hasPowerShellSplatToken(toks) {
		out := windowsDesktopCandidatesFromResolvedPath(head, true)
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell CIM/WMI splatting target"))
		return out, true
	}
	var (
		classExpr     string
		methodExpr    string
		argsExpr      string
		hasInputObj   bool
		positionals   []string
		isWmiCmdlet   = strings.Contains(asciiLowerString(head), "wmi")
		sawMethodFlag bool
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
			case isUnambiguousOptionPrefix(lowFlag, "classname", 2),
				lowFlag == "class",
				isUnambiguousOptionPrefix(lowFlag, "path", 2):
				classExpr = consumeVal()
			case isUnambiguousOptionPrefix(lowFlag, "inputobject", 2),
				isUnambiguousOptionPrefix(lowFlag, "query", 1):
				_ = consumeVal()
				hasInputObj = true
			case isUnambiguousOptionPrefix(lowFlag, "methodname", 1),
				isUnambiguousOptionPrefix(lowFlag, "name", 2):
				methodExpr = consumeVal()
				sawMethodFlag = true
			case isUnambiguousOptionPrefix(lowFlag, "arguments", 1),
				isUnambiguousOptionPrefix(lowFlag, "argumentlist", 1):
				argsExpr = consumeVal()
			case isUnambiguousOptionPrefix(lowFlag, "namespace", 2),
				isUnambiguousOptionPrefix(lowFlag, "computername", 2),
				isUnambiguousOptionPrefix(lowFlag, "cimsession", 2),
				lowFlag == "ea", isUnambiguousOptionPrefix(lowFlag, "erroraction", 6),
				lowFlag == "wa", isUnambiguousOptionPrefix(lowFlag, "warningaction", 8):
				_ = consumeVal()
			}
			continue
		}
		positionals = append(positionals, tok)
	}
	posIdx := 0
	if classExpr == "" && !hasInputObj && posIdx < len(positionals) {
		classExpr = positionals[posIdx]
		posIdx++
	}
	if !sawMethodFlag && methodExpr == "" && posIdx < len(positionals) {
		methodExpr = positionals[posIdx]
		posIdx++
	}
	if argsExpr == "" && posIdx < len(positionals) {
		argsExpr = positionals[posIdx]
	}

	out := windowsDesktopCandidatesFromResolvedPath(head, true)
	methodFolded, methodStatic := foldPowerShellStringExpr(methodExpr)
	if methodExpr != "" && !methodStatic {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell CIM/WMI method name"))
		return out, true
	}
	classFolded, classStatic := foldPowerShellStringExpr(classExpr)
	if classExpr != "" && !classStatic {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell CIM/WMI class name"))
		return out, true
	}
	isCreate := strings.EqualFold(strings.TrimSpace(methodFolded), "create")
	isWin32Proc := strings.Contains(asciiLowerString(classFolded), "win32_process")
	if !isCreate || (!isWin32Proc && !hasInputObj) {
		return out, true
	}
	if strings.TrimSpace(argsExpr) == "" {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell CIM/WMI Win32_Process Create arguments"))
		return out, true
	}
	var cmdLineExpr string
	if strings.HasPrefix(strings.TrimSpace(argsExpr), "@{") {
		valExpr, found := extractPowerShellHashtableCommandLineExpr(argsExpr)
		if !found {
			out = append(out, windowsFailClosedBlockedAppDesktop("unresolved PowerShell CIM Win32_Process Create Arguments"))
			return out, true
		}
		cmdLineExpr = valExpr
	} else if isWmiCmdlet {
		items := splitPowerShellTopLevelCommas(unwrapPowerShellArrayExpr(argsExpr))
		if len(items) == 0 {
			out = append(out, windowsFailClosedBlockedAppDesktop("unresolved PowerShell WMI Win32_Process Create ArgumentList"))
			return out, true
		}
		cmdLineExpr = items[0]
	} else {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell CIM Win32_Process Create Arguments"))
		return out, true
	}
	foldedCmd, staticCmd := foldPowerShellStringExpr(cmdLineExpr)
	if !staticCmd {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell CIM/WMI Win32_Process CommandLine"))
		return out, true
	}
	out = append(out, extractWindowsCommandArgCandidatesWithFallback(foldedCmd, true, depth+1, allowTailFallback)...)
	return out, true
}

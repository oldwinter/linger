package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

type psDotMethodCall struct {
	dotPos    int
	openParen int
	nextFrom  int
	nameLow   string
}

type psDotMethodIndex struct {
	calls        []psDotMethodCall
	byName       map[string][]int
	hasDynMember bool
}

// indexPowerShellDotMethodCalls scans normalized PowerShell text in a single
// O(N) pass (respecting single/double quotes and backtick escapes) and records
// every unquoted `.method(` call plus whether any dynamic `.($m)` / `.$m`
// member access occurred, eliminating O(N^2)/O(N^3) rescans.
func indexPowerShellDotMethodCalls(s string) psDotMethodIndex {
	var idx psDotMethodIndex
	if !strings.ContainsRune(s, '.') {
		return idx
	}
	inQuote := byte(0)
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < len(s) {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < len(s) && s[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		if ch != '.' {
			continue
		}
		nameLow, nextPos, _, isDyn, parsed := readPowerShellMemberName(s, i+1)
		if !parsed {
			continue
		}
		after := skipASCIIHorizSpace(s, nextPos)
		if isDyn {
			prev := skipASCIIHorizSpaceBack(s, i-1)
			if prev >= 0 && (isASCIIIdentChar(s[prev]) || s[prev] == ')' || s[prev] == ']' || s[prev] == '\'' || s[prev] == '"' || s[prev] == '}') {
				if (after < len(s) && s[after] == '(') || s[skipASCIIHorizSpace(s, i+1)] == '$' {
					idx.hasDynMember = true
				}
			}
			continue
		}
		if after < len(s) && s[after] == '(' {
			if idx.byName == nil {
				idx.byName = make(map[string][]int, 8)
			}
			pos := len(idx.calls)
			idx.calls = append(idx.calls, psDotMethodCall{
				dotPos:    i,
				openParen: after,
				nextFrom:  nextPos,
				nameLow:   nameLow,
			})
			idx.byName[nameLow] = append(idx.byName[nameLow], pos)
		}
	}
	return idx
}

func (idx *psDotMethodIndex) hasMethodAfter(nameLow string, minPos int) bool {
	if idx == nil || len(idx.byName) == 0 {
		return false
	}
	for _, ci := range idx.byName[nameLow] {
		if idx.calls[ci].dotPos >= minPos {
			return true
		}
	}
	return false
}

// analyzePowerShellDotExecMethodsIndexed inspects PowerShell dynamic dot
// methods (`InvokeScript`, `NewScriptBlock`, `ExpandString`, `CreatePipeline`,
// `AddScript`, `AddCommand` + `.AddArgument` chains, and `StartInfo`) in O(N)
// total time using a pre-built psDotMethodIndex and O(N) paren match table.
func analyzePowerShellDotExecMethodsIndexed(s, low string, idx *psDotMethodIndex, parenMatches []int, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	var out []*permission.Desktop
	handled := false
	hasCloseParen := strings.IndexByte(s, ')') >= 0
	lookupClose := func(openParen int) int {
		if !hasCloseParen {
			return -1
		}
		if openParen >= 0 && openParen < len(parenMatches) {
			return parenMatches[openParen]
		}
		return findBalancedPowerShellClose(s, openParen, '(', ')')
	}

	// 1. $ExecutionContext.InvokeCommand.{InvokeScript,NewScriptBlock,ExpandString}
	for _, meth := range []string{"invokescript", "newscriptblock", "expandstring"} {
		for _, ci := range idx.byName[meth] {
			call := idx.calls[ci]
			handled = true
			closeIdx := lookupClose(call.openParen)
			if closeIdx <= call.openParen {
				out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell InvokeCommand."+meth+" call"))
				break
			}
			args := splitPowerShellTopLevelCommas(s[call.openParen+1 : closeIdx])
			if len(args) != 1 {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell InvokeCommand."+meth+" multi-arg call"))
				continue
			}
			out = append(out, analyzePowerShellExecCallArgs(args[0], true, depth, allowTailFallback)...)
		}
	}
	if !handled && strings.Contains(low, "invokecommand") && strings.Contains(low, "executioncontext") {
		handled = true
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell ExecutionContext.InvokeCommand access"))
	}

	// 2. Runspace .CreatePipeline(...) / .CreateNestedPipeline(...)
	for _, meth := range []string{"createpipeline", "createnestedpipeline"} {
		for _, ci := range idx.byName[meth] {
			call := idx.calls[ci]
			handled = true
			closeIdx := lookupClose(call.openParen)
			if closeIdx <= call.openParen {
				out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell "+meth+" call"))
				break
			}
			inner := strings.TrimSpace(s[call.openParen+1 : closeIdx])
			if inner == "" {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell runspace "+meth+" invocation"))
				continue
			}
			args := splitPowerShellTopLevelCommas(inner)
			if len(args) > 0 {
				out = append(out, analyzePowerShellExecCallArgs(args[0], true, depth, allowTailFallback)...)
			} else {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell runspace "+meth+" invocation"))
			}
		}
	}

	// 3. [PowerShell]::Create().AddScript(...)
	for _, ci := range idx.byName["addscript"] {
		call := idx.calls[ci]
		handled = true
		closeIdx := lookupClose(call.openParen)
		if closeIdx <= call.openParen {
			out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell addscript call"))
			break
		}
		args := splitPowerShellTopLevelCommas(s[call.openParen+1 : closeIdx])
		if len(args) == 0 {
			out = append(out, windowsFailClosedBlockedAppDesktop("empty PowerShell addscript call"))
			continue
		}
		folded, static := foldPowerShellStringExpr(args[0])
		if !static {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell addscript argument"))
			continue
		}
		out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(folded, depth+1, allowTailFallback)...)
	}

	// 4. [PowerShell]::Create().AddCommand(...).AddArgument(...) in linear O(N)
	// time with O(1) paren lookup, fast-path plain command candidates, and a
	// bounded nested-wrapper unpack budget.
	addCmdIdxs := idx.byName["addcommand"]
	var seenAddCmd map[string]struct{}
	if len(addCmdIdxs) > 8 {
		seenAddCmd = make(map[string]struct{}, min(len(addCmdIdxs), 64))
	}
	nestedUnpackBudget := 64
	for _, ci := range addCmdIdxs {
		call := idx.calls[ci]
		handled = true
		closeIdx := lookupClose(call.openParen)
		if closeIdx <= call.openParen {
			out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced PowerShell addcommand call"))
			break
		}
		innerArg := strings.TrimSpace(s[call.openParen+1 : closeIdx])
		if innerArg == "" {
			out = append(out, windowsFailClosedBlockedAppDesktop("empty PowerShell addcommand call"))
			continue
		}
		var firstArg string
		if strings.IndexByte(innerArg, ',') < 0 {
			firstArg = innerArg
		} else {
			args := splitPowerShellTopLevelCommas(innerArg)
			if len(args) == 0 {
				out = append(out, windowsFailClosedBlockedAppDesktop("empty PowerShell addcommand call"))
				continue
			}
			firstArg = args[0]
		}
		var (
			folded string
			static bool
		)
		if len(firstArg) >= 2 && firstArg[0] == '\'' && firstArg[len(firstArg)-1] == '\'' && strings.IndexByte(firstArg[1:len(firstArg)-1], '\'') < 0 {
			folded, static = firstArg[1:len(firstArg)-1], true
		} else {
			folded, static = foldPowerShellStringExpr(firstArg)
		}
		if !static {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell addcommand argument"))
			continue
		}
		var cmdArgs []string
		hasDynArg := false
		for j := ci + 1; j < len(idx.calls); j++ {
			nextCall := idx.calls[j]
			if nextCall.dotPos <= closeIdx {
				continue
			}
			if nextCall.nameLow == "addcommand" || nextCall.nameLow == "addscript" || nextCall.nameLow == "invoke" || nextCall.nameLow == "begininvoke" {
				break
			}
			if nextCall.nameLow != "addargument" {
				continue
			}
			aClose := lookupClose(nextCall.openParen)
			if aClose <= nextCall.openParen {
				hasDynArg = true
				break
			}
			if aFold, aStatic := foldPowerShellStringExpr(s[nextCall.openParen+1 : aClose]); aStatic {
				cmdArgs = append(cmdArgs, aFold)
			} else {
				hasDynArg = true
			}
		}
		isComplexTarget := isPowerShellAddCommandComplexTarget(folded)
		if hasDynArg && isComplexTarget {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell AddCommand argument"))
		}
		if seenAddCmd != nil {
			key := folded
			if len(cmdArgs) > 0 {
				key = folded + "\x00" + strings.Join(cmdArgs, "\x00")
			}
			if _, dup := seenAddCmd[key]; dup {
				continue
			}
			seenAddCmd[key] = struct{}{}
		}
		if !isComplexTarget {
			out = append(out, windowsDesktopCandidatesFromResolvedPath(folded, true)...)
			for _, a := range cmdArgs {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(a, true)...)
			}
			continue
		}
		nestedUnpackBudget--
		if nestedUnpackBudget < 0 {
			out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell AddCommand nested launcher chain exceeded budget"))
			break
		}
		if subCands, subHandled := analyzeWindowsUnwrappedTargetWithFallback(folded, cmdArgs, nil, depth+1, allowTailFallback); subHandled {
			out = append(out, subCands...)
		} else {
			out = append(out, windowsDesktopCandidatesFromString(folded, true)...)
		}
	}

	// 5. ProcessStartInfo `.StartInfo.FileName = <expr>`
	if siIdx := strings.Index(low, ".startinfo"); siIdx >= 0 {
		handled = true
		rem := s[siIdx+len(".startinfo"):]
		if eqIdx := strings.IndexByte(rem, '='); eqIdx >= 0 {
			rhs := strings.TrimSpace(rem[eqIdx+1:])
			if folded, static := foldPowerShellStringExpr(rhs); static {
				out = append(out, windowsDesktopCandidatesFromString(folded, true)...)
			} else {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Process StartInfo assignment"))
			}
		} else {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell Process StartInfo access"))
		}
	}

	if idx.hasDynMember {
		handled = true
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell dot member invocation"))
	}
	return out, handled
}

func isPowerShellVisualBasicInteractionType(typeLow string) bool {
	switch typeLow {
	case "microsoft.visualbasic.interaction", "visualbasic.interaction", "interaction":
		return true
	default:
		return false
	}
}

func isPowerShellCodeDomOrCompilerType(typeLow string) bool {
	switch typeLow {
	case "microsoft.csharp.csharpcodeprovider", "csharp.csharpcodeprovider", "csharpcodeprovider",
		"microsoft.visualbasic.vbcodeprovider", "visualbasic.vbcodeprovider", "vbcodeprovider",
		"system.codedom.compiler.codedomprovider", "codedom.compiler.codedomprovider", "codedomprovider":
		return true
	default:
		return false
	}
}

func isPowerShellDangerousAddTypeAssembly(asmLow string) bool {
	switch asmLow {
	case "microsoft.visualbasic", "system.management.automation", "microsoft.csharp", "system.codedom":
		return true
	default:
		return strings.HasPrefix(asmLow, "microsoft.visualbasic,") ||
			strings.HasPrefix(asmLow, "system.management.automation,")
	}
}

// analyzePowerShellExtraDotNet3453 catches RunspaceFactory, CodeDom dynamic
// compilation, and extended .NET reflection helpers (`GetTypeInfo`,
// `DeclaredMethods`, `GetDeclaredMethod`, `RuntimeReflectionExtensions`,
// `IntrospectionExtensions`, `GetRuntimeMethod`, `GetRuntimeMethods`,
// `CreateDelegate`).
func analyzePowerShellExtraDotNet3453(low string) ([]*permission.Desktop, bool) {
	for _, marker := range []string{
		"runspacefactory",
		"createrunspace",
		"csharpcodeprovider",
		"vbcodeprovider",
		"codedomprovider",
		"compileassemblyfromsource",
		"compileassemblyfromfile",
		"compileassemblyfromdom",
		"runtimereflectionextensions",
		"introspectionextensions",
		"gettypeinfo",
		"declaredmethods",
		"getdeclaredmethod",
		"declaredconstructors",
		"getruntimemethod",
		"createdelegate",
		"parseinput",
		"parsefile",
		"getscriptblock",
		"microsoft.management.infrastructure.cimsession",
		"[cimsession]",
		"cimmethodparameter",
	} {
		if strings.Contains(low, marker) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("PowerShell .NET runspace/CodeDom/reflection primitive " + marker)}, true
		}
	}
	return nil, false
}

func isWindowsPowerShellProviderItemCmdlet(raw string) bool {
	low := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(raw))))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 {
		if low[:idx] != "microsoft.powershell.management" {
			return false
		}
		low = low[idx+1:]
	}
	switch low {
	case "new-item", "ni",
		"set-item", "si",
		"copy-item", "cpi", "cp", "copy",
		"move-item", "mi", "mv", "move",
		"set-content", "sc":
		return true
	default:
		return false
	}
}

func classifyPowerShellProviderDrive(raw string) string {
	s := strings.TrimSpace(raw)
	if folded, static := foldPowerShellStringExpr(s); static {
		s = folded
	}
	low := asciiLowerString(strings.TrimSpace(unwrapMatchingQuotes(s)))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 && strings.Contains(low[:idx], "microsoft.powershell.core") {
		low = low[idx+1:]
	}
	switch {
	case strings.HasPrefix(low, "alias:"):
		return "alias"
	case strings.HasPrefix(low, "function:"):
		return "function"
	case strings.HasPrefix(low, "variable:"):
		return "variable"
	default:
		return ""
	}
}

// analyzePowerShellProviderItemRaw intercepts PSProvider mutations via
// `New-Item`, `Set-Item`, `Copy-Item`, `Move-Item`, and `Set-Content`
// targeting `Alias:`, `Function:`, or `Variable:` drives while leaving
// normal filesystem item commands untouched.
func analyzePowerShellProviderItemRaw(rawSegment string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	head, rest := stripPowerShellRawCmdHead(rawSegment)
	if !isWindowsPowerShellProviderItemCmdlet(head) {
		return nil, false
	}
	toks := tokenizePowerShellRawArgs(rest)
	if len(toks) == 0 {
		return nil, false
	}
	var (
		providerDrive  string
		valExpr        string
		itemTypeExpr   string
		hasDynamicPath bool
		positionals    []string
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
			case isUnambiguousOptionPrefix(lowFlag, "path", 1),
				isUnambiguousOptionPrefix(lowFlag, "literalpath", 2),
				isUnambiguousOptionPrefix(lowFlag, "destination", 1):
				v := consumeVal()
				if d := classifyPowerShellProviderDrive(v); d != "" {
					providerDrive = d
				} else if _, static := foldPowerShellStringExpr(v); !static {
					hasDynamicPath = true
				}
			case isUnambiguousOptionPrefix(lowFlag, "value", 1):
				valExpr = consumeVal()
			case isUnambiguousOptionPrefix(lowFlag, "itemtype", 1):
				itemTypeExpr = consumeVal()
			case isUnambiguousOptionPrefix(lowFlag, "name", 1),
				isUnambiguousOptionPrefix(lowFlag, "filter", 2),
				isUnambiguousOptionPrefix(lowFlag, "include", 2),
				isUnambiguousOptionPrefix(lowFlag, "exclude", 2),
				isUnambiguousOptionPrefix(lowFlag, "credential", 2),
				lowFlag == "ea", isUnambiguousOptionPrefix(lowFlag, "erroraction", 6),
				lowFlag == "wa", isUnambiguousOptionPrefix(lowFlag, "warningaction", 8):
				_ = consumeVal()
			}
			continue
		}
		if d := classifyPowerShellProviderDrive(tok); d != "" {
			providerDrive = d
		} else if len(positionals) == 0 {
			if _, static := foldPowerShellStringExpr(tok); !static {
				hasDynamicPath = true
			}
		}
		positionals = append(positionals, tok)
	}
	headLow := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(head))))
	if idx := strings.LastIndexByte(headLow, '\\'); idx >= 0 {
		headLow = headLow[idx+1:]
	}
	isSetOrNewItem := headLow == "new-item" || headLow == "ni" || headLow == "set-item" || headLow == "si"
	if providerDrive == "" {
		hasScriptBlockVal := strings.HasPrefix(strings.TrimSpace(valExpr), "{")
		if !hasScriptBlockVal {
			for _, pos := range positionals[min(1, len(positionals)):] {
				if strings.HasPrefix(strings.TrimSpace(pos), "{") {
					hasScriptBlockVal = true
					break
				}
			}
		}
		if hasScriptBlockVal || hasPowerShellSplatToken(toks) {
			out := windowsDesktopCandidatesFromResolvedPath(head, true)
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell PSProvider item mutation"))
			return out, true
		}
		if isSetOrNewItem && hasDynamicPath {
			safeFileOnly := false
			if itemTypeExpr != "" {
				if foldedType, staticType := foldPowerShellStringExpr(itemTypeExpr); staticType && isPowerShellSafeStaticFileItemType(foldedType) {
					if valExpr == "" {
						safeFileOnly = true
					} else if foldedVal, staticVal := foldPowerShellStringExpr(valExpr); staticVal && !isPowerShellDangerousAliasTarget(foldedVal) {
						safeFileOnly = true
					}
				}
			}
			if !safeFileOnly {
				out := windowsDesktopCandidatesFromResolvedPath(head, true)
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell PSProvider item path"))
				return out, true
			}
		}
		return nil, false
	}
	out := windowsDesktopCandidatesFromResolvedPath(head, true)
	if hasPowerShellSplatToken(toks) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell PSProvider splatting mutation"))
		return out, true
	}
	isCopyOrMove := headLow == "copy-item" || headLow == "cpi" || headLow == "cp" || headLow == "copy" ||
		headLow == "move-item" || headLow == "mi" || headLow == "mv" || headLow == "move"
	if isCopyOrMove || providerDrive == "variable" {
		out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell "+providerDrive+": PSProvider mutation"))
		return out, true
	}
	if valExpr == "" && len(positionals) >= 2 {
		valExpr = positionals[1]
	}
	if strings.TrimSpace(valExpr) == "" {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell "+providerDrive+": PSProvider target"))
		return out, true
	}
	if providerDrive == "alias" {
		folded, static := foldPowerShellStringExpr(valExpr)
		if !static || isPowerShellDangerousAliasTarget(folded) {
			out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell Alias: provider binding to execution cmdlet or dynamic target"))
			return out, true
		}
		out = append(out, windowsDesktopCandidatesFromString(folded, true)...)
		return out, true
	}
	// Function: provider mutation.
	trimmedVal := strings.TrimSpace(valExpr)
	if strings.HasPrefix(trimmedVal, "{") && isBalancedPowerShellOuterPair(trimmedVal, '{', '}') {
		inner := strings.TrimSpace(trimmedVal[1 : len(trimmedVal)-1])
		if inner != "" {
			if blockCands, handled := resolveStructuredWindowsShellStringWithFallback(inner, winShellDialectPowerShell, depth+1, allowTailFallback); handled {
				out = append(out, blockCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(inner, true, 0, allowTailFallback)...)
			}
		}
	}
	out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell Function: provider dynamic execution definition"))
	return out, true
}

func isWindowsMshtaLauncher(exe string) bool {
	return normalizeWindowsLauncherBase(exe) == "mshta"
}

// foldVBScriptStringConcat evaluates VBScript string concatenation expressions
// using `&` or `+` (e.g. `"1Pass"&"word"` -> `"1Password"`, handling doubled
// `""` quotes inside VBScript strings).
func foldVBScriptStringConcat(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	var b strings.Builder
	i := 0
	n := len(s)
	terms := 0
	for i < n {
		for i < n && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i >= n {
			break
		}
		if terms > 0 {
			if s[i] != '&' && s[i] != '+' {
				return "", false
			}
			i++
			for i < n && (s[i] == ' ' || s[i] == '\t') {
				i++
			}
			if i >= n {
				return "", false
			}
		}
		if s[i] != '"' && s[i] != '\'' {
			return "", false
		}
		q := s[i]
		i++
		closed := false
		for i < n {
			if s[i] == q {
				if i+1 < n && s[i+1] == q {
					b.WriteByte(q)
					i += 2
					continue
				}
				closed = true
				i++
				break
			}
			b.WriteByte(s[i])
			i++
		}
		if !closed {
			return "", false
		}
		terms++
	}
	if terms == 0 {
		return "", false
	}
	return b.String(), true
}

func analyzeWindowsMshtaScriptPayload(script string, depth int, allowTailFallback bool) []*permission.Desktop {
	trimmed := strings.TrimSpace(script)
	low := asciiLowerString(trimmed)
	var out []*permission.Desktop
	for _, marker := range []string{
		"wscript.shell", "shell.application", "createobject", "getobject",
		"activexobject", "executeglobal", "execute(", "eval(", ".run(", ".exec(",
		".shellexecute(", "<script", "vbscript:", "javascript:",
	} {
		if strings.Contains(low, marker) {
			out = append(out, windowsFailClosedBlockedAppDesktop("Windows mshta inline script execution primitive"))
			break
		}
	}
	var parenMatches []int
	if strings.ContainsRune(trimmed, '(') {
		parenMatches = computeSimpleParenMatches(trimmed)
	}
	for _, meth := range []string{".run", ".exec", ".shellexecute"} {
		for pos := 0; pos < len(low); {
			idx := strings.Index(low[pos:], meth)
			if idx < 0 {
				break
			}
			after := skipASCIIHorizSpace(trimmed, pos+idx+len(meth))
			pos += idx + len(meth)
			if after >= len(trimmed) || trimmed[after] != '(' {
				continue
			}
			closeIdx := -1
			if after < len(parenMatches) {
				closeIdx = parenMatches[after]
			}
			if closeIdx <= after {
				out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced Windows mshta script call"))
				break
			}
			args := splitTopLevelCommasSimple(trimmed[after+1 : closeIdx])
			if len(args) > 0 {
				if folded, ok := foldVBScriptStringConcat(args[0]); ok {
					out = append(out, extractWindowsCommandArgCandidatesWithFallback(folded, true, depth+1, allowTailFallback)...)
				}
			}
		}
	}
	return out
}

// analyzeWindowsMshtaArgsWithFallback inspects `mshta.exe` arguments for
// quote-split executables (`1P"a"ssword`) and inline `vbscript:` /
// `jscript:` / `javascript:` / `about:` / `mshtml:` script payloads (including
// quote-broken protocol prefixes like `vb"s"cript:`).
func analyzeWindowsMshtaArgsWithFallback(args []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	var out []*permission.Desktop
	inspectScheme := func(scheme, payload string) {
		switch scheme {
		case "vbscript", "about", "mshtml":
			out = append(out, windowsFailClosedBlockedAppDesktop("Windows mshta "+scheme+": inline script execution"))
			out = append(out, analyzeWindowsMshtaScriptPayload(payload, depth, allowTailFallback)...)
		case "javascript", "jscript":
			out = append(out, windowsFailClosedBlockedAppDesktop("Windows mshta "+scheme+": inline script execution"))
			out = append(out, analyzeWindowsMshtaScriptPayload(payload, depth, allowTailFallback)...)
			out = append(out, analyzePosixNodeCode(payload)...)
		}
	}
	for i, rawArg := range args {
		trimmed := strings.TrimSpace(rawArg)
		if trimmed == "" {
			continue
		}
		if scheme, payload, ok := normalizeWindowsScriptProtocolArg(trimmed); ok {
			if i+1 < len(args) {
				payload = payload + " " + strings.Join(args[i+1:], " ")
			}
			inspectScheme(scheme, payload)
			break
		}
		unwrapped := unwrapMatchingQuotes(trimmed)
		folded := foldWindowsInlineDoubleQuotes(unwrapped)
		if scheme, payload, ok := normalizeWindowsScriptProtocolArg(folded); ok {
			if i+1 < len(args) {
				payload = payload + " " + strings.Join(args[i+1:], " ")
			}
			inspectScheme(scheme, payload)
			break
		}
		out = append(out, windowsDesktopCandidatesFromString(folded, true)...)
		if strings.ContainsAny(unwrapped, " \t") {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(folded, true, depth+1, false)...)
		}
	}
	return out, true
}

// collectNormalizedIndirectLOLBinArgCandidates inspects quote-collapsed and
// caret-unescaped argument tokens for indirect Windows LOLBins (`wmic`,
// `explorer`, `pcwrun`, `mshta`, `rundll32`, etc.) so inline quote splitting
// such as `1P"a"ssword` never shatters blocked app names.
func collectNormalizedIndirectLOLBinArgCandidates(headExe string, argv []string, quoted []bool, dialect windowsShellDialect, depth int, allowTailFallback bool) []*permission.Desktop {
	if len(argv) <= 1 {
		return nil
	}
	var out []*permission.Desktop
	normArgs := make([]string, 0, len(argv)-1)
	for i := 1; i < len(argv); i++ {
		tok := foldWindowsInlineDoubleQuotes(argv[i])
		if dialect == winShellDialectCmd {
			tok = unescapeWindowsCmdTokenCarets(tok, i < len(quoted) && quoted[i])
		}
		if tok == "" {
			continue
		}
		normArgs = append(normArgs, tok)
		out = append(out, windowsDesktopCandidatesFromString(tok, true)...)
		// Handle comma-delimited LOLBin arguments such as `explorer /root,1P"a"ssword`.
		if strings.ContainsRune(tok, ',') {
			for _, part := range strings.Split(tok, ",") {
				if p := strings.TrimSpace(part); p != "" {
					out = append(out, windowsDesktopCandidatesFromString(p, true)...)
				}
			}
		}
	}
	if isWindowsMshtaLauncher(headExe) {
		if mshtaCands, ok := analyzeWindowsMshtaArgsWithFallback(normArgs, depth+1, allowTailFallback); ok {
			out = append(out, mshtaCands...)
		}
	} else if isWindowsRundll32Launcher(headExe) {
		if r32Cands, ok := analyzeWindowsRundll32ArgsWithFallback(normArgs, depth+1, allowTailFallback); ok {
			out = append(out, r32Cands...)
		}
	}
	return out
}

// resolveStructuredWindowsLaunchPayloadCandidatesWithFallback inspects EVERY
// recognized structured launcher, wrapper, script interpreter, git, and mshta
// in launchRefs and takes the UNION of candidates. If any unrecognized indirect
// launcher is also present alongside a recognized launcher, it returns
// handled=false while still surfacing all structured candidates via the
// caller's union path.
func resolveStructuredWindowsLaunchPayloadCandidatesWithFallback(items []string, launchRefs []string, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if len(items) == 0 || len(launchRefs) == 0 {
		return nil, false
	}
	var (
		out                []*permission.Desktop
		seenStructured     [6]bool
		seenWrapper        [winWrapperCount]bool
		recognizedCount    int
		allHandled         = true
		hasUnknownIndirect bool
	)
	for _, ref := range launchRefs {
		if kind := windowsStructuredLauncherKindForExe(ref); kind != winStructuredLauncherNone {
			if seenStructured[kind] {
				continue
			}
			seenStructured[kind] = true
			recognizedCount++
			cands, ok := analyzeWindowsStructuredLauncherArgsWithFallback(kind, items, 0, allowTailFallback)
			if !ok {
				allHandled = false
			}
			out = append(out, cands...)
			continue
		}
		if wk := windowsWrapperKindForExe(ref); wk != winWrapperNone {
			if seenWrapper[wk] {
				continue
			}
			seenWrapper[wk] = true
			recognizedCount++
			cands, ok := analyzeWindowsCommandInvocationWithFallback(ref, items, nil, 0, allowTailFallback)
			if !ok {
				allHandled = false
			}
			out = append(out, cands...)
			continue
		}
		if isPosixScriptInterpreter(ref) {
			recognizedCount++
			cands, ok := analyzePosixScriptInterpreterWithFallback(ref, items, 0, allowTailFallback)
			if !ok {
				allHandled = false
			}
			out = append(out, cands...)
			continue
		}
		if isPosixExternalWrapper(ref) {
			recognizedCount++
			cands, ok := analyzePosixExternalWrapperWithFallback(ref, items, 0, allowTailFallback)
			if !ok {
				allHandled = false
			}
			out = append(out, cands...)
			continue
		}
		if isPosixGitCommand(ref) || isPosixExecTool3603(ref) {
			recognizedCount++
			cands, ok := analyzePosixExecToolWithFallback(ref, items, 0, allowTailFallback)
			if !ok {
				allHandled = false
			}
			out = append(out, cands...)
			continue
		}
		if isWindowsMshtaLauncher(ref) {
			recognizedCount++
			cands, ok := analyzeWindowsMshtaArgsWithFallback(items, 0, allowTailFallback)
			if !ok {
				allHandled = false
			}
			out = append(out, cands...)
			continue
		}
		if isWindowsRundll32Launcher(ref) {
			recognizedCount++
			cands, ok := analyzeWindowsRundll32ArgsWithFallback(items, 0, allowTailFallback)
			if !ok {
				allHandled = false
			}
			out = append(out, cands...)
			continue
		}
		if isWindowsIndirectLauncher(ref) {
			hasUnknownIndirect = true
		}
	}
	if recognizedCount == 0 {
		return nil, false
	}
	if hasUnknownIndirect || !allHandled {
		return out, false
	}
	return out, true
}

// scanFirstWindowsShellToken extracts only the first whitespace-delimited
// shell token (stripping surrounding quote characters) without scanning or
// allocating tokens for the remainder of a long command line.
func scanFirstWindowsShellToken(trimmed string) string {
	// Zero-allocation fast path when no quote appears before first whitespace.
	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			if i == 0 {
				return trimmed
			}
			return trimmed[:i]
		}
		if ch == '\'' || ch == '"' {
			goto quotedPath
		}
	}
	return trimmed

quotedPath:
	var (
		b       strings.Builder
		inQuote byte
	)
	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
		if inQuote != 0 {
			if ch == inQuote {
				inQuote = 0
			} else {
				b.WriteByte(ch)
			}
			continue
		}
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			break
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
		}
		b.WriteByte(ch)
	}
	if b.Len() == 0 {
		return trimmed
	}
	return b.String()
}

package localtools

import (
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

var windowsEmbeddedPathPattern = regexp.MustCompile(`(?i)(?:[a-z]:[\\/]|\\\\|%[a-z0-9_()]+%[\\/])[^\r\n"'&|;<>]+?\.(?:appref-ms|exe|lnk|url|com|scr|pif|bat|cmd|msi|vbs|vbe|ps1|hta|wsf|wsh|js|jse)\b`)

type windowsCmdShellState struct {
	vars            map[string]string
	mutatedSafeDirs map[string]bool
	forFChecked     bool
}

func analyzeWindowsShellSegmentWithFallback(seg windowsShellSegment, dialect windowsShellDialect, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	return analyzeWindowsShellSegmentWithState(seg, dialect, depth, allowTailFallback, nil)
}

func analyzeWindowsShellSegmentWithState(seg windowsShellSegment, dialect windowsShellDialect, depth int, allowTailFallback bool, cmdState *windowsCmdShellState) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	if dialect == winShellDialectPowerShell {
		peeled := peelOuterPowerShellGroupWrappers(normalizePowerShellCommandText(seg.rawText))
		if peeled != seg.rawText {
			if innerCands, handled := resolveStructuredWindowsShellStringWithFallback(peeled, winShellDialectPowerShell, depth+1, allowTailFallback); handled {
				return innerCands, true
			}
		}
		seg.rawText = peeled
		if inner, ok := unwrapPowerShellScriptBlock(seg.rawText); ok {
			if blockCands, handled := resolveStructuredWindowsShellStringWithFallback(inner, winShellDialectPowerShell, depth+1, false); handled {
				return blockCands, true
			}
			return extractWindowsCommandArgCandidatesPlainWithFallback(inner, true, 0, false), true
		}
	}
	if len(seg.argv) == 0 {
		if seg.rawText != "" {
			return extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback), true
		}
		return nil, true
	}
	argv := seg.argv
	quoted := seg.quoted
	var elseArgv []string
	var elseQuoted []bool
	var extraCands []*permission.Desktop
	if dialect == winShellDialectCmd {
		if cmdState == nil || !cmdState.forFChecked {
			extraCands = append(extraCands, analyzeCmdForFSubcommandsDedup(seg.rawText, depth)...)
		}
		argv, quoted = stripWindowsCmdCommandPrefixes(argv, quoted)
		argv, quoted, elseArgv, elseQuoted = splitWindowsCmdIfElseBranches(argv, quoted)
		if cmdState != nil {
			if kLow, v, ok := extractCmdSetVarBinding(argv); ok {
				if cmdState.vars == nil {
					cmdState.vars = make(map[string]string, 4)
				}
				cmdState.vars[kLow] = v
				if isKnownSafeWindowsDirEnvName(kLow) {
					if cmdState.mutatedSafeDirs == nil {
						cmdState.mutatedSafeDirs = make(map[string]bool, 2)
					}
					cmdState.mutatedSafeDirs[kLow] = true
				}
			}
		}
	} else {
		argv, quoted = stripPowerShellInvocationPrefixes(argv, quoted)
		var strippedAssign bool
		argv, quoted, strippedAssign = stripPowerShellAssignmentPrefix(argv, quoted)
		argv, quoted = stripPowerShellInvocationPrefixes(argv, quoted)
		argv, quoted = stripPowerShellStopParsingArgs(argv, quoted)
		if strippedAssign && seg.unsafeMeta && !seg.hasRedirect && !hasPowerShellProviderVarAssign(seg.rawText) {
			rhsRaw := stripPowerShellRawAssignmentPrefix(seg.rawText)
			if rhsRaw != "" && !strings.ContainsAny(rhsRaw, "$`(){}<>&|;\r\n") {
				seg.unsafeMeta = false
				seg.rawText = rhsRaw
			}
		}
	}
	if len(argv) == 0 {
		return extraCands, true
	}

	var elseCands []*permission.Desktop
	if len(elseArgv) > 0 {
		elseSeg := windowsShellSegment{
			argv:       elseArgv,
			quoted:     elseQuoted,
			rawText:    strings.Join(elseArgv, " "),
			unsafeMeta: seg.unsafeMeta,
		}
		if ec, ok := analyzeWindowsShellSegmentWithState(elseSeg, dialect, depth+1, allowTailFallback, cmdState); ok {
			elseCands = ec
		} else {
			elseCands = extractWindowsCommandArgCandidatesPlainWithFallback(elseSeg.rawText, true, 0, allowTailFallback)
		}
	}
	extraCands = append(extraCands, elseCands...)

	headExe := foldWindowsInlineDoubleQuotes(argv[0])
	if dialect == winShellDialectCmd {
		headExe = unescapeWindowsCmdTokenCarets(headExe, len(quoted) > 0 && quoted[0])
		if isDynamicWindowsCmdExecutableHead(headExe) {
			extraCands = append(extraCands, windowsFailClosedBlockedAppDesktop("dynamic cmd.exe variable executable target"))
		}
		var cVars map[string]string
		var cMut map[string]bool
		if cmdState != nil {
			cVars = cmdState.vars
			cMut = cmdState.mutatedSafeDirs
		}
		extraCands = append(extraCands, analyzeCmdIndirectLOLBinDynamicArgs(headExe, argv, quoted, cVars, cMut, depth, allowTailFallback)...)
	}

	// Decode forfiles /c hex escapes (including 0x40path -> @path) and validate
	// /p + /m expansion variables BEFORE structured parsing.
	if normalizeWindowsLauncherBase(headExe) == "forfiles" {
		out := append(windowsDesktopCandidatesFromResolvedPath(headExe, true), extraCands...)
		out = append(out, analyzeWindowsForfilesArgsWithFallback(argv[1:], depth+1, allowTailFallback)...)
		return out, true
	}

	if !seg.unsafeMeta {
		if isSafeWindowsPrintSegment(seg, dialect) {
			return append(windowsDesktopCandidatesFromResolvedPath(headExe, true), extraCands...), true
		}
		if queryCands, ok := resolveReadOnlyWindowsQueryCommandCandidates(seg.rawText); ok {
			return append(queryCands, extraCands...), true
		}
		if dialect == winShellDialectPowerShell {
			if isWindowsPowerShellIEXCmdlet(headExe) {
				if iexCands, ok := analyzePowerShellIEXRaw(seg.rawText, depth, allowTailFallback); ok {
					return append(iexCands, extraCands...), true
				}
				if expr, ok := extractWindowsPowerShellIEXArg(argv[1:]); ok {
					return append(windowsDesktopCandidatesFromResolvedPath(headExe, true), extractWindowsPowerShellCommandCandidatesWithFallback(expr, depth+1, allowTailFallback)...), true
				}
				return nil, false
			}
			if isWindowsPowerShellStartProcessCmdlet(headExe) {
				if spCands, ok := analyzePowerShellStartProcessRaw(seg.rawText, depth, allowTailFallback); ok {
					return append(spCands, extraCands...), true
				}
				if targetExe, targetArgs, ok := unwrapWindowsPowerShellStartProcess(seg.rawText, argv[1:], quotedAfter(quoted, 1)); ok {
					if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetArgs, nil, depth+1, allowTailFallback); handled {
						return append(windowsDesktopCandidatesFromResolvedPath(headExe, true), subCands...), true
					}
				}
				return nil, false
			}
			if isWindowsPowerShellInvokeItemCmdlet(headExe) {
				if iiCands, ok := analyzePowerShellInvokeItemRaw(seg.rawText, depth, allowTailFallback); ok {
					return append(iiCands, extraCands...), true
				}
			}
			if hasPowerShellDotNetProcessStart(seg.rawText) {
				if psCands, ok := analyzePowerShellDotNetProcessStart(seg.rawText, depth, allowTailFallback); ok {
					return append(psCands, extraCands...), true
				}
			}
			if isWindowsPowerShellCimWmiCmdlet(headExe) || hasPowerShellWmiClassReference(seg.rawText) {
				if cimCands, ok := analyzePowerShellCimWmiRaw(seg.rawText, seg.pipedIn, depth, allowTailFallback); ok {
					return append(cimCands, extraCands...), true
				}
			}
			if extraPS, ok := analyzePowerShellExtraPrimitivesAndSplat(headExe, argv, quoted, seg.rawText, depth, allowTailFallback); ok {
				return append(extraPS, extraCands...), true
			}
		}
		if subCands, handled := analyzeWindowsCommandInvocationWithFallback(headExe, argv[1:], quotedAfter(quoted, 1), depth+1, allowTailFallback); handled {
			return append(subCands, extraCands...), true
		}
		out := append(windowsDesktopCandidatesFromStringBounded(headExe, true), extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
		if isWindowsIndirectLauncher(headExe) || strings.ContainsRune(seg.rawText, '"') {
			out = append(out, collectNormalizedIndirectLOLBinArgCandidates(headExe, argv, quoted, dialect, depth, allowTailFallback)...)
		}
		return append(out, extraCands...), true
	}

	// Segment contains unsafe shell metacharacters: fail closed by taking the
	// UNION of generic plain extraction (at top level; nested raw substrings
	// were already plain-scanned by the enclosing segment) with structured
	// launcher/wrapper, Start-Process, iex, Invoke-Item, .NET Process::Start,
	// CIM/WMI Create, PowerShell backtick/dynamic-call/`$(...)`/condition/
	// `{...}` blocks, and cmd else/for-f branches.
	if dialect == winShellDialectCmd && isBenignCmdCaretEchoSegment(seg, headExe) {
		return append(windowsDesktopCandidatesFromResolvedPath(headExe, true), extraCands...), true
	}
	var extraPSOut []*permission.Desktop
	if dialect == winShellDialectPowerShell {
		if extraPS, ok := analyzePowerShellExtraPrimitivesAndSplat(headExe, argv, quoted, seg.rawText, depth, false); ok {
			if failClosed := firstFailClosedDesktopCandidate(extraPS); failClosed != nil {
				return []*permission.Desktop{failClosed}, true
			}
			if isPurePowerShellRunspaceChain(seg.rawText) {
				return append(extraPS, extraCands...), true
			}
			extraPSOut = extraPS
		}
	}
	out := windowsDesktopCandidatesFromStringBounded(headExe, true)
	if allowTailFallback {
		out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
	}
	out = append(out, extraCands...)
	out = append(out, extraPSOut...)
	if dialect == winShellDialectPowerShell {
		if unescapedPS := unescapePowerShellBackticks(seg.rawText); unescapedPS != seg.rawText {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(unescapedPS, true, 0, false)...)
		}
		if structPS := unescapePowerShellObfuscationBackticks(seg.rawText); structPS != seg.rawText {
			if uCands, handled := resolveStructuredWindowsShellStringWithFallback(structPS, winShellDialectPowerShell, depth+1, false); handled {
				out = append(out, uCands...)
			}
		}
		if foldedPS, ok := foldPowerShellDynamicCallOperator(seg.rawText); ok {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(foldedPS, true, 0, false)...)
			if fCands, handled := resolveStructuredWindowsShellStringWithFallback(foldedPS, winShellDialectPowerShell, depth+1, false); handled {
				out = append(out, fCands...)
			}
		} else if dynRest, isDyn := extractPowerShellDynamicCallRest(seg.rawText); isDyn {
			// Unfolded dynamic call (`& $x ...`, `$null = & $x ...`, `& ($cmd) ...`):
			// always fail closed (non-Start-Process targets like `& $x -D1Password`
			// cannot be resolved statically) AND inspect any Start-Process-shaped tail.
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell call operator target"))
			if dynRest != "" {
				restSegs := splitWindowsShellCommandSegments(dynRest, winShellDialectPowerShell)
				if len(restSegs) == 1 && len(restSegs[0].argv) > 0 {
					if targetExe, targetArgs, spOK := unwrapWindowsPowerShellStartProcess(dynRest, restSegs[0].argv, restSegs[0].quoted); spOK {
						if spCands, spHandled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetArgs, nil, depth+1, false); spHandled {
							out = append(out, spCands...)
						}
					}
				}
			}
		}
		appendPSNested := func(expr string) {
			if cands, handled := resolveStructuredWindowsShellStringWithFallback(expr, winShellDialectPowerShell, depth+1, false); handled {
				out = append(out, cands...)
				return
			}
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(expr, true, 0, false)...)
		}
		for _, block := range extractPowerShellEmbeddedScriptBlocks(seg.rawText) {
			if depth >= maxWindowsCommandInspectDepth && strings.ContainsRune(block, '{') {
				out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell scriptblock nesting exceeded inspection depth"))
				continue
			}
			appendPSNested(block)
		}
		subExprs := extractPowerShellSubexpressions(seg.rawText)
		var seenSub map[string]struct{}
		if len(subExprs) > 8 {
			seenSub = make(map[string]struct{}, min(len(subExprs), 64))
		}
		for _, subExpr := range subExprs {
			peeledSub := peelOuterPowerShellGroupWrappers(subExpr)
			if seenSub != nil {
				if _, dup := seenSub[peeledSub]; dup {
					continue
				}
				seenSub[peeledSub] = struct{}{}
			}
			if depth >= maxWindowsCommandInspectDepth && strings.Contains(peeledSub, "$(") {
				out = append(out, windowsFailClosedBlockedAppDesktop("PowerShell subexpression nesting exceeded inspection depth"))
				continue
			}
			appendPSNested(peeledSub)
		}
		for _, condExpr := range extractPowerShellConditionParens(seg.rawText) {
			appendPSNested(condExpr)
		}
		for _, parenExpr := range extractPowerShellCommandParens(seg.rawText) {
			peeledP := peelOuterPowerShellGroupWrappers(parenExpr)
			if cands, handled := resolveStructuredWindowsShellStringWithFallback(peeledP, winShellDialectPowerShell, depth+1, false); handled {
				out = append(out, cands...)
			}
		}
		if isWindowsPowerShellIEXCmdlet(headExe) {
			if iexCands, ok := analyzePowerShellIEXRaw(seg.rawText, depth, false); ok {
				out = append(out, iexCands...)
			} else if expr, ok := extractWindowsPowerShellIEXArg(argv[1:]); ok {
				out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(expr, depth+1, false)...)
			}
		}
		if isWindowsPowerShellStartProcessCmdlet(headExe) {
			if spCands, ok := analyzePowerShellStartProcessRaw(seg.rawText, depth, false); ok {
				out = append(out, spCands...)
			} else if targetExe, targetArgs, ok := unwrapWindowsPowerShellStartProcess(seg.rawText, argv[1:], quotedAfter(quoted, 1)); ok {
				if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetArgs, nil, depth+1, false); handled {
					out = append(out, subCands...)
				}
			}
		}
		if isWindowsPowerShellInvokeItemCmdlet(headExe) {
			if iiCands, ok := analyzePowerShellInvokeItemRaw(seg.rawText, depth, false); ok {
				out = append(out, iiCands...)
			}
		}
		if hasPowerShellDotNetProcessStart(seg.rawText) {
			if psCands, ok := analyzePowerShellDotNetProcessStart(seg.rawText, depth, false); ok {
				out = append(out, psCands...)
			}
		}
		if isWindowsPowerShellCimWmiCmdlet(headExe) || hasPowerShellWmiClassReference(seg.rawText) {
			if cimCands, ok := analyzePowerShellCimWmiRaw(seg.rawText, seg.pipedIn, depth, false); ok {
				out = append(out, cimCands...)
			}
		}
	}
	if subCands, handled := analyzeWindowsCommandInvocationWithFallback(headExe, argv[1:], quotedAfter(quoted, 1), depth+1, allowTailFallback); handled {
		out = append(out, subCands...)
	} else if isWindowsIndirectLauncher(headExe) || strings.ContainsRune(seg.rawText, '"') {
		out = append(out, collectNormalizedIndirectLOLBinArgCandidates(headExe, argv, quoted, dialect, depth, allowTailFallback)...)
	}
	return out, true
}

func resolveReadOnlyWindowsQueryCommandCandidates(raw string) ([]*permission.Desktop, bool) {
	exes, ok := parseReadOnlyWindowsSchtasksQueryCommand(raw)
	if !ok {
		exes, ok = parseReadOnlyWindowsServiceQueryCommand(raw)
	}
	if !ok {
		return nil, false
	}
	out := make([]*permission.Desktop, 0, len(exes))
	for _, exe := range exes {
		out = append(out, windowsDesktopCandidatesFromResolvedPath(exe, true)...)
	}
	return out, true
}

func quotedAfter(quoted []bool, start int) []bool {
	if start >= len(quoted) {
		return nil
	}
	return quoted[start:]
}

func resolveStructuredWindowsShellStringWithFallback(raw string, dialect windowsShellDialect, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth || strings.TrimSpace(raw) == "" {
		return nil, false
	}
	if dialect == winShellDialectPowerShell {
		raw = peelOuterPowerShellGroupWrappers(normalizePowerShellCommandText(raw))
		if strings.TrimSpace(raw) == "" {
			return nil, false
		}
		remDepth := maxWindowsCommandInspectDepth - depth
		if strings.Count(raw, "$(") > remDepth && powerShellNonPeelableSubexprDepth(raw) > remDepth {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("PowerShell subexpression nesting exceeded inspection depth")}, true
		}
		if strings.Count(raw, "{") > remDepth && powerShellNonPeelableBraceDepth(raw) > remDepth {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("PowerShell scriptblock nesting exceeded inspection depth")}, true
		}
	}
	var rule2AltCands []*permission.Desktop
	if dialect == winShellDialectCmd {
		if alt, ok := unwrapCmdRule2Variant(raw); ok {
			if altCands, altHandled := resolveStructuredWindowsShellStringWithFallback(alt, winShellDialectCmd, depth+1, allowTailFallback); altHandled {
				rule2AltCands = append(rule2AltCands, altCands...)
			} else {
				rule2AltCands = append(rule2AltCands, extractWindowsCommandArgCandidatesPlainWithFallback(alt, true, 0, allowTailFallback)...)
			}
		}
		raw = unwrapCmdOuterCommandQuotes(raw)
		rule2AltCands = append(rule2AltCands, analyzeCmdForFSubcommandsDedup(raw, depth)...)
	}
	segs := splitWindowsShellCommandSegments(raw, dialect)
	if len(segs) == 0 || !hasStructuredOrSafeWindowsSegment(segs, dialect) {
		if len(rule2AltCands) > 0 {
			return rule2AltCands, true
		}
		return nil, false
	}
	out := rule2AltCands
	prevPipedOut := false
	var cmdState *windowsCmdShellState
	if dialect == winShellDialectCmd {
		cmdState = &windowsCmdShellState{forFChecked: true}
	}
	var seenSeg map[string]struct{}
	if len(segs) > 8 {
		seenSeg = make(map[string]struct{}, min(len(segs), 64))
	}
	for _, seg := range segs {
		curPipedIn := prevPipedOut
		prevPipedOut = seg.pipedOut
		seg.pipedIn = curPipedIn
		if seenSeg != nil && seg.rawText != "" && (cmdState == nil || len(cmdState.vars) == 0) {
			key := seg.rawText
			if curPipedIn {
				key = "|" + key
			}
			if _, dup := seenSeg[key]; dup {
				continue
			}
			seenSeg[key] = struct{}{}
		}
		if curPipedIn && isPipedStdinExecSegment(seg, dialect) {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic piped stdin shell execution"))
		}
		if dialect == winShellDialectPowerShell && curPipedIn {
			if reason, ok := isPipedPowerShellExecSink(seg); ok {
				out = append(out, windowsFailClosedBlockedAppDesktop(reason))
			}
		}
		segCands, ok := analyzeWindowsShellSegmentWithState(seg, dialect, depth, allowTailFallback, cmdState)
		if !ok {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			continue
		}
		out = append(out, segCands...)
	}
	return out, true
}

func resolveStructuredWindowsArgvSegmentsWithFallback(rest []string, quoted []bool, dialect windowsShellDialect, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth || len(rest) == 0 {
		return nil, false
	}
	if dialect == winShellDialectPowerShell {
		return resolveStructuredWindowsShellStringWithFallback(joinPowerShellCommandArgs(rest), winShellDialectPowerShell, depth, allowTailFallback)
	}
	if len(rest) == 1 {
		return resolveStructuredWindowsShellStringWithFallback(rest[0], dialect, depth, allowTailFallback)
	}
	var (
		segs      []windowsShellSegment
		curArgv   []string
		curQuoted []bool
	)
	flush := func(pipedOut bool) {
		if len(curArgv) > 0 {
			cleanArgv, cleanQuoted, hasRedir, unsafeRedir := stripBenignWindowsRedirections(curArgv, curQuoted, nil)
			unsafeClean := unsafeRedir
			for _, tok := range cleanArgv {
				if strings.ContainsAny(tok, "&|()%!^`$\r\n{}") {
					unsafeClean = true
					break
				}
			}
			segs = append(segs, windowsShellSegment{
				argv:        cleanArgv,
				quoted:      cleanQuoted,
				rawText:     strings.Join(curArgv, " "),
				pipedOut:    pipedOut,
				hasRedirect: hasRedir,
				unsafeMeta:  unsafeClean,
			})
		}
		curArgv = nil
		curQuoted = nil
	}
	for i, elem := range rest {
		trimmed := strings.TrimSpace(elem)
		switch trimmed {
		case "&&", "||", "&":
			flush(false)
			continue
		case "|":
			flush(true)
			continue
		}
		unwrapped := unwrapMatchingQuotes(trimmed)
		wasQuoted := (i < len(quoted) && quoted[i]) || unwrapped != trimmed
		if dialect == winShellDialectCmd && !wasQuoted {
			unwrapped = unwrapMatchingQuotes(unescapeWindowsCmdCarets(trimmed))
		}
		// Split unquoted tokens containing inline, leading, or trailing control
		// operators (e.g. `hi&1Password`, `a=1Pass&`, `&call`) while keeping
		// benign fd redirections (`2>&1`, `1>&2`) intact.
		if !wasQuoted && strings.ContainsAny(unwrapped, "&|") &&
			!strings.HasSuffix(unwrapped, ">&1") && !strings.HasSuffix(unwrapped, ">&2") {
			leadSep := strings.HasPrefix(unwrapped, "&") || strings.HasPrefix(unwrapped, "|")
			trailSep := strings.HasSuffix(unwrapped, "&") || strings.HasSuffix(unwrapped, "|")
			subSegs := splitWindowsShellCommandSegments(unwrapped, dialect)
			if len(subSegs) > 1 || (len(subSegs) == 1 && (leadSep || trailSep)) {
				if leadSep {
					flush(strings.HasPrefix(unwrapped, "|") && !strings.HasPrefix(unwrapped, "||"))
				}
				for sIdx, sub := range subSegs {
					curArgv = append(curArgv, sub.argv...)
					curQuoted = append(curQuoted, sub.quoted...)
					if sIdx+1 < len(subSegs) {
						flush(sub.pipedOut)
					}
				}
				if trailSep {
					flush(strings.HasSuffix(unwrapped, "|") && !strings.HasSuffix(unwrapped, "||"))
				}
				continue
			}
		}
		curArgv = append(curArgv, unwrapped)
		curQuoted = append(curQuoted, wasQuoted)
	}
	flush(false)
	if len(segs) == 0 || !hasStructuredOrSafeWindowsSegment(segs, dialect) {
		return nil, false
	}
	var out []*permission.Desktop
	var cmdState *windowsCmdShellState
	if dialect == winShellDialectCmd {
		cmdState = &windowsCmdShellState{}
	}
	prevPipedOut := false
	for _, seg := range segs {
		curPipedIn := prevPipedOut
		prevPipedOut = seg.pipedOut
		seg.pipedIn = curPipedIn
		if curPipedIn && isPipedStdinExecSegment(seg, dialect) {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic piped stdin shell execution"))
		}
		segCands, ok := analyzeWindowsShellSegmentWithState(seg, dialect, depth, allowTailFallback, cmdState)
		if !ok {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			continue
		}
		out = append(out, segCands...)
	}
	return out, true
}

func analyzeWindowsCommandInvocation(exe string, args []string, depth int) ([]*permission.Desktop, bool) {
	return analyzeWindowsCommandInvocationWithFallback(exe, args, nil, depth, true)
}

func analyzeWindowsCommandInvocationWithFallback(exe string, args []string, quoted []bool, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	var exeCands []*permission.Desktop
	// Iteratively peel flat wrapper chains (cmd /c|/r, start, conhost, pcalua)
	// in O(N) without exhausting recursion depth on 40x+ nested chains.
	const maxFlatUnwrapSteps = 256
	for step := 0; step < maxFlatUnwrapSteps; step++ {
		exeCands = append(exeCands, windowsDesktopCandidatesFromResolvedPath(exe, true)...)
		if kind := windowsStructuredLauncherKindForExe(exe); kind != winStructuredLauncherNone {
			cands, ok := analyzeWindowsStructuredLauncherArgsWithFallback(kind, args, depth, allowTailFallback)
			if !ok {
				return nil, false
			}
			return append(exeCands, cands...), true
		}
		if normalizeWindowsLauncherBase(exe) == "forfiles" {
			return append(exeCands, analyzeWindowsForfilesArgsWithFallback(args, depth+1, allowTailFallback)...), true
		}
		if isPosixScriptInterpreter(exe) {
			cands, ok := analyzePosixScriptInterpreterWithFallback(exe, args, depth, allowTailFallback)
			if !ok {
				return nil, false
			}
			return append(exeCands, cands...), true
		}
		if isPosixExternalWrapper(exe) {
			cands, ok := analyzePosixExternalWrapperWithFallback(exe, args, depth, allowTailFallback)
			if !ok {
				return nil, false
			}
			return append(exeCands, cands...), true
		}
		if isPosixGitCommand(exe) || isPosixExecTool3603(exe) {
			cands, ok := analyzePosixExecToolWithFallback(exe, args, depth, allowTailFallback)
			if !ok {
				return nil, false
			}
			return append(exeCands, cands...), true
		}
		if isWindowsMshtaLauncher(exe) {
			cands, ok := analyzeWindowsMshtaArgsWithFallback(args, depth, allowTailFallback)
			if !ok {
				return nil, false
			}
			return append(exeCands, cands...), true
		}
		if isWindowsRundll32Launcher(exe) {
			cands, ok := analyzeWindowsRundll32ArgsWithFallback(args, depth, allowTailFallback)
			if !ok {
				return nil, false
			}
			return append(exeCands, cands...), true
		}
		switch windowsWrapperKindForExe(exe) {
		case winWrapperCmd:
			rest, restQ, ok := extractWindowsCmdWrappedRestQuoted(args, quoted)
			if !ok {
				return nil, false
			}
			// Peel flat single-segment cmd /c chains iteratively when safe.
			if len(rest) == 1 {
				unwrapped := unwrapCmdOuterCommandQuotes(rest[0])
				segs := splitWindowsShellCommandSegments(unwrapped, winShellDialectCmd)
				if len(segs) == 1 && !segs[0].unsafeMeta && len(segs[0].argv) >= 2 {
					innerArgv, innerQ := stripWindowsCmdCommandPrefixes(segs[0].argv, segs[0].quoted)
					if len(innerArgv) >= 2 && isWindowsCmdLauncher(innerArgv[0]) {
						exe = innerArgv[0]
						args = innerArgv[1:]
						quoted = quotedAfter(innerQ, 1)
						continue
					}
				}
			} else if len(rest) >= 2 && isWindowsCmdLauncher(rest[0]) {
				exe = rest[0]
				args = rest[1:]
				quoted = quotedAfter(restQ, 1)
				continue
			}
			if segCands, handled := resolveStructuredWindowsArgvSegmentsWithFallback(rest, restQ, winShellDialectCmd, depth, allowTailFallback); handled {
				return append(exeCands, segCands...), true
			}
			// Preserve already-parsed `rest` tokens (such as quote-folded targets
			// unwrapped from outer `ssh ProxyCommand=cmd /c 1P"a"ssword` or
			// `tar --use-compress-program=cmd /c 1P"a"ssword`) instead of dropping
			// back to raw quote-splitting fallback.
			if len(rest) > 0 {
				var restCands []*permission.Desktop
				for i := 0; i < len(rest); i++ {
					if encCands, nextIdx, ok := extractPowerShellEncodedCommandCandidatesAt(rest, i, depth+1, allowTailFallback); ok {
						restCands = append(restCands, encCands...)
						i = nextIdx
						continue
					}
					if i == 0 {
						headTok := foldWindowsInlineDoubleQuotes(rest[i])
						restCands = append(restCands, windowsDesktopCandidatesFromString(headTok, true)...)
					}
					restCands = append(restCands, extractWindowsCommandArgCandidatesPlainWithFallback(rest[i], true, depth+1, allowTailFallback)...)
				}
				return append(exeCands, restCands...), true
			}
			return nil, false
		case winWrapperPowerShell:
			if encDecoded, encFound, encFail := extractWindowsPowerShellEncodedCommandArgs(args); encFound {
				if encFail {
					return append(exeCands, windowsFailClosedBlockedAppDesktop("undecodable PowerShell -EncodedCommand payload")), true
				}
				return append(exeCands, extractWindowsPowerShellCommandCandidatesWithFallback(encDecoded, depth+1, allowTailFallback)...), true
			}
			rest, unresolvedArgs, ok := extractWindowsPowerShellCommandRest(args)
			if unresolvedArgs {
				return append(exeCands, windowsFailClosedBlockedAppDesktop("unresolved PowerShell -CommandWithArgs reference")), true
			}
			if ok {
				if segCands, handled := resolveStructuredWindowsArgvSegmentsWithFallback(rest, nil, winShellDialectPowerShell, depth, allowTailFallback); handled {
					return append(exeCands, segCands...), true
				}
			}
			return nil, false
		case winWrapperStart:
			targetExe, targetRest, targetQ, titleOnly, ok := unwrapWindowsStartTarget(args, quoted)
			if !ok {
				return nil, false
			}
			if titleOnly {
				return exeCands, true
			}
			if strings.HasPrefix(strings.TrimSpace(unwrapMatchingQuotes(targetExe)), "-") {
				return nil, false
			}
			if windowsWrapperKindForExe(targetExe) != winWrapperNone || windowsStructuredLauncherKindForExe(targetExe) != winStructuredLauncherNone {
				exe = targetExe
				args = targetRest
				quoted = targetQ
				continue
			}
			if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetRest, targetQ, depth+1, allowTailFallback); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		case winWrapperConhost:
			targetExe, targetRest, ok := unwrapWindowsConhostTarget(args)
			if !ok {
				return nil, false
			}
			if strings.HasPrefix(strings.TrimSpace(unwrapMatchingQuotes(targetExe)), "-") {
				return nil, false
			}
			if windowsWrapperKindForExe(targetExe) != winWrapperNone || windowsStructuredLauncherKindForExe(targetExe) != winStructuredLauncherNone {
				exe = targetExe
				args = targetRest
				quoted = nil
				continue
			}
			if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetRest, nil, depth+1, allowTailFallback); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		case winWrapperWT:
			if wtCands, handled := analyzeWindowsWTArgsWithFallback(args, depth+1, allowTailFallback); handled {
				return append(exeCands, wtCands...), true
			}
			return nil, false
		case winWrapperPcalua:
			targetExe, targetArgs, ok := unwrapWindowsPcaluaTarget(args)
			if !ok {
				return nil, false
			}
			if windowsWrapperKindForExe(targetExe) != winWrapperNone || windowsStructuredLauncherKindForExe(targetExe) != winStructuredLauncherNone {
				exe = targetExe
				args = targetArgs
				quoted = nil
				continue
			}
			if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetArgs, nil, depth+1, allowTailFallback); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		case winWrapperWSL:
			targetExe, targetRest, posixCmd, ok := unwrapWindowsWSLTarget(args)
			if !ok {
				return nil, false
			}
			if posixCmd != "" {
				if subCands, handled := analyzePosixShellCommandStringWithFallback(posixCmd, depth+1, allowTailFallback); handled {
					return append(exeCands, subCands...), true
				}
				return nil, false
			}
			if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetRest, nil, depth+1, allowTailFallback); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		case winWrapperPosixShell:
			posixCmd, directExe, directRest, ok := unwrapWindowsPosixShellTarget(args)
			if !ok {
				return nil, false
			}
			if posixCmd != "" {
				if subCands, handled := analyzePosixShellCommandStringWithFallback(posixCmd, depth+1, allowTailFallback); handled {
					return append(exeCands, subCands...), true
				}
				return nil, false
			}
			if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(directExe, directRest, nil, depth+1, allowTailFallback); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		default:
			return nil, false
		}
	}
	return nil, false
}

func extractWindowsPowerShellCommandCandidatesWithFallback(raw string, depth int, allowTailFallback bool) []*permission.Desktop {
	norm := peelOuterPowerShellGroupWrappers(normalizePowerShellCommandText(raw))
	if depth > maxWindowsCommandInspectDepth {
		return extractWindowsCommandArgCandidatesPlainWithFallback(norm, true, 0, allowTailFallback)
	}
	rawTrimmed := strings.TrimSpace(norm)
	if cands, ok := resolveStructuredWindowsShellStringWithFallback(rawTrimmed, winShellDialectPowerShell, depth, allowTailFallback); ok {
		return cands
	}
	return extractWindowsCommandArgCandidatesPlainWithFallback(norm, true, depth, allowTailFallback)
}

func extractWindowsCommandArgCandidates(raw string, isIndirect bool, depth int) []*permission.Desktop {
	return extractWindowsCommandArgCandidatesWithFallback(raw, isIndirect, depth, true)
}

func extractWindowsCommandArgCandidatesWithFallback(raw string, isIndirect bool, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth {
		return extractWindowsCommandArgCandidatesPlainWithFallback(raw, isIndirect, 0, allowTailFallback)
	}
	rawTrimmed := strings.TrimSpace(raw)
	if isIndirect {
		if cands, ok := resolveStructuredWindowsShellStringWithFallback(rawTrimmed, winShellDialectCmd, depth, allowTailFallback); ok {
			return cands
		}
	}
	return extractWindowsCommandArgCandidatesPlainWithFallback(raw, isIndirect, depth, allowTailFallback)
}

func extractWindowsCommandArgCandidatesPlainWithFallback(raw string, isIndirect bool, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth {
		return nil
	}
	if !isIndirect && !strings.ContainsAny(raw, ".:/\\!~-^` \t\r\n") {
		return nil
	}
	rawTrimmed := strings.TrimSpace(raw)
	if queryCands, ok := resolveReadOnlyWindowsQueryCommandCandidates(rawTrimmed); ok {
		return queryCands
	}
	trimmed := strings.Trim(rawTrimmed, `"'`)
	if trimmed == "" {
		return nil
	}
	if aumid := permission.ExtractWindowsShellAppsFolderAUMID(trimmed); aumid != "" {
		out := []*permission.Desktop{{AUMID: aumid, SkipPerAppGate: true}}
		if spec := resolveCanonicalWindowsAppSpec(aumid); spec != nil {
			out = append(out, windowsCanonicalSpecDesktopCandidates(spec)...)
		}
		return out
	}
	if permission.IsGenericWebURI(trimmed) {
		if exeBase := permission.ExtractGenericWebURIExeBase(trimmed); exeBase != "" {
			return windowsDesktopCandidatesFromResolvedPath(exeBase, true)
		}
		return nil
	}
	var out []*permission.Desktop
	if isIndirect && allowTailFallback {
		out = append(out, extractWindowsTailSliceFallbackFromString(rawTrimmed)...)
	}
	if filePath := permission.ExtractWindowsFileURIPath(trimmed); filePath != "" {
		out = append(out, windowsDesktopCandidatesFromString(filePath, true)...)
	}
	if scheme := permission.ExtractWindowsCustomURIScheme(trimmed); scheme != "" {
		out = append(out, windowsExtraCandidatesFromString(trimmed, true)...)
	}
	if isIndirect || looksLikeWindowsExecutableOrShortcutRef(trimmed) {
		out = append(out, windowsDesktopCandidatesFromResolvedPath(trimmed, true)...)
		if strings.Contains(trimmed, "~") {
			if longPath := strings.TrimSpace(windowsResolveLongPath(trimmed)); longPath != "" && !strings.EqualFold(longPath, trimmed) {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(longPath, true)...)
			}
		}
	}
	// Extract any unquoted Windows executable/shortcut paths containing spaces
	// (e.g. `Start-Process C:\Program Files\1Password\1Password.exe`).
	if strings.ContainsRune(raw, '.') && strings.ContainsAny(raw, `\/`) {
		for _, match := range windowsEmbeddedPathPattern.FindAllString(raw, -1) {
			out = append(out, windowsDesktopCandidatesFromResolvedPath(match, true)...)
			if strings.Contains(match, "~") {
				if longPath := strings.TrimSpace(windowsResolveLongPath(match)); longPath != "" && !strings.EqualFold(longPath, match) {
					out = append(out, windowsDesktopCandidatesFromResolvedPath(longPath, true)...)
				}
			}
		}
	}

	if isIndirect && strings.ContainsRune(raw, '0') && strings.ContainsAny(raw, "xX") && windowsForfilesHexEscapePattern.MatchString(raw) {
		decoded := decodeWindowsForfilesHexEscapes(raw)
		if decoded != raw {
			out = append(out, extractWindowsCommandArgCandidatesWithFallback(decoded, true, depth+1, allowTailFallback)...)
		}
	}

	tokens := tokenizeWindowsShellString(raw)
	seenTok := make(map[string]struct{}, min(len(tokens), 64))
	for i := 0; i < len(tokens); i++ {
		tok := strings.TrimSpace(tokens[i])
		if tok == "" || tok == "$" {
			continue
		}
		if encCands, nextIdx, ok := extractPowerShellEncodedCommandCandidatesAt(tokens, i, depth+1, allowTailFallback); ok {
			out = append(out, encCands...)
			i = nextIdx
			continue
		}
		if _, dup := seenTok[tok]; dup {
			continue
		}
		seenTok[tok] = struct{}{}
		if isSimpleASCIIAlnumToken(tok) {
			if isIndirect {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(tok, true)...)
			}
			continue
		}
		if isIndirect && (tok[0] == '-' || tok[0] == '/') {
			if flagName, flagVal, hasColon := strings.Cut(tok, ":"); hasColon && flagVal != "" && !strings.ContainsAny(flagName[1:], `/\.`) {
				out = append(out, extractWindowsCommandArgCandidatesWithFallback(flagVal, true, depth+1, allowTailFallback)...)
			}
		}
		if isWindowsShellFlagToken(tok) || permission.IsGenericWebURI(tok) {
			if exeBase := permission.ExtractGenericWebURIExeBase(tok); exeBase != "" {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(exeBase, true)...)
			}
			continue
		}
		unescaped := stripUnmatchedWindowsBraces(stripWindowsShellEscapes(tok))
		for _, variant := range []string{tok, unescaped} {
			if variant == "" {
				continue
			}
			if isIndirect || looksLikeWindowsExecutableOrShortcutRef(variant) {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(variant, true)...)
				out = append(out, windowsExtraCandidatesFromStringDepth(variant, true, depth+1)...)
				if isIndirect && depth < maxWindowsCommandInspectDepth && variant != raw && strings.ContainsAny(variant, " \t&|;<>\"'") {
					out = append(out, extractWindowsCommandArgCandidatesWithFallback(variant, true, depth+1, allowTailFallback)...)
				}
			}
			if unescaped == tok {
				break
			}
		}
	}
	return out
}

func windowsDesktopCandidatesFromLaunchPayload(step map[string]any, launchRefs []string) []*permission.Desktop {
	return windowsDesktopCandidatesFromLaunchPayloadWithFallback(step, launchRefs, true)
}

func windowsDesktopCandidatesFromLaunchPayloadWithFallback(step map[string]any, launchRefs []string, allowTailFallback bool) []*permission.Desktop {
	if step == nil {
		return nil
	}
	isIndirect := anyWindowsIndirectLauncher(launchRefs)
	var (
		urlItems []string
		argItems []string
	)
	for _, k := range slices.Sorted(maps.Keys(step)) {
		v := step[k]
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "urls", "url":
			urlItems = append(urlItems, extractStringSliceFieldValues(v)...)
		case "additional_arguments", "arguments", "args", "command", "cmd", "cmdline", "command_line", "commandline":
			argItems = append(argItems, extractStringSliceFieldValues(v)...)
		}
	}
	if len(urlItems) == 0 && len(argItems) == 0 {
		return nil
	}
	var out []*permission.Desktop
	for _, u := range urlItems {
		out = append(out, extractWindowsCommandArgCandidatesWithFallback(u, isIndirect, 0, allowTailFallback)...)
	}
	if len(argItems) == 0 {
		return out
	}
	if len(urlItems) == 0 {
		if cands, ok := resolveReadOnlyWindowsSchtasksPayloadCandidates(argItems, launchRefs); ok {
			return cands
		}
		if cands, ok := resolveReadOnlyWindowsServiceQueryPayloadCandidates(argItems, launchRefs); ok {
			return cands
		}
	}
	// Decode forfiles /c hex escapes (0x09, 0x20-0x7E) BEFORE structured parsing.
	isForfiles := false
	isPosixShell := false
	isPowerShell := false
	for _, ref := range launchRefs {
		if normalizeWindowsLauncherBase(ref) == "forfiles" {
			isForfiles = true
		}
		if isWindowsPosixShellWrapper(ref) || isWindowsWSLWrapper(ref) {
			isPosixShell = true
		}
		if isWindowsPowerShellLauncher(ref) {
			isPowerShell = true
		}
	}
	if isForfiles {
		out = append(out, analyzeWindowsForfilesArgsWithFallback(argItems, 0, allowTailFallback)...)
		return out
	}
	structCands, handled := resolveStructuredWindowsLaunchPayloadCandidatesWithFallback(argItems, launchRefs, allowTailFallback)
	out = append(out, structCands...)
	if handled {
		return dedupWindowsDesktopCandidates(out)
	}
	// Pillar 3 (non-reentrant, bounded): run the ordered tail-slice fallback
	// scanner once across the full argItems slice without shattering it.
	if isIndirect && allowTailFallback {
		out = append(out, extractWindowsTailSliceFallbackCandidates(argItems, nil)...)
	}
	for i := 0; i < len(argItems); i++ {
		item := argItems[i]
		if encCands, nextIdx, ok := extractPowerShellEncodedCommandCandidatesAtMode(argItems, i, 0, allowTailFallback, isPowerShell); ok {
			out = append(out, encCands...)
			i = nextIdx
			continue
		}
		if isPosixShell {
			if posixCands, ok := analyzePosixShellCommandStringWithFallback(item, 0, allowTailFallback); ok {
				out = append(out, posixCands...)
			} else {
				out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(item, 0, allowTailFallback)...)
			}
		} else if isPowerShell {
			out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(item, 0, allowTailFallback)...)
		} else {
			if isIndirect && strings.ContainsRune(item, '"') && !strings.ContainsAny(item, " \t") {
				out = append(out, windowsDesktopCandidatesFromString(foldWindowsInlineDoubleQuotes(item), true)...)
			}
			out = append(out, extractWindowsCommandArgCandidatesWithFallback(item, isIndirect, 0, allowTailFallback)...)
		}
	}
	return dedupWindowsDesktopCandidates(out)
}

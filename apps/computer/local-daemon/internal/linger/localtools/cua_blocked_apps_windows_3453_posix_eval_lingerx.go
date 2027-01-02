package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func isPosixGitCommand(exe string) bool {
	return normalizeWindowsLauncherBase(exe) == "git"
}

func isGitCommandExecConfigKey(keyLow string) (isAlias bool, isCredentialHelper bool, isExec bool) {
	switch {
	case strings.HasPrefix(keyLow, "alias."):
		return true, false, true
	case keyLow == "credential.helper" || (strings.HasPrefix(keyLow, "credential.") && strings.HasSuffix(keyLow, ".helper")):
		return false, true, true
	case keyLow == "core.pager",
		keyLow == "core.editor",
		keyLow == "core.sshcommand",
		keyLow == "core.fsmonitor",
		keyLow == "core.askpass",
		keyLow == "diff.external",
		keyLow == "sequence.editor",
		keyLow == "gpg.program",
		keyLow == "gpg.x509.program",
		keyLow == "gpg.openpgp.program",
		keyLow == "gpg.ssh.program",
		keyLow == "sendemail.sendmailcmd":
		return false, false, true
	case strings.HasPrefix(keyLow, "pager."),
		strings.HasPrefix(keyLow, "mergetool.") && strings.HasSuffix(keyLow, ".cmd"),
		strings.HasPrefix(keyLow, "difftool.") && strings.HasSuffix(keyLow, ".cmd"),
		strings.HasPrefix(keyLow, "filter.") && (strings.HasSuffix(keyLow, ".clean") || strings.HasSuffix(keyLow, ".smudge") || strings.HasSuffix(keyLow, ".process")),
		strings.HasPrefix(keyLow, "diff.") && strings.HasSuffix(keyLow, ".textconv"):
		return false, false, true
	default:
		return false, false, false
	}
}

func inspectGitConfigAssignment(entry string, depth int, allowTailFallback bool) []*permission.Desktop {
	k, v, hasEq := strings.Cut(entry, "=")
	if !hasEq {
		return nil
	}
	keyLow := asciiLowerString(strings.TrimSpace(k))
	isAlias, isCredHelper, isExec := isGitCommandExecConfigKey(keyLow)
	if !isExec {
		return nil
	}
	val := strings.TrimSpace(v)
	if val == "" {
		return nil
	}
	if isAlias {
		if strings.HasPrefix(val, "!") {
			cmd := strings.TrimSpace(val[1:])
			if cmd == "" {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("empty git shell alias execution")}
			}
			return analyzePosixEmbeddedCommand(cmd, depth, allowTailFallback)
		}
		if hasPosixDollarRef(val) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic git alias config value")}
		}
		return nil
	}
	if isCredHelper {
		if strings.HasPrefix(val, "!") {
			return analyzePosixEmbeddedCommand(strings.TrimSpace(val[1:]), depth, allowTailFallback)
		}
		lowVal := asciiLowerString(val)
		switch lowVal {
		case "cache", "store", "osxkeychain", "manager", "manager-core", "wincred", "libsecret", "gnome-keyring":
			return nil
		}
		if strings.HasPrefix(lowVal, "cache ") || strings.HasPrefix(lowVal, "store ") {
			return nil
		}
		return analyzePosixEmbeddedCommand(val, depth, allowTailFallback)
	}
	if strings.HasPrefix(keyLow, "pager.") {
		lowVal := asciiLowerString(val)
		if lowVal == "true" || lowVal == "false" || lowVal == "0" || lowVal == "1" {
			return nil
		}
	}
	return analyzePosixEmbeddedCommand(val, depth, allowTailFallback)
}

// analyzePosixGitArgsWithFallback inspects `git -c <key>=<val>` and
// `--config-env=<key>=<env>` overrides for command-executing config keys
// (such as `alias.*=!cmd`, `core.pager`, `core.editor`, `diff.external`,
// `core.sshCommand`, `core.fsmonitor`, `credential.helper`) while keeping
// benign `git status` and `git -c color.ui=false status` zero-FP.
func analyzePosixGitArgsWithFallback(args []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitPosixShellSegments(args[0])
		if len(segs) == 1 && len(segs[0].argv) > 1 {
			args = segs[0].argv
		}
	}
	var out []*permission.Desktop
	subCmdIdx := -1
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			subCmdIdx = i
			break
		}
		switch {
		case tok == "-c":
			if i+1 < len(args) {
				i++
				out = append(out, inspectGitConfigAssignment(args[i], depth, allowTailFallback)...)
			}
		case strings.HasPrefix(tok, "-c") && len(tok) > 2:
			out = append(out, inspectGitConfigAssignment(tok[2:], depth, allowTailFallback)...)
		case tok == "--config-env":
			if i+1 < len(args) {
				i++
				k, _, _ := strings.Cut(args[i], "=")
				if _, _, isExec := isGitCommandExecConfigKey(asciiLowerString(strings.TrimSpace(k))); isExec {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic git --config-env command option"))
				}
			}
		case strings.HasPrefix(tok, "--config-env="):
			val := strings.TrimPrefix(tok, "--config-env=")
			k, _, _ := strings.Cut(val, "=")
			if _, _, isExec := isGitCommandExecConfigKey(asciiLowerString(strings.TrimSpace(k))); isExec {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic git --config-env command option"))
			}
		case tok == "-C" || tok == "--git-dir" || tok == "--work-tree" || tok == "--namespace" ||
			tok == "--super-prefix" || tok == "--exec-path" || tok == "--list-cmds":
			if i+1 < len(args) {
				i++
			}
		}
	}
	if subCmdIdx >= 0 && subCmdIdx+1 < len(args) {
		out = append(out, analyzePosixGitSubcommandArgs(asciiLowerString(strings.TrimSpace(args[subCmdIdx])), args[subCmdIdx+1:], depth, allowTailFallback)...)
	}
	return out, true
}

func extractPosixHereStringsWithFlags(argv []string, quoted []bool, flags []uint8) (cleanArgv []string, cleanQuoted []bool, cleanFlags []uint8, hereStrings []string) {
	hasHere := false
	for i, tok := range argv {
		if i < len(quoted) && quoted[i] {
			continue
		}
		if _, matched := cutPosixHereStringToken(tok); matched {
			hasHere = true
			break
		}
	}
	if !hasHere {
		return argv, quoted, flags, nil
	}
	cleanArgv = make([]string, 0, len(argv))
	if len(quoted) > 0 {
		cleanQuoted = make([]bool, 0, len(quoted))
	}
	if len(flags) > 0 {
		cleanFlags = make([]uint8, 0, len(flags))
	}
	for i := 0; i < len(argv); i++ {
		tok := argv[i]
		isQ := i < len(quoted) && quoted[i]
		if !isQ {
			if attached, matched := cutPosixHereStringToken(tok); matched {
				if attached != "" {
					hereStrings = append(hereStrings, attached)
				} else if i+1 < len(argv) {
					hereStrings = append(hereStrings, argv[i+1])
					i++
				}
				continue
			}
		}
		cleanArgv = append(cleanArgv, tok)
		if len(quoted) > 0 {
			cleanQuoted = append(cleanQuoted, isQ)
		}
		if len(flags) > 0 && i < len(flags) {
			cleanFlags = append(cleanFlags, flags[i])
		}
	}
	return cleanArgv, cleanQuoted, cleanFlags, hereStrings
}

func extractPosixHereDocMarkerWithFlags(argv []string, quoted []bool, flags []uint8) (cleanArgv []string, cleanQuoted []bool, cleanFlags []uint8, hasHereDoc bool) {
	found := false
	for i, tok := range argv {
		if i < len(quoted) && quoted[i] {
			continue
		}
		if isPosixHereDocToken(tok) {
			found = true
			break
		}
	}
	if !found {
		return argv, quoted, flags, false
	}
	cleanArgv = make([]string, 0, len(argv))
	if len(quoted) > 0 {
		cleanQuoted = make([]bool, 0, len(quoted))
	}
	if len(flags) > 0 {
		cleanFlags = make([]uint8, 0, len(flags))
	}
	for i := 0; i < len(argv); i++ {
		tok := argv[i]
		isQ := i < len(quoted) && quoted[i]
		if !isQ && isPosixHereDocToken(tok) {
			hasHereDoc = true
			if i+1 < len(argv) {
				i++
			}
			continue
		}
		cleanArgv = append(cleanArgv, tok)
		if len(quoted) > 0 {
			cleanQuoted = append(cleanQuoted, isQ)
		}
		if len(flags) > 0 && i < len(flags) {
			cleanFlags = append(cleanFlags, flags[i])
		}
	}
	return cleanArgv, cleanQuoted, cleanFlags, hasHereDoc
}

func skipLeadingPosixRedirs(argv []string) []string {
	out, _ := skipLeadingPosixRedirsAll(argv, nil)
	return out
}

func analyzePosixShellCommandStringWithFallback(raw string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth || strings.TrimSpace(raw) == "" {
		return nil, false
	}
	var out []*permission.Desktop
	cmdSubSource := stripPosixLineContinuationsOutsideSingleQuotes(raw)
	for _, sub := range extractPosixCommandSubstitutions(cmdSubSource) {
		if subCands, ok := analyzePosixShellCommandStringWithFallback(sub, depth+1, allowTailFallback); ok {
			out = append(out, subCands...)
		} else {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(sub, true, 0, allowTailFallback)...)
		}
	}
	segs := splitPosixShellSegments(raw)
	if len(segs) == 0 {
		return out, len(out) > 0
	}
	type posixSegDedupKey struct {
		rawText string
		flags   uint8
	}
	type posixSubshellSnapshot struct {
		vars        map[string]string
		homeMutated bool
		ifsTainted  bool
	}
	vars := make(map[string]string)
	var namerefs map[string]string
	var activeEnvVars map[string]string
	var aliases map[string]string
	var shadowedCmds map[string]bool
	var subshellStack []posixSubshellSnapshot
	homeMutated := false
	ifsTainted := false
	shellStdinRedirected := false
	scannedHereDocTail := false
	prevPipedOut := false
	condDepth := 0
	caseDepth := 0
	funcBraceDepth := 0
	subshellDepth := 0
	subshellOverflowed := false
	var (
		seenStaticSeg map[posixSegDedupKey]struct{}
		seenVarSeg    map[posixSegDedupKey]struct{}
		seenPlainExe  map[string]struct{}
	)
	if len(segs) > 8 {
		capHint := min(len(segs), 64)
		seenStaticSeg = make(map[posixSegDedupKey]struct{}, capHint)
		seenVarSeg = make(map[posixSegDedupKey]struct{}, capHint)
		seenPlainExe = make(map[string]struct{}, 16)
	}
	recordTrackedEnvVar := func(name, val string) {
		if isHighRiskPosixRuntimeEnvVar(name) || strings.HasPrefix(name, "GIT_") || isPosixFDOrStdinDevicePath(val) {
			if activeEnvVars == nil {
				activeEnvVars = make(map[string]string, 4)
			}
			activeEnvVars[name] = val
		}
	}
	taintVar := func(name string) {
		cur := name
		for hops := 0; hops < 8 && cur != ""; hops++ {
			delete(vars, cur)
			if cur == "HOME" {
				homeMutated = true
			}
			if cur == "IFS" {
				ifsTainted = true
			}
			if isHighRiskPosixRuntimeEnvVar(cur) || strings.HasPrefix(cur, "GIT_") {
				recordTrackedEnvVar(cur, "$"+cur)
			}
			if namerefs == nil {
				break
			}
			cur = namerefs[cur]
		}
		if seenVarSeg != nil {
			clear(seenVarSeg)
		}
	}
	taintAllVars := func() {
		clear(vars)
		if namerefs != nil {
			clear(namerefs)
		}
		homeMutated = true
		ifsTainted = true
		if seenVarSeg != nil {
			clear(seenVarSeg)
		}
	}
	cloneVarsMap := func(src map[string]string) map[string]string {
		dst := make(map[string]string, len(src))
		for k, v := range src {
			dst[k] = v
		}
		return dst
	}

	processSeg := func(seg posixShellSegment) {
		curPrevPipedOut := prevPipedOut
		prevPipedOut = seg.pipedOut
		segHasDollar := strings.ContainsRune(seg.rawText, '$')

		var subOpens, subCloses int
		if !subshellOverflowed && strings.ContainsAny(seg.rawText, "()") {
			var overflow bool
			subOpens, subCloses, overflow = countPosixSubshellParenDelta(seg.rawText, caseDepth > 0, subshellDepth)
			if overflow || subshellDepth+subOpens > maxPosixSubshellDepth {
				subshellOverflowed = true
				subshellStack = nil
				subshellDepth = 0
				subCloses = 0
				taintAllVars()
			} else {
				for range subOpens {
					subshellStack = append(subshellStack, posixSubshellSnapshot{
						vars:        cloneVarsMap(vars),
						homeMutated: homeMutated,
						ifsTainted:  ifsTainted,
					})
					subshellDepth++
				}
			}
		}
		defer func() {
			if subshellOverflowed {
				return
			}
			for range subCloses {
				if subshellDepth > 0 {
					subshellDepth--
				}
				if len(subshellStack) > 0 {
					snap := subshellStack[len(subshellStack)-1]
					subshellStack = subshellStack[:len(subshellStack)-1]
					vars = snap.vars
					homeMutated = snap.homeMutated
					ifsTainted = snap.ifsTainted
					if seenVarSeg != nil {
						clear(seenVarSeg)
					}
				}
			}
		}()

		var dedupKey posixSegDedupKey
		if seenStaticSeg != nil && seg.rawText != "" && !seg.hereDocFailClosed && !seg.hasTopHereDoc && !shellStdinRedirected && condDepth == 0 && caseDepth == 0 && funcBraceDepth == 0 && subshellDepth == 0 && len(aliases) == 0 && len(activeEnvVars) == 0 {
			var flags uint8
			if curPrevPipedOut {
				flags |= 1
			}
			if seg.pipedOut {
				flags |= 2
			}
			if seg.unsafe {
				flags |= 4
			}
			if seg.conditional {
				flags |= 8
			}
			if seg.backgrounded {
				flags |= 16
			}
			dedupKey = posixSegDedupKey{rawText: seg.rawText, flags: flags}
			if !segHasDollar {
				if _, dup := seenStaticSeg[dedupKey]; dup {
					return
				}
			} else if _, dup := seenVarSeg[dedupKey]; dup {
				return
			}
		}
		segMutatedVars := false
		if segHasDollar || strings.Contains(seg.rawText, "((") || strings.Contains(seg.rawText, "(\\\n") || strings.Contains(seg.rawText, "(\\\r\n") {
			mutVars, mutAll := extractPosixEmbeddedMutations(seg.rawText)
			if mutAll {
				segMutatedVars = true
				taintAllVars()
			} else if len(mutVars) > 0 {
				segMutatedVars = true
				for _, assignVar := range mutVars {
					taintVar(assignVar)
				}
			}
		}
		if !scannedHereDocTail && seg.hereDocOpEnd >= 0 && seg.hereDocOpEnd < len(raw) {
			scannedHereDocTail = true
			if nl := strings.IndexByte(raw[seg.hereDocOpEnd:], '\n'); nl >= 0 {
				tailStart := seg.hereDocOpEnd + nl + 1
				if tailStart < len(raw) {
					hdVars, hdAll, hdCmdSubs := extractPosixUnquotedHereDocEffects(raw[tailStart:])
					if hdAll {
						segMutatedVars = true
						taintAllVars()
					} else if len(hdVars) > 0 {
						segMutatedVars = true
						for _, v := range hdVars {
							taintVar(v)
						}
					}
					for _, sub := range hdCmdSubs {
						if subCands, ok := analyzePosixShellCommandStringWithFallback(sub, depth+1, allowTailFallback); ok {
							out = append(out, subCands...)
						} else {
							out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(sub, true, 0, allowTailFallback)...)
						}
					}
				}
			}
		}
		if funcBraceDepth > 0 && len(seg.argv) > 0 && strings.TrimSpace(seg.argv[len(seg.argv)-1]) == "}" {
			funcBraceDepth--
		}
		hadSubshellGroup := len(seg.argv) > 0 && (seg.argv[0] == "(" || strings.HasPrefix(seg.argv[0], "("))
		if compCands := inspectPosixCompoundHereRedirs(seg, condDepth, caseDepth, funcBraceDepth, subshellDepth, hadSubshellGroup, homeMutated, depth, allowTailFallback); len(compCands) > 0 {
			out = append(out, compCands...)
		}
		groupArgv, groupQuoted, groupFlags := stripPosixGroupingTokensWithFlags(seg.argv, seg.quoted, seg.tokFlags)
		if len(groupArgv) == 0 {
			return
		}
		// Track multi-statement control-flow block nesting (`if`/`case`/`while`/
		// `until`/`for` ... `fi`/`esac`/`done`) so later statements inside a
		// conditional branch cannot overwrite outer static bindings.
		switch groupArgv[0] {
		case "if", "while", "until", "for":
			condDepth++
		case "case":
			condDepth++
			caseDepth++
		case "fi", "done":
			if condDepth > 0 {
				condDepth--
			}
		case "esac":
			if condDepth > 0 {
				condDepth--
			}
			if caseDepth > 0 {
				caseDepth--
			}
		}
		if caseDepth > 0 {
			var stillInCase bool
			groupArgv, groupQuoted, groupFlags, stillInCase = stripPosixCaseBranchPrefix(groupArgv, groupQuoted, groupFlags, true)
			if !stillInCase && caseDepth > 0 {
				caseDepth--
				if condDepth > 0 {
					condDepth--
				}
			}
			if len(groupArgv) == 0 {
				return
			}
		}
		inIsolatedSubshell := seg.pipedOut || seg.backgrounded
		// Zero-allocation fast path for simple single-token `VAR=VAL` assignments
		// (e.g. `a=42; echo hi | ...`) without clearing static segment dedup.
		if len(groupArgv) == 1 && !seg.unsafe && !seg.hasTopHereDoc && !strings.Contains(seg.rawText, "<<") && !seg.conditional && !inIsolatedSubshell && !curPrevPipedOut && condDepth == 0 && caseDepth == 0 && funcBraceDepth == 0 && subshellDepth == 0 && !hadSubshellGroup && isPosixEnvAssignment(groupArgv[0]) {
			if name, val, ok := extractPosixAssignmentBinding(groupArgv[0]); ok {
				if name == "HOME" {
					homeMutated = true
				}
				recordTrackedEnvVar(name, val)
				if strings.ContainsAny(val, "$`") || (namerefs != nil && namerefs[name] != "") {
					taintVar(name)
				} else {
					vars[name] = val
					if name == "IFS" {
						ifsTainted = false
					}
					if seenVarSeg != nil {
						clear(seenVarSeg)
					}
				}
				return
			}
		}
		ctrlArgv, ctrlFlags, ctrlInfo := stripPosixVarControlPrefixes(groupArgv, groupFlags)
		if ctrlInfo.definedFunc != "" {
			if shadowedCmds == nil {
				shadowedCmds = make(map[string]bool, 4)
			}
			shadowedCmds[ctrlInfo.definedFunc] = true
			if ctrlInfo.openedFuncBody && !strings.ContainsRune(seg.rawText, '}') {
				funcBraceDepth++
			}
		}
		isConditional := seg.conditional || ctrlInfo.wasConditional || ctrlInfo.definedFunc != "" || condDepth > 0 || caseDepth > 0 || funcBraceDepth > 0 || curPrevPipedOut || subshellOverflowed
		for _, loopVar := range ctrlInfo.forLoopVars {
			taintVar(loopVar)
		}
		if len(ctrlArgv) == 0 {
			if seg.hasTopHereDoc || strings.Contains(seg.rawText, "<<") || ctrlInfo.hadInputRedir {
				_, _, _, earlyHS := extractPosixHereStringsWithFlags(groupArgv, groupQuoted, groupFlags)
				_, _, _, earlyHD := extractPosixHereDocMarkerWithFlags(groupArgv, groupQuoted, groupFlags)
				if (earlyHD || len(earlyHS) > 0 || ctrlInfo.hadInputRedir) && hasPosixExecRedirPrefix(groupArgv) {
					shellStdinRedirected = true
				} else if earlyHD && seg.hasTopHereDoc {
					out = append(out, windowsFailClosedBlockedAppDesktop("empty or control-only POSIX here-doc segment"))
				}
			}
			return
		}
		var ctrlQuoted []bool
		if len(groupQuoted) == len(groupArgv) {
			ctrlQuoted = groupQuoted[len(groupArgv)-len(ctrlArgv):]
		}
		// Extract here-strings & here-docs first, then strip non-here redirections
		// while preserving input-redir and FD-device awareness.
		var (
			hereStrings   []string
			hasHereDoc    bool
			hadInputRedir = ctrlInfo.hadInputRedir
			hadFDTarget   = ctrlInfo.hadFDTarget
		)
		if strings.Contains(seg.rawText, "<<") {
			ctrlArgv, ctrlQuoted, ctrlFlags, hereStrings = extractPosixHereStringsWithFlags(ctrlArgv, ctrlQuoted, ctrlFlags)
			ctrlArgv, ctrlQuoted, ctrlFlags, hasHereDoc = extractPosixHereDocMarkerWithFlags(ctrlArgv, ctrlQuoted, ctrlFlags)
		}
		if strings.ContainsAny(seg.rawText, "<>") {
			rRes := stripPosixNonHereRedirections(ctrlArgv, ctrlQuoted, ctrlFlags)
			ctrlArgv, ctrlQuoted, ctrlFlags = rRes.argv, rRes.quoted, rRes.flags
			hadInputRedir = hadInputRedir || rRes.hadInputRedir
			hadFDTarget = hadFDTarget || rRes.hadFDTarget
		}
		if len(ctrlArgv) == 0 {
			if (hasHereDoc || len(hereStrings) > 0 || hadInputRedir) && hasPosixExecRedirPrefix(groupArgv) {
				shellStdinRedirected = true
			} else if hasHereDoc && seg.hasTopHereDoc {
				out = append(out, windowsFailClosedBlockedAppDesktop("empty or control-only POSIX here-doc segment"))
			}
			return
		}
		if hasHereDoc || len(hereStrings) > 0 || hadInputRedir {
			ctrlArgv, ctrlQuoted, ctrlFlags = stripPosixGroupingTokensWithFlags(ctrlArgv, ctrlQuoted, ctrlFlags)
			if len(ctrlArgv) == 0 {
				if hasHereDoc && seg.hasTopHereDoc {
					out = append(out, windowsFailClosedBlockedAppDesktop("empty or control-only POSIX here-doc segment"))
				}
				return
			}
		}
		if declTainted, newRefs, taintAll, mutHome, handled := extractPosixDeclareSpecialMutations(ctrlArgv); handled {
			if mutHome {
				homeMutated = true
			}
			if !inIsolatedSubshell {
				if taintAll {
					taintAllVars()
				} else {
					if len(newRefs) > 0 {
						if namerefs == nil {
							namerefs = make(map[string]string, len(newRefs))
						}
						for r, target := range newRefs {
							namerefs[r] = target
						}
					}
					for _, k := range declTainted {
						taintVar(k)
					}
				}
			}
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			return
		}
		if tainted, appends, mutHome, isMutOnly := extractPosixVarMutations(ctrlArgv); isMutOnly {
			if mutHome {
				homeMutated = true
			}
			if !inIsolatedSubshell {
				for _, k := range tainted {
					taintVar(k)
				}
				for k, v := range appends {
					if isConditional || (namerefs != nil && namerefs[k] != "") {
						taintVar(k)
						continue
					}
					subV, _ := substitutePosixVarsInToken(v, vars)
					if prev, exists := vars[k]; exists && !strings.ContainsAny(subV, "$`") {
						vars[k] = prev + subV
						recordTrackedEnvVar(k, vars[k])
					} else {
						taintVar(k)
					}
				}
				if seenVarSeg != nil {
					clear(seenVarSeg)
				}
			}
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			return
		}
		ifsVal, hasCustomIFS := vars["IFS"]
		segArgv, segFlags, varExpanded := substitutePosixSegmentVarsWithIFS(ctrlArgv, ctrlQuoted, ctrlFlags, vars, ifsVal, hasCustomIFS)
		if varExpanded {
			for idxTok, tok := range segArgv {
				if idxTok < len(segFlags) && segFlags[idxTok]&posixTokSingleQuotedOnly != 0 {
					continue
				}
				if strings.Contains(tok, "$((") || strings.Contains(tok, "${") {
					mutVars, mutAll := extractPosixEmbeddedMutations(tok)
					if mutAll {
						segMutatedVars = true
						taintAllVars()
					} else if len(mutVars) > 0 {
						segMutatedVars = true
						for _, mv := range mutVars {
							taintVar(mv)
						}
					}
				}
			}
		}
		if len(segArgv) == 0 {
			return
		}
		if bindings, mutHome, isBindingOnly := extractPosixSegmentVarBindings(segArgv); isBindingOnly {
			if hasHereDoc && seg.hasTopHereDoc {
				out = append(out, windowsFailClosedBlockedAppDesktop("assignment-only POSIX here-doc segment"))
			}
			if mutHome {
				homeMutated = true
			}
			if !inIsolatedSubshell {
				for k, v := range bindings {
					recordTrackedEnvVar(k, v)
					if isConditional || strings.HasPrefix(v, "(") || strings.ContainsAny(v, "$`") || (namerefs != nil && namerefs[k] != "") {
						taintVar(k)
					} else {
						vars[k] = v
						if k == "HOME" {
							homeMutated = true
						}
						if k == "IFS" {
							ifsTainted = false
						}
					}
				}
				if seenVarSeg != nil {
					clear(seenVarSeg)
				}
			}
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			return
		}
		// Record inline leading `VAR=VAL` bindings for this segment as well.
		segVars := vars
		segHomeMutated := homeMutated
		segIFSTainted := ifsTainted
		hasInlineBind := false
		var segEnvBindings []posixEnvBinding
		for k, v := range activeEnvVars {
			segEnvBindings = append(segEnvBindings, posixEnvBinding{name: k, val: v})
		}
		for _, tok := range segArgv {
			if name, val, ok := extractPosixAssignmentBinding(tok); ok {
				if !hasInlineBind {
					segVars = make(map[string]string, len(vars)+2)
					for k, v := range vars {
						segVars[k] = v
					}
					hasInlineBind = true
				}
				segVars[name] = val
				segEnvBindings = append(segEnvBindings, posixEnvBinding{name: name, val: val})
				if name == "HOME" {
					segHomeMutated = true
				}
				if name == "IFS" {
					segIFSTainted = strings.ContainsAny(val, "$`")
				}
			} else {
				break
			}
		}
		stripRes := stripPosixEnvAndPrefixesDetailed(segArgv, segFlags, depth, allowTailFallback, true)
		argv, argvFlags := stripRes.argv, stripRes.flags
		if len(stripRes.envBindings) > 0 {
			segEnvBindings = append(segEnvBindings, stripRes.envBindings...)
		}
		if len(stripRes.extraCands) > 0 {
			out = append(out, stripRes.extraCands...)
		}
		if hasInlineBind && len(argv) > 0 {
			inlineIFS, hasInlineIFS := segVars["IFS"]
			var inlineExpanded bool
			argv, argvFlags, inlineExpanded = substitutePosixSegmentVarsWithIFS(argv, nil, argvFlags, segVars, inlineIFS, hasInlineIFS)
			varExpanded = varExpanded || inlineExpanded
		}
		if len(argv) == 0 {
			if (hasHereDoc || len(hereStrings) > 0 || hadInputRedir) && hasPosixExecRedirPrefix(segArgv) {
				shellStdinRedirected = true
			}
			if len(segEnvBindings) > 0 {
				envCands, _ := inspectPosixRuntimeEnvBindings(segEnvBindings, "", depth, allowTailFallback)
				out = append(out, envCands...)
			}
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			return
		}
		// Handle `alias` / `unalias` / `trap` shell builtins.
		if argv[0] == "alias" {
			if aliases == nil {
				aliases = make(map[string]string, 4)
			}
			out = append(out, analyzePosixAliasCommand(argv, aliases, depth, allowTailFallback)...)
			return
		}
		if argv[0] == "unalias" && aliases != nil {
			for _, a := range argv[1:] {
				if a == "-a" {
					clear(aliases)
				} else {
					delete(aliases, a)
				}
			}
			return
		}
		if argv[0] == "trap" {
			trapCands, trapTainted, trapTaintAll := analyzePosixTrapCommand(argv, depth, allowTailFallback)
			out = append(out, trapCands...)
			if trapTaintAll {
				taintAllVars()
			} else {
				for _, tv := range trapTainted {
					taintVar(tv)
				}
			}
			return
		}
		// Expand defined alias on command head if present.
		if aliases != nil {
			if aliasVal, hasAlias := aliases[argv[0]]; hasAlias {
				if trimmedAlias := strings.TrimSpace(aliasVal); trimmedAlias != "" {
					expandedLine := trimmedAlias
					if len(argv) > 1 {
						expandedLine += " " + strings.Join(argv[1:], " ")
					}
					if aliasCands, ok := analyzePosixShellCommandStringWithFallback(expandedLine, depth+1, allowTailFallback); ok {
						out = append(out, aliasCands...)
					} else {
						out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(expandedLine, true, 0, allowTailFallback)...)
					}
					return
				}
			}
		}
		// Inspect inline, `env`-passed, and active high-risk/GIT_* env bindings.
		envHasFD := false
		if len(segEnvBindings) > 0 {
			var envCands []*permission.Desktop
			envCands, envHasFD = inspectPosixRuntimeEnvBindings(segEnvBindings, argv[0], depth, allowTailFallback)
			out = append(out, envCands...)
		}
		if strings.EqualFold(argv[0], "eval") && len(argv) > 1 {
			taintAllVars()
			evalStr := strings.Join(argv[1:], " ")
			if strings.ContainsRune(evalStr, '$') {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(evalStr, true, 0, allowTailFallback)...)
			}
			if evalCands, ok := analyzePosixShellCommandStringWithFallback(evalStr, depth+1, allowTailFallback); ok {
				out = append(out, evalCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(evalStr, true, 0, allowTailFallback)...)
			}
			return
		}
		if argv[0] == "source" || argv[0] == "." {
			taintAllVars()
		} else if dedupKey.rawText != "" && !segMutatedVars {
			if !segHasDollar && seenStaticSeg != nil {
				seenStaticSeg[dedupKey] = struct{}{}
			} else if segHasDollar && seenVarSeg != nil {
				seenVarSeg[dedupKey] = struct{}{}
			}
		}
		isShadowedPrint := (shadowedCmds != nil && shadowedCmds[argv[0]]) || (aliases != nil && aliases[argv[0]] != "")
		// Fast path for benign `echo`/`printf` print segments (including piped
		// output; downstream shells/interpreters/xargs enforce stdin gates).
		if !isShadowedPrint && !seg.unsafe && !segHomeMutated && !segHasDollar && len(hereStrings) == 0 && !hasHereDoc && !envHasFD && isPosixFastBenignPrintCmd(argv[0]) {
			return
		}
		if isPosixXargsCommand(argv[0]) {
			out = append(out, analyzePosixXargsSegment(argv, curPrevPipedOut || len(hereStrings) > 0 || hasHereDoc || shellStdinRedirected, depth, allowTailFallback)...)
			return
		}
		if srcCands := analyzePosixSourceOrProcSub(argv, seg.rawText, curPrevPipedOut, hasHereDoc, len(hereStrings) > 0, hadInputRedir || shellStdinRedirected); len(srcCands) > 0 {
			out = append(out, srcCands...)
		}
		if len(hereStrings) > 0 {
			forceFD := envHasFD || hadFDTarget || (isPosixExecConsumerCommand(argv[0]) && anyArgHasNonZeroFDDevicePath(argv[1:]))
			out = append(out, analyzePosixHereStringsForCommandWithForce(argv, hereStrings, segHomeMutated, forceFD, depth, allowTailFallback)...)
		}
		if curPrevPipedOut && isPosixStdinReadingShell(argv) {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX piped shell stdin execution"))
		}
		headFlags := uint8(0)
		if len(argvFlags) > 0 {
			headFlags = argvFlags[0]
		}
		exeHasDollar := strings.ContainsRune(argv[0], '$') && (len(argvFlags) == 0 || headFlags&posixTokSingleQuotedOnly == 0)
		exeHasBrace := tokenHasBraceExpansionSyntax(argv[0]) && (len(argvFlags) == 0 || headFlags&posixTokUnquotedBrace != 0)
		exeHasGlob := tokenHasPosixCommandGlob(argv[0]) && (len(argvFlags) == 0 || headFlags&(posixTokUnquotedGlob|posixTokFromUnquotedVar) != 0)
		exeFromTaintedIFS := segIFSTainted && varExpanded && (len(argvFlags) == 0 || headFlags&posixTokFromUnquotedVar != 0)
		exeUnsafe := seg.unsafe || exeHasDollar || exeHasBrace || exeHasGlob || exeFromTaintedIFS || (segHomeMutated && segHasDollar)
		if !isShadowedPrint && !exeUnsafe && isPosixFastBenignPrintCmd(argv[0]) {
			return
		}
		if exeHasDollar {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX shell variable target"))
		}
		if exeHasBrace {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX brace expansion command target"))
		}
		if exeHasGlob {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX glob command target"))
		}
		if exeFromTaintedIFS {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX IFS word-split command target"))
		}
		if windowsStructuredLauncherKindForExe(argv[0]) != winStructuredLauncherNone ||
			windowsWrapperKindForExe(argv[0]) != winWrapperNone ||
			isWindowsIndirectLauncher(argv[0]) ||
			(seg.unsafe && (isPosixScriptInterpreter(argv[0]) || isPosixExternalWrapper(argv[0]))) {
			for idxArg, a := range argv[1:] {
				hasAF := idxArg+1 < len(argvFlags)
				var af uint8
				if hasAF {
					af = argvFlags[idxArg+1]
				}
				if hasAF && af&posixTokSingleQuotedOnly != 0 {
					continue
				}
				badVar := hasUnsafePosixVarInLauncherArg(a, segHomeMutated)
				badBrace := tokenHasBraceExpansionSyntax(a) && (!hasAF || af&posixTokUnquotedBrace != 0)
				if badVar || badBrace {
					out = append(out, windowsFailClosedBlockedAppDesktop("unresolved POSIX variable or brace expansion in launcher argument"))
					break
				}
			}
		}
		if len(argv) == 1 && !exeUnsafe && seenPlainExe != nil {
			if _, dup := seenPlainExe[argv[0]]; dup {
				return
			}
		}
		if subCands, handled := analyzeWindowsCommandInvocationWithFallback(argv[0], argv[1:], nil, depth+1, allowTailFallback); handled {
			out = append(out, subCands...)
			if exeUnsafe {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			return
		}
		if seenPlainExe != nil && !exeUnsafe {
			if _, dup := seenPlainExe[argv[0]]; !dup {
				seenPlainExe[argv[0]] = struct{}{}
				out = append(out, windowsDesktopCandidatesFromString(argv[0], true)...)
			}
		} else {
			out = append(out, windowsDesktopCandidatesFromString(argv[0], true)...)
		}
		if isWindowsIndirectLauncher(argv[0]) && len(argv) > 1 {
			out = append(out, windowsDesktopCandidatesFromLaunchPayloadWithFallback(map[string]any{"arguments": argv[1:]}, []string{argv[0]}, allowTailFallback)...)
			if exeUnsafe {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
		} else if exeUnsafe {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
		} else {
			for _, arg := range argv[1:] {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(arg, false, depth+1, allowTailFallback)...)
			}
		}
	}

	for _, seg := range segs {
		if seg.hereDocFailClosed {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("multiline quote after POSIX here-doc")}, true
		}
		processSeg(seg)
	}
	return out, true
}

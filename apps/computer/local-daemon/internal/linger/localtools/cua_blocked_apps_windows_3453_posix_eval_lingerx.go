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
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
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
	idx := 0
	for idx < len(argv) {
		tok := argv[idx]
		if attached, matched := cutPosixHereStringToken(tok); matched {
			idx++
			if attached == "" && idx < len(argv) {
				idx++
			}
			continue
		}
		if isPosixHereDocToken(tok) {
			idx++
			if idx < len(argv) {
				idx++
			}
			continue
		}
		if isPosixInputRedirToken(tok) {
			idx++
			if (tok == "<" || strings.HasSuffix(tok, "<")) && idx < len(argv) {
				idx++
			}
			continue
		}
		break
	}
	return argv[idx:]
}

func analyzePosixShellCommandStringWithFallback(raw string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth || strings.TrimSpace(raw) == "" {
		return nil, false
	}
	var out []*permission.Desktop
	for _, sub := range extractPosixCommandSubstitutions(raw) {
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
	vars := make(map[string]string)
	var namerefs map[string]string
	homeMutated := false
	prevPipedOut := false
	condDepth := 0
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
	taintVar := func(name string) {
		cur := name
		for hops := 0; hops < 8 && cur != ""; hops++ {
			delete(vars, cur)
			if cur == "HOME" {
				homeMutated = true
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
		if seenVarSeg != nil {
			clear(seenVarSeg)
		}
	}

	for _, seg := range segs {
		curPrevPipedOut := prevPipedOut
		prevPipedOut = seg.pipedOut
		segHasDollar := strings.ContainsRune(seg.rawText, '$')
		var dedupKey posixSegDedupKey
		if seenStaticSeg != nil && seg.rawText != "" && condDepth == 0 {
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
			dedupKey = posixSegDedupKey{rawText: seg.rawText, flags: flags}
			if !segHasDollar {
				if _, dup := seenStaticSeg[dedupKey]; dup {
					continue
				}
			} else if _, dup := seenVarSeg[dedupKey]; dup {
				continue
			}
		}
		if segHasDollar {
			for _, assignVar := range extractPosixDefaultAssignVarNames(seg.rawText) {
				taintVar(assignVar)
			}
		}
		hadSubshellGroup := len(seg.argv) > 0 && (seg.argv[0] == "(" || strings.HasPrefix(seg.argv[0], "("))
		groupArgv, groupQuoted, groupFlags := stripPosixGroupingTokensWithFlags(seg.argv, seg.quoted, seg.tokFlags)
		if len(groupArgv) == 0 {
			continue
		}
		// Track multi-statement control-flow block nesting (`if`/`case`/`while`/
		// `until`/`for` ... `fi`/`esac`/`done`) so later statements inside a
		// conditional branch cannot overwrite outer static bindings.
		switch groupArgv[0] {
		case "if", "case", "while", "until", "for":
			condDepth++
		case "fi", "esac", "done":
			if condDepth > 0 {
				condDepth--
			}
		}
		// Zero-allocation fast path for simple single-token `VAR=VAL` assignments
		// (e.g. `a=42; echo hi | ...`) without clearing static segment dedup.
		if len(groupArgv) == 1 && !seg.unsafe && !seg.conditional && condDepth == 0 && !hadSubshellGroup && isPosixEnvAssignment(groupArgv[0]) {
			if name, val, ok := extractPosixAssignmentBinding(groupArgv[0]); ok {
				if name == "HOME" {
					homeMutated = true
				}
				if strings.ContainsAny(val, "$`") || (namerefs != nil && namerefs[name] != "") {
					taintVar(name)
				} else {
					vars[name] = val
					if seenVarSeg != nil {
						clear(seenVarSeg)
					}
				}
				continue
			}
		}
		ctrlArgv, ctrlFlags, ctrlInfo := stripPosixVarControlPrefixes(groupArgv, groupFlags)
		isConditional := seg.conditional || ctrlInfo.wasConditional || condDepth > 0 || hadSubshellGroup
		for _, loopVar := range ctrlInfo.forLoopVars {
			taintVar(loopVar)
		}
		if len(ctrlArgv) == 0 {
			continue
		}
		var ctrlQuoted []bool
		if len(groupQuoted) == len(groupArgv) {
			ctrlQuoted = groupQuoted[len(groupArgv)-len(ctrlArgv):]
		}
		if declTainted, newRefs, taintAll, mutHome, handled := extractPosixDeclareSpecialMutations(ctrlArgv); handled {
			if mutHome {
				homeMutated = true
			}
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
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			continue
		}
		if tainted, appends, mutHome, isMutOnly := extractPosixVarMutations(skipLeadingPosixRedirs(ctrlArgv)); isMutOnly {
			if mutHome {
				homeMutated = true
			}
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
				} else {
					taintVar(k)
				}
			}
			if seenVarSeg != nil {
				clear(seenVarSeg)
			}
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			continue
		}
		segArgv, segFlags, _ := substitutePosixSegmentVarsWithFlags(ctrlArgv, ctrlQuoted, ctrlFlags, vars)
		var (
			hereStrings []string
			hasHereDoc  bool
		)
		if strings.Contains(seg.rawText, "<<") {
			segArgv, ctrlQuoted, segFlags, hereStrings = extractPosixHereStringsWithFlags(segArgv, ctrlQuoted, segFlags)
			segArgv, _, segFlags, hasHereDoc = extractPosixHereDocMarkerWithFlags(segArgv, ctrlQuoted, segFlags)
		}
		if len(segArgv) == 0 {
			continue
		}
		if bindings, mutHome, isBindingOnly := extractPosixSegmentVarBindings(segArgv); isBindingOnly {
			if mutHome {
				homeMutated = true
			}
			for k, v := range bindings {
				if isConditional || strings.HasPrefix(v, "(") || strings.ContainsAny(v, "$`") || (namerefs != nil && namerefs[k] != "") {
					taintVar(k)
				} else {
					vars[k] = v
					if k == "HOME" {
						homeMutated = true
					}
				}
			}
			if seenVarSeg != nil {
				clear(seenVarSeg)
			}
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			continue
		}
		// Record inline leading `VAR=VAL` bindings for this segment as well.
		segVars := vars
		segHomeMutated := homeMutated
		hasInlineBind := false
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
				if name == "HOME" {
					segHomeMutated = true
				}
			} else {
				break
			}
		}
		argv, argvFlags := stripPosixEnvAndPrefixesWithFlags(segArgv, segFlags)
		if hasInlineBind && len(argv) > 0 {
			argv, argvFlags, _ = substitutePosixSegmentVarsWithFlags(argv, nil, argvFlags, segVars)
		}
		if len(argv) == 0 {
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			continue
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
			continue
		}
		if argv[0] == "source" || argv[0] == "." {
			taintAllVars()
		} else if dedupKey.rawText != "" {
			if !segHasDollar && seenStaticSeg != nil {
				seenStaticSeg[dedupKey] = struct{}{}
			} else if segHasDollar && seenVarSeg != nil {
				seenVarSeg[dedupKey] = struct{}{}
			}
		}
		// Fast path for benign `echo`/`printf` print segments (including piped
		// output; downstream shells/interpreters/xargs enforce stdin gates).
		if !seg.unsafe && !segHomeMutated && !segHasDollar && len(hereStrings) == 0 && !hasHereDoc && isPosixFastBenignPrintCmd(argv[0]) {
			continue
		}
		if isPosixXargsCommand(argv[0]) {
			out = append(out, analyzePosixXargsSegment(argv, curPrevPipedOut || len(hereStrings) > 0 || hasHereDoc, depth, allowTailFallback)...)
			continue
		}
		if srcCands := analyzePosixSourceOrProcSub(argv, seg.rawText, curPrevPipedOut, hasHereDoc, len(hereStrings) > 0); len(srcCands) > 0 {
			out = append(out, srcCands...)
		}
		if len(hereStrings) > 0 {
			out = append(out, analyzePosixHereStringsForCommand(argv, hereStrings, segHomeMutated, depth, allowTailFallback)...)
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
		exeUnsafe := seg.unsafe || exeHasDollar || exeHasBrace || exeHasGlob || (segHomeMutated && segHasDollar)
		if !exeUnsafe && isPosixFastBenignPrintCmd(argv[0]) {
			continue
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
		if subCands, handled := analyzeWindowsCommandInvocationWithFallback(argv[0], argv[1:], nil, depth+1, allowTailFallback); handled {
			out = append(out, subCands...)
			if exeUnsafe {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			continue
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
	return out, true
}

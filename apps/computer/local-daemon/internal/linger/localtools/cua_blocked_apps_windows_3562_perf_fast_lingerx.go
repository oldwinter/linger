package localtools

import (
	"context"
	"maps"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

type windowsDesktopCandKey struct {
	denyCode    string
	app         string
	processName string
	exeBase     string
	aumid       string
	bundleID    string
}

// dedupWindowsDesktopCandidates removes identical desktop candidates produced
// by overlapping structured and fallback scanners, hoisting any fail-closed
// deny sentinel to the front so callers short-circuit immediately.
func dedupWindowsDesktopCandidates(in []*permission.Desktop) []*permission.Desktop {
	if len(in) <= 1 {
		return in
	}
	for _, c := range in {
		if c != nil && c.DenyCode == permission.CodeCuaAppBlockedByUser {
			return []*permission.Desktop{c}
		}
	}
	if len(in) <= 4 {
		return in
	}
	seen := make(map[windowsDesktopCandKey]struct{}, len(in))
	out := make([]*permission.Desktop, 0, len(in))
	for _, c := range in {
		if c == nil {
			continue
		}
		k := windowsDesktopCandKey{
			denyCode:    c.DenyCode,
			app:         c.App,
			processName: c.ProcessName,
			exeBase:     c.ExeBase,
			aumid:       c.AUMID,
			bundleID:    c.BundleID,
		}
		if _, dup := seen[k]; dup {
			continue
		}
		seen[k] = struct{}{}
		out = append(out, c)
	}
	return out
}

type windowsLaunchPayloadSig struct {
	roleBits uint32
	argItems []string
	urlItems []string
}

func computeWindowsLaunchPayloadSig(step map[string]any) (windowsLaunchPayloadSig, []string) {
	var sig windowsLaunchPayloadSig
	var refs []string
	if step == nil {
		return sig, nil
	}
	for _, k := range slices.Sorted(maps.Keys(step)) {
		v := step[k]
		if v == nil {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "app", "app_name", "appname", "application",
			"exe", "executable", "process", "process_name", "processname",
			"path", "launch_path", "launchpath",
			"aumid", "bundle_id", "bundleid", "app_id", "appid", "name":
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				refs = append(refs, s)
			}
		case "target":
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				refs = append(refs, s)
			} else if _, ok := v.(map[string]any); ok {
				sig.roleBits |= 1 << 30
			}
		case "urls", "url":
			sig.urlItems = append(sig.urlItems, extractStringSliceFieldValues(v)...)
		case "additional_arguments", "arguments", "args", "command", "cmd", "cmdline", "command_line", "commandline":
			sig.argItems = append(sig.argItems, extractStringSliceFieldValues(v)...)
		case "agent_browser":
			if b, ok := v.(bool); ok && b {
				sig.roleBits |= 1 << 29
			}
		}
	}
	for _, ref := range refs {
		if isWindowsIndirectLauncher(ref) {
			sig.roleBits |= 1 << 0
		}
		if normalizeWindowsLauncherBase(ref) == "forfiles" {
			sig.roleBits |= 1 << 1
		}
		if isWindowsPosixShellWrapper(ref) || isWindowsWSLWrapper(ref) {
			sig.roleBits |= 1 << 2
		}
		if isWindowsPowerShellLauncher(ref) {
			sig.roleBits |= 1 << 3
		}
		if isWindowsSchtasksLauncher(ref) {
			sig.roleBits |= 1 << 4
		}
		if isWindowsSCLauncher(ref) {
			sig.roleBits |= 1 << 5
		}
		if isWindowsNetLauncher(ref) {
			sig.roleBits |= 1 << 6
		}
		if isWindowsCmdLauncher(ref) {
			sig.roleBits |= 1 << 7
		}
		if wk := windowsWrapperKindForExe(ref); wk != winWrapperNone {
			sig.roleBits |= 1 << (8 + uint32(wk))
		}
		if sk := windowsStructuredLauncherKindForExe(ref); sk != winStructuredLauncherNone {
			sig.roleBits |= 1 << (16 + uint32(sk))
		}
		if isPosixScriptInterpreter(ref) || isPosixExternalWrapper(ref) || isPosixGitCommand(ref) || isPosixExecTool3603(ref) || isWindowsMshtaLauncher(ref) || isWindowsRundll32Launcher(ref) {
			sig.roleBits |= 1 << 28
		}
	}
	return sig, refs
}

// checkBlockedWindowsLaunchAttemptsFast checks arguments and every expanded
// attempt while avoiding redundant payload reparsing when an attempt keeps the
// identical launcher role and argument/URL slices as arguments.
func (op *operation) checkBlockedWindowsLaunchAttemptsFast(ctx context.Context, arguments map[string]any, attempts []map[string]any) error {
	if err := op.blockedTargetError(op.resolveWindowsStepTargetForTool(ctx, "launch_app", arguments)); err != nil {
		return err
	}
	if len(attempts) == 0 {
		return nil
	}
	baseSig, _ := computeWindowsLaunchPayloadSig(arguments)
	for _, attempt := range attempts {
		attSig, attRefs := computeWindowsLaunchPayloadSig(attempt)
		samePayload := attSig.roleBits == baseSig.roleBits &&
			attSig.roleBits&(1<<30|1<<29|1<<28) == 0 &&
			slices.Equal(attSig.argItems, baseSig.argItems) &&
			slices.Equal(attSig.urlItems, baseSig.urlItems)
		if !samePayload {
			if err := op.blockedTargetError(op.resolveWindowsStepTargetForTool(ctx, "launch_app", attempt)); err != nil {
				return err
			}
			continue
		}
		for _, ref := range attRefs {
			for _, cand := range windowsDesktopCandidatesFromStringBounded(ref, true) {
				if err := op.blockedTargetError(cand); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func addBlockedPatternPrefilterTokens(dst map[string]struct{}, pat string) {
	low := strings.ToLower(strings.TrimSpace(pat))
	if low == "" {
		return
	}
	addWithStem := func(tok string) {
		tok = strings.TrimRight(strings.TrimSpace(tok), ". \t")
		if tok == "" {
			return
		}
		dst[tok] = struct{}{}
		for {
			stripped := false
			for _, suffix := range []string{".exe", ".app", ".com", ".bat", ".cmd", ".lnk", ".msi", ".url", ".scr", ".pif"} {
				if strings.HasSuffix(tok, suffix) {
					tok = strings.TrimRight(strings.TrimSuffix(tok, suffix), ". \t")
					if tok != "" {
						dst[tok] = struct{}{}
					}
					stripped = true
					break
				}
			}
			if !stripped {
				break
			}
		}
	}
	addWithStem(low)
	if base := strings.ToLower(permission.NormalizeWindowsAppPathBase(low)); base != "" {
		addWithStem(base)
	}
	if strings.IndexByte(low, '.') >= 0 {
		for seg := range strings.SplitSeq(low, ".") {
			addWithStem(seg)
		}
	}
}

func isSimpleAlnumDesktopCandidate(c *permission.Desktop) bool {
	return c != nil &&
		c.DenyCode == "" &&
		c.App == "" &&
		c.ExeBase == "" &&
		c.AUMID == "" &&
		c.HostedExeBase == "" &&
		c.HostedAUMID == "" &&
		c.WMClass == "" &&
		c.ProcessName == c.BundleID &&
		isSimpleASCIIAlnumToken(c.ProcessName)
}

// findBlockedWindowsDesktopCandidate scans cands for the first blocked target.
// For large candidate slices (> 32 items, e.g. 1500+ unique .AddCommand calls),
// it builds a sound over-approximating O(1) token prefilter from store.Snapshot
// so pure-alphanumeric non-matching tokens skip repeated lock/norm overhead,
// while any possible match or complex candidate still runs exact
// op.isBlockedDesktopTarget.
func (op *operation) findBlockedWindowsDesktopCandidate(cands []*permission.Desktop) *permission.Desktop {
	if len(cands) <= 32 {
		for _, cand := range cands {
			if op.isBlockedDesktopTarget(cand) {
				return cand
			}
		}
		return nil
	}
	store := op.blockedAppsStore()
	if store == nil {
		for _, cand := range cands {
			if op.isBlockedDesktopTarget(cand) {
				return cand
			}
		}
		return nil
	}
	snap := store.Snapshot()
	if snap.FailClosed {
		for _, cand := range cands {
			if op.isBlockedDesktopTarget(cand) {
				return cand
			}
		}
		return nil
	}
	possible := make(map[string]struct{}, len(snap.Entries)*4)
	for _, entry := range snap.Entries {
		addBlockedPatternPrefilterTokens(possible, entry.Pattern)
	}
	for _, cand := range cands {
		if isSimpleAlnumDesktopCandidate(cand) {
			if _, maybe := possible[asciiLowerString(cand.ProcessName)]; !maybe {
				continue
			}
		}
		if op.isBlockedDesktopTarget(cand) {
			return cand
		}
	}
	return nil
}

func firstFailClosedDesktopCandidate(in []*permission.Desktop) *permission.Desktop {
	for _, c := range in {
		if c != nil && c.DenyCode == permission.CodeCuaAppBlockedByUser {
			return c
		}
	}
	return nil
}

// isBenignCmdCaretEchoSegment reports whether a cmd.exe segment marked unsafe
// solely due to `^` caret escapes is a pure non-piped, non-redirected `echo`
// statement containing no command separators, variable expansions, parens, or
// newlines (e.g. `echo ^a^a...`).
func isBenignCmdCaretEchoSegment(seg windowsShellSegment, headExe string) bool {
	if seg.pipedOut || seg.hasRedirect {
		return false
	}
	lowHead := asciiLowerString(strings.TrimSpace(headExe))
	if lowHead != "echo" && lowHead != "echo." {
		return false
	}
	raw := seg.rawText
	return strings.IndexByte(raw, '&') < 0 &&
		strings.IndexByte(raw, '|') < 0 &&
		strings.IndexByte(raw, '<') < 0 &&
		strings.IndexByte(raw, '>') < 0 &&
		strings.IndexByte(raw, '%') < 0 &&
		strings.IndexByte(raw, '!') < 0 &&
		strings.IndexByte(raw, '(') < 0 &&
		strings.IndexByte(raw, ')') < 0 &&
		strings.IndexByte(raw, '\n') < 0 &&
		strings.IndexByte(raw, '\r') < 0
}

// isPurePowerShellRunspaceChain reports whether raw consists solely of
// `[PowerShell]::Create()` followed by chained `.AddCommand(...)`,
// `.AddArgument(...)`, `.AddStatement()`, `.AddScript(...)`, `.Invoke()`, or
// `.BeginInvoke()` calls with no external variables, scriptblocks, backticks,
// or trailing shell commands. When true, analyzePowerShellDotExecMethodsIndexed
// has already parsed 100% of the AST so redundant plain fallback rescans can be
// skipped safely.
func isPurePowerShellRunspaceChain(raw string) bool {
	s := strings.TrimSpace(raw)
	const prefix = "[powershell]::create()"
	if len(s) < len(prefix) || !strings.EqualFold(s[:len(prefix)], prefix) {
		return false
	}
	if strings.IndexByte(s, '$') >= 0 || strings.IndexByte(s, '`') >= 0 ||
		strings.IndexByte(s, '{') >= 0 || strings.IndexByte(s, '}') >= 0 ||
		strings.IndexByte(s, ';') >= 0 || strings.IndexByte(s, '|') >= 0 ||
		strings.IndexByte(s, '&') >= 0 || strings.IndexByte(s, '<') >= 0 ||
		strings.IndexByte(s, '>') >= 0 || strings.IndexByte(s, '\n') >= 0 ||
		strings.IndexByte(s, '\r') >= 0 || strings.IndexByte(s, '%') >= 0 {
		return false
	}
	n := len(s)
	i := len(prefix)
	for i < n {
		if s[i] != '.' {
			return false
		}
		i++
		mStart := i
		for i < n && isASCIIIdentChar(s[i]) {
			i++
		}
		if i == mStart || i >= n || s[i] != '(' {
			return false
		}
		switch asciiLowerString(s[mStart:i]) {
		case "addcommand", "addargument", "addstatement", "addscript", "invoke", "begininvoke":
		default:
			return false
		}
		// Advance past balanced `(...)` respecting quotes.
		depth := 0
		inQuote := byte(0)
		for i < n {
			ch := s[i]
			if inQuote != 0 {
				if ch == inQuote {
					if i+1 < n && s[i+1] == inQuote {
						i += 2
						continue
					}
					inQuote = 0
				}
				i++
				continue
			}
			if ch == '\'' || ch == '"' {
				inQuote = ch
			} else if ch == '(' {
				depth++
			} else if ch == ')' {
				depth--
				if depth == 0 {
					i++
					break
				}
			}
			i++
		}
		if depth != 0 || inQuote != 0 {
			return false
		}
	}
	return true
}

func analyzeCmdForFSubcommandsDedup(raw string, depth int) []*permission.Desktop {
	forFSubs := extractAllWindowsCmdForFSubcommands(raw)
	if len(forFSubs) == 0 {
		return nil
	}
	var seen map[string]struct{}
	if len(forFSubs) > 1 {
		seen = make(map[string]struct{}, min(len(forFSubs), 16))
	}
	var out []*permission.Desktop
	for _, forFSub := range forFSubs {
		if seen != nil {
			if _, dup := seen[forFSub]; dup {
				continue
			}
			seen[forFSub] = struct{}{}
		}
		out = append(out, extractWindowsCommandArgCandidatesWithFallback(forFSub, true, depth+1, false)...)
	}
	return out
}

// tokenizeWindowsShellStringFast tokenizes a Windows shell command line using
// zero-copy string slices for common tokens and falling back to strings.Builder
// only when doubled-quote escapes (`""` / `”`) appear inside a quoted token.
func tokenizeWindowsShellStringFast(input string) []string {
	var tokens []string
	var cur strings.Builder
	useBuilder := false
	tokStart := -1
	flush := func(end int) {
		if useBuilder {
			if cur.Len() > 0 {
				tokens = append(tokens, cur.String())
				cur.Reset()
			}
			useBuilder = false
			tokStart = -1
			return
		}
		if tokStart >= 0 && end > tokStart {
			tokens = append(tokens, input[tokStart:end])
		}
		tokStart = -1
	}
	inQuote := byte(0)
	n := len(input)
	for i := 0; i < n; i++ {
		ch := input[i]
		if inQuote != 0 {
			if ch == inQuote {
				if i+1 < n && input[i+1] == inQuote {
					if !useBuilder {
						cur.Reset()
						if tokStart >= 0 && i > tokStart {
							cur.WriteString(input[tokStart:i])
						}
						useBuilder = true
					}
					cur.WriteByte(ch)
					i++
					continue
				}
				flush(i)
				inQuote = 0
				continue
			}
			if useBuilder {
				cur.WriteByte(ch)
			} else if tokStart < 0 {
				tokStart = i
			}
			continue
		}
		switch ch {
		case '"', '\'':
			flush(i)
			inQuote = ch
		case ' ', '\t', '\r', '\n', '&', '|', ';', '(', ')', ',', '<', '>':
			flush(i)
		case '=':
			var curStr string
			if useBuilder {
				curStr = cur.String()
			} else if tokStart >= 0 {
				curStr = input[tokStart:i]
			}
			if strings.Contains(curStr, "://") {
				if useBuilder {
					cur.WriteByte(ch)
				} else if tokStart < 0 {
					tokStart = i
				}
			} else {
				flush(i)
			}
		default:
			if useBuilder {
				cur.WriteByte(ch)
			} else if tokStart < 0 {
				tokStart = i
			}
		}
	}
	flush(n)
	return tokens
}

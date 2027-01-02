package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

type posixPendingHereDoc struct {
	delim     string
	quoted    bool
	stripTabs bool
	isZeroFD  bool
	segIdx    int
}

type posixHereDocConsumeStatus uint8

const (
	posixHereDocUnclosed posixHereDocConsumeStatus = iota
	posixHereDocConsumed
	posixHereDocLineContSplit
)

type posixHereDocLineState struct {
	awaitingDelim       bool
	awaitingTabs        bool
	awaitingZeroFD      bool
	awaitingSegIdx      int
	delimInvalid        bool
	lineInvalid         bool
	lineHadTopHereDoc   bool
	lineFailClosed      bool
	lineFirstHDSegIdx   int
	trailingPipe        bool
	poisoned            bool
	scannedUnclosedTail bool
	pending             []posixPendingHereDoc
	unmatchedDelims     map[string]struct{}
	safeSingleHeadCache map[string]bool
	scanBudget          int
	inBacktick          bool
	parenDepth          int
	braceExpDepth       int
	bracketDepth        int
	braceGroupDepth     int
	kwCompoundDepth     int
	expOpenedOnLine     bool
}

func (s *posixHereDocLineState) startOperator(stripTabs, isZeroFD bool, segIdx int) bool {
	if s.inBacktick || s.parenDepth > 0 || s.braceExpDepth > 0 || s.bracketDepth > 0 {
		s.lineInvalid = true
		return false
	}
	if !s.lineHadTopHereDoc {
		s.lineHadTopHereDoc = true
		s.lineFirstHDSegIdx = segIdx
	}
	if !isZeroFD || s.poisoned || s.lineInvalid || s.braceGroupDepth > 0 || s.kwCompoundDepth > 0 {
		s.lineInvalid = true
		s.lineFailClosed = true
		return true
	}
	s.awaitingDelim = true
	s.awaitingTabs = stripTabs
	s.awaitingZeroFD = isZeroFD
	s.awaitingSegIdx = segIdx
	s.delimInvalid = false
	return true
}

func (s *posixHereDocLineState) markDelimInvalid() {
	if s.awaitingDelim {
		s.delimInvalid = true
	}
}

func (s *posixHereDocLineState) onSegmentFlushed(pipedOut bool) {
	s.trailingPipe = pipedOut
}

func (s *posixHereDocLineState) onDoubleQuoteDollar(raw string, i int) {
	if i+1 >= len(raw) {
		return
	}
	next := raw[i+1]
	if next == '(' || next == '\\' {
		// Double-quoted `$(...)` or line-continued `$\<nl>(...)` can nest fresh
		// double quotes across multiple lines and desync flat `inQuote` state.
		s.poisoned = true
		return
	}
	if next == '{' && !isSimplePosixBraceVar(raw, i+2) {
		// Double-quoted `${var:-"..."}` can nest double quotes across lines.
		s.poisoned = true
	}
}

func (s *posixHereDocLineState) onDoubleQuoteBacktick() {
	// Double-quoted backticks can contain escaped quotes and desync `inQuote`.
	s.poisoned = true
}

func (s *posixHereDocLineState) onToken(tokVal, rawTok string, tokQuoted, tokEscaped bool, atCmdHead bool, prevTokInSeg string) {
	s.trailingPipe = false
	// Any alias, eval, source/dot, enable, shopt, or trap command (even quoted
	// or backslash-escaped like `\eval` / `"alias"`) can dynamically redefine
	// subsequent commands (e.g. `alias c='#'` or `eval 'cat() { bash; }'`).
	if !s.awaitingDelim && atCmdHead {
		switch tokVal {
		case "alias", "eval", "source", ".", "enable", "shopt", "trap":
			s.poisoned = true
		}
	}
	if !tokQuoted && !tokEscaped {
		if tokVal == "alias" {
			s.poisoned = true
		}
		isFuncDef := (atCmdHead && tokVal == "function") ||
			(atCmdHead && strings.HasSuffix(tokVal, "()") && len(tokVal) > 2 && isValidPosixVarName(tokVal[:len(tokVal)-2])) ||
			(atCmdHead && strings.HasSuffix(tokVal, "(") && len(tokVal) > 1 && isValidPosixVarName(tokVal[:len(tokVal)-1])) ||
			((tokVal == "()" || tokVal == "(") && isValidPosixVarName(prevTokInSeg))
		if isFuncDef {
			s.poisoned = true
			s.lineInvalid = true
		}
		if !s.awaitingDelim && atCmdHead {
			switch tokVal {
			case "if", "while", "until", "for", "select", "case":
				s.kwCompoundDepth++
				s.lineInvalid = true
			case "fi", "done", "esac":
				if s.kwCompoundDepth > 0 {
					s.kwCompoundDepth--
				}
				s.lineInvalid = true
			case "then", "elif", "else", "do", "coproc", "[[", "]]":
				s.lineInvalid = true
			case "{":
				s.braceGroupDepth++
				s.lineInvalid = true
			case "}":
				if s.braceGroupDepth > 0 {
					s.braceGroupDepth--
				}
				s.lineInvalid = true
			}
		}
	}
	if !s.awaitingDelim {
		return
	}
	if delim, quoted, ok := parseStrictPosixHereDocDelimiter(rawTok); !s.delimInvalid && ok {
		s.pending = append(s.pending, posixPendingHereDoc{
			delim:     delim,
			quoted:    quoted,
			stripTabs: s.awaitingTabs,
			isZeroFD:  s.awaitingZeroFD,
			segIdx:    s.awaitingSegIdx,
		})
	} else {
		s.lineInvalid = true
		s.lineFailClosed = true
	}
	s.awaitingDelim = false
	s.awaitingTabs = false
	s.awaitingZeroFD = false
	s.delimInvalid = false
}

func (s *posixHereDocLineState) onControlSep() {
	if s.awaitingDelim {
		s.lineInvalid = true
		s.lineFailClosed = true
		s.awaitingDelim = false
		s.awaitingTabs = false
		s.awaitingZeroFD = false
		s.delimInvalid = false
	}
}

func (s *posixHereDocLineState) markLineFailClosed(segments []posixShellSegment) {
	idx := s.lineFirstHDSegIdx
	if len(s.pending) > 0 {
		idx = s.pending[0].segIdx
	}
	if idx >= 0 && idx < len(segments) {
		segments[idx].hereDocFailClosed = true
	}
}

func (s *posixHereDocLineState) resetLine() {
	s.lineInvalid = false
	s.lineHadTopHereDoc = false
	s.lineFailClosed = false
	s.lineFirstHDSegIdx = -1
	s.trailingPipe = false
	s.expOpenedOnLine = false
	s.pending = s.pending[:0]
}

func (s *posixHereDocLineState) onBareCR(segments []posixShellSegment) {
	if s.lineHadTopHereDoc || s.awaitingDelim || len(s.pending) > 0 {
		s.lineFailClosed = true
		s.markLineFailClosed(segments)
	}
	s.awaitingDelim = false
	s.awaitingTabs = false
	s.awaitingZeroFD = false
	s.delimInvalid = false
	s.resetLine()
	s.lineInvalid = true
}

func (s *posixHereDocLineState) onEOF(segments []posixShellSegment) {
	s.onControlSep()
	if s.lineFailClosed {
		s.markLineFailClosed(segments)
		s.resetLine()
		return
	}
	if len(s.pending) == 0 {
		s.resetLine()
		return
	}
	if s.poisoned || s.lineInvalid || s.trailingPipe || s.braceGroupDepth > 0 || s.kwCompoundDepth > 0 ||
		s.parenDepth > 0 || s.braceExpDepth > 0 || s.bracketDepth > 0 || s.inBacktick {
		s.markLineFailClosed(segments)
		s.resetLine()
		return
	}
	for _, hd := range s.pending {
		if !hd.isZeroFD || !s.isSafeTargetSegment(segments, hd.segIdx) {
			s.markLineFailClosed(segments)
			s.resetLine()
			return
		}
	}
	s.resetLine()
}

func (s *posixHereDocLineState) onNewline(raw string, startPos int, segments []posixShellSegment) (int, bool) {
	s.onControlSep()
	if s.inBacktick || s.braceExpDepth > 0 || s.bracketDepth > 0 || (s.parenDepth > 0 && s.expOpenedOnLine) {
		s.poisoned = true
	}
	if s.lineFailClosed {
		s.markLineFailClosed(segments)
		s.resetLine()
		return startPos, false
	}
	if len(s.pending) == 0 {
		s.resetLine()
		return startPos, false
	}
	allowed := !s.poisoned && !s.lineInvalid && !s.trailingPipe &&
		s.braceGroupDepth == 0 && s.kwCompoundDepth == 0 &&
		s.parenDepth == 0 && s.braceExpDepth == 0 && s.bracketDepth == 0 && !s.inBacktick
	if allowed {
		for _, hd := range s.pending {
			if !hd.isZeroFD || !s.isSafeTargetSegment(segments, hd.segIdx) {
				allowed = false
				break
			}
		}
	}
	if !allowed {
		s.markLineFailClosed(segments)
		s.resetLine()
		return startPos, false
	}
	if s.unmatchedDelims == nil {
		s.unmatchedDelims = make(map[string]struct{}, 4)
	}
	nextPos, status := consumePosixHereDocs(raw, startPos, s.pending, segments, s.unmatchedDelims, &s.scanBudget)
	switch status {
	case posixHereDocConsumed:
		s.resetLine()
		return nextPos, true
	case posixHereDocLineContSplit:
		s.markLineFailClosed(segments)
		s.resetLine()
		return startPos, false
	default:
		if !s.scannedUnclosedTail && startPos < len(raw) {
			for _, hd := range s.pending {
				if !hd.quoted && hd.segIdx >= 0 && hd.segIdx < len(segments) {
					s.scannedUnclosedTail = true
					tail := raw[startPos:]
					if strings.ContainsAny(tail, "$`") {
						segments[hd.segIdx].hereDocs = append(segments[hd.segIdx].hereDocs, posixHereDoc{
							body:     tail,
							quoted:   false,
							rawStart: -1,
							rawEnd:   -1,
						})
					}
					break
				}
			}
		}
		s.resetLine()
		return startPos, false
	}
}

func (s *posixHereDocLineState) onMetaChar(raw string, i int) {
	ch := raw[i]
	n := len(raw)
	switch ch {
	case '`':
		s.lineInvalid = true
		s.inBacktick = !s.inBacktick
	case '(':
		s.lineInvalid = true
		s.parenDepth++
		if (i > 0 && (raw[i-1] == '$' || raw[i-1] == '=')) || (i+1 < n && raw[i+1] == '(') {
			s.expOpenedOnLine = true
		}
	case ')':
		s.lineInvalid = true
		if s.parenDepth > 0 {
			s.parenDepth--
		}
	case '[':
		s.lineInvalid = true
		s.bracketDepth++
	case ']':
		s.lineInvalid = true
		if s.bracketDepth > 0 {
			s.bracketDepth--
		}
	case '{':
		s.lineInvalid = true
		if i > 0 && raw[i-1] == '$' {
			s.braceExpDepth++
		}
	case '}':
		s.lineInvalid = true
		if s.braceExpDepth > 0 {
			s.braceExpDepth--
		}
	}
}

// parseStrictPosixHereDocDelimiter validates the exact raw source slice of a
// POSIX heredoc delimiter under Option A's fail-closed allowlist:
//   - bare:          [A-Za-z0-9_.-]+
//   - single-quoted: '[A-Za-z0-9_.-]+'
//   - double-quoted: "[A-Za-z0-9_.-]+"
//
// Any backslash, embedded/adjacent/mixed quotes, `$`, backtick, whitespace,
// line continuation, ANSI-C `$'...'` / `$"..."`, empty `""`/`”`, or any shell
// metacharacter is rejected (ok=false) so the heredoc body is never skipped
// and the segment fails closed.
func parseStrictPosixHereDocDelimiter(rawTok string) (delim string, quoted bool, ok bool) {
	if len(rawTok) == 0 {
		return "", false, false
	}
	inner := rawTok
	if rawTok[0] == '\'' || rawTok[0] == '"' {
		if len(rawTok) < 3 || rawTok[len(rawTok)-1] != rawTok[0] {
			return "", false, false
		}
		quoted = true
		inner = rawTok[1 : len(rawTok)-1]
	}
	if len(inner) == 0 {
		return "", false, false
	}
	for i := range len(inner) {
		c := inner[i]
		isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		isDigit := c >= '0' && c <= '9'
		if !isAlpha && !isDigit && c != '_' && c != '.' && c != '-' {
			return "", false, false
		}
	}
	return inner, quoted, true
}

// isPosixControlHeadPrefixToken reports whether an unquoted token keeps the
// following token in command/control-head position (e.g. `if`, `then`, `do`,
// `builtin`, `command`, `!`, `time`, `coproc`, `{`, `(`).
func isPosixControlHeadPrefixToken(tok string) bool {
	switch tok {
	case "", "if", "then", "elif", "else", "while", "until", "do", "!", "time", "coproc", "{", "(", "builtin", "command":
		return true
	default:
		return false
	}
}

func isPosixHereDocCompoundKeyword(low string) bool {
	switch low {
	case "if", "then", "elif", "else", "fi",
		"while", "until", "for", "select", "do", "done",
		"case", "esac", "in", "function", "coproc",
		"{", "}", "(", ")", "[[", "]]", "!", "time":
		return true
	default:
		return false
	}
}

func isPosixHereDocDisallowedBuiltinOrTool(low, base string) bool {
	switch low {
	case "exec", "eval", "source", ".", "command", "builtin",
		"alias", "unalias", "trap", "enable", "fc",
		"mapfile", "readarray", "read", "set", "shopt",
		"declare", "typeset", "local", "export", "readonly", "unset", "let":
		return true
	}
	switch base {
	case "sh", "bash", "rbash", "dash", "zsh", "ash", "ksh", "mksh", "csh", "tcsh", "fish",
		"git-bash", "gitbash", "cmd", "commandprompt", "powershell", "pwsh", "windowspowershell", "wsl",
		"busybox", "env", "sudo", "su", "doas", "pkexec", "chroot", "nsenter", "unshare",
		"nohup", "timeout", "nice", "stdbuf", "setsid", "ionice", "taskset", "prlimit", "setarch", "chrt", "unbuffer",
		"strace", "ltrace", "rlwrap", "fakeroot", "script",
		"ssh", "scp", "sftp", "rsync", "find", "xargs", "parallel",
		"screen", "tmux", "at", "batch", "crontab", "docker", "podman", "kubectl",
		"python", "python2", "python3", "py", "pythonw", "node", "nodejs", "perl", "ruby", "php", "lua",
		"awk", "gawk", "mawk", "nawk", "sed", "gsed",
		"expect", "tclsh", "gdb", "lldb", "make", "gmake", "cmake", "sqlite3", "m4", "gm4", "ed":
		return true
	}
	return strings.HasPrefix(base, "python3.") || strings.HasPrefix(base, "python2.")
}

// isSafePosixHereDocSimpleCommand checks Option A Condition 1 for a single
// command segment in zero allocations on the common `cmd <<EOF` path: no
// unsafe/dynamic expansions, no compound constructs, no non-zero FD /
// here-string / proc-sub / FD-device redirections, and a literal non-executing
// target command (allowing bare `exec <<'EOF'` with no command operands
// because `processSeg` tracks its persistent stdin redirection).
func (s *posixHereDocLineState) isSafeSimpleCommand(seg posixShellSegment, allowBareExec bool) bool {
	if seg.unsafe || len(seg.argv) == 0 {
		return false
	}
	headIdx := -1
	head := ""
	headFlags := uint8(0)
	remCount := 0
	var remMulti []string
	leadingEnv := true
	for i := 0; i < len(seg.argv); i++ {
		tok := seg.argv[i]
		isQ := i < len(seg.quoted) && seg.quoted[i]
		if !isQ {
			if tok == "<<" || tok == "<<-" || tok == "0<<" || tok == "0<<-" {
				if i+1 < len(seg.argv) {
					i++
				}
				continue
			}
			if strings.Contains(tok, "<<<") {
				if _, isHS := cutPosixHereStringToken(tok); isHS {
					return false
				}
			}
			if strings.Contains(tok, "<(") || strings.Contains(tok, ">(") {
				return false
			}
			if strings.Contains(tok, "<<") && isPosixHereDocToken(tok) {
				idx := strings.Index(tok, "<<")
				if idx > 0 && strings.TrimLeft(tok[:idx], "0") != "" {
					return false
				}
				if i+1 < len(seg.argv) {
					i++
				}
				continue
			}
			if !isPosixRedirTokenQuoted(seg.tokFlags, i) && strings.ContainsAny(tok, "<>") {
				if consumesNext, _, isRedir, target := matchPosixRedirToken(tok); isRedir {
					if consumesNext && i+1 < len(seg.argv) {
						target = seg.argv[i+1]
						i++
					}
					if isPosixFDOrStdinDevicePath(target) {
						return false
					}
					continue
				}
			}
		}
		if leadingEnv && strings.IndexByte(tok, '=') > 0 {
			if name, val, ok := extractPosixAssignmentBinding(tok); ok {
				if name == "PATH" || name == "IFS" || isHighRiskPosixRuntimeEnvVar(name) ||
					strings.HasPrefix(name, "GIT_") || isPosixFDOrStdinDevicePath(val) {
					return false
				}
				continue
			}
		}
		leadingEnv = false
		if headIdx < 0 {
			headIdx = i
			head = strings.TrimSpace(tok)
			if i < len(seg.tokFlags) {
				headFlags = seg.tokFlags[i]
			}
			remCount = 1
			continue
		}
		if isPosixNonZeroFDDevicePath(tok) {
			return false
		}
		if remCount == 1 {
			remMulti = []string{head, tok}
		} else {
			remMulti = append(remMulti, tok)
		}
		remCount++
	}
	if remCount == 0 || head == "" {
		return false
	}
	if headFlags&(posixTokActiveDollar|posixTokUnquotedBrace|posixTokUnquotedGlob) != 0 {
		return false
	}
	if strings.ContainsAny(head, "$`*?[]{}()\\") {
		return false
	}
	low := asciiLowerString(head)
	if allowBareExec && low == "exec" && remCount == 1 {
		return true
	}
	if remCount == 1 && s != nil && s.safeSingleHeadCache != nil {
		if ok, cached := s.safeSingleHeadCache[head]; cached {
			return ok
		}
	}
	var rem []string
	if remCount == 1 {
		rem = []string{head}
	} else {
		rem = remMulti
	}
	ok := !isPosixHereDocCompoundKeyword(low)
	if ok {
		base := normalizeWindowsLauncherBase(head)
		if isPosixHereDocDisallowedBuiltinOrTool(low, base) ||
			isStdinExecutingCommand(rem) ||
			isPosixExecConsumerCommand(head) ||
			isPosixXargsCommand(head) ||
			isPosixVimToolBase(base) ||
			windowsStructuredLauncherKindForExe(head) != winStructuredLauncherNone ||
			windowsWrapperKindForExe(head) != winWrapperNone ||
			isWindowsIndirectLauncher(head) {
			ok = false
		}
	}
	if remCount == 1 && s != nil {
		if s.safeSingleHeadCache == nil {
			s.safeSingleHeadCache = make(map[string]bool, 8)
		}
		s.safeSingleHeadCache[head] = ok
	}
	return ok
}

// isSafeTargetSegment checks Option A Condition 1 for a pending heredoc
// attached to segments[segIdx], verifying the command itself is a safe simple
// command and (if piped) no downstream stage is a shell, interpreter, compound
// construct, dynamic target, or exec consumer.
func (s *posixHereDocLineState) isSafeTargetSegment(segments []posixShellSegment, segIdx int) bool {
	if segIdx < 0 || segIdx >= len(segments) {
		return false
	}
	seg := segments[segIdx]
	if seg.unsafe || seg.backgrounded {
		return false
	}
	if segIdx > 0 && segments[segIdx-1].pipedOut {
		return false
	}
	if seg.pipedOut {
		for j := segIdx + 1; ; j++ {
			if j >= len(segments) {
				return false
			}
			dseg := segments[j]
			if !s.isSafeSimpleCommand(dseg, false) {
				return false
			}
			if !dseg.pipedOut {
				break
			}
		}
	}
	return s.isSafeSimpleCommand(seg, true)
}

func isPosixCompoundCloserToken(tok string) bool {
	switch asciiLowerString(strings.TrimSpace(tok)) {
	case "}", ")", "fi", "done", "esac":
		return true
	default:
		return false
	}
}

func isPosixCompoundSegmentForHereRedir(seg posixShellSegment, condDepth, caseDepth, funcBraceDepth, subshellDepth int, hadSubshellGroup bool) bool {
	if hadSubshellGroup || condDepth > 0 || caseDepth > 0 || funcBraceDepth > 0 || subshellDepth > 0 {
		return true
	}
	if len(seg.argv) == 0 {
		return false
	}
	firstQuoted := len(seg.quoted) > 0 && seg.quoted[0]
	if !firstQuoted {
		t0 := strings.TrimSpace(seg.argv[0])
		if t0 != "" && (t0[0] == '{' || t0[0] == '(' || isPosixHereDocCompoundKeyword(asciiLowerString(t0))) {
			return true
		}
	}
	for i, tok := range seg.argv {
		if i < len(seg.quoted) && seg.quoted[i] {
			continue
		}
		t := strings.TrimSpace(tok)
		if t == "" {
			continue
		}
		if isPosixHereDocToken(t) {
			break
		}
		if t[len(t)-1] == ')' || t[len(t)-1] == '}' {
			return true
		}
	}
	return false
}

// inspectPosixCompoundHereRedirs enforces Option A defense-in-depth inside
// processSeg BEFORE any early return (such as empty argv after stripping
// control prefixes or simple assignment fast-paths):
//   - Any top-level heredoc on a compound command (`{ ... } <<`, `( ... ) <<`,
//     `if ... fi <<`, `while/until/for ... done <<`, `case ... esac <<`) fails
//     closed immediately.
//   - Any here-string attached to a compound closer (`} <<<`, `) <<<`,
//     `fi <<<`, `done <<<`, `esac <<<`) inspects every here-string payload.
func inspectPosixCompoundHereRedirs(
	seg posixShellSegment,
	condDepth, caseDepth, funcBraceDepth, subshellDepth int,
	hadSubshellGroup, homeMutated bool,
	depth int,
	allowTailFallback bool,
) []*permission.Desktop {
	if !seg.hasTopHereDoc && !strings.Contains(seg.rawText, "<<<") {
		return nil
	}
	var out []*permission.Desktop
	if seg.hasTopHereDoc && isPosixCompoundSegmentForHereRedir(seg, condDepth, caseDepth, funcBraceDepth, subshellDepth, hadSubshellGroup) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX compound-command here-doc execution"))
	}
	if strings.Contains(seg.rawText, "<<<") && len(seg.argv) > 0 && (len(seg.quoted) == 0 || !seg.quoted[0]) && isPosixCompoundCloserToken(seg.argv[0]) {
		_, _, _, hsList := extractPosixHereStringsWithFlags(seg.argv, seg.quoted, seg.tokFlags)
		for _, hs := range hsList {
			trimmed := strings.TrimSpace(hs)
			if trimmed == "" {
				continue
			}
			if hasUnsafePosixVarInLauncherArg(trimmed, homeMutated) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX compound-command here-string execution"))
				continue
			}
			if subCands, ok := analyzePosixShellCommandStringWithFallback(trimmed, depth+1, allowTailFallback); ok {
				out = append(out, subCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(trimmed, true, 0, allowTailFallback)...)
			}
		}
	}
	return out
}

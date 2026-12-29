package reminder

import "strings"

const (
	maxRawGitInspectDepth = 2
	maxRawBraceExpansions = 32
	maxRawBraceSteps      = 64
	maxRawProgramLen      = 7
)

var (
	rawShellOrEvalTargets = []string{
		"sh", "bash", "dash", "zsh", "ash", "ksh", "csh", "tcsh", "fish", "eval", "trap",
	}
	rawWrapperTargets = []string{
		"env", "nohup", "nice", "timeout", "stdbuf", "setsid",
		"xargs", "chrt", "ionice", "taskset", "watch", "busybox",
	}
)

// hasGlobbedOrBracedRawGitCommand provides defense-in-depth inside
// hasUnsafeRawGitInvocation by detecting globbed, braced, or obfuscated git
// executable paths (such as /usr/bin/g[i]t, /usr/bin/g?t, /usr/bin/g*t,
// /{usr,bin}/git, and /usr/bin/g{i,o}t) in command position, including across
// chains, substitutions, wrappers, and nested shell -c scripts.
func hasGlobbedOrBracedRawGitCommand(command string, depth int) bool {
	if depth > maxRawGitInspectDepth {
		return true
	}
	segments, embedded := splitLooseRawShellSegmentsForGit(command)
	for _, sub := range embedded {
		if hasGlobbedOrBracedRawGitCommand(sub, depth+1) {
			return true
		}
	}
	for _, seg := range segments {
		words, ok := tokenizeRawShellWords(seg)
		if !ok {
			return true
		}
		if inspectRawGitWords(words, depth) {
			return true
		}
	}
	return false
}

func splitLooseRawShellSegmentsForGit(command string) (segments, embedded []string) {
	start := 0
	var quote byte
	for i := 0; i < len(command); {
		ch := command[i]
		if quote == '\'' {
			if ch == '\'' {
				quote = 0
			}
			i++
			continue
		}
		if quote == '"' {
			if ch == '\\' && i+1 < len(command) {
				i += 2
				continue
			}
			if ch == '"' {
				quote = 0
				i++
				continue
			}
			if ch == '$' && i+1 < len(command) && command[i+1] == '(' {
				inner, next := extractDollarParenSub(command, i+2)
				embedded = append(embedded, inner)
				i = next
				continue
			}
			if ch == '`' {
				inner, next := extractBacktickSub(command, i+1)
				embedded = append(embedded, inner)
				i = next
				continue
			}
			i++
			continue
		}
		if ch == '\\' && i+1 < len(command) {
			i += 2
			continue
		}
		if ch == '\'' || ch == '"' {
			quote = ch
			i++
			continue
		}
		if ch == '$' && i+1 < len(command) && command[i+1] == '(' {
			inner, next := extractDollarParenSub(command, i+2)
			embedded = append(embedded, inner)
			i = next
			continue
		}
		if ch == '`' {
			inner, next := extractBacktickSub(command, i+1)
			embedded = append(embedded, inner)
			i = next
			continue
		}
		if (ch == '>' || ch == '<') && i+1 < len(command) && command[i+1] == '&' {
			i += 2
			continue
		}
		if ch == '>' && i+1 < len(command) && command[i+1] == '|' {
			i += 2
			continue
		}
		if ch == '&' && i+1 < len(command) && command[i+1] == '>' {
			i += 2
			if i < len(command) && command[i] == '>' {
				i++
			}
			continue
		}
		// Keep brace expansions glued inside a word (e.g. /usr/bin/g{i,o}t,
		// /{usr,bin}/git) intact; only split on standalone brace-group tokens.
		if ch == '{' || ch == '}' {
			prevSep := i == 0 || command[i-1] == ' ' || command[i-1] == '\t' || command[i-1] == ';' || command[i-1] == '\n'
			nextSep := i+1 >= len(command) || command[i+1] == ' ' || command[i+1] == '\t' || command[i+1] == ';' || command[i+1] == '\n'
			if prevSep && nextSep {
				if i > start {
					segments = append(segments, command[start:i])
				}
				start = i + 1
			}
			i++
			continue
		}
		switch ch {
		case ';', '&', '|', '(', ')', '\n', '\r':
			if i > start {
				segments = append(segments, command[start:i])
			}
			start = i + 1
		}
		i++
	}
	if start < len(command) {
		segments = append(segments, command[start:])
	}
	return segments, embedded
}

func extractDollarParenSub(command string, start int) (string, int) {
	depth := 1
	var quote byte
	i := start
	for i < len(command) {
		ch := command[i]
		if quote == '\'' {
			if ch == '\'' {
				quote = 0
			}
			i++
			continue
		}
		if quote == '"' {
			if ch == '\\' && i+1 < len(command) {
				i += 2
				continue
			}
			if ch == '"' {
				quote = 0
			}
			i++
			continue
		}
		if ch == '\\' && i+1 < len(command) {
			i += 2
			continue
		}
		if ch == '\'' || ch == '"' {
			quote = ch
			i++
			continue
		}
		if ch == '(' {
			depth++
		} else if ch == ')' {
			depth--
			if depth == 0 {
				return command[start:i], i + 1
			}
		}
		i++
	}
	return command[start:], len(command)
}

func extractBacktickSub(command string, start int) (string, int) {
	var b strings.Builder
	i := start
	for i < len(command) {
		ch := command[i]
		if ch == '\\' && i+1 < len(command) {
			b.WriteByte(command[i+1])
			i += 2
			continue
		}
		if ch == '`' {
			return b.String(), i + 1
		}
		b.WriteByte(ch)
		i++
	}
	return b.String(), len(command)
}

var (
	rawStripAllQuoteSlashReplacer = strings.NewReplacer("'", "", "\"", "", "\\", "")
	rawStripQuoteOnlyReplacer     = strings.NewReplacer("'", "", "\"", "")
)

type globAtomKind uint8

const (
	globAtomLiteral globAtomKind = iota
	globAtomAny
	globAtomStar
	globAtomClass
)

type globAtom struct {
	kind globAtomKind
	lit  byte
	mask [4]uint64
}

type parsedGlob struct {
	atoms      []globAtom
	minLen     int
	hasStar    bool
	impossible bool
}

type rawProgramMatcher struct {
	patterns []parsedGlob
}

func inspectRawGitWords(words []rawShellWord, depth int) bool {
	i := 0
	for i < len(words) {
		tok := words[i].value
		raw := words[i].raw
		if tok == "" && raw == "" {
			i++
			continue
		}
		if isRedir, consumesNext := parseRawRedirectionToken(raw); isRedir {
			if consumesNext {
				i += 2
			} else {
				i++
			}
			continue
		}
		if isRawEnvAssignment(tok) {
			i++
			continue
		}
		matcher, ok := compileRawProgramMatcher(raw, tok)
		if !ok {
			return true
		}
		if matcher.matches("git") {
			return true
		}
		if matcher.matchesAny(rawShellOrEvalTargets) {
			for j := i + 1; j < len(words); j++ {
				if hasGlobbedOrBracedRawGitCommand(words[j].value, depth+1) {
					return true
				}
			}
			return false
		}
		if isRawWrapperKeywordLiteral(tok) || matcher.matchesAny(rawWrapperTargets) {
			for j := i + 1; j < len(words); j++ {
				argMatcher, argOK := compileRawProgramMatcher(words[j].raw, words[j].value)
				if !argOK || argMatcher.matches("git") {
					return true
				}
				if hasGlobbedOrBracedRawGitCommand(words[j].value, depth+1) {
					return true
				}
			}
			return false
		}
		return false
	}
	return false
}

func isRawWrapperKeywordLiteral(tok string) bool {
	lower := strings.TrimSuffix(strings.ToLower(rawCommandBase(tok)), ".exe")
	switch lower {
	case "if", "then", "else", "elif", "do", "while", "until", "!",
		"env", "command", "builtin", "exec", "nohup", "time", "nice",
		"timeout", "stdbuf", "setsid", "xargs", "chrt", "ionice", "taskset", "watch", "busybox", "coproc":
		return true
	default:
		return false
	}
}

func compileRawProgramMatcher(raw, tok string) (rawProgramMatcher, bool) {
	tokens := make([]string, 0, 2)
	if raw != "" {
		tokens = append(tokens, raw)
	}
	if tok != "" && tok != raw {
		tokens = append(tokens, tok)
	}
	if len(tokens) == 0 {
		return rawProgramMatcher{}, true
	}

	seen := make(map[string]struct{}, 8)
	patterns := make([]parsedGlob, 0, 4)
	for _, token := range tokens {
		alts, ok := expandBraceAlternatives(token, maxRawBraceExpansions)
		if !ok {
			return rawProgramMatcher{}, false
		}
		for _, alt := range alts {
			c1, c2 := normalizeRawAltCandidates(alt)
			for idx := range 2 {
				cand := c1
				if idx == 1 {
					if c2 == c1 {
						continue
					}
					cand = c2
				}
				base := trimExeSuffixFold(rawCommandBase(cand))
				if base == "" {
					continue
				}
				if _, exists := seen[base]; exists {
					continue
				}
				seen[base] = struct{}{}
				pg := parseGlobPattern(base, maxRawProgramLen)
				if !pg.impossible {
					patterns = append(patterns, pg)
				}
			}
		}
	}
	return rawProgramMatcher{patterns: patterns}, true
}

func trimExeSuffixFold(s string) string {
	if len(s) >= 4 && strings.EqualFold(s[len(s)-4:], ".exe") {
		return s[:len(s)-4]
	}
	return s
}

func (m rawProgramMatcher) matches(target string) bool {
	for i := range m.patterns {
		if m.patterns[i].matchesFold(target) {
			return true
		}
	}
	return false
}

func (m rawProgramMatcher) matchesAny(targets []string) bool {
	if len(m.patterns) == 0 {
		return false
	}
	for _, target := range targets {
		if m.matches(target) {
			return true
		}
	}
	return false
}

func normalizeRawAltCandidates(alt string) (string, string) {
	if !strings.ContainsAny(alt, `'"\`) {
		return alt, alt
	}
	return rawStripAllQuoteSlashReplacer.Replace(alt),
		rawStripQuoteOnlyReplacer.Replace(strings.ReplaceAll(alt, `\`, "/"))
}

func rawTokenCouldMatchProgram(token, target string) bool {
	if token == "" {
		return false
	}
	alts, ok := expandBraceAlternatives(token, maxRawBraceExpansions)
	if !ok {
		return true
	}
	seen := make(map[string]struct{}, len(alts))
	for _, alt := range alts {
		c1, c2 := normalizeRawAltCandidates(alt)
		for idx := range 2 {
			cand := c1
			if idx == 1 {
				if c2 == c1 {
					continue
				}
				cand = c2
			}
			base := trimExeSuffixFold(rawCommandBase(cand))
			if base == "" {
				continue
			}
			if _, exists := seen[base]; exists {
				continue
			}
			seen[base] = struct{}{}
			if shellGlobCouldMatchFold(base, target) {
				return true
			}
		}
	}
	return false
}

func expandBraceAlternatives(s string, maxOut int) ([]string, bool) {
	steps := maxRawBraceSteps
	return expandBraceAlternativesBounded(s, maxOut, &steps)
}

func expandBraceAlternativesBounded(s string, maxOut int, steps *int) ([]string, bool) {
	if maxOut <= 0 {
		return nil, false
	}
	openIdx := strings.IndexByte(s, '{')
	if openIdx < 0 {
		return []string{s}, true
	}
	if *steps <= 0 {
		return nil, false
	}
	*steps--
	depth := 0
	closeIdx := -1
	var parts []string
	partStart := openIdx + 1
	for i := openIdx; i < len(s); i++ {
		switch s[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				closeIdx = i
				parts = append(parts, s[partStart:i])
			}
		case ',':
			if depth == 1 {
				parts = append(parts, s[partStart:i])
				partStart = i + 1
			}
		}
		if closeIdx >= 0 {
			break
		}
	}
	if closeIdx < 0 {
		return nil, false
	}
	prefix := s[:openIdx]
	suffix := s[closeIdx+1:]
	if len(parts) == 1 {
		inner := parts[0]
		if strings.Contains(inner, "..") {
			return expandBraceAlternativesBounded(prefix+"*"+suffix, maxOut, steps)
		}
		return expandBraceAlternativesBounded(prefix+inner+suffix, maxOut, steps)
	}
	var out []string
	for _, part := range parts {
		sub, ok := expandBraceAlternativesBounded(prefix+part+suffix, maxOut-len(out), steps)
		if !ok {
			return nil, false
		}
		out = append(out, sub...)
		if len(out) > maxOut {
			return nil, false
		}
	}
	return out, true
}

// shellGlobCouldMatch evaluates whether a POSIX shell glob pattern matches
// target using exact case-sensitive ASCII character classes in strictly linear
// preprocessing + O(atoms*len(target)) DP.
func shellGlobCouldMatch(pattern, target string) bool {
	return parseGlobPattern(pattern, len(target)).matches(target)
}

// shellGlobCouldMatchFold evaluates whether a POSIX shell glob pattern can
// match target under ASCII case-insensitive filesystem folding without altering
// [:lower:] or [:upper:] character class bitmaps.
func shellGlobCouldMatchFold(pattern, target string) bool {
	return parseGlobPattern(pattern, len(target)).matchesFold(target)
}

// parseGlobPattern compiles a POSIX shell glob pattern into linear atoms in
// strict O(len(pattern)) time, precomputing matching bracket closes once so
// pathological sequences of unclosed '[' or '[:' never trigger O(N^2) scans.
// When maxTargetLen > 0 and the pattern requires more than maxTargetLen bytes
// to match, parsing stops early and returns parsedGlob{impossible: true}.
func parseGlobPattern(pattern string, maxTargetLen int) parsedGlob {
	var bracketScan []int
	bracketBase := -1
	noCloseBracket := false
	bracketChecked := false

	atoms := make([]globAtom, 0, min(len(pattern), 16))
	minLen := 0
	hasStar := false

	for i := 0; i < len(pattern); {
		switch pattern[i] {
		case '*':
			hasStar = true
			if len(atoms) == 0 || atoms[len(atoms)-1].kind != globAtomStar {
				atoms = append(atoms, globAtom{kind: globAtomStar})
			}
			i++
		case '?':
			minLen++
			if maxTargetLen > 0 && minLen > maxTargetLen {
				return parsedGlob{impossible: true}
			}
			atoms = append(atoms, globAtom{kind: globAtomAny})
			i++
		case '[':
			minLen++
			if maxTargetLen > 0 && minLen > maxTargetLen {
				return parsedGlob{impossible: true}
			}
			endIdx := -1
			if !noCloseBracket {
				k := i + 1
				if k < len(pattern) && (pattern[k] == '!' || pattern[k] == '^') {
					k++
				}
				if k < len(pattern) && pattern[k] == ']' {
					k++
				}
				if k < len(pattern) {
					if !bracketChecked {
						bracketChecked = true
						tail := pattern[i:]
						if strings.IndexByte(tail, ']') < 0 {
							noCloseBracket = true
						} else if strings.Contains(tail, "[:") {
							bracketBase = i
							bracketScan = precomputeGlobBracketCloses(tail)
						}
					}
					if !noCloseBracket {
						if bracketScan != nil {
							if relIdx := k - bracketBase; relIdx >= 0 && relIdx < len(bracketScan) {
								if relEnd := bracketScan[relIdx]; relEnd >= 0 {
									endIdx = bracketBase + relEnd
								}
							}
						} else if rel := strings.IndexByte(pattern[k:], ']'); rel >= 0 {
							endIdx = k + rel
						} else {
							noCloseBracket = true
						}
					}
				}
			}
			if endIdx < 0 {
				atoms = append(atoms, globAtom{kind: globAtomLiteral, lit: '['})
				i++
			} else {
				atoms = append(atoms, globAtom{
					kind: globAtomClass,
					mask: buildGlobBracketMask(pattern[i+1 : endIdx]),
				})
				i = endIdx + 1
			}
		default:
			minLen++
			if maxTargetLen > 0 && minLen > maxTargetLen {
				return parsedGlob{impossible: true}
			}
			atoms = append(atoms, globAtom{kind: globAtomLiteral, lit: pattern[i]})
			i++
		}
	}
	return parsedGlob{
		atoms:   atoms,
		minLen:  minLen,
		hasStar: hasStar,
	}
}

// precomputeGlobBracketCloses computes, in a single O(N) right-to-left pass,
// the index of the closing ']' reachable from each index j while skipping
// embedded [:...:] POSIX character classes, or -1 when unclosed.
func precomputeGlobBracketCloses(pattern string) []int {
	n := len(pattern)
	scan := make([]int, n+1)
	scan[n] = -1
	colonClose := -1 // smallest k >= j+2 with pattern[k:k+2] == ":]", or -1
	for j := n - 1; j >= 0; j-- {
		if j+3 < n && pattern[j+2] == ':' && pattern[j+3] == ']' {
			colonClose = j + 2
		}
		if pattern[j] == '[' && j+1 < n && pattern[j+1] == ':' && colonClose >= 0 {
			scan[j] = scan[colonClose+2]
		} else if pattern[j] == ']' {
			scan[j] = j
		} else {
			scan[j] = scan[j+1]
		}
	}
	return scan
}

func (g parsedGlob) matches(target string) bool {
	return g.matchTarget(target, false)
}

func (g parsedGlob) matchesFold(target string) bool {
	return g.matchTarget(target, true)
}

func (g parsedGlob) matchTarget(target string, foldASCII bool) bool {
	if g.impossible || g.minLen > len(target) || (!g.hasStar && g.minLen != len(target)) {
		return false
	}
	n := len(target)
	var dpBuf, nextBuf [32]bool
	var dp, next []bool
	if n+1 <= len(dpBuf) {
		dp = dpBuf[:n+1]
		next = nextBuf[:n+1]
	} else {
		dp = make([]bool, n+1)
		next = make([]bool, n+1)
	}
	dp[0] = true

	for _, atom := range g.atoms {
		clear(next)
		anyTrue := false
		switch atom.kind {
		case globAtomStar:
			for j := 0; j <= n; j++ {
				if dp[j] || (j > 0 && next[j-1]) {
					next[j] = true
					anyTrue = true
				}
			}
		case globAtomAny:
			for j := 1; j <= n; j++ {
				if dp[j-1] {
					next[j] = true
					anyTrue = true
				}
			}
		case globAtomLiteral:
			for j := 1; j <= n; j++ {
				matched := target[j-1] == atom.lit
				if foldASCII {
					matched = asciiLowerByte(target[j-1]) == asciiLowerByte(atom.lit)
				}
				if dp[j-1] && matched {
					next[j] = true
					anyTrue = true
				}
			}
		case globAtomClass:
			for j := 1; j <= n; j++ {
				matched := globMaskContains(atom.mask, target[j-1])
				if foldASCII {
					matched = globMaskContainsFold(atom.mask, target[j-1])
				}
				if dp[j-1] && matched {
					next[j] = true
					anyTrue = true
				}
			}
		}
		if !anyTrue {
			return false
		}
		dp, next = next, dp
	}
	return dp[n]
}

func buildGlobBracketMask(classExpr string) [4]uint64 {
	var mask [4]uint64
	if classExpr == "" {
		return mask
	}
	negated := false
	i := 0
	if classExpr[0] == '!' || classExpr[0] == '^' {
		negated = true
		i = 1
	}
	noMoreClasses := false
	nextClassEnd := -1
	for i < len(classExpr) {
		if !noMoreClasses && classExpr[i] == '[' && i+1 < len(classExpr) && classExpr[i+1] == ':' {
			if nextClassEnd < i+2 {
				rel := strings.Index(classExpr[i+2:], ":]")
				if rel < 0 {
					noMoreClasses = true
				} else {
					nextClassEnd = i + 2 + rel
				}
			}
			if !noMoreClasses && nextClassEnd >= i+2 {
				className := classExpr[i+2 : nextClassEnd]
				if !addPOSIXCharClassBits(&mask, className) {
					// Fail closed on unrecognized POSIX character classes even when negated.
					return [4]uint64{^uint64(0), ^uint64(0), ^uint64(0), ^uint64(0)}
				}
				i = nextClassEnd + 2
				continue
			}
		}
		if i+2 < len(classExpr) && classExpr[i+1] == '-' {
			lo, hi := classExpr[i], classExpr[i+2]
			if lo <= hi {
				setGlobBitRange(&mask, lo, hi)
			}
			i += 3
			continue
		}
		setGlobBit(&mask, classExpr[i])
		i++
	}
	if negated {
		for k := range mask {
			mask[k] = ^mask[k]
		}
	}
	return mask
}

func setGlobBit(mask *[4]uint64, ch byte) {
	mask[ch>>6] |= uint64(1) << (ch & 63)
}

func globMaskContains(mask [4]uint64, ch byte) bool {
	return mask[ch>>6]&(uint64(1)<<(ch&63)) != 0
}

func globMaskContainsFold(mask [4]uint64, ch byte) bool {
	if globMaskContains(mask, ch) {
		return true
	}
	if ch >= 'a' && ch <= 'z' {
		return globMaskContains(mask, ch-('a'-'A'))
	}
	if ch >= 'A' && ch <= 'Z' {
		return globMaskContains(mask, ch+('a'-'A'))
	}
	return false
}

func setGlobBitRange(mask *[4]uint64, lo, hi byte) {
	if lo > hi {
		return
	}
	for word := lo >> 6; word <= hi>>6; word++ {
		start := uint(0)
		if word == lo>>6 {
			start = uint(lo & 63)
		}
		end := uint(63)
		if word == hi>>6 {
			end = uint(hi & 63)
		}
		width := end - start + 1
		var bits uint64
		if width == 64 {
			bits = ^uint64(0)
		} else {
			bits = ((uint64(1) << width) - 1) << start
		}
		mask[word] |= bits
	}
}

func addPOSIXCharClassBits(mask *[4]uint64, name string) bool {
	switch name {
	case "alpha":
		setGlobBitRange(mask, 'a', 'z')
		setGlobBitRange(mask, 'A', 'Z')
		return true
	case "lower":
		setGlobBitRange(mask, 'a', 'z')
		return true
	case "upper":
		setGlobBitRange(mask, 'A', 'Z')
		return true
	case "alnum":
		setGlobBitRange(mask, 'a', 'z')
		setGlobBitRange(mask, 'A', 'Z')
		setGlobBitRange(mask, '0', '9')
		return true
	case "blank":
		setGlobBit(mask, ' ')
		setGlobBit(mask, '\t')
		return true
	case "cntrl":
		setGlobBitRange(mask, 0x00, 0x1f)
		setGlobBit(mask, 0x7f)
		return true
	case "word":
		setGlobBitRange(mask, 'a', 'z')
		setGlobBitRange(mask, 'A', 'Z')
		setGlobBitRange(mask, '0', '9')
		setGlobBit(mask, '_')
		return true
	case "digit":
		setGlobBitRange(mask, '0', '9')
		return true
	case "xdigit":
		setGlobBitRange(mask, '0', '9')
		setGlobBitRange(mask, 'a', 'f')
		setGlobBitRange(mask, 'A', 'F')
		return true
	case "graph":
		setGlobBitRange(mask, 0x21, 0x7e)
		return true
	case "print":
		setGlobBitRange(mask, 0x20, 0x7e)
		return true
	case "punct":
		setGlobBitRange(mask, 0x21, 0x2f)
		setGlobBitRange(mask, 0x3a, 0x40)
		setGlobBitRange(mask, 0x5b, 0x60)
		setGlobBitRange(mask, 0x7b, 0x7e)
		return true
	case "space":
		setGlobBitRange(mask, 0x09, 0x0d)
		setGlobBit(mask, ' ')
		return true
	case "ascii":
		setGlobBitRange(mask, 0x00, 0x7f)
		return true
	default:
		return false
	}
}

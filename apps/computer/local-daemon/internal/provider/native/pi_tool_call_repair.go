package native

import (
	"encoding/json"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	piRawToolCallMaxScanBytes   = 256 * 1024
	piRawToolCallMaxDetectBytes = 32 * 1024 * 1024
	piRawToolCallMaxBlockBytes  = 32 * 1024

	piRawToolCallOpenTag        = "<tool_call>"
	piRawToolCallCloseTag       = "</tool_call>"
	piRawSpecialToolCallOpenTag = "<|tool_call|>"
	piRawSpecialToolCallClose   = "<|/tool_call|>"
)

type piRawToolCallBlock struct {
	Kind string
	Raw  string
}

type piRawToolCallScan struct {
	Blocks               []piRawToolCallBlock
	Malformed            bool
	ExceededBounds       bool
	UnclosedJSONLike     bool
	UnrecoveredCandidate bool
	scanSteps            int
}

func piIsByokOrGatewayToken(token string) bool {
	t := strings.ToLower(strings.TrimSpace(token))
	if t == "" {
		return false
	}
	if IsByokPiProvider(t) || piIsExternalGatewayProvider(t) {
		return true
	}
	if rest, ok := strings.CutPrefix(t, "localmodels-library/"); ok {
		if IsByokPiProvider(rest) || piIsExternalGatewayProvider(rest) {
			return true
		}
		if seg, _, hasSlash := strings.Cut(rest, "/"); hasSlash {
			if IsByokPiProvider(seg) || piIsExternalGatewayProvider(seg) {
				return true
			}
		}
	}
	return false
}

func piModelIDIsByokOrGateway(id string) bool {
	m := strings.ToLower(strings.TrimSpace(id))
	if m == "" {
		return false
	}
	if piIsByokOrGatewayToken(m) || strings.HasSuffix(m, "/localmodels-byok") {
		return true
	}
	if head, rest, ok := strings.Cut(m, "/"); ok {
		return piIsByokOrGatewayToken(head) || (head == "localmodels-library" && piModelIDIsByokOrGateway(rest))
	}
	return false
}

func piIsCanonicalLocalProvider(provider string) bool {
	p := strings.ToLower(strings.TrimSpace(provider))
	if p == "" || piIsByokOrGatewayToken(p) {
		return false
	}
	if rest, ok := strings.CutPrefix(p, "localmodels-library/"); ok {
		return strings.TrimSpace(rest) != "" && !piIsByokOrGatewayToken(rest)
	}
	switch {
	case p == "localmodels", p == "localmodels-library", p == "localmodels-llm",
		strings.HasPrefix(p, "localmodels-lib-"),
		p == "omlx", p == "o-mlx", p == "omlx-server", p == "omlx-serve",
		p == "omlx_managed", p == "omlx_attached",
		p == "mlx", p == "mlx-lm", p == "ollama",
		p == "llama.cpp", p == "llamacpp", p == "llama-cpp",
		p == "lmstudio", p == "lm-studio",
		p == "polystrata", p == "strata", p == "strata-poly":
		return true
	default:
		return false
	}
}

// IsLocalRawToolCallModel reports whether a Pi turn targets a canonical local
// inference runtime (matching internal/localmodels/source.go). Authoritative
// provider checks run first so cloud providers, BYOK endpoints, and external
// gateways always return false regardless of model ID substrings or localEngine.
func IsLocalRawToolCallModel(localEngine, pinnedModel, provider, model string) bool {
	return piIsLocalRawToolCallModel(localEngine, pinnedModel, provider, model)
}

func piIsLocalRawToolCallModel(localEngine, pinnedModel, provider, model string) bool {
	p := strings.ToLower(strings.TrimSpace(provider))
	m := strings.ToLower(strings.TrimSpace(model))
	pinned := strings.ToLower(strings.TrimSpace(pinnedModel))
	if pinned == "pi-default" || pinned == "default" {
		pinned = ""
	}
	if m == "pi-default" || m == "default" {
		m = ""
	}
	if p != "" {
		return piIsCanonicalLocalProvider(p) && !piModelIDIsByokOrGateway(m)
	}
	if m != "" {
		if piModelIDIsByokOrGateway(m) {
			return false
		}
		if mp, rest, ok := strings.Cut(m, "/"); ok && strings.TrimSpace(mp) != "" {
			return piIsCanonicalLocalProvider(mp) && !piModelIDIsByokOrGateway(rest)
		}
	}
	if pinned != "" {
		if piModelIDIsByokOrGateway(pinned) {
			return false
		}
		if pp, rest, ok := strings.Cut(pinned, "/"); ok && strings.TrimSpace(pp) != "" {
			return piIsCanonicalLocalProvider(pp) && !piModelIDIsByokOrGateway(rest)
		}
		return piIsCanonicalLocalProvider(pinned)
	}
	return normalizePiLocalEngine(localEngine) != ""
}

func piAsciiLowerByte(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

func piMatchesASCIICaseInsensitiveAt(text string, pos int, lowerTarget string) bool {
	n := len(lowerTarget)
	if pos < 0 || pos+n > len(text) {
		return false
	}
	for i := 0; i < n; i++ {
		if piAsciiLowerByte(text[pos+i]) != lowerTarget[i] {
			return false
		}
	}
	return true
}

func piLineBreakWidth(text string, pos, limit int) int {
	if pos >= limit {
		return 0
	}
	if text[pos] == '\n' {
		return 1
	}
	if text[pos] == '\r' {
		if pos+1 < limit && text[pos+1] == '\n' {
			return 2
		}
		return 1
	}
	return 0
}

func piIsTrimSpaceRune(r rune) bool {
	return unicode.IsSpace(r) || r == '\uFEFF'
}

func piIsPayloadIdentStart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func piIsPayloadIdentPart(b byte) bool {
	return piIsPayloadIdentStart(b) || (b >= '0' && b <= '9') || b == '-' || b == '.' || b == '/'
}

func piTrimToolPayloadBoundsCounted(s string) (start, end, steps int) {
	start, end = 0, len(s)
	for start < end {
		r, w := utf8.DecodeRuneInString(s[start:min(end, start+utf8.UTFMax)])
		steps += w
		if !piIsTrimSpaceRune(r) {
			break
		}
		start += w
	}
	for end > start {
		r, w := utf8.DecodeLastRuneInString(s[start:end])
		steps += w
		if !piIsTrimSpaceRune(r) {
			break
		}
		end -= w
	}
	return start, end, steps
}

func piUnwrapOptionalInnerJSONFenceCounted(body string) (inner string, hasInnerFence bool, steps int) {
	s, e, trimSteps := piTrimToolPayloadBoundsCounted(body)
	steps += trimSteps
	trimmed := body[s:e]
	if len(trimmed) < 3 || (trimmed[0] != '`' && trimmed[0] != '~') {
		return trimmed, false, steps
	}
	ch := trimmed[0]
	fenceLen := 0
	for fenceLen < len(trimmed) && trimmed[fenceLen] == ch {
		steps++
		fenceLen++
	}
	if fenceLen < 3 {
		return trimmed, false, steps
	}
	lineEnd, contentStart := -1, -1
	for i := fenceLen; i < len(trimmed); i++ {
		steps++
		if w := piLineBreakWidth(trimmed, i, len(trimmed)); w > 0 {
			lineEnd, contentStart = i, i+w
			break
		}
	}
	if lineEnd < 0 {
		hs, he, hSteps := piTrimToolPayloadBoundsCounted(trimmed[fenceLen:])
		steps += hSteps
		header := strings.ToLower(trimmed[fenceLen+hs : fenceLen+he])
		const jsonInfo = "json"
		if len(header) <= len(jsonInfo) && jsonInfo[:len(header)] == header {
			return "", true, steps
		}
		return trimmed, false, steps
	}
	hs, he, hSteps := piTrimToolPayloadBoundsCounted(trimmed[fenceLen:lineEnd])
	steps += hSteps
	if header := strings.ToLower(trimmed[fenceLen+hs : fenceLen+he]); header != "" && header != "json" {
		return trimmed, false, steps
	}
	rest := trimmed[contentStart:]
	if len(rest) >= fenceLen {
		matchesCloser := true
		for k := 0; k < fenceLen; k++ {
			steps++
			if rest[len(rest)-fenceLen+k] != ch {
				matchesCloser = false
				break
			}
		}
		if matchesCloser {
			before := rest[:len(rest)-fenceLen]
			for len(before) > 0 && (before[len(before)-1] == ' ' || before[len(before)-1] == '\t' || before[len(before)-1] == ch) {
				steps++
				before = before[:len(before)-1]
			}
			if len(before) == 0 || before[len(before)-1] == '\n' || before[len(before)-1] == '\r' {
				rest = before
			}
		}
	}
	is, ie, iSteps := piTrimToolPayloadBoundsCounted(rest)
	steps += iSteps
	return rest[is:ie], true, steps
}

func piPayloadLooksJSONLikeCounted(raw string) (bool, int) {
	steps, i, n := 0, 0, len(raw)
	for i < n {
		r, w := utf8.DecodeRuneInString(raw[i:min(n, i+utf8.UTFMax)])
		steps += w
		if !piIsTrimSpaceRune(r) {
			break
		}
		i += w
	}
	if i >= n {
		return false, steps
	}
	if raw[i] == '{' || raw[i] == '[' {
		return true, steps
	}
	if raw[i] != '`' && raw[i] != '~' {
		return false, steps
	}
	ch, fenceLen := raw[i], 0
	for i+fenceLen < n && raw[i+fenceLen] == ch {
		steps++
		fenceLen++
	}
	if fenceLen < 3 {
		return false, steps
	}
	lineEnd, contentStart := -1, -1
	for k := i + fenceLen; k < n; k++ {
		steps++
		if w := piLineBreakWidth(raw, k, n); w > 0 {
			lineEnd, contentStart = k, k+w
			break
		}
	}
	if lineEnd < 0 {
		return false, steps
	}
	hs, he, hSteps := piTrimToolPayloadBoundsCounted(raw[i+fenceLen : lineEnd])
	steps += hSteps
	if header := strings.ToLower(raw[i+fenceLen+hs : i+fenceLen+he]); header != "" && header != "json" {
		return false, steps
	}
	for contentStart < n {
		r, w := utf8.DecodeRuneInString(raw[contentStart:min(n, contentStart+utf8.UTFMax)])
		steps += w
		if !piIsTrimSpaceRune(r) {
			break
		}
		contentStart += w
	}
	return contentStart < n && (raw[contentStart] == '{' || raw[contentStart] == '['), steps
}

// piSpacedParenArgsLookStructured distinguishes spaced call expressions such as
// "read (path=fixture.txt)", "read (\"a.txt\")", or "read ()" from parenthetical
// prose citations such as "Config (call: read_file)", "Verified (read_file(path))",
// or "Checked (see read_file(path))".
func piSpacedParenArgsLookStructured(inner string) (bool, int) {
	steps, i, n := 0, 0, len(inner)
	for i < n && piIsJSONSpace(inner[i]) {
		steps++
		i++
	}
	if i >= n {
		return true, steps
	}
	switch inner[i] {
	case '{', '[':
		return true, steps + 1
	case '"', '\'':
		quote := inner[i]
		escaped := false
		for q := i + 1; q < n; q++ {
			steps++
			if escaped {
				escaped = false
			} else if inner[q] == '\\' {
				escaped = true
			} else if inner[q] == quote {
				r := q + 1
				for r < n && piIsJSONSpace(inner[r]) {
					steps++
					r++
				}
				return r >= n || inner[r] == ',', steps
			}
		}
		return true, steps
	}
	if !piIsPayloadIdentStart(inner[i]) {
		return false, steps + 1
	}
	k := i + 1
	for k < n && piIsPayloadIdentPart(inner[k]) {
		steps++
		k++
	}
	for k < n && (inner[k] == ' ' || inner[k] == '\t') {
		steps++
		k++
	}
	if k >= n {
		return false, steps
	}
	if inner[k] == '=' {
		return true, steps + 1
	}
	if inner[k] == ':' {
		v := k + 1
		for v < n && (inner[v] == ' ' || inner[v] == '\t') {
			steps++
			v++
		}
		if v < n {
			switch inner[v] {
			case '"', '\'', '{', '[', '`':
				return true, steps + 1
			}
		}
	}
	return false, steps
}

func piLooksKVValueTail(trimmed string, afterDelim int) (bool, int) {
	n := len(trimmed)
	steps, v := 1, afterDelim
	for v < n && (trimmed[v] == ' ' || trimmed[v] == '\t') {
		steps++
		v++
	}
	if v >= n {
		return true, steps
	}
	if trimmed[v] == '(' {
		return false, steps + 1
	}
	switch trimmed[v] {
	case '"', '\'', '{', '[', '`':
		return true, steps + 1
	}
	q := v
	for q < n {
		steps++
		c := trimmed[q]
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == ',' || c == ';' {
			break
		}
		q++
	}
	if q > v {
		r := q
		for r < n && (trimmed[r] == ' ' || trimmed[r] == '\t') {
			steps++
			r++
		}
		if r >= n || trimmed[r] == ',' || trimmed[r] == ';' || trimmed[r] == '\r' || trimmed[r] == '\n' {
			return true, steps
		}
	}
	return false, steps
}

func piLooksStructuredCallOrKV(trimmed string) (bool, int) {
	n := len(trimmed)
	if n == 0 || !piIsPayloadIdentStart(trimmed[0]) {
		return false, 1
	}
	steps, k := 1, 1
	for k < n && piIsPayloadIdentPart(trimmed[k]) {
		steps++
		k++
	}
	p := k
	for p < n && (trimmed[p] == ' ' || trimmed[p] == '\t') {
		steps++
		p++
	}
	if p >= n {
		return false, steps
	}
	if trimmed[p] == '(' {
		hasSpaceBeforeParen := p > k
		depth := 1
		var quote byte
		escaped := false
		closeParen := -1
		for idx := p + 1; idx < n; idx++ {
			steps++
			c := trimmed[idx]
			if quote != 0 {
				if escaped {
					escaped = false
				} else if c == '\\' {
					escaped = true
				} else if c == quote {
					quote = 0
				}
				continue
			}
			switch c {
			case '"', '\'':
				quote = c
			case '(':
				depth++
			case ')':
				depth--
				if depth == 0 {
					closeParen = idx
				}
			}
			if closeParen != -1 {
				break
			}
		}
		if closeParen == -1 {
			if !hasSpaceBeforeParen {
				return true, steps
			}
			ok, argSteps := piSpacedParenArgsLookStructured(trimmed[p+1:])
			return ok, steps + argSteps
		}
		r := closeParen + 1
		for r < n && (trimmed[r] == ' ' || trimmed[r] == '\t') {
			steps++
			r++
		}
		if r < n && trimmed[r] == ';' {
			steps++
			r++
			for r < n && (trimmed[r] == ' ' || trimmed[r] == '\t') {
				steps++
				r++
			}
		}
		if r < n {
			return false, steps
		}
		if hasSpaceBeforeParen {
			ok, argSteps := piSpacedParenArgsLookStructured(trimmed[p+1 : closeParen])
			return ok, steps + argSteps
		}
		return true, steps
	}
	if trimmed[p] == '=' || trimmed[p] == ':' {
		ok, kvSteps := piLooksKVValueTail(trimmed, p+1)
		return ok, steps + kvSteps
	}
	return false, steps
}

// piPayloadLooksToolAttempt reports whether a raw <tool_call> body looks like
// a valid, malformed, scalar-JSON, call-expression, key/value, or empty
// tool-call payload while preserving the plain-prose documentation exception
// (including parenthetical prose citations and embedded/terminal [1] or {name}).
func piPayloadLooksToolAttempt(raw string) bool {
	ok, _ := piPayloadLooksToolAttemptCounted(raw)
	return ok
}

func piPayloadLooksToolAttemptCounted(raw string) (bool, int) {
	trimmed, hasInnerFence, steps := piUnwrapOptionalInnerJSONFenceCounted(raw)
	if trimmed == "" || hasInnerFence {
		return true, steps
	}
	switch trimmed[0] {
	case '{', '[', '"', '<':
		return true, steps + 1
	}
	ok, callSteps := piLooksStructuredCallOrKV(trimmed)
	steps += callSteps
	if ok {
		return true, steps
	}
	hasSpace := false
	braceDepth, bracketDepth := 0, 0
	for i := 0; i < len(trimmed); i++ {
		steps++
		c := trimmed[i]
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
			hasSpace = true
			continue
		}
		if c == '"' {
			m := i + 1
			for m < len(trimmed) && (trimmed[m] == ' ' || trimmed[m] == '\t') {
				steps++
				m++
			}
			if m < len(trimmed) && trimmed[m] == ':' {
				return true, steps
			}
			continue
		}
		switch c {
		case '{', '[':
			if c == '{' {
				braceDepth++
			} else {
				bracketDepth++
			}
			m := i + 1
			for m < len(trimmed) && piIsJSONSpace(trimmed[m]) {
				steps++
				m++
			}
			if m < len(trimmed) && (trimmed[m] == '"' || trimmed[m] == '{' || trimmed[m] == '[') {
				return true, steps
			}
		case '}':
			if braceDepth == 0 {
				return true, steps
			}
			braceDepth--
		case ']':
			if bracketDepth == 0 {
				return true, steps
			}
			bracketDepth--
		case ':', '=':
			if braceDepth > 0 {
				return true, steps
			}
		}
	}
	if braceDepth > 0 || bracketDepth > 0 {
		return true, steps
	}
	if !hasSpace && len(trimmed) <= 64 && json.Valid([]byte(trimmed)) {
		return true, steps + len(trimmed)
	}
	return false, steps
}

func piScanTagHeaderClose(text string, afterName, limit int) (endPos int, selfClose, closed bool, steps int) {
	if afterName >= limit {
		return limit, false, false, 0
	}
	if text[afterName] == '>' {
		return afterName + 1, false, true, 1
	}
	var quote byte
	last := text[afterName]
	for cursor := afterName + 1; cursor < limit; cursor++ {
		steps++
		ch := text[cursor]
		if quote != 0 {
			if ch == quote {
				quote, last = 0, ch
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			quote, last = ch, ch
			continue
		}
		if ch == '>' {
			return cursor + 1, last == '/', true, steps
		}
		last = ch
	}
	return limit, false, false, steps
}

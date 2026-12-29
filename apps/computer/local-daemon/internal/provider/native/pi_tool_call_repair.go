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
	if trimmed[p] == '(' || trimmed[p] == '=' {
		return true, steps + 1
	}
	if trimmed[p] == ':' {
		steps++
		v := p + 1
		for v < n && (trimmed[v] == ' ' || trimmed[v] == '\t') {
			steps++
			v++
		}
		if v >= n {
			return true, steps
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
	}
	return false, steps
}

// piPayloadLooksToolAttempt reports whether a raw <tool_call> body looks like
// a valid, malformed, scalar-JSON, call-expression, key/value, or empty
// tool-call payload while preserving the plain-prose documentation exception
// (including embedded or terminal citations/placeholders such as [1] or {name}).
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

// piSkipLeadingPrivateSpanAt consumes a Stage A private XML reasoning block or
// Harmony channel/delimiter token starting at text[pos] == '<'.
func piSkipLeadingPrivateSpanAt(text string, pos, limit int) (endPos int, steps int, matched bool) {
	if pos >= limit || text[pos] != '<' {
		return pos, 0, false
	}
	j := pos + 1
	for j < limit && j-pos < piAngleLimit-1 && (piNameByte(text[j]) || text[j] == '|') {
		steps++
		j++
	}
	if j >= limit {
		return pos, steps, false
	}
	body, c := text[pos+1:j], text[j]

	if body != "" && piIsPrivateBlockTag(body) && (c == '>' || c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '/') {
		cursor, selfClose, closed, hdrSteps := piScanTagHeaderClose(text, j, limit)
		steps += hdrSteps
		if !closed || selfClose {
			return cursor, steps, true
		}
		stack := []string{strings.ToLower(body)}
		mismatch := false
		for cursor < limit {
			steps++
			if text[cursor] != '<' {
				cursor++
				continue
			}
			if cursor+2 < limit && text[cursor+1] == '/' {
				k := cursor + 2
				for k < limit && k-cursor < piAngleLimit && piNameByte(text[k]) {
					steps++
					k++
				}
				if k < limit && text[k] == '>' {
					if closeName := strings.ToLower(text[cursor+2 : k]); piIsPrivateBlockTag(closeName) || piToolTagNames[closeName] {
						cursor = k + 1
						if !mismatch && len(stack) > 0 && stack[len(stack)-1] == closeName {
							stack = stack[:len(stack)-1]
							if len(stack) == 0 {
								return cursor, steps, true
							}
						} else {
							mismatch = true
						}
						continue
					}
				}
			}
			k := cursor + 1
			for k < limit && k-cursor < piAngleLimit-1 && piNameByte(text[k]) {
				steps++
				k++
			}
			if k > cursor+1 && k < limit {
				nestedName, nc := strings.ToLower(text[cursor+1:k]), text[k]
				if (piIsPrivateBlockTag(nestedName) || piToolTagNames[nestedName]) &&
					(nc == '>' || nc == ' ' || nc == '\t' || nc == '\n' || nc == '\r' || nc == '/') {
					nextPos, nestedSelf, nestedClosed, attrSteps := piScanTagHeaderClose(text, k, limit)
					steps += attrSteps
					if !nestedClosed {
						return limit, steps, true
					}
					if !nestedSelf {
						if len(stack) >= piPrivateMaxDepth || mismatch {
							mismatch = true
						} else {
							stack = append(stack, nestedName)
						}
					}
					cursor = nextPos
					continue
				}
			}
			cursor++
		}
		return limit, steps, true
	}

	if c == '>' && len(body) >= 2 && body[0] == '|' {
		core := strings.Trim(body, "|")
		if core != "" && !strings.Contains(core, "|") {
			lowerCore, cursor := strings.ToLower(core), j+1
			switch lowerCore {
			case "end", "return", "final":
				if body[len(body)-1] == '|' {
					return cursor, steps, true
				}
			case "channel":
				nextPos, chanPrivate, chanSteps := piReadHarmonyChannelAfterHeader(text, cursor, limit)
				steps += chanSteps
				if !chanPrivate {
					return nextPos, steps, true
				}
				endIdx, supSteps := piSkipHarmonySuppressedChannel(text, nextPos, limit)
				return endIdx, steps + supSteps, true
			default:
				if lowerCore != "tool_call" && piPrivateDirectTokens[lowerCore] {
					endIdx, supSteps := piSkipHarmonySuppressedChannel(text, cursor, limit)
					return endIdx, steps + supSteps, true
				}
			}
		}
	}
	return pos, steps, false
}

func piReadHarmonyChannelAfterHeader(text string, pos, limit int) (nextPos int, isPrivate bool, steps int) {
	i := pos
	for i < limit {
		r, width := utf8.DecodeRuneInString(text[i:min(limit, i+utf8.UTFMax)])
		steps += width
		if unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) {
			i += width
			continue
		}
		break
	}
	nameStart := i
	for i < limit && piNameByte(text[i]) {
		steps++
		i++
	}
	name := strings.ToLower(text[nameStart:min(i, nameStart+128)])
	isPrivate = name != "" && name != "final"
	if piMatchesASCIICaseInsensitiveAt(text[:limit], i, "<|message|>") {
		steps += len("<|message|>")
		i += len("<|message|>")
	}
	return i, isPrivate, steps
}

func piSkipHarmonySuppressedChannel(text string, pos, limit int) (nextPos int, steps int) {
	channelOpen := true
	var xmlStack []string
	xmlMismatch := false
	for i := pos; i < limit; {
		steps++
		if text[i] != '<' {
			i++
			continue
		}
		if i+2 < limit && text[i+1] == '/' {
			k := i + 2
			for k < limit && k-i < piAngleLimit && piNameByte(text[k]) {
				steps++
				k++
			}
			if k < limit && text[k] == '>' {
				if closeName := strings.ToLower(text[i+2 : k]); piIsPrivateBlockTag(closeName) || piToolTagNames[closeName] {
					i = k + 1
					if !xmlMismatch && len(xmlStack) > 0 && xmlStack[len(xmlStack)-1] == closeName {
						xmlStack = xmlStack[:len(xmlStack)-1]
						if !channelOpen && len(xmlStack) == 0 {
							return i, steps
						}
					} else if len(xmlStack) > 0 {
						xmlMismatch = true
					}
					continue
				}
			}
		}
		k := i + 1
		for k < limit && k-i < piAngleLimit-1 && (piNameByte(text[k]) || text[k] == '|') {
			steps++
			k++
		}
		if k > i+1 && k < limit && text[i+1] != '|' {
			nestedName, nc := strings.ToLower(text[i+1:k]), text[k]
			if !strings.Contains(nestedName, "|") && (piIsPrivateBlockTag(nestedName) || piToolTagNames[nestedName]) &&
				(nc == '>' || nc == ' ' || nc == '\t' || nc == '\n' || nc == '\r' || nc == '/') {
				afterHdr, selfClose, closed, attrSteps := piScanTagHeaderClose(text, k, limit)
				steps += attrSteps
				if !closed {
					return limit, steps
				}
				if !selfClose {
					if len(xmlStack) >= piPrivateMaxDepth || xmlMismatch {
						xmlMismatch = true
					} else {
						xmlStack = append(xmlStack, nestedName)
					}
				}
				i = afterHdr
				continue
			}
		}
		if channelOpen && k < limit && text[k] == '>' {
			body := text[i+1 : k]
			if core := strings.Trim(body, "|"); core != "" && !strings.Contains(core, "|") && (body[0] == '|' || body[len(body)-1] == '|') {
				switch strings.ToLower(core) {
				case "end", "return", "final":
					if len(xmlStack) == 0 && !xmlMismatch {
						return k + 1, steps
					}
					channelOpen = false
					i = k + 1
					continue
				case "channel":
					afterChan, chanPrivate, chanSteps := piReadHarmonyChannelAfterHeader(text, k+1, limit)
					steps += chanSteps
					if !chanPrivate {
						if len(xmlStack) == 0 && !xmlMismatch {
							return afterChan, steps
						}
						channelOpen = false
						i = afterChan
						continue
					}
					i = afterChan
					continue
				}
			}
			i = k + 1
			continue
		}
		i++
	}
	return limit, steps
}

func piMatchToolCallTagOpenAt(text string, pos, limit int) (openLower, closeLower, kind string) {
	if pos >= limit || text[pos] != '<' {
		return "", "", ""
	}
	sub := text[:limit]
	if piMatchesASCIICaseInsensitiveAt(sub, pos, piRawToolCallOpenTag) {
		return piRawToolCallOpenTag, piRawToolCallCloseTag, "xml_tool_call"
	}
	if piMatchesASCIICaseInsensitiveAt(sub, pos, piRawSpecialToolCallOpenTag) {
		return piRawSpecialToolCallOpenTag, piRawSpecialToolCallClose, "special_tool_call"
	}
	return "", "", ""
}

type piToolCallFenceHeader struct {
	fenceChar    byte
	fenceLen     int
	contentStart int
	hasNewline   bool
}

func piMatchToolCallFenceOpenAt(text string, pos, limit int) (piToolCallFenceHeader, int, bool) {
	if pos >= limit || (text[pos] != '`' && text[pos] != '~') {
		return piToolCallFenceHeader{}, 0, false
	}
	ch := text[pos]
	steps, fenceLen := 0, 0
	for pos+fenceLen < limit && text[pos+fenceLen] == ch {
		steps++
		fenceLen++
	}
	if fenceLen < 3 {
		return piToolCallFenceHeader{}, steps, false
	}
	k := pos + fenceLen
	for k < limit && (text[k] == ' ' || text[k] == '\t') {
		steps++
		k++
	}
	const word = "tool_call"
	if k+len(word) > limit {
		return piToolCallFenceHeader{}, steps, false
	}
	for idx := 0; idx < len(word); idx++ {
		steps++
		if piAsciiLowerByte(text[k+idx]) != word[idx] {
			return piToolCallFenceHeader{}, steps, false
		}
	}
	k += len(word)
	for k < limit && (text[k] == ' ' || text[k] == '\t') {
		steps++
		k++
	}
	if k == limit {
		return piToolCallFenceHeader{fenceChar: ch, fenceLen: fenceLen, contentStart: limit}, steps, true
	}
	if w := piLineBreakWidth(text, k, limit); w > 0 {
		return piToolCallFenceHeader{fenceChar: ch, fenceLen: fenceLen, contentStart: k + w, hasNewline: true}, steps + w, true
	}
	return piToolCallFenceHeader{}, steps, false
}

func piIsASCIIAlnum(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func piHasWordRuneBefore(text string, pos, minStart int) bool {
	if pos <= minStart {
		return false
	}
	prev := text[pos-1]
	if piIsASCIIAlnum(prev) {
		return true
	}
	if prev < 0x80 {
		return false
	}
	r, _ := utf8.DecodeLastRuneInString(text[minStart:pos])
	return r != utf8.RuneError && (unicode.IsLetter(r) || unicode.IsNumber(r))
}

func piHasWordRuneAfter(text string, pos, limit int) bool {
	if pos >= limit {
		return false
	}
	next := text[pos]
	if piIsASCIIAlnum(next) {
		return true
	}
	if next < 0x80 {
		return false
	}
	r, _ := utf8.DecodeRuneInString(text[pos:min(limit, pos+utf8.UTFMax)])
	return r != utf8.RuneError && (unicode.IsLetter(r) || unicode.IsNumber(r))
}

func piIsDisallowedPreambleLineStart(text string, pos, limit int) (bool, int) {
	if pos >= limit {
		return true, 0
	}
	b := text[pos]
	switch b {
	case '>', '#', '`', '~', '<', '{', '}', '[', ']', '|', '=', '*', '_':
		return true, 1
	case '-', '+':
		if pos+1 >= limit {
			return true, 1
		}
		next := text[pos+1]
		return next == ' ' || next == '\t' || next == '\r' || next == '\n' || next == b, 2
	}
	if b >= '0' && b <= '9' {
		steps, d := 0, pos
		for d < limit && text[d] >= '0' && text[d] <= '9' && d-pos < 9 {
			steps++
			d++
		}
		if d > pos && d < limit && (text[d] == '.' || text[d] == ')') {
			steps++
			if d+1 >= limit || text[d+1] == ' ' || text[d+1] == '\t' || text[d+1] == '\r' || text[d+1] == '\n' {
				return true, steps
			}
		}
		return false, steps
	}
	return false, 1
}

func piIsDisallowedPreambleInlineByte(b byte) bool {
	switch b {
	case '`', '~', '>', '{', '}', '[', ']', '|', '*':
		return true
	default:
		return false
	}
}

func piFindTagBlockClose(text string, contentStart, textLimit int, openLower, closeLower string, maxBlockBytes int) (closePos int, nested bool, steps int) {
	limit := min(textLimit, contentStart+maxBlockBytes+len(closeLower))
	sub := text[:limit]
	inString, escaped, inKeyString, expectObjKey, prevIdent := false, false, false, false, false
	var lastStringByte byte
	var objMask uint64
	jsonDepth, sawJSONToken, afterColon, unquotedVal := 0, false, false, false
	ambiguousClose, fallbackClose := -1, -1

	for i := contentStart; i < limit; i++ {
		steps++
		ch := text[i]
		if ch == '<' {
			if !inString {
				if piMatchesASCIICaseInsensitiveAt(sub, i, closeLower) {
					if jsonDepth == 0 && !afterColon && !unquotedVal {
						return i, false, steps
					}
					if afterColon {
						unquotedVal = true
					}
					ambiguousClose = i
					afterColon = false
					expectObjKey = false
					prevIdent = false
					steps += len(closeLower) - 1
					i += len(closeLower) - 1
					continue
				}
				if piMatchesASCIICaseInsensitiveAt(sub, i, openLower) {
					if ambiguousClose != -1 {
						return ambiguousClose, false, steps
					}
					return -1, true, steps
				}
			} else if ambiguousClose != -1 {
				if piMatchesASCIICaseInsensitiveAt(sub, i, closeLower) {
					ambiguousClose = i
					inString, escaped, inKeyString, prevIdent, afterColon, unquotedVal = false, false, false, false, false, false
					lastStringByte = 0
					if jsonDepth == 0 {
						return i, false, steps
					}
					steps += len(closeLower) - 1
					i += len(closeLower) - 1
					continue
				}
				if piMatchesASCIICaseInsensitiveAt(sub, i, openLower) {
					return ambiguousClose, false, steps
				}
			} else if fallbackClose == -1 && piMatchesASCIICaseInsensitiveAt(sub, i, closeLower) {
				fallbackClose = i
			}
		}
		if i-contentStart > maxBlockBytes {
			return -1, false, steps
		}
		if inString {
			if escaped {
				escaped = false
			} else if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inString, prevIdent = false, false
				if inKeyString && lastStringByte == ':' {
					afterColon = true
				}
				inKeyString = false
				lastStringByte = 0
			} else {
				lastStringByte = ch
			}
			continue
		}
		if unquotedVal {
			if ch == '"' {
				unquotedVal = false
			}
			prevIdent, afterColon = false, false
			continue
		}
		switch ch {
		case '"':
			if !prevIdent {
				inString = true
				inKeyString = expectObjKey
				lastStringByte = 0
				sawJSONToken = true
			}
			expectObjKey, prevIdent, afterColon = false, false, false
		case '{':
			if jsonDepth >= 0 && jsonDepth < 64 {
				objMask |= uint64(1) << jsonDepth
			}
			jsonDepth++
			expectObjKey = true
			sawJSONToken = true
			prevIdent, afterColon = false, false
		case '[':
			if jsonDepth >= 0 && jsonDepth < 64 {
				objMask &^= uint64(1) << jsonDepth
			}
			jsonDepth++
			expectObjKey = false
			sawJSONToken = true
			prevIdent, afterColon = false, false
		case '}', ']':
			topIsObj := jsonDepth > 0 && jsonDepth <= 64 && (objMask&(uint64(1)<<(jsonDepth-1))) != 0
			mismatch := jsonDepth > 0 && jsonDepth <= 64 && ((ch == '}' && !topIsObj) || (ch == ']' && topIsObj))
			if afterColon || mismatch {
				unquotedVal = true
				afterColon = false
				expectObjKey = false
				prevIdent = false
				continue
			}
			if jsonDepth > 0 {
				jsonDepth--
			}
			expectObjKey, prevIdent, afterColon = false, false, false
		case ',':
			expectObjKey = jsonDepth > 0 && jsonDepth <= 64 && (objMask&(uint64(1)<<(jsonDepth-1))) != 0
			prevIdent, afterColon = false, false
		case ':':
			afterColon = sawJSONToken
			expectObjKey, prevIdent = false, false
		case ' ', '\t', '\n', '\r':
			prevIdent = false
		default:
			expectObjKey = false
			prevIdent = piNameByte(ch)
			afterColon = false
		}
	}
	if fallbackClose != -1 && ambiguousClose == -1 {
		attempt, attemptSteps := piPayloadLooksToolAttemptCounted(text[contentStart:fallbackClose])
		steps += attemptSteps
		if !attempt {
			return fallbackClose, false, steps
		}
	}
	return -1, false, steps
}

func piFindToolCallFenceClose(text string, contentStart, limit int, fenceChar byte, fenceLen int, maxBlockBytes int) (closeLineStart, closeEnd int, exceeded bool, steps int) {
	for lineCursor := contentStart; lineCursor < limit; {
		p, spaces, hasTab := lineCursor, 0, false
		for p < limit && (text[p] == ' ' || text[p] == '\t') {
			steps++
			if text[p] == '\t' {
				hasTab = true
			} else {
				spaces++
			}
			p++
		}
		if !hasTab && spaces <= 3 && p < limit && text[p] == fenceChar {
			count := 0
			for p+count < limit && text[p+count] == fenceChar {
				steps++
				count++
			}
			if count >= fenceLen {
				k := p + count
				for k < limit && (text[k] == ' ' || text[k] == '\t') {
					steps++
					k++
				}
				if k == limit {
					return lineCursor, limit, lineCursor-contentStart > maxBlockBytes, steps
				}
				if w := piLineBreakWidth(text, k, limit); w > 0 {
					return lineCursor, k + w, lineCursor-contentStart > maxBlockBytes, steps + w
				}
			}
		}
		if lineCursor-contentStart > maxBlockBytes {
			return -1, -1, true, steps
		}
		for p < limit {
			steps++
			if w := piLineBreakWidth(text, p, limit); w > 0 {
				p += w
				break
			}
			p++
		}
		lineCursor = p
		if lineCursor-contentStart > maxBlockBytes {
			return -1, -1, true, steps
		}
	}
	return -1, -1, limit-contentStart > maxBlockBytes, steps
}

func piReadLineIndent(text string, pos, limit int) (nextPos, spaces int, hasTab bool, steps int) {
	i := pos
	for i < limit && (text[i] == ' ' || text[i] == '\t') {
		steps++
		if text[i] == '\t' {
			hasTab = true
		} else {
			spaces++
		}
		i++
	}
	return i, spaces, hasTab, steps
}

// piExtractRawToolCallBlocks validates text against the single-pass linear O(n)
// positive allowlist grammar for raw local-model tool-call turns:
//   - Stage A: optional unindented (0..3 spaces, no tabs) leading private blocks
//   - Stage B: optional brief single-paragraph plain non-Markdown preamble
//   - Stage C: one or more top-level <tool_call>, <|tool_call|>, or ```tool_call
//     blocks separated only by ASCII whitespace through end-of-message.
func piExtractRawToolCallBlocks(text string) piRawToolCallScan {
	if len(text) == 0 {
		return piRawToolCallScan{}
	}
	var res piRawToolCallScan
	if len(text) > piRawToolCallMaxScanBytes {
		res.ExceededBounds = true
	}
	scanLimit := min(len(text), piRawToolCallMaxDetectBytes)

	steps, i, lineSpaces, lineHasTab := 0, 0, 0, false

	// Stage A: Optional unindented leading private reasoning/channel blocks.
	for i < scanLimit {
		nextPos, sp, tab, indSteps := piReadLineIndent(text, i, scanLimit)
		i, lineSpaces, lineHasTab, steps = nextPos, lineSpaces+sp, lineHasTab || tab, steps+indSteps
		if i >= scanLimit {
			res.scanSteps = steps
			return res
		}
		if w := piLineBreakWidth(text, i, scanLimit); w > 0 {
			steps, i, lineSpaces, lineHasTab = steps+w, i+w, 0, false
			continue
		}
		if lineHasTab || lineSpaces >= 4 {
			res.scanSteps = steps
			return res
		}
		if text[i] == '<' {
			if endPos, privSteps, ok := piSkipLeadingPrivateSpanAt(text, i, scanLimit); ok {
				steps, i = steps+privSteps, endPos
				if i >= scanLimit {
					res.scanSteps = steps
					return res
				}
				continue
			}
		}
		break
	}
	if i >= scanLimit {
		res.scanSteps = steps
		return res
	}

	isStageCLineOpener := func(pos int) bool {
		if _, _, kind := piMatchToolCallTagOpenAt(text, pos, scanLimit); kind != "" {
			return true
		}
		_, fenceSteps, ok := piMatchToolCallFenceOpenAt(text, pos, scanLimit)
		steps += fenceSteps
		return ok
	}

	stageCAtLineStart := true
	enterStageC := isStageCLineOpener(i)

	// Stage B: Optional single-paragraph plain non-Markdown preamble.
	if !enterStageC {
		preambleClosedByBlank := false
		for i < scanLimit {
			if preambleClosedByBlank {
				res.scanSteps = steps
				return res
			}
			badStart, startSteps := piIsDisallowedPreambleLineStart(text, i, scanLimit)
			steps += startSteps
			if badStart {
				res.scanSteps = steps
				return res
			}
			lineContentStart := i
			for i < scanLimit {
				if w := piLineBreakWidth(text, i, scanLimit); w > 0 {
					steps, i = steps+w, i+w
					break
				}
				steps++
				ch := text[i]
				if piIsDisallowedPreambleInlineByte(ch) {
					res.scanSteps = steps
					return res
				}
				if ch == '\\' {
					if i+1 >= scanLimit || text[i+1] == '\n' || text[i+1] == '\r' || piIsASCIIPunct(text[i+1]) {
						res.scanSteps = steps
						return res
					}
				} else if ch == '_' {
					if !piHasWordRuneBefore(text, i, lineContentStart) || !piHasWordRuneAfter(text, i+1, scanLimit) {
						res.scanSteps = steps
						return res
					}
				}
				if ch == '<' {
					if _, _, kind := piMatchToolCallTagOpenAt(text, i, scanLimit); kind != "" {
						stageCAtLineStart, enterStageC = false, true
						break
					}
					res.scanSteps = steps
					return res
				}
				i++
			}
			if enterStageC || i >= scanLimit {
				break
			}
			for {
				nextPos, sp, tab, indSteps := piReadLineIndent(text, i, scanLimit)
				i, lineSpaces, lineHasTab, steps = nextPos, sp, tab, steps+indSteps
				if i >= scanLimit {
					res.scanSteps = steps
					return res
				}
				if w := piLineBreakWidth(text, i, scanLimit); w > 0 {
					steps, i, preambleClosedByBlank = steps+w, i+w, true
					continue
				}
				break
			}
			if lineHasTab || lineSpaces >= 4 {
				res.scanSteps = steps
				return res
			}
			if isStageCLineOpener(i) {
				stageCAtLineStart, enterStageC = true, true
				break
			}
		}
	}
	if !enterStageC {
		res.scanSteps = steps
		return res
	}

	// Stage C: Strictly one or more top-level raw tool-call blocks to EOF.
	canOpenFence := stageCAtLineStart
	for i < scanLimit {
		if openLower, closeLower, kind := piMatchToolCallTagOpenAt(text, i, scanLimit); kind != "" {
			steps += len(openLower)
			contentStart := i + len(openLower)
			closePos, nested, tagSteps := piFindTagBlockClose(text, contentStart, scanLimit, openLower, closeLower, piRawToolCallMaxBlockBytes)
			steps += tagSteps
			if nested || closePos == -1 {
				res.UnrecoveredCandidate = true
				jsonLike, jlSteps := piPayloadLooksJSONLikeCounted(text[contentStart:min(scanLimit, contentStart+piRawToolCallMaxBlockBytes)])
				steps += jlSteps
				if !nested && len(text)-contentStart > piRawToolCallMaxBlockBytes {
					res.ExceededBounds = true
				} else {
					res.Malformed, res.UnclosedJSONLike = true, jsonLike
				}
				break
			}
			raw := text[contentStart:closePos]
			if len(raw) > piRawToolCallMaxBlockBytes {
				res.ExceededBounds, res.UnrecoveredCandidate = true, true
				break
			}
			res.Blocks = append(res.Blocks, piRawToolCallBlock{Kind: kind, Raw: raw})
			i = closePos + len(closeLower)
		} else if canOpenFence {
			fence, fenceSteps, ok := piMatchToolCallFenceOpenAt(text, i, scanLimit)
			steps += fenceSteps
			if !ok {
				res.Blocks, res.scanSteps = nil, steps
				return res
			}
			if !fence.hasNewline {
				res.UnrecoveredCandidate, res.Malformed = true, true
				break
			}
			closeLineStart, closeEnd, exceeded, bodySteps := piFindToolCallFenceClose(
				text, fence.contentStart, scanLimit, fence.fenceChar, fence.fenceLen, piRawToolCallMaxBlockBytes,
			)
			steps += bodySteps
			if exceeded {
				res.UnrecoveredCandidate, res.ExceededBounds = true, true
				break
			}
			if closeEnd == -1 {
				res.UnrecoveredCandidate, res.Malformed = true, true
				jsonLike, jlSteps := piPayloadLooksJSONLikeCounted(text[fence.contentStart:min(scanLimit, fence.contentStart+piRawToolCallMaxBlockBytes)])
				steps += jlSteps
				res.UnclosedJSONLike = jsonLike
				break
			}
			res.Blocks = append(res.Blocks, piRawToolCallBlock{Kind: "fenced_tool_call", Raw: text[fence.contentStart:closeLineStart]})
			i = closeEnd
		} else {
			res.Blocks, res.scanSteps = nil, steps
			return res
		}

		crossedLine := i > 0 && (text[i-1] == '\n' || text[i-1] == '\r')
		indentSpaces, hasTabIndent := 0, false
		for i < scanLimit {
			if w := piLineBreakWidth(text, i, scanLimit); w > 0 {
				steps, i, crossedLine, indentSpaces, hasTabIndent = steps+w, i+w, true, 0, false
				continue
			}
			if text[i] == ' ' || text[i] == '\t' {
				steps++
				if crossedLine {
					if text[i] == '\t' {
						hasTabIndent = true
					} else {
						indentSpaces++
					}
				}
				i++
				continue
			}
			r, width := utf8.DecodeRuneInString(text[i:min(scanLimit, i+utf8.UTFMax)])
			if r != utf8.RuneError && (unicode.IsSpace(r) || unicode.Is(unicode.Cf, r)) {
				steps += width
				i += width
				if r == '\u0085' || r == '\u2028' || r == '\u2029' {
					crossedLine, indentSpaces, hasTabIndent = true, 0, false
				}
				continue
			}
			break
		}
		if i >= scanLimit {
			break
		}
		sub := text[:scanLimit]
		for _, delim := range []string{"<|end|>", "<|return|>"} {
			if piMatchesASCIICaseInsensitiveAt(sub, i, delim) {
				steps, i = steps+len(delim), i+len(delim)
				for i < scanLimit {
					if text[i] == ' ' || text[i] == '\t' || text[i] == '\r' || text[i] == '\n' {
						steps++
						i++
						continue
					}
					r, width := utf8.DecodeRuneInString(text[i:min(scanLimit, i+utf8.UTFMax)])
					if r != utf8.RuneError && (unicode.IsSpace(r) || unicode.Is(unicode.Cf, r)) {
						steps += width
						i += width
						continue
					}
					break
				}
				if i < scanLimit {
					res.Blocks, res.scanSteps = nil, steps
					return res
				}
				break
			}
		}
		if i >= scanLimit {
			break
		}
		if crossedLine && (hasTabIndent || indentSpaces >= 4) {
			res.Blocks, res.scanSteps = nil, steps
			return res
		}
		canOpenFence = crossedLine
		if _, _, nextKind := piMatchToolCallTagOpenAt(text, i, scanLimit); nextKind != "" {
			continue
		}
		if canOpenFence {
			if _, _, ok := piMatchToolCallFenceOpenAt(text, i, scanLimit); ok {
				continue
			}
		}
		res.Blocks, res.scanSteps = nil, steps
		return res
	}

	if !res.Malformed && !res.UnclosedJSONLike {
		for _, blk := range res.Blocks {
			if blk.Kind != "xml_tool_call" {
				res.UnrecoveredCandidate = true
				break
			}
			attempt, attemptSteps := piPayloadLooksToolAttemptCounted(blk.Raw)
			steps += attemptSteps
			if attempt {
				res.UnrecoveredCandidate = true
				break
			}
		}
	}
	if res.ExceededBounds {
		res.Blocks = nil
	}
	res.scanSteps = steps
	return res
}

// piHasUnrecoveredRawToolCall reports whether raw assistant text matches the
// positive raw tool-call turn grammar and contains an unrecovered top-level raw
// <tool_call>, <|tool_call|>, or ```tool_call attempt (closed, empty, unclosed,
// malformed, or oversized).
func piHasUnrecoveredRawToolCall(text string) bool {
	scan := piExtractRawToolCallBlocks(text)
	return scan.UnrecoveredCandidate || scan.UnclosedJSONLike || scan.Malformed
}

package native

import "strings"

const (
	piRawToolCallMaxScanBytes  = 256 * 1024
	piRawToolCallMaxBlockBytes = 32 * 1024

	piRawToolCallOpenTag        = "<tool_call>"
	piRawToolCallCloseTag       = "</tool_call>"
	piRawSpecialToolCallOpenTag = "<|tool_call|>"
	piRawSpecialToolCallClose   = "<|/tool_call|>"
)

type piRawToolCallBlock struct {
	Kind  string
	Start int
	End   int
	Raw   string
}

type piRawToolCallScan struct {
	Blocks            []piRawToolCallBlock
	Malformed         bool
	ExceededBounds    bool
	UnclosedJSONLike  bool
	OversizedJSONLike bool
	UnclosedFenced    bool
	OversizedFenced   bool
	scanSteps         int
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
	if piIsByokOrGatewayToken(m) {
		return true
	}
	if strings.HasSuffix(m, "/localmodels-byok") {
		return true
	}
	if head, rest, ok := strings.Cut(m, "/"); ok {
		if piIsByokOrGatewayToken(head) {
			return true
		}
		if head == "localmodels-library" && piModelIDIsByokOrGateway(rest) {
			return true
		}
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
	case p == "localmodels",
		p == "localmodels-library",
		p == "localmodels-llm",
		strings.HasPrefix(p, "localmodels-lib-"),
		p == "omlx", p == "o-mlx", p == "omlx-server", p == "omlx-serve",
		strings.HasPrefix(p, "omlx-"), strings.HasPrefix(p, "o-mlx-"),
		p == "mlx", p == "mlx-lm",
		p == "ollama",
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

	// Authoritative provider check first: any non-empty provider outside the
	// canonical local provider set immediately returns false.
	if p != "" {
		if !piIsCanonicalLocalProvider(p) {
			return false
		}
		return !piModelIDIsByokOrGateway(m)
	}

	// Next check an explicit qualified provider prefix on model (e.g.
	// "amazon-bedrock/demo" or "openrouter/mlx-community/test").
	if m != "" {
		if piModelIDIsByokOrGateway(m) {
			return false
		}
		if mp, rest, ok := strings.Cut(m, "/"); ok && strings.TrimSpace(mp) != "" {
			if !piIsCanonicalLocalProvider(mp) {
				return false
			}
			return !piModelIDIsByokOrGateway(rest)
		}
	}

	// Next check pinnedModel when provided (e.g. OperationSpec.Model).
	if pinned != "" {
		if piModelIDIsByokOrGateway(pinned) {
			return false
		}
		if pp, rest, ok := strings.Cut(pinned, "/"); ok && strings.TrimSpace(pp) != "" {
			if !piIsCanonicalLocalProvider(pp) {
				return false
			}
			return !piModelIDIsByokOrGateway(rest)
		}
		return piIsCanonicalLocalProvider(pinned)
	}

	// Only fall back to localEngine when neither provider nor qualified model
	// identifies a model (e.g. pi-default / default local run).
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

func piFindLineEnd(text string, pos int) int {
	if idx := strings.IndexByte(text[pos:], '\n'); idx >= 0 {
		return pos + idx
	}
	return len(text)
}

type piFenceOpen struct {
	fenceChar    byte
	fenceLen     int
	info         string
	contentStart int
}

func piMatchFenceOpenAtLineStart(text string, lineStart int) (piFenceOpen, bool) {
	n := len(text)
	i := lineStart
	spaces := 0
	for i < n && text[i] == ' ' && spaces < 3 {
		i++
		spaces++
	}
	if i >= n {
		return piFenceOpen{}, false
	}
	ch := text[i]
	if ch != '`' && ch != '~' {
		return piFenceOpen{}, false
	}
	count := 0
	for i+count < n && text[i+count] == ch {
		count++
	}
	if count < 3 {
		return piFenceOpen{}, false
	}
	lineEnd := piFindLineEnd(text, i+count)
	infoRaw := strings.TrimSuffix(text[i+count:lineEnd], "\r")
	if ch == '`' && strings.IndexByte(infoRaw, '`') >= 0 {
		return piFenceOpen{}, false
	}
	contentStart := lineEnd
	if lineEnd < n {
		contentStart = lineEnd + 1
	}
	return piFenceOpen{
		fenceChar:    ch,
		fenceLen:     count,
		info:         strings.ToLower(strings.TrimSpace(infoRaw)),
		contentStart: contentStart,
	}, true
}

func piMatchFenceCloseAtLineStart(text string, lineStart int, fenceChar byte, fenceLen int) int {
	n := len(text)
	i := lineStart
	spaces := 0
	for i < n && text[i] == ' ' && spaces < 3 {
		i++
		spaces++
	}
	count := 0
	for i+count < n && text[i+count] == fenceChar {
		count++
	}
	if count < fenceLen {
		return -1
	}
	j := i + count
	for j < n {
		switch text[j] {
		case ' ', '\t', '\r':
			j++
		case '\n':
			return j + 1
		default:
			return -1
		}
	}
	return n
}

func piIsIndentedCodeLineAtLineStart(text string, lineStart int) bool {
	n := len(text)
	cols := 0
	for i := lineStart; i < n; i++ {
		switch text[i] {
		case ' ':
			cols++
			if cols >= 4 {
				return true
			}
		case '\t':
			cols += 4 - (cols % 4)
			if cols >= 4 {
				return true
			}
		default:
			return false
		}
	}
	return false
}

func piIsBlockquoteAtLineStart(text string, lineStart int) bool {
	n := len(text)
	i := lineStart
	spaces := 0
	for i < n && text[i] == ' ' && spaces < 3 {
		i++
		spaces++
	}
	return i < n && text[i] == '>'
}

// piInlineCodeIndex lazily indexes backtick runs in the current paragraph in
// one linear pass so inline code span matching runs in strictly O(N) time even
// on adversarial inputs with thousands of unmatched backtick runs.
type piInlineCodeIndex struct {
	paraStart int
	paraEnd   int
	runsByLen map[int][]int
	cursors   map[int]int
	steps     int
}

func (idx *piInlineCodeIndex) ensureParagraph(text string, start int) {
	if start >= idx.paraStart && start < idx.paraEnd {
		return
	}
	n := len(text)
	if idx.runsByLen == nil {
		idx.runsByLen = make(map[int][]int)
		idx.cursors = make(map[int]int)
	} else {
		clear(idx.runsByLen)
		clear(idx.cursors)
	}
	idx.paraStart = start
	i := start
	for i < n {
		idx.steps++
		if text[i] == '\n' {
			lineStart := i + 1
			if lineStart >= n {
				idx.paraEnd = n
				return
			}
			if piIsBlockquoteAtLineStart(text, lineStart) {
				idx.paraEnd = lineStart
				return
			}
			if _, isFence := piMatchFenceOpenAtLineStart(text, lineStart); isFence {
				idx.paraEnd = lineStart
				return
			}
			j := lineStart
			for j < n && (text[j] == ' ' || text[j] == '\t' || text[j] == '\r') {
				idx.steps++
				j++
			}
			if j >= n || text[j] == '\n' {
				idx.paraEnd = lineStart
				return
			}
			i++
			continue
		}
		if text[i] == '`' {
			runStart := i
			for i < n && text[i] == '`' {
				idx.steps++
				i++
			}
			runLen := i - runStart
			idx.runsByLen[runLen] = append(idx.runsByLen[runLen], runStart)
			continue
		}
		i++
	}
	idx.paraEnd = n
}

func (idx *piInlineCodeIndex) findEnd(text string, start int) int {
	n := len(text)
	tickLen := 0
	for start+tickLen < n && text[start+tickLen] == '`' {
		idx.steps++
		tickLen++
	}
	if tickLen == 0 {
		return -1
	}
	idx.ensureParagraph(text, start)
	runs := idx.runsByLen[tickLen]
	cursor := idx.cursors[tickLen]
	for cursor < len(runs) && runs[cursor] <= start {
		idx.steps++
		cursor++
	}
	idx.cursors[tickLen] = cursor
	if cursor < len(runs) {
		return runs[cursor] + tickLen
	}
	return -1
}

func piFindTagBlockClose(text string, contentStart int, openLower, closeLower string, maxBlockBytes int) (closePos int, nested bool, steps int) {
	limit := min(len(text), contentStart+maxBlockBytes+len(closeLower))
	jsonLike := piPayloadLooksJSONLike(text[contentStart:min(limit, contentStart+512)])
	inString := false
	escaped := false
	fallbackClose := -1
	for i := contentStart; i < limit; i++ {
		steps++
		ch := text[i]
		if inString {
			if escaped {
				escaped = false
			} else if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inString = false
			} else if !jsonLike && fallbackClose == -1 && ch == '<' && piMatchesASCIICaseInsensitiveAt(text, i, closeLower) {
				fallbackClose = i
			}
			continue
		}
		if ch == '"' {
			inString = true
			continue
		}
		if ch == '<' {
			if piMatchesASCIICaseInsensitiveAt(text, i, closeLower) {
				return i, false, steps
			}
			if piMatchesASCIICaseInsensitiveAt(text, i, openLower) {
				return -1, true, steps
			}
		}
	}
	if !jsonLike && fallbackClose != -1 {
		return fallbackClose, false, steps
	}
	return -1, false, steps
}

func piStripOptionalLeadingJSONFence(body string) string {
	trimmed := strings.TrimSpace(body)
	if !strings.HasPrefix(trimmed, "```") {
		return trimmed
	}
	firstNL := strings.IndexByte(trimmed, '\n')
	if firstNL < 0 {
		return trimmed
	}
	header := strings.ToLower(strings.TrimSpace(strings.TrimSuffix(trimmed[3:firstNL], "\r")))
	if header != "" && header != "json" {
		return trimmed
	}
	inner := trimmed[firstNL+1:]
	if closeIdx := strings.LastIndex(inner, "\n```"); closeIdx >= 0 && strings.TrimSpace(inner[closeIdx+4:]) == "" {
		inner = inner[:closeIdx]
	}
	return strings.TrimSpace(inner)
}

func piPayloadLooksJSONLike(raw string) bool {
	trimmed := piStripOptionalLeadingJSONFence(raw)
	if trimmed == "" {
		return false
	}
	return trimmed[0] == '{' || trimmed[0] == '['
}

// piExtractRawToolCallBlocks scans text in strictly linear O(N) time for
// top-level raw <tool_call>, <|tool_call|>, and fenced ```tool_call blocks
// while skipping opaque markdown code fences, CommonMark 4-space/tab indented
// code lines, inline backtick spans, and blockquote lines.
func piExtractRawToolCallBlocks(text string) piRawToolCallScan {
	if len(text) == 0 {
		return piRawToolCallScan{}
	}
	if len(text) > piRawToolCallMaxScanBytes {
		return piRawToolCallScan{ExceededBounds: true}
	}
	var res piRawToolCallScan
	var inlineIdx piInlineCodeIndex
	steps := 0
	n := len(text)
	i := 0
	atLineStart := true
	for i < n {
		steps++
		if atLineStart {
			if piIsIndentedCodeLineAtLineStart(text, i) || piIsBlockquoteAtLineStart(text, i) {
				lineEnd := piFindLineEnd(text, i)
				steps += lineEnd - i
				if lineEnd < n {
					i = lineEnd + 1
				} else {
					i = n
				}
				atLineStart = true
				continue
			}
			if fence, ok := piMatchFenceOpenAtLineStart(text, i); ok {
				steps += fence.contentStart - i
				blockStart := i
				lineCursor := fence.contentStart
				closeEnd := -1
				closeLineStart := -1
				for lineCursor < n {
					if matchedEnd := piMatchFenceCloseAtLineStart(text, lineCursor, fence.fenceChar, fence.fenceLen); matchedEnd != -1 {
						steps += matchedEnd - lineCursor
						closeLineStart = lineCursor
						closeEnd = matchedEnd
						break
					}
					nextEnd := piFindLineEnd(text, lineCursor)
					steps += nextEnd - lineCursor + 1
					if nextEnd < n {
						lineCursor = nextEnd + 1
					} else {
						lineCursor = n
					}
				}
				if fence.info == "tool_call" {
					if closeEnd == -1 {
						res.Malformed = true
						res.UnclosedFenced = strings.TrimSpace(text[fence.contentStart:]) != ""
						sampleEnd := min(n, fence.contentStart+512)
						if piPayloadLooksJSONLike(text[fence.contentStart:sampleEnd]) {
							res.UnclosedJSONLike = true
						}
						break
					}
					raw := text[fence.contentStart:closeLineStart]
					if len(raw) > piRawToolCallMaxBlockBytes {
						res.ExceededBounds = true
						res.OversizedFenced = true
						if piPayloadLooksJSONLike(raw[:min(len(raw), 512)]) {
							res.OversizedJSONLike = true
						}
						break
					}
					res.Blocks = append(res.Blocks, piRawToolCallBlock{
						Kind:  "fenced_tool_call",
						Start: blockStart,
						End:   closeEnd,
						Raw:   raw,
					})
					i = closeEnd
					atLineStart = true
					continue
				}
				if closeEnd == -1 {
					i = n
				} else {
					i = closeEnd
				}
				atLineStart = true
				continue
			}
		}

		ch := text[i]
		if ch == '`' {
			if spanEnd := inlineIdx.findEnd(text, i); spanEnd != -1 {
				i = spanEnd
				atLineStart = i > 0 && text[i-1] == '\n'
				continue
			}
			for i < n && text[i] == '`' {
				steps++
				i++
			}
			atLineStart = false
			continue
		}

		if ch == '<' {
			openLower, closeLower, kind := "", "", ""
			if piMatchesASCIICaseInsensitiveAt(text, i, piRawToolCallOpenTag) {
				openLower = piRawToolCallOpenTag
				closeLower = piRawToolCallCloseTag
				kind = "xml_tool_call"
			} else if piMatchesASCIICaseInsensitiveAt(text, i, piRawSpecialToolCallOpenTag) {
				openLower = piRawSpecialToolCallOpenTag
				closeLower = piRawSpecialToolCallClose
				kind = "special_tool_call"
			}
			if kind != "" {
				contentStart := i + len(openLower)
				closePos, nested, tagSteps := piFindTagBlockClose(text, contentStart, openLower, closeLower, piRawToolCallMaxBlockBytes)
				steps += tagSteps
				if nested || closePos == -1 {
					sampleEnd := min(n, contentStart+512)
					jsonLike := piPayloadLooksJSONLike(text[contentStart:sampleEnd])
					if !nested && n-contentStart > piRawToolCallMaxBlockBytes {
						res.ExceededBounds = true
						res.OversizedJSONLike = jsonLike
					} else {
						res.Malformed = true
						res.UnclosedJSONLike = jsonLike
					}
					break
				}
				raw := text[contentStart:closePos]
				if len(raw) > piRawToolCallMaxBlockBytes {
					res.ExceededBounds = true
					res.OversizedJSONLike = piPayloadLooksJSONLike(raw[:min(len(raw), 512)])
					break
				}
				blockEnd := closePos + len(closeLower)
				res.Blocks = append(res.Blocks, piRawToolCallBlock{
					Kind:  kind,
					Start: i,
					End:   blockEnd,
					Raw:   raw,
				})
				i = blockEnd
				atLineStart = false
				continue
			}
		}

		atLineStart = ch == '\n'
		i++
	}
	res.scanSteps = steps + inlineIdx.steps
	return res
}

// piHasUnrecoveredRawToolCall reports whether raw assistant text contains an
// unrecovered top-level raw <tool_call>, <|tool_call|>, or ```tool_call block
// (closed, unclosed, malformed, or oversized) outside markdown code fences,
// CommonMark indented code blocks, inline backticks, and blockquotes.
func piHasUnrecoveredRawToolCall(text string) bool {
	scan := piExtractRawToolCallBlocks(text)
	if scan.UnclosedJSONLike || scan.OversizedJSONLike || scan.UnclosedFenced || scan.OversizedFenced {
		return true
	}
	for _, blk := range scan.Blocks {
		if blk.Kind == "fenced_tool_call" && strings.TrimSpace(blk.Raw) != "" {
			return true
		}
		if piPayloadLooksJSONLike(blk.Raw) {
			return true
		}
	}
	return false
}

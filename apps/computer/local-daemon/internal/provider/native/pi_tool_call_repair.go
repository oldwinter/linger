package native

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	piRawToolCallMaxScanBytes   = 256 * 1024
	piRawToolCallMaxDetectBytes = 4 * 1024 * 1024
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

func piIsTrimSpaceRune(r rune) bool {
	return unicode.IsSpace(r) || r == '\uFEFF'
}

func piTrimToolPayloadSpace(s string) string {
	return strings.TrimFunc(s, piIsTrimSpaceRune)
}

func piNextCol(col int, b byte) int {
	if b == '\t' {
		return col + (4 - (col % 4))
	}
	return col + 1
}

func piIsLineBlankRange(text string, start, lineEnd int) bool {
	for i := start; i < lineEnd; i++ {
		switch text[i] {
		case ' ', '\t', '\r':
		default:
			return false
		}
	}
	return true
}

func piAdvanceSpacesMaxCols(text string, pos, lineEnd, col, maxColExclusive int) (int, int) {
	for pos < lineEnd {
		b := text[pos]
		if b != ' ' && b != '\t' {
			break
		}
		next := piNextCol(col, b)
		if next >= maxColExclusive {
			break
		}
		col = next
		pos++
	}
	return pos, col
}

func piAdvanceAllSpaces(text string, pos, lineEnd, col int) (int, int) {
	for pos < lineEnd {
		b := text[pos]
		if b != ' ' && b != '\t' {
			break
		}
		col = piNextCol(col, b)
		pos++
	}
	return pos, col
}

func piIsThematicBreakAt(text string, pos, lineEnd int) bool {
	if pos >= lineEnd {
		return false
	}
	marker := text[pos]
	if marker != '-' && marker != '*' && marker != '_' {
		return false
	}
	count := 0
	for i := pos; i < lineEnd; i++ {
		b := text[i]
		switch b {
		case marker:
			count++
		case ' ', '\t', '\r':
		default:
			return false
		}
	}
	return count >= 3
}

func piIsSetextUnderlineAt(text string, pos, lineEnd int) bool {
	if pos >= lineEnd {
		return false
	}
	marker := text[pos]
	if marker != '=' && marker != '-' {
		return false
	}
	count := 0
	for i := pos; i < lineEnd; i++ {
		b := text[i]
		if b == marker {
			if count < 0 {
				return false
			}
			count++
			continue
		}
		if b == ' ' || b == '\t' || b == '\r' {
			if count == 0 {
				return false
			}
			for j := i + 1; j < lineEnd; j++ {
				if text[j] != ' ' && text[j] != '\t' && text[j] != '\r' {
					return false
				}
			}
			return true
		}
		return false
	}
	return count > 0
}

func piIsATXHeadingAt(text string, pos, lineEnd int) bool {
	count := 0
	i := pos
	for i < lineEnd && text[i] == '#' && count < 7 {
		count++
		i++
	}
	if count < 1 || count > 6 {
		return false
	}
	if i >= lineEnd {
		return true
	}
	return text[i] == ' ' || text[i] == '\t' || text[i] == '\r'
}

type piFenceOpen struct {
	fenceChar    byte
	fenceLen     int
	info         string
	contentStart int
}

func piMatchFenceOpenAtPos(text string, pos, lineEnd int) (piFenceOpen, bool) {
	if pos >= lineEnd {
		return piFenceOpen{}, false
	}
	ch := text[pos]
	if ch != '`' && ch != '~' {
		return piFenceOpen{}, false
	}
	count := 0
	for pos+count < lineEnd && text[pos+count] == ch {
		count++
	}
	if count < 3 {
		return piFenceOpen{}, false
	}
	infoRaw := strings.TrimSuffix(text[pos+count:lineEnd], "\r")
	if ch == '`' && strings.IndexByte(infoRaw, '`') >= 0 {
		return piFenceOpen{}, false
	}
	contentStart := lineEnd
	if lineEnd < len(text) {
		contentStart = lineEnd + 1
	}
	return piFenceOpen{
		fenceChar:    ch,
		fenceLen:     count,
		info:         strings.ToLower(strings.TrimSpace(infoRaw)),
		contentStart: contentStart,
	}, true
}

func piMatchFenceCloseAtPos(text string, pos, lineEnd int, fenceChar byte, fenceLen int) int {
	count := 0
	for pos+count < lineEnd && text[pos+count] == fenceChar {
		count++
	}
	if count < fenceLen {
		return -1
	}
	for j := pos + count; j < lineEnd; j++ {
		switch text[j] {
		case ' ', '\t', '\r':
		default:
			return -1
		}
	}
	if lineEnd < len(text) {
		return lineEnd + 1
	}
	return len(text)
}

func piMatchListMarkerAt(text string, pos, lineEnd, col int, interruptingParagraph bool) (nextPos, nextCol, contentCol int, ok bool) {
	if pos >= lineEnd {
		return 0, 0, 0, false
	}
	ch := text[pos]
	var markerEnd int
	var afterMarkerCol int
	isOrdered := false
	isOne := false
	if ch == '-' || ch == '*' || ch == '+' {
		if piIsThematicBreakAt(text, pos, lineEnd) {
			return 0, 0, 0, false
		}
		markerEnd = pos + 1
		afterMarkerCol = col + 1
	} else if ch >= '0' && ch <= '9' {
		d := pos
		for d < lineEnd && text[d] >= '0' && text[d] <= '9' && d-pos < 9 {
			d++
		}
		if d == pos || d >= lineEnd || (text[d] != '.' && text[d] != ')') {
			return 0, 0, 0, false
		}
		isOrdered = true
		isOne = (d-pos == 1 && text[pos] == '1')
		markerEnd = d + 1
		afterMarkerCol = col + (markerEnd - pos)
	} else {
		return 0, 0, 0, false
	}

	if interruptingParagraph && isOrdered && !isOne {
		return 0, 0, 0, false
	}
	if markerEnd < lineEnd && text[markerEnd] != ' ' && text[markerEnd] != '\t' && text[markerEnd] != '\r' {
		return 0, 0, 0, false
	}
	wsEnd, wsCol := piAdvanceAllSpaces(text, markerEnd, lineEnd, afterMarkerCol)
	restBlank := piIsLineBlankRange(text, wsEnd, lineEnd)
	if interruptingParagraph && restBlank {
		return 0, 0, 0, false
	}
	if restBlank {
		return wsEnd, wsCol, afterMarkerCol + 1, true
	}
	if wsCol-afterMarkerCol > 4 {
		// CommonMark Section 5.2: >4 spaces after marker starts indented code;
		// only 1 column belongs to the list marker itself.
		if text[markerEnd] == ' ' {
			return markerEnd + 1, afterMarkerCol + 1, afterMarkerCol + 1, true
		}
		return markerEnd + 1, piNextCol(afterMarkerCol, '\t'), afterMarkerCol + 1, true
	}
	return wsEnd, wsCol, wsCol, true
}

const (
	piScanContainerQuote uint8 = 1
	piScanContainerList  uint8 = 2
)

const (
	piScanLeafNone uint8 = iota
	piScanLeafParagraph
	piScanLeafIndented
	piScanLeafFence
)

type piScanContainer struct {
	kind       uint8
	contentCol int
}

func piContainersHaveQuote(containers []piScanContainer) bool {
	for _, c := range containers {
		if c.kind == piScanContainerQuote {
			return true
		}
	}
	return false
}

func piIsLazyContinuationRemainder(text string, pos, col, baseCol, lineEnd int) bool {
	if piIsLineBlankRange(text, pos, lineEnd) {
		return false
	}
	p, c := piAdvanceSpacesMaxCols(text, pos, lineEnd, col, baseCol+4)
	if p >= lineEnd {
		return false
	}
	if text[p] == ' ' || text[p] == '\t' {
		// >= 4 columns of indentation does not interrupt an open paragraph.
		return true
	}
	if c-baseCol > 3 {
		return true
	}
	if text[p] == '>' {
		return false
	}
	if _, isFence := piMatchFenceOpenAtPos(text, p, lineEnd); isFence {
		return false
	}
	if piIsThematicBreakAt(text, p, lineEnd) || piIsATXHeadingAt(text, p, lineEnd) {
		return false
	}
	if _, _, _, isList := piMatchListMarkerAt(text, p, lineEnd, c, true); isList {
		return false
	}
	return true
}

// piSkipPrivateControlSpanAt consumes a private XML reasoning block (<think>,
// <thinking>, <scratchpad>, <thought>, <reasoning>, <analysis>) or a Harmony
// private channel span (<|analysis|>, <|channel|>analysis..., etc.) starting at
// text[pos] == '<', mirroring pi_markup.go so private reasoning text can never
// be converted into an executable tool call or corrupt public Markdown fences.
func piSkipPrivateControlSpanAt(text string, pos, limit int) (endPos int, crossedNewline bool, steps int, matched bool) {
	if pos >= limit || text[pos] != '<' {
		return pos, false, 0, false
	}
	j := pos + 1
	for j < limit && j-pos < piAngleLimit-1 && (piNameByte(text[j]) || text[j] == '|') {
		steps++
		j++
	}
	if j >= limit {
		return pos, false, steps, false
	}
	body := text[pos+1 : j]
	c := text[j]

	// 1. Private XML reasoning block (<think>, <think attr="...">, <think/>).
	if body != "" && piIsPrivateBlockTag(body) && (c == '>' || c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '/') {
		openName := strings.ToLower(body)
		cursor := j
		if c != '>' {
			var attrQuote byte
			lastByte := c
			if c == '\n' {
				crossedNewline = true
			}
			cursor++
			closedHeader := false
			for cursor < limit {
				steps++
				ch := text[cursor]
				if ch == '\n' {
					crossedNewline = true
				}
				if attrQuote != 0 {
					if ch == attrQuote {
						attrQuote = 0
						lastByte = ch
					}
					cursor++
					continue
				}
				if ch == '\'' || ch == '"' {
					attrQuote = ch
					lastByte = ch
					cursor++
					continue
				}
				if ch == '>' {
					closedHeader = true
					cursor++
					if lastByte == '/' {
						return cursor, crossedNewline, steps, true
					}
					break
				}
				lastByte = ch
				cursor++
			}
			if !closedHeader {
				return limit, crossedNewline, steps, true
			}
		} else {
			cursor++
		}

		stack := []string{openName}
		mismatch := false
		for cursor < limit {
			steps++
			ch := text[cursor]
			if ch == '\n' {
				crossedNewline = true
			}
			if ch != '<' {
				cursor++
				continue
			}
			// Check closing tag </name>.
			if cursor+2 < limit && text[cursor+1] == '/' {
				k := cursor + 2
				for k < limit && k-cursor < piAngleLimit && piNameByte(text[k]) {
					steps++
					k++
				}
				if k < limit && text[k] == '>' {
					closeName := strings.ToLower(text[cursor+2 : k])
					if piIsPrivateBlockTag(closeName) || piToolTagNames[closeName] {
						cursor = k + 1
						if !mismatch && len(stack) > 0 && stack[len(stack)-1] == closeName {
							stack = stack[:len(stack)-1]
							if len(stack) == 0 {
								return cursor, crossedNewline, steps, true
							}
						} else {
							mismatch = true
						}
						continue
					}
				}
			}
			// Check nested unified opening tag <name> or <name attr...>.
			k := cursor + 1
			for k < limit && k-cursor < piAngleLimit-1 && piNameByte(text[k]) {
				steps++
				k++
			}
			if k > cursor+1 && k < limit {
				nestedName := strings.ToLower(text[cursor+1 : k])
				nc := text[k]
				if (piIsPrivateBlockTag(nestedName) || piToolTagNames[nestedName]) &&
					(nc == '>' || nc == ' ' || nc == '\t' || nc == '\n' || nc == '\r' || nc == '/') {
					if nc == '>' {
						cursor = k + 1
						if len(stack) >= piPrivateMaxDepth || mismatch {
							mismatch = true
						} else {
							stack = append(stack, nestedName)
						}
						continue
					}
					var attrQuote byte
					lastByte := nc
					if nc == '\n' {
						crossedNewline = true
					}
					k++
					closedAttr := false
					for k < limit {
						steps++
						ac := text[k]
						if ac == '\n' {
							crossedNewline = true
						}
						if attrQuote != 0 {
							if ac == attrQuote {
								attrQuote = 0
								lastByte = ac
							}
							k++
							continue
						}
						if ac == '\'' || ac == '"' {
							attrQuote = ac
							lastByte = ac
							k++
							continue
						}
						if ac == '>' {
							closedAttr = true
							k++
							if lastByte != '/' {
								if len(stack) >= piPrivateMaxDepth || mismatch {
									mismatch = true
								} else {
									stack = append(stack, nestedName)
								}
							}
							break
						}
						lastByte = ac
						k++
					}
					if !closedAttr {
						return limit, crossedNewline, steps, true
					}
					cursor = k
					continue
				}
			}
			cursor++
		}
		return limit, crossedNewline, steps, true
	}

	// 2. Harmony special token (<|channel|>..., <|analysis|>, ...).
	if c == '>' && len(body) >= 2 && body[0] == '|' {
		core := strings.Trim(body, "|")
		if core != "" && !strings.Contains(core, "|") {
			lowerCore := strings.ToLower(core)
			cursor := j + 1
			enterSuppress := false
			if lowerCore == "channel" {
				nextPos, chanPrivate, chanNL, chanSteps := piReadHarmonyChannelAfterHeader(text, cursor, limit)
				steps += chanSteps
				if chanNL {
					crossedNewline = true
				}
				cursor = nextPos
				if !chanPrivate {
					return cursor, crossedNewline, steps, true
				}
				enterSuppress = true
			} else if lowerCore != "tool_call" && piPrivateDirectTokens[lowerCore] {
				enterSuppress = true
			}
			if enterSuppress {
				endIdx, supNL, supSteps := piSkipHarmonySuppressedChannel(text, cursor, limit)
				steps += supSteps
				if supNL {
					crossedNewline = true
				}
				return endIdx, crossedNewline, steps, true
			}
		}
	}
	return pos, false, steps, false
}

func piReadHarmonyChannelAfterHeader(text string, pos, limit int) (nextPos int, isPrivate bool, crossedNewline bool, steps int) {
	i := pos
	for i < limit {
		r, width := utf8.DecodeRuneInString(text[i:min(limit, i+utf8.UTFMax)])
		steps += width
		if r == '\n' {
			crossedNewline = true
		}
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
	nameEnd := min(i, nameStart+128)
	name := strings.ToLower(text[nameStart:nameEnd])
	isPrivate = name != "" && name != "final"
	if piMatchesASCIICaseInsensitiveAt(text, i, "<|message|>") {
		steps += len("<|message|>")
		i += len("<|message|>")
	}
	return i, isPrivate, crossedNewline, steps
}

func piSkipHarmonySuppressedChannel(text string, pos, limit int) (nextPos int, crossedNewline bool, steps int) {
	i := pos
	for i < limit {
		steps++
		ch := text[i]
		if ch == '\n' {
			crossedNewline = true
			i++
			continue
		}
		if ch != '<' {
			i++
			continue
		}
		k := i + 1
		for k < limit && k-i < piAngleLimit-1 && (piNameByte(text[k]) || text[k] == '|') {
			steps++
			k++
		}
		if k < limit && text[k] == '>' {
			body := text[i+1 : k]
			core := strings.Trim(body, "|")
			if core != "" && !strings.Contains(core, "|") && (body[0] == '|' || body[len(body)-1] == '|') {
				lowerCore := strings.ToLower(core)
				switch lowerCore {
				case "end", "return", "final":
					return k + 1, crossedNewline, steps
				case "channel":
					afterChan, chanPrivate, chanNL, chanSteps := piReadHarmonyChannelAfterHeader(text, k+1, limit)
					steps += chanSteps
					if chanNL {
						crossedNewline = true
					}
					if !chanPrivate {
						return afterChan, crossedNewline, steps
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
	return limit, crossedNewline, steps
}

const piSmallTickBucketCap = 64

type piTickBucket struct {
	gen    int
	cursor int
	starts []int
}

// piInlineCodeIndex lazily indexes backtick runs in the current paragraph in
// one linear pass using generation-stamped buckets so paragraph resets are
// strictly O(1) without clearing retained maps across paragraphs.
type piInlineCodeIndex struct {
	paraStart int
	paraEnd   int
	gen       int
	small     [piSmallTickBucketCap]piTickBucket
	overflow  map[int]*piTickBucket
	steps     int
}

func (idx *piInlineCodeIndex) bucketForWrite(runLen int) *piTickBucket {
	var b *piTickBucket
	if runLen < piSmallTickBucketCap {
		b = &idx.small[runLen]
	} else {
		if idx.overflow == nil {
			idx.overflow = make(map[int]*piTickBucket)
		}
		b = idx.overflow[runLen]
		if b == nil {
			b = &piTickBucket{}
			idx.overflow[runLen] = b
		}
	}
	if b.gen != idx.gen {
		b.gen = idx.gen
		b.cursor = 0
		b.starts = b.starts[:0]
	}
	return b
}

func (idx *piInlineCodeIndex) bucketForRead(runLen int) *piTickBucket {
	var b *piTickBucket
	if runLen < piSmallTickBucketCap {
		b = &idx.small[runLen]
	} else if idx.overflow != nil {
		b = idx.overflow[runLen]
	}
	if b == nil || b.gen != idx.gen {
		return nil
	}
	return b
}

func piLineInterruptsInlineParagraph(text string, lineStart, limit int) bool {
	lineEnd := min(limit, piFindLineEnd(text, lineStart))
	if piIsLineBlankRange(text, lineStart, lineEnd) {
		return true
	}
	p, c := piAdvanceSpacesMaxCols(text, lineStart, lineEnd, 0, 4)
	if p >= lineEnd || text[p] == ' ' || text[p] == '\t' || c > 3 {
		return false
	}
	if text[p] == '>' {
		return true
	}
	if _, isFence := piMatchFenceOpenAtPos(text, p, lineEnd); isFence {
		return true
	}
	if piIsThematicBreakAt(text, p, lineEnd) || piIsATXHeadingAt(text, p, lineEnd) {
		return true
	}
	if _, _, _, isList := piMatchListMarkerAt(text, p, lineEnd, c, true); isList {
		return true
	}
	return false
}

func (idx *piInlineCodeIndex) ensureParagraph(text string, start, limit int) {
	if start >= idx.paraStart && start < idx.paraEnd {
		return
	}
	idx.gen++
	idx.steps++
	idx.paraStart = start
	i := start
	for i < limit {
		idx.steps++
		if text[i] == '\n' {
			lineStart := i + 1
			if lineStart >= limit || piLineInterruptsInlineParagraph(text, lineStart, limit) {
				idx.paraEnd = lineStart
				return
			}
			i++
			continue
		}
		if text[i] == '<' {
			if nextPos, _, privSteps, ok := piSkipPrivateControlSpanAt(text, i, limit); ok {
				idx.steps += privSteps
				i = nextPos
				continue
			}
		}
		if text[i] == '`' {
			runStart := i
			for i < limit && text[i] == '`' {
				idx.steps++
				i++
			}
			b := idx.bucketForWrite(i - runStart)
			b.starts = append(b.starts, runStart)
			continue
		}
		i++
	}
	idx.paraEnd = limit
}

func (idx *piInlineCodeIndex) findEnd(text string, start, limit int) int {
	tickLen := 0
	for start+tickLen < limit && text[start+tickLen] == '`' {
		idx.steps++
		tickLen++
	}
	if tickLen == 0 {
		return -1
	}
	idx.ensureParagraph(text, start, limit)
	b := idx.bucketForRead(tickLen)
	if b == nil {
		return -1
	}
	for b.cursor < len(b.starts) && b.starts[b.cursor] <= start {
		idx.steps++
		b.cursor++
	}
	if b.cursor < len(b.starts) {
		return b.starts[b.cursor] + tickLen
	}
	return -1
}

func piStripOptionalLeadingJSONFence(body string) string {
	trimmed := piTrimToolPayloadSpace(body)
	if !strings.HasPrefix(trimmed, "```") {
		return trimmed
	}
	firstNL := strings.IndexByte(trimmed, '\n')
	if firstNL < 0 {
		return trimmed
	}
	header := strings.ToLower(piTrimToolPayloadSpace(strings.TrimSuffix(trimmed[3:firstNL], "\r")))
	if header != "" && header != "json" {
		return trimmed
	}
	inner := trimmed[firstNL+1:]
	if closeIdx := strings.LastIndex(inner, "\n```"); closeIdx >= 0 && piTrimToolPayloadSpace(inner[closeIdx+4:]) == "" {
		inner = inner[:closeIdx]
	}
	return piTrimToolPayloadSpace(inner)
}

func piPayloadLooksJSONLike(raw string) bool {
	trimmed := piStripOptionalLeadingJSONFence(raw)
	if trimmed == "" {
		return false
	}
	return trimmed[0] == '{' || trimmed[0] == '['
}

// piPayloadLooksToolAttempt reports whether a closed raw <tool_call> body looks
// like a valid or malformed tool-call payload (JSON object/array, missing-brace
// JSON fields such as "name":"read", or XML <function=...> calls) while
// preserving the plain-prose documentation exception (<tool_call>plain prose example</tool_call>).
func piPayloadLooksToolAttempt(raw string) bool {
	trimmed := piStripOptionalLeadingJSONFence(raw)
	if trimmed == "" {
		return false
	}
	switch trimmed[0] {
	case '{', '[', '"':
		return true
	}
	last := trimmed[len(trimmed)-1]
	if last == '}' || last == ']' {
		return true
	}
	if strings.Contains(trimmed, `":`) {
		return true
	}
	lower := strings.ToLower(trimmed)
	return strings.HasPrefix(lower, "<function=") ||
		strings.HasPrefix(lower, "<function ") ||
		strings.HasPrefix(lower, "<tool=") ||
		strings.HasPrefix(lower, "<invoke")
}

func piFindTagBlockClose(text string, contentStart, textLimit int, openLower, closeLower string, maxBlockBytes int) (closePos int, nested bool, steps int) {
	limit := min(textLimit, contentStart+maxBlockBytes+len(closeLower))
	jsonLike := piPayloadLooksToolAttempt(text[contentStart:limit])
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

// piExtractRawToolCallBlocks scans text in strictly linear O(N) time for
// top-level raw <tool_call>, <|tool_call|>, and fenced ```tool_call blocks
// while skipping private reasoning/channel spans, opaque markdown code fences
// (including inside list items and blockquotes), CommonMark indented code
// lines, inline backtick spans, list items, and blockquotes (including lazy
// continuation lines).
func piExtractRawToolCallBlocks(text string) piRawToolCallScan {
	if len(text) == 0 {
		return piRawToolCallScan{}
	}
	var res piRawToolCallScan
	scanLimit := len(text)
	if scanLimit > piRawToolCallMaxScanBytes {
		res.ExceededBounds = true
		scanLimit = min(scanLimit, piRawToolCallMaxDetectBytes)
	}

	var inlineIdx piInlineCodeIndex
	var containers []piScanContainer
	leaf := piScanLeafNone
	var fenceChar byte
	fenceLen := 0

	steps := 0
	i := 0
	atLineStart := true
	allowToolCallOnLine := true

	for i < scanLimit {
		steps++
		if atLineStart {
			lineEnd := min(scanLimit, piFindLineEnd(text, i))
			pos := i
			col := 0
			baseCol := 0
			matched := 0

			for matched < len(containers) {
				c := containers[matched]
				if c.kind == piScanContainerQuote {
					p, pc := piAdvanceSpacesMaxCols(text, pos, lineEnd, col, baseCol+4)
					if pc-baseCol <= 3 && p < lineEnd && text[p] == '>' {
						pos = p + 1
						col = pc + 1
						if pos < lineEnd && text[pos] == ' ' {
							pos++
							col++
							baseCol = col
						} else if pos < lineEnd && text[pos] == '\t' {
							baseCol = col + 1
							col = piNextCol(col, '\t')
							pos++
						} else {
							baseCol = col
						}
						matched++
						continue
					}
					break
				}
				if piIsLineBlankRange(text, pos, lineEnd) {
					pos = lineEnd
					matched++
					continue
				}
				p, pc := pos, col
				for p < lineEnd && pc < c.contentCol && (text[p] == ' ' || text[p] == '\t') {
					pc = piNextCol(pc, text[p])
					p++
				}
				if pc >= c.contentCol {
					pos = p
					col = pc
					baseCol = c.contentCol
					matched++
					continue
				}
				break
			}

			steps += pos - i

			lazyQuote := false
			if matched < len(containers) {
				if leaf == piScanLeafFence {
					containers = containers[:matched]
					leaf = piScanLeafNone
				} else if leaf == piScanLeafParagraph &&
					piContainersHaveQuote(containers) &&
					piIsLazyContinuationRemainder(text, pos, col, baseCol, lineEnd) {
					lazyQuote = true
				} else {
					containers = containers[:matched]
					leaf = piScanLeafNone
				}
			}

			if leaf == piScanLeafFence {
				p, pc := piAdvanceSpacesMaxCols(text, pos, lineEnd, col, baseCol+4)
				if pc-baseCol <= 3 {
					if closeEnd := piMatchFenceCloseAtPos(text, p, lineEnd, fenceChar, fenceLen); closeEnd != -1 {
						steps += closeEnd - pos
						leaf = piScanLeafNone
						i = closeEnd
						atLineStart = true
						continue
					}
				}
				// Still inside an opaque fence: scan the line only for private
				// spans (so private tags inside fences cannot leak out).
				allowToolCallOnLine = false
				i = pos
				atLineStart = false
				continue
			}

			if lazyQuote {
				allowToolCallOnLine = false
				i = pos
				atLineStart = false
				continue
			}

			for {
				p, pc := piAdvanceSpacesMaxCols(text, pos, lineEnd, col, baseCol+4)
				if p >= lineEnd || text[p] == ' ' || text[p] == '\t' || pc-baseCol > 3 {
					break
				}
				if text[p] == '>' {
					containers = append(containers, piScanContainer{kind: piScanContainerQuote})
					leaf = piScanLeafNone
					pos = p + 1
					col = pc + 1
					if pos < lineEnd && text[pos] == ' ' {
						pos++
						col++
						baseCol = col
					} else if pos < lineEnd && text[pos] == '\t' {
						baseCol = col + 1
						col = piNextCol(col, '\t')
						pos++
					} else {
						baseCol = col
					}
					continue
				}
				if nextPos, nextCol, contentCol, ok := piMatchListMarkerAt(text, p, lineEnd, pc, leaf == piScanLeafParagraph); ok {
					containers = append(containers, piScanContainer{kind: piScanContainerList, contentCol: contentCol})
					leaf = piScanLeafNone
					pos = nextPos
					col = nextCol
					baseCol = contentCol
					continue
				}
				break
			}

			if piIsLineBlankRange(text, pos, lineEnd) {
				leaf = piScanLeafNone
				steps += lineEnd - pos
				if lineEnd < scanLimit {
					i = lineEnd + 1
				} else {
					i = scanLimit
				}
				atLineStart = true
				continue
			}

			p, pc := piAdvanceAllSpaces(text, pos, lineEnd, col)
			steps += p - pos
			if pc-baseCol >= 4 {
				if leaf != piScanLeafParagraph {
					leaf = piScanLeafIndented
				}
				allowToolCallOnLine = false
				i = p
				atLineStart = false
				continue
			}

			if (leaf == piScanLeafParagraph && piIsSetextUnderlineAt(text, p, lineEnd)) ||
				piIsThematicBreakAt(text, p, lineEnd) ||
				piIsATXHeadingAt(text, p, lineEnd) {
				leaf = piScanLeafNone
				allowToolCallOnLine = false
				i = p
				atLineStart = false
				continue
			}

			if fence, ok := piMatchFenceOpenAtPos(text, p, lineEnd); ok {
				steps += fence.contentStart - p
				if fence.info == "tool_call" && len(containers) == 0 {
					lineCursor := fence.contentStart
					closeEnd := -1
					closeLineStart := -1
					for lineCursor < scanLimit {
						cLineEnd := min(scanLimit, piFindLineEnd(text, lineCursor))
						cp, cCol := piAdvanceSpacesMaxCols(text, lineCursor, cLineEnd, 0, 4)
						if cCol <= 3 && (cp >= cLineEnd || (text[cp] != ' ' && text[cp] != '\t')) {
							if matchedEnd := piMatchFenceCloseAtPos(text, cp, cLineEnd, fence.fenceChar, fence.fenceLen); matchedEnd != -1 {
								steps += matchedEnd - lineCursor
								closeLineStart = lineCursor
								closeEnd = matchedEnd
								break
							}
						}
						steps += cLineEnd - lineCursor + 1
						if cLineEnd < scanLimit {
							lineCursor = cLineEnd + 1
						} else {
							lineCursor = scanLimit
						}
					}
					res.UnrecoveredCandidate = true
					if closeEnd == -1 {
						res.Malformed = true
						if piPayloadLooksJSONLike(text[fence.contentStart:scanLimit]) {
							res.UnclosedJSONLike = true
						}
						break
					}
					raw := text[fence.contentStart:closeLineStart]
					if len(raw) > piRawToolCallMaxBlockBytes {
						res.ExceededBounds = true
						break
					}
					if !res.ExceededBounds {
						res.Blocks = append(res.Blocks, piRawToolCallBlock{
							Kind: "fenced_tool_call",
							Raw:  raw,
						})
					}
					i = closeEnd
					atLineStart = true
					continue
				}
				leaf = piScanLeafFence
				fenceChar = fence.fenceChar
				fenceLen = fence.fenceLen
				allowToolCallOnLine = false
				i = fence.contentStart
				atLineStart = true
				continue
			}

			leaf = piScanLeafParagraph
			allowToolCallOnLine = len(containers) == 0
			i = p
			atLineStart = false
			continue
		}

		ch := text[i]
		if ch == '<' {
			if nextPos, crossedNL, privSteps, ok := piSkipPrivateControlSpanAt(text, i, scanLimit); ok {
				steps += privSteps
				i = nextPos
				if i > 0 && text[i-1] == '\n' {
					atLineStart = true
				} else {
					atLineStart = false
					if crossedNL && leaf != piScanLeafFence {
						allowToolCallOnLine = len(containers) == 0
					}
				}
				continue
			}
		}

		if leaf != piScanLeafFence && ch == '`' {
			if spanEnd := inlineIdx.findEnd(text, i, scanLimit); spanEnd != -1 {
				i = spanEnd
				atLineStart = i > 0 && text[i-1] == '\n'
				continue
			}
			for i < scanLimit && text[i] == '`' {
				steps++
				i++
			}
			atLineStart = false
			continue
		}

		if allowToolCallOnLine && ch == '<' {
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
				closePos, nested, tagSteps := piFindTagBlockClose(text, contentStart, scanLimit, openLower, closeLower, piRawToolCallMaxBlockBytes)
				steps += tagSteps
				if nested || closePos == -1 {
					res.UnrecoveredCandidate = true
					jsonLike := piPayloadLooksJSONLike(text[contentStart:min(scanLimit, contentStart+piRawToolCallMaxBlockBytes)])
					if !nested && len(text)-contentStart > piRawToolCallMaxBlockBytes {
						res.ExceededBounds = true
					} else {
						res.Malformed = true
						res.UnclosedJSONLike = jsonLike
					}
					break
				}
				raw := text[contentStart:closePos]
				if len(raw) > piRawToolCallMaxBlockBytes {
					res.ExceededBounds = true
					res.UnrecoveredCandidate = true
					break
				}
				if piPayloadLooksToolAttempt(raw) {
					res.UnrecoveredCandidate = true
				}
				if !res.ExceededBounds {
					res.Blocks = append(res.Blocks, piRawToolCallBlock{
						Kind: kind,
						Raw:  raw,
					})
				}
				i = closePos + len(closeLower)
				atLineStart = false
				continue
			}
		}

		atLineStart = ch == '\n'
		i++
	}

	if res.ExceededBounds {
		res.Blocks = nil
	}
	res.scanSteps = steps + inlineIdx.steps
	return res
}

// piHasUnrecoveredRawToolCall reports whether raw assistant text contains an
// unrecovered top-level raw <tool_call>, <|tool_call|>, or ```tool_call block
// (closed, unclosed, malformed, or oversized) outside private spans, markdown
// code fences, CommonMark indented code blocks, inline backticks, list items,
// and blockquotes.
func piHasUnrecoveredRawToolCall(text string) bool {
	scan := piExtractRawToolCallBlocks(text)
	if scan.UnrecoveredCandidate || scan.UnclosedJSONLike || scan.Malformed {
		return true
	}
	for _, blk := range scan.Blocks {
		if blk.Kind == "fenced_tool_call" || piPayloadLooksToolAttempt(blk.Raw) {
			return true
		}
	}
	if len(text) > piRawToolCallMaxDetectBytes {
		tail := strings.ToLower(text[piRawToolCallMaxDetectBytes-32:])
		if strings.Contains(tail, "<tool_call>") ||
			strings.Contains(tail, "<|tool_call|>") ||
			strings.Contains(tail, "```tool_call") {
			return true
		}
	}
	return false
}

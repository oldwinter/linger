package externalchannel

import (
	"fmt"
	"html"
	"net/url"
	"strings"

	xnethtml "golang.org/x/net/html"
)

const (
	// OpenInLingerLabel is the canonical deep-link label included with
	// mirrored external channel replies.
	OpenInLingerLabel = "Open in Linger"
)

// FormatAttributionWatermark returns the deterministic attribution line
// appended to outbound content triggered by a non-Owner external asker:
// "asked by <name> via <agent>".
func FormatAttributionWatermark(askerName, agentName string) string {
	asker := sanitizeLabel(askerName, 120)
	if asker == "" {
		asker = "external user"
	}
	agent := sanitizeLabel(agentName, 120)
	if agent == "" {
		agent = "Agent"
	}
	return fmt.Sprintf("asked by %s via %s", asker, agent)
}

// AppendAttributionWatermark deterministically appends the attribution
// watermark ("asked by <name> via <agent>") to body when it is not already
// present at the end of body.
func AppendAttributionWatermark(body, askerName, agentName string) string {
	footer := FormatAttributionWatermark(askerName, agentName)
	trimmed := strings.TrimRight(body, " \t\r\n")
	if trimmed == "" {
		return footer
	}
	if strings.HasSuffix(trimmed, footer) {
		return trimmed
	}
	return trimmed + "\n\n" + footer
}

// BuildDeepLink constructs the "Open in Linger" deep-link metadata for a
// linked Room, optional thread root message, and optional delegated Task.
func BuildDeepLink(baseURL, tenantID, roomID, threadRootMessageID, taskID string) DeepLink {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	path := fmt.Sprintf("/t/%s/rooms/%s/chat", url.PathEscape(tenantID), url.PathEscape(roomID))
	query := url.Values{}
	if strings.TrimSpace(threadRootMessageID) != "" {
		query.Set("thread", strings.TrimSpace(threadRootMessageID))
	}
	if strings.TrimSpace(taskID) != "" {
		query.Set("task", strings.TrimSpace(taskID))
	}
	target := path
	if encoded := query.Encode(); encoded != "" {
		target += "?" + encoded
	}
	if base != "" && (strings.HasPrefix(base, "https://") || strings.HasPrefix(base, "http://")) {
		return DeepLink{Label: OpenInLingerLabel, URL: base + target}
	}
	return DeepLink{Label: OpenInLingerLabel, URL: "linger://" + strings.TrimPrefix(target, "/")}
}

const (
	attributionAttrKey = "data-linger-attribution"
	attributionAttrVal = "true"
	attributionStyle   = "display:block!important;visibility:visible!important;opacity:1!important;" +
		"font-size:12px!important;line-height:1.4!important;color:#555555!important;background:#fff!important;" +
		"height:auto!important;max-height:none!important;width:auto!important;max-width:none!important;" +
		"overflow:visible!important;clip:auto!important;clip-path:none!important;position:static!important;" +
		"transform:none!important;filter:none!important;text-indent:0!important;margin:16px 0 0!important;"
	maxHTMLRepairPasses = 4
)

// AppendHTMLAttributionWatermark injects a visible, HTML-escaped attribution
// block into an HTML body while closing any unclosed HTML comments, raw-text
// elements, dangling tags, or open container tags so attacker-crafted HTML
// cannot hide or swallow the watermark under either scripting-enabled or
// scripting-disabled (email client) WHATWG HTML5 parsers.
func AppendHTMLAttributionWatermark(body, askerName, agentName string) string {
	footer := FormatAttributionWatermark(askerName, agentName)
	watermarkBlock := fmt.Sprintf(
		`<p %s="%s" style="%s">%s</p>`,
		attributionAttrKey,
		attributionAttrVal,
		attributionStyle,
		html.EscapeString(footer),
	)
	trimmed := strings.TrimRight(body, " \t\r\n")
	if trimmed == "" {
		return watermarkBlock
	}
	trimmed = neutralizeActiveHTMLPlaintextAndFrameset(trimmed)
	insertAt := findSafeHTMLBodyInsertOffset(trimmed)
	prefix := strings.TrimRight(trimmed[:insertAt], " \t\r\n")
	suffix := trimmed[insertAt:]
	if hasVisibleTopLevelTailWatermark(prefix, watermarkBlock, footer) &&
		(suffix == "" || verifyTopLevelHTMLWatermark(trimmed, watermarkBlock, footer)) {
		return trimmed
	}
	closedPrefix := closeOpenHTMLContexts(prefix)
	closedPrefix = ensureTopLevelHTMLContext(closedPrefix, watermarkBlock, footer)
	var candidate string
	if closedPrefix == "" {
		candidate = watermarkBlock + suffix
	} else {
		candidate = closedPrefix + "\n" + watermarkBlock + suffix
	}
	return enforceVerifiedTopLevelHTMLWatermark(trimmed, candidate, watermarkBlock, footer)
}

var (
	htmlVoidTags = map[string]bool{
		"area": true, "base": true, "br": true, "col": true, "embed": true,
		"hr": true, "img": true, "input": true, "link": true, "meta": true,
		"param": true, "source": true, "track": true, "wbr": true,
	}
	// HTML5 raw-text and RCDATA elements whose bodies are scanned literally
	// until a matching closing tag when in the HTML namespace. <template> is
	// intentionally omitted because it parses nested HTML. <noscript> is handled
	// conditionally based on scriptingEnabled (raw-text only when scripting is
	// enabled; normal container when scripting is disabled, as in email clients).
	htmlRawTextTags = map[string]bool{
		"script": true, "style": true, "textarea": true, "title": true,
		"xmp": true, "iframe": true, "noembed": true, "noframes": true,
	}
	htmlRootTags = map[string]bool{
		"html": true, "head": true, "body": true,
	}
	htmlSVGIntegrationPoints = map[string]bool{
		"foreignobject": true, "desc": true, "title": true,
	}
	htmlMathMLTextIntegrationPoints = map[string]bool{
		"mi": true, "mo": true, "mn": true, "ms": true, "mtext": true,
	}
	// WHATWG 13.2.6.5 start tags that break out of foreign content back to HTML.
	htmlForeignBreakoutTags = map[string]bool{
		"b": true, "big": true, "blockquote": true, "body": true, "br": true,
		"center": true, "code": true, "dd": true, "div": true, "dl": true,
		"dt": true, "em": true, "embed": true, "h1": true, "h2": true,
		"h3": true, "h4": true, "h5": true, "h6": true, "head": true,
		"hr": true, "i": true, "img": true, "li": true, "listing": true,
		"menu": true, "meta": true, "nobr": true, "ol": true, "p": true,
		"pre": true, "ruby": true, "s": true, "small": true, "span": true,
		"strong": true, "strike": true, "sub": true, "sup": true,
		"table": true, "tt": true, "u": true, "ul": true, "var": true,
	}
	// WHATWG HTML5 13.2.4.2 "in scope" barrier tags (plus <select> whose
	// "in select" mode ignores outer end tags such as </div>) and table/foreign
	// scope boundaries that prevent outer closing tags from popping past them.
	htmlScopeBarrierTags = map[string]bool{
		"html": true, "table": true, "tbody": true, "thead": true, "tfoot": true,
		"tr": true, "td": true, "th": true, "caption": true,
		"template": true, "select": true, "object": true, "marquee": true, "applet": true,
		"svg": true, "math": true, "foreignobject": true, "desc": true,
	}
	htmlInlineFormattingTags = map[string]bool{
		"a": true, "b": true, "big": true, "code": true, "em": true,
		"font": true, "i": true, "label": true, "mark": true, "s": true,
		"small": true, "span": true, "strike": true, "strong": true,
		"sub": true, "sup": true, "tt": true, "u": true,
	}
	htmlSpecialContainerTags = map[string]bool{
		"address": true, "applet": true, "article": true, "aside": true,
		"blockquote": true, "caption": true, "center": true, "colgroup": true,
		"dd": true, "details": true, "dialog": true, "dir": true, "div": true,
		"dl": true, "dt": true, "fieldset": true, "figcaption": true,
		"figure": true, "footer": true, "form": true, "frame": true,
		"frameset": true, "h1": true, "h2": true, "h3": true, "h4": true,
		"h5": true, "h6": true, "header": true, "hgroup": true, "li": true,
		"listing": true, "main": true, "marquee": true, "math": true,
		"menu": true, "nav": true, "object": true, "ol": true, "p": true,
		"pre": true, "search": true, "section": true, "select": true,
		"summary": true, "svg": true, "table": true, "tbody": true, "td": true,
		"template": true, "tfoot": true, "th": true, "thead": true, "tr": true,
		"ul": true,
	}
	htmlImplicitlyClosesP = map[string]bool{
		"address": true, "article": true, "aside": true, "blockquote": true,
		"details": true, "dialog": true, "div": true, "dl": true,
		"fieldset": true, "figcaption": true, "figure": true, "footer": true,
		"form": true, "h1": true, "h2": true, "h3": true, "h4": true,
		"h5": true, "h6": true, "header": true, "hgroup": true, "hr": true,
		"main": true, "menu": true, "nav": true, "ol": true, "p": true,
		"pre": true, "search": true, "section": true, "table": true, "ul": true,
	}
)

const (
	htmlAttrBeforeName = iota
	htmlAttrName
	htmlAttrAfterName
	htmlAttrBeforeValue
	htmlAttrValueQuoted
	htmlAttrValueUnquoted
	htmlAttrAfterQuotedValue
	htmlAttrSelfClosing
)

func isHTMLWhitespace(ch byte) bool {
	return ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' || ch == '\f'
}

func asciiLowerByte(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

// asciiLowerTagName folds an ASCII HTML tag-name slice to lowercase without
// Unicode case folding, preserving 1:1 byte lengths and avoiding allocations
// when raw is already lowercase.
func asciiLowerTagName(raw string) string {
	var b strings.Builder
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if ch >= 'A' && ch <= 'Z' {
			if b.Len() == 0 {
				b.Grow(len(raw))
				b.WriteString(raw[:i])
			}
			b.WriteByte(ch + ('a' - 'A'))
		} else if b.Len() > 0 {
			b.WriteByte(ch)
		}
	}
	if b.Len() == 0 {
		return raw
	}
	return b.String()
}

func hasASCIIPrefixFold(s, lowerPrefix string) bool {
	if len(s) < len(lowerPrefix) {
		return false
	}
	for i := 0; i < len(lowerPrefix); i++ {
		if asciiLowerByte(s[i]) != lowerPrefix[i] {
			return false
		}
	}
	return true
}

func indexASCIIFold(s, lowerNeedle string) int {
	n := len(lowerNeedle)
	if n == 0 {
		return 0
	}
	if n > len(s) {
		return -1
	}
	first := lowerNeedle[0]
	for i := 0; i <= len(s)-n; i++ {
		if asciiLowerByte(s[i]) != first {
			continue
		}
		matched := true
		for j := 1; j < n; j++ {
			if asciiLowerByte(s[i+j]) != lowerNeedle[j] {
				matched = false
				break
			}
		}
		if matched {
			return i
		}
	}
	return -1
}

// findHTMLCommentEnd locates the earliest HTML5 comment closing delimiter
// ("-->" or "--!>") in rest and returns its byte offset and length.
func findHTMLCommentEnd(rest string) (int, int) {
	for i := 0; i+2 < len(rest); i++ {
		if rest[i] == '-' && rest[i+1] == '-' {
			if rest[i+2] == '>' {
				return i, 3
			}
			if i+3 < len(rest) && rest[i+2] == '!' && rest[i+3] == '>' {
				return i, 4
			}
		}
	}
	return -1, 0
}

// scanHTMLTagRemainder advances past HTML tag attributes starting at j using
// HTML5 attribute tokenization states, returning the next byte index after '>',
// whether the tag closed, whether a trailing "/>" was seen, and any unclosed
// quote character at EOF.
func scanHTMLTagRemainder(fragment string, j int) (nextIdx int, closedTag, selfClosing bool, quote byte) {
	n := len(fragment)
	state := htmlAttrBeforeName
	for j < n {
		ch := fragment[j]
		switch state {
		case htmlAttrBeforeName:
			switch {
			case isHTMLWhitespace(ch):
				j++
			case ch == '/':
				state = htmlAttrSelfClosing
				j++
			case ch == '>':
				return j + 1, true, false, 0
			default:
				state = htmlAttrName
				j++
			}
		case htmlAttrName:
			switch {
			case isHTMLWhitespace(ch):
				state = htmlAttrAfterName
				j++
			case ch == '/':
				state = htmlAttrSelfClosing
				j++
			case ch == '=':
				state = htmlAttrBeforeValue
				j++
			case ch == '>':
				return j + 1, true, false, 0
			default:
				j++
			}
		case htmlAttrAfterName:
			switch {
			case isHTMLWhitespace(ch):
				j++
			case ch == '/':
				state = htmlAttrSelfClosing
				j++
			case ch == '=':
				state = htmlAttrBeforeValue
				j++
			case ch == '>':
				return j + 1, true, false, 0
			default:
				state = htmlAttrName
				j++
			}
		case htmlAttrBeforeValue:
			switch {
			case isHTMLWhitespace(ch):
				j++
			case ch == '"' || ch == '\'':
				quote = ch
				state = htmlAttrValueQuoted
				j++
			case ch == '>':
				return j + 1, true, false, 0
			default:
				state = htmlAttrValueUnquoted
				j++
			}
		case htmlAttrValueQuoted:
			if ch == quote {
				quote = 0
				state = htmlAttrAfterQuotedValue
			}
			j++
		case htmlAttrValueUnquoted:
			switch {
			case isHTMLWhitespace(ch):
				state = htmlAttrBeforeName
				j++
			case ch == '>':
				return j + 1, true, false, 0
			default:
				j++
			}
		case htmlAttrAfterQuotedValue:
			switch {
			case isHTMLWhitespace(ch):
				state = htmlAttrBeforeName
				j++
			case ch == '/':
				state = htmlAttrSelfClosing
				j++
			case ch == '>':
				return j + 1, true, false, 0
			default:
				state = htmlAttrName
				j++
			}
		case htmlAttrSelfClosing:
			if ch == '>' {
				return j + 1, true, true, 0
			}
			state = htmlAttrBeforeName
		}
	}
	return j, false, false, quote
}

type htmlNamespace uint8

const (
	htmlNSHTML htmlNamespace = iota
	htmlNSSVG
	htmlNSMathML
)

type htmlStackEntry struct {
	tag       string
	ns        htmlNamespace
	htmlIntPt bool
}

type htmlOpenStack struct {
	entries        []htmlStackEntry
	positions      map[string][]int
	barrierIndices []int
	specialIndices []int
}

func (s *htmlOpenStack) currentNS() htmlNamespace {
	if len(s.entries) == 0 {
		return htmlNSHTML
	}
	return s.entries[len(s.entries)-1].ns
}

func (s *htmlOpenStack) inForeignContent() bool {
	return s.currentNS() != htmlNSHTML
}

func (s *htmlOpenStack) isHTMLIntegrationPoint() bool {
	if len(s.entries) == 0 {
		return false
	}
	return s.entries[len(s.entries)-1].htmlIntPt
}

func (s *htmlOpenStack) isMathMLTextIntegrationPoint() bool {
	if len(s.entries) == 0 {
		return false
	}
	top := s.entries[len(s.entries)-1]
	return top.ns == htmlNSMathML && htmlMathMLTextIntegrationPoints[top.tag]
}

func (s *htmlOpenStack) nextChildNS(tag string) htmlNamespace {
	curNS := s.currentNS()
	if curNS == htmlNSHTML || s.isHTMLIntegrationPoint() {
		switch tag {
		case "svg":
			return htmlNSSVG
		case "math":
			return htmlNSMathML
		default:
			return htmlNSHTML
		}
	}
	if s.isMathMLTextIntegrationPoint() && tag != "mglyph" && tag != "malignmark" {
		switch tag {
		case "svg":
			return htmlNSSVG
		case "math":
			return htmlNSMathML
		default:
			return htmlNSHTML
		}
	}
	return curNS
}

func (s *htmlOpenStack) popForeignToHTMLOrIntegrationPoint() {
	for len(s.entries) > 0 {
		if !s.inForeignContent() || s.isHTMLIntegrationPoint() || s.isMathMLTextIntegrationPoint() {
			break
		}
		s.popTop()
	}
}

func (s *htmlOpenStack) push(tag string, ns htmlNamespace, htmlIntPt bool) {
	if ns == htmlNSSVG && htmlSVGIntegrationPoints[tag] {
		htmlIntPt = true
	}
	idx := len(s.entries)
	s.entries = append(s.entries, htmlStackEntry{tag: tag, ns: ns, htmlIntPt: htmlIntPt})
	if s.positions == nil {
		s.positions = make(map[string][]int)
	}
	s.positions[tag] = append(s.positions[tag], idx)
	isMathMLBarrier := ns == htmlNSMathML && (htmlMathMLTextIntegrationPoints[tag] || tag == "annotation-xml")
	if htmlScopeBarrierTags[tag] || htmlIntPt || isMathMLBarrier {
		s.barrierIndices = append(s.barrierIndices, idx)
	}
	if ns == htmlNSHTML && htmlSpecialContainerTags[tag] {
		s.specialIndices = append(s.specialIndices, idx)
	}
}

func (s *htmlOpenStack) popTop() {
	if len(s.entries) == 0 {
		return
	}
	idx := len(s.entries) - 1
	tag := s.entries[idx].tag
	s.entries = s.entries[:idx]
	if pos := s.positions[tag]; len(pos) > 0 {
		s.positions[tag] = pos[:len(pos)-1]
	}
	if len(s.barrierIndices) > 0 && s.barrierIndices[len(s.barrierIndices)-1] == idx {
		s.barrierIndices = s.barrierIndices[:len(s.barrierIndices)-1]
	}
	if len(s.specialIndices) > 0 && s.specialIndices[len(s.specialIndices)-1] == idx {
		s.specialIndices = s.specialIndices[:len(s.specialIndices)-1]
	}
}

func (s *htmlOpenStack) popMatching(tagName string) {
	pos := s.positions[tagName]
	if len(pos) == 0 {
		return
	}
	targetIdx := pos[len(pos)-1]
	if len(s.barrierIndices) > 0 && s.barrierIndices[len(s.barrierIndices)-1] > targetIdx {
		return
	}
	// In WHATWG "in body" ("any other end tag"), a non-special end tag (such as
	// inline formatting elements, <p>, or <noscript> when scripting is disabled)
	// stops and is ignored if a special container (such as <div>) sits above it.
	targetEntry := s.entries[targetIdx]
	if targetEntry.ns == htmlNSHTML &&
		(htmlInlineFormattingTags[tagName] || tagName == "p" || !htmlSpecialContainerTags[tagName]) &&
		len(s.specialIndices) > 0 && s.specialIndices[len(s.specialIndices)-1] > targetIdx {
		return
	}
	for len(s.entries) > targetIdx {
		s.popTop()
	}
}

// closeOpenHTMLContexts walks an HTML fragment in both scripting-disabled
// (email clients) and scripting-enabled modes and appends the minimal closing
// delimiters (comment end, dangling tag/quote end, raw-text end tags, and open
// container end tags) needed to ensure subsequent HTML renders visibly at body
// level rather than being swallowed by an unclosed comment or hidden element.
func closeOpenHTMLContexts(fragment string) string {
	resNoScript := closeOpenHTMLContextsForMode(fragment, false)
	resScript := closeOpenHTMLContextsForMode(resNoScript.closed, true)
	return resScript.closed
}

type htmlContextCloseResult struct {
	closed                 string
	neededClose            bool
	openPlaintext          bool
	plaintextTagStart      int
	plaintextTagEnd        int
	framesetTagSpans       [][2]int
	framesetCloseSpans     [][2]int
	safeBodyCloseInsertIdx int
}

func closeOpenHTMLContextsWithStatus(fragment string) htmlContextCloseResult {
	resNoScript := closeOpenHTMLContextsForMode(fragment, false)
	if resNoScript.neededClose || resNoScript.openPlaintext {
		return resNoScript
	}
	return closeOpenHTMLContextsForMode(fragment, true)
}

func isRawTextTagForMode(tagName string, scriptingEnabled bool) bool {
	if htmlRawTextTags[tagName] {
		return true
	}
	return scriptingEnabled && tagName == "noscript"
}

// closeOpenHTMLContextsForMode scans raw UTF-8 bytes directly using ASCII
// case folding (never mixing strings.ToLower offsets with original offsets) and
// tracks the full nesting depth and HTML/SVG/MathML namespace transitions
// without an arbitrary truncation cap.
func closeOpenHTMLContextsForMode(fragment string, scriptingEnabled bool) htmlContextCloseResult {
	if fragment == "" {
		return htmlContextCloseResult{safeBodyCloseInsertIdx: -1}
	}
	n := len(fragment)
	var stack htmlOpenStack
	var suffix strings.Builder
	openPlaintext := false
	plaintextStart := -1
	plaintextEnd := -1
	var framesetOpenSpans [][2]int
	var framesetCloseSpans [][2]int
	safeCloseIdx := -1
	safeCloseValid := false

	invalidateSafeClose := func() {
		safeCloseValid = false
	}

	i := 0
	for i < n {
		lt := strings.IndexByte(fragment[i:], '<')
		if lt < 0 {
			if strings.Trim(fragment[i:], " \t\r\n\f") != "" {
				invalidateSafeClose()
			}
			break
		}
		if lt > 0 && strings.Trim(fragment[i:i+lt], " \t\r\n\f") != "" {
			invalidateSafeClose()
		}
		i += lt
		// HTML comment: <!-- ... --> (including HTML5 abrupt empty comments
		// <!-->, <!--->, and --!> endings).
		if strings.HasPrefix(fragment[i:], "<!--") {
			if i+4 < n && fragment[i+4] == '>' {
				i += 5
				continue
			}
			if i+5 < n && fragment[i+4] == '-' && fragment[i+5] == '>' {
				i += 6
				continue
			}
			endPos, closeLen := findHTMLCommentEnd(fragment[i+4:])
			if endPos < 0 {
				invalidateSafeClose()
				suffix.WriteString(" -->")
				break
			}
			i = i + 4 + endPos + closeLen
			continue
		}
		// CDATA section inside foreign content (<svg> / <math>) only when the
		// current open element is NOT in the HTML namespace (WHATWG 13.2.5.42).
		if stack.inForeignContent() && strings.HasPrefix(fragment[i:], "<![CDATA[") {
			invalidateSafeClose()
			end := strings.Index(fragment[i+9:], "]]>")
			if end < 0 {
				suffix.WriteString("]]>")
				break
			}
			i = i + 9 + end + 3
			continue
		}
		// Declaration / bogus comment / processing instruction (<!DOCTYPE ...>, <?xml ...>)
		if i+1 < n && (fragment[i+1] == '!' || fragment[i+1] == '?') {
			invalidateSafeClose()
			gt := strings.IndexByte(fragment[i+2:], '>')
			if gt < 0 {
				suffix.WriteByte('>')
				break
			}
			i = i + 2 + gt + 1
			continue
		}
		// Closing tag: </name ...> (per HTML5, non-ASCII-alpha after </ is a
		// bogus comment up to '>' and never closes an open element).
		if i+1 < n && fragment[i+1] == '/' {
			if i+2 >= n {
				invalidateSafeClose()
				break
			}
			if fragment[i+2] == '>' {
				invalidateSafeClose()
				i += 3
				continue
			}
			if !isHTMLTagNameStartByte(fragment[i+2]) {
				invalidateSafeClose()
				gt := strings.IndexByte(fragment[i+2:], '>')
				if gt < 0 {
					suffix.WriteByte('>')
					break
				}
				i = i + 2 + gt + 1
				continue
			}
			tagStart := i
			nameStart := i + 2
			j := nameStart
			for j < n && isHTMLTagNameByte(fragment[j]) {
				j++
			}
			tagName := asciiLowerTagName(fragment[nameStart:j])
			nextIdx, closedTag, _, quote := scanHTMLTagRemainder(fragment, j)
			if !closedTag {
				invalidateSafeClose()
				if quote != 0 {
					suffix.WriteByte(quote)
				}
				suffix.WriteByte('>')
				break
			}
			if !stack.inForeignContent() && tagName == "frameset" {
				framesetCloseSpans = append(framesetCloseSpans, [2]int{tagStart, nextIdx})
			}
			if !stack.inForeignContent() && (tagName == "body" || tagName == "html") {
				if tagName == "body" {
					safeCloseIdx = tagStart
					safeCloseValid = true
				} else if !safeCloseValid {
					safeCloseIdx = tagStart
					safeCloseValid = true
				}
			} else {
				invalidateSafeClose()
				if tagName != "" {
					stack.popMatching(tagName)
				}
			}
			i = nextIdx
			continue
		}
		// Opening tag: <name ...>
		if i+1 < n && isHTMLTagNameStartByte(fragment[i+1]) {
			invalidateSafeClose()
			tagStart := i
			nameStart := i + 1
			j := nameStart
			for j < n && isHTMLTagNameByte(fragment[j]) {
				j++
			}
			tagName := asciiLowerTagName(fragment[nameStart:j])
			nextIdx, closedTag, selfClosing, quote := scanHTMLTagRemainder(fragment, j)
			attrSlice := fragment[j:nextIdx]
			if !closedTag {
				if quote != 0 {
					suffix.WriteByte(quote)
				}
				suffix.WriteByte('>')
				childNS := stack.nextChildNS(tagName)
				if childNS == htmlNSHTML && tagName == "frameset" {
					framesetOpenSpans = append(framesetOpenSpans, [2]int{tagStart, nextIdx})
				}
				if !htmlVoidTags[tagName] && !htmlRootTags[tagName] {
					htmlIntPt := childNS == htmlNSMathML && tagName == "annotation-xml" && hasMathMLHTMLIntegrationEncoding(attrSlice)
					stack.push(tagName, childNS, htmlIntPt)
				}
				break
			}
			i = nextIdx
			if stack.inForeignContent() && !stack.isHTMLIntegrationPoint() && !stack.isMathMLTextIntegrationPoint() {
				if htmlForeignBreakoutTags[tagName] || (tagName == "font" && hasFontBreakoutAttr(attrSlice)) {
					stack.popForeignToHTMLOrIntegrationPoint()
				}
			}
			childNS := stack.nextChildNS(tagName)
			if childNS == htmlNSHTML && tagName == "frameset" {
				// Per WHATWG 13.2.6.4.7 ("in body"), frameset-ok stays "ok" across
				// empty containers (<div>, <p>, <a>, <input type="hidden">, etc.),
				// so any HTML-namespace <frameset> can replace <body> and drop the
				// watermark. Record all HTML-namespace <frameset> tags unconditionally.
				framesetOpenSpans = append(framesetOpenSpans, [2]int{tagStart, nextIdx})
			}
			if childNS == htmlNSHTML && (htmlVoidTags[tagName] || htmlRootTags[tagName]) {
				continue
			}
			// In HTML5, trailing "/>" only self-closes void tags (handled above)
			// and foreign elements (<svg>, <math>, and their descendants).
			if selfClosing && childNS != htmlNSHTML {
				continue
			}
			// In HTML5, <plaintext> in HTML namespace switches the tokenizer
			// permanently to PLAINTEXT state until EOF; no end tag can close it.
			if childNS == htmlNSHTML && tagName == "plaintext" {
				openPlaintext = true
				plaintextStart = tagStart
				plaintextEnd = nextIdx
				break
			}
			if childNS == htmlNSHTML && htmlImplicitlyClosesP[tagName] && len(stack.entries) > 0 && stack.entries[len(stack.entries)-1].tag == "p" {
				stack.popTop()
			}
			// Raw-text / RCDATA scanning ONLY applies in the HTML namespace;
			// inside foreign content (<svg>/<math>), <style>/<script>/<title>/etc.
			// are ordinary foreign elements parsed in normal DATA state.
			if childNS == htmlNSHTML && isRawTextTagForMode(tagName, scriptingEnabled) {
				closeMarker := "</" + tagName
				var rel int
				closeSuffix := closeMarker + ">"
				if tagName == "script" {
					rel, closeSuffix = findHTMLScriptCloseTag(fragment[i:])
				} else {
					rel = findHTMLCloseTag(fragment[i:], closeMarker)
				}
				if rel < 0 {
					suffix.WriteString(closeSuffix)
					break
				}
				endNext, endClosed, _, endQuote := scanHTMLTagRemainder(fragment, i+rel+len(closeMarker))
				if !endClosed {
					if endQuote != 0 {
						suffix.WriteByte(endQuote)
					}
					suffix.WriteByte('>')
					break
				}
				i = endNext
				continue
			}
			htmlIntPt := childNS == htmlNSMathML && tagName == "annotation-xml" && hasMathMLHTMLIntegrationEncoding(attrSlice)
			stack.push(tagName, childNS, htmlIntPt)
			continue
		}
		invalidateSafeClose()
		i++
	}

	for k := len(stack.entries) - 1; k >= 0; k-- {
		suffix.WriteString("</")
		suffix.WriteString(stack.entries[k].tag)
		suffix.WriteByte('>')
	}
	finalCloseIdx := -1
	if safeCloseValid {
		finalCloseIdx = safeCloseIdx
	}
	if suffix.Len() == 0 {
		return htmlContextCloseResult{
			closed:                 fragment,
			neededClose:            false,
			openPlaintext:          openPlaintext,
			plaintextTagStart:      plaintextStart,
			plaintextTagEnd:        plaintextEnd,
			framesetTagSpans:       framesetOpenSpans,
			framesetCloseSpans:     framesetCloseSpans,
			safeBodyCloseInsertIdx: finalCloseIdx,
		}
	}
	return htmlContextCloseResult{
		closed:                 fragment + suffix.String(),
		neededClose:            true,
		openPlaintext:          openPlaintext,
		plaintextTagStart:      plaintextStart,
		plaintextTagEnd:        plaintextEnd,
		framesetTagSpans:       framesetOpenSpans,
		framesetCloseSpans:     framesetCloseSpans,
		safeBodyCloseInsertIdx: finalCloseIdx,
	}
}

// neutralizeActiveHTMLPlaintextAndFrameset rewrites unclosable HTML5 <plaintext>
// tags (which permanently consume EOF and swallow any appended watermark) into
// HTML-escaped <pre> blocks, and rewrites body-suppressing <frameset> tags into
// <div> containers so both scripting-enabled and scripting-disabled parsers
// construct a visible <body> element for the attribution watermark.
func neutralizeActiveHTMLPlaintextAndFrameset(fragment string) string {
	current := fragment
	for range maxHTMLRepairPasses {
		changed := false
		// 1. Neutralize active <plaintext> in either scripting mode.
		for _, scripting := range []bool{false, true} {
			res := closeOpenHTMLContextsForMode(current, scripting)
			if res.openPlaintext && res.plaintextTagStart >= 0 && res.plaintextTagEnd >= res.plaintextTagStart && res.plaintextTagEnd <= len(current) {
				before := current[:res.plaintextTagStart]
				rest := current[res.plaintextTagEnd:]
				current = before + "<pre>" + html.EscapeString(rest) + "</pre>"
				changed = true
				break
			}
		}
		if changed {
			continue
		}
		// 2. Unconditionally neutralize all HTML-namespace <frameset> tags in
		// either scripting mode so frameset-ok quirks can never replace <body>.
		for _, scripting := range []bool{false, true} {
			res := closeOpenHTMLContextsForMode(current, scripting)
			if len(res.framesetTagSpans) > 0 {
				current = rewriteFramesetSpans(current, res.framesetTagSpans, res.framesetCloseSpans)
				changed = true
				break
			}
		}
		if !changed {
			break
		}
	}
	return current
}

func rewriteFramesetSpans(src string, openSpans, closeSpans [][2]int) string {
	type replacement struct {
		start int
		end   int
		text  string
	}
	reps := make([]replacement, 0, len(openSpans)+len(closeSpans))
	for _, sp := range openSpans {
		reps = append(reps, replacement{start: sp[0], end: sp[1], text: `<div data-linger-neutralized="frameset">`})
	}
	for _, sp := range closeSpans {
		reps = append(reps, replacement{start: sp[0], end: sp[1], text: "</div>"})
	}
	// Insertion sort by start offset (tiny slice).
	for i := 1; i < len(reps); i++ {
		for j := i; j > 0 && reps[j].start < reps[j-1].start; j-- {
			reps[j], reps[j-1] = reps[j-1], reps[j]
		}
	}
	var out strings.Builder
	out.Grow(len(src) + len(reps)*32)
	pos := 0
	for _, rep := range reps {
		if rep.start < pos || rep.end > len(src) {
			continue
		}
		out.WriteString(src[pos:rep.start])
		out.WriteString(rep.text)
		pos = rep.end
	}
	out.WriteString(src[pos:])
	return out.String()
}

// findSafeHTMLBodyInsertOffset returns the byte offset of a genuine trailing
// </body> or </html> closing tag ONLY when both scripting-disabled and
// scripting-enabled scanners agree it lies outside comments, raw-text/script
// blocks, attributes, and foreign namespaces, with no trailing content after it.
func findSafeHTMLBodyInsertOffset(trimmed string) int {
	resNoScript := closeOpenHTMLContextsForMode(trimmed, false)
	if resNoScript.safeBodyCloseInsertIdx < 0 {
		return len(trimmed)
	}
	resScript := closeOpenHTMLContextsForMode(trimmed, true)
	if resScript.safeBodyCloseInsertIdx != resNoScript.safeBodyCloseInsertIdx {
		return len(trimmed)
	}
	return resNoScript.safeBodyCloseInsertIdx
}

func isHTMLTagDelimiter(rest string, pos int) bool {
	if pos >= len(rest) {
		return true
	}
	ch := rest[pos]
	return ch == '>' || ch == '/' || isHTMLWhitespace(ch)
}

// findHTMLScriptCloseTag locates the closing "</script" tag in HTML5 script
// data, tracking escaped ("<!--") and double-escaped ("<!-- ... <script>")
// states per WHATWG HTML5 13.2.5.6 and 13.2.5.14-13.2.5.33 directly on raw
// UTF-8 bytes with ASCII case folding. When no closing tag is found before EOF,
// it returns (-1, closeSuffix) where closeSuffix escapes any active
// double-escaped state before closing "</script>".
func findHTMLScriptCloseTag(rest string) (int, string) {
	const (
		scriptData = iota
		scriptDataEscaped
		scriptDataEscapedDash
		scriptDataEscapedDashDash
		scriptDataDoubleEscaped
		scriptDataDoubleEscapedDash
		scriptDataDoubleEscapedDashDash
	)
	state := scriptData
	for i := 0; i < len(rest); {
		switch state {
		case scriptData:
			if strings.HasPrefix(rest[i:], "<!--") {
				// Per WHATWG 13.2.5.19, "<!--" enters script data escaped dash
				// dash state so "<!-->" and "<!--->" exit immediately to
				// script data state.
				state = scriptDataEscapedDashDash
				i += 4
				continue
			}
			if hasASCIIPrefixFold(rest[i:], "</script") && isHTMLTagDelimiter(rest, i+8) {
				return i, ""
			}
			i++
		case scriptDataEscaped:
			if rest[i] == '-' {
				state = scriptDataEscapedDash
				i++
				continue
			}
			if rest[i] == '<' {
				if hasASCIIPrefixFold(rest[i:], "</script") && isHTMLTagDelimiter(rest, i+8) {
					return i, ""
				}
				if hasASCIIPrefixFold(rest[i:], "<script") && i+7 < len(rest) && isHTMLTagDelimiter(rest, i+7) {
					state = scriptDataDoubleEscaped
					i += 8
					continue
				}
			}
			i++
		case scriptDataEscapedDash:
			switch rest[i] {
			case '-':
				state = scriptDataEscapedDashDash
				i++
			case '<':
				state = scriptDataEscaped
			default:
				state = scriptDataEscaped
				i++
			}
		case scriptDataEscapedDashDash:
			switch rest[i] {
			case '-':
				i++
			case '>':
				state = scriptData
				i++
			case '<':
				state = scriptDataEscaped
			default:
				state = scriptDataEscaped
				i++
			}
		case scriptDataDoubleEscaped:
			if rest[i] == '-' {
				state = scriptDataDoubleEscapedDash
				i++
				continue
			}
			if rest[i] == '<' &&
				hasASCIIPrefixFold(rest[i:], "</script") &&
				i+8 < len(rest) &&
				isHTMLTagDelimiter(rest, i+8) {
				state = scriptDataEscaped
				i += 9
				continue
			}
			i++
		case scriptDataDoubleEscapedDash:
			switch rest[i] {
			case '-':
				state = scriptDataDoubleEscapedDashDash
				i++
			case '<':
				state = scriptDataDoubleEscaped
			default:
				state = scriptDataDoubleEscaped
				i++
			}
		case scriptDataDoubleEscapedDashDash:
			switch rest[i] {
			case '-':
				i++
			case '>':
				state = scriptData
				i++
			case '<':
				state = scriptDataDoubleEscaped
			default:
				state = scriptDataDoubleEscaped
				i++
			}
		}
	}
	switch state {
	case scriptDataDoubleEscaped, scriptDataDoubleEscapedDash, scriptDataDoubleEscapedDashDash:
		return -1, " --></script>"
	default:
		return -1, "</script>"
	}
}

// findHTMLCloseTag scans raw HTML bytes directly using ASCII case folding for
// closeMarker (which must be lowercase ASCII, e.g. "</style") followed by an
// HTML5 tag-name delimiter or EOF.
func findHTMLCloseTag(rest, closeMarker string) int {
	offset := 0
	for offset <= len(rest)-len(closeMarker) {
		idx := indexASCIIFold(rest[offset:], closeMarker)
		if idx < 0 {
			return -1
		}
		pos := offset + idx
		after := pos + len(closeMarker)
		if isHTMLTagDelimiter(rest, after) {
			return pos
		}
		offset = after
	}
	return -1
}

// hasVisibleTopLevelTailWatermark reports whether prefix already ends with a
// genuine, visible top-level watermark block outside all comments, raw-text
// elements, attributes, and container wrappers under BOTH scripting-enabled
// and scripting-disabled (email client) WHATWG HTML5 parsers.
func hasVisibleTopLevelTailWatermark(prefix, watermarkBlock, footer string) bool {
	if !strings.HasSuffix(prefix, watermarkBlock) {
		return false
	}
	beforeWM := prefix[:len(prefix)-len(watermarkBlock)]
	for _, scripting := range []bool{false, true} {
		res := closeOpenHTMLContextsForMode(beforeWM, scripting)
		if res.neededClose || res.openPlaintext || len(res.framesetTagSpans) > 0 {
			return false
		}
	}
	for _, scripting := range []bool{true, false} {
		doc, err := xnethtml.ParseWithOptions(strings.NewReader(prefix), xnethtml.ParseOptionEnableScripting(scripting))
		if err != nil {
			return false
		}
		bodyNode := findFirstElement(doc, "body")
		if bodyNode == nil || !hasSafeWatermarkContext(doc, bodyNode) {
			return false
		}
		last := lastNonWhitespaceChild(bodyNode)
		if !isMatchingAttributionParagraph(last, footer) {
			return false
		}
	}
	return true
}

// ensureTopLevelHTMLContext verifies with BOTH scripting-enabled and
// scripting-disabled WHATWG HTML5 parsers that appending watermarkBlock after
// closedPrefix yields a direct child of <body>, appending any remaining comment
// or ancestor closing tags needed to escape exotic HTML5 parser differentials.
func ensureTopLevelHTMLContext(closedPrefix, watermarkBlock, footer string) string {
	current := closedPrefix
	for range maxHTMLRepairPasses {
		candidate := watermarkBlock
		if current != "" {
			candidate = current + "\n" + watermarkBlock
		}
		repaired := false
		for _, scripting := range []bool{false, true} {
			doc, err := xnethtml.ParseWithOptions(strings.NewReader(candidate), xnethtml.ParseOptionEnableScripting(scripting))
			if err != nil {
				continue
			}
			bodyNode := findFirstElement(doc, "body")
			if bodyNode == nil {
				continue
			}
			if last := lastNonWhitespaceChild(bodyNode); isMatchingAttributionParagraph(last, footer) {
				continue
			}
			closing := missingClosingTagsForWatermark(doc, bodyNode, footer)
			if closing == "" {
				continue
			}
			current += closing
			repaired = true
			break
		}
		if !repaired {
			return current
		}
	}
	return current
}

func findFirstElement(root *xnethtml.Node, tagName string) *xnethtml.Node {
	stack := []*xnethtml.Node{root}
	for len(stack) > 0 {
		cur := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if cur.Type == xnethtml.ElementNode && cur.Data == tagName {
			return cur
		}
		for c := cur.LastChild; c != nil; c = c.PrevSibling {
			stack = append(stack, c)
		}
	}
	return nil
}

func lastNonWhitespaceChild(parent *xnethtml.Node) *xnethtml.Node {
	for c := parent.LastChild; c != nil; c = c.PrevSibling {
		if c.Type == xnethtml.TextNode && strings.Trim(c.Data, " \t\r\n\f") == "" {
			continue
		}
		return c
	}
	return nil
}

func isMatchingAttributionParagraph(node *xnethtml.Node, expectedFooter string) bool {
	if node == nil || node.Type != xnethtml.ElementNode || node.Namespace != "" || node.Data != "p" || len(node.Attr) != 2 {
		return false
	}
	hasAttr := false
	hasStyle := false
	for _, attr := range node.Attr {
		if attr.Namespace != "" {
			continue
		}
		if attr.Key == attributionAttrKey && attr.Val == attributionAttrVal {
			hasAttr = true
		}
		if attr.Key == "style" && attr.Val == attributionStyle {
			hasStyle = true
		}
	}
	if !hasAttr || !hasStyle {
		return false
	}
	var text strings.Builder
	for c := node.FirstChild; c != nil; c = c.NextSibling {
		if c.Type != xnethtml.TextNode {
			return false
		}
		text.WriteString(c.Data)
	}
	return text.String() == expectedFooter
}

func missingClosingTagsForWatermark(doc, bodyNode *xnethtml.Node, footer string) string {
	var lastMatch *xnethtml.Node
	var lastSwallowedHost *xnethtml.Node
	var lastSwallowedComment *xnethtml.Node
	stack := []*xnethtml.Node{doc}
	for len(stack) > 0 {
		cur := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if isMatchingAttributionParagraph(cur, footer) {
			lastMatch = cur
		} else if cur.Type == xnethtml.TextNode &&
			strings.Contains(cur.Data, attributionAttrKey) &&
			cur.Parent != nil && cur.Parent.Type == xnethtml.ElementNode {
			lastSwallowedHost = cur.Parent
		} else if cur.Type == xnethtml.CommentNode &&
			strings.Contains(cur.Data, attributionAttrKey) {
			lastSwallowedComment = cur
		}
		for c := cur.LastChild; c != nil; c = c.PrevSibling {
			stack = append(stack, c)
		}
	}

	var closing strings.Builder
	var start *xnethtml.Node
	switch {
	case lastMatch != nil:
		start = lastMatch.Parent
	case lastSwallowedComment != nil:
		closing.WriteString(" -->")
		start = lastSwallowedComment.Parent
	case lastSwallowedHost != nil:
		start = lastSwallowedHost
	}
	if start == nil {
		return closing.String()
	}

	for anc := start; anc != nil && anc != bodyNode; anc = anc.Parent {
		if anc.Type != xnethtml.ElementNode {
			continue
		}
		if htmlRootTags[anc.Data] {
			break
		}
		if anc.Data == "plaintext" {
			return ""
		}
		if anc.Data == "script" && lastSwallowedHost == anc {
			closing.WriteString(" --></script>")
			continue
		}
		closing.WriteString("</")
		closing.WriteString(anc.Data)
		closing.WriteByte('>')
	}
	return closing.String()
}

func isHTMLTagNameStartByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// isHTMLTagNameByte matches WHATWG HTML5 13.2.5.8 (Tag name state): every byte
// continues the tag name until ASCII whitespace, '/', or '>'.
func isHTMLTagNameByte(b byte) bool {
	return !isHTMLWhitespace(b) && b != '/' && b != '>'
}

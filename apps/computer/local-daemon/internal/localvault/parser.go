package localvault

import (
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"gopkg.in/yaml.v3"
)

// ParsedChunk is one heading-bounded section chunk with exact 1-based line spans.
type ParsedChunk struct {
	HeadingPath  string
	HeadingLevel int
	StartLine    int
	EndLine      int
	RawText      string
}

// ParsedLink is one Obsidian [[wikilink]] or ![[embed]] edge inside a note.
type ParsedLink struct {
	RawTarget   string
	Heading     string
	Alias       string
	LineNo      int
	IsEmbed     bool
	ContextLine string
}

// ParsedNote holds structured metadata, heading chunks, tags, and links for one Markdown file.
type ParsedNote struct {
	Title       string
	Aliases     []string
	Tags        []string
	Frontmatter map[string]any
	LineCount   int
	Chunks      []ParsedChunk
	Links       []ParsedLink
}

var (
	atxHeadingRe = regexp.MustCompile(`^(#{1,6})\s+(.+?)\s*#*\s*$`)
	wikilinkRe   = regexp.MustCompile(`(!?)\[\[([^\]\r\n]+)\]\]`)
	hexColorRe   = regexp.MustCompile(`^[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$`)
	pureDigitsRe = regexp.MustCompile(`^[0-9]+$`)
	linkRefDefRe = regexp.MustCompile(`^[ ]{0,3}\[[^\[\]\r\n]+\]:\s*\S`)
)

// ParseMarkdown extracts YAML frontmatter, heading hierarchy, inline tags,
// Obsidian wikilinks, and line-numbered section chunks from a Markdown note.
func ParseMarkdown(relPath, content string) ParsedNote {
	normalized := strings.TrimPrefix(content, "\ufeff")
	normalized = strings.ReplaceAll(normalized, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	lines := strings.Split(normalized, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}

	note := ParsedNote{
		Title:       defaultNoteTitle(relPath),
		Frontmatter: map[string]any{},
		LineCount:   len(lines),
	}

	bodyStart := 0
	if len(lines) > 0 && strings.TrimRight(lines[0], " \t") == "---" {
		endIdx := -1
		for i := 1; i < len(lines); i++ {
			t := strings.TrimRight(lines[i], " \t")
			if t == "---" || t == "..." {
				endIdx = i
				break
			}
		}
		if endIdx > 0 {
			fmText := strings.Join(lines[1:endIdx], "\n")
			if parseFrontmatter(fmText, &note) {
				bodyStart = endIdx + 1
			}
		}
	}

	tagSet := map[string]bool{}
	for _, t := range note.Tags {
		if nt := normalizeTag(t); nt != "" {
			tagSet[nt] = true
		}
	}

	type headingFrame struct {
		level int
		text  string
	}
	var stack []headingFrame
	currentHeadingPath := ""
	currentHeadingLevel := 0
	chunkStartLine := bodyStart + 1
	var chunkBuf []string
	firstH1Seen := false
	hasFrontmatterTitle := false
	if rawTitle, ok := note.Frontmatter["title"]; ok {
		if s, ok := rawTitle.(string); ok && strings.TrimSpace(s) != "" {
			hasFrontmatterTitle = true
		}
	}

	flushChunk := func(endLine int) {
		if len(chunkBuf) == 0 {
			return
		}
		splitAndAppendChunks(&note.Chunks, currentHeadingPath, currentHeadingLevel, chunkStartLine, chunkBuf)
		chunkBuf = nil
	}

	blockState := newMarkdownBlockState()

	for idx := bodyStart; idx < len(lines); idx++ {
		lineNo := idx + 1
		line := lines[idx]
		trimmed := strings.TrimSpace(line)

		content, isCode := blockState.step(line)
		if isCode {
			if len(chunkBuf) == 0 {
				chunkStartLine = lineNo
			}
			chunkBuf = append(chunkBuf, line)
			continue
		}

		if content != "" {
			if m := atxHeadingRe.FindStringSubmatch(content); m != nil {
				level := len(m[1])
				headingText := strings.TrimSpace(m[2])
				if level == 1 && !firstH1Seen && !hasFrontmatterTitle && headingText != "" {
					note.Title = headingText
					firstH1Seen = true
				}
				if level <= 3 {
					flushChunk(lineNo - 1)
					for len(stack) > 0 && stack[len(stack)-1].level >= level {
						stack = stack[:len(stack)-1]
					}
					stack = append(stack, headingFrame{level: level, text: headingText})
					parts := make([]string, len(stack))
					for i, frame := range stack {
						parts[i] = frame.text
					}
					currentHeadingPath = strings.Join(parts, " > ")
					currentHeadingLevel = level
					chunkStartLine = lineNo
				}
			}

			cleanedLine := stripInlineCode(content)
			for _, tag := range extractInlineTags(cleanedLine) {
				tagSet[tag] = true
			}
			note.Links = append(note.Links, extractWikilinks(cleanedLine, lineNo, trimmed)...)
		}

		if len(chunkBuf) == 0 {
			chunkStartLine = lineNo
		}
		chunkBuf = append(chunkBuf, line)
	}
	flushChunk(len(lines))

	// Ensure even an empty note gets one searchable title chunk so it is discoverable.
	if len(note.Chunks) == 0 {
		note.Chunks = append(note.Chunks, ParsedChunk{
			HeadingPath:  "",
			HeadingLevel: 0,
			StartLine:    1,
			EndLine:      max(1, len(lines)),
			RawText:      note.Title,
		})
	}

	tags := make([]string, 0, len(tagSet))
	for t := range tagSet {
		tags = append(tags, t)
	}
	slices.Sort(tags)
	note.Tags = tags
	return note
}

func defaultNoteTitle(relPath string) string {
	base := path.Base(relPath)
	ext := path.Ext(base)
	if ext != "" {
		base = strings.TrimSuffix(base, ext)
	}
	if strings.TrimSpace(base) == "" {
		return relPath
	}
	return base
}

func parseFrontmatter(fmText string, note *ParsedNote) bool {
	if strings.TrimSpace(fmText) == "" {
		return true
	}
	var raw map[string]any
	if err := yaml.Unmarshal([]byte(fmText), &raw); err != nil || raw == nil {
		return false
	}
	keys := make([]string, 0, len(raw))
	for k := range raw {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	aliasSeen := map[string]bool{}
	for _, k := range keys {
		v := raw[k]
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "" {
			continue
		}
		sanitized := sanitizeFrontmatterValue(v)
		if sanitized != nil {
			note.Frontmatter[lk] = sanitized
		}
		switch lk {
		case "title":
			if s, ok := sanitized.(string); ok && strings.TrimSpace(s) != "" {
				note.Title = strings.TrimSpace(s)
			}
		case "tags", "tag":
			note.Tags = append(note.Tags, extractStringSlice(sanitized)...)
		case "aliases", "alias":
			for _, alias := range extractAliasSlice(sanitized) {
				dedupKey := strings.ToLower(alias)
				if !aliasSeen[dedupKey] {
					aliasSeen[dedupKey] = true
					note.Aliases = append(note.Aliases, alias)
				}
			}
		}
	}
	return true
}

func sanitizeFrontmatterValue(v any) any {
	switch val := v.(type) {
	case string:
		return strings.TrimSpace(val)
	case bool, int, int64, uint64, float64:
		return val
	case time.Time:
		if val.Hour() == 0 && val.Minute() == 0 && val.Second() == 0 && val.Nanosecond() == 0 && val.Location() == time.UTC {
			return val.Format("2006-01-02")
		}
		if val.Nanosecond() != 0 {
			return val.Format(time.RFC3339Nano)
		}
		return val.Format(time.RFC3339)
	case map[string]any:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		out := make(map[string]any, len(val))
		for _, k := range keys {
			lk := strings.ToLower(strings.TrimSpace(k))
			if lk == "" {
				continue
			}
			if sanitized := sanitizeFrontmatterValue(val[k]); sanitized != nil {
				out[lk] = sanitized
			}
		}
		if len(out) == 0 {
			return nil
		}
		return out
	case []any:
		out := make([]string, 0, len(val))
		for _, item := range val {
			if item == nil {
				continue
			}
			sanitized := sanitizeFrontmatterValue(item)
			if sanitized == nil {
				continue
			}
			if s, ok := sanitized.(string); ok {
				if s != "" {
					out = append(out, s)
				}
				continue
			}
			if encoded, err := json.Marshal(sanitized); err == nil {
				if s := strings.TrimSpace(string(encoded)); s != "" {
					out = append(out, s)
				}
				continue
			}
			if s := strings.TrimSpace(fmt.Sprint(sanitized)); s != "" {
				out = append(out, s)
			}
		}
		return out
	default:
		if v == nil {
			return nil
		}
		s := strings.TrimSpace(fmt.Sprint(v))
		if s == "" {
			return nil
		}
		return s
	}
}

func extractStringSlice(v any) []string {
	switch val := v.(type) {
	case string:
		if val == "" {
			return nil
		}
		parts := strings.FieldsFunc(val, func(r rune) bool {
			return r == ',' || unicode.IsSpace(r)
		})
		return parts
	case []string:
		return val
	default:
		return nil
	}
}

func extractAliasSlice(v any) []string {
	switch val := v.(type) {
	case string:
		if strings.TrimSpace(val) == "" {
			return nil
		}
		rawParts := strings.Split(val, ",")
		out := make([]string, 0, len(rawParts))
		for _, part := range rawParts {
			if trimmed := strings.TrimSpace(part); trimmed != "" {
				out = append(out, trimmed)
			}
		}
		return out
	case []string:
		return val
	default:
		return nil
	}
}

func normalizeTag(raw string) string {
	t := strings.TrimSpace(raw)
	t = strings.TrimPrefix(t, "#")
	t = strings.Trim(t, `"'.,;:!?()[]{}`)
	t = strings.Trim(t, "/")
	if t == "" || pureDigitsRe.MatchString(t) || hexColorRe.MatchString(t) {
		return ""
	}
	hasAlphaNum := false
	for _, r := range t {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			hasAlphaNum = true
			break
		}
	}
	if !hasAlphaNum {
		return ""
	}
	return strings.ToLower(t)
}

// markdownBlockState tracks CommonMark blockquote/list container indentation,
// fenced code blocks (section 4.5), and indented code blocks (section 4.4)
// across both ParseMarkdown and findHeadingLineRange.
type markdownBlockState struct {
	inFence             bool
	fenceChar           byte
	fenceLen            int
	fenceContainer      int
	fenceQuoteDepth     int
	inIndentedCode      bool
	containerIndent     int
	containerQuoteDepth int
	inParagraph         bool
}

func newMarkdownBlockState() markdownBlockState {
	return markdownBlockState{}
}

func stripBlockquoteAndMeasureIndent(line string) (afterIndent string, indent, quoteDepth int) {
	i := 0
	lineCol := 0
	baseCol := 0
	n := len(line)

	// Strip zero or more CommonMark blockquote markers (`>` preceded by 0..3 spaces).
	for i < n {
		j := i
		c := lineCol
		for j < n {
			if line[j] == ' ' {
				c++
				j++
			} else if line[j] == '\t' {
				c += 4 - (c % 4)
				j++
			} else {
				break
			}
		}
		if j < n && line[j] == '>' && c-baseCol <= 3 {
			quoteDepth++
			i = j + 1
			lineCol = c + 1
			if i < n && line[i] == ' ' {
				i++
				lineCol++
				baseCol = lineCol
			} else if i < n && line[i] == '\t' {
				// Per CommonMark section 2.2, the optional space after '>' consumes
				// one column from the tab stop and the remaining columns count as indent.
				baseCol = lineCol + 1
				lineCol += 4 - (lineCol % 4)
				i++
			} else {
				baseCol = lineCol
			}
			continue
		}
		break
	}

	for i < n {
		if line[i] == ' ' {
			lineCol++
			i++
		} else if line[i] == '\t' {
			lineCol += 4 - (lineCol % 4)
			i++
		} else {
			break
		}
	}
	return line[i:], lineCol - baseCol, quoteDepth
}

func parseListMarkerWidth(afterIndent string, startCol int) (contentOffset int, ok bool) {
	n := len(afterIndent)
	if n == 0 {
		return 0, false
	}
	markerEnd := 0
	switch afterIndent[0] {
	case '-', '*', '+':
		markerEnd = 1
	default:
		for markerEnd < n && markerEnd < 9 && afterIndent[markerEnd] >= '0' && afterIndent[markerEnd] <= '9' {
			markerEnd++
		}
		if markerEnd == 0 || markerEnd >= n || (afterIndent[markerEnd] != '.' && afterIndent[markerEnd] != ')') {
			return 0, false
		}
		markerEnd++
	}
	if markerEnd == n {
		return markerEnd + 1, true
	}
	if afterIndent[markerEnd] != ' ' && afterIndent[markerEnd] != '\t' {
		return 0, false
	}
	wsCols := 0
	col := startCol + markerEnd
	j := markerEnd
	for j < n {
		if afterIndent[j] == ' ' {
			wsCols++
			col++
			j++
		} else if afterIndent[j] == '\t' {
			step := 4 - (col % 4)
			wsCols += step
			col += step
			j++
		} else {
			break
		}
	}
	if j == n || wsCols >= 5 {
		// Per CommonMark section 5.2, an empty list item or one starting with an indented
		// code block uses a single space after the marker for its content column.
		wsCols = 1
	}
	return markerEnd + wsCols, true
}

func matchFenceMarker(afterIndent string) (ch byte, count int, rest string, ok bool) {
	if len(afterIndent) < 3 {
		return 0, 0, "", false
	}
	ch = afterIndent[0]
	if ch != '`' && ch != '~' {
		return 0, 0, "", false
	}
	for count < len(afterIndent) && afterIndent[count] == ch {
		count++
	}
	if count < 3 {
		return 0, 0, "", false
	}
	return ch, count, afterIndent[count:], true
}

func (s *markdownBlockState) step(line string) (content string, isCode bool) {
	afterIndent, indent, quoteDepth := stripBlockquoteAndMeasureIndent(line)

	// Leaving a blockquote closes any fenced block opened inside it.
	if s.inFence && quoteDepth < s.fenceQuoteDepth {
		s.inFence = false
		s.fenceChar = 0
		s.fenceLen = 0
		s.fenceContainer = 0
		s.fenceQuoteDepth = 0
	}

	if afterIndent == "" {
		if s.inFence {
			return "", true
		}
		s.inParagraph = false
		return "", false
	}

	if s.inFence {
		if indent <= s.fenceContainer+3 {
			if ch, count, rest, ok := matchFenceMarker(afterIndent); ok &&
				ch == s.fenceChar && count >= s.fenceLen && strings.TrimSpace(rest) == "" {
				s.inFence = false
				s.fenceChar = 0
				s.fenceLen = 0
				s.fenceContainer = 0
				s.fenceQuoteDepth = 0
			}
		}
		return "", true
	}

	if quoteDepth != s.containerQuoteDepth {
		s.containerIndent = 0
		s.containerQuoteDepth = quoteDepth
		s.inIndentedCode = false
		s.inParagraph = false
	}

	// Dedenting below an active list container exits the list unless a new list marker starts here.
	if indent < s.containerIndent {
		s.containerIndent = 0
	}

	// CommonMark section 4.4: indented code blocks are >= containerIndent+4 and cannot
	// interrupt an active paragraph.
	if indent >= s.containerIndent+4 && (s.inIndentedCode || !s.inParagraph) {
		s.inIndentedCode = true
		return "", true
	}
	s.inIndentedCode = false

	// CommonMark section 4.5: fenced code blocks may be indented up to containerIndent+3
	// and can interrupt a paragraph.
	if indent <= s.containerIndent+3 {
		if ch, count, rest, ok := matchFenceMarker(afterIndent); ok {
			if ch != '`' || strings.IndexByte(rest, '`') < 0 {
				s.inFence = true
				s.fenceChar = ch
				s.fenceLen = count
				s.fenceContainer = s.containerIndent
				s.fenceQuoteDepth = quoteDepth
				s.inParagraph = false
				return "", true
			}
		}
	}

	// Track active bullet / ordered list container column for nested fenced or indented blocks.
	if indent <= s.containerIndent+3 {
		if width, ok := parseListMarkerWidth(afterIndent, indent); ok {
			s.containerIndent = indent + width
			s.containerQuoteDepth = quoteDepth
		}
	}

	trimmed := strings.TrimSpace(afterIndent)
	if atxHeadingRe.MatchString(trimmed) {
		s.inParagraph = false
	} else {
		s.inParagraph = true
	}
	return trimmed, false
}

func stripInlineCode(line string) string {
	if !strings.ContainsRune(line, '`') {
		return line
	}
	type tickRun struct {
		start int
		end   int
	}
	n := len(line)
	var runs []tickRun
	byLen := map[int][]int{}
	for i := 0; i < n; {
		if line[i] != '`' {
			i++
			continue
		}
		end := i + 1
		for end < n && line[end] == '`' {
			end++
		}
		idx := len(runs)
		runs = append(runs, tickRun{start: i, end: end})
		byLen[end-i] = append(byLen[end-i], idx)
		i = end
	}

	var out strings.Builder
	out.Grow(n)
	pos := 0
	for runIdx := 0; runIdx < len(runs); {
		r := runs[runIdx]
		if pos < r.start {
			out.WriteString(line[pos:r.start])
		}
		runLen := r.end - r.start
		list := byLen[runLen]
		for len(list) > 0 && list[0] <= runIdx {
			list = list[1:]
		}
		byLen[runLen] = list
		if len(list) > 0 {
			closeIdx := list[0]
			byLen[runLen] = list[1:]
			pos = runs[closeIdx].end
			runIdx = closeIdx + 1
			continue
		}
		out.WriteString(line[r.start:r.end])
		pos = r.end
		runIdx++
	}
	if pos < n {
		out.WriteString(line[pos:])
	}
	return out.String()
}

func isTagBoundaryRune(r rune) bool {
	if unicode.IsSpace(r) {
		return true
	}
	if !unicode.IsPunct(r) {
		return false
	}
	switch r {
	case '/', '-', '_', '#', '\\', '&', '"', '\'':
		return false
	default:
		return true
	}
}

func isTagStartRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_'
}

func isASCIILetter(r rune) bool {
	return (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z')
}

func htmlQuoteStateBit(q rune) uint8 {
	switch q {
	case '"':
		return 1 << 1
	case '\'':
		return 1 << 2
	default:
		return 1 << 0
	}
}

func excludedTagMask(runes []rune) []bool {
	n := len(runes)
	var mask []bool
	markRange := func(start, end int) {
		if mask == nil {
			mask = make([]bool, n)
		}
		for k := start; k < end; k++ {
			mask[k] = true
		}
	}

	// Mask Markdown inline link destinations `](...)` with nested/escaped paren support.
	// Match unescaped parentheses in a single linear pass so repeated unclosed `](` runs
	// cannot degrade to O(N^2).
	firstLinkOpen := -1
	for i := 0; i < n-1; i++ {
		if runes[i] == ']' && runes[i+1] == '(' {
			firstLinkOpen = i
			break
		}
	}
	if firstLinkOpen >= 0 {
		var openStack []int
		var linkClose map[int]int
		for p := firstLinkOpen; p < n; {
			if runes[p] == '\\' && p+1 < n {
				p += 2
				continue
			}
			switch runes[p] {
			case '(':
				openStack = append(openStack, p)
			case ')':
				if len(openStack) > 0 {
					openPos := openStack[len(openStack)-1]
					openStack = openStack[:len(openStack)-1]
					if openPos > firstLinkOpen && runes[openPos-1] == ']' {
						if linkClose == nil {
							linkClose = make(map[int]int)
						}
						linkClose[openPos-1] = p
					}
				}
			}
			p++
		}
		if len(linkClose) > 0 {
			for i := firstLinkOpen; i < n-1; i++ {
				if runes[i] != ']' || runes[i+1] != '(' {
					continue
				}
				if closePos, ok := linkClose[i]; ok {
					markRange(i+2, closePos)
					i = closePos
				}
			}
		}
	}

	// Mask HTML tags and attributes (e.g. `<a href="#secret-section">`) while
	// leaving bare comparisons like `x < 5 #tag` untouched.
	// Memoize failed (position, quote-state) pairs so repeated unclosed tags
	// (with or without trailing quoted `>`) stay strictly O(N).
	var deadHTML []uint8
	for i := 0; i < n-1; i++ {
		if runes[i] != '<' {
			continue
		}
		next := runes[i+1]
		if !isASCIILetter(next) && next != '/' && next != '!' {
			continue
		}
		var quote rune
		p := i + 2
		matched := false
		seenGT := false
		for p < n {
			if deadHTML != nil && deadHTML[p]&htmlQuoteStateBit(quote) != 0 {
				break
			}
			ch := runes[p]
			if quote != 0 {
				if ch == quote {
					quote = 0
				} else if ch == '>' {
					seenGT = true
				}
			} else if ch == '"' || ch == '\'' {
				quote = ch
			} else if ch == '>' {
				markRange(i, p+1)
				i = p
				matched = true
				break
			}
			p++
		}
		if matched {
			continue
		}
		if p == n && !seenGT {
			// No '>' remains anywhere in runes[i+2:n], so no later HTML opener can close.
			break
		}
		if p > i+2 {
			if deadHTML == nil {
				deadHTML = make([]uint8, n)
			}
			var q rune
			for k := i + 2; k < p; k++ {
				deadHTML[k] |= htmlQuoteStateBit(q)
				ch := runes[k]
				if q != 0 {
					if ch == q {
						q = 0
					}
				} else if ch == '"' || ch == '\'' {
					q = ch
				}
			}
		}
	}

	return mask
}

func extractInlineTags(line string) []string {
	// Markdown link reference definitions (`[label]: #dest`) never carry inline tags.
	if linkRefDefRe.MatchString(line) {
		return nil
	}
	var tags []string
	runes := []rune(line)
	n := len(runes)
	excluded := excludedTagMask(runes)
	for i := 0; i < n; i++ {
		if runes[i] != '#' {
			continue
		}
		if excluded != nil && excluded[i] {
			continue
		}
		// Must be start of line or preceded by whitespace / non-quote non-path punctuation,
		// and never an Obsidian self-heading wikilink [[#Heading]].
		if i > 0 {
			prev := runes[i-1]
			if prev == '[' && i >= 2 && runes[i-2] == '[' {
				continue
			}
			if !isTagBoundaryRune(prev) {
				continue
			}
		}
		// Require a letter, digit, or underscore immediately after '#' (rejecting headings, #-, #/).
		if i+1 >= n || !isTagStartRune(runes[i+1]) {
			continue
		}
		j := i + 1
		for j < n && isTagRune(runes[j]) {
			j++
		}
		raw := string(runes[i+1 : j])
		if nt := normalizeTag(raw); nt != "" {
			tags = append(tags, nt)
		}
		i = j - 1
	}
	return tags
}

func isTagRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-' || r == '/'
}

func stripWikilinkBrackets(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimPrefix(trimmed, "![[")
	trimmed = strings.TrimPrefix(trimmed, "[[")
	trimmed = strings.TrimSuffix(trimmed, "]]")
	return strings.TrimSpace(trimmed)
}

func splitWikilinkInner(inner string) (targetPart, heading, alias string) {
	targetPart = strings.TrimSpace(inner)
	if idx := strings.IndexByte(targetPart, '|'); idx >= 0 {
		left := targetPart[:idx]
		// Obsidian escapes pipes inside Markdown tables as [[Note\|Alias]].
		left = strings.TrimSuffix(left, `\`)
		alias = strings.TrimSpace(targetPart[idx+1:])
		targetPart = strings.TrimSpace(left)
	}
	if idx := strings.IndexByte(targetPart, '#'); idx >= 0 {
		heading = strings.TrimSpace(targetPart[idx+1:])
		targetPart = strings.TrimSpace(targetPart[:idx])
	}
	return targetPart, heading, alias
}

func extractWikilinks(line string, lineNo int, contextLine string) []ParsedLink {
	matches := wikilinkRe.FindAllStringSubmatch(line, -1)
	if len(matches) == 0 {
		return nil
	}
	ctxExcerpt := contextLine
	if len([]rune(ctxExcerpt)) > 180 {
		ctxExcerpt = string([]rune(ctxExcerpt)[:180]) + "..."
	}
	out := make([]ParsedLink, 0, len(matches))
	for _, m := range matches {
		isEmbed := m[1] == "!"
		inner := strings.TrimSpace(m[2])
		if inner == "" {
			continue
		}
		targetPart, heading, alias := splitWikilinkInner(inner)
		if targetPart == "" && heading == "" {
			continue
		}
		out = append(out, ParsedLink{
			RawTarget:   targetPart,
			Heading:     heading,
			Alias:       alias,
			LineNo:      lineNo,
			IsEmbed:     isEmbed,
			ContextLine: ctxExcerpt,
		})
	}
	return out
}

func splitAndAppendChunks(dest *[]ParsedChunk, headingPath string, headingLevel, startLine int, lines []string) {
	if len(lines) == 0 {
		return
	}
	var acc []string
	accRunes := 0
	curStart := startLine
	for i, line := range lines {
		lr := len([]rune(line)) + 1
		if len(acc) > 0 && accRunes+lr > MaxChunkRunes {
			text := strings.TrimSpace(strings.Join(acc, "\n"))
			if text != "" {
				*dest = append(*dest, ParsedChunk{
					HeadingPath:  headingPath,
					HeadingLevel: headingLevel,
					StartLine:    curStart,
					EndLine:      curStart + len(acc) - 1,
					RawText:      text,
				})
			}
			acc = nil
			accRunes = 0
			curStart = startLine + i
		}
		acc = append(acc, line)
		accRunes += lr
	}
	if len(acc) > 0 {
		text := strings.TrimSpace(strings.Join(acc, "\n"))
		if text != "" {
			*dest = append(*dest, ParsedChunk{
				HeadingPath:  headingPath,
				HeadingLevel: headingLevel,
				StartLine:    curStart,
				EndLine:      curStart + len(acc) - 1,
				RawText:      text,
			})
		}
	}
}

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

	inFence := false
	fenceChar := byte(0)
	fenceLen := 0

	for idx := bodyStart; idx < len(lines); idx++ {
		lineNo := idx + 1
		line := lines[idx]
		trimmed := strings.TrimSpace(line)

		if nextInFence, nextChar, nextLen, isFenceLine := updateFenceState(line, inFence, fenceChar, fenceLen); isFenceLine {
			inFence = nextInFence
			fenceChar = nextChar
			fenceLen = nextLen
			if len(chunkBuf) == 0 {
				chunkStartLine = lineNo
			}
			chunkBuf = append(chunkBuf, line)
			continue
		}

		if !inFence {
			if m := atxHeadingRe.FindStringSubmatch(trimmed); m != nil {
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

			cleanedLine := stripInlineCode(line)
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

func updateFenceState(line string, inFence bool, fenceChar byte, fenceLen int) (nextInFence bool, nextChar byte, nextLen int, isFenceLine bool) {
	// Per CommonMark section 4.5, a code fence may be indented by at most 3 spaces (never 4+ spaces or tabs).
	indent := 0
	for indent < len(line) && line[indent] == ' ' {
		indent++
	}
	if indent >= 4 || (indent < len(line) && line[indent] == '\t') {
		return inFence, fenceChar, fenceLen, false
	}
	afterIndent := line[indent:]
	if len(afterIndent) < 3 {
		return inFence, fenceChar, fenceLen, false
	}
	ch := afterIndent[0]
	if ch != '`' && ch != '~' {
		return inFence, fenceChar, fenceLen, false
	}
	count := 0
	for count < len(afterIndent) && afterIndent[count] == ch {
		count++
	}
	if count < 3 {
		return inFence, fenceChar, fenceLen, false
	}
	rest := afterIndent[count:]
	if !inFence {
		// Per CommonMark section 4.5, a backtick opening fence info string must not contain backticks.
		if ch == '`' && strings.IndexByte(rest, '`') >= 0 {
			return false, 0, 0, false
		}
		return true, ch, count, true
	}
	// Per CommonMark section 4.5, a closing fence must have no trailing non-whitespace characters.
	if ch == fenceChar && count >= fenceLen && strings.TrimSpace(rest) == "" {
		return false, 0, 0, true
	}
	return inFence, fenceChar, fenceLen, false
}

func stripInlineCode(line string) string {
	if !strings.ContainsRune(line, '`') {
		return line
	}
	var out strings.Builder
	out.Grow(len(line))
	n := len(line)
	for i := 0; i < n; {
		if line[i] != '`' {
			out.WriteByte(line[i])
			i++
			continue
		}
		openEnd := i
		for openEnd < n && line[openEnd] == '`' {
			openEnd++
		}
		runLen := openEnd - i
		closePos := -1
		for j := openEnd; j < n; {
			if line[j] != '`' {
				j++
				continue
			}
			cEnd := j
			for cEnd < n && line[cEnd] == '`' {
				cEnd++
			}
			if cEnd-j == runLen {
				closePos = cEnd
				break
			}
			j = cEnd
		}
		if closePos >= 0 {
			i = closePos
			continue
		}
		out.WriteString(line[i:openEnd])
		i = openEnd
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
	case '/', '-', '_', '#', '\\', '&':
		return false
	default:
		return true
	}
}

func isTagStartRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_'
}

func markdownLinkDestMask(runes []rune) []bool {
	n := len(runes)
	var mask []bool
	for i := 0; i < n-1; i++ {
		if runes[i] != ']' || runes[i+1] != '(' {
			continue
		}
		depth := 1
		p := i + 2
		for p < n && depth > 0 {
			if runes[p] == '\\' && p+1 < n {
				p += 2
				continue
			}
			switch runes[p] {
			case '(':
				depth++
			case ')':
				depth--
			}
			p++
		}
		if depth == 0 {
			if mask == nil {
				mask = make([]bool, n)
			}
			for k := i + 2; k < p-1; k++ {
				mask[k] = true
			}
			i = p - 1
		}
	}
	return mask
}

func extractInlineTags(line string) []string {
	var tags []string
	runes := []rune(line)
	n := len(runes)
	inLinkDest := markdownLinkDestMask(runes)
	for i := 0; i < n; i++ {
		if runes[i] != '#' {
			continue
		}
		if inLinkDest != nil && inLinkDest[i] {
			continue
		}
		// Must be start of line or preceded by whitespace / non-path punctuation,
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

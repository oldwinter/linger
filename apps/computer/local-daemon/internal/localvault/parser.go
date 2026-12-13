package localvault

import (
	"fmt"
	"path"
	"regexp"
	"slices"
	"strings"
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
	if len(lines) > 0 && strings.TrimSpace(lines[0]) == "---" {
		endIdx := -1
		for i := 1; i < len(lines); i++ {
			t := strings.TrimSpace(lines[i])
			if t == "---" || t == "..." {
				endIdx = i
				break
			}
		}
		if endIdx > 0 {
			fmText := strings.Join(lines[1:endIdx], "\n")
			parseFrontmatter(fmText, &note)
			bodyStart = endIdx + 1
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

		if fc, fl, ok := detectFence(trimmed); ok {
			if !inFence {
				inFence = true
				fenceChar = fc
				fenceLen = fl
			} else if fc == fenceChar && fl >= fenceLen {
				inFence = false
				fenceChar = 0
				fenceLen = 0
			}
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

func parseFrontmatter(fmText string, note *ParsedNote) {
	var raw map[string]any
	if err := yaml.Unmarshal([]byte(fmText), &raw); err != nil || raw == nil {
		return
	}
	for k, v := range raw {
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
			note.Aliases = append(note.Aliases, extractStringSlice(sanitized)...)
		}
	}
}

func sanitizeFrontmatterValue(v any) any {
	switch val := v.(type) {
	case string:
		return strings.TrimSpace(val)
	case bool, int, int64, uint64, float64:
		return val
	case []any:
		out := make([]string, 0, len(val))
		for _, item := range val {
			if item == nil {
				continue
			}
			s := strings.TrimSpace(fmt.Sprint(item))
			if s != "" {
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

func normalizeTag(raw string) string {
	t := strings.TrimSpace(raw)
	t = strings.TrimPrefix(t, "#")
	t = strings.Trim(t, `"'.,;:!?()[]{}`)
	if t == "" || pureDigitsRe.MatchString(t) || hexColorRe.MatchString(t) {
		return ""
	}
	return strings.ToLower(t)
}

func detectFence(trimmed string) (byte, int, bool) {
	if len(trimmed) < 3 {
		return 0, 0, false
	}
	ch := trimmed[0]
	if ch != '`' && ch != '~' {
		return 0, 0, false
	}
	count := 0
	for count < len(trimmed) && trimmed[count] == ch {
		count++
	}
	if count < 3 {
		return 0, 0, false
	}
	return ch, count, true
}

func stripInlineCode(line string) string {
	if !strings.ContainsRune(line, '`') {
		return line
	}
	var out strings.Builder
	out.Grow(len(line))
	inCode := false
	for i := 0; i < len(line); i++ {
		if line[i] == '`' {
			inCode = !inCode
			continue
		}
		if !inCode {
			out.WriteByte(line[i])
		}
	}
	return out.String()
}

func extractInlineTags(line string) []string {
	var tags []string
	runes := []rune(line)
	n := len(runes)
	for i := 0; i < n; i++ {
		if runes[i] != '#' {
			continue
		}
		// Must be start of line or preceded by whitespace / opening bracket.
		if i > 0 {
			prev := runes[i-1]
			if !unicode.IsSpace(prev) && prev != '(' && prev != '[' && prev != ',' && prev != ';' {
				continue
			}
		}
		// Ignore ATX headings (# followed by space or #).
		if i+1 >= n || unicode.IsSpace(runes[i+1]) || runes[i+1] == '#' {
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
		targetPart := inner
		alias := ""
		if idx := strings.IndexByte(inner, '|'); idx >= 0 {
			targetPart = strings.TrimSpace(inner[:idx])
			alias = strings.TrimSpace(inner[idx+1:])
		}
		heading := ""
		if idx := strings.IndexByte(targetPart, '#'); idx >= 0 {
			heading = strings.TrimSpace(targetPart[idx+1:])
			targetPart = strings.TrimSpace(targetPart[:idx])
		}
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

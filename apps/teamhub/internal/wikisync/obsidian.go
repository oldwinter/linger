package wikisync

import (
	"errors"
	"fmt"
	"path"
	"regexp"
	"strings"
)

// ErrInvalidPageKey signals a malformed or path-traversing Wiki page key.
var ErrInvalidPageKey = errors.New("invalid wiki page key")

// VaultFrontmatter holds the standard YAML frontmatter metadata written for
// Git and Obsidian vault synchronization.
type VaultFrontmatter struct {
	Title      string
	Collection string
	PageKey    string
	DocumentID string
	VersionID  string
	SHA256     string
	UpdatedAt  string
	Tags       []string
}

var (
	validPageKeyPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._/-]*\.md$`)
	mdLinkPattern       = regexp.MustCompile(`(!?)\[([^\]]+)\]\(([^)\s]+)\)`)
	obsidianLinkPattern = regexp.MustCompile(`\[\[([^\]|#]+)(#[^\]|]+)?(?:\|([^\]]+))?\]\]`)
)

// ValidateVaultPageKey checks that pageKey is a normalized relative .md path
// without traversal segments, backslashes, or leading slashes.
func ValidateVaultPageKey(pageKey string) (string, error) {
	trimmed := strings.TrimSpace(pageKey)
	if trimmed == "" || strings.HasPrefix(trimmed, "/") || strings.Contains(trimmed, "\\") || strings.ContainsRune(trimmed, 0) {
		return "", fmt.Errorf("%w: %q", ErrInvalidPageKey, pageKey)
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: %q", ErrInvalidPageKey, pageKey)
		}
	}
	cleaned := path.Clean(trimmed)
	if !validPageKeyPattern.MatchString(cleaned) {
		return "", fmt.Errorf("%w: %q", ErrInvalidPageKey, pageKey)
	}
	return cleaned, nil
}

// CollectionFromPageKey returns the leading collection folder of a Wiki page key.
func CollectionFromPageKey(pageKey string) string {
	trimmed := strings.TrimPrefix(strings.TrimSpace(pageKey), "/")
	if idx := strings.IndexByte(trimmed, '/'); idx > 0 {
		return trimmed[:idx]
	}
	return "general"
}

// RenderVaultMarkdown formats a Wiki page with standard YAML frontmatter and
// optionally converts relative Markdown links to Obsidian [[WikiLink]] syntax.
func RenderVaultMarkdown(meta VaultFrontmatter, markdown string, obsidian bool) string {
	body := strings.ReplaceAll(markdown, "\r\n", "\n")
	if _, stripped, hadFM := ParseVaultMarkdown(body); hadFM {
		body = stripped
	}
	if obsidian {
		body = MarkdownLinksToObsidian(body, meta.PageKey)
	}
	fm := formatVaultFrontmatter(meta)
	trimmedBody := strings.TrimLeft(body, "\n")
	if !strings.HasSuffix(trimmedBody, "\n") {
		trimmedBody += "\n"
	}
	return fm + "\n\n" + trimmedBody
}

// ParseVaultMarkdown parses leading YAML frontmatter written by RenderVaultMarkdown
// and returns the extracted metadata, the body without frontmatter, and whether
// frontmatter was present.
func ParseVaultMarkdown(content string) (VaultFrontmatter, string, bool) {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	if !strings.HasPrefix(normalized, "---\n") {
		return VaultFrontmatter{}, normalized, false
	}
	rest := normalized[len("---\n"):]
	endIdx := strings.Index(rest, "\n---\n")
	endLen := len("\n---\n")
	if endIdx < 0 {
		if strings.HasSuffix(rest, "\n---") {
			endIdx = len(rest) - len("\n---")
			endLen = len("\n---")
		} else {
			return VaultFrontmatter{}, normalized, false
		}
	}
	header := rest[:endIdx]
	body := strings.TrimLeft(rest[endIdx+endLen:], "\n")
	var meta VaultFrontmatter
	for _, rawLine := range strings.Split(header, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:colon])
		val := yamlUnquote(strings.TrimSpace(line[colon+1:]))
		switch key {
		case "title":
			meta.Title = val
		case "collection":
			meta.Collection = val
		case "linger_page_key":
			meta.PageKey = val
		case "linger_document_id":
			meta.DocumentID = val
		case "linger_version_id":
			meta.VersionID = val
		case "linger_sha256":
			meta.SHA256 = val
		case "updated_at":
			meta.UpdatedAt = val
		case "tags":
			meta.Tags = parseInlineYAMLList(strings.TrimSpace(line[colon+1:]))
		}
	}
	return meta, body, true
}

// MarkdownLinksToObsidian converts relative internal Wiki links into Obsidian
// [[target|alias]] wikilinks while preserving code fences, inline code, images,
// external URLs, and anchors.
func MarkdownLinksToObsidian(markdown, currentPageKey string) string {
	return replaceOutsideCodeFences(markdown, func(segment string) string {
		return replaceOutsideInlineCode(segment, func(chunk string) string {
			return mdLinkPattern.ReplaceAllStringFunc(chunk, func(match string) string {
				sub := mdLinkPattern.FindStringSubmatch(match)
				if len(sub) < 4 || sub[1] == "!" {
					return match
				}
				label := sub[2]
				href := sub[3]
				resolved, anchor := resolveRelativePageKey(currentPageKey, href)
				if resolved == "" {
					return match
				}
				target := strings.TrimSuffix(resolved, ".md")
				if strings.EqualFold(path.Base(target), label) {
					if anchor != "" {
						return fmt.Sprintf("[[%s%s]]", target, anchor)
					}
					return fmt.Sprintf("[[%s]]", target)
				}
				if anchor != "" {
					return fmt.Sprintf("[[%s%s|%s]]", target, anchor, label)
				}
				return fmt.Sprintf("[[%s|%s]]", target, label)
			})
		})
	})
}

// ObsidianLinksToMarkdown converts Obsidian [[target#anchor|alias]] links back
// to canonical relative Markdown links for Wiki reconciliation.
func ObsidianLinksToMarkdown(markdown, currentPageKey string) string {
	return replaceOutsideCodeFences(markdown, func(segment string) string {
		return replaceOutsideInlineCode(segment, func(chunk string) string {
			return obsidianLinkPattern.ReplaceAllStringFunc(chunk, func(match string) string {
				sub := obsidianLinkPattern.FindStringSubmatch(match)
				if len(sub) < 4 {
					return match
				}
				rawTarget := strings.TrimSpace(sub[1])
				anchor := sub[2]
				alias := strings.TrimSpace(sub[3])
				if rawTarget == "" || strings.Contains(rawTarget, "://") {
					return match
				}
				targetKey := strings.TrimPrefix(rawTarget, "/")
				if !strings.HasSuffix(strings.ToLower(targetKey), ".md") {
					targetKey += ".md"
				}
				rel := relativeMarkdownPath(currentPageKey, targetKey)
				label := alias
				if label == "" {
					label = strings.TrimSuffix(path.Base(targetKey), ".md")
				}
				return fmt.Sprintf("[%s](%s%s)", label, rel, anchor)
			})
		})
	})
}

func resolveRelativePageKey(currentPageKey, rawHref string) (string, string) {
	href := strings.TrimSpace(rawHref)
	if href == "" ||
		strings.HasPrefix(href, "#") ||
		strings.HasPrefix(href, "/") ||
		strings.Contains(href, "://") ||
		strings.HasPrefix(strings.ToLower(href), "mailto:") {
		return "", ""
	}
	anchor := ""
	if hashIdx := strings.IndexByte(href, '#'); hashIdx >= 0 {
		anchor = href[hashIdx:]
		href = href[:hashIdx]
	}
	if !strings.HasSuffix(strings.ToLower(href), ".md") {
		return "", ""
	}
	baseDir := path.Dir(strings.TrimPrefix(strings.TrimSpace(currentPageKey), "/"))
	if baseDir == "." {
		baseDir = ""
	}
	joined := path.Clean(path.Join(baseDir, href))
	if joined == "." || strings.HasPrefix(joined, "../") || strings.HasPrefix(joined, "/") {
		return "", ""
	}
	return joined, anchor
}

func relativeMarkdownPath(fromPageKey, toPageKey string) string {
	fromDir := path.Dir(strings.TrimPrefix(strings.TrimSpace(fromPageKey), "/"))
	if fromDir == "." || fromDir == "" {
		return toPageKey
	}
	fromParts := strings.Split(fromDir, "/")
	toParts := strings.Split(strings.TrimPrefix(toPageKey, "/"), "/")
	common := 0
	for common < len(fromParts) && common < len(toParts)-1 && fromParts[common] == toParts[common] {
		common++
	}
	upCount := len(fromParts) - common
	parts := make([]string, 0, upCount+len(toParts)-common)
	for range upCount {
		parts = append(parts, "..")
	}
	parts = append(parts, toParts[common:]...)
	return strings.Join(parts, "/")
}

func formatVaultFrontmatter(meta VaultFrontmatter) string {
	lines := []string{
		"---",
		fmt.Sprintf("title: %s", yamlQuote(meta.Title)),
		fmt.Sprintf("collection: %s", yamlQuote(meta.Collection)),
		fmt.Sprintf("linger_page_key: %s", yamlQuote(meta.PageKey)),
		fmt.Sprintf("linger_document_id: %s", yamlQuote(meta.DocumentID)),
		fmt.Sprintf("linger_version_id: %s", yamlQuote(meta.VersionID)),
		fmt.Sprintf("linger_sha256: %s", yamlQuote(meta.SHA256)),
	}
	if meta.UpdatedAt != "" {
		lines = append(lines, fmt.Sprintf("updated_at: %s", yamlQuote(meta.UpdatedAt)))
	}
	tags := meta.Tags
	if len(tags) == 0 {
		tags = []string{"lingerx-wiki"}
		if meta.Collection != "" {
			tags = append(tags, meta.Collection)
		}
	}
	quotedTags := make([]string, 0, len(tags))
	for _, tag := range tags {
		quotedTags = append(quotedTags, yamlQuote(tag))
	}
	lines = append(lines, fmt.Sprintf("tags: [%s]", strings.Join(quotedTags, ", ")))
	lines = append(lines, "---")
	return strings.Join(lines, "\n")
}

func yamlQuote(value string) string {
	var b strings.Builder
	b.Grow(len(value) + 2)
	b.WriteByte('"')
	for i := range len(value) {
		switch value[i] {
		case '\\':
			b.WriteString(`\\`)
		case '"':
			b.WriteString(`\"`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			b.WriteByte(value[i])
		}
	}
	b.WriteByte('"')
	return b.String()
}

func yamlUnquote(value string) string {
	if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
		inner := value[1 : len(value)-1]
		var b strings.Builder
		b.Grow(len(inner))
		for i := 0; i < len(inner); i++ {
			if inner[i] == '\\' && i+1 < len(inner) {
				i++
				switch inner[i] {
				case '\\':
					b.WriteByte('\\')
				case '"':
					b.WriteByte('"')
				case 'n':
					b.WriteByte('\n')
				case 'r':
					b.WriteByte('\r')
				case 't':
					b.WriteByte('\t')
				default:
					b.WriteByte('\\')
					b.WriteByte(inner[i])
				}
				continue
			}
			b.WriteByte(inner[i])
		}
		return b.String()
	}
	if len(value) >= 2 && value[0] == '\'' && value[len(value)-1] == '\'' {
		return strings.ReplaceAll(value[1:len(value)-1], "''", "'")
	}
	return value
}

func parseInlineYAMLList(raw string) []string {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "[") || !strings.HasSuffix(trimmed, "]") {
		return nil
	}
	inner := strings.TrimSpace(trimmed[1 : len(trimmed)-1])
	if inner == "" {
		return nil
	}
	parts := strings.Split(inner, ",")
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		if v := yamlUnquote(strings.TrimSpace(part)); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func replaceOutsideCodeFences(markdown string, fn func(string) string) string {
	lines := strings.Split(markdown, "\n")
	var out []string
	var buf []string
	inFence := false
	fenceChar := byte(0)

	flushBuf := func() {
		if len(buf) == 0 {
			return
		}
		transformed := fn(strings.Join(buf, "\n"))
		out = append(out, strings.Split(transformed, "\n")...)
		buf = nil
	}

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if !inFence {
			if strings.HasPrefix(trimmed, "```") {
				flushBuf()
				inFence = true
				fenceChar = '`'
				out = append(out, line)
				continue
			}
			if strings.HasPrefix(trimmed, "~~~") {
				flushBuf()
				inFence = true
				fenceChar = '~'
				out = append(out, line)
				continue
			}
			buf = append(buf, line)
		} else {
			out = append(out, line)
			if (fenceChar == '`' && strings.HasPrefix(trimmed, "```")) ||
				(fenceChar == '~' && strings.HasPrefix(trimmed, "~~~")) {
				inFence = false
				fenceChar = 0
			}
		}
	}
	flushBuf()
	return strings.Join(out, "\n")
}

func replaceOutsideInlineCode(text string, fn func(string) string) string {
	if !strings.ContainsRune(text, '`') {
		return fn(text)
	}
	var out strings.Builder
	i := 0
	last := 0
	for i < len(text) {
		if text[i] != '`' {
			i++
			continue
		}
		if i > last {
			out.WriteString(fn(text[last:i]))
		}
		tickStart := i
		for i < len(text) && text[i] == '`' {
			i++
		}
		delim := text[tickStart:i]
		closeIdx := strings.Index(text[i:], delim)
		if closeIdx < 0 {
			out.WriteString(text[tickStart:])
			return out.String()
		}
		end := i + closeIdx + len(delim)
		out.WriteString(text[tickStart:end])
		i = end
		last = i
	}
	if last < len(text) {
		out.WriteString(fn(text[last:]))
	}
	return out.String()
}

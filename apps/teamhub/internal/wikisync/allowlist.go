package wikisync

import (
	"encoding/json"
	"fmt"
	"path"
	"slices"
	"strings"
)

// privateGardenCollections lists collections that are permanently hard-blocked
// from Public Garden export and snapshots regardless of frontmatter publish or
// owner publish_approved flags.
var privateGardenCollections = map[string]struct{}{
	"contacts": {},
	"clients":  {},
	"sessions": {},
	"timeline": {},
	"daily":    {},
	"private":  {},
}

// internalFrontmatterKeys names YAML frontmatter fields treated as internal
// LingerX metadata that must never leak into public Knowledge Garden output.
var internalFrontmatterKeys = map[string]struct{}{
	"linger_page_key":    {},
	"linger_document_id": {},
	"linger_version_id":  {},
	"linger_sha256":      {},
	"lint_warnings":      {},
	"publish":            {},
	"publish_approved":   {},
	"source":             {},
	"target_page_key":    {},
	"target_document_id": {},
	"base_version_id":    {},
	"base_sha256":        {},
	"local_sha256":       {},
	"recorded_at":        {},
}

// IsPermanentlyPrivateGardenPage reports whether a Wiki page belongs to a
// permanently private collection or an index navigation file and must NEVER
// be exported or published to a Public Garden, even if frontmatter has
// publish: true or publish_approved = true.
func IsPermanentlyPrivateGardenPage(pageKey, collection string) bool {
	normKey := strings.ToLower(strings.Trim(strings.TrimSpace(pageKey), "/"))
	if normKey == "index.md" || normKey == "index" ||
		strings.HasSuffix(normKey, "/index.md") || strings.HasSuffix(normKey, "/index") {
		return true
	}
	normCol := strings.ToLower(strings.Trim(strings.TrimSpace(collection), "/"))
	if _, blocked := privateGardenCollections[normCol]; blocked {
		return true
	}
	if normKey != "" {
		segments := strings.Split(normKey, "/")
		if len(segments) > 0 {
			if _, blocked := privateGardenCollections[segments[0]]; blocked {
				return true
			}
		}
		for _, seg := range segments {
			if seg == "private" {
				return true
			}
		}
	}
	return false
}

// ExtractFrontmatterHeader splits leading YAML frontmatter delimited by "---"
// lines from the Markdown body. Trailing spaces on delimiter lines are tolerated.
func ExtractFrontmatterHeader(content string) (header, body string, hasFrontmatter bool) {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	if len(lines) < 2 || strings.TrimRight(lines[0], " \t") != "---" {
		return "", normalized, false
	}
	closeIdx := -1
	for i := 1; i < len(lines); i++ {
		if strings.TrimRight(lines[i], " \t") == "---" {
			closeIdx = i
			break
		}
	}
	if closeIdx < 0 {
		return "", normalized, false
	}
	header = strings.Join(lines[1:closeIdx], "\n")
	body = strings.TrimLeft(strings.Join(lines[closeIdx+1:], "\n"), "\n")
	return header, body, true
}

// HasStrictFrontmatterPublishTrue reports whether leading YAML frontmatter
// declares top-level `publish: true` as a strict unquoted YAML 1.2 boolean.
// Quoted strings ("true", 'true'), truthy aliases (yes, 1, True, TRUE, on),
// indented nested keys, and duplicate conflicting keys all return false.
func HasStrictFrontmatterPublishTrue(markdown string) bool {
	header, _, ok := ExtractFrontmatterHeader(markdown)
	if !ok {
		return false
	}
	foundTrue := false
	foundNonTrue := false
	for _, rawLine := range strings.Split(header, "\n") {
		if rawLine == "" {
			continue
		}
		// Indented lines belong to nested mappings or block sequences, never top-level publish.
		if rawLine[0] == ' ' || rawLine[0] == '\t' {
			continue
		}
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		colon := strings.IndexByte(rawLine, ':')
		if colon <= 0 {
			continue
		}
		key := strings.TrimSpace(rawLine[:colon])
		if key != "publish" {
			continue
		}
		rawVal := stripYAMLInlineComment(rawLine[colon+1:])
		if rawVal == "true" {
			foundTrue = true
		} else {
			foundNonTrue = true
		}
	}
	return foundTrue && !foundNonTrue
}

// stripYAMLInlineComment removes an unquoted `# ...` comment preceded by
// whitespace and returns the trimmed scalar text.
func stripYAMLInlineComment(raw string) string {
	val := strings.TrimSpace(raw)
	if val == "" {
		return ""
	}
	if val[0] == '"' || val[0] == '\'' {
		return val
	}
	for i := 0; i < len(val); i++ {
		if val[i] == '#' && (i == 0 || val[i-1] == ' ' || val[i-1] == '\t') {
			return strings.TrimSpace(val[:i])
		}
	}
	return val
}

// countInternalFrontmatterKeys inspects a frontmatter header for internal keys
// such as lint_warnings or linger_* metadata. Returns at least 1 when any
// frontmatter header was stripped.
func countInternalFrontmatterKeys(header string) int {
	hits := 0
	for _, rawLine := range strings.Split(header, "\n") {
		if rawLine == "" || rawLine[0] == ' ' || rawLine[0] == '\t' {
			continue
		}
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		colon := strings.IndexByte(rawLine, ':')
		if colon <= 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(rawLine[:colon]))
		if _, isInternal := internalFrontmatterKeys[key]; isInternal {
			hits++
		}
	}
	if hits == 0 {
		return 1
	}
	return hits
}

// IsGardenPagePublishable implements the strict Fail-Closed allowlist gate:
//  1. Permanently private collections and index files are ALWAYS blocked.
//  2. Otherwise, the page must have explicit owner DB approval (publishApproved)
//     OR explicit strict boolean YAML frontmatter `publish: true`.
func IsGardenPagePublishable(pageKey, collection, rawMarkdown string, publishApproved bool) bool {
	if IsPermanentlyPrivateGardenPage(pageKey, collection) {
		return false
	}
	return publishApproved || HasStrictFrontmatterPublishTrue(rawMarkdown)
}

// NormalizeGardenPageLookupKey normalizes a Wiki page key for allowlist lookup
// (lowercased, no leading slash, no trailing .md).
func NormalizeGardenPageLookupKey(pageKey string) string {
	trimmed := strings.ToLower(strings.Trim(strings.TrimSpace(pageKey), "/"))
	trimmed = strings.TrimSuffix(trimmed, ".md")
	trimmed = strings.TrimSuffix(trimmed, "/index")
	return strings.TrimRight(trimmed, "/")
}

// GardenSlugCandidate describes one publishable page participating in
// deterministic collision-free slug allocation.
type GardenSlugCandidate struct {
	PageKey    string
	Title      string
	Collection string
}

// AllocateGardenSlugs assigns deterministic, collision-free public slugs to a
// batch of publishable pages. Returned map is keyed by each candidate's PageKey.
func AllocateGardenSlugs(candidates []GardenSlugCandidate) map[string]string {
	sorted := slices.Clone(candidates)
	slices.SortFunc(sorted, func(a, b GardenSlugCandidate) int {
		return strings.Compare(a.PageKey, b.PageKey)
	})
	seen := make(map[string]struct{}, len(sorted))
	result := make(map[string]string, len(sorted))
	for _, c := range sorted {
		baseSlug := GardenSlug(c.PageKey, c.Title)
		colSlug := strings.Trim(slugUnsafePattern.ReplaceAllString(strings.ToLower(strings.TrimSpace(c.Collection)), "-"), "-")
		candidate := baseSlug
		if _, dup := seen[candidate]; dup {
			stem := baseSlug
			if colSlug != "" && !strings.HasPrefix(stem, colSlug+"-") {
				stem = colSlug + "-" + baseSlug
			}
			if len(stem) > 148 {
				stem = strings.TrimRight(stem[:148], "-")
			}
			candidate = stem
			for suffix := 2; ; suffix++ {
				if _, exists := seen[candidate]; !exists {
					break
				}
				candidate = fmt.Sprintf("%s-%d", stem, suffix)
			}
		}
		seen[candidate] = struct{}{}
		result[c.PageKey] = candidate
	}
	return result
}

// BuildAllowedPageSlugMap builds a lookup map from both full pageKey
// ("topics/foo.md") and normalized key ("topics/foo") to the approved slug.
func BuildAllowedPageSlugMap(slugsByPageKey map[string]string) map[string]string {
	allowed := make(map[string]string, len(slugsByPageKey)*2)
	for pageKey, slug := range slugsByPageKey {
		cleanKey := strings.ToLower(strings.Trim(strings.TrimSpace(pageKey), "/"))
		if cleanKey != "" {
			allowed[cleanKey] = slug
		}
		if norm := NormalizeGardenPageLookupKey(pageKey); norm != "" {
			allowed[norm] = slug
		}
	}
	return allowed
}

// GardenGraphNode is one approved page node in a Public Garden graph.
type GardenGraphNode struct {
	Slug       string `json:"slug"`
	Title      string `json:"title"`
	Collection string `json:"collection"`
}

// GardenGraphEdge is one directed link between two approved Public Garden pages.
type GardenGraphEdge struct {
	SourceSlug string `json:"source_slug"`
	TargetSlug string `json:"target_slug"`
}

// GardenPublicGraph holds only approved nodes and approved-to-approved edges.
type GardenPublicGraph struct {
	Nodes []GardenGraphNode `json:"nodes"`
	Edges []GardenGraphEdge `json:"edges"`
}

// GardenSearchIndexEntry holds public searchable metadata for one approved page.
type GardenSearchIndexEntry struct {
	Slug       string   `json:"slug"`
	Title      string   `json:"title"`
	Collection string   `json:"collection"`
	Excerpt    string   `json:"excerpt"`
	Headings   []string `json:"headings"`
}

// GardenPublicPageInput describes one already-sanitized approved page.
type GardenPublicPageInput struct {
	Slug              string
	Title             string
	Collection        string
	SanitizedMarkdown string
}

// BuildGardenPublicGraph derives a safe bidirectional link graph strictly
// restricted to the provided approved pages.
func BuildGardenPublicGraph(pages []GardenPublicPageInput) GardenPublicGraph {
	approvedSlugs := make(map[string]struct{}, len(pages))
	nodes := make([]GardenGraphNode, 0, len(pages))
	for _, p := range pages {
		approvedSlugs[p.Slug] = struct{}{}
		nodes = append(nodes, GardenGraphNode{
			Slug:       p.Slug,
			Title:      p.Title,
			Collection: p.Collection,
		})
	}
	slices.SortFunc(nodes, func(a, b GardenGraphNode) int {
		if a.Collection != b.Collection {
			return strings.Compare(a.Collection, b.Collection)
		}
		return strings.Compare(a.Slug, b.Slug)
	})

	seenEdges := make(map[string]struct{})
	edges := make([]GardenGraphEdge, 0)
	for _, p := range pages {
		_, body, hadFM := ExtractFrontmatterHeader(p.SanitizedMarkdown)
		if !hadFM {
			body = p.SanitizedMarkdown
		}
		targets := extractApprovedSlugTargets(body, approvedSlugs)
		for _, target := range targets {
			if target == p.Slug {
				continue
			}
			key := p.Slug + "->" + target
			if _, dup := seenEdges[key]; dup {
				continue
			}
			seenEdges[key] = struct{}{}
			edges = append(edges, GardenGraphEdge{
				SourceSlug: p.Slug,
				TargetSlug: target,
			})
		}
	}
	slices.SortFunc(edges, func(a, b GardenGraphEdge) int {
		if a.SourceSlug != b.SourceSlug {
			return strings.Compare(a.SourceSlug, b.SourceSlug)
		}
		return strings.Compare(a.TargetSlug, b.TargetSlug)
	})
	return GardenPublicGraph{Nodes: nodes, Edges: edges}
}

// BuildGardenSearchIndex extracts safe search metadata strictly from approved pages.
func BuildGardenSearchIndex(pages []GardenPublicPageInput) []GardenSearchIndexEntry {
	entries := make([]GardenSearchIndexEntry, 0, len(pages))
	for _, p := range pages {
		_, body, hadFM := ExtractFrontmatterHeader(p.SanitizedMarkdown)
		if !hadFM {
			body = p.SanitizedMarkdown
		}
		headings := make([]string, 0)
		excerptParts := make([]string, 0)
		for _, rawLine := range strings.Split(body, "\n") {
			line := strings.TrimSpace(rawLine)
			if line == "" || strings.HasPrefix(line, "```") || strings.HasPrefix(line, "~~~") {
				continue
			}
			if strings.HasPrefix(line, "#") {
				h := strings.TrimSpace(strings.TrimLeft(line, "#"))
				if h != "" && len(headings) < 16 {
					headings = append(headings, h)
				}
				continue
			}
			if len(excerptParts) < 4 {
				excerptParts = append(excerptParts, line)
			}
		}
		excerpt := strings.Join(excerptParts, " ")
		if len([]rune(excerpt)) > 240 {
			excerpt = string([]rune(excerpt)[:240])
		}
		entries = append(entries, GardenSearchIndexEntry{
			Slug:       p.Slug,
			Title:      p.Title,
			Collection: p.Collection,
			Excerpt:    excerpt,
			Headings:   headings,
		})
	}
	return entries
}

// ScanGardenMetadataForSecrets runs full-scope secret detection over snapshot
// title/description, public search index JSON, and public graph JSON.
func ScanGardenMetadataForSecrets(
	title, description string,
	graph GardenPublicGraph,
	index []GardenSearchIndexEntry,
) []SecretFinding {
	var all []SecretFinding
	appendUnique := func(next []SecretFinding) {
		for _, f := range next {
			all = append(all, f)
		}
	}
	if strings.TrimSpace(title) != "" {
		appendUnique(ScanSecretsForGarden("snapshot:title", title))
	}
	if strings.TrimSpace(description) != "" {
		appendUnique(ScanSecretsForGarden("snapshot:description", description))
	}
	if graphJSON, err := json.Marshal(graph); err == nil {
		appendUnique(ScanSecretsForGarden("garden:graph.json", string(graphJSON)))
	}
	if indexJSON, err := json.Marshal(index); err == nil {
		appendUnique(ScanSecretsForGarden("garden:search-index.json", string(indexJSON)))
	}
	return all
}

func extractApprovedSlugTargets(body string, approvedSlugs map[string]struct{}) []string {
	var targets []string
	replaceOutsideCodeFences(body, func(segment string) string {
		replaceOutsideInlineCode(segment, func(chunk string) string {
			for _, sub := range mdLinkPattern.FindAllStringSubmatch(chunk, -1) {
				if len(sub) < 4 || sub[1] == "!" {
					continue
				}
				href := strings.TrimSpace(sub[3])
				if hash := strings.IndexByte(href, '#'); hash >= 0 {
					href = href[:hash]
				}
				if !strings.HasSuffix(strings.ToLower(href), ".md") {
					continue
				}
				slug := strings.TrimSuffix(path.Base(href), ".md")
				if _, ok := approvedSlugs[slug]; ok {
					targets = append(targets, slug)
				}
			}
			for _, sub := range obsidianLinkPattern.FindAllStringSubmatch(chunk, -1) {
				if len(sub) < 2 {
					continue
				}
				rawTarget := strings.TrimSpace(sub[1])
				slug := strings.TrimSuffix(path.Base(rawTarget), ".md")
				if _, ok := approvedSlugs[slug]; ok {
					targets = append(targets, slug)
				}
			}
			return chunk
		})
		return segment
	})
	return targets
}

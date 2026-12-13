package taskdelegation

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	maxWikiContextSelectorRunes = 120
	maxWikiContextCandidateRows = 120
	maxMountedWikiContextPages  = 3
	maxWikiContextBlockRunes    = 3200
	minWikiContextBlockRunes    = 240
	maxWikiContextExcerptRunes  = 950
	maxTaskRequirementRunes     = 20000
)

// WikiContextCandidate holds one published Personal Wiki page eligible for
// automatic mounting into a newly created delegated Task brief.
type WikiContextCandidate struct {
	PageKey   string
	Content   string
	UpdatedAt time.Time
}

var wikiContextStopWords = map[string]struct{}{
	"about": {}, "after": {}, "again": {}, "agent": {}, "also": {}, "before": {},
	"between": {}, "build": {}, "check": {}, "could": {}, "create": {}, "current": {},
	"default": {}, "deliver": {}, "ensure": {}, "every": {}, "files": {}, "first": {},
	"follow": {}, "from": {}, "have": {}, "into": {}, "just": {}, "keep": {},
	"make": {}, "more": {}, "must": {}, "need": {}, "only": {}, "other": {},
	"please": {}, "report": {}, "review": {}, "should": {}, "some": {}, "start": {},
	"still": {}, "task": {}, "that": {}, "their": {}, "them": {}, "then": {},
	"there": {}, "these": {}, "this": {}, "under": {}, "update": {}, "using": {},
	"verify": {}, "what": {}, "when": {}, "where": {}, "which": {}, "while": {},
	"with": {}, "work": {}, "would": {}, "your": {},
}

// NormalizeWikiContextSelector validates an optional Task --wiki-context
// selector ("auto" or a project/page slug or canonical page key).
func NormalizeWikiContextSelector(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > maxWikiContextSelectorRunes {
		return "", ErrInvalid
	}
	if strings.Contains(trimmed, "..") || strings.ContainsRune(trimmed, '\\') {
		return "", ErrInvalid
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", ErrInvalid
		}
	}
	return trimmed, nil
}

// MountPersonalWikiContextInTx resolves matching published non-hidden Personal
// Wiki pages for the Sponsor and appends a bounded context section to
// requirement without exceeding the 20,000-rune Task requirement limit.
// External non-Owner tainted runs never mount Sponsor Personal Wiki pages.
func MountPersonalWikiContextInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID, selector, taskName, requirement string,
	tainted bool,
) (string, []string, error) {
	if selector == "" || tainted || ownerActorID == "" || queries == nil {
		return requirement, nil, nil
	}
	remainingBudget := maxTaskRequirementRunes - utf8.RuneCountInString(requirement) - 4
	if remainingBudget < minWikiContextBlockRunes {
		return requirement, nil, nil
	}
	blockBudget := min(remainingBudget, maxWikiContextBlockRunes)
	rows, err := queries.ListPublishedPersonalWikiContextPages(ctx, store.ListPublishedPersonalWikiContextPagesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		RowLimit:     maxWikiContextCandidateRows,
	})
	if err != nil {
		return requirement, nil, err
	}
	if len(rows) == 0 {
		return requirement, nil, nil
	}
	candidates := make([]WikiContextCandidate, 0, len(rows))
	for _, row := range rows {
		candidates = append(candidates, WikiContextCandidate{
			PageKey:   row.PageKey,
			Content:   row.SearchText,
			UpdatedAt: row.UpdatedAt.Time.UTC(),
		})
	}
	block, mounted := SelectAndFormatWikiContextPages(selector, taskName, requirement, candidates, blockBudget)
	if block == "" || len(mounted) == 0 {
		return requirement, nil, nil
	}
	return requirement + "\n\n" + block, mounted, nil
}

// SelectAndFormatWikiContextPages ranks published Wiki candidates against
// selector ("auto" or an explicit project/page slug or key) and formats a
// bounded Markdown block fitting within maxTotalRunes.
func SelectAndFormatWikiContextPages(
	selector, taskName, requirement string,
	candidates []WikiContextCandidate,
	maxTotalRunes int,
) (string, []string) {
	selector = strings.TrimSpace(selector)
	if selector == "" || len(candidates) == 0 || maxTotalRunes < minWikiContextBlockRunes {
		return "", nil
	}

	type scoredCandidate struct {
		canonicalKey string
		collection   string
		title        string
		excerpt      string
		score        int
		updatedAt    time.Time
	}

	autoMode := strings.EqualFold(selector, "auto")
	normalizedSelector := canonicalizeWikiContextKey(selector)
	lowerSelector := strings.ToLower(normalizedSelector)
	selectorSlug := lastPathSegment(lowerSelector)
	autoTokens := map[string]int{}
	if autoMode {
		addWikiContextTokens(autoTokens, taskName, 2)
		addWikiContextTokens(autoTokens, requirement, 1)
		if len(autoTokens) == 0 {
			return "", nil
		}
	}

	scored := make([]scoredCandidate, 0, len(candidates))
	seenKeys := make(map[string]struct{}, len(candidates))
	for _, cand := range candidates {
		canonicalKey := canonicalizeWikiContextKey(cand.PageKey)
		if canonicalKey == "" {
			continue
		}
		if _, dup := seenKeys[canonicalKey]; dup {
			continue
		}
		seenKeys[canonicalKey] = struct{}{}

		content := strings.TrimSpace(cand.Content)
		if content == "" {
			continue
		}
		lowerKey := strings.ToLower(canonicalKey)
		collection := firstPathSegment(lowerKey)
		slug := lastPathSegment(lowerKey)
		title := extractWikiContextTitle(canonicalKey, content)
		lowerTitle := strings.ToLower(title)
		lowerContent := strings.ToLower(content)

		score := 0
		if !autoMode {
			switch {
			case lowerKey == lowerSelector:
				score = 120
			case slug == lowerSelector || (selectorSlug != "" && slug == selectorSlug && !strings.Contains(lowerSelector, "/")):
				score = 90 + wikiCollectionPriority(collection)
			case strings.HasPrefix(lowerKey, lowerSelector+"/") || strings.HasPrefix(slug, lowerSelector):
				score = 65 + wikiCollectionPriority(collection)
			case strings.Contains(lowerKey, lowerSelector) || strings.Contains(lowerTitle, lowerSelector):
				score = 45 + wikiCollectionPriority(collection)
			case len(lowerSelector) >= 3 && strings.Contains(lowerContent, lowerSelector):
				score = 20 + wikiCollectionPriority(collection)
			}
		} else {
			for token, weight := range autoTokens {
				hit := 0
				if strings.Contains(lowerKey, token) {
					hit += 5
				}
				if strings.Contains(lowerTitle, token) {
					hit += 4
				}
				if strings.Contains(lowerContent, token) {
					hit++
				}
				score += hit * weight
			}
			if score > 0 {
				score += wikiCollectionPriority(collection) / 3
			}
		}

		minThreshold := 1
		if autoMode {
			minThreshold = 4
		}
		if score < minThreshold {
			continue
		}
		scored = append(scored, scoredCandidate{
			canonicalKey: canonicalKey,
			collection:   collection,
			title:        title,
			excerpt:      compactWikiContextExcerpt(content, maxWikiContextExcerptRunes),
			score:        score,
			updatedAt:    cand.UpdatedAt,
		})
	}

	if len(scored) == 0 {
		return "", nil
	}

	sort.Slice(scored, func(i, j int) bool {
		if scored[i].score != scored[j].score {
			return scored[i].score > scored[j].score
		}
		if !scored[i].updatedAt.Equal(scored[j].updatedAt) {
			return scored[i].updatedAt.After(scored[j].updatedAt)
		}
		return scored[i].canonicalKey < scored[j].canonicalKey
	})

	if len(scored) > maxMountedWikiContextPages {
		scored = scored[:maxMountedWikiContextPages]
	}

	header := "---\n## Mounted Personal Wiki Context\n" +
		"Read-only background excerpts mounted from the Sponsor's Personal Wiki; verify against live repository files before acting."
	var builder strings.Builder
	builder.WriteString(header)
	usedRunes := utf8.RuneCountInString(header)
	mountedKeys := make([]string, 0, len(scored))

	for _, item := range scored {
		heading := fmt.Sprintf("\n\n### %s (`%s`)\n", item.title, item.canonicalKey)
		headingRunes := utf8.RuneCountInString(heading)
		remaining := maxTotalRunes - usedRunes - headingRunes
		if remaining < 80 {
			break
		}
		excerpt := item.excerpt
		if utf8.RuneCountInString(excerpt) > remaining {
			excerpt = truncateWikiContextRunes(excerpt, remaining-1) + "…"
		}
		builder.WriteString(heading)
		builder.WriteString(excerpt)
		usedRunes += headingRunes + utf8.RuneCountInString(excerpt)
		mountedKeys = append(mountedKeys, item.canonicalKey)
	}

	if len(mountedKeys) == 0 {
		return "", nil
	}
	return builder.String(), mountedKeys
}

func canonicalizeWikiContextKey(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimLeft(trimmed, "/")
	if strings.HasSuffix(strings.ToLower(trimmed), ".md") {
		trimmed = trimmed[:len(trimmed)-3]
	}
	if strings.HasSuffix(strings.ToLower(trimmed), "/index") {
		trimmed = trimmed[:len(trimmed)-len("/index")]
	}
	return strings.TrimRight(trimmed, "/")
}

func firstPathSegment(path string) string {
	if idx := strings.IndexByte(path, '/'); idx >= 0 {
		return path[:idx]
	}
	return path
}

func lastPathSegment(path string) string {
	if idx := strings.LastIndexByte(path, '/'); idx >= 0 {
		return path[idx+1:]
	}
	return path
}

func wikiCollectionPriority(collection string) int {
	switch collection {
	case "projects":
		return 10
	case "adrs":
		return 7
	case "runbooks":
		return 6
	case "topics":
		return 4
	case "ideas":
		return 3
	default:
		return 0
	}
}

func extractWikiContextTitle(canonicalKey, content string) string {
	for _, line := range strings.Split(content, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "# ") {
			title := strings.TrimSpace(strings.TrimPrefix(trimmed, "# "))
			if title != "" {
				return truncateWikiContextRunes(title, 100)
			}
		}
	}
	return lastPathSegment(canonicalKey)
}

func compactWikiContextExcerpt(content string, maxRunes int) string {
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	cleaned := make([]string, 0, len(lines))
	inFrontmatter := false
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if i == 0 && trimmed == "---" {
			inFrontmatter = true
			continue
		}
		if inFrontmatter {
			if trimmed == "---" {
				inFrontmatter = false
			}
			continue
		}
		if trimmed == "" {
			if len(cleaned) > 0 && cleaned[len(cleaned)-1] != "" {
				cleaned = append(cleaned, "")
			}
			continue
		}
		// Demote markdown top-level headings inside excerpts so they stay nested under ###.
		if strings.HasPrefix(trimmed, "# ") || strings.HasPrefix(trimmed, "## ") {
			trimmed = "#### " + strings.TrimSpace(strings.TrimLeft(trimmed, "#"))
		}
		cleaned = append(cleaned, trimmed)
	}
	joined := strings.TrimSpace(strings.Join(cleaned, "\n"))
	if utf8.RuneCountInString(joined) <= maxRunes {
		return joined
	}
	return truncateWikiContextRunes(joined, maxRunes-1) + "…"
}

func addWikiContextTokens(dest map[string]int, text string, weight int) {
	var asciiBuf strings.Builder
	var cjkRunes []rune
	flushASCII := func() {
		if asciiBuf.Len() == 0 {
			return
		}
		word := strings.ToLower(asciiBuf.String())
		asciiBuf.Reset()
		if len(word) < 3 {
			return
		}
		if _, stop := wikiContextStopWords[word]; stop {
			return
		}
		if weight > dest[word] {
			dest[word] = weight
		}
	}
	flushCJK := func() {
		if len(cjkRunes) >= 2 {
			for i := 0; i < len(cjkRunes)-1; i++ {
				bigram := string(cjkRunes[i : i+2])
				if weight > dest[bigram] {
					dest[bigram] = weight
				}
			}
		}
		cjkRunes = cjkRunes[:0]
	}

	for _, r := range text {
		switch {
		case r < 128 && (unicode.IsLetter(r) || unicode.IsDigit(r) || r == '-' || r == '_'):
			flushCJK()
			if r == '-' || r == '_' {
				flushASCII()
			} else {
				asciiBuf.WriteRune(r)
			}
		case unicode.Is(unicode.Han, r):
			flushASCII()
			cjkRunes = append(cjkRunes, r)
		default:
			flushASCII()
			flushCJK()
		}
	}
	flushASCII()
	flushCJK()
}

func truncateWikiContextRunes(text string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(text) <= maxRunes {
		return text
	}
	var b strings.Builder
	count := 0
	for _, r := range text {
		if count >= maxRunes {
			break
		}
		b.WriteRune(r)
		count++
	}
	return strings.TrimSpace(b.String())
}

package document

import (
	"context"
	"errors"
	"io"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"gopkg.in/yaml.v3"
)

const (
	maxWikiVocabularyScanPages    = 500
	maxWikiFrontmatterReadBytes   = 8 << 10
	maxWikiVocabularyTermsPerPage = 20
	maxWikiVocabularyObjectReads  = 100
)

// WikiVocabularyCandidate is one read-only entity term extracted from a
// caller's own Personal Wiki page for personal voice vocabulary suggestions.
type WikiVocabularyCandidate struct {
	Term       string
	SourceKind string
	PageID     string
	PageTitle  string
	PageKey    string
}

type wikiVocabularyPageRow struct {
	pageKey         string
	documentID      string
	title           string
	contentObjectID string
	markdown        string
	sourceKind      string
	priority        int
}

func wikiVocabularySourceKind(pageKey string) (kind string, priority int, include bool) {
	normalized := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(pageKey)), "/")
	switch {
	case strings.HasPrefix(normalized, "contacts/"):
		return "contact", 0, true
	case strings.HasPrefix(normalized, "clients/"):
		return "client", 1, true
	case strings.HasPrefix(normalized, "projects/"):
		return "project", 2, true
	case strings.HasPrefix(normalized, "glossary/"), strings.HasPrefix(normalized, "terms/"):
		return "glossary", 3, true
	case strings.HasPrefix(normalized, "topics/"):
		return "topic", 4, true
	case strings.HasPrefix(normalized, "adrs/"), strings.HasPrefix(normalized, "runbooks/"), strings.HasPrefix(normalized, "ideas/"):
		return "entity", 5, true
	default:
		return "", 99, false
	}
}

// ListPersonalWikiVocabularyCandidates scans the authenticated Human's own
// Personal Wiki entity pages inside tenantID in a strictly read-only
// transaction and returns deterministic term candidates (canonical names,
// organizations, and frontmatter aliases). It never mutates any table.
func (s *Service) ListPersonalWikiVocabularyCandidates(
	ctx context.Context,
	accountID, tenantID string,
) ([]WikiVocabularyCandidate, error) {
	if s == nil || s.pool == nil || accountID == "" || tenantID == "" {
		return nil, ErrInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return nil, err
	}

	rows, err := tx.Query(ctx, `
		SELECT page.page_key,
		       page.document_id,
		       coalesce(document.title, ''),
		       coalesce(version.content_object_id, ''),
		       left(coalesce(dt.markdown, ''), $4)
		FROM personal_wikis wiki
		JOIN document_wiki_pages page
		  ON page.wiki_id = wiki.id
		 AND page.tenant_id = wiki.tenant_id
		JOIN documents document
		  ON document.id = page.document_id
		 AND document.tenant_id = page.tenant_id
		 AND document.status = 'active'
		JOIN document_context_bindings binding
		  ON binding.document_id = page.document_id
		 AND binding.tenant_id = page.tenant_id
		 AND binding.wiki_id = wiki.id
		 AND binding.binding_kind = 'wiki_page'
		 AND binding.status = 'active'
		LEFT JOIN document_versions version
		  ON version.id = document.current_version_id
		 AND version.tenant_id = document.tenant_id
		 AND version.document_id = document.id
		LEFT JOIN document_texts dt
		  ON dt.document_id = document.id
		 AND dt.tenant_id = document.tenant_id
		WHERE wiki.tenant_id = $1
		  AND wiki.owner_actor_id = $2
		  AND wiki.deleted_at IS NULL
		  AND page.page_key ~* '^/?(adrs|clients|contacts|glossary|ideas|projects|runbooks|terms|topics)/'
		ORDER BY page.page_key COLLATE "C"
		LIMIT $3
	`, tenantID, ownerActorID, maxWikiVocabularyScanPages, maxWikiFrontmatterReadBytes)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var pages []wikiVocabularyPageRow
	for rows.Next() {
		var row wikiVocabularyPageRow
		if err := rows.Scan(&row.pageKey, &row.documentID, &row.title, &row.contentObjectID, &row.markdown); err != nil {
			return nil, err
		}
		kind, priority, include := wikiVocabularySourceKind(row.pageKey)
		if !include {
			continue
		}
		row.sourceKind = kind
		row.priority = priority
		pages = append(pages, row)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	sort.SliceStable(pages, func(i, j int) bool {
		if pages[i].priority != pages[j].priority {
			return pages[i].priority < pages[j].priority
		}
		return pages[i].pageKey < pages[j].pageKey
	})

	candidates := make([]WikiVocabularyCandidate, 0, len(pages)*2)
	objectReads := 0
	for _, page := range pages {
		markdown := page.markdown
		if markdown == "" && page.contentObjectID != "" && s.objects != nil && objectReads < maxWikiVocabularyObjectReads {
			objectReads++
			if reader, openErr := s.objects.Open(ctx, page.contentObjectID); openErr == nil {
				data, _ := io.ReadAll(io.LimitReader(reader, maxWikiFrontmatterReadBytes))
				_ = reader.Close()
				markdown = string(data)
			} else if !errors.Is(openErr, ErrNotFound) {
				// Ignore transient/missing blobs for individual pages and fall back to title.
				_ = openErr
			}
		}
		pageTitle, terms := extractWikiPageVocabularyTerms(page.title, page.pageKey, markdown)
		for _, term := range terms {
			candidates = append(candidates, WikiVocabularyCandidate{
				Term:       term,
				SourceKind: page.sourceKind,
				PageID:     page.documentID,
				PageTitle:  pageTitle,
				PageKey:    page.pageKey,
			})
		}
	}
	return candidates, nil
}

func extractWikiPageVocabularyTerms(docTitle, pageKey, markdown string) (string, []string) {
	frontmatter := parseWikiFrontmatterMap(markdown)
	title := strings.TrimSpace(docTitle)
	if title == "" {
		title = firstFrontmatterString(frontmatter,
			"title", "contact_name", "client_name", "project_name",
			"topic_name", "term", "name", "adr_title", "runbook_name", "idea_name",
		)
	}
	if title == "" {
		title = firstMarkdownHeading(markdown)
	}
	if title == "" {
		title = wikiPageTitle(pageKey)
	}

	var terms []string
	appendTerm := func(v string) {
		if len(terms) >= maxWikiVocabularyTermsPerPage {
			return
		}
		trimmed := strings.TrimSpace(v)
		if trimmed != "" {
			terms = append(terms, trimmed)
		}
	}

	// Primary canonical entity name first.
	canonical := firstFrontmatterString(frontmatter,
		"contact_name", "client_name", "project_name", "topic_name",
		"term", "name", "title", "adr_title", "runbook_name", "idea_name",
	)
	if canonical != "" {
		appendTerm(canonical)
	}
	if title != "" && title != canonical {
		appendTerm(title)
	}

	// Optional organization field on contacts/clients.
	if org := firstFrontmatterString(frontmatter, "organization", "company"); org != "" {
		appendTerm(org)
	}

	// Frontmatter aliases / terms lists.
	for _, key := range []string{"aliases", "terms", "synonyms"} {
		for _, alias := range frontmatterStringList(frontmatter[key]) {
			appendTerm(alias)
		}
	}
	return title, terms
}

func parseWikiFrontmatterMap(markdown string) map[string]any {
	normalized := strings.ReplaceAll(markdown, "\r\n", "\n")
	if !strings.HasPrefix(normalized, "---\n") {
		return nil
	}
	rest := normalized[len("---\n"):]
	endIdx := strings.Index(rest, "\n---")
	if endIdx < 0 {
		return nil
	}
	yamlBlock := rest[:endIdx]
	var out map[string]any
	if err := yaml.Unmarshal([]byte(yamlBlock), &out); err != nil {
		return nil
	}
	return out
}

func firstFrontmatterString(fm map[string]any, keys ...string) string {
	if len(fm) == 0 {
		return ""
	}
	for _, key := range keys {
		raw, ok := fm[key]
		if !ok || raw == nil {
			continue
		}
		if s, ok := raw.(string); ok {
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				return trimmed
			}
		}
	}
	return ""
}

func frontmatterStringList(raw any) []string {
	if raw == nil {
		return nil
	}
	switch typed := raw.(type) {
	case string:
		if trimmed := strings.TrimSpace(typed); trimmed != "" {
			return []string{trimmed}
		}
	case []any:
		out := make([]string, 0, len(typed))
		for _, item := range typed {
			if s, ok := item.(string); ok {
				if trimmed := strings.TrimSpace(s); trimmed != "" {
					out = append(out, trimmed)
				}
			}
		}
		return out
	case []string:
		out := make([]string, 0, len(typed))
		for _, s := range typed {
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				out = append(out, trimmed)
			}
		}
		return out
	}
	return nil
}

func firstMarkdownHeading(markdown string) string {
	normalized := strings.ReplaceAll(markdown, "\r\n", "\n")
	if strings.HasPrefix(normalized, "---\n") {
		if idx := strings.Index(normalized[4:], "\n---"); idx >= 0 {
			normalized = normalized[4+idx+4:]
		}
	}
	for _, line := range strings.Split(normalized, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "# ") {
			return strings.TrimSpace(strings.TrimPrefix(trimmed, "# "))
		}
	}
	return ""
}

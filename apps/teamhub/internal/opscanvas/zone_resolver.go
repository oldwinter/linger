package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type pgZoneContextResolver struct {
	pool *pgxpool.Pool
}

func newPostgresZoneContextResolver(pool *pgxpool.Pool) ZoneContextResolver {
	if pool == nil {
		return nil
	}
	return &pgZoneContextResolver{pool: pool}
}

// AuthorizeWikiRef enforces strict same-tenant Document read access (via
// resolve_human_document_access_v2 + non-other-owner Personal Wiki exclusion) or
// Sponsor-owned Personal Wiki page ownership, returning ErrWikiRefNotFound on
// cross-tenant, missing, archived, or unauthorized references (zero IDOR).
func (r *pgZoneContextResolver) AuthorizeWikiRef(ctx context.Context, scope Scope, input ZoneWikiRefInput) (ZoneWikiRef, error) {
	if r == nil || r.pool == nil {
		return ZoneWikiRef{}, ErrUnavailable
	}
	tenantID := strings.TrimSpace(scope.TenantID)
	accountID := strings.TrimSpace(scope.AccountID)
	humanActorID := strings.TrimSpace(scope.HumanActorID)
	if tenantID == "" || accountID == "" || humanActorID == "" {
		return ZoneWikiRef{}, fmt.Errorf("%w: missing caller scope", ErrWikiRefNotFound)
	}
	switch input.Kind {
	case ZoneWikiRefKindDocument:
		docID := strings.TrimSpace(input.DocumentID)
		if !validEndpointRawID(docID) {
			return ZoneWikiRef{}, fmt.Errorf("%w: invalid documentId", ErrInvalidInput)
		}
		var resolvedID, title string
		err := r.pool.QueryRow(ctx, `
SELECT document.id,
       document.title
FROM public.documents document
JOIN public.actors caller
  ON caller.tenant_id = document.tenant_id
 AND caller.account_id = $1
 AND caller.id = $4
 AND caller.kind = 'human'
WHERE document.id = $2
  AND document.tenant_id = $3
  AND document.status = 'active'
  AND EXISTS (
    SELECT 1 FROM resolve_human_document_access_v2($1, document.id) access
    WHERE access.tenant_id = document.tenant_id
      AND access.can_read = true
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.document_context_bindings binding
    JOIN public.personal_wikis wiki
      ON wiki.id = binding.wiki_id
     AND wiki.tenant_id = binding.tenant_id
    WHERE binding.document_id = document.id
      AND binding.tenant_id = document.tenant_id
      AND binding.binding_kind = 'wiki_page'
      AND wiki.owner_actor_id <> caller.id
  )`, accountID, docID, tenantID, humanActorID).Scan(&resolvedID, &title)
		if errors.Is(err, pgx.ErrNoRows) {
			return ZoneWikiRef{}, fmt.Errorf("%w: document %s", ErrWikiRefNotFound, docID)
		}
		if err != nil {
			return ZoneWikiRef{}, fmt.Errorf("authorize zone document ref: %w", err)
		}
		cleanTitle := SanitizeSingleLine(title, MaxTitleRunes)
		if cleanTitle == "" {
			cleanTitle = resolvedID
		}
		return ZoneWikiRef{
			RefID:      "doc:" + resolvedID,
			Kind:       ZoneWikiRefKindDocument,
			DocumentID: resolvedID,
			Title:      cleanTitle,
			ReadOnly:   true,
		}, nil

	case ZoneWikiRefKindWikiPage:
		pageKey, err := validateZoneWikiPageKey(input.WikiPageKey)
		if err != nil {
			return ZoneWikiRef{}, err
		}
		var resolvedKey, docID, title string
		err = r.pool.QueryRow(ctx, `
SELECT page.page_key,
       doc.id,
       doc.title
FROM public.personal_wikis wiki
JOIN public.actors caller
  ON caller.id = wiki.owner_actor_id
 AND caller.tenant_id = wiki.tenant_id
 AND caller.account_id = $1
 AND caller.kind = 'human'
JOIN public.document_wiki_pages page
  ON page.wiki_id = wiki.id
 AND page.tenant_id = wiki.tenant_id
JOIN public.documents doc
  ON doc.id = page.document_id
 AND doc.tenant_id = page.tenant_id
 AND doc.status = 'active'
WHERE wiki.tenant_id = $2
  AND wiki.owner_actor_id = $3
  AND wiki.deleted_at IS NULL
  AND page.page_key = lower(btrim($4))
  AND NOT EXISTS (
    SELECT 1
    FROM public.enterprise_memberships em
    WHERE em.tenant_id = caller.tenant_id
      AND em.status <> 'active'
      AND (em.actor_id = caller.id OR (caller.account_id IS NOT NULL AND em.account_id = caller.account_id))
  )
LIMIT 1`, accountID, tenantID, humanActorID, pageKey).Scan(&resolvedKey, &docID, &title)
		if errors.Is(err, pgx.ErrNoRows) {
			return ZoneWikiRef{}, fmt.Errorf("%w: wiki_page %s", ErrWikiRefNotFound, pageKey)
		}
		if err != nil {
			return ZoneWikiRef{}, fmt.Errorf("authorize zone wiki page ref: %w", err)
		}
		cleanTitle := SanitizeSingleLine(title, MaxTitleRunes)
		if cleanTitle == "" {
			cleanTitle = resolvedKey
		}
		return ZoneWikiRef{
			RefID:       "wiki:" + resolvedKey,
			Kind:        ZoneWikiRefKindWikiPage,
			DocumentID:  docID,
			WikiPageKey: resolvedKey,
			Title:       cleanTitle,
			ReadOnly:    true,
		}, nil

	default:
		return ZoneWikiRef{}, fmt.Errorf("%w: unsupported sharedWikiRef kind %q", ErrInvalidInput, input.Kind)
	}
}

// LoadAuthorizedWikiRefContent re-verifies live authorization and loads the
// document's current text excerpt for dynamic zero-residue context assembly.
func (r *pgZoneContextResolver) LoadAuthorizedWikiRefContent(ctx context.Context, scope Scope, ref ZoneWikiRef) (ZoneWikiRefContent, bool, error) {
	if r == nil || r.pool == nil {
		return ZoneWikiRefContent{}, false, nil
	}
	tenantID := strings.TrimSpace(scope.TenantID)
	accountID := strings.TrimSpace(scope.AccountID)
	humanActorID := strings.TrimSpace(scope.HumanActorID)
	if tenantID == "" || accountID == "" {
		return ZoneWikiRefContent{}, false, nil
	}
	switch ref.Kind {
	case ZoneWikiRefKindDocument:
		var resolvedID, title, content string
		err := r.pool.QueryRow(ctx, `
SELECT document.id,
       document.title,
       coalesce(nullif(txt.markdown, ''), coalesce(txt.search_text, ''))::text AS content
FROM public.documents document
JOIN public.actors caller
  ON caller.tenant_id = document.tenant_id
 AND caller.account_id = $1
 AND ($4 = '' OR caller.id = $4)
 AND caller.kind = 'human'
LEFT JOIN public.document_texts txt
  ON txt.document_id = document.id
 AND txt.status = 'ready'
WHERE document.id = $2
  AND document.tenant_id = $3
  AND document.status = 'active'
  AND EXISTS (
    SELECT 1 FROM resolve_human_document_access_v2($1, document.id) access
    WHERE access.tenant_id = document.tenant_id
      AND access.can_read = true
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.document_context_bindings binding
    JOIN public.personal_wikis wiki
      ON wiki.id = binding.wiki_id
     AND wiki.tenant_id = binding.tenant_id
    WHERE binding.document_id = document.id
      AND binding.tenant_id = document.tenant_id
      AND binding.binding_kind = 'wiki_page'
      AND wiki.owner_actor_id <> caller.id
  )`, accountID, ref.DocumentID, tenantID, humanActorID).Scan(&resolvedID, &title, &content)
		if errors.Is(err, pgx.ErrNoRows) {
			return ZoneWikiRefContent{}, false, nil
		}
		if err != nil {
			return ZoneWikiRefContent{}, false, fmt.Errorf("load zone document content: %w", err)
		}
		cleanTitle := SanitizeSingleLine(title, MaxTitleRunes)
		if cleanTitle == "" {
			cleanTitle = resolvedID
		}
		return ZoneWikiRefContent{
			Ref: ZoneWikiRef{
				RefID:      "doc:" + resolvedID,
				Kind:       ZoneWikiRefKindDocument,
				DocumentID: resolvedID,
				Title:      cleanTitle,
				ReadOnly:   true,
			},
			Content: content,
		}, true, nil

	case ZoneWikiRefKindWikiPage:
		var resolvedKey, docID, title, content string
		err := r.pool.QueryRow(ctx, `
SELECT page.page_key,
       doc.id,
       doc.title,
       coalesce(nullif(txt.markdown, ''), coalesce(txt.search_text, ''))::text AS content
FROM public.personal_wikis wiki
JOIN public.actors caller
  ON caller.id = wiki.owner_actor_id
 AND caller.tenant_id = wiki.tenant_id
 AND caller.account_id = $1
 AND caller.kind = 'human'
JOIN public.document_wiki_pages page
  ON page.wiki_id = wiki.id
 AND page.tenant_id = wiki.tenant_id
JOIN public.documents doc
  ON doc.id = page.document_id
 AND doc.tenant_id = page.tenant_id
 AND doc.status = 'active'
LEFT JOIN public.document_texts txt
  ON txt.document_id = doc.id
 AND txt.status = 'ready'
WHERE wiki.tenant_id = $2
  AND ($3 = '' OR wiki.owner_actor_id = $3)
  AND wiki.deleted_at IS NULL
  AND page.page_key = lower(btrim($4))
  AND NOT EXISTS (
    SELECT 1
    FROM public.enterprise_memberships em
    WHERE em.tenant_id = caller.tenant_id
      AND em.status <> 'active'
      AND (em.actor_id = caller.id OR (caller.account_id IS NOT NULL AND em.account_id = caller.account_id))
  )
LIMIT 1`, accountID, tenantID, humanActorID, ref.WikiPageKey).Scan(&resolvedKey, &docID, &title, &content)
		if errors.Is(err, pgx.ErrNoRows) {
			return ZoneWikiRefContent{}, false, nil
		}
		if err != nil {
			return ZoneWikiRefContent{}, false, fmt.Errorf("load zone wiki page content: %w", err)
		}
		cleanTitle := SanitizeSingleLine(title, MaxTitleRunes)
		if cleanTitle == "" {
			cleanTitle = resolvedKey
		}
		return ZoneWikiRefContent{
			Ref: ZoneWikiRef{
				RefID:       "wiki:" + resolvedKey,
				Kind:        ZoneWikiRefKindWikiPage,
				DocumentID:  docID,
				WikiPageKey: resolvedKey,
				Title:       cleanTitle,
				ReadOnly:    true,
			},
			Content: content,
		}, true, nil

	default:
		return ZoneWikiRefContent{}, false, nil
	}
}

func validateZoneWikiPageKey(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > MaxZoneWikiPageKeyRunes {
		return "", fmt.Errorf("%w: wikiPageKey is invalid", ErrInvalidInput)
	}
	if strings.ContainsRune(trimmed, '*') || strings.ContainsRune(trimmed, '\\') || strings.Contains(trimmed, "//") {
		return "", fmt.Errorf("%w: wikiPageKey contains illegal path tokens", ErrInvalidInput)
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("%w: wikiPageKey contains control characters", ErrInvalidInput)
		}
	}
	canonical := canonicalZoneWikiPageKey(trimmed)
	if canonical == "" || utf8.RuneCountInString(canonical) > MaxZoneWikiPageKeyRunes {
		return "", fmt.Errorf("%w: wikiPageKey is empty or exceeds max length after normalization", ErrInvalidInput)
	}
	for _, seg := range strings.Split(canonical, "/") {
		if seg == "" || seg == "." || seg == ".." || seg == "...md" || seg == "..md" {
			return "", fmt.Errorf("%w: wikiPageKey contains invalid path segment", ErrInvalidInput)
		}
	}
	return canonical, nil
}

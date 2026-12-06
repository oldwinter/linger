package document

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	maxWikiRefreshTargetPageKeys    = 50
	maxWikiRefreshTargetDocumentIDs = 100
	maxWikiPageCitationReadBytes    = 2 << 20
)

var (
	wikiDocumentCitationPattern = regexp.MustCompile(`(?:document://|teamhub://documents/)([A-Za-z0-9][A-Za-z0-9_-]{0,63})`)
	wikiRoomCitationPattern     = regexp.MustCompile(`teamhub://rooms/([A-Za-z0-9][A-Za-z0-9_-]{0,63})/`)
)

// WikiIncrementalTriggerKind names an internal lifecycle event eligible to
// initiate a targeted Personal Wiki incremental refresh.
type WikiIncrementalTriggerKind string

// WikiIncrementalTriggerKind values identify lifecycle events eligible for
// targeted Personal Wiki incremental refreshes.
const (
	WikiTriggerDocumentFinalized  WikiIncrementalTriggerKind = "document_finalized"
	WikiTriggerRoomSummaryUpdated WikiIncrementalTriggerKind = "room_summary_updated"
)

// WikiIncrementalTriggerEvent carries metadata for an incremental Wiki refresh
// hook without including source content.
type WikiIncrementalTriggerEvent struct {
	Kind         WikiIncrementalTriggerKind
	TenantID     string
	OwnerActorID string
	DocumentID   string
	RoomID       string
	PageKeys     []string
	OccurredAt   time.Time
}

// WikiIncrementalTrigger handles lifecycle events that can request targeted
// Personal Wiki refreshes. Callers may substitute a custom implementation (for
// example, debounced queuing or telemetry).
type WikiIncrementalTrigger interface {
	OnWikiIncrementalEvent(ctx context.Context, event WikiIncrementalTriggerEvent) error
}

// ConfigureWikiIncrementalTrigger registers the optional hook invoked when
// Wiki-relevant lifecycle events occur (such as finalized Document text or Room
// summary updates). Passing nil disables automatic dispatch.
func (s *Service) ConfigureWikiIncrementalTrigger(trigger WikiIncrementalTrigger) {
	if s == nil {
		return
	}
	s.configMu.Lock()
	defer s.configMu.Unlock()
	s.wikiIncrementalTrigger = trigger
}

func (s *Service) wikiTrigger() WikiIncrementalTrigger {
	if s == nil {
		return nil
	}
	s.configMu.RLock()
	defer s.configMu.RUnlock()
	return s.wikiIncrementalTrigger
}

// NotifyWikiDocumentFinalized fires the configured incremental refresh hook
// after a Document's normalized text becomes ready. Failures are logged and
// never fail the caller's text-sync job.
func (s *Service) NotifyWikiDocumentFinalized(ctx context.Context, tenantID, documentID string) {
	trigger := s.wikiTrigger()
	if trigger == nil || tenantID == "" || documentID == "" {
		return
	}
	event := WikiIncrementalTriggerEvent{
		Kind:       WikiTriggerDocumentFinalized,
		TenantID:   tenantID,
		DocumentID: documentID,
		OccurredAt: time.Now().UTC(),
	}
	if err := trigger.OnWikiIncrementalEvent(ctx, event); err != nil {
		slog.Default().WarnContext(ctx, "document.wiki_incremental_trigger_failed",
			"kind", event.Kind, "tenant_id", tenantID, "document_id", documentID, "error", err)
	}
}

// NotifyWikiRoomSummaryUpdated fires the configured incremental refresh hook
// after a Room summary updates. When pageKeys is empty, the default trigger
// resolves published Wiki pages citing roomID.
func (s *Service) NotifyWikiRoomSummaryUpdated(ctx context.Context, tenantID, roomID, ownerActorID string, pageKeys []string) {
	trigger := s.wikiTrigger()
	if trigger == nil || tenantID == "" || (roomID == "" && len(pageKeys) == 0) {
		return
	}
	event := WikiIncrementalTriggerEvent{
		Kind:         WikiTriggerRoomSummaryUpdated,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		RoomID:       roomID,
		PageKeys:     slices.Clone(pageKeys),
		OccurredAt:   time.Now().UTC(),
	}
	if err := trigger.OnWikiIncrementalEvent(ctx, event); err != nil {
		slog.Default().WarnContext(ctx, "document.wiki_incremental_trigger_failed",
			"kind", event.Kind, "tenant_id", tenantID, "room_id", roomID, "error", err)
	}
}

type defaultWikiIncrementalTrigger struct {
	service *Service
	logger  *slog.Logger
}

// NewDefaultWikiIncrementalTrigger returns a trigger that turns finalized
// Document events and Room summary updates into targeted incremental
// RequestMemoryWikiRefresh calls for affected active Personal Wikis.
func NewDefaultWikiIncrementalTrigger(service *Service, logger *slog.Logger) WikiIncrementalTrigger {
	if logger == nil {
		logger = slog.Default()
	}
	return &defaultWikiIncrementalTrigger{service: service, logger: logger}
}

func (t *defaultWikiIncrementalTrigger) OnWikiIncrementalEvent(ctx context.Context, event WikiIncrementalTriggerEvent) error {
	if t == nil || t.service == nil || t.service.pool == nil || event.TenantID == "" {
		return nil
	}
	occurredAt := event.OccurredAt
	if occurredAt.IsZero() {
		occurredAt = time.Now().UTC()
	}
	date := occurredAt.UTC().Format(time.DateOnly)
	switch event.Kind {
	case WikiTriggerDocumentFinalized:
		if !wikiCandidateIDPattern.MatchString(event.DocumentID) {
			return nil
		}
		owners, err := t.service.findWikiOwnersForDocument(ctx, event.TenantID, event.DocumentID)
		if err != nil {
			return err
		}
		var firstErr error
		for _, ownerActorID := range owners {
			_, reqErr := t.service.RequestMemoryWikiRefresh(ctx, RequestMemoryWikiRefreshInput{
				TenantID:          event.TenantID,
				OwnerActorID:      ownerActorID,
				Date:              date,
				TargetDocumentIDs: []string{event.DocumentID},
			})
			if reqErr != nil && !errors.Is(reqErr, ErrNotFound) && firstErr == nil {
				firstErr = reqErr
			}
		}
		return firstErr
	case WikiTriggerRoomSummaryUpdated:
		targets, err := t.service.findWikiPagesForRoom(ctx, event.TenantID, event.OwnerActorID, event.RoomID, event.PageKeys)
		if err != nil {
			return err
		}
		var firstErr error
		for ownerActorID, keys := range targets {
			if len(keys) == 0 {
				continue
			}
			_, reqErr := t.service.RequestMemoryWikiRefresh(ctx, RequestMemoryWikiRefreshInput{
				TenantID:       event.TenantID,
				OwnerActorID:   ownerActorID,
				Date:           date,
				TargetPageKeys: keys,
			})
			if reqErr != nil && !errors.Is(reqErr, ErrNotFound) && firstErr == nil {
				firstErr = reqErr
			}
		}
		return firstErr
	default:
		t.logger.DebugContext(ctx, "document.wiki_incremental_trigger_ignored", "kind", event.Kind)
		return nil
	}
}

func (s *Service) findWikiOwnersForDocument(ctx context.Context, tenantID, documentID string) ([]string, error) {
	rows, err := s.pool.Query(ctx, `SELECT DISTINCT wiki.owner_actor_id
		FROM personal_wikis wiki
		JOIN documents document ON document.id=$2 AND document.tenant_id=wiki.tenant_id AND document.status='active'
		WHERE wiki.tenant_id=$1 AND wiki.deleted_at IS NULL
		  AND NOT EXISTS(
		    SELECT 1 FROM document_context_bindings page
		    WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id
		      AND page.binding_kind='wiki_page'
		  )
		  AND NOT EXISTS(
		    SELECT 1 FROM document_context_bindings excluded
		    WHERE excluded.document_id=document.id AND excluded.tenant_id=document.tenant_id
		      AND excluded.wiki_id=wiki.id AND excluded.binding_kind='wiki_source'
		      AND excluded.status<>'active'
		  )
		  AND (
		    EXISTS(
		      SELECT 1 FROM document_context_bindings binding
		      WHERE binding.document_id=document.id AND binding.tenant_id=document.tenant_id
		        AND binding.wiki_id=wiki.id AND binding.binding_kind='wiki_source'
		        AND binding.status='active'
		    )
		    OR EXISTS(
		      SELECT 1 FROM document_placements placement
		      WHERE placement.document_id=document.id AND placement.tenant_id=document.tenant_id
		        AND placement.scope_kind='personal' AND placement.owner_human_actor_id=wiki.owner_actor_id
		        AND placement.deleted_at IS NULL AND document.owner_actor_id=wiki.owner_actor_id
		    )
		  )
		ORDER BY wiki.owner_actor_id`, tenantID, documentID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func (s *Service) findWikiPagesForRoom(
	ctx context.Context,
	tenantID, ownerActorID, roomID string,
	explicitPageKeys []string,
) (map[string][]string, error) {
	result := make(map[string][]string)
	if len(explicitPageKeys) > 0 && ownerActorID != "" {
		keys, _, err := normalizeWikiRefreshTargets("", explicitPageKeys, nil)
		if err != nil {
			return nil, err
		}
		if len(keys) > 0 {
			result[ownerActorID] = keys
		}
		return result, nil
	}
	if !wikiCandidateIDPattern.MatchString(roomID) {
		return result, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT wiki.owner_actor_id,page.page_key,
		coalesce(text.markdown,''),coalesce(version.content_object_id,''),coalesce(version.size_bytes,0)
		FROM personal_wikis wiki
		JOIN document_wiki_pages page ON page.wiki_id=wiki.id AND page.tenant_id=wiki.tenant_id
		JOIN documents document ON document.id=page.document_id
		 AND document.tenant_id=page.tenant_id AND document.status='active'
		JOIN document_context_bindings binding ON binding.document_id=page.document_id
		 AND binding.tenant_id=page.tenant_id AND binding.wiki_id=wiki.id
		 AND binding.binding_kind='wiki_page' AND binding.status='active'
		LEFT JOIN document_texts text ON text.document_id=page.document_id AND text.status='ready'
		LEFT JOIN document_versions version ON version.id=document.current_version_id
		 AND version.tenant_id=document.tenant_id AND version.document_id=document.id
		WHERE wiki.tenant_id=$1 AND wiki.deleted_at IS NULL
		  AND ($2='' OR wiki.owner_actor_id=$2)
		  AND page.page_key<>'index.md' AND page.page_key NOT LIKE '%/index.md'
		ORDER BY wiki.owner_actor_id,page.page_key`, tenantID, ownerActorID)
	if err != nil {
		return nil, err
	}
	type pageRow struct {
		ownerID, pageKey, markdown, objectKey string
		sizeBytes                             int64
	}
	var pages []pageRow
	for rows.Next() {
		var row pageRow
		if err := rows.Scan(&row.ownerID, &row.pageKey, &row.markdown, &row.objectKey, &row.sizeBytes); err != nil {
			rows.Close()
			return nil, err
		}
		pages = append(pages, row)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	needle := "teamhub://rooms/" + roomID + "/"
	for _, row := range pages {
		body := row.markdown
		if body == "" && row.objectKey != "" && s.objects != nil && row.sizeBytes > 0 && row.sizeBytes <= maxWikiPageCitationReadBytes {
			body = s.readBoundedPageMarkdown(ctx, row.objectKey)
		}
		if strings.Contains(body, needle) {
			if len(result[row.ownerID]) < maxWikiRefreshTargetPageKeys {
				result[row.ownerID] = append(result[row.ownerID], row.pageKey)
			}
		}
	}
	return result, nil
}

func hasWikiRefreshTargets(pageKeys, documentIDs []string) bool {
	return len(pageKeys) > 0 || len(documentIDs) > 0
}

func isWikiIndexPageKey(pageKey string) bool {
	return pageKey == "index.md" || strings.HasSuffix(pageKey, "/index.md")
}

// normalizeWikiRefreshTargets validates, deduplicates, and sorts optional
// page_keys and document_ids for targeted incremental Wiki refreshes.
func normalizeWikiRefreshTargets(captureID string, pageKeys, documentIDs []string) ([]string, []string, error) {
	if captureID != "" && (len(pageKeys) > 0 || len(documentIDs) > 0) {
		return nil, nil, ErrInvalidInput
	}
	if len(pageKeys) > maxWikiRefreshTargetPageKeys || len(documentIDs) > maxWikiRefreshTargetDocumentIDs {
		return nil, nil, ErrInvalidInput
	}
	var cleanPages []string
	if len(pageKeys) > 0 {
		seen := make(map[string]struct{}, len(pageKeys))
		cleanPages = make([]string, 0, len(pageKeys))
		for _, key := range pageKeys {
			if !validWikiPageKey(key) || isWikiIndexPageKey(key) {
				return nil, nil, ErrInvalidInput
			}
			if _, exists := seen[key]; exists {
				continue
			}
			seen[key] = struct{}{}
			cleanPages = append(cleanPages, key)
		}
		sort.Strings(cleanPages)
	}
	var cleanDocs []string
	if len(documentIDs) > 0 {
		seen := make(map[string]struct{}, len(documentIDs))
		cleanDocs = make([]string, 0, len(documentIDs))
		for _, id := range documentIDs {
			if !wikiCandidateIDPattern.MatchString(id) {
				return nil, nil, ErrInvalidInput
			}
			if _, exists := seen[id]; exists {
				continue
			}
			seen[id] = struct{}{}
			cleanDocs = append(cleanDocs, id)
		}
		sort.Strings(cleanDocs)
	}
	return cleanPages, cleanDocs, nil
}

func wikiRefreshTargetScopeKey(pageKeys, documentIDs []string) string {
	return "pages:" + strings.Join(pageKeys, ",") + "|docs:" + strings.Join(documentIDs, ",")
}

func wikiRefreshRequestHash(tenantID, captureID string) [sha256.Size]byte {
	return wikiRefreshRequestHashWithTargets(tenantID, captureID, nil, nil)
}

func wikiRefreshRequestHashWithTargets(tenantID, captureID string, targetPageKeys, targetDocumentIDs []string) [sha256.Size]byte {
	if captureID != "" {
		return sha256.Sum256([]byte(tenantID + "\x00" + captureID))
	}
	if !hasWikiRefreshTargets(targetPageKeys, targetDocumentIDs) {
		return sha256.Sum256([]byte(tenantID))
	}
	return sha256.Sum256([]byte(tenantID + "\x00target\x00" + wikiRefreshTargetScopeKey(targetPageKeys, targetDocumentIDs)))
}

// extractWikiPageCitations extracts unique sorted Document and Room IDs cited
// inside a published Wiki page's frontmatter or body references.
func extractWikiPageCitations(markdown string) (documentIDs, roomIDs []string) {
	docSeen := make(map[string]struct{})
	for _, match := range wikiDocumentCitationPattern.FindAllStringSubmatch(markdown, -1) {
		if len(match) > 1 {
			docSeen[match[1]] = struct{}{}
		}
	}
	if len(docSeen) > 0 {
		documentIDs = make([]string, 0, len(docSeen))
		for id := range docSeen {
			documentIDs = append(documentIDs, id)
		}
		sort.Strings(documentIDs)
	}
	roomSeen := make(map[string]struct{})
	for _, match := range wikiRoomCitationPattern.FindAllStringSubmatch(markdown, -1) {
		if len(match) > 1 {
			roomSeen[match[1]] = struct{}{}
		}
	}
	if len(roomSeen) > 0 {
		roomIDs = make([]string, 0, len(roomSeen))
		for id := range roomSeen {
			roomIDs = append(roomIDs, id)
		}
		sort.Strings(roomIDs)
	}
	return documentIDs, roomIDs
}

func (s *Service) readBoundedPageMarkdown(ctx context.Context, objectKey string) string {
	if s == nil || s.objects == nil || objectKey == "" {
		return ""
	}
	reader, err := s.objects.Open(ctx, objectKey)
	if err != nil {
		return ""
	}
	defer func() { _ = reader.Close() }()
	raw, err := io.ReadAll(io.LimitReader(reader, maxWikiPageCitationReadBytes))
	if err != nil {
		return ""
	}
	return string(raw)
}

func (s *Service) resolveTargetedWikiSourceIDs(
	ctx context.Context,
	tx pgx.Tx,
	wikiID, tenantID string,
	pageKeys, documentIDs []string,
) (sourceIDs []string, matchedPageCount int, err error) {
	docSet := make(map[string]struct{}, len(documentIDs))
	for _, id := range documentIDs {
		docSet[id] = struct{}{}
	}
	roomSet := make(map[string]struct{})
	if len(pageKeys) > 0 {
		rows, queryErr := tx.Query(ctx, `SELECT page.page_key,
			coalesce(text.markdown,''),coalesce(version.content_object_id,''),coalesce(version.size_bytes,0)
			FROM document_wiki_pages page
			JOIN documents document ON document.id=page.document_id
			 AND document.tenant_id=page.tenant_id AND document.status='active'
			JOIN document_context_bindings binding ON binding.document_id=page.document_id
			 AND binding.tenant_id=page.tenant_id AND binding.wiki_id=page.wiki_id
			 AND binding.binding_kind='wiki_page' AND binding.status='active'
			LEFT JOIN document_texts text ON text.document_id=page.document_id AND text.status='ready'
			LEFT JOIN document_versions version ON version.id=document.current_version_id
			 AND version.tenant_id=document.tenant_id AND version.document_id=document.id
			WHERE page.wiki_id=$1 AND page.tenant_id=$2 AND page.page_key=ANY($3::text[])
			ORDER BY page.page_key`, wikiID, tenantID, pageKeys)
		if queryErr != nil {
			return nil, 0, queryErr
		}
		type pageContent struct {
			markdown, objectKey string
			sizeBytes           int64
		}
		var loaded []pageContent
		for rows.Next() {
			var pageKey string
			var item pageContent
			if scanErr := rows.Scan(&pageKey, &item.markdown, &item.objectKey, &item.sizeBytes); scanErr != nil {
				rows.Close()
				return nil, 0, scanErr
			}
			matchedPageCount++
			loaded = append(loaded, item)
		}
		rows.Close()
		if rowsErr := rows.Err(); rowsErr != nil {
			return nil, 0, rowsErr
		}
		for _, item := range loaded {
			body := item.markdown
			if body == "" && item.objectKey != "" && s.objects != nil && item.sizeBytes > 0 && item.sizeBytes <= maxWikiPageCitationReadBytes {
				body = s.readBoundedPageMarkdown(ctx, item.objectKey)
			}
			citedDocs, citedRooms := extractWikiPageCitations(body)
			for _, id := range citedDocs {
				docSet[id] = struct{}{}
			}
			for _, id := range citedRooms {
				roomSet[id] = struct{}{}
			}
		}
	}

	sourceSet := make(map[string]struct{}, len(docSet))
	for id := range docSet {
		sourceSet[id] = struct{}{}
	}
	if len(roomSet) > 0 {
		rooms := make([]string, 0, len(roomSet))
		for id := range roomSet {
			rooms = append(rooms, id)
		}
		sort.Strings(rooms)
		rows, queryErr := tx.Query(ctx, `SELECT source.source_id
			FROM wiki_session_sources source
			JOIN memory_index.sources session
			  ON session.id=source.source_id AND session.tenant_id=source.tenant_id
			WHERE source.wiki_id=$1 AND source.tenant_id=$2
			  AND session.room_id=ANY($3::text[])
			ORDER BY source.source_id`, wikiID, tenantID, rooms)
		if queryErr != nil {
			return nil, 0, queryErr
		}
		sessionIDs, collectErr := pgx.CollectRows(rows, pgx.RowTo[string])
		if collectErr != nil {
			return nil, 0, collectErr
		}
		for _, id := range sessionIDs {
			sourceSet[id] = struct{}{}
		}
	}
	sourceIDs = make([]string, 0, len(sourceSet))
	for id := range sourceSet {
		sourceIDs = append(sourceIDs, id)
	}
	sort.Strings(sourceIDs)
	return sourceIDs, matchedPageCount, nil
}

// admitTargetedWikiRefresh stages an incremental refresh covering only the
// sources matched by TargetPageKeys (their cited Documents and Room Sessions)
// and TargetDocumentIDs. Every other published source stays frozen at its
// published version so unrelated sources are neither added, changed, nor
// removed.
func (s *Service) admitTargetedWikiRefresh(ctx context.Context, tx pgx.Tx, admission wikiRefreshAdmission) (WikiRefreshStatus, error) {
	wikiID, tenantID := admission.WikiID, admission.TenantID
	targetSourceIDs, matchedPages, err := s.resolveTargetedWikiSourceIDs(
		ctx, tx, wikiID, tenantID, admission.TargetPageKeys, admission.TargetDocumentIDs,
	)
	if err != nil {
		return "", err
	}
	if len(targetSourceIDs) == 0 {
		if matchedPages > 0 && admission.BaseRevisionID != "" {
			return WikiRefreshAlreadyLatest, nil
		}
		return WikiRefreshNoSources, nil
	}
	explicitDocs := admission.TargetDocumentIDs
	if explicitDocs == nil {
		explicitDocs = []string{}
	}
	var currentTargets, changedTargets, removedTargets, publishedCount int
	var smallestChangeBytes int64
	if err := tx.QueryRow(ctx, `WITH matched AS (
		SELECT item.size_bytes,
		  NOT EXISTS(SELECT 1 FROM document_wiki_published_sources published
		    WHERE published.wiki_id=item.wiki_id AND published.document_id=item.source_id
		      AND published.document_version_id=item.version_id) AS changed
		FROM wiki_current_sources item
		WHERE item.wiki_id=$1 AND item.tenant_id=$2
		  AND item.source_id=ANY($3::text[])
	)
	SELECT
		(SELECT count(*) FROM matched),
		(SELECT count(*) FROM matched WHERE changed),
		(SELECT count(*) FROM document_wiki_published_sources published
		 WHERE published.wiki_id=$1 AND published.document_id=ANY($4::text[])
		   AND NOT EXISTS(SELECT 1 FROM wiki_current_sources item
		     WHERE item.wiki_id=$1 AND item.tenant_id=$2 AND item.source_id=published.document_id)),
		(SELECT count(*) FROM document_wiki_published_sources WHERE wiki_id=$1),
		(SELECT coalesce(min(`+wikiCandidateItemBytesSQL+`) FILTER (WHERE item.changed),0)::bigint FROM matched item)`,
		wikiID, tenantID, targetSourceIDs, explicitDocs,
	).Scan(&currentTargets, &changedTargets, &removedTargets, &publishedCount, &smallestChangeBytes); err != nil {
		return "", err
	}
	if currentTargets == 0 && removedTargets == 0 {
		if matchedPages > 0 && admission.BaseRevisionID != "" {
			return WikiRefreshAlreadyLatest, nil
		}
		return WikiRefreshNoSources, nil
	}
	if changedTargets == 0 && removedTargets == 0 && admission.BaseRevisionID != "" {
		return WikiRefreshAlreadyLatest, nil
	}
	if changedTargets == 0 && publishedCount <= removedTargets {
		return WikiRefreshNoSources, nil
	}
	if removedTargets > maxWikiCandidateSourceChanges {
		return "", &WikiRefreshTooLargeError{ChangedSources: removedTargets}
	}
	basePageBytes, err := wikiBasePageBytes(ctx, tx, wikiID, tenantID)
	if err != nil {
		return "", err
	}
	if err := startWikiRefresh(ctx, tx, admission); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `WITH changed AS (
		SELECT item.tenant_id,item.source_kind,item.source_id,item.version_id,
		  row_number() OVER (ORDER BY item.source_id) AS position,
		  sum(`+wikiCandidateItemBytesSQL+`) OVER (ORDER BY item.source_id) AS request_bytes
		FROM wiki_current_sources item
		WHERE item.wiki_id=$2 AND item.tenant_id=$3
		  AND item.source_id=ANY($4::text[])
		  AND NOT EXISTS(SELECT 1 FROM document_wiki_published_sources published
		    WHERE published.wiki_id=item.wiki_id AND published.document_id=item.source_id
		      AND published.document_version_id=item.version_id)
	), admitted AS (
		SELECT tenant_id,source_kind,source_id,version_id
		FROM changed
		WHERE position<=$6 AND request_bytes<=$7
	), removed AS (
		SELECT published.document_id
		FROM document_wiki_published_sources published
		WHERE published.wiki_id=$2 AND published.document_id=ANY($5::text[])
		  AND NOT EXISTS(SELECT 1 FROM wiki_current_sources item
		    WHERE item.wiki_id=$2 AND item.tenant_id=$3 AND item.source_id=published.document_id)
	)
	INSERT INTO document_wiki_refresh_sources(
		refresh_id,tenant_id,source_kind,document_id,frozen_document_version_id
	)
	SELECT $1,admitted.tenant_id,admitted.source_kind,admitted.source_id,admitted.version_id
	FROM admitted
	UNION ALL
	SELECT $1,published.tenant_id,
	  CASE WHEN EXISTS(SELECT 1 FROM memory_index.sources session
	    WHERE session.id=published.document_id AND session.tenant_id=published.tenant_id)
	    THEN 'session' ELSE 'document' END,
	  published.document_id,published.document_version_id
	FROM document_wiki_published_sources published
	WHERE published.wiki_id=$2
	  AND NOT EXISTS(SELECT 1 FROM admitted WHERE admitted.source_id=published.document_id)
	  AND NOT EXISTS(SELECT 1 FROM removed WHERE removed.document_id=published.document_id)`,
		admission.RefreshID, wikiID, tenantID, targetSourceIDs, explicitDocs,
		maxWikiCandidateSourceChanges-removedTargets, maxWikiCandidateRequestBytes-basePageBytes,
	); err != nil {
		return "", err
	}
	var admittedSources, totalFrozen int
	if err := tx.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM document_wiki_refresh_sources frozen
		 WHERE frozen.refresh_id=$2 AND NOT EXISTS(SELECT 1 FROM document_wiki_published_sources source
		   WHERE source.wiki_id=$1 AND source.document_id=frozen.document_id
		     AND source.document_version_id=frozen.frozen_document_version_id)),
		(SELECT count(*) FROM document_wiki_refresh_sources frozen
		 WHERE frozen.refresh_id=$2)`,
		wikiID, admission.RefreshID,
	).Scan(&admittedSources, &totalFrozen); err != nil {
		return "", err
	}
	if removedTargets == 0 && changedTargets > 0 && admittedSources == 0 {
		return "", &WikiRefreshTooLargeError{EstimatedBytes: basePageBytes + smallestChangeBytes}
	}
	if totalFrozen == 0 {
		return "", &WikiRefreshTooLargeError{EstimatedBytes: basePageBytes + smallestChangeBytes}
	}
	if admittedSources < changedTargets {
		if _, err := tx.Exec(ctx, `UPDATE document_wiki_refreshes SET sources_deferred=true
			WHERE id=$1`, admission.RefreshID); err != nil {
			return "", fmt.Errorf("mark targeted Wiki refresh deferred: %w", err)
		}
	}
	return WikiRefreshAccepted, nil
}

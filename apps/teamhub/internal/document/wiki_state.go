package document

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

const wikiDiagnosticsSampleLimit = 10

// WikiRefreshState is the one projection of a Wiki's refresh progress, shared
// by the Human's Wiki status and Memory's wait for a current publication.
type WikiRefreshState struct {
	// State is refreshing while a refresh runs or its follow-up is queued,
	// failed when the latest refresh failed or conflicted, otherwise idle.
	State string
	// FailureReason names an actionable Computer or Runtime cause when State is
	// failed, otherwise empty.
	FailureReason string
	// LatestRefreshID names the latest refresh, so a client that saw an
	// earlier failure can tell a new one apart.
	LatestRefreshID string
	PreviewRevision int64
}

// WikiDiagnosticsLatestRefresh describes the most recent refresh row for a Wiki.
type WikiDiagnosticsLatestRefresh struct {
	ID                string
	Status            string
	Outcome           string
	ErrorCode         string
	CreatedAt         time.Time
	UpdatedAt         time.Time
	SourcesDeferred   bool
	FollowupRequested bool
	CaptureID         string
}

// WikiExcludedSourceSample describes a bound Wiki source currently skipped by
// the source allowlist or still waiting for import/text extraction.
type WikiExcludedSourceSample struct {
	DocumentID string
	Title      string
	Source     string
	Reason     string
	DecidedAt  *time.Time
}

// WikiDeferredSourceSample describes a usable source waiting to be published
// or retried after an unsettled/deferred refresh.
type WikiDeferredSourceSample struct {
	SourceID   string
	SourceKind string
	Title      string
	Status     string
	Tries      int
}

// WikiSourceDiagnostics summarizes source ingestion, publication, deferral, and
// exclusion counts alongside representative samples.
type WikiSourceDiagnostics struct {
	UsableCount     int
	PublishedCount  int
	PendingCount    int
	DeferredCount   int
	ExcludedCount   int
	DeferredSamples []WikiDeferredSourceSample
	ExcludedSamples []WikiExcludedSourceSample
}

// WikiCollectionCounts reports the number of active content pages per Wiki
// collection (excluding root/collection index.md pages).
type WikiCollectionCounts struct {
	Projects int
	Topics   int
	Contacts int
	Clients  int
	Sessions int
	Adrs     int
	Runbooks int
	Ideas    int
	Total    int
}

// WikiRefreshDiagnostics exposes structured observability over a Human's Wiki
// refresh pipeline without revealing source content.
type WikiRefreshDiagnostics struct {
	LastSucceededAt *time.Time
	LastFailedAt    *time.Time
	LatestRefresh   *WikiDiagnosticsLatestRefresh
	Sources         WikiSourceDiagnostics
	Collections     WikiCollectionCounts
}

// LoadWikiRefreshState reads the refresh state of a Human's Wiki; a Human with
// no Wiki root yet is idle.
func LoadWikiRefreshState(ctx context.Context, tx pgx.Tx, tenantID, ownerActorID string) (WikiRefreshState, error) {
	var state WikiRefreshState
	var lastErrorCode string
	err := tx.QueryRow(ctx, `SELECT coalesce(refresh.id,''), coalesce(refresh.preview_revision,0),
		CASE
		  WHEN refresh.status='staging' THEN 'refreshing'
		  WHEN refresh.id IS NOT NULL AND `+wikiRefreshFollowupPendingSQL+` THEN 'refreshing'
		  WHEN refresh.status IN ('failed','conflicted') THEN 'failed'
		  ELSE 'idle'
		END,
		CASE
		  WHEN refresh.status='failed' THEN coalesce(refresh.dispatch_last_error_code,'')
		  ELSE ''
		END
		FROM (SELECT $1::text AS tenant_id,$2::text AS actor_id) owner
		LEFT JOIN personal_wikis wiki ON wiki.tenant_id=owner.tenant_id
		 AND wiki.owner_actor_id=owner.actor_id AND wiki.deleted_at IS NULL
		LEFT JOIN LATERAL (
			SELECT id,status,preview_revision,dispatch_last_error_code FROM document_wiki_refreshes
			WHERE wiki_id=wiki.id AND tenant_id=wiki.tenant_id
			ORDER BY created_at DESC,id DESC LIMIT 1
		) refresh ON true`, tenantID, ownerActorID).Scan(
		&state.LatestRefreshID, &state.PreviewRevision, &state.State, &lastErrorCode,
	)
	if err != nil {
		return WikiRefreshState{}, err
	}
	if state.State == "failed" {
		state.FailureReason = personalWikiFailureReason(lastErrorCode)
	}
	return state, nil
}

// LoadWikiRefreshDiagnostics reads structured refresh, source-pipeline, and
// collection diagnostics for a Human's Wiki in the caller's read snapshot.
func LoadWikiRefreshDiagnostics(ctx context.Context, tx pgx.Tx, tenantID, ownerActorID string) (WikiRefreshDiagnostics, error) {
	diag := WikiRefreshDiagnostics{
		Sources: WikiSourceDiagnostics{
			DeferredSamples: make([]WikiDeferredSourceSample, 0),
			ExcludedSamples: make([]WikiExcludedSourceSample, 0),
		},
	}
	var wikiID string
	var publishedAt *time.Time
	err := tx.QueryRow(ctx, `SELECT id,published_at
		FROM personal_wikis
		WHERE tenant_id=$1 AND owner_actor_id=$2 AND deleted_at IS NULL`,
		tenantID, ownerActorID).Scan(&wikiID, &publishedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return diag, nil
	}
	if err != nil {
		return WikiRefreshDiagnostics{}, err
	}
	diag.LastSucceededAt = publishedAt

	var latest WikiDiagnosticsLatestRefresh
	err = tx.QueryRow(ctx, `SELECT id,status,coalesce(outcome,''),coalesce(dispatch_last_error_code,''),
		created_at,updated_at,sources_deferred,followup_requested,coalesce(capture_id,'')
		FROM document_wiki_refreshes
		WHERE wiki_id=$1 AND tenant_id=$2
		ORDER BY created_at DESC,id DESC LIMIT 1`, wikiID, tenantID).Scan(
		&latest.ID, &latest.Status, &latest.Outcome, &latest.ErrorCode,
		&latest.CreatedAt, &latest.UpdatedAt, &latest.SourcesDeferred,
		&latest.FollowupRequested, &latest.CaptureID,
	)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return WikiRefreshDiagnostics{}, err
	}
	if err == nil {
		// Defensive guard: a settled/conflicted refresh never reports an active error code.
		if latest.Status == "settled" || latest.Status == "conflicted" {
			latest.ErrorCode = ""
		}
		diag.LatestRefresh = &latest
	}

	var lastFailedAt *time.Time
	if err := tx.QueryRow(ctx, `SELECT max(updated_at)
		FROM document_wiki_refreshes
		WHERE wiki_id=$1 AND tenant_id=$2 AND status IN ('failed','conflicted')`,
		wikiID, tenantID).Scan(&lastFailedAt); err != nil {
		return WikiRefreshDiagnostics{}, err
	}
	diag.LastFailedAt = lastFailedAt

	latestRefreshID := ""
	latestIsStaging := false
	latestSourcesDeferred := false
	if diag.LatestRefresh != nil {
		latestRefreshID = diag.LatestRefresh.ID
		latestIsStaging = diag.LatestRefresh.Status == "staging"
		latestSourcesDeferred = diag.LatestRefresh.SourcesDeferred
	}

	var unsettledCount, batchDeferredCount, excludedVerdictCount, excludedPrepCount int
	if err := tx.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM wiki_current_sources WHERE wiki_id=$1 AND tenant_id=$2),
		(SELECT count(*) FROM document_wiki_published_sources WHERE wiki_id=$1),
		(SELECT count(*) FROM wiki_current_sources current_source
		 WHERE current_source.wiki_id=$1 AND current_source.tenant_id=$2
		   AND NOT EXISTS(
		     SELECT 1 FROM document_wiki_published_sources published
		     WHERE published.wiki_id=$1 AND published.document_id=current_source.source_id
		       AND published.document_version_id=current_source.version_id
		   )),
		(SELECT count(*) FROM document_wiki_unsettled_sources WHERE wiki_id=$1),
		CASE
		  WHEN $4::boolean THEN (
		    SELECT count(*) FROM wiki_current_sources current_source
		    WHERE current_source.wiki_id=$1 AND current_source.tenant_id=$2
		      AND NOT EXISTS(
		        SELECT 1 FROM document_wiki_published_sources published
		        WHERE published.wiki_id=$1 AND published.document_id=current_source.source_id
		          AND published.document_version_id=current_source.version_id
		      )
		      AND NOT EXISTS(
		        SELECT 1 FROM document_wiki_unsettled_sources unsettled
		        WHERE unsettled.wiki_id=$1 AND unsettled.document_id=current_source.source_id
		      )
		      AND (NOT $5::boolean OR NOT EXISTS(
		        SELECT 1 FROM document_wiki_refresh_sources frozen
		        WHERE frozen.refresh_id=$3 AND frozen.document_id=current_source.source_id
		          AND frozen.frozen_document_version_id=current_source.version_id
		      ))
		  )
		  ELSE 0
		END,
		(SELECT count(*) FROM wiki_document_verdicts WHERE wiki_id=$1 AND tenant_id=$2 AND reason IS NOT NULL),
		(SELECT count(*)
		 FROM document_context_bindings binding
		 JOIN documents document ON document.id=binding.document_id
		  AND document.tenant_id=binding.tenant_id AND document.status='active'
		 WHERE binding.wiki_id=$1 AND binding.tenant_id=$2
		   AND binding.binding_kind='wiki_source' AND binding.status='active'
		   AND NOT EXISTS(
		     SELECT 1 FROM document_context_bindings page
		     WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id
		       AND page.binding_kind='wiki_page'
		   )
		   AND (
		     document.native_import_status='pending'
		     OR (
		       coalesce(document.native_import_status,'completed')='completed'
		       AND NOT EXISTS(SELECT 1 FROM document_texts text WHERE text.document_id=document.id)
		     )
		   ))`,
		wikiID, tenantID, latestRefreshID, latestSourcesDeferred, latestIsStaging,
	).Scan(
		&diag.Sources.UsableCount,
		&diag.Sources.PublishedCount,
		&diag.Sources.PendingCount,
		&unsettledCount,
		&batchDeferredCount,
		&excludedVerdictCount,
		&excludedPrepCount,
	); err != nil {
		return WikiRefreshDiagnostics{}, err
	}
	diag.Sources.DeferredCount = unsettledCount + batchDeferredCount
	diag.Sources.ExcludedCount = excludedVerdictCount + excludedPrepCount

	deferredRows, err := tx.Query(ctx, `WITH combined AS (
		SELECT
			unsettled.document_id AS source_id,
			CASE WHEN session.id IS NOT NULL THEN 'session' ELSE 'document' END AS source_kind,
			coalesce(nullif(document.title,''), nullif(session.title,''), unsettled.document_id) AS title,
			'unsettled'::text AS status,
			unsettled.tries::int AS tries,
			0 AS priority
		FROM document_wiki_unsettled_sources unsettled
		LEFT JOIN documents document ON document.id=unsettled.document_id AND document.tenant_id=unsettled.tenant_id
		LEFT JOIN memory_index.sources session ON session.id=unsettled.document_id AND session.tenant_id=unsettled.tenant_id
		WHERE unsettled.wiki_id=$1
		UNION ALL
		SELECT
			current_source.source_id,
			current_source.source_kind,
			coalesce(nullif(document.title,''), nullif(session.title,''), current_source.source_id) AS title,
			'pending'::text AS status,
			0 AS tries,
			1 AS priority
		FROM wiki_current_sources current_source
		LEFT JOIN documents document ON current_source.source_kind='document'
		 AND document.id=current_source.source_id AND document.tenant_id=current_source.tenant_id
		LEFT JOIN memory_index.sources session ON current_source.source_kind='session'
		 AND session.id=current_source.source_id AND session.tenant_id=current_source.tenant_id
		WHERE current_source.wiki_id=$1 AND current_source.tenant_id=$2
		  AND NOT EXISTS(
		    SELECT 1 FROM document_wiki_published_sources published
		    WHERE published.wiki_id=$1 AND published.document_id=current_source.source_id
		      AND published.document_version_id=current_source.version_id
		  )
		  AND NOT EXISTS(
		    SELECT 1 FROM document_wiki_unsettled_sources unsettled
		    WHERE unsettled.wiki_id=$1 AND unsettled.document_id=current_source.source_id
		  )
	)
	SELECT source_id,source_kind,title,status,tries
	FROM combined
	ORDER BY priority ASC, tries DESC, source_id ASC
	LIMIT $3`, wikiID, tenantID, wikiDiagnosticsSampleLimit)
	if err != nil {
		return WikiRefreshDiagnostics{}, err
	}
	for deferredRows.Next() {
		var sample WikiDeferredSourceSample
		if err := deferredRows.Scan(&sample.SourceID, &sample.SourceKind, &sample.Title, &sample.Status, &sample.Tries); err != nil {
			deferredRows.Close()
			return WikiRefreshDiagnostics{}, err
		}
		diag.Sources.DeferredSamples = append(diag.Sources.DeferredSamples, sample)
	}
	deferredRows.Close()
	if err := deferredRows.Err(); err != nil {
		return WikiRefreshDiagnostics{}, err
	}

	excludedRows, err := tx.Query(ctx, `WITH excluded AS (
		SELECT
			verdict.document_id,
			coalesce(nullif(verdict.filename,''), verdict.document_id) AS title,
			verdict.source,
			verdict.reason,
			verdict.decided_at
		FROM wiki_document_verdicts verdict
		WHERE verdict.wiki_id=$1 AND verdict.tenant_id=$2 AND verdict.reason IS NOT NULL
		UNION ALL
		SELECT
			document.id AS document_id,
			coalesce(nullif(version.filename,''), nullif(document.title,''), document.id) AS title,
			CASE WHEN item.document_id IS NULL THEN 'my_pages' ELSE split_part(item.source_key,':',2) END AS source,
			CASE WHEN document.native_import_status='pending' THEN 'import_pending' ELSE 'text_pending' END AS reason,
			document.updated_at AS decided_at
		FROM document_context_bindings binding
		JOIN documents document ON document.id=binding.document_id
		 AND document.tenant_id=binding.tenant_id AND document.status='active'
		LEFT JOIN document_versions version ON version.id=document.current_version_id
		 AND version.tenant_id=document.tenant_id AND version.document_id=document.id
		LEFT JOIN wiki_source_items item ON item.tenant_id=document.tenant_id AND item.document_id=document.id
		WHERE binding.wiki_id=$1 AND binding.tenant_id=$2
		  AND binding.binding_kind='wiki_source' AND binding.status='active'
		  AND NOT EXISTS(
		    SELECT 1 FROM document_context_bindings page
		    WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id
		      AND page.binding_kind='wiki_page'
		  )
		  AND (
		    document.native_import_status='pending'
		    OR (
		      coalesce(document.native_import_status,'completed')='completed'
		      AND NOT EXISTS(SELECT 1 FROM document_texts text WHERE text.document_id=document.id)
		    )
		  )
	)
	SELECT document_id,title,source,reason,decided_at
	FROM excluded
	ORDER BY decided_at DESC NULLS LAST, document_id ASC
	LIMIT $3`, wikiID, tenantID, wikiDiagnosticsSampleLimit)
	if err != nil {
		return WikiRefreshDiagnostics{}, err
	}
	for excludedRows.Next() {
		var sample WikiExcludedSourceSample
		if err := excludedRows.Scan(&sample.DocumentID, &sample.Title, &sample.Source, &sample.Reason, &sample.DecidedAt); err != nil {
			excludedRows.Close()
			return WikiRefreshDiagnostics{}, err
		}
		diag.Sources.ExcludedSamples = append(diag.Sources.ExcludedSamples, sample)
	}
	excludedRows.Close()
	if err := excludedRows.Err(); err != nil {
		return WikiRefreshDiagnostics{}, err
	}

	if err := tx.QueryRow(ctx, `SELECT
		count(*) FILTER (WHERE page.page_key LIKE 'projects/%'),
		count(*) FILTER (WHERE page.page_key LIKE 'topics/%'),
		count(*) FILTER (WHERE page.page_key LIKE 'contacts/%'),
		count(*) FILTER (WHERE page.page_key LIKE 'clients/%'),
		count(*) FILTER (WHERE page.page_key LIKE 'sessions/%'),
		count(*) FILTER (WHERE page.page_key LIKE 'adrs/%'),
		count(*) FILTER (WHERE page.page_key LIKE 'runbooks/%'),
		count(*) FILTER (WHERE page.page_key LIKE 'ideas/%'),
		count(*)
		FROM document_wiki_pages page
		JOIN documents document ON document.id=page.document_id
		 AND document.tenant_id=page.tenant_id AND document.status='active'
		JOIN document_context_bindings binding ON binding.document_id=page.document_id
		 AND binding.tenant_id=page.tenant_id AND binding.wiki_id=page.wiki_id
		 AND binding.binding_kind='wiki_page' AND binding.status='active'
		WHERE page.wiki_id=$1 AND page.tenant_id=$2
		  AND page.page_key<>'index.md' AND page.page_key NOT LIKE '%/index.md'`,
		wikiID, tenantID,
	).Scan(
		&diag.Collections.Projects,
		&diag.Collections.Topics,
		&diag.Collections.Contacts,
		&diag.Collections.Clients,
		&diag.Collections.Sessions,
		&diag.Collections.Adrs,
		&diag.Collections.Runbooks,
		&diag.Collections.Ideas,
		&diag.Collections.Total,
	); err != nil {
		return WikiRefreshDiagnostics{}, err
	}

	return diag, nil
}

// personalWikiFailureReason maps stored dispatch error codes to the actionable
// reasons exposed on the Personal Wiki status response.
func personalWikiFailureReason(code string) string {
	switch code {
	case "computer_offline", "runtime_incompatible", "runtime_auth_required", "runtime_rate_limited", "runtime_unavailable":
		return code
	default:
		return ""
	}
}

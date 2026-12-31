package document

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
)

const maxTopLargeDocuments = 20

// StorageDocumentScope distinguishes directly owned Documents from shared or
// helper-owned Documents visible to the signed-in Human.
type StorageDocumentScope string

// Storage document visibility scopes returned in TenantStorageSummary.
const (
	StorageDocumentScopeOwned  StorageDocumentScope = "owned"
	StorageDocumentScopeShared StorageDocumentScope = "shared"
)

// StorageSummaryInput configures GetStorageSummary for one authenticated Human
// inside a single Tenant.
type StorageSummaryInput struct {
	AccountID           string
	TenantID            string
	IncludeDatabaseSize bool
}

// StorageScopeBreakdown reports document count, logical bytes, and deduplicated
// payload bytes for one visibility scope (`owned` or `shared`).
type StorageScopeBreakdown struct {
	DocumentsCount int
	LogicalBytes   int64
	UniqueBytes    int64
}

// StorageLargeDocumentCapabilities captures trash/restore permissions aligned
// with Library batch deletion semantics.
type StorageLargeDocumentCapabilities struct {
	Delete     bool
	CanRestore bool
}

// StorageLargeDocument describes one entry in Top 20 largest active Documents.
type StorageLargeDocument struct {
	ID                   string
	Title                string
	Format               string
	RepresentationFormat string
	SizeBytes            int64
	UpdatedAt            time.Time
	Owner                Actor
	Scope                StorageDocumentScope
	Capabilities         StorageLargeDocumentCapabilities
}

// StorageOwnerBreakdown aggregates active accessible Documents by owner Actor.
type StorageOwnerBreakdown struct {
	Owner          Actor
	Scope          StorageDocumentScope
	DocumentsCount int
	LogicalBytes   int64
	UniqueBytes    int64
}

// StorageSummary aggregates Tenant-scoped active Library Documents, Trash
// reclaimable stats (aligned with ListTrash), Top 20 large Documents, owner
// breakdown, and optional managed PostgreSQL database size.
type StorageSummary struct {
	ActiveDocumentsCount  int
	ActiveLogicalBytes    int64
	ActiveUniqueBytes     int64
	Owned                 StorageScopeBreakdown
	Shared                StorageScopeBreakdown
	TrashDocumentsCount   int
	TrashReclaimableBytes int64
	TrashLogicalBytes     int64
	TrashSnapshotToken    string
	TopLargeDocuments     []StorageLargeDocument
	ByOwner               []StorageOwnerBreakdown
	DatabaseSizeBytes     *int64
}

type trashSummaryMetrics struct {
	TotalCount       int
	ReclaimableBytes int64
	LogicalBytes     int64
	SnapshotToken    string
}

// queryTrashSummaryTx computes Trash count, deduplicated reclaimable bytes,
// logical bytes, and snapshot token in one consistent query shared by
// ListTrash and GetStorageSummary so both endpoints never drift.
func queryTrashSummaryTx(ctx context.Context, tx pgx.Tx, actorID, tenantID string) (trashSummaryMetrics, error) {
	var out trashSummaryMetrics
	err := tx.QueryRow(ctx, `
		WITH principal AS (
			SELECT $1::text AS id, $2::text AS tenant_id
		), trashed_docs AS (
			SELECT document.id, document.tenant_id,
			       COALESCE(document.trashed_at, document.updated_at) AS trashed_at,
			       `+trashDocumentSizeBytesExprSQL+` AS logical_size_bytes
			FROM documents document
			CROSS JOIN principal
			WHERE document.tenant_id=principal.tenant_id
			  AND document.status='trashed' AND document.purged_at IS NULL
			  AND `+effectiveDocumentOwnerSQL+`
		), reclaimable_docs AS (
			SELECT d.id, d.tenant_id
			FROM trashed_docs d
			WHERE `+documentPurgeEligiblePredicateSQL+`
		), trash_objects AS (
			SELECT key, MAX(size_bytes)::bigint AS size_bytes
			FROM (
				SELECT v.content_object_id AS key, v.size_bytes
				FROM document_versions v
				JOIN reclaimable_docs td ON td.id=v.document_id AND td.tenant_id=v.tenant_id
				UNION ALL
				SELECT a.content_object_id AS key, a.size_bytes
				FROM document_assets a
				JOIN reclaimable_docs td ON td.id=a.document_id AND td.tenant_id=a.tenant_id
				WHERE a.status IN ('stored', 'available')
				UNION ALL
				SELECT p.content_object_id AS key, p.size_bytes
				FROM document_latest_projections p
				JOIN reclaimable_docs td ON td.id=p.document_id AND td.tenant_id=p.tenant_id
			) raw_obj
			WHERE key <> ''
			GROUP BY key
		), reclaimable_objects AS (
			SELECT o.size_bytes
			FROM trash_objects o
			WHERE NOT EXISTS (
				SELECT 1 FROM document_versions v
				WHERE v.content_object_id=o.key
				  AND NOT EXISTS (SELECT 1 FROM reclaimable_docs td WHERE td.id=v.document_id AND td.tenant_id=v.tenant_id)
			)
			  AND NOT EXISTS (
				SELECT 1 FROM document_assets a
				WHERE a.content_object_id=o.key
				  AND NOT EXISTS (SELECT 1 FROM reclaimable_docs td WHERE td.id=a.document_id AND td.tenant_id=a.tenant_id)
			)
			  AND NOT EXISTS (
				SELECT 1 FROM document_latest_projections p
				WHERE p.content_object_id=o.key
				  AND NOT EXISTS (SELECT 1 FROM reclaimable_docs td WHERE td.id=p.document_id AND td.tenant_id=p.tenant_id)
			)
			  AND NOT EXISTS (SELECT 1 FROM capture_media_outputs m WHERE m.object_key=o.key)
			  AND NOT EXISTS (SELECT 1 FROM voice_media_epochs e WHERE e.playlist_object_key=o.key)
			  AND NOT EXISTS (
				SELECT 1 FROM skill_manifests sm, jsonb_array_elements(sm.files) AS f
				WHERE f->>'object_key'=o.key
			)
		)
		SELECT (SELECT COUNT(*)::int FROM trashed_docs),
		       COALESCE((SELECT SUM(size_bytes)::bigint FROM reclaimable_objects), 0)
		         + COALESCE((SELECT SUM(octet_length(b.state)::bigint)
		                     FROM document_bodies b
		                     JOIN reclaimable_docs td ON td.id=b.document_id), 0),
		       COALESCE((SELECT SUM(logical_size_bytes)::bigint FROM trashed_docs), 0),
		       'trash_' || encode(
		           sha256(convert_to(
		               COALESCE((SELECT string_agg(id || '@' || to_char(trashed_at AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS'), ',' ORDER BY id ASC) FROM trashed_docs), ''),
		               'UTF8'
		           )),
		           'hex'
		       )
	`, actorID, tenantID).Scan(&out.TotalCount, &out.ReclaimableBytes, &out.LogicalBytes, &out.SnapshotToken)
	if err != nil {
		return trashSummaryMetrics{}, err
	}
	return out, nil
}

// activeStorageSummarySQL resolves accessible active Documents once with strict
// root-Room participation, enterprise membership, and withdrawn-attachment
// exclusion, computing totals, Top 20 large Documents, and per-owner breakdowns
// in a single set-based pass with no correlated SubPlans.
const activeStorageSummarySQL = `
	WITH principal AS MATERIALIZED (
		SELECT actor.id, actor.tenant_id, actor.account_id
		FROM actors actor
		LEFT JOIN enterprise_memberships em_actor
		  ON em_actor.tenant_id = actor.tenant_id
		 AND em_actor.actor_id = actor.id
		 AND em_actor.status IN ('suspended', 'offboarded')
		LEFT JOIN enterprise_memberships em_acct
		  ON em_acct.tenant_id = actor.tenant_id
		 AND em_acct.account_id = actor.account_id
		 AND em_acct.status IN ('suspended', 'offboarded')
		WHERE actor.id = $1::text
		  AND actor.tenant_id = $2::text
		  AND actor.account_id = $3::text
		  AND actor.kind = 'human'
		  AND em_actor.id IS NULL
		  AND em_acct.id IS NULL
	),` + strictHumanGrantedCTEsSQL + `,
	wiki_pages AS MATERIALIZED (
		SELECT DISTINCT page.document_id
		FROM document_context_bindings page
		WHERE EXISTS (SELECT 1 FROM granted)
		  AND page.tenant_id = $2::text
		  AND page.binding_kind = 'wiki_page'
	),
	tenant_versions AS MATERIALIZED (
		SELECT ver.id,
		       ver.content_object_id,
		       ver.size_bytes::bigint AS size_bytes
		FROM document_versions ver
		WHERE EXISTS (SELECT 1 FROM granted)
		  AND ver.tenant_id = $2::text
	),
	accessible_base AS MATERIALIZED (
		SELECT document.id,
		       document.tenant_id,
		       document.title,
		       document.format,
		       CASE WHEN document.format='blocknote'
		            THEN COALESCE(document.native_representation_format, 'markdown')
		            ELSE document.format END AS representation_format,
		       document.current_version_id,
		       document.owner_actor_id,
		       document.owner_actor_kind,
		       GREATEST(document.updated_at, body.updated_at) AS effective_updated_at,
		       (document.owner_actor_id = $1::text) AS is_owned,
		       CASE
		           WHEN wp.document_id IS NOT NULL THEN 'viewer'
		           WHEN access.role_rank = 4 THEN 'owner'
		           WHEN access.role_rank = 3 THEN 'manager'
		           WHEN access.role_rank = 2 THEN 'editor'
		           ELSE 'viewer'
		       END::text AS content_role,
		       ver.id AS version_id,
		       ver.content_object_id AS version_content_object_id,
		       ver.size_bytes AS version_size_bytes,
		       octet_length(body.state)::bigint AS body_size_bytes
		FROM granted access
		JOIN documents document
		  ON document.id = access.document_id
		 AND document.tenant_id = $2::text
		 AND document.status = 'active'
		 AND document.purged_at IS NULL
		LEFT JOIN wiki_pages wp
		  ON wp.document_id = document.id
		LEFT JOIN tenant_versions ver
		  ON ver.id = document.current_version_id
		LEFT JOIN document_bodies body
		  ON body.document_id = document.id
	), accessible_assets AS MATERIALIZED (
		SELECT d.id AS document_id,
		       d.owner_actor_id,
		       d.is_owned,
		       COALESCE(NULLIF(a.content_object_id, ''), 'docasset:' || a.id) AS dedup_key,
		       a.size_bytes::bigint AS size_bytes
		FROM accessible_base d
		JOIN document_assets a
		  ON a.document_id = d.id
		 AND a.tenant_id = $2::text
		WHERE a.status IN ('stored', 'available')
	), asset_sizes AS MATERIALIZED (
		SELECT a.document_id, SUM(a.size_bytes)::bigint AS size_bytes
		FROM accessible_assets a
		GROUP BY a.document_id
	), accessible_docs AS MATERIALIZED (
		SELECT d.id,
		       d.tenant_id,
		       d.title,
		       d.format,
		       d.representation_format,
		       d.owner_actor_id,
		       d.owner_actor_kind,
		       d.effective_updated_at,
		       d.is_owned,
		       d.content_role,
		       (COALESCE(d.version_size_bytes, d.body_size_bytes, 0) + COALESCE(az.size_bytes, 0))::bigint AS size_bytes
		FROM accessible_base d
		LEFT JOIN asset_sizes az ON az.document_id = d.id
	), payload_units AS MATERIALIZED (
		SELECT d.owner_actor_id,
		       d.is_owned,
		       COALESCE(NULLIF(d.version_content_object_id, ''), 'docver:' || d.version_id) AS dedup_key,
		       d.version_size_bytes AS size_bytes
		FROM accessible_base d
		WHERE d.version_id IS NOT NULL
		UNION ALL
		SELECT d.owner_actor_id,
		       d.is_owned,
		       'body:' || d.id AS dedup_key,
		       d.body_size_bytes AS size_bytes
		FROM accessible_base d
		WHERE d.current_version_id IS NULL
		  AND d.body_size_bytes IS NOT NULL
		UNION ALL
		SELECT a.owner_actor_id,
		       a.is_owned,
		       a.dedup_key,
		       a.size_bytes
		FROM accessible_assets a
	), doc_totals AS (
		SELECT COUNT(*)::int AS active_count,
		       COALESCE(SUM(size_bytes), 0)::bigint AS active_logical,
		       COUNT(*) FILTER (WHERE is_owned)::int AS owned_count,
		       COALESCE(SUM(size_bytes) FILTER (WHERE is_owned), 0)::bigint AS owned_logical,
		       COUNT(*) FILTER (WHERE NOT is_owned)::int AS shared_count,
		       COALESCE(SUM(size_bytes) FILTER (WHERE NOT is_owned), 0)::bigint AS shared_logical
		FROM accessible_docs
	), active_unique AS (
		SELECT COALESCE(SUM(u.size_bytes), 0)::bigint AS bytes
		FROM (
			SELECT dedup_key, MAX(size_bytes)::bigint AS size_bytes
			FROM payload_units
			GROUP BY dedup_key
		) u
	), owned_unique AS (
		SELECT COALESCE(SUM(u.size_bytes), 0)::bigint AS bytes
		FROM (
			SELECT dedup_key, MAX(size_bytes)::bigint AS size_bytes
			FROM payload_units
			WHERE is_owned
			GROUP BY dedup_key
		) u
	), shared_unique AS (
		SELECT COALESCE(SUM(u.size_bytes), 0)::bigint AS bytes
		FROM (
			SELECT dedup_key, MAX(size_bytes)::bigint AS size_bytes
			FROM payload_units
			WHERE NOT is_owned
			GROUP BY dedup_key
		) u
	), top_docs AS MATERIALIZED (
		SELECT d.id,
		       d.tenant_id,
		       d.title,
		       d.format,
		       d.representation_format,
		       d.size_bytes,
		       d.effective_updated_at,
		       d.owner_actor_id,
		       d.owner_actor_kind,
		       d.is_owned,
		       d.content_role
		FROM accessible_docs d
		ORDER BY d.size_bytes DESC, d.effective_updated_at DESC, d.id ASC
		LIMIT $4
	), top_wiki_flags AS (
		SELECT b.document_id,
		       BOOL_OR(b.status = 'active') AS is_active_wiki_page
		FROM document_context_bindings b
		JOIN top_docs td ON td.id = b.document_id AND td.tenant_id = b.tenant_id
		WHERE b.binding_kind = 'wiki_page'
		GROUP BY b.document_id
	), top_json AS (
		SELECT COALESCE(jsonb_agg(
			jsonb_build_object(
				'id', d.id,
				'title', d.title,
				'format', d.format,
				'representation_format', d.representation_format,
				'size_bytes', d.size_bytes,
				'updated_at', d.effective_updated_at,
				'owner_id', owner.id,
				'owner_kind', owner.kind,
				'owner_display_name', owner.display_name,
				'is_owned', d.is_owned,
				'content_role', d.content_role,
				'is_effective_owner', (d.is_owned OR (d.owner_actor_kind = 'agent' AND oa.actor_id IS NOT NULL)),
				'has_any_wiki_page_binding', (wf.document_id IS NOT NULL),
				'is_active_wiki_page', COALESCE(wf.is_active_wiki_page, false)
			)
			ORDER BY d.size_bytes DESC, d.effective_updated_at DESC, d.id ASC
		), '[]'::jsonb) AS payload
		FROM top_docs d
		JOIN actors owner ON owner.id = d.owner_actor_id AND owner.tenant_id = d.tenant_id
		LEFT JOIN top_wiki_flags wf ON wf.document_id = d.id
		LEFT JOIN owned_agents oa ON oa.actor_id = d.owner_actor_id
	), owner_logical AS (
		SELECT d.owner_actor_id,
		       BOOL_OR(d.is_owned) AS is_owned,
		       COUNT(*)::int AS documents_count,
		       COALESCE(SUM(d.size_bytes), 0)::bigint AS logical_bytes
		FROM accessible_docs d
		GROUP BY d.owner_actor_id
	), owner_unique AS (
		SELECT u.owner_actor_id,
		       COALESCE(SUM(u.size_bytes), 0)::bigint AS unique_bytes
		FROM (
			SELECT owner_actor_id, dedup_key, MAX(size_bytes)::bigint AS size_bytes
			FROM payload_units
			GROUP BY owner_actor_id, dedup_key
		) u
		GROUP BY u.owner_actor_id
	), owners_json AS (
		SELECT COALESCE(jsonb_agg(
			jsonb_build_object(
				'owner_id', owner.id,
				'owner_kind', owner.kind,
				'owner_display_name', owner.display_name,
				'is_owned', ol.is_owned,
				'documents_count', ol.documents_count,
				'logical_bytes', ol.logical_bytes,
				'unique_bytes', COALESCE(ou.unique_bytes, 0)::bigint
			)
			ORDER BY COALESCE(ou.unique_bytes, 0)::bigint DESC, ol.logical_bytes DESC, ol.documents_count DESC, owner.id ASC
		), '[]'::jsonb) AS payload
		FROM owner_logical ol
		JOIN actors owner ON owner.id = ol.owner_actor_id AND owner.tenant_id = $2
		LEFT JOIN owner_unique ou ON ou.owner_actor_id = ol.owner_actor_id
	)
	SELECT dt.active_count,
	       dt.active_logical,
	       au.bytes,
	       dt.owned_count,
	       dt.owned_logical,
	       ou.bytes,
	       dt.shared_count,
	       dt.shared_logical,
	       su.bytes,
	       tj.payload,
	       oj.payload
	FROM doc_totals dt
	CROSS JOIN active_unique au
	CROSS JOIN owned_unique ou
	CROSS JOIN shared_unique su
	CROSS JOIN top_json tj
	CROSS JOIN owners_json oj
`

type storageTopLargeDocumentRow struct {
	ID                   string    `json:"id"`
	Title                string    `json:"title"`
	Format               string    `json:"format"`
	RepresentationFormat string    `json:"representation_format"`
	SizeBytes            int64     `json:"size_bytes"`
	UpdatedAt            time.Time `json:"updated_at"`
	OwnerID              string    `json:"owner_id"`
	OwnerKind            string    `json:"owner_kind"`
	OwnerDisplayName     string    `json:"owner_display_name"`
	IsOwned              bool      `json:"is_owned"`
	ContentRole          string    `json:"content_role"`
	IsEffectiveOwner     bool      `json:"is_effective_owner"`
	HasAnyWikiBinding    bool      `json:"has_any_wiki_page_binding"`
	IsActiveWikiPage     bool      `json:"is_active_wiki_page"`
}

type storageOwnerBreakdownRow struct {
	OwnerID          string `json:"owner_id"`
	OwnerKind        string `json:"owner_kind"`
	OwnerDisplayName string `json:"owner_display_name"`
	IsOwned          bool   `json:"is_owned"`
	DocumentsCount   int    `json:"documents_count"`
	LogicalBytes     int64  `json:"logical_bytes"`
	UniqueBytes      int64  `json:"unique_bytes"`
}

// GetStorageSummary returns a consistent, permission-scoped storage summary for
// the signed-in Human inside the requested Tenant.
func (s *Service) GetStorageSummary(ctx context.Context, input StorageSummaryInput) (StorageSummary, error) {
	if input.AccountID == "" || invalidDocumentText(input.AccountID) || !validOpaqueID(input.TenantID) {
		return StorageSummary{}, ErrInvalidInput
	}
	if s.pool == nil {
		return StorageSummary{}, ErrInvalidInput
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return StorageSummary{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	tenantID, actorID, err := personalTreePrincipal(ctx, tx, input.AccountID, input.TenantID)
	if err != nil {
		return StorageSummary{}, err
	}

	summary := StorageSummary{
		TopLargeDocuments: make([]StorageLargeDocument, 0),
		ByOwner:           make([]StorageOwnerBreakdown, 0),
	}

	// 1. Active totals, Top 20 large Documents, and per-owner breakdown in one
	// shared accessible-document pass.
	var topJSON, ownersJSON []byte
	if err := tx.QueryRow(ctx, activeStorageSummarySQL, actorID, tenantID, input.AccountID, maxTopLargeDocuments).Scan(
		&summary.ActiveDocumentsCount,
		&summary.ActiveLogicalBytes,
		&summary.ActiveUniqueBytes,
		&summary.Owned.DocumentsCount,
		&summary.Owned.LogicalBytes,
		&summary.Owned.UniqueBytes,
		&summary.Shared.DocumentsCount,
		&summary.Shared.LogicalBytes,
		&summary.Shared.UniqueBytes,
		&topJSON,
		&ownersJSON,
	); err != nil {
		return StorageSummary{}, err
	}

	var topRows []storageTopLargeDocumentRow
	if err := json.Unmarshal(topJSON, &topRows); err != nil {
		return StorageSummary{}, err
	}
	summary.TopLargeDocuments = make([]StorageLargeDocument, 0, len(topRows))
	for _, row := range topRows {
		scope := StorageDocumentScopeShared
		if row.IsOwned {
			scope = StorageDocumentScopeOwned
		}
		canManageOrOwn := row.ContentRole == "owner" || row.ContentRole == "manager"
		summary.TopLargeDocuments = append(summary.TopLargeDocuments, StorageLargeDocument{
			ID:                   row.ID,
			Title:                row.Title,
			Format:               row.Format,
			RepresentationFormat: row.RepresentationFormat,
			SizeBytes:            row.SizeBytes,
			UpdatedAt:            row.UpdatedAt.Local(),
			Owner: Actor{
				ID:          row.OwnerID,
				TenantID:    tenantID,
				Kind:        row.OwnerKind,
				DisplayName: row.OwnerDisplayName,
			},
			Scope: scope,
			Capabilities: StorageLargeDocumentCapabilities{
				Delete:     !row.IsActiveWikiPage && !row.HasAnyWikiBinding && canManageOrOwn,
				CanRestore: !row.IsActiveWikiPage && !row.HasAnyWikiBinding && row.IsEffectiveOwner,
			},
		})
	}

	var ownerRows []storageOwnerBreakdownRow
	if err := json.Unmarshal(ownersJSON, &ownerRows); err != nil {
		return StorageSummary{}, err
	}
	summary.ByOwner = make([]StorageOwnerBreakdown, 0, len(ownerRows))
	for _, row := range ownerRows {
		scope := StorageDocumentScopeShared
		if row.IsOwned {
			scope = StorageDocumentScopeOwned
		}
		summary.ByOwner = append(summary.ByOwner, StorageOwnerBreakdown{
			Owner: Actor{
				ID:          row.OwnerID,
				TenantID:    tenantID,
				Kind:        row.OwnerKind,
				DisplayName: row.OwnerDisplayName,
			},
			Scope:          scope,
			DocumentsCount: row.DocumentsCount,
			LogicalBytes:   row.LogicalBytes,
			UniqueBytes:    row.UniqueBytes,
		})
	}

	// 4. Trash metrics aligned 1:1 with ListTrash (including snapshot token).
	trashSummary, err := queryTrashSummaryTx(ctx, tx, actorID, tenantID)
	if err != nil {
		return StorageSummary{}, err
	}
	summary.TrashDocumentsCount = trashSummary.TotalCount
	summary.TrashReclaimableBytes = trashSummary.ReclaimableBytes
	summary.TrashLogicalBytes = trashSummary.LogicalBytes
	summary.TrashSnapshotToken = trashSummary.SnapshotToken

	// 5. Optional managed local PostgreSQL database size: strictly verify inside
	// the SAME repeatable-read snapshot transaction across all authoritative
	// tenant and organization tables (including suspended or empty enterprise
	// organizations) that this local database exclusively hosts the caller's
	// Tenant. Any presence of another Tenant/Org or any query error fails closed
	// with database_size_bytes = nil so whole-DB size is never misattributed or
	// leaked across Tenants.
	if input.IncludeDatabaseSize {
		if sp, spErr := tx.Begin(ctx); spErr == nil {
			var (
				exclusiveSingleTenant bool
				dbSize                int64
			)
			checkErr := sp.QueryRow(ctx, `
				SELECT NOT EXISTS (
					SELECT 1 FROM actors WHERE tenant_id <> $1
					UNION ALL
					SELECT 1 FROM documents WHERE tenant_id <> $1
					UNION ALL
					SELECT 1 FROM rooms WHERE tenant_id <> $1
					UNION ALL
					SELECT 1 FROM enterprise_organizations WHERE tenant_id <> $1
					UNION ALL
					SELECT 1 FROM enterprise_sso_providers WHERE tenant_id <> $1
					UNION ALL
					SELECT 1 FROM enterprise_memberships WHERE tenant_id <> $1
					UNION ALL
					SELECT 1 FROM enterprise_member_invitations WHERE tenant_id <> $1
					UNION ALL
					SELECT 1 FROM enterprise_security_policies WHERE tenant_id <> $1
					UNION ALL
					SELECT 1 FROM enterprise_audit_events WHERE tenant_id <> $1
				),
				pg_database_size(current_database())::bigint
			`, tenantID).Scan(&exclusiveSingleTenant, &dbSize)
			if checkErr == nil {
				_ = sp.Commit(ctx)
				if exclusiveSingleTenant && dbSize >= 0 {
					summary.DatabaseSizeBytes = &dbSize
				}
			} else {
				// Roll back only the savepoint so any permission/schema error fails
				// closed with database_size_bytes = nil without aborting the outer tx.
				_ = sp.Rollback(ctx)
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return StorageSummary{}, err
	}

	return summary, nil
}

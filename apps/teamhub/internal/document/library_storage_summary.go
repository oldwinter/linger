package document

import (
	"context"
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

// accessibleActiveDocumentsCTE restricts storage aggregation strictly to active,
// unpurged Documents inside the verified Tenant that resolve_human_document_access_v2
// grants the authenticated Human permission to read.
const accessibleActiveDocumentsCTE = `
	WITH principal AS (
		SELECT $1::text AS id, $2::text AS tenant_id
	), accessible_docs AS (
		SELECT document.id,
		       document.tenant_id,
		       document.title,
		       document.format,
		       CASE WHEN document.format='blocknote'
		            THEN COALESCE(document.native_representation_format, 'markdown')
		            ELSE document.format END AS representation_format,
		       document.current_version_id,
		       document.owner_actor_id,
		       GREATEST(
		           document.updated_at,
		           COALESCE((SELECT body.updated_at FROM document_bodies body WHERE body.document_id=document.id), document.updated_at)
		       ) AS effective_updated_at,
		       (document.owner_actor_id = principal.id) AS is_owned,
		       ` + documentSizeBytesExprSQL + ` AS size_bytes,
		       access.content_role,
		       ` + effectiveDocumentOwnerSQL + ` AS is_effective_owner,
		       EXISTS(
		           SELECT 1 FROM document_context_bindings b
		           WHERE b.document_id=document.id AND b.tenant_id=document.tenant_id
		             AND b.binding_kind='wiki_page'
		       ) AS has_any_wiki_page_binding,
		       EXISTS(
		           SELECT 1 FROM document_context_bindings b
		           WHERE b.document_id=document.id AND b.tenant_id=document.tenant_id
		             AND b.binding_kind='wiki_page' AND b.status='active'
		       ) AS is_active_wiki_page
		FROM documents document
		CROSS JOIN principal
		JOIN LATERAL resolve_human_document_access_v2($3, document.id) access ON access.can_read
		WHERE document.tenant_id=principal.tenant_id
		  AND document.status='active'
		  AND document.purged_at IS NULL
	)`

const activePayloadUnitsCTE = `, payload_units AS (
		SELECT d.id AS document_id,
		       d.owner_actor_id,
		       d.is_owned,
		       COALESCE(NULLIF(v.content_object_id, ''), 'docver:' || v.id) AS dedup_key,
		       v.size_bytes::bigint AS size_bytes
		FROM accessible_docs d
		JOIN document_versions v ON v.id=d.current_version_id AND v.tenant_id=d.tenant_id
		UNION ALL
		SELECT d.id AS document_id,
		       d.owner_actor_id,
		       d.is_owned,
		       'body:' || b.document_id AS dedup_key,
		       octet_length(b.state)::bigint AS size_bytes
		FROM accessible_docs d
		JOIN document_bodies b ON b.document_id=d.id
		WHERE d.current_version_id IS NULL
		UNION ALL
		SELECT d.id AS document_id,
		       d.owner_actor_id,
		       d.is_owned,
		       COALESCE(NULLIF(a.content_object_id, ''), 'docasset:' || a.id) AS dedup_key,
		       a.size_bytes::bigint AS size_bytes
		FROM accessible_docs d
		JOIN document_assets a ON a.document_id=d.id AND a.tenant_id=d.tenant_id
		WHERE a.status IN ('stored', 'available')
	)`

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

	// 1. Active totals + owned/shared splits with object-key deduplication.
	if err := tx.QueryRow(ctx, accessibleActiveDocumentsCTE+activePayloadUnitsCTE+`
		SELECT
			(SELECT COUNT(*)::int FROM accessible_docs),
			COALESCE((SELECT SUM(size_bytes)::bigint FROM accessible_docs), 0),
			COALESCE((SELECT SUM(u.size_bytes)::bigint FROM (
				SELECT dedup_key, MAX(size_bytes)::bigint AS size_bytes
				FROM payload_units
				GROUP BY dedup_key
			) u), 0),
			(SELECT COUNT(*)::int FROM accessible_docs WHERE is_owned),
			COALESCE((SELECT SUM(size_bytes)::bigint FROM accessible_docs WHERE is_owned), 0),
			COALESCE((SELECT SUM(u.size_bytes)::bigint FROM (
				SELECT dedup_key, MAX(size_bytes)::bigint AS size_bytes
				FROM payload_units
				WHERE is_owned
				GROUP BY dedup_key
			) u), 0),
			(SELECT COUNT(*)::int FROM accessible_docs WHERE NOT is_owned),
			COALESCE((SELECT SUM(size_bytes)::bigint FROM accessible_docs WHERE NOT is_owned), 0),
			COALESCE((SELECT SUM(u.size_bytes)::bigint FROM (
				SELECT dedup_key, MAX(size_bytes)::bigint AS size_bytes
				FROM payload_units
				WHERE NOT is_owned
				GROUP BY dedup_key
			) u), 0)
	`, actorID, tenantID, input.AccountID).Scan(
		&summary.ActiveDocumentsCount,
		&summary.ActiveLogicalBytes,
		&summary.ActiveUniqueBytes,
		&summary.Owned.DocumentsCount,
		&summary.Owned.LogicalBytes,
		&summary.Owned.UniqueBytes,
		&summary.Shared.DocumentsCount,
		&summary.Shared.LogicalBytes,
		&summary.Shared.UniqueBytes,
	); err != nil {
		return StorageSummary{}, err
	}

	// 2. Top 20 largest active accessible Documents.
	topRows, err := tx.Query(ctx, accessibleActiveDocumentsCTE+`
		SELECT d.id, d.title, d.format, d.representation_format,
		       d.size_bytes, d.effective_updated_at,
		       owner.id, owner.kind, owner.display_name,
		       d.is_owned, d.content_role, d.is_effective_owner,
		       d.has_any_wiki_page_binding, d.is_active_wiki_page
		FROM accessible_docs d
		JOIN actors owner ON owner.id=d.owner_actor_id AND owner.tenant_id=d.tenant_id
		ORDER BY d.size_bytes DESC, d.effective_updated_at DESC, d.id ASC
		LIMIT $4
	`, actorID, tenantID, input.AccountID, maxTopLargeDocuments)
	if err != nil {
		return StorageSummary{}, err
	}
	for topRows.Next() {
		var (
			item              StorageLargeDocument
			isOwned           bool
			contentRole       string
			isEffectiveOwner  bool
			hasAnyWikiBinding bool
			isActiveWikiPage  bool
		)
		item.Owner.TenantID = tenantID
		if scanErr := topRows.Scan(
			&item.ID, &item.Title, &item.Format, &item.RepresentationFormat,
			&item.SizeBytes, &item.UpdatedAt,
			&item.Owner.ID, &item.Owner.Kind, &item.Owner.DisplayName,
			&isOwned, &contentRole, &isEffectiveOwner,
			&hasAnyWikiBinding, &isActiveWikiPage,
		); scanErr != nil {
			topRows.Close()
			return StorageSummary{}, scanErr
		}
		if isOwned {
			item.Scope = StorageDocumentScopeOwned
		} else {
			item.Scope = StorageDocumentScopeShared
		}
		canManageOrOwn := contentRole == "owner" || contentRole == "manager"
		item.Capabilities = StorageLargeDocumentCapabilities{
			Delete:     !isActiveWikiPage && !hasAnyWikiBinding && canManageOrOwn,
			CanRestore: !isActiveWikiPage && !hasAnyWikiBinding && isEffectiveOwner,
		}
		summary.TopLargeDocuments = append(summary.TopLargeDocuments, item)
	}
	if err := topRows.Err(); err != nil {
		topRows.Close()
		return StorageSummary{}, err
	}
	topRows.Close()

	// 3. Per-owner active breakdown (both Human and Agents), ordered by unique bytes DESC.
	ownerRows, err := tx.Query(ctx, accessibleActiveDocumentsCTE+activePayloadUnitsCTE+`
		, owner_logical AS (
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
		)
		SELECT owner.id, owner.kind, owner.display_name,
		       ol.is_owned,
		       ol.documents_count,
		       ol.logical_bytes,
		       COALESCE(ou.unique_bytes, 0)::bigint AS unique_bytes
		FROM owner_logical ol
		JOIN actors owner ON owner.id=ol.owner_actor_id AND owner.tenant_id=$2
		LEFT JOIN owner_unique ou ON ou.owner_actor_id=ol.owner_actor_id
		ORDER BY unique_bytes DESC, ol.logical_bytes DESC, ol.documents_count DESC, owner.id ASC
	`, actorID, tenantID, input.AccountID)
	if err != nil {
		return StorageSummary{}, err
	}
	for ownerRows.Next() {
		var (
			row     StorageOwnerBreakdown
			isOwned bool
		)
		row.Owner.TenantID = tenantID
		if scanErr := ownerRows.Scan(
			&row.Owner.ID, &row.Owner.Kind, &row.Owner.DisplayName,
			&isOwned,
			&row.DocumentsCount,
			&row.LogicalBytes,
			&row.UniqueBytes,
		); scanErr != nil {
			ownerRows.Close()
			return StorageSummary{}, scanErr
		}
		if isOwned {
			row.Scope = StorageDocumentScopeOwned
		} else {
			row.Scope = StorageDocumentScopeShared
		}
		summary.ByOwner = append(summary.ByOwner, row)
	}
	if err := ownerRows.Err(); err != nil {
		ownerRows.Close()
		return StorageSummary{}, err
	}
	ownerRows.Close()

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

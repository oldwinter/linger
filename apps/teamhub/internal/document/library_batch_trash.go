package document

import (
	"context"
	"errors"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

const (
	// MaxBatchDocumentIDs bounds bulk trash and selective trash purge requests.
	MaxBatchDocumentIDs = 200
)

// effectiveDocumentOwnerSQL identifies Documents owned directly by human actor
// `principal` or by an Agent whose effective human artifact owner is `principal`.
const effectiveDocumentOwnerSQL = `(
	document.owner_actor_id = principal.id
	OR (
		document.owner_actor_kind = 'agent'
		AND EXISTS (
			SELECT 1 FROM agent_registrations reg
			WHERE reg.actor_id = document.owner_actor_id
			  AND reg.tenant_id = document.tenant_id
			  AND COALESCE(
				  reg.user_artifact_owner_actor_id,
				  reg.represented_human_actor_id,
				  reg.created_by_actor_id
			  ) = principal.id
		)
	)
)`

// documentSizeBytesExprSQL computes approximate active payload bytes for one
// `documents` row aliased as `document`.
const documentSizeBytesExprSQL = `(
	COALESCE(
		(SELECT v.size_bytes FROM document_versions v
		 WHERE v.id = document.current_version_id AND v.tenant_id = document.tenant_id),
		(SELECT octet_length(b.state)::bigint FROM document_bodies b
		 WHERE b.document_id = document.id),
		0
	)
	+ COALESCE(
		(SELECT SUM(a.size_bytes)::bigint FROM document_assets a
		 WHERE a.document_id = document.id AND a.tenant_id = document.tenant_id
		   AND a.status IN ('stored', 'available')),
		0
	)
)`

// trashDocumentSizeBytesExprSQL computes the stored payload footprint across
// distinct version objects, non-deleted assets, and native body bytes for a
// trashed `documents` row aliased as `document`.
const trashDocumentSizeBytesExprSQL = `(
	COALESCE(
		(SELECT SUM(v_dedup.size_bytes)::bigint
		 FROM (SELECT DISTINCT ON (v.content_object_id) v.size_bytes
		       FROM document_versions v
		       WHERE v.document_id = document.id AND v.tenant_id = document.tenant_id) v_dedup),
		0
	)
	+ COALESCE(
		(SELECT SUM(a.size_bytes)::bigint FROM document_assets a
		 WHERE a.document_id = document.id AND a.tenant_id = document.tenant_id
		   AND a.status <> 'deleted'),
		0
	)
	+ COALESCE(
		(SELECT octet_length(b.state)::bigint FROM document_bodies b
		 WHERE b.document_id = document.id),
		0
	)
)`

// FolderSummary reports active descendant folder and Document counts and bytes under a Folder.
type FolderSummary struct {
	FolderCount            int
	DocumentCount          int
	DeletableDocumentCount int
	TotalSizeBytes         int64
}

// DeleteFolderResult summarizes folders deleted and Documents trashed or kept at root.
type DeleteFolderResult struct {
	DeletedFolders   int
	TrashedDocuments int
	KeptDocuments    int
}

// SharedFolderDeleteMode selects how recursive deletion handles Documents in a shared Folder.
type SharedFolderDeleteMode string

// SharedFolderDeleteMode options for recursive deletion of shared-view Folders.
const (
	SharedFolderDeleteIncludeDeletableDocuments SharedFolderDeleteMode = "include_deletable_documents"
	SharedFolderDeleteFolderOnly                SharedFolderDeleteMode = "folder_only"
)

// FolderSummaryInput identifies a personal Folder whose active subtree is summarized.
type FolderSummaryInput struct {
	AccountID, TenantID, PlacementID string
}

// SharedFolderSummaryInput identifies a shared-view Folder whose active subtree is summarized.
type SharedFolderSummaryInput struct {
	AccountID, TenantID, FolderID string
}

// BatchTrashInput specifies up to 200 Documents to move to Trash in one request.
type BatchTrashInput struct {
	AccountID   string
	DocumentIDs []string
}

// BatchTrashFailure describes why one Document in a batch trash request was not trashed.
type BatchTrashFailure struct {
	DocumentID string
	Code       string
	Message    string
}

// BatchTrashResult splits a batch trash request into trashed IDs and per-Document failures.
type BatchTrashResult struct {
	Succeeded []string
	Failed    []BatchTrashFailure
}

// TrashDocument describes one trashed Document shown in a Human's Library Trash.
type TrashDocument struct {
	ID, Title, Format, RepresentationFormat string
	Owner                                   Actor
	SizeBytes                               int64
	TrashedAt                               time.Time
}

// ListTrashInput paginates a Human's Library Trash within one Tenant.
type ListTrashInput struct {
	AccountID, TenantID, Cursor string
	Limit                       int
}

// TrashPage returns a page of trashed Documents plus overall Trash count and reclaimable size.
type TrashPage struct {
	Items          []TrashDocument
	TotalCount     int
	TotalSizeBytes int64
	NextCursor     string
	HasMore        bool
}

// PurgeTrashInput selects specific trashed Documents or all Trash entries to purge.
type PurgeTrashInput struct {
	AccountID   string
	TenantID    string
	DocumentIDs []string
	PurgeAll    bool
}

// PurgeTrashResult reports how many trashed Documents were purged, skipped, and bytes reclaimed.
type PurgeTrashResult struct {
	PurgedDocuments  int
	FreedBytes       int64
	SkippedDocuments int
}

// GetFolderSummary counts active descendant folders, active Documents,
// deletable Documents, and total bytes under a personal Folder.
func (s *Service) GetFolderSummary(ctx context.Context, input FolderSummaryInput) (FolderSummary, error) {
	if input.AccountID == "" || input.TenantID == "" || input.PlacementID == "" ||
		invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) || invalidDocumentText(input.PlacementID) {
		return FolderSummary{}, ErrInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return FolderSummary{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	tenantID, actorID, err := personalTreePrincipal(ctx, tx, input.AccountID, input.TenantID)
	if err != nil {
		return FolderSummary{}, err
	}
	var rootExists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(
		SELECT 1 FROM document_placements
		WHERE id=$1 AND tenant_id=$2 AND scope_kind='personal'
		  AND owner_human_actor_id=$3 AND node_kind='folder' AND deleted_at IS NULL
	)`, input.PlacementID, tenantID, actorID).Scan(&rootExists); err != nil {
		return FolderSummary{}, err
	}
	if !rootExists {
		return FolderSummary{}, ErrNotFound
	}
	var summary FolderSummary
	err = tx.QueryRow(ctx, `
		WITH RECURSIVE subtree(id, depth) AS (
			SELECT id, 0
			FROM document_placements
			WHERE id=$1 AND tenant_id=$2 AND scope_kind='personal'
			  AND owner_human_actor_id=$3 AND node_kind='folder' AND deleted_at IS NULL
			UNION ALL
			SELECT child.id, parent.depth + 1
			FROM document_placements child
			JOIN subtree parent ON child.parent_id=parent.id
			WHERE child.tenant_id=$2 AND child.scope_kind='personal'
			  AND child.owner_human_actor_id=$3 AND child.node_kind='folder'
			  AND child.deleted_at IS NULL AND parent.depth < $4
		), active_docs AS (
			SELECT document.id,
			       NOT EXISTS (
			           SELECT 1 FROM document_context_bindings page
			           WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id
			             AND page.binding_kind='wiki_page'
			       ) AS deletable,
			       `+documentSizeBytesExprSQL+` AS size_bytes
			FROM document_placements p
			JOIN subtree s ON p.parent_id=s.id
			JOIN documents document ON document.id=p.document_id AND document.tenant_id=p.tenant_id
			WHERE p.tenant_id=$2 AND p.scope_kind='personal'
			  AND p.owner_human_actor_id=$3 AND p.node_kind='document' AND p.deleted_at IS NULL
			  AND document.status='active' AND document.purged_at IS NULL
		)
		SELECT (SELECT GREATEST(COUNT(*) - 1, 0)::int FROM subtree),
		       (SELECT COUNT(*)::int FROM active_docs),
		       (SELECT COUNT(*) FILTER (WHERE deletable)::int FROM active_docs),
		       (SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM active_docs)
	`, input.PlacementID, tenantID, actorID, maxFolderTreeDepth+1).Scan(
		&summary.FolderCount,
		&summary.DocumentCount,
		&summary.DeletableDocumentCount,
		&summary.TotalSizeBytes,
	)
	if err != nil {
		return FolderSummary{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return FolderSummary{}, err
	}
	return summary, nil
}

// DeleteFolderWithResult deletes an empty personal Folder (ignoring ghost
// placements of trashed Documents) or recursively removes descendant folders
// and trashes active deletable Documents in one transaction.
func (s *Service) DeleteFolderWithResult(ctx context.Context, input DeleteFolderInput) (DeleteFolderResult, error) {
	if input.AccountID == "" || input.PlacementID == "" ||
		invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) || invalidDocumentText(input.PlacementID) {
		return DeleteFolderResult{}, ErrInvalidInput
	}
	const attempts = 3
	for attempt := 0; ; attempt++ {
		res, err := s.deleteFolderOnce(ctx, input)
		if err == nil || !isRetryableDocumentTransactionError(err) || attempt == attempts-1 || ctx.Err() != nil {
			return res, err
		}
	}
}

func (s *Service) deleteFolderOnce(ctx context.Context, input DeleteFolderInput) (DeleteFolderResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return DeleteFolderResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	tenantID, actorID, err := personalTreePrincipal(ctx, tx, input.AccountID, input.TenantID)
	if err != nil {
		return DeleteFolderResult{}, err
	}
	if err := lockPersonalTree(ctx, tx, tenantID, actorID); err != nil {
		return DeleteFolderResult{}, treeWriteError(err)
	}
	item, err := getPersonalPlacement(ctx, tx, input.AccountID, input.PlacementID, true, tenantID)
	if err != nil {
		return DeleteFolderResult{}, err
	}
	if !input.Recursive {
		var hasActiveChildren bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM document_placements child
				LEFT JOIN documents doc ON doc.id=child.document_id AND doc.tenant_id=child.tenant_id
				WHERE child.parent_id=$1 AND child.tenant_id=$2 AND child.deleted_at IS NULL
				  AND (child.node_kind='folder' OR (child.node_kind='document' AND doc.status='active'))
			)
		`, item.ID, tenantID).Scan(&hasActiveChildren); err != nil {
			return DeleteFolderResult{}, err
		}
		if hasActiveChildren {
			return DeleteFolderResult{}, ErrFolderNotEmpty
		}
		// Detach ghost placements of already-trashed Documents to root so the
		// folder deletes cleanly and any later restore lands safely at root.
		if _, err := tx.Exec(ctx, `
			UPDATE document_placements
			SET parent_id=NULL, updated_at=clock_timestamp()
			WHERE parent_id=$1 AND tenant_id=$2 AND deleted_at IS NULL AND node_kind='document'
		`, item.ID, tenantID); err != nil {
			return DeleteFolderResult{}, treeWriteError(err)
		}
		if _, err := tx.Exec(ctx, `DELETE FROM document_placements WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`, item.ID, tenantID); err != nil {
			return DeleteFolderResult{}, treeWriteError(err)
		}
		if err := tx.Commit(ctx); err != nil {
			return DeleteFolderResult{}, treeWriteError(err)
		}
		return DeleteFolderResult{DeletedFolders: 1}, nil
	}

	folderIDs, err := listPersonalSubtreeFolderIDs(ctx, tx, tenantID, actorID, item.ID)
	if err != nil {
		return DeleteFolderResult{}, err
	}
	activeDocIDs, err := listPersonalSubtreeActiveDocumentIDs(ctx, tx, tenantID, actorID, folderIDs)
	if err != nil {
		return DeleteFolderResult{}, err
	}
	result := DeleteFolderResult{DeletedFolders: len(folderIDs)}
	for _, docID := range activeDocIDs {
		docTenantID, requesterActorID, docStatus, lockErr := lockTrashRequester(ctx, tx, input.AccountID, docID)
		if errors.Is(lockErr, ErrNotFound) {
			result.KeptDocuments++
			continue
		}
		if lockErr != nil {
			return DeleteFolderResult{}, lockErr
		}
		if docStatus == "active" {
			if err := trashDocumentInTx(ctx, tx, docTenantID, docID, requesterActorID); err != nil {
				return DeleteFolderResult{}, err
			}
			result.TrashedDocuments++
		}
	}
	// Move every child Document placement (both kept and trashed) to root before
	// deleting folders so no FK constraint fails and kept/restored docs land at root.
	if _, err := tx.Exec(ctx, `
		UPDATE document_placements
		SET parent_id=NULL, updated_at=clock_timestamp()
		WHERE tenant_id=$1 AND scope_kind='personal' AND owner_human_actor_id=$2
		  AND node_kind='document' AND deleted_at IS NULL AND parent_id=ANY($3::text[])
	`, tenantID, actorID, folderIDs); err != nil {
		return DeleteFolderResult{}, treeWriteError(err)
	}
	// Detach folder self-references inside the deleted subtree before removing rows.
	if _, err := tx.Exec(ctx, `
		UPDATE document_placements
		SET parent_id=NULL, updated_at=clock_timestamp()
		WHERE tenant_id=$1 AND scope_kind='personal' AND owner_human_actor_id=$2
		  AND node_kind='folder' AND deleted_at IS NULL AND id=ANY($3::text[]) AND parent_id=ANY($3::text[])
	`, tenantID, actorID, folderIDs); err != nil {
		return DeleteFolderResult{}, treeWriteError(err)
	}
	if _, err := tx.Exec(ctx, `
		DELETE FROM document_placements
		WHERE tenant_id=$1 AND scope_kind='personal' AND owner_human_actor_id=$2
		  AND node_kind='folder' AND deleted_at IS NULL AND id=ANY($3::text[])
	`, tenantID, actorID, folderIDs); err != nil {
		return DeleteFolderResult{}, treeWriteError(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return DeleteFolderResult{}, treeWriteError(err)
	}
	return result, nil
}

func listPersonalSubtreeFolderIDs(ctx context.Context, tx pgx.Tx, tenantID, actorID, rootID string) ([]string, error) {
	rows, err := tx.Query(ctx, `
		WITH RECURSIVE subtree(id, depth) AS (
			SELECT id, 0
			FROM document_placements
			WHERE id=$1 AND tenant_id=$2 AND scope_kind='personal'
			  AND owner_human_actor_id=$3 AND node_kind='folder' AND deleted_at IS NULL
			UNION ALL
			SELECT child.id, parent.depth + 1
			FROM document_placements child
			JOIN subtree parent ON child.parent_id=parent.id
			WHERE child.tenant_id=$2 AND child.scope_kind='personal'
			  AND child.owner_human_actor_id=$3 AND child.node_kind='folder'
			  AND child.deleted_at IS NULL AND parent.depth < $4
		)
		SELECT id FROM subtree ORDER BY depth DESC, id ASC
	`, rootID, tenantID, actorID, maxFolderTreeDepth+1)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make([]string, 0, 4)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func listPersonalSubtreeActiveDocumentIDs(ctx context.Context, tx pgx.Tx, tenantID, actorID string, folderIDs []string) ([]string, error) {
	rows, err := tx.Query(ctx, `
		SELECT DISTINCT document.id
		FROM document_placements p
		JOIN documents document ON document.id=p.document_id AND document.tenant_id=p.tenant_id
		WHERE p.tenant_id=$1 AND p.scope_kind='personal' AND p.owner_human_actor_id=$2
		  AND p.node_kind='document' AND p.deleted_at IS NULL AND p.parent_id=ANY($3::text[])
		  AND document.status='active' AND document.purged_at IS NULL
		ORDER BY document.id ASC
	`, tenantID, actorID, folderIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// GetSharedFolderSummary counts active descendant folders, visible shared
// Documents, deletable Documents, and total bytes under a shared-view Folder.
func (s *Service) GetSharedFolderSummary(ctx context.Context, input SharedFolderSummaryInput) (FolderSummary, error) {
	if input.AccountID == "" || input.TenantID == "" || input.FolderID == "" ||
		invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) || invalidDocumentText(input.FolderID) {
		return FolderSummary{}, ErrInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return FolderSummary{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	actorID, err := resolveActiveHumanActorTx(ctx, tx, input.AccountID, input.TenantID)
	if err != nil {
		return FolderSummary{}, err
	}
	var rootExists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(
		SELECT 1 FROM document_placements
		WHERE id=$1 AND tenant_id=$2 AND scope_kind='shared'
		  AND owner_human_actor_id=$3 AND node_kind='folder' AND deleted_at IS NULL
	)`, input.FolderID, input.TenantID, actorID).Scan(&rootExists); err != nil {
		return FolderSummary{}, err
	}
	if !rootExists {
		return FolderSummary{}, ErrNotFound
	}
	var summary FolderSummary
	err = tx.QueryRow(ctx, `
		WITH RECURSIVE subtree(id, depth) AS (
			SELECT id, 0
			FROM document_placements
			WHERE id=$1 AND tenant_id=$2 AND scope_kind='shared'
			  AND owner_human_actor_id=$3 AND node_kind='folder' AND deleted_at IS NULL
			UNION ALL
			SELECT child.id, parent.depth + 1
			FROM document_placements child
			JOIN subtree parent ON child.parent_id=parent.id
			WHERE child.tenant_id=$2 AND child.scope_kind='shared'
			  AND child.owner_human_actor_id=$3 AND child.node_kind='folder'
			  AND child.deleted_at IS NULL AND parent.depth < $5
		), visible_docs AS (
			SELECT document.id,
			       (access.content_role IN ('owner', 'manager')
			        AND NOT EXISTS (
			            SELECT 1 FROM document_context_bindings page
			            WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id
			              AND page.binding_kind='wiki_page'
			        )) AS deletable,
			       `+documentSizeBytesExprSQL+` AS size_bytes
			FROM document_placements p
			JOIN subtree s ON p.parent_id=s.id
			JOIN documents document ON document.id=p.document_id AND document.tenant_id=p.tenant_id
			JOIN LATERAL resolve_human_document_access_v2($4, document.id) access ON true
			WHERE p.tenant_id=$2 AND p.scope_kind='shared'
			  AND p.owner_human_actor_id=$3 AND p.node_kind='document' AND p.deleted_at IS NULL
			  AND document.status='active' AND document.purged_at IS NULL
			  AND document.owner_actor_id<>$3 AND access.can_read
			`+excludeMeetingDocumentsSQL+`
			  AND NOT EXISTS (
			      SELECT 1 FROM document_context_bindings wiki_binding
			      WHERE wiki_binding.document_id=document.id AND wiki_binding.tenant_id=document.tenant_id
			        AND wiki_binding.binding_kind='wiki_page' AND wiki_binding.status='active'
			  )
		)
		SELECT (SELECT GREATEST(COUNT(*) - 1, 0)::int FROM subtree),
		       (SELECT COUNT(*)::int FROM visible_docs),
		       (SELECT COUNT(*) FILTER (WHERE deletable)::int FROM visible_docs),
		       (SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM visible_docs)
	`, input.FolderID, input.TenantID, actorID, input.AccountID, maxFolderTreeDepth+1).Scan(
		&summary.FolderCount,
		&summary.DocumentCount,
		&summary.DeletableDocumentCount,
		&summary.TotalSizeBytes,
	)
	if err != nil {
		return FolderSummary{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return FolderSummary{}, err
	}
	return summary, nil
}

// DeleteSharedFolderWithResult deletes an empty shared-view Folder (ignoring
// hidden/trashed ghost mappings) or recursively removes descendant folders
// under the selected mode (include_deletable_documents or folder_only).
func (s *Service) DeleteSharedFolderWithResult(ctx context.Context, input DeleteSharedFolderInput) (DeleteFolderResult, error) {
	if input.AccountID == "" || input.TenantID == "" || input.FolderID == "" ||
		invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) || invalidDocumentText(input.FolderID) {
		return DeleteFolderResult{}, ErrInvalidInput
	}
	mode := input.Mode
	if mode == "" {
		mode = SharedFolderDeleteIncludeDeletableDocuments
	}
	if mode != SharedFolderDeleteIncludeDeletableDocuments && mode != SharedFolderDeleteFolderOnly {
		return DeleteFolderResult{}, ErrInvalidInput
	}
	input.Mode = mode
	const attempts = 3
	for attempt := 0; ; attempt++ {
		res, err := s.deleteSharedFolderOnce(ctx, input)
		if err == nil || !isRetryableDocumentTransactionError(err) || attempt == attempts-1 || ctx.Err() != nil {
			return res, err
		}
	}
}

func (s *Service) deleteSharedFolderOnce(ctx context.Context, input DeleteSharedFolderInput) (DeleteFolderResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return DeleteFolderResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, input.AccountID+"|"+input.TenantID+"|shared-tree"); err != nil {
		return DeleteFolderResult{}, err
	}
	actorID, err := resolveActiveHumanActorTx(ctx, tx, input.AccountID, input.TenantID)
	if err != nil {
		return DeleteFolderResult{}, err
	}
	item, err := getSharedFolder(ctx, tx, input.AccountID, input.TenantID, input.FolderID)
	if err != nil {
		return DeleteFolderResult{}, err
	}
	if !input.Recursive {
		var hasVisibleChildren bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM document_placements child
				WHERE child.parent_id=$1 AND child.tenant_id=$2 AND child.deleted_at IS NULL
				  AND (
				      child.node_kind='folder'
				      OR (
				          child.node_kind='document' AND EXISTS (
				              SELECT 1 FROM documents document
				              JOIN LATERAL resolve_human_document_access_v2($3, document.id) access ON true
				              WHERE document.id=child.document_id AND document.tenant_id=child.tenant_id
				                AND document.status='active' AND document.purged_at IS NULL
				                AND document.owner_actor_id<>$4 AND access.can_read
				              `+excludeMeetingDocumentsSQL+`
				                AND NOT EXISTS (
				                    SELECT 1 FROM document_context_bindings wiki_binding
				                    WHERE wiki_binding.document_id=document.id AND wiki_binding.tenant_id=document.tenant_id
				                      AND wiki_binding.binding_kind='wiki_page' AND wiki_binding.status='active'
				                )
				          )
				      )
				  )
			)
		`, item.ID, input.TenantID, input.AccountID, actorID).Scan(&hasVisibleChildren); err != nil {
			return DeleteFolderResult{}, err
		}
		if hasVisibleChildren {
			return DeleteFolderResult{}, ErrFolderNotEmpty
		}
		if _, err := tx.Exec(ctx, `
			UPDATE document_placements
			SET parent_id=NULL, updated_at=clock_timestamp()
			WHERE parent_id=$1 AND tenant_id=$2 AND scope_kind='shared'
			  AND owner_human_actor_id=$3 AND deleted_at IS NULL AND node_kind='document'
		`, item.ID, input.TenantID, actorID); err != nil {
			return DeleteFolderResult{}, treeWriteError(err)
		}
		if _, err := tx.Exec(ctx, `DELETE FROM document_placements WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`, item.ID, input.TenantID); err != nil {
			return DeleteFolderResult{}, treeWriteError(err)
		}
		if err := tx.Commit(ctx); err != nil {
			return DeleteFolderResult{}, treeWriteError(err)
		}
		return DeleteFolderResult{DeletedFolders: 1}, nil
	}

	folderIDs, err := listSharedSubtreeFolderIDs(ctx, tx, input.TenantID, actorID, item.ID)
	if err != nil {
		return DeleteFolderResult{}, err
	}
	visibleDocIDs, err := listSharedSubtreeVisibleDocumentIDs(ctx, tx, input.AccountID, input.TenantID, actorID, folderIDs)
	if err != nil {
		return DeleteFolderResult{}, err
	}
	result := DeleteFolderResult{DeletedFolders: len(folderIDs)}
	if input.Mode == SharedFolderDeleteFolderOnly {
		result.KeptDocuments = len(visibleDocIDs)
	} else {
		for _, docID := range visibleDocIDs {
			docTenantID, requesterActorID, docStatus, lockErr := lockTrashRequester(ctx, tx, input.AccountID, docID)
			if errors.Is(lockErr, ErrNotFound) {
				result.KeptDocuments++
				continue
			}
			if lockErr != nil {
				return DeleteFolderResult{}, lockErr
			}
			if docStatus == "active" {
				if err := trashDocumentInTx(ctx, tx, docTenantID, docID, requesterActorID); err != nil {
					return DeleteFolderResult{}, err
				}
				result.TrashedDocuments++
			}
		}
	}
	if _, err := tx.Exec(ctx, `
		UPDATE document_placements
		SET parent_id=NULL, updated_at=clock_timestamp()
		WHERE tenant_id=$1 AND scope_kind='shared' AND owner_human_actor_id=$2
		  AND node_kind='document' AND deleted_at IS NULL AND parent_id=ANY($3::text[])
	`, input.TenantID, actorID, folderIDs); err != nil {
		return DeleteFolderResult{}, treeWriteError(err)
	}
	if _, err := tx.Exec(ctx, `
		UPDATE document_placements
		SET parent_id=NULL, updated_at=clock_timestamp()
		WHERE tenant_id=$1 AND scope_kind='shared' AND owner_human_actor_id=$2
		  AND node_kind='folder' AND deleted_at IS NULL AND id=ANY($3::text[]) AND parent_id=ANY($3::text[])
	`, input.TenantID, actorID, folderIDs); err != nil {
		return DeleteFolderResult{}, treeWriteError(err)
	}
	if _, err := tx.Exec(ctx, `
		DELETE FROM document_placements
		WHERE tenant_id=$1 AND scope_kind='shared' AND owner_human_actor_id=$2
		  AND node_kind='folder' AND deleted_at IS NULL AND id=ANY($3::text[])
	`, input.TenantID, actorID, folderIDs); err != nil {
		return DeleteFolderResult{}, treeWriteError(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return DeleteFolderResult{}, treeWriteError(err)
	}
	return result, nil
}

func listSharedSubtreeFolderIDs(ctx context.Context, tx pgx.Tx, tenantID, actorID, rootID string) ([]string, error) {
	rows, err := tx.Query(ctx, `
		WITH RECURSIVE subtree(id, depth) AS (
			SELECT id, 0
			FROM document_placements
			WHERE id=$1 AND tenant_id=$2 AND scope_kind='shared'
			  AND owner_human_actor_id=$3 AND node_kind='folder' AND deleted_at IS NULL
			UNION ALL
			SELECT child.id, parent.depth + 1
			FROM document_placements child
			JOIN subtree parent ON child.parent_id=parent.id
			WHERE child.tenant_id=$2 AND child.scope_kind='shared'
			  AND child.owner_human_actor_id=$3 AND child.node_kind='folder'
			  AND child.deleted_at IS NULL AND parent.depth < $4
		)
		SELECT id FROM subtree ORDER BY depth DESC, id ASC
	`, rootID, tenantID, actorID, maxFolderTreeDepth+1)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make([]string, 0, 4)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func listSharedSubtreeVisibleDocumentIDs(ctx context.Context, tx pgx.Tx, accountID, tenantID, actorID string, folderIDs []string) ([]string, error) {
	rows, err := tx.Query(ctx, `
		SELECT DISTINCT document.id
		FROM document_placements p
		JOIN documents document ON document.id=p.document_id AND document.tenant_id=p.tenant_id
		JOIN LATERAL resolve_human_document_access_v2($1, document.id) access ON true
		WHERE p.tenant_id=$2 AND p.scope_kind='shared' AND p.owner_human_actor_id=$3
		  AND p.node_kind='document' AND p.deleted_at IS NULL AND p.parent_id=ANY($4::text[])
		  AND document.status='active' AND document.purged_at IS NULL
		  AND document.owner_actor_id<>$3 AND access.can_read
		`+excludeMeetingDocumentsSQL+`
		  AND NOT EXISTS (
		      SELECT 1 FROM document_context_bindings wiki_binding
		      WHERE wiki_binding.document_id=document.id AND wiki_binding.tenant_id=document.tenant_id
		        AND wiki_binding.binding_kind='wiki_page' AND wiki_binding.status='active'
		  )
		ORDER BY document.id ASC
	`, accountID, tenantID, actorID, folderIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// BatchTrash moves up to MaxBatchDocumentIDs Documents to trash, returning
// per-Document outcomes so one unauthorized or protected Document never aborts
// valid deletions.
func (s *Service) BatchTrash(ctx context.Context, input BatchTrashInput) (BatchTrashResult, error) {
	if input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		len(input.DocumentIDs) == 0 || len(input.DocumentIDs) > MaxBatchDocumentIDs {
		return BatchTrashResult{}, ErrInvalidInput
	}
	unique := make([]string, 0, len(input.DocumentIDs))
	seen := make(map[string]struct{}, len(input.DocumentIDs))
	for _, raw := range input.DocumentIDs {
		id := strings.TrimSpace(raw)
		if id == "" || invalidDocumentText(id) {
			return BatchTrashResult{}, ErrInvalidInput
		}
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	result := BatchTrashResult{
		Succeeded: make([]string, 0, len(unique)),
		Failed:    make([]BatchTrashFailure, 0),
	}
	for _, docID := range unique {
		err := s.Trash(ctx, TrashDocumentInput{AccountID: input.AccountID, DocumentID: docID})
		if err == nil {
			result.Succeeded = append(result.Succeeded, docID)
			continue
		}
		code, message := batchTrashFailureReason(err)
		result.Failed = append(result.Failed, BatchTrashFailure{
			DocumentID: docID,
			Code:       code,
			Message:    message,
		})
	}
	return result, nil
}

func batchTrashFailureReason(err error) (string, string) {
	switch {
	case errors.Is(err, ErrNotFound):
		return "NOT_FOUND", "Document was not found or cannot be deleted"
	case errors.Is(err, ErrConflict):
		return "DOCUMENT_TREE_CONFLICT", "Document changed concurrently"
	case errors.Is(err, ErrInvalidInput):
		return "INVALID_REQUEST", "Document request is invalid"
	default:
		return "INTERNAL_ERROR", "Document could not be moved to trash"
	}
}

// ListTrash returns paginated trashed (unpurged) Documents owned directly by the
// Human or by an Agent owned by the Human, along with overall trash count and
// reclaimable byte total.
func (s *Service) ListTrash(ctx context.Context, input ListTrashInput) (TrashPage, error) {
	if input.AccountID == "" || input.TenantID == "" ||
		invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) ||
		input.Limit < 1 || input.Limit > 100 {
		return TrashPage{}, ErrInvalidInput
	}
	cursor, err := decodeCursor(input.Cursor, "trash", input.AccountID, input.TenantID)
	if err != nil {
		return TrashPage{}, err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return TrashPage{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	tenantID, actorID, err := personalTreePrincipal(ctx, tx, input.AccountID, input.TenantID)
	if err != nil {
		return TrashPage{}, err
	}
	var page TrashPage
	page.Items = make([]TrashDocument, 0)
	if err := tx.QueryRow(ctx, `
		WITH principal AS (
			SELECT $1::text AS id, $2::text AS tenant_id
		)
		SELECT COUNT(*)::int,
		       COALESCE(SUM(`+trashDocumentSizeBytesExprSQL+`), 0)::bigint
		FROM documents document
		CROSS JOIN principal
		WHERE document.tenant_id=principal.tenant_id
		  AND document.status='trashed' AND document.purged_at IS NULL
		  AND `+effectiveDocumentOwnerSQL+`
	`, actorID, tenantID).Scan(&page.TotalCount, &page.TotalSizeBytes); err != nil {
		return TrashPage{}, err
	}
	var cursorTrashed any
	var cursorID any
	if cursor != nil {
		cursorTrashed = cursor.Updated
		cursorID = cursor.ID
	}
	rows, err := tx.Query(ctx, `
		WITH principal AS (
			SELECT $1::text AS id, $2::text AS tenant_id
		)
		SELECT document.id, document.title, document.format,
		       CASE WHEN document.format='blocknote'
		            THEN COALESCE(document.native_representation_format,'markdown')
		            ELSE document.format END,
		       owner.id, owner.kind, owner.display_name,
		       `+trashDocumentSizeBytesExprSQL+`,
		       COALESCE(document.trashed_at, document.updated_at) AS trashed_at
		FROM documents document
		CROSS JOIN principal
		JOIN actors owner ON owner.id=document.owner_actor_id AND owner.tenant_id=document.tenant_id
		WHERE document.tenant_id=principal.tenant_id
		  AND document.status='trashed' AND document.purged_at IS NULL
		  AND `+effectiveDocumentOwnerSQL+`
		  AND ($4::timestamptz IS NULL OR (COALESCE(document.trashed_at, document.updated_at), document.id) < ($4, $5))
		ORDER BY COALESCE(document.trashed_at, document.updated_at) DESC, document.id DESC
		LIMIT $3
	`, actorID, tenantID, input.Limit+1, cursorTrashed, cursorID)
	if err != nil {
		return TrashPage{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var item TrashDocument
		item.Owner.TenantID = tenantID
		if err := rows.Scan(
			&item.ID, &item.Title, &item.Format, &item.RepresentationFormat,
			&item.Owner.ID, &item.Owner.Kind, &item.Owner.DisplayName,
			&item.SizeBytes, &item.TrashedAt,
		); err != nil {
			return TrashPage{}, err
		}
		page.Items = append(page.Items, item)
	}
	if err := rows.Err(); err != nil {
		return TrashPage{}, err
	}
	if len(page.Items) > input.Limit {
		page.HasMore = true
		page.Items = page.Items[:input.Limit]
		last := page.Items[len(page.Items)-1]
		page.NextCursor, err = encodeCursor(cursorState{
			Kind: "trash", PrincipalHash: principalHash(input.AccountID), Filter: input.TenantID,
			Updated: last.TrashedAt, ID: last.ID,
		})
		if err != nil {
			return TrashPage{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return TrashPage{}, err
	}
	return page, nil
}

type purgeObjectCandidate struct {
	Key  string
	Size int64
}

// PurgeTrash permanently clears payloads of trashed Documents owned by the
// Human (or their Agents) while keeping immutable root tombstones on
// `documents`, then deletes only physical artifact objects with zero remaining
// references anywhere in the database.
func (s *Service) PurgeTrash(ctx context.Context, input PurgeTrashInput) (PurgeTrashResult, error) {
	if input.AccountID == "" || input.TenantID == "" ||
		invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) {
		return PurgeTrashResult{}, ErrInvalidInput
	}
	if input.PurgeAll && len(input.DocumentIDs) > 0 {
		return PurgeTrashResult{}, ErrInvalidInput
	}
	if !input.PurgeAll && (len(input.DocumentIDs) == 0 || len(input.DocumentIDs) > MaxBatchDocumentIDs) {
		return PurgeTrashResult{}, ErrInvalidInput
	}
	var requestedIDs []string
	if !input.PurgeAll {
		seen := make(map[string]struct{}, len(input.DocumentIDs))
		requestedIDs = make([]string, 0, len(input.DocumentIDs))
		for _, raw := range input.DocumentIDs {
			id := strings.TrimSpace(raw)
			if id == "" || invalidDocumentText(id) {
				return PurgeTrashResult{}, ErrInvalidInput
			}
			if _, ok := seen[id]; ok {
				continue
			}
			seen[id] = struct{}{}
			requestedIDs = append(requestedIDs, id)
		}
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return PurgeTrashResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	tenantID, actorID, err := personalTreePrincipal(ctx, tx, input.AccountID, input.TenantID)
	if err != nil {
		return PurgeTrashResult{}, err
	}

	// Lock candidate trashed Documents in deterministic ID order.
	var candidateRows pgx.Rows
	if input.PurgeAll {
		candidateRows, err = tx.Query(ctx, `
			WITH principal AS (SELECT $1::text AS id, $2::text AS tenant_id)
			SELECT document.id
			FROM documents document
			CROSS JOIN principal
			WHERE document.tenant_id=principal.tenant_id
			  AND document.status='trashed' AND document.purged_at IS NULL
			  AND `+effectiveDocumentOwnerSQL+`
			ORDER BY document.id ASC
			FOR UPDATE OF document
		`, actorID, tenantID)
	} else {
		candidateRows, err = tx.Query(ctx, `
			WITH principal AS (SELECT $1::text AS id, $2::text AS tenant_id)
			SELECT document.id
			FROM documents document
			CROSS JOIN principal
			WHERE document.tenant_id=principal.tenant_id
			  AND document.id=ANY($3::text[])
			  AND document.status='trashed' AND document.purged_at IS NULL
			  AND `+effectiveDocumentOwnerSQL+`
			ORDER BY document.id ASC
			FOR UPDATE OF document
		`, actorID, tenantID, requestedIDs)
	}
	if err != nil {
		return PurgeTrashResult{}, err
	}
	candidates := make([]string, 0)
	for candidateRows.Next() {
		var id string
		if scanErr := candidateRows.Scan(&id); scanErr != nil {
			candidateRows.Close()
			return PurgeTrashResult{}, scanErr
		}
		candidates = append(candidates, id)
	}
	if err := candidateRows.Err(); err != nil {
		candidateRows.Close()
		return PurgeTrashResult{}, err
	}
	candidateRows.Close()

	var result PurgeTrashResult
	if !input.PurgeAll {
		result.SkippedDocuments = len(requestedIDs) - len(candidates)
	}
	if len(candidates) == 0 {
		if err := tx.Commit(ctx); err != nil {
			return PurgeTrashResult{}, err
		}
		return result, nil
	}

	// Exclude any Document still referenced by an active execution context,
	// active run, wiki binding/source, meeting capture artifact, or an external
	// Document Version base_version_id reference.
	purgeable, protectedCount, err := filterPurgeableDocumentIDs(ctx, tx, tenantID, candidates)
	if err != nil {
		return PurgeTrashResult{}, err
	}
	result.SkippedDocuments += protectedCount
	if len(purgeable) == 0 {
		if err := tx.Commit(ctx); err != nil {
			return PurgeTrashResult{}, err
		}
		return result, nil
	}

	// Collect all distinct object keys held by the Documents being purged.
	objectCandidates, err := collectDocumentObjectCandidates(ctx, tx, tenantID, purgeable)
	if err != nil {
		return PurgeTrashResult{}, err
	}
	if len(objectCandidates) > 0 && s.objects == nil {
		return PurgeTrashResult{}, ErrObjectStoreUnavailable
	}

	// Lock object keys in canonical ascending order to prevent concurrent races.
	sort.Slice(objectCandidates, func(i, j int) bool {
		return objectCandidates[i].Key < objectCandidates[j].Key
	})
	for _, candidate := range objectCandidates {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "artifact-object|"+candidate.Key); err != nil {
			return PurgeTrashResult{}, err
		}
	}

	// Enable retention deletion scope for immutable child tables inside this tx.
	if _, err := tx.Exec(ctx, `SELECT set_config('teamhub.document_retention', 'on', true)`); err != nil {
		return PurgeTrashResult{}, err
	}

	// Transition each Document to an irreversible tombstone while retaining the
	// root row (protect_document_identity forbids DELETE FROM documents).
	if _, err := tx.Exec(ctx, `
		UPDATE documents
		SET current_version_id=NULL,
		    native_import_source_version_id=NULL,
		    native_import_status=NULL,
		    purged_at=GREATEST(updated_at, clock_timestamp()),
		    updated_at=GREATEST(updated_at, clock_timestamp())
		WHERE tenant_id=$1 AND id=ANY($2::text[]) AND status='trashed' AND purged_at IS NULL
	`, tenantID, purgeable); err != nil {
		return PurgeTrashResult{}, err
	}

	// Clear nullable comment anchor version links and self-referencing version
	// parent links before removing versions and revisions.
	if _, err := tx.Exec(ctx, `
		UPDATE room_document_comment_threads
		SET anchor_document_version_id=NULL
		WHERE tenant_id=$1 AND document_id=ANY($2::text[]) AND anchor_document_version_id IS NOT NULL
	`, tenantID, purgeable); err != nil {
		return PurgeTrashResult{}, err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE document_versions
		SET base_version_id=NULL
		WHERE tenant_id=$1 AND document_id=ANY($2::text[]) AND base_version_id IS NOT NULL
	`, tenantID, purgeable); err != nil {
		return PurgeTrashResult{}, err
	}

	// Delete payload rows in FK-safe order.
	for _, stmt := range []struct {
		query string
		args  []any
	}{
		{`DELETE FROM document_latest_projections WHERE tenant_id=$1 AND document_id=ANY($2::text[])`, []any{tenantID, purgeable}},
		{`DELETE FROM document_bodies WHERE document_id=ANY($1::text[])`, []any{purgeable}},
		{`DELETE FROM document_texts WHERE tenant_id=$1 AND document_id=ANY($2::text[])`, []any{tenantID, purgeable}},
		{`DELETE FROM document_assets WHERE tenant_id=$1 AND document_id=ANY($2::text[])`, []any{tenantID, purgeable}},
		{`DELETE FROM document_versions WHERE tenant_id=$1 AND document_id=ANY($2::text[])`, []any{tenantID, purgeable}},
		{`DELETE FROM document_revisions WHERE tenant_id=$1 AND document_id=ANY($2::text[])`, []any{tenantID, purgeable}},
		{`DELETE FROM document_placements WHERE tenant_id=$1 AND document_id=ANY($2::text[])`, []any{tenantID, purgeable}},
		{`DELETE FROM document_recent_opens WHERE tenant_id=$1 AND document_id=ANY($2::text[])`, []any{tenantID, purgeable}},
	} {
		if _, err := tx.Exec(ctx, stmt.query, stmt.args...); err != nil {
			return PurgeTrashResult{}, err
		}
	}

	// Determine which candidate object keys have zero remaining references across
	// every artifact-referencing table in the database.
	unreferenced, err := filterUnreferencedObjectCandidates(ctx, tx, objectCandidates)
	if err != nil {
		return PurgeTrashResult{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return PurgeTrashResult{}, err
	}
	result.PurgedDocuments = len(purgeable)

	// Re-verify zero references after commit (in case a concurrent PutIfAbsent
	// committed a new reference before disk deletion), then physically delete.
	if len(unreferenced) > 0 && s.objects != nil {
		stillUnreferenced, verifyErr := filterUnreferencedObjectCandidatesPool(ctx, s.pool, unreferenced)
		if verifyErr != nil {
			return result, nil
		}
		for _, obj := range stillUnreferenced {
			sizeBytes := obj.Size
			head, headErr := s.objects.Head(ctx, obj.Key)
			if headErr == nil && head.Size >= 0 {
				sizeBytes = head.Size
			} else if errors.Is(headErr, os.ErrNotExist) {
				sizeBytes = 0
			}
			if delErr := artifactstore.DeleteDetached(ctx, s.objects, obj.Key); delErr == nil {
				result.FreedBytes += sizeBytes
			}
		}
	}
	return result, nil
}

func filterPurgeableDocumentIDs(ctx context.Context, tx pgx.Tx, tenantID string, candidates []string) ([]string, int, error) {
	rows, err := tx.Query(ctx, `
		SELECT d.id
		FROM unnest($2::text[]) AS d(id)
		WHERE NOT EXISTS (
			SELECT 1 FROM agent_execution_contexts aec
			WHERE aec.tenant_id=$1 AND aec.document_id=d.id
			  AND (
			      aec.terminated_at IS NULL
			      OR EXISTS (
			          SELECT 1 FROM agent_local_runs r
			          WHERE r.context_key=aec.context_key AND r.status IN ('queued', 'running')
			      )
			  )
		)
		  AND NOT EXISTS (
			SELECT 1 FROM document_context_bindings b
			WHERE b.tenant_id=$1 AND b.document_id=d.id AND b.binding_kind='wiki_page'
		)
		  AND NOT EXISTS (
			SELECT 1 FROM capture_media_outputs cmo
			WHERE cmo.document_id=d.id
		)
		  AND NOT EXISTS (
			SELECT 1 FROM capture_sessions cs
			WHERE cs.tenant_id=$1
			  AND (cs.document_id=d.id OR cs.source_audio_document_id=d.id OR cs.transcript_document_id=d.id)
		)
		  AND NOT EXISTS (
			SELECT 1 FROM wiki_source_items wsi
			WHERE wsi.tenant_id=$1 AND wsi.document_id=d.id
		)
		  AND NOT EXISTS (
			SELECT 1 FROM document_versions dv_other
			JOIN document_versions dv_mine ON dv_other.base_version_id=dv_mine.id AND dv_other.tenant_id=dv_mine.tenant_id
			WHERE dv_mine.tenant_id=$1 AND dv_mine.document_id=d.id
			  AND dv_other.document_id<>d.id
		)
		ORDER BY d.id ASC
	`, tenantID, candidates)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	purgeable := make([]string, 0, len(candidates))
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, 0, err
		}
		purgeable = append(purgeable, id)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	return purgeable, len(candidates) - len(purgeable), nil
}

func collectDocumentObjectCandidates(ctx context.Context, tx pgx.Tx, tenantID string, docIDs []string) ([]purgeObjectCandidate, error) {
	rows, err := tx.Query(ctx, `
		SELECT key, MAX(size_bytes)::bigint
		FROM (
			SELECT content_object_id AS key, size_bytes
			FROM document_versions
			WHERE tenant_id=$1 AND document_id=ANY($2::text[])
			UNION ALL
			SELECT content_object_id AS key, size_bytes
			FROM document_assets
			WHERE tenant_id=$1 AND document_id=ANY($2::text[])
			UNION ALL
			SELECT content_object_id AS key, size_bytes
			FROM document_latest_projections
			WHERE tenant_id=$1 AND document_id=ANY($2::text[])
		) objects
		WHERE key <> ''
		GROUP BY key
	`, tenantID, docIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := make([]purgeObjectCandidate, 0)
	for rows.Next() {
		var c purgeObjectCandidate
		if err := rows.Scan(&c.Key, &c.Size); err != nil {
			return nil, err
		}
		result = append(result, c)
	}
	return result, rows.Err()
}

type queryRowsRunner interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

const unreferencedObjectsSQL = `
	SELECT c.key
	FROM unnest($1::text[]) AS c(key)
	WHERE NOT EXISTS (SELECT 1 FROM document_versions v WHERE v.content_object_id=c.key)
	  AND NOT EXISTS (SELECT 1 FROM document_assets a WHERE a.content_object_id=c.key)
	  AND NOT EXISTS (SELECT 1 FROM document_latest_projections p WHERE p.content_object_id=c.key)
	  AND NOT EXISTS (SELECT 1 FROM capture_media_outputs m WHERE m.object_key=c.key)
	  AND NOT EXISTS (SELECT 1 FROM voice_media_epochs e WHERE e.playlist_object_key=c.key)
	  AND NOT EXISTS (
		  SELECT 1 FROM skill_manifests sm, jsonb_array_elements(sm.files) AS f
		  WHERE f->>'object_key'=c.key
	  )
`

func filterUnreferencedObjectCandidates(ctx context.Context, runner queryRowsRunner, candidates []purgeObjectCandidate) ([]purgeObjectCandidate, error) {
	if len(candidates) == 0 {
		return nil, nil
	}
	keys := make([]string, len(candidates))
	sizeByKey := make(map[string]int64, len(candidates))
	for i, c := range candidates {
		keys[i] = c.Key
		sizeByKey[c.Key] = c.Size
	}
	rows, err := runner.Query(ctx, unreferencedObjectsSQL, keys)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]purgeObjectCandidate, 0, len(candidates))
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			return nil, err
		}
		out = append(out, purgeObjectCandidate{Key: key, Size: sizeByKey[key]})
	}
	return out, rows.Err()
}

func filterUnreferencedObjectCandidatesPool(ctx context.Context, pool queryRowsRunner, candidates []purgeObjectCandidate) ([]purgeObjectCandidate, error) {
	return filterUnreferencedObjectCandidates(ctx, pool, candidates)
}

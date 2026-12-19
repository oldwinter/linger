// Package document manages documents, their revisions and access to bound content.
package document

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// AcceptanceSource identifies the exact readable revision of a bound document.
// A draft can change before the next published version is created.
type AcceptanceSource struct {
	ItemID, ID, Title, Version string
	Sequence                   int64
}

// AcceptanceSourcesInTx resolves current human access to active work item bindings.
func AcceptanceSourcesInTx(ctx context.Context, tx pgx.Tx, accountID, tenantID string, items []string) ([]AcceptanceSource, error) {
	rows, err := tx.Query(ctx, `
        SELECT binding.work_item_id,d.id,d.title,COALESCE(d.current_version_id,''),COALESCE(body.seq,0)
        FROM document_context_bindings binding
        JOIN documents d ON d.id=binding.document_id AND d.tenant_id=binding.tenant_id
        JOIN LATERAL resolve_human_document_access_v2($1,d.id) access ON access.can_read
        LEFT JOIN document_bodies body ON body.document_id=d.id
        WHERE binding.tenant_id=$2 AND binding.work_item_id=ANY($3::text[])
          AND binding.binding_kind='task' AND binding.status='active' AND d.status='active'
          AND (d.current_version_id IS NOT NULL OR body.seq>0)
        ORDER BY binding.work_item_id,d.id`, accountID, tenantID, items)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[AcceptanceSource])
}

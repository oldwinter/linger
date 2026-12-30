package document

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// PlanPurgeTrashInput selects either all Tenant Trash or 1..200 specific
// Document IDs for read-only purge preflight and TOCTOU verification.
type PlanPurgeTrashInput struct {
	AccountID   string
	TenantID    string
	PurgeAll    bool
	DocumentIDs []string
}

// PurgeTrashPlanTarget describes one trashed Document matched by PlanPurgeTrash.
type PurgeTrashPlanTarget struct {
	DocumentID string
	Title      string
	SizeBytes  int64
	TrashedAt  time.Time
	Eligible   bool
}

// PurgeTrashPlan summarizes eligible vs protected trashed Documents,
// reclaimable bytes, the exact eligible-set digest, and the canonical state
// version for purge confirmation and anti-TOCTOU enforcement.
type PurgeTrashPlan struct {
	PurgeAll         bool
	TotalMatched     int
	EligibleCount    int
	ProtectedCount   int
	MissingCount     int
	ReclaimableBytes int64
	LogicalBytes     int64
	SnapshotToken    string
	EligibleDigest   string
	StateVersion     string
	Targets          []PurgeTrashPlanTarget
}

// ComputePurgeEligibleDigest returns a canonical SHA-256 digest binding the
// exact sorted set of purge-eligible Document IDs.
func ComputePurgeEligibleDigest(sortedEligibleIDs []string) string {
	var b strings.Builder
	b.WriteString("eligv1\x00")
	for i, id := range sortedEligibleIDs {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(id)
	}
	sum := sha256.Sum256([]byte(b.String()))
	return "eligv1:" + hex.EncodeToString(sum[:])
}

func purgeEligibleDigestMatches(sortedEligibleIDs []string, expected string) bool {
	if expected == "" {
		return true
	}
	actual := ComputePurgeEligibleDigest(sortedEligibleIDs)
	return subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) == 1
}

func computePurgeAllStateVersion(snapshotToken, eligibleDigest string) string {
	var b strings.Builder
	b.WriteString("lpurgeallv1\x00")
	b.WriteString(snapshotToken)
	b.WriteByte('\x00')
	b.WriteString(eligibleDigest)
	sum := sha256.Sum256([]byte(b.String()))
	return "lpurgeallv1:" + hex.EncodeToString(sum[:])
}

func computeSelectivePurgeStateVersion(entries []trashSnapshotEntry, eligibleDigest string) string {
	var b strings.Builder
	b.WriteString("lpurgev1\x00")
	for i, entry := range entries {
		if i > 0 {
			b.WriteByte(',')
		}
		utc := entry.TrashedAt.UTC()
		b.WriteString(entry.ID)
		b.WriteByte('@')
		b.WriteString(utc.Format("20060102150405"))
		fmt.Fprintf(&b, "%06d", utc.Nanosecond()/1000)
	}
	b.WriteByte('\x00')
	b.WriteString(eligibleDigest)
	sum := sha256.Sum256([]byte(b.String()))
	return "lpurgev1:" + hex.EncodeToString(sum[:])
}

// PlanPurgeTrash inspects Tenant-pinned trashed Documents owned by the Human
// (or their Agents), classifies eligible vs protected entries via
// documentPurgeEligiblePredicateSQL, freezes the exact eligible-set digest,
// computes deduplicated reclaimable bytes, and returns the canonical
// eligibility-bound anti-TOCTOU state version token.
func (s *Service) PlanPurgeTrash(ctx context.Context, input PlanPurgeTrashInput) (PurgeTrashPlan, error) {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) {
		return PurgeTrashPlan{}, ErrInvalidInput
	}
	var sortedIDs []string
	switch {
	case input.PurgeAll:
		if len(input.DocumentIDs) > 0 {
			return PurgeTrashPlan{}, ErrInvalidInput
		}
	default:
		var err error
		sortedIDs, err = NormalizeUniqueDocumentIDs(input.DocumentIDs)
		if err != nil {
			return PurgeTrashPlan{}, err
		}
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return PurgeTrashPlan{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	tenantID, actorID, err := personalTreePrincipal(ctx, tx, input.AccountID, input.TenantID)
	if err != nil {
		return PurgeTrashPlan{}, err
	}

	if input.PurgeAll {
		summary, err := queryTrashSummaryTx(ctx, tx, actorID, tenantID)
		if err != nil {
			return PurgeTrashPlan{}, err
		}
		plan := PurgeTrashPlan{
			PurgeAll:         true,
			TotalMatched:     summary.TotalCount,
			ReclaimableBytes: summary.ReclaimableBytes,
			LogicalBytes:     summary.LogicalBytes,
			SnapshotToken:    summary.SnapshotToken,
			Targets:          make([]PurgeTrashPlanTarget, 0),
		}
		eligRows, err := tx.Query(ctx, `
			WITH principal AS (SELECT $1::text AS id, $2::text AS tenant_id),
			trashed AS (
				SELECT document.id, document.tenant_id
				FROM documents document
				CROSS JOIN principal
				WHERE document.tenant_id=principal.tenant_id
				  AND document.status='trashed' AND document.purged_at IS NULL
				  AND `+effectiveDocumentOwnerSQL+`
			)
			SELECT d.id, (`+documentPurgeEligiblePredicateSQL+`) AS eligible
			FROM trashed d
			ORDER BY d.id ASC
		`, actorID, tenantID)
		if err != nil {
			return PurgeTrashPlan{}, err
		}
		eligibleIDs := make([]string, 0)
		for eligRows.Next() {
			var docID string
			var eligible bool
			if err := eligRows.Scan(&docID, &eligible); err != nil {
				eligRows.Close()
				return PurgeTrashPlan{}, err
			}
			if eligible {
				plan.EligibleCount++
				eligibleIDs = append(eligibleIDs, docID)
			} else {
				plan.ProtectedCount++
			}
		}
		if err := eligRows.Err(); err != nil {
			eligRows.Close()
			return PurgeTrashPlan{}, err
		}
		eligRows.Close()

		plan.EligibleDigest = ComputePurgeEligibleDigest(eligibleIDs)
		plan.StateVersion = computePurgeAllStateVersion(summary.SnapshotToken, plan.EligibleDigest)

		sampleRows, err := tx.Query(ctx, `
			WITH principal AS (SELECT $1::text AS id, $2::text AS tenant_id)
			SELECT d.id, d.title, d.size_bytes, d.trashed_at
			FROM (
				SELECT document.id, document.tenant_id, document.title,
				       `+trashDocumentSizeBytesExprSQL+` AS size_bytes,
				       COALESCE(document.trashed_at, document.updated_at) AS trashed_at
				FROM documents document
				CROSS JOIN principal
				WHERE document.tenant_id=principal.tenant_id
				  AND document.status='trashed' AND document.purged_at IS NULL
				  AND `+effectiveDocumentOwnerSQL+`
			) d
			WHERE `+documentPurgeEligiblePredicateSQL+`
			ORDER BY d.trashed_at DESC, d.id DESC
			LIMIT 10
		`, actorID, tenantID)
		if err != nil {
			return PurgeTrashPlan{}, err
		}
		defer sampleRows.Close()
		for sampleRows.Next() {
			var t PurgeTrashPlanTarget
			if err := sampleRows.Scan(&t.DocumentID, &t.Title, &t.SizeBytes, &t.TrashedAt); err != nil {
				return PurgeTrashPlan{}, err
			}
			t.TrashedAt = t.TrashedAt.UTC().Truncate(time.Microsecond)
			t.Eligible = true
			plan.Targets = append(plan.Targets, t)
		}
		if err := sampleRows.Err(); err != nil {
			return PurgeTrashPlan{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return PurgeTrashPlan{}, err
		}
		return plan, nil
	}

	rows, err := tx.Query(ctx, `
		WITH principal AS (SELECT $1::text AS id, $2::text AS tenant_id)
		SELECT d.id, d.title, d.size_bytes, d.trashed_at, (`+documentPurgeEligiblePredicateSQL+`) AS eligible
		FROM (
			SELECT document.id, document.tenant_id, document.title,
			       `+trashDocumentSizeBytesExprSQL+` AS size_bytes,
			       COALESCE(document.trashed_at, document.updated_at) AS trashed_at
			FROM documents document
			CROSS JOIN principal
			WHERE document.tenant_id=principal.tenant_id
			  AND document.id=ANY($3::text[])
			  AND document.status='trashed' AND document.purged_at IS NULL
			  AND `+effectiveDocumentOwnerSQL+`
			ORDER BY document.id ASC
		) d
	`, actorID, tenantID, sortedIDs)
	if err != nil {
		return PurgeTrashPlan{}, err
	}
	defer rows.Close()

	plan := PurgeTrashPlan{
		PurgeAll: false,
		Targets:  make([]PurgeTrashPlanTarget, 0, len(sortedIDs)),
	}
	snapshotEntries := make([]trashSnapshotEntry, 0, len(sortedIDs))
	eligibleIDs := make([]string, 0, len(sortedIDs))
	for rows.Next() {
		var t PurgeTrashPlanTarget
		if err := rows.Scan(&t.DocumentID, &t.Title, &t.SizeBytes, &t.TrashedAt, &t.Eligible); err != nil {
			return PurgeTrashPlan{}, err
		}
		t.TrashedAt = t.TrashedAt.UTC().Truncate(time.Microsecond)
		plan.Targets = append(plan.Targets, t)
		plan.LogicalBytes += t.SizeBytes
		snapshotEntries = append(snapshotEntries, trashSnapshotEntry{ID: t.DocumentID, TrashedAt: t.TrashedAt})
		if t.Eligible {
			plan.EligibleCount++
			eligibleIDs = append(eligibleIDs, t.DocumentID)
		} else {
			plan.ProtectedCount++
		}
	}
	if err := rows.Err(); err != nil {
		return PurgeTrashPlan{}, err
	}
	plan.TotalMatched = len(plan.Targets)
	plan.MissingCount = len(sortedIDs) - len(plan.Targets)
	plan.EligibleDigest = ComputePurgeEligibleDigest(eligibleIDs)
	plan.StateVersion = computeSelectivePurgeStateVersion(snapshotEntries, plan.EligibleDigest)

	if len(eligibleIDs) > 0 {
		reclaimable, err := querySelectiveTrashReclaimableBytesTx(ctx, tx, tenantID, eligibleIDs)
		if err != nil {
			return PurgeTrashPlan{}, err
		}
		plan.ReclaimableBytes = reclaimable
	}
	if err := tx.Commit(ctx); err != nil {
		return PurgeTrashPlan{}, err
	}
	return plan, nil
}

func querySelectiveTrashReclaimableBytesTx(ctx context.Context, tx pgx.Tx, tenantID string, eligibleIDs []string) (int64, error) {
	var bytes int64
	err := tx.QueryRow(ctx, `
		WITH reclaimable_docs AS (
			SELECT unnest($2::text[]) AS id, $1::text AS tenant_id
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
		SELECT COALESCE((SELECT SUM(size_bytes)::bigint FROM reclaimable_objects), 0)
		     + COALESCE((SELECT SUM(octet_length(b.state)::bigint)
		                 FROM document_bodies b
		                 JOIN reclaimable_docs td ON td.id=b.document_id), 0)
	`, tenantID, eligibleIDs).Scan(&bytes)
	if err != nil {
		return 0, err
	}
	return bytes, nil
}

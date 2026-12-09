package wikisync

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ErrStoreUnavailable reports that the backing PostgreSQL pool is unavailable.
var ErrStoreUnavailable = errors.New("wiki garden snapshot store unavailable")

// PublishApprovalWrite updates a single page's explicit publish_approved flag.
type PublishApprovalWrite struct {
	PageKey         string
	PublishApproved bool
}

// SnapshotRecord represents an immutable Public Garden snapshot header.
type SnapshotRecord struct {
	ID             string
	TenantID       string
	OwnerActorID   string
	Title          string
	Description    string
	WikiRevisionID string
	PageCount      int
	GuideEnabled   bool
	RevokedAt      *time.Time
	CreatedAt      time.Time
}

// SnapshotPageRecord represents one frozen sanitized page inside a snapshot.
type SnapshotPageRecord struct {
	SnapshotID        string
	PageKey           string
	Slug              string
	Title             string
	Collection        string
	SanitizedMarkdown string
	RedactionSummary  []byte
	SHA256            string
}

// CreateSnapshotRecord contains all inputs required to freeze a snapshot atomically.
type CreateSnapshotRecord struct {
	ID             string
	TenantID       string
	OwnerActorID   string
	TokenHash      []byte
	Title          string
	Description    string
	WikiRevisionID string
	GuideEnabled   bool
	Pages          []SnapshotPageRecord
}

// SnapshotStore persists explicit publish approvals and immutable Public Garden
// snapshots with their frozen sanitized pages.
type SnapshotStore interface {
	ListPublishApprovedPageKeys(ctx context.Context, tenantID, ownerActorID string) (map[string]bool, error)
	SetPublishApprovals(ctx context.Context, tenantID, ownerActorID string, updates []PublishApprovalWrite) error
	CreateSnapshot(ctx context.Context, input CreateSnapshotRecord) (SnapshotRecord, error)
	ListSnapshots(ctx context.Context, tenantID, ownerActorID string) ([]SnapshotRecord, error)
	RevokeSnapshot(ctx context.Context, tenantID, ownerActorID, snapshotID string) error
	GetActiveSnapshotByTokenHash(ctx context.Context, tokenHash []byte) (SnapshotRecord, []SnapshotPageRecord, error)
}

// PostgresSnapshotStore implements SnapshotStore on PostgreSQL.
type PostgresSnapshotStore struct {
	pool *pgxpool.Pool
}

// NewPostgresSnapshotStore creates a PostgreSQL-backed Public Garden snapshot store.
func NewPostgresSnapshotStore(pool *pgxpool.Pool) *PostgresSnapshotStore {
	return &PostgresSnapshotStore{pool: pool}
}

// ListPublishApprovedPageKeys returns the normalized page keys explicitly
// approved by the owner for Public Garden publication.
func (s *PostgresSnapshotStore) ListPublishApprovedPageKeys(ctx context.Context, tenantID, ownerActorID string) (map[string]bool, error) {
	if s == nil || s.pool == nil {
		return nil, ErrStoreUnavailable
	}
	rows, err := store.New(s.pool).ListWikiPublishApprovedPages(ctx, store.ListWikiPublishApprovedPagesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(rows))
	for _, row := range rows {
		if row.PublishApproved {
			out[NormalizeGardenPageLookupKey(row.PageKey)] = true
		}
	}
	return out, nil
}

// SetPublishApprovals atomically upserts owner publish_approved flags for the
// requested page keys.
func (s *PostgresSnapshotStore) SetPublishApprovals(ctx context.Context, tenantID, ownerActorID string, updates []PublishApprovalWrite) error {
	if s == nil || s.pool == nil {
		return ErrStoreUnavailable
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := store.New(tx)
	for _, u := range updates {
		if _, err := q.UpsertWikiPagePublishApproval(ctx, store.UpsertWikiPagePublishApprovalParams{
			TenantID:        tenantID,
			OwnerActorID:    ownerActorID,
			PageKey:         u.PageKey,
			PublishApproved: u.PublishApproved,
		}); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// CreateSnapshot atomically inserts an immutable Public Garden snapshot header
// together with all frozen sanitized pages.
func (s *PostgresSnapshotStore) CreateSnapshot(ctx context.Context, input CreateSnapshotRecord) (SnapshotRecord, error) {
	if s == nil || s.pool == nil {
		return SnapshotRecord{}, ErrStoreUnavailable
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return SnapshotRecord{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := store.New(tx)
	row, err := q.CreateWikiGardenSnapshot(ctx, store.CreateWikiGardenSnapshotParams{
		ID:             input.ID,
		TenantID:       input.TenantID,
		OwnerActorID:   input.OwnerActorID,
		TokenHash:      input.TokenHash,
		Title:          input.Title,
		Description:    input.Description,
		WikiRevisionID: input.WikiRevisionID,
		PageCount:      int32(len(input.Pages)),
		GuideEnabled:   input.GuideEnabled,
	})
	if err != nil {
		return SnapshotRecord{}, err
	}
	for _, p := range input.Pages {
		summary := p.RedactionSummary
		if len(summary) == 0 {
			summary = []byte("[]")
		}
		if err := q.InsertWikiGardenSnapshotPage(ctx, store.InsertWikiGardenSnapshotPageParams{
			SnapshotID:        input.ID,
			PageKey:           p.PageKey,
			Slug:              p.Slug,
			Title:             p.Title,
			Collection:        p.Collection,
			SanitizedMarkdown: p.SanitizedMarkdown,
			RedactionSummary:  summary,
			Sha256:            p.SHA256,
		}); err != nil {
			return SnapshotRecord{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return SnapshotRecord{}, err
	}
	return snapshotFromRow(row.ID, row.TenantID, row.OwnerActorID, row.Title, row.Description, row.WikiRevisionID, int(row.PageCount), row.GuideEnabled, row.RevokedAt, row.CreatedAt), nil
}

// ListSnapshots lists Public Garden snapshots owned by the given actor.
func (s *PostgresSnapshotStore) ListSnapshots(ctx context.Context, tenantID, ownerActorID string) ([]SnapshotRecord, error) {
	if s == nil || s.pool == nil {
		return nil, ErrStoreUnavailable
	}
	rows, err := store.New(s.pool).ListWikiGardenSnapshots(ctx, store.ListWikiGardenSnapshotsParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, err
	}
	out := make([]SnapshotRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, snapshotFromRow(row.ID, row.TenantID, row.OwnerActorID, row.Title, row.Description, row.WikiRevisionID, int(row.PageCount), row.GuideEnabled, row.RevokedAt, row.CreatedAt))
	}
	return out, nil
}

// RevokeSnapshot marks the owner's snapshot as revoked, invalidating public access.
func (s *PostgresSnapshotStore) RevokeSnapshot(ctx context.Context, tenantID, ownerActorID, snapshotID string) error {
	if s == nil || s.pool == nil {
		return ErrStoreUnavailable
	}
	n, err := store.New(s.pool).RevokeWikiGardenSnapshot(ctx, store.RevokeWikiGardenSnapshotParams{
		ID:           snapshotID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return err
	}
	if n == 0 {
		return pgx.ErrNoRows
	}
	return nil
}

// GetActiveSnapshotByTokenHash fetches a non-revoked snapshot and all of its
// frozen pages inside a read-only repeatable-read transaction.
func (s *PostgresSnapshotStore) GetActiveSnapshotByTokenHash(ctx context.Context, tokenHash []byte) (SnapshotRecord, []SnapshotPageRecord, error) {
	if s == nil || s.pool == nil {
		return SnapshotRecord{}, nil, ErrStoreUnavailable
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return SnapshotRecord{}, nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := store.New(tx)
	row, err := q.GetActiveWikiGardenSnapshotByTokenHash(ctx, tokenHash)
	if err != nil {
		return SnapshotRecord{}, nil, err
	}
	pageRows, err := q.ListWikiGardenSnapshotPages(ctx, row.ID)
	if err != nil {
		return SnapshotRecord{}, nil, err
	}
	pages := make([]SnapshotPageRecord, 0, len(pageRows))
	for _, p := range pageRows {
		pages = append(pages, SnapshotPageRecord{
			SnapshotID:        p.SnapshotID,
			PageKey:           p.PageKey,
			Slug:              p.Slug,
			Title:             p.Title,
			Collection:        p.Collection,
			SanitizedMarkdown: p.SanitizedMarkdown,
			RedactionSummary:  p.RedactionSummary,
			SHA256:            p.Sha256,
		})
	}
	snap := snapshotFromRow(row.ID, row.TenantID, row.OwnerActorID, row.Title, row.Description, row.WikiRevisionID, int(row.PageCount), row.GuideEnabled, pgtype.Timestamptz{}, row.CreatedAt)
	return snap, pages, nil
}

func snapshotFromRow(
	id, tenantID, ownerActorID, title, description, revID string,
	pageCount int,
	guideEnabled bool,
	revokedAt, createdAt pgtype.Timestamptz,
) SnapshotRecord {
	var revoked *time.Time
	if revokedAt.Valid {
		t := revokedAt.Time.UTC()
		revoked = &t
	}
	return SnapshotRecord{
		ID:             id,
		TenantID:       tenantID,
		OwnerActorID:   ownerActorID,
		Title:          title,
		Description:    description,
		WikiRevisionID: revID,
		PageCount:      pageCount,
		GuideEnabled:   guideEnabled,
		RevokedAt:      revoked,
		CreatedAt:      createdAt.Time.UTC(),
	}
}

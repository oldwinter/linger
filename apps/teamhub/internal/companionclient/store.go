package companionclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const companionStateTableName = "companion_client_state"

// Repository abstracts PostgreSQL persistence for Companion client state,
// sync conflicts, local protection snapshots, and Public Garden deployments.
type Repository interface {
	GetClientState(ctx context.Context, tenantID, accountID string) (ClientState, bool, error)
	UpsertClientState(ctx context.Context, state ClientState) (ClientState, error)
	ListEnabledRelays(ctx context.Context) ([]RelayNodeSpec, error)
	ListAutoSyncTargets(ctx context.Context) ([]SyncTarget, error)
	HasAnyAirGapped(ctx context.Context) (bool, error)

	CreateConflict(ctx context.Context, record SyncConflictRecord) (SyncConflictRecord, error)
	ListConflicts(ctx context.Context, tenantID, accountID string, openOnly bool) ([]SyncConflictRecord, error)
	GetConflict(ctx context.Context, id, tenantID, accountID string) (SyncConflictRecord, bool, error)
	ResolveConflict(ctx context.Context, id, tenantID, accountID, status string) (SyncConflictRecord, error)
	CountOpenConflicts(ctx context.Context, tenantID, accountID string) (int, error)

	CreateLocalSnapshot(ctx context.Context, record LocalSnapshotRecord) (LocalSnapshotRecord, error)
	ListLocalSnapshots(ctx context.Context, tenantID, accountID string) ([]LocalSnapshotRecord, error)
	GetLocalSnapshot(ctx context.Context, id, tenantID, accountID string) (LocalSnapshotRecord, bool, error)

	UpsertGardenDeployment(ctx context.Context, record GardenDeploymentRecord) (GardenDeploymentRecord, error)
	ListGardenDeployments(ctx context.Context, tenantID, accountID string) ([]GardenDeploymentRecord, error)
	GetGardenDeployment(ctx context.Context, tenantID, accountID, slug string) (GardenDeploymentRecord, bool, error)
	MarkGardenUnpublished(ctx context.Context, tenantID, accountID, slug string) (GardenDeploymentRecord, error)
	UpdateGardenCustomDomain(ctx context.Context, tenantID, accountID, slug, domain, status, verificationToken string) (GardenDeploymentRecord, error)
}

// PostgresRepository implements Repository using sqlc-generated store queries.
type PostgresRepository struct {
	queries *store.Queries
}

// NewPostgresRepository creates a PostgreSQL-backed Repository from pool.
func NewPostgresRepository(pool *pgxpool.Pool) *PostgresRepository {
	if pool == nil {
		return &PostgresRepository{}
	}
	return &PostgresRepository{queries: store.New(pool)}
}

func (r *PostgresRepository) ready() error {
	if r == nil || r.queries == nil {
		return errors.New("companion repository database pool is not configured")
	}
	return nil
}

// GetClientState loads the persisted companion_client_state row if present.
func (r *PostgresRepository) GetClientState(ctx context.Context, tenantID, accountID string) (ClientState, bool, error) {
	if err := r.ready(); err != nil {
		return ClientState{}, false, err
	}
	row, err := r.queries.GetCompanionClientState(ctx, store.GetCompanionClientStateParams{
		TenantID:  tenantID,
		AccountID: accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ClientState{}, false, nil
	}
	if err != nil {
		return ClientState{}, false, err
	}
	return clientStateFromRow(row), true, nil
}

// UpsertClientState saves companion_client_state and returns the persisted row.
func (r *PostgresRepository) UpsertClientState(ctx context.Context, state ClientState) (ClientState, error) {
	if err := r.ready(); err != nil {
		return ClientState{}, err
	}
	pinsJSON, err := json.Marshal(nonNilStrings(state.RelaySPKIPins))
	if err != nil {
		return ClientState{}, fmt.Errorf("marshal relay_spki_pins: %w", err)
	}
	clock := state.VectorClock
	if clock == nil {
		clock = map[string]int64{}
	}
	clockJSON, err := json.Marshal(clock)
	if err != nil {
		return ClientState{}, fmt.Errorf("marshal vector_clock: %w", err)
	}
	var lastSynced pgtype.Timestamptz
	if state.LastSyncedAt != nil && !state.LastSyncedAt.IsZero() {
		lastSynced = pgtype.Timestamptz{Time: state.LastSyncedAt.UTC(), Valid: true}
	}
	row, err := r.queries.UpsertCompanionClientState(ctx, store.UpsertCompanionClientStateParams{
		TenantID:                   state.TenantID,
		AccountID:                  state.AccountID,
		EndpointUrl:                state.EndpointURL,
		Mode:                       state.Mode,
		VaultID:                    state.VaultID,
		DeviceID:                   state.DeviceID,
		DeviceName:                 state.DeviceName,
		SyncEnabled:                state.SyncEnabled,
		RelayEnabled:               state.RelayEnabled,
		AirGapped:                  state.AirGapped,
		AuthTokenSealed:            state.AuthTokenSealed,
		MasterKeySealed:            state.MasterKeySealed,
		RecoverySalt:               state.RecoverySalt,
		RecoveryWrappedMasterKey:   state.RecoveryWrappedMasterKey,
		RecoveryVerifyTag:          state.RecoveryVerifyTag,
		EntitlementTokenSealed:     state.EntitlementTokenSealed,
		CustomEntitlementPublicKey: state.CustomEntitlementPublicKey,
		RelayUrl:                   state.RelayURL,
		RelayStaticPublicKey:       state.RelayStaticPublicKey,
		RelaySpkiPins:              pinsJSON,
		LastHeadCommitID:           state.LastHeadCommitID,
		LastServerSeq:              state.LastServerSeq,
		VectorClock:                clockJSON,
		LastSyncedAt:               lastSynced,
		LastSyncError:              state.LastSyncError,
	})
	if err != nil {
		return ClientState{}, err
	}
	return clientStateFromRow(row), nil
}

// ListEnabledRelays returns all enabled non-air-gapped Companion Relay nodes.
func (r *PostgresRepository) ListEnabledRelays(ctx context.Context) ([]RelayNodeSpec, error) {
	if err := r.ready(); err != nil {
		return nil, err
	}
	rows, err := r.queries.ListEnabledCompanionRelays(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]RelayNodeSpec, 0, len(rows))
	for _, row := range rows {
		var pins []string
		_ = json.Unmarshal(row.RelaySpkiPins, &pins)
		out = append(out, RelayNodeSpec{
			TenantID:        row.TenantID,
			AccountID:       row.AccountID,
			URL:             row.RelayUrl,
			StaticPublicKey: row.RelayStaticPublicKey,
			SPKIPins:        nonNilStrings(pins),
		})
	}
	return out, nil
}

// HasAnyAirGapped reports whether any persisted state has Air-Gapped enabled.
func (r *PostgresRepository) HasAnyAirGapped(ctx context.Context) (bool, error) {
	if err := r.ready(); err != nil {
		return false, err
	}
	return r.queries.HasAnyCompanionAirGapped(ctx)
}

// ListAutoSyncTargets returns all tenant/account pairs eligible for background auto-sync.
func (r *PostgresRepository) ListAutoSyncTargets(ctx context.Context) ([]SyncTarget, error) {
	if err := r.ready(); err != nil {
		return nil, err
	}
	rows, err := r.queries.ListAutoSyncCompanionStates(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]SyncTarget, 0, len(rows))
	for _, row := range rows {
		out = append(out, SyncTarget{
			TenantID:  row.TenantID,
			AccountID: row.AccountID,
		})
	}
	return out, nil
}

// CreateConflict inserts a new open lossless sync conflict record.
func (r *PostgresRepository) CreateConflict(ctx context.Context, record SyncConflictRecord) (SyncConflictRecord, error) {
	if err := r.ready(); err != nil {
		return SyncConflictRecord{}, err
	}
	row, err := r.queries.CreateCompanionSyncConflict(ctx, store.CreateCompanionSyncConflictParams{
		ID:             record.ID,
		TenantID:       record.TenantID,
		AccountID:      record.AccountID,
		SourcePath:     record.SourcePath,
		ConflictPath:   record.ConflictPath,
		LocalCommitID:  record.LocalCommitID,
		RemoteCommitID: record.RemoteCommitID,
		RemoteDeviceID: record.RemoteDeviceID,
		LocalContent:   record.LocalContent,
		RemoteContent:  record.RemoteContent,
	})
	if err != nil {
		return SyncConflictRecord{}, err
	}
	return conflictFromRow(row), nil
}

// ListConflicts lists open or all sync conflicts for the caller.
func (r *PostgresRepository) ListConflicts(ctx context.Context, tenantID, accountID string, openOnly bool) ([]SyncConflictRecord, error) {
	if err := r.ready(); err != nil {
		return nil, err
	}
	var (
		rows []store.CompanionSyncConflict
		err  error
	)
	if openOnly {
		rows, err = r.queries.ListOpenCompanionSyncConflicts(ctx, store.ListOpenCompanionSyncConflictsParams{
			TenantID:  tenantID,
			AccountID: accountID,
		})
	} else {
		rows, err = r.queries.ListAllCompanionSyncConflicts(ctx, store.ListAllCompanionSyncConflictsParams{
			TenantID:  tenantID,
			AccountID: accountID,
		})
	}
	if err != nil {
		return nil, err
	}
	out := make([]SyncConflictRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, conflictFromRow(row))
	}
	return out, nil
}

// GetConflict fetches one sync conflict scoped to tenantID and accountID.
func (r *PostgresRepository) GetConflict(ctx context.Context, id, tenantID, accountID string) (SyncConflictRecord, bool, error) {
	if err := r.ready(); err != nil {
		return SyncConflictRecord{}, false, err
	}
	row, err := r.queries.GetCompanionSyncConflict(ctx, store.GetCompanionSyncConflictParams{
		ID:        id,
		TenantID:  tenantID,
		AccountID: accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return SyncConflictRecord{}, false, nil
	}
	if err != nil {
		return SyncConflictRecord{}, false, err
	}
	return conflictFromRow(row), true, nil
}

// ResolveConflict marks one conflict resolved with the given status.
func (r *PostgresRepository) ResolveConflict(ctx context.Context, id, tenantID, accountID, status string) (SyncConflictRecord, error) {
	if err := r.ready(); err != nil {
		return SyncConflictRecord{}, err
	}
	row, err := r.queries.ResolveCompanionSyncConflict(ctx, store.ResolveCompanionSyncConflictParams{
		ID:        id,
		TenantID:  tenantID,
		AccountID: accountID,
		Status:    status,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return SyncConflictRecord{}, ErrConflictNotFound
	}
	if err != nil {
		return SyncConflictRecord{}, err
	}
	return conflictFromRow(row), nil
}

// CountOpenConflicts returns the number of unresolved conflicts for the caller.
func (r *PostgresRepository) CountOpenConflicts(ctx context.Context, tenantID, accountID string) (int, error) {
	if err := r.ready(); err != nil {
		return 0, err
	}
	n, err := r.queries.CountOpenCompanionSyncConflicts(ctx, store.CountOpenCompanionSyncConflictsParams{
		TenantID:  tenantID,
		AccountID: accountID,
	})
	return int(n), err
}

// CreateLocalSnapshot inserts a compressed local recovery snapshot.
func (r *PostgresRepository) CreateLocalSnapshot(ctx context.Context, record LocalSnapshotRecord) (LocalSnapshotRecord, error) {
	if err := r.ready(); err != nil {
		return LocalSnapshotRecord{}, err
	}
	manifest := record.ManifestJSON
	if len(manifest) == 0 {
		manifest = []byte("{}")
	}
	row, err := r.queries.CreateCompanionLocalSnapshot(ctx, store.CreateCompanionLocalSnapshotParams{
		ID:             record.ID,
		TenantID:       record.TenantID,
		AccountID:      record.AccountID,
		Kind:           record.Kind,
		SourceCommitID: record.SourceCommitID,
		TargetCommitID: record.TargetCommitID,
		Summary:        record.Summary,
		FileCount:      int32(record.FileCount),
		TotalBytes:     record.TotalBytes,
		ManifestJson:   manifest,
		PayloadZstd:    record.PayloadZstd,
	})
	if err != nil {
		return LocalSnapshotRecord{}, err
	}
	return LocalSnapshotRecord{
		ID:             row.ID,
		TenantID:       row.TenantID,
		AccountID:      row.AccountID,
		Kind:           row.Kind,
		SourceCommitID: row.SourceCommitID,
		TargetCommitID: row.TargetCommitID,
		Summary:        row.Summary,
		FileCount:      int(row.FileCount),
		TotalBytes:     row.TotalBytes,
		ManifestJSON:   row.ManifestJson,
		CreatedAt:      row.CreatedAt.Time.UTC(),
	}, nil
}

// ListLocalSnapshots lists local snapshot metadata newest-first.
func (r *PostgresRepository) ListLocalSnapshots(ctx context.Context, tenantID, accountID string) ([]LocalSnapshotRecord, error) {
	if err := r.ready(); err != nil {
		return nil, err
	}
	rows, err := r.queries.ListCompanionLocalSnapshots(ctx, store.ListCompanionLocalSnapshotsParams{
		TenantID:  tenantID,
		AccountID: accountID,
	})
	if err != nil {
		return nil, err
	}
	out := make([]LocalSnapshotRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, LocalSnapshotRecord{
			ID:             row.ID,
			TenantID:       row.TenantID,
			AccountID:      row.AccountID,
			Kind:           row.Kind,
			SourceCommitID: row.SourceCommitID,
			TargetCommitID: row.TargetCommitID,
			Summary:        row.Summary,
			FileCount:      int(row.FileCount),
			TotalBytes:     row.TotalBytes,
			ManifestJSON:   row.ManifestJson,
			CreatedAt:      row.CreatedAt.Time.UTC(),
		})
	}
	return out, nil
}

// GetLocalSnapshot fetches one local snapshot including its compressed payload.
func (r *PostgresRepository) GetLocalSnapshot(ctx context.Context, id, tenantID, accountID string) (LocalSnapshotRecord, bool, error) {
	if err := r.ready(); err != nil {
		return LocalSnapshotRecord{}, false, err
	}
	row, err := r.queries.GetCompanionLocalSnapshot(ctx, store.GetCompanionLocalSnapshotParams{
		ID:        id,
		TenantID:  tenantID,
		AccountID: accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return LocalSnapshotRecord{}, false, nil
	}
	if err != nil {
		return LocalSnapshotRecord{}, false, err
	}
	return LocalSnapshotRecord{
		ID:             row.ID,
		TenantID:       row.TenantID,
		AccountID:      row.AccountID,
		Kind:           row.Kind,
		SourceCommitID: row.SourceCommitID,
		TargetCommitID: row.TargetCommitID,
		Summary:        row.Summary,
		FileCount:      int(row.FileCount),
		TotalBytes:     row.TotalBytes,
		ManifestJSON:   row.ManifestJson,
		PayloadZstd:    row.PayloadZstd,
		CreatedAt:      row.CreatedAt.Time.UTC(),
	}, true, nil
}

// UpsertGardenDeployment records a published Public Garden deployment.
func (r *PostgresRepository) UpsertGardenDeployment(ctx context.Context, record GardenDeploymentRecord) (GardenDeploymentRecord, error) {
	if err := r.ready(); err != nil {
		return GardenDeploymentRecord{}, err
	}
	domainStatus := record.CustomDomainStatus
	if domainStatus == "" {
		domainStatus = "none"
	}
	row, err := r.queries.UpsertCompanionGardenDeployment(ctx, store.UpsertCompanionGardenDeploymentParams{
		Slug:               record.Slug,
		TenantID:           record.TenantID,
		AccountID:          record.AccountID,
		Title:              record.Title,
		PublicUrl:          record.PublicURL,
		CustomDomain:       record.CustomDomain,
		CustomDomainStatus: domainStatus,
		VerificationToken:  record.VerificationToken,
		PageCount:          int32(record.PageCount),
		BundleSha256:       record.BundleSHA256,
	})
	if err != nil {
		return GardenDeploymentRecord{}, err
	}
	return gardenFromRow(row), nil
}

// ListGardenDeployments lists Public Garden deployments for the caller.
func (r *PostgresRepository) ListGardenDeployments(ctx context.Context, tenantID, accountID string) ([]GardenDeploymentRecord, error) {
	if err := r.ready(); err != nil {
		return nil, err
	}
	rows, err := r.queries.ListCompanionGardenDeployments(ctx, store.ListCompanionGardenDeploymentsParams{
		TenantID:  tenantID,
		AccountID: accountID,
	})
	if err != nil {
		return nil, err
	}
	out := make([]GardenDeploymentRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, gardenFromRow(row))
	}
	return out, nil
}

// GetGardenDeployment loads a single Public Garden deployment by slug.
func (r *PostgresRepository) GetGardenDeployment(ctx context.Context, tenantID, accountID, slug string) (GardenDeploymentRecord, bool, error) {
	if err := r.ready(); err != nil {
		return GardenDeploymentRecord{}, false, err
	}
	row, err := r.queries.GetCompanionGardenDeployment(ctx, store.GetCompanionGardenDeploymentParams{
		TenantID:  tenantID,
		AccountID: accountID,
		Slug:      slug,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return GardenDeploymentRecord{}, false, nil
	}
	if err != nil {
		return GardenDeploymentRecord{}, false, err
	}
	return gardenFromRow(row), true, nil
}

// MarkGardenUnpublished marks a deployment unpublished.
func (r *PostgresRepository) MarkGardenUnpublished(ctx context.Context, tenantID, accountID, slug string) (GardenDeploymentRecord, error) {
	if err := r.ready(); err != nil {
		return GardenDeploymentRecord{}, err
	}
	row, err := r.queries.MarkCompanionGardenUnpublished(ctx, store.MarkCompanionGardenUnpublishedParams{
		TenantID:  tenantID,
		AccountID: accountID,
		Slug:      slug,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return GardenDeploymentRecord{}, ErrGardenNotFound
	}
	if err != nil {
		return GardenDeploymentRecord{}, err
	}
	return gardenFromRow(row), nil
}

// UpdateGardenCustomDomain persists custom domain state on a deployment.
func (r *PostgresRepository) UpdateGardenCustomDomain(ctx context.Context, tenantID, accountID, slug, domain, status, verificationToken string) (GardenDeploymentRecord, error) {
	if err := r.ready(); err != nil {
		return GardenDeploymentRecord{}, err
	}
	row, err := r.queries.UpdateCompanionGardenCustomDomain(ctx, store.UpdateCompanionGardenCustomDomainParams{
		TenantID:           tenantID,
		AccountID:          accountID,
		Slug:               slug,
		CustomDomain:       domain,
		CustomDomainStatus: status,
		VerificationToken:  verificationToken,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return GardenDeploymentRecord{}, ErrGardenNotFound
	}
	if err != nil {
		return GardenDeploymentRecord{}, err
	}
	return gardenFromRow(row), nil
}

func clientStateFromRow(row store.CompanionClientState) ClientState {
	var pins []string
	_ = json.Unmarshal(row.RelaySpkiPins, &pins)
	clock := map[string]int64{}
	_ = json.Unmarshal(row.VectorClock, &clock)
	var lastSynced *time.Time
	if row.LastSyncedAt.Valid {
		t := row.LastSyncedAt.Time.UTC()
		lastSynced = &t
	}
	return ClientState{
		TenantID:                   row.TenantID,
		AccountID:                  row.AccountID,
		EndpointURL:                row.EndpointUrl,
		Mode:                       row.Mode,
		VaultID:                    row.VaultID,
		DeviceID:                   row.DeviceID,
		DeviceName:                 row.DeviceName,
		SyncEnabled:                row.SyncEnabled,
		RelayEnabled:               row.RelayEnabled,
		AirGapped:                  row.AirGapped,
		AuthTokenSealed:            slices.Clone(row.AuthTokenSealed),
		MasterKeySealed:            slices.Clone(row.MasterKeySealed),
		RecoverySalt:               slices.Clone(row.RecoverySalt),
		RecoveryWrappedMasterKey:   slices.Clone(row.RecoveryWrappedMasterKey),
		RecoveryVerifyTag:          row.RecoveryVerifyTag,
		EntitlementTokenSealed:     slices.Clone(row.EntitlementTokenSealed),
		CustomEntitlementPublicKey: row.CustomEntitlementPublicKey,
		RelayURL:                   row.RelayUrl,
		RelayStaticPublicKey:       row.RelayStaticPublicKey,
		RelaySPKIPins:              nonNilStrings(pins),
		LastHeadCommitID:           row.LastHeadCommitID,
		LastServerSeq:              row.LastServerSeq,
		VectorClock:                clock,
		LastSyncedAt:               lastSynced,
		LastSyncError:              row.LastSyncError,
		CreatedAt:                  row.CreatedAt.Time.UTC(),
		UpdatedAt:                  row.UpdatedAt.Time.UTC(),
	}
}

func conflictFromRow(row store.CompanionSyncConflict) SyncConflictRecord {
	var resolved *time.Time
	if row.ResolvedAt.Valid {
		t := row.ResolvedAt.Time.UTC()
		resolved = &t
	}
	return SyncConflictRecord{
		ID:             row.ID,
		TenantID:       row.TenantID,
		AccountID:      row.AccountID,
		SourcePath:     row.SourcePath,
		ConflictPath:   row.ConflictPath,
		LocalCommitID:  row.LocalCommitID,
		RemoteCommitID: row.RemoteCommitID,
		RemoteDeviceID: row.RemoteDeviceID,
		LocalContent:   row.LocalContent,
		RemoteContent:  row.RemoteContent,
		Status:         row.Status,
		ResolvedAt:     resolved,
		CreatedAt:      row.CreatedAt.Time.UTC(),
	}
}

func gardenFromRow(row store.CompanionGardenDeployment) GardenDeploymentRecord {
	return GardenDeploymentRecord{
		Slug:               row.Slug,
		TenantID:           row.TenantID,
		AccountID:          row.AccountID,
		Title:              row.Title,
		PublicURL:          row.PublicUrl,
		CustomDomain:       row.CustomDomain,
		CustomDomainStatus: row.CustomDomainStatus,
		VerificationToken:  row.VerificationToken,
		PageCount:          int(row.PageCount),
		BundleSHA256:       row.BundleSha256,
		Status:             row.Status,
		PublishedAt:        row.PublishedAt.Time.UTC(),
		UpdatedAt:          row.UpdatedAt.Time.UTC(),
	}
}

func sealStateSecret(box *secretbox.Box, tenantID, accountID, field string, plaintext []byte) ([]byte, error) {
	if len(plaintext) == 0 {
		return nil, nil
	}
	if box == nil {
		return nil, ErrSecretStorageUnavailable
	}
	aad, err := secretbox.BuildAAD(companionStateTableName, tenantID, accountID, field)
	if err != nil {
		return nil, err
	}
	return box.SealWithAAD(plaintext, aad)
}

func openStateSecret(box *secretbox.Box, tenantID, accountID, field string, sealed []byte) ([]byte, error) {
	if len(sealed) == 0 {
		return nil, nil
	}
	if box == nil {
		return nil, ErrSecretStorageUnavailable
	}
	aad, err := secretbox.BuildAAD(companionStateTableName, tenantID, accountID, field)
	if err != nil {
		return nil, err
	}
	return box.OpenWithAAD(sealed, aad)
}

func nonNilStrings(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	return slices.Clone(in)
}

// MemoryRepository is a thread-safe in-memory Repository for deterministic unit
// tests without PostgreSQL.
type MemoryRepository struct {
	mu        sync.Mutex
	states    map[string]ClientState
	conflicts map[string]SyncConflictRecord
	snapshots map[string]LocalSnapshotRecord
	gardens   map[string]GardenDeploymentRecord
}

// NewMemoryRepository builds an empty MemoryRepository.
func NewMemoryRepository() *MemoryRepository {
	return &MemoryRepository{
		states:    map[string]ClientState{},
		conflicts: map[string]SyncConflictRecord{},
		snapshots: map[string]LocalSnapshotRecord{},
		gardens:   map[string]GardenDeploymentRecord{},
	}
}

func stateKey(tenantID, accountID string) string { return tenantID + "\x00" + accountID }
func gardenKey(tenantID, accountID, slug string) string {
	return tenantID + "\x00" + accountID + "\x00" + slug
}

func cloneState(s ClientState) ClientState {
	out := s
	out.AuthTokenSealed = slices.Clone(s.AuthTokenSealed)
	out.MasterKeySealed = slices.Clone(s.MasterKeySealed)
	out.RecoverySalt = slices.Clone(s.RecoverySalt)
	out.RecoveryWrappedMasterKey = slices.Clone(s.RecoveryWrappedMasterKey)
	out.EntitlementTokenSealed = slices.Clone(s.EntitlementTokenSealed)
	out.RelaySPKIPins = nonNilStrings(s.RelaySPKIPins)
	out.VectorClock = maps.Clone(s.VectorClock)
	if out.VectorClock == nil {
		out.VectorClock = map[string]int64{}
	}
	if s.LastSyncedAt != nil {
		t := *s.LastSyncedAt
		out.LastSyncedAt = &t
	}
	return out
}

// GetClientState loads state from memory.
func (m *MemoryRepository) GetClientState(_ context.Context, tenantID, accountID string) (ClientState, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.states[stateKey(tenantID, accountID)]
	if !ok {
		return ClientState{}, false, nil
	}
	return cloneState(s), true, nil
}

// UpsertClientState saves state in memory.
func (m *MemoryRepository) UpsertClientState(_ context.Context, state ClientState) (ClientState, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	key := stateKey(state.TenantID, state.AccountID)
	if prev, ok := m.states[key]; ok {
		state.CreatedAt = prev.CreatedAt
	} else if state.CreatedAt.IsZero() {
		state.CreatedAt = now
	}
	state.UpdatedAt = now
	stored := cloneState(state)
	m.states[key] = stored
	return cloneState(stored), nil
}

// ListEnabledRelays lists enabled non-air-gapped Companion Relays in memory.
func (m *MemoryRepository) ListEnabledRelays(_ context.Context) ([]RelayNodeSpec, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []RelayNodeSpec{}
	for _, s := range m.states {
		if s.RelayEnabled && !s.AirGapped && s.RelayURL != "" {
			out = append(out, RelayNodeSpec{
				TenantID:        s.TenantID,
				AccountID:       s.AccountID,
				URL:             s.RelayURL,
				StaticPublicKey: s.RelayStaticPublicKey,
				SPKIPins:        nonNilStrings(s.RelaySPKIPins),
			})
		}
	}
	return out, nil
}

// HasAnyAirGapped reports whether any in-memory state is Air-Gapped.
func (m *MemoryRepository) HasAnyAirGapped(_ context.Context) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.states {
		if s.AirGapped {
			return true, nil
		}
	}
	return false, nil
}

// ListAutoSyncTargets returns all in-memory states eligible for background auto-sync.
func (m *MemoryRepository) ListAutoSyncTargets(_ context.Context) ([]SyncTarget, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []SyncTarget{}
	for _, s := range m.states {
		if s.SyncEnabled &&
			!s.AirGapped &&
			s.Mode != ModeLocalOnly &&
			s.EndpointURL != "" &&
			len(s.AuthTokenSealed) > 0 &&
			len(s.MasterKeySealed) > 0 {
			out = append(out, SyncTarget{
				TenantID:  s.TenantID,
				AccountID: s.AccountID,
			})
		}
	}
	slices.SortFunc(out, func(a, b SyncTarget) int {
		if a.TenantID != b.TenantID {
			if a.TenantID < b.TenantID {
				return -1
			}
			return 1
		}
		if a.AccountID < b.AccountID {
			return -1
		}
		if a.AccountID > b.AccountID {
			return 1
		}
		return 0
	})
	return out, nil
}

// CreateConflict stores a conflict record in memory.
func (m *MemoryRepository) CreateConflict(_ context.Context, record SyncConflictRecord) (SyncConflictRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if record.Status == "" {
		record.Status = ConflictStatusOpen
	}
	if record.CreatedAt.IsZero() {
		record.CreatedAt = time.Now().UTC()
	}
	m.conflicts[record.ID] = record
	return record, nil
}

// ListConflicts lists open or all conflicts for the caller in memory.
func (m *MemoryRepository) ListConflicts(_ context.Context, tenantID, accountID string, openOnly bool) ([]SyncConflictRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []SyncConflictRecord{}
	for _, c := range m.conflicts {
		if c.TenantID != tenantID || c.AccountID != accountID {
			continue
		}
		if openOnly && c.Status != ConflictStatusOpen {
			continue
		}
		out = append(out, c)
	}
	slices.SortFunc(out, func(a, b SyncConflictRecord) int {
		if !a.CreatedAt.Equal(b.CreatedAt) {
			if a.CreatedAt.After(b.CreatedAt) {
				return -1
			}
			return 1
		}
		if a.ID > b.ID {
			return -1
		}
		if a.ID < b.ID {
			return 1
		}
		return 0
	})
	return out, nil
}

// GetConflict fetches one conflict in memory.
func (m *MemoryRepository) GetConflict(_ context.Context, id, tenantID, accountID string) (SyncConflictRecord, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.conflicts[id]
	if !ok || c.TenantID != tenantID || c.AccountID != accountID {
		return SyncConflictRecord{}, false, nil
	}
	return c, true, nil
}

// ResolveConflict updates conflict status in memory.
func (m *MemoryRepository) ResolveConflict(_ context.Context, id, tenantID, accountID, status string) (SyncConflictRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.conflicts[id]
	if !ok || c.TenantID != tenantID || c.AccountID != accountID {
		return SyncConflictRecord{}, ErrConflictNotFound
	}
	now := time.Now().UTC()
	c.Status = status
	c.ResolvedAt = &now
	m.conflicts[id] = c
	return c, nil
}

// CountOpenConflicts counts open conflicts in memory.
func (m *MemoryRepository) CountOpenConflicts(_ context.Context, tenantID, accountID string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, c := range m.conflicts {
		if c.TenantID == tenantID && c.AccountID == accountID && c.Status == ConflictStatusOpen {
			n++
		}
	}
	return n, nil
}

// CreateLocalSnapshot stores a local snapshot in memory.
func (m *MemoryRepository) CreateLocalSnapshot(_ context.Context, record LocalSnapshotRecord) (LocalSnapshotRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if record.CreatedAt.IsZero() {
		record.CreatedAt = time.Now().UTC()
	}
	copied := record
	copied.ManifestJSON = slices.Clone(record.ManifestJSON)
	copied.PayloadZstd = slices.Clone(record.PayloadZstd)
	m.snapshots[record.ID] = copied
	return copied, nil
}

// ListLocalSnapshots lists local snapshots in memory.
func (m *MemoryRepository) ListLocalSnapshots(_ context.Context, tenantID, accountID string) ([]LocalSnapshotRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []LocalSnapshotRecord{}
	for _, s := range m.snapshots {
		if s.TenantID == tenantID && s.AccountID == accountID {
			meta := s
			meta.PayloadZstd = nil
			out = append(out, meta)
		}
	}
	slices.SortFunc(out, func(a, b LocalSnapshotRecord) int {
		if a.CreatedAt.After(b.CreatedAt) {
			return -1
		}
		if a.CreatedAt.Before(b.CreatedAt) {
			return 1
		}
		return 0
	})
	return out, nil
}

// GetLocalSnapshot fetches one local snapshot including payload in memory.
func (m *MemoryRepository) GetLocalSnapshot(_ context.Context, id, tenantID, accountID string) (LocalSnapshotRecord, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.snapshots[id]
	if !ok || s.TenantID != tenantID || s.AccountID != accountID {
		return LocalSnapshotRecord{}, false, nil
	}
	copied := s
	copied.ManifestJSON = slices.Clone(s.ManifestJSON)
	copied.PayloadZstd = slices.Clone(s.PayloadZstd)
	return copied, true, nil
}

// UpsertGardenDeployment saves a garden deployment in memory.
func (m *MemoryRepository) UpsertGardenDeployment(_ context.Context, record GardenDeploymentRecord) (GardenDeploymentRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	key := gardenKey(record.TenantID, record.AccountID, record.Slug)
	if prev, ok := m.gardens[key]; ok {
		if record.CustomDomain == "" {
			record.CustomDomain = prev.CustomDomain
			record.CustomDomainStatus = prev.CustomDomainStatus
			record.VerificationToken = prev.VerificationToken
		}
	}
	if record.CustomDomainStatus == "" {
		record.CustomDomainStatus = "none"
	}
	record.Status = "published"
	record.PublishedAt = now
	record.UpdatedAt = now
	m.gardens[key] = record
	return record, nil
}

// ListGardenDeployments lists garden deployments in memory.
func (m *MemoryRepository) ListGardenDeployments(_ context.Context, tenantID, accountID string) ([]GardenDeploymentRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []GardenDeploymentRecord{}
	for _, g := range m.gardens {
		if g.TenantID == tenantID && g.AccountID == accountID {
			out = append(out, g)
		}
	}
	slices.SortFunc(out, func(a, b GardenDeploymentRecord) int {
		if a.Slug < b.Slug {
			return -1
		}
		if a.Slug > b.Slug {
			return 1
		}
		return 0
	})
	return out, nil
}

// GetGardenDeployment gets one garden deployment in memory.
func (m *MemoryRepository) GetGardenDeployment(_ context.Context, tenantID, accountID, slug string) (GardenDeploymentRecord, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	g, ok := m.gardens[gardenKey(tenantID, accountID, slug)]
	return g, ok, nil
}

// MarkGardenUnpublished marks a garden deployment unpublished in memory.
func (m *MemoryRepository) MarkGardenUnpublished(_ context.Context, tenantID, accountID, slug string) (GardenDeploymentRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := gardenKey(tenantID, accountID, slug)
	g, ok := m.gardens[key]
	if !ok {
		return GardenDeploymentRecord{}, ErrGardenNotFound
	}
	g.Status = "unpublished"
	g.UpdatedAt = time.Now().UTC()
	m.gardens[key] = g
	return g, nil
}

// UpdateGardenCustomDomain updates custom domain metadata in memory.
func (m *MemoryRepository) UpdateGardenCustomDomain(_ context.Context, tenantID, accountID, slug, domain, status, verificationToken string) (GardenDeploymentRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := gardenKey(tenantID, accountID, slug)
	g, ok := m.gardens[key]
	if !ok {
		return GardenDeploymentRecord{}, ErrGardenNotFound
	}
	g.CustomDomain = domain
	g.CustomDomainStatus = status
	g.VerificationToken = verificationToken
	g.UpdatedAt = time.Now().UTC()
	m.gardens[key] = g
	return g, nil
}

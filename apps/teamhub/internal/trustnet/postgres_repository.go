package trustnet

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

func mapTrustPGError(err error) error {
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "22021", "23514":
			return ErrInvalidInput
		}
	}
	return err
}

// PostgresRepository persists Trusted Person A2A tables in PostgreSQL.
type PostgresRepository struct {
	pool *pgxpool.Pool
}

// NewPostgresRepository returns a Repository backed by pool.
func NewPostgresRepository(pool *pgxpool.Pool) *PostgresRepository {
	return &PostgresRepository{pool: pool}
}

// GetIdentity executes GetIdentity against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) GetIdentity(ctx context.Context, tenantID, accountID string) (LocalIdentity, bool, error) {
	if r == nil || r.pool == nil {
		return LocalIdentity{}, false, ErrNotFound
	}
	var out LocalIdentity
	err := r.pool.QueryRow(ctx,
		`SELECT tenant_id, account_id, host_id, public_key_b64, private_key_sealed,
		        display_name, require_owner_approval, created_at, updated_at
		 FROM public.trust_local_identities
		 WHERE tenant_id = $1 AND account_id = $2`,
		tenantID, accountID,
	).Scan(
		&out.TenantID, &out.AccountID, &out.HostID, &out.PublicKeyB64, &out.PrivateKeySealed,
		&out.DisplayName, &out.RequireOwnerApproval, &out.CreatedAt, &out.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return LocalIdentity{}, false, nil
	}
	if err != nil {
		return LocalIdentity{}, false, mapTrustPGError(err)
	}
	return out, true, nil
}

// SaveIdentity executes SaveIdentity against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) SaveIdentity(ctx context.Context, id LocalIdentity) error {
	_, err := r.pool.Exec(ctx,
		`INSERT INTO public.trust_local_identities (
			tenant_id, account_id, host_id, public_key_b64, private_key_sealed,
			display_name, require_owner_approval, created_at, updated_at
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
		ON CONFLICT (tenant_id, account_id) DO UPDATE SET
			display_name = EXCLUDED.display_name,
			require_owner_approval = EXCLUDED.require_owner_approval,
			updated_at = EXCLUDED.updated_at`,
		id.TenantID, id.AccountID, id.HostID, id.PublicKeyB64, id.PrivateKeySealed,
		id.DisplayName, id.RequireOwnerApproval, id.CreatedAt, id.UpdatedAt,
	)
	return mapTrustPGError(err)
}

// CreateInvite executes CreateInvite against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) CreateInvite(ctx context.Context, inv InviteRecord) error {
	_, err := r.pool.Exec(ctx,
		`INSERT INTO public.trust_peer_invites (
			id, tenant_id, account_id, invite_code_hash, label, relay_url,
			creator_host_id, creator_public_key_b64, status, claimed_by_peer_id,
			expires_at, created_at, updated_at
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
		inv.ID, inv.TenantID, inv.AccountID, inv.InviteCodeHash, inv.Label, inv.RelayURL,
		inv.CreatorHostID, inv.CreatorPublicKeyB64, inv.Status, nullableString(inv.ClaimedByPeerID),
		inv.ExpiresAt, inv.CreatedAt, inv.UpdatedAt,
	)
	return mapTrustPGError(err)
}

// GetInvite executes GetInvite against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) GetInvite(ctx context.Context, tenantID, accountID, inviteID string) (InviteRecord, bool, error) {
	var (
		out     InviteRecord
		claimed *string
	)
	err := r.pool.QueryRow(ctx,
		`SELECT id, tenant_id, account_id, invite_code_hash, label, relay_url,
		        creator_host_id, creator_public_key_b64, status, claimed_by_peer_id,
		        expires_at, created_at, updated_at
		 FROM public.trust_peer_invites
		 WHERE id = $1 AND tenant_id = $2 AND account_id = $3`,
		inviteID, tenantID, accountID,
	).Scan(
		&out.ID, &out.TenantID, &out.AccountID, &out.InviteCodeHash, &out.Label, &out.RelayURL,
		&out.CreatorHostID, &out.CreatorPublicKeyB64, &out.Status, &claimed,
		&out.ExpiresAt, &out.CreatedAt, &out.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return InviteRecord{}, false, nil
	}
	if err != nil {
		return InviteRecord{}, false, mapTrustPGError(err)
	}
	if claimed != nil {
		out.ClaimedByPeerID = *claimed
	}
	return out, true, nil
}

// GetInviteByCodeHash executes GetInviteByCodeHash against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) GetInviteByCodeHash(ctx context.Context, codeHash string) (InviteRecord, bool, error) {
	var (
		out     InviteRecord
		claimed *string
	)
	err := r.pool.QueryRow(ctx,
		`SELECT id, tenant_id, account_id, invite_code_hash, label, relay_url,
		        creator_host_id, creator_public_key_b64, status, claimed_by_peer_id,
		        expires_at, created_at, updated_at
		 FROM public.trust_peer_invites
		 WHERE invite_code_hash = $1`,
		codeHash,
	).Scan(
		&out.ID, &out.TenantID, &out.AccountID, &out.InviteCodeHash, &out.Label, &out.RelayURL,
		&out.CreatorHostID, &out.CreatorPublicKeyB64, &out.Status, &claimed,
		&out.ExpiresAt, &out.CreatedAt, &out.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return InviteRecord{}, false, nil
	}
	if err != nil {
		return InviteRecord{}, false, mapTrustPGError(err)
	}
	if claimed != nil {
		out.ClaimedByPeerID = *claimed
	}
	return out, true, nil
}

// ListInvites executes ListInvites against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) ListInvites(ctx context.Context, tenantID, accountID string) ([]InviteRecord, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT id, tenant_id, account_id, invite_code_hash, label, relay_url,
		        creator_host_id, creator_public_key_b64, status, claimed_by_peer_id,
		        expires_at, created_at, updated_at
		 FROM public.trust_peer_invites
		 WHERE tenant_id = $1 AND account_id = $2
		 ORDER BY created_at DESC, id DESC`,
		tenantID, accountID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []InviteRecord{}
	for rows.Next() {
		var (
			rec     InviteRecord
			claimed *string
		)
		if err := rows.Scan(
			&rec.ID, &rec.TenantID, &rec.AccountID, &rec.InviteCodeHash, &rec.Label, &rec.RelayURL,
			&rec.CreatorHostID, &rec.CreatorPublicKeyB64, &rec.Status, &claimed,
			&rec.ExpiresAt, &rec.CreatedAt, &rec.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if claimed != nil {
			rec.ClaimedByPeerID = *claimed
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// UpdateInvite executes UpdateInvite against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) UpdateInvite(ctx context.Context, inv InviteRecord) error {
	tag, err := r.pool.Exec(ctx,
		`UPDATE public.trust_peer_invites
		 SET status = $1, claimed_by_peer_id = $2, updated_at = $3
		 WHERE id = $4 AND tenant_id = $5 AND account_id = $6`,
		inv.Status, nullableString(inv.ClaimedByPeerID), inv.UpdatedAt,
		inv.ID, inv.TenantID, inv.AccountID,
	)
	if err != nil {
		return mapTrustPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ClaimLocalInviteAtomic atomically claims a pending, unexpired invite via conditional UPDATE.
func (r *PostgresRepository) ClaimLocalInviteAtomic(ctx context.Context, codeHash, claimedByPeerID string, now time.Time) (InviteRecord, error) {
	var (
		out     InviteRecord
		claimed *string
	)
	err := r.pool.QueryRow(ctx,
		`UPDATE public.trust_peer_invites
		 SET status = 'claimed', claimed_by_peer_id = $2, updated_at = $3
		 WHERE invite_code_hash = $1 AND status = 'pending' AND expires_at > $3
		 RETURNING id, tenant_id, account_id, invite_code_hash, label, relay_url,
		           creator_host_id, creator_public_key_b64, status, claimed_by_peer_id,
		           expires_at, created_at, updated_at`,
		codeHash, nullableString(claimedByPeerID), now,
	).Scan(
		&out.ID, &out.TenantID, &out.AccountID, &out.InviteCodeHash, &out.Label, &out.RelayURL,
		&out.CreatorHostID, &out.CreatorPublicKeyB64, &out.Status, &claimed,
		&out.ExpiresAt, &out.CreatedAt, &out.UpdatedAt,
	)
	if err == nil {
		if claimed != nil {
			out.ClaimedByPeerID = *claimed
		}
		return out, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return InviteRecord{}, mapTrustPGError(err)
	}
	existing, found, lookupErr := r.GetInviteByCodeHash(ctx, codeHash)
	if lookupErr != nil {
		return InviteRecord{}, lookupErr
	}
	if !found {
		return InviteRecord{}, ErrNotFound
	}
	switch {
	case existing.Status == InviteStatusRevoked:
		return InviteRecord{}, ErrInviteRevoked
	case existing.Status == InviteStatusClaimed:
		return InviteRecord{}, ErrInviteUsed
	case !existing.ExpiresAt.After(now):
		existing.Status = InviteStatusExpired
		existing.UpdatedAt = now
		_ = r.UpdateInvite(ctx, existing)
		return InviteRecord{}, ErrInviteExpired
	default:
		return InviteRecord{}, ErrInviteUsed
	}
}

// UpsertPeer executes UpsertPeer against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) UpsertPeer(ctx context.Context, peer PeerRecord) error {
	_, err := r.pool.Exec(ctx,
		`INSERT INTO public.trust_peers (
			id, tenant_id, account_id, peer_host_id, peer_public_key_b64, display_name,
			safety_fingerprint, relay_url, status, local_consent, remote_consent,
			require_owner_approval, invite_id, established_at, revoked_at, created_at, updated_at
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
		ON CONFLICT (tenant_id, account_id, peer_host_id) DO UPDATE SET
			peer_public_key_b64 = EXCLUDED.peer_public_key_b64,
			display_name = EXCLUDED.display_name,
			safety_fingerprint = EXCLUDED.safety_fingerprint,
			relay_url = EXCLUDED.relay_url,
			status = EXCLUDED.status,
			local_consent = EXCLUDED.local_consent,
			remote_consent = EXCLUDED.remote_consent,
			require_owner_approval = EXCLUDED.require_owner_approval,
			established_at = EXCLUDED.established_at,
			revoked_at = EXCLUDED.revoked_at,
			updated_at = EXCLUDED.updated_at`,
		peer.ID, peer.TenantID, peer.AccountID, peer.PeerHostID, peer.PeerPublicKeyB64, peer.DisplayName,
		peer.SafetyFingerprint, peer.RelayURL, peer.Status, peer.LocalConsent, peer.RemoteConsent,
		peer.RequireOwnerApproval, nullableString(peer.InviteID), peer.EstablishedAt, peer.RevokedAt,
		peer.CreatedAt, peer.UpdatedAt,
	)
	return err
}

// GetPeer executes GetPeer against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) GetPeer(ctx context.Context, tenantID, accountID, peerID string) (PeerRecord, bool, error) {
	return r.scanPeer(r.pool.QueryRow(ctx,
		`SELECT id, tenant_id, account_id, peer_host_id, peer_public_key_b64, display_name,
		        safety_fingerprint, relay_url, status, local_consent, remote_consent,
		        require_owner_approval, invite_id, established_at, revoked_at, created_at, updated_at
		 FROM public.trust_peers
		 WHERE id = $1 AND tenant_id = $2 AND account_id = $3`,
		peerID, tenantID, accountID,
	))
}

// GetPeerByHostID executes GetPeerByHostID against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) GetPeerByHostID(ctx context.Context, tenantID, accountID, peerHostID string) (PeerRecord, bool, error) {
	return r.scanPeer(r.pool.QueryRow(ctx,
		`SELECT id, tenant_id, account_id, peer_host_id, peer_public_key_b64, display_name,
		        safety_fingerprint, relay_url, status, local_consent, remote_consent,
		        require_owner_approval, invite_id, established_at, revoked_at, created_at, updated_at
		 FROM public.trust_peers
		 WHERE tenant_id = $1 AND account_id = $2 AND peer_host_id = $3`,
		tenantID, accountID, peerHostID,
	))
}

func (r *PostgresRepository) scanPeer(row pgx.Row) (PeerRecord, bool, error) {
	var (
		out      PeerRecord
		inviteID *string
	)
	err := row.Scan(
		&out.ID, &out.TenantID, &out.AccountID, &out.PeerHostID, &out.PeerPublicKeyB64, &out.DisplayName,
		&out.SafetyFingerprint, &out.RelayURL, &out.Status, &out.LocalConsent, &out.RemoteConsent,
		&out.RequireOwnerApproval, &inviteID, &out.EstablishedAt, &out.RevokedAt, &out.CreatedAt, &out.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return PeerRecord{}, false, nil
	}
	if err != nil {
		return PeerRecord{}, false, mapTrustPGError(err)
	}
	if inviteID != nil {
		out.InviteID = *inviteID
	}
	return out, true, nil
}

// ListPeers executes ListPeers against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) ListPeers(ctx context.Context, tenantID, accountID string) ([]PeerRecord, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT id, tenant_id, account_id, peer_host_id, peer_public_key_b64, display_name,
		        safety_fingerprint, relay_url, status, local_consent, remote_consent,
		        require_owner_approval, invite_id, established_at, revoked_at, created_at, updated_at
		 FROM public.trust_peers
		 WHERE tenant_id = $1 AND account_id = $2
		 ORDER BY updated_at DESC, id DESC`,
		tenantID, accountID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PeerRecord{}
	for rows.Next() {
		var (
			rec      PeerRecord
			inviteID *string
		)
		if err := rows.Scan(
			&rec.ID, &rec.TenantID, &rec.AccountID, &rec.PeerHostID, &rec.PeerPublicKeyB64, &rec.DisplayName,
			&rec.SafetyFingerprint, &rec.RelayURL, &rec.Status, &rec.LocalConsent, &rec.RemoteConsent,
			&rec.RequireOwnerApproval, &inviteID, &rec.EstablishedAt, &rec.RevokedAt, &rec.CreatedAt, &rec.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if inviteID != nil {
			rec.InviteID = *inviteID
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// MirrorMutualConsentLocal mirrors an inviter's consent decision onto any local
// counterpart peer record in the same PostgreSQL deployment waiting on remote consent.
func (r *PostgresRepository) MirrorMutualConsentLocal(ctx context.Context, tenantID, approvingAccountID, localHostID, decision string, now time.Time) error {
	switch decision {
	case "approve":
		_, err := r.pool.Exec(ctx,
			`UPDATE public.trust_peers
			 SET remote_consent = $1,
			     status = $2,
			     established_at = $3,
			     updated_at = $3
			 WHERE tenant_id = $4
			   AND account_id <> $5
			   AND peer_host_id = $6
			   AND status = $7
			   AND local_consent = $8`,
			ConsentApproved, PeerStatusActive, now,
			tenantID, approvingAccountID, localHostID, PeerStatusPendingRemoteConsent, ConsentApproved,
		)
		return err
	case "reject":
		_, err := r.pool.Exec(ctx,
			`UPDATE public.trust_peers
			 SET remote_consent = $1,
			     status = $2,
			     revoked_at = $3,
			     updated_at = $3
			 WHERE tenant_id = $4
			   AND account_id <> $5
			   AND peer_host_id = $6
			   AND status = $7`,
			ConsentRejected, PeerStatusRevoked, now,
			tenantID, approvingAccountID, localHostID, PeerStatusPendingRemoteConsent,
		)
		return err
	default:
		return nil
	}
}

// CreateExchange executes CreateExchange against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) CreateExchange(ctx context.Context, ex ExchangeRecord) error {
	_, err := r.pool.Exec(ctx,
		`INSERT INTO public.trust_a2a_exchanges (
			id, tenant_id, account_id, peer_id, group_context_id, direction, protocol, status,
			disclosure_summary, payload_sha256, payload_sealed, wire_envelope_b64, remote_envelope_id,
			file_name, file_size_bytes, file_sha256, approved_at, decided_at, created_at, updated_at, origin_room_id
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
		ex.ID, ex.TenantID, ex.AccountID, ex.PeerID, nullableString(ex.GroupContextID), ex.Direction, ex.Protocol, ex.Status,
		ex.DisclosureSummary, ex.PayloadSHA256, ex.PayloadSealed, ex.WireEnvelopeB64, ex.RemoteEnvelopeID,
		ex.FileName, ex.FileSizeBytes, ex.FileSHA256, ex.ApprovedAt, ex.DecidedAt, ex.CreatedAt, ex.UpdatedAt, ex.OriginRoomID,
	)
	return mapTrustPGError(err)
}

// CreateInboundExchangeIfNew atomically deduplicates an inbound exchange by
// normalized remote envelope ID and ciphertext digest before inserting.
func (r *PostgresRepository) CreateInboundExchangeIfNew(ctx context.Context, ex ExchangeRecord, remoteKey, cipherTag string) error {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx,
		`SELECT pg_advisory_xact_lock(hashtextextended('trust-inbound|' || $1 || '|' || $2, 0))`,
		ex.TenantID, ex.AccountID,
	); err != nil {
		return mapTrustPGError(err)
	}

	var dup bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (
			SELECT 1 FROM public.trust_a2a_exchanges
			WHERE tenant_id = $1 AND account_id = $2 AND direction = 'inbound'
			  AND (
				($3 <> '' AND (remote_envelope_id = $3 OR split_part(remote_envelope_id, '|c:', 1) = $3))
				OR ($4 <> '' AND split_part(remote_envelope_id, '|c:', 2) = $4)
				OR ($5 <> '' AND remote_envelope_id = $5)
			  )
		)`,
		ex.TenantID, ex.AccountID, remoteKey, cipherTag, ex.RemoteEnvelopeID,
	).Scan(&dup); err != nil {
		return mapTrustPGError(err)
	}
	if dup {
		return ErrConflict
	}

	if _, err := tx.Exec(ctx,
		`INSERT INTO public.trust_a2a_exchanges (
			id, tenant_id, account_id, peer_id, group_context_id, direction, protocol, status,
			disclosure_summary, payload_sha256, payload_sealed, wire_envelope_b64, remote_envelope_id,
			file_name, file_size_bytes, file_sha256, approved_at, decided_at, created_at, updated_at
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
		ex.ID, ex.TenantID, ex.AccountID, ex.PeerID, nullableString(ex.GroupContextID), ex.Direction, ex.Protocol, ex.Status,
		ex.DisclosureSummary, ex.PayloadSHA256, ex.PayloadSealed, ex.WireEnvelopeB64, ex.RemoteEnvelopeID,
		ex.FileName, ex.FileSizeBytes, ex.FileSHA256, ex.ApprovedAt, ex.DecidedAt, ex.CreatedAt, ex.UpdatedAt,
	); err != nil {
		return mapTrustPGError(err)
	}
	return mapTrustPGError(tx.Commit(ctx))
}

// GetExchange executes GetExchange against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) GetExchange(ctx context.Context, tenantID, accountID, exchangeID string) (ExchangeRecord, bool, error) {
	var (
		out   ExchangeRecord
		grpID *string
	)
	err := r.pool.QueryRow(ctx,
		`SELECT id, tenant_id, account_id, peer_id, group_context_id, direction, protocol, status,
		        disclosure_summary, payload_sha256, payload_sealed, wire_envelope_b64, remote_envelope_id,
		        file_name, file_size_bytes, file_sha256, approved_at, decided_at, created_at, updated_at, origin_room_id
		 FROM public.trust_a2a_exchanges
		 WHERE id = $1 AND tenant_id = $2 AND account_id = $3`,
		exchangeID, tenantID, accountID,
	).Scan(
		&out.ID, &out.TenantID, &out.AccountID, &out.PeerID, &grpID, &out.Direction, &out.Protocol, &out.Status,
		&out.DisclosureSummary, &out.PayloadSHA256, &out.PayloadSealed, &out.WireEnvelopeB64, &out.RemoteEnvelopeID,
		&out.FileName, &out.FileSizeBytes, &out.FileSHA256, &out.ApprovedAt, &out.DecidedAt, &out.CreatedAt, &out.UpdatedAt, &out.OriginRoomID,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return ExchangeRecord{}, false, nil
	}
	if err != nil {
		return ExchangeRecord{}, false, mapTrustPGError(err)
	}
	if grpID != nil {
		out.GroupContextID = *grpID
	}
	return out, true, nil
}

// ListExchanges executes ListExchanges against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) ListExchanges(ctx context.Context, tenantID, accountID, peerID, status string) ([]ExchangeRecord, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT id, tenant_id, account_id, peer_id, group_context_id, direction, protocol, status,
		        disclosure_summary, payload_sha256, payload_sealed, wire_envelope_b64, remote_envelope_id,
		        file_name, file_size_bytes, file_sha256, approved_at, decided_at, created_at, updated_at, origin_room_id
		 FROM public.trust_a2a_exchanges
		 WHERE tenant_id = $1 AND account_id = $2
		   AND ($3 = '' OR peer_id = $3)
		   AND ($4 = '' OR status = $4)
		 ORDER BY created_at DESC, id DESC
		 LIMIT 200`,
		tenantID, accountID, peerID, status,
	)
	if err != nil {
		return nil, mapTrustPGError(err)
	}
	defer rows.Close()
	out := []ExchangeRecord{}
	for rows.Next() {
		var (
			rec   ExchangeRecord
			grpID *string
		)
		if err := rows.Scan(
			&rec.ID, &rec.TenantID, &rec.AccountID, &rec.PeerID, &grpID, &rec.Direction, &rec.Protocol, &rec.Status,
			&rec.DisclosureSummary, &rec.PayloadSHA256, &rec.PayloadSealed, &rec.WireEnvelopeB64, &rec.RemoteEnvelopeID,
			&rec.FileName, &rec.FileSizeBytes, &rec.FileSHA256, &rec.ApprovedAt, &rec.DecidedAt, &rec.CreatedAt, &rec.UpdatedAt, &rec.OriginRoomID,
		); err != nil {
			return nil, err
		}
		if grpID != nil {
			rec.GroupContextID = *grpID
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// UpdateExchange executes UpdateExchange against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) UpdateExchange(ctx context.Context, ex ExchangeRecord) error {
	tag, err := r.pool.Exec(ctx,
		`UPDATE public.trust_a2a_exchanges
		 SET status = $1, wire_envelope_b64 = $2, remote_envelope_id = $3,
		     approved_at = $4, decided_at = $5, updated_at = $6
		 WHERE id = $7 AND tenant_id = $8 AND account_id = $9`,
		ex.Status, ex.WireEnvelopeB64, ex.RemoteEnvelopeID,
		ex.ApprovedAt, ex.DecidedAt, ex.UpdatedAt,
		ex.ID, ex.TenantID, ex.AccountID,
	)
	if err != nil {
		return mapTrustPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ClaimExchangeTransition atomically transitions an exchange from expectedStatus to nextStatus.
func (r *PostgresRepository) ClaimExchangeTransition(ctx context.Context, in ExchangeTransitionInput) (ExchangeRecord, error) {
	var (
		out      ExchangeRecord
		grpID    *string
		decidedP *time.Time
	)
	if !in.DecidedAt.IsZero() {
		ts := in.DecidedAt
		decidedP = &ts
	}
	seen := in.Reviewed
	if seen == nil {
		seen = &ExchangeRecord{}
	}
	err := r.pool.QueryRow(ctx,
		`UPDATE public.trust_a2a_exchanges
		 SET status = $5,
		     wire_envelope_b64 = CASE WHEN $6 <> '' THEN $6 ELSE wire_envelope_b64 END,
		     approved_at = CASE WHEN $7 THEN $8 ELSE approved_at END,
		     decided_at = COALESCE($8, decided_at),
		     updated_at = $9
		 WHERE id = $1 AND tenant_id = $2 AND account_id = $3 AND status = $4
  AND (NOT $7 OR (
    payload_sha256=$10 AND payload_sealed=$11 AND origin_room_id=$12 AND peer_id=$13 AND coalesce(group_context_id,'')=$14
    AND (origin_room_id='' OR EXISTS (`+reviewRoomSQL+`$12))
    AND EXISTS (SELECT 1 FROM public.trust_peers p WHERE p.id=$13 AND p.tenant_id=$2 AND p.account_id=$3 AND p.status='active')
    AND ($14='' OR EXISTS (SELECT 1 FROM public.trust_group_contexts g WHERE g.id=$14 AND g.tenant_id=$2 AND g.account_id=$3
     AND g.status='active' AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp()) AND $13=ANY(g.member_peer_ids)
     AND g.isolation_mode='strict_ephemeral' AND NOT (g.allow_personal_memory OR g.allow_local_vault OR g.allow_personal_connectors)))
  ))
   RETURNING id, tenant_id, account_id, peer_id, group_context_id, direction, protocol, status,
		           disclosure_summary, payload_sha256, payload_sealed, wire_envelope_b64, remote_envelope_id,
		           file_name, file_size_bytes, file_sha256, approved_at, decided_at, created_at, updated_at, origin_room_id`,
		in.ExchangeID, in.TenantID, in.AccountID, in.ExpectedStatus, in.NextStatus, in.WireEnvelopeB64, in.SetApproved, decidedP, in.Now, seen.PayloadSHA256, seen.PayloadSealed, seen.OriginRoomID, seen.PeerID, seen.GroupContextID,
	).Scan(
		&out.ID, &out.TenantID, &out.AccountID, &out.PeerID, &grpID, &out.Direction, &out.Protocol, &out.Status,
		&out.DisclosureSummary, &out.PayloadSHA256, &out.PayloadSealed, &out.WireEnvelopeB64, &out.RemoteEnvelopeID,
		&out.FileName, &out.FileSizeBytes, &out.FileSHA256, &out.ApprovedAt, &out.DecidedAt, &out.CreatedAt, &out.UpdatedAt, &out.OriginRoomID,
	)
	if err == nil {
		if grpID != nil {
			out.GroupContextID = *grpID
		}
		return out, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return ExchangeRecord{}, mapTrustPGError(err)
	}
	_, exists, lookupErr := r.GetExchange(ctx, in.TenantID, in.AccountID, in.ExchangeID)
	if lookupErr != nil {
		return ExchangeRecord{}, lookupErr
	}
	if !exists {
		return ExchangeRecord{}, ErrNotFound
	}
	return ExchangeRecord{}, ErrConflict
}

// CancelPendingOutboundExchangesForPeer executes CancelPendingOutboundExchangesForPeer against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) CancelPendingOutboundExchangesForPeer(ctx context.Context, tenantID, accountID, peerID string) error {
	now := time.Now().UTC()
	_, err := r.pool.Exec(ctx,
		`UPDATE public.trust_a2a_exchanges
		 SET status = 'rejected_by_owner', decided_at = $1, updated_at = $1
		 WHERE tenant_id = $2 AND account_id = $3 AND peer_id = $4
		   AND direction = 'outbound' AND status = 'pending_owner_approval'`,
		now, tenantID, accountID, peerID,
	)
	return err
}

// CreateGroupContext executes CreateGroupContext against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) CreateGroupContext(ctx context.Context, grp GroupContextRecord) error {
	_, err := r.pool.Exec(ctx,
		`INSERT INTO public.trust_group_contexts (
			id, tenant_id, account_id, title, purpose, member_peer_ids,
			isolation_mode, allow_personal_memory, allow_local_vault, allow_personal_connectors,
			status, expires_at, closed_at, created_at, updated_at
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
		grp.ID, grp.TenantID, grp.AccountID, grp.Title, grp.Purpose, grp.MemberPeerIDs,
		grp.IsolationMode, grp.AllowPersonalMemory, grp.AllowLocalVault, grp.AllowPersonalConnectors,
		grp.Status, grp.ExpiresAt, grp.ClosedAt, grp.CreatedAt, grp.UpdatedAt,
	)
	return err
}

// GetGroupContext executes GetGroupContext against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) GetGroupContext(ctx context.Context, tenantID, accountID, groupID string) (GroupContextRecord, bool, error) {
	var out GroupContextRecord
	err := r.pool.QueryRow(ctx,
		`SELECT id, tenant_id, account_id, title, purpose, member_peer_ids,
		        isolation_mode, allow_personal_memory, allow_local_vault, allow_personal_connectors,
		        status, expires_at, closed_at, created_at, updated_at
		 FROM public.trust_group_contexts
		 WHERE id = $1 AND tenant_id = $2 AND account_id = $3`,
		groupID, tenantID, accountID,
	).Scan(
		&out.ID, &out.TenantID, &out.AccountID, &out.Title, &out.Purpose, &out.MemberPeerIDs,
		&out.IsolationMode, &out.AllowPersonalMemory, &out.AllowLocalVault, &out.AllowPersonalConnectors,
		&out.Status, &out.ExpiresAt, &out.ClosedAt, &out.CreatedAt, &out.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return GroupContextRecord{}, false, nil
	}
	if err != nil {
		return GroupContextRecord{}, false, mapTrustPGError(err)
	}
	return out, true, nil
}

// ListGroupContexts executes ListGroupContexts against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) ListGroupContexts(ctx context.Context, tenantID, accountID string) ([]GroupContextRecord, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT id, tenant_id, account_id, title, purpose, member_peer_ids,
		        isolation_mode, allow_personal_memory, allow_local_vault, allow_personal_connectors,
		        status, expires_at, closed_at, created_at, updated_at
		 FROM public.trust_group_contexts
		 WHERE tenant_id = $1 AND account_id = $2
		 ORDER BY created_at DESC, id DESC`,
		tenantID, accountID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []GroupContextRecord{}
	for rows.Next() {
		var rec GroupContextRecord
		if err := rows.Scan(
			&rec.ID, &rec.TenantID, &rec.AccountID, &rec.Title, &rec.Purpose, &rec.MemberPeerIDs,
			&rec.IsolationMode, &rec.AllowPersonalMemory, &rec.AllowLocalVault, &rec.AllowPersonalConnectors,
			&rec.Status, &rec.ExpiresAt, &rec.ClosedAt, &rec.CreatedAt, &rec.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// UpdateGroupContext executes UpdateGroupContext against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) UpdateGroupContext(ctx context.Context, grp GroupContextRecord) error {
	tag, err := r.pool.Exec(ctx,
		`UPDATE public.trust_group_contexts
		 SET status = $1, closed_at = $2, updated_at = $3
		 WHERE id = $4 AND tenant_id = $5 AND account_id = $6`,
		grp.Status, grp.ClosedAt, grp.UpdatedAt, grp.ID, grp.TenantID, grp.AccountID,
	)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// CreateGroupMessage executes CreateGroupMessage against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) CreateGroupMessage(ctx context.Context, msg GroupMessageRecord) error {
	_, err := r.pool.Exec(ctx,
		`INSERT INTO public.trust_group_messages (
			id, group_context_id, tenant_id, account_id, sender_label, sender_peer_id, body, created_at
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
		msg.ID, msg.GroupContextID, msg.TenantID, msg.AccountID,
		msg.SenderLabel, nullableString(msg.SenderPeerID), msg.Body, msg.CreatedAt,
	)
	return err
}

// ListGroupMessages executes ListGroupMessages against the PostgreSQL Trusted Network repository.
func (r *PostgresRepository) ListGroupMessages(ctx context.Context, tenantID, accountID, groupID string) ([]GroupMessageRecord, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT id, group_context_id, tenant_id, account_id, sender_label, sender_peer_id, body, created_at
		 FROM public.trust_group_messages
		 WHERE group_context_id = $1 AND tenant_id = $2 AND account_id = $3
		 ORDER BY created_at ASC, id ASC`,
		groupID, tenantID, accountID,
	)
	if err != nil {
		return nil, mapTrustPGError(err)
	}
	defer rows.Close()
	out := []GroupMessageRecord{}
	for rows.Next() {
		var (
			rec          GroupMessageRecord
			senderPeerID *string
		)
		if err := rows.Scan(
			&rec.ID, &rec.GroupContextID, &rec.TenantID, &rec.AccountID,
			&rec.SenderLabel, &senderPeerID, &rec.Body, &rec.CreatedAt,
		); err != nil {
			return nil, err
		}
		if senderPeerID != nil {
			rec.SenderPeerID = *senderPeerID
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

func nullableString(v string) *string {
	if v == "" {
		return nil
	}
	cp := v
	return &cp
}

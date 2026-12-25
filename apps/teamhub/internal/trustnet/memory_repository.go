package trustnet

import (
	"bytes"
	"context"
	"slices"
	"sync"
	"time"
)

// MemoryRepository is a thread-safe in-memory Repository used for unit and HTTP
// integration tests without requiring a live PostgreSQL instance.
type MemoryRepository struct {
	mu            sync.RWMutex
	identities    map[string]LocalIdentity
	invites       map[string]InviteRecord
	peers         map[string]PeerRecord
	exchanges     map[string]ExchangeRecord
	groups        map[string]GroupContextRecord
	groupMessages map[string][]GroupMessageRecord
}

// NewMemoryRepository returns an empty MemoryRepository.
func NewMemoryRepository() *MemoryRepository {
	return &MemoryRepository{
		identities:    map[string]LocalIdentity{},
		invites:       map[string]InviteRecord{},
		peers:         map[string]PeerRecord{},
		exchanges:     map[string]ExchangeRecord{},
		groups:        map[string]GroupContextRecord{},
		groupMessages: map[string][]GroupMessageRecord{},
	}
}

func identityKey(tenantID, accountID string) string { return tenantID + "|" + accountID }

// GetIdentity executes GetIdentity against the in-memory Trusted Network repository.
func (m *MemoryRepository) GetIdentity(_ context.Context, tenantID, accountID string) (LocalIdentity, bool, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	id, ok := m.identities[identityKey(tenantID, accountID)]
	if !ok {
		return LocalIdentity{}, false, nil
	}
	id.PrivateKeySealed = append([]byte(nil), id.PrivateKeySealed...)
	return id, true, nil
}

// SaveIdentity executes SaveIdentity against the in-memory Trusted Network repository.
func (m *MemoryRepository) SaveIdentity(_ context.Context, id LocalIdentity) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := id
	cp.PrivateKeySealed = append([]byte(nil), id.PrivateKeySealed...)
	m.identities[identityKey(id.TenantID, id.AccountID)] = cp
	return nil
}

// CreateInvite executes CreateInvite against the in-memory Trusted Network repository.
func (m *MemoryRepository) CreateInvite(_ context.Context, inv InviteRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, existing := range m.invites {
		if existing.InviteCodeHash == inv.InviteCodeHash {
			return ErrConflict
		}
	}
	m.invites[inv.ID] = inv
	return nil
}

// GetInvite executes GetInvite against the in-memory Trusted Network repository.
func (m *MemoryRepository) GetInvite(_ context.Context, tenantID, accountID, inviteID string) (InviteRecord, bool, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	inv, ok := m.invites[inviteID]
	if !ok || inv.TenantID != tenantID || inv.AccountID != accountID {
		return InviteRecord{}, false, nil
	}
	return inv, true, nil
}

// GetInviteByCodeHash executes GetInviteByCodeHash against the in-memory Trusted Network repository.
func (m *MemoryRepository) GetInviteByCodeHash(_ context.Context, codeHash string) (InviteRecord, bool, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, inv := range m.invites {
		if inv.InviteCodeHash == codeHash {
			return inv, true, nil
		}
	}
	return InviteRecord{}, false, nil
}

// ListInvites executes ListInvites against the in-memory Trusted Network repository.
func (m *MemoryRepository) ListInvites(_ context.Context, tenantID, accountID string) ([]InviteRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := []InviteRecord{}
	for _, inv := range m.invites {
		if inv.TenantID == tenantID && inv.AccountID == accountID {
			out = append(out, inv)
		}
	}
	slices.SortFunc(out, func(a, b InviteRecord) int {
		if a.CreatedAt.After(b.CreatedAt) {
			return -1
		}
		if a.CreatedAt.Before(b.CreatedAt) {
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

// UpdateInvite executes UpdateInvite against the in-memory Trusted Network repository.
func (m *MemoryRepository) UpdateInvite(_ context.Context, inv InviteRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.invites[inv.ID]; !ok {
		return ErrNotFound
	}
	m.invites[inv.ID] = inv
	return nil
}

// ClaimLocalInviteAtomic atomically claims a pending, unexpired invite by codeHash.
func (m *MemoryRepository) ClaimLocalInviteAtomic(_ context.Context, codeHash, claimedByPeerID string, now time.Time) (InviteRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, inv := range m.invites {
		if inv.InviteCodeHash != codeHash {
			continue
		}
		if inv.Status == InviteStatusRevoked {
			return InviteRecord{}, ErrInviteRevoked
		}
		if inv.Status == InviteStatusClaimed {
			return InviteRecord{}, ErrInviteUsed
		}
		if !inv.ExpiresAt.After(now) {
			inv.Status = InviteStatusExpired
			inv.UpdatedAt = now
			m.invites[id] = inv
			return InviteRecord{}, ErrInviteExpired
		}
		if inv.Status != InviteStatusPending {
			return InviteRecord{}, ErrInviteUsed
		}
		inv.Status = InviteStatusClaimed
		inv.ClaimedByPeerID = claimedByPeerID
		inv.UpdatedAt = now
		m.invites[id] = inv
		return inv, nil
	}
	return InviteRecord{}, ErrNotFound
}

// UpsertPeer executes UpsertPeer against the in-memory Trusted Network repository.
func (m *MemoryRepository) UpsertPeer(_ context.Context, peer PeerRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, existing := range m.peers {
		if id != peer.ID && existing.TenantID == peer.TenantID && existing.AccountID == peer.AccountID && existing.PeerHostID == peer.PeerHostID {
			delete(m.peers, id)
		}
	}
	m.peers[peer.ID] = peer
	return nil
}

// GetPeer executes GetPeer against the in-memory Trusted Network repository.
func (m *MemoryRepository) GetPeer(_ context.Context, tenantID, accountID, peerID string) (PeerRecord, bool, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	p, ok := m.peers[peerID]
	if !ok || p.TenantID != tenantID || p.AccountID != accountID {
		return PeerRecord{}, false, nil
	}
	return p, true, nil
}

// GetPeerByHostID executes GetPeerByHostID against the in-memory Trusted Network repository.
func (m *MemoryRepository) GetPeerByHostID(_ context.Context, tenantID, accountID, peerHostID string) (PeerRecord, bool, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, p := range m.peers {
		if p.TenantID == tenantID && p.AccountID == accountID && p.PeerHostID == peerHostID {
			return p, true, nil
		}
	}
	return PeerRecord{}, false, nil
}

// ListPeers executes ListPeers against the in-memory Trusted Network repository.
func (m *MemoryRepository) ListPeers(_ context.Context, tenantID, accountID string) ([]PeerRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := []PeerRecord{}
	for _, p := range m.peers {
		if p.TenantID == tenantID && p.AccountID == accountID {
			out = append(out, p)
		}
	}
	slices.SortFunc(out, func(a, b PeerRecord) int {
		if a.UpdatedAt.After(b.UpdatedAt) {
			return -1
		}
		if a.UpdatedAt.Before(b.UpdatedAt) {
			return 1
		}
		if a.ID > b.ID {
			return -1
		}
		return 1
	})
	return out, nil
}

// MirrorMutualConsentLocal mirrors an inviter's consent decision onto any local
// counterpart peer record in the same tenant waiting on remote consent.
func (m *MemoryRepository) MirrorMutualConsentLocal(_ context.Context, tenantID, approvingAccountID, localHostID, decision string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, other := range m.peers {
		if other.TenantID != tenantID || other.AccountID == approvingAccountID || other.PeerHostID != localHostID || other.Status != PeerStatusPendingRemoteConsent {
			continue
		}
		switch decision {
		case "approve":
			if other.LocalConsent != ConsentApproved {
				continue
			}
			ts := now
			other.RemoteConsent = ConsentApproved
			other.Status = PeerStatusActive
			other.EstablishedAt = &ts
			other.UpdatedAt = now
			m.peers[id] = other
		case "reject":
			ts := now
			other.RemoteConsent = ConsentRejected
			other.Status = PeerStatusRevoked
			other.RevokedAt = &ts
			other.UpdatedAt = now
			m.peers[id] = other
		}
	}
	return nil
}

// CreateExchange executes CreateExchange against the in-memory Trusted Network repository.
func (m *MemoryRepository) CreateExchange(_ context.Context, ex ExchangeRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := ex
	cp.PayloadSealed = append([]byte(nil), ex.PayloadSealed...)
	m.exchanges[ex.ID] = cp
	return nil
}

// CreateInboundExchangeIfNew atomically deduplicates an inbound exchange by
// normalized remote envelope ID and ciphertext digest before inserting.
func (m *MemoryRepository) CreateInboundExchangeIfNew(_ context.Context, ex ExchangeRecord, remoteKey, cipherTag string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, existing := range m.exchanges {
		if existing.TenantID != ex.TenantID || existing.AccountID != ex.AccountID || existing.Direction != DirectionInbound {
			continue
		}
		existingRemote, existingCipher := splitInboundDedupKeys(existing.RemoteEnvelopeID)
		if (remoteKey != "" && existingRemote == remoteKey) ||
			(cipherTag != "" && existingCipher == cipherTag) ||
			(ex.RemoteEnvelopeID != "" && existing.RemoteEnvelopeID == ex.RemoteEnvelopeID) {
			return ErrConflict
		}
	}
	cp := ex
	cp.PayloadSealed = append([]byte(nil), ex.PayloadSealed...)
	m.exchanges[ex.ID] = cp
	return nil
}

// GetExchange executes GetExchange against the in-memory Trusted Network repository.
func (m *MemoryRepository) GetExchange(_ context.Context, tenantID, accountID, exchangeID string) (ExchangeRecord, bool, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	ex, ok := m.exchanges[exchangeID]
	if !ok || ex.TenantID != tenantID || ex.AccountID != accountID {
		return ExchangeRecord{}, false, nil
	}
	ex.PayloadSealed = append([]byte(nil), ex.PayloadSealed...)
	return ex, true, nil
}

// ListExchanges executes ListExchanges against the in-memory Trusted Network repository.
func (m *MemoryRepository) ListExchanges(_ context.Context, tenantID, accountID, peerID, status string) ([]ExchangeRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := []ExchangeRecord{}
	for _, ex := range m.exchanges {
		if ex.TenantID != tenantID || ex.AccountID != accountID {
			continue
		}
		if peerID != "" && ex.PeerID != peerID {
			continue
		}
		if status != "" && ex.Status != status {
			continue
		}
		cp := ex
		cp.PayloadSealed = append([]byte(nil), ex.PayloadSealed...)
		out = append(out, cp)
	}
	slices.SortFunc(out, func(a, b ExchangeRecord) int {
		if a.CreatedAt.After(b.CreatedAt) {
			return -1
		}
		if a.CreatedAt.Before(b.CreatedAt) {
			return 1
		}
		if a.ID > b.ID {
			return -1
		}
		return 1
	})
	return out, nil
}

// UpdateExchange executes UpdateExchange against the in-memory Trusted Network repository.
func (m *MemoryRepository) UpdateExchange(_ context.Context, ex ExchangeRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.exchanges[ex.ID]; !ok {
		return ErrNotFound
	}
	cp := ex
	cp.PayloadSealed = append([]byte(nil), ex.PayloadSealed...)
	m.exchanges[ex.ID] = cp
	return nil
}

// ClaimExchangeTransition atomically transitions an exchange from expectedStatus to nextStatus.
func (m *MemoryRepository) ClaimExchangeTransition(_ context.Context, in ExchangeTransitionInput) (ExchangeRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	ex, ok := m.exchanges[in.ExchangeID]
	if !ok || ex.TenantID != in.TenantID || ex.AccountID != in.AccountID {
		return ExchangeRecord{}, ErrNotFound
	}
	if seen := in.Reviewed; seen != nil && (ex.PayloadSHA256 != seen.PayloadSHA256 || !bytes.Equal(ex.PayloadSealed, seen.PayloadSealed) || ex.PeerID != seen.PeerID || ex.OriginRoomID != seen.OriginRoomID || ex.GroupContextID != seen.GroupContextID) {
		return ExchangeRecord{}, ErrPayloadHashMismatch
	}
	if ex.Status != in.ExpectedStatus {
		return ExchangeRecord{}, ErrConflict
	}
	ex.Status = in.NextStatus
	if in.WireEnvelopeB64 != "" {
		ex.WireEnvelopeB64 = in.WireEnvelopeB64
	}
	if in.SetApproved {
		ts := in.DecidedAt
		ex.ApprovedAt = &ts
	}
	if !in.DecidedAt.IsZero() {
		ts := in.DecidedAt
		ex.DecidedAt = &ts
	}
	ex.UpdatedAt = in.Now
	m.exchanges[ex.ID] = ex
	cp := ex
	cp.PayloadSealed = append([]byte(nil), ex.PayloadSealed...)
	return cp, nil
}

// CancelPendingOutboundExchangesForPeer executes CancelPendingOutboundExchangesForPeer against the in-memory Trusted Network repository.
func (m *MemoryRepository) CancelPendingOutboundExchangesForPeer(_ context.Context, tenantID, accountID, peerID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, ex := range m.exchanges {
		if ex.TenantID == tenantID && ex.AccountID == accountID && ex.PeerID == peerID &&
			ex.Direction == DirectionOutbound && ex.Status == ExchangeStatusPendingOwnerApproval {
			ex.Status = ExchangeStatusRejectedByOwner
			m.exchanges[id] = ex
		}
	}
	return nil
}

// CreateGroupContext executes CreateGroupContext against the in-memory Trusted Network repository.
func (m *MemoryRepository) CreateGroupContext(_ context.Context, grp GroupContextRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := grp
	cp.MemberPeerIDs = slices.Clone(grp.MemberPeerIDs)
	m.groups[grp.ID] = cp
	return nil
}

// GetGroupContext executes GetGroupContext against the in-memory Trusted Network repository.
func (m *MemoryRepository) GetGroupContext(_ context.Context, tenantID, accountID, groupID string) (GroupContextRecord, bool, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	g, ok := m.groups[groupID]
	if !ok || g.TenantID != tenantID || g.AccountID != accountID {
		return GroupContextRecord{}, false, nil
	}
	g.MemberPeerIDs = slices.Clone(g.MemberPeerIDs)
	return g, true, nil
}

// ListGroupContexts executes ListGroupContexts against the in-memory Trusted Network repository.
func (m *MemoryRepository) ListGroupContexts(_ context.Context, tenantID, accountID string) ([]GroupContextRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := []GroupContextRecord{}
	for _, g := range m.groups {
		if g.TenantID == tenantID && g.AccountID == accountID {
			cp := g
			cp.MemberPeerIDs = slices.Clone(g.MemberPeerIDs)
			out = append(out, cp)
		}
	}
	slices.SortFunc(out, func(a, b GroupContextRecord) int {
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

// UpdateGroupContext executes UpdateGroupContext against the in-memory Trusted Network repository.
func (m *MemoryRepository) UpdateGroupContext(_ context.Context, grp GroupContextRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.groups[grp.ID]; !ok {
		return ErrNotFound
	}
	cp := grp
	cp.MemberPeerIDs = slices.Clone(grp.MemberPeerIDs)
	m.groups[grp.ID] = cp
	return nil
}

// CreateGroupMessage executes CreateGroupMessage against the in-memory Trusted Network repository.
func (m *MemoryRepository) CreateGroupMessage(_ context.Context, msg GroupMessageRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.groupMessages[msg.GroupContextID] = append(m.groupMessages[msg.GroupContextID], msg)
	return nil
}

// ListGroupMessages executes ListGroupMessages against the in-memory Trusted Network repository.
func (m *MemoryRepository) ListGroupMessages(_ context.Context, tenantID, accountID, groupID string) ([]GroupMessageRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	g, ok := m.groups[groupID]
	if !ok || g.TenantID != tenantID || g.AccountID != accountID {
		return nil, ErrNotFound
	}
	msgs := m.groupMessages[groupID]
	out := make([]GroupMessageRecord, len(msgs))
	copy(out, msgs)
	return out, nil
}

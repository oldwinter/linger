package trustnet

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
)

// FromRoom binds proposals on a request-local copy. A missing identifier is
// distinct from an explicitly empty one, which must never remove a constraint.
func (s Service) FromRoom(roomID *string) *Service {
	s.originRoomID = roomID
	return &s
}

func (s *Service) checkOrigin(ctx context.Context, tenantID, accountID, roomID string) error {
	if strings.TrimSpace(roomID) == "" || len(roomID) > 128 || validateTrustStrings(roomID) != nil {
		return ErrInvalidInput
	}
	ok, err := s.repo.CanReviewRoom(ctx, tenantID, accountID, roomID)
	if err != nil {
		return err
	}
	if !ok {
		return ErrNotFound
	}
	return nil
}

func (s *Service) checkDisclosure(ctx context.Context, ex ExchangeRecord, expected string) error {
	if ex.OriginRoomID != "" {
		if expected == "" {
			return ErrPayloadHashMismatch
		}
		if err := s.checkOrigin(ctx, ex.TenantID, ex.AccountID, ex.OriginRoomID); err != nil {
			return err
		}
	}
	if ex.GroupContextID != "" {
		grp, ok, err := s.repo.GetGroupContext(ctx, ex.TenantID, ex.AccountID, ex.GroupContextID)
		if err != nil {
			return err
		}
		if !ok || !slices.Contains(grp.MemberPeerIDs, ex.PeerID) {
			return ErrNotFound
		}
		return AssertGroupIsolation(grp, s.now().UTC())
	}
	return nil
}

func matchesDisclosure(payload []byte, digest string) bool {
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:]) == digest
}

// The same predicate runs again in the atomic approval claim. The exchange
// owner must still be an active participant in this exact chat.
const reviewRoomSQL = `SELECT 1 FROM public.rooms r
 JOIN public.actors a ON a.tenant_id=r.tenant_id AND a.kind='human' AND a.account_id=$3
 JOIN public.active_room_members m ON m.room_id=coalesce(r.parent_room_id,r.id) AND m.actor_id=a.id AND m.tenant_id=r.tenant_id
 JOIN public.rooms parent ON parent.id=coalesce(r.parent_room_id,r.side_chat_of_room_id,r.id) AND parent.tenant_id=r.tenant_id
 WHERE r.tenant_id=$2 AND r.archived_at IS NULL AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL
 AND parent.archived_at IS NULL AND parent.deleted_at IS NULL AND parent.deletion_started_at IS NULL
 AND public.room_actor_participating(r.id, a.id)
 AND NOT EXISTS (
   SELECT 1 FROM public.agent_registrations peer
   WHERE peer.tenant_id=r.tenant_id AND peer.status='archived'
   AND peer.actor_id IN (r.direct_agent_actor_id, parent.direct_agent_actor_id)
 )
 AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id=a.id) AND r.id=`

// CanReviewRoom requires active membership and an available original Room.
func (r *PostgresRepository) CanReviewRoom(ctx context.Context, tenantID, accountID, roomID string) (bool, error) {
	var ok bool
	err := r.pool.QueryRow(ctx, `SELECT EXISTS (`+reviewRoomSQL+`$1)`, roomID, tenantID, accountID).Scan(&ok)
	return ok, err
}

// CanReviewRoom denies reviews because standalone stores have no Room authority.
func (*MemoryRepository) CanReviewRoom(context.Context, string, string, string) (bool, error) {
	return false, nil
}

// ClaimedInviteReceipt recovers a lost response without claiming a single-use
// invite again. A code alone never identifies the claimant.
func (s *Service) ClaimedInviteReceipt(ctx context.Context, tenantID, accountID, input string) (PeerRecord, bool) {
	parsed, err := ParseInviteInput(input)
	if err != nil {
		return PeerRecord{}, false
	}
	invite, ok, err := s.repo.GetInviteByCodeHash(ctx, parsed.CodeHash)
	if err != nil || !ok || invite.Status != InviteStatusClaimed || invite.ClaimedByPeerID == "" {
		return PeerRecord{}, false
	}
	id, ok, err := s.repo.GetIdentity(ctx, tenantID, accountID)
	if err != nil || !ok {
		return PeerRecord{}, false
	}
	claimant, ok, err := s.repo.GetPeer(ctx, invite.TenantID, invite.AccountID, invite.ClaimedByPeerID)
	if err != nil || !ok || claimant.PeerHostID != id.HostID || claimant.PeerPublicKeyB64 != id.PublicKeyB64 || claimant.InviteID != invite.ID || (claimant.Status != PeerStatusActive && claimant.Status != PeerStatusPendingLocalConsent) {
		return PeerRecord{}, false
	}
	peer, ok, err := s.repo.GetPeerByHostID(ctx, tenantID, accountID, invite.CreatorHostID)
	if err != nil || !ok || peer.PeerPublicKeyB64 != invite.CreatorPublicKeyB64 || (peer.Status != PeerStatusActive && peer.Status != PeerStatusPendingRemoteConsent) {
		return PeerRecord{}, false
	}
	return peer, true
}

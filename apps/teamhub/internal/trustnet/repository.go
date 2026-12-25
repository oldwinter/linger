package trustnet

import (
	"context"
	"time"
)

// Repository persists Trusted Person A2A identities, invites, peers, exchanges,
// and strictly isolated ephemeral group assistant contexts.
type Repository interface {
	CanReviewRoom(ctx context.Context, tenantID, accountID, roomID string) (bool, error)
	GetIdentity(ctx context.Context, tenantID, accountID string) (LocalIdentity, bool, error)
	SaveIdentity(ctx context.Context, id LocalIdentity) error

	CreateInvite(ctx context.Context, inv InviteRecord) error
	GetInvite(ctx context.Context, tenantID, accountID, inviteID string) (InviteRecord, bool, error)
	GetInviteByCodeHash(ctx context.Context, codeHash string) (InviteRecord, bool, error)
	ListInvites(ctx context.Context, tenantID, accountID string) ([]InviteRecord, error)
	UpdateInvite(ctx context.Context, inv InviteRecord) error
	// ClaimLocalInviteAtomic atomically claims a pending, unexpired local invite
	// so concurrent redemptions cannot double-redeem a one-time invite.
	ClaimLocalInviteAtomic(ctx context.Context, codeHash, claimedByPeerID string, now time.Time) (InviteRecord, error)

	UpsertPeer(ctx context.Context, peer PeerRecord) error
	GetPeer(ctx context.Context, tenantID, accountID, peerID string) (PeerRecord, bool, error)
	GetPeerByHostID(ctx context.Context, tenantID, accountID, peerHostID string) (PeerRecord, bool, error)
	ListPeers(ctx context.Context, tenantID, accountID string) ([]PeerRecord, error)
	MirrorMutualConsentLocal(ctx context.Context, tenantID, approvingAccountID, localHostID, decision string, now time.Time) error

	CreateExchange(ctx context.Context, ex ExchangeRecord) error
	// CreateInboundExchangeIfNew atomically deduplicates an inbound exchange by
	// normalized remote envelope ID and ciphertext digest before inserting.
	CreateInboundExchangeIfNew(ctx context.Context, ex ExchangeRecord, remoteKey, cipherTag string) error
	GetExchange(ctx context.Context, tenantID, accountID, exchangeID string) (ExchangeRecord, bool, error)
	ListExchanges(ctx context.Context, tenantID, accountID, peerID, status string) ([]ExchangeRecord, error)
	UpdateExchange(ctx context.Context, ex ExchangeRecord) error
	// ClaimExchangeTransition atomically transitions an exchange from expectedStatus
	// to nextStatus via conditional update so concurrent approvals/rejections cannot race.
	ClaimExchangeTransition(ctx context.Context, in ExchangeTransitionInput) (ExchangeRecord, error)
	CancelPendingOutboundExchangesForPeer(ctx context.Context, tenantID, accountID, peerID string) error

	CreateGroupContext(ctx context.Context, grp GroupContextRecord) error
	GetGroupContext(ctx context.Context, tenantID, accountID, groupID string) (GroupContextRecord, bool, error)
	ListGroupContexts(ctx context.Context, tenantID, accountID string) ([]GroupContextRecord, error)
	UpdateGroupContext(ctx context.Context, grp GroupContextRecord) error

	CreateGroupMessage(ctx context.Context, msg GroupMessageRecord) error
	ListGroupMessages(ctx context.Context, tenantID, accountID, groupID string) ([]GroupMessageRecord, error)
}

// ExchangeTransitionInput describes one atomic exchange status transition.
type ExchangeTransitionInput struct {
	Reviewed        *ExchangeRecord
	TenantID        string
	AccountID       string
	ExchangeID      string
	ExpectedStatus  string
	NextStatus      string
	WireEnvelopeB64 string
	SetApproved     bool
	DecidedAt       time.Time
	Now             time.Time
}

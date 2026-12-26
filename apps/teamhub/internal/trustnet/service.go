package trustnet

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// CompanionLink captures the caller's active Companion Cloud endpoint and
// Air-Gap / enterprise relay policy state.
type CompanionLink struct {
	EndpointURL string
	RelayURL    string
	AuthToken   string
	AirGapped   bool
}

// CompanionLinkProvider resolves Companion Cloud connectivity and Air-Gap state.
type CompanionLinkProvider func(ctx context.Context, tenantID, accountID string) CompanionLink

// Options configures a trustnet.Service instance.
type Options struct {
	CloudClient   PeerRelayClient
	HTTPTransport http.RoundTripper
	CompanionLink CompanionLinkProvider
	Ledger        *networkactivity.Ledger
	Logger        *slog.Logger
	Clock         func() time.Time
	// AllowPrivateEndpointsForTest relaxes peer relay dialing from
	// netaddr.PolicyPublicOnly to netaddr.PolicyAllowPrivate for local test
	// harnesses (such as httptest.NewServer on 127.0.0.1). Production callers
	// must leave this false.
	AllowPrivateEndpointsForTest bool
}

type peerRelayContextKey struct{}

type peerRelayScope struct {
	tenantID  string
	accountID string
}

func withPeerRelayScope(ctx context.Context, tenantID, accountID string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, peerRelayContextKey{}, peerRelayScope{
		tenantID:  tenantID,
		accountID: accountID,
	})
}

func peerRelayScopeFromContext(ctx context.Context) (tenantID, accountID string) {
	if ctx == nil {
		return "", ""
	}
	if sc, ok := ctx.Value(peerRelayContextKey{}).(peerRelayScope); ok {
		return sc.tenantID, sc.accountID
	}
	return "", ""
}

// Service implements LingerX's C-side E2EE Trusted Person A2A Network.
type Service struct {
	originRoomID  *string
	repo          Repository
	box           *secretbox.Box
	cloud         PeerRelayClient
	companionLink CompanionLinkProvider
	ledger        *networkactivity.Ledger
	logger        *slog.Logger
	now           func() time.Time
}

// NewService creates a trustnet.Service with Air-Gap and Network Activity enforcement.
func NewService(repo Repository, box *secretbox.Box, opts Options) *Service {
	clock := opts.Clock
	if clock == nil {
		clock = func() time.Time { return time.Now().UTC() }
	}
	svc := &Service{
		repo:          repo,
		box:           box,
		companionLink: opts.CompanionLink,
		ledger:        opts.Ledger,
		logger:        opts.Logger,
		now:           clock,
	}
	if opts.CloudClient != nil {
		svc.cloud = opts.CloudClient
	} else {
		dialPolicy := netaddr.PolicyPublicOnly
		if opts.AllowPrivateEndpointsForTest {
			dialPolicy = netaddr.PolicyAllowPrivate
		}
		svc.cloud = NewHTTPPeerRelayClientWithPolicy(opts.HTTPTransport, opts.Ledger, func(ctx context.Context, _ networkactivity.Event) bool {
			tenantID, accountID := peerRelayScopeFromContext(ctx)
			return !svc.isAirGapped(ctx, tenantID, accountID)
		}, dialPolicy)
	}
	return svc
}

// SetClock overrides the service clock for deterministic testing.
func (s *Service) SetClock(fn func() time.Time) {
	if fn != nil {
		s.now = fn
	}
}

func (s *Service) resolveCompanionLink(ctx context.Context, tenantID, accountID string) CompanionLink {
	var link CompanionLink
	if s.companionLink != nil {
		link = s.companionLink(ctx, tenantID, accountID)
	}
	if airgap.Enabled() {
		link.AirGapped = true
	}
	return link
}

func (s *Service) isAirGapped(ctx context.Context, tenantID, accountID string) bool {
	if airgap.Enabled() {
		return true
	}
	if s.companionLink != nil {
		return s.companionLink(ctx, tenantID, accountID).AirGapped
	}
	return false
}

func (s *Service) recordBlockedAirgap(accountID, endpointURL, kind string) {
	host := ""
	if parsed, err := url.Parse(strings.TrimSpace(endpointURL)); err == nil {
		host = parsed.Hostname()
	}
	if host == "" {
		host = "companion-relay"
	}
	airgap.RecordBlocked(s.ledger, networkactivity.Scope{Owner: accountID}, networkactivity.SourceTrustA2A, kind, host)
}

// EnsureIdentity loads or creates the owner's static X25519 peer identity.
func (s *Service) EnsureIdentity(ctx context.Context, tenantID, accountID, displayName string) (LocalIdentity, StaticKeypair, error) {
	if err := validateTrustStrings(tenantID, accountID, displayName); err != nil {
		return LocalIdentity{}, StaticKeypair{}, err
	}
	if s.box == nil {
		return LocalIdentity{}, StaticKeypair{}, ErrSecretBoxUnavailable
	}
	existing, found, err := s.repo.GetIdentity(ctx, tenantID, accountID)
	if err != nil {
		return LocalIdentity{}, StaticKeypair{}, err
	}
	aad, err := secretbox.BuildAAD("trust_local_identities", tenantID, accountID, "private_key_sealed")
	if err != nil {
		return LocalIdentity{}, StaticKeypair{}, ErrInvalidInput
	}
	if found {
		rawPriv, openErr := s.box.OpenWithAAD(existing.PrivateKeySealed, aad)
		if openErr != nil {
			return LocalIdentity{}, StaticKeypair{}, fmt.Errorf("unseal local peer identity: %w", openErr)
		}
		kp, kpErr := StaticKeypairFromPrivate(rawPriv)
		clear(rawPriv)
		if kpErr != nil {
			return LocalIdentity{}, StaticKeypair{}, kpErr
		}
		return existing, kp, nil
	}

	kp, err := GenerateStaticKeypair()
	if err != nil {
		return LocalIdentity{}, StaticKeypair{}, err
	}
	sealedPriv, err := s.box.SealWithAAD(kp.Private, aad)
	if err != nil {
		kp.Zeroize()
		return LocalIdentity{}, StaticKeypair{}, err
	}
	name := strings.TrimSpace(displayName)
	if name == "" {
		name = "Another Me"
	}
	if len(name) > 120 {
		name = name[:120]
	}
	now := s.now().UTC()
	rec := LocalIdentity{
		TenantID:             tenantID,
		AccountID:            accountID,
		HostID:               HostIDFromPublicKey(kp.Public),
		PublicKeyB64:         EncodePublicKey(kp.Public),
		PrivateKeySealed:     sealedPriv,
		DisplayName:          name,
		RequireOwnerApproval: true,
		CreatedAt:            now,
		UpdatedAt:            now,
	}
	if err := s.repo.SaveIdentity(ctx, rec); err != nil {
		kp.Zeroize()
		return LocalIdentity{}, StaticKeypair{}, err
	}
	return rec, kp, nil
}

// Status returns the user's Trusted Person A2A identity, Air-Gap state, and summary counts.
func (s *Service) Status(ctx context.Context, tenantID, accountID, displayName string) (StatusView, error) {
	id, kp, err := s.EnsureIdentity(ctx, tenantID, accountID, displayName)
	if err != nil {
		return StatusView{}, err
	}
	defer kp.Zeroize()

	link := s.resolveCompanionLink(ctx, tenantID, accountID)
	peers, err := s.repo.ListPeers(ctx, tenantID, accountID)
	if err != nil {
		return StatusView{}, err
	}
	activePeers, pendingConsent := 0, 0
	for _, p := range peers {
		switch p.Status {
		case PeerStatusActive:
			activePeers++
		case PeerStatusPendingLocalConsent, PeerStatusPendingRemoteConsent:
			pendingConsent++
		}
	}
	pendingExchanges, err := s.repo.ListExchanges(ctx, tenantID, accountID, "", ExchangeStatusPendingOwnerApproval)
	if err != nil {
		return StatusView{}, err
	}
	groups, err := s.repo.ListGroupContexts(ctx, tenantID, accountID)
	if err != nil {
		return StatusView{}, err
	}
	activeGroups := 0
	now := s.now().UTC()
	for _, g := range groups {
		if g.Status == GroupStatusActive && (g.ExpiresAt == nil || g.ExpiresAt.After(now)) {
			activeGroups++
		}
	}
	return StatusView{
		Identity: LocalIdentityView{
			HostID:               id.HostID,
			PublicKey:            id.PublicKeyB64,
			SafetyFingerprint:    SafetyFingerprint(kp.Public, nil),
			DisplayName:          id.DisplayName,
			RequireOwnerApproval: id.RequireOwnerApproval,
		},
		AirGapped:            link.AirGapped,
		CompanionConfigured:  strings.TrimSpace(link.EndpointURL) != "" && strings.TrimSpace(link.AuthToken) != "",
		RelayURL:             link.RelayURL,
		ActivePeerCount:      activePeers,
		PendingConsentCount:  pendingConsent,
		PendingApprovalCount: len(pendingExchanges),
		ActiveGroupCount:     activeGroups,
	}, nil
}

// CreateInviteInput configures one single-use trust invite.
type CreateInviteInput struct {
	DisplayName string
	Label       string
	TTLMinutes  int
}

// CreateInvite generates a one-time invite code + scannable QR URI, stores only
// its SHA-256 hash, and optionally publishes opaque client-encrypted metadata
// to Companion Cloud when online (never sending any traffic when Air-Gapped).
func (s *Service) CreateInvite(ctx context.Context, tenantID, accountID string, in CreateInviteInput) (InviteRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, in.DisplayName, in.Label); err != nil {
		return InviteRecord{}, err
	}
	id, kp, err := s.EnsureIdentity(ctx, tenantID, accountID, in.DisplayName)
	if err != nil {
		return InviteRecord{}, err
	}
	defer kp.Zeroize()

	ttl := DefaultInviteTTL
	if in.TTLMinutes > 0 {
		ttl = time.Duration(in.TTLMinutes) * time.Minute
		if ttl > MaxInviteTTL {
			ttl = MaxInviteTTL
		}
	}
	label := strings.TrimSpace(in.Label)
	if len([]rune(label)) > 120 {
		return InviteRecord{}, ErrInvalidInput
	}
	code, codeHash, err := GenerateInviteCode()
	if err != nil {
		return InviteRecord{}, err
	}
	link := s.resolveCompanionLink(ctx, tenantID, accountID)
	now := s.now().UTC()
	rec := InviteRecord{
		ID:                  newID("tinv"),
		TenantID:            tenantID,
		AccountID:           accountID,
		InviteCodeHash:      codeHash,
		Label:               label,
		RelayURL:            link.RelayURL,
		CreatorHostID:       id.HostID,
		CreatorPublicKeyB64: id.PublicKeyB64,
		Status:              InviteStatusPending,
		InviteCode:          code,
		QRURI:               BuildInviteQRURI(code, id.HostID, id.PublicKeyB64, id.DisplayName, link.RelayURL, SafetyFingerprint(kp.Public, nil)),
		ExpiresAt:           now.Add(ttl),
		CreatedAt:           now,
		UpdatedAt:           now,
	}

	if !link.AirGapped && strings.TrimSpace(link.EndpointURL) != "" && strings.TrimSpace(link.AuthToken) != "" && s.cloud != nil {
		cloudCtx := withPeerRelayScope(ctx, tenantID, accountID)
		if regErr := s.cloud.RegisterHost(cloudCtx, link.EndpointURL, link.AuthToken, id.HostID, id.PublicKeyB64, kp.Private); regErr != nil && !errors.Is(regErr, ErrAirGapped) {
			return InviteRecord{}, regErr
		}
		metaB64, sealErr := SealInviteMetadata(code, InviteMetadata{
			DisplayName: id.DisplayName,
			Label:       label,
			RelayURL:    link.RelayURL,
			HostID:      id.HostID,
			PublicKey:   id.PublicKeyB64,
		})
		if sealErr != nil {
			return InviteRecord{}, sealErr
		}
		_, cloudErr := s.cloud.CreateInvite(cloudCtx, link.EndpointURL, link.AuthToken, CloudInviteRequest{
			InviteCodeHash:    codeHash,
			CreatorHostID:     id.HostID,
			CreatorPublicKey:  id.PublicKeyB64,
			OpaqueMetadataB64: metaB64,
			TTLSeconds:        int64(ttl.Seconds()),
		})
		if cloudErr != nil && !errors.Is(cloudErr, ErrAirGapped) {
			return InviteRecord{}, cloudErr
		}
	}

	if err := s.repo.CreateInvite(ctx, rec); err != nil {
		return InviteRecord{}, err
	}
	return rec, nil
}

// ListInvites returns the owner's one-time invites (marking expired ones cleanly).
func (s *Service) ListInvites(ctx context.Context, tenantID, accountID string) ([]InviteRecord, error) {
	items, err := s.repo.ListInvites(ctx, tenantID, accountID)
	if err != nil {
		return nil, err
	}
	now := s.now().UTC()
	for i := range items {
		if items[i].Status == InviteStatusPending && !items[i].ExpiresAt.After(now) {
			items[i].Status = InviteStatusExpired
		}
	}
	return items, nil
}

// RevokeInvite cancels an unused one-time invite locally and (when online) on Companion Cloud.
func (s *Service) RevokeInvite(ctx context.Context, tenantID, accountID, inviteID string) error {
	if err := validateTrustStrings(tenantID, accountID, inviteID); err != nil {
		return err
	}
	inv, found, err := s.repo.GetInvite(ctx, tenantID, accountID, inviteID)
	if err != nil {
		return err
	}
	if !found {
		return ErrNotFound
	}
	inv.Status = InviteStatusRevoked
	inv.UpdatedAt = s.now().UTC()
	if err := s.repo.UpdateInvite(ctx, inv); err != nil {
		return err
	}
	link := s.resolveCompanionLink(ctx, tenantID, accountID)
	if !link.AirGapped && strings.TrimSpace(link.EndpointURL) != "" && strings.TrimSpace(link.AuthToken) != "" && s.cloud != nil {
		cloudCtx := withPeerRelayScope(ctx, tenantID, accountID)
		_ = s.cloud.RevokeInvite(cloudCtx, link.EndpointURL, link.AuthToken, inv.InviteCodeHash)
	}
	return nil
}

// RedeemInviteInput carries a scanned QR URI or one-time code to initiate mutual trust.
type RedeemInviteInput struct {
	InviteInput      string
	LocalDisplayName string
	PeerDisplayName  string
}

// RedeemInvite validates a peer's one-time invite, records the caller's explicit local
// consent, and creates the peer in pending_remote_consent state until the inviter also
// explicitly approves (mutual bidirectional consent).
func (s *Service) RedeemInvite(ctx context.Context, tenantID, accountID string, in RedeemInviteInput) (PeerRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, in.InviteInput, in.LocalDisplayName, in.PeerDisplayName); err != nil {
		return PeerRecord{}, err
	}
	parsed, err := ParseInviteInput(in.InviteInput)
	if err != nil {
		return PeerRecord{}, ErrInvalidInput
	}
	id, kp, err := s.EnsureIdentity(ctx, tenantID, accountID, in.LocalDisplayName)
	if err != nil {
		return PeerRecord{}, err
	}
	defer kp.Zeroize()

	peerHostID := parsed.HostID
	peerPubB64 := parsed.PublicKey
	peerName := strings.TrimSpace(in.PeerDisplayName)
	if peerName == "" {
		peerName = parsed.DisplayName
	}
	relayURL := parsed.RelayURL
	now := s.now().UTC()

	// Check same-instance invite store first (enables local/intranet two-account
	// handshake testing and direct offline handoffs without cloud).
	localInv, localInvFound, err := s.repo.GetInviteByCodeHash(ctx, parsed.CodeHash)
	if err != nil {
		return PeerRecord{}, err
	}
	if localInvFound {
		if localInv.CreatorHostID == id.HostID {
			return PeerRecord{}, ErrInvalidInput
		}
		if localInv.Status == InviteStatusRevoked {
			return PeerRecord{}, ErrInviteRevoked
		}
		if localInv.Status == InviteStatusClaimed {
			return PeerRecord{}, ErrInviteUsed
		}
		if !localInv.ExpiresAt.After(now) {
			localInv.Status = InviteStatusExpired
			localInv.UpdatedAt = now
			_ = s.repo.UpdateInvite(ctx, localInv)
			return PeerRecord{}, ErrInviteExpired
		}
		peerHostID = localInv.CreatorHostID
		peerPubB64 = localInv.CreatorPublicKeyB64
		if relayURL == "" {
			relayURL = localInv.RelayURL
		}
		if peerName == "" {
			if localInv.Label != "" {
				peerName = localInv.Label
			} else {
				peerName = "Trusted Peer"
			}
		}
	}

	link := s.resolveCompanionLink(ctx, tenantID, accountID)

	// If peer metadata wasn't embedded in a QR or local invite, claim via Companion Cloud.
	var claimEnvelopeB64 string
	if peerPubB64 != "" {
		peerPubBytes, decErr := DecodePublicKey(peerPubB64)
		if decErr != nil {
			return PeerRecord{}, ErrInvalidInput
		}
		if HostIDFromPublicKey(peerPubBytes) != peerHostID || peerHostID == id.HostID {
			return PeerRecord{}, ErrInvalidInput
		}
		claimRaw, _ := json.Marshal(InviteClaimPayload{
			DisplayName:  id.DisplayName,
			HostID:       id.HostID,
			PublicKey:    id.PublicKeyB64,
			RelayURL:     link.RelayURL,
			ConsentedAt:  now,
			InviteDigest: parsed.CodeHash,
		})
		sealedClaim, sealErr := SealA2APacket(kp, peerPubBytes, "trust_claim", claimRaw)
		if sealErr != nil {
			return PeerRecord{}, sealErr
		}
		claimEnvelopeB64 = base64.RawURLEncoding.EncodeToString(sealedClaim)
	}

	if !localInvFound && strings.TrimSpace(link.EndpointURL) != "" && strings.TrimSpace(link.AuthToken) != "" && s.cloud != nil {
		if link.AirGapped {
			s.recordBlockedAirgap(accountID, link.EndpointURL, "invite_claim")
			if peerPubB64 == "" {
				return PeerRecord{}, ErrAirGapped
			}
		} else {
			cloudCtx := withPeerRelayScope(ctx, tenantID, accountID)
			if regErr := s.cloud.RegisterHost(cloudCtx, link.EndpointURL, link.AuthToken, id.HostID, id.PublicKeyB64, kp.Private); regErr != nil {
				return PeerRecord{}, regErr
			}
			if claimEnvelopeB64 == "" {
				// Encrypt claim envelope under invite code key if inviter pubkey wasn't embedded.
				claimMetaB64, sealErr := SealInviteMetadata(parsed.Code, InviteMetadata{
					DisplayName: id.DisplayName,
					RelayURL:    link.RelayURL,
					HostID:      id.HostID,
					PublicKey:   id.PublicKeyB64,
				})
				if sealErr != nil {
					return PeerRecord{}, sealErr
				}
				claimEnvelopeB64 = claimMetaB64
			}
			claimed, cloudErr := s.cloud.ClaimInvite(cloudCtx, link.EndpointURL, link.AuthToken, CloudClaimInviteRequest{
				InviteCodeHash:   parsed.CodeHash,
				ClaimerHostID:    id.HostID,
				ClaimerPublicKey: id.PublicKeyB64,
				ClaimEnvelopeB64: claimEnvelopeB64,
			})
			if cloudErr != nil {
				return PeerRecord{}, cloudErr
			}
			peerHostID = claimed.CreatorHostID
			peerPubB64 = claimed.CreatorPublicKey
			if meta, openErr := OpenInviteMetadata(parsed.Code, claimed.OpaqueMetadataB64); openErr == nil {
				if peerName == "" && meta.DisplayName != "" {
					peerName = meta.DisplayName
				}
				if relayURL == "" && meta.RelayURL != "" {
					relayURL = meta.RelayURL
				}
			}
		}
	}

	if peerHostID == "" || peerPubB64 == "" || peerHostID == id.HostID {
		return PeerRecord{}, ErrInvalidInput
	}
	peerPubBytes, err := DecodePublicKey(peerPubB64)
	if err != nil || HostIDFromPublicKey(peerPubBytes) != peerHostID {
		return PeerRecord{}, ErrInvalidInput
	}
	if peerName == "" {
		peerName = "Trusted Contact"
	}

	safetyFP := SafetyFingerprint(kp.Public, peerPubBytes)
	acceptorPeer := PeerRecord{
		ID:                   newID("tpeer"),
		TenantID:             tenantID,
		AccountID:            accountID,
		PeerHostID:           peerHostID,
		PeerPublicKeyB64:     peerPubB64,
		DisplayName:          peerName,
		SafetyFingerprint:    safetyFP,
		RelayURL:             relayURL,
		Status:               PeerStatusPendingRemoteConsent,
		LocalConsent:         ConsentApproved,
		RemoteConsent:        ConsentPending,
		RequireOwnerApproval: true,
		ClaimEnvelopeB64:     claimEnvelopeB64,
		CreatedAt:            now,
		UpdatedAt:            now,
	}
	if existing, ok, err := s.repo.GetPeerByHostID(ctx, tenantID, accountID, peerHostID); err == nil && ok {
		acceptorPeer.ID = existing.ID
		acceptorPeer.CreatedAt = existing.CreatedAt
	}

	// For same-instance invites, atomically claim the single-use invite BEFORE
	// persisting either peer record so concurrent redemptions cannot double-redeem.
	var inviterPeer PeerRecord
	if localInvFound {
		inviterPeer = PeerRecord{
			ID:                   newID("tpeer"),
			TenantID:             localInv.TenantID,
			AccountID:            localInv.AccountID,
			PeerHostID:           id.HostID,
			PeerPublicKeyB64:     id.PublicKeyB64,
			DisplayName:          id.DisplayName,
			SafetyFingerprint:    safetyFP,
			RelayURL:             link.RelayURL,
			Status:               PeerStatusPendingLocalConsent,
			LocalConsent:         ConsentPending,
			RemoteConsent:        ConsentApproved,
			RequireOwnerApproval: true,
			InviteID:             localInv.ID,
			CreatedAt:            now,
			UpdatedAt:            now,
		}
		if existing, ok, err := s.repo.GetPeerByHostID(ctx, localInv.TenantID, localInv.AccountID, id.HostID); err == nil && ok {
			inviterPeer.ID = existing.ID
			inviterPeer.CreatedAt = existing.CreatedAt
		}
		if _, claimErr := s.repo.ClaimLocalInviteAtomic(ctx, parsed.CodeHash, inviterPeer.ID, now); claimErr != nil {
			return PeerRecord{}, claimErr
		}
	}

	if err := s.repo.UpsertPeer(ctx, acceptorPeer); err != nil {
		return PeerRecord{}, err
	}
	if localInvFound {
		if err := s.repo.UpsertPeer(ctx, inviterPeer); err != nil {
			return PeerRecord{}, err
		}
	}

	return acceptorPeer, nil
}

// ListPeers returns all trusted peers for the authenticated user.
func (s *Service) ListPeers(ctx context.Context, tenantID, accountID string) ([]PeerRecord, error) {
	return s.repo.ListPeers(ctx, tenantID, accountID)
}

// RespondPeerConsent records the owner's explicit consent decision ("approve" or "reject").
// Mutual explicit consent transitions status to "active" only once both sides approve.
func (s *Service) RespondPeerConsent(ctx context.Context, tenantID, accountID, peerID, decision, displayName string) (PeerRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, peerID, decision, displayName); err != nil {
		return PeerRecord{}, err
	}
	peer, found, err := s.repo.GetPeer(ctx, tenantID, accountID, peerID)
	if err != nil {
		return PeerRecord{}, err
	}
	if !found {
		return PeerRecord{}, ErrNotFound
	}
	if peer.Status == PeerStatusRevoked {
		return PeerRecord{}, ErrPeerRevoked
	}
	now := s.now().UTC()
	if trimmed := strings.TrimSpace(displayName); trimmed != "" {
		if len([]rune(trimmed)) > 120 {
			return PeerRecord{}, ErrInvalidInput
		}
		peer.DisplayName = trimmed
	}

	switch strings.TrimSpace(decision) {
	case "approve":
		peer.LocalConsent = ConsentApproved
		if peer.RemoteConsent == ConsentApproved {
			peer.Status = PeerStatusActive
			peer.EstablishedAt = &now
		} else {
			peer.Status = PeerStatusPendingRemoteConsent
		}
	case "reject":
		peer.LocalConsent = ConsentRejected
		peer.Status = PeerStatusRevoked
		peer.RevokedAt = &now
	default:
		return PeerRecord{}, ErrInvalidInput
	}
	peer.UpdatedAt = now
	if err := s.repo.UpsertPeer(ctx, peer); err != nil {
		return PeerRecord{}, err
	}

	// Mirror mutual consent locally across both Memory and PostgreSQL repositories,
	// and deliver a mutually-authenticated E2EE consent receipt over Companion Cloud
	// so cross-instance invitees exit pending_remote_consent on their next sync.
	decisionTrimmed := strings.TrimSpace(decision)
	if err := s.mirrorMutualConsentLocal(ctx, tenantID, accountID, decisionTrimmed, now); err != nil {
		return PeerRecord{}, err
	}
	s.deliverConsentReceiptToCloud(ctx, tenantID, accountID, peer, decisionTrimmed, now)
	return peer, nil
}

func (s *Service) mirrorMutualConsentLocal(ctx context.Context, tenantID, accountID, decision string, now time.Time) error {
	localID, found, err := s.repo.GetIdentity(ctx, tenantID, accountID)
	if err != nil || !found {
		return err
	}
	return s.repo.MirrorMutualConsentLocal(ctx, tenantID, accountID, localID.HostID, decision, now)
}

func (s *Service) deliverConsentReceiptToCloud(ctx context.Context, tenantID, accountID string, peer PeerRecord, decision string, now time.Time) {
	link := s.resolveCompanionLink(ctx, tenantID, accountID)
	if link.AirGapped || strings.TrimSpace(link.EndpointURL) == "" || strings.TrimSpace(link.AuthToken) == "" || s.cloud == nil {
		return
	}
	var protocol string
	switch decision {
	case "approve":
		protocol = ProtocolTrustConsentAck
	case "reject":
		protocol = ProtocolTrustConsentReject
	default:
		return
	}
	id, kp, err := s.EnsureIdentity(ctx, tenantID, accountID, "")
	if err != nil {
		return
	}
	defer kp.Zeroize()
	peerPub, err := DecodePublicKey(peer.PeerPublicKeyB64)
	if err != nil {
		return
	}
	payloadBytes, err := json.Marshal(TrustConsentReceiptPayload{
		Decision:    decision,
		PeerHostID:  id.HostID,
		RespondedAt: now.Format(time.RFC3339Nano),
	})
	if err != nil {
		return
	}
	sealed, err := SealA2APacket(kp, peerPub, protocol, payloadBytes)
	if err != nil {
		return
	}
	cloudCtx := withPeerRelayScope(ctx, tenantID, accountID)
	if err := s.cloud.RegisterHost(cloudCtx, link.EndpointURL, link.AuthToken, id.HostID, id.PublicKeyB64, kp.Private); err != nil {
		return
	}
	_, _ = s.cloud.DepositEnvelope(cloudCtx, link.EndpointURL, link.AuthToken, CloudDepositEnvelopeRequest{
		SenderHostID:    id.HostID,
		SenderPublicKey: id.PublicKeyB64,
		RecipientHostID: peer.PeerHostID,
		CipherKind:      "trust_control",
		CiphertextB64:   base64.RawURLEncoding.EncodeToString(sealed),
	})
}

// RevokePeer immediately revokes trust for a peer in one click: cancels pending
// outbound disclosures, rejects future packets, and notifies Companion Cloud when online.
func (s *Service) RevokePeer(ctx context.Context, tenantID, accountID, peerID string) (PeerRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, peerID); err != nil {
		return PeerRecord{}, err
	}
	peer, found, err := s.repo.GetPeer(ctx, tenantID, accountID, peerID)
	if err != nil {
		return PeerRecord{}, err
	}
	if !found {
		return PeerRecord{}, ErrNotFound
	}
	now := s.now().UTC()
	peer.Status = PeerStatusRevoked
	peer.RevokedAt = &now
	peer.UpdatedAt = now
	if err := s.repo.UpsertPeer(ctx, peer); err != nil {
		return PeerRecord{}, err
	}
	if err := s.repo.CancelPendingOutboundExchangesForPeer(ctx, tenantID, accountID, peer.ID); err != nil {
		return PeerRecord{}, err
	}

	link := s.resolveCompanionLink(ctx, tenantID, accountID)
	if !link.AirGapped && strings.TrimSpace(link.EndpointURL) != "" && strings.TrimSpace(link.AuthToken) != "" && s.cloud != nil {
		if id, kp, idErr := s.EnsureIdentity(ctx, tenantID, accountID, ""); idErr == nil {
			defer kp.Zeroize()
			cloudCtx := withPeerRelayScope(ctx, tenantID, accountID)
			if regErr := s.cloud.RegisterHost(cloudCtx, link.EndpointURL, link.AuthToken, id.HostID, id.PublicKeyB64, kp.Private); regErr == nil {
				_ = s.cloud.RevokePeer(cloudCtx, link.EndpointURL, link.AuthToken, CloudRevokePeerRequest{
					OwnerHostID:     id.HostID,
					OwnerPublicKey:  id.PublicKeyB64,
					RevokedPeerHost: peer.PeerHostID,
				})
			}
		}
	}
	return peer, nil
}

// ProposeScheduleAvailability stages a title-free schedule availability negotiation
// into pending_owner_approval state (hard privacy gate: 0 bytes leave until owner approves).
func (s *Service) ProposeScheduleAvailability(
	ctx context.Context,
	tenantID, accountID, peerID, groupContextID string,
	payload ScheduleAvailabilityPayload,
) (ExchangeRecord, error) {
	clean, err := ValidateSchedulePayload(payload)
	if err != nil {
		return ExchangeRecord{}, err
	}
	return s.stageOutboundExchange(ctx, tenantID, accountID, peerID, groupContextID, ProtocolScheduleAvailability, clean, "", 0, "")
}

// ProposeFileTransfer stages a controlled E2EE file transfer with secret pre-scan and
// SHA-256 hash lock into pending_owner_approval state (0 bytes leave until owner approves).
func (s *Service) ProposeFileTransfer(
	ctx context.Context,
	tenantID, accountID, peerID, groupContextID, fileName, mediaType, contentBase64, note string,
) (ExchangeRecord, error) {
	clean, _, err := ValidateFileTransferPayload(fileName, mediaType, contentBase64, note)
	if err != nil {
		return ExchangeRecord{}, err
	}
	return s.stageOutboundExchange(ctx, tenantID, accountID, peerID, groupContextID, ProtocolFileTransfer, clean, clean.FileName, clean.SizeBytes, clean.FileSHA256)
}

// ProposeTaskSync stages a lightweight collaborative task status update into
// pending_owner_approval state (0 bytes leave until owner approves).
func (s *Service) ProposeTaskSync(
	ctx context.Context,
	tenantID, accountID, peerID, groupContextID string,
	payload TaskSyncPayload,
) (ExchangeRecord, error) {
	clean, err := ValidateTaskSyncPayload(payload)
	if err != nil {
		return ExchangeRecord{}, err
	}
	return s.stageOutboundExchange(ctx, tenantID, accountID, peerID, groupContextID, ProtocolTaskSync, clean, "", 0, "")
}

func (s *Service) stageOutboundExchange(
	ctx context.Context,
	tenantID, accountID, peerID, groupContextID, protocol string,
	payload any,
	fileName string,
	fileSize int64,
	fileSHA string,
) (ExchangeRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, peerID, groupContextID, protocol, fileName, fileSHA); err != nil {
		return ExchangeRecord{}, err
	}
	if s.box == nil {
		return ExchangeRecord{}, ErrSecretBoxUnavailable
	}
	peer, found, err := s.repo.GetPeer(ctx, tenantID, accountID, peerID)
	if err != nil {
		return ExchangeRecord{}, err
	}
	if !found {
		return ExchangeRecord{}, ErrNotFound
	}
	if peer.Status == PeerStatusRevoked {
		return ExchangeRecord{}, ErrPeerRevoked
	}
	if peer.Status != PeerStatusActive {
		return ExchangeRecord{}, ErrPeerNotActive
	}
	if groupContextID != "" {
		grp, ok, gErr := s.repo.GetGroupContext(ctx, tenantID, accountID, groupContextID)
		if gErr != nil {
			return ExchangeRecord{}, gErr
		}
		if !ok {
			return ExchangeRecord{}, ErrNotFound
		}
		if err := AssertGroupIsolation(grp, s.now().UTC()); err != nil {
			return ExchangeRecord{}, err
		}
		if !slices.Contains(grp.MemberPeerIDs, peer.ID) {
			return ExchangeRecord{}, ErrInvalidInput
		}
	}

	rawPayload, payloadHash, err := CanonicalPayloadBytesAndHash(payload)
	if err != nil {
		return ExchangeRecord{}, err
	}
	exID := newID("ta2a")
	aad, err := secretbox.BuildAAD("trust_a2a_exchanges", tenantID, exID, "payload_sealed")
	if err != nil {
		return ExchangeRecord{}, ErrInvalidInput
	}
	sealed, err := s.box.SealWithAAD(rawPayload, aad)
	if err != nil {
		return ExchangeRecord{}, err
	}
	now := s.now().UTC()
	rec := ExchangeRecord{
		ID:                exID,
		TenantID:          tenantID,
		AccountID:         accountID,
		PeerID:            peer.ID,
		GroupContextID:    groupContextID,
		Direction:         DirectionOutbound,
		Protocol:          protocol,
		Status:            ExchangeStatusPendingOwnerApproval,
		DisclosureSummary: BuildDisclosureSummary(protocol, payload),
		PayloadSHA256:     payloadHash,
		PayloadSealed:     sealed,
		FileName:          fileName,
		FileSizeBytes:     fileSize,
		FileSHA256:        fileSHA,
		PayloadPreview:    buildPayloadPreview(protocol, rawPayload),
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	if s.originRoomID != nil {
		rec.OriginRoomID = *s.originRoomID
		if err := s.checkOrigin(ctx, tenantID, accountID, rec.OriginRoomID); err != nil {
			return ExchangeRecord{}, err
		}
	}
	if err := s.repo.CreateExchange(ctx, rec); err != nil {
		return ExchangeRecord{}, err
	}
	return rec, nil
}

// ApproveExchange executes the hard local owner approval gate:
//   - For outbound disclosures: verifies optional expectedPayloadSHA256 hash lock,
//     verifies active mutual peer trust, enforces Air-Gap hard-block (0 bytes sent),
//     encrypts end-to-end with peer static X25519 key (SealA2APacket), and dispatches
//     the opaque ciphertext via Companion Cloud blind mailbox (if configured) or produces
//     a sealed wire envelope for direct peer delivery.
//   - For inbound exchanges: accepts a received proposal/file.
func (s *Service) ApproveExchange(ctx context.Context, tenantID, accountID, exchangeID, expectedPayloadSHA256 string) (ExchangeRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, exchangeID, expectedPayloadSHA256); err != nil {
		return ExchangeRecord{}, err
	}
	if s.box == nil {
		return ExchangeRecord{}, ErrSecretBoxUnavailable
	}
	ex, found, err := s.repo.GetExchange(ctx, tenantID, accountID, exchangeID)
	if err != nil {
		return ExchangeRecord{}, err
	}
	if !found {
		return ExchangeRecord{}, ErrNotFound
	}
	if expected := strings.ToLower(strings.TrimSpace(expectedPayloadSHA256)); expected != "" && expected != ex.PayloadSHA256 {
		return ExchangeRecord{}, ErrPayloadHashMismatch
	}
	now := s.now().UTC()

	if ex.Direction == DirectionInbound {
		claimed, claimErr := s.repo.ClaimExchangeTransition(ctx, ExchangeTransitionInput{
			TenantID:       tenantID,
			AccountID:      accountID,
			ExchangeID:     ex.ID,
			ExpectedStatus: ExchangeStatusReceivedPendingAccept,
			NextStatus:     ExchangeStatusAccepted,
			DecidedAt:      now,
			Now:            now,
		})
		if claimErr != nil {
			return ExchangeRecord{}, claimErr
		}
		claimed.PayloadPreview = s.decryptPayloadPreview(claimed)
		return claimed, nil
	}

	if err := s.checkDisclosure(ctx, ex, strings.TrimSpace(expectedPayloadSHA256)); err != nil {
		return ExchangeRecord{}, err
	}
	if ex.Status != ExchangeStatusPendingOwnerApproval {
		return ExchangeRecord{}, ErrConflict
	}
	peer, found, err := s.repo.GetPeer(ctx, tenantID, accountID, ex.PeerID)
	if err != nil {
		return ExchangeRecord{}, err
	}
	if !found {
		return ExchangeRecord{}, ErrNotFound
	}
	if peer.Status == PeerStatusRevoked {
		return ExchangeRecord{}, ErrPeerRevoked
	}
	if peer.Status != PeerStatusActive {
		return ExchangeRecord{}, ErrPeerNotActive
	}

	link := s.resolveCompanionLink(ctx, tenantID, accountID)
	if link.AirGapped {
		s.recordBlockedAirgap(accountID, link.EndpointURL, "a2a_"+ex.Protocol)
		_, _ = s.repo.ClaimExchangeTransition(ctx, ExchangeTransitionInput{
			TenantID:       tenantID,
			AccountID:      accountID,
			ExchangeID:     ex.ID,
			ExpectedStatus: ExchangeStatusPendingOwnerApproval,
			NextStatus:     ExchangeStatusBlockedAirgap,
			Now:            now,
		})
		return ExchangeRecord{}, ErrAirGapped
	}

	id, kp, err := s.EnsureIdentity(ctx, tenantID, accountID, "")
	if err != nil {
		return ExchangeRecord{}, err
	}
	defer kp.Zeroize()

	aad, err := secretbox.BuildAAD("trust_a2a_exchanges", tenantID, ex.ID, "payload_sealed")
	if err != nil {
		return ExchangeRecord{}, ErrInvalidInput
	}
	rawPayload, err := s.box.OpenWithAAD(ex.PayloadSealed, aad)
	if err != nil {
		return ExchangeRecord{}, ErrDecryptFailed
	}

	if !matchesDisclosure(rawPayload, ex.PayloadSHA256) {
		return ExchangeRecord{}, ErrPayloadHashMismatch
	}
	peerPub, err := DecodePublicKey(peer.PeerPublicKeyB64)
	if err != nil {
		return ExchangeRecord{}, ErrInvalidInput
	}
	innerBytes, err := json.Marshal(SealedA2AEnvelopeInner{
		Version:        1,
		Protocol:       ex.Protocol,
		GroupContextID: ex.GroupContextID,
		PayloadSHA256:  ex.PayloadSHA256,
		SentAt:         now,
		Payload:        rawPayload,
	})
	if err != nil {
		return ExchangeRecord{}, err
	}
	sealedWire, err := SealA2APacket(kp, peerPub, ex.Protocol, innerBytes)
	if err != nil {
		return ExchangeRecord{}, err
	}
	wireB64 := base64.RawURLEncoding.EncodeToString(sealedWire)

	// Atomically claim the pending_owner_approval -> approved_and_sent transition
	// BEFORE depositing to Companion Cloud so concurrent approvals cannot race
	// and duplicate outbound dispatches.
	claimed, err := s.repo.ClaimExchangeTransition(ctx, ExchangeTransitionInput{
		TenantID:        tenantID,
		AccountID:       accountID,
		ExchangeID:      ex.ID,
		ExpectedStatus:  ExchangeStatusPendingOwnerApproval,
		NextStatus:      ExchangeStatusApprovedAndSent,
		Reviewed:        &ex,
		WireEnvelopeB64: wireB64,
		SetApproved:     true,
		DecidedAt:       now,
		Now:             now,
	})
	if err != nil {
		return ExchangeRecord{}, err
	}

	if strings.TrimSpace(link.EndpointURL) != "" && strings.TrimSpace(link.AuthToken) != "" && s.cloud != nil {
		cloudCtx := withPeerRelayScope(ctx, tenantID, accountID)
		rollback := func(targetStatus string) {
			claimed.Status = targetStatus
			claimed.WireEnvelopeB64 = ""
			claimed.ApprovedAt = nil
			claimed.DecidedAt = nil
			claimed.UpdatedAt = now
			_ = s.repo.UpdateExchange(ctx, claimed)
		}
		if regErr := s.cloud.RegisterHost(cloudCtx, link.EndpointURL, link.AuthToken, id.HostID, id.PublicKeyB64, kp.Private); regErr != nil {
			if errors.Is(regErr, ErrAirGapped) {
				rollback(ExchangeStatusBlockedAirgap)
			} else {
				rollback(ExchangeStatusPendingOwnerApproval)
			}
			return ExchangeRecord{}, regErr
		}
		cipherKind := "sealed_a2a"
		if ex.Protocol == ProtocolFileTransfer {
			cipherKind = "sealed_file_chunk"
		}
		deposited, cloudErr := s.cloud.DepositEnvelope(cloudCtx, link.EndpointURL, link.AuthToken, CloudDepositEnvelopeRequest{
			EnvelopeID:      ex.ID,
			SenderHostID:    id.HostID,
			SenderPublicKey: id.PublicKeyB64,
			RecipientHostID: peer.PeerHostID,
			CipherKind:      cipherKind,
			CiphertextB64:   wireB64,
		})
		if cloudErr != nil {
			if errors.Is(cloudErr, ErrAirGapped) {
				rollback(ExchangeStatusBlockedAirgap)
			} else {
				rollback(ExchangeStatusPendingOwnerApproval)
			}
			return ExchangeRecord{}, cloudErr
		}
		if deposited.EnvelopeID != "" {
			claimed.RemoteEnvelopeID = deposited.EnvelopeID
			claimed.UpdatedAt = now
			if upErr := s.repo.UpdateExchange(ctx, claimed); upErr != nil {
				return ExchangeRecord{}, upErr
			}
		}
	}

	claimed.PayloadPreview = buildPayloadPreview(claimed.Protocol, rawPayload)
	return claimed, nil
}

// RejectExchange rejects a staged outbound disclosure (0 bytes sent) or declines an incoming peer exchange.
func (s *Service) RejectExchange(ctx context.Context, tenantID, accountID, exchangeID string) (ExchangeRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, exchangeID); err != nil {
		return ExchangeRecord{}, err
	}
	ex, found, err := s.repo.GetExchange(ctx, tenantID, accountID, exchangeID)
	if err != nil {
		return ExchangeRecord{}, err
	}
	if !found {
		return ExchangeRecord{}, ErrNotFound
	}
	now := s.now().UTC()
	expectedStatus := ExchangeStatusReceivedPendingAccept
	nextStatus := ExchangeStatusRejected
	if ex.Direction == DirectionOutbound {
		expectedStatus = ExchangeStatusPendingOwnerApproval
		nextStatus = ExchangeStatusRejectedByOwner
	}
	claimed, err := s.repo.ClaimExchangeTransition(ctx, ExchangeTransitionInput{
		TenantID:       tenantID,
		AccountID:      accountID,
		ExchangeID:     ex.ID,
		ExpectedStatus: expectedStatus,
		NextStatus:     nextStatus,
		DecidedAt:      now,
		Now:            now,
	})
	if err != nil {
		return ExchangeRecord{}, err
	}
	claimed.PayloadPreview = s.decryptPayloadPreview(claimed)
	return claimed, nil
}

// ListExchanges returns outbound and inbound A2A exchanges with safe previews.
func (s *Service) ListExchanges(ctx context.Context, tenantID, accountID, peerID, status string) ([]ExchangeRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, peerID, status); err != nil {
		return nil, err
	}
	items, err := s.repo.ListExchanges(ctx, tenantID, accountID, peerID, status)
	if err != nil {
		return nil, err
	}
	for i := range items {
		items[i].PayloadPreview = s.decryptPayloadPreview(items[i])
	}
	return items, nil
}

// ReceiveInboundEnvelope authenticates senderHostID against the active trusted peer
// allowlist, decrypts the mutually-authenticated E2EE packet, validates schema &
// file SHA-256 integrity, and stages it in received_pending_accept state.
func (s *Service) ReceiveInboundEnvelope(
	ctx context.Context,
	tenantID, accountID, senderHostID, ciphertextB64, remoteEnvelopeID string,
) (ExchangeRecord, error) {
	if err := validateTrustStrings(tenantID, accountID, senderHostID, ciphertextB64, remoteEnvelopeID); err != nil {
		return ExchangeRecord{}, err
	}
	if s.box == nil {
		return ExchangeRecord{}, ErrSecretBoxUnavailable
	}
	senderHostID = strings.ToLower(strings.TrimSpace(senderHostID))
	peer, found, err := s.repo.GetPeerByHostID(ctx, tenantID, accountID, senderHostID)
	if err != nil {
		return ExchangeRecord{}, err
	}
	if !found {
		return ExchangeRecord{}, ErrPeerNotActive
	}
	if peer.Status == PeerStatusRevoked {
		return ExchangeRecord{}, ErrPeerRevoked
	}
	if peer.Status != PeerStatusActive {
		return ExchangeRecord{}, ErrPeerNotActive
	}

	_, kp, err := s.EnsureIdentity(ctx, tenantID, accountID, "")
	if err != nil {
		return ExchangeRecord{}, err
	}
	defer kp.Zeroize()

	peerPub, err := DecodePublicKey(peer.PeerPublicKeyB64)
	if err != nil {
		return ExchangeRecord{}, ErrDecryptFailed
	}
	rawCipher, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(ciphertextB64))
	if err != nil {
		rawCipher, err = base64.StdEncoding.DecodeString(strings.TrimSpace(ciphertextB64))
		if err != nil {
			return ExchangeRecord{}, ErrDecryptFailed
		}
	}

	// Authenticate against each allowed A2A protocol AAD.
	var (
		plain    []byte
		protocol string
	)
	for _, candidate := range []string{ProtocolScheduleAvailability, ProtocolFileTransfer, ProtocolTaskSync} {
		opened, openErr := OpenA2APacket(kp, peerPub, candidate, rawCipher)
		if openErr == nil {
			plain = opened
			protocol = candidate
			break
		}
	}
	if plain == nil {
		return ExchangeRecord{}, ErrDecryptFailed
	}

	var inner SealedA2AEnvelopeInner
	if err := json.Unmarshal(plain, &inner); err != nil || inner.Protocol != protocol {
		return ExchangeRecord{}, ErrDecryptFailed
	}

	var (
		validated any
		fileName  string
		fileSize  int64
		fileSHA   string
	)
	switch protocol {
	case ProtocolScheduleAvailability:
		if err := RejectForbiddenCalendarFields(inner.Payload); err != nil {
			return ExchangeRecord{}, err
		}
		var p ScheduleAvailabilityPayload
		if err := json.Unmarshal(inner.Payload, &p); err != nil {
			return ExchangeRecord{}, ErrDecryptFailed
		}
		clean, vErr := ValidateSchedulePayload(p)
		if vErr != nil {
			return ExchangeRecord{}, vErr
		}
		validated = clean
	case ProtocolFileTransfer:
		var p FileTransferPayload
		if err := json.Unmarshal(inner.Payload, &p); err != nil {
			return ExchangeRecord{}, ErrDecryptFailed
		}
		if err := VerifyFileTransferIntegrity(p); err != nil {
			return ExchangeRecord{}, err
		}
		p.FileName = strings.TrimSpace(p.FileName)
		p.MediaType = strings.TrimSpace(p.MediaType)
		p.Note = strings.TrimSpace(p.Note)
		validated = p
		fileName = p.FileName
		fileSize = p.SizeBytes
		fileSHA = p.FileSHA256
	case ProtocolTaskSync:
		var p TaskSyncPayload
		if err := json.Unmarshal(inner.Payload, &p); err != nil {
			return ExchangeRecord{}, ErrDecryptFailed
		}
		clean, vErr := ValidateTaskSyncPayload(p)
		if vErr != nil {
			return ExchangeRecord{}, vErr
		}
		validated = clean
	default:
		return ExchangeRecord{}, ErrDecryptFailed
	}

	rawValidated, payloadHash, err := CanonicalPayloadBytesAndHash(validated)
	if err != nil {
		return ExchangeRecord{}, err
	}
	exID := newID("ta2a")
	aad, err := secretbox.BuildAAD("trust_a2a_exchanges", tenantID, exID, "payload_sealed")
	if err != nil {
		return ExchangeRecord{}, ErrInvalidInput
	}
	sealedLocal, err := s.box.SealWithAAD(rawValidated, aad)
	if err != nil {
		return ExchangeRecord{}, err
	}
	storedRemoteID, remoteKey, cipherTag, err := formatInboundDedupKeys(remoteEnvelopeID, rawCipher)
	if err != nil {
		return ExchangeRecord{}, err
	}
	localGroupID := ""
	if candidateGroupID := strings.TrimSpace(inner.GroupContextID); candidateGroupID != "" && isValidTrustText(candidateGroupID) {
		if _, owned, gErr := s.repo.GetGroupContext(ctx, tenantID, accountID, candidateGroupID); gErr == nil && owned {
			localGroupID = candidateGroupID
		}
	}
	now := s.now().UTC()
	rec := ExchangeRecord{
		ID:                exID,
		TenantID:          tenantID,
		AccountID:         accountID,
		PeerID:            peer.ID,
		GroupContextID:    localGroupID,
		Direction:         DirectionInbound,
		Protocol:          protocol,
		Status:            ExchangeStatusReceivedPendingAccept,
		DisclosureSummary: BuildDisclosureSummary(protocol, validated),
		PayloadSHA256:     payloadHash,
		PayloadSealed:     sealedLocal,
		RemoteEnvelopeID:  storedRemoteID,
		FileName:          fileName,
		FileSizeBytes:     fileSize,
		FileSHA256:        fileSHA,
		PayloadPreview:    buildPayloadPreview(protocol, rawValidated),
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	if err := s.repo.CreateInboundExchangeIfNew(ctx, rec, remoteKey, cipherTag); err != nil {
		return ExchangeRecord{}, err
	}
	return rec, nil
}

// SyncWithCloud polls Companion Cloud for claimed one-time invites and pending blind
// E2EE ciphertext packets, decrypting only packets from active trusted peers.
// Hard-blocked with 0 bytes sent when Air-Gapped Mode is enabled.
func (s *Service) SyncWithCloud(ctx context.Context, tenantID, accountID string) (SyncResult, error) {
	link := s.resolveCompanionLink(ctx, tenantID, accountID)
	if link.AirGapped {
		s.recordBlockedAirgap(accountID, link.EndpointURL, "sync")
		return SyncResult{}, ErrAirGapped
	}
	now := s.now().UTC()
	if strings.TrimSpace(link.EndpointURL) == "" || strings.TrimSpace(link.AuthToken) == "" || s.cloud == nil {
		return SyncResult{SyncedAt: now}, nil
	}
	id, kp, err := s.EnsureIdentity(ctx, tenantID, accountID, "")
	if err != nil {
		return SyncResult{}, err
	}
	defer kp.Zeroize()

	cloudCtx := withPeerRelayScope(ctx, tenantID, accountID)
	if err := s.cloud.RegisterHost(cloudCtx, link.EndpointURL, link.AuthToken, id.HostID, id.PublicKeyB64, kp.Private); err != nil {
		return SyncResult{}, err
	}

	claimedCount := 0
	invites, err := s.repo.ListInvites(ctx, tenantID, accountID)
	if err != nil {
		return SyncResult{}, err
	}
	for _, inv := range invites {
		if inv.Status != InviteStatusPending || !inv.ExpiresAt.After(now) {
			continue
		}
		remote, gErr := s.cloud.GetInvite(cloudCtx, link.EndpointURL, link.AuthToken, inv.InviteCodeHash)
		if gErr != nil {
			continue
		}
		if remote.Status == InviteStatusClaimed && remote.ClaimedByHostID != "" && remote.ClaimedPublicKey != "" {
			peerPub, decErr := DecodePublicKey(remote.ClaimedPublicKey)
			if decErr != nil || HostIDFromPublicKey(peerPub) != remote.ClaimedByHostID {
				continue
			}
			existingPeer, peerExists, pErr := s.repo.GetPeerByHostID(ctx, tenantID, accountID, remote.ClaimedByHostID)
			if pErr != nil {
				continue
			}
			if peerExists && (existingPeer.Status == PeerStatusRevoked || existingPeer.Status == PeerStatusActive) {
				continue
			}
			peerName, claimOK := verifyCloudInviteClaim(kp, peerPub, inv, remote)
			if !claimOK {
				continue
			}
			peerRec := PeerRecord{
				ID:                   newID("tpeer"),
				TenantID:             tenantID,
				AccountID:            accountID,
				PeerHostID:           remote.ClaimedByHostID,
				PeerPublicKeyB64:     remote.ClaimedPublicKey,
				DisplayName:          peerName,
				SafetyFingerprint:    SafetyFingerprint(kp.Public, peerPub),
				RelayURL:             inv.RelayURL,
				Status:               PeerStatusPendingLocalConsent,
				LocalConsent:         ConsentPending,
				RemoteConsent:        ConsentApproved,
				RequireOwnerApproval: true,
				InviteID:             inv.ID,
				CreatedAt:            now,
				UpdatedAt:            now,
			}
			if peerExists {
				peerRec.ID = existingPeer.ID
				peerRec.CreatedAt = existingPeer.CreatedAt
			}
			if err := s.repo.UpsertPeer(ctx, peerRec); err == nil {
				inv.Status = InviteStatusClaimed
				inv.ClaimedByPeerID = peerRec.ID
				inv.UpdatedAt = now
				_ = s.repo.UpdateInvite(ctx, inv)
				claimedCount++
			}
		}
	}

	const maxSyncPages = 10
	receivedCount := 0
	for page := 0; page < maxSyncPages; page++ {
		envelopes, err := s.cloud.ListEnvelopes(cloudCtx, link.EndpointURL, link.AuthToken, id.HostID, 50)
		if err != nil {
			return SyncResult{}, err
		}
		if len(envelopes) == 0 {
			break
		}
		ackedInPage := 0
		for _, env := range envelopes {
			if env.CipherKind == "trust_control" {
				shouldAck, applied := s.processTrustControlEnvelope(ctx, tenantID, accountID, kp, env, now)
				if shouldAck {
					if ackErr := s.cloud.AckEnvelope(cloudCtx, link.EndpointURL, link.AuthToken, env.EnvelopeID); ackErr == nil {
						ackedInPage++
					}
				}
				if applied {
					receivedCount++
				}
				continue
			}

			senderHost := strings.ToLower(strings.TrimSpace(env.SenderHostID))
			peer, found, peerErr := s.repo.GetPeerByHostID(ctx, tenantID, accountID, senderHost)
			if peerErr != nil {
				continue
			}
			// Explicitly discard and acknowledge packets from unknown or revoked senders
			// so unauthenticated/spam envelopes can never head-of-line starve valid peers.
			if !found || peer.Status == PeerStatusRevoked {
				if ackErr := s.cloud.AckEnvelope(cloudCtx, link.EndpointURL, link.AuthToken, env.EnvelopeID); ackErr == nil {
					ackedInPage++
				}
				continue
			}
			_, recvErr := s.ReceiveInboundEnvelope(ctx, tenantID, accountID, env.SenderHostID, env.CiphertextB64, env.EnvelopeID)
			switch {
			case recvErr == nil:
				if ackErr := s.cloud.AckEnvelope(cloudCtx, link.EndpointURL, link.AuthToken, env.EnvelopeID); ackErr == nil {
					ackedInPage++
				}
				receivedCount++
			case errors.Is(recvErr, ErrDecryptFailed), errors.Is(recvErr, ErrInvalidInput), errors.Is(recvErr, ErrPeerRevoked),
				errors.Is(recvErr, ErrConflict), errors.Is(recvErr, ErrSecretScanBlocked), errors.Is(recvErr, ErrCalendarTitleLeak):
				if ackErr := s.cloud.AckEnvelope(cloudCtx, link.EndpointURL, link.AuthToken, env.EnvelopeID); ackErr == nil {
					ackedInPage++
				}
			}
		}
		if len(envelopes) < 50 || ackedInPage == 0 {
			break
		}
	}
	return SyncResult{
		ClaimedInvites:    claimedCount,
		ReceivedEnvelopes: receivedCount,
		SyncedAt:          now,
	}, nil
}

func (s *Service) processTrustControlEnvelope(
	ctx context.Context,
	tenantID, accountID string,
	kp StaticKeypair,
	env CloudEnvelopeRecord,
	now time.Time,
) (shouldAck bool, applied bool) {
	senderHost := strings.ToLower(strings.TrimSpace(env.SenderHostID))
	peer, found, err := s.repo.GetPeerByHostID(ctx, tenantID, accountID, senderHost)
	if err != nil {
		return false, false
	}
	if !found || peer.Status == PeerStatusRevoked {
		return true, false
	}
	peerPub, err := DecodePublicKey(peer.PeerPublicKeyB64)
	if err != nil || HostIDFromPublicKey(peerPub) != senderHost {
		return true, false
	}
	rawCipher, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(env.CiphertextB64))
	if err != nil {
		rawCipher, err = base64.StdEncoding.DecodeString(strings.TrimSpace(env.CiphertextB64))
		if err != nil {
			return true, false
		}
	}

	if plain, openErr := OpenA2APacket(kp, peerPub, ProtocolTrustConsentAck, rawCipher); openErr == nil {
		var receipt TrustConsentReceiptPayload
		if json.Unmarshal(plain, &receipt) != nil || receipt.Decision != "approve" {
			return true, false
		}
		if peer.Status == PeerStatusPendingRemoteConsent && peer.LocalConsent == ConsentApproved {
			ts := now
			peer.RemoteConsent = ConsentApproved
			peer.Status = PeerStatusActive
			peer.EstablishedAt = &ts
			peer.UpdatedAt = now
			if upErr := s.repo.UpsertPeer(ctx, peer); upErr != nil {
				return false, false
			}
			return true, true
		}
		return true, peer.Status == PeerStatusActive
	}

	if plain, openErr := OpenA2APacket(kp, peerPub, ProtocolTrustConsentReject, rawCipher); openErr == nil {
		var receipt TrustConsentReceiptPayload
		if json.Unmarshal(plain, &receipt) != nil || receipt.Decision != "reject" {
			return true, false
		}
		if peer.Status == PeerStatusPendingRemoteConsent {
			ts := now
			peer.RemoteConsent = ConsentRejected
			peer.Status = PeerStatusRevoked
			peer.RevokedAt = &ts
			peer.UpdatedAt = now
			if upErr := s.repo.UpsertPeer(ctx, peer); upErr != nil {
				return false, false
			}
			return true, true
		}
		return true, false
	}

	return true, false
}

func newID(prefix string) string {
	var buf [12]byte
	_, _ = rand.Read(buf[:])
	return prefix + "_" + hex.EncodeToString(buf[:])
}

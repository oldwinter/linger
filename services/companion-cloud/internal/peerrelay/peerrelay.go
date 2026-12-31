// Package peerrelay implements a clean-room, zero-knowledge peer-to-peer E2EE
// invite rendezvous, blind ciphertext mailbox, and instant peer revocation
// blocklist for Companion Cloud. It never decrypts, parses, or stores plaintext
// payloads, invite codes, calendars, files, or task metadata.
package peerrelay

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/httpx"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
	"golang.org/x/crypto/curve25519"
)

const (
	// MaxOpaqueMetadataBytes bounds client-encrypted invite metadata blobs.
	MaxOpaqueMetadataBytes = 16 * 1024
	// MaxCiphertextBytes bounds a single opaque E2EE mailbox envelope (12 MiB raw).
	MaxCiphertextBytes = 12 << 20
	// MaxRequestJSONBytes bounds decoded JSON request size for envelope deposits.
	MaxRequestJSONBytes = 17 << 20
	// DefaultInviteTTL bounds one-time invite validity when caller omits TTL.
	DefaultInviteTTL = 15 * time.Minute
	// MaxInviteTTL caps one-time invite validity to 24 hours.
	MaxInviteTTL = 24 * time.Hour
	// DefaultEnvelopeTTL bounds unacknowledged blind mailbox ciphertext retention.
	DefaultEnvelopeTTL = 72 * time.Hour
	// MaxListEnvelopesLimit caps page size for pending ciphertext fetches.
	MaxListEnvelopesLimit = 100
	// DefaultListEnvelopesLimit is the default page size for pending fetches.
	DefaultListEnvelopesLimit = 50
	// PeerHostBindProofLabel domain-separates X25519 host Proof-of-Possession MACs.
	PeerHostBindProofLabel = "linger-peer-host-bind/v1"
	// HostBindChallengeTTL bounds single-use PoP challenge lifetime.
	HostBindChallengeTTL = 2 * time.Minute
	// MaxPendingHostChallenges bounds in-memory pending PoP challenges.
	MaxPendingHostChallenges = 4096
	// MaxPendingEnvelopesPerPair caps unacknowledged pending envelopes per (sender, recipient).
	MaxPendingEnvelopesPerPair = 20
	// MaxPendingEnvelopesPerSender caps total unacknowledged pending envelopes across all recipients for one sender account.
	MaxPendingEnvelopesPerSender = 100
)

const (
	InviteStatusPending = "pending"
	InviteStatusClaimed = "claimed"
	InviteStatusRevoked = "revoked"
	InviteStatusExpired = "expired"
)

const (
	CipherKindSealedA2A       = "sealed_a2a"
	CipherKindSealedFileChunk = "sealed_file_chunk"
	CipherKindTrustControl    = "trust_control"
)

var (
	ErrInvalidInput         = errors.New("invalid peer relay request")
	ErrInvalidProof         = errors.New("invalid host key proof of possession")
	ErrHostOwnedByOther     = errors.New("host identity is already bound to another account")
	ErrHostNotOwned         = errors.New("host identity does not belong to this account")
	ErrInviteExists         = errors.New("invite code hash already exists")
	ErrInviteNotFound       = errors.New("invite not found")
	ErrInviteExpired        = errors.New("invite expired")
	ErrInviteUsed           = errors.New("invite already claimed")
	ErrInviteRevoked        = errors.New("invite revoked")
	ErrPeerRevoked          = errors.New("peer relationship has been revoked by recipient")
	ErrPeerNotFound         = errors.New("recipient peer host not found")
	ErrEnvelopeNotFound     = errors.New("envelope not found")
	ErrEnvelopeForbidden    = errors.New("envelope belongs to another host")
	ErrEnvelopeExists       = errors.New("envelope id already exists")
	ErrMailboxQuotaExceeded = errors.New("pending envelope quota exceeded for sender and recipient")
	ErrStorageQuotaExceeded = errors.New("storage quota exceeded")
)

// HostChallengeRequest starts a cryptographic Proof-of-Possession handshake to bind host_id.
type HostChallengeRequest struct {
	HostID    string `json:"host_id"`
	PublicKey string `json:"public_key"`
}

// HostChallengeResponse carries the single-use X25519 challenge parameters.
type HostChallengeResponse struct {
	ChallengeID     string `json:"challenge_id"`
	Nonce           string `json:"nonce"`
	ServerPublicKey string `json:"server_public_key"`
	ExpiresAt       string `json:"expires_at"`
}

// RegisterHostRequest binds a 32-byte X25519 static public key and derived host_id
// to the authenticated Companion Cloud user account after proving private-key possession.
type RegisterHostRequest struct {
	HostID      string `json:"host_id"`
	PublicKey   string `json:"public_key"`
	ChallengeID string `json:"challenge_id"`
	ProofB64    string `json:"proof_b64"`
}

// CreateInviteRequest registers a hashed one-time invite with client-encrypted metadata.
type CreateInviteRequest struct {
	InviteCodeHash    string `json:"invite_code_hash"`
	CreatorHostID     string `json:"creator_host_id"`
	CreatorPublicKey  string `json:"creator_public_key"`
	OpaqueMetadataB64 string `json:"opaque_metadata_b64"`
	TTLSeconds        int64  `json:"ttl_seconds,omitempty"`
	ChallengeID       string `json:"challenge_id,omitempty"`
	ProofB64          string `json:"proof_b64,omitempty"`
}

// ClaimInviteRequest atomically claims a pending one-time invite with an opaque
// encrypted mutual-consent acceptance blob.
type ClaimInviteRequest struct {
	InviteCodeHash   string `json:"invite_code_hash"`
	ClaimerHostID    string `json:"claimer_host_id"`
	ClaimerPublicKey string `json:"claimer_public_key"`
	ClaimEnvelopeB64 string `json:"claim_envelope_b64"`
	ChallengeID      string `json:"challenge_id,omitempty"`
	ProofB64         string `json:"proof_b64,omitempty"`
}

// InviteRecord is the zero-knowledge invite rendezvous view returned by the server.
type InviteRecord struct {
	InviteCodeHash    string `json:"invite_code_hash"`
	CreatorHostID     string `json:"creator_host_id"`
	CreatorPublicKey  string `json:"creator_public_key"`
	OpaqueMetadataB64 string `json:"opaque_metadata_b64"`
	Status            string `json:"status"`
	ClaimedByHostID   string `json:"claimed_by_host_id,omitempty"`
	ClaimedPublicKey  string `json:"claimed_public_key,omitempty"`
	ClaimEnvelopeB64  string `json:"claim_envelope_b64,omitempty"`
	ExpiresAt         string `json:"expires_at"`
	CreatedAt         string `json:"created_at"`
	UpdatedAt         string `json:"updated_at"`
}

// DepositEnvelopeRequest uploads one blind E2EE ciphertext frame for a peer host.
type DepositEnvelopeRequest struct {
	EnvelopeID      string `json:"envelope_id,omitempty"`
	SenderHostID    string `json:"sender_host_id"`
	SenderPublicKey string `json:"sender_public_key,omitempty"`
	RecipientHostID string `json:"recipient_host_id"`
	CipherKind      string `json:"cipher_kind"`
	CiphertextB64   string `json:"ciphertext_b64"`
	TTLSeconds      int64  `json:"ttl_seconds,omitempty"`
	ChallengeID     string `json:"challenge_id,omitempty"`
	ProofB64        string `json:"proof_b64,omitempty"`
}

// EnvelopeRecord is one opaque ciphertext packet stored in the blind mailbox.
type EnvelopeRecord struct {
	EnvelopeID      string `json:"envelope_id"`
	SenderHostID    string `json:"sender_host_id"`
	RecipientHostID string `json:"recipient_host_id"`
	CipherKind      string `json:"cipher_kind"`
	CiphertextB64   string `json:"ciphertext_b64"`
	SizeBytes       int64  `json:"size_bytes"`
	CreatedAt       string `json:"created_at"`
	ExpiresAt       string `json:"expires_at"`
}

// RevokePeerRequest blocks a peer host from depositing further ciphertexts or
// splicing live relay connections to owner_host_id and purges queued envelopes.
type RevokePeerRequest struct {
	OwnerHostID     string `json:"owner_host_id"`
	OwnerPublicKey  string `json:"owner_public_key,omitempty"`
	RevokedPeerHost string `json:"revoked_peer_host_id"`
	ChallengeID     string `json:"challenge_id,omitempty"`
	ProofB64        string `json:"proof_b64,omitempty"`
}

// RevokePeerResponse reports revocation completion and dropped mailbox packets.
type RevokePeerResponse struct {
	Revoked         bool   `json:"revoked"`
	OwnerHostID     string `json:"owner_host_id"`
	RevokedPeerHost string `json:"revoked_peer_host_id"`
	PurgedEnvelopes int64  `json:"purged_envelopes"`
	RevokedAt       string `json:"revoked_at"`
}

type hostBindChallenge struct {
	userID       string
	hostID       string
	publicKeyB64 string
	nonceB64     string
	serverPriv   []byte
	expiresAt    time.Time
}

// Service manages blind peer invite rendezvous, ciphertext envelopes, and peer revocations.
type Service struct {
	db         *storage.DB
	cfg        config.Config
	now        func() time.Time
	mu         sync.Mutex
	challenges map[string]hostBindChallenge
}

// NewService constructs a clean-room peerrelay Service backed by db.
func NewService(db *storage.DB, cfgs ...config.Config) *Service {
	cfg := config.DefaultConfig()
	if len(cfgs) > 0 {
		cfg = cfgs[0]
	}
	return &Service{
		db:         db,
		cfg:        cfg,
		now:        func() time.Time { return time.Now().UTC() },
		challenges: map[string]hostBindChallenge{},
	}
}

// SetClock overrides the wall clock for deterministic tests.
func (s *Service) SetClock(fn func() time.Time) {
	if fn != nil {
		s.now = fn
	}
}

// RegisterRoutes attaches peer rendezvous, mailbox, and revocation endpoints to mux.
func (s *Service) RegisterRoutes(mux *http.ServeMux, authSvc *auth.Service) {
	wrap := func(h http.HandlerFunc) http.HandlerFunc {
		if authSvc != nil {
			return authSvc.RequireAuth(h)
		}
		return h
	}
	mux.HandleFunc("POST /v1/peers/hosts/challenge", wrap(s.handleHostChallenge))
	mux.HandleFunc("POST /v1/peers/hosts", wrap(s.handleRegisterHost))
	mux.HandleFunc("POST /v1/peers/invites", wrap(s.handleCreateInvite))
	mux.HandleFunc("POST /v1/peers/invites/claim", wrap(s.handleClaimInvite))
	mux.HandleFunc("GET /v1/peers/invites/{invite_code_hash}", wrap(s.handleGetInvite))
	mux.HandleFunc("DELETE /v1/peers/invites/{invite_code_hash}", wrap(s.handleRevokeInvite))
	mux.HandleFunc("POST /v1/peers/envelopes", wrap(s.handleDepositEnvelope))
	mux.HandleFunc("GET /v1/peers/envelopes", wrap(s.handleListEnvelopes))
	mux.HandleFunc("POST /v1/peers/envelopes/{envelope_id}/ack", wrap(s.handleAckEnvelope))
	mux.HandleFunc("POST /v1/peers/revocations", wrap(s.handleRevokePeer))
	mux.HandleFunc("DELETE /v1/peers/revocations/{owner_host_id}/{peer_host_id}", wrap(s.handleUnblockPeer))
}

// IsPeerBlocked reports whether ownerHostID has revoked peerHostID.
// When peerHostID is empty, it reports whether ownerHostID has any active peer revocation
// (used to require authenticated peer identification on /v1/connect/{host_id}).
func (s *Service) IsPeerBlocked(ctx context.Context, ownerHostID, peerHostID string) bool {
	ownerHostID = strings.ToLower(strings.TrimSpace(ownerHostID))
	peerHostID = strings.ToLower(strings.TrimSpace(peerHostID))
	if !isValidHostID(ownerHostID) {
		return false
	}
	var count int
	if peerHostID == "" {
		err := s.db.QueryRow(ctx,
			`SELECT COUNT(*) FROM peer_trust_blocks WHERE owner_host_id = ?`,
			ownerHostID,
		).Scan(&count)
		return err == nil && count > 0
	}
	if !isValidHostID(peerHostID) {
		return false
	}
	err := s.db.QueryRow(ctx,
		`SELECT COUNT(*) FROM peer_trust_blocks WHERE owner_host_id = ? AND revoked_peer_host_id = ?`,
		ownerHostID, peerHostID,
	).Scan(&count)
	return err == nil && count > 0
}

// IsHostOwnedBy reports whether hostID is bound to userID via cryptographic PoP.
func (s *Service) IsHostOwnedBy(ctx context.Context, userID, hostID string) bool {
	userID = strings.TrimSpace(userID)
	hostID = strings.ToLower(strings.TrimSpace(hostID))
	if userID == "" || !isValidHostID(hostID) {
		return false
	}
	return s.ensureHostOwnedBy(ctx, userID, hostID) == nil
}

// BoundHostIDsForUser returns every verified peer host_id bound to userID.
func (s *Service) BoundHostIDsForUser(ctx context.Context, userID string) ([]string, error) {
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return nil, nil
	}
	rows, err := s.db.Query(ctx, `SELECT host_id FROM peer_hosts WHERE owner_user_id = ?`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var hosts []string
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			return nil, err
		}
		hosts = append(hosts, h)
	}
	return hosts, rows.Err()
}

// ComputeHostBindProof computes the X25519 + HMAC-SHA256 Proof-of-Possession MAC
// binding (challengeID, nonceB64, hostID, publicKeyB64) to hostPriv.
func ComputeHostBindProof(hostPriv, serverPub []byte, challengeID, nonceB64, hostID, publicKeyB64 string) (string, error) {
	if len(hostPriv) != 32 || len(serverPub) != 32 {
		return "", ErrInvalidInput
	}
	shared, err := curve25519.X25519(hostPriv, serverPub)
	if err != nil {
		return "", err
	}
	defer clear(shared)
	mac := hmac.New(sha256.New, shared)
	_, _ = mac.Write([]byte(PeerHostBindProofLabel + "|" + challengeID + "|" + nonceB64 + "|" + strings.ToLower(strings.TrimSpace(hostID)) + "|" + strings.TrimSpace(publicKeyB64)))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}

// IssueHostChallenge creates a single-use X25519 challenge bound to (userID, hostID, publicKeyB64).
func (s *Service) IssueHostChallenge(_ context.Context, userID, hostID, publicKeyB64 string) (*HostChallengeResponse, error) {
	userID = strings.TrimSpace(userID)
	hostID = strings.ToLower(strings.TrimSpace(hostID))
	publicKeyB64 = strings.TrimSpace(publicKeyB64)
	if userID == "" || !verifyHostKeyBinding(hostID, publicKeyB64) {
		return nil, ErrInvalidInput
	}
	serverPriv := make([]byte, 32)
	if _, err := rand.Read(serverPriv); err != nil {
		return nil, err
	}
	serverPub, err := curve25519.X25519(serverPriv, curve25519.Basepoint)
	if err != nil {
		clear(serverPriv)
		return nil, err
	}
	nonce := make([]byte, 32)
	if _, err := rand.Read(nonce); err != nil {
		clear(serverPriv)
		return nil, err
	}
	chID, err := randomID("pch_")
	if err != nil {
		clear(serverPriv)
		return nil, err
	}
	now := s.now().UTC()
	exp := now.Add(HostBindChallengeTTL)
	nonceB64 := base64.RawURLEncoding.EncodeToString(nonce)

	s.mu.Lock()
	for id, existing := range s.challenges {
		if !existing.expiresAt.After(now) {
			clear(existing.serverPriv)
			delete(s.challenges, id)
		}
	}
	if len(s.challenges) >= MaxPendingHostChallenges {
		var oldestID string
		var oldestTime time.Time
		for id, existing := range s.challenges {
			if oldestID == "" || existing.expiresAt.Before(oldestTime) {
				oldestID = id
				oldestTime = existing.expiresAt
			}
		}
		if oldestID != "" {
			clear(s.challenges[oldestID].serverPriv)
			delete(s.challenges, oldestID)
		}
	}
	s.challenges[chID] = hostBindChallenge{
		userID:       userID,
		hostID:       hostID,
		publicKeyB64: publicKeyB64,
		nonceB64:     nonceB64,
		serverPriv:   serverPriv,
		expiresAt:    exp,
	}
	s.mu.Unlock()

	return &HostChallengeResponse{
		ChallengeID:     chID,
		Nonce:           nonceB64,
		ServerPublicKey: base64.RawURLEncoding.EncodeToString(serverPub),
		ExpiresAt:       exp.Format(time.RFC3339Nano),
	}, nil
}

func (s *Service) verifyBindProof(userID, hostID string, hostPub []byte, publicKeyB64, challengeID, proofB64 string) error {
	challengeID = strings.TrimSpace(challengeID)
	proofB64 = strings.TrimSpace(proofB64)
	if challengeID == "" || proofB64 == "" || len(hostPub) != 32 {
		return ErrInvalidProof
	}
	providedProof, err := decodeStrictBase64(proofB64, sha256.Size)
	if err != nil || len(providedProof) != sha256.Size {
		return ErrInvalidProof
	}

	s.mu.Lock()
	ch, ok := s.challenges[challengeID]
	if ok {
		delete(s.challenges, challengeID)
	}
	s.mu.Unlock()
	if !ok {
		return ErrInvalidProof
	}
	defer clear(ch.serverPriv)

	if s.now().UTC().After(ch.expiresAt) ||
		ch.userID != userID ||
		ch.hostID != hostID ||
		ch.publicKeyB64 != publicKeyB64 {
		return ErrInvalidProof
	}
	shared, err := curve25519.X25519(ch.serverPriv, hostPub)
	if err != nil {
		return ErrInvalidProof
	}
	defer clear(shared)

	mac := hmac.New(sha256.New, shared)
	_, _ = mac.Write([]byte(PeerHostBindProofLabel + "|" + challengeID + "|" + ch.nonceB64 + "|" + hostID + "|" + publicKeyB64))
	if !hmac.Equal(mac.Sum(nil), providedProof) {
		return ErrInvalidProof
	}
	return nil
}

// BindHost verifies host_id == sha256(public_key)[:16] AND cryptographic X25519
// Proof-of-Possession of the host's private key before binding ownership to userID.
func (s *Service) BindHost(ctx context.Context, userID, hostID, publicKeyB64, challengeID, proofB64 string) error {
	userID = strings.TrimSpace(userID)
	hostID = strings.ToLower(strings.TrimSpace(hostID))
	publicKeyB64 = strings.TrimSpace(publicKeyB64)
	hostPub, ok := decodeAndVerifyHostKeyBinding(hostID, publicKeyB64)
	if userID == "" || !ok {
		return ErrInvalidInput
	}
	if err := s.verifyBindProof(userID, hostID, hostPub, publicKeyB64, challengeID, proofB64); err != nil {
		return err
	}
	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	return s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if _, err := lockUserForPeerRelayTx(ctx, tx, userID); err != nil {
			return err
		}
		res, insErr := tx.Exec(ctx,
			`INSERT INTO peer_hosts (host_id, owner_user_id, public_key, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (host_id) DO NOTHING`,
			hostID, userID, publicKeyB64, nowStr, nowStr,
		)
		if insErr != nil {
			return insErr
		}
		if rows, err := res.RowsAffected(); err == nil && rows > 0 {
			return nil
		}
		var existingOwner, existingPub string
		err := tx.QueryRow(ctx,
			`SELECT owner_user_id, public_key FROM peer_hosts WHERE host_id = ?`+tx.ForUpdateSuffix(),
			hostID,
		).Scan(&existingOwner, &existingPub)
		if err != nil {
			return err
		}
		if existingOwner != userID {
			return ErrHostOwnedByOther
		}
		if existingPub != publicKeyB64 {
			return ErrInvalidInput
		}
		_, updErr := tx.Exec(ctx, `UPDATE peer_hosts SET updated_at = ? WHERE host_id = ?`, nowStr, hostID)
		return updErr
	})
}

func (s *Service) ensureOrBindHost(ctx context.Context, userID, hostID, publicKeyB64, challengeID, proofB64 string) error {
	if strings.TrimSpace(challengeID) != "" || strings.TrimSpace(proofB64) != "" {
		return s.BindHost(ctx, userID, hostID, publicKeyB64, challengeID, proofB64)
	}
	return s.ensureHostOwnedBy(ctx, userID, hostID)
}

// CreateInvite registers a single-use hashed invite with opaque encrypted metadata.
func (s *Service) CreateInvite(ctx context.Context, userID string, req CreateInviteRequest) (*InviteRecord, error) {
	codeHash := strings.ToLower(strings.TrimSpace(req.InviteCodeHash))
	hostID := strings.ToLower(strings.TrimSpace(req.CreatorHostID))
	pubKey := strings.TrimSpace(req.CreatorPublicKey)
	metaB64 := strings.TrimSpace(req.OpaqueMetadataB64)

	if !isValidSHA256Hex(codeHash) || !verifyHostKeyBinding(hostID, pubKey) {
		return nil, ErrInvalidInput
	}
	metaBytes, err := decodeStrictBase64(metaB64, MaxOpaqueMetadataBytes)
	if err != nil || len(metaBytes) == 0 {
		return nil, ErrInvalidInput
	}
	if err := s.ensureOrBindHost(ctx, userID, hostID, pubKey, req.ChallengeID, req.ProofB64); err != nil {
		return nil, err
	}

	ttl := DefaultInviteTTL
	if req.TTLSeconds > 0 {
		ttl = time.Duration(req.TTLSeconds) * time.Second
		if ttl > MaxInviteTTL {
			ttl = MaxInviteTTL
		}
	}
	now := s.now().UTC()
	nowStr := now.Format(time.RFC3339Nano)
	expStr := now.Add(ttl).Format(time.RFC3339Nano)

	_, err = s.db.Exec(ctx,
		`INSERT INTO peer_invites (
			invite_code_hash, creator_user_id, creator_host_id, creator_public_key,
			opaque_metadata_b64, status, expires_at, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		codeHash, userID, hostID, pubKey, metaB64, InviteStatusPending, expStr, nowStr, nowStr,
	)
	if err != nil {
		if storage.IsUniqueViolation(err) {
			return nil, ErrInviteExists
		}
		return nil, err
	}
	return &InviteRecord{
		InviteCodeHash:    codeHash,
		CreatorHostID:     hostID,
		CreatorPublicKey:  pubKey,
		OpaqueMetadataB64: metaB64,
		Status:            InviteStatusPending,
		ExpiresAt:         expStr,
		CreatedAt:         nowStr,
		UpdatedAt:         nowStr,
	}, nil
}

// ClaimInvite atomically consumes a pending one-time invite and attaches the claimer's
// opaque encrypted mutual-consent acceptance envelope.
func (s *Service) ClaimInvite(ctx context.Context, userID string, req ClaimInviteRequest) (*InviteRecord, error) {
	codeHash := strings.ToLower(strings.TrimSpace(req.InviteCodeHash))
	claimerHost := strings.ToLower(strings.TrimSpace(req.ClaimerHostID))
	claimerPub := strings.TrimSpace(req.ClaimerPublicKey)
	claimEnv := strings.TrimSpace(req.ClaimEnvelopeB64)

	if !isValidSHA256Hex(codeHash) || !verifyHostKeyBinding(claimerHost, claimerPub) {
		return nil, ErrInvalidInput
	}
	if rawEnv, err := decodeStrictBase64(claimEnv, MaxOpaqueMetadataBytes); err != nil || len(rawEnv) == 0 {
		return nil, ErrInvalidInput
	}
	if err := s.ensureOrBindHost(ctx, userID, claimerHost, claimerPub, req.ChallengeID, req.ProofB64); err != nil {
		return nil, err
	}

	now := s.now().UTC()
	nowStr := now.Format(time.RFC3339Nano)
	var out InviteRecord

	err := s.db.WithTx(ctx, func(tx *storage.Tx) error {
		var (
			creatorUser string
			expiresStr  string
		)
		err := tx.QueryRow(ctx,
			`SELECT invite_code_hash, creator_user_id, creator_host_id, creator_public_key,
			        opaque_metadata_b64, status, claimed_by_host_id, claimed_public_key,
			        claim_envelope_b64, expires_at, created_at, updated_at
			 FROM peer_invites
			 WHERE invite_code_hash = ?`+tx.ForUpdateSuffix(),
			codeHash,
		).Scan(
			&out.InviteCodeHash, &creatorUser, &out.CreatorHostID, &out.CreatorPublicKey,
			&out.OpaqueMetadataB64, &out.Status, &out.ClaimedByHostID, &out.ClaimedPublicKey,
			&out.ClaimEnvelopeB64, &expiresStr, &out.CreatedAt, &out.UpdatedAt,
		)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrInviteNotFound
			}
			return err
		}
		if out.CreatorHostID == claimerHost {
			return ErrInvalidInput
		}
		if out.Status == InviteStatusRevoked {
			return ErrInviteRevoked
		}
		if out.Status == InviteStatusClaimed {
			return ErrInviteUsed
		}
		expiresAt, parseErr := time.Parse(time.RFC3339Nano, expiresStr)
		if parseErr != nil || !expiresAt.After(now) {
			_, _ = tx.Exec(ctx,
				`UPDATE peer_invites SET status = ?, updated_at = ? WHERE invite_code_hash = ?`,
				InviteStatusExpired, nowStr, codeHash,
			)
			return ErrInviteExpired
		}
		if out.Status != InviteStatusPending {
			return ErrInviteExpired
		}
		res, updErr := tx.Exec(ctx,
			`UPDATE peer_invites
			 SET status = ?, claimed_by_user_id = ?, claimed_by_host_id = ?,
			     claimed_public_key = ?, claim_envelope_b64 = ?, updated_at = ?
			 WHERE invite_code_hash = ? AND status = ?`,
			InviteStatusClaimed, userID, claimerHost, claimerPub, claimEnv, nowStr,
			codeHash, InviteStatusPending,
		)
		if updErr != nil {
			return updErr
		}
		affected, _ := res.RowsAffected()
		if affected == 0 {
			return ErrInviteUsed
		}
		out.Status = InviteStatusClaimed
		out.ClaimedByHostID = claimerHost
		out.ClaimedPublicKey = claimerPub
		out.ClaimEnvelopeB64 = claimEnv
		out.ExpiresAt = expiresStr
		out.UpdatedAt = nowStr
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// GetInvite fetches invite status for its creator or claimer.
func (s *Service) GetInvite(ctx context.Context, userID, codeHash string) (*InviteRecord, error) {
	codeHash = strings.ToLower(strings.TrimSpace(codeHash))
	if !isValidSHA256Hex(codeHash) {
		return nil, ErrInvalidInput
	}
	var (
		rec           InviteRecord
		creatorUser   string
		claimedByUser string
	)
	err := s.db.QueryRow(ctx,
		`SELECT invite_code_hash, creator_user_id, creator_host_id, creator_public_key,
		        opaque_metadata_b64, status, claimed_by_user_id, claimed_by_host_id,
		        claimed_public_key, claim_envelope_b64, expires_at, created_at, updated_at
		 FROM peer_invites WHERE invite_code_hash = ?`,
		codeHash,
	).Scan(
		&rec.InviteCodeHash, &creatorUser, &rec.CreatorHostID, &rec.CreatorPublicKey,
		&rec.OpaqueMetadataB64, &rec.Status, &claimedByUser, &rec.ClaimedByHostID,
		&rec.ClaimedPublicKey, &rec.ClaimEnvelopeB64, &rec.ExpiresAt, &rec.CreatedAt, &rec.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrInviteNotFound
		}
		return nil, err
	}
	if creatorUser != userID && claimedByUser != userID {
		return nil, ErrInviteNotFound
	}
	if rec.Status == InviteStatusPending {
		if exp, parseErr := time.Parse(time.RFC3339Nano, rec.ExpiresAt); parseErr == nil && !exp.After(s.now().UTC()) {
			rec.Status = InviteStatusExpired
		}
	}
	return &rec, nil
}

// RevokeInvite cancels a pending invite owned by userID.
func (s *Service) RevokeInvite(ctx context.Context, userID, codeHash string) error {
	codeHash = strings.ToLower(strings.TrimSpace(codeHash))
	if !isValidSHA256Hex(codeHash) {
		return ErrInvalidInput
	}
	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	res, err := s.db.Exec(ctx,
		`UPDATE peer_invites SET status = ?, updated_at = ?
		 WHERE invite_code_hash = ? AND creator_user_id = ? AND status = ?`,
		InviteStatusRevoked, nowStr, codeHash, userID, InviteStatusPending,
	)
	if err != nil {
		return err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		var exists int
		if qErr := s.db.QueryRow(ctx,
			`SELECT COUNT(*) FROM peer_invites WHERE invite_code_hash = ? AND creator_user_id = ?`,
			codeHash, userID,
		).Scan(&exists); qErr != nil {
			return qErr
		}
		if exists == 0 {
			return ErrInviteNotFound
		}
	}
	return nil
}

// DepositEnvelope stores an opaque E2EE ciphertext frame for recipient_host_id
// unless the recipient has revoked sender_host_id.
func (s *Service) DepositEnvelope(ctx context.Context, userID string, req DepositEnvelopeRequest) (*EnvelopeRecord, error) {
	senderHost := strings.ToLower(strings.TrimSpace(req.SenderHostID))
	recipientHost := strings.ToLower(strings.TrimSpace(req.RecipientHostID))
	cipherKind := strings.TrimSpace(req.CipherKind)
	cipherB64 := strings.TrimSpace(req.CiphertextB64)

	if !isValidHostID(senderHost) || !isValidHostID(recipientHost) || senderHost == recipientHost {
		return nil, ErrInvalidInput
	}
	if !isValidCipherKind(cipherKind) {
		return nil, ErrInvalidInput
	}
	rawCipher, err := decodeStrictBase64(cipherB64, MaxCiphertextBytes)
	if err != nil || len(rawCipher) == 0 {
		return nil, ErrInvalidInput
	}

	if strings.TrimSpace(req.ChallengeID) != "" || strings.TrimSpace(req.ProofB64) != "" {
		if err := s.BindHost(ctx, userID, senderHost, req.SenderPublicKey, req.ChallengeID, req.ProofB64); err != nil {
			return nil, err
		}
	}

	envID := strings.TrimSpace(req.EnvelopeID)
	if envID == "" {
		var idErr error
		envID, idErr = randomID("penv_")
		if idErr != nil {
			return nil, idErr
		}
	} else if !isValidEnvelopeID(envID) {
		return nil, ErrInvalidInput
	}

	ttl := DefaultEnvelopeTTL
	if req.TTLSeconds > 0 {
		ttl = time.Duration(req.TTLSeconds) * time.Second
		if ttl > 7*24*time.Hour {
			ttl = 7 * 24 * time.Hour
		}
	}
	now := s.now().UTC()
	nowStr := now.Format(time.RFC3339Nano)
	expStr := now.Add(ttl).Format(time.RFC3339Nano)
	incomingBilledBytes := int64(len(cipherB64)) + int64(len(envID))

	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		// Global companion-cloud lock DAG: users -> peer_hosts(ORDER BY host_id ASC) -> peer_trust_blocks / peer_envelopes.
		dbPlan, lockErr := lockUserForPeerRelayTx(ctx, tx, userID)
		if lockErr != nil {
			return lockErr
		}
		owners, lockErr := lockPeerHostsOrderedTx(ctx, tx, senderHost, recipientHost)
		if lockErr != nil {
			return lockErr
		}
		if owners[senderHost] != userID {
			return ErrHostNotOwned
		}
		if _, exists := owners[recipientHost]; !exists {
			return ErrPeerNotFound
		}

		var blockedCount int
		if bErr := tx.QueryRow(ctx,
			`SELECT COUNT(*) FROM peer_trust_blocks
			 WHERE owner_host_id = ? AND revoked_peer_host_id = ?`,
			recipientHost, senderHost,
		).Scan(&blockedCount); bErr != nil {
			return bErr
		}
		if blockedCount > 0 {
			return ErrPeerRevoked
		}

		var pendingCount int
		if qErr := tx.QueryRow(ctx,
			`SELECT COUNT(*) FROM peer_envelopes
			 WHERE sender_host_id = ?
			   AND recipient_host_id = ?
			   AND acked_at IS NULL
			   AND expires_at > ?`,
			senderHost, recipientHost, nowStr,
		).Scan(&pendingCount); qErr != nil {
			return qErr
		}
		if pendingCount >= MaxPendingEnvelopesPerPair {
			return ErrMailboxQuotaExceeded
		}

		var (
			senderPendingCount int
			senderPendingBytes int64
		)
		if qErr := tx.QueryRow(ctx, pendingEnvelopeBilledBytesQuery(tx.Driver()), userID, nowStr).Scan(&senderPendingCount, &senderPendingBytes); qErr != nil {
			return qErr
		}
		if senderPendingCount >= MaxPendingEnvelopesPerSender {
			return ErrMailboxQuotaExceeded
		}
		quota := s.cfg.QuotaFor(effectivePlanForDeposit(ctx, userID, dbPlan))
		if quota.StorageQuotaBytes >= 0 &&
			(senderPendingBytes > quota.StorageQuotaBytes || incomingBilledBytes > quota.StorageQuotaBytes-senderPendingBytes) {
			return ErrStorageQuotaExceeded
		}

		_, insErr := tx.Exec(ctx,
			`INSERT INTO peer_envelopes (
				envelope_id, sender_user_id, sender_host_id, recipient_host_id,
				cipher_kind, ciphertext_b64, size_bytes, expires_at, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			envID, userID, senderHost, recipientHost,
			cipherKind, cipherB64, int64(len(rawCipher)), expStr, nowStr,
		)
		if insErr != nil {
			if storage.IsUniqueViolation(insErr) {
				return ErrEnvelopeExists
			}
			return insErr
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &EnvelopeRecord{
		EnvelopeID:      envID,
		SenderHostID:    senderHost,
		RecipientHostID: recipientHost,
		CipherKind:      cipherKind,
		CiphertextB64:   cipherB64,
		SizeBytes:       int64(len(rawCipher)),
		CreatedAt:       nowStr,
		ExpiresAt:       expStr,
	}, nil
}

// ListEnvelopes returns pending unacknowledged E2EE ciphertext packets for hostID.
func (s *Service) ListEnvelopes(ctx context.Context, userID, hostID string, limit int) ([]EnvelopeRecord, error) {
	hostID = strings.ToLower(strings.TrimSpace(hostID))
	if !isValidHostID(hostID) {
		return nil, ErrInvalidInput
	}
	if err := s.ensureHostOwnedBy(ctx, userID, hostID); err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = DefaultListEnvelopesLimit
	}
	if limit > MaxListEnvelopesLimit {
		limit = MaxListEnvelopesLimit
	}
	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	rows, err := s.db.Query(ctx,
		`SELECT envelope_id, sender_host_id, recipient_host_id, cipher_kind,
		        ciphertext_b64, size_bytes, created_at, expires_at
		 FROM (
		     SELECT e.envelope_id, e.sender_host_id, e.recipient_host_id, e.cipher_kind,
		            e.ciphertext_b64, e.size_bytes, e.created_at, e.expires_at,
		            ROW_NUMBER() OVER (PARTITION BY e.sender_host_id ORDER BY e.created_at ASC, e.envelope_id ASC) AS sender_rank
		     FROM peer_envelopes e
		     LEFT JOIN peer_trust_blocks b
		       ON b.owner_host_id = e.recipient_host_id
		      AND b.revoked_peer_host_id = e.sender_host_id
		     WHERE e.recipient_host_id = ?
		       AND e.acked_at IS NULL
		       AND e.expires_at > ?
		       AND b.owner_host_id IS NULL
		 ) ranked
		 ORDER BY sender_rank ASC, created_at ASC, envelope_id ASC
		 LIMIT ?`,
		hostID, nowStr, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []EnvelopeRecord{}
	for rows.Next() {
		var rec EnvelopeRecord
		if err := rows.Scan(
			&rec.EnvelopeID, &rec.SenderHostID, &rec.RecipientHostID, &rec.CipherKind,
			&rec.CiphertextB64, &rec.SizeBytes, &rec.CreatedAt, &rec.ExpiresAt,
		); err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// AckEnvelope marks a delivered envelope as acknowledged and purges its ciphertext.
func (s *Service) AckEnvelope(ctx context.Context, userID, envelopeID string) error {
	envelopeID = strings.TrimSpace(envelopeID)
	if !isValidEnvelopeID(envelopeID) {
		return ErrInvalidInput
	}
	var recipientHost string
	err := s.db.QueryRow(ctx,
		`SELECT recipient_host_id FROM peer_envelopes WHERE envelope_id = ?`,
		envelopeID,
	).Scan(&recipientHost)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrEnvelopeNotFound
		}
		return err
	}
	if err := s.ensureHostOwnedBy(ctx, userID, recipientHost); err != nil {
		return ErrEnvelopeForbidden
	}
	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	_, err = s.db.Exec(ctx,
		`UPDATE peer_envelopes SET acked_at = ?, ciphertext_b64 = '' WHERE envelope_id = ?`,
		nowStr, envelopeID,
	)
	return err
}

// RevokePeer immediately blocks revoked_peer_host_id on owner_host_id and purges
// any undelivered ciphertext envelopes between them.
func (s *Service) RevokePeer(ctx context.Context, userID string, req RevokePeerRequest) (*RevokePeerResponse, error) {
	ownerHost := strings.ToLower(strings.TrimSpace(req.OwnerHostID))
	peerHost := strings.ToLower(strings.TrimSpace(req.RevokedPeerHost))
	if !isValidHostID(ownerHost) || !isValidHostID(peerHost) || ownerHost == peerHost {
		return nil, ErrInvalidInput
	}
	if strings.TrimSpace(req.ChallengeID) != "" || strings.TrimSpace(req.ProofB64) != "" {
		if err := s.BindHost(ctx, userID, ownerHost, req.OwnerPublicKey, req.ChallengeID, req.ProofB64); err != nil {
			return nil, err
		}
	}

	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	var purged int64
	err := s.db.WithTx(ctx, func(tx *storage.Tx) error {
		// Global companion-cloud lock DAG: users -> peer_hosts(ORDER BY host_id ASC) -> peer_trust_blocks / peer_envelopes.
		if _, lockErr := lockUserForPeerRelayTx(ctx, tx, userID); lockErr != nil {
			return lockErr
		}
		owners, lockErr := lockPeerHostsOrderedTx(ctx, tx, ownerHost, peerHost)
		if lockErr != nil {
			return lockErr
		}
		if owners[ownerHost] != userID {
			return ErrHostNotOwned
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO peer_trust_blocks (owner_host_id, owner_user_id, revoked_peer_host_id, revoked_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(owner_host_id, revoked_peer_host_id) DO UPDATE SET revoked_at = excluded.revoked_at`,
			ownerHost, userID, peerHost, nowStr,
		); err != nil {
			return err
		}
		res, err := tx.Exec(ctx,
			`DELETE FROM peer_envelopes
			 WHERE (recipient_host_id = ? AND sender_host_id = ?)
			    OR (recipient_host_id = ? AND sender_host_id = ?)`,
			ownerHost, peerHost, peerHost, ownerHost,
		)
		if err != nil {
			return err
		}
		purged, _ = res.RowsAffected()
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &RevokePeerResponse{
		Revoked:         true,
		OwnerHostID:     ownerHost,
		RevokedPeerHost: peerHost,
		PurgedEnvelopes: purged,
		RevokedAt:       nowStr,
	}, nil
}

// UnblockPeer removes a peer blocklist entry so a brand-new mutual invite can later succeed.
func (s *Service) UnblockPeer(ctx context.Context, userID, ownerHost, peerHost string) error {
	ownerHost = strings.ToLower(strings.TrimSpace(ownerHost))
	peerHost = strings.ToLower(strings.TrimSpace(peerHost))
	if !isValidHostID(ownerHost) || !isValidHostID(peerHost) {
		return ErrInvalidInput
	}
	return s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if _, lockErr := lockUserForPeerRelayTx(ctx, tx, userID); lockErr != nil {
			return lockErr
		}
		owners, lockErr := lockPeerHostsOrderedTx(ctx, tx, ownerHost, peerHost)
		if lockErr != nil {
			return lockErr
		}
		if owners[ownerHost] != userID {
			return ErrHostNotOwned
		}
		_, err := tx.Exec(ctx,
			`DELETE FROM peer_trust_blocks WHERE owner_host_id = ? AND owner_user_id = ? AND revoked_peer_host_id = ?`,
			ownerHost, userID, peerHost,
		)
		return err
	})
}

func lockUserForPeerRelayTx(ctx context.Context, tx *storage.Tx, userID string) (string, error) {
	var plan string
	err := tx.QueryRow(ctx,
		`SELECT plan FROM users WHERE id = ?`+tx.ForUpdateSuffix(),
		userID,
	).Scan(&plan)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", ErrHostNotOwned
		}
		return "", err
	}
	return plan, nil
}

func lockPeerHostsOrderedTx(ctx context.Context, tx *storage.Tx, hostIDs ...string) (map[string]string, error) {
	unique := make([]string, 0, len(hostIDs))
	seen := make(map[string]struct{}, len(hostIDs))
	for _, h := range hostIDs {
		h = strings.ToLower(strings.TrimSpace(h))
		if h == "" {
			continue
		}
		if _, dup := seen[h]; dup {
			continue
		}
		seen[h] = struct{}{}
		unique = append(unique, h)
	}
	owners := make(map[string]string, len(unique))
	if len(unique) == 0 {
		return owners, nil
	}
	sort.Strings(unique)

	placeholders := make([]string, len(unique))
	args := make([]any, len(unique))
	for i, h := range unique {
		placeholders[i] = "?"
		args[i] = h
	}
	query := `SELECT host_id, owner_user_id FROM peer_hosts WHERE host_id IN (` +
		strings.Join(placeholders, ", ") + `) ORDER BY host_id ASC` + tx.ForUpdateSuffix()
	rows, err := tx.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var hostID, ownerID string
		if scanErr := rows.Scan(&hostID, &ownerID); scanErr != nil {
			_ = rows.Close()
			return nil, scanErr
		}
		owners[hostID] = ownerID
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	return owners, nil
}

func effectivePlanForDeposit(ctx context.Context, userID, dbPlan string) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok && p.UserID == userID && p.Plan != "" {
		if dbPlan == config.PlanFree || p.Plan == config.PlanFree {
			return config.PlanFree
		}
		return p.Plan
	}
	return dbPlan
}

func pendingEnvelopeBilledBytesQuery(driver storage.Driver) string {
	if driver == storage.DriverPostgres {
		return `SELECT COUNT(*), COALESCE(SUM(
			OCTET_LENGTH(ciphertext_b64) + OCTET_LENGTH(envelope_id)
		), 0) FROM peer_envelopes
		WHERE sender_user_id = ?
		  AND acked_at IS NULL
		  AND expires_at > ?`
	}
	return `SELECT COUNT(*), COALESCE(SUM(
		LENGTH(CAST(ciphertext_b64 AS BLOB)) + LENGTH(CAST(envelope_id AS BLOB))
	), 0) FROM peer_envelopes
	WHERE sender_user_id = ?
	  AND acked_at IS NULL
	  AND expires_at > ?`
}

func (s *Service) ensureHostOwnedBy(ctx context.Context, userID, hostID string) error {
	var owner string
	err := s.db.QueryRow(ctx, `SELECT owner_user_id FROM peer_hosts WHERE host_id = ?`, hostID).Scan(&owner)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrHostNotOwned
		}
		return err
	}
	if owner != userID {
		return ErrHostNotOwned
	}
	return nil
}

func (s *Service) handleHostChallenge(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req HostChallengeRequest
	if err := httpx.DecodeJSON(r, 8*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	ch, err := s.IssueHostChallenge(r.Context(), p.UserID, req.HostID, req.PublicKey)
	if err != nil {
		s.writeError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, ch)
}

func (s *Service) handleRegisterHost(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req RegisterHostRequest
	if err := httpx.DecodeJSON(r, 8*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	if err := s.BindHost(r.Context(), p.UserID, req.HostID, req.PublicKey, req.ChallengeID, req.ProofB64); err != nil {
		s.writeError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"bound":   true,
		"host_id": strings.ToLower(strings.TrimSpace(req.HostID)),
	})
}

func (s *Service) handleCreateInvite(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req CreateInviteRequest
	if err := httpx.DecodeJSON(r, 64*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	rec, err := s.CreateInvite(r.Context(), p.UserID, req)
	if err != nil {
		s.writeError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, rec)
}

func (s *Service) handleClaimInvite(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req ClaimInviteRequest
	if err := httpx.DecodeJSON(r, 64*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	rec, err := s.ClaimInvite(r.Context(), p.UserID, req)
	if err != nil {
		s.writeError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, rec)
}

func (s *Service) handleGetInvite(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	rec, err := s.GetInvite(r.Context(), p.UserID, r.PathValue("invite_code_hash"))
	if err != nil {
		s.writeError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, rec)
}

func (s *Service) handleRevokeInvite(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	if err := s.RevokeInvite(r.Context(), p.UserID, r.PathValue("invite_code_hash")); err != nil {
		s.writeError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"revoked": true})
}

func (s *Service) handleDepositEnvelope(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req DepositEnvelopeRequest
	if err := httpx.DecodeJSON(r, MaxRequestJSONBytes, &req); err != nil {
		if errors.Is(err, httpx.ErrBodyTooLarge) {
			httpx.WriteError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", err.Error())
			return
		}
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	rec, err := s.DepositEnvelope(r.Context(), p.UserID, req)
	if err != nil {
		s.writeError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, rec)
}

func (s *Service) handleListEnvelopes(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	hostID := r.URL.Query().Get("host_id")
	limit := DefaultListEnvelopesLimit
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed <= 0 {
			httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid limit")
			return
		}
		limit = parsed
	}
	envelopes, err := s.ListEnvelopes(r.Context(), p.UserID, hostID, limit)
	if err != nil {
		s.writeError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"envelopes": envelopes})
}

func (s *Service) handleAckEnvelope(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	if err := s.AckEnvelope(r.Context(), p.UserID, r.PathValue("envelope_id")); err != nil {
		s.writeError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"acked": true})
}

func (s *Service) handleRevokePeer(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req RevokePeerRequest
	if err := httpx.DecodeJSON(r, 8*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	resp, err := s.RevokePeer(r.Context(), p.UserID, req)
	if err != nil {
		s.writeError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

func (s *Service) handleUnblockPeer(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	if err := s.UnblockPeer(r.Context(), p.UserID, r.PathValue("owner_host_id"), r.PathValue("peer_host_id")); err != nil {
		s.writeError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"unblocked": true})
}

func (s *Service) writeError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrInvalidInput):
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, ErrInvalidProof):
		httpx.WriteError(w, http.StatusForbidden, "INVALID_HOST_PROOF", err.Error())
	case errors.Is(err, ErrHostOwnedByOther):
		httpx.WriteError(w, http.StatusForbidden, "HOST_OWNED_BY_OTHER", err.Error())
	case errors.Is(err, ErrHostNotOwned), errors.Is(err, ErrEnvelopeForbidden):
		httpx.WriteError(w, http.StatusForbidden, "HOST_FORBIDDEN", err.Error())
	case errors.Is(err, ErrPeerRevoked):
		httpx.WriteError(w, http.StatusForbidden, "PEER_REVOKED", err.Error())
	case errors.Is(err, ErrInviteNotFound), errors.Is(err, ErrEnvelopeNotFound), errors.Is(err, ErrPeerNotFound):
		httpx.WriteError(w, http.StatusNotFound, "NOT_FOUND", err.Error())
	case errors.Is(err, ErrInviteExists):
		httpx.WriteError(w, http.StatusConflict, "INVITE_EXISTS", err.Error())
	case errors.Is(err, ErrEnvelopeExists):
		httpx.WriteError(w, http.StatusConflict, "ENVELOPE_EXISTS", err.Error())
	case errors.Is(err, ErrMailboxQuotaExceeded):
		httpx.WriteError(w, http.StatusTooManyRequests, "MAILBOX_QUOTA_EXCEEDED", err.Error())
	case errors.Is(err, ErrStorageQuotaExceeded):
		httpx.WriteError(w, http.StatusPaymentRequired, "STORAGE_QUOTA_EXCEEDED", err.Error())
	case errors.Is(err, ErrInviteUsed):
		httpx.WriteError(w, http.StatusConflict, "INVITE_ALREADY_USED", err.Error())
	case errors.Is(err, ErrInviteRevoked):
		httpx.WriteError(w, http.StatusGone, "INVITE_REVOKED", err.Error())
	case errors.Is(err, ErrInviteExpired):
		httpx.WriteError(w, http.StatusGone, "INVITE_EXPIRED", err.Error())
	default:
		httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "peer relay operation failed")
	}
}

func isValidHostID(hostID string) bool {
	if len(hostID) != 32 {
		return false
	}
	for i := 0; i < len(hostID); i++ {
		c := hostID[i]
		if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') {
			continue
		}
		return false
	}
	return true
}

func isValidSHA256Hex(v string) bool {
	if len(v) != 64 {
		return false
	}
	for i := 0; i < len(v); i++ {
		c := v[i]
		if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') {
			continue
		}
		return false
	}
	return true
}

func isValidCipherKind(kind string) bool {
	switch kind {
	case CipherKindSealedA2A, CipherKindSealedFileChunk, CipherKindTrustControl:
		return true
	default:
		return false
	}
}

func isValidEnvelopeID(id string) bool {
	if id == "" || len(id) > 96 || !utf8.ValidString(id) {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '-' || c == '.' || c == ':' {
			continue
		}
		return false
	}
	return true
}

func verifyHostKeyBinding(hostID, publicKeyB64 string) bool {
	_, ok := decodeAndVerifyHostKeyBinding(hostID, publicKeyB64)
	return ok
}

func decodeAndVerifyHostKeyBinding(hostID, publicKeyB64 string) ([]byte, bool) {
	if !isValidHostID(hostID) || publicKeyB64 == "" {
		return nil, false
	}
	pub, err := base64.RawURLEncoding.DecodeString(publicKeyB64)
	if err != nil || len(pub) != 32 {
		pub, err = base64.StdEncoding.DecodeString(publicKeyB64)
		if err != nil || len(pub) != 32 {
			return nil, false
		}
	}
	sum := sha256.Sum256(pub)
	if hex.EncodeToString(sum[:16]) != hostID {
		return nil, false
	}
	return pub, true
}

func decodeStrictBase64(raw string, maxDecodedBytes int) ([]byte, error) {
	if raw == "" {
		return nil, ErrInvalidInput
	}
	if base64.StdEncoding.DecodedLen(len(raw)) > maxDecodedBytes+4 {
		return nil, ErrInvalidInput
	}
	decoded, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		decoded, err = base64.StdEncoding.DecodeString(raw)
		if err != nil {
			return nil, ErrInvalidInput
		}
	}
	if len(decoded) > maxDecodedBytes {
		return nil, ErrInvalidInput
	}
	return decoded, nil
}

func randomID(prefix string) (string, error) {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(buf), nil
}

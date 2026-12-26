package trustnet

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
	"golang.org/x/crypto/curve25519"
)

const (
	defaultPeerHTTPTimeout = 20 * time.Second
	maxPeerResponseBytes   = 20 << 20
	peerHostBindProofLabel = "linger-peer-host-bind/v1"
)

// CloudHostBindChallenge mirrors Companion Cloud POST /v1/peers/hosts/challenge response.
type CloudHostBindChallenge struct {
	ChallengeID     string `json:"challenge_id"`
	Nonce           string `json:"nonce"`
	ServerPublicKey string `json:"server_public_key"`
	ExpiresAt       string `json:"expires_at"`
}

// ComputeHostBindProof computes the X25519 + HMAC-SHA256 Proof-of-Possession binding
// (challengeID, nonce, hostID, publicKey) to the caller's X25519 private key.
func ComputeHostBindProof(
	hostPriv, serverPub []byte,
	challengeID, nonceB64, hostID, publicKeyB64 string,
) (string, error) {
	if len(hostPriv) != x25519KeyBytes || len(serverPub) != x25519KeyBytes {
		return "", ErrInvalidInput
	}
	shared, err := curve25519.X25519(hostPriv, serverPub)
	if err != nil {
		return "", err
	}
	defer clear(shared)
	mac := hmac.New(sha256.New, shared)
	_, _ = mac.Write([]byte(peerHostBindProofLabel + "|" + challengeID + "|" + nonceB64 + "|" + strings.ToLower(strings.TrimSpace(hostID)) + "|" + strings.TrimSpace(publicKeyB64)))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}

// CloudInviteRequest mirrors Companion Cloud POST /v1/peers/invites.
type CloudInviteRequest struct {
	InviteCodeHash    string `json:"invite_code_hash"`
	CreatorHostID     string `json:"creator_host_id"`
	CreatorPublicKey  string `json:"creator_public_key"`
	OpaqueMetadataB64 string `json:"opaque_metadata_b64"`
	TTLSeconds        int64  `json:"ttl_seconds,omitempty"`
}

// CloudClaimInviteRequest mirrors Companion Cloud POST /v1/peers/invites/claim.
type CloudClaimInviteRequest struct {
	InviteCodeHash   string `json:"invite_code_hash"`
	ClaimerHostID    string `json:"claimer_host_id"`
	ClaimerPublicKey string `json:"claimer_public_key"`
	ClaimEnvelopeB64 string `json:"claim_envelope_b64"`
}

// CloudInviteRecord mirrors Companion Cloud invite rendezvous response.
type CloudInviteRecord struct {
	InviteCodeHash    string `json:"invite_code_hash"`
	CreatorHostID     string `json:"creator_host_id"`
	CreatorPublicKey  string `json:"creator_public_key"`
	OpaqueMetadataB64 string `json:"opaque_metadata_b64"`
	Status            string `json:"status"`
	ClaimedByHostID   string `json:"claimed_by_host_id,omitempty"`
	ClaimedPublicKey  string `json:"claimed_public_key,omitempty"`
	ClaimEnvelopeB64  string `json:"claim_envelope_b64,omitempty"`
	ExpiresAt         string `json:"expires_at"`
}

// CloudDepositEnvelopeRequest mirrors Companion Cloud POST /v1/peers/envelopes.
type CloudDepositEnvelopeRequest struct {
	EnvelopeID      string `json:"envelope_id,omitempty"`
	SenderHostID    string `json:"sender_host_id"`
	SenderPublicKey string `json:"sender_public_key,omitempty"`
	RecipientHostID string `json:"recipient_host_id"`
	CipherKind      string `json:"cipher_kind"`
	CiphertextB64   string `json:"ciphertext_b64"`
	TTLSeconds      int64  `json:"ttl_seconds,omitempty"`
}

// CloudEnvelopeRecord mirrors Companion Cloud blind mailbox envelope records.
type CloudEnvelopeRecord struct {
	EnvelopeID      string `json:"envelope_id"`
	SenderHostID    string `json:"sender_host_id"`
	RecipientHostID string `json:"recipient_host_id"`
	CipherKind      string `json:"cipher_kind"`
	CiphertextB64   string `json:"ciphertext_b64"`
	SizeBytes       int64  `json:"size_bytes"`
	CreatedAt       string `json:"created_at"`
	ExpiresAt       string `json:"expires_at"`
}

// CloudRevokePeerRequest mirrors Companion Cloud POST /v1/peers/revocations.
type CloudRevokePeerRequest struct {
	OwnerHostID     string `json:"owner_host_id"`
	OwnerPublicKey  string `json:"owner_public_key,omitempty"`
	RevokedPeerHost string `json:"revoked_peer_host_id"`
}

// PeerRelayClient abstracts outbound blind peer relay calls so tests can inject
// either real Companion Cloud servers or deterministic fakes.
type PeerRelayClient interface {
	RegisterHost(ctx context.Context, endpoint, bearer, hostID, publicKey string, hostPriv []byte) error
	CreateInvite(ctx context.Context, endpoint, bearer string, req CloudInviteRequest) (CloudInviteRecord, error)
	ClaimInvite(ctx context.Context, endpoint, bearer string, req CloudClaimInviteRequest) (CloudInviteRecord, error)
	GetInvite(ctx context.Context, endpoint, bearer, codeHash string) (CloudInviteRecord, error)
	RevokeInvite(ctx context.Context, endpoint, bearer, codeHash string) error
	DepositEnvelope(ctx context.Context, endpoint, bearer string, req CloudDepositEnvelopeRequest) (CloudEnvelopeRecord, error)
	ListEnvelopes(ctx context.Context, endpoint, bearer, hostID string, limit int) ([]CloudEnvelopeRecord, error)
	AckEnvelope(ctx context.Context, endpoint, bearer, envelopeID string) error
	RevokePeer(ctx context.Context, endpoint, bearer string, req CloudRevokePeerRequest) error
}

// HTTPPeerRelayClient speaks Companion Cloud /v1/peers/* through
// secguard-go/netaddr SSRF DialContext, redirect refusal, airgap.WrapTransport,
// and networkactivity.GuardedServerTransport tagged with SourceTrustA2A.
type HTTPPeerRelayClient struct {
	client *http.Client
	policy netaddr.DialPolicy
}

// NewHTTPPeerRelayClient constructs an SSRF-hardened, redirect-refusing,
// Air-Gap and Network-Activity-guarded PeerRelayClient enforcing
// netaddr.PolicyPublicOnly.
func NewHTTPPeerRelayClient(
	base http.RoundTripper,
	ledger *networkactivity.Ledger,
	allow func(context.Context, networkactivity.Event) bool,
) *HTTPPeerRelayClient {
	return NewHTTPPeerRelayClientWithPolicy(base, ledger, allow, netaddr.PolicyPublicOnly)
}

// NewHTTPPeerRelayClientWithPolicy constructs a PeerRelayClient enforcing the
// supplied netaddr dial policy while unconditionally refusing 3xx redirects and
// stripping ambient HTTP(S)_PROXY inheritance. Production callers should use
// NewHTTPPeerRelayClient (netaddr.PolicyPublicOnly).
func NewHTTPPeerRelayClientWithPolicy(
	base http.RoundTripper,
	ledger *networkactivity.Ledger,
	allow func(context.Context, networkactivity.Event) bool,
	policy netaddr.DialPolicy,
) *HTTPPeerRelayClient {
	transport := hardenPeerRelayTransport(base, policy)
	airgapped := airgap.WrapTransport(transport, ledger, networkactivity.SourceTrustA2A, "peer_relay")
	return &HTTPPeerRelayClient{
		policy: policy,
		client: &http.Client{
			Timeout:       defaultPeerHTTPTimeout,
			Transport:     networkactivity.GuardedServerTransport(airgapped, ledger, networkactivity.SourceTrustA2A, "peer_relay", allow),
			CheckRedirect: disallowPeerRelayRedirects,
		},
	}
}

func disallowPeerRelayRedirects(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

func hardenPeerRelayTransport(base http.RoundTripper, policy netaddr.DialPolicy) http.RoundTripper {
	if base == nil || base == http.DefaultTransport {
		return netaddr.NewHTTPClient(netaddr.ClientOptions{
			Policy:        policy,
			Timeout:       defaultPeerHTTPTimeout,
			CheckRedirect: disallowPeerRelayRedirects,
		}).Transport
	}
	if tr, ok := base.(*http.Transport); ok {
		cloned := tr.Clone()
		// Never inherit HTTP(S)_PROXY or custom dial hooks that could bypass
		// connect-time DialContext IP validation.
		cloned.Proxy = nil
		cloned.Dial = nil
		cloned.DialTLS = nil
		cloned.DialTLSContext = nil
		cloned.DialContext = netaddr.DialContext(policy, defaultPeerHTTPTimeout)
		return cloned
	}
	return base
}

func validatePeerRelayURL(targetURL string, policy netaddr.DialPolicy) error {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return fmt.Errorf("%w: invalid peer relay URL", ErrCloudUpstream)
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https":
	default:
		return fmt.Errorf("%w: unsupported peer relay URL scheme", ErrCloudUpstream)
	}
	host := parsed.Hostname()
	switch policy {
	case netaddr.PolicyPublicOnly:
		if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
			return fmt.Errorf("%w: %w", ErrCloudUpstream, err)
		}
	case netaddr.PolicyLoopbackOnly:
		if err := netaddr.ValidateLoopbackHostSyntax(host); err != nil {
			return fmt.Errorf("%w: %w", ErrCloudUpstream, err)
		}
	default:
		if err := netaddr.ValidateHostSyntax(host); err != nil {
			return fmt.Errorf("%w: %w", ErrCloudUpstream, err)
		}
	}
	return nil
}

// RegisterHost binds the local X25519 public key to its derived host ID on Companion Cloud
// using a challenge-response X25519 Proof-of-Possession handshake.
func (c *HTTPPeerRelayClient) RegisterHost(ctx context.Context, endpoint, bearer, hostID, publicKey string, hostPriv []byte) error {
	var challenge CloudHostBindChallenge
	if err := c.doJSON(ctx, http.MethodPost, trimEndpoint(endpoint)+"/v1/peers/hosts/challenge", bearer, map[string]string{
		"host_id":    hostID,
		"public_key": publicKey,
	}, &challenge); err != nil {
		return err
	}
	serverPub, err := DecodePublicKey(challenge.ServerPublicKey)
	if err != nil || strings.TrimSpace(challenge.ChallengeID) == "" || strings.TrimSpace(challenge.Nonce) == "" {
		return fmt.Errorf("%w: invalid host bind challenge", ErrCloudUpstream)
	}
	proofB64, err := ComputeHostBindProof(hostPriv, serverPub, challenge.ChallengeID, challenge.Nonce, hostID, publicKey)
	if err != nil {
		return err
	}
	return c.doJSON(ctx, http.MethodPost, trimEndpoint(endpoint)+"/v1/peers/hosts", bearer, map[string]string{
		"host_id":      hostID,
		"public_key":   publicKey,
		"challenge_id": challenge.ChallengeID,
		"proof_b64":    proofB64,
	}, nil)
}

// CreateInvite publishes a hashed single-use invite with client-encrypted metadata to Companion Cloud.
func (c *HTTPPeerRelayClient) CreateInvite(ctx context.Context, endpoint, bearer string, req CloudInviteRequest) (CloudInviteRecord, error) {
	var out CloudInviteRecord
	if err := c.doJSON(ctx, http.MethodPost, trimEndpoint(endpoint)+"/v1/peers/invites", bearer, req, &out); err != nil {
		return CloudInviteRecord{}, err
	}
	return out, nil
}

// ClaimInvite redeems a single-use invite hash on Companion Cloud with an encrypted acceptance blob.
func (c *HTTPPeerRelayClient) ClaimInvite(ctx context.Context, endpoint, bearer string, req CloudClaimInviteRequest) (CloudInviteRecord, error) {
	var out CloudInviteRecord
	if err := c.doJSON(ctx, http.MethodPost, trimEndpoint(endpoint)+"/v1/peers/invites/claim", bearer, req, &out); err != nil {
		return CloudInviteRecord{}, err
	}
	return out, nil
}

// GetInvite polls the status and encrypted claim payload of a published invite hash.
func (c *HTTPPeerRelayClient) GetInvite(ctx context.Context, endpoint, bearer, codeHash string) (CloudInviteRecord, error) {
	var out CloudInviteRecord
	target := trimEndpoint(endpoint) + "/v1/peers/invites/" + url.PathEscape(codeHash)
	if err := c.doJSON(ctx, http.MethodGet, target, bearer, nil, &out); err != nil {
		return CloudInviteRecord{}, err
	}
	return out, nil
}

// RevokeInvite removes an unused invite hash from Companion Cloud.
func (c *HTTPPeerRelayClient) RevokeInvite(ctx context.Context, endpoint, bearer, codeHash string) error {
	target := trimEndpoint(endpoint) + "/v1/peers/invites/" + url.PathEscape(codeHash)
	return c.doJSON(ctx, http.MethodDelete, target, bearer, nil, nil)
}

// DepositEnvelope uploads an opaque E2EE peer ciphertext envelope to the blind mailbox.
func (c *HTTPPeerRelayClient) DepositEnvelope(ctx context.Context, endpoint, bearer string, req CloudDepositEnvelopeRequest) (CloudEnvelopeRecord, error) {
	var out CloudEnvelopeRecord
	if err := c.doJSON(ctx, http.MethodPost, trimEndpoint(endpoint)+"/v1/peers/envelopes", bearer, req, &out); err != nil {
		return CloudEnvelopeRecord{}, err
	}
	return out, nil
}

// ListEnvelopes fetches queued opaque E2EE ciphertext envelopes addressed to hostID.
func (c *HTTPPeerRelayClient) ListEnvelopes(ctx context.Context, endpoint, bearer, hostID string, limit int) ([]CloudEnvelopeRecord, error) {
	if limit <= 0 {
		limit = 50
	}
	target := trimEndpoint(endpoint) + "/v1/peers/envelopes?host_id=" + url.QueryEscape(hostID) + "&limit=" + strconv.Itoa(limit)
	var resp struct {
		Envelopes []CloudEnvelopeRecord `json:"envelopes"`
	}
	if err := c.doJSON(ctx, http.MethodGet, target, bearer, nil, &resp); err != nil {
		return nil, err
	}
	if resp.Envelopes == nil {
		return []CloudEnvelopeRecord{}, nil
	}
	return resp.Envelopes, nil
}

// AckEnvelope acknowledges and purges a delivered ciphertext envelope from Companion Cloud.
func (c *HTTPPeerRelayClient) AckEnvelope(ctx context.Context, endpoint, bearer, envelopeID string) error {
	target := trimEndpoint(endpoint) + "/v1/peers/envelopes/" + url.PathEscape(envelopeID) + "/ack"
	return c.doJSON(ctx, http.MethodPost, target, bearer, map[string]string{}, nil)
}

// RevokePeer registers a bidirectional peer revocation on Companion Cloud and purges queued envelopes.
func (c *HTTPPeerRelayClient) RevokePeer(ctx context.Context, endpoint, bearer string, req CloudRevokePeerRequest) error {
	return c.doJSON(ctx, http.MethodPost, trimEndpoint(endpoint)+"/v1/peers/revocations", bearer, req, nil)
}

func (c *HTTPPeerRelayClient) doJSON(ctx context.Context, method, targetURL, bearer string, body any, dst any) error {
	if err := validatePeerRelayURL(targetURL, c.policy); err != nil {
		return err
	}
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if strings.TrimSpace(bearer) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(bearer))
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return mapCloudTransportError(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("%w: redirect status %d not allowed", ErrCloudUpstream, resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxPeerResponseBytes))
	if err != nil {
		return err
	}
	switch resp.StatusCode {
	case http.StatusForbidden:
		if strings.Contains(string(raw), "PEER_REVOKED") {
			return ErrPeerRevoked
		}
		return fmt.Errorf("%w: forbidden", ErrCloudUpstream)
	case http.StatusNotFound:
		return ErrNotFound
	case http.StatusConflict:
		if strings.Contains(string(raw), "INVITE_ALREADY_USED") {
			return ErrInviteUsed
		}
		return ErrConflict
	case http.StatusGone:
		if strings.Contains(string(raw), "INVITE_REVOKED") {
			return ErrInviteRevoked
		}
		return ErrInviteExpired
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("%w: status %d", ErrCloudUpstream, resp.StatusCode)
	}
	if dst != nil && len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, dst); err != nil {
			return err
		}
	}
	return nil
}

func mapCloudTransportError(err error) error {
	if errors.Is(err, airgap.ErrBlocked) ||
		errors.Is(err, networkactivity.ErrBlockedByAirgap) ||
		errors.Is(err, networkactivity.ErrBlocked) ||
		errors.Is(err, networkactivity.ErrDenied) {
		return fmt.Errorf("%w: %w", ErrAirGapped, err)
	}
	return fmt.Errorf("%w: %w", ErrCloudUpstream, err)
}

func trimEndpoint(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}

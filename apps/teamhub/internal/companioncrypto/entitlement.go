package companioncrypto

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
)

// EntitlementTokenPrefix is the canonical versioned token prefix for LingerX
// offline Ed25519 entitlement credentials.
const EntitlementTokenPrefix = "LGRENT1"

// EntitlementState represents the five offline entitlement lifecycle states.
type EntitlementState string

const (
	// EntitlementStateActive indicates a valid, unexpired paid entitlement.
	EntitlementStateActive EntitlementState = "active"
	// EntitlementStateGracePeriod indicates an expired entitlement still inside its offline grace window.
	EntitlementStateGracePeriod EntitlementState = "grace_period"
	// EntitlementStateExpired indicates a valid entitlement past both exp and grace_until.
	EntitlementStateExpired EntitlementState = "expired"
	// EntitlementStateFree indicates local-only free tier (all local features remain 100% free).
	EntitlementStateFree EntitlementState = "free"
	// EntitlementStateSelfHosted indicates an operator-controlled self-hosted Companion deployment.
	EntitlementStateSelfHosted EntitlementState = "self_hosted"
)

// Canonical entitlement plan names.
const (
	PlanFree          = "free"
	PlanCompanionSync = "companion_sync"
	PlanCompanionPro  = "companion_pro"
	PlanSelfHosted    = "self_hosted"
)

// Canonical cloud entitlement feature flags.
const (
	FeatureE2EESync         = "e2ee_sync"
	FeatureZeroConfigRelay  = "zero_config_relay"
	FeaturePublicGardenHost = "public_garden_host"
	FeatureCustomDomain     = "custom_domain"
)

var (
	// ErrInvalidEntitlementFormat reports a malformed LGRENT1 token string or payload.
	ErrInvalidEntitlementFormat = errors.New("invalid LGRENT1 entitlement token format")
	// ErrUnknownEntitlementKey reports a token signed by an untrusted key id.
	ErrUnknownEntitlementKey = errors.New("unknown entitlement signing key id")
	// ErrInvalidEntitlementSignature reports a failed Ed25519 signature check.
	ErrInvalidEntitlementSignature = errors.New("invalid entitlement Ed25519 signature")
	// ErrInvalidPublicKey reports a malformed Ed25519 public key encoding.
	ErrInvalidPublicKey = errors.New("invalid Ed25519 public key")
)

// EntitlementQuotas captures the resource limits encoded inside an LGRENT1 token.
type EntitlementQuotas struct {
	SyncStorageBytes      int64 `json:"sync_storage_bytes"`
	MaxDevices            int   `json:"max_devices"`
	MaxGardens            int   `json:"max_gardens"`
	SnapshotRetentionDays int   `json:"snapshot_retention_days"`
}

// EntitlementClaims is the exact canonical JSON payload signed inside LGRENT1
// tokens shared between Companion Cloud and TeamHub.
type EntitlementClaims struct {
	Version    int               `json:"v"`
	KeyID      string            `json:"kid"`
	Issuer     string            `json:"iss"`
	Subject    string            `json:"sub"`
	Plan       string            `json:"plan"`
	Features   []string          `json:"features"`
	Quotas     EntitlementQuotas `json:"quotas"`
	IssuedAt   int64             `json:"iat"`
	ExpiresAt  int64             `json:"exp"`
	GraceUntil int64             `json:"grace_until"`
	TokenID    string            `json:"jti"`
}

// EntitlementEvaluation is the offline verification result returned to callers.
type EntitlementEvaluation struct {
	State             EntitlementState   `json:"state"`
	Plan              string             `json:"plan"`
	Features          []string           `json:"features"`
	Quotas            EntitlementQuotas  `json:"quotas"`
	Claims            *EntitlementClaims `json:"claims,omitempty"`
	LocalFeaturesFree bool               `json:"local_features_free"`
}

// HasFeature reports whether the evaluated entitlement permits the named cloud
// feature. Local core features are always free and never checked through this.
func (e EntitlementEvaluation) HasFeature(feature string) bool {
	switch e.State {
	case EntitlementStateSelfHosted:
		if len(e.Features) == 0 {
			return true
		}
		return slices.Contains(e.Features, feature)
	case EntitlementStateActive, EntitlementStateGracePeriod:
		return slices.Contains(e.Features, feature)
	default:
		return false
	}
}

// Embedded offline-generated Ed25519 official verification public keys (32 raw
// bytes each, hex encoded). No signing seeds or private keys ever exist in the
// repository; production releases rotate official signing keys across multiple
// key IDs offline.
const (
	officialPublicKeyV1Hex = "79e1194cd724ed28a8bf12175a19555cc3c60164a81545546ea51a7e813a8b01"
	officialPublicKeyV2Hex = "1c07b92e2192c7a3c53fbe5344a679276166a675146d61b77453866f4ea3b0b0"
)

var officialPublicKeys = buildOfficialPublicKeys()

func mustDecodeOfficialPublicKey(rawHex string) ed25519.PublicKey {
	raw, err := hex.DecodeString(rawHex)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		panic("companioncrypto: invalid embedded official Ed25519 public key")
	}
	return ed25519.PublicKey(raw)
}

func buildOfficialPublicKeys() map[string]ed25519.PublicKey {
	return map[string]ed25519.PublicKey{
		"lingerx-prod-2026-v1": mustDecodeOfficialPublicKey(officialPublicKeyV1Hex),
		"lingerx-prod-2026-v2": mustDecodeOfficialPublicKey(officialPublicKeyV2Hex),
	}
}

// DefaultOfficialPublicKeys returns a defensive copy of the built-in multi-kid
// official Ed25519 public key table.
func DefaultOfficialPublicKeys() map[string]ed25519.PublicKey {
	out := make(map[string]ed25519.PublicKey, len(officialPublicKeys))
	for kid, pub := range officialPublicKeys {
		out[kid] = slices.Clone(pub)
	}
	return out
}

// EntitlementVerifier verifies LGRENT1 Ed25519 tokens completely offline using
// built-in official keys plus optional self-hosted custom public keys.
type EntitlementVerifier struct {
	keys           map[string]ed25519.PublicKey
	defaultSelfKey ed25519.PublicKey
}

// NewEntitlementVerifier creates an offline verifier preloaded with the
// built-in official multi-kid public key table.
func NewEntitlementVerifier() *EntitlementVerifier {
	return &EntitlementVerifier{
		keys: DefaultOfficialPublicKeys(),
	}
}

// AddPublicKey registers an additional trusted Ed25519 public key under kid.
// If kid is empty, pub is stored as the fallback self-hosted public key.
func (v *EntitlementVerifier) AddPublicKey(kid string, pub ed25519.PublicKey) error {
	if len(pub) != ed25519.PublicKeySize {
		return ErrInvalidPublicKey
	}
	kid = strings.TrimSpace(kid)
	cloned := slices.Clone(pub)
	if kid == "" {
		v.defaultSelfKey = cloned
		return nil
	}
	if v.keys == nil {
		v.keys = map[string]ed25519.PublicKey{}
	}
	v.keys[kid] = cloned
	return nil
}

// AddEncodedPublicKey parses a base64/base64url Ed25519 public key (optionally
// prefixed with "<kid>:") and adds it to the verifier.
func (v *EntitlementVerifier) AddEncodedPublicKey(encoded string) error {
	raw := strings.TrimSpace(encoded)
	if raw == "" {
		return nil
	}
	kid := ""
	keyPart := raw
	if left, right, hasColon := strings.Cut(raw, ":"); hasColon {
		kid = strings.TrimSpace(left)
		keyPart = strings.TrimSpace(right)
		if kid == "" {
			return ErrInvalidPublicKey
		}
	}
	pub, err := DecodeEd25519PublicKey(keyPart)
	if err != nil {
		return err
	}
	return v.AddPublicKey(kid, pub)
}

// DecodeEd25519PublicKey decodes a 32-byte Ed25519 public key from base64url
// or standard base64 (padded or unpadded).
func DecodeEd25519PublicKey(encoded string) (ed25519.PublicKey, error) {
	trimmed := strings.TrimSpace(encoded)
	for _, enc := range []*base64.Encoding{
		base64.RawURLEncoding,
		base64.URLEncoding,
		base64.StdEncoding,
		base64.RawStdEncoding,
	} {
		decoded, err := enc.DecodeString(trimmed)
		if err == nil && len(decoded) == ed25519.PublicKeySize {
			return ed25519.PublicKey(decoded), nil
		}
	}
	return nil, ErrInvalidPublicKey
}

// SignEntitlement encodes claims into canonical JSON, base64url-encodes the
// payload without padding, and signs the raw ASCII bytes of the middle segment
// with Ed25519 to produce an LGRENT1 token.
func SignEntitlement(claims EntitlementClaims, privateKey ed25519.PrivateKey) (string, error) {
	if len(privateKey) != ed25519.PrivateKeySize {
		return "", ErrInvalidKeyLength
	}
	if claims.Version == 0 {
		claims.Version = 1
	}
	if err := validateEntitlementClaims(claims); err != nil {
		return "", err
	}
	if claims.Features == nil {
		claims.Features = []string{}
	}
	canonicalJSON, err := marshalCanonicalJSON(claims)
	if err != nil {
		return "", fmt.Errorf("marshal canonical entitlement claims: %w", err)
	}
	payloadSeg := base64.RawURLEncoding.EncodeToString(canonicalJSON)
	sig := ed25519.Sign(privateKey, []byte(payloadSeg))
	sigSeg := base64.RawURLEncoding.EncodeToString(sig)
	return EntitlementTokenPrefix + "." + payloadSeg + "." + sigSeg, nil
}

// Verify parses and cryptographically verifies an LGRENT1 token offline without
// making any network requests.
func (v *EntitlementVerifier) Verify(token string) (*EntitlementClaims, error) {
	trimmed := strings.TrimSpace(token)
	parts := strings.Split(trimmed, ".")
	if len(parts) != 3 || parts[0] != EntitlementTokenPrefix || parts[1] == "" || parts[2] == "" {
		return nil, ErrInvalidEntitlementFormat
	}
	payloadSegment := parts[1]
	sigSegment := parts[2]

	payloadBytes, err := base64.RawURLEncoding.DecodeString(payloadSegment)
	if err != nil {
		return nil, ErrInvalidEntitlementFormat
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(sigSegment)
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return nil, ErrInvalidEntitlementFormat
	}

	var claims EntitlementClaims
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return nil, ErrInvalidEntitlementFormat
	}
	if err := validateEntitlementClaims(claims); err != nil {
		return nil, err
	}

	pubKey, ok := v.lookupKey(claims.KeyID)
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrUnknownEntitlementKey, claims.KeyID)
	}
	if !ed25519.Verify(pubKey, []byte(payloadSegment), sigBytes) {
		return nil, ErrInvalidEntitlementSignature
	}
	if claims.Features == nil {
		claims.Features = []string{}
	}
	return &claims, nil
}

// Evaluate determines the effective offline entitlement state across all five
// states (active, grace_period, expired, free, self_hosted). When token is
// empty and selfHostedMode is true, returns self_hosted with all features
// unlocked for user-operated infrastructure; when token is empty and
// selfHostedMode is false, returns free with local features permanently free.
func (v *EntitlementVerifier) Evaluate(token string, selfHostedMode bool, now time.Time) (EntitlementEvaluation, error) {
	trimmed := strings.TrimSpace(token)
	if trimmed == "" {
		if selfHostedMode {
			return EntitlementEvaluation{
				State: EntitlementStateSelfHosted,
				Plan:  PlanSelfHosted,
				Features: []string{
					FeatureE2EESync,
					FeatureZeroConfigRelay,
					FeaturePublicGardenHost,
					FeatureCustomDomain,
				},
				LocalFeaturesFree: true,
			}, nil
		}
		return EntitlementEvaluation{
			State:             EntitlementStateFree,
			Plan:              PlanFree,
			Features:          []string{},
			LocalFeaturesFree: true,
		}, nil
	}

	claims, err := v.Verify(trimmed)
	if err != nil {
		return EntitlementEvaluation{}, err
	}

	unixNow := now.UTC().Unix()
	state := classifyClaimsState(claims, unixNow)
	features := slices.Clone(claims.Features)
	if features == nil {
		features = []string{}
	}
	return EntitlementEvaluation{
		State:             state,
		Plan:              claims.Plan,
		Features:          features,
		Quotas:            claims.Quotas,
		Claims:            claims,
		LocalFeaturesFree: true,
	}, nil
}

func classifyClaimsState(claims *EntitlementClaims, unixNow int64) EntitlementState {
	switch claims.Plan {
	case PlanSelfHosted:
		return EntitlementStateSelfHosted
	case PlanFree:
		return EntitlementStateFree
	}
	if claims.ExpiresAt == 0 || unixNow < claims.ExpiresAt {
		return EntitlementStateActive
	}
	if claims.GraceUntil > claims.ExpiresAt && unixNow < claims.GraceUntil {
		return EntitlementStateGracePeriod
	}
	return EntitlementStateExpired
}

func (v *EntitlementVerifier) lookupKey(kid string) (ed25519.PublicKey, bool) {
	if v != nil && v.keys != nil {
		if pub, ok := v.keys[kid]; ok {
			return pub, true
		}
	}
	if v != nil && len(v.defaultSelfKey) == ed25519.PublicKeySize {
		return v.defaultSelfKey, true
	}
	return nil, false
}

// KnownKeyIDs returns the sorted list of trusted key IDs loaded in the verifier.
func (v *EntitlementVerifier) KnownKeyIDs() []string {
	if v == nil {
		return []string{}
	}
	ids := slices.Collect(maps.Keys(v.keys))
	slices.Sort(ids)
	return ids
}

func validateEntitlementClaims(c EntitlementClaims) error {
	if c.Version != 1 {
		return fmt.Errorf("%w: unsupported version %d", ErrInvalidEntitlementFormat, c.Version)
	}
	if strings.TrimSpace(c.KeyID) == "" || strings.TrimSpace(c.Subject) == "" {
		return fmt.Errorf("%w: kid and sub are required", ErrInvalidEntitlementFormat)
	}
	switch c.Plan {
	case PlanFree, PlanCompanionSync, PlanCompanionPro, PlanSelfHosted:
	default:
		return fmt.Errorf("%w: unsupported plan %q", ErrInvalidEntitlementFormat, c.Plan)
	}
	return nil
}

// marshalCanonicalJSON serializes v to compact JSON with lexicographically
// sorted object keys at every nesting level.
func marshalCanonicalJSON(v any) ([]byte, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var generic any
	if err := json.Unmarshal(raw, &generic); err != nil {
		return nil, err
	}
	// Go's encoding/json deterministically sorts map[string]any keys and writes
	// compact UTF-8 without whitespace.
	return json.Marshal(generic)
}

package entitlement

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
)

const (
	// TokenPrefix identifies version-1 LingerX Companion offline entitlement tokens.
	TokenPrefix = "LGRENT1"
	// TokenVersion is the schema version embedded in Claims.V.
	TokenVersion = 1

	StatusActive  = "active"
	StatusGrace   = "grace"
	StatusExpired = "expired"

	FeatureE2EESync         = "e2ee_sync"
	FeatureZeroConfigRelay  = "zero_config_relay"
	FeaturePublicGardenHost = "public_garden_host"
	FeatureCustomDomain     = "custom_domain"
)

var (
	ErrMalformedToken   = errors.New("malformed entitlement token")
	ErrUnsupportedVer   = errors.New("unsupported entitlement version")
	ErrUnknownKeyID     = errors.New("unknown entitlement signing key id")
	ErrInvalidSignature = errors.New("invalid entitlement signature")
	ErrTokenExpired     = errors.New("entitlement token expired past grace period")
)

// Quotas carries plan resource ceilings inside a signed entitlement token.
// Fields are ordered lexicographically by JSON tag for canonical encoding.
type Quotas struct {
	MaxDevices            int   `json:"max_devices"`
	MaxGardens            int   `json:"max_gardens"`
	SnapshotRetentionDays int   `json:"snapshot_retention_days"`
	SyncStorageBytes      int64 `json:"sync_storage_bytes"`
}

// Claims represents the signed LGRENT1 JSON payload.
// Fields are ordered lexicographically by JSON tag for canonical encoding.
type Claims struct {
	Exp        int64    `json:"exp"`
	Features   []string `json:"features"`
	GraceUntil int64    `json:"grace_until"`
	Iat        int64    `json:"iat"`
	Iss        string   `json:"iss"`
	Jti        string   `json:"jti"`
	Kid        string   `json:"kid"`
	Plan       string   `json:"plan"`
	Quotas     Quotas   `json:"quotas"`
	Sub        string   `json:"sub"`
	V          int      `json:"v"`
}

// HasFeature reports whether feature is granted by these claims.
func (c Claims) HasFeature(feature string) bool {
	for _, f := range c.Features {
		if f == feature {
			return true
		}
	}
	return false
}

// VerifyResult captures the outcome of offline Ed25519 entitlement verification.
type VerifyResult struct {
	Claims  Claims `json:"claims"`
	Status  string `json:"status"`
	InGrace bool   `json:"in_grace"`
}

// MarshalCanonical encodes Claims as compact deterministic JSON with sorted keys
// and deduplicated lexicographically sorted feature names.
func MarshalCanonical(c Claims) ([]byte, error) {
	normalized := c
	normalized.Features = normalizeFeatures(c.Features)
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(normalized); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// SignToken encodes claims canonically and signs the raw ASCII bytes of the
// middle unpadded base64url payload segment with Ed25519.
func SignToken(priv ed25519.PrivateKey, claims Claims) (string, Claims, error) {
	if len(priv) != ed25519.PrivateKeySize {
		return "", Claims{}, errors.New("invalid ed25519 private key length")
	}
	if claims.V == 0 {
		claims.V = TokenVersion
	}
	if strings.TrimSpace(claims.Kid) == "" {
		return "", Claims{}, errors.New("entitlement claims require kid")
	}
	if strings.TrimSpace(claims.Jti) == "" {
		jti, err := newTokenID()
		if err != nil {
			return "", Claims{}, err
		}
		claims.Jti = jti
	}
	claims.Features = normalizeFeatures(claims.Features)

	canonical, err := MarshalCanonical(claims)
	if err != nil {
		return "", Claims{}, fmt.Errorf("marshal canonical claims: %w", err)
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(canonical)
	sig := ed25519.Sign(priv, []byte(payloadB64))
	sigB64 := base64.RawURLEncoding.EncodeToString(sig)
	return TokenPrefix + "." + payloadB64 + "." + sigB64, claims, nil
}

// VerifyWithLookup parses and verifies a LGRENT1 token offline using lookupKey
// to resolve public keys by kid.
func VerifyWithLookup(token string, now time.Time, lookupKey func(kid string) (ed25519.PublicKey, bool)) (*VerifyResult, error) {
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 3 || parts[0] != TokenPrefix || parts[1] == "" || parts[2] == "" {
		return nil, ErrMalformedToken
	}
	payloadB64 := parts[1]
	sigB64 := parts[2]

	payloadBytes, err := base64.RawURLEncoding.DecodeString(payloadB64)
	if err != nil {
		return nil, fmt.Errorf("%w: decode payload", ErrMalformedToken)
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(sigB64)
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return nil, fmt.Errorf("%w: decode signature", ErrMalformedToken)
	}

	var claims Claims
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return nil, fmt.Errorf("%w: unmarshal claims", ErrMalformedToken)
	}
	if claims.V != TokenVersion {
		return nil, fmt.Errorf("%w: %d", ErrUnsupportedVer, claims.V)
	}
	if strings.TrimSpace(claims.Kid) == "" {
		return nil, ErrUnknownKeyID
	}

	pubKey, ok := lookupKey(claims.Kid)
	if !ok || len(pubKey) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("%w: %s", ErrUnknownKeyID, claims.Kid)
	}
	if !ed25519.Verify(pubKey, []byte(payloadB64), sigBytes) {
		return nil, ErrInvalidSignature
	}

	nowUnix := now.UTC().Unix()
	graceLimit := claims.GraceUntil
	if graceLimit < claims.Exp {
		graceLimit = claims.Exp
	}
	if nowUnix <= claims.Exp {
		return &VerifyResult{
			Claims:  claims,
			Status:  StatusActive,
			InGrace: false,
		}, nil
	}
	if nowUnix <= graceLimit {
		return &VerifyResult{
			Claims:  claims,
			Status:  StatusGrace,
			InGrace: true,
		}, nil
	}
	return &VerifyResult{
		Claims:  claims,
		Status:  StatusExpired,
		InGrace: false,
	}, ErrTokenExpired
}

func normalizeFeatures(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, f := range in {
		trimmed := strings.TrimSpace(f)
		if trimmed == "" {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	sort.Strings(out)
	return out
}

func newTokenID() (string, error) {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return "ent_" + hex.EncodeToString(buf), nil
}

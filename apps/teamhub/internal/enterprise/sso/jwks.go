package sso

import (
	"context"
	"crypto"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"math/big"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

const (
	minRSAModulusBits       = 2048
	p256CoordBytes          = 32
	maxJWKSResponseBytes    = 2 << 20
	maxJWKSErrorDrainBytes  = 4096
	maxJWKSCacheEntries     = 256
	defaultMinRefreshDelay  = 5 * time.Second
	defaultJWKSFetchTimeout = 30 * time.Second
)

// JWK represents an RFC 7517 JSON Web Key for asymmetric signature verification.
type JWK struct {
	KTY    string   `json:"kty"`
	KID    string   `json:"kid,omitempty"`
	Use    string   `json:"use,omitempty"`
	Alg    string   `json:"alg,omitempty"`
	KeyOps []string `json:"key_ops,omitempty"`
	// RSA fields.
	N string `json:"n,omitempty"`
	E string `json:"e,omitempty"`
	// EC / OKP fields.
	Crv string `json:"crv,omitempty"`
	X   string `json:"x,omitempty"`
	Y   string `json:"y,omitempty"`
}

// JWKS represents an RFC 7517 JSON Web Key Set document.
type JWKS struct {
	Keys []JWK `json:"keys"`
}

// ParsedKey holds a validated asymmetric public key extracted from a JWKS.
type ParsedKey struct {
	KID       string
	KTY       string
	Alg       string
	PublicKey crypto.PublicKey
}

// KeySet holds a validated collection of asymmetric verification keys.
type KeySet struct {
	keys []ParsedKey
}

// Len returns the number of usable asymmetric verification keys in the set.
func (ks *KeySet) Len() int {
	if ks == nil {
		return 0
	}
	return len(ks.keys)
}

// ParseJWKS parses an RFC 7517 JWKS JSON document and extracts all valid
// asymmetric signing keys (RSA >= 2048 bits, EC P-256, and OKP Ed25519).
// Symmetric ("oct") keys and non-signature keys (for example, use="enc") are
// ignored so symmetric algorithm confusion is impossible.
func ParseJWKS(raw []byte) (*KeySet, error) {
	var doc JWKS
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("%w: decode json: %w", ErrInvalidJWKS, err)
	}
	if len(doc.Keys) == 0 {
		return nil, fmt.Errorf("%w: key set contains no keys", ErrInvalidJWKS)
	}

	parsed := make([]ParsedKey, 0, len(doc.Keys))
	for _, jwk := range doc.Keys {
		if jwk.Use != "" && jwk.Use != "sig" {
			continue
		}
		if len(jwk.KeyOps) > 0 && !slices.Contains(jwk.KeyOps, "verify") {
			continue
		}
		// Never load symmetric keys into an asymmetric ID token verification set.
		if strings.EqualFold(jwk.KTY, "oct") {
			continue
		}
		key, ok, err := parseAsymmetricJWK(jwk)
		if err != nil {
			return nil, fmt.Errorf("%w: key %q: %w", ErrInvalidJWKS, jwk.KID, err)
		}
		if ok {
			parsed = append(parsed, key)
		}
	}
	if len(parsed) == 0 {
		return nil, fmt.Errorf("%w: no usable asymmetric signing keys found", ErrInvalidJWKS)
	}
	return &KeySet{keys: parsed}, nil
}

// Lookup selects the verification key matching kid and alg. If kid is empty,
// exactly one key compatible with alg must exist in the set.
func (ks *KeySet) Lookup(kid, alg string) (ParsedKey, error) {
	if ks == nil || len(ks.keys) == 0 {
		return ParsedKey{}, ErrKeyNotFound
	}
	var matches []ParsedKey
	for _, k := range ks.keys {
		if kid != "" && k.KID != kid {
			continue
		}
		if !keyCompatibleWithAlg(k, alg) {
			continue
		}
		matches = append(matches, k)
	}
	if len(matches) == 0 {
		return ParsedKey{}, fmt.Errorf("%w: kid=%q alg=%q", ErrKeyNotFound, kid, alg)
	}
	if len(matches) > 1 {
		if kid == "" {
			return ParsedKey{}, fmt.Errorf("%w: %d keys match alg %q", ErrAmbiguousKey, len(matches), alg)
		}
		return ParsedKey{}, fmt.Errorf("%w: duplicate kid %q for alg %q", ErrAmbiguousKey, kid, alg)
	}
	return matches[0], nil
}

// MarshalPublicJWK serializes an *rsa.PublicKey, *ecdsa.PublicKey (P-256), or
// ed25519.PublicKey into an RFC 7517 JWK suitable for static air-gapped JWKS
// distribution.
func MarshalPublicJWK(kid string, pub crypto.PublicKey) (JWK, error) {
	switch k := pub.(type) {
	case *rsa.PublicKey:
		if k == nil || k.N == nil || k.E <= 0 {
			return JWK{}, fmt.Errorf("%w: invalid RSA public key", ErrInvalidJWKS)
		}
		eBytes := big.NewInt(int64(k.E)).Bytes()
		return JWK{
			KTY: "RSA",
			KID: kid,
			Use: "sig",
			Alg: AlgRS256,
			N:   base64.RawURLEncoding.EncodeToString(k.N.Bytes()),
			E:   base64.RawURLEncoding.EncodeToString(eBytes),
		}, nil
	case *ecdsa.PublicKey:
		if k == nil || k.Curve != elliptic.P256() || k.X == nil || k.Y == nil {
			return JWK{}, fmt.Errorf("%w: only P-256 ECDSA public keys are supported", ErrInvalidJWKS)
		}
		xBuf := make([]byte, p256CoordBytes)
		yBuf := make([]byte, p256CoordBytes)
		k.X.FillBytes(xBuf)
		k.Y.FillBytes(yBuf)
		return JWK{
			KTY: "EC",
			KID: kid,
			Use: "sig",
			Alg: AlgES256,
			Crv: "P-256",
			X:   base64.RawURLEncoding.EncodeToString(xBuf),
			Y:   base64.RawURLEncoding.EncodeToString(yBuf),
		}, nil
	case ed25519.PublicKey:
		if len(k) != ed25519.PublicKeySize {
			return JWK{}, fmt.Errorf("%w: invalid Ed25519 public key length", ErrInvalidJWKS)
		}
		return JWK{
			KTY: "OKP",
			KID: kid,
			Use: "sig",
			Alg: AlgEdDSA,
			Crv: "Ed25519",
			X:   base64.RawURLEncoding.EncodeToString(k),
		}, nil
	default:
		return JWK{}, fmt.Errorf("%w: unsupported public key type %T", ErrInvalidJWKS, pub)
	}
}

// MarshalJWKS encodes one or more JWKs into a JWKS JSON document.
func MarshalJWKS(keys ...JWK) ([]byte, error) {
	return json.Marshal(JWKS{Keys: keys})
}

func parseAsymmetricJWK(jwk JWK) (ParsedKey, bool, error) {
	switch jwk.KTY {
	case "RSA":
		pub, err := parseRSAJWK(jwk)
		if err != nil {
			return ParsedKey{}, false, err
		}
		return ParsedKey{KID: jwk.KID, KTY: "RSA", Alg: jwk.Alg, PublicKey: pub}, true, nil
	case "EC":
		if jwk.Crv != "P-256" {
			return ParsedKey{}, false, nil
		}
		pub, err := parseECP256JWK(jwk)
		if err != nil {
			return ParsedKey{}, false, err
		}
		return ParsedKey{KID: jwk.KID, KTY: "EC", Alg: jwk.Alg, PublicKey: pub}, true, nil
	case "OKP":
		if jwk.Crv != "Ed25519" {
			return ParsedKey{}, false, nil
		}
		pub, err := parseEd25519JWK(jwk)
		if err != nil {
			return ParsedKey{}, false, err
		}
		return ParsedKey{KID: jwk.KID, KTY: "OKP", Alg: jwk.Alg, PublicKey: pub}, true, nil
	default:
		return ParsedKey{}, false, nil
	}
}

func parseRSAJWK(jwk JWK) (*rsa.PublicKey, error) {
	if jwk.N == "" || jwk.E == "" {
		return nil, fmt.Errorf("missing RSA modulus or exponent")
	}
	nBytes, err := base64.RawURLEncoding.DecodeString(jwk.N)
	if err != nil || len(nBytes) == 0 {
		return nil, fmt.Errorf("invalid RSA modulus encoding")
	}
	eBytes, err := base64.RawURLEncoding.DecodeString(jwk.E)
	if err != nil || len(eBytes) == 0 || len(eBytes) > 4 {
		return nil, fmt.Errorf("invalid RSA exponent encoding")
	}
	n := new(big.Int).SetBytes(nBytes)
	if n.BitLen() < minRSAModulusBits {
		return nil, fmt.Errorf("RSA key size %d bits is below minimum %d", n.BitLen(), minRSAModulusBits)
	}
	eBig := new(big.Int).SetBytes(eBytes)
	if !eBig.IsInt64() {
		return nil, fmt.Errorf("RSA exponent out of range")
	}
	eVal := eBig.Int64()
	if eVal < 3 || eVal%2 == 0 || eVal > math.MaxInt32 {
		return nil, fmt.Errorf("invalid RSA public exponent %d", eVal)
	}
	return &rsa.PublicKey{N: n, E: int(eVal)}, nil
}

func parseECP256JWK(jwk JWK) (*ecdsa.PublicKey, error) {
	if jwk.X == "" || jwk.Y == "" {
		return nil, fmt.Errorf("missing EC coordinates")
	}
	xBytes, err := base64.RawURLEncoding.DecodeString(jwk.X)
	if err != nil || len(xBytes) == 0 || len(xBytes) > p256CoordBytes {
		return nil, fmt.Errorf("invalid EC x coordinate")
	}
	yBytes, err := base64.RawURLEncoding.DecodeString(jwk.Y)
	if err != nil || len(yBytes) == 0 || len(yBytes) > p256CoordBytes {
		return nil, fmt.Errorf("invalid EC y coordinate")
	}
	uncompressed := make([]byte, 1+2*p256CoordBytes)
	uncompressed[0] = 0x04
	copy(uncompressed[1+(p256CoordBytes-len(xBytes)):1+p256CoordBytes], xBytes)
	copy(uncompressed[1+p256CoordBytes+(p256CoordBytes-len(yBytes)):], yBytes)
	// Validate that the point lies on the P-256 curve via stdlib crypto/ecdh.
	if _, err := ecdh.P256().NewPublicKey(uncompressed); err != nil {
		return nil, fmt.Errorf("EC point is not on P-256: %w", err)
	}
	return &ecdsa.PublicKey{
		Curve: elliptic.P256(),
		X:     new(big.Int).SetBytes(xBytes),
		Y:     new(big.Int).SetBytes(yBytes),
	}, nil
}

func parseEd25519JWK(jwk JWK) (ed25519.PublicKey, error) {
	if jwk.X == "" {
		return nil, fmt.Errorf("missing Ed25519 public key bytes")
	}
	xBytes, err := base64.RawURLEncoding.DecodeString(jwk.X)
	if err != nil || len(xBytes) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("invalid Ed25519 public key length")
	}
	return ed25519.PublicKey(xBytes), nil
}

func keyCompatibleWithAlg(key ParsedKey, alg string) bool {
	if key.Alg != "" && key.Alg != alg {
		return false
	}
	switch alg {
	case AlgRS256:
		_, ok := key.PublicKey.(*rsa.PublicKey)
		return ok
	case AlgES256:
		pub, ok := key.PublicKey.(*ecdsa.PublicKey)
		return ok && pub.Curve == elliptic.P256()
	case AlgEdDSA:
		pub, ok := key.PublicKey.(ed25519.PublicKey)
		return ok && len(pub) == ed25519.PublicKeySize
	default:
		return false
	}
}

type cachedJWKS struct {
	keySet    *KeySet
	fetchedAt time.Time
	expiresAt time.Time
}

// JWKSCache fetches and caches remote JWKS documents with TTL expiration,
// bounded entry eviction, and singleflight deduplication across refresh stampedes.
type JWKSCache struct {
	httpClient         *http.Client
	ttl                time.Duration
	minRefreshInterval time.Duration
	now                func() time.Time
	fetchGroup         singleflight.Group

	mu      sync.RWMutex
	entries map[string]cachedJWKS
}

// NewJWKSCache constructs a thread-safe JWKS cache backed by httpClient.
func NewJWKSCache(httpClient *http.Client, ttl time.Duration, now func() time.Time) *JWKSCache {
	if ttl <= 0 {
		ttl = defaultJWKSCacheTTL
	}
	if now == nil {
		now = time.Now
	}
	return &JWKSCache{
		httpClient:         httpClient,
		ttl:                ttl,
		minRefreshInterval: defaultMinRefreshDelay,
		now:                now,
		entries:            make(map[string]cachedJWKS),
	}
}

// SetMinRefreshInterval overrides the minimum cooldown between forced remote
// JWKS refreshes triggered by unknown kid lookups.
func (c *JWKSCache) SetMinRefreshInterval(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.minRefreshInterval = d
}

// Get returns a cached KeySet for jwksURI or fetches it over HTTP. When
// forceRefresh is true, the cache re-fetches unless a fetch succeeded within
// the refresh cooldown window.
func (c *JWKSCache) Get(ctx context.Context, jwksURI string, forceRefresh bool) (*KeySet, error) {
	now := c.now()
	c.mu.RLock()
	entry, ok := c.entries[jwksURI]
	minRefresh := c.minRefreshInterval
	c.mu.RUnlock()

	if ok && now.Before(entry.expiresAt) {
		if !forceRefresh {
			return entry.keySet, nil
		}
		if minRefresh > 0 && now.Sub(entry.fetchedAt) < minRefresh {
			return entry.keySet, nil
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrJWKSFetchFailed, err)
	}

	ch := c.fetchGroup.DoChan(jwksURI, func() (any, error) {
		// Re-check cache inside singleflight in case a preceding flight just
		// populated or refreshed this URI.
		checkNow := c.now()
		c.mu.RLock()
		cur, exists := c.entries[jwksURI]
		cooldown := c.minRefreshInterval
		c.mu.RUnlock()
		if exists && checkNow.Before(cur.expiresAt) {
			if !forceRefresh {
				return cur.keySet, nil
			}
			if cooldown > 0 && checkNow.Sub(cur.fetchedAt) < cooldown {
				return cur.keySet, nil
			}
		}

		// Detach from the first caller's cancellation so one aborted waiter does
		// not fail all coalesced callers sharing this fetch.
		fetchCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), defaultJWKSFetchTimeout)
		defer cancel()

		ks, err := c.fetch(fetchCtx, jwksURI)
		if err != nil {
			return nil, err
		}
		fetchedAt := c.now()
		c.mu.Lock()
		c.evictExpiredLocked(fetchedAt, jwksURI)
		c.entries[jwksURI] = cachedJWKS{
			keySet:    ks,
			fetchedAt: fetchedAt,
			expiresAt: fetchedAt.Add(c.ttl),
		}
		c.mu.Unlock()
		return ks, nil
	})
	select {
	case res := <-ch:
		if res.Err != nil {
			return nil, res.Err
		}
		return res.Val.(*KeySet), nil
	case <-ctx.Done():
		return nil, fmt.Errorf("%w: %w", ErrJWKSFetchFailed, ctx.Err())
	}
}

func (c *JWKSCache) evictExpiredLocked(now time.Time, incomingURI string) {
	for uri, entry := range c.entries {
		if !now.Before(entry.expiresAt) {
			delete(c.entries, uri)
		}
	}
	if _, exists := c.entries[incomingURI]; exists {
		return
	}
	for len(c.entries) >= maxJWKSCacheEntries {
		var oldestURI string
		var oldestTime time.Time
		first := true
		for uri, entry := range c.entries {
			if first || entry.fetchedAt.Before(oldestTime) {
				oldestURI = uri
				oldestTime = entry.fetchedAt
				first = false
			}
		}
		if oldestURI == "" {
			break
		}
		delete(c.entries, oldestURI)
	}
}

func (c *JWKSCache) fetch(ctx context.Context, jwksURI string) (*KeySet, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, jwksURI, http.NoBody)
	if err != nil {
		return nil, fmt.Errorf("%w: build request: %w", ErrJWKSFetchFailed, err)
	}
	req.Header.Set("Accept", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrJWKSFetchFailed, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxJWKSErrorDrainBytes))
		return nil, fmt.Errorf("%w: HTTP %d", ErrJWKSFetchFailed, resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxJWKSResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("%w: read body: %w", ErrJWKSFetchFailed, err)
	}
	if len(body) > maxJWKSResponseBytes {
		return nil, fmt.Errorf("%w: response exceeds %d bytes", ErrJWKSFetchFailed, maxJWKSResponseBytes)
	}
	ks, err := ParseJWKS(body)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrJWKSFetchFailed, err)
	}
	return ks, nil
}

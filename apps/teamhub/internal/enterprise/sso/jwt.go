package sso

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Supported asymmetric JWS algorithms for OIDC ID token verification.
const (
	AlgRS256 = "RS256"
	AlgES256 = "ES256"
	AlgEdDSA = "EdDSA"
)

const es256RawSigLen = 64

// JWTHeader contains the parsed protected header fields of a compact JWS.
type JWTHeader struct {
	Alg string `json:"alg"`
	KID string `json:"kid,omitempty"`
	Typ string `json:"typ,omitempty"`
}

// IDTokenClaims represents validated OIDC ID token claims plus all raw claims.
type IDTokenClaims struct {
	Issuer            string
	Subject           string
	Audience          []string
	AuthorizedParty   string
	ExpiresAt         time.Time
	NotBefore         *time.Time
	IssuedAt          *time.Time
	Nonce             string
	Email             string
	EmailVerified     bool
	Name              string
	PreferredUsername string
	Groups            []string
	Roles             []string
	RawClaims         map[string]any
}

// VerifyOptions controls claim validation during ID token verification.
type VerifyOptions struct {
	Issuer      string
	Audience    string
	Nonce       string
	Now         func() time.Time
	ClockSkew   time.Duration
	MaxTokenAge time.Duration
}

// VerifyIDToken validates a compact JWS OIDC ID token using only Go standard
// library cryptography. It strictly enforces RS256, ES256, or EdDSA, rejects
// alg=none and symmetric HMAC algorithms, validates issuer, audience, nonce,
// expiration, not-before, and issued-at claims, and returns parsed claims.
func VerifyIDToken(rawToken string, keySet *KeySet, opts VerifyOptions) (*IDTokenClaims, error) {
	if rawToken == "" || strings.ContainsAny(rawToken, " \t\r\n") {
		return nil, fmt.Errorf("%w: token is empty or contains whitespace", ErrMalformedJWT)
	}
	parts := strings.Split(rawToken, ".")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" {
		return nil, fmt.Errorf("%w: expected 3 compact JWS segments", ErrMalformedJWT)
	}

	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, fmt.Errorf("%w: decode header: %w", ErrMalformedJWT, err)
	}
	var header JWTHeader
	if err := json.Unmarshal(headerBytes, &header); err != nil {
		return nil, fmt.Errorf("%w: parse header: %w", ErrMalformedJWT, err)
	}

	if err := validateJWSAlgorithm(header.Alg); err != nil {
		return nil, err
	}
	if parts[2] == "" {
		return nil, fmt.Errorf("%w: empty signature segment", ErrInvalidSignature)
	}

	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, fmt.Errorf("%w: decode signature: %w", ErrMalformedJWT, err)
	}

	key, err := keySet.Lookup(header.KID, header.Alg)
	if err != nil {
		return nil, err
	}

	signingInput := parts[0] + "." + parts[1]
	if err := verifySignature(header.Alg, key.PublicKey, []byte(signingInput), sigBytes); err != nil {
		return nil, err
	}

	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, fmt.Errorf("%w: decode payload: %w", ErrMalformedJWT, err)
	}

	claims, err := parseIDTokenClaims(payloadBytes)
	if err != nil {
		return nil, err
	}
	if err := validateIDTokenClaims(claims, opts); err != nil {
		return nil, err
	}
	return claims, nil
}

func validateJWSAlgorithm(alg string) error {
	trimmed := strings.TrimSpace(alg)
	if trimmed == "" || strings.EqualFold(trimmed, "none") {
		return fmt.Errorf("%w: alg=%q", ErrAlgNone, alg)
	}
	upper := strings.ToUpper(trimmed)
	if strings.HasPrefix(upper, "HS") {
		return fmt.Errorf("%w: alg=%q", ErrSymmetricAlgForbidden, alg)
	}
	switch trimmed {
	case AlgRS256, AlgES256, AlgEdDSA:
		return nil
	default:
		return fmt.Errorf("%w: alg=%q", ErrUnsupportedAlg, alg)
	}
}

func verifySignature(alg string, pub crypto.PublicKey, signingInput, sig []byte) error {
	switch alg {
	case AlgRS256:
		rsaPub, ok := pub.(*rsa.PublicKey)
		if !ok {
			return fmt.Errorf("%w: key type mismatch for RS256", ErrInvalidSignature)
		}
		digest := sha256.Sum256(signingInput)
		if err := rsa.VerifyPKCS1v15(rsaPub, crypto.SHA256, digest[:], sig); err != nil {
			return fmt.Errorf("%w: RS256 verification failed", ErrInvalidSignature)
		}
		return nil
	case AlgES256:
		ecPub, ok := pub.(*ecdsa.PublicKey)
		if !ok {
			return fmt.Errorf("%w: key type mismatch for ES256", ErrInvalidSignature)
		}
		if len(sig) != es256RawSigLen {
			return fmt.Errorf("%w: ES256 signature must be %d bytes", ErrInvalidSignature, es256RawSigLen)
		}
		r := new(big.Int).SetBytes(sig[:p256CoordBytes])
		s := new(big.Int).SetBytes(sig[p256CoordBytes:])
		if r.Sign() <= 0 || s.Sign() <= 0 {
			return fmt.Errorf("%w: ES256 r/s component must be positive", ErrInvalidSignature)
		}
		digest := sha256.Sum256(signingInput)
		if !ecdsa.Verify(ecPub, digest[:], r, s) {
			return fmt.Errorf("%w: ES256 verification failed", ErrInvalidSignature)
		}
		return nil
	case AlgEdDSA:
		edPub, ok := pub.(ed25519.PublicKey)
		if !ok || len(edPub) != ed25519.PublicKeySize {
			return fmt.Errorf("%w: key type mismatch for EdDSA", ErrInvalidSignature)
		}
		if len(sig) != ed25519.SignatureSize {
			return fmt.Errorf("%w: EdDSA signature must be %d bytes", ErrInvalidSignature, ed25519.SignatureSize)
		}
		if !ed25519.Verify(edPub, signingInput, sig) {
			return fmt.Errorf("%w: EdDSA verification failed", ErrInvalidSignature)
		}
		return nil
	default:
		return fmt.Errorf("%w: alg=%q", ErrUnsupportedAlg, alg)
	}
}

func parseIDTokenClaims(payload []byte) (*IDTokenClaims, error) {
	dec := json.NewDecoder(bytes.NewReader(payload))
	dec.UseNumber()
	var raw map[string]any
	if err := dec.Decode(&raw); err != nil {
		return nil, fmt.Errorf("%w: parse payload: %w", ErrMalformedJWT, err)
	}
	if raw == nil {
		return nil, fmt.Errorf("%w: empty payload object", ErrMalformedJWT)
	}

	claims := &IDTokenClaims{
		Issuer:            claimString(raw, "iss"),
		Subject:           claimString(raw, "sub"),
		AuthorizedParty:   claimString(raw, "azp"),
		Nonce:             claimString(raw, "nonce"),
		Email:             claimString(raw, "email"),
		EmailVerified:     claimBool(raw, "email_verified"),
		Name:              claimString(raw, "name"),
		PreferredUsername: claimString(raw, "preferred_username"),
		Groups:            ExtractClaimValues(raw, "groups"),
		Roles:             ExtractClaimValues(raw, "roles"),
		RawClaims:         raw,
	}

	if rawAzp, exists := raw["azp"]; exists && rawAzp != nil {
		azpStr, ok := rawAzp.(string)
		if !ok {
			return nil, fmt.Errorf("%w: azp must be a string", ErrMalformedJWT)
		}
		claims.AuthorizedParty = azpStr
	}

	aud, err := parseAudienceClaim(raw["aud"])
	if err != nil {
		return nil, fmt.Errorf("%w: aud: %w", ErrMalformedJWT, err)
	}
	claims.Audience = aud

	if rawExp, exists := raw["exp"]; exists {
		expTime, err := parseNumericDate(rawExp)
		if err != nil {
			return nil, fmt.Errorf("%w: exp: %w", ErrMalformedJWT, err)
		}
		claims.ExpiresAt = expTime
	}
	if rawNbf, exists := raw["nbf"]; exists {
		nbfTime, err := parseNumericDate(rawNbf)
		if err != nil {
			return nil, fmt.Errorf("%w: nbf: %w", ErrMalformedJWT, err)
		}
		claims.NotBefore = &nbfTime
	}
	if rawIat, exists := raw["iat"]; exists {
		iatTime, err := parseNumericDate(rawIat)
		if err != nil {
			return nil, fmt.Errorf("%w: iat: %w", ErrMalformedJWT, err)
		}
		claims.IssuedAt = &iatTime
	}

	return claims, nil
}

func validateIDTokenClaims(claims *IDTokenClaims, opts VerifyOptions) error {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn().UTC()
	skew := opts.ClockSkew
	if skew < 0 {
		skew = 0
	}

	if strings.TrimSpace(claims.Subject) == "" {
		return ErrInvalidSubject
	}
	if opts.Issuer != "" && claims.Issuer != opts.Issuer {
		return fmt.Errorf("%w: got %q, want %q", ErrInvalidIssuer, claims.Issuer, opts.Issuer)
	}
	if opts.Audience != "" {
		if !slices.Contains(claims.Audience, opts.Audience) {
			return fmt.Errorf("%w: client %q not present in aud", ErrInvalidAudience, opts.Audience)
		}
		if len(claims.Audience) > 1 && strings.TrimSpace(claims.AuthorizedParty) == "" {
			return fmt.Errorf("%w: multi-audience token missing required azp claim", ErrInvalidAudience)
		}
		if claims.AuthorizedParty != "" && claims.AuthorizedParty != opts.Audience {
			return fmt.Errorf("%w: azp %q does not match client %q", ErrInvalidAudience, claims.AuthorizedParty, opts.Audience)
		}
	}
	if claims.ExpiresAt.IsZero() {
		return fmt.Errorf("%w: missing exp claim", ErrTokenExpired)
	}
	if !now.Before(claims.ExpiresAt.Add(skew)) {
		return fmt.Errorf("%w: expired at %s", ErrTokenExpired, claims.ExpiresAt.Format(time.RFC3339))
	}
	if claims.NotBefore != nil && now.Add(skew).Before(*claims.NotBefore) {
		return fmt.Errorf("%w: not valid before %s", ErrTokenNotYetValid, claims.NotBefore.Format(time.RFC3339))
	}
	if claims.IssuedAt != nil {
		if claims.IssuedAt.After(now.Add(skew)) {
			return fmt.Errorf("%w: issued at %s", ErrTokenIssuedInFuture, claims.IssuedAt.Format(time.RFC3339))
		}
		if opts.MaxTokenAge > 0 && now.Sub(*claims.IssuedAt) > opts.MaxTokenAge+skew {
			return fmt.Errorf("%w: issued at %s", ErrTokenTooOld, claims.IssuedAt.Format(time.RFC3339))
		}
	}
	if opts.Nonce != "" {
		if err := VerifyNonce(opts.Nonce, claims.Nonce); err != nil {
			return err
		}
	}
	return nil
}

func parseAudienceClaim(v any) ([]string, error) {
	if v == nil {
		return nil, nil
	}
	switch typed := v.(type) {
	case string:
		if strings.TrimSpace(typed) == "" {
			return nil, fmt.Errorf("empty aud claim")
		}
		return []string{typed}, nil
	case []any:
		out := make([]string, 0, len(typed))
		for _, item := range typed {
			s, ok := item.(string)
			if !ok {
				return nil, fmt.Errorf("non-string element in aud array")
			}
			if strings.TrimSpace(s) == "" {
				return nil, fmt.Errorf("empty element in aud array")
			}
			out = append(out, s)
		}
		return out, nil
	default:
		return nil, fmt.Errorf("unexpected aud claim type %T", v)
	}
}

func parseNumericDate(v any) (time.Time, error) {
	switch n := v.(type) {
	case json.Number:
		if i, err := n.Int64(); err == nil {
			return time.Unix(i, 0).UTC(), nil
		}
		f, err := n.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return time.Time{}, fmt.Errorf("invalid numeric date")
		}
		sec, frac := math.Modf(f)
		return time.Unix(int64(sec), int64(frac*float64(time.Second))).UTC(), nil
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return time.Time{}, fmt.Errorf("invalid numeric date")
		}
		sec, frac := math.Modf(n)
		return time.Unix(int64(sec), int64(frac*float64(time.Second))).UTC(), nil
	default:
		return time.Time{}, fmt.Errorf("expected numeric date, got %T", v)
	}
}

func claimString(raw map[string]any, key string) string {
	v, ok := raw[key]
	if !ok || v == nil {
		return ""
	}
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return s
}

func claimBool(raw map[string]any, key string) bool {
	v, ok := raw[key]
	if !ok || v == nil {
		return false
	}
	switch typed := v.(type) {
	case bool:
		return typed
	case string:
		parsed, err := strconv.ParseBool(strings.TrimSpace(typed))
		return err == nil && parsed
	default:
		return false
	}
}

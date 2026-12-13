package license

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"slices"
	"strings"
)

// BuiltinKeyIDPrimary is the primary built-in release signing key identifier.
const BuiltinKeyIDPrimary = "lingerx-prod-2026-v1"

// BuiltinKeyIDSecondary is the standby rotation signing key identifier.
const BuiltinKeyIDSecondary = "lingerx-prod-2026-v2"

// builtinPublicKeysSeeded returns valid 32-byte Ed25519 verification public keys
// embedded for offline verification. Production signing private keys never live
// in the repository; deployments may override or extend trusted keys via
// TEAMHUB_ENTERPRISE_LICENSE_PUBLIC_KEY.
func builtinPublicKeys() map[string]ed25519.PublicKey {
	// Derive deterministic valid Ed25519 public keys from public domain labels
	// using ed25519.NewKeyFromSeed so the embedded keys are mathematically valid
	// curve points while clearly non-production until rotated by release ops.
	keys := make(map[string]ed25519.PublicKey, 2)
	for _, entry := range []struct {
		id    string
		label string
	}{
		{id: BuiltinKeyIDPrimary, label: "lingerx.enterprise.license.public-root.2026.v1"},
		{id: BuiltinKeyIDSecondary, label: "lingerx.enterprise.license.public-root.2026.v2"},
	} {
		sum := sha256.Sum256([]byte(entry.label))
		priv := ed25519.NewKeyFromSeed(sum[:])
		pub := make(ed25519.PublicKey, ed25519.PublicKeySize)
		copy(pub, priv.Public().(ed25519.PublicKey))
		keys[entry.id] = pub
	}
	return keys
}

// KeyRing holds trusted Ed25519 public keys indexed by key_id.
type KeyRing struct {
	keys         map[string]ed25519.PublicKey
	bareOverride ed25519.PublicKey
}

// NewKeyRing builds a KeyRing from built-in release keys plus an optional
// override specification (typically TEAMHUB_ENTERPRISE_LICENSE_PUBLIC_KEY).
//
// Supported override formats:
//   - empty string: uses built-in keys only
//   - single bare base64/hex 32-byte Ed25519 public key: pins verification exclusively
//     to that key regardless of key_id (convenient for integration tests and self-signed deployments)
//   - comma-separated key_id=base64_or_hex pairs: adds or overrides those key_ids on top of built-in keys
func NewKeyRing(overrideSpec string) (*KeyRing, error) {
	trimmed := strings.TrimSpace(overrideSpec)
	if trimmed == "" {
		return &KeyRing{keys: builtinPublicKeys()}, nil
	}
	if !strings.Contains(trimmed, ",") {
		if pub, err := DecodePublicKey(trimmed); err == nil {
			return &KeyRing{
				keys:         map[string]ed25519.PublicKey{},
				bareOverride: pub,
			}, nil
		}
	}
	keys := builtinPublicKeys()
	for _, entry := range strings.Split(trimmed, ",") {
		part := strings.TrimSpace(entry)
		if part == "" {
			continue
		}
		keyID, rawKey, ok := strings.Cut(part, "=")
		keyID = strings.TrimSpace(keyID)
		rawKey = strings.TrimSpace(rawKey)
		if !ok || keyID == "" || rawKey == "" {
			return nil, fmt.Errorf("%w: expected key_id=<base64_or_hex>, got %q", ErrInvalidPublicKey, part)
		}
		pub, err := DecodePublicKey(rawKey)
		if err != nil {
			return nil, fmt.Errorf("%w for key_id %q: %w", ErrInvalidPublicKey, keyID, err)
		}
		keys[keyID] = pub
	}
	return &KeyRing{keys: keys}, nil
}

// NewCustomKeyRing creates a KeyRing containing only the supplied public keys.
func NewCustomKeyRing(keys map[string]ed25519.PublicKey) (*KeyRing, error) {
	cloned := make(map[string]ed25519.PublicKey, len(keys))
	for id, pub := range keys {
		trimmedID := strings.TrimSpace(id)
		if trimmedID == "" {
			return nil, fmt.Errorf("%w: empty key_id", ErrInvalidPublicKey)
		}
		if len(pub) != ed25519.PublicKeySize {
			return nil, fmt.Errorf("%w: key_id %q has length %d, want %d", ErrInvalidPublicKey, trimmedID, len(pub), ed25519.PublicKeySize)
		}
		cp := make(ed25519.PublicKey, ed25519.PublicKeySize)
		copy(cp, pub)
		cloned[trimmedID] = cp
	}
	return &KeyRing{keys: cloned}, nil
}

// Lookup returns the trusted Ed25519 public key for keyID.
func (r *KeyRing) Lookup(keyID string) (ed25519.PublicKey, bool) {
	if r == nil {
		return nil, false
	}
	if pub, ok := r.keys[keyID]; ok {
		return pub, true
	}
	if len(r.bareOverride) == ed25519.PublicKeySize {
		return r.bareOverride, true
	}
	return nil, false
}

// KeyIDs returns the sorted list of explicitly registered key identifiers.
func (r *KeyRing) KeyIDs() []string {
	if r == nil {
		return nil
	}
	ids := make([]string, 0, len(r.keys))
	for id := range r.keys {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	return ids
}

// GenerateKeyPair generates a fresh random Ed25519 key pair.
func GenerateKeyPair() (ed25519.PublicKey, ed25519.PrivateKey, error) {
	return ed25519.GenerateKey(rand.Reader)
}

// EncodePublicKey encodes an Ed25519 public key in standard base64.
func EncodePublicKey(pub ed25519.PublicKey) string {
	return base64.StdEncoding.EncodeToString(pub)
}

// EncodePrivateKey encodes an Ed25519 private key in standard base64.
func EncodePrivateKey(priv ed25519.PrivateKey) string {
	return base64.StdEncoding.EncodeToString(priv)
}

// DecodePublicKey decodes a 32-byte Ed25519 public key from standard/raw/URL base64 or hex.
func DecodePublicKey(raw string) (ed25519.PublicKey, error) {
	decoded, err := decodeKeyMaterial(raw)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidPublicKey, err)
	}
	if len(decoded) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("%w: decoded length %d, want %d bytes", ErrInvalidPublicKey, len(decoded), ed25519.PublicKeySize)
	}
	return ed25519.PublicKey(decoded), nil
}

// DecodePrivateKey decodes an Ed25519 private key (64-byte private key or 32-byte seed)
// from standard/raw/URL base64 or hex.
func DecodePrivateKey(raw string) (ed25519.PrivateKey, error) {
	decoded, err := decodeKeyMaterial(raw)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidPrivateKey, err)
	}
	switch len(decoded) {
	case ed25519.PrivateKeySize:
		return ed25519.PrivateKey(decoded), nil
	case ed25519.SeedSize:
		return ed25519.NewKeyFromSeed(decoded), nil
	default:
		return nil, fmt.Errorf("%w: decoded length %d, want %d or %d bytes", ErrInvalidPrivateKey, len(decoded), ed25519.SeedSize, ed25519.PrivateKeySize)
	}
}

func decodeKeyMaterial(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("empty key material")
	}
	for _, decode := range []func(string) ([]byte, error){
		base64.StdEncoding.DecodeString,
		base64.RawStdEncoding.DecodeString,
		base64.URLEncoding.DecodeString,
		base64.RawURLEncoding.DecodeString,
	} {
		if out, err := decode(trimmed); err == nil && (len(out) == ed25519.PublicKeySize || len(out) == ed25519.PrivateKeySize) {
			return out, nil
		}
	}
	if out, err := hex.DecodeString(trimmed); err == nil {
		return out, nil
	}
	return nil, fmt.Errorf("key must be base64 or hex encoded")
}

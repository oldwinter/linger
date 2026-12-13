package entitlement

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// PublicKeyRecord is exported by GET /v1/entitlements/keys for offline pinning.
type PublicKeyRecord struct {
	Kid       string `json:"kid"`
	Alg       string `json:"alg"`
	PublicKey string `json:"public_key"`
	Active    bool   `json:"active"`
}

type storedKeyRecord struct {
	Kid        string `json:"kid"`
	PrivateKey string `json:"private_key,omitempty"`
	PublicKey  string `json:"public_key"`
	CreatedAt  string `json:"created_at"`
}

type storedKeyFile struct {
	ActiveKid string            `json:"active_kid"`
	Keys      []storedKeyRecord `json:"keys"`
}

type keyEntry struct {
	kid        string
	privateKey ed25519.PrivateKey
	publicKey  ed25519.PublicKey
	createdAt  string
}

// KeyRing manages an active Ed25519 signing key alongside rotated historical
// keys so previously issued offline entitlement tokens remain verifiable.
type KeyRing struct {
	mu        sync.RWMutex
	activeKid string
	keys      map[string]keyEntry
}

// NewKeyRing creates an empty KeyRing.
func NewKeyRing() *KeyRing {
	return &KeyRing{
		keys: map[string]keyEntry{},
	}
}

// GenerateKeyPair creates a fresh Ed25519 key pair with a generated kid if empty.
func GenerateKeyPair(kid string) (keyID string, pub ed25519.PublicKey, priv ed25519.PrivateKey, err error) {
	pub, priv, err = ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return "", nil, nil, err
	}
	keyID = strings.TrimSpace(kid)
	if keyID == "" {
		buf := make([]byte, 4)
		if _, err := rand.Read(buf); err != nil {
			return "", nil, nil, err
		}
		keyID = "k1-" + hex.EncodeToString(buf)
	}
	return keyID, pub, priv, nil
}

// AddKeyPair inserts a signing key pair into the ring; if makeActive is true or
// the ring has no active key, it becomes the active signer.
func (r *KeyRing) AddKeyPair(kid string, priv ed25519.PrivateKey, makeActive bool) error {
	kid = strings.TrimSpace(kid)
	if kid == "" {
		return errors.New("kid must not be empty")
	}
	if len(priv) == ed25519.SeedSize {
		priv = ed25519.NewKeyFromSeed(priv)
	}
	if len(priv) != ed25519.PrivateKeySize {
		return fmt.Errorf("invalid ed25519 private key length %d", len(priv))
	}
	pub := priv.Public().(ed25519.PublicKey)

	r.mu.Lock()
	defer r.mu.Unlock()
	r.keys[kid] = keyEntry{
		kid:        kid,
		privateKey: append(ed25519.PrivateKey(nil), priv...),
		publicKey:  append(ed25519.PublicKey(nil), pub...),
		createdAt:  time.Now().UTC().Format(time.RFC3339),
	}
	if makeActive || r.activeKid == "" {
		r.activeKid = kid
	}
	return nil
}

// AddVerifyKey adds a public-only key for verifying tokens signed by retired keys.
func (r *KeyRing) AddVerifyKey(kid string, pub ed25519.PublicKey) error {
	kid = strings.TrimSpace(kid)
	if kid == "" {
		return errors.New("kid must not be empty")
	}
	if len(pub) != ed25519.PublicKeySize {
		return fmt.Errorf("invalid ed25519 public key length %d", len(pub))
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.keys[kid] = keyEntry{
		kid:       kid,
		publicKey: append(ed25519.PublicKey(nil), pub...),
		createdAt: time.Now().UTC().Format(time.RFC3339),
	}
	return nil
}

// Rotate generates a fresh Ed25519 signing key and makes it active while
// retaining all existing keys for verification.
func (r *KeyRing) Rotate(newKid string) (PublicKeyRecord, error) {
	kid, pub, priv, err := GenerateKeyPair(newKid)
	if err != nil {
		return PublicKeyRecord{}, err
	}
	if err := r.AddKeyPair(kid, priv, true); err != nil {
		return PublicKeyRecord{}, err
	}
	return PublicKeyRecord{
		Kid:       kid,
		Alg:       "Ed25519",
		PublicKey: base64.RawURLEncoding.EncodeToString(pub),
		Active:    true,
	}, nil
}

// ActiveKid returns the currently active signing key ID.
func (r *KeyRing) ActiveKid() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.activeKid
}

// PublicKeys returns all known public keys in deterministic kid order.
func (r *KeyRing) PublicKeys() []PublicKeyRecord {
	r.mu.RLock()
	defer r.mu.RUnlock()
	kids := make([]string, 0, len(r.keys))
	for k := range r.keys {
		kids = append(kids, k)
	}
	sort.Strings(kids)
	out := make([]PublicKeyRecord, 0, len(kids))
	for _, kid := range kids {
		entry := r.keys[kid]
		out = append(out, PublicKeyRecord{
			Kid:       entry.kid,
			Alg:       "Ed25519",
			PublicKey: base64.RawURLEncoding.EncodeToString(entry.publicKey),
			Active:    entry.kid == r.activeKid,
		})
	}
	return out
}

// Sign stamps Claims.Kid with the active signing key ID and returns a signed LGRENT1 token.
func (r *KeyRing) Sign(claims Claims) (string, Claims, error) {
	r.mu.RLock()
	activeKid := r.activeKid
	entry, ok := r.keys[activeKid]
	r.mu.RUnlock()
	if !ok || len(entry.privateKey) != ed25519.PrivateKeySize {
		return "", Claims{}, errors.New("no active signing key available")
	}
	claims.Kid = activeKid
	return SignToken(entry.privateKey, claims)
}

// Verify checks token signature and expiry/grace windows against the KeyRing.
func (r *KeyRing) Verify(token string, now time.Time) (*VerifyResult, error) {
	return VerifyWithLookup(token, now, func(kid string) (ed25519.PublicKey, bool) {
		r.mu.RLock()
		defer r.mu.RUnlock()
		entry, ok := r.keys[kid]
		if !ok {
			return nil, false
		}
		return entry.publicKey, true
	})
}

// LoadOrGenerate loads keys from envSpec ("kid:priv_b64url,...") or keyFile;
// when neither exists, it generates a new key pair and persists it to keyFile.
func LoadOrGenerate(keyFile, envSpec string) (*KeyRing, error) {
	ring := NewKeyRing()
	if strings.TrimSpace(envSpec) != "" {
		entries := strings.Split(envSpec, ",")
		for i, raw := range entries {
			raw = strings.TrimSpace(raw)
			if raw == "" {
				continue
			}
			kid, keyB64, ok := strings.Cut(raw, ":")
			if !ok {
				return nil, fmt.Errorf("invalid COMPANION_SIGNING_KEYS entry %q: expected kid:base64url", raw)
			}
			keyBytes, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(keyB64))
			if err != nil {
				return nil, fmt.Errorf("decode key %q: %w", kid, err)
			}
			if len(keyBytes) == ed25519.PublicKeySize && i > 0 {
				if err := ring.AddVerifyKey(kid, ed25519.PublicKey(keyBytes)); err != nil {
					return nil, err
				}
				continue
			}
			if err := ring.AddKeyPair(kid, ed25519.PrivateKey(keyBytes), i == 0); err != nil {
				return nil, err
			}
		}
		if ring.ActiveKid() == "" {
			return nil, errors.New("COMPANION_SIGNING_KEYS provided no signing key")
		}
		return ring, nil
	}

	if strings.TrimSpace(keyFile) != "" {
		data, err := os.ReadFile(keyFile)
		if err == nil {
			var stored storedKeyFile
			if err := json.Unmarshal(data, &stored); err != nil {
				return nil, fmt.Errorf("parse signing key file %s: %w", keyFile, err)
			}
			for _, rec := range stored.Keys {
				if rec.PrivateKey != "" {
					privBytes, err := base64.RawURLEncoding.DecodeString(rec.PrivateKey)
					if err != nil {
						return nil, fmt.Errorf("decode private key %s: %w", rec.Kid, err)
					}
					if err := ring.AddKeyPair(rec.Kid, ed25519.PrivateKey(privBytes), rec.Kid == stored.ActiveKid); err != nil {
						return nil, err
					}
				} else if rec.PublicKey != "" {
					pubBytes, err := base64.RawURLEncoding.DecodeString(rec.PublicKey)
					if err != nil {
						return nil, fmt.Errorf("decode public key %s: %w", rec.Kid, err)
					}
					if err := ring.AddVerifyKey(rec.Kid, ed25519.PublicKey(pubBytes)); err != nil {
						return nil, err
					}
				}
			}
			if ring.ActiveKid() != "" {
				return ring, nil
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("read signing key file %s: %w", keyFile, err)
		}
	}

	if _, err := ring.Rotate(""); err != nil {
		return nil, err
	}
	if strings.TrimSpace(keyFile) != "" {
		if err := ring.SaveToFile(keyFile); err != nil {
			return nil, err
		}
	}
	return ring, nil
}

// SaveToFile writes the KeyRing to path with 0600 permissions.
func (r *KeyRing) SaveToFile(path string) error {
	r.mu.RLock()
	stored := storedKeyFile{
		ActiveKid: r.activeKid,
		Keys:      make([]storedKeyRecord, 0, len(r.keys)),
	}
	kids := make([]string, 0, len(r.keys))
	for kid := range r.keys {
		kids = append(kids, kid)
	}
	sort.Strings(kids)
	for _, kid := range kids {
		entry := r.keys[kid]
		rec := storedKeyRecord{
			Kid:       entry.kid,
			PublicKey: base64.RawURLEncoding.EncodeToString(entry.publicKey),
			CreatedAt: entry.createdAt,
		}
		if len(entry.privateKey) == ed25519.PrivateKeySize {
			rec.PrivateKey = base64.RawURLEncoding.EncodeToString(entry.privateKey)
		}
		stored.Keys = append(stored.Keys, rec)
	}
	r.mu.RUnlock()

	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	data, err := json.MarshalIndent(stored, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}

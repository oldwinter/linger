package relay

import (
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/crypto/curve25519"
)

const (
	// ChallengeSigLabel domain-separates the Relay's static Ed25519 signature
	// on host registration challenges.
	ChallengeSigLabel = "linger-relay-challenge/1"
	// HostProofLabel domain-separates the Host's X25519 HMAC-SHA256 proof.
	HostProofLabel = "linger-relay-host/1"
)

// Identity holds the Relay node's long-lived static Ed25519 signing identity.
type Identity struct {
	PrivateKey ed25519.PrivateKey
	PublicKey  ed25519.PublicKey
}

// GenerateIdentity creates a new static Ed25519 Relay identity.
func GenerateIdentity() (*Identity, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return &Identity{PrivateKey: priv, PublicKey: pub}, nil
}

// PublicKeyBase64 returns the unpadded base64url encoding of the 32-byte Ed25519 public key.
func (id *Identity) PublicKeyBase64() string {
	return base64.RawURLEncoding.EncodeToString(id.PublicKey)
}

// PrivateKeyBase64 returns the unpadded base64url encoding of the 32-byte Ed25519 seed.
func (id *Identity) PrivateKeyBase64() string {
	return base64.RawURLEncoding.EncodeToString(id.PrivateKey.Seed())
}

// LoadOrGenerateIdentity loads a Relay identity from envSpec or keyFile; if
// keyFile does not exist, a fresh identity is generated and persisted (0600).
func LoadOrGenerateIdentity(keyFile, envSpec string) (*Identity, error) {
	if trimmed := strings.TrimSpace(envSpec); trimmed != "" {
		return ParseIdentityPrivateKey(trimmed)
	}
	if strings.TrimSpace(keyFile) != "" {
		data, err := os.ReadFile(keyFile)
		if err == nil {
			return ParseIdentityPrivateKey(string(data))
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("read relay identity key %s: %w", keyFile, err)
		}
	}
	id, err := GenerateIdentity()
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(keyFile) != "" {
		if err := os.MkdirAll(filepath.Dir(keyFile), 0o750); err != nil {
			return nil, err
		}
		if err := os.WriteFile(keyFile, []byte(id.PrivateKeyBase64()+"\n"), 0o600); err != nil {
			return nil, err
		}
	}
	return id, nil
}

// ParseIdentityPrivateKey decodes an Ed25519 seed (32 bytes) or private key
// (64 bytes) from unpadded base64url, standard base64, or hex.
func ParseIdentityPrivateKey(raw string) (*Identity, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("empty relay identity key")
	}
	var decoded []byte
	var err error
	for _, fn := range []func(string) ([]byte, error){
		base64.RawURLEncoding.DecodeString,
		base64.StdEncoding.DecodeString,
		hex.DecodeString,
	} {
		decoded, err = fn(trimmed)
		if err == nil && (len(decoded) == ed25519.SeedSize || len(decoded) == ed25519.PrivateKeySize) {
			break
		}
	}
	switch len(decoded) {
	case ed25519.SeedSize:
		priv := ed25519.NewKeyFromSeed(decoded)
		return &Identity{PrivateKey: priv, PublicKey: priv.Public().(ed25519.PublicKey)}, nil
	case ed25519.PrivateKeySize:
		priv := ed25519.PrivateKey(append([]byte(nil), decoded...))
		return &Identity{PrivateKey: priv, PublicKey: priv.Public().(ed25519.PublicKey)}, nil
	default:
		return nil, errors.New("invalid relay Ed25519 private key encoding")
	}
}

// ChallengeSignatureInput constructs the canonical domain-separated byte
// sequence signed by the Relay's static Ed25519 identity key.
func ChallengeSignatureInput(relayPublic, nonce []byte, hostEndpoint string) []byte {
	endpointBytes := []byte(hostEndpoint)
	buf := make([]byte, 0, len(ChallengeSigLabel)+4+len(relayPublic)+4+len(nonce)+4+len(endpointBytes))
	buf = append(buf, ChallengeSigLabel...)
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(relayPublic)))
	buf = append(buf, relayPublic...)
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(nonce)))
	buf = append(buf, nonce...)
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(endpointBytes)))
	buf = append(buf, endpointBytes...)
	return buf
}

// SignChallenge produces the static Ed25519 challenge signature over
// (relayPublic, nonce, hostEndpoint).
func (id *Identity) SignChallenge(relayPublic, nonce []byte, hostEndpoint string) []byte {
	return ed25519.Sign(id.PrivateKey, ChallengeSignatureInput(relayPublic, nonce, hostEndpoint))
}

// ComputeHostProof computes HMAC-SHA256(X25519(priv, peerPub), "linger-relay-host/1" || nonce || hostPub).
func ComputeHostProof(priv, peerPub, nonce, hostPub []byte) ([]byte, error) {
	if len(priv) != 32 || len(peerPub) != 32 || len(hostPub) != 32 {
		return nil, errors.New("invalid X25519 key length")
	}
	shared, err := curve25519.X25519(priv, peerPub)
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, shared)
	mac.Write([]byte(HostProofLabel))
	mac.Write(nonce)
	mac.Write(hostPub)
	return mac.Sum(nil), nil
}

// VerifyHostProof checks the host's X25519 proof in constant time.
func VerifyHostProof(relayPriv, hostPub, nonce, proof []byte) bool {
	if len(proof) != sha256.Size {
		return false
	}
	expected, err := ComputeHostProof(relayPriv, hostPub, nonce, hostPub)
	if err != nil {
		return false
	}
	return hmac.Equal(expected, proof)
}

// HostIDFromPublicKey derives the 32-character lowercase hex Host ID from a
// 32-byte X25519 static public key.
func HostIDFromPublicKey(hostPub []byte) string {
	sum := sha256.Sum256(hostPub)
	return hex.EncodeToString(sum[:16])
}

// GenerateEphemeralX25519 creates a fresh 32-byte X25519 keypair.
func GenerateEphemeralX25519() (priv, pub []byte, err error) {
	priv = make([]byte, 32)
	if _, err = rand.Read(priv); err != nil {
		return nil, nil, err
	}
	pub, err = curve25519.X25519(priv, curve25519.Basepoint)
	if err != nil {
		return nil, nil, err
	}
	return priv, pub, nil
}

// CanonicalHostEndpoint computes "<normalized_host><path>" for challenge signing,
// stripping default ports (:443 for wss/https and :80 for ws/http).
func CanonicalHostEndpoint(r *http.Request, publicHostOverride string, trustProxyHeaders bool) string {
	isTLS := r.TLS != nil
	if !isTLS && trustProxyHeaders {
		if strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https") {
			isTLS = true
		}
	}
	host := strings.ToLower(strings.TrimSpace(publicHostOverride))
	if host == "" {
		host = strings.ToLower(strings.TrimSpace(r.Host))
	}
	if h, p, err := net.SplitHostPort(host); err == nil && ((isTLS && p == "443") || (!isTLS && p == "80")) {
		if strings.Contains(h, ":") {
			host = "[" + h + "]"
		} else {
			host = h
		}
	}
	path := r.URL.Path
	if path == "" {
		path = "/v1/host"
	}
	return host + path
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

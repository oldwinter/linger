// Package relaytransport implements the Noise_XK encrypted session protocol
// between the native Go mobile app and TeamHub's Mobile Gateway, over direct
// LAN/Tailscale WebSockets or via apps/relay.
package relaytransport

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/flynn/noise"
	"golang.org/x/crypto/curve25519"
)

// ProtocolPrologue binds every Noise_XK handshake to the linger-mobile/1 wire
// protocol version and precedes the computer's 32-byte static public key.
const ProtocolPrologue = "linger-mobile/1"

// RelayProofLabel domain-separates the host registration HMAC computed between
// a computer and apps/relay.
const RelayProofLabel = "linger-relay-host/1"

// CipherSuite is Noise_XK_25519_ChaChaPoly_SHA256, matching mobilegateway.
var CipherSuite = noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashSHA256)

// ErrHandshake indicates that a Noise_XK handshake failed or violated the wire
// contract (for example, an unexpected payload or mismatched pinned host key).
var ErrHandshake = errors.New("noise handshake failed")

// KeyPair is a 32-byte X25519 static key pair belonging to the phone.
type KeyPair struct {
	Private []byte
	Public  []byte
}

// GenerateKeyPair creates a fresh random X25519 key pair using crypto/rand.
func GenerateKeyPair() (KeyPair, error) {
	secret := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, secret); err != nil {
		return KeyPair{}, fmt.Errorf("generate phone key: %w", err)
	}
	return KeyPairFromPrivate(secret)
}

// KeyPairFromPrivate derives an X25519 key pair from 32 private key bytes.
func KeyPairFromPrivate(secret []byte) (KeyPair, error) {
	if len(secret) != 32 {
		return KeyPair{}, fmt.Errorf("private key has %d bytes, want 32", len(secret))
	}
	priv := append([]byte(nil), secret...)
	pub, err := curve25519.X25519(priv, curve25519.Basepoint)
	if err != nil {
		return KeyPair{}, fmt.Errorf("derive public key: %w", err)
	}
	return KeyPair{Private: priv, Public: pub}, nil
}

// Zero overwrites the private key bytes in memory.
func (k *KeyPair) Zero() {
	for i := range k.Private {
		k.Private[i] = 0
	}
}

// EncodeKey encodes a 32-byte key as unpadded base64url, matching TeamHub
// pairing URIs and relay protocol payloads.
func EncodeKey(key []byte) string {
	return base64.RawURLEncoding.EncodeToString(key)
}

// ParseKey decodes a 32-byte X25519 key from unpadded base64url, padded
// base64url, standard base64, or 64-character hex.
func ParseKey(encoded string) ([]byte, error) {
	raw := strings.TrimSpace(encoded)
	if raw == "" {
		return nil, errors.New("key is empty")
	}
	if len(raw) == 64 {
		if decoded, err := hex.DecodeString(raw); err == nil && len(decoded) == 32 {
			return decoded, nil
		}
	}
	for _, enc := range []*base64.Encoding{
		base64.RawURLEncoding,
		base64.URLEncoding,
		base64.RawStdEncoding,
		base64.StdEncoding,
	} {
		if decoded, err := enc.DecodeString(raw); err == nil && len(decoded) == 32 {
			return decoded, nil
		}
	}
	return nil, errors.New("key must decode to 32 bytes (base64url or hex)")
}

// HostIDOf computes the 32-char lowercase hex Relay Host ID (the first 16
// bytes of SHA-256 over the computer's 32-byte static public key).
func HostIDOf(computerPublic []byte) string {
	sum := sha256.Sum256(computerPublic)
	return hex.EncodeToString(sum[:16])
}

// Prologue returns the exact Noise handshake prologue bytes for computerPublic.
func Prologue(computerPublic []byte) []byte {
	out := make([]byte, 0, len(ProtocolPrologue)+len(computerPublic))
	out = append(out, ProtocolPrologue...)
	return append(out, computerPublic...)
}

// RelayHostProof computes the HMAC-SHA256 registration proof verified by
// apps/relay for host registration.
func RelayHostProof(hostPrivate, relayPublic, nonce, hostPublic []byte) ([]byte, error) {
	if len(hostPrivate) != 32 || len(relayPublic) != 32 || len(hostPublic) != 32 {
		return nil, errors.New("relay proof keys must be 32 bytes")
	}
	shared, err := curve25519.X25519(hostPrivate, relayPublic)
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, shared)
	mac.Write([]byte(RelayProofLabel))
	mac.Write(nonce)
	mac.Write(hostPublic)
	return mac.Sum(nil), nil
}

// Initiator runs the phone side of the Noise_XK_25519_ChaChaPoly_SHA256
// handshake against a computer whose static public key is pinned up front.
// It is not safe for concurrent use.
type Initiator struct {
	state *noise.HandshakeState
}

// NewInitiator initializes a Noise_XK initiator state pinned to computerPublic.
// If randomReader is nil, crypto/rand.Reader is used.
func NewInitiator(phoneKey KeyPair, computerPublic []byte, randomReader io.Reader) (*Initiator, error) {
	if len(phoneKey.Private) != 32 || len(phoneKey.Public) != 32 {
		return nil, errors.New("phone key pair must contain 32-byte keys")
	}
	if len(computerPublic) != 32 {
		return nil, errors.New("computer public key must be 32 bytes")
	}
	state, err := noise.NewHandshakeState(noise.Config{
		CipherSuite: CipherSuite,
		Pattern:     noise.HandshakeXK,
		Initiator:   true,
		Prologue:    Prologue(computerPublic),
		StaticKeypair: noise.DHKey{
			Private: append([]byte(nil), phoneKey.Private...),
			Public:  append([]byte(nil), phoneKey.Public...),
		},
		PeerStatic: append([]byte(nil), computerPublic...),
		Random:     randomReader,
	})
	if err != nil {
		return nil, fmt.Errorf("init noise handshake: %w", err)
	}
	return &Initiator{state: state}, nil
}

// WriteFirst produces message 1 ("-> e, es") with an empty payload.
func (i *Initiator) WriteFirst() ([]byte, error) {
	msg, _, _, err := i.state.WriteMessage(nil, nil)
	if err != nil {
		return nil, fmt.Errorf("%w: write first: %w", ErrHandshake, err)
	}
	return msg, nil
}

// ReadSecond verifies message 2 ("<- e, ee") and enforces an empty payload.
func (i *Initiator) ReadSecond(message []byte) error {
	payload, _, _, err := i.state.ReadMessage(nil, message)
	if err != nil || len(payload) != 0 {
		return ErrHandshake
	}
	return nil
}

// WriteThird produces message 3 ("-> s, se") carrying hello, and returns the
// split transport ciphers: send encrypts phone-to-computer frames and recv
// decrypts computer-to-phone frames (starting with the welcome at nonce 0).
func (i *Initiator) WriteThird(hello []byte) (message []byte, send, recv *noise.CipherState, err error) {
	msg, phoneToComputer, computerToPhone, err := i.state.WriteMessage(nil, hello)
	if err != nil || phoneToComputer == nil || computerToPhone == nil {
		return nil, nil, nil, ErrHandshake
	}
	return msg, phoneToComputer, computerToPhone, nil
}

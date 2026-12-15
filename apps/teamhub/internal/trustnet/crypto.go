package trustnet

import (
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/flynn/noise"
	"golang.org/x/crypto/chacha20poly1305"
	"golang.org/x/crypto/curve25519"
)

const (
	// NoiseA2APrologue domain-separates peer A2A Noise_XK sessions from
	// paired-phone "linger-mobile/1" handshakes so neither protocol can cross-authenticate.
	NoiseA2APrologue = "linger-trust-a2a/1"

	// InviteCodePrefix identifies a LingerX Trusted Person one-time invite code.
	InviteCodePrefix = "LXTP1-"

	// InviteQRScheme is the canonical scannable deep-link URI for Trusted Person pairing.
	InviteQRScheme = "lingerx://trust-pair"

	sealedEnvelopeVersion byte = 0x01
	x25519KeyBytes             = 32
	xchachaNonceBytes          = chacha20poly1305.NonceSizeX

	hkdfSaltA2AEnvelope = "lingerx-trust-a2a/v1/envelope-salt"
	hkdfInfoA2AEnvelope = "lingerx-trust-a2a/v1/aead-key"
	hkdfSaltInviteMeta  = "lingerx-trust-a2a/v1/invite-meta-salt"
	hkdfInfoInviteMeta  = "lingerx-trust-a2a/v1/invite-meta-key"
)

var noiseCipherSuite = noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashSHA256)

// StaticKeypair holds a 32-byte X25519 static key pair.
type StaticKeypair struct {
	Private []byte
	Public  []byte
}

// GenerateStaticKeypair creates a fresh X25519 static identity key pair.
func GenerateStaticKeypair() (StaticKeypair, error) {
	priv := make([]byte, x25519KeyBytes)
	if _, err := rand.Read(priv); err != nil {
		return StaticKeypair{}, fmt.Errorf("generate X25519 private key: %w", err)
	}
	return StaticKeypairFromPrivate(priv)
}

// StaticKeypairFromPrivate derives the matching X25519 public key from 32 private bytes.
func StaticKeypairFromPrivate(priv []byte) (StaticKeypair, error) {
	if len(priv) != x25519KeyBytes {
		return StaticKeypair{}, ErrInvalidInput
	}
	privCopy := append([]byte(nil), priv...)
	pub, err := curve25519.X25519(privCopy, curve25519.Basepoint)
	if err != nil {
		clear(privCopy)
		return StaticKeypair{}, fmt.Errorf("derive X25519 public key: %w", err)
	}
	return StaticKeypair{Private: privCopy, Public: pub}, nil
}

// Zeroize overwrites private key material in memory.
func (k *StaticKeypair) Zeroize() {
	if k == nil {
		return
	}
	clear(k.Private)
}

// HostIDFromPublicKey derives the 32 lowercase hex character host identifier matching
// mobilegateway.HostIDOf and companion-cloud relay.HostIDFromPublicKey.
func HostIDFromPublicKey(pub []byte) string {
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:16])
}

// EncodePublicKey returns unpadded base64url encoding of the 32-byte public key.
func EncodePublicKey(pub []byte) string {
	return base64.RawURLEncoding.EncodeToString(pub)
}

// DecodePublicKey parses a 32-byte X25519 public key from raw base64url or standard base64.
func DecodePublicKey(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, ErrInvalidInput
	}
	pub, err := base64.RawURLEncoding.DecodeString(trimmed)
	if err != nil || len(pub) != x25519KeyBytes {
		pub, err = base64.StdEncoding.DecodeString(trimmed)
		if err != nil || len(pub) != x25519KeyBytes {
			return nil, ErrInvalidInput
		}
	}
	return pub, nil
}

// SafetyFingerprint computes a deterministic human-verifiable safety number
// ("12345-67890-12345-67890") symmetric across both peers (sorted keys), or a
// local identity fingerprint when peerPub is empty.
func SafetyFingerprint(localPub, peerPub []byte) string {
	h := sha256.New()
	_, _ = h.Write([]byte("lingerx-trust-safety-number/v1|"))
	if len(peerPub) == 0 {
		_, _ = h.Write(localPub)
	} else {
		a, b := localPub, peerPub
		if string(b) < string(a) {
			a, b = b, a
		}
		_, _ = h.Write(a)
		_, _ = h.Write([]byte("|"))
		_, _ = h.Write(b)
	}
	sum := h.Sum(nil)
	groups := make([]string, 4)
	for i := range 4 {
		v := binary.BigEndian.Uint32(sum[i*4 : (i+1)*4])
		groups[i] = fmt.Sprintf("%05d", v%100000)
	}
	return strings.Join(groups, "-")
}

// NoiseSession wraps an established Noise_XK_25519_ChaChaPoly_SHA256 E2EE peer session.
type NoiseSession struct {
	PeerPublicKey []byte
	PeerHostID    string
	sendCipher    *noise.CipherState
	recvCipher    *noise.CipherState
}

// EncryptFrame encrypts one A2A binary frame under the Noise_XK transport cipher.
func (s *NoiseSession) EncryptFrame(plaintext []byte) ([]byte, error) {
	if s == nil || s.sendCipher == nil {
		return nil, ErrDecryptFailed
	}
	return s.sendCipher.Encrypt(nil, nil, plaintext)
}

// DecryptFrame authenticates and decrypts one A2A binary frame under the Noise_XK transport cipher.
func (s *NoiseSession) DecryptFrame(ciphertext []byte) ([]byte, error) {
	if s == nil || s.recvCipher == nil {
		return nil, ErrDecryptFailed
	}
	plain, err := s.recvCipher.Decrypt(nil, nil, ciphertext)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	return plain, nil
}

func noisePrologue(responderPub []byte) []byte {
	out := make([]byte, 0, len(NoiseA2APrologue)+len(responderPub))
	out = append(out, NoiseA2APrologue...)
	return append(out, responderPub...)
}

// NoiseInitiator runs the initiator side of a 3-message Noise_XK peer A2A handshake.
type NoiseInitiator struct {
	state     *noise.HandshakeState
	remotePub []byte
}

// NewNoiseInitiator constructs a Noise_XK initiator bound to remotePub.
func NewNoiseInitiator(local StaticKeypair, remotePub []byte) (*NoiseInitiator, error) {
	if len(local.Private) != x25519KeyBytes || len(local.Public) != x25519KeyBytes || len(remotePub) != x25519KeyBytes {
		return nil, ErrInvalidInput
	}
	state, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:   noiseCipherSuite,
		Pattern:       noise.HandshakeXK,
		Initiator:     true,
		Prologue:      noisePrologue(remotePub),
		StaticKeypair: noise.DHKey{Private: append([]byte(nil), local.Private...), Public: append([]byte(nil), local.Public...)},
		PeerStatic:    append([]byte(nil), remotePub...),
	})
	if err != nil {
		return nil, fmt.Errorf("init noise XK initiator: %w", err)
	}
	return &NoiseInitiator{state: state, remotePub: append([]byte(nil), remotePub...)}, nil
}

// WriteMessage1 produces "-> e, es" with an empty payload.
func (n *NoiseInitiator) WriteMessage1() ([]byte, error) {
	msg, _, _, err := n.state.WriteMessage(nil, nil)
	return msg, err
}

// ReadMessage2 consumes "<- e, ee".
func (n *NoiseInitiator) ReadMessage2(msg []byte) error {
	payload, _, _, err := n.state.ReadMessage(nil, msg)
	if err != nil || len(payload) != 0 {
		return ErrDecryptFailed
	}
	return nil
}

// WriteMessage3 produces "-> s, se" and returns the established forward-secret NoiseSession.
func (n *NoiseInitiator) WriteMessage3(hello []byte) ([]byte, *NoiseSession, error) {
	msg, sendC, recvC, err := n.state.WriteMessage(nil, hello)
	if err != nil || sendC == nil || recvC == nil {
		return nil, nil, ErrDecryptFailed
	}
	return msg, &NoiseSession{
		PeerPublicKey: append([]byte(nil), n.remotePub...),
		PeerHostID:    HostIDFromPublicKey(n.remotePub),
		sendCipher:    sendC,
		recvCipher:    recvC,
	}, nil
}

// NoiseResponder runs the responder side of a 3-message Noise_XK peer A2A handshake.
type NoiseResponder struct {
	state *noise.HandshakeState
}

// NewNoiseResponder constructs a Noise_XK responder for local's static X25519 identity.
func NewNoiseResponder(local StaticKeypair) (*NoiseResponder, error) {
	if len(local.Private) != x25519KeyBytes || len(local.Public) != x25519KeyBytes {
		return nil, ErrInvalidInput
	}
	state, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:   noiseCipherSuite,
		Pattern:       noise.HandshakeXK,
		Initiator:     false,
		Prologue:      noisePrologue(local.Public),
		StaticKeypair: noise.DHKey{Private: append([]byte(nil), local.Private...), Public: append([]byte(nil), local.Public...)},
	})
	if err != nil {
		return nil, fmt.Errorf("init noise XK responder: %w", err)
	}
	return &NoiseResponder{state: state}, nil
}

// ReadMessage1 consumes "-> e, es".
func (r *NoiseResponder) ReadMessage1(msg []byte) error {
	payload, _, _, err := r.state.ReadMessage(nil, msg)
	if err != nil || len(payload) != 0 {
		return ErrDecryptFailed
	}
	return nil
}

// WriteMessage2 produces "<- e, ee".
func (r *NoiseResponder) WriteMessage2() ([]byte, error) {
	msg, _, _, err := r.state.WriteMessage(nil, nil)
	return msg, err
}

// ReadMessage3 consumes "-> s, se", verifies peer static key via isTrustedPeer,
// and returns the hello bytes and established NoiseSession.
func (r *NoiseResponder) ReadMessage3(msg []byte, isTrustedPeer func(peerPub []byte) bool) ([]byte, *NoiseSession, error) {
	hello, recvC, sendC, err := r.state.ReadMessage(nil, msg)
	if err != nil || recvC == nil || sendC == nil {
		return nil, nil, ErrDecryptFailed
	}
	peerPub := append([]byte(nil), r.state.PeerStatic()...)
	if len(peerPub) != x25519KeyBytes {
		return nil, nil, ErrDecryptFailed
	}
	if isTrustedPeer != nil && !isTrustedPeer(peerPub) {
		return nil, nil, ErrPeerRevoked
	}
	return hello, &NoiseSession{
		PeerPublicKey: peerPub,
		PeerHostID:    HostIDFromPublicKey(peerPub),
		sendCipher:    sendC,
		recvCipher:    recvC,
	}, nil
}

// SealedA2AEnvelopeInner is the encrypted inner JSON structure inside a peer A2A packet.
type SealedA2AEnvelopeInner struct {
	Version        int             `json:"v"`
	Protocol       string          `json:"protocol"`
	GroupContextID string          `json:"group_context_id,omitempty"`
	PayloadSHA256  string          `json:"payload_sha256"`
	SentAt         time.Time       `json:"sent_at"`
	Payload        json.RawMessage `json:"payload"`
}

// SealA2APacket encrypts plaintext end-to-end from sender to recipientPub using
// ephemeral+static mutual X25519 ECDH (es || ss), HKDF-SHA256, and XChaCha20-Poly1305
// with AAD bound to (senderHostID, recipientHostID, protocol).
// Wire format: version(1B) || ephemeralPub(32B) || nonce(24B) || ciphertext || tag(16B).
func SealA2APacket(sender StaticKeypair, recipientPub []byte, protocol string, plaintext []byte) ([]byte, error) {
	if len(sender.Private) != x25519KeyBytes || len(sender.Public) != x25519KeyBytes || len(recipientPub) != x25519KeyBytes {
		return nil, ErrInvalidInput
	}
	ephem, err := GenerateStaticKeypair()
	if err != nil {
		return nil, err
	}
	defer ephem.Zeroize()

	es, err := curve25519.X25519(ephem.Private, recipientPub)
	if err != nil {
		return nil, fmt.Errorf("ecdh es: %w", err)
	}
	defer clear(es)

	ss, err := curve25519.X25519(sender.Private, recipientPub)
	if err != nil {
		return nil, fmt.Errorf("ecdh ss: %w", err)
	}
	defer clear(ss)

	ikm := make([]byte, 0, len(es)+len(ss)+len(ephem.Public)+len(sender.Public)+len(recipientPub))
	ikm = append(ikm, es...)
	ikm = append(ikm, ss...)
	ikm = append(ikm, ephem.Public...)
	ikm = append(ikm, sender.Public...)
	ikm = append(ikm, recipientPub...)
	defer clear(ikm)

	aeadKey, err := hkdf.Key(sha256.New, ikm, []byte(hkdfSaltA2AEnvelope), hkdfInfoA2AEnvelope, 32)
	if err != nil {
		return nil, fmt.Errorf("derive envelope key: %w", err)
	}
	defer clear(aeadKey)

	aead, err := chacha20poly1305.NewX(aeadKey)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, xchachaNonceBytes)
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	aad := a2aEnvelopeAAD(HostIDFromPublicKey(sender.Public), HostIDFromPublicKey(recipientPub), protocol)
	out := make([]byte, 0, 1+x25519KeyBytes+xchachaNonceBytes+len(plaintext)+aead.Overhead())
	out = append(out, sealedEnvelopeVersion)
	out = append(out, ephem.Public...)
	out = append(out, nonce...)
	return aead.Seal(out, nonce, plaintext, aad), nil
}

// OpenA2APacket authenticates senderPub and decrypts a packet produced by SealA2APacket.
func OpenA2APacket(recipient StaticKeypair, senderPub []byte, protocol string, sealed []byte) ([]byte, error) {
	if len(recipient.Private) != x25519KeyBytes || len(recipient.Public) != x25519KeyBytes || len(senderPub) != x25519KeyBytes {
		return nil, ErrInvalidInput
	}
	minLen := 1 + x25519KeyBytes + xchachaNonceBytes + chacha20poly1305.Overhead
	if len(sealed) < minLen || sealed[0] != sealedEnvelopeVersion {
		return nil, ErrDecryptFailed
	}
	ephemPub := sealed[1 : 1+x25519KeyBytes]
	nonce := sealed[1+x25519KeyBytes : 1+x25519KeyBytes+xchachaNonceBytes]
	ciphertext := sealed[1+x25519KeyBytes+xchachaNonceBytes:]

	es, err := curve25519.X25519(recipient.Private, ephemPub)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	defer clear(es)

	ss, err := curve25519.X25519(recipient.Private, senderPub)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	defer clear(ss)

	ikm := make([]byte, 0, len(es)+len(ss)+len(ephemPub)+len(senderPub)+len(recipient.Public))
	ikm = append(ikm, es...)
	ikm = append(ikm, ss...)
	ikm = append(ikm, ephemPub...)
	ikm = append(ikm, senderPub...)
	ikm = append(ikm, recipient.Public...)
	defer clear(ikm)

	aeadKey, err := hkdf.Key(sha256.New, ikm, []byte(hkdfSaltA2AEnvelope), hkdfInfoA2AEnvelope, 32)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	defer clear(aeadKey)

	aead, err := chacha20poly1305.NewX(aeadKey)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	aad := a2aEnvelopeAAD(HostIDFromPublicKey(senderPub), HostIDFromPublicKey(recipient.Public), protocol)
	plain, err := aead.Open(nil, nonce, ciphertext, aad)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	return plain, nil
}

func a2aEnvelopeAAD(senderHostID, recipientHostID, protocol string) []byte {
	return []byte("lingerx-trust-a2a/v1|" + senderHostID + "|" + recipientHostID + "|" + protocol)
}

// InviteMetadata is the client-encrypted rendezvous metadata embedded in one-time invites.
type InviteMetadata struct {
	DisplayName string `json:"display_name"`
	Label       string `json:"label,omitempty"`
	RelayURL    string `json:"relay_url,omitempty"`
	HostID      string `json:"host_id"`
	PublicKey   string `json:"public_key"`
}

// InviteClaimPayload is the encrypted mutual-consent acceptance blob sent by the invite claimer.
type InviteClaimPayload struct {
	DisplayName  string    `json:"display_name"`
	HostID       string    `json:"host_id"`
	PublicKey    string    `json:"public_key"`
	RelayURL     string    `json:"relay_url,omitempty"`
	ConsentedAt  time.Time `json:"consented_at"`
	InviteDigest string    `json:"invite_digest"`
}

// GenerateInviteCode produces a single-use 192-bit random invite code ("LXTP1-...") and its SHA-256 hex hash.
func GenerateInviteCode() (code string, hashHex string, err error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", "", err
	}
	code = InviteCodePrefix + base64.RawURLEncoding.EncodeToString(buf)
	return code, HashInviteCode(code), nil
}

// HashInviteCode computes the lowercase SHA-256 hex digest of an invite code.
func HashInviteCode(code string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(code)))
	return hex.EncodeToString(sum[:])
}

// SealInviteMetadata encrypts InviteMetadata under a key derived from the one-time inviteCode.
func SealInviteMetadata(inviteCode string, meta InviteMetadata) (string, error) {
	raw, err := json.Marshal(meta)
	if err != nil {
		return "", err
	}
	key, err := hkdf.Key(sha256.New, []byte(strings.TrimSpace(inviteCode)), []byte(hkdfSaltInviteMeta), hkdfInfoInviteMeta, 32)
	if err != nil {
		return "", err
	}
	defer clear(key)
	aead, err := chacha20poly1305.NewX(key)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, xchachaNonceBytes)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	out := make([]byte, 0, 1+xchachaNonceBytes+len(raw)+aead.Overhead())
	out = append(out, sealedEnvelopeVersion)
	out = append(out, nonce...)
	sealed := aead.Seal(out, nonce, raw, []byte("invite-meta:"+HashInviteCode(inviteCode)))
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

// OpenInviteMetadata decrypts InviteMetadata sealed by SealInviteMetadata.
func OpenInviteMetadata(inviteCode, sealedB64 string) (InviteMetadata, error) {
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(sealedB64))
	if err != nil {
		return InviteMetadata{}, ErrDecryptFailed
	}
	if len(raw) < 1+xchachaNonceBytes+chacha20poly1305.Overhead || raw[0] != sealedEnvelopeVersion {
		return InviteMetadata{}, ErrDecryptFailed
	}
	key, err := hkdf.Key(sha256.New, []byte(strings.TrimSpace(inviteCode)), []byte(hkdfSaltInviteMeta), hkdfInfoInviteMeta, 32)
	if err != nil {
		return InviteMetadata{}, ErrDecryptFailed
	}
	defer clear(key)
	aead, err := chacha20poly1305.NewX(key)
	if err != nil {
		return InviteMetadata{}, ErrDecryptFailed
	}
	plain, err := aead.Open(nil, raw[1:1+xchachaNonceBytes], raw[1+xchachaNonceBytes:], []byte("invite-meta:"+HashInviteCode(inviteCode)))
	if err != nil {
		return InviteMetadata{}, ErrDecryptFailed
	}
	var out InviteMetadata
	if err := json.Unmarshal(plain, &out); err != nil {
		return InviteMetadata{}, ErrDecryptFailed
	}
	return out, nil
}

// BuildInviteQRURI encodes an invite into a scannable lingerx://trust-pair QR URI.
func BuildInviteQRURI(code, hostID, pubKeyB64, displayName, relayURL, fingerprint string) string {
	q := url.Values{}
	q.Set("v", "1")
	q.Set("code", code)
	q.Set("host", hostID)
	q.Set("pk", pubKeyB64)
	if strings.TrimSpace(displayName) != "" {
		q.Set("name", strings.TrimSpace(displayName))
	}
	if strings.TrimSpace(relayURL) != "" {
		q.Set("relay", strings.TrimSpace(relayURL))
	}
	if strings.TrimSpace(fingerprint) != "" {
		q.Set("fp", strings.TrimSpace(fingerprint))
	}
	return InviteQRScheme + "?" + q.Encode()
}

// ParsedInviteInput captures fields extracted from either a lingerx://trust-pair QR URI
// or a bare LXTP1-... one-time invite code.
type ParsedInviteInput struct {
	Code        string
	CodeHash    string
	HostID      string
	PublicKey   string
	DisplayName string
	RelayURL    string
}

// ParseInviteInput parses a scanned QR URI or pasted one-time invite code.
func ParseInviteInput(raw string) (ParsedInviteInput, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ParsedInviteInput{}, ErrInvalidInput
	}
	if strings.HasPrefix(trimmed, InviteQRScheme) {
		u, err := url.Parse(trimmed)
		if err != nil {
			return ParsedInviteInput{}, ErrInvalidInput
		}
		q := u.Query()
		code := strings.TrimSpace(q.Get("code"))
		hostID := strings.ToLower(strings.TrimSpace(q.Get("host")))
		pk := strings.TrimSpace(q.Get("pk"))
		if !strings.HasPrefix(code, InviteCodePrefix) || len(code) < 20 {
			return ParsedInviteInput{}, ErrInvalidInput
		}
		if hostID != "" || pk != "" {
			pubBytes, err := DecodePublicKey(pk)
			if err != nil || HostIDFromPublicKey(pubBytes) != hostID {
				return ParsedInviteInput{}, errors.New("invite QR host_id does not match static public key")
			}
		}
		return ParsedInviteInput{
			Code:        code,
			CodeHash:    HashInviteCode(code),
			HostID:      hostID,
			PublicKey:   pk,
			DisplayName: strings.TrimSpace(q.Get("name")),
			RelayURL:    strings.TrimSpace(q.Get("relay")),
		}, nil
	}
	if !strings.HasPrefix(trimmed, InviteCodePrefix) || len(trimmed) < 20 {
		return ParsedInviteInput{}, ErrInvalidInput
	}
	return ParsedInviteInput{
		Code:     trimmed,
		CodeHash: HashInviteCode(trimmed),
	}, nil
}

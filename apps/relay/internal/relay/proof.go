package relay

import (
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"net"
	"net/http"
	"strings"

	"golang.org/x/crypto/curve25519"
)

// proofLabel domain-separates the host proof; the Mobile Gateway computes the
// same value from its side of the X25519 exchange.
const proofLabel = "linger-relay-host/1"

// challengeSigLabel domain-separates the Relay's static Ed25519 challenge
// signature; the Mobile Gateway verifies the exact same transcript before
// computing or sending its host proof.
const challengeSigLabel = "linger-relay-challenge/1"

// hostProof returns HMAC-SHA256(X25519(relayPrivate, hostKey), label || nonce
// || hostKey). X25519 fails for low-order host keys, which therefore never
// prove anything.
func hostProof(relayPrivate, nonce, hostKey []byte) ([]byte, error) {
	shared, err := curve25519.X25519(relayPrivate, hostKey)
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, shared)
	mac.Write([]byte(proofLabel))
	mac.Write(nonce)
	mac.Write(hostKey)
	return mac.Sum(nil), nil
}

// verifyHostProof reports whether proof shows possession of the private key
// behind hostKey.
func verifyHostProof(relayPrivate, nonce, hostKey, proof []byte) bool {
	if len(hostKey) != curve25519.PointSize {
		return false
	}
	expected, err := hostProof(relayPrivate, nonce, hostKey)
	if err != nil {
		return false
	}
	return hmac.Equal(expected, proof)
}

// hostID is the lowercase hex of the first 16 bytes of SHA-256(hostKey).
func hostID(hostKey []byte) string {
	sum := sha256.Sum256(hostKey)
	return hex.EncodeToString(sum[:16])
}

// challengeHostEndpoint canonicalizes the host control-link endpoint
// (lowercase host without default port + path) bound into the Relay's challenge
// signature so direct TLS and reverse-proxied deployments compute the exact
// same value as the connecting host.
func challengeHostEndpoint(r *http.Request) string {
	host := strings.ToLower(strings.TrimSpace(r.Host))
	if h, p, err := net.SplitHostPort(host); err == nil && (p == "443" || p == "80") {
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

func challengeSignatureInput(relayPublic, nonce []byte, hostEndpoint string) []byte {
	endpointBytes := []byte(hostEndpoint)
	buf := make([]byte, 0, len(challengeSigLabel)+4+len(relayPublic)+4+len(nonce)+4+len(endpointBytes))
	buf = append(buf, challengeSigLabel...)
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(relayPublic)))
	buf = append(buf, relayPublic...)
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(nonce)))
	buf = append(buf, nonce...)
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(endpointBytes)))
	buf = append(buf, endpointBytes...)
	return buf
}

// signChallenge signs (relayPublic, nonce, hostEndpoint) with the Relay's
// persistent static Ed25519 identity private key.
func signChallenge(identityKey ed25519.PrivateKey, relayPublic, nonce []byte, hostEndpoint string) []byte {
	return ed25519.Sign(identityKey, challengeSignatureInput(relayPublic, nonce, hostEndpoint))
}

// VerifyChallengeSignature reports whether sig is a valid Ed25519 signature by
// identityPub over (relayPublic, nonce, hostEndpoint).
func VerifyChallengeSignature(identityPub ed25519.PublicKey, relayPublic, nonce []byte, hostEndpoint string, sig []byte) bool {
	if len(identityPub) != ed25519.PublicKeySize || len(sig) != ed25519.SignatureSize {
		return false
	}
	return ed25519.Verify(identityPub, challengeSignatureInput(relayPublic, nonce, hostEndpoint), sig)
}

package license

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
)

// SigningMessage returns the domain-separated canonical bytes signed by Ed25519.
// Binding envelope_version and key_id prevents cross-version or key_id substitution.
func SigningMessage(envelopeVersion, keyID string, payloadBytes []byte) []byte {
	header := envelopeVersion + "\n" + keyID + "\n"
	msg := make([]byte, 0, len(header)+len(payloadBytes))
	msg = append(msg, header...)
	msg = append(msg, payloadBytes...)
	return msg
}

// SignPayload validates payload, encodes it as canonical JSON, signs it with
// Ed25519, and returns both the Envelope and formatted JSON bytes suitable for
// writing to a .lingerx-license file.
func SignPayload(keyID string, privateKey ed25519.PrivateKey, payload Payload) (Envelope, []byte, error) {
	trimmedKeyID := strings.TrimSpace(keyID)
	if trimmedKeyID == "" || len(trimmedKeyID) > 128 {
		return Envelope{}, nil, fmt.Errorf("%w: key_id must be 1..128 characters", ErrMalformedEnvelope)
	}
	if len(privateKey) != ed25519.PrivateKeySize {
		return Envelope{}, nil, fmt.Errorf("%w: private key length %d, want %d", ErrInvalidPrivateKey, len(privateKey), ed25519.PrivateKeySize)
	}
	if payload.Schema == "" {
		payload.Schema = PayloadSchemaV1
	}
	payload.IssuedAt = payload.IssuedAt.UTC()
	payload.NotBefore = payload.NotBefore.UTC()
	payload.ExpiresAt = payload.ExpiresAt.UTC()
	if err := payload.Validate(); err != nil {
		return Envelope{}, nil, err
	}
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return Envelope{}, nil, fmt.Errorf("marshal license payload: %w", err)
	}
	sig := ed25519.Sign(privateKey, SigningMessage(EnvelopeVersionV1, trimmedKeyID, payloadBytes))
	env := Envelope{
		EnvelopeVersion: EnvelopeVersionV1,
		KeyID:           trimmedKeyID,
		PayloadB64:      base64.StdEncoding.EncodeToString(payloadBytes),
		SignatureB64:    base64.StdEncoding.EncodeToString(sig),
	}
	encoded, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return Envelope{}, nil, fmt.Errorf("marshal license envelope: %w", err)
	}
	encoded = append(encoded, '\n')
	return env, encoded, nil
}

// ParseEnvelope strictly decodes a JSON license envelope without verifying its signature.
func ParseEnvelope(raw []byte) (Envelope, error) {
	var env Envelope
	if err := decodeStrictJSON(raw, &env); err != nil {
		return Envelope{}, fmt.Errorf("%w: %w", ErrMalformedEnvelope, err)
	}
	if env.EnvelopeVersion == "" {
		return Envelope{}, fmt.Errorf("%w: missing envelope_version", ErrMalformedEnvelope)
	}
	if env.EnvelopeVersion != EnvelopeVersionV1 {
		return Envelope{}, fmt.Errorf("%w: %q", ErrUnsupportedEnvelopeVersion, env.EnvelopeVersion)
	}
	if strings.TrimSpace(env.KeyID) == "" || len(env.KeyID) > 128 {
		return Envelope{}, fmt.Errorf("%w: missing or invalid key_id", ErrMalformedEnvelope)
	}
	if strings.TrimSpace(env.PayloadB64) == "" || strings.TrimSpace(env.SignatureB64) == "" {
		return Envelope{}, fmt.Errorf("%w: payload_b64 and signature_b64 are required", ErrMalformedEnvelope)
	}
	return env, nil
}

// VerifyEnvelope parses and cryptographically verifies an offline .lingerx-license
// envelope against ring. When expectedFingerprint is non-empty and the payload
// binds a deployment_fingerprint, both must match exactly.
func VerifyEnvelope(raw []byte, ring *KeyRing, expectedFingerprint string) (VerifiedLicense, error) {
	env, err := ParseEnvelope(raw)
	if err != nil {
		return VerifiedLicense{}, err
	}
	pub, ok := ring.Lookup(env.KeyID)
	if !ok {
		return VerifiedLicense{}, fmt.Errorf("%w: %q", ErrUnknownKeyID, env.KeyID)
	}
	payloadBytes, err := base64.StdEncoding.DecodeString(env.PayloadB64)
	if err != nil {
		return VerifiedLicense{}, fmt.Errorf("%w: invalid payload_b64: %w", ErrMalformedEnvelope, err)
	}
	sigBytes, err := base64.StdEncoding.DecodeString(env.SignatureB64)
	if err != nil {
		return VerifiedLicense{}, fmt.Errorf("%w: invalid signature_b64: %w", ErrMalformedEnvelope, err)
	}
	if len(sigBytes) != ed25519.SignatureSize {
		return VerifiedLicense{}, fmt.Errorf("%w: invalid signature length %d", ErrInvalidSignature, len(sigBytes))
	}
	if !ed25519.Verify(pub, SigningMessage(env.EnvelopeVersion, env.KeyID, payloadBytes), sigBytes) {
		return VerifiedLicense{}, ErrInvalidSignature
	}

	var payload Payload
	if err := decodeStrictJSON(payloadBytes, &payload); err != nil {
		return VerifiedLicense{}, fmt.Errorf("%w: %w", ErrMalformedPayload, err)
	}
	if err := payload.Validate(); err != nil {
		return VerifiedLicense{}, err
	}
	if payload.DeploymentFingerprint != "" {
		if strings.TrimSpace(expectedFingerprint) == "" || payload.DeploymentFingerprint != strings.TrimSpace(expectedFingerprint) {
			return VerifiedLicense{}, fmt.Errorf("%w: license requires %q, deployment has %q", ErrFingerprintMismatch, payload.DeploymentFingerprint, strings.TrimSpace(expectedFingerprint))
		}
	}
	digest := sha256.Sum256(payloadBytes)
	return VerifiedLicense{
		Envelope:      env,
		Payload:       payload,
		PayloadBytes:  payloadBytes,
		PayloadSHA256: hex.EncodeToString(digest[:]),
	}, nil
}

// VerifyEnvelopeFile reads a .lingerx-license file from disk and verifies it offline.
func VerifyEnvelopeFile(filePath string, ring *KeyRing, expectedFingerprint string) (VerifiedLicense, error) {
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return VerifiedLicense{}, fmt.Errorf("read license file: %w", err)
	}
	return VerifyEnvelope(raw, ring, expectedFingerprint)
}

func decodeStrictJSON(raw []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return fmt.Errorf("trailing data after JSON object")
	}
	return nil
}

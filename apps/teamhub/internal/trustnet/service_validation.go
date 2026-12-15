package trustnet

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

func isValidTrustText(s string) bool {
	return utf8.ValidString(s) && !strings.ContainsRune(s, 0)
}

func validateTrustStrings(values ...string) error {
	for _, v := range values {
		if !isValidTrustText(v) {
			return ErrInvalidInput
		}
	}
	return nil
}

func validateTrustStringSlice(values []string) error {
	for _, v := range values {
		if !isValidTrustText(v) {
			return ErrInvalidInput
		}
	}
	return nil
}

// verifyCloudInviteClaim fails closed unless the claimed invite carries a valid
// mutually-authenticated E2EE trust_claim packet from the claiming peer whose
// embedded host ID, public key, and invite digest match the pending invite.
func verifyCloudInviteClaim(kp StaticKeypair, peerPub []byte, inv InviteRecord, remote CloudInviteRecord) (string, bool) {
	claimB64 := strings.TrimSpace(remote.ClaimEnvelopeB64)
	if claimB64 == "" {
		return "", false
	}
	rawClaim, err := base64.RawURLEncoding.DecodeString(claimB64)
	if err != nil {
		rawClaim, err = base64.StdEncoding.DecodeString(claimB64)
		if err != nil {
			return "", false
		}
	}
	plainClaim, err := OpenA2APacket(kp, peerPub, "trust_claim", rawClaim)
	if err != nil {
		return "", false
	}
	var cp InviteClaimPayload
	if err := json.Unmarshal(plainClaim, &cp); err != nil {
		return "", false
	}
	if strings.ToLower(strings.TrimSpace(cp.HostID)) != strings.ToLower(strings.TrimSpace(remote.ClaimedByHostID)) {
		return "", false
	}
	if strings.TrimSpace(cp.PublicKey) != strings.TrimSpace(remote.ClaimedPublicKey) {
		return "", false
	}
	if strings.ToLower(strings.TrimSpace(cp.InviteDigest)) != strings.ToLower(strings.TrimSpace(inv.InviteCodeHash)) {
		return "", false
	}
	peerName := strings.TrimSpace(cp.DisplayName)
	if !isValidTrustText(peerName) {
		return "", false
	}
	if peerName == "" {
		peerName = "Trusted Contact"
	}
	if runes := []rune(peerName); len(runes) > 120 {
		peerName = string(runes[:120])
	}
	return peerName, true
}

const inboundDedupSeparator = "|c:"

// formatInboundDedupKeys derives bounded replay-deduplication keys from both
// remoteEnvelopeID (when supplied) and a 192-bit SHA-256 digest of rawCipher.
// The stored RemoteEnvelopeID value always fits within the 128-char DB CHECK bound.
func formatInboundDedupKeys(remoteEnvelopeID string, rawCipher []byte) (storedID, remoteKey, cipherTag string, err error) {
	trimmed := strings.TrimSpace(remoteEnvelopeID)
	if !isValidTrustText(trimmed) || utf8.RuneCountInString(trimmed) > 128 {
		return "", "", "", ErrInvalidInput
	}
	cipherSum := sha256.Sum256(rawCipher)
	cipherTag = hex.EncodeToString(cipherSum[:24]) // 48 hex chars (192 bits)
	if trimmed == "" {
		return inboundDedupSeparator + cipherTag, "", cipherTag, nil
	}
	remoteKey = trimmed
	if len(remoteKey) > 77 || strings.Contains(remoteKey, inboundDedupSeparator) {
		keySum := sha256.Sum256([]byte(trimmed))
		remoteKey = "h:" + hex.EncodeToString(keySum[:16])
	}
	return remoteKey + inboundDedupSeparator + cipherTag, remoteKey, cipherTag, nil
}

func splitInboundDedupKeys(stored string) (remoteKey, cipherTag string) {
	if left, right, ok := strings.Cut(stored, inboundDedupSeparator); ok {
		return left, right
	}
	return stored, ""
}

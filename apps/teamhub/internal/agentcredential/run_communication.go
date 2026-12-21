package agentcredential

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

const communicationDomain = "teamhub.run_communication.v1"

// The mode is both visible to the Daemon and part of the signed domain.
// Rechecking it at use prevents a stale exchange from dropping a new review.
func communicationMode(reviewRequired bool) string {
	if reviewRequired {
		return "review"
	}
	return "standard"
}

// IssueCommunicationGrant binds the Daemon's private capability to this exact
// exchanged token. A workspace can hold a valid CLI Run token but must never
// be able to impersonate the Daemon's native tool calls.
func IssueCommunicationGrant(ctx context.Context, token string, reviewRequired bool) string {
	key := RunTokenSigningKeyFromContext(ctx)
	if len(key) == 0 || !strings.HasPrefix(token, RunTokenPrefix) {
		return ""
	}
	digest := sha256.Sum256([]byte(token))
	grant, err := secretbox.Sign(key, communicationDomain+"."+communicationMode(reviewRequired), hex.EncodeToString(digest[:]))
	if err != nil {
		return ""
	}
	return communicationMode(reviewRequired) + "." + grant
}

// ValidCommunicationGrant checks the ordinary credential and live business authorization.
// Renewal invalidates the pairing with a grant from another token.
func ValidCommunicationGrant(ctx context.Context, token, grant string, reviewRequired bool) bool {
	key := RunTokenSigningKeyFromContext(ctx)
	if len(key) == 0 || !strings.HasPrefix(token, RunTokenPrefix) || grant == "" {
		return false
	}
	mode, signature, ok := strings.Cut(grant, ".")
	if !ok || mode != communicationMode(reviewRequired) {
		return false
	}
	var bound string
	digest := sha256.Sum256([]byte(token))
	return secretbox.Verify(key, communicationDomain+"."+mode, signature, &bound) && bound == hex.EncodeToString(digest[:])
}

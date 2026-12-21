package agentcredential

import (
	"bytes"
	"strings"
	"testing"
)

func TestCommunicationGrantBindsExchangedToken(t *testing.T) {
	ctx := WithRunTokenSigningKey(t.Context(), bytes.Repeat([]byte{1}, 32))
	const token = RunTokenPrefix + "fixture"
	grant := IssueCommunicationGrant(ctx, token, false)
	if !ValidCommunicationGrant(ctx, token, grant, false) {
		t.Fatal("matching pair rejected")
	}
	if ValidCommunicationGrant(ctx, token, grant, true) || ValidCommunicationGrant(ctx, token, strings.Replace(grant, "standard.", "review.", 1), true) || ValidCommunicationGrant(ctx, token, "", false) || ValidCommunicationGrant(ctx, token+"2", grant, false) ||
		ValidCommunicationGrant(t.Context(), token, grant, false) || ValidCommunicationGrant(ctx, token, grant+"extra", false) ||
		ValidCommunicationGrant(WithRunTokenSigningKey(t.Context(), bytes.Repeat([]byte{2}, 32)), token, grant, false) ||
		IssueCommunicationGrant(ctx, "legacy", false) != "" || IssueCommunicationGrant(t.Context(), token, false) != "" {
		t.Fatal("unbound capability accepted")
	}
}

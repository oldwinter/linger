package app

import (
	"context"
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/commitments"
)

func TestCommitmentPreviewPermissions(t *testing.T) {
	orig := lookupLocalAiHostOwnerAccount
	t.Cleanup(func() { lookupLocalAiHostOwnerAccount = orig })
	owner := "acct_1"
	lookupLocalAiHostOwnerAccount = func(context.Context, *App) (string, error) { return owner, nil }
	a := &App{commitmentPreview: &commitments.Preview{Model: stubPreviewCompleter{reply: "[]"}}}
	const body = `{"excerpts":[{"day":"2026-12-19","speaker":"A","text":"I won't do it."}]}`
	for _, tc := range []struct {
		tenant, account, payload string
		want                     int
	}{
		{"ten_1", "acct_1", body, http.StatusOK},
		{"ten_2", "acct_1", body, http.StatusNotFound},
		{"ten_1", "other", body, http.StatusForbidden},
		{"ten_1", "acct_1", `{"excerpts":[]}`, http.StatusBadRequest},
		{"ten_1", "acct_1", `{"tools":[]}`, http.StatusBadRequest},
	} {
		owner = tc.account
		c, rec := newPreviewChatTestContext(tc.payload, tc.tenant, "ten_1")
		c.Request.URL.Path = "/v0/tenants/" + tc.tenant + "/me/commitment-preview"
		a.previewCommitments(c)
		if rec.Code != tc.want || rec.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("got %d, want %d", rec.Code, tc.want)
		}
	}
}

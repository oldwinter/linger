package app

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestBatchRowAccessAndBounds(t *testing.T) {
	owner := "other"
	previous := lookupLocalAiHostOwnerAccount
	lookupLocalAiHostOwnerAccount = func(context.Context, *App) (string, error) { return owner, nil }
	t.Cleanup(func() { lookupLocalAiHostOwnerAccount = previous })
	app := &App{}
	const id = "41e48758-dd89-42a9-ba1b-0879854cbcc6"
	const body = `{"model":"local","revision":1,"prompt":"one"}`
	for _, handler := range []gin.HandlerFunc{app.listBatchRowModels, app.runBatchRow} {
		c, rec := newPreviewChatTestContext(body, "tenant", "tenant")
		handler(c)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("non-owner status %d", rec.Code)
		}
		c, rec = newPreviewChatTestContext(body, "other-space", "tenant")
		handler(c)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("cross-Space status %d", rec.Code)
		}
	}
	owner = "acct_1"
	for _, tc := range []struct {
		suffix, body string
		status       int
	}{
		{".0.1", body, 400}, {".101.1", body, 400}, {".1.4", body, 400}, {".1.0", body, 400},
		{".1.1", strings.Replace(body, "local", "", 1), 400},
		{".1.1", strings.Replace(body, "one", strings.Repeat("x", 4001), 1), 400},
		{".1.1", strings.Replace(body, "}", `,"tools":[]}`, 1), 400},
		{".100.3", body, 503},
	} {
		c, rec := newPreviewChatTestContext(tc.body, "tenant", "tenant")
		c.Request.Header.Set("Idempotency-Key", id+tc.suffix)
		app.runBatchRow(c)
		if rec.Code != tc.status {
			t.Errorf("key suffix %q status %d want %d", tc.suffix, rec.Code, tc.status)
		}
	}
}

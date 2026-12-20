package app

import (
	"context"
	"net/http"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestSkillRehearsalGuardsBeforeReadingBindings(t *testing.T) {
	original := lookupLocalAiHostOwnerAccount
	t.Cleanup(func() { lookupLocalAiHostOwnerAccount = original })
	lookupLocalAiHostOwnerAccount = func(context.Context, *App) (string, error) {
		return "another_host_owner", nil
	}
	app := &App{}
	for _, tc := range []struct {
		name, tenant, forwarded string
		status                  int
	}{
		{"remote", "same", "1", http.StatusNotFound},
		{"wrong space", "other", "", http.StatusNotFound},
		{"wrong owner", "same", "", http.StatusForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, handler := range []func(*gin.Context){app.listSkillRehearsalSources, app.rehearseAgentSkill} {
				c, rec := newPreviewChatTestContext("{}", "same", tc.tenant)
				c.Request.Host = "localhost"
				c.Request.RemoteAddr = "127.0.0.1:5000"
				if tc.forwarded != "" {
					c.Request.Header.Set("X-Linger-Mesh-Forwarded", tc.forwarded)
				}
				handler(c)
				if rec.Code != tc.status || rec.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("status=%d headers=%v", rec.Code, rec.Header())
				}
			}
		})
	}
}

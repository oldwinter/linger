package app

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestUpdateTenantAgentAvatarRejectsUnsafeImagePayloadsBeforeDB(t *testing.T) {
	t.Parallel()

	a := &App{agents: &agentregistry.Service{}}
	htmlAsPNG := "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("<html><script>alert('xss')</script></html>"))
	webpPolyglot := "data:image/webp;base64," + base64.StdEncoding.EncodeToString(
		append([]byte{'R', 'I', 'F', 'F', 4, 0, 0, 0, 'W', 'E', 'B', 'P'}, []byte("<html><script>alert(1)</script></html>")...),
	)

	cases := map[string]map[string]any{
		"html_as_png":   {"avatar_key": "image:3366FF", "avatar_image": htmlAsPNG},
		"webp_polyglot": {"avatar_key": "image:3366FF", "avatar_image": webpPolyglot},
		"webp_stub":     {"avatar_key": "image:3366FF", "avatar_image": "data:image/webp;base64,UklGRg=="},
		"png_stub":      {"avatar_key": "image:3366FF", "avatar_image": "data:image/png;base64,iVBORw0KGgo="},
		"oversized_url": {"avatar_key": "image:3366FF", "avatar_image": "data:image/png;base64," + strings.Repeat("A", 131072)},
		"invalid_key":   {"avatar_key": ""},
	}

	for name, payload := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			body, err := json.Marshal(payload)
			if err != nil {
				t.Fatalf("marshal payload: %v", err)
			}
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest(http.MethodPut, "/v0/tenants/tenant_1/agents/actor_1/avatar", bytes.NewReader(body))
			c.Request.Header.Set("Content-Type", "application/json")
			c.Params = gin.Params{{Key: "tenantId", Value: "tenant_1"}, {Key: "agentId", Value: "actor_1"}}
			c.Set("request_id", "req-test")
			c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct_1"}})

			a.updateTenantAgentAvatar(c)

			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status=%d body=%s, want 400 INVALID_REQUEST", rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), "INVALID_REQUEST") {
				t.Fatalf("body=%s, want INVALID_REQUEST", rec.Body.String())
			}
		})
	}
}

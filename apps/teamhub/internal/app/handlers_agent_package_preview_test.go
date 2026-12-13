package app

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubPreviewCompleter struct {
	reply string
	err   error
}

func (s stubPreviewCompleter) Complete(context.Context, agentpackage.PreviewCompletionRequest) (string, error) {
	return s.reply, s.err
}

func newPreviewChatTestContext(body, tenantParam, sessionTenant string) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(http.MethodPost, "/v0/tenants/"+tenantParam+"/agents/package-preview-chat", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	c.Request = req
	c.Params = gin.Params{{Key: "tenantId", Value: tenantParam}}
	c.Set("request_id", "req_preview")
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acct_1",
			HumanTenantID: sessionTenant,
			HumanActorID:  "actor_1",
		},
	})
	return c, rec
}

func TestPreviewChatTenantAgentPackageLifecycleAndGuards(t *testing.T) {
	origOwner := lookupLocalAiHostOwnerAccount
	t.Cleanup(func() { lookupLocalAiHostOwnerAccount = origOwner })
	lookupLocalAiHostOwnerAccount = func(context.Context, *App) (string, error) {
		return "acct_1", nil
	}

	exported, err := agentpackage.BuildArchive(agentpackage.ExportSource{
		Name:         "Demo Bot",
		Description:  "Helps draft release notes.",
		Tagline:      "Crisp release notes in seconds",
		DemoPrompts:  []string{"Draft notes for v0.4"},
		SoulMarkdown: "# Demo Bot\n\nWrite crisp release notes.",
	})
	if err != nil || exported.Blocked {
		t.Fatalf("BuildArchive: err=%v blocked=%v", err, exported.Blocked)
	}
	encoded := base64.StdEncoding.EncodeToString(exported.Archive)

	// Strictly nil DB pool proves zero persistence is even wired.
	app := &App{
		agentPackagePreview: agentpackage.NewPreviewChatRunner(
			stubPreviewCompleter{reply: "Drafted v0.4 highlights."},
			2,
		),
	}

	// Turn 1 succeeds with manifest_summary v1.1 fields and security headers.
	payload, _ := json.Marshal(map[string]any{
		"archive_base64": encoded,
		"messages":       []map[string]string{{"role": "user", "content": "Draft notes for v0.4"}},
	})
	c, rec := newPreviewChatTestContext(string(payload), "ten_1", "ten_1")
	app.previewChatTenantAgentPackage(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing security headers: %v", rec.Header())
	}
	var resp httpapi.AgentPackagePreviewChatResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.TurnIndex != 1 || resp.RemainingTurns != 2 || resp.MaxTurns != 3 || resp.ManifestSummary.SchemaVersion != "2.0" {
		t.Fatalf("unexpected response: %+v", resp)
	}
	if resp.ManifestSummary.Tagline == nil || *resp.ManifestSummary.Tagline != "Crisp release notes in seconds" {
		t.Fatalf("missing v1.1 tagline in manifest_summary: %+v", resp.ManifestSummary)
	}

	// Non-owner in the same tenant is blocked with 403.
	lookupLocalAiHostOwnerAccount = func(context.Context, *App) (string, error) {
		return "acct_other_owner", nil
	}
	c, rec = newPreviewChatTestContext(string(payload), "ten_1", "ten_1")
	app.previewChatTenantAgentPackage(c)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-owner status=%d want 403 body=%s", rec.Code, rec.Body.String())
	}
	lookupLocalAiHostOwnerAccount = func(context.Context, *App) (string, error) {
		return "acct_1", nil
	}

	// Cross-tenant returns 404.
	c, rec = newPreviewChatTestContext(string(payload), "ten_other", "ten_1")
	app.previewChatTenantAgentPackage(c)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant status=%d want 404", rec.Code)
	}

	// 4th user turn returns 400 TRIAL_TURN_LIMIT_REACHED.
	overLimit, _ := json.Marshal(map[string]any{
		"archive_base64": encoded,
		"messages": []map[string]string{
			{"role": "user", "content": "1"},
			{"role": "assistant", "content": "a1"},
			{"role": "user", "content": "2"},
			{"role": "assistant", "content": "a2"},
			{"role": "user", "content": "3"},
			{"role": "assistant", "content": "a3"},
			{"role": "user", "content": "4"},
		},
	})
	c, rec = newPreviewChatTestContext(string(overLimit), "ten_1", "ten_1")
	app.previewChatTenantAgentPackage(c)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "TRIAL_TURN_LIMIT_REACHED") {
		t.Fatalf("4th turn status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Secret-bearing archive returns 422 SECRET_SCAN_BLOCKED without leaking secret.
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w1, _ := zw.Create("manifest.json")
	_, _ = w1.Write([]byte(`{"schema_version":"1.1","package_kind":"linger-agent","exported_at":"2026-12-07T00:00:00Z","agent":{"name":"Leaky"}}`))
	w2, _ := zw.Create("SOUL.md")
	synthetic := "gh" + "p_" + strings.Repeat("Ab3d9Z", 6)
	_, _ = w2.Write([]byte("token=" + synthetic + "\n"))
	_ = zw.Close()

	secretPayload, _ := json.Marshal(map[string]any{
		"archive_base64": base64.StdEncoding.EncodeToString(buf.Bytes()),
		"messages":       []map[string]string{{"role": "user", "content": "hi"}},
	})
	c, rec = newPreviewChatTestContext(string(secretPayload), "ten_1", "ten_1")
	app.previewChatTenantAgentPackage(c)
	if rec.Code != http.StatusUnprocessableEntity || !strings.Contains(rec.Body.String(), "SECRET_SCAN_BLOCKED") {
		t.Fatalf("secret archive status=%d body=%s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), synthetic) {
		t.Fatal("blocked preview response leaked secret value")
	}

	// Encrypted personal backup archive must be strictly rejected with 400 ENCRYPTED_PACKAGE_NOT_ALLOWED.
	encryptedExport, err := agentpackage.BuildArchive(agentpackage.ExportSource{
		Name:         "Encrypted Bot",
		SoulMarkdown: "# Encrypted Bot\n\nPrivate personal agent.",
		Passphrase:   "correct-horse-battery-staple",
	})
	if err != nil || !encryptedExport.Encrypted {
		t.Fatalf("BuildArchive encrypted: err=%v encrypted=%v", err, encryptedExport.Encrypted)
	}
	encPayload, _ := json.Marshal(map[string]any{
		"archive_base64": base64.StdEncoding.EncodeToString(encryptedExport.Archive),
		"messages":       []map[string]string{{"role": "user", "content": "hi"}},
	})
	c, rec = newPreviewChatTestContext(string(encPayload), "ten_1", "ten_1")
	app.previewChatTenantAgentPackage(c)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "ENCRYPTED_PACKAGE_NOT_ALLOWED") {
		t.Fatalf("encrypted archive status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Offline model returns 503 PREVIEW_MODEL_UNAVAILABLE.
	offlineApp := &App{
		agentPackagePreview: agentpackage.NewPreviewChatRunner(
			stubPreviewCompleter{err: agentpackage.ErrPreviewModelUnavailable},
			1,
		),
	}
	c, rec = newPreviewChatTestContext(string(payload), "ten_1", "ten_1")
	offlineApp.previewChatTenantAgentPackage(c)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "PREVIEW_MODEL_UNAVAILABLE") {
		t.Fatalf("offline status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Rate-limited caller returns 429 PREVIEW_RATE_LIMITED with Retry-After.
	rateApp := &App{
		agentPackagePreview: agentpackage.NewPreviewChatRunner(
			stubPreviewCompleter{reply: "ok"},
			2,
		),
	}
	for i := 0; i < agentpackage.DefaultPreviewRateLimitMax; i++ {
		c, rec = newPreviewChatTestContext(string(payload), "ten_1", "ten_1")
		rateApp.previewChatTenantAgentPackage(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("rate warm call %d status=%d body=%s", i, rec.Code, rec.Body.String())
		}
	}
	c, rec = newPreviewChatTestContext(string(payload), "ten_1", "ten_1")
	rateApp.previewChatTenantAgentPackage(c)
	if rec.Code != http.StatusTooManyRequests || !strings.Contains(rec.Body.String(), "PREVIEW_RATE_LIMITED") || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("rate limited status=%d retry=%q body=%s", rec.Code, rec.Header().Get("Retry-After"), rec.Body.String())
	}
}

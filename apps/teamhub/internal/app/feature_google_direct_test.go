package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestGoogleDirectOAuthHandlersRoundTrip(t *testing.T) {
	gin.SetMode(gin.TestMode)
	repo := directgoogle.NewMemoryRepository()
	repo.GrantMember("tenant_abc", "acct_owner")

	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i + 7)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(rawKey))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}

	application := &App{
		googleDirect: directgoogle.NewWithRepository(repo, box, nil, slog.New(slog.DiscardHandler)),
		logger:       slog.New(slog.DiscardHandler),
	}

	router := gin.New()
	injectSession := func(accountID string) gin.HandlerFunc {
		return func(c *gin.Context) {
			c.Set("request_id", "req_test_google_direct")
			c.Set(principalKey, principal{
				Session: store.GetActiveSessionRow{AccountID: accountID},
			})
			c.Next()
		}
	}
	router.GET("/v0/tenants/:tenantId/connectors/google-direct", injectSession("acct_owner"), application.getGoogleDirectOAuthConfig)
	router.PUT("/v0/tenants/:tenantId/connectors/google-direct", injectSession("acct_owner"), application.saveGoogleDirectOAuthConfig)
	router.DELETE("/v0/tenants/:tenantId/connectors/google-direct", injectSession("acct_owner"), application.deleteGoogleDirectOAuthConfig)
	router.GET("/v0/tenants/:tenantId/connectors/google-direct-forbidden", injectSession("acct_other"), application.getGoogleDirectOAuthConfig)

	// 1. Forbidden for non-member.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_abc/connectors/google-direct-forbidden", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-member GET status = %d, want 403", rec.Code)
	}

	// 2. PUT saves config and seals client secret without echoing plaintext.
	syntheticSecret := strings.Join([]string{"handler", "sec", "999"}, "-")
	payload, _ := json.Marshal(httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId:     "333444555666-web.apps.googleusercontent.com",
		ClientSecret: &syntheticSecret,
		Scopes:       []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly, httpapi.GoogleDirectOAuthScopeDriveReadonly},
	})
	rec = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPut, "/v0/tenants/tenant_abc/connectors/google-direct", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", rec.Header().Get("Cache-Control"))
	}
	if strings.Contains(rec.Body.String(), syntheticSecret) {
		t.Fatalf("PUT response leaked plaintext secret: %s", rec.Body.String())
	}

	// 3. GET reflects saved state.
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_abc/connectors/google-direct", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var view httpapi.GoogleDirectOAuthConfigView
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatalf("decode view: %v", err)
	}
	if !view.Configured || !view.ClientSecretConfigured || len(view.Scopes) != 2 {
		t.Fatalf("unexpected GET view: %+v", view)
	}

	// 4. DELETE removes configuration cleanly.
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v0/tenants/tenant_abc/connectors/google-direct", nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE status = %d, want 204", rec.Code)
	}
}

type staticDirectGoogleResolver struct {
	target directgoogle.ComputerTarget
	err    error
}

func (r staticDirectGoogleResolver) ResolveOnlineComputer(_ context.Context, _, _, _ string) (directgoogle.ComputerTarget, error) {
	if r.err != nil {
		return directgoogle.ComputerTarget{}, r.err
	}
	return r.target, nil
}

func TestAppGoogleDirectRPCBridgeGuardrailsAndSync(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 22, 0, 0, 0, time.UTC)

	repo := directgoogle.NewMemoryRepository()
	repo.GrantMember("tenant_abc", "acct_owner")

	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i + 11)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(rawKey))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	svc := directgoogle.NewWithRepository(repo, box, nil, slog.New(slog.DiscardHandler))
	svc.SetClock(func() time.Time { return fixedNow })

	syntheticSecret := strings.Join([]string{"app", "gdirect", "sec", "42"}, "-")
	if _, err := svc.SaveConfig(ctx, "tenant_abc", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId:     "444555666777-app.apps.googleusercontent.com",
		ClientSecret: &syntheticSecret,
		Scopes: []httpapi.GoogleDirectOAuthScope{
			httpapi.GoogleDirectOAuthScopeGmailReadonly,
			httpapi.GoogleDirectOAuthScopeCalendarEvents,
		},
	}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}

	internalTok := strings.Join([]string{"node", "internal", "tok", "42"}, "-")
	rpcCalls := 0
	mockNode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rpcCalls++
		if r.Header.Get("Authorization") != "Bearer "+internalTok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{
			"action": "calendar_create_event",
			"result": {"id": "evt_confirmed", "summary": "Quarterly Demo"},
			"token_health": {
				"configured": true,
				"connected": true,
				"token_healthy": true,
				"needs_reauth": false,
				"has_refresh_token": true,
				"account_email": "owner@example.test",
				"token_expires_at": "2026-12-04T23:30:00Z",
				"observed_at": "2026-12-04T22:00:00Z"
			}
		}`)
	}))
	t.Cleanup(mockNode.Close)

	transport := directgoogle.NewHTTPTransport(mockNode.URL, internalTok, mockNode.Client(), slog.New(slog.DiscardHandler))
	resolver := staticDirectGoogleResolver{
		target: directgoogle.ComputerTarget{TenantID: "tenant_abc", OwnerActorID: "actor_owner", ComputerID: "comp_1"},
	}
	svc.SetRPCBridge(directgoogle.NewRPCBridge(svc, resolver, transport, slog.New(slog.DiscardHandler)))

	application := &App{
		googleDirect: svc,
		logger:       slog.New(slog.DiscardHandler),
	}

	// 1. Calendar mutation MUST be held before any RPC call.
	held, err := application.ExecuteGoogleDirectTool(ctx, directgoogle.ExecuteToolRequest{
		TenantID:    "tenant_abc",
		AccountID:   "acct_owner",
		ToolSlug:    "GOOGLECALENDAR_CREATE_EVENT",
		WritePolicy: externalsource.WritePolicyAlwaysAllow,
		Arguments:   map[string]any{"summary": "Quarterly Demo"},
	})
	if err != nil || !held.Held || held.Executed || held.Confirmation == nil || rpcCalls != 0 {
		t.Fatalf("expected held strict confirmation with 0 RPC calls, got res=%+v err=%v calls=%d", held, err, rpcCalls)
	}

	// 2. Confirmed execution dispatches once and automatically syncs token health to TeamHub view.
	confirmedRes, err := application.ExecuteConfirmedGoogleDirectTool(ctx, directgoogle.ExecuteConfirmedRequest{
		TenantID:     "tenant_abc",
		AccountID:    "acct_owner",
		Confirmation: *held.Confirmation,
	})
	if err != nil || !confirmedRes.Executed || rpcCalls != 1 {
		t.Fatalf("confirmed execution failed: res=%+v err=%v calls=%d", confirmedRes, err, rpcCalls)
	}

	view, err := svc.GetConfig(ctx, "tenant_abc", "acct_owner")
	if err != nil {
		t.Fatalf("GetConfig: %v", err)
	}
	if !view.Connected || !view.TokenHealthy || view.AccountEmail == nil || *view.AccountEmail != "owner@example.test" || !view.ClientSecretConfigured {
		t.Fatalf("expected synced connected view preserving sealed secret, got %+v", view)
	}

	// 3. Offline host reports ErrHostOffline cleanly.
	svc.SetRPCBridge(directgoogle.NewRPCBridge(svc, staticDirectGoogleResolver{err: directgoogle.ErrHostOffline}, transport, slog.New(slog.DiscardHandler)))
	if _, err := application.SyncGoogleDirectTokenHealth(ctx, "tenant_abc", "acct_owner", ""); !errors.Is(err, directgoogle.ErrHostOffline) {
		t.Fatalf("expected ErrHostOffline, got %v", err)
	}
}

func TestAppReconnectTokenHealthSyncUpdatesStatusAndDegradesSafely(t *testing.T) {
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 22, 30, 0, 0, time.UTC)

	repo := directgoogle.NewMemoryRepository()
	repo.GrantMember("tenant_abc", "acct_owner")

	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i + 19)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(rawKey))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	svc := directgoogle.NewWithRepository(repo, box, nil, slog.New(slog.DiscardHandler))
	svc.SetClock(func() time.Time { return fixedNow })

	syntheticSecret := strings.Join([]string{"app", "reconn", "sec", "77"}, "-")
	if _, err := svc.SaveConfig(ctx, "tenant_abc", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId:     "555666777888-reconn.apps.googleusercontent.com",
		ClientSecret: &syntheticSecret,
		Scopes:       []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
	}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}

	internalTok := strings.Join([]string{"node", "reconn", "tok", "77"}, "-")
	var statusProbes atomic.Int32
	mockNode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+internalTok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var reqBody struct {
			Action string `json:"action"`
		}
		if err := json.NewDecoder(r.Body).Decode(&reqBody); err != nil || reqBody.Action != directgoogle.ActionStatus {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		statusProbes.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{
			"action": "status",
			"result": {"connected": true},
			"token_health": {
				"configured": true,
				"connected": true,
				"token_healthy": true,
				"needs_reauth": false,
				"has_refresh_token": true,
				"account_email": "reconnected@example.test",
				"token_expires_at": "2026-12-04T23:45:00Z",
				"observed_at": "2026-12-04T22:30:00Z"
			}
		}`)
	}))
	t.Cleanup(mockNode.Close)

	transport := directgoogle.NewHTTPTransport(mockNode.URL, internalTok, mockNode.Client(), slog.New(slog.DiscardHandler))
	resolver := staticDirectGoogleResolver{
		target: directgoogle.ComputerTarget{TenantID: "tenant_abc", OwnerActorID: "actor_owner", ComputerID: "comp_1"},
	}
	svc.SetRPCBridge(directgoogle.NewRPCBridge(svc, resolver, transport, slog.New(slog.DiscardHandler)))

	application := &App{
		googleDirect: svc,
		logger:       slog.New(slog.DiscardHandler),
	}
	application.googleDirectSyncer = directgoogle.NewReconnectSyncer(
		ctx,
		application.SyncGoogleDirectTokenHealth,
		slog.New(slog.DiscardHandler),
		directgoogle.WithReconnectSettleDelay(0),
		directgoogle.WithReconnectProbeTimeout(2*time.Second),
	)
	t.Cleanup(application.googleDirectSyncer.Close)

	// 1. Daemon < 0.76.0 skips probing safely.
	if application.TriggerGoogleDirectReconnectHealthSync("tenant_abc", "acct_owner", "comp_1", "0.75.9") {
		t.Fatal("expected daemon 0.75.9 to skip reconnect probe")
	}
	if statusProbes.Load() != 0 {
		t.Fatalf("expected 0 probes for < 0.76.0, got %d", statusProbes.Load())
	}

	// 2. Daemon >= 0.76.0 asynchronously probes status and persists observed token health.
	if !application.TriggerGoogleDirectReconnectHealthSync("tenant_abc", "acct_owner", "comp_1", "0.76.0") {
		t.Fatal("expected daemon 0.76.0 reconnect probe to be scheduled")
	}
	application.googleDirectSyncer.Wait()

	if statusProbes.Load() != 1 {
		t.Fatalf("expected 1 status probe, got %d", statusProbes.Load())
	}
	view, err := svc.GetConfig(ctx, "tenant_abc", "acct_owner")
	if err != nil {
		t.Fatalf("GetConfig: %v", err)
	}
	if !view.Connected || !view.TokenHealthy || view.AccountEmail == nil || *view.AccountEmail != "reconnected@example.test" {
		t.Fatalf("expected reconnected token health persisted, got %+v", view)
	}

	// 3. Offline Computer degrades safely without crash or leak.
	svc.SetRPCBridge(directgoogle.NewRPCBridge(svc, staticDirectGoogleResolver{err: directgoogle.ErrHostOffline}, transport, slog.New(slog.DiscardHandler)))
	if !application.TriggerGoogleDirectReconnectHealthSync("tenant_abc", "acct_owner", "comp_2", "0.76.1") {
		t.Fatal("expected reconnect trigger for comp_2")
	}
	application.googleDirectSyncer.Wait()
}

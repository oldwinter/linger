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
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

type httpQuotaFaultRepo struct {
	*ent.MemoryRepository
	mu          sync.Mutex
	dailyErr    error
	monthlyErr  error
	dailyTotals ent.InferenceUsageTotals
	monthTotals ent.InferenceUsageTotals
}

func (r *httpQuotaFaultRepo) GetInferenceUsageDailyForAccount(_ context.Context, _, _ string, _ time.Time) (ent.InferenceUsageTotals, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dailyErr != nil {
		return ent.InferenceUsageTotals{}, r.dailyErr
	}
	return r.dailyTotals, nil
}

func (r *httpQuotaFaultRepo) GetInferenceUsageRangeForAccount(_ context.Context, _, _ string, _, _ time.Time) (ent.InferenceUsageTotals, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.monthlyErr != nil {
		return ent.InferenceUsageTotals{}, r.monthlyErr
	}
	return r.monthTotals, nil
}

func (r *httpQuotaFaultRepo) setFault(dailyErr, monthlyErr error, daily, monthly ent.InferenceUsageTotals) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.dailyErr = dailyErr
	r.monthlyErr = monthlyErr
	r.dailyTotals = daily
	r.monthTotals = monthly
}

func newInferencePoolHTTPTestSetup(t *testing.T, upstreamURL string, repo *httpQuotaFaultRepo, allowedModels []string, dailyLimit int) (http.Handler, string) {
	t.Helper()

	now := time.Date(2026, 12, 31, 14, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	repo.SetClock(clock)

	pub, priv, err := license.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i + 19)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(rawKey))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}

	cfg := config.Default()
	cfg.Enterprise.Mode = true
	cfg.Enterprise.LicensePublicKey = "http-k1=" + license.EncodePublicKey(pub)
	cfg.Enterprise.AuditRetentionDays = 365
	cfg.Enterprise.ClockRollbackThreshold = 24 * time.Hour

	application := &App{
		cfg:        cfg,
		logger:     slog.New(slog.DiscardHandler),
		broker:     realtime.NewBroker(16),
		localAiLab: localailab.NewService(nil),
	}
	svc := ent.New(repo, ent.Config{
		Enterprise:         cfg.Enterprise,
		PublicWebURL:       "http://teamhub.local:8080",
		SessionTTL:         24 * time.Hour,
		SessionMaxLifetime: 7 * 24 * time.Hour,
	}, ent.Options{
		SecretBox: box,
		Revoker:   enterpriseSessionRevoker{app: application},
		Logger:    application.logger,
		Clock:     clock,
	})
	t.Cleanup(svc.Close)
	application.enterprise = svc

	env, _, err := license.SignPayload("http-k1", priv, license.Payload{
		Schema:            license.PayloadSchemaV1,
		LicenseID:         "lic-http-sec",
		CustomerName:      "Acme HTTP Sec",
		CustomerOrgID:     "org-http-sec",
		Edition:           license.EditionEnterprise,
		SeatCap:           25,
		MaxInferenceNodes: 4,
		IssuedAt:          now.Add(-time.Hour),
		NotBefore:         now.Add(-time.Hour),
		ExpiresAt:         now.Add(30 * 24 * time.Hour),
		GracePeriodDays:   7,
		Modules:           license.AllModules(),
	})
	if err != nil {
		t.Fatalf("SignPayload: %v", err)
	}
	ctx := context.Background()
	owner := ent.AuditActor{AccountID: "acc_owner_http", Role: ent.RoleOwner}
	if _, err := svc.InstallLicense(ctx, "ten_http_sec", env, owner); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}
	org, err := svc.EnsureOrganization(ctx, "ten_http_sec")
	if err != nil {
		t.Fatalf("EnsureOrganization: %v", err)
	}
	if _, err := repo.UpsertMembership(ctx, ent.Member{
		ID:           "mem_http_dev",
		OrgID:        org.ID,
		TenantID:     "ten_http_sec",
		AccountID:    "acc_http_dev",
		ActorID:      "act_http_dev",
		Email:        "dev@http.local",
		Role:         ent.RoleMember,
		Status:       ent.MemberStatusActive,
		SeatOccupied: true,
		CreatedAt:    now,
		UpdatedAt:    now,
	}); err != nil {
		t.Fatalf("UpsertMembership: %v", err)
	}
	if _, err := svc.CreateInferenceNode(ctx, "ten_http_sec", ent.CreateInferenceNodeInput{
		Name:           "http-rack-1",
		EndpointURL:    upstreamURL,
		ProviderKind:   "vllm",
		Models:         []string{"allowed-small", "restricted-flagship"},
		MaxConcurrency: 4,
	}, owner); err != nil {
		t.Fatalf("CreateInferenceNode: %v", err)
	}
	if _, err := svc.UpsertInferenceQuota(ctx, "ten_http_sec", ent.UpsertInferenceQuotaInput{
		ScopeType:             "role",
		ScopeID:               ent.RoleMember,
		DailyRequestLimit:     dailyLimit,
		DailyTokenLimit:       100000,
		MonthlyTokenLimit:     1000000,
		MaxConcurrentRequests: 4,
		AllowedModels:         allowedModels,
		Enabled:               true,
	}, owner); err != nil {
		t.Fatalf("UpsertInferenceQuota: %v", err)
	}
	tok, err := svc.CreateInferenceToken(ctx, "ten_http_sec", ent.CreateInferenceTokenInput{
		TargetAccountID: "acc_http_dev",
		Label:           "http-sec-tok",
		AllowedModels:   allowedModels,
	}, ent.AuditActor{AccountID: "acc_http_dev", Role: ent.RoleMember})
	if err != nil {
		t.Fatalf("CreateInferenceToken: %v", err)
	}
	return application.routes(), tok.RawToken
}

func TestEnterpriseInferenceHTTPAllowedModelsBypassAndControls3469(t *testing.T) {
	t.Parallel()

	var (
		upstreamMu     sync.Mutex
		upstreamHits   int
		upstreamModels []string
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"object":"list","data":[{"id":"allowed-small","object":"model"},{"id":"restricted-flagship","object":"model"}]}`)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		var payload map[string]any
		_ = json.Unmarshal(raw, &payload)
		model, _ := payload["model"].(string)
		stream, _ := payload["stream"].(bool)

		upstreamMu.Lock()
		upstreamHits++
		upstreamModels = append(upstreamModels, model)
		upstreamMu.Unlock()

		if stream {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":4,\"total_tokens\":7}}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"cmpl-http-3469","choices":[],"usage":{"prompt_tokens\":2,\"completion_tokens\":3,\"total_tokens\":5}}`)
	}))
	t.Cleanup(upstream.Close)

	repo := &httpQuotaFaultRepo{MemoryRepository: ent.NewMemoryRepository()}
	handler, rawToken := newInferencePoolHTTPTestSetup(t, upstream.URL, repo, []string{"allowed-small"}, 100)

	postChat := func(rawBody string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/v1/enterprise/inference/v1/chat/completions", strings.NewReader(rawBody))
		req.Header.Set("Authorization", "Bearer "+rawToken)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	bypassPayloads := []string{
		`{"model":"restricted-flagship","MODEL":"allowed-small","messages":[{"role":"user","content":"x"}]}`,
		`{"MODEL":"allowed-small","model":"restricted-flagship","messages":[{"role":"user","content":"x"}]}`,
		`{"model":"restricted-flagship","Model":"allowed-small","messages":[{"role":"user","content":"x"}]}`,
		`{"model":"restricted-flagship","model":"allowed-small","messages":[{"role":"user","content":"x"}]}`,
		`{"model":"allowed-small","model":"restricted-flagship","messages":[{"role":"user","content":"x"}]}`,
		`{"\u006dodel":"restricted-flagship","MODEL":"allowed-small","messages":[{"role":"user","content":"x"}]}`,
		`{"\u004dODEL":"allowed-small","messages":[{"role":"user","content":"x"}]}`,
		`{"MODEL":"allowed-small","messages":[{"role":"user","content":"x"}]}`,
		`{"model":"allowed-small","messages":[]}{"model":"restricted-flagship"}`,
		`{"model":null,"messages":[]}`,
		`{"model":123,"messages":[]}`,
		`{"model":"","messages":[]}`,
		`{"model":"   ","messages":[]}`,
	}
	for _, body := range bypassPayloads {
		rec := postChat(body)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), inferencepool.ErrCodeInvalidRequest) {
			t.Fatalf("HTTP bypass %s: status=%d body=%s, want 400 INVALID_REQUEST", body, rec.Code, rec.Body.String())
		}
	}

	// Disallowed valid model returns 403 MODEL_NOT_ALLOWED.
	rec403 := postChat(`{"model":"restricted-flagship","messages":[{"role":"user","content":"x"}]}`)
	if rec403.Code != http.StatusForbidden || !strings.Contains(rec403.Body.String(), "MODEL_NOT_ALLOWED") {
		t.Fatalf("HTTP disallowed model: status=%d body=%s, want 403 MODEL_NOT_ALLOWED", rec403.Code, rec403.Body.String())
	}

	upstreamMu.Lock()
	if upstreamHits != 0 {
		t.Fatalf("expected 0 upstream hits on blocked requests, got %d", upstreamHits)
	}
	upstreamMu.Unlock()

	// Benign non-streaming and streaming controls return 200 OK.
	recOK := postChat(`{"model":"allowed-small","messages":[{"role":"user","content":"ok"}]}`)
	if recOK.Code != http.StatusOK {
		t.Fatalf("HTTP benign non-streaming: status=%d body=%s", recOK.Code, recOK.Body.String())
	}
	recSSE := postChat(`{"model":"allowed-small","stream":true,"messages":[{"role":"user","content":"sse"}]}`)
	if recSSE.Code != http.StatusOK || !bytes.Contains(recSSE.Body.Bytes(), []byte("[DONE]")) {
		t.Fatalf("HTTP benign streaming: status=%d body=%s", recSSE.Code, recSSE.Body.String())
	}

	upstreamMu.Lock()
	defer upstreamMu.Unlock()
	if upstreamHits != 2 || len(upstreamModels) != 2 || upstreamModels[0] != "allowed-small" || upstreamModels[1] != "allowed-small" {
		t.Fatalf("unexpected upstream calls: hits=%d models=%v", upstreamHits, upstreamModels)
	}
}

func TestEnterpriseInferenceHTTPQuotaStoreUnavailableAndRecovery3470(t *testing.T) {
	t.Parallel()

	var upstreamHits atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"object":"list","data":[{"id":"allowed-small","object":"model"}]}`)
			return
		}
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"cmpl-http-3470","choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}`)
	}))
	t.Cleanup(upstream.Close)

	t.Run("outage_then_exhausted_5_of_5_recovery", func(t *testing.T) {
		repo := &httpQuotaFaultRepo{
			MemoryRepository: ent.NewMemoryRepository(),
			dailyErr:         errors.New("dial tcp 10.0.0.9:5432: pg_password_secret"),
			dailyTotals:      ent.InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
			monthTotals:      ent.InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
		}
		handler, rawToken := newInferencePoolHTTPTestSetup(t, upstream.URL, repo, []string{"allowed-small"}, 5)

		postChat := func() *httptest.ResponseRecorder {
			req := httptest.NewRequest(http.MethodPost, "/v1/enterprise/inference/v1/chat/completions", strings.NewReader(`{"model":"allowed-small","messages":[{"role":"user","content":"hi"}]}`))
			req.Header.Set("Authorization", "Bearer "+rawToken)
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			return rec
		}

		// Outage: 5/5 requests return HTTP 503 QUOTA_STORE_UNAVAILABLE without leaking DB details.
		for i := 0; i < 5; i++ {
			rec := postChat()
			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("outage HTTP call %d: status=%d body=%s, want 503", i+1, rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), inferencepool.ErrCodeQuotaStoreUnavailable) {
				t.Fatalf("outage HTTP call %d: missing code %s in body=%s", i+1, inferencepool.ErrCodeQuotaStoreUnavailable, rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), "10.0.0.9") || strings.Contains(rec.Body.String(), "pg_password_secret") {
				t.Fatalf("outage HTTP call %d leaked raw DB error: %s", i+1, rec.Body.String())
			}
			if rec.Header().Get("Retry-After") == "" {
				t.Fatalf("outage HTTP call %d missing Retry-After header", i+1)
			}
		}
		if got := upstreamHits.Load(); got != 0 {
			t.Fatalf("expected 0 upstream hits during outage, got %d", got)
		}

		// DB recovers with 5/5 already used: HTTP 429 QUOTA_EXCEEDED immediately, 0 upstream hits.
		repo.setFault(nil, nil,
			ent.InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
			ent.InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
		)
		rec429 := postChat()
		if rec429.Code != http.StatusTooManyRequests || !strings.Contains(rec429.Body.String(), inferencepool.ErrCodeQuotaExceeded) {
			t.Fatalf("recovered 5/5 HTTP call: status=%d body=%s, want 429 QUOTA_EXCEEDED", rec429.Code, rec429.Body.String())
		}
		if got := upstreamHits.Load(); got != 0 {
			t.Fatalf("expected 0 upstream hits after 5/5 recovery, got %d", got)
		}
	})

	t.Run("outage_then_partial_2_of_5_recovery_allows_remaining_3", func(t *testing.T) {
		beforeHits := upstreamHits.Load()
		repo := &httpQuotaFaultRepo{
			MemoryRepository: ent.NewMemoryRepository(),
			monthlyErr:       errors.New("pg: monthly statement timeout"),
			dailyTotals:      ent.InferenceUsageTotals{RequestCount: 2, TotalTokens: 200},
			monthTotals:      ent.InferenceUsageTotals{RequestCount: 2, TotalTokens: 200},
		}
		handler, rawToken := newInferencePoolHTTPTestSetup(t, upstream.URL, repo, []string{"allowed-small"}, 5)

		postChat := func() *httptest.ResponseRecorder {
			req := httptest.NewRequest(http.MethodPost, "/v1/enterprise/inference/v1/chat/completions", strings.NewReader(`{"model":"allowed-small","messages":[{"role":"user","content":"hi"}]}`))
			req.Header.Set("Authorization", "Bearer "+rawToken)
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			return rec
		}

		// Outage fails closed with 503.
		rec503 := postChat()
		if rec503.Code != http.StatusServiceUnavailable || !strings.Contains(rec503.Body.String(), inferencepool.ErrCodeQuotaStoreUnavailable) {
			t.Fatalf("monthly outage HTTP call: status=%d body=%s, want 503 QUOTA_STORE_UNAVAILABLE", rec503.Code, rec503.Body.String())
		}

		// Recover with 2/5 used -> next 3 succeed (200), 4th fails (429).
		repo.setFault(nil, nil,
			ent.InferenceUsageTotals{RequestCount: 2, TotalTokens: 200},
			ent.InferenceUsageTotals{RequestCount: 2, TotalTokens: 200},
		)
		for i := 0; i < 3; i++ {
			rec200 := postChat()
			if rec200.Code != http.StatusOK {
				t.Fatalf("recovered partial call %d/3: status=%d body=%s, want 200", i+1, rec200.Code, rec200.Body.String())
			}
		}
		rec429 := postChat()
		if rec429.Code != http.StatusTooManyRequests || !strings.Contains(rec429.Body.String(), inferencepool.ErrCodeQuotaExceeded) {
			t.Fatalf("recovered partial call 4/3: status=%d body=%s, want 429 QUOTA_EXCEEDED", rec429.Code, rec429.Body.String())
		}
		if delta := upstreamHits.Load() - beforeHits; delta != 3 {
			t.Fatalf("expected exactly 3 upstream hits after 2/5 recovery, got %d", delta)
		}
	})
}

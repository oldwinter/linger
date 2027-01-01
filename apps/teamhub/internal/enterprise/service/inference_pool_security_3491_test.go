package service

import (
	"bufio"
	"bytes"
	"context"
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
)

// ctxRespectingRepo embeds MemoryRepository and mirrors real pgx behavior by
// failing persistence calls whenever ctx.Err() != nil.
type ctxRespectingRepo struct {
	*MemoryRepository

	addUsageCanceledErrs atomic.Int64
	policyCanceledErrs   atomic.Int64
	auditCanceledErrs    atomic.Int64

	mu             sync.Mutex
	addUsageErr    error
	addUsageCalls  atomic.Int64
	auditCalls     atomic.Int64
	lastUsageAdded InferenceUsageDaily
}

func (r *ctxRespectingRepo) AddInferenceUsageDaily(ctx context.Context, rec InferenceUsageDaily) (InferenceUsageDaily, error) {
	r.addUsageCalls.Add(1)
	if ctx == nil || ctx.Err() != nil {
		r.addUsageCanceledErrs.Add(1)
		if ctx != nil {
			return InferenceUsageDaily{}, ctx.Err()
		}
		return InferenceUsageDaily{}, context.Canceled
	}
	r.mu.Lock()
	injectedErr := r.addUsageErr
	r.mu.Unlock()
	if injectedErr != nil {
		return InferenceUsageDaily{}, injectedErr
	}
	saved, err := r.MemoryRepository.AddInferenceUsageDaily(ctx, rec)
	if err == nil {
		r.mu.Lock()
		r.lastUsageAdded = saved
		r.mu.Unlock()
	}
	return saved, err
}

func (r *ctxRespectingRepo) GetSecurityPolicyByOrgID(ctx context.Context, orgID string) (SecurityPolicy, error) {
	if ctx == nil || ctx.Err() != nil {
		r.policyCanceledErrs.Add(1)
		if ctx != nil {
			return SecurityPolicy{}, ctx.Err()
		}
		return SecurityPolicy{}, context.Canceled
	}
	return r.MemoryRepository.GetSecurityPolicyByOrgID(ctx, orgID)
}

func (r *ctxRespectingRepo) AppendAuditEvent(ctx context.Context, in AppendAuditInput) (AuditEventRecord, error) {
	r.auditCalls.Add(1)
	if ctx == nil || ctx.Err() != nil {
		r.auditCanceledErrs.Add(1)
		if ctx != nil {
			return AuditEventRecord{}, ctx.Err()
		}
		return AuditEventRecord{}, context.Canceled
	}
	return r.MemoryRepository.AppendAuditEvent(ctx, in)
}

func setupService3491(t *testing.T, repo *ctxRespectingRepo, now *time.Time, upstreamURL string, dailyReqLimit int, dailyTokLimit int64, logger *slog.Logger) (*Service, InferenceAuthContext, Organization) {
	t.Helper()
	ctx := context.Background()
	pub, _, env := newSignedTestLicense(t, *now, license.EditionEnterprise, 10, 4, license.AllModules(), now.Add(30*24*time.Hour), 7)
	repo.SetClock(func() time.Time { return *now })

	box := newTestSecretBox(t)
	cfg := Config{
		Enterprise: config.EnterpriseConfig{
			Mode:             true,
			LicensePublicKey: formatKeyOverride("test-k1", pub),
		},
		PublicWebURL: "https://teamhub.local",
	}
	svc := New(repo, cfg, Options{
		SecretBox: box,
		Clock:     func() time.Time { return *now },
		Logger:    logger,
	})
	t.Cleanup(svc.Close)

	owner := AuditActor{AccountID: "acc_owner_3491", Role: RoleOwner}
	if _, err := svc.InstallLicense(ctx, "ten_3491", env, owner); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}
	org, err := svc.EnsureOrganization(ctx, "ten_3491")
	if err != nil {
		t.Fatalf("EnsureOrganization: %v", err)
	}
	if _, err := repo.UpsertMembership(ctx, Member{
		ID:           "mem_dev_3491",
		OrgID:        org.ID,
		TenantID:     "ten_3491",
		AccountID:    "acc_dev_3491",
		ActorID:      "act_dev_3491",
		Email:        "dev3491@acme.local",
		Role:         RoleMember,
		Status:       MemberStatusActive,
		SeatOccupied: true,
		CreatedAt:    *now,
		UpdatedAt:    *now,
	}); err != nil {
		t.Fatalf("UpsertMembership: %v", err)
	}
	if _, err := svc.CreateInferenceNode(ctx, "ten_3491", CreateInferenceNodeInput{
		Name:           "rack-3491",
		EndpointURL:    upstreamURL,
		ProviderKind:   "vllm",
		Models:         []string{"qwen3-32b"},
		MaxConcurrency: 4,
	}, owner); err != nil {
		t.Fatalf("CreateInferenceNode: %v", err)
	}
	if _, err := svc.UpsertInferenceQuota(ctx, "ten_3491", UpsertInferenceQuotaInput{
		ScopeType:             "role",
		ScopeID:               RoleMember,
		DailyRequestLimit:     dailyReqLimit,
		DailyTokenLimit:       dailyTokLimit,
		MonthlyTokenLimit:     dailyTokLimit * 10,
		MaxConcurrentRequests: 4,
		Enabled:               true,
	}, owner); err != nil {
		t.Fatalf("UpsertInferenceQuota: %v", err)
	}
	tok, err := svc.CreateInferenceToken(ctx, "ten_3491", CreateInferenceTokenInput{
		TargetAccountID: "acc_dev_3491",
		Label:           "tok-3491",
	}, AuditActor{AccountID: "acc_dev_3491", Role: RoleMember})
	if err != nil {
		t.Fatalf("CreateInferenceToken: %v", err)
	}
	authCtx, err := svc.AuthenticateInferenceToken(ctx, tok.RawToken)
	if err != nil {
		t.Fatalf("AuthenticateInferenceToken: %v", err)
	}
	return svc, authCtx, org
}

func startServiceProxyServer(t *testing.T, svc *Service, authCtx InferenceAuthContext) (*httptest.Server, chan struct{}) {
	t.Helper()
	done := make(chan struct{}, 32)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() { done <- struct{}{} }()
		body, _ := io.ReadAll(r.Body)
		err := svc.ProxyChatCompletions(r.Context(), authCtx, body, w)
		if err != nil {
			if !WriteInferencePoolError(w, err) {
				http.Error(w, err.Error(), http.StatusBadGateway)
			}
		}
	}))
	t.Cleanup(srv.Close)
	return srv, done
}

func readStreamUntilAndClose(t *testing.T, url, body, stopSubstr string) int {
	t.Helper()
	transport := &http.Transport{DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport}

	reqCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, url, strings.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("client.Do: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp.StatusCode
	}
	reader := bufio.NewReader(resp.Body)
	for {
		line, readErr := reader.ReadString('\n')
		if stopSubstr != "" && strings.Contains(line, stopSubstr) {
			cancel()
			_ = resp.Body.Close()
			transport.CloseIdleConnections()
			return resp.StatusCode
		}
		if readErr != nil {
			cancel()
			_ = resp.Body.Close()
			transport.CloseIdleConnections()
			return resp.StatusCode
		}
	}
}

func countCompletionAudits(t *testing.T, repo Repository, orgID string) []AuditEventRecord {
	t.Helper()
	rows, err := repo.ListAuditEventsRange(context.Background(), orgID, 1, 0, 500)
	if err != nil {
		t.Fatalf("ListAuditEventsRange: %v", err)
	}
	var out []AuditEventRecord
	for _, r := range rows {
		if r.Action == "inference.completion" {
			out = append(out, r)
		}
	}
	return out
}

func TestInferencePoolCompletionPersistenceAndAuditSurviveClientCancel3491(t *testing.T) {
	t.Parallel()

	t.Run("scenario_A_finish_reason_disconnect_persists_usage_and_audit_across_restart", func(t *testing.T) {
		t.Parallel()
		now := time.Date(2026, 12, 31, 15, 0, 0, 0, time.UTC)

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"object":"list","data":[{"id":"qwen3-32b","object":"model"}]}`)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"streamed response content\"}}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			select {
			case <-time.After(20 * time.Millisecond):
			case <-r.Context().Done():
				return
			}
			_, _ = io.WriteString(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":200,\"total_tokens\":300}}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
		}))
		t.Cleanup(upstream.Close)

		repo := &ctxRespectingRepo{MemoryRepository: NewMemoryRepository()}
		svc1, authCtx, org := setupService3491(t, repo, &now, upstream.URL, 3, 100000, nil)
		proxySrv, handlerDone := startServiceProxyServer(t, svc1, authCtx)

		reqBody := `{"model":"qwen3-32b","stream":true,"messages":[{"role":"user","content":"persist me"}]}`
		for i := 0; i < 3; i++ {
			status := readStreamUntilAndClose(t, proxySrv.URL, reqBody, `"finish_reason":"stop"`)
			if status != http.StatusOK {
				t.Fatalf("request %d/3 status=%d, want 200", i+1, status)
			}
			select {
			case <-handlerDone:
			case <-time.After(5 * time.Second):
				t.Fatalf("request %d/3 timed out waiting for handler", i+1)
			}
		}

		totals, err := repo.GetInferenceUsageDailyForAccount(context.Background(), org.ID, "acc_dev_3491", now)
		if err != nil {
			t.Fatalf("GetInferenceUsageDailyForAccount: %v", err)
		}
		if totals.RequestCount != 3 || totals.TotalTokens <= 0 {
			t.Fatalf("expected dbReqCount=3 and dbTotalTokens>0, got %+v", totals)
		}
		if repo.addUsageCanceledErrs.Load() != 0 || repo.policyCanceledErrs.Load() != 0 || repo.auditCanceledErrs.Load() != 0 {
			t.Fatalf("observed canceled ctx errors: addUsage=%d policy=%d audit=%d",
				repo.addUsageCanceledErrs.Load(), repo.policyCanceledErrs.Load(), repo.auditCanceledErrs.Load())
		}
		audits := countCompletionAudits(t, repo, org.ID)
		if len(audits) != 3 {
			t.Fatalf("expected 3 persisted inference.completion audit events, got %d", len(audits))
		}

		// Simulate process restart: construct a brand-new Service backed by the same repo.
		svc2 := New(repo, svc1.cfg, Options{
			SecretBox: svc1.box,
			Clock:     func() time.Time { return now },
		})
		t.Cleanup(svc2.Close)

		rec4 := httptest.NewRecorder()
		err = svc2.ProxyChatCompletions(context.Background(), authCtx, []byte(reqBody), rec4)
		var poolErr *inferencepool.PoolError
		if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded || poolErr.HTTPStatus != http.StatusTooManyRequests {
			t.Fatalf("restarted Service 4th request (3/3 used): err=%v, want 429 QUOTA_EXCEEDED", err)
		}
	})

	t.Run("scenario_B_benign_normal_completion_immediate_close_after_DONE", func(t *testing.T) {
		t.Parallel()
		now := time.Date(2026, 12, 31, 16, 0, 0, 0, time.UTC)

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"object":"list","data":[{"id":"qwen3-32b","object":"model"}]}`)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\"}}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":400,\"completion_tokens\":600,\"total_tokens\":1000}}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
		}))
		t.Cleanup(upstream.Close)

		repo := &ctxRespectingRepo{MemoryRepository: NewMemoryRepository()}
		svc, authCtx, org := setupService3491(t, repo, &now, upstream.URL, 10, 100000, nil)
		proxySrv, handlerDone := startServiceProxyServer(t, svc, authCtx)

		status := readStreamUntilAndClose(t, proxySrv.URL, `{"model":"qwen3-32b","stream":true,"messages":[{"role":"user","content":"normal"}]}`, "[DONE]")
		if status != http.StatusOK {
			t.Fatalf("benign stream status=%d, want 200", status)
		}
		select {
		case <-handlerDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for benign stream handler")
		}

		totals, err := repo.GetInferenceUsageDailyForAccount(context.Background(), org.ID, "acc_dev_3491", now)
		if err != nil {
			t.Fatalf("GetInferenceUsageDailyForAccount: %v", err)
		}
		if totals.RequestCount != 1 || totals.TotalTokens != 1000 {
			t.Fatalf("expected dbReq=1 dbTok=1000, got %+v", totals)
		}
		if repo.addUsageCanceledErrs.Load() != 0 || repo.policyCanceledErrs.Load() != 0 || repo.auditCanceledErrs.Load() != 0 {
			t.Fatalf("benign stream observed canceled ctx errors: addUsage=%d policy=%d audit=%d",
				repo.addUsageCanceledErrs.Load(), repo.policyCanceledErrs.Load(), repo.auditCanceledErrs.Load())
		}
		audits := countCompletionAudits(t, repo, org.ID)
		if len(audits) != 1 {
			t.Fatalf("expected 1 inference.completion audit event, got %d", len(audits))
		}
	})

	t.Run("scenario_C_non_streaming_immediate_teardown_and_defense_in_depth_canceled_ctx", func(t *testing.T) {
		t.Parallel()
		now := time.Date(2026, 12, 31, 17, 0, 0, 0, time.UTC)

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"object":"list","data":[{"id":"qwen3-32b","object":"model"}]}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"cmpl-ns","choices":[{"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":250,"completion_tokens":350,"total_tokens":600}}`)
		}))
		t.Cleanup(upstream.Close)

		repo := &ctxRespectingRepo{MemoryRepository: NewMemoryRepository()}
		svc, authCtx, org := setupService3491(t, repo, &now, upstream.URL, 10, 100000, nil)
		proxySrv, handlerDone := startServiceProxyServer(t, svc, authCtx)

		transport := &http.Transport{DisableKeepAlives: true}
		defer transport.CloseIdleConnections()
		client := &http.Client{Transport: transport}

		reqCtx, cancel := context.WithCancel(context.Background())
		req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, proxySrv.URL, strings.NewReader(`{"model":"qwen3-32b","messages":[{"role":"user","content":"nonstream"}]}`))
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("client.Do: %v", err)
		}
		_, _ = io.ReadAll(resp.Body)
		// Immediately cancel and close TCP right after reading response body.
		cancel()
		_ = resp.Body.Close()
		transport.CloseIdleConnections()

		select {
		case <-handlerDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for non-stream handler")
		}

		// Also invoke recordInferenceCompletion directly with an already-canceled ctx (defense-in-depth).
		canceledCtx, cancelDirect := context.WithCancel(context.Background())
		cancelDirect()
		svc.recordInferenceCompletion(canceledCtx, org, inferencepool.CompletionMetrics{
			AccountID:  "acc_dev_3491",
			Role:       RoleMember,
			NodeID:     "node-direct",
			Model:      "qwen3-32b",
			StatusCode: http.StatusOK,
			Usage:      inferencepool.TokenUsage{PromptTokens: 40, CompletionTokens: 60, TotalTokens: 100},
		})

		totals, err := repo.GetInferenceUsageDailyForAccount(context.Background(), org.ID, "acc_dev_3491", now)
		if err != nil {
			t.Fatalf("GetInferenceUsageDailyForAccount: %v", err)
		}
		if totals.RequestCount != 2 || totals.TotalTokens != 700 {
			t.Fatalf("expected dbReq=2 dbTok=700, got %+v", totals)
		}
		if repo.addUsageCanceledErrs.Load() != 0 || repo.policyCanceledErrs.Load() != 0 || repo.auditCanceledErrs.Load() != 0 {
			t.Fatalf("non-stream/direct observed canceled ctx errors: addUsage=%d policy=%d audit=%d",
				repo.addUsageCanceledErrs.Load(), repo.policyCanceledErrs.Load(), repo.auditCanceledErrs.Load())
		}
		audits := countCompletionAudits(t, repo, org.ID)
		if len(audits) != 2 {
			t.Fatalf("expected 2 persisted inference.completion audit events, got %d", len(audits))
		}
	})

	t.Run("scenario_D_add_usage_failure_logs_structured_warning_without_dropping_audit", func(t *testing.T) {
		t.Parallel()
		now := time.Date(2026, 12, 31, 18, 0, 0, 0, time.UTC)

		var logBuf bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"cmpl-warn","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}`)
		}))
		t.Cleanup(upstream.Close)

		repo := &ctxRespectingRepo{
			MemoryRepository: NewMemoryRepository(),
			addUsageErr:      errors.New("pg: write timeout"),
		}
		svc, _, org := setupService3491(t, repo, &now, upstream.URL, 10, 100000, logger)

		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		svc.recordInferenceCompletion(canceledCtx, org, inferencepool.CompletionMetrics{
			AccountID:  "acc_dev_3491",
			Role:       RoleMember,
			NodeID:     "node-warn",
			Model:      "qwen3-32b",
			StatusCode: http.StatusOK,
			Usage:      inferencepool.TokenUsage{PromptTokens: 10, CompletionTokens: 20, TotalTokens: 30},
		})

		logged := logBuf.String()
		if !strings.Contains(logged, "enterprise.inference_usage_record_failed") || !strings.Contains(logged, "pg: write timeout") {
			t.Fatalf("expected structured warning log on AddInferenceUsageDaily failure, got: %s", logged)
		}
		if audits := countCompletionAudits(t, repo, org.ID); len(audits) != 1 {
			t.Fatalf("expected compliance audit event to still be appended, got %d", len(audits))
		}
	})
}

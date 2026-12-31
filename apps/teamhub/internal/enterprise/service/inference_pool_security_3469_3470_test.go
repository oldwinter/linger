package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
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

func TestProxyChatCompletionsAllowedModelsBypassVectors3469(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 12, 31, 10, 0, 0, 0, time.UTC)

	var (
		upstreamMu     sync.Mutex
		upstreamModels []string
		upstreamBodies []string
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
		upstreamModels = append(upstreamModels, model)
		upstreamBodies = append(upstreamBodies, string(raw))
		upstreamMu.Unlock()

		if stream {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":7,\"total_tokens\":12}}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"cmpl-ok","choices":[{"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":4,"completion_tokens":6,"total_tokens":10}}`)
	}))
	t.Cleanup(upstream.Close)

	pub, _, env := newSignedTestLicense(t, now, license.EditionEnterprise, 10, 4, license.AllModules(), now.Add(30*24*time.Hour), 7)
	svc, repo, _ := newTestService(t, &now, config.EnterpriseConfig{
		Mode:             true,
		LicensePublicKey: formatKeyOverride("test-k1", pub),
	})
	owner := AuditActor{AccountID: "acc_owner", Role: RoleOwner}
	if _, err := svc.InstallLicense(ctx, "ten_3469", env, owner); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}
	org, err := svc.EnsureOrganization(ctx, "ten_3469")
	if err != nil {
		t.Fatalf("EnsureOrganization: %v", err)
	}
	if _, err := repo.UpsertMembership(ctx, Member{
		ID:           "mem_dev_3469",
		OrgID:        org.ID,
		TenantID:     "ten_3469",
		AccountID:    "acc_dev_3469",
		ActorID:      "act_dev_3469",
		Email:        "dev@acme.local",
		Role:         RoleMember,
		Status:       MemberStatusActive,
		SeatOccupied: true,
		CreatedAt:    now,
		UpdatedAt:    now,
	}); err != nil {
		t.Fatalf("UpsertMembership: %v", err)
	}
	if _, err := svc.CreateInferenceNode(ctx, "ten_3469", CreateInferenceNodeInput{
		Name:           "rack-3469",
		EndpointURL:    upstream.URL,
		ProviderKind:   "vllm",
		Models:         []string{"allowed-small", "restricted-flagship"},
		MaxConcurrency: 4,
	}, owner); err != nil {
		t.Fatalf("CreateInferenceNode: %v", err)
	}
	// Restrict member role quota to allowed-small only, and also restrict token to allowed-small.
	if _, err := svc.UpsertInferenceQuota(ctx, "ten_3469", UpsertInferenceQuotaInput{
		ScopeType:             "role",
		ScopeID:               RoleMember,
		DailyRequestLimit:     100,
		DailyTokenLimit:       100000,
		MonthlyTokenLimit:     1000000,
		MaxConcurrentRequests: 4,
		AllowedModels:         []string{"allowed-small"},
		Enabled:               true,
	}, owner); err != nil {
		t.Fatalf("UpsertInferenceQuota: %v", err)
	}
	tok, err := svc.CreateInferenceToken(ctx, "ten_3469", CreateInferenceTokenInput{
		TargetAccountID: "acc_dev_3469",
		Label:           "scoped-token",
		AllowedModels:   []string{"allowed-small"},
	}, AuditActor{AccountID: "acc_dev_3469", Role: RoleMember})
	if err != nil {
		t.Fatalf("CreateInferenceToken: %v", err)
	}
	authCtx, err := svc.AuthenticateInferenceToken(ctx, tok.RawToken)
	if err != nil {
		t.Fatalf("AuthenticateInferenceToken: %v", err)
	}

	bypassVectors := []struct {
		name string
		body string
	}{
		{
			name: "lowercase_restricted_then_uppercase_allowed",
			body: `{"model":"restricted-flagship","MODEL":"allowed-small","messages":[{"role":"user","content":"bypass"}]}`,
		},
		{
			name: "uppercase_allowed_then_lowercase_restricted",
			body: `{"MODEL":"allowed-small","model":"restricted-flagship","messages":[{"role":"user","content":"bypass"}]}`,
		},
		{
			name: "titlecase_model_bypass",
			body: `{"model":"restricted-flagship","Model":"allowed-small","messages":[{"role":"user","content":"bypass"}]}`,
		},
		{
			name: "mixed_case_model_bypass",
			body: `{"model":"restricted-flagship","mOdEl":"allowed-small","messages":[{"role":"user","content":"bypass"}]}`,
		},
		{
			name: "exact_duplicate_restricted_first",
			body: `{"model":"restricted-flagship","model":"allowed-small","messages":[{"role":"user","content":"bypass"}]}`,
		},
		{
			name: "exact_duplicate_allowed_first",
			body: `{"model":"allowed-small","model":"restricted-flagship","messages":[{"role":"user","content":"bypass"}]}`,
		},
		{
			name: "unicode_escaped_lowercase_plus_uppercase",
			body: `{"\u006dodel":"restricted-flagship","MODEL":"allowed-small","messages":[{"role":"user","content":"bypass"}]}`,
		},
		{
			name: "unicode_escaped_uppercase_standalone",
			body: `{"\u004dODEL":"allowed-small","messages":[{"role":"user","content":"bypass"}]}`,
		},
		{
			name: "standalone_uppercase_model",
			body: `{"MODEL":"allowed-small","messages":[{"role":"user","content":"bypass"}]}`,
		},
		{
			name: "trailing_json_object_smuggling",
			body: `{"model":"allowed-small","messages":[{"role":"user","content":"ok"}]}{"model":"restricted-flagship"}`,
		},
		{
			name: "null_model",
			body: `{"model":null,"messages":[]}`,
		},
		{
			name: "numeric_model",
			body: `{"model":123,"messages":[]}`,
		},
		{
			name: "empty_model",
			body: `{"model":"","messages":[]}`,
		},
		{
			name: "whitespace_model",
			body: `{"model":"   ","messages":[]}`,
		},
	}

	for _, tc := range bypassVectors {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			proxyErr := svc.ProxyChatCompletions(ctx, authCtx, []byte(tc.body), rec)
			var poolErr *inferencepool.PoolError
			if !errors.As(proxyErr, &poolErr) || poolErr.Code != inferencepool.ErrCodeInvalidRequest || poolErr.HTTPStatus != http.StatusBadRequest {
				t.Fatalf("bypass %s: err=%v, want 400 INVALID_REQUEST", tc.name, proxyErr)
			}
		})
	}

	// Valid disallowed model (and unicode-escaped lowercase disallowed model) must fail with ErrModelNotAllowed (403).
	for _, disallowed := range []string{
		`{"model":"restricted-flagship","messages":[{"role":"user","content":"hi"}]}`,
		`{"\u006dodel":"restricted-flagship","messages":[{"role":"user","content":"hi"}]}`,
	} {
		rec := httptest.NewRecorder()
		if proxyErr := svc.ProxyChatCompletions(ctx, authCtx, []byte(disallowed), rec); !errors.Is(proxyErr, ErrModelNotAllowed) {
			t.Fatalf("disallowed %s: err=%v, want ErrModelNotAllowed", disallowed, proxyErr)
		}
	}

	upstreamMu.Lock()
	if len(upstreamModels) != 0 {
		t.Fatalf("expected 0 upstream hits during bypass/disallowed probes, got %d (%v)", len(upstreamModels), upstreamModels)
	}
	upstreamMu.Unlock()

	// Benign control requests: non-streaming, streaming SSE, and padded/escaped allowed model.
	benignCases := []struct {
		name   string
		body   string
		stream bool
	}{
		{
			name: "benign_non_streaming",
			body: `{"model":"allowed-small","messages":[{"role":"user","content":"hello"}]}`,
		},
		{
			name:   "benign_streaming",
			body:   `{"model":"allowed-small","stream":true,"messages":[{"role":"user","content":"stream"}]}`,
			stream: true,
		},
		{
			name: "benign_whitespace_padded_canonicalized",
			body: `{"model":"  allowed-small  ","messages":[{"role":"user","content":"trim"}]}`,
		},
		{
			name: "benign_escaped_lowercase_canonicalized",
			body: `{"\u006dodel":"allowed-small","messages":[{"role":"user","content":"escaped"}]}`,
		},
	}

	for _, tc := range benignCases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			if err := svc.ProxyChatCompletions(ctx, authCtx, []byte(tc.body), rec); err != nil {
				t.Fatalf("benign %s failed: %v", tc.name, err)
			}
			if rec.Code != http.StatusOK {
				t.Fatalf("benign %s status=%d body=%s", tc.name, rec.Code, rec.Body.String())
			}
			if tc.stream && !bytes.Contains(rec.Body.Bytes(), []byte("[DONE]")) {
				t.Fatalf("benign streaming missing [DONE]: %s", rec.Body.String())
			}
		})
	}

	upstreamMu.Lock()
	gotModels := append([]string(nil), upstreamModels...)
	gotBodies := append([]string(nil), upstreamBodies...)
	upstreamMu.Unlock()

	if len(gotModels) != len(benignCases) {
		t.Fatalf("expected %d benign upstream calls, got %d", len(benignCases), len(gotModels))
	}
	for i, m := range gotModels {
		if m != "allowed-small" {
			t.Fatalf("benign call %d forwarded model=%q, want allowed-small", i, m)
		}
		if !strings.Contains(gotBodies[i], `"model":"allowed-small"`) {
			t.Fatalf("benign call %d forwarded non-canonical body: %s", i, gotBodies[i])
		}
	}
}

type faultInjectingUsageRepo struct {
	*MemoryRepository

	mu             sync.Mutex
	dailyErr       error
	monthlyErr     error
	dailyTotals    InferenceUsageTotals
	monthTotals    InferenceUsageTotals
	blockCh        <-chan struct{}
	enteredCh      chan struct{}
	enteredOnce    sync.Once
	observedCtxErr error
	dailyCalls     atomic.Int64
	monthlyCalls   atomic.Int64
}

func (r *faultInjectingUsageRepo) GetInferenceUsageDailyForAccount(ctx context.Context, orgID, accountID string, day time.Time) (InferenceUsageTotals, error) {
	r.dailyCalls.Add(1)
	r.mu.Lock()
	block := r.blockCh
	entered := r.enteredCh
	r.mu.Unlock()
	if entered != nil {
		r.enteredOnce.Do(func() { close(entered) })
	}
	if block != nil {
		select {
		case <-block:
		case <-ctx.Done():
			r.mu.Lock()
			r.observedCtxErr = ctx.Err()
			r.mu.Unlock()
			return InferenceUsageTotals{}, ctx.Err()
		}
	}
	r.mu.Lock()
	r.observedCtxErr = ctx.Err()
	err := r.dailyErr
	totals := r.dailyTotals
	r.mu.Unlock()
	if err != nil {
		return InferenceUsageTotals{}, err
	}
	return totals, nil
}

func (r *faultInjectingUsageRepo) GetInferenceUsageRangeForAccount(ctx context.Context, orgID, accountID string, from, to time.Time) (InferenceUsageTotals, error) {
	r.monthlyCalls.Add(1)
	r.mu.Lock()
	err := r.monthlyErr
	totals := r.monthTotals
	r.mu.Unlock()
	if err != nil {
		return InferenceUsageTotals{}, err
	}
	return totals, nil
}

func (r *faultInjectingUsageRepo) setState(dailyErr, monthlyErr error, daily, monthly InferenceUsageTotals) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.dailyErr = dailyErr
	r.monthlyErr = monthlyErr
	r.dailyTotals = daily
	r.monthTotals = monthly
}

func TestPersistedQuotaStoreHydrationFailClosedAndRecovery3470(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	nowFn := func() time.Time { return fixedNow }
	quota := inferencepool.EffectiveQuota{
		DailyRequestLimit:   5,
		MonthlyRequestLimit: 50,
		DailyTokenLimit:     100000,
		MonthlyTokenLimit:   1000000,
		MaxConcurrency:      4,
	}

	t.Run("healthy_hydration_exhausted_returns_429_control", func(t *testing.T) {
		t.Parallel()
		repo := &faultInjectingUsageRepo{
			MemoryRepository: NewMemoryRepository(),
			dailyTotals:      InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
			monthTotals:      InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
		}
		store := newPersistedQuotaStore(repo, "org_ctrl", nowFn)
		_, err := store.CheckAndReserve(context.Background(), "acc_exhausted", quota, 0)
		var poolErr *inferencepool.PoolError
		if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded || poolErr.HTTPStatus != http.StatusTooManyRequests {
			t.Fatalf("healthy 5/5 control: err=%v, want 429 QUOTA_EXCEEDED", err)
		}
	})

	t.Run("daily_query_failure_fails_closed_all_calls_and_recovers_without_zero_poisoning", func(t *testing.T) {
		t.Parallel()
		dbErr := errors.New("pg: dial tcp 10.9.9.9:5432 secret_dsn_leak")
		repo := &faultInjectingUsageRepo{
			MemoryRepository: NewMemoryRepository(),
			dailyErr:         dbErr,
			dailyTotals:      InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
			monthTotals:      InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
		}
		store := newPersistedQuotaStore(repo, "org_fail_daily", nowFn)

		for i := 0; i < 5; i++ {
			_, err := store.CheckAndReserve(context.Background(), "acc_exhausted", quota, 0)
			if !errors.Is(err, ErrQuotaStoreUnavailable) || !errors.Is(err, dbErr) {
				t.Fatalf("call %d during daily DB outage: err=%v, want ErrQuotaStoreUnavailable wrapping dbErr", i+1, err)
			}
			var poolErr *inferencepool.PoolError
			if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaStoreUnavailable || poolErr.HTTPStatus != http.StatusServiceUnavailable {
				t.Fatalf("call %d during daily DB outage: poolErr=%+v, want 503 QUOTA_STORE_UNAVAILABLE", i+1, poolErr)
			}
			if strings.Contains(poolErr.Message, "10.9.9.9") || strings.Contains(poolErr.Message, "secret_dsn_leak") {
				t.Fatalf("poolErr.Message leaked raw DB details: %q", poolErr.Message)
			}
		}

		// DB recovers with 5/5 already used: cache must NOT have been poisoned with 0.
		repo.setState(nil, nil,
			InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
			InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
		)
		_, err := store.CheckAndReserve(context.Background(), "acc_exhausted", quota, 0)
		var poolErr *inferencepool.PoolError
		if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded || poolErr.HTTPStatus != http.StatusTooManyRequests {
			t.Fatalf("post-recovery 5/5 check: err=%v, want 429 QUOTA_EXCEEDED", err)
		}

		// DB failure then recovery with 2/5 used for another account -> allows exactly remaining 3.
		repo.setState(dbErr, nil,
			InferenceUsageTotals{RequestCount: 2, TotalTokens: 200},
			InferenceUsageTotals{RequestCount: 2, TotalTokens: 200},
		)
		if _, err := store.CheckAndReserve(context.Background(), "acc_partial", quota, 0); !errors.Is(err, ErrQuotaStoreUnavailable) {
			t.Fatalf("partial outage check: err=%v, want ErrQuotaStoreUnavailable", err)
		}
		repo.setState(nil, nil,
			InferenceUsageTotals{RequestCount: 2, TotalTokens: 200},
			InferenceUsageTotals{RequestCount: 2, TotalTokens: 200},
		)
		for i := 0; i < 3; i++ {
			if _, err := store.CheckAndReserve(context.Background(), "acc_partial", quota, 0); err != nil {
				t.Fatalf("post-recovery remaining call %d/3 failed unexpectedly: %v", i+1, err)
			}
		}
		_, err = store.CheckAndReserve(context.Background(), "acc_partial", quota, 0)
		if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded || poolErr.HTTPStatus != http.StatusTooManyRequests {
			t.Fatalf("post-recovery 4th call (6/5): err=%v, want 429 QUOTA_EXCEEDED", err)
		}
	})

	t.Run("monthly_query_failure_fails_closed_without_partial_day_poisoning", func(t *testing.T) {
		t.Parallel()
		monthlyErr := errors.New("pg: monthly range query failed")
		repo := &faultInjectingUsageRepo{
			MemoryRepository: NewMemoryRepository(),
			monthlyErr:       monthlyErr,
			dailyTotals:      InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
			monthTotals:      InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
		}
		store := newPersistedQuotaStore(repo, "org_fail_monthly", nowFn)

		for i := 0; i < 5; i++ {
			_, err := store.CheckAndReserve(context.Background(), "acc_monthly_fail", quota, 0)
			if !errors.Is(err, ErrQuotaStoreUnavailable) || !errors.Is(err, monthlyErr) {
				t.Fatalf("call %d during monthly DB outage: err=%v, want ErrQuotaStoreUnavailable wrapping monthlyErr", i+1, err)
			}
		}

		store.mu.Lock()
		cached := store.entries["acc_monthly_fail"]
		store.mu.Unlock()
		if cached.dayKey != "" || cached.monthKey != "" {
			t.Fatalf("failed monthly hydration must not partially populate cache entry: %+v", cached)
		}

		repo.setState(nil, nil,
			InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
			InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
		)
		_, err := store.CheckAndReserve(context.Background(), "acc_monthly_fail", quota, 0)
		var poolErr *inferencepool.PoolError
		if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded {
			t.Fatalf("post-monthly-recovery 5/5: err=%v, want 429 QUOTA_EXCEEDED", err)
		}
	})

	t.Run("concurrent_race_during_db_failure_zero_fail_open", func(t *testing.T) {
		t.Parallel()
		release := make(chan struct{})
		entered := make(chan struct{})
		repo := &faultInjectingUsageRepo{
			MemoryRepository: NewMemoryRepository(),
			dailyErr:         errors.New("pg: overloaded"),
			blockCh:          release,
			enteredCh:        entered,
		}
		store := newPersistedQuotaStore(repo, "org_race_fail", nowFn)

		const callers = 24
		start := make(chan struct{})
		var (
			wg      sync.WaitGroup
			allowed atomic.Int64
			unavail atomic.Int64
			other   atomic.Int64
		)
		for i := 0; i < callers; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, err := store.CheckAndReserve(context.Background(), "acc_raced", quota, 0)
				switch {
				case err == nil:
					allowed.Add(1)
				case errors.Is(err, ErrQuotaStoreUnavailable):
					unavail.Add(1)
				default:
					other.Add(1)
				}
			}()
		}
		close(start)
		<-entered
		close(release)
		wg.Wait()

		if allowed.Load() != 0 || other.Load() != 0 || unavail.Load() != callers {
			t.Fatalf("concurrent outage race: allowed=%d unavail=%d other=%d, want 0/%d/0", allowed.Load(), unavail.Load(), other.Load(), callers)
		}
	})

	t.Run("caller_cancel_does_not_poison_sibling_hydration", func(t *testing.T) {
		t.Parallel()
		release := make(chan struct{})
		entered := make(chan struct{})
		repo := &faultInjectingUsageRepo{
			MemoryRepository: NewMemoryRepository(),
			dailyTotals:      InferenceUsageTotals{RequestCount: 2, TotalTokens: 200},
			monthTotals:      InferenceUsageTotals{RequestCount: 2, TotalTokens: 200},
			blockCh:          release,
			enteredCh:        entered,
		}
		store := newPersistedQuotaStore(repo, "org_cancel_sibling", nowFn)

		ctxA, cancelA := context.WithCancel(context.Background())
		defer cancelA()

		errACh := make(chan error, 1)
		go func() {
			_, err := store.CheckAndReserve(ctxA, "acc_shared_flight", quota, 0)
			errACh <- err
		}()
		<-entered

		errBCh := make(chan error, 1)
		go func() {
			_, err := store.CheckAndReserve(context.Background(), "acc_shared_flight", quota, 0)
			errBCh <- err
		}()

		// Give caller B a brief moment to join the active singleflight before canceling caller A.
		time.Sleep(15 * time.Millisecond)
		cancelA()

		if errA := <-errACh; !errors.Is(errA, context.Canceled) {
			t.Fatalf("canceled caller A: err=%v, want context.Canceled", errA)
		}
		close(release)

		if errB := <-errBCh; errB != nil {
			t.Fatalf("sibling caller B must succeed using detached singleflight hydration, got err=%v", errB)
		}
		repo.mu.Lock()
		obsErr := repo.observedCtxErr
		repo.mu.Unlock()
		if obsErr != nil {
			t.Fatalf("detached singleflight hydration context was unexpectedly canceled: %v", obsErr)
		}
		// Persisted 2/5 + caller B's 1 = 3/5 -> exactly 2 more requests remain, then 429.
		for i := 0; i < 2; i++ {
			if _, err := store.CheckAndReserve(context.Background(), "acc_shared_flight", quota, 0); err != nil {
				t.Fatalf("remaining call %d/2 failed: %v", i+1, err)
			}
		}
		_, err := store.CheckAndReserve(context.Background(), "acc_shared_flight", quota, 0)
		var poolErr *inferencepool.PoolError
		if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded {
			t.Fatalf("expected 429 QUOTA_EXCEEDED after 5/5 total, got %v", err)
		}
	})

	t.Run("stale_day_rollover_during_hydration_fails_closed_without_clobbering_new_day", func(t *testing.T) {
		t.Parallel()
		var clockMu sync.Mutex
		curNow := time.Date(2026, 12, 30, 23, 59, 59, 0, time.UTC)
		clock := func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return curNow
		}

		release := make(chan struct{})
		entered := make(chan struct{})
		repo := &faultInjectingUsageRepo{
			MemoryRepository: NewMemoryRepository(),
			dailyTotals:      InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
			monthTotals:      InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
			blockCh:          release,
			enteredCh:        entered,
		}
		store := newPersistedQuotaStore(repo, "org_rollover_guard", clock)

		day1ErrCh := make(chan error, 1)
		go func() {
			_, err := store.CheckAndReserve(context.Background(), "acc_roll", quota, 0)
			day1ErrCh <- err
		}()
		<-entered

		// Advance clock past UTC midnight and hydrate another account so lastPruneDay moves to Dec 31.
		clockMu.Lock()
		curNow = time.Date(2026, 12, 31, 0, 0, 1, 0, time.UTC)
		clockMu.Unlock()

		repo.mu.Lock()
		repo.blockCh = nil
		repo.enteredCh = nil
		repo.mu.Unlock()

		if _, err := store.CheckAndReserve(context.Background(), "acc_day2", quota, 0); !errors.Is(err, inferencepool.ErrQuotaExceeded) {
			t.Fatalf("day2 exhausted account: err=%v, want ErrQuotaExceeded", err)
		}

		// Release stale day1 flight: post-hydration invariant must fail closed instead of falling back to 0.
		close(release)
		if err := <-day1ErrCh; !errors.Is(err, ErrQuotaStoreUnavailable) {
			t.Fatalf("stale day1 caller after rollover: err=%v, want ErrQuotaStoreUnavailable", err)
		}

		// Verify day2's hydrated entry was NOT clobbered by the late day1 flight.
		store.mu.Lock()
		day2Entry := store.entries["acc_day2"]
		store.mu.Unlock()
		if day2Entry.dayKey != "2026-12-31" || day2Entry.baseDailyReq != 5 {
			t.Fatalf("late day1 flight clobbered day2 cache entry: %+v", day2Entry)
		}
	})
}

func TestProxyChatCompletionsQuotaHydrationFailureZeroUpstream3470(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 12, 31, 13, 0, 0, 0, time.UTC)

	var upstreamHits atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"object":"list","data":[{"id":"qwen2.5-72b","object":"model"}]}`)
			return
		}
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"cmpl-3470","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":10,"total_tokens":20}}`)
	}))
	t.Cleanup(upstream.Close)

	pub, _, env := newSignedTestLicense(t, now, license.EditionEnterprise, 10, 4, license.AllModules(), now.Add(30*24*time.Hour), 7)
	faultRepo := &faultInjectingUsageRepo{
		MemoryRepository: NewMemoryRepository(),
		dailyErr:         errors.New("pg: connection reset by peer"),
		dailyTotals:      InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
		monthTotals:      InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
	}
	faultRepo.SetClock(func() time.Time { return now })

	svc := New(faultRepo, Config{
		Enterprise: config.EnterpriseConfig{
			Mode:             true,
			LicensePublicKey: formatKeyOverride("test-k1", pub),
		},
		PublicWebURL: "https://teamhub.local",
	}, Options{
		SecretBox: newTestSecretBox(t),
		Clock:     func() time.Time { return now },
	})
	t.Cleanup(svc.Close)

	owner := AuditActor{AccountID: "acc_owner", Role: RoleOwner}
	if _, err := svc.InstallLicense(ctx, "ten_3470", env, owner); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}
	org, err := svc.EnsureOrganization(ctx, "ten_3470")
	if err != nil {
		t.Fatalf("EnsureOrganization: %v", err)
	}
	if _, err := faultRepo.UpsertMembership(ctx, Member{
		ID:           "mem_dev_3470",
		OrgID:        org.ID,
		TenantID:     "ten_3470",
		AccountID:    "acc_dev_3470",
		ActorID:      "act_dev_3470",
		Email:        "dev3470@acme.local",
		Role:         RoleMember,
		Status:       MemberStatusActive,
		SeatOccupied: true,
		CreatedAt:    now,
		UpdatedAt:    now,
	}); err != nil {
		t.Fatalf("UpsertMembership: %v", err)
	}
	if _, err := svc.CreateInferenceNode(ctx, "ten_3470", CreateInferenceNodeInput{
		Name:           "rack-3470",
		EndpointURL:    upstream.URL,
		ProviderKind:   "vllm",
		Models:         []string{"qwen2.5-72b"},
		MaxConcurrency: 4,
	}, owner); err != nil {
		t.Fatalf("CreateInferenceNode: %v", err)
	}
	if _, err := svc.UpsertInferenceQuota(ctx, "ten_3470", UpsertInferenceQuotaInput{
		ScopeType:             "role",
		ScopeID:               RoleMember,
		DailyRequestLimit:     5,
		DailyTokenLimit:       100000,
		MonthlyTokenLimit:     1000000,
		MaxConcurrentRequests: 4,
		Enabled:               true,
	}, owner); err != nil {
		t.Fatalf("UpsertInferenceQuota: %v", err)
	}
	tok, err := svc.CreateInferenceToken(ctx, "ten_3470", CreateInferenceTokenInput{
		TargetAccountID: "acc_dev_3470",
		Label:           "quota-token",
	}, AuditActor{AccountID: "acc_dev_3470", Role: RoleMember})
	if err != nil {
		t.Fatalf("CreateInferenceToken: %v", err)
	}
	authCtx, err := svc.AuthenticateInferenceToken(ctx, tok.RawToken)
	if err != nil {
		t.Fatalf("AuthenticateInferenceToken: %v", err)
	}

	reqBody := []byte(`{"model":"qwen2.5-72b","messages":[{"role":"user","content":"hi"}]}`)
	for i := 0; i < 5; i++ {
		rec := httptest.NewRecorder()
		err := svc.ProxyChatCompletions(ctx, authCtx, reqBody, rec)
		var poolErr *inferencepool.PoolError
		if !errors.Is(err, ErrQuotaStoreUnavailable) || !errors.As(err, &poolErr) || poolErr.HTTPStatus != http.StatusServiceUnavailable {
			t.Fatalf("outage proxy call %d: err=%v, want 503 ErrQuotaStoreUnavailable", i+1, err)
		}
	}
	if got := upstreamHits.Load(); got != 0 {
		t.Fatalf("expected 0 upstream hits while quota DB is down, got %d", got)
	}

	// Recover DB with 5/5 already used -> must immediately return 429 QUOTA_EXCEEDED with 0 upstream hits.
	faultRepo.setState(nil, nil,
		InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
		InferenceUsageTotals{RequestCount: 5, TotalTokens: 500},
	)
	rec := httptest.NewRecorder()
	err = svc.ProxyChatCompletions(ctx, authCtx, reqBody, rec)
	var poolErr *inferencepool.PoolError
	if !errors.As(err, &poolErr) || poolErr.Code != inferencepool.ErrCodeQuotaExceeded || poolErr.HTTPStatus != http.StatusTooManyRequests {
		t.Fatalf("recovered 5/5 proxy call: err=%v, want 429 QUOTA_EXCEEDED", err)
	}
	if got := upstreamHits.Load(); got != 0 {
		t.Fatalf("expected 0 upstream hits after 5/5 recovery, got %d", got)
	}
}

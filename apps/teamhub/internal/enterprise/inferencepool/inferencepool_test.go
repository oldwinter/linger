package inferencepool

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeResolver struct {
	addrs map[string][]netip.Addr
}

func (r fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	if ips, ok := r.addrs[host]; ok {
		return ips, nil
	}
	return nil, errors.New("not found")
}

func TestNodeRegistrationAndIMDSBlocking(t *testing.T) {
	t.Parallel()

	pool := NewPool(Config{
		Resolver: fakeResolver{
			addrs: map[string][]netip.Addr{
				"rebind-node.corp.local": {netip.MustParseAddr("169.254.169.254")},
			},
		},
	})

	// All five node kinds on private LAN / loopback must register cleanly.
	validNodes := []NodeConfig{
		{ID: "n-omlx", Kind: NodeKindOMLX, BaseURL: "http://192.168.10.20:8080", Models: []string{"qwen-32b"}, Enabled: true},
		{ID: "n-poly", Kind: NodeKindPolyStrata, BaseURL: "http://10.0.1.5:8081/v1", Models: []string{"inkling-mini"}, Enabled: true},
		{ID: "n-ollama", Kind: NodeKindOllama, BaseURL: "http://172.16.0.9:11434", Models: []string{"llama3"}, Enabled: true},
		{ID: "n-vllm", Kind: NodeKindVLLM, BaseURL: "https://10.0.2.15:8000", Models: []string{"deepseek-r1"}, Enabled: true},
		{ID: "n-compat", Kind: NodeKindOpenAICompat, BaseURL: "http://127.0.0.1:9000", Models: []string{"custom-7b"}, Enabled: true},
	}
	for _, cfg := range validNodes {
		if err := pool.RegisterNode(cfg); err != nil {
			t.Fatalf("RegisterNode(%s): unexpected error: %v", cfg.ID, err)
		}
	}
	if got := len(pool.ListNodes()); got != 5 {
		t.Fatalf("ListNodes len=%d, want 5", got)
	}

	// Cloud IMDS endpoints and non-HTTP(S) schemes must be rejected on registration.
	blockedURLs := []struct {
		url     string
		wantErr error
	}{
		{"http://169.254.169.254/latest/meta-data", ErrIMDSBlocked},
		{"http://169.254.170.2/v2/credentials", ErrIMDSBlocked},
		{"http://100.100.100.200/latest/meta-data", ErrIMDSBlocked},
		{"http://[fd00:ec2::254]/latest/meta-data", ErrIMDSBlocked},
		{"http://[::ffff:169.254.169.254]/v1", ErrIMDSBlocked},
		{"http://metadata.google.internal/computeMetadata/v1/", ErrIMDSBlocked},
		{"file:///etc/passwd", ErrInvalidScheme},
		{"gopher://127.0.0.1:11434", ErrInvalidScheme},
		{"http://user:secret@10.0.0.5:8080", ErrSSRFBlocked},
	}
	for _, tc := range blockedURLs {
		err := pool.RegisterNode(NodeConfig{
			ID:      "bad-node",
			Kind:    NodeKindVLLM,
			BaseURL: tc.url,
			Enabled: true,
		})
		if !errors.Is(err, tc.wantErr) {
			t.Fatalf("RegisterNode(%q): err=%v, want %v", tc.url, err, tc.wantErr)
		}
	}

	// DNS rebinding to cloud IMDS must be blocked during health probe.
	if err := pool.RegisterNode(NodeConfig{
		ID:      "rebind-node",
		Kind:    NodeKindVLLM,
		BaseURL: "http://rebind-node.corp.local:8000",
		Enabled: true,
	}); err != nil {
		t.Fatalf("RegisterNode hostname: %v", err)
	}
	if err := pool.ProbeNode(context.Background(), "rebind-node"); !errors.Is(err, ErrIMDSBlocked) {
		t.Fatalf("ProbeNode DNS rebind: err=%v, want ErrIMDSBlocked", err)
	}

	// Redirect to IMDS during health probe must also be blocked.
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusFound)
	}))
	t.Cleanup(redirSrv.Close)

	if err := pool.RegisterNode(NodeConfig{
		ID:      "redir-node",
		Kind:    NodeKindOllama,
		BaseURL: redirSrv.URL,
		Enabled: true,
	}); err != nil {
		t.Fatalf("RegisterNode redir: %v", err)
	}
	if err := pool.ProbeNode(context.Background(), "redir-node"); !errors.Is(err, ErrIMDSBlocked) {
		t.Fatalf("ProbeNode redirect to IMDS: err=%v, want ErrIMDSBlocked", err)
	}
}

func TestHealthProbeCircuitBreakerAndHalfOpenRecovery(t *testing.T) {
	t.Parallel()

	var failMode atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failMode.Load() {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"object": "list",
			"data": []map[string]any{
				{"id": "qwen3-32b", "object": "model", "owned_by": "omlx"},
				{"id": "deepseek-r1", "object": "model", "owned_by": "omlx"},
			},
		})
	}))
	t.Cleanup(srv.Close)

	var clockMu sync.Mutex
	currentTime := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return currentTime
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		currentTime = currentTime.Add(d)
		clockMu.Unlock()
	}

	pool := NewPool(Config{
		HealthProbeInterval:     50 * time.Millisecond,
		HealthProbeTimeout:      2 * time.Second,
		CircuitFailureThreshold: 2,
		CircuitOpenCooldown:     30 * time.Second,
		Clock:                   nowFn,
	})
	if err := pool.RegisterNode(NodeConfig{
		ID:      "mac-studio-1",
		Kind:    NodeKindOMLX,
		BaseURL: srv.URL,
		Enabled: true,
	}); err != nil {
		t.Fatalf("RegisterNode: %v", err)
	}

	// Initial probe discovers models and marks node healthy.
	if err := pool.ProbeNode(context.Background(), "mac-studio-1"); err != nil {
		t.Fatalf("initial ProbeNode: %v", err)
	}
	snap, ok := pool.GetNode("mac-studio-1")
	if !ok || !snap.Healthy || snap.CircuitState != CircuitClosed || len(snap.Models) != 2 {
		t.Fatalf("unexpected healthy snapshot: %+v", snap)
	}

	// GET /v1/models aggregates discovered models.
	rec := httptest.NewRecorder()
	pool.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/models", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("/v1/models status=%d, want 200", rec.Code)
	}
	var modelsResp struct {
		Object string            `json:"object"`
		Data   []AggregatedModel `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &modelsResp); err != nil {
		t.Fatalf("decode /v1/models: %v", err)
	}
	if modelsResp.Object != "list" || len(modelsResp.Data) != 2 {
		t.Fatalf("unexpected /v1/models payload: %+v", modelsResp)
	}

	// Two consecutive failures open the circuit.
	failMode.Store(true)
	_ = pool.ProbeNode(context.Background(), "mac-studio-1")
	_ = pool.ProbeNode(context.Background(), "mac-studio-1")

	snap, _ = pool.GetNode("mac-studio-1")
	if snap.CircuitState != CircuitOpen || snap.Healthy {
		t.Fatalf("expected CircuitOpen after threshold failures, got %+v", snap)
	}
	// Open circuit excludes node models from /v1/models.
	if got := pool.ListAggregatedModels(); len(got) != 0 {
		t.Fatalf("expected 0 aggregated models while circuit open, got %+v", got)
	}

	// Advance past cooldown and restore upstream -> half-open probe recovers to closed.
	advance(31 * time.Second)
	failMode.Store(false)
	if err := pool.ProbeNode(context.Background(), "mac-studio-1"); err != nil {
		t.Fatalf("half-open recovery ProbeNode: %v", err)
	}
	snap, _ = pool.GetNode("mac-studio-1")
	if snap.CircuitState != CircuitClosed || !snap.Healthy || snap.ConsecutiveFailures != 0 {
		t.Fatalf("expected CircuitClosed after half-open recovery, got %+v", snap)
	}

	// Verify background Start / Close lifecycle exits cleanly.
	ctx, cancel := context.WithCancel(context.Background())
	pool.Start(ctx)
	time.Sleep(80 * time.Millisecond)
	cancel()
	pool.Close()
}

func TestEffectiveQuotaPrecedenceAnd429Enforcement(t *testing.T) {
	t.Parallel()

	fixedNow := time.Date(2026, 12, 13, 18, 30, 0, 0, time.UTC)
	policies := QuotaPolicies{
		OrgDefault: QuotaRule{
			DailyRequestLimit:   Int64Ptr(100),
			MonthlyRequestLimit: Int64Ptr(1000),
			DailyTokenLimit:     Int64Ptr(50000),
			MonthlyTokenLimit:   Int64Ptr(500000),
			MaxConcurrency:      IntPtr(2),
			PriorityTier:        PriorityPtr(PriorityLow),
		},
		ByRole: map[string]QuotaRule{
			"security_admin": {
				DailyRequestLimit: Int64Ptr(500),
				MaxConcurrency:    IntPtr(4),
				PriorityTier:      PriorityPtr(PriorityNormal),
			},
		},
		ByAccount: map[string]QuotaRule{
			"vip-alice": {
				DailyRequestLimit: Int64Ptr(10),
				PriorityTier:      PriorityPtr(PriorityHigh),
			},
		},
	}

	// account > role > org_default verification.
	effOrg := ResolveEffectiveQuota(policies, "regular-bob", "member")
	if effOrg.DailyRequestLimit != 100 || effOrg.MaxConcurrency != 2 || effOrg.PriorityTier != PriorityLow {
		t.Fatalf("unexpected org default quota: %+v", effOrg)
	}
	effRole := ResolveEffectiveQuota(policies, "sec-carol", "security_admin")
	if effRole.DailyRequestLimit != 500 || effRole.MonthlyRequestLimit != 1000 || effRole.MaxConcurrency != 4 || effRole.PriorityTier != PriorityNormal {
		t.Fatalf("unexpected role quota: %+v", effRole)
	}
	effAcct := ResolveEffectiveQuota(policies, "vip-alice", "security_admin")
	if effAcct.DailyRequestLimit != 10 || effAcct.MaxConcurrency != 4 || effAcct.MonthlyRequestLimit != 1000 || effAcct.PriorityTier != PriorityHigh {
		t.Fatalf("unexpected account quota: %+v", effAcct)
	}

	// Test daily/monthly request and token 429 enforcement + RetryAfter.
	store := NewMemoryQuotaStore(func() time.Time { return fixedNow })
	quota := EffectiveQuota{
		DailyRequestLimit:   2,
		MonthlyRequestLimit: 3,
		DailyTokenLimit:     100,
		MonthlyTokenLimit:   150,
		MaxConcurrency:      2,
		PriorityTier:        PriorityNormal,
	}

	res1, err := store.CheckAndReserve(context.Background(), "u1", quota, 0)
	if err != nil {
		t.Fatalf("first reserve: %v", err)
	}
	_ = store.CommitUsage(context.Background(), res1, TokenUsage{PromptTokens: 30, CompletionTokens: 20, TotalTokens: 50})

	res2, err := store.CheckAndReserve(context.Background(), "u1", quota, 0)
	if err != nil {
		t.Fatalf("second reserve: %v", err)
	}
	_ = store.CommitUsage(context.Background(), res2, TokenUsage{PromptTokens: 20, CompletionTokens: 30, TotalTokens: 50})

	// Third request on same day hits daily_requests limit with 429 + RetryAfter.
	_, err = store.CheckAndReserve(context.Background(), "u1", quota, 0)
	var poolErr *PoolError
	if !errors.As(err, &poolErr) || poolErr.Code != ErrCodeQuotaExceeded || poolErr.HTTPStatus != http.StatusTooManyRequests || poolErr.RetryAfter <= 0 {
		t.Fatalf("expected 429 QUOTA_EXCEEDED with RetryAfter, got %v", err)
	}

	// Token limit check on another account.
	tokenQuota := EffectiveQuota{DailyTokenLimit: 100, MonthlyTokenLimit: 200}
	rTok, err := store.CheckAndReserve(context.Background(), "u-tok", tokenQuota, 0)
	if err != nil {
		t.Fatalf("u-tok first reserve: %v", err)
	}
	_ = store.CommitUsage(context.Background(), rTok, TokenUsage{TotalTokens: 100})
	_, err = store.CheckAndReserve(context.Background(), "u-tok", tokenQuota, 0)
	if !errors.As(err, &poolErr) || poolErr.Code != ErrCodeQuotaExceeded || poolErr.LimitScope != "daily_tokens" {
		t.Fatalf("expected daily_tokens QUOTA_EXCEEDED, got %v", err)
	}

	// Monthly token limit check.
	monthlyStore := NewMemoryQuotaStore(func() time.Time { return fixedNow })
	monthlyQuota := EffectiveQuota{MonthlyTokenLimit: 80}
	rMon, err := monthlyStore.CheckAndReserve(context.Background(), "u-mon", monthlyQuota, 0)
	if err != nil {
		t.Fatalf("u-mon reserve: %v", err)
	}
	_ = monthlyStore.CommitUsage(context.Background(), rMon, TokenUsage{TotalTokens: 80})
	_, err = monthlyStore.CheckAndReserve(context.Background(), "u-mon", monthlyQuota, 0)
	if !errors.As(err, &poolErr) || poolErr.Code != ErrCodeQuotaExceeded || poolErr.LimitScope != "monthly_tokens" || poolErr.RetryAfter < 24*time.Hour {
		t.Fatalf("expected monthly_tokens QUOTA_EXCEEDED with multi-day RetryAfter, got %v", err)
	}
}

func TestPriorityFairQueueOrderAndPoolBusyTimeout(t *testing.T) {
	t.Parallel()

	gate := make(chan struct{})
	firstStarted := make(chan struct{}, 1)
	var orderMu sync.Mutex
	var executionOrder []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		tag, _ := req["user"].(string)

		if tag == "blocker" {
			select {
			case firstStarted <- struct{}{}:
			default:
			}
			<-gate
		} else {
			orderMu.Lock()
			executionOrder = append(executionOrder, tag)
			orderMu.Unlock()
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":      "chatcmpl-1",
			"object":  "chat.completion",
			"choices": []map[string]any{{"index": 0, "message": map[string]any{"role": "assistant", "content": tag}}},
			"usage":   map[string]any{"prompt_tokens": 5, "completion_tokens": 5, "total_tokens": 10},
		})
	}))
	t.Cleanup(srv.Close)

	pool := NewPool(Config{
		QueueTimeout: 2 * time.Second,
		QuotaPolicies: QuotaPolicies{
			OrgDefault: QuotaRule{
				MaxConcurrency: IntPtr(2),
				PriorityTier:   PriorityPtr(PriorityNormal),
			},
		},
	})
	if err := pool.RegisterNode(NodeConfig{
		ID:             "single-slot-node",
		Kind:           NodeKindVLLM,
		BaseURL:        srv.URL,
		MaxConcurrency: 1,
		Models:         []string{"qwen-32b"},
		Enabled:        true,
	}); err != nil {
		t.Fatalf("RegisterNode: %v", err)
	}

	sendReq := func(account string, prio PriorityTier, tag string) error {
		body, _ := json.Marshal(map[string]any{
			"model":    "qwen-32b",
			"user":     tag,
			"messages": []map[string]any{{"role": "user", "content": "hi"}},
		})
		rec := httptest.NewRecorder()
		_, err := pool.ProxyChatCompletions(context.Background(), CallerContext{
			AccountID:        account,
			PriorityOverride: prio,
		}, body, rec)
		return err
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		if err := sendReq("acct-0", PriorityNormal, "blocker"); err != nil {
			t.Errorf("blocker failed: %v", err)
		}
	}()
	<-firstStarted

	// Enqueue low, normal-1, high-1, normal-2, high-2 in deterministic sequence while slot is occupied.
	type queuedSpec struct {
		acct string
		prio PriorityTier
		tag  string
	}
	specs := []queuedSpec{
		{"acct-low", PriorityLow, "low-1"},
		{"acct-norm1", PriorityNormal, "normal-1"},
		{"acct-high1", PriorityHigh, "high-1"},
		{"acct-norm2", PriorityNormal, "normal-2"},
		{"acct-high2", PriorityHigh, "high-2"},
	}

	for _, sp := range specs {
		wg.Add(1)
		go func(spec queuedSpec) {
			defer wg.Done()
			if err := sendReq(spec.acct, spec.prio, spec.tag); err != nil {
				t.Errorf("queued request %s failed: %v", spec.tag, err)
			}
		}(sp)
		// Wait until this waiter is registered in the queue so enqueue order is deterministic.
		deadline := time.Now().Add(time.Second)
		for {
			pool.mu.Lock()
			qLen := len(pool.waiters)
			pool.mu.Unlock()
			if qLen > 0 {
				// Ensure previous count increased.
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("waiter %s did not enqueue in time", sp.tag)
			}
			time.Sleep(2 * time.Millisecond)
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Wait until all 5 are queued.
	deadline := time.Now().Add(time.Second)
	for {
		pool.mu.Lock()
		qLen := len(pool.waiters)
		pool.mu.Unlock()
		if qLen == len(specs) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected %d queued waiters, got %d", len(specs), qLen)
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Unblock slot and verify strict priority + FIFO order!
	close(gate)
	wg.Wait()

	wantOrder := []string{"high-1", "high-2", "normal-1", "normal-2", "low-1"}
	orderMu.Lock()
	gotOrder := append([]string(nil), executionOrder...)
	orderMu.Unlock()
	if strings.Join(gotOrder, ",") != strings.Join(wantOrder, ",") {
		t.Fatalf("priority queue dispatch order = %v, want %v", gotOrder, wantOrder)
	}

	// Verify POOL_BUSY when queue timeout expires and quota reservation is rolled back.
	busyGate := make(chan struct{})
	busyStarted := make(chan struct{}, 1)
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case busyStarted <- struct{}{}:
		default:
		}
		<-busyGate
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[],"usage":{"total_tokens":1}}`))
	}))
	t.Cleanup(slowSrv.Close)

	busyPool := NewPool(Config{
		QueueTimeout: 40 * time.Millisecond,
		QuotaPolicies: QuotaPolicies{
			OrgDefault: QuotaRule{
				DailyRequestLimit: Int64Ptr(5),
				MaxConcurrency:    IntPtr(2),
			},
		},
	})
	_ = busyPool.RegisterNode(NodeConfig{
		ID:             "slow-node",
		Kind:           NodeKindOllama,
		BaseURL:        slowSrv.URL,
		MaxConcurrency: 1,
		Models:         []string{"m1"},
		Enabled:        true,
	})

	var holdWG sync.WaitGroup
	holdWG.Add(1)
	go func() {
		defer holdWG.Done()
		_, _ = busyPool.ProxyChatCompletions(context.Background(), CallerContext{AccountID: "holder"}, []byte(`{"model":"m1"}`), httptest.NewRecorder())
	}()
	<-busyStarted

	_, err := busyPool.ProxyChatCompletions(context.Background(), CallerContext{AccountID: "timeout-user"}, []byte(`{"model":"m1"}`), httptest.NewRecorder())
	var poolErr *PoolError
	if !errors.As(err, &poolErr) || poolErr.Code != ErrCodePoolBusy || poolErr.HTTPStatus != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 POOL_BUSY on queue timeout, got %v", err)
	}
	// Quota reservation must have been rolled back on POOL_BUSY.
	if snap := busyPool.QuotaStore().GetUsage(context.Background(), "timeout-user"); snap.DailyRequests != 0 {
		t.Fatalf("expected 0 daily requests after POOL_BUSY rollback, got %d", snap.DailyRequests)
	}

	close(busyGate)
	holdWG.Wait()
}

func TestStreamingSSEPassthroughFailoverAndExactMetering(t *testing.T) {
	t.Parallel()

	// Primary node simulates crash before first byte by returning 503.
	var primaryHits atomic.Int64
	primarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		primaryHits.Add(1)
		http.Error(w, "node overloaded", http.StatusServiceUnavailable)
	}))
	t.Cleanup(primarySrv.Close)

	// Secondary node simulates hijacking & closing TCP before sending any byte on SSE.
	var hijackHits atomic.Int64
	hijackSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hijackHits.Add(1)
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", http.StatusInternalServerError)
			return
		}
		conn, _, err := hj.Hijack()
		if err == nil {
			_ = conn.Close()
		}
	}))
	t.Cleanup(hijackSrv.Close)

	// Healthy backup node verifies stream_options.include_usage was injected and streams SSE chunks + usage.
	var sawIncludeUsage atomic.Bool
	backupSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		if opts, ok := req["stream_options"].(map[string]any); ok {
			if inc, ok := opts["include_usage"].(bool); ok && inc {
				sawIncludeUsage.Store(true)
			}
		}

		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		chunks := []string{
			`data: {"id":"cmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello"}}]}`,
			`data: {"id":"cmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":" world"}}]}`,
			`data: {"id":"cmpl-1","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":17,"completion_tokens":25,"total_tokens":42}}`,
			`data: [DONE]`,
		}
		for _, line := range chunks {
			_, _ = fmt.Fprintf(w, "%s\n\n", line)
			if flusher != nil {
				flusher.Flush()
			}
		}
	}))
	t.Cleanup(backupSrv.Close)

	var callbackMu sync.Mutex
	var gotMetrics []CompletionMetrics

	pool := NewPool(Config{
		CircuitFailureThreshold: 1,
		CircuitOpenCooldown:     30 * time.Second,
		MaxFailoverAttempts:     3,
		UsageCallback: func(_ context.Context, m CompletionMetrics) {
			callbackMu.Lock()
			gotMetrics = append(gotMetrics, m)
			callbackMu.Unlock()
		},
	})

	// Give primary highest weight (lower score) so router picks primary -> hijack -> backup.
	_ = pool.RegisterNode(NodeConfig{
		ID:             "a-primary-dead",
		Kind:           NodeKindOMLX,
		BaseURL:        primarySrv.URL,
		MaxConcurrency: 4,
		Weight:         3.0,
		Models:         []string{"qwen3-32b"},
		Enabled:        true,
	})
	_ = pool.RegisterNode(NodeConfig{
		ID:             "b-secondary-reset",
		Kind:           NodeKindPolyStrata,
		BaseURL:        hijackSrv.URL,
		MaxConcurrency: 4,
		Weight:         2.0,
		Models:         []string{"qwen3-32b"},
		Enabled:        true,
	})
	_ = pool.RegisterNode(NodeConfig{
		ID:             "c-backup-healthy",
		Kind:           NodeKindVLLM,
		BaseURL:        backupSrv.URL,
		MaxConcurrency: 4,
		Weight:         1.0,
		Models:         []string{"qwen3-32b"},
		Enabled:        true,
	})

	reqBody := []byte(`{"model":"qwen3-32b","stream":true,"messages":[{"role":"user","content":"say hello"}]}`)
	rec := httptest.NewRecorder()
	metrics, err := pool.ProxyChatCompletions(context.Background(), CallerContext{
		AccountID: "stream-user",
		Role:      "member",
	}, reqBody, rec)
	if err != nil {
		t.Fatalf("ProxyChatCompletions failover stream failed: %v", err)
	}
	if !sawIncludeUsage.Load() {
		t.Fatal("expected stream_options.include_usage=true to be injected on streaming request")
	}
	if metrics.NodeID != "c-backup-healthy" || metrics.FailoverAttempts != 2 {
		t.Fatalf("unexpected failover metrics: %+v", metrics)
	}
	if metrics.Usage.PromptTokens != 17 || metrics.Usage.CompletionTokens != 25 || metrics.Usage.TotalTokens != 42 {
		t.Fatalf("unexpected SSE token usage: %+v", metrics.Usage)
	}
	if !strings.Contains(rec.Body.String(), `"Hello"`) || !strings.Contains(rec.Body.String(), `" world"`) || !strings.Contains(rec.Body.String(), `[DONE]`) {
		t.Fatalf("incomplete SSE passthrough body: %s", rec.Body.String())
	}

	// Primary and secondary circuits must now be OPEN.
	pSnap, _ := pool.GetNode("a-primary-dead")
	sSnap, _ := pool.GetNode("b-secondary-reset")
	if pSnap.CircuitState != CircuitOpen || sSnap.CircuitState != CircuitOpen {
		t.Fatalf("expected failed nodes to trip CircuitOpen: primary=%s secondary=%s", pSnap.CircuitState, sSnap.CircuitState)
	}

	// Next request goes straight to backup without touching tripped primary/secondary.
	beforePrimary := primaryHits.Load()
	beforeHijack := hijackHits.Load()
	rec2 := httptest.NewRecorder()
	m2, err := pool.ProxyChatCompletions(context.Background(), CallerContext{AccountID: "stream-user", Role: "member"}, reqBody, rec2)
	if err != nil {
		t.Fatalf("second streaming request failed: %v", err)
	}
	if m2.NodeID != "c-backup-healthy" || m2.FailoverAttempts != 0 {
		t.Fatalf("expected direct routing to healthy backup, got %+v", m2)
	}
	if primaryHits.Load() != beforePrimary || hijackHits.Load() != beforeHijack {
		t.Fatal("tripped open-circuit nodes should not receive new traffic")
	}

	// Verify exact cumulative token metering in QuotaStore and callback.
	usageSnap := pool.QuotaStore().GetUsage(context.Background(), "stream-user")
	if usageSnap.DailyRequests != 2 || usageSnap.DailyTokens != 84 {
		t.Fatalf("unexpected quota usage snapshot: %+v", usageSnap)
	}
	callbackMu.Lock()
	cbCount := len(gotMetrics)
	callbackMu.Unlock()
	if cbCount != 2 {
		t.Fatalf("expected 2 UsageCallback invocations, got %d", cbCount)
	}
}

func TestFiftyGoroutinesRaceStressTest(t *testing.T) {
	t.Parallel()

	// Track live concurrency per node and per member to assert caps are never violated.
	var (
		node1Cur, node1Peak atomic.Int64
		node2Cur, node2Peak atomic.Int64
	)
	updatePeak := func(cur, peak *atomic.Int64) func() {
		v := cur.Add(1)
		for {
			old := peak.Load()
			if v <= old || peak.CompareAndSwap(old, v) {
				break
			}
		}
		return func() { cur.Add(-1) }
	}

	var memberMu sync.Mutex
	memberCur := make(map[string]int)
	memberPeak := make(map[string]int)

	makeHealthyNode := func(name string, cur, peak *atomic.Int64) *httptest.Server {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"shared-llm","object":"model"}]}`))
				return
			}
			releaseNode := updatePeak(cur, peak)
			defer releaseNode()

			var req map[string]any
			_ = json.NewDecoder(r.Body).Decode(&req)
			acct, _ := req["user"].(string)
			isStream, _ := req["stream"].(bool)

			memberMu.Lock()
			memberCur[acct]++
			if memberCur[acct] > memberPeak[acct] {
				memberPeak[acct] = memberCur[acct]
			}
			memberMu.Unlock()
			defer func() {
				memberMu.Lock()
				memberCur[acct]--
				memberMu.Unlock()
			}()

			// Small work delay to force genuine contention across 50 goroutines.
			time.Sleep(8 * time.Millisecond)

			if isStream {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				flusher, _ := w.(http.Flusher)
				_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok-%s\"}}]}\n\n", name)
				if flusher != nil {
					flusher.Flush()
				}
				_, _ = fmt.Fprintf(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":20,\"total_tokens\":30}}\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				_, _ = fmt.Fprintf(w, "data: [DONE]\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				return
			}

			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"id":"ok","choices":[{"message":{"role":"assistant","content":"%s"}}],"usage":{"prompt_tokens":12,"completion_tokens":18,"total_tokens":30}}`, name)
		}))
		t.Cleanup(srv.Close)
		return srv
	}

	// Dead primary that fails before first byte to exercise concurrent circuit-break + failover.
	deadPrimary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "dead", http.StatusBadGateway)
	}))
	t.Cleanup(deadPrimary.Close)

	healthy1 := makeHealthyNode("backup-1", &node1Cur, &node1Peak)
	healthy2 := makeHealthyNode("backup-2", &node2Cur, &node2Peak)

	var callbackTokens atomic.Int64
	pool := NewPool(Config{
		CircuitFailureThreshold: 2,
		CircuitOpenCooldown:     30 * time.Second,
		QueueTimeout:            10 * time.Second,
		MaxQueueSize:            200,
		MaxFailoverAttempts:     3,
		QuotaPolicies: QuotaPolicies{
			OrgDefault: QuotaRule{
				DailyRequestLimit:   Int64Ptr(100),
				MonthlyRequestLimit: Int64Ptr(500),
				DailyTokenLimit:     Int64Ptr(10000),
				MaxConcurrency:      IntPtr(2),
				PriorityTier:        PriorityPtr(PriorityNormal),
			},
			ByAccount: map[string]QuotaRule{
				"quota-capped": {
					DailyRequestLimit: Int64Ptr(5),
					MaxConcurrency:    IntPtr(2),
					PriorityTier:      PriorityPtr(PriorityHigh),
				},
			},
		},
		UsageCallback: func(_ context.Context, m CompletionMetrics) {
			callbackTokens.Add(m.Usage.EffectiveTotal())
		},
	})

	_ = pool.RegisterNode(NodeConfig{
		ID:             "node-0-dead-primary",
		Kind:           NodeKindOMLX,
		BaseURL:        deadPrimary.URL,
		MaxConcurrency: 4,
		Weight:         2.0,
		Models:         []string{"shared-llm"},
		Enabled:        true,
	})
	_ = pool.RegisterNode(NodeConfig{
		ID:             "node-1-healthy",
		Kind:           NodeKindPolyStrata,
		BaseURL:        healthy1.URL,
		MaxConcurrency: 3,
		Weight:         1.0,
		Models:         []string{"shared-llm"},
		Enabled:        true,
	})
	_ = pool.RegisterNode(NodeConfig{
		ID:             "node-2-healthy",
		Kind:           NodeKindVLLM,
		BaseURL:        healthy2.URL,
		MaxConcurrency: 3,
		Weight:         1.0,
		Models:         []string{"shared-llm"},
		Enabled:        true,
	})

	const totalGoroutines = 50
	var (
		wg            sync.WaitGroup
		succeeded     atomic.Int64
		quotaRejected atomic.Int64
		cappedSuccess atomic.Int64
		unexpectedErr atomic.Int64
	)

	handler := pool.Handler()
	for i := 0; i < totalGoroutines; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()

			acct := fmt.Sprintf("member-%d", idx%4)
			prio := PriorityTier((idx % 3) + 1)
			if idx < 10 {
				acct = "quota-capped"
				prio = PriorityHigh
			}
			stream := idx%2 == 0

			payload, _ := json.Marshal(map[string]any{
				"model":    "shared-llm",
				"stream":   stream,
				"user":     acct,
				"messages": []map[string]any{{"role": "user", "content": fmt.Sprintf("req-%d", idx)}},
			})
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(payload))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("X-Linger-Account-ID", acct)
			req.Header.Set("X-Linger-Role", "member")
			req.Header.Set("X-Linger-Priority", fmt.Sprintf("%d", prio))

			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			switch rec.Code {
			case http.StatusOK:
				succeeded.Add(1)
				if acct == "quota-capped" {
					cappedSuccess.Add(1)
				}
				if stream && !strings.Contains(rec.Body.String(), "[DONE]") {
					unexpectedErr.Add(1)
					t.Errorf("goroutine %d: streaming SSE missing [DONE]: %s", idx, rec.Body.String())
				}
			case http.StatusTooManyRequests:
				if acct != "quota-capped" {
					unexpectedErr.Add(1)
					t.Errorf("goroutine %d (%s): unexpected 429: %s", idx, acct, rec.Body.String())
					return
				}
				if rec.Header().Get("Retry-After") == "" || !strings.Contains(rec.Body.String(), ErrCodeQuotaExceeded) {
					unexpectedErr.Add(1)
					t.Errorf("goroutine %d: malformed 429 response: headers=%v body=%s", idx, rec.Header(), rec.Body.String())
					return
				}
				quotaRejected.Add(1)
			default:
				unexpectedErr.Add(1)
				t.Errorf("goroutine %d (%s): unexpected HTTP %d: %s", idx, acct, rec.Code, rec.Body.String())
			}
		}(i)
	}
	wg.Wait()

	if unexpectedErr.Load() != 0 {
		t.Fatalf("encountered %d unexpected errors under 50-goroutine stress", unexpectedErr.Load())
	}
	// 10 requests from quota-capped (limit 5 => 5 ok, 5 429) + 40 requests from member-0..3 => 45 ok, 5 429.
	if cappedSuccess.Load() != 5 || quotaRejected.Load() != 5 {
		t.Fatalf("quota-capped results: ok=%d rejected=%d, want 5 ok and 5 rejected", cappedSuccess.Load(), quotaRejected.Load())
	}
	if succeeded.Load() != 45 {
		t.Fatalf("total succeeded=%d, want 45", succeeded.Load())
	}

	// Verify concurrency caps were strictly respected on both nodes and every member!
	if node1Peak.Load() > 3 || node2Peak.Load() > 3 {
		t.Fatalf("node concurrency cap exceeded: node1Peak=%d node2Peak=%d (limit 3)", node1Peak.Load(), node2Peak.Load())
	}
	memberMu.Lock()
	for acct, peak := range memberPeak {
		if peak > 2 {
			t.Errorf("member %q concurrency cap exceeded: peak=%d (limit 2)", acct, peak)
		}
	}
	memberMu.Unlock()

	// Verify dead primary circuit opened and zero leaked slots remain on any node.
	deadSnap, _ := pool.GetNode("node-0-dead-primary")
	if deadSnap.CircuitState != CircuitOpen {
		t.Fatalf("expected dead primary to be CircuitOpen, got %s", deadSnap.CircuitState)
	}
	for _, snap := range pool.ListNodes() {
		if snap.ActiveSlots != 0 {
			t.Fatalf("node %s leaked %d active slots", snap.ID, snap.ActiveSlots)
		}
	}

	// Verify exact token metering across all 45 completed requests (45 * 30 = 1350 tokens).
	if callbackTokens.Load() != 45*30 {
		t.Fatalf("callback total tokens=%d, want %d", callbackTokens.Load(), 45*30)
	}
	var storeTotalTokens int64
	for _, acct := range []string{"quota-capped", "member-0", "member-1", "member-2", "member-3"} {
		storeTotalTokens += pool.QuotaStore().GetUsage(context.Background(), acct).DailyTokens
	}
	if storeTotalTokens != 45*30 {
		t.Fatalf("quota store total tokens=%d, want %d", storeTotalTokens, 45*30)
	}
}

func TestIdleWeightedTieBreakingPrefersHigherWeight(t *testing.T) {
	t.Parallel()

	pool := NewPool(Config{})
	defer pool.Close()

	// Intentionally give the lower-weight node an alphabetically smaller ID so
	// idle tie-breaking must prefer higher Weight over lexicographical ID.
	if err := pool.RegisterNode(NodeConfig{
		ID:             "a-backup",
		Kind:           NodeKindOpenAICompat,
		BaseURL:        "http://127.0.0.1:18081",
		MaxConcurrency: 2,
		Weight:         100,
		Models:         []string{"qwen2.5-32b"},
		Enabled:        true,
	}); err != nil {
		t.Fatal(err)
	}
	if err := pool.RegisterNode(NodeConfig{
		ID:             "z-primary",
		Kind:           NodeKindOMLX,
		BaseURL:        "http://127.0.0.1:18082",
		MaxConcurrency: 2,
		Weight:         200,
		Models:         []string{"qwen2.5-32b"},
		Enabled:        true,
	}); err != nil {
		t.Fatal(err)
	}

	pool.mu.Lock()
	picked := pool.pickBestFreeNodeLocked("qwen2.5-32b", nil, pool.now())
	pool.mu.Unlock()
	if picked == nil || picked.cfg.ID != "z-primary" {
		t.Fatalf("expected idle weighted pick to prefer z-primary (weight 200), got %+v", picked)
	}
}

func TestSSRFBlocksZonedIPv6InInferencePool(t *testing.T) {
	t.Parallel()

	zonedCases := []struct {
		addr    string
		wantErr error
	}{
		{"fd00:ec2::254%en0", ErrIMDSBlocked},
		{"fe80::1%en0", ErrIMDSBlocked},
		{"::%lo0", ErrSSRFBlocked},
		{"ff02::1%en0", ErrSSRFBlocked},
		{"::1%lo0", ErrSSRFBlocked},
	}
	for _, tc := range zonedCases {
		ip := netip.MustParseAddr(tc.addr)
		if err := ValidateNodeIP(ip); !errors.Is(err, tc.wantErr) {
			t.Fatalf("ValidateNodeIP(%q) = %v, want %v", tc.addr, err, tc.wantErr)
		}
	}

	if _, err := ValidateNodeURL("http://[fd00:ec2::254%25en0]/latest/meta-data/"); !errors.Is(err, ErrIMDSBlocked) {
		t.Fatalf("ValidateNodeURL zoned IMDS = %v, want ErrIMDSBlocked", err)
	}
	if _, err := ValidateNodeURL("http://[::1%25lo0]:11434/v1/models"); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("ValidateNodeURL zoned loopback = %v, want ErrSSRFBlocked", err)
	}

	// Live HTTP client must refuse zoned IPv6 dial.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("POOL_ZONED_DIAL_OK"))
	}))
	defer srv.Close()
	port := srv.Listener.Addr().String()[strings.LastIndex(srv.Listener.Addr().String(), ":")+1:]
	client := newSafeNodeHTTPClient(5*time.Second, nil, nil)
	if resp, err := client.Get("http://[::1%25lo0]:" + port + "/v1/models"); err == nil {
		_ = resp.Body.Close()
		t.Fatalf("newSafeNodeHTTPClient unexpectedly dialed zoned IPv6 with status=%d", resp.StatusCode)
	} else if !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("newSafeNodeHTTPClient zoned IPv6 err=%v, want ErrSSRFBlocked", err)
	}
}

func TestSSRFIPv6SpecialPrefixParityInInferencePool(t *testing.T) {
	t.Parallel()

	vectors := []struct {
		name   string
		rawURL string
		addr   string
	}{
		{"nat64_well_known_imds", "http://[64:ff9b::169.254.169.254]/v1/models", "64:ff9b::169.254.169.254"},
		{"nat64_local_use_imds", "http://[64:ff9b:1::a9fe:a9fe]/v1/models", "64:ff9b:1::a9fe:a9fe"},
		{"6to4_imds", "http://[2002:a9fe:a9fe::1]/v1/models", "2002:a9fe:a9fe::1"},
		{"site_local", "http://[fec0::1]/v1/models", "fec0::1"},
		{"teredo", "http://[2001::1]/v1/models", "2001::1"},
		{"zoned_nat64", "http://[64:ff9b::7f00:1%25en0]/v1/models", "64:ff9b::7f00:1%en0"},
	}
	for _, tc := range vectors {
		if _, err := ValidateNodeURL(tc.rawURL); !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("ValidateNodeURL(%s) = %v, want ErrSSRFBlocked", tc.name, err)
		}
		if err := ValidateNodeIP(netip.MustParseAddr(tc.addr)); !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("ValidateNodeIP(%s) = %v, want ErrSSRFBlocked", tc.name, err)
		}
	}

	// Ordinary RFC1918, ULA, and loopback LAN pool nodes remain permitted.
	for _, lanURL := range []string{
		"http://192.168.1.50:8000/v1",
		"http://10.0.0.12:11434/v1",
		"http://[fd12:3456:789a::1]:8000/v1",
		"http://127.0.0.1:11434/v1",
		"http://[::1]:11434/v1",
	} {
		if _, err := ValidateNodeURL(lanURL); err != nil {
			t.Errorf("ValidateNodeURL(%q) unexpectedly blocked LAN node: %v", lanURL, err)
		}
	}
}

func TestValidateNodeURLBlocksTrailingDotIMDS(t *testing.T) {
	t.Parallel()

	for _, rawURL := range []string{
		"http://169.254.169.254.:80",
		"http://169.254.169.254..:80",
		"http://100.100.100.200.:80",
		"http://169.254.170.2.:80",
	} {
		if _, err := ValidateNodeURL(rawURL); !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("ValidateNodeURL(%q) = %v, want ErrSSRFBlocked", rawURL, err)
		}
	}
}

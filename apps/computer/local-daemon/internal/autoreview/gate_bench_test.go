package autoreview

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"sync"
	"testing"
	"time"
)

func BenchmarkAutoReviewCheckOutbound(b *testing.B) {
	gate := NewGate(GateOptions{StateDir: b.TempDir()})
	defer gate.Close()
	cfg := DefaultGateConfig()
	cfg.CircuitBreaker.MaxRequestsPerMinute = 1_000_000
	cfg.CircuitBreaker.MaxRequestsPerHour = 1_000_000
	if _, err := gate.UpdateConfig(cfg); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res := gate.CheckOutbound("https://api.example.com/v1/items", true)
		if !res.Allowed {
			b.Fatalf("unexpected block at %d", i)
		}
	}
}

func TestGateConcurrentUpdateConfigAndCheckOutboundNoLostUpdates(t *testing.T) {
	dir := t.TempDir()
	gate := NewGate(GateOptions{
		StateDir:        dir,
		PersistDebounce: 10 * time.Millisecond,
	})
	cfg := DefaultGateConfig()
	cfg.CircuitBreaker.MaxRequestsPerMinute = 10_000
	cfg.CircuitBreaker.MaxRequestsPerHour = 100_000
	if _, err := gate.UpdateConfig(cfg); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				gate.CheckOutbound(fmt.Sprintf("https://worker-%d.example.com/p/%d", worker, i), true)
			}
		}(w)
	}
	for i := 0; i < 10; i++ {
		cfg.LocalModel.TimeoutMs = 1500 + i*10
		if _, err := gate.UpdateConfig(cfg); err != nil {
			t.Fatalf("UpdateConfig %d: %v", i, err)
		}
	}
	rule, err := gate.UpsertRule(PersonalRule{
		ID:          "rule-persist-final",
		Label:       "Preserve final rule",
		Instruction: "Always require review before deleting production tables.",
		Action:      RuleAskFirst,
		Enabled:     true,
		Categories:  []string{"shell.*"},
	})
	if err != nil {
		t.Fatalf("UpsertRule: %v", err)
	}
	wg.Wait()
	gate.Close()

	reloaded := NewGate(GateOptions{StateDir: dir})
	defer reloaded.Close()
	status := reloaded.Status(context.Background())
	if status.Config.LocalModel.TimeoutMs != 1590 {
		t.Fatalf("persisted TimeoutMs = %d, want 1590 (lost update detected)", status.Config.LocalModel.TimeoutMs)
	}
	foundRule := false
	for _, r := range status.PersonalRules {
		if r.ID == rule.ID {
			foundRule = true
			break
		}
	}
	if !foundRule {
		t.Fatalf("persisted rule %q lost after concurrent outbound traffic", rule.ID)
	}
}

func TestSharedOllamaProbeClientBoundedGoroutines(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"models":[{"name":"qwen2.5:3b","size":1000}]}`))
	}))
	defer srv.Close()

	client := getSharedOllamaProbeClient()
	// Warm the single shared connection pool once before sampling baseline.
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()

	baseGoroutines := runtime.NumGoroutine()
	for i := 0; i < 50; i++ {
		r, err := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
	}
	afterGoroutines := runtime.NumGoroutine()
	if afterGoroutines-baseGoroutines > 8 {
		t.Fatalf("shared loopback client leaked goroutines: before=%d after=%d", baseGoroutines, afterGoroutines)
	}
}

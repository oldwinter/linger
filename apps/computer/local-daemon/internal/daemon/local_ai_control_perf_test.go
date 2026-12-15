package daemon

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	ar "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/autoreview"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestLocalAiControllerCachesOllamaProbeWithinTTL(t *testing.T) {
	ctrl := NewLocalAiController("comp-cache")
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	ctrl.mu.Lock()
	ctrl.now = func() time.Time { return now }
	var calls atomic.Int32
	ctrl.ollamaProbeFn = func(context.Context) (ar.LoopbackModelTarget, bool) {
		calls.Add(1)
		return ar.LoopbackModelTarget{
			Provider: "ollama",
			BaseURL:  "http://127.0.0.1:11434",
			ModelID:  "qwen2.5:3b",
			Format:   "ollama",
		}, true
	}
	ctrl.mu.Unlock()

	for i := 0; i < 5; i++ {
		target, ok := ctrl.resolveLocalAutoReviewModel(context.Background(), ar.LocalModelConfig{})
		if !ok || target.ModelID != "qwen2.5:3b" {
			t.Fatalf("call %d got (%+v, %v)", i, target, ok)
		}
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("ollama probe calls within TTL = %d, want 1", got)
	}

	now = now.Add(ollamaProbeCacheTTL + time.Second)
	target, ok := ctrl.resolveLocalAutoReviewModel(context.Background(), ar.LocalModelConfig{})
	if !ok || target.ModelID != "qwen2.5:3b" {
		t.Fatalf("post-TTL got (%+v, %v)", target, ok)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("ollama probe calls after TTL = %d, want 2", got)
	}
}

type barrierTelemetryProvider struct {
	telemetryReady  chan struct{}
	foregroundReady chan struct{}
}

func (p *barrierTelemetryProvider) Sample(ctx context.Context) (wire.SystemTelemetrySnapshot, error) {
	close(p.telemetryReady)
	select {
	case <-p.foregroundReady:
	case <-ctx.Done():
		return wire.SystemTelemetrySnapshot{}, ctx.Err()
	}
	return wire.SystemTelemetrySnapshot{
		Hardware: wire.SystemTelemetryHardware{Hostname: "mac-studio"},
	}, nil
}

func TestRefreshComputeMeshOnceOverlapsTelemetryAndForegroundProbe(t *testing.T) {
	ctrl := NewLocalAiController("comp-overlap")
	telemetryReady := make(chan struct{})
	foregroundReady := make(chan struct{})

	ctrl.mu.Lock()
	ctrl.systemTelemetry = &barrierTelemetryProvider{
		telemetryReady:  telemetryReady,
		foregroundReady: foregroundReady,
	}
	ctrl.foregroundProbe = func(ctx context.Context) computemesh.ForegroundContext {
		close(foregroundReady)
		select {
		case <-telemetryReady:
		case <-ctx.Done():
			return computemesh.ForegroundContext{}
		}
		return computemesh.ForegroundContext{ProcessName: "Safari"}
	}
	ctrl.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	peer, _ := ctrl.RefreshComputeMeshOnce(ctx)
	if peer.DisplayName != "mac-studio" {
		t.Fatalf("DisplayName = %q, want mac-studio (barrier proves concurrent execution)", peer.DisplayName)
	}
}

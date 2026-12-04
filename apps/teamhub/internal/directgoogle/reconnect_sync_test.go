package directgoogle

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestSupportsDaemonVersion(t *testing.T) {
	t.Parallel()
	cases := []struct {
		version string
		want    bool
	}{
		{"0.76.0", true},
		{"0.76.1", true},
		{"0.77.0", true},
		{"1.0.0", true},
		{"dev", true},
		{" dev ", true},
		{"0.75.9", false},
		{"0.75.0", false},
		{"0.74.0", false},
		{"0.0.1", false},
		{"", false},
		{"v0.76.0", false},
		{"0.76.0-beta.1", false},
		{"not-a-version", false},
	}
	for _, tc := range cases {
		if got := SupportsDaemonVersion(tc.version); got != tc.want {
			t.Errorf("SupportsDaemonVersion(%q) = %t, want %t", tc.version, got, tc.want)
		}
	}
}

func TestReconnectSyncerProbesSupportedVersionAndPersistsHealth(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 22, 15, 0, 0, time.UTC)
	exp := fixedNow.Add(55 * time.Minute)
	svc, _, _ := seedDirectGoogleService(t, fixedNow)

	resolver := &stubComputerResolver{
		target: ComputerTarget{TenantID: "tenant_1", OwnerActorID: "actor_1", ComputerID: "comp_1"},
	}
	transport := &recordingTransport{
		handler: func(req RPCRequest) (RPCResponse, error) {
			if req.Action != ActionStatus {
				t.Errorf("expected read-only status probe action, got %q", req.Action)
			}
			return RPCResponse{
				Action: ActionStatus,
				Result: map[string]any{"connected": true},
				TokenHealth: &TokenHealthSnapshot{
					Configured:      true,
					Connected:       true,
					TokenHealthy:    true,
					HasRefreshToken: true,
					AccountEmail:    "synced@example.test",
					TokenExpiresAt:  &exp,
					ObservedAt:      &fixedNow,
				},
			}, nil
		},
	}
	bridge := NewRPCBridge(svc, resolver, transport, slog.New(slog.DiscardHandler))

	syncer := NewReconnectSyncer(
		ctx,
		bridge.ProbeTokenHealth,
		slog.New(slog.DiscardHandler),
		WithReconnectSettleDelay(0),
		WithReconnectProbeTimeout(2*time.Second),
		WithReconnectClock(func() time.Time { return fixedNow }),
	)
	defer syncer.Close()

	// Daemon < 0.76.0 must be skipped without probing.
	if scheduled := syncer.Trigger(ReconnectSyncRequest{
		TenantID:      "tenant_1",
		AccountID:     "acct_1",
		ComputerID:    "comp_1",
		DaemonVersion: "0.75.9",
	}); scheduled {
		t.Fatal("expected daemon 0.75.9 to be skipped")
	}
	if transport.count() != 0 {
		t.Fatalf("expected 0 probes for older daemon, got %d", transport.count())
	}

	// Daemon >= 0.76.0 schedules async read-only health probe and persists observed status.
	if scheduled := syncer.Trigger(ReconnectSyncRequest{
		TenantID:      "tenant_1",
		AccountID:     "acct_1",
		ComputerID:    "comp_1",
		DaemonVersion: "0.76.0",
	}); !scheduled {
		t.Fatal("expected daemon 0.76.0 reconnect probe to be scheduled")
	}
	syncer.Wait()

	if transport.count() != 1 {
		t.Fatalf("expected 1 health probe call, got %d", transport.count())
	}
	view, err := svc.GetConfig(ctx, "tenant_1", "acct_1")
	if err != nil {
		t.Fatalf("GetConfig: %v", err)
	}
	if !view.Connected || !view.TokenHealthy || view.AccountEmail == nil || *view.AccountEmail != "synced@example.test" {
		t.Fatalf("expected synced healthy config, got %+v", view)
	}
	if view.TokenExpiresAt == nil || !view.TokenExpiresAt.Equal(exp) {
		t.Fatalf("expected synced expiry %v, got %v", exp, view.TokenExpiresAt)
	}
	if !view.ClientSecretConfigured {
		t.Fatal("reconnect health sync must preserve sealed client secret")
	}
}

func TestReconnectSyncerDegradesSafelyWhenOfflineUnsupportedOrRevoked(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 22, 20, 0, 0, time.UTC)
	svc, _, _ := seedDirectGoogleService(t, fixedNow)

	// 1. Offline host degrades cleanly without crash.
	offlineBridge := NewRPCBridge(svc, &stubComputerResolver{err: ErrHostOffline}, &recordingTransport{}, slog.New(slog.DiscardHandler))
	offlineSyncer := NewReconnectSyncer(
		ctx,
		offlineBridge.ProbeTokenHealth,
		slog.New(slog.DiscardHandler),
		WithReconnectSettleDelay(0),
		WithReconnectCooldowns(time.Minute, 0),
	)
	if !offlineSyncer.Trigger(ReconnectSyncRequest{
		TenantID: "tenant_1", AccountID: "acct_1", ComputerID: "comp_offline", DaemonVersion: "0.76.2",
	}) {
		t.Fatal("expected probe trigger")
	}
	offlineSyncer.Wait()
	offlineSyncer.Close()

	// 2. Unsupported daemon error degrades cleanly.
	unsupportedSyncer := NewReconnectSyncer(
		ctx,
		func(context.Context, string, string, string) (TokenHealthSnapshot, error) {
			return TokenHealthSnapshot{}, ErrDaemonUnsupported
		},
		slog.New(slog.DiscardHandler),
		WithReconnectSettleDelay(0),
	)
	if !unsupportedSyncer.Trigger(ReconnectSyncRequest{
		TenantID: "tenant_1", AccountID: "acct_1", ComputerID: "comp_old", DaemonVersion: "dev",
	}) {
		t.Fatal("expected dev version to trigger probe")
	}
	unsupportedSyncer.Wait()
	unsupportedSyncer.Close()

	// 3. Revoked token during reconnect probe still persists expired status safely.
	revokedTransport := &recordingTransport{
		handler: func(RPCRequest) (RPCResponse, error) {
			return RPCResponse{}, &RPCError{
				Code:     "GOOGLE_DIRECT_TOKEN_REVOKED",
				Message:  "refresh token revoked",
				Sentinel: ErrTokenRevoked,
				TokenHealth: &TokenHealthSnapshot{
					Configured:   true,
					Connected:    true,
					TokenHealthy: false,
					NeedsReauth:  true,
					LastError:    "refresh token revoked",
					ObservedAt:   &fixedNow,
				},
			}
		},
	}
	revokedBridge := NewRPCBridge(
		svc,
		&stubComputerResolver{target: ComputerTarget{TenantID: "tenant_1", OwnerActorID: "actor_1", ComputerID: "comp_1"}},
		revokedTransport,
		slog.New(slog.DiscardHandler),
	)
	revokedSyncer := NewReconnectSyncer(
		ctx,
		revokedBridge.ProbeTokenHealth,
		slog.New(slog.DiscardHandler),
		WithReconnectSettleDelay(0),
	)
	if !revokedSyncer.Trigger(ReconnectSyncRequest{
		TenantID: "tenant_1", AccountID: "acct_1", ComputerID: "comp_1", DaemonVersion: "0.76.0",
	}) {
		t.Fatal("expected revoked probe trigger")
	}
	revokedSyncer.Wait()
	revokedSyncer.Close()

	view, err := svc.GetConfig(ctx, "tenant_1", "acct_1")
	if err != nil {
		t.Fatalf("GetConfig: %v", err)
	}
	if view.Status != httpapi.GoogleDirectOAuthStatusExpired || view.TokenHealthy {
		t.Fatalf("expected expired status persisted on revoked reconnect probe, got %+v", view)
	}
}

func TestReconnectSyncerDeduplicatesRespectsCooldownAndCancelsOnCloseUnderRace(t *testing.T) {
	t.Parallel()

	var currentTimeMu sync.Mutex
	currentTime := time.Date(2026, 12, 4, 22, 30, 0, 0, time.UTC)
	nowFn := func() time.Time {
		currentTimeMu.Lock()
		defer currentTimeMu.Unlock()
		return currentTime
	}
	advance := func(d time.Duration) {
		currentTimeMu.Lock()
		currentTime = currentTime.Add(d)
		currentTimeMu.Unlock()
	}

	probeStarted := make(chan struct{}, 4)
	releaseProbe := make(chan struct{})
	var probeCalls atomic.Int32

	syncer := NewReconnectSyncer(
		context.Background(),
		func(ctx context.Context, _, _, _ string) (TokenHealthSnapshot, error) {
			probeCalls.Add(1)
			select {
			case probeStarted <- struct{}{}:
			default:
			}
			select {
			case <-releaseProbe:
				return TokenHealthSnapshot{Configured: true, Connected: true, TokenHealthy: true}, nil
			case <-ctx.Done():
				return TokenHealthSnapshot{}, ctx.Err()
			}
		},
		slog.New(slog.DiscardHandler),
		WithReconnectSettleDelay(0),
		WithReconnectProbeTimeout(2*time.Second),
		WithReconnectCooldowns(2*time.Minute, 15*time.Second),
		WithReconnectClock(nowFn),
	)

	// Fire 20 concurrent triggers for the same Computer; only 1 probe must execute.
	var triggerWG sync.WaitGroup
	var scheduledCount atomic.Int32
	for i := 0; i < 20; i++ {
		triggerWG.Add(1)
		go func() {
			defer triggerWG.Done()
			if syncer.Trigger(ReconnectSyncRequest{
				TenantID: "tenant_1", AccountID: "acct_1", ComputerID: "comp_1", DaemonVersion: "0.76.0",
			}) {
				scheduledCount.Add(1)
			}
		}()
	}
	<-probeStarted
	triggerWG.Wait()
	close(releaseProbe)
	syncer.Wait()

	if scheduledCount.Load() != 1 || probeCalls.Load() != 1 {
		t.Fatalf("expected deduplication to 1 probe, got scheduled=%d calls=%d", scheduledCount.Load(), probeCalls.Load())
	}

	// Within cooldown window, non-forced trigger is suppressed.
	if syncer.Trigger(ReconnectSyncRequest{
		TenantID: "tenant_1", AccountID: "acct_1", ComputerID: "comp_1", DaemonVersion: "0.76.0",
	}) {
		t.Fatal("expected trigger within cooldown window to be skipped")
	}

	// After cooldown elapses, probe runs again.
	advance(3 * time.Minute)
	if !syncer.Trigger(ReconnectSyncRequest{
		TenantID: "tenant_1", AccountID: "acct_1", ComputerID: "comp_1", DaemonVersion: "0.76.0",
	}) {
		t.Fatal("expected trigger after cooldown to be scheduled")
	}
	syncer.Wait()
	if probeCalls.Load() != 2 {
		t.Fatalf("expected 2 total probes after cooldown, got %d", probeCalls.Load())
	}

	// Close must cancel a blocked probe cleanly with zero goroutine leaks.
	blockedStarted := make(chan struct{})
	var canceled atomic.Bool
	closingSyncer := NewReconnectSyncer(
		context.Background(),
		func(ctx context.Context, _, _, _ string) (TokenHealthSnapshot, error) {
			close(blockedStarted)
			<-ctx.Done()
			if errors.Is(ctx.Err(), context.Canceled) {
				canceled.Store(true)
			}
			return TokenHealthSnapshot{}, ctx.Err()
		},
		slog.New(slog.DiscardHandler),
		WithReconnectSettleDelay(0),
		WithReconnectProbeTimeout(30*time.Second),
	)
	if !closingSyncer.Trigger(ReconnectSyncRequest{
		TenantID: "tenant_1", AccountID: "acct_1", ComputerID: "comp_block", DaemonVersion: "0.76.0",
	}) {
		t.Fatal("expected blocked probe to start")
	}
	<-blockedStarted
	closingSyncer.Close()
	if !canceled.Load() {
		t.Fatal("expected Close() to cancel in-flight probe context")
	}
	if closingSyncer.Trigger(ReconnectSyncRequest{
		TenantID: "tenant_1", AccountID: "acct_1", ComputerID: "comp_after_close", DaemonVersion: "0.76.0",
	}) {
		t.Fatal("closed syncer must reject new triggers")
	}
}

func TestReconnectSyncerPrunesExpiredCooldownEntries(t *testing.T) {
	t.Parallel()
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 4, 23, 45, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	syncer := NewReconnectSyncer(
		context.Background(),
		func(_ context.Context, _, _, _ string) (TokenHealthSnapshot, error) {
			return TokenHealthSnapshot{Configured: true, Connected: true, TokenHealthy: true}, nil
		},
		slog.New(slog.DiscardHandler),
		WithReconnectSettleDelay(0),
		WithReconnectCooldowns(time.Minute, 15*time.Second),
		WithReconnectClock(getNow),
	)
	t.Cleanup(syncer.Close)

	for _, id := range []string{"comp_a", "comp_b", "comp_c"} {
		if !syncer.Trigger(ReconnectSyncRequest{
			TenantID: "tenant_1", AccountID: "acct_1", ComputerID: id, DaemonVersion: "0.76.0",
		}) {
			t.Fatalf("expected trigger for %s", id)
		}
	}
	syncer.Wait()

	advance(2 * time.Minute)
	if !syncer.Trigger(ReconnectSyncRequest{
		TenantID: "tenant_1", AccountID: "acct_1", ComputerID: "comp_fresh", DaemonVersion: "0.76.0",
	}) {
		t.Fatal("expected trigger for comp_fresh")
	}
	syncer.Wait()

	syncer.mu.Lock()
	remaining := len(syncer.lastRun)
	syncer.mu.Unlock()
	if remaining != 1 {
		t.Fatalf("expired lastRun entries were not pruned: remaining=%d, want 1", remaining)
	}
}

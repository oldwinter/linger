package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type lockedTestStream struct {
	mu     sync.Mutex
	events []protocol.Event
}

func (s *lockedTestStream) Send(_ context.Context, event protocol.Event) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, event)
	return nil
}

func (s *lockedTestStream) Receive(ctx context.Context) (protocol.Command, error) {
	<-ctx.Done()
	return protocol.Command{}, ctx.Err()
}

func (s *lockedTestStream) Close() error { return nil }

func (s *lockedTestStream) snapshot() []protocol.Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]protocol.Event, len(s.events))
	copy(out, s.events)
	return out
}

func TestHandleSubscriptionPoolSyncCommandOwnershipExpiryAndReconcile(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	homeDir := filepath.Join(root, "claude-work")
	if err := os.MkdirAll(homeDir, 0o700); err != nil {
		t.Fatalf("mkdir homeDir: %v", err)
	}
	credPath := filepath.Join(homeDir, "token.json")
	if err := os.WriteFile(credPath, []byte(`{"token":"untouched"}`), 0o600); err != nil {
		t.Fatalf("write credPath: %v", err)
	}

	storePath := filepath.Join(root, provider.SubscriptionAccountsFilename)
	pool, err := provider.NewSubscriptionPool(storePath, nil)
	if err != nil {
		t.Fatalf("NewSubscriptionPool: %v", err)
	}

	d := &Daemon{
		computerID:       "comp-1",
		protocolVersion:  protocol.Version,
		owners:           []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}},
		subscriptionPool: pool,
	}
	stream := &lockedTestStream{}

	sendSync := func(frame wire.CapabilitySubscriptionPoolSync) protocol.Event {
		t.Helper()
		payload, err := json.Marshal(frame)
		if err != nil {
			t.Fatalf("marshal frame: %v", err)
		}
		before := len(stream.snapshot())
		if err := d.handleSubscriptionPoolSyncCommand(context.Background(), stream, protocol.Command{
			Type:            protocol.CommandCapabilitySubscriptionPoolSync,
			ProtocolVersion: protocol.Version,
			CommandID:       frame.CommandID,
			RunnerID:        frame.RunnerID,
			ConnectionEpoch: frame.ConnectionEpoch,
			Payload:         payload,
		}); err != nil {
			t.Fatalf("handleSubscriptionPoolSyncCommand(%s): %v", frame.CommandID, err)
		}
		events := stream.snapshot()
		if len(events) != before+1 {
			t.Fatalf("expected 1 response event for %s, got %d", frame.CommandID, len(events)-before)
		}
		return events[len(events)-1]
	}

	validExpiry := time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano)

	// 1. Happy path sync writes subscription-accounts.json atomically without touching host credentials.
	ev := sendSync(wire.CapabilitySubscriptionPoolSync{
		ProtocolVersion: wire.ProtocolVersion,
		CommandID:       "cmd-sync-1",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "actor-1",
		ConnectionEpoch: 2,
		ExpiresAt:       validExpiry,
		Type:            wire.TypeExecute,
		Kind:            wire.KindSubscriptionPoolSync,
		Profiles: []wire.SubscriptionProfileConfig{
			{ID: "sub-1", Runtime: "claude", Label: "Work Pro", HomeDir: homeDir, Priority: 1, Enabled: true},
		},
	})
	if ev.Type != protocol.EventCapabilitySubscriptionPoolSyncSucceeded {
		t.Fatalf("expected succeeded event, got %s (%s)", ev.Type, string(ev.Payload))
	}
	var succeeded wire.CapabilitySubscriptionPoolSyncSucceeded
	if err := json.Unmarshal(ev.Payload, &succeeded); err != nil {
		t.Fatalf("unmarshal succeeded: %v", err)
	}
	if len(succeeded.Profiles) != 1 || succeeded.Profiles[0].ID != "sub-1" || succeeded.Profiles[0].Status != "ready" {
		t.Fatalf("unexpected reconciled runtime states: %+v", succeeded.Profiles)
	}
	if _, err := os.Stat(storePath); err != nil {
		t.Fatalf("expected subscription-accounts.json persisted: %v", err)
	}
	credBytes, err := os.ReadFile(credPath)
	if err != nil || string(credBytes) != `{"token":"untouched"}` {
		t.Fatalf("expected host credential file untouched, got err=%v bytes=%q", err, string(credBytes))
	}

	// 2. Wrong owner rejected with SUBSCRIPTION_POOL_SYNC_FORBIDDEN without modifying pool.
	forbidden := sendSync(wire.CapabilitySubscriptionPoolSync{
		ProtocolVersion: wire.ProtocolVersion,
		CommandID:       "cmd-sync-forbidden-owner",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "intruder",
		ConnectionEpoch: 2,
		ExpiresAt:       validExpiry,
		Type:            wire.TypeExecute,
		Kind:            wire.KindSubscriptionPoolSync,
		Profiles:        []wire.SubscriptionProfileConfig{},
	})
	if forbidden.Type != protocol.EventCapabilitySubscriptionPoolSyncFailed {
		t.Fatalf("expected failed event for wrong owner, got %s", forbidden.Type)
	}
	var failed wire.CapabilitySubscriptionPoolSyncFailed
	if err := json.Unmarshal(forbidden.Payload, &failed); err != nil {
		t.Fatalf("unmarshal failed: %v", err)
	}
	if failed.Error.Code != "SUBSCRIPTION_POOL_SYNC_FORBIDDEN" {
		t.Fatalf("expected SUBSCRIPTION_POOL_SYNC_FORBIDDEN, got %s", failed.Error.Code)
	}
	if len(pool.List("")) != 1 {
		t.Fatalf("expected forbidden sync not to wipe pool, got %d profiles", len(pool.List("")))
	}

	// 3. Wrong runner_id or wrong tenant_id rejected.
	wrongRunner := sendSync(wire.CapabilitySubscriptionPoolSync{
		ProtocolVersion: wire.ProtocolVersion,
		CommandID:       "cmd-sync-wrong-runner",
		RunnerID:        "comp-other",
		TenantID:        "tenant-1",
		OwnerActorID:    "actor-1",
		ConnectionEpoch: 2,
		ExpiresAt:       validExpiry,
		Type:            wire.TypeExecute,
		Kind:            wire.KindSubscriptionPoolSync,
		Profiles:        []wire.SubscriptionProfileConfig{},
	})
	if wrongRunner.Type != protocol.EventCapabilitySubscriptionPoolSyncFailed {
		t.Fatalf("expected failed event for wrong runner, got %s", wrongRunner.Type)
	}

	// 4. Expired command rejected with SUBSCRIPTION_POOL_SYNC_EXPIRED.
	expired := sendSync(wire.CapabilitySubscriptionPoolSync{
		ProtocolVersion: wire.ProtocolVersion,
		CommandID:       "cmd-sync-expired",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "actor-1",
		ConnectionEpoch: 2,
		ExpiresAt:       time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindSubscriptionPoolSync,
		Profiles:        []wire.SubscriptionProfileConfig{},
	})
	if expired.Type != protocol.EventCapabilitySubscriptionPoolSyncFailed {
		t.Fatalf("expected failed event for expired command, got %s", expired.Type)
	}
	var expiredFrame wire.CapabilitySubscriptionPoolSyncFailed
	if err := json.Unmarshal(expired.Payload, &expiredFrame); err != nil {
		t.Fatalf("unmarshal expired: %v", err)
	}
	if expiredFrame.Error.Code != "SUBSCRIPTION_POOL_SYNC_EXPIRED" || !expiredFrame.Error.Retryable {
		t.Fatalf("unexpected expired error: %+v", expiredFrame.Error)
	}
}

func TestSubscriptionPoolTelemetryPublishingAndFeatureGate(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 4, 19, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	pool, err := provider.NewSubscriptionPool(filepath.Join(t.TempDir(), provider.SubscriptionAccountsFilename), clock)
	if err != nil {
		t.Fatalf("NewSubscriptionPool: %v", err)
	}
	if _, err := pool.ReconcileConfig([]provider.SubscriptionProfileConfig{
		{ID: "sub-1", Runtime: "claude", Label: "Primary", Priority: 1, Enabled: true},
	}, nil); err != nil {
		t.Fatalf("ReconcileConfig: %v", err)
	}

	stream := &lockedTestStream{}
	d := &Daemon{
		computerID:       "comp-1",
		protocolVersion:  protocol.Version,
		owners:           []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}},
		subscriptionPool: pool,
	}
	pool.SetOnChange(func(snapshot []provider.SubscriptionProfile) {
		d.PublishSubscriptionPool(snapshot)
	})

	// Rolling upgrade fallback: when subscription_pool_sync feature is NOT enabled,
	// mutations must NOT emit runner.subscription_pool frames.
	d.setSubscriptionPoolStream(stream, false)
	if _, _, err := pool.MarkRateLimited("sub-1", now.Add(time.Hour), "quota reached"); err != nil {
		t.Fatalf("MarkRateLimited gated: %v", err)
	}
	if got := len(stream.snapshot()); got != 0 {
		t.Fatalf("expected 0 events when feature gate disabled, got %d", got)
	}

	// Enabling subscription_pool_sync publishes initial snapshot and subsequent transitions
	// with strictly increasing revisions.
	d.subscriptionPoolSync.Store(true)
	d.setSubscriptionPoolStream(stream, true)
	d.publishInitialSubscriptionPoolSnapshot()

	if _, err := pool.RecordUsageDelta("sub-1", provider.SubscriptionUsageDelta{InputTokens: 250, OutputTokens: 100, Requests: 1}); err != nil {
		t.Fatalf("RecordUsageDelta: %v", err)
	}
	now = now.Add(2 * time.Hour)
	d.sweepSubscriptionPoolCooldowns()

	events := stream.snapshot()
	if len(events) != 3 {
		t.Fatalf("expected 3 runner.subscription_pool events (initial, usage, recovery), got %d", len(events))
	}
	var lastRev uint64
	for i, ev := range events {
		if ev.Type != protocol.EventSubscriptionPool {
			t.Fatalf("event[%d] type = %s, want %s", i, ev.Type, protocol.EventSubscriptionPool)
		}
		var frame wire.RunnerSubscriptionPool
		if err := json.Unmarshal(ev.Payload, &frame); err != nil {
			t.Fatalf("unmarshal event[%d]: %v", i, err)
		}
		if frame.Revision <= lastRev {
			t.Fatalf("expected strictly increasing revision, got %d after %d", frame.Revision, lastRev)
		}
		lastRev = frame.Revision
		if i == 0 && frame.Profiles[0].Status != "rate_limited" {
			t.Fatalf("event[0] expected rate_limited, got %+v", frame.Profiles[0])
		}
		if i == 1 && (frame.Profiles[0].Usage.InputTokens != 250 || frame.Profiles[0].Usage.Requests != 1) {
			t.Fatalf("event[1] expected usage tokens=250 requests=1, got %+v", frame.Profiles[0].Usage)
		}
		if i == 2 && (frame.Profiles[0].Status != "ready" || frame.Profiles[0].CooldownUntil != "") {
			t.Fatalf("event[2] expected auto-recovered ready profile, got %+v", frame.Profiles[0])
		}
	}
}

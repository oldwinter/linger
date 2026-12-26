package activitysummary

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type memoryStore struct {
	mu          sync.Mutex
	rows        map[string]StoredSummary
	notifyCount int
	notifyCh    chan string
}

func newMemoryStore() *memoryStore {
	return &memoryStore{
		rows:     make(map[string]StoredSummary),
		notifyCh: make(chan string, 64),
	}
}

func (m *memoryStore) GetByKeys(_ context.Context, tenantID, roomID string, keys []string) (map[string]Summary, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]Summary)
	for _, k := range keys {
		if row, ok := m.rows[scopedKey(tenantID, roomID, k)]; ok {
			out[k] = row.Summary
		}
	}
	return out, nil
}

func (m *memoryStore) GetByKey(_ context.Context, tenantID, roomID, segmentKey string) (Summary, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	row, ok := m.rows[scopedKey(tenantID, roomID, segmentKey)]
	return row.Summary, ok, nil
}

func (m *memoryStore) UpsertAndNotify(_ context.Context, row StoredSummary) error {
	m.mu.Lock()
	m.rows[scopedKey(row.TenantID, row.RoomID, row.SegmentKey)] = row
	m.notifyCount++
	m.mu.Unlock()
	select {
	case m.notifyCh <- row.SegmentKey:
	default:
	}
	return nil
}

type fakeGenerator struct {
	fn func(ctx context.Context, req GenerateRequest) (Summary, error)
}

func (g fakeGenerator) Generate(ctx context.Context, req GenerateRequest) (Summary, error) {
	return g.fn(ctx, req)
}

func sampleItems(n int) []BatchItem {
	items := make([]BatchItem, 0, n)
	for i := range n {
		id := fmt.Sprintf("entry-%02d", i)
		key := SegmentKey("linger", []string{id, id + "-b"})
		items = append(items, BatchItem{
			SegmentKey: key,
			Entries: []Entry{
				{ID: id, Kind: "agent_progress", Actor: "Scout", Subject: "Inspect login timeout config"},
				{ID: id + "-b", Kind: "background_task", Actor: "Builder", Subject: "Update timeout tests", Status: "completed"},
			},
		})
	}
	return items
}

func TestServiceNonBlockingTailFirstCacheAndRealtimeNotify(t *testing.T) {
	st := newMemoryStore()
	var calls atomic.Int32
	orderMu := sync.Mutex{}
	var order []string
	gen := fakeGenerator{fn: func(_ context.Context, req GenerateRequest) (Summary, error) {
		calls.Add(1)
		orderMu.Lock()
		order = append(order, req.SegmentKey)
		orderMu.Unlock()
		return Summary{
			Zh:    "\u6838\u67e5\u767b\u5f55\u8d85\u65f6\u5e76\u66f4\u65b0\u6d4b\u8bd5\u914d\u7f6e",
			En:    "Checked login timeout and updated test config",
			Model: "local/qwen-fast",
		}, nil
	}}

	svc := New(Options{
		Store:       st,
		Generator:   gen,
		Concurrency: 1,
	})
	defer svc.Close()

	items := sampleItems(15)
	// Batch caps new enqueues to MaxPerBatch (12) and enqueues newest-first.
	res, err := svc.Batch(context.Background(), BatchInput{
		TenantID:     "t1",
		RoomID:       "r1",
		OwnerActorID: "u1",
		Items:        items,
	})
	if err != nil {
		t.Fatalf("Batch failed: %v", err)
	}
	if len(res.Summaries) != 0 {
		t.Fatalf("expected 0 initial summaries, got %d", len(res.Summaries))
	}
	if len(res.Pending) != MaxPerBatch {
		t.Fatalf("expected %d pending items, got %d", MaxPerBatch, len(res.Pending))
	}

	// Wait for all 12 jobs to persist and notify.
	for range MaxPerBatch {
		select {
		case <-st.notifyCh:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for summaries to finish")
		}
	}

	orderMu.Lock()
	firstProcessed := order[0]
	orderMu.Unlock()
	if firstProcessed != items[len(items)-1].SegmentKey {
		t.Fatalf("expected tail-first execution (%s), got %s", items[len(items)-1].SegmentKey, firstProcessed)
	}

	// Subsequent batch for the same newest 12 items hits cache with 0 new model calls.
	beforeCalls := calls.Load()
	res2, err := svc.Batch(context.Background(), BatchInput{
		TenantID:     "t1",
		RoomID:       "r1",
		OwnerActorID: "u1",
		Items:        items[3:],
	})
	if err != nil {
		t.Fatalf("second Batch failed: %v", err)
	}
	if len(res2.Summaries) != MaxPerBatch || len(res2.Pending) != 0 {
		t.Fatalf("expected %d cached and 0 pending, got summaries=%d pending=%d", MaxPerBatch, len(res2.Summaries), len(res2.Pending))
	}
	if calls.Load() != beforeCalls {
		t.Fatalf("expected 0 extra model calls on cache hit, got %d", calls.Load()-beforeCalls)
	}

	// Cross-room / cross-tenant isolation: another room must not see r1's cache.
	otherRoom, err := svc.Batch(context.Background(), BatchInput{
		TenantID:     "t1",
		RoomID:       "r2",
		OwnerActorID: "u1",
		ReadOnly:     true,
		Items:        items[3:],
	})
	if err != nil {
		t.Fatalf("otherRoom Batch failed: %v", err)
	}
	if len(otherRoom.Summaries) != 0 {
		t.Fatalf("cross-room cache leak: got %d summaries", len(otherRoom.Summaries))
	}
}

func TestServiceFailCooldownCircuitBreakerAndInvalidOutputIsolation(t *testing.T) {
	st := newMemoryStore()
	nowMu := sync.Mutex{}
	currentTime := time.Date(2026, 12, 26, 1, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return currentTime
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		currentTime = currentTime.Add(d)
		nowMu.Unlock()
	}

	mode := atomic.Int32{} // 0 = invalid/generic, 1 = provider error, 2 = success
	var calls atomic.Int32
	doneCh := make(chan struct{}, 32)
	gen := fakeGenerator{fn: func(_ context.Context, _ GenerateRequest) (Summary, error) {
		calls.Add(1)
		defer func() {
			select {
			case doneCh <- struct{}{}:
			default:
			}
		}()
		switch mode.Load() {
		case 0:
			return Summary{Zh: "\u5de5\u5177\u8c03\u7528", En: "Ran tools"}, nil
		case 1:
			return Summary{}, errors.New("upstream 503")
		default:
			return Summary{Zh: "\u4fee\u590d\u8d85\u65f6\u91cd\u8bd5\u903b\u8f91", En: "Fixed timeout retry logic"}, nil
		}
	}}

	svc := New(Options{
		Store:            st,
		Generator:        gen,
		Now:              nowFn,
		Concurrency:      1,
		FailCooldown:     10 * time.Minute,
		BreakerThreshold: 3,
		BreakerPause:     5 * time.Minute,
	})
	defer svc.Close()

	// 1) Four generic/invalid outputs must NOT trip the 3-failure provider breaker.
	genericItems := sampleItems(4)
	for _, it := range genericItems {
		res, err := svc.Batch(context.Background(), BatchInput{TenantID: "t1", RoomID: "r1", OwnerActorID: "u1", Items: []BatchItem{it}})
		if err != nil || len(res.Pending) != 1 {
			t.Fatalf("expected item %s enqueued: res=%+v err=%v", it.SegmentKey, res, err)
		}
		<-doneCh
	}
	// Per-key cooldown: retrying item 0 within 10m must not re-enqueue.
	retryRes, err := svc.Batch(context.Background(), BatchInput{TenantID: "t1", RoomID: "r1", OwnerActorID: "u1", Items: genericItems[:1]})
	if err != nil || len(retryRes.Pending) != 0 {
		t.Fatalf("expected failed key to respect 10m cooldown, got pending=%v err=%v", retryRes.Pending, err)
	}

	// 2) Three consecutive provider errors MUST trip the 5m global breaker.
	mode.Store(1)
	failItems := sampleItems(8)[4:8]
	for i := range 3 {
		res, err := svc.Batch(context.Background(), BatchInput{TenantID: "t1", RoomID: "r1", OwnerActorID: "u1", Items: []BatchItem{failItems[i]}})
		if err != nil || len(res.Pending) != 1 {
			t.Fatalf("provider failure item %d should enqueue: res=%+v err=%v", i, res, err)
		}
		<-doneCh
	}
	// Give worker a tiny moment to complete post-defer breaker recording.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		svc.mu.Lock()
		open := !svc.breakerUntil.IsZero()
		svc.mu.Unlock()
		if open {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	callsBeforeOpen := calls.Load()
	blockedRes, err := svc.Batch(context.Background(), BatchInput{TenantID: "t1", RoomID: "r1", OwnerActorID: "u1", Items: []BatchItem{failItems[3]}})
	if err != nil || len(blockedRes.Pending) != 0 {
		t.Fatalf("expected circuit breaker to block new enqueues, got pending=%v err=%v", blockedRes.Pending, err)
	}
	if calls.Load() != callsBeforeOpen {
		t.Fatalf("expected 0 calls while breaker is open")
	}

	// 3) Advance past 5m breaker pause: fresh item succeeds.
	advance(5*time.Minute + time.Second)
	mode.Store(2)
	okRes, err := svc.Batch(context.Background(), BatchInput{TenantID: "t1", RoomID: "r1", OwnerActorID: "u1", Items: []BatchItem{failItems[3]}})
	if err != nil || len(okRes.Pending) != 1 {
		t.Fatalf("expected breaker to close after 5m, got pending=%v err=%v", okRes.Pending, err)
	}
	select {
	case <-st.notifyCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for recovered summary")
	}
}

func TestServiceQueueBoundedAndAirgapSilentDegradation(t *testing.T) {
	st := newMemoryStore()
	var calls atomic.Int32
	gen := fakeGenerator{fn: func(_ context.Context, _ GenerateRequest) (Summary, error) {
		calls.Add(1)
		return Summary{Zh: "\u5b8c\u6210\u914d\u7f6e\u68c0\u67e5", En: "Completed config check"}, nil
	}}

	// Airgap enabled with NO loaded local model: 0 pending, 0 generator calls, no error.
	airgapSvc := New(Options{
		Store:               st,
		Generator:           gen,
		AirgapEnabled:       func() bool { return true },
		HasLoadedLocalModel: func(context.Context, string, string) bool { return false },
	})
	defer airgapSvc.Close()

	res, err := airgapSvc.Batch(context.Background(), BatchInput{
		TenantID:     "t1",
		RoomID:       "r1",
		OwnerActorID: "u1",
		Items:        sampleItems(3),
	})
	if err != nil {
		t.Fatalf("airgap Batch returned error: %v", err)
	}
	if len(res.Pending) != 0 || calls.Load() != 0 {
		t.Fatalf("airgap with no local model must not enqueue or call model: pending=%v calls=%d", res.Pending, calls.Load())
	}

	// Queue cap test: enqueuing > MaxQueueSize drops oldest without OOM or blocking.
	blockCh := make(chan struct{})
	boundedSvc := New(Options{
		Store: st,
		Generator: fakeGenerator{fn: func(ctx context.Context, _ GenerateRequest) (Summary, error) {
			select {
			case <-blockCh:
				return Summary{Zh: "\u5b8c\u6210\u68c0\u67e5", En: "Completed check"}, nil
			case <-ctx.Done():
				return Summary{}, ctx.Err()
			}
		}},
		Concurrency:  1,
		MaxQueueSize: 4,
		MaxPerBatch:  10,
	})
	defer func() {
		close(blockCh)
		boundedSvc.Close()
	}()

	_, err = boundedSvc.Batch(context.Background(), BatchInput{
		TenantID:     "t1",
		RoomID:       "r1",
		OwnerActorID: "u1",
		Items:        sampleItems(10),
	})
	if err != nil {
		t.Fatalf("bounded Batch failed: %v", err)
	}
	boundedSvc.mu.Lock()
	qLen := len(boundedSvc.queue)
	boundedSvc.mu.Unlock()
	if qLen > 4 {
		t.Fatalf("queue exceeded cap: len=%d > 4", qLen)
	}
}

func TestServicePendingReflectsSurvivingTail(t *testing.T) {
	for _, offset := range []time.Duration{0, time.Second} {
		t.Run(offset.String(), func(t *testing.T) {
			now := time.Unix(123, 0)
			svc := New(Options{
				Store: newMemoryStore(), MaxQueueSize: 2, MaxPerBatch: 4,
				Now: func() time.Time { return now },
				Generator: fakeGenerator{fn: func(ctx context.Context, _ GenerateRequest) (Summary, error) {
					<-ctx.Done()
					return Summary{}, ctx.Err()
				}},
			})
			defer svc.Close()
			items := sampleItems(4)
			input := BatchInput{TenantID: "t", RoomID: "r", Items: items}
			svc.breakerUntil = now.Add(-offset)
			out, err := svc.Batch(context.Background(), input)
			if err != nil || len(out.Pending) != 2 || out.Pending[0] != items[2].SegmentKey || out.Pending[1] != items[3].SegmentKey {
				t.Errorf("expected the two newest items at the deadline, got %v, err=%v", out.Pending, err)
			}
		})
	}
}

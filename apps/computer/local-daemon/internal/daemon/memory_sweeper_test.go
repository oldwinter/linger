package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/osprobe"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

func TestMemoryLedgerPruneReclaimsExpiredTerminalOperations(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	ledger := NewMemoryLedger()
	ledger.now = func() time.Time { return now }

	makeIdentity := func(opID string) OperationIdentity {
		return OperationIdentity{
			OperationID:    opID,
			RegistrationID: "reg-1",
			AgentID:        "agent-1",
			TenantID:       "tenant-1",
			RunnerID:       "runner-1",
		}
	}

	// 1. Terminal + ACKed operation (>24h old once clock advances).
	idExpired := makeIdentity("op-expired")
	if _, err := ledger.Begin(context.Background(), idExpired); err != nil {
		t.Fatalf("Begin expired: %v", err)
	}
	ev, err := ledger.Complete(context.Background(), idExpired, protocol.Event{Type: protocol.EventOperationCompleted})
	if err != nil {
		t.Fatalf("Complete expired: %v", err)
	}
	if err := ledger.Acknowledge(context.Background(), idExpired, ev.Sequence); err != nil {
		t.Fatalf("Acknowledge expired: %v", err)
	}

	// 2. Terminal + UNACKED operation (must NOT be pruned even after 24h).
	idUnacked := makeIdentity("op-unacked")
	if _, err := ledger.Begin(context.Background(), idUnacked); err != nil {
		t.Fatalf("Begin unacked: %v", err)
	}
	if _, err := ledger.Complete(context.Background(), idUnacked, protocol.Event{Type: protocol.EventOperationCompleted}); err != nil {
		t.Fatalf("Complete unacked: %v", err)
	}

	// 3. Running operation (must NOT be pruned).
	idRunning := makeIdentity("op-running")
	if _, err := ledger.Begin(context.Background(), idRunning); err != nil {
		t.Fatalf("Begin running: %v", err)
	}

	// Advance 25 hours with zero new Begin() calls -> Prune() must evict ONLY op-expired.
	now = now.Add(25 * time.Hour)
	pruned := ledger.Prune()
	if pruned != 1 {
		t.Fatalf("expected 1 pruned operation, got %d", pruned)
	}
	ledger.mu.Lock()
	_, hasExpired := ledger.operations["op-expired"]
	_, hasUnacked := ledger.operations["op-unacked"]
	_, hasRunning := ledger.operations["op-running"]
	ledger.mu.Unlock()
	if hasExpired {
		t.Fatalf("expected op-expired removed by Prune()")
	}
	if !hasUnacked || !hasRunning {
		t.Fatalf("expected op-unacked and op-running preserved (unacked=%v running=%v)", hasUnacked, hasRunning)
	}

	// Nil receiver safety.
	var nilLedger *MemoryLedger
	if got := nilLedger.Prune(); got != 0 {
		t.Fatalf("expected nil MemoryLedger.Prune() == 0, got %d", got)
	}
}

func TestDaemonSweepIdleMemoryNilSafe(t *testing.T) {
	t.Parallel()

	var nilDaemon *Daemon
	if stats := nilDaemon.SweepIdleMemory(); stats.TotalReclaimed() != 0 {
		t.Fatalf("expected zero stats on nil Daemon, got %+v", stats)
	}
	stop := nilDaemon.StartIdleMemorySweeper(context.Background(), time.Millisecond)
	stop()

	emptyDaemon := &Daemon{}
	_ = emptyDaemon.SweepIdleMemory()
	// Verify emptyDaemon did NOT lazily allocate herdrCoreTranscript or herdrCorePaneHealth.
	emptyDaemon.herdrCoreMu.Lock()
	allocatedTranscript := emptyDaemon.herdrCoreTranscript != nil
	allocatedPaneHealth := emptyDaemon.herdrCorePaneHealth != nil
	emptyDaemon.herdrCoreMu.Unlock()
	if allocatedTranscript || allocatedPaneHealth {
		t.Fatalf("SweepIdleMemory must not lazily allocate unused herdr-core components")
	}
}

func TestDaemonSweepIdleMemoryReclaimsAllSixHotspotsAndMeasuresHeap(t *testing.T) {
	// Not parallel because it measures runtime.ReadMemStats HeapAlloc and exercises
	// package-level staticLogCache alongside all 6 daemon caches.
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	stateDir := t.TempDir()
	dirCache := osprobe.NewDirCache(osprobe.DirCacheOptions{Now: clock})
	scanKeep := transcript.NewScanKeep(transcript.ScanKeepOptions{
		StateDir: filepath.Join(stateDir, "herdr-core"),
		Now:      clock,
	})
	transcriptEng := transcript.NewEngine(transcript.EngineOptions{
		HomeDir:  t.TempDir(),
		StateDir: filepath.Join(stateDir, "herdr-core"),
		DirCache: dirCache,
		ScanKeep: scanKeep,
		Now:      clock,
	})
	paneHealth := herdrcore.NewPaneHealthEvaluator(herdrcore.PaneHealthOptions{
		Now:     clock,
		HomeDir: t.TempDir(),
	})
	ledger := NewMemoryLedger()
	ledger.now = clock
	tracker := telemetry.NewTracker(clock)
	vault := privacy.NewVault(privacy.VaultConfig{
		SessionTTL: privacy.DefaultSessionTTL,
		Clock:      clock,
	})
	ctrl := &LocalAiController{vault: vault}

	d := &Daemon{
		ledger:              ledger,
		herdrCoreTranscript: transcriptEng,
		herdrCorePaneHealth: paneHealth,
		telemetryTracker:    tracker,
		localAiControl:      ctrl,
	}

	// 1. Populate H2 ScanKeep & DirCache with substantial transcript items (~8 MiB).
	transcriptDir := t.TempDir()
	bigPayload := strings.Repeat("transcript-content-payload-", 400) // ~10.8 KiB per item
	var sb strings.Builder
	for i := 0; i < 60; i++ {
		fmt.Fprintf(&sb, `{"type":"assistant","timestamp":"2026-12-25T10:00:%02dZ","message":{"role":"assistant","content":"msg-%d-%s"}}`+"\n", i%60, i, bigPayload)
	}
	var firstRef transcript.SessionRef
	for s := 0; s < 12; s++ {
		subDir := filepath.Join(transcriptDir, fmt.Sprintf("proj-%02d", s))
		if err := os.MkdirAll(subDir, 0700); err != nil {
			t.Fatalf("mkdir %s: %v", subDir, err)
		}
		fileName := fmt.Sprintf("session-%02d.jsonl", s)
		fullPath := filepath.Join(subDir, fileName)
		if err := os.WriteFile(fullPath, []byte(sb.String()), 0600); err != nil {
			t.Fatalf("write transcript %d: %v", s, err)
		}
		ref := transcript.SessionRef{
			Agent:     transcript.AgentClaude,
			SessionID: fmt.Sprintf("sess-%02d", s),
			RootDir:   subDir,
			RelPath:   fileName,
			FullPath:  fullPath,
		}
		if s == 0 {
			firstRef = ref
		}
		if _, err := transcriptEng.ReadSessionFile(context.Background(), ref, subDir, transcript.PageOptions{Limit: 200}); err != nil {
			t.Fatalf("ReadSessionFile %d: %v", s, err)
		}
		if _, err := dirCache.List(context.Background(), subDir); err != nil {
			t.Fatalf("dirCache.List %d: %v", s, err)
		}
	}

	// 2. Populate H4 PaneHealthEvaluator (24 panes x ~16 KiB screenText).
	bigScreen := strings.Repeat("pane screen buffer line with ansi output 0123456789\n", 300)
	for i := 0; i < 24; i++ {
		paneHealth.Evaluate(context.Background(), herdrcore.Terminal{
			Address:   fmt.Sprintf("t%d", i),
			State:     herdrcore.TerminalStateLive,
			CreatedMS: uint64(1000 + i),
			Turn:      1,
			Screen:    bigScreen,
		}, nil)
	}

	// 3. Populate H6 Privacy Vault (20 sessions x 64 entries).
	secretPayload := strings.Repeat("S", 2048)
	for s := 0; s < 20; s++ {
		sessID := fmt.Sprintf("vault-sess-%02d", s)
		for k := 0; k < 64; k++ {
			vault.GetOrCreatePlaceholder(sessID, privacy.CategoryAPIKey, fmt.Sprintf("sk-%02d-%02d-%s", s, k, secretPayload))
		}
	}

	// 4. Populate H6 MemoryLedger (40 completed & acknowledged operations).
	largeEventPayload, _ := json.Marshal(map[string]string{"output": strings.Repeat("O", 8192)})
	for i := 0; i < 40; i++ {
		id := OperationIdentity{
			OperationID:    fmt.Sprintf("op-%03d", i),
			RegistrationID: "reg-1",
			AgentID:        "agent-1",
			TenantID:       "tenant-1",
			RunnerID:       "runner-1",
		}
		if _, err := ledger.Begin(context.Background(), id); err != nil {
			t.Fatalf("Begin %d: %v", i, err)
		}
		ev, err := ledger.Complete(context.Background(), id, protocol.Event{
			Type:    protocol.EventOperationCompleted,
			Payload: largeEventPayload,
		})
		if err != nil {
			t.Fatalf("Complete %d: %v", i, err)
		}
		if err := ledger.Acknowledge(context.Background(), id, ev.Sequence); err != nil {
			t.Fatalf("Acknowledge %d: %v", i, err)
		}
	}

	// 5. Populate H6 Telemetry Tracker (128 distinct model activity keys).
	for i := 0; i < 128; i++ {
		modelID := fmt.Sprintf("local-model-%03d", i)
		reqID := fmt.Sprintf("req-%03d", i)
		tracker.BeginRequest(reqID, "client", modelID, modelID, 1)
		tracker.RecordModelResponse(reqID, "client", modelID, modelID, clock(), clock(), clock(), 100, 0, 50, 1, 8192)
	}

	// Measure retained items and HeapAlloc BEFORE idle sweep.
	runtime.GC()
	var memBefore runtime.MemStats
	runtime.ReadMemStats(&memBefore)

	itemsBefore := scanKeep.CachedItemsCount()
	dirsBefore := dirCache.Len()
	panesBefore := paneHealth.CacheLen()
	vaultBefore := vault.SessionCount()
	telemetryBefore := len(tracker.Summary().LastModelActivity)
	if itemsBefore == 0 || dirsBefore == 0 || panesBefore == 0 || vaultBefore == 0 || telemetryBefore == 0 {
		t.Fatalf("expected all caches populated before sweep")
	}

	// Advance clock by 25 hours so every idle TTL triggers.
	advance(25 * time.Hour)

	stats := d.SweepIdleMemory()
	if stats.PrivacyVaultSessionsEvicted != 20 {
		t.Fatalf("expected 20 vault sessions evicted, got %d", stats.PrivacyVaultSessionsEvicted)
	}
	if stats.LedgerOperationsPruned != 40 {
		t.Fatalf("expected 40 ledger operations pruned, got %d", stats.LedgerOperationsPruned)
	}
	if stats.TranscriptScanKeepEvicted != 12 {
		t.Fatalf("expected 12 ScanKeep checkpoints evicted, got %d", stats.TranscriptScanKeepEvicted)
	}
	if stats.TranscriptDirCacheEvicted != 12 {
		t.Fatalf("expected 12 DirCache entries evicted, got %d", stats.TranscriptDirCacheEvicted)
	}
	if stats.PaneHealthEntriesRemoved != 24 {
		t.Fatalf("expected 24 orphaned PaneHealth entries removed, got %d", stats.PaneHealthEntriesRemoved)
	}
	if stats.TelemetryModelsEvicted != 128 {
		t.Fatalf("expected 128 stale telemetry models evicted, got %d", stats.TelemetryModelsEvicted)
	}

	runtime.GC()
	var memAfter runtime.MemStats
	runtime.ReadMemStats(&memAfter)

	t.Logf(
		"IdleSweep metrics: HeapAlloc before=%d bytes after=%d bytes delta=%d bytes | ScanKeep items %d->%d (checkpoints kept=%d) | DirCache %d->%d | PaneHealth %d->%d | Vault %d->%d | Ledger pruned=%d | Telemetry %d->%d",
		memBefore.HeapAlloc, memAfter.HeapAlloc, int64(memAfter.HeapAlloc)-int64(memBefore.HeapAlloc),
		itemsBefore, scanKeep.CachedItemsCount(), scanKeep.Len(),
		dirsBefore, dirCache.Len(),
		panesBefore, paneHealth.CacheLen(),
		vaultBefore, vault.SessionCount(),
		stats.LedgerOperationsPruned,
		telemetryBefore, len(tracker.Summary().LastModelActivity),
	)

	// Invariant I4 check: ScanKeep preserved all 12 durable checkpoints and re-hydrates + reads incrementally.
	if scanKeep.Len() != 12 || scanKeep.CachedItemsCount() != 0 {
		t.Fatalf("Invariant I4 check failed: len=%d cachedItems=%d", scanKeep.Len(), scanKeep.CachedItemsCount())
	}
	rehydrated, err := transcriptEng.ReadSessionFile(context.Background(), firstRef, firstRef.RootDir, transcript.PageOptions{Limit: 200})
	if err != nil {
		t.Fatalf("re-hydrate after sweep: %v", err)
	}
	if len(rehydrated.Items) != 60 {
		t.Fatalf("expected 60 re-hydrated items, got %d", len(rehydrated.Items))
	}
	// Append one new line and verify incremental read succeeds cleanly.
	f, err := os.OpenFile(firstRef.FullPath, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatalf("open for append: %v", err)
	}
	if _, err := f.WriteString(`{"type":"user","timestamp":"2026-12-26T11:00:00Z","message":{"role":"user","content":"after-sweep-append"}}` + "\n"); err != nil {
		_ = f.Close()
		t.Fatalf("append line: %v", err)
	}
	_ = f.Close()
	afterAppend, err := transcriptEng.ReadSessionFile(context.Background(), firstRef, firstRef.RootDir, transcript.PageOptions{Limit: 200})
	if err != nil {
		t.Fatalf("incremental read after sweep: %v", err)
	}
	if len(afterAppend.Items) != 61 || afterAppend.Items[60].Text != "after-sweep-append" {
		t.Fatalf("expected 61 items with appended message, got len=%d", len(afterAppend.Items))
	}
}

func TestDaemonStartIdleMemorySweeperPeriodicAndCleanShutdown(t *testing.T) {
	var mu sync.Mutex
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	vault := privacy.NewVault(privacy.VaultConfig{
		SessionTTL: 5 * time.Minute,
		Clock:      clock,
	})
	vault.GetOrCreatePlaceholder("s1", privacy.CategoryEmail, "alice@example.com")
	d := &Daemon{localAiControl: &LocalAiController{vault: vault}}

	baseGoroutines := runtime.NumGoroutine()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	stop := d.StartIdleMemorySweeper(ctx, 10*time.Millisecond)
	defer stop()

	// Advance fake clock past TTL and wait for background sweeper tick to reclaim.
	mu.Lock()
	now = now.Add(10 * time.Minute)
	mu.Unlock()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if vault.SessionCount() == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if vault.SessionCount() != 0 {
		t.Fatalf("expected periodic sweeper to evict expired vault session, count=%d", vault.SessionCount())
	}

	// Stop is idempotent and exits cleanly with zero goroutine leak.
	stop()
	stop()

	// Also verify ctx cancellation stops a fresh sweeper cleanly.
	ctx2, cancel2 := context.WithCancel(context.Background())
	stop2 := d.StartIdleMemorySweeper(ctx2, 10*time.Millisecond)
	cancel2()
	stop2()

	time.Sleep(20 * time.Millisecond)
	if after := runtime.NumGoroutine(); after > baseGoroutines+2 {
		t.Fatalf("potential goroutine leak: before=%d after=%d", baseGoroutines, after)
	}
}

func TestDaemonLifecycleWiringStartsAndStopsSweeper(t *testing.T) {
	t.Parallel()

	d := &Daemon{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 1. Standalone Daemon.Run lifecycle via startFullModeSubsystems/stopFullModeSubsystems.
	d.startFullModeSubsystems(ctx)
	if !d.hasActiveManagedIdleMemorySweeper() {
		t.Fatalf("expected startFullModeSubsystems to activate run-scoped idle memory sweeper")
	}
	d.stopFullModeSubsystems(context.Background())
	if d.hasActiveManagedIdleMemorySweeper() {
		t.Fatalf("expected stopFullModeSubsystems to stop run-scoped idle memory sweeper")
	}

	// 2. Process-owned sweeper (wired by telemetry_wiring.go) survives mode switches
	//    and terminates cleanly on StopManagedIdleMemorySweeper.
	d.StartManagedIdleMemorySweeper(ctx, 50*time.Millisecond)
	if !d.hasActiveManagedIdleMemorySweeper() {
		t.Fatalf("expected process-owned idle memory sweeper active")
	}
	// Starting full-mode subsystems does not duplicate or overwrite process-owned sweeper.
	d.startFullModeSubsystems(ctx)
	// Stopping full-mode subsystems (e.g. switching to gateway_only) keeps process-owned sweeper alive.
	d.stopFullModeSubsystems(context.Background())
	if !d.hasActiveManagedIdleMemorySweeper() {
		t.Fatalf("expected process-owned sweeper to stay active in gateway_only mode")
	}
	d.StopManagedIdleMemorySweeper()
	if d.hasActiveManagedIdleMemorySweeper() {
		t.Fatalf("expected StopManagedIdleMemorySweeper to stop and deregister sweeper")
	}
}

func TestManagedSweeperRestartsAfterOwnerCancellation(t *testing.T) {
	t.Parallel()
	d := &Daemon{}
	defer d.StopManagedIdleMemorySweeper()
	ctx, cancel := context.WithCancel(t.Context())
	d.StartManagedIdleMemorySweeper(ctx, time.Hour)
	cancel()
	if d.hasActiveManagedIdleMemorySweeper() {
		t.Error("canceled process owner still registered as active")
	}

	d.ensureRunScopedIdleMemorySweeper(t.Context())
	if !d.hasActiveManagedIdleMemorySweeper() {
		t.Fatal("run owner could not restart the sweeper")
	}
	d.stopRunScopedIdleMemorySweeper()
	if d.hasActiveManagedIdleMemorySweeper() {
		t.Fatal("stale process owner prevented run-scoped shutdown")
	}
}

func BenchmarkDaemonSweepIdleMemory(b *testing.B) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	stateDir := b.TempDir()
	dirCache := osprobe.NewDirCache(osprobe.DirCacheOptions{Now: clock})
	scanKeep := transcript.NewScanKeep(transcript.ScanKeepOptions{
		StateDir: filepath.Join(stateDir, "herdr-core"),
		Now:      clock,
	})
	transcriptEng := transcript.NewEngine(transcript.EngineOptions{
		HomeDir:  b.TempDir(),
		StateDir: filepath.Join(stateDir, "herdr-core"),
		DirCache: dirCache,
		ScanKeep: scanKeep,
		Now:      clock,
	})
	paneHealth := herdrcore.NewPaneHealthEvaluator(herdrcore.PaneHealthOptions{Now: clock, HomeDir: b.TempDir()})
	ledger := NewMemoryLedger()
	ledger.now = clock
	tracker := telemetry.NewTracker(clock)
	vault := privacy.NewVault(privacy.VaultConfig{Clock: clock})
	d := &Daemon{
		ledger:              ledger,
		herdrCoreTranscript: transcriptEng,
		herdrCorePaneHealth: paneHealth,
		telemetryTracker:    tracker,
		localAiControl:      &LocalAiController{vault: vault},
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = d.SweepIdleMemory()
	}
}

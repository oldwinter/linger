package localmodels

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestMatrixC_SetIdleUnloadTTLFromZeroHotReloadAndDisable(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	idleAfter, _ := json.Marshal(status(model(testModel, "idle")))
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: idleAfter,
	})
	record := &recorder{}
	clock := newTestClock(time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC))

	// Start with TTL = 0 (disabled).
	library := newIdleTestLibrary(t, fake, record, clock, 0, 10*time.Millisecond)
	snap := library.Refresh(context.Background())
	if row := modelState(snap, testModel); row == nil || row.State != "loaded" {
		t.Fatalf("expected loaded initial state, got %+v", row)
	}
	if library.IdleUnloadTTL() != 0 {
		t.Fatalf("expected initial TTL=0, got %v", library.IdleUnloadTTL())
	}

	// Advance 30 minutes while TTL=0: MUST stay loaded.
	clock.Advance(30 * time.Minute)
	library.sweepIdleModels()
	if calls := callsWithPrefix(fake, "unload "); len(calls) != 0 {
		t.Fatalf("unloaded while TTL=0: %v", calls)
	}

	// Reset last-used via AcquireUse+release, then hot-update TTL from 0 -> 10m!
	release := library.AcquireUse(testPiModel)
	release()
	library.SetIdleUnloadTTL(10 * time.Minute)
	if library.IdleUnloadTTL() != 10*time.Minute {
		t.Fatalf("expected live TTL=10m, got %v", library.IdleUnloadTTL())
	}

	// Just before 10m: still loaded.
	clock.Advance(9*time.Minute + 59*time.Second)
	library.sweepIdleModels()
	if calls := callsWithPrefix(fake, "unload "); len(calls) != 0 {
		t.Fatalf("unloaded before 10m TTL: %v", calls)
	}

	// Past 10m: background sweeper (running even though initial TTL was 0!) triggers Unload!
	clock.Advance(2 * time.Second)
	waitFor(t, "hot-updated idle unload", func() bool {
		return len(callsWithPrefix(fake, "unload ")) == 1 &&
			modelState(record.last(), testModel) != nil &&
			modelState(record.last(), testModel).State == "idle"
	})

	// Reload and hot-update TTL back to 0 -> must NEVER unload again.
	fake.write("status.json", status(model(testModel, "loaded")))
	library.Refresh(context.Background())
	library.SetIdleUnloadTTL(0)
	clock.Advance(2 * time.Hour)
	library.sweepIdleModels()
	if calls := callsWithPrefix(fake, "unload "); len(calls) != 1 {
		t.Fatalf("expected no further unload after disabling TTL back to 0, got %v", calls)
	}
}

func TestMatrixC_LibraryTuningOverlaysConcurrencyQuietMsAndStandbyPolicy(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	record := &recorder{}
	clock := newTestClock(time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC))
	library := newIdleTestLibrary(t, fake, record, clock, 0, time.Hour)

	probed := uint64(4)
	snap := library.commit(wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{{
			ID: testModel, PiModel: testPiModel, Name: "Qwen3 4B", State: "loaded", Concurrency: &probed,
		}},
	}, true, nil)
	row := modelState(snap, testModel)
	if row == nil || row.Concurrency == nil || *row.Concurrency != 4 {
		t.Fatalf("expected initial probed concurrency=4, got %+v", row)
	}

	// Cap concurrency to 1 -> min(4, 1) == 1 on Snapshot and published frame!
	library.SetMaxConcurrencyOverride(testModel, 1)
	quietMs := uint64(60000)
	library.SetForegroundQuietMs(&quietMs)
	if err := library.SetStandbyPolicy("wake_on_demand"); err != nil {
		t.Fatalf("SetStandbyPolicy: %v", err)
	}

	updated := library.Snapshot()
	if updated == nil || updated.ForegroundQuietMs == nil || *updated.ForegroundQuietMs != 60000 {
		t.Fatalf("expected foreground_quiet_ms=60000, got %+v", updated)
	}
	if updated.StandbyPolicy != "wake_on_demand" {
		t.Fatalf("expected standby_policy=wake_on_demand, got %q", updated.StandbyPolicy)
	}
	uRow := modelState(*updated, testModel)
	if uRow == nil || uRow.Concurrency == nil || *uRow.Concurrency != 1 {
		t.Fatalf("expected clamped concurrency=1, got %+v", uRow)
	}

	// A cap higher than probed (8 > 4) still clamps to min(4, 8) = 4!
	library.SetMaxConcurrencyOverride(testModel, 8)
	uRow2 := modelState(*library.Snapshot(), testModel)
	if uRow2 == nil || uRow2.Concurrency == nil || *uRow2.Concurrency != 4 {
		t.Fatalf("expected min(probed=4, override=8)=4, got %+v", uRow2)
	}

	// Clearing overrides restores original probed concurrency and clears fields.
	library.SetMaxConcurrencyOverride(testModel, 0)
	library.SetForegroundQuietMs(nil)
	_ = library.SetStandbyPolicy("")
	restored := library.Snapshot()
	if restored.ForegroundQuietMs != nil || restored.StandbyPolicy != "" {
		t.Fatalf("expected cleared quiet_ms & standby_policy, got %+v", restored)
	}
	rRow := modelState(*restored, testModel)
	if rRow == nil || rRow.Concurrency == nil || *rRow.Concurrency != 4 {
		t.Fatalf("expected restored probed concurrency=4, got %+v", rRow)
	}
}

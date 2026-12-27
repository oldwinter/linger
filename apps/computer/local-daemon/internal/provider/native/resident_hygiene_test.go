package native

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestResidentRunParkedIdleTTLReclaimsIdleResidents(t *testing.T) {
	t.Parallel()
	table := newFakeTable(4)
	table.setParkedIdle(40 * time.Millisecond)

	p := newFakeResident("idle-run", nil)
	if !table.park(p, fakeFence(), false, quietLogger(), nil) {
		t.Fatal("park refused")
	}

	awaitTrue(t, "run-parked idle TTL reclaim", 3*time.Second, func() bool {
		return p.dead.Load()
	})
	if live, _ := table.peek("idle-run", compatible); live {
		t.Fatal("expected reclaimed resident to leave table")
	}
}

func TestResidentSharedIdleCapEvictsOldestAcrossProviders(t *testing.T) {
	t.Parallel()
	tableA := newFakeTable(4)
	tableB := newFakeTable(4)

	a1 := newFakeResident("a1", nil)
	a2 := newFakeResident("a2", nil)
	b1 := newFakeResident("b1", nil)
	b2 := newFakeResident("b2", nil)

	tableA.park(a1, fakeFence(), false, quietLogger(), nil)
	tableB.park(b1, fakeFence(), true, quietLogger(), nil) // prestart goes first
	tableA.park(a2, fakeFence(), false, quietLogger(), nil)
	tableB.park(b2, fakeFence(), false, quietLogger(), nil)

	enforceSharedResidentIdleCapAcross([]residentStore{tableA, tableB}, 2, tableB, "b2")

	// Prestart b1 and oldest run-parked a1 should be evicted, leaving a2 and just-parked b2.
	awaitTrue(t, "prestart b1 evicted", 3*time.Second, func() bool { return b1.dead.Load() })
	awaitTrue(t, "oldest a1 evicted", 3*time.Second, func() bool { return a1.dead.Load() })
	if a2.dead.Load() || b2.dead.Load() {
		t.Fatalf("expected newest residents preserved, got a2.dead=%v b2.dead=%v", a2.dead.Load(), b2.dead.Load())
	}
}

func TestEvictIdleResidentsRetiresParkedWithoutBlockingFutureParks(t *testing.T) {
	t.Parallel()
	table := newFakeTable(4)
	p1 := newFakeResident("evict-1", nil)
	p2 := newFakeResident("evict-2", nil)
	table.park(p1, fakeFence(), false, quietLogger(), nil)
	table.park(p2, fakeFence(), false, quietLogger(), nil)

	count, wait := table.retireIdle("host_memory_pressure")
	if count != 2 {
		t.Fatalf("retireIdle count = %d, want 2", count)
	}
	confirmed, err := wait()
	if err != nil || confirmed != 2 {
		t.Fatalf("retireIdle wait: confirmed=%d err=%v", confirmed, err)
	}
	if !p1.dead.Load() || !p2.dead.Load() {
		t.Fatal("expected both idle residents evicted")
	}

	// Because EvictIdleResidents does not advance global release fences, a
	// newly finishing operation can still park once pressure subsides.
	fence := fakeFence()
	p3 := newFakeResident("after-pressure", nil)
	if !table.park(p3, fence, false, quietLogger(), nil) {
		t.Fatal("expected park to succeed after idle eviction")
	}
	if got, _, err := table.take("after-pressure", compatible, quietLogger(), nil); got != p3 || err != nil {
		t.Fatalf("take after pressure = %v %v", got, err)
	}
}

func TestShorteningParkedIdleTTLConvergesExistingEntriesImmediately(t *testing.T) {
	t.Parallel()
	table := newFakeTable(4)
	table.setParkedIdle(30 * time.Minute)

	overdue := newFakeResident("overdue", nil)
	if !table.park(overdue, fakeFence(), false, quietLogger(), nil) {
		t.Fatal("park overdue refused")
	}
	time.Sleep(40 * time.Millisecond)

	// Shorten TTL below already-elapsed idle duration -> overdue entry reclaims immediately.
	table.setParkedIdle(20 * time.Millisecond)
	awaitTrue(t, "overdue resident evicted on TTL reduction", 2*time.Second, func() bool {
		return overdue.dead.Load()
	})

	// Fresh entry parked under long TTL then shortened to remaining > 0 reschedules cleanly.
	table.setParkedIdle(30 * time.Minute)
	rescheduled := newFakeResident("rescheduled", nil)
	if !table.park(rescheduled, fakeFence(), false, quietLogger(), nil) {
		t.Fatal("park rescheduled refused")
	}
	table.setParkedIdle(50 * time.Millisecond)
	awaitTrue(t, "rescheduled resident evicted under shortened TTL", 2*time.Second, func() bool {
		return rescheduled.dead.Load()
	})
}

func TestLoweringSharedResidentCapEvictsExcessImmediately(t *testing.T) {
	t.Parallel()
	tableA := newFakeTable(6)
	tableB := newFakeTable(6)

	a1 := newFakeResident("cap-a1", nil)
	a2 := newFakeResident("cap-a2", nil)
	b1 := newFakeResident("cap-b1", nil)
	tableA.park(a1, fakeFence(), false, quietLogger(), nil)
	tableB.park(b1, fakeFence(), true, quietLogger(), nil)
	tableA.park(a2, fakeFence(), false, quietLogger(), nil)

	// Lowering cap from 6 -> 1 with no justParked entry evicts prestart b1 and oldest a1 immediately.
	enforceSharedResidentIdleCapAcross([]residentStore{tableA, tableB}, 1, nil, "")
	awaitTrue(t, "b1 evicted immediately", 2*time.Second, func() bool { return b1.dead.Load() })
	awaitTrue(t, "a1 evicted immediately", 2*time.Second, func() bool { return a1.dead.Load() })
	if a2.dead.Load() {
		t.Fatal("expected newest resident a2 to survive cap=1")
	}

	// Lowering cap to 0 evicts the last remaining parked resident immediately.
	enforceSharedResidentIdleCapAcross([]residentStore{tableA, tableB}, 0, nil, "")
	awaitTrue(t, "a2 evicted immediately at cap=0", 2*time.Second, func() bool { return a2.dead.Load() })
}

func TestLiveResidentSnapshotsTracksReusedResidentAcrossOperations(t *testing.T) {
	t.Parallel()
	table := newFakeTable(4)
	p := newFakeResident("reuse-key", nil)
	originProf := Profile{TaskID: "op-origin-A", AgentID: "agent-1", ContextKey: "ctx-1"}
	p.res.bind("reuse-key", originProf)
	p.res.bindProcess(424242, "codex", p.alive)
	t.Cleanup(func() {
		p.stop()
		table.forget(p)
	})

	if !table.park(p, captureReleaseFence(originProf), false, quietLogger(), nil) {
		t.Fatal("park failed")
	}
	if !HasLiveResidentWithLineageOpID("op-origin-A") {
		t.Fatal("expected parked resident to protect op-origin-A")
	}

	taken, _, err := table.take("reuse-key", compatible, quietLogger(), nil)
	if err != nil || taken != p {
		t.Fatalf("take failed: proc=%v err=%v", taken, err)
	}
	taken.res.bindConsumer(Profile{TaskID: "op-consumer-B"})

	if !HasLiveResidentWithLineageOpID("op-origin-A") {
		t.Fatal("expected taken resident to still protect origin lineage op-origin-A")
	}
	if !HasLiveResidentWithLineageOpID("op-consumer-B") {
		t.Fatal("expected taken resident to protect active consumer op-consumer-B")
	}

	found := false
	for _, snap := range LiveResidentSnapshots() {
		if snap.PID == 424242 {
			found = true
			if snap.Parked || snap.LineageOpID != "op-origin-A" || snap.ConsumerOpID != "op-consumer-B" {
				t.Fatalf("unexpected live resident snapshot: %+v", snap)
			}
		}
	}
	if !found {
		t.Fatal("expected taken resident PID 424242 in LiveResidentSnapshots")
	}
}

func TestLiveResidentSnapshotsAndTableEvictionRaceFree(t *testing.T) {
	t.Parallel()
	table := newFakeTable(4)
	stop := make(chan struct{})
	var readerWG sync.WaitGroup
	readerWG.Add(2)
	go func() {
		defer readerWG.Done()
		for {
			select {
			case <-stop:
				return
			default:
				_ = LiveResidentSnapshots()
				_ = table.parkedSnapshots()
			}
		}
	}()
	go func() {
		defer readerWG.Done()
		for {
			select {
			case <-stop:
				return
			default:
				_, wait := table.retireIdle("race_evict")
				_, _ = wait()
			}
		}
	}()

	var writerWG sync.WaitGroup
	for i := range 8 {
		writerWG.Add(1)
		go func(idx int) {
			defer writerWG.Done()
			key := fmt.Sprintf("race-key-%d", idx)
			home := fmt.Sprintf("/tmp/linger-race-home-%d", idx)
			for iter := range 15 {
				p := newFakeResident(key, nil)
				prof := Profile{
					TaskID:     fmt.Sprintf("op-race-%d-%d", idx, iter),
					AgentID:    fmt.Sprintf("agent-%d", idx),
					ContextKey: fmt.Sprintf("ctx-%d", idx),
				}
				p.res.bindRuntimeHome(home)
				p.res.bind(key, prof)
				p.res.bindProcess(50000+idx*100+iter, "codex", p.alive)
				// Also exercise late bindRuntimeHome after publication to prove lock discipline.
				p.res.bindRuntimeHome(home)
				if table.park(p, captureReleaseFence(prof), false, quietLogger(), nil) {
					if taken, _, err := table.take(key, compatible, quietLogger(), nil); err == nil && taken != nil {
						taken.res.bindConsumer(Profile{TaskID: fmt.Sprintf("op-reuse-%d-%d", idx, iter)})
						taken.stop()
						table.forget(taken)
						continue
					}
				}
				p.stop()
				table.forget(p)
			}
		}(i)
	}

	writerWG.Wait()
	close(stop)
	readerWG.Wait()
}

func TestResidentBindLivePreservesAntigravityCredentialInvalidation(t *testing.T) {
	t.Parallel()
	table := newResidentTable[*fakeResident]("antigravity")
	table.limit = 2

	prof := Profile{
		TaskID:                "op-ag-cred-1",
		AgentID:               "agent-ag",
		ContextKey:            "ctx-ag",
		AntigravityCredential: "cred-old",
	}
	p := newFakeResident("ag-key", nil)
	p.res.bindLive("ag-key", prof, "", 54321, "antigravity", p.alive)
	t.Cleanup(func() {
		p.stop()
		table.forget(p)
	})

	if p.res.credential != "cred-old" {
		t.Fatalf("bindLive dropped AntigravityCredential: got %q, want %q", p.res.credential, "cred-old")
	}

	table.mu.Lock()
	table.retiredCredential = "cred-old"
	table.mu.Unlock()

	if table.park(p, captureReleaseFence(prof), false, quietLogger(), nil) {
		t.Fatal("expected park to reject resident bound via bindLive with retired credential")
	}
}

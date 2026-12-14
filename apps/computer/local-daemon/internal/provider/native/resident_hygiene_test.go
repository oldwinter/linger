package native

import (
	"testing"
	"time"
)

func TestResidentRunParkedIdleTTLReclaimsIdleResidents(t *testing.T) {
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
	table := newFakeTable(4)
	p1 := newFakeResident("evict-1", nil)
	p2 := newFakeResident("evict-2", nil)
	table.park(p1, fakeFence(), false, quietLogger(), nil)
	table.park(p2, fakeFence(), false, quietLogger(), nil)

	count, wait := table.retireIdle("host_memory_pressure")
	if count != 2 {
		t.Fatalf("retireIdle count = %d, want 2", count)
	}
	if err := wait(); err != nil {
		t.Fatalf("retireIdle wait: %v", err)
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

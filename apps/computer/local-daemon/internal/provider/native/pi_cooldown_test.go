package native

import (
	"fmt"
	"testing"
	"time"
)

func TestPiCompactionCooldownScope(t *testing.T) {
	p := &piProcess{}
	p.res.contextKey = "synthetic"
	piResidents.mu.Lock()
	piResidents.entries["synthetic"] = &residentEntry[*piProcess]{proc: p}
	piResidents.mu.Unlock()
	defer func() { piResidents.mu.Lock(); delete(piResidents.entries, "synthetic"); piResidents.mu.Unlock() }()
	send := func(deadline int64) {
		p.answerDialog([]byte(fmt.Sprintf(`{"id":"1","method":"setStatus","statusKey":"linger.compaction_cooldown","statusText":"%d"}`, deadline)))
	}
	send(time.Now().Add(time.Minute).UnixMilli())
	if PiCompactionCooldownMillis("other") != 0 || PiCompactionCooldownMillis("synthetic") <= 0 {
		t.Fatal("incorrect session scope")
	}
	send(0)
	if PiCompactionCooldownMillis("synthetic") != 0 {
		t.Fatal("retry did not clear pause")
	}
}

func TestPiCompactionCooldownClockSkew(t *testing.T) {
	now := time.Unix(2000000000, 0)
	limit := now.Add(5 * time.Minute)
	for _, skew := range []time.Duration{time.Millisecond, 2 * time.Second} {
		p := &piProcess{}
		p.observeCompactionCooldown(fmt.Sprint(limit.Add(skew).UnixMilli()), now)
		if got := p.compactionRetryAt.Load(); got != limit.UnixMilli() {
			t.Fatalf("skew %v: got %d, want %d", skew, got, limit.UnixMilli())
		}
		for _, bad := range []string{fmt.Sprint(now.Add(time.Hour).UnixMilli()), fmt.Sprint(now.Add(-time.Second).UnixMilli()), "invalid"} {
			p.observeCompactionCooldown(bad, now)
			if p.compactionRetryAt.Load() != limit.UnixMilli() {
				t.Fatalf("accepted invalid deadline %s", bad)
			}
		}
	}
}

func TestPiCompactionCooldownLatestLiveDeadline(t *testing.T) {
	const key = "synthetic-multiple"
	now := time.Now()
	piResidents.mu.Lock()
	for i, delay := range []time.Duration{time.Minute, 3 * time.Minute, 4 * time.Minute, 5 * time.Minute} {
		p := &piProcess{}
		p.res.contextKey = key
		p.res.prestart = i == 2
		p.compactionRetryAt.Store(now.Add(delay).UnixMilli())
		id := fmt.Sprintf("%s-%d", key, i)
		piResidents.entries[id] = &residentEntry[*piProcess]{proc: p, retiring: i == 3}
		t.Cleanup(func() { piResidents.mu.Lock(); defer piResidents.mu.Unlock(); delete(piResidents.entries, id) })
	}
	piResidents.mu.Unlock()
	for range 20 {
		if ms := PiCompactionCooldownMillis(key); ms <= 120000 || ms > 180000 {
			t.Fatalf("expected longest live pause, got %d ms", ms)
		}
	}
}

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

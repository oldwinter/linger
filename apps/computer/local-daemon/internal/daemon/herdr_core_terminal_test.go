package daemon

import (
	"encoding/json"
	"testing"

	hc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

func TestHerdrCoreRelayPreservesProcessIdentityAndAgentReports(t *testing.T) {
	pid := uint32(98)
	term := hc.Terminal{Address: "t1", CreatedMS: 123, PID: &pid, Reported: true}
	wire, err := json.Marshal(serializeHerdrCoreTerminal(term))
	if err != nil {
		t.Fatal(err)
	}
	var got hc.Terminal
	if err := json.Unmarshal(wire, &got); err != nil {
		t.Fatal(err)
	}
	if got.PID == nil || *got.PID != pid || !got.Reported || got.CreatedMS != term.CreatedMS {
		t.Fatalf("incomplete relay identity: %s", wire)
	}
}

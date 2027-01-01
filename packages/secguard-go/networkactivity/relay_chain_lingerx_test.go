package networkactivity

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestRecordRelayChainSanitizesAndClassifiesBoundary(t *testing.T) {
	t.Parallel()
	var ledger Ledger

	ledger.RecordRelayChain("owner-1", RelayChainActivity{
		RelayID: "relay_1",
		Target:  "https://secret:pass@203.0.113.10:8443/v1/host?token=topsecret",
		Action:  "failover",
		RTTMS:   42,
		Pinned:  true,
	}, "complete", "primary_unreachable")

	ledger.RecordRelayChain("owner-1", RelayChainActivity{
		RelayID: "relay_2",
		Target:  "127.0.0.1",
		Action:  "pin_rejected",
		Pinned:  true,
	}, "blocked", "PIN_MISMATCH")

	ledger.RecordRelayChain("owner-1", RelayChainActivity{
		RelayID: "relay_3",
		Target:  "192.168.10.20",
		Action:  "host_timeout",
	}, "failed", "PER_HOST_TIMEOUT")

	events := ledger.Snapshot("owner-1")
	if len(events) != 3 {
		t.Fatalf("expected 3 events, got %d", len(events))
	}
	raw, err := json.Marshal(events)
	if err != nil {
		t.Fatalf("marshal events: %v", err)
	}
	serialized := string(raw)
	for _, forbidden := range []string{"secret", "pass", "topsecret", "v1/host"} {
		if strings.Contains(serialized, forbidden) {
			t.Fatalf("serialized ledger leaked %q: %s", forbidden, serialized)
		}
	}

	if events[0].Source != SourceRelay || events[0].Kind != "relay_chain_failover" || events[0].Boundary != "internet" || events[0].Reason != "primary_unreachable" {
		t.Fatalf("unexpected failover event: %+v", events[0])
	}
	if events[1].Kind != "relay_chain_pin_rejected" || events[1].Boundary != "blocked" || events[1].State != "blocked" || events[1].Reason != "PIN_MISMATCH" {
		t.Fatalf("unexpected pin_rejected event: %+v", events[1])
	}
	if events[2].Kind != "relay_chain_host_timeout" || events[2].Boundary != "lan" || events[2].State != "failed" {
		t.Fatalf("unexpected host_timeout event: %+v", events[2])
	}
	if got := ledger.Snapshot("other-owner"); len(got) != 0 {
		t.Fatalf("other owner must not see events, got %d", len(got))
	}
}

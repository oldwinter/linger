// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

package networkactivity

import "testing"

func TestIntranetTunnelLedger(t *testing.T) {
	t.Parallel()
	info := TunnelActivity{Host: "nas.local", DeviceID: "phone", Port: 8080}
	var ledger Ledger
	ledger.RecordTunnel("", info, "blocked", "ORIGIN_FORBIDDEN", 0, 0)
	blocked := ledger.Snapshot("")
	if len(blocked) != 1 || blocked[0].State != "blocked" || blocked[0].Boundary != "blocked" || blocked[0].Reason != "ORIGIN_FORBIDDEN" {
		t.Fatal(blocked)
	}
	for _, state := range []string{"complete", "cancelled"} {
		active := ledger.RecordTunnel("owner", info, "active", "", 0, 0)
		active.DurationMS = 700
		ledger.RecordTunnel("owner", active, state, "", 12, 34)
	}
	events := ledger.Snapshot("owner")
	if len(events) != 4 || events[0].ID == events[2].ID {
		t.Fatal(events)
	}
	for i, state := range []string{"complete", "cancelled"} {
		open, end := events[2*i], events[2*i+1]
		if open.State != "active" || open.ID == "" || open.ID != end.ID || open.Tunnel.DurationMS != 0 || end.State != state || end.Tunnel.DurationMS != 700 || end.Sent != 12 || end.Received != 34 {
			t.Fatalf("%+v -> %+v", open, end)
		}
	}
}

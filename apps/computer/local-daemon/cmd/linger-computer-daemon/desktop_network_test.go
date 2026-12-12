package main

import (
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestDesktopNetworkSnapshotAndClear(t *testing.T) {
	d := startFakeDesktop(t, time.Second)
	networkactivity.Device.Clear("")
	t.Cleanup(func() { networkactivity.Device.Clear("") })
	networkactivity.ModelChunk(networkactivity.Scope{Room: "room", Turn: "run"}, true, "f2004820-6917-42da-9cc3-55864431a652", "127.0.0.1", "sent", 17, 0)
	for _, step := range []struct {
		kind  string
		count int
	}{{"snapshot", 1}, {"clear", 0}, {"snapshot", 0}} {
		d.send(t, `{"type":"network.`+step.kind+`","id":"request"}`)
		select {
		case line := <-d.lines:
			events, ok := line["events"].([]any)
			if !ok || len(events) != step.count || line["type"] != "network.snapshot" || line["id"] != "request" {
				t.Fatal("invalid desktop activity response")
			}
			if step.count == 1 {
				sample := events[0].(map[string]any)
				if sample["turn"] != "run" || sample["room"] != "room" || sample["sent"] != float64(17) || sample["boundary"] != "local" {
					t.Fatalf("wrong scope %v", sample)
				}
			}
		case <-time.After(time.Second):
			t.Fatal("missing desktop activity reply")
		}
	}
}

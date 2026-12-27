package corebridge

import (
	"encoding/json"
	"sync"
	"testing"
	"time"
)

func TestIssue667SnapshotAfterStopReturnsStopped(t *testing.T) {
	t.Parallel()
	cfg, err := json.Marshal(StartConfig{
		DataDir:    t.TempDir(),
		CacheDir:   t.TempDir(),
		AppVersion: "0.4.0",
		Platform:   "android",
		Locale:     "en-US",
		DemoMode:   true,
	})
	if err != nil {
		t.Fatalf("marshal config: %v", err)
	}
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}

	// Verify live Snapshot succeeds before Stop.
	liveBytes, sErr := rt.Snapshot([]byte(`{"scopes":["core"]}`))
	if sErr != nil {
		t.Fatalf("live Snapshot failed: %v", sErr)
	}
	var liveResp SnapshotResponse
	if err := json.Unmarshal(liveBytes, &liveResp); err != nil || !liveResp.OK {
		t.Fatalf("expected live snapshot ok:true, got %s (%v)", string(liveBytes), err)
	}

	if err := rt.Stop(); err != nil {
		t.Fatalf("Stop: %v", err)
	}

	// Both Dispatch and Snapshot must reject calls after Stop with code STOPPED.
	dBytes, dErr := rt.Dispatch([]byte(`{"id":"d1","type":"lifecycle.clearError"}`))
	var dResp ActionResponse
	if err := json.Unmarshal(dBytes, &dResp); err != nil {
		t.Fatalf("unmarshal dispatch response: %v", err)
	}
	if dErr == nil || dResp.OK || dResp.Code != "STOPPED" {
		t.Fatalf("expected stopped dispatch error, got resp=%+v err=%v", dResp, dErr)
	}

	for _, payload := range []string{
		`{"scopes":["core"]}`,
		`{"scopes":["core"],"since_rev":999999}`,
	} {
		sBytes, snapErr := rt.Snapshot([]byte(payload))
		var snapResp SnapshotResponse
		if err := json.Unmarshal(sBytes, &snapResp); err != nil {
			t.Fatalf("unmarshal snapshot response for %s: %v", payload, err)
		}
		if snapErr == nil || snapResp.OK || snapResp.Code != "STOPPED" {
			t.Fatalf("Snapshot(%s) after Stop: got resp=%+v err=%v, want ok=false code=STOPPED", payload, snapResp, snapErr)
		}
	}
}

func TestIssue667ConcurrentDispatchSnapshotAndStopRaceFree(t *testing.T) {
	t.Parallel()
	for iter := 0; iter < 8; iter++ {
		cfg, _ := json.Marshal(StartConfig{
			DataDir:    t.TempDir(),
			CacheDir:   t.TempDir(),
			AppVersion: "0.4.0",
			Platform:   "android",
			Locale:     "en-US",
			DemoMode:   true,
		})
		rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 2 * time.Millisecond})
		if err != nil {
			t.Fatalf("iter %d StartWithOptions: %v", iter, err)
		}

		startCh := make(chan struct{})
		var wg sync.WaitGroup
		for i := 0; i < 4; i++ {
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-startCh
				for j := 0; j < 20; j++ {
					raw, dErr := rt.Dispatch([]byte(`{"type":"lifecycle.setOnline","payload":{"online":true}}`))
					var resp ActionResponse
					if err := json.Unmarshal(raw, &resp); err != nil {
						t.Errorf("invalid dispatch JSON: %v (%s)", err, string(raw))
						return
					}
					if dErr != nil && resp.Code != "STOPPED" {
						t.Errorf("unexpected dispatch error code: %+v (%v)", resp, dErr)
						return
					}
				}
			}()
			go func() {
				defer wg.Done()
				<-startCh
				for j := 0; j < 20; j++ {
					raw, sErr := rt.Snapshot([]byte(`{"scopes":["core","rooms","settings"]}`))
					var resp SnapshotResponse
					if err := json.Unmarshal(raw, &resp); err != nil {
						t.Errorf("invalid snapshot JSON: %v (%s)", err, string(raw))
						return
					}
					if sErr != nil && resp.Code != "STOPPED" {
						t.Errorf("unexpected snapshot error code: %+v (%v)", resp, sErr)
						return
					}
				}
			}()
		}

		wg.Add(1)
		go func() {
			defer wg.Done()
			<-startCh
			time.Sleep(time.Duration(iter%3) * time.Millisecond)
			_ = rt.Stop()
		}()

		close(startCh)
		wg.Wait()

		// After Stop completes, Snapshot must deterministically return STOPPED.
		raw, sErr := rt.Snapshot([]byte(`{"scopes":["core"]}`))
		var resp SnapshotResponse
		if err := json.Unmarshal(raw, &resp); err != nil || sErr == nil || resp.OK || resp.Code != "STOPPED" {
			t.Fatalf("post-race Snapshot: resp=%+v err=%v", resp, sErr)
		}
	}
}

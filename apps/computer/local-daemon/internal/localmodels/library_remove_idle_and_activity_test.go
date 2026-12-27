package localmodels

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// TestRemoveModelIfIdleRefusesActiveInferenceLeaseWithoutRunningTool guards
// against P1-2: holding an active inference lease via AcquireUseChecked must
// cause RemoveModelIfIdle to fail closed with CodeModelBusy with ZERO remove
// tool invocations, and removing succeeds once the lease is released.
func TestRemoveModelIfIdleRefusesActiveInferenceLeaseWithoutRunningTool(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	absent, _ := json.Marshal(status(model(testModel, "absent")))
	fake.script("remove", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: absent,
	})
	record := &recorder{}
	library := newLibrary(t, fake, record, time.Second)
	snap := library.Refresh(context.Background())
	if got := modelState(snap, testModel); got == nil || got.State != "loaded" {
		t.Fatalf("initial model state = %+v, want loaded", got)
	}

	// Acquire a real active inference lease.
	_, release, ok := library.AcquireUseChecked(testPiModel)
	if !ok {
		t.Fatal("AcquireUseChecked failed for loaded model")
	}

	// While leased, RemoveModelIfIdle MUST refuse with CodeModelBusy and NEVER invoke `remove`.
	refusal, answered := library.RemoveModelIfIdle(context.Background(), testModel, soon())
	if !answered || refusal == nil || refusal.Code != CodeModelBusy {
		release()
		t.Fatalf("RemoveModelIfIdle while leased = (refusal=%+v, answered=%v), want CodeModelBusy", refusal, answered)
	}
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "remove ") {
			release()
			t.Fatalf("expected ZERO remove tool invocations while lease held, saw %q", call)
		}
	}

	// Invalid model IDs must also fail closed before touching the tool.
	for _, bad := range []string{"--help", "-v", "../etc/passwd", "a/b"} {
		refusal, answered = library.RemoveModelIfIdle(context.Background(), bad, soon())
		if !answered || refusal == nil || refusal.Code != "INVALID_MODEL_ID" {
			release()
			t.Fatalf("RemoveModelIfIdle(%q) = (refusal=%+v, answered=%v), want INVALID_MODEL_ID", bad, refusal, answered)
		}
	}

	// Release lease -> RemoveModelIfIdle now succeeds and executes `remove` cleanly.
	release()
	refusal, answered = library.RemoveModelIfIdle(context.Background(), testModel, soon())
	if !answered || refusal != nil {
		t.Fatalf("RemoveModelIfIdle after lease release = (refusal=%+v, answered=%v), want nil refusal", refusal, answered)
	}
	removeCalls := 0
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "remove "+testModel) {
			removeCalls++
		}
	}
	if removeCalls != 1 {
		t.Fatalf("expected exactly 1 remove tool invocation after lease release, got %d (%v)", removeCalls, fake.calls())
	}
}

// TestDownloadRecordsRealReceivedBytesAndTerminalStatesInNetworkActivity guards
// against P2-3: supervised local model downloads must record real received bytes
// and terminal states ("complete", "cancelled", "failed") in networkactivity
// rather than a single placeholder 0/0 partial event.
func TestDownloadRecordsRealReceivedBytesAndTerminalStatesInNetworkActivity(t *testing.T) {
	runCase := func(
		t *testing.T,
		script fakeScript,
		cancelMidway bool,
		wantState string,
		wantMinReceived int64,
	) {
		t.Helper()
		networkactivity.Device.Clear("")
		t.Cleanup(func() { networkactivity.Device.Clear("") })

		fake := newFakeTool(t)
		fake.write("status.json", status(model(testModel, "absent")))
		fake.script("download", script)
		if cancelMidway {
			fake.script("cancel", fakeScript{
				Lines:         []fakeLine{{Line: resultLine(testModel)}},
				MarkCancelled: true,
			})
		}
		record := &recorder{}
		library := newLibrary(t, fake, record, 50*time.Millisecond)
		library.Refresh(context.Background())

		if refusal, answered := library.Act(context.Background(), Action{Name: ActionDownload, Model: testModel}, soon()); !answered || refusal != nil {
			t.Fatalf("download Act refused=%+v answered=%v", refusal, answered)
		}
		if cancelMidway {
			waitFor(t, "downloading state before cancel", func() bool {
				m := modelState(record.last(), testModel)
				return m != nil && m.State == "downloading" && m.Download != nil && m.Download.DoneBytes >= 2048
			})
			if refusal, answered := library.Act(context.Background(), Action{Name: ActionCancel, Model: testModel}, soon()); !answered || refusal != nil {
				t.Fatalf("cancel Act refused=%+v answered=%v", refusal, answered)
			}
		}

		var matched *networkactivity.Event
		waitFor(t, "terminal networkactivity download record", func() bool {
			for _, ev := range networkactivity.Device.Snapshot("") {
				if ev.Source == networkactivity.SourceModel && ev.Kind == "download" {
					if ev.State == "partial" {
						t.Errorf("unexpected placeholder partial networkactivity event: %+v", ev)
					}
					if ev.State == wantState {
						e := ev
						matched = &e
						return true
					}
				}
			}
			return false
		})
		if matched == nil {
			t.Fatalf("missing networkactivity download event with state=%q", wantState)
		}
		if matched.Received < wantMinReceived {
			t.Fatalf("expected Received >= %d, got %+v", wantMinReceived, matched)
		}
		if matched.Estimated {
			t.Fatalf("expected non-estimated real byte count, got %+v", matched)
		}
	}

	t.Run("complete", func(t *testing.T) {
		idle, _ := json.Marshal(status(model(testModel, "idle")))
		runCase(t, fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(testModel, "download", 4096, 8192)},
				{Line: progressLine(testModel, "download", 8192, 8192)},
				{Line: resultLine(testModel)},
			},
			StatusAfter: idle,
		}, false, "complete", 8192)
	})

	t.Run("cancelled", func(t *testing.T) {
		lines := []fakeLine{{Line: progressLine(testModel, "download", 2048, 8192)}}
		for range 80 {
			lines = append(lines, fakeLine{
				Line:        progressLine(testModel, "download", 2048, 8192),
				DelayMS:     30,
				CancelAware: true,
			})
		}
		runCase(t, fakeScript{Lines: lines}, true, "cancelled", 2048)
	})

	t.Run("failed", func(t *testing.T) {
		runCase(t, fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(testModel, "download", 1024, 8192)},
				{Line: errorLine(testModel, "DOWNLOAD_FAILED", "")},
			},
			Exit: 2,
		}, false, "failed", 1024)
	})
}

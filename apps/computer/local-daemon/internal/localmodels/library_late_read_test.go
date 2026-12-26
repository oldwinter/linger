package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// TestLibraryStatusReadLandedAfterJobEndKeepsPublishedProgress holds the
// status read that a sibling download starts, ends modelA's job while that
// read is in flight, then lets the stale status land. The row this Library
// already published for modelA must survive: the read cannot include the
// job's last state.
func TestLibraryStatusReadLandedAfterJobEndKeepsPublishedProgress(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	const modelA = "qwen3-4b:Q4_K_M"
	const modelB = "gemma3-4b:Q4_K_M"
	const total uint64 = 1_000_000_000

	fake.write("status.json", status(model(modelA, "absent"), model(modelB, "absent")))

	gateA := filepath.Join(fake.state, "lib-late-a")
	gateB := filepath.Join(fake.state, "lib-late-b")
	hold := filepath.Join(fake.state, "status-hold")
	read := filepath.Join(fake.state, "status-read")
	for _, path := range []string{gateA, gateB} {
		if err := os.WriteFile(path, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	defer func() {
		_ = os.Remove(gateA)
		_ = os.Remove(gateB)
		_ = os.Remove(hold)
		_ = os.Remove(read)
	}()

	idleAfter, _ := json.Marshal(status(model(modelA, "idle"), model(modelB, "idle")))
	fake.script("download", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"progress","model":"qwen3-4b:Q4_K_M","phase":"download","done":400000000,"total":1000000000,"bytes_per_second":20000000,"source":"modelscope"}`)},
			{DelayMS: 30, Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"progress","model":"qwen3-4b:Q4_K_M","phase":"verify","done":8388608,"total":1000000000,"bytes_per_second":0,"source":"huggingface"}`)},
			{DelayMS: 30, Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"progress","model":"qwen3-4b:Q4_K_M","phase":"download","done":500000000,"total":1000000000,"bytes_per_second":25000000,"source":"modelscope"}`)},
			{WaitFile: "lib-late-a", Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":{"id":"qwen3-4b:Q4_K_M"}}`)},
		},
		StatusAfter: idleAfter,
	})

	record := &recorder{}
	lib := newLibrary(t, fake, record, 20*time.Millisecond)
	lib.Refresh(context.Background())

	if refusal, answered := lib.Act(context.Background(), Action{Name: ActionDownload, Model: modelA}, soon()); refusal != nil || !answered {
		t.Fatalf("download modelA refused=%+v answered=%v", refusal, answered)
	}
	waitFor(t, "modelA reaches 500MB", func() bool {
		row := modelState(record.last(), modelA)
		return row != nil && row.State == "downloading" && row.Download != nil && row.Download.DoneBytes == 500_000_000
	})

	// The status file still reports modelA at 50 MB while the live job is at
	// 500 MB; the next read is held so the job can end while it is in flight.
	staleA := model(modelA, "downloading")
	staleA["download"] = map[string]any{"step": "download", "done_bytes": 50_000_000, "total_bytes": total, "bytes_per_second": 5_000_000, "source": "modelscope"}
	fake.write("status.json", status(staleA, model(modelB, "absent")))
	if err := os.WriteFile(hold, []byte("hold"), 0o600); err != nil {
		t.Fatal(err)
	}

	fake.script("download", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"progress","model":"gemma3-4b:Q4_K_M","phase":"download","done":100000000,"total":1000000000,"bytes_per_second":10000000,"source":"modelscope"}`)},
			{WaitFile: "lib-late-b", Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":{"id":"gemma3-4b:Q4_K_M"}}`)},
		},
		StatusAfter: idleAfter,
	})
	if refusal, answered := lib.Act(context.Background(), Action{Name: ActionDownload, Model: modelB}, soon()); refusal != nil || !answered {
		t.Fatalf("download modelB refused=%+v answered=%v", refusal, answered)
	}
	waitFor(t, "modelB reaches 100MB", func() bool {
		row := modelState(record.last(), modelB)
		return row != nil && row.State == "downloading" && row.Download != nil && row.Download.DoneBytes == 100_000_000
	})
	waitFor(t, "modelB's status read to capture the stale file", func() bool {
		_, err := os.Stat(read)
		return err == nil
	})

	// End modelA's job while modelB's status read still holds the stale row.
	if err := os.Remove(gateA); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "modelA's supervised job to end", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		_, running := lib.jobs[modelA]
		return !running
	})
	// Publish immediately when the held read lands, so its snapshot is not
	// folded into the refresh that follows modelA's job.
	waitFor(t, "the progress interval to elapse", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		return lib.now().Sub(lib.lastProgress) > lib.progressInterval
	})
	record.mu.Lock()
	before := len(record.snapshots)
	record.mu.Unlock()
	if err := os.Remove(hold); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the held status read to publish", func() bool {
		record.mu.Lock()
		defer record.mu.Unlock()
		return len(record.snapshots) > before
	})

	_ = os.Remove(gateB)
	waitFor(t, "both models settle to idle", func() bool {
		snap := record.last()
		a := modelState(snap, modelA)
		b := modelState(snap, modelB)
		return a != nil && a.State == "idle" && b != nil && b.State == "idle"
	})

	record.mu.Lock()
	defer record.mu.Unlock()
	var highWaterA uint64
	for _, snap := range record.snapshots {
		a := modelState(snap, modelA)
		if a == nil || a.State != "downloading" || a.Download == nil {
			continue
		}
		if a.Download.DoneBytes < highWaterA {
			t.Fatalf("modelA regressed DoneBytes %d after %d when a status read landed after its job ended", a.Download.DoneBytes, highWaterA)
		}
		if a.Download.Source != "modelscope" {
			t.Fatalf("modelA flashed source %q during download/verify, want modelscope", a.Download.Source)
		}
		highWaterA = a.Download.DoneBytes
	}
}

// TestLibraryLateStatusReadKeepsNewRoundAndOtherModelRows holds a status read
// across the end of modelA's first round: the read reports modelA from before
// the end, so its row is older than the progress this Library already
// published. The read must keep that row, while its row for a model with no
// job still applies. A later round then starts from its own bytes instead of
// inheriting the earlier high-water.
func TestLibraryLateStatusReadKeepsNewRoundAndOtherModelRows(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	const modelA = "qwen3-4b:Q4_K_M"
	const modelC = "llama3-8b:Q4_K_M"
	const total uint64 = 1_000_000_000

	fake.write("status.json", status(model(modelA, "absent"), model(modelC, "absent")))

	gates := []string{
		filepath.Join(fake.state, "lib-round-a1"),
		filepath.Join(fake.state, "lib-round-a2"),
	}
	hold := filepath.Join(fake.state, "status-hold")
	read := filepath.Join(fake.state, "status-read")
	finished := filepath.Join(fake.state, "status-finished")
	for _, gate := range gates {
		if err := os.WriteFile(gate, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	defer func() {
		for _, gate := range gates {
			_ = os.Remove(gate)
		}
		_ = os.Remove(hold)
		_ = os.Remove(read)
		_ = os.Remove(finished)
	}()

	idleAfter, _ := json.Marshal(status(model(modelA, "idle"), model(modelC, "loaded")))
	round := func(done uint64, gate string, statusAfter json.RawMessage) fakeScript {
		return fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(fmt.Sprintf(`{"schema":"localmodels.library-event/v1","event":"progress","model":%q,"phase":"download","done":%d,"total":%d,"bytes_per_second":25000000,"source":"modelscope"}`, modelA, done, total))},
				{WaitFile: gate, Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":{"id":"qwen3-4b:Q4_K_M"}}`)},
			},
			StatusAfter: statusAfter,
		}
	}
	fake.script("download", round(500_000_000, "lib-round-a1", idleAfter))

	record := &recorder{}
	lib := newLibrary(t, fake, record, 20*time.Millisecond)
	lib.Refresh(context.Background())
	// Drop the marker so the wait below sees only the job's own phase read.
	if err := os.Remove(finished); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}

	if refusal, answered := lib.Act(context.Background(), Action{Name: ActionDownload, Model: modelA}, soon()); refusal != nil || !answered {
		t.Fatalf("download modelA refused=%+v answered=%v", refusal, answered)
	}
	waitFor(t, "modelA reaches 500MB", func() bool {
		row := modelState(record.last(), modelA)
		return row != nil && row.State == "downloading" && row.Download != nil && row.Download.DoneBytes == 500_000_000
	})
	// The job's phase read runs inline in its supervisor; let it finish before
	// holding the next one.
	waitFor(t, "modelA's phase read to finish", func() bool {
		_, err := os.Stat(finished)
		return err == nil
	})

	// A read that starts now can only report modelA as it was while the first
	// round still ran. modelC changed too, and has no job, so its row must
	// still reach clients.
	staleA := model(modelA, "downloading")
	staleA["download"] = map[string]any{"step": "download", "done_bytes": 50_000_000, "total_bytes": total, "bytes_per_second": 5_000_000, "source": "modelscope"}
	heldStatus, _ := json.Marshal(status(staleA, model(modelC, "loaded")))
	if err := writeFileAtomic(fake.state, "status.json", heldStatus); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hold, []byte("hold"), 0o600); err != nil {
		t.Fatal(err)
	}
	refreshResults := make(chan wire.LocalModelsSnapshot, 1)
	go func() {
		refreshResults <- lib.Refresh(context.Background())
	}()
	waitFor(t, "the held status read to capture the file", func() bool {
		_, err := os.Stat(read)
		return err == nil
	})

	// End the first round while that read is in flight, then let the read land
	// before a new round starts.
	if err := os.Remove(gates[0]); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "modelA's first job to end", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		_, running := lib.jobs[modelA]
		return !running
	})
	if err := os.Remove(hold); err != nil {
		t.Fatal(err)
	}
	var heldSnapshot wire.LocalModelsSnapshot
	select {
	case heldSnapshot = <-refreshResults:
	case <-time.After(20 * time.Second):
		t.Fatal("the held Refresh did not return")
	}
	if row := modelState(heldSnapshot, modelA); row == nil || row.State != "downloading" || row.Download == nil || row.Download.DoneBytes != 500_000_000 {
		t.Fatalf("modelA = %+v in the held read's snapshot, want the 500MB row; the stale read rolled it back", row)
	}
	if row := modelState(heldSnapshot, modelC); row == nil || row.State != "loaded" {
		t.Fatalf("modelC = %+v in the held read's snapshot, want loaded; a row without a job must still apply", row)
	}

	// The read the job end triggers begins after that end, so its status
	// applies: modelA settles instead of staying pinned at the held read's row.
	waitFor(t, "modelA settles to idle after its job ended", func() bool {
		row := modelState(record.last(), modelA)
		return row != nil && row.State == "idle"
	})

	// A new round then starts from its own bytes: the previous round's
	// high-water must not pin it.
	fresh := model(modelA, "downloading")
	fresh["download"] = map[string]any{"step": "download", "done_bytes": 10_000_000, "total_bytes": total, "bytes_per_second": 5_000_000, "source": "modelscope"}
	freshStatus, _ := json.Marshal(status(fresh, model(modelC, "loaded")))
	fake.script("download", round(10_000_000, "lib-round-a2", idleAfter))
	if err := writeFileAtomic(fake.state, "status.json", freshStatus); err != nil {
		t.Fatal(err)
	}
	if refusal, answered := lib.Act(context.Background(), Action{Name: ActionDownload, Model: modelA}, soon()); refusal != nil || !answered {
		t.Fatalf("second download of modelA refused=%+v answered=%v", refusal, answered)
	}
	waitFor(t, "modelA's new round publishes its own bytes", func() bool {
		row := modelState(record.last(), modelA)
		return row != nil && row.State == "downloading" && row.Download != nil && row.Download.DoneBytes == 10_000_000
	})

	if err := os.Remove(gates[1]); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "modelA settles to idle again", func() bool {
		row := modelState(record.last(), modelA)
		return row != nil && row.State == "idle"
	})
}

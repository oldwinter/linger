//go:build !corebridge

package voice

import (
	"context"
	"sync/atomic"
	"testing"

	"pgregory.net/rapid"
)

func TestProperty_LiveKitStopTrackReaderGen_a4190e0e0(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		sessCtx, sessCancel := context.WithCancel(context.Background())
		defer sessCancel()
		sess := &liveKitRoomSession{
			ctx:          sessCtx,
			cancel:       sessCancel,
			trackCancels: map[string]trackCancelEntry{},
		}

		trackID := rapid.SampledFrom([]string{"TR_a", "TR_b", "TR_c"}).Draw(t, "track_id")
		gen1 := rapid.Uint64Range(1, 100).Draw(t, "gen1")
		gen2 := gen1 + rapid.Uint64Range(1, 100).Draw(t, "gen_delta")

		var c1Called, c2Called atomic.Bool
		sess.trackCancels[trackID] = trackCancelEntry{gen: gen1, cancel: func() { c1Called.Store(true) }}
		sess.trackCancels[trackID] = trackCancelEntry{gen: gen2, cancel: func() { c2Called.Store(true) }}

		sess.stopTrackReaderGen(trackID, gen1)
		if c2Called.Load() {
			t.Fatalf("stale stopTrackReaderGen(gen=%d) canceled newer gen=%d", gen1, gen2)
		}
		if entry, ok := sess.trackCancels[trackID]; !ok || entry.gen != gen2 {
			t.Fatalf("stale stopTrackReaderGen removed newer generation entry")
		}

		sess.stopTrackReaderGen(trackID, gen2)
		if !c2Called.Load() {
			t.Fatalf("matching stopTrackReaderGen(gen=%d) did not cancel entry", gen2)
		}
		if _, ok := sess.trackCancels[trackID]; ok {
			t.Fatalf("matching stopTrackReaderGen did not delete entry")
		}
	})
}

//go:build (ios || android) && !corebridge

package qrscan

import (
	"fmt"
	"testing"

	"pgregory.net/rapid"
)

// Covers commit: 5179c6399
// Bug class:
// - qrscan-native-event-router-bounds

func TestProperty_NativeEventRouterBoundsAndDisposal_5179c6399(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		r := &nativeEventRouter{
			handlers: map[int]SessionCallbacks{},
			pending:  map[int][]queuedNativeEvent{},
			disposed: map[int]struct{}{},
		}
		steps := rapid.IntRange(10, 400).Draw(t, "steps")
		delivered := map[int]int{}
		registered := map[int]bool{}
		disposedSet := map[int]bool{}

		for i := 0; i < steps; i++ {
			op := rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("op_%d", i))
			id := rapid.IntRange(1, maxDisposedIDs+40).Draw(t, fmt.Sprintf("id_%d", i))
			switch op {
			case 0, 1:
				// Dispatch a native ready event.
				payload := []byte(fmt.Sprintf(`{"id":%d,"hasTorch":true}`, id))
				wasDisposed := disposedSet[id] && !registered[id]
				before := delivered[id]
				r.dispatch("ready", payload)
				if wasDisposed && delivered[id] != before {
					t.Fatalf("event delivered for disposed view ID %d", id)
				}
			case 2:
				// Register callback for id.
				vid := id
				registered[vid] = true
				delete(disposedSet, vid)
				r.register(vid, SessionCallbacks{
					OnReady: func(bool) { delivered[vid]++ },
				})
			case 3:
				// Unregister / dispose id.
				delete(registered, id)
				disposedSet[id] = true
				r.unregister(id)
			}

			// Universal memory bounds after every operation.
			r.mu.Lock()
			if len(r.pending) > maxPendingSessionID {
				r.mu.Unlock()
				t.Fatalf("pending session map exceeded %d: got %d", maxPendingSessionID, len(r.pending))
			}
			for pid, q := range r.pending {
				if len(q) > 16 {
					r.mu.Unlock()
					t.Fatalf("pending queue for id %d exceeded 16: got %d", pid, len(q))
				}
			}
			if len(r.disposed) > maxDisposedIDs {
				r.mu.Unlock()
				t.Fatalf("disposed map exceeded %d: got %d", maxDisposedIDs, len(r.disposed))
			}
			r.mu.Unlock()
		}
	})
}

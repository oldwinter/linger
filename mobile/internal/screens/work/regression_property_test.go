package work

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"pgregory.net/rapid"
)

// Covers commit: b43871516
// Bug class:
// - work-pocket-save-latest-wins-coalescing

func TestProperty_WorkPocketSaveLatestWinsCoalescing_b43871516(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		var (
			activeWrites        atomic.Int32
			maxConcurrentWrites atomic.Int32
			mu                  sync.Mutex
			persistedHistory    []string
		)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			cur := activeWrites.Add(1)
			for {
				prev := maxConcurrentWrites.Load()
				if cur <= prev || maxConcurrentWrites.CompareAndSwap(prev, cur) {
					break
				}
			}
			var req struct {
				Text string `json:"text"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			time.Sleep(time.Millisecond)
			mu.Lock()
			persistedHistory = append(persistedHistory, req.Text)
			mu.Unlock()
			activeWrites.Add(-1)

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.PocketNoteRecord{
				Date:      time.Now().Format("2006-01-02"),
				Text:      req.Text,
				UpdatedAt: time.Now().UTC(),
			})
		}))
		defer srv.Close()

		cl, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = cl.Close() }()

		scr := New(Deps{
			Client:   cl,
			TenantID: "ten_1",
			Online:   func() bool { return true },
		})
		defer scr.Close()

		burst := rapid.IntRange(3, 35).Draw(t, "burst")
		var lastSeq uint64
		var finalText string
		for i := 0; i < burst; i++ {
			txt := fmt.Sprintf("revision_%d_%s", i, rapid.SampledFrom([]string{"a", "hello", "\u4e2d\u6587"}).Draw(t, fmt.Sprintf("t_%d", i)))
			finalText = txt
			scr.queuePocketSave(txt)

			scr.mu.Lock()
			seq := scr.pocketSaveSeq
			scr.mu.Unlock()
			if seq <= lastSeq {
				t.Fatalf("pocketSaveSeq not strictly monotonic: prev=%d cur=%d", lastSeq, seq)
			}
			lastSeq = seq
		}

		// Wait until the worker persists the final queued revision.
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			scr.mu.Lock()
			savedSeq := scr.pocketSavedSeq
			pending := scr.pocketPending
			serverTxt := scr.pocketServerTxt
			scr.mu.Unlock()
			if pending == nil && savedSeq == lastSeq && serverTxt == finalText {
				break
			}
			time.Sleep(2 * time.Millisecond)
		}

		if mc := maxConcurrentWrites.Load(); mc > 1 {
			t.Fatalf("pocket worker allowed %d concurrent writes, want <= 1", mc)
		}

		mu.Lock()
		nWrites := len(persistedHistory)
		var lastPersisted string
		if nWrites > 0 {
			lastPersisted = persistedHistory[nWrites-1]
		}
		mu.Unlock()

		if nWrites == 0 || lastPersisted != finalText {
			t.Fatalf("final persisted text = %q (writes=%d), want %q", lastPersisted, nWrites, finalText)
		}
	})
}

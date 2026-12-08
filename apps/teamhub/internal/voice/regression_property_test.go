package voice

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	"pgregory.net/rapid"
)

// Regression commits: f23c1e169
func TestPropertyVoiceLiveSavedCanvasDraftCacheBounds(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		svc := &Service{}
		defer svc.Close()

		// 1. savedCanvasDrafts stays strictly bounded by voiceCacheMaxEntries and evicts expired entries.
		nInserts := rapid.IntRange(voiceCacheMaxEntries+1, voiceCacheMaxEntries+90).Draw(rt, "saved_inserts")
		now := time.Now()
		expiredKeys := make([]string, 0, 16)
		freshKeys := map[string]string{}

		for i := range nInserts {
			key := fmt.Sprintf("doc_%d\x00conn_%d", i, i%7)
			draftID := fmt.Sprintf("draft_%d", i)
			isExpired := i%11 == 0
			ts := now
			if isExpired {
				// Store timestamp strictly older than TTL so expiresAt <= time.Now().
				ts = now.Add(-voiceCanvasDraftCacheTTL - time.Duration(rapid.IntRange(1, 3600).Draw(rt, fmt.Sprintf("exp_s_%d", i)))*time.Second)
				expiredKeys = append(expiredKeys, key)
			} else {
				freshKeys[key] = draftID
			}
			svc.storeSavedCanvasDraft(key, savedCanvasDraft{draftID: draftID, attachments: []string{"a.txt"}}, ts)

			svc.savedCanvasDraftsMu.Lock()
			size := len(svc.savedCanvasDrafts)
			svc.savedCanvasDraftsMu.Unlock()
			if size > voiceCacheMaxEntries {
				rt.Fatalf("savedCanvasDrafts size %d exceeded voiceCacheMaxEntries %d", size, voiceCacheMaxEntries)
			}
		}

		// Expired entries must never be returned as valid and must be evicted upon lookup.
		for _, k := range expiredKeys {
			if _, ok := svc.knownVoiceLiveDraft(k, voiceLiveCanvasState{fields: map[string]string{}}); ok {
				rt.Fatalf("knownVoiceLiveDraft returned expired entry %q as valid", k)
			}
			svc.savedCanvasDraftsMu.Lock()
			_, stillPresent := svc.savedCanvasDrafts[k]
			svc.savedCanvasDraftsMu.Unlock()
			if stillPresent {
				rt.Fatalf("knownVoiceLiveDraft failed to evict expired entry %q", k)
			}
		}

		// Fresh entries that remain in cache match empty or identical external_id and reject mismatched external_id.
		svc.savedCanvasDraftsMu.Lock()
		snapshot := make(map[string]savedCanvasDraft, len(svc.savedCanvasDrafts))
		for k, v := range svc.savedCanvasDrafts {
			snapshot[k] = v
		}
		svc.savedCanvasDraftsMu.Unlock()
		for k, v := range snapshot {
			if v.expiresAt.After(time.Now()) {
				got, ok := svc.knownVoiceLiveDraft(k, voiceLiveCanvasState{fields: map[string]string{}})
				if !ok || got.draftID != v.draftID {
					rt.Fatalf("knownVoiceLiveDraft(%q) = (%+v, %v), want draftID=%q", k, got, ok, v.draftID)
				}
				if _, ok := svc.knownVoiceLiveDraft(k, voiceLiveCanvasState{fields: map[string]string{"external_id": v.draftID}}); !ok {
					rt.Fatalf("knownVoiceLiveDraft(%q) rejected matching external_id", k)
				}
				if _, ok := svc.knownVoiceLiveDraft(k, voiceLiveCanvasState{fields: map[string]string{"external_id": "other_draft"}}); ok {
					rt.Fatalf("knownVoiceLiveDraft(%q) accepted mismatched external_id", k)
				}
				break
			}
		}

		// 2. storeCanvasDraftJobLocked keeps completed canvasDraftJobs bounded by voiceCacheMaxEntries.
		jobInserts := rapid.IntRange(voiceCacheMaxEntries+1, voiceCacheMaxEntries+80).Draw(rt, "job_inserts")
		simNow := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
		svc.canvasDraftJobsMu.Lock()
		for i := range jobInserts {
			key := fmt.Sprintf("job_doc_%d\x00conn", i)
			done := make(chan struct{})
			close(done)
			completedAt := simNow
			if i%9 == 0 {
				completedAt = simNow.Add(-voiceCanvasDraftCacheTTL - time.Minute)
			}
			svc.storeCanvasDraftJobLocked(key, &canvasDraftJob{
				digest:      fmt.Sprintf("dig_%d", i),
				done:        done,
				completedAt: completedAt,
			}, simNow)
			if len(svc.canvasDraftJobs) > voiceCacheMaxEntries {
				gotLen := len(svc.canvasDraftJobs)
				svc.canvasDraftJobsMu.Unlock()
				rt.Fatalf("canvasDraftJobs size %d exceeded voiceCacheMaxEntries %d", gotLen, voiceCacheMaxEntries)
			}
			simNow = simNow.Add(time.Second)
		}
		svc.canvasDraftJobsMu.Unlock()

		// 3. clearVoiceLiveCanvasDraft removes cached draft state, non-running job, and stops pending sync timer.
		targetDoc := fmt.Sprintf("doc_clear_%d", rapid.IntRange(1, 1000).Draw(rt, "clear_doc"))
		targetKey := targetDoc + "\x00conn_clear"
		svc.storeSavedCanvasDraft(targetKey, savedCanvasDraft{draftID: "draft_clear"}, time.Now())
		doneCh := make(chan struct{})
		close(doneCh)
		svc.canvasDraftJobsMu.Lock()
		svc.storeCanvasDraftJobLocked(targetKey, &canvasDraftJob{digest: "d", done: doneCh, completedAt: time.Now()}, time.Now())
		svc.canvasDraftJobsMu.Unlock()

		var timerFired atomic.Bool
		svc.syncCanvasDraft = func(context.Context, voicelive.Session, teamhubinternal.VoiceLiveToolCall, string) {
			timerFired.Store(true)
		}
		svc.scheduleVoiceLiveDraftSync(voicelive.Session{ID: "vs_1"}, teamhubinternal.VoiceLiveToolCall{CallId: "c1"}, targetDoc)

		svc.clearVoiceLiveCanvasDraft(targetKey, targetDoc)

		svc.savedCanvasDraftsMu.Lock()
		_, hasSaved := svc.savedCanvasDrafts[targetKey]
		svc.savedCanvasDraftsMu.Unlock()
		svc.canvasDraftJobsMu.Lock()
		_, hasJob := svc.canvasDraftJobs[targetKey]
		svc.canvasDraftJobsMu.Unlock()
		svc.canvasDraftSyncsMu.Lock()
		_, hasSync := svc.canvasDraftSyncs[targetDoc]
		svc.canvasDraftSyncsMu.Unlock()

		if hasSaved || hasJob || hasSync {
			rt.Fatalf("clearVoiceLiveCanvasDraft left stale state: saved=%v job=%v sync=%v", hasSaved, hasJob, hasSync)
		}
		if timerFired.Load() {
			rt.Fatal("cleared sync timer unexpectedly fired")
		}
	})
}

// Regression commits: f23c1e169
func TestPropertyVoiceLiveSlackSelfDMCacheBounds(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		svc := &Service{}
		simNow := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)

		// Track expected channel & expiry for every stored key (evictions may drop older valid entries).
		type modelEntry struct {
			channel   string
			expiresAt time.Time
		}
		model := map[string]modelEntry{}

		// Mix burst insertion exceeding voiceCacheMaxEntries with lookups and advancing timestamps.
		burst := rapid.IntRange(voiceCacheMaxEntries+1, voiceCacheMaxEntries+120).Draw(rt, "burst_ops")
		for i := range burst {
			// Advance clock monotonically; occasionally jump past TTL.
			stepSec := rapid.IntRange(0, 120).Draw(rt, fmt.Sprintf("step_s_%d", i))
			if i%53 == 0 {
				simNow = simNow.Add(voiceSlackSelfDMTTL)
			} else {
				simNow = simNow.Add(time.Duration(stepSec) * time.Second)
			}

			keyIdx := i
			if i > 0 && rapid.IntRange(0, 4).Draw(rt, fmt.Sprintf("reuse_%d", i)) == 0 {
				keyIdx = rapid.IntRange(0, i-1).Draw(rt, fmt.Sprintf("reuse_idx_%d", i))
			}
			connID := fmt.Sprintf("conn_%d", keyIdx)

			if rapid.IntRange(0, 3).Draw(rt, fmt.Sprintf("is_load_%d", i)) == 0 {
				gotChan, ok := svc.loadSlackSelfDM(connID, simNow)
				expected, known := model[connID]
				if !known || !simNow.Before(expected.expiresAt) {
					if ok {
						rt.Fatalf("loadSlackSelfDM(%q, %v) returned (%q, true) for missing/expired entry (exp=%v)",
							connID, simNow, gotChan, expected.expiresAt)
					}
					svc.slackSelfDMsMu.Lock()
					_, stillThere := svc.slackSelfDMs[connID]
					svc.slackSelfDMsMu.Unlock()
					if stillThere {
						rt.Fatalf("expired entry %q was not evicted on load", connID)
					}
				} else if ok && gotChan != expected.channel {
					rt.Fatalf("loadSlackSelfDM(%q) = %q, want %q", connID, gotChan, expected.channel)
				}
			} else {
				ch := fmt.Sprintf("D%06d", i)
				svc.storeSlackSelfDM(connID, ch, simNow)
				model[connID] = modelEntry{channel: ch, expiresAt: simNow.Add(voiceSlackSelfDMTTL)}
			}

			svc.slackSelfDMsMu.Lock()
			size := len(svc.slackSelfDMs)
			svc.slackSelfDMsMu.Unlock()
			if size > voiceCacheMaxEntries {
				rt.Fatalf("slackSelfDMs size %d exceeded voiceCacheMaxEntries %d", size, voiceCacheMaxEntries)
			}
		}

		// Explicitly check exact boundary: at now == expiresAt, entry MUST be evicted and return found=false.
		boundaryConn := "conn_boundary"
		svc.storeSlackSelfDM(boundaryConn, "D_BOUND", simNow)
		if ch, ok := svc.loadSlackSelfDM(boundaryConn, simNow.Add(voiceSlackSelfDMTTL-time.Nanosecond)); !ok || ch != "D_BOUND" {
			rt.Fatalf("before exact expiry got (%q, %v), want (D_BOUND, true)", ch, ok)
		}
		if ch, ok := svc.loadSlackSelfDM(boundaryConn, simNow.Add(voiceSlackSelfDMTTL)); ok {
			rt.Fatalf("at exact expiry got (%q, true), want ('', false)", ch)
		}
		svc.slackSelfDMsMu.Lock()
		_, stillPresent := svc.slackSelfDMs[boundaryConn]
		svc.slackSelfDMsMu.Unlock()
		if stillPresent {
			rt.Fatal("boundary expired entry was not evicted")
		}
	})
}

// Regression commits: 6d1d00e96
func TestPropertyVoiceLiveDocumentLockSerializationAndCleanup(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		svc := &Service{}

		// 1. Distinct document IDs acquire concurrently without blocking each other.
		nDocs := rapid.IntRange(2, 5).Draw(rt, "n_docs")
		docIDs := make([]string, nDocs)
		unlocks := make([]func(), 0, nDocs)
		for i := range nDocs {
			docIDs[i] = fmt.Sprintf("doc_%d", i)
			unlock, err := svc.acquireVoiceLiveDocumentLock(context.Background(), docIDs[i])
			if err != nil {
				rt.Fatalf("acquire distinct doc %s failed: %v", docIDs[i], err)
			}
			unlocks = append(unlocks, unlock)
		}
		// Pre-canceled context exits immediately without leaking refs.
		canceledCtx, cancelNow := context.WithCancel(context.Background())
		cancelNow()
		if _, err := svc.acquireVoiceLiveDocumentLock(canceledCtx, docIDs[0]); !errors.Is(err, context.Canceled) {
			rt.Fatalf("pre-canceled acquire err=%v want context.Canceled", err)
		}
		// Release distinct locks (with repeated unlock calls to verify idempotence).
		for _, unlock := range unlocks {
			unlock()
			unlock()
		}
		svc.documentLocksMu.Lock()
		if len(svc.documentLocks) != 0 {
			got := len(svc.documentLocks)
			svc.documentLocksMu.Unlock()
			rt.Fatalf("documentLocks leaked %d entries after distinct unlock", got)
		}
		svc.documentLocksMu.Unlock()

		// 2. Concurrent high-contention callers with cancellations and repeated unlocks.
		nWorkers := rapid.IntRange(4, 14).Draw(rt, "n_workers")
		activePerDoc := make([]atomic.Int32, nDocs)
		var violation atomic.Bool
		var wg sync.WaitGroup

		for w := range nWorkers {
			docIdx := rapid.IntRange(0, nDocs-1).Draw(rt, fmt.Sprintf("w_doc_%d", w))
			docID := docIDs[docIdx]
			shortTimeout := rapid.IntRange(0, 3).Draw(rt, fmt.Sprintf("w_to_%d", w)) == 0
			unlockRepeats := rapid.IntRange(1, 3).Draw(rt, fmt.Sprintf("w_un_%d", w))

			wg.Add(1)
			go func(idx int, id string, useTimeout bool, repeats int) {
				defer wg.Done()
				ctx := context.Background()
				var cancel context.CancelFunc
				if useTimeout {
					ctx, cancel = context.WithTimeout(ctx, 2*time.Millisecond)
					defer cancel()
				}
				unlock, err := svc.acquireVoiceLiveDocumentLock(ctx, id)
				if err != nil {
					return
				}
				if cur := activePerDoc[idx].Add(1); cur != 1 {
					violation.Store(true)
				}
				time.Sleep(time.Millisecond)
				activePerDoc[idx].Add(-1)
				for range repeats {
					unlock()
				}
			}(docIdx, docID, shortTimeout, unlockRepeats)
		}
		wg.Wait()

		if violation.Load() {
			rt.Fatal("concurrent mutual exclusion violated on same documentID")
		}
		svc.documentLocksMu.Lock()
		remaining := len(svc.documentLocks)
		svc.documentLocksMu.Unlock()
		if remaining != 0 {
			rt.Fatalf("documentLocks leaked %d entries after all workers finished", remaining)
		}
	})
}

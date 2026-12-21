package localmodels

import (
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// TestMediaSnapshotsAndBusyModelIDsConcurrentRace reproduces P1-E under
// `go test -race`: concurrent applySpeechProgress/applyTtsProgress mutations
// racing with Snapshot() iteration and BusyModelIDs() extraction.
func TestMediaSnapshotsAndBusyModelIDsConcurrentRace(t *testing.T) {
	t.Parallel()

	speechLib := &SpeechLibrary{
		current: &wire.LocalSpeechSnapshot{
			Available: true,
			Runtime: &wire.LocalSpeechRuntime{
				State: "idle",
			},
			Models: []wire.LocalSpeechModel{
				{ID: "sensevoice-small", State: "idle", Languages: []string{"zh", "en"}},
				{ID: "whisper-large-v3-turbo", State: "loaded", Active: true, Languages: []string{"en"}},
			},
		},
	}
	isCloneTrue := true
	ttsLib := &TtsLibrary{
		current: &wire.LocalTtsSnapshot{
			Available: true,
			Runtime: &wire.LocalTtsRuntime{
				State: "idle",
			},
			Models: []wire.LocalTtsModel{
				{
					ID:        "kokoro-v1.0-int8",
					State:     "idle",
					Languages: []string{"en"},
					Voices: []wire.LocalTtsVoice{
						{ID: "voice-clone", Name: "Cloned Voice", IsClone: &isCloneTrue},
					},
				},
				{ID: "qwen3-tts-0.6b", State: "loaded", Active: true, Languages: []string{"zh"}},
			},
		},
	}

	stop := make(chan struct{})
	var wg sync.WaitGroup

	// Writer goroutine mutating SpeechLibrary models in place under speechLib.mu.
	wg.Add(1)
	go func() {
		defer wg.Done()
		now := time.Now()
		for i := 0; i < 400; i++ {
			speechLib.mu.Lock()
			if i%2 == 0 {
				applySpeechProgress(speechLib.current, SpeechActionDownload, "sensevoice-small", speechEventLine{
					Step:       "download",
					DoneBytes:  float64(i * 1024),
					TotalBytes: float64(400 * 1024),
				}, now)
			} else {
				applySpeechProgress(speechLib.current, SpeechActionLoad, "sensevoice-small", speechEventLine{
					Step: "load",
				}, now)
			}
			speechLib.mu.Unlock()
		}
	}()

	// Writer goroutine mutating TtsLibrary models in place under ttsLib.mu.
	wg.Add(1)
	go func() {
		defer wg.Done()
		now := time.Now()
		for i := 0; i < 400; i++ {
			ttsLib.mu.Lock()
			if i%2 == 0 {
				applyTtsProgress(ttsLib.current, TtsActionDownload, "kokoro-v1.0-int8", speechEventLine{
					Step:       "download",
					DoneBytes:  float64(i * 2048),
					TotalBytes: float64(400 * 2048),
				}, now)
			} else {
				applyTtsProgress(ttsLib.current, TtsActionLoad, "kokoro-v1.0-int8", speechEventLine{
					Step: "load",
				}, now)
			}
			ttsLib.mu.Unlock()
		}
	}()

	// Reader goroutines concurrently calling Snapshot() + iterating Models AND BusyModelIDs().
	var readerWG sync.WaitGroup
	for range 4 {
		readerWG.Add(1)
		go func() {
			defer readerWG.Done()
			for {
				select {
				case <-stop:
					return
				default:
					if snap := speechLib.Snapshot(); snap != nil {
						for _, m := range snap.Models {
							_ = m.ID
							_ = m.State
							_ = m.Active
							if m.Download != nil {
								_ = m.Download.DoneBytes
							}
						}
					}
					_ = speechLib.BusyModelIDs()
					if snap := ttsLib.Snapshot(); snap != nil {
						for _, m := range snap.Models {
							_ = m.ID
							_ = m.State
							_ = m.Active
							if m.Download != nil {
								_ = m.Download.DoneBytes
							}
						}
					}
					_ = ttsLib.BusyModelIDs()
				}
			}
		}()
	}

	wg.Wait()
	close(stop)
	readerWG.Wait()

	if got := speechLib.BusyModelIDs(); len(got) != 1 || got[0] != "sensevoice-small" {
		t.Fatalf("speechLib.BusyModelIDs() = %v, want [sensevoice-small]", got)
	}
	if got := ttsLib.BusyModelIDs(); len(got) != 1 || got[0] != "kokoro-v1.0-int8" {
		t.Fatalf("ttsLib.BusyModelIDs() = %v, want [kokoro-v1.0-int8]", got)
	}

	// R3 P2-1: Mutating *IsClone on a returned TTS Snapshot() MUST NOT pollute
	// internal state or subsequent Snapshot() calls.
	snap1 := ttsLib.Snapshot()
	if snap1 == nil || len(snap1.Models) == 0 || len(snap1.Models[0].Voices) == 0 || snap1.Models[0].Voices[0].IsClone == nil {
		t.Fatalf("expected cloned voice with IsClone pointer, got %+v", snap1)
	}
	if !*snap1.Models[0].Voices[0].IsClone {
		t.Fatalf("snap1 IsClone = false, want true")
	}
	*snap1.Models[0].Voices[0].IsClone = false
	snap2 := ttsLib.Snapshot()
	if snap2 == nil || snap2.Models[0].Voices[0].IsClone == nil || !*snap2.Models[0].Voices[0].IsClone {
		t.Fatalf("mutating snap1 *IsClone polluted snap2: %+v", snap2)
	}
}

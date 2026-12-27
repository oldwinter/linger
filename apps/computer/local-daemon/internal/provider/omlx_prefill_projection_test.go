package provider

import (
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestOMLXPrefillProgressProjectsToPrefillingContextAndClosesOnFirstToken(t *testing.T) {
	p := &eventProjection{
		operationID:              "op-omlx-prefill",
		supportsActivityProgress: true,
	}
	base := time.Date(2026, 12, 27, 4, 0, 0, 0, time.UTC)
	pct := func(v int) *int { return &v }

	// Awaiting model opens awaiting_model.
	_ = p.project(native.Event{Kind: native.EventAwaitingModel, ObservedAt: base})

	// Early prefill sample (below grace delay) stays buffered without flicker.
	evs1 := p.project(native.Event{
		Kind:       native.EventPrefillProgress,
		ObservedAt: base.Add(500 * time.Millisecond),
		PrefillProgress: &native.PrefillProgress{
			Stage:   "prefilling",
			Done:    400,
			Total:   4000,
			Percent: pct(10),
		},
	})
	for _, ev := range evs1 {
		if m, ok := ev.(map[string]any); ok && m["title"] == "prefilling_context" {
			t.Fatalf("prefilling_context surfaced before grace delay: %v", evs1)
		}
	}

	// Second sample advances progress while waiting for grace expiry.
	_ = p.project(native.Event{
		Kind:       native.EventPrefillProgress,
		ObservedAt: base.Add(1200 * time.Millisecond),
		PrefillProgress: &native.PrefillProgress{
			Stage:   "prefilling",
			Done:    1200,
			Total:   4000,
			Percent: pct(30),
		},
	})

	// After 1.8s grace expires, flushUntil opens prefilling_context with structured progress.
	flushed := p.flushUntil(base.Add(2400 * time.Millisecond))
	var started map[string]any
	for _, ev := range flushed {
		if m, ok := ev.(map[string]any); ok && m["type"] == "activity.started" && m["title"] == "prefilling_context" {
			started = m
		}
	}
	if started == nil {
		t.Fatalf("expected activity.started prefilling_context after grace delay, got %+v", flushed)
	}
	prog, _ := started["progress"].(map[string]any)
	if prog["done"] != int64(1200) || prog["total"] != int64(4000) || prog["percent"] != 30 {
		t.Fatalf("unexpected started progress: %+v", prog)
	}

	// Subsequent monotonic progress emits activity.updated.
	upd := p.project(native.Event{
		Kind:       native.EventPrefillProgress,
		ObservedAt: base.Add(3000 * time.Millisecond),
		PrefillProgress: &native.PrefillProgress{
			Stage:   "prefilling",
			Done:    2400,
			Total:   4000,
			Percent: pct(60),
		},
	})
	if len(upd) != 1 {
		t.Fatalf("expected 1 activity.updated event, got %+v", upd)
	}
	updMap := upd[0].(map[string]any)
	updProg := updMap["progress"].(map[string]any)
	if updMap["type"] != "activity.updated" || updProg["done"] != int64(2400) || updProg["percent"] != 60 {
		t.Fatalf("unexpected activity.updated: %+v", updMap)
	}

	// First output token closes prefilling_context and opens responding immediately.
	respEvs := p.project(native.Event{
		Kind:          native.EventText,
		Body:          "Hello",
		StreamingText: true,
		ObservedAt:    base.Add(3200 * time.Millisecond),
	})
	var closedPrefill bool
	for _, ev := range respEvs {
		if m, ok := ev.(map[string]any); ok && m["type"] == "activity.finished" && m["activity_id"] == started["activity_id"] {
			closedPrefill = true
		}
	}
	if !closedPrefill {
		t.Fatalf("first output token did not close prefilling_context: %+v", respEvs)
	}
}

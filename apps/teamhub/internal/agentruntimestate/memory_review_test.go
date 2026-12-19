package agentruntimestate

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestReviewFactsRequireFieldsAndKeepScope(t *testing.T) {
	memory := "## Work\n- Address: Lake Road · from: first\n- 2026-01-01 address: LAKE   ROAD [2026-01-02]\n- Address: Oak Drive\n- Use green\n- https://example.invalid\n> Address: quotation\n    Address: indented\n~~~txt\n- Address: fenced\n~~~\n## Home\n- Address: Oak Drive"
	facts := reviewFacts("A", memory)
	if len(facts) != 6 || facts[0].Id != facts[1].Id || facts[0].Id == facts[2].Id || facts[2].Id == facts[5].Id || facts[3].Topic != "" || facts[4].Topic != "" || facts[5].Section != "Home" {
		t.Fatalf("wrong identities: %+v", facts)
	}
	if reviewFacts("B", memory)[0].Id == facts[0].Id {
		t.Fatal("identity reused across Agents")
	}
	if f := reviewFacts("A", "- \u5730\u5740\uff1aLake Road"); len(f) != 1 || f[0].Topic != "\u5730\u5740" {
		t.Fatalf("wide colon: %v", f)
	}
}

func TestReviewLockValidationAndRemoval(t *testing.T) {
	const memory = "- Theme: day\n- Theme: dark"
	facts := reviewFacts("a", memory)
	ids := []string{facts[0].Id, facts[1].Id}
	target := sponsorAgentMemoryTarget{agentManagementID: "a"}
	bad := "line\n## Heading"
	for _, r := range []memoryReview{
		{Action: "keep_one", FactIds: []string{ids[0], ids[0]}},
		{Action: "keep_one", FactIds: []string{ids[0], "missing"}},
		{Action: "correct", FactIds: ids, Correction: &bad},
		{Action: "scope", FactIds: ids},
		{Action: "unexpected", FactIds: ids},
		{Action: "defer", FactIds: ids, Id: &bad},
	} {
		if err := validateReview(context.Background(), nil, "t", target, memory, nil, r); !errors.Is(err, ErrInvalid) {
			t.Errorf("accepted invalid review %+v: %v", r, err)
		}
	}
	correction := "Theme: dusk"
	locked := []memoryReview{{Action: "correct", FactIds: ids, Correction: &correction}}
	if _, err := reconcileReviews("a", locked, "- Theme: day", ""); !errors.Is(err, ErrConflict) {
		t.Errorf("overwrote lock: %v", err)
	}
	if left, err := reconcileReviews("a", locked, memory, "dusk"); err != nil || len(left) > 0 {
		t.Errorf("correction survived forget: %+v %v", left, err)
	}
	if left, err := reconcileReviews("a", []memoryReview{{Action: "defer", FactIds: ids}}, "- Theme: day", ""); err != nil || len(left) > 0 {
		t.Errorf("defer survived deletion: %+v %v", left, err)
	}
}

func TestReviewValueBoundaries(t *testing.T) {
	if mentionsReviewValue("a bright theme", "ri") || !mentionsReviewValue("address: pine lane.", "pine lane") || !mentionsReviewValue("date: 11, 1", "1") {
		t.Fatal("review filtering must match whole values")
	}
}

func TestReviewProjectionScrubsAuxiliaryCopiesOnlyAtActivation(t *testing.T) {
	source := []byte(`{"memory":"- Theme: day\n- Theme: night","summary":"Theme: night\nUse tabs","journals":{"2026-11":"Theme: night\nwork"},"sessions":{"s":{"summary":"night","raw_memory":"Theme: night"}},"pending":{"prompt":"night"}}`)
	facts := reviewFacts("a", extractStoredMemoryFields(source).Memory)
	stored, err := writeReviews(source, []memoryReview{{Action: "keep_one", FactIds: []string{facts[0].Id, facts[1].Id}}})
	if err != nil {
		t.Fatal(err)
	}
	runtime, err := projectMemoryReviews("a", "", stored, false)
	if err != nil || !json.Valid(runtime) || strings.Contains(string(runtime), "night") || !strings.Contains(string(runtime), "Use tabs") || !strings.Contains(string(runtime), "Theme: day") || !strings.Contains(string(runtime), "work") {
		t.Fatalf("runtime: %s %v", runtime, err)
	}
	maintenance, err := projectMemoryReviews("a", "", stored, true)
	if err != nil || strings.Contains(string(maintenance), "_reviews") || !strings.Contains(string(maintenance), "night") || !strings.Contains(string(maintenance), "pending") {
		t.Fatalf("maintenance: %s %v", maintenance, err)
	}
}

package webhook

import (
	"bytes"
	"errors"
	"strings"
	"testing"
)

func TestEvaluateWhereAndFilterCheck(t *testing.T) {
	t.Parallel()

	filters, err := NormalizeFilterConfig(FilterConfig{
		Where: []WhereRule{
			{Path: "action", Op: "in", Values: []any{"opened", "synchronize"}},
			{Path: "pull_request.draft", Op: "neq", Value: true},
			{Path: "pull_request.title", Op: "contains", Value: "fix"},
			{Path: "repository.full_name", Op: "exists"},
		},
		Pick:        []string{"action", "repository.full_name", "pull_request.number"},
		SubjectFrom: "repository.full_name",
	})
	if err != nil {
		t.Fatalf("NormalizeFilterConfig: %v", err)
	}

	matchingDoc := map[string]any{
		"action": "opened",
		"repository": map[string]any{
			"full_name": "OldWinter/Linger",
		},
		"pull_request": map[string]any{
			"number": 42,
			"draft":  false,
			"title":  "fix(cli): automation policy",
			"secret": "should-not-appear-in-pick",
		},
	}
	matched, failures, subject, preview := EvaluateFilterCheck(matchingDoc, filters)
	if !matched || len(failures) != 0 {
		t.Fatalf("expected match with 0 failures, got matched=%v failures=%+v", matched, failures)
	}
	if subject != "OldWinter/Linger" {
		t.Fatalf("subject=%q want OldWinter/Linger", subject)
	}
	if preview["action"] != "opened" || preview["repository.full_name"] != "OldWinter/Linger" {
		t.Fatalf("unexpected picked preview: %+v", preview)
	}
	if _, leaked := preview["pull_request.secret"]; leaked {
		t.Fatalf("unpicked field leaked into preview: %+v", preview)
	}

	unmatchedDoc := map[string]any{
		"action": "closed",
		"pull_request": map[string]any{
			"draft": true,
			"title": "docs update",
		},
	}
	matched, failures, subject, _ = EvaluateFilterCheck(unmatchedDoc, filters)
	if matched {
		t.Fatal("expected unmatched doc to fail")
	}
	if len(failures) != 4 {
		t.Fatalf("expected 4 rule failures, got %d: %+v", len(failures), failures)
	}
	if failures[0].RuleIndex != 0 || failures[0].Path != "action" || failures[0].Op != "in" {
		t.Fatalf("unexpected first failure: %+v", failures[0])
	}
	if failures[1].RuleIndex != 1 || failures[1].Path != "pull_request.draft" || failures[1].Op != "neq" {
		t.Fatalf("unexpected second failure: %+v", failures[1])
	}
	if failures[2].RuleIndex != 2 || failures[2].Path != "pull_request.title" || failures[2].Op != "contains" {
		t.Fatalf("unexpected third failure: %+v", failures[2])
	}
	if failures[3].RuleIndex != 3 || failures[3].Path != "repository.full_name" || failures[3].Op != "exists" {
		t.Fatalf("unexpected fourth failure: %+v", failures[3])
	}
	if subject != "" {
		t.Fatalf("expected empty subject for missing path, got %q", subject)
	}
}

func TestExpandPickedSummarySupportsFlatDotKeysAndNestedMaps(t *testing.T) {
	t.Parallel()

	picked := map[string]any{
		"action":               "opened",
		"repository.full_name": "oldwinter/linger",
		"pull_request.number":  float64(99),
	}
	expanded := ExpandPickedSummary(picked)
	if got, ok := LookupPath(expanded, "repository.full_name"); !ok || got != "oldwinter/linger" {
		t.Fatalf("LookupPath(repository.full_name) = (%v, %v)", got, ok)
	}
	if got, ok := LookupPath(expanded, "pull_request.number"); !ok || got != float64(99) {
		t.Fatalf("LookupPath(pull_request.number) = (%v, %v)", got, ok)
	}
	if !MatchWhere(expanded, []WhereRule{
		{Path: "action", Op: "eq", Value: "opened"},
		{Path: "repository.full_name", Op: "eq", Value: "oldwinter/linger"},
	}) {
		t.Fatal("expected MatchWhere to succeed on expanded picked summary")
	}
}

func TestDecodeCheckPayloadEnforcesSizeDepthAndObjectChecks(t *testing.T) {
	t.Parallel()

	if _, err := DecodeCheckPayload([]byte(`{"ok":true}`)); err != nil {
		t.Fatalf("valid payload rejected: %v", err)
	}
	if _, err := DecodeCheckPayload([]byte(`["not","an","object"]`)); !errors.Is(err, ErrPayloadInvalid) {
		t.Fatalf("array payload err=%v want ErrPayloadInvalid", err)
	}
	oversized := append([]byte(`{"x":"`), bytes.Repeat([]byte("a"), MaxCheckPayloadBytes)...)
	oversized = append(oversized, []byte(`"}`)...)
	if _, err := DecodeCheckPayload(oversized); !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("oversized payload err=%v want ErrPayloadTooLarge", err)
	}
	deep := strings.Repeat(`{"a":`, maxPayloadJSONDepth+2) + `1` + strings.Repeat(`}`, maxPayloadJSONDepth+2)
	if _, err := DecodeCheckPayload([]byte(deep)); !errors.Is(err, ErrPayloadInvalid) {
		t.Fatalf("deeply nested payload err=%v want ErrPayloadInvalid", err)
	}
}

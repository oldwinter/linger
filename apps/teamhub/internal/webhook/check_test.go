package webhook

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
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

func TestEvaluateFilterCheckRecursivelyRedactsSensitiveFieldsWithAndWithoutPick(t *testing.T) {
	t.Parallel()

	secretValues := []string{
		"sha256_top_secret_hash_999",
		"nested_signing_secret_abc",
		"Bearer super_secret_jwt_token",
		"session_cookie_xyz",
		"sha256=deadbeefcafebabe",
		"sk_live_api_key_555",
		"db_password_777",
		"whsec_inline_secret_value",
		"/hooks/v1/wh_raw_secret_path",
	}
	doc := map[string]any{
		"action":      "opened",
		"author":      "octocat",
		"secret_hash": secretValues[0],
		"ingest_path": secretValues[8],
		"auth": map[string]any{
			"secret":   secretValues[1],
			"password": secretValues[6],
		},
		"headers": map[string]any{
			"Authorization":       secretValues[2],
			"Cookie":              secretValues[3],
			"X-Hub-Signature-256": secretValues[4],
			"Content-Type":        "application/json",
		},
		"nested_list": []any{
			map[string]any{
				"api_key": secretValues[5],
				"note":    secretValues[7],
				"label":   "safe-label",
			},
		},
		"repository": map[string]any{
			"full_name": "oldwinter/linger",
		},
	}

	// 1. Without pick: all sensitive keys at top-level, nested maps, and arrays must be redacted.
	matched, failures, _, noPickPreview := EvaluateFilterCheck(doc, FilterConfig{
		Where: []WhereRule{{Path: "action", Op: "eq", Value: "opened"}},
	})
	if !matched || len(failures) != 0 {
		t.Fatalf("expected match without pick, got matched=%v failures=%+v", matched, failures)
	}
	noPickJSON, err := json.Marshal(noPickPreview)
	if err != nil {
		t.Fatal(err)
	}
	noPickStr := string(noPickJSON)
	for _, secret := range secretValues {
		if strings.Contains(noPickStr, secret) {
			t.Fatalf("no-pick preview leaked secret %q in %s", secret, noPickStr)
		}
	}
	if noPickPreview["action"] != "opened" || noPickPreview["author"] != "octocat" {
		t.Fatalf("benign fields were unexpectedly altered: %+v", noPickPreview)
	}
	if noPickPreview["secret_hash"] != RedactedPreviewValue {
		t.Fatalf("expected top-level secret_hash redacted, got %v", noPickPreview["secret_hash"])
	}
	headersMap, ok := noPickPreview["headers"].(map[string]any)
	if !ok || headersMap["Authorization"] != RedactedPreviewValue || headersMap["Content-Type"] != "application/json" {
		t.Fatalf("unexpected headers preview: %+v", noPickPreview["headers"])
	}

	// 2. With explicit pick targeting sensitive paths: flattened dot-path keys must also be redacted.
	_, _, _, pickedPreview := EvaluateFilterCheck(doc, FilterConfig{
		Pick: []string{"action", "secret_hash", "auth.secret", "headers.Authorization", "headers.X-Hub-Signature-256", "repository.full_name"},
	})
	pickedJSON, err := json.Marshal(pickedPreview)
	if err != nil {
		t.Fatal(err)
	}
	pickedStr := string(pickedJSON)
	for _, secret := range secretValues {
		if strings.Contains(pickedStr, secret) {
			t.Fatalf("picked preview leaked secret %q in %s", secret, pickedStr)
		}
	}
	if pickedPreview["headers.Authorization"] != RedactedPreviewValue || pickedPreview["auth.secret"] != RedactedPreviewValue {
		t.Fatalf("expected picked sensitive paths redacted, got %+v", pickedPreview)
	}
	if pickedPreview["repository.full_name"] != "oldwinter/linger" {
		t.Fatalf("expected benign picked path preserved, got %+v", pickedPreview)
	}
}

func TestCheckDeliveriesClassifiesIndeterminateRecords(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC()
	ep := Endpoint{
		ID:      "wh_0123456789abcdef0123456789abcdef",
		Name:    "GitHub PRs",
		Adapter: AdapterGitHub,
		Enabled: true,
		Filters: FilterConfig{
			Pick: []string{"action", "pull_request.number"},
		},
	}

	deliveries := []Delivery{
		// 0: Pre-parse rejection with empty summary -> indeterminate (must NOT match even with neq/empty where).
		{
			ID:             "whd_sig_fail",
			WebhookID:      ep.ID,
			Status:         "signature_failed",
			PayloadSummary: map[string]any{},
			ReceivedAt:     now,
		},
		// 1: Pick-projected delivery missing pull_request.draft -> indeterminate for where referencing pull_request.draft.
		{
			ID:        "whd_picked_missing_where",
			WebhookID: ep.ID,
			Status:    "accepted",
			PayloadSummary: map[string]any{
				"action":              "opened",
				"pull_request.number": float64(42),
			},
			ReceivedAt: now,
		},
		// 2: Pick-projected delivery where pull_request.draft WAS present (Wait: test covered path match/unmatch too below).
		{
			ID:        "whd_truncated",
			WebhookID: ep.ID,
			Status:    "accepted",
			PayloadSummary: map[string]any{
				"action":     "opened",
				"_truncated": true,
			},
			ReceivedAt: now,
		},
	}

	// Draft where rule referencing pull_request.draft!=true (not in ep.Filters.Pick):
	// Previously, missing path made neq return true (false-positive MATCH!).
	// Now, all 3 deliveries are indeterminate and matched_count == 0.
	res := CheckDeliveries(ep, deliveries, FilterConfig{
		Where: []WhereRule{
			{Path: "action", Op: "eq", Value: "opened"},
			{Path: "pull_request.draft", Op: "neq", Value: true},
		},
	})
	if res.TotalCount != 3 || res.MatchedCount != 0 || res.UnmatchedCount != 0 || res.IndeterminateCount != 3 {
		t.Fatalf("unexpected counts for indeterminate batch: total=%d matched=%d unmatched=%d indeterminate=%d",
			res.TotalCount, res.MatchedCount, res.UnmatchedCount, res.IndeterminateCount)
	}
	for i, item := range res.Items {
		if !item.Indeterminate || item.Matched {
			t.Fatalf("item[%d] (%s): matched=%v indeterminate=%v want matched=false indeterminate=true", i, item.DeliveryID, item.Matched, item.Indeterminate)
		}
		if !strings.Contains(item.Note, "indeterminate") {
			t.Fatalf("item[%d] (%s): expected clear indeterminate note, got %q", i, item.DeliveryID, item.Note)
		}
	}
	if !strings.Contains(res.Items[0].Note, "signature_failed") {
		t.Fatalf("expected pre-parse status in note, got %q", res.Items[0].Note)
	}
	if !strings.Contains(res.Items[1].Note, "pull_request.draft") {
		t.Fatalf("expected missing projected path in note, got %q", res.Items[1].Note)
	}

	// When where only references paths covered by ep.Filters.Pick:
	// - pre-parse rejected delivery is still indeterminate;
	// - picked delivery with action=opened & pull_request.number=42 is determinate MATCH;
	// - picked delivery with action=closed is determinate NO MATCH (unmatched);
	// - picked delivery missing covered path pull_request.number is determinate NO MATCH (unmatched);
	// - truncated delivery missing pull_request.number is indeterminate.
	mixed := []Delivery{
		deliveries[0], // signature_failed -> indeterminate
		deliveries[1], // action=opened, number=42 -> matched
		{
			ID:             "whd_unmatched_action",
			WebhookID:      ep.ID,
			Status:         "filtered_out",
			PayloadSummary: map[string]any{"action": "closed", "pull_request.number": float64(42)},
			ReceivedAt:     now,
		},
		{
			ID:             "whd_covered_absent",
			WebhookID:      ep.ID,
			Status:         "filtered_out",
			PayloadSummary: map[string]any{"action": "opened"},
			ReceivedAt:     now,
		},
		deliveries[2], // _truncated -> indeterminate
	}
	mixedRes := CheckDeliveries(ep, mixed, FilterConfig{
		Where: []WhereRule{
			{Path: "action", Op: "eq", Value: "opened"},
			{Path: "pull_request.number", Op: "eq", Value: float64(42)},
		},
	})
	if mixedRes.TotalCount != 5 || mixedRes.MatchedCount != 1 || mixedRes.UnmatchedCount != 2 || mixedRes.IndeterminateCount != 2 {
		t.Fatalf("mixed counts: total=%d matched=%d unmatched=%d indeterminate=%d",
			mixedRes.TotalCount, mixedRes.MatchedCount, mixedRes.UnmatchedCount, mixedRes.IndeterminateCount)
	}
	if !mixedRes.Items[0].Indeterminate || !mixedRes.Items[1].Matched || mixedRes.Items[2].Indeterminate || mixedRes.Items[2].Matched || mixedRes.Items[3].Indeterminate || mixedRes.Items[3].Matched || !mixedRes.Items[4].Indeterminate {
		t.Fatalf("unexpected mixed classifications: %+v", mixedRes.Items)
	}
}

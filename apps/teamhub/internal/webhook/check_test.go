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

	// 3. subject_from pointing to sensitive paths (auth.secret, headers.Authorization,
	// or a benign path holding secret material like whsec_) must never leak in subject_key
	// or anywhere in the entire serialized response JSON.
	for _, subjectPath := range []string{"auth.secret", "headers.Authorization", "nested_list.0.note"} {
		m, f, subject, prev := EvaluateFilterCheck(doc, FilterConfig{
			Where:       []WhereRule{{Path: "action", Op: "eq", Value: "opened"}},
			Pick:        []string{"action", subjectPath},
			SubjectFrom: subjectPath,
		})
		if !m || len(f) != 0 {
			t.Fatalf("subject_from=%s: matched=%v failures=%+v", subjectPath, m, f)
		}
		if subject != RedactedPreviewValue {
			t.Fatalf("subject_from=%s: subject_key=%q want %q", subjectPath, subject, RedactedPreviewValue)
		}
		fullResp := CheckResult{
			Endpoint:       Endpoint{ID: "wh_test", Name: "Hook", Adapter: AdapterStandard, Enabled: true},
			Mode:           "sample",
			TotalCount:     1,
			MatchedCount:   1,
			UnmatchedCount: 0,
			Items: []CheckItem{{
				Matched:       m,
				FailedRules:   f,
				SubjectKey:    subject,
				PickedPreview: prev,
			}},
		}
		serialized, marshalErr := json.Marshal(fullResp)
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		serializedStr := string(serialized)
		for _, secret := range secretValues {
			if strings.Contains(serializedStr, secret) {
				t.Fatalf("subject_from=%s leaked secret %q in serialized response: %s", subjectPath, secret, serializedStr)
			}
		}
	}

	// 4. Historical delivery replay also redacts sensitive subject_key values across the entire serialized JSON.
	sensitiveEndpoint := Endpoint{
		ID:      "wh_0123456789abcdef0123456789abcdef",
		Name:    "Sensitive Hook",
		Adapter: AdapterStandard,
		Enabled: true,
		Filters: FilterConfig{SubjectFrom: "auth.secret"},
	}
	deliveryRes := CheckDeliveries(sensitiveEndpoint, []Delivery{{
		ID:         "whd_secret_subject",
		WebhookID:  sensitiveEndpoint.ID,
		Status:     "accepted",
		SubjectKey: secretValues[1],
		PayloadSummary: map[string]any{
			"action": "opened",
			"auth":   map[string]any{"secret": secretValues[1]},
		},
		ReceivedAt: time.Now().UTC(),
	}}, FilterConfig{
		Where: []WhereRule{{Path: "action", Op: "eq", Value: "opened"}},
	})
	deliveryJSON, err := json.Marshal(deliveryRes)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range secretValues {
		if strings.Contains(string(deliveryJSON), secret) {
			t.Fatalf("delivery check leaked secret %q in serialized JSON: %s", secret, string(deliveryJSON))
		}
	}
	if deliveryRes.Items[0].SubjectKey != RedactedPreviewValue {
		t.Fatalf("expected redacted fallback delivery subject_key, got %q", deliveryRes.Items[0].SubjectKey)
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

	// When where references paths in stored summaries:
	// - pre-parse rejected delivery is still indeterminate;
	// - delivery retaining both action=opened & pull_request.number=42 is determinate MATCH;
	// - delivery retaining both action=closed & pull_request.number=42 is determinate NO MATCH (unmatched);
	// - delivery missing pull_request.number from payload_summary is indeterminate (historical pick/truncation
	//   may have omitted it, so absence in payload_summary never proves absence in the raw payload);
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
			ID:             "whd_missing_path_in_summary",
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
	if mixedRes.TotalCount != 5 || mixedRes.MatchedCount != 1 || mixedRes.UnmatchedCount != 1 || mixedRes.IndeterminateCount != 3 {
		t.Fatalf("mixed counts: total=%d matched=%d unmatched=%d indeterminate=%d",
			mixedRes.TotalCount, mixedRes.MatchedCount, mixedRes.UnmatchedCount, mixedRes.IndeterminateCount)
	}
	if !mixedRes.Items[0].Indeterminate || !mixedRes.Items[1].Matched || mixedRes.Items[2].Indeterminate || mixedRes.Items[2].Matched || !mixedRes.Items[3].Indeterminate || !mixedRes.Items[4].Indeterminate {
		t.Fatalf("unexpected mixed classifications: %+v", mixedRes.Items)
	}
}

func TestCheckDeliveriesConservativeReplayForArrayTruncationAndClearedPick(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC()

	// 1. 17+ element array truncated by ApplyPick: replaying items.16.id not_exists
	// must be indeterminate (not false-positive MATCH), whereas full sample dry-run
	// evaluates deterministically against the complete 17-element payload.
	items := make([]any, 0, 17)
	tags := make([]any, 0, 17)
	for i := range 17 {
		items = append(items, map[string]any{"id": float64(i)})
		tags = append(tags, "tag-"+strings.Repeat("x", i))
	}
	fullDoc := map[string]any{
		"action": "opened",
		"items":  items,
		"tags":   tags,
	}
	notExistsRule := FilterConfig{
		Where: []WhereRule{
			{Path: "items.16.id", Op: "not_exists"},
		},
	}

	// Full sample dry-run sees items[16].id == 16 and deterministically rejects not_exists.
	sampleMatched, sampleFailures, _, _ := EvaluateFilterCheck(fullDoc, notExistsRule)
	if sampleMatched || len(sampleFailures) != 1 {
		t.Fatalf("full sample dry-run should deterministically fail items.16.id not_exists, got matched=%v failures=%+v", sampleMatched, sampleFailures)
	}

	// Historical delivery persisted through ApplyPick only retains 16 array elements -> indeterminate.
	epNoPick := Endpoint{
		ID:      "wh_0123456789abcdef0123456789abcdef",
		Name:    "Array Hook",
		Adapter: AdapterStandard,
		Enabled: true,
	}
	truncatedSummary := ApplyPick(fullDoc, nil)
	arrayDelivery := Delivery{
		ID:             "whd_array_17",
		WebhookID:      epNoPick.ID,
		Status:         "accepted",
		PayloadSummary: truncatedSummary,
		ReceivedAt:     now,
	}
	arrayRes := CheckDeliveries(epNoPick, []Delivery{arrayDelivery}, notExistsRule)
	if arrayRes.TotalCount != 1 || arrayRes.MatchedCount != 0 || arrayRes.UnmatchedCount != 0 || arrayRes.IndeterminateCount != 1 {
		t.Fatalf("17-element array replay counts: total=%d matched=%d unmatched=%d indeterminate=%d",
			arrayRes.TotalCount, arrayRes.MatchedCount, arrayRes.UnmatchedCount, arrayRes.IndeterminateCount)
	}
	if !arrayRes.Items[0].Indeterminate || arrayRes.Items[0].Matched || !strings.Contains(arrayRes.Items[0].Note, "items.16.id") {
		t.Fatalf("expected indeterminate item for truncated items.16.id, got %+v", arrayRes.Items[0])
	}

	// Array contains for an element beyond the 16-item cap is also indeterminate,
	// whereas an element present in the retained prefix deterministically matches.
	containsMissingRes := CheckDeliveries(epNoPick, []Delivery{arrayDelivery}, FilterConfig{
		Where: []WhereRule{{Path: "tags", Op: "contains", Value: "tag-" + strings.Repeat("x", 16)}},
	})
	if containsMissingRes.IndeterminateCount != 1 || containsMissingRes.MatchedCount != 0 || containsMissingRes.UnmatchedCount != 0 {
		t.Fatalf("expected indeterminate for contains miss on 16-element capped array, got %+v", containsMissingRes)
	}
	containsPresentRes := CheckDeliveries(epNoPick, []Delivery{arrayDelivery}, FilterConfig{
		Where: []WhereRule{{Path: "tags", Op: "contains", Value: "tag-x"}},
	})
	if containsPresentRes.MatchedCount != 1 || containsPresentRes.IndeterminateCount != 0 {
		t.Fatalf("expected determinate match for retained array element, got %+v", containsPresentRes)
	}

	// 2. Delivery originally recorded with pick: ["action"] (no dot-keys in summary),
	// after endpoint pick is cleared to empty: replaying rules on any other path
	// (not_exists, neq, eq) must be indeterminate, while rules on retained "action"
	// remain determinate.
	legacyPickedSummary := ApplyPick(map[string]any{
		"action": "opened",
		"pull_request": map[string]any{
			"draft":     true,
			"number":    float64(42),
			"merged_at": "2026-12-14T00:00:00Z",
		},
	}, []string{"action"})
	legacyDelivery := Delivery{
		ID:             "whd_legacy_pick_cleared",
		WebhookID:      epNoPick.ID,
		Status:         "accepted",
		PayloadSummary: legacyPickedSummary,
		ReceivedAt:     now,
	}
	for _, tc := range []struct {
		name string
		rule WhereRule
	}{
		{"neq_missing_path", WhereRule{Path: "pull_request.draft", Op: "neq", Value: true}},
		{"not_exists_missing_path", WhereRule{Path: "pull_request.merged_at", Op: "not_exists"}},
		{"eq_missing_path", WhereRule{Path: "pull_request.number", Op: "eq", Value: float64(42)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			res := CheckDeliveries(epNoPick, []Delivery{legacyDelivery}, FilterConfig{
				Where: []WhereRule{
					{Path: "action", Op: "eq", Value: "opened"},
					tc.rule,
				},
			})
			if res.TotalCount != 1 || res.MatchedCount != 0 || res.UnmatchedCount != 0 || res.IndeterminateCount != 1 {
				t.Fatalf("%s: expected indeterminate=1 matched=0 unmatched=0, got %+v", tc.name, res)
			}
			if !res.Items[0].Indeterminate || res.Items[0].Matched || !strings.Contains(res.Items[0].Note, tc.rule.Path) {
				t.Fatalf("%s: unexpected item %+v", tc.name, res.Items[0])
			}
		})
	}

	// Retained explicit null in payload_summary evaluates deterministically for not_exists/exists.
	explicitNullDelivery := Delivery{
		ID:        "whd_explicit_null",
		WebhookID: epNoPick.ID,
		Status:    "accepted",
		PayloadSummary: map[string]any{
			"action":                 "opened",
			"pull_request.merged_at": nil,
		},
		ReceivedAt: now,
	}
	nullMatchRes := CheckDeliveries(epNoPick, []Delivery{explicitNullDelivery}, FilterConfig{
		Where: []WhereRule{{Path: "pull_request.merged_at", Op: "not_exists"}},
	})
	if nullMatchRes.MatchedCount != 1 || nullMatchRes.IndeterminateCount != 0 {
		t.Fatalf("explicit null should deterministically satisfy not_exists, got %+v", nullMatchRes)
	}
}

func TestEvaluateFilterCheckRedactsNonSensitiveKeyAWSGitHubBasicOpenAIPEMAndPreservesBenignText(t *testing.T) {
	t.Parallel()

	secrets := map[string]string{
		"aws_akia":      "AKIAIOSFODNN7EXAMPLE",
		"aws_asia":      "ASIAIOSFODNN7EXAMPLE",
		"gh_pat_old":    "ghp_1234567890abcdef1234567890abcdef1234",
		"gh_oauth":      "gho_abcdef1234567890abcdef",
		"gh_fine_pat":   "github_pat_11AAAAAA0000000000_secretTokenValue",
		"basic_std":     "Basic dXNlcjpwYXNz",
		"basic_inline":  "Authorization: Basic YWRtaW46c2VjcmV0",
		"basic_opaque":  "Basic c2VjcmV0dG9rZW4xMjM0",
		"bearer_inline": "use Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature",
		"openai_key":    "sk-proj-1234567890abcdef1234",
		"stripe_key":    "sk_live_51abc1234567890",
		"pem_key":       "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----",
	}
	benign := map[string]string{
		"plain_basic": "basic plan upgraded",
		"basic_guide": "Basic setup guide",
		"region":      "asia-northeast1",
		"hyphen_word": "task-1234567890",
		"desk_word":   "desk-lamp-123456",
		"repo":        "oldwinter/linger",
		"action":      "opened",
	}

	doc := map[string]any{}
	for k, v := range secrets {
		doc["note_"+k] = v
	}
	for k, v := range benign {
		doc["info_"+k] = v
	}

	_, _, _, preview := EvaluateFilterCheck(doc, FilterConfig{})
	raw, err := json.Marshal(preview)
	if err != nil {
		t.Fatal(err)
	}
	serialized := string(raw)

	for k, secret := range secrets {
		if preview["note_"+k] != RedactedPreviewValue {
			t.Fatalf("expected note_%s (%q) to be redacted, got %v", k, secret, preview["note_"+k])
		}
		if strings.Contains(serialized, secret) {
			t.Fatalf("serialized preview leaked secret %s (%q): %s", k, secret, serialized)
		}
	}
	for k, expected := range benign {
		if preview["info_"+k] != expected {
			t.Fatalf("benign field info_%s was altered: got %v want %q", k, preview["info_"+k], expected)
		}
	}

	// subject_from pointing at a non-sensitive key carrying AWS/GitHub/Basic credentials must also be redacted.
	for _, subjectField := range []string{"note_aws_akia", "note_gh_pat_old", "note_basic_std", "note_openai_key"} {
		_, _, subj, _ := EvaluateFilterCheck(doc, FilterConfig{SubjectFrom: subjectField})
		if subj != RedactedPreviewValue {
			t.Fatalf("subject_from=%s leaked unredacted subject_key %q", subjectField, subj)
		}
	}
}

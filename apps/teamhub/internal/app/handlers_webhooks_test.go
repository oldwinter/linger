package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	teamhubapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestAgentWebhookHandleBijectionAndIsolation(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.Config{
			ExternalApps: config.ExternalAppsConfig{
				SecretEncryptionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
			},
		},
	}
	authAlice := webhook.Authority{TenantID: "tenant_a", OwnerActorID: "actor_alice"}
	authBob := webhook.Authority{TenantID: "tenant_a", OwnerActorID: "actor_bob"}
	authOtherTenant := webhook.Authority{TenantID: "tenant_b", OwnerActorID: "actor_alice"}
	idPattern := regexp.MustCompile(`^wh_[a-f0-9]{16,32}$`)

	for _, realID := range []string{
		"wh_0123456789abcdef0123456789abcdef",
		"wh_fedcba9876543210fedcba9876543210",
		"wh_0123456789abcdef",
		"wh_0123456789abcdef01",
	} {
		handle, err := a.encodeAgentWebhookID(authAlice, realID)
		if err != nil {
			t.Fatalf("encode(%q): %v", realID, err)
		}
		if !idPattern.MatchString(handle) {
			t.Fatalf("handle %q does not match WebhookId pattern", handle)
		}
		if handle == realID {
			t.Fatalf("agent handle must differ from real inbound hook ID %q", realID)
		}
		if len(handle) != len(realID) {
			t.Fatalf("handle len=%d want %d", len(handle), len(realID))
		}

		decoded, err := a.decodeAgentWebhookID(authAlice, handle)
		if err != nil {
			t.Fatalf("decode(%q): %v", handle, err)
		}
		if decoded != realID {
			t.Fatalf("round-trip decoded=%q want %q", decoded, realID)
		}

		// Cross-owner and cross-tenant isolation: same real ID produces distinct handles
		// and decoding under another scope never recovers realID.
		bobHandle, err := a.encodeAgentWebhookID(authBob, realID)
		if err != nil || bobHandle == handle {
			t.Fatalf("expected distinct handle for another owner: bob=%q alice=%q err=%v", bobHandle, handle, err)
		}
		otherTenantHandle, err := a.encodeAgentWebhookID(authOtherTenant, realID)
		if err != nil || otherTenantHandle == handle {
			t.Fatalf("expected distinct handle for another tenant: other=%q alice=%q err=%v", otherTenantHandle, handle, err)
		}
		wrongOwnerDecoded, err := a.decodeAgentWebhookID(authBob, handle)
		if err != nil || wrongOwnerDecoded == realID {
			t.Fatalf("cross-owner decode unexpectedly recovered real ID: decoded=%q err=%v", wrongOwnerDecoded, err)
		}
	}

	// Malformed handles return ErrNotFound.
	for _, bad := range []string{"", "not_a_hook", "wh_short", "wh_0123456789ABCDEF", "wh_0123456789abcde"} {
		if _, err := a.decodeAgentWebhookID(authAlice, bad); !errors.Is(err, webhook.ErrNotFound) {
			t.Fatalf("decode(%q) err=%v want ErrNotFound", bad, err)
		}
	}
}

func TestAgentWebhookEndpointModelRedactsIngestPathAndHidesRealID(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.Config{
			SigningKey: "test-signing-key-seed-for-webhook-handles",
		},
	}
	auth := webhook.Authority{TenantID: "tenant_1", OwnerActorID: "actor_human"}
	realID := "wh_0123456789abcdef0123456789abcdef"
	now := time.Now().UTC()
	ep := webhook.Endpoint{
		ID:               realID,
		TenantID:         auth.TenantID,
		OwnerActorID:     auth.OwnerActorID,
		Name:             "GitHub PRs",
		Adapter:          webhook.AdapterGitHub,
		SecretEpoch:      1,
		RateLimitPerHour: 200,
		Enabled:          true,
		CreatedByActorID: "actor_agent",
		CreatedAt:        now,
		UpdatedAt:        now,
	}

	// Human UI endpoint still exposes real ID and /hooks/v1/<id>.
	pub := publicWebhookEndpointModel(ep)
	if pub.Id != realID || pub.IngestPath != "/hooks/v1/"+realID {
		t.Fatalf("public model id=%q ingest_path=%q", pub.Id, pub.IngestPath)
	}

	// Agent API endpoint must expose opaque handle and UI-only redacted ingest_path.
	agentModel, err := a.agentWebhookEndpointModel(auth, ep)
	if err != nil {
		t.Fatalf("agentWebhookEndpointModel: %v", err)
	}
	if agentModel.Id == realID {
		t.Fatalf("agent model leaked real webhook ID %q", realID)
	}
	if agentModel.IngestPath != agentWebhookUIOnlyHint || strings.Contains(agentModel.IngestPath, "/hooks/v1/") {
		t.Fatalf("agent model ingest_path=%q want %q", agentModel.IngestPath, agentWebhookUIOnlyHint)
	}
	if !strings.Contains(agentWebhookUIOnlyHint, "LingerX UI") {
		t.Fatalf("agentWebhookUIOnlyHint=%q must reference LingerX UI", agentWebhookUIOnlyHint)
	}

	// Delivery projection must also use the opaque Agent handle, never raw realID.
	delivery := agentWebhookDeliveryModel(webhook.Delivery{
		ID:         "whd_0123456789abcdef0123456789abcdef",
		WebhookID:  realID,
		Adapter:    webhook.AdapterGitHub,
		Status:     "accepted",
		HTTPStatus: 202,
		ReceivedAt: now,
	}, agentModel.Id)
	if delivery.WebhookId != agentModel.Id || delivery.WebhookId == realID {
		t.Fatalf("delivery webhook_id=%q want opaque handle %q (not %q)", delivery.WebhookId, agentModel.Id, realID)
	}
}

func TestAgentWebhookHandleFailsClosedWithoutServerKey(t *testing.T) {
	t.Parallel()

	a := &App{}
	auth := webhook.Authority{TenantID: "tenant_1", OwnerActorID: "actor_human"}
	if _, err := a.encodeAgentWebhookID(auth, "wh_0123456789abcdef0123456789abcdef"); !errors.Is(err, webhook.ErrSecretStorageUnavailable) {
		t.Fatalf("encode without key err=%v want ErrSecretStorageUnavailable", err)
	}
	if _, err := a.decodeAgentWebhookID(auth, "wh_0123456789abcdef0123456789abcdef"); !errors.Is(err, webhook.ErrSecretStorageUnavailable) {
		t.Fatalf("decode without key err=%v want ErrSecretStorageUnavailable", err)
	}
}

func TestAgentWebhookCheckModelUsesOpaqueHandleAndOmitsSecrets(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.Config{
			SigningKey: "test-signing-key-seed-for-webhook-check",
		},
	}
	auth := webhook.Authority{TenantID: "tenant_1", OwnerActorID: "actor_human"}
	realID := "wh_0123456789abcdef0123456789abcdef"
	now := time.Now().UTC()
	model, err := a.agentWebhookCheckModel(auth, webhook.CheckResult{
		Endpoint: webhook.Endpoint{
			ID:      realID,
			Name:    "PR Alerts",
			Adapter: webhook.AdapterGitHub,
			Enabled: true,
			Filters: webhook.FilterConfig{SubjectFrom: "auth.secret"},
		},
		Mode:               "deliveries",
		TotalCount:         3,
		MatchedCount:       1,
		UnmatchedCount:     1,
		IndeterminateCount: 1,
		Items: []webhook.CheckItem{
			{
				DeliveryID:     "whd_1",
				OriginalStatus: "accepted",
				ReceivedAt:     &now,
				Matched:        true,
				Indeterminate:  false,
				FailedRules:    []webhook.WhereRuleFailure{},
				SubjectKey:     "must-be-redacted-subject-secret",
				PickedPreview: map[string]any{
					"action":      "opened",
					"secret_hash": "must-be-redacted-hash",
					"headers": map[string]any{
						"Authorization": "Bearer must-be-redacted-token",
					},
				},
			},
			{
				DeliveryID:     "whd_2",
				OriginalStatus: "filtered_out",
				ReceivedAt:     &now,
				Matched:        false,
				Indeterminate:  false,
				FailedRules: []webhook.WhereRuleFailure{
					{RuleIndex: 0, Path: "action", Op: "eq", Reason: "value did not equal expected rule value"},
				},
				PickedPreview: map[string]any{"action": "closed"},
			},
			{
				DeliveryID:     "whd_3",
				OriginalStatus: "signature_failed",
				ReceivedAt:     &now,
				Matched:        false,
				Indeterminate:  true,
				FailedRules:    []webhook.WhereRuleFailure{},
				PickedPreview:  map[string]any{},
				Note:           "indeterminate: delivery was rejected before payload parsing (signature_failed)",
			},
		},
	})
	if err != nil {
		t.Fatalf("agentWebhookCheckModel: %v", err)
	}
	if model.WebhookId == realID {
		t.Fatalf("check model leaked raw webhook ID %q", realID)
	}
	if model.IndeterminateCount != 1 || !model.Items[2].Indeterminate {
		t.Fatalf("expected indeterminate_count=1 and items[2].indeterminate=true, got %+v", model)
	}
	if model.Items[0].SubjectKey == nil || *model.Items[0].SubjectKey != webhook.RedactedPreviewValue {
		t.Fatalf("expected sensitive subject_key redacted, got %+v", model.Items[0].SubjectKey)
	}
	encoded, err := json.Marshal(model)
	if err != nil {
		t.Fatal(err)
	}
	raw := string(encoded)
	for _, forbidden := range []string{realID, "ingest_path", "/hooks/v1/", "must-be-redacted-hash", "must-be-redacted-token", "must-be-redacted-subject-secret"} {
		if strings.Contains(raw, forbidden) {
			t.Fatalf("webhook check JSON leaked forbidden token %q: %s", forbidden, raw)
		}
	}
}

func TestCheckAgentWebhookHTTPSizeLimitsAndDeepRedaction(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.Config{
			SigningKey: "test-signing-key-seed-for-webhook-check-http",
		},
	}
	auth := webhook.Authority{TenantID: "tenant_1", OwnerActorID: "actor_human", CreatedByActorID: "actor_agent"}
	realID := "wh_0123456789abcdef0123456789abcdef"
	handle, err := a.encodeAgentWebhookID(auth, realID)
	if err != nil {
		t.Fatalf("encodeAgentWebhookID: %v", err)
	}

	runner := func(_ context.Context, _ webhook.Authority, hookID string, input webhook.CheckInput) (webhook.CheckResult, error) {
		doc, decErr := webhook.DecodeCheckPayload(input.RawPayload)
		if decErr != nil {
			return webhook.CheckResult{}, decErr
		}
		filters := webhook.FilterConfig{}
		if input.Filters != nil {
			filters = *input.Filters
		}
		matched, failures, subject, preview := webhook.EvaluateFilterCheck(doc, filters)
		matchedCount := 0
		if matched {
			matchedCount = 1
		}
		return webhook.CheckResult{
			Endpoint:       webhook.Endpoint{ID: hookID, Name: "PR Alerts", Adapter: webhook.AdapterGitHub, Enabled: true},
			Mode:           "sample",
			TotalCount:     1,
			MatchedCount:   matchedCount,
			UnmatchedCount: 1 - matchedCount,
			Items: []webhook.CheckItem{{
				Matched:       matched,
				FailedRules:   failures,
				SubjectKey:    subject,
				PickedPreview: preview,
			}},
		}, nil
	}

	// 1. Exact 65536-byte sample payload wrapped in outer JSON (>65536 total bytes) returns 200 OK.
	const prefix = `{"action":"opened","blob":"`
	const suffix = `"}`
	exactPayload := prefix + strings.Repeat("a", webhook.MaxCheckPayloadBytes-len(prefix)-len(suffix)) + suffix
	if len(exactPayload) != webhook.MaxCheckPayloadBytes {
		t.Fatalf("exactPayload len=%d want %d", len(exactPayload), webhook.MaxCheckPayloadBytes)
	}
	exactEnvelope := `{"webhook_id":"` + handle + `","payload":` + exactPayload + `,"filters":{"where":[{"path":"action","op":"eq","value":"opened"}]}}`
	if len(exactEnvelope) <= webhook.MaxCheckPayloadBytes {
		t.Fatalf("expected outer envelope > %d bytes, got %d", webhook.MaxCheckPayloadBytes, len(exactEnvelope))
	}
	{
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/webhooks/check", bytes.NewBufferString(exactEnvelope))
		c.Request.Header.Set("Content-Type", "application/json")
		a.checkAgentWebhookWithRunner(c, auth, runner)
		if rec.Code != http.StatusOK {
			t.Fatalf("exact 65536-byte sample status=%d want 200 body=%s", rec.Code, rec.Body.String())
		}
		var resp teamhubapi.AgentWebhookCheckResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.MatchedCount != 1 || resp.TotalCount != 1 || resp.IndeterminateCount != 0 {
			t.Fatalf("unexpected 64KiB check response: %+v", resp)
		}
	}

	// 2. 65537-byte sample payload (within 256 KiB outer envelope) returns 400 Bad Request.
	overPayload := prefix + strings.Repeat("a", webhook.MaxCheckPayloadBytes+1-len(prefix)-len(suffix)) + suffix
	if len(overPayload) != webhook.MaxCheckPayloadBytes+1 {
		t.Fatalf("overPayload len=%d want %d", len(overPayload), webhook.MaxCheckPayloadBytes+1)
	}
	overEnvelope := `{"webhook_id":"` + handle + `","payload":` + overPayload + `}`
	{
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/webhooks/check", bytes.NewBufferString(overEnvelope))
		c.Request.Header.Set("Content-Type", "application/json")
		a.checkAgentWebhookWithRunner(c, auth, runner)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("65537-byte sample status=%d want 400 body=%s", rec.Code, rec.Body.String())
		}
	}

	// 3. Outer HTTP request exceeding 256 KiB returns 413 Request Entity Too Large.
	hugeEnvelope := `{"webhook_id":"` + handle + `","payload":{"x":"` + strings.Repeat("b", webhook.MaxCheckRequestBytes) + `"}}`
	{
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/webhooks/check", bytes.NewBufferString(hugeEnvelope))
		c.Request.Header.Set("Content-Type", "application/json")
		a.checkAgentWebhookWithRunner(c, auth, runner)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("oversized outer request status=%d want 413 body=%s", rec.Code, rec.Body.String())
		}
	}

	// 4. Synthetic sample with top-level secret_hash, nested auth.secret, and headers.Authorization
	// leaks 0 secrets anywhere in the entire serialized JSON response — including when subject_from
	// targets sensitive fields like auth.secret or headers.Authorization.
	for _, subjectFrom := range []string{"", "auth.secret", "headers.Authorization"} {
		filtersClause := ""
		if subjectFrom != "" {
			filtersClause = `,"filters":{"subject_from":"` + subjectFrom + `"}`
		}
		secretEnvelope := `{"webhook_id":"` + handle + `","payload":{"action":"opened","secret_hash":"top_secret_hash_val","auth":{"secret":"nested_secret_val"},"headers":{"Authorization":"Bearer nested_auth_val"}}` + filtersClause + `}`
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/webhooks/check", bytes.NewBufferString(secretEnvelope))
		c.Request.Header.Set("Content-Type", "application/json")
		a.checkAgentWebhookWithRunner(c, auth, runner)
		if rec.Code != http.StatusOK {
			t.Fatalf("secret redaction test (subject_from=%q) status=%d want 200 body=%s", subjectFrom, rec.Code, rec.Body.String())
		}
		rawResp := rec.Body.String()
		for _, leaked := range []string{"top_secret_hash_val", "nested_secret_val", "nested_auth_val", realID} {
			if strings.Contains(rawResp, leaked) {
				t.Fatalf("HTTP webhook check response (subject_from=%q) leaked %q: %s", subjectFrom, leaked, rawResp)
			}
		}
		if subjectFrom != "" {
			var resp teamhubapi.AgentWebhookCheckResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
			if len(resp.Items) != 1 || resp.Items[0].SubjectKey == nil || *resp.Items[0].SubjectKey != webhook.RedactedPreviewValue {
				t.Fatalf("subject_from=%q: expected redacted subject_key, got %+v", subjectFrom, resp.Items)
			}
		}
	}
}

func TestListAgentWebhookDeliveriesRedactsCredentialsSubjectAndRealHookID(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.Config{
			SigningKey: "test-signing-key-seed-for-webhook-deliveries",
		},
	}
	auth := webhook.Authority{TenantID: "tenant_1", OwnerActorID: "actor_human", CreatedByActorID: "actor_agent"}
	realID := "wh_0123456789abcdef0123456789abcdef"
	handle, err := a.encodeAgentWebhookID(auth, realID)
	if err != nil {
		t.Fatalf("encodeAgentWebhookID: %v", err)
	}
	now := time.Now().UTC()

	forbiddenSecrets := []string{
		realID,
		"/hooks/v1/",
		"Bearer super_secret_delivery_jwt",
		"sk_live_secret_api_key_999",
		"whsec_delivery_signing_secret_123",
		"whsec_subject_secret_456",
		"raw_sensitive_subject_value_789",
		"AKIAIOSFODNN7EXAMPLE",
		"ghp_1234567890abcdef1234567890abcdef1234",
		"github_pat_11AAAAAA_secret_token",
		"Basic dXNlcjpwYXNz",
		"sk-proj-secret1234567890",
		"BEGIN RSA PRIVATE KEY",
	}

	runner := func(_ context.Context, _ webhook.Authority, hookID string, _ int) (webhook.Endpoint, []webhook.Delivery, error) {
		if hookID != realID {
			t.Fatalf("runner received hookID=%q want %q", hookID, realID)
		}
		ep := webhook.Endpoint{
			ID:      realID,
			Name:    "Delivery Hook",
			Adapter: webhook.AdapterStandard,
			Enabled: true,
			Filters: webhook.FilterConfig{SubjectFrom: "auth.secret"},
		}
		deliveries := []webhook.Delivery{
			{
				ID:         "whd_secret_1",
				WebhookID:  realID,
				Adapter:    webhook.AdapterStandard,
				EventType:  "push",
				SubjectKey: "whsec_subject_secret_456",
				Status:     "accepted",
				HTTPStatus: 202,
				PayloadSummary: map[string]any{
					"action":      "opened",
					"api_key":     "sk_live_secret_api_key_999",
					"ingest_path": "/hooks/v1/" + realID,
					"headers": map[string]any{
						"Authorization": "Bearer super_secret_delivery_jwt",
					},
					"note":        "whsec_delivery_signing_secret_123",
					"hook_ref":    "triggered " + realID,
					"aws_note":    "AKIAIOSFODNN7EXAMPLE",
					"gh_note":     "ghp_1234567890abcdef1234567890abcdef1234",
					"gh_pat_note": "github_pat_11AAAAAA_secret_token",
					"basic_note":  "Basic dXNlcjpwYXNz",
					"openai_note": "sk-proj-secret1234567890",
					"pem_note":    "-----BEGIN RSA PRIVATE KEY-----\nMIIEtest\n-----END RSA PRIVATE KEY-----",
					"benign_note": "basic plan upgraded",
				},
				ReceivedAt: now,
			},
			{
				ID:         "whd_secret_2",
				WebhookID:  realID,
				Adapter:    webhook.AdapterStandard,
				EventType:  "whsec_delivery_signing_secret_123",
				SubjectKey: "raw_sensitive_subject_value_789",
				Status:     "filtered_out",
				HTTPStatus: 202,
				PayloadSummary: map[string]any{
					"repository": map[string]any{"full_name": "oldwinter/linger"},
					"items":      []any{"/hooks/v1/" + realID, realID},
				},
				ReceivedAt: now,
			},
		}
		return ep, deliveries, nil
	}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/webhooks/deliveries", bytes.NewBufferString(`{"webhook_id":"`+handle+`","limit":10}`))
	c.Request.Header.Set("Content-Type", "application/json")
	a.listAgentWebhookDeliveriesWithRunner(c, auth, runner)

	if rec.Code != http.StatusOK {
		t.Fatalf("listAgentWebhookDeliveries status=%d want 200 body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control=%q want no-store", got)
	}
	rawBody := rec.Body.String()
	for _, secret := range forbiddenSecrets {
		if strings.Contains(rawBody, secret) {
			t.Fatalf("POST /api/agent/v1/webhooks/deliveries leaked forbidden token %q in response: %s", secret, rawBody)
		}
	}

	var resp teamhubapi.WebhookDeliveryList
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if len(resp.Items) != 2 {
		t.Fatalf("items len=%d want 2", len(resp.Items))
	}
	for i, item := range resp.Items {
		if item.WebhookId != handle || item.WebhookId == realID {
			t.Fatalf("item[%d].webhook_id=%q want opaque handle %q (not %q)", i, item.WebhookId, handle, realID)
		}
		if item.SubjectKey == nil || *item.SubjectKey != webhook.RedactedPreviewValue {
			t.Fatalf("item[%d].subject_key=%v want %q", i, item.SubjectKey, webhook.RedactedPreviewValue)
		}
	}
	if resp.Items[0].PayloadSummary["action"] != "opened" || resp.Items[0].PayloadSummary["benign_note"] != "basic plan upgraded" {
		t.Fatalf("benign fields were altered in delivery summary: %+v", resp.Items[0].PayloadSummary)
	}
	if resp.Items[1].EventType == nil || *resp.Items[1].EventType != webhook.RedactedPreviewValue {
		t.Fatalf("expected secret-carrying event_type redacted, got %v", resp.Items[1].EventType)
	}
}

func TestCheckAgentWebhookHTTPDetectsNonSensitiveKeyAWSGitHubBasicAndRawHookID(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.Config{
			SigningKey: "test-signing-key-seed-for-webhook-check-secrets",
		},
	}
	auth := webhook.Authority{TenantID: "tenant_1", OwnerActorID: "actor_human", CreatedByActorID: "actor_agent"}
	realID := "wh_fedcba9876543210fedcba9876543210"
	handle, err := a.encodeAgentWebhookID(auth, realID)
	if err != nil {
		t.Fatalf("encodeAgentWebhookID: %v", err)
	}

	runner := func(_ context.Context, _ webhook.Authority, hookID string, input webhook.CheckInput) (webhook.CheckResult, error) {
		doc, decErr := webhook.DecodeCheckPayload(input.RawPayload)
		if decErr != nil {
			return webhook.CheckResult{}, decErr
		}
		matched, failures, subject, preview := webhook.EvaluateFilterCheck(doc, webhook.FilterConfig{})
		return webhook.CheckResult{
			Endpoint:     webhook.Endpoint{ID: hookID, Name: "Check Secrets", Adapter: webhook.AdapterStandard, Enabled: true},
			Mode:         "sample",
			TotalCount:   1,
			MatchedCount: 1,
			Items: []webhook.CheckItem{{
				Matched:       matched,
				FailedRules:   failures,
				SubjectKey:    subject,
				PickedPreview: preview,
			}},
		}, nil
	}

	payload := map[string]any{
		"webhook_id": handle,
		"payload": map[string]any{
			"note":    "AKIAIOSFODNN7EXAMPLE",
			"summary": "ghp_1234567890abcdef1234567890abcdef1234",
			"detail":  "Basic dXNlcjpwYXNz",
			"raw_ref": "hook " + realID,
			"safe":    "basic plan ok",
		},
	}
	body, _ := json.Marshal(payload)

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/webhooks/check", bytes.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	a.checkAgentWebhookWithRunner(c, auth, runner)

	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d want 200 body=%s", rec.Code, rec.Body.String())
	}
	raw := rec.Body.String()
	for _, secret := range []string{"AKIAIOSFODNN7EXAMPLE", "ghp_1234567890abcdef1234567890abcdef1234", "dXNlcjpwYXNz", realID} {
		if strings.Contains(raw, secret) {
			t.Fatalf("/webhooks/check leaked %q: %s", secret, raw)
		}
	}
	if !strings.Contains(raw, "basic plan ok") {
		t.Fatalf("expected benign text preserved, got: %s", raw)
	}
}

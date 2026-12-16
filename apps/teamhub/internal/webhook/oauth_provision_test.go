package webhook

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestValidatePublicWebhookOrigin(t *testing.T) {
	t.Parallel()

	rejected := []string{
		"",
		"http://example.com",
		"https://localhost:3000",
		"https://sub.localhost",
		"https://127.0.0.1:8443",
		"https://[::1]:8443",
		"https://192.168.1.25",
		"https://10.0.0.5",
		"https://172.16.0.9",
		"https://linger.local",
		"ftp://example.com",
		"https://100.64.0.1", "https://100.127.255.254", "https://0.0.0.1", "https://0.0.0.0",
		"https://192.0.0.1", "https://192.0.2.1", "https://198.18.0.1", "https://198.19.255.255",
		"https://198.51.100.1", "https://203.0.113.1", "https://240.0.0.1", "https://255.255.255.255",
		"https://127.0.0.1", "https://10.0.0.1", "https://169.254.169.254", "https://224.0.0.1",
		"https://[::]", "https://[fc00::1]", "https://[fe80::1]", "https://[ff02::1]", "https://[2001:db8::1]",
		"https://[::ffff:100.64.0.1]", "https://[::ffff:0.0.0.1]", "https://[::ffff:192.0.2.1]",
		"https://127.1", "https://100.64.0.1.", "https://localhost.",
	}
	for _, raw := range rejected {
		if _, err := validatePublicWebhookOrigin(raw, false); err == nil {
			t.Errorf("validatePublicWebhookOrigin(%q) = nil, want error", raw)
		}
	}

	for _, raw := range []string{"https://8.8.8.8", "https://[2606:4700:4700::1111]", "https://[::ffff:8.8.8.8]"} {
		if got, err := validatePublicWebhookOrigin(raw, false); err != nil || got != raw {
			t.Errorf("public origin %q = %q, %v", raw, got, err)
		}
	}

	got, err := validatePublicWebhookOrigin("https://teamhub.example.com/base/", false)
	if err != nil {
		t.Fatalf("validatePublicWebhookOrigin valid HTTPS failed: %v", err)
	}
	if got != "https://teamhub.example.com" {
		t.Fatalf("origin = %q, want https://teamhub.example.com", got)
	}
}

func TestExtractProvisionTargetsFromCadence(t *testing.T) {
	t.Parallel()

	cadence := reminder.Cadence{
		Kind: "event_listener",
		EventRules: []reminder.EventRule{
			{Source: "github", Event: "pr_opened", In: []string{"Acme/Web", "acme/web"}},
			{Source: "github", Event: "comment", Subject: "acme/api#42"},
			{Source: "linear", Event: "assigned", In: []string{"ENG"}},
			{Source: "linear", Event: "mentioned"},
			{Source: "slack", Event: "message", In: []string{"ops"}},
		},
	}
	targets := extractProvisionTargetsFromCadence(cadence)
	want := []provisionTarget{
		{provider: "github", scope: "acme/web"},
		{provider: "github", scope: "acme/api"},
		{provider: "linear", scope: "eng"},
		{provider: "linear", scope: "*"},
	}
	if len(targets) != len(want) {
		t.Fatalf("targets = %+v, want %+v", targets, want)
	}
	for i := range want {
		if targets[i] != want[i] {
			t.Fatalf("targets[%d] = %+v, want %+v", i, targets[i], want[i])
		}
	}

	onceWait := reminder.Cadence{
		Kind:            "once_wait",
		WaitEventSource: "github",
		WaitEventKey:    "Acme/API#99",
	}
	owTargets := extractProvisionTargetsFromCadence(onceWait)
	if len(owTargets) != 1 || owTargets[0] != (provisionTarget{provider: "github", scope: "acme/api"}) {
		t.Fatalf("once_wait targets = %+v", owTargets)
	}
}

func TestEnsureManagedOAuthWebhookAirGapHardBlockAndLoopbackDegradation(t *testing.T) {
	var outboundHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		outboundHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	client, err := composio.New(composio.Config{
		EnvironmentKey: "test",
		BaseURL:        srv.URL,
		APIKey:         "test-api-key",
		HTTPClient:     srv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}

	var ledger networkactivity.Ledger
	svc := New(nil, nil, nil)
	svc.SetOAuthProvisioning(client, "https://teamhub.example.com", &ledger)

	// 1. Air-Gapped Mode MUST hard-block before dialing and log a 0-byte blocked event.
	prevAirgap := airgap.Enabled()
	_, _ = airgap.SetEnabled(true, "test", false)
	defer func() { _, _ = airgap.SetEnabled(prevAirgap, "test_restore", false) }()

	summary := svc.EnsureManagedOAuthWebhook(t.Context(), ProvisionRequest{
		TenantID:       "tenant_1",
		OwnerActorID:   "actor_1",
		OwnerAccountID: "acct_1",
		Provider:       "github",
		TargetScope:    "acme/linger",
	})
	if summary.Status != ProvisionStatusAirGappedBlocked {
		t.Fatalf("status = %q, want %q", summary.Status, ProvisionStatusAirGappedBlocked)
	}
	if outboundHits.Load() != 0 {
		t.Fatalf("air-gapped mode made %d outbound calls, want 0", outboundHits.Load())
	}
	if ledger.BlockedCount("acct_1", networkactivity.ReasonBlockedByAirgap) == 0 {
		t.Fatalf("expected blocked_by_airgap event recorded in network activity ledger")
	}
	if strings.Contains(summary.Hint, "wh_") || strings.Contains(summary.Hint, "ingest") {
		t.Fatalf("summary leaked webhook internals: %+v", summary)
	}

	// 2. Disable Air-Gapped Mode, configure loopback public URL -> degrades cleanly to manual_required.
	_, _ = airgap.SetEnabled(false, "test_off", false)
	svc.SetOAuthProvisioning(client, "http://localhost:3000", &ledger)
	manual := svc.EnsureManagedOAuthWebhook(t.Context(), ProvisionRequest{
		TenantID:       "tenant_1",
		OwnerActorID:   "actor_1",
		OwnerAccountID: "acct_1",
		Provider:       "linear",
		TargetScope:    "eng",
	})
	if manual.Status != ProvisionStatusManualRequired {
		t.Fatalf("loopback status = %q, want %q", manual.Status, ProvisionStatusManualRequired)
	}
	if outboundHits.Load() != 0 {
		t.Fatalf("loopback origin made %d outbound calls, want 0", outboundHits.Load())
	}
}

func TestComposioGitHubAndLinearWebhookProxyWithMockServer(t *testing.T) {
	t.Parallel()

	var (
		ghCreateCalls int32
		ghDeleteCalls int32
		linQueryCalls int32
		linCreateHook int32
		linCreateCmt  int32
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Endpoint string          `json:"endpoint"`
			Method   string          `json:"method"`
			Body     json.RawMessage `json:"body"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode proxy request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case req.Endpoint == "/repos/acme/linger/hooks" && req.Method == http.MethodPost:
			atomic.AddInt32(&ghCreateCalls, 1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": 201,
				"data":   map[string]any{"id": 98765, "active": true, "events": []string{"pull_request"}, "config": map[string]any{"url": "https://teamhub.example.com/hooks/v1/wh_1"}},
			})
		case req.Endpoint == "/repos/acme/linger/hooks/98765" && req.Method == http.MethodDelete:
			atomic.AddInt32(&ghDeleteCalls, 1)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": 204, "data": map[string]any{}})
		case req.Endpoint == "/graphql" && req.Method == http.MethodPost:
			var gql struct {
				Query string `json:"query"`
			}
			_ = json.Unmarshal(req.Body, &gql)
			switch {
			case strings.Contains(gql.Query, "ListTeams"):
				atomic.AddInt32(&linQueryCalls, 1)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": 200,
					"data": map[string]any{
						"data": map[string]any{
							"teams": map[string]any{"nodes": []any{map[string]any{"id": "team-uuid-eng", "key": "ENG", "name": "Engineering"}}},
						},
					},
				})
			case strings.Contains(gql.Query, "webhookCreate"):
				atomic.AddInt32(&linCreateHook, 1)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": 200,
					"data": map[string]any{
						"data": map[string]any{
							"webhookCreate": map[string]any{
								"success": true,
								"webhook": map[string]any{"id": "lin_wh_1", "label": "Managed Linear", "url": "https://teamhub.example.com/hooks/v1/wh_2", "enabled": true, "team": map[string]any{"id": "team-uuid-eng"}},
							},
						},
					},
				})
			case strings.Contains(gql.Query, "ResolveIssue"):
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": 200,
					"data":   map[string]any{"data": map[string]any{"issue": map[string]any{"id": "iss_uuid_42", "identifier": "ENG-42"}}},
				})
			case strings.Contains(gql.Query, "commentCreate"):
				atomic.AddInt32(&linCreateCmt, 1)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": 200,
					"data":   map[string]any{"data": map[string]any{"commentCreate": map[string]any{"success": true, "comment": map[string]any{"id": "lin_cmt_999"}}}},
				})
			default:
				w.WriteHeader(http.StatusBadRequest)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client, err := composio.New(composio.Config{
		EnvironmentKey: "test",
		BaseURL:        srv.URL,
		APIKey:         "test-api-key",
		HTTPClient:     srv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	client.SetConnectionAuthority(func(_ context.Context, upstreamID string) (composio.ConnectionBinding, error) {
		return composio.ConnectionBinding{UserID: "test:acct_1"}, nil
	})

	ghHook, err := client.CreateGitHubRepoWebhook(t.Context(), "ca_gh", "acme", "linger", "https://teamhub.example.com/hooks/v1/wh_1", "sec_1", nil)
	if err != nil || ghHook.ID != "98765" {
		t.Fatalf("CreateGitHubRepoWebhook = %+v, err = %v", ghHook, err)
	}
	if err := client.DeleteGitHubRepoWebhook(t.Context(), "ca_gh", "acme", "linger", ghHook.ID); err != nil {
		t.Fatalf("DeleteGitHubRepoWebhook failed: %v", err)
	}
	team, err := client.ResolveLinearTeam(t.Context(), "ca_lin", "ENG")
	if err != nil || team.ID != "team-uuid-eng" {
		t.Fatalf("ResolveLinearTeam = %+v, err = %v", team, err)
	}
	linHook, err := client.CreateLinearWebhook(t.Context(), "ca_lin", "https://teamhub.example.com/hooks/v1/wh_2", "sec_2", "Managed Linear", team.ID, nil)
	if err != nil || linHook.ID != "lin_wh_1" {
		t.Fatalf("CreateLinearWebhook = %+v, err = %v", linHook, err)
	}
	cmtID, err := client.CreateLinearIssueComment(t.Context(), "ca_lin", "ENG-42", "Routine summary")
	if err != nil || cmtID != "lin_cmt_999" {
		t.Fatalf("CreateLinearIssueComment = %q, err = %v", cmtID, err)
	}
	if atomic.LoadInt32(&ghCreateCalls) != 1 || atomic.LoadInt32(&ghDeleteCalls) != 1 || atomic.LoadInt32(&linQueryCalls) != 1 || atomic.LoadInt32(&linCreateHook) != 1 || atomic.LoadInt32(&linCreateCmt) != 1 {
		t.Fatalf("unexpected call counts: ghCreate=%d ghDel=%d linTeams=%d linHook=%d linCmt=%d", ghCreateCalls, ghDeleteCalls, linQueryCalls, linCreateHook, linCreateCmt)
	}
}

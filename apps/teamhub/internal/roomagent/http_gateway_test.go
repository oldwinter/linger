package roomagent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestHTTPGatewayReadsRuntimeHistoryWithoutReinterpretingIt(t *testing.T) {
	contextKey := `["meta","agent-management-1","room","room_1"]`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer service-secret" {
			t.Fatalf("request=%s %s authorization=%q", r.Method, r.URL.Path, r.Header.Get("Authorization"))
		}
		var target struct {
			TenantID   string `json:"tenant_id"`
			ContextKey string `json:"context_key"`
			Cursor     string `json:"cursor"`
			Limit      int    `json:"limit"`
			Ref        struct {
				Kind    string `json:"kind"`
				AgentID string `json:"agent_id"`
				RoomID  string `json:"room_id"`
			} `json:"ref"`
		}
		if err := json.NewDecoder(r.Body).Decode(&target); err != nil {
			t.Fatal(err)
		}
		if target.TenantID != "tenant_1" || target.ContextKey != contextKey || target.Ref.Kind != "meta" ||
			target.Ref.AgentID != "agent-management-1" || target.Ref.RoomID != "room_1" {
			t.Fatalf("target=%+v", target)
		}
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/v1/agent-debug/history:read" {
			t.Fatalf("unexpected AgentManagement route %q", r.URL.Path)
		}
		if target.Cursor != "cursor-current" || target.Limit != 75 {
			t.Fatalf("history page options=%+v", target)
		}
		_, _ = w.Write([]byte(`{"status":"available","provider_kind":"codex","source":"codex_rollout","snapshot":{"id":"snapshot-1","thread_id":"thread-1","captured_at":"2026-08-24T12:00:00Z","record_count":1,"tail_state":"clean"},"instructions":{"status":"available","source":"codex_rollout","blocks":[{"record_ordinal":0,"record_type":"session_meta","field":"instructions","text":"Sanitized system prompt"}]},"records":[{"ordinal":0,"category":"tool_call","native_type":"response_item.function_call","tool_call_id":"call-1","native_record":{"type":"response_item"},"redacted_fields":[]}],"previous_cursor":"cursor-prev"}`))
	}))
	t.Cleanup(server.Close)
	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}
	target := RuntimeContextTarget{
		TenantID: "tenant_1", ContextKey: contextKey,
		Ref: RuntimeContextRef{Kind: "meta", AgentID: "agent-management-1", RoomID: "room_1"},
	}

	cursor, limit := "cursor-current", 75
	history, err := gateway.ReadRuntimeHistory(context.Background(), target, RuntimeHistoryReadOptions{Cursor: &cursor, Limit: &limit})
	if err != nil || history.ProviderKind != "codex" ||
		len(history.Records) != 1 || history.Records[0].ToolCallID != "call-1" || history.PreviousCursor != "cursor-prev" ||
		history.Instructions == nil || history.Instructions.Status != "available" ||
		history.Instructions.Source != "codex_rollout" || len(history.Instructions.Blocks) != 1 ||
		history.Instructions.Blocks[0].Text != "Sanitized system prompt" {
		t.Fatalf("history=%+v err=%v", history, err)
	}
}

func TestHTTPGatewayRejectsInvalidRuntimeQueriesBeforeCallingAgentManagement(t *testing.T) {
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		requests++
	}))
	t.Cleanup(server.Close)
	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}
	target := RuntimeContextTarget{
		TenantID: "tenant_1", ContextKey: `["meta","agent-management-1","room","room_1"]`,
		Ref: RuntimeContextRef{Kind: "meta", AgentID: "agent-management-1", RoomID: "room_1"},
	}

	invalid := target
	invalid.Ref.TaskID = "task_1"
	if _, err := gateway.ReadRuntimeHistory(context.Background(), invalid, RuntimeHistoryReadOptions{}); err == nil {
		t.Fatal("meta Context with a task identity was accepted")
	}
	roomless := target
	roomless.ContextKey, roomless.Ref.RoomID = `["meta","agent-management-1"]`, ""
	if _, err := gateway.ReadRuntimeHistory(context.Background(), roomless, RuntimeHistoryReadOptions{}); err == nil {
		t.Fatal("meta Context without a Room was accepted")
	}
	if _, err := gateway.CancelRun(context.Background(), RunCancelCommand{
		RequestID: "request_1", RunID: "run_1", AgentID: "agent-management-1",
	}); err == nil {
		t.Fatal("Run cancel for a meta Context without a Room was accepted")
	}
	if requests != 0 {
		t.Fatalf("invalid requests reached AgentManagement: %d", requests)
	}
}

func TestRuntimeContextRefEncodesAlterEgoTaskIdentity(t *testing.T) {
	ref, err := runtimeContextRef(RuntimeContextTarget{
		TenantID: "tenant_1", ContextKey: `["alter_ego","agent-management-1","task_1"]`,
		Ref: RuntimeContextRef{Kind: "alter_ego", AgentID: "agent-management-1", TaskID: "task_1"},
	})
	if err != nil {
		t.Fatal(err)
	}
	variant, err := ref.AsAgentRuntimeContextRef1()
	if err != nil || variant.Kind != "alter_ego" || variant.AgentId != "agent-management-1" || variant.TaskId != "task_1" {
		t.Fatalf("variant=%+v err=%v", variant, err)
	}
}

func TestRuntimeContextRefEncodesDocumentIdentity(t *testing.T) {
	ref, err := runtimeContextRef(RuntimeContextTarget{
		TenantID: "tenant_1", ContextKey: `["document","agent-management-1","document_1"]`,
		Ref: RuntimeContextRef{Kind: "document", AgentID: "agent-management-1", DocumentID: "document_1"},
	})
	if err != nil {
		t.Fatal(err)
	}
	variant, err := ref.AsAgentRuntimeContextRef2()
	if err != nil || variant.Kind != "document" || variant.AgentId != "agent-management-1" || variant.DocumentId != "document_1" {
		t.Fatalf("variant=%+v err=%v", variant, err)
	}
}

func TestHTTPGatewayScansOwnedLocalComputerSkills(t *testing.T) {
	expiresAt := time.Date(2026, time.August, 17, 10, 0, 0, 0, time.UTC)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/tenants/tenant_1/owners/actor_owner/local-computers/computer_1/skill-scans" {
			t.Fatalf("request=%s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer service-secret" {
			t.Fatalf("authorization=%q", r.Header.Get("Authorization"))
		}
		var body struct {
			RequestID   string    `json:"request_id"`
			ScanID      string    `json:"scan_id"`
			RuntimeType string    `json:"runtime_type"`
			ExpiresAt   time.Time `json:"expires_at"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body.RequestID != "command_scan_1" || body.ScanID != "scan_1" || body.RuntimeType != "codex" || !body.ExpiresAt.Equal(expiresAt) {
			t.Fatalf("body=%+v", body)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"scan_id":"scan_1","computer_id":"computer_1","runtime_type":"codex","expires_at":"2026-08-17T10:00:00Z","items":[{"candidate_ref":"candidate_1","name":"review-skill","description":"Review changes","package_sha256":"` + strings.Repeat("a", 64) + `","file_count":2,"size_bytes":128,"normalizations":[],"risk_flags":["contains_scripts"],"importability":"ready"},{"candidate_ref":"candidate_unsupported","name":"legacy-skill","description":"This local Skill cannot be imported safely.","package_sha256":"` + strings.Repeat("0", 64) + `","file_count":1,"size_bytes":1,"normalizations":[],"risk_flags":[],"importability":"unsupported","error_code":"LOCAL_SKILL_FRONTMATTER_UNSUPPORTED","error_detail":"SKILL.md contains unsupported frontmatter fields","manifest_excerpt":"---\\nname: legacy-skill\\nversion: 1.0.0\\n---\\n"}]}`))
	}))
	t.Cleanup(server.Close)
	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}

	result, err := gateway.ScanLocalSkills(context.Background(), LocalSkillScanCommand{
		TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1",
		CommandID: "command_scan_1", ScanID: "scan_1", RuntimeType: "codex", ExpiresAt: expiresAt,
	})
	if err != nil || len(result.Items) != 2 || result.Items[0].CandidateRef != "candidate_1" ||
		result.Items[0].Importability != "ready" || strings.Join(result.Items[0].RiskFlags, ",") != "contains_scripts" {
		t.Fatalf("result=%+v err=%v", result, err)
	}
	if result.Items[1].ErrorDetail != "SKILL.md contains unsupported frontmatter fields" ||
		!strings.Contains(result.Items[1].ManifestExcerpt, "version: 1.0.0") {
		t.Fatalf("unsupported candidate=%+v", result.Items[1])
	}
}

func TestHTTPGatewayNotifiesAgentRegistrationChange(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/agents/agent-local/registration-changes" {
			t.Fatalf("request=%s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer service-secret" {
			t.Fatalf("authorization=%q", r.Header.Get("Authorization"))
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(server.Close)
	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}
	if err := gateway.NotifyAgentRegistrationChanged(context.Background(), "agent-local"); err != nil {
		t.Fatal(err)
	}
	if err := gateway.NotifyAgentRegistrationChanged(context.Background(), "not a valid id"); err == nil {
		t.Fatal("an invalid Agent ID was sent")
	}
}

func TestHTTPGatewayPackagesLocalSkillAndMapsErrors(t *testing.T) {
	expiresAt := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	expectedDigest := strings.Repeat("a", 64)
	mode := "ok"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/tenants/tenant_1/owners/actor_owner/local-computers/computer_1/skill-packages" {
			t.Fatalf("unexpected request=%s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer service-secret" {
			t.Fatalf("authorization=%q", r.Header.Get("Authorization"))
		}
		w.Header().Set("Content-Type", "application/json")
		switch mode {
		case "ok":
			_, _ = w.Write([]byte(`{"computer_id":"computer_1","runtime_type":"codex","skill_name":"review-skill","description":"Review changes","package_sha256":"` + expectedDigest + `","file_count":2,"size_bytes":128,"risk_flags":["contains_scripts"],"archive_zip_base64":"UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA=="}`))
		case "not_found":
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_SKILL_NOT_FOUND","message":"Local Skill was not found"}}`))
		case "secret":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_SKILL_SECRET_FILE_UNSUPPORTED","message":"Local Skill contains a hidden or secret file"}}`))
		case "too_large":
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_SKILL_LIMIT_EXCEEDED","message":"Archive too large"}}`))
		case "upgrade":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"local_skill_capability_unavailable","message":"Upgrade Local Computer"}}`))
		case "upgrade_upper":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_SKILL_CAPABILITY_UNAVAILABLE","message":"Upgrade Local Computer to import local Skills"}}`))
		case "upgrade_legacy_empty":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{}`))
		case "runtime_unavailable":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_RUNTIME_UNAVAILABLE","message":"antigravity unavailable at /Users/alice/.secret"}}`))
		}
	}))
	t.Cleanup(server.Close)
	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}

	cmd := LocalSkillPackageCommand{
		TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1",
		CommandID: "cmd_pkg_1", RuntimeType: "codex", SkillName: "review-skill",
		ExpectedPackageSHA256: expectedDigest, ExpiresAt: expiresAt,
	}
	archive, err := gateway.PackageLocalSkill(context.Background(), cmd)
	if err != nil || archive.SkillName != "review-skill" || archive.PackageSHA256 != expectedDigest ||
		strings.Join(archive.RiskFlags, ",") != "contains_scripts" {
		t.Fatalf("archive=%+v err=%v", archive, err)
	}

	mode = "not_found"
	if _, err := gateway.PackageLocalSkill(context.Background(), cmd); !errors.Is(err, ErrLocalSkillNotFound) {
		t.Fatalf("expected ErrLocalSkillNotFound, got %v", err)
	}

	mode = "secret"
	var pkgErr *LocalSkillPackageError
	if _, err := gateway.PackageLocalSkill(context.Background(), cmd); !errors.As(err, &pkgErr) || pkgErr.Code != "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED" {
		t.Fatalf("expected LocalSkillPackageError secret code, got %v", err)
	}

	mode = "too_large"
	if _, err := gateway.PackageLocalSkill(context.Background(), cmd); !errors.Is(err, ErrLocalSkillPackageTooLarge) {
		t.Fatalf("expected ErrLocalSkillPackageTooLarge, got %v", err)
	}

	mode = "upgrade"
	if _, err := gateway.PackageLocalSkill(context.Background(), cmd); !errors.Is(err, ErrLocalSkillCapabilityUnavailable) {
		t.Fatalf("expected ErrLocalSkillCapabilityUnavailable, got %v", err)
	}

	mode = "upgrade_upper"
	if _, err := gateway.PackageLocalSkill(context.Background(), cmd); !errors.Is(err, ErrLocalSkillCapabilityUnavailable) {
		t.Fatalf("expected ErrLocalSkillCapabilityUnavailable on uppercase code, got %v", err)
	}

	mode = "upgrade_legacy_empty"
	if _, err := gateway.PackageLocalSkill(context.Background(), cmd); !errors.Is(err, ErrLocalSkillCapabilityUnavailable) {
		t.Fatalf("expected ErrLocalSkillCapabilityUnavailable on legacy 409 without code, got %v", err)
	}

	mode = "runtime_unavailable"
	if _, err := gateway.PackageLocalSkill(context.Background(), cmd); !errors.Is(err, ErrLocalRuntimeUnavailable) || errors.Is(err, ErrLocalSkillCapabilityUnavailable) {
		t.Fatalf("expected ErrLocalRuntimeUnavailable, got %v", err)
	}

	invalid := cmd
	invalid.ComputerID = "../escape"
	if _, err := gateway.PackageLocalSkill(context.Background(), invalid); !errors.Is(err, ErrLocalComputerNotFound) {
		t.Fatalf("expected ErrLocalComputerNotFound on invalid opaque ID, got %v", err)
	}
}

func TestHTTPGatewayScanLocalSkillsMapsStructuredConflictErrors(t *testing.T) {
	expiresAt := time.Date(2026, time.December, 20, 10, 0, 0, 0, time.UTC)
	var status int
	var contentType string
	var payload string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/tenants/tenant_1/owners/actor_owner/local-computers/computer_1/skill-scans" {
			t.Fatalf("unexpected request=%s %s", r.Method, r.URL.Path)
		}
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(payload))
	}))
	t.Cleanup(server.Close)
	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}
	cmd := LocalSkillScanCommand{
		TenantID: "tenant_1", OwnerActorID: "actor_owner", ComputerID: "computer_1",
		CommandID: "cmd_scan_1", ScanID: "scan_1", RuntimeType: "antigravity", ExpiresAt: expiresAt,
	}

	for _, tc := range []struct {
		name           string
		status         int
		contentType    string
		payload        string
		wantSentinel   error
		wantCode       string
		mustNotContain string
	}{
		{
			name:         "runtime unavailable uppercase",
			status:       http.StatusConflict,
			contentType:  "application/json",
			payload:      `{"error":{"code":"LOCAL_RUNTIME_UNAVAILABLE","message":"secret /Users/alice/.gemini token=sk-secret"}}`,
			wantSentinel: ErrLocalRuntimeUnavailable,
		},
		{
			name:         "runtime unavailable lowercase",
			status:       http.StatusConflict,
			contentType:  "application/json",
			payload:      `{"error":{"code":"local_runtime_unavailable","message":"antigravity not ready"}}`,
			wantSentinel: ErrLocalRuntimeUnavailable,
		},
		{
			name:         "capability unavailable uppercase",
			status:       http.StatusConflict,
			contentType:  "application/json",
			payload:      `{"error":{"code":"LOCAL_SKILL_CAPABILITY_UNAVAILABLE","message":"Upgrade Local Computer"}}`,
			wantSentinel: ErrLocalSkillCapabilityUnavailable,
		},
		{
			name:         "capability unavailable legacy lowercase",
			status:       http.StatusConflict,
			contentType:  "application/json",
			payload:      `{"error":{"code":"local_skill_capability_unavailable","message":"Upgrade Local Computer"}}`,
			wantSentinel: ErrLocalSkillCapabilityUnavailable,
		},
		{
			name:         "legacy 409 without code",
			status:       http.StatusConflict,
			contentType:  "application/json",
			payload:      `{"error":{"message":"legacy conflict"}}`,
			wantSentinel: ErrLocalSkillCapabilityUnavailable,
		},
		{
			name:         "legacy 409 empty json object",
			status:       http.StatusConflict,
			contentType:  "application/json",
			payload:      `{}`,
			wantSentinel: ErrLocalSkillCapabilityUnavailable,
		},
		{
			name:         "legacy 409 plain empty body",
			status:       http.StatusConflict,
			contentType:  "text/plain",
			payload:      ``,
			wantSentinel: ErrLocalSkillCapabilityUnavailable,
		},
		{
			name:           "directory unreadable preserves distinct code without leaking upstream message",
			status:         http.StatusConflict,
			contentType:    "application/json",
			payload:        `{"error":{"code":"LOCAL_SKILL_DIRECTORY_UNREADABLE","message":"open /Users/alice/.codex/skills: permission denied token=sk-live"}}`,
			wantCode:       "LOCAL_SKILL_DIRECTORY_UNREADABLE",
			mustNotContain: "sk-live",
		},
		{
			name:           "malformed conflict code does not collapse into upgrade required or leak raw code",
			status:         http.StatusConflict,
			contentType:    "application/json",
			payload:        `{"error":{"code":"bad code /etc/passwd","message":"stderr leak"}}`,
			wantCode:       "LOCAL_SKILL_OPERATION_FAILED",
			mustNotContain: "/etc/passwd",
		},
		{
			name:         "computer offline 503",
			status:       http.StatusServiceUnavailable,
			contentType:  "application/json",
			payload:      `{"error":{"code":"local_computer_offline","message":"offline"}}`,
			wantSentinel: ErrLocalComputerNotFound,
		},
		{
			name:         "computer not found 404",
			status:       http.StatusNotFound,
			contentType:  "application/json",
			payload:      `{"error":{"code":"local_computer_not_found","message":"missing"}}`,
			wantSentinel: ErrLocalComputerNotFound,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status = tc.status
			contentType = tc.contentType
			payload = tc.payload
			_, err := gateway.ScanLocalSkills(context.Background(), cmd)
			if err == nil {
				t.Fatal("expected error, got nil")
			}
			if tc.wantSentinel != nil {
				if !errors.Is(err, tc.wantSentinel) {
					t.Fatalf("got err=%v, want %v", err, tc.wantSentinel)
				}
				if !errors.Is(tc.wantSentinel, ErrLocalSkillCapabilityUnavailable) && errors.Is(err, ErrLocalSkillCapabilityUnavailable) {
					t.Fatalf("err=%v must not match ErrLocalSkillCapabilityUnavailable", err)
				}
				return
			}
			var gwErr *LocalSkillGatewayError
			if !errors.As(err, &gwErr) {
				t.Fatalf("expected *LocalSkillGatewayError, got %T (%v)", err, err)
			}
			if errors.Is(err, ErrLocalSkillCapabilityUnavailable) {
				t.Fatalf("structured conflict %v must not match ErrLocalSkillCapabilityUnavailable", err)
			}
			if gwErr.Code != tc.wantCode {
				t.Fatalf("code=%q, want %q", gwErr.Code, tc.wantCode)
			}
			if tc.mustNotContain != "" && strings.Contains(err.Error(), tc.mustNotContain) {
				t.Fatalf("error %q leaked sensitive substring %q", err.Error(), tc.mustNotContain)
			}
		})
	}
}

package app

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
)

type localSkillErrorEnvelope struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func TestScanLocalSkillsMapsUpstreamConflictsWithoutMaskingOrLeaking(t *testing.T) {
	var upstreamStatus int
	var upstreamBody string
	upstreamCalls := 0

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls++
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(upstreamStatus)
		_, _ = w.Write([]byte(upstreamBody))
	}))
	t.Cleanup(server.Close)

	gateway, err := roomagent.NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name           string
		upstreamStatus int
		upstreamBody   string
		wantStatus     int
		wantCode       string
		wantMessage    string
		forbidSubstrs  []string
	}{
		{
			name:           "runtime unavailable returns LOCAL_RUNTIME_UNAVAILABLE without upgrade copy or upstream leak",
			upstreamStatus: http.StatusConflict,
			upstreamBody:   `{"error":{"code":"LOCAL_RUNTIME_UNAVAILABLE","message":"probe failed at /Users/alice/.gemini/antigravity token=sk-secret-123"}}`,
			wantStatus:     http.StatusConflict,
			wantCode:       "LOCAL_RUNTIME_UNAVAILABLE",
			wantMessage:    "The requested Runtime is currently unavailable on the Local Computer",
			forbidSubstrs:  []string{"Upgrade", "/Users/alice", "sk-secret-123"},
		},
		{
			name:           "capability unavailable preserves upgrade message",
			upstreamStatus: http.StatusConflict,
			upstreamBody:   `{"error":{"code":"LOCAL_SKILL_CAPABILITY_UNAVAILABLE","message":"Upgrade Local Computer to scan \"antigravity\" Skills"}}`,
			wantStatus:     http.StatusConflict,
			wantCode:       "LOCAL_SKILL_CAPABILITY_UNAVAILABLE",
			wantMessage:    "Upgrade the Local Computer before scanning Skills",
		},
		{
			name:           "legacy lowercase capability unavailable preserves upgrade message",
			upstreamStatus: http.StatusConflict,
			upstreamBody:   `{"error":{"code":"local_skill_capability_unavailable","message":"Upgrade Local Computer"}}`,
			wantStatus:     http.StatusConflict,
			wantCode:       "LOCAL_SKILL_CAPABILITY_UNAVAILABLE",
			wantMessage:    "Upgrade the Local Computer before scanning Skills",
		},
		{
			name:           "legacy 409 without code preserves upgrade message",
			upstreamStatus: http.StatusConflict,
			upstreamBody:   `{"error":{"message":"legacy upstream /var/secret/token=abc"}}`,
			wantStatus:     http.StatusConflict,
			wantCode:       "LOCAL_SKILL_CAPABILITY_UNAVAILABLE",
			wantMessage:    "Upgrade the Local Computer before scanning Skills",
			forbidSubstrs:  []string{"/var/secret", "token=abc"},
		},
		{
			name:           "directory unreadable returns sanitized code without upgrade copy or path leak",
			upstreamStatus: http.StatusConflict,
			upstreamBody:   `{"error":{"code":"LOCAL_SKILL_DIRECTORY_UNREADABLE","message":"open /home/alice/.codex/skills: permission denied BEARER=xyz"}}`,
			wantStatus:     http.StatusConflict,
			wantCode:       "LOCAL_SKILL_DIRECTORY_UNREADABLE",
			wantMessage:    "Local Skill directory could not be read on the Local Computer",
			forbidSubstrs:  []string{"Upgrade", "/home/alice", "BEARER=xyz"},
		},
		{
			name:           "unknown structured 409 code never claims upgrade required or leaks untrusted body",
			upstreamStatus: http.StatusConflict,
			upstreamBody:   `{"error":{"code":"INTERNAL_DAEMON_STDERR_ERROR","message":"panic at /opt/private/key=topsecret"}}`,
			wantStatus:     http.StatusServiceUnavailable,
			wantCode:       "LOCAL_SKILL_SERVICE_UNAVAILABLE",
			wantMessage:    "Local Skill service is unavailable",
			forbidSubstrs:  []string{"Upgrade", "INTERNAL_DAEMON_STDERR_ERROR", "/opt/private", "topsecret"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstreamStatus = tc.upstreamStatus
			upstreamBody = tc.upstreamBody
			var logs bytes.Buffer
			a := &App{
				logger:         slog.New(slog.NewJSONHandler(&logs, nil)),
				localComputers: gateway,
			}
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest(
				http.MethodPost,
				"/v0/tenants/tenant_1/local-computers/computer_1/skill-scans",
				strings.NewReader(`{"runtime_type":"antigravity"}`),
			)
			c.Params = gin.Params{
				{Key: "tenantId", Value: "tenant_1"},
				{Key: "computerId", Value: "computer_1"},
			}
			c.Set("request_id", "req_scan_test")
			c.Set(principalKey, testPrincipal("account_1", "tenant_1", "actor_owner", "session_1", time.Now().Add(time.Hour)))

			a.scanLocalSkills(c)

			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d body=%s, want status=%d", rec.Code, rec.Body.String(), tc.wantStatus)
			}
			var got localSkillErrorEnvelope
			if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
				t.Fatalf("decode error envelope: %v (%s)", err, rec.Body.String())
			}
			if got.Error.Code != tc.wantCode || got.Error.Message != tc.wantMessage {
				t.Fatalf("got code=%q message=%q, want code=%q message=%q", got.Error.Code, got.Error.Message, tc.wantCode, tc.wantMessage)
			}
			for _, forbidden := range tc.forbidSubstrs {
				if strings.Contains(rec.Body.String(), forbidden) {
					t.Fatalf("response %s leaked forbidden substring %q", rec.Body.String(), forbidden)
				}
			}
		})
	}

	t.Run("rejects unknown runtime without calling upstream", func(t *testing.T) {
		before := upstreamCalls
		a := &App{
			logger:         slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)),
			localComputers: gateway,
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(
			http.MethodPost,
			"/v0/tenants/tenant_1/local-computers/computer_1/skill-scans",
			strings.NewReader(`{"runtime_type":"invalid_runtime"}`),
		)
		c.Params = gin.Params{
			{Key: "tenantId", Value: "tenant_1"},
			{Key: "computerId", Value: "computer_1"},
		}
		c.Set("request_id", "req_scan_invalid")
		c.Set(principalKey, testPrincipal("account_1", "tenant_1", "actor_owner", "session_1", time.Now().Add(time.Hour)))

		a.scanLocalSkills(c)

		if rec.Code != http.StatusBadRequest || upstreamCalls != before {
			t.Fatalf("status=%d upstreamCalls=%d (before=%d) body=%s", rec.Code, upstreamCalls, before, rec.Body.String())
		}
	})
}

func TestImportLocalSkillMapsUpstreamConflictsWithoutMaskingOrLeaking(t *testing.T) {
	var upstreamStatus int
	var upstreamBody string

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(upstreamStatus)
		_, _ = w.Write([]byte(upstreamBody))
	}))
	t.Cleanup(server.Close)

	gateway, err := roomagent.NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name           string
		upstreamStatus int
		upstreamBody   string
		wantStatus     int
		wantCode       string
		wantMessage    string
		forbidSubstrs  []string
	}{
		{
			name:           "runtime unavailable returns LOCAL_RUNTIME_UNAVAILABLE without upgrade copy",
			upstreamStatus: http.StatusConflict,
			upstreamBody:   `{"error":{"code":"LOCAL_RUNTIME_UNAVAILABLE","message":"secret /Users/alice/token=abc"}}`,
			wantStatus:     http.StatusConflict,
			wantCode:       "LOCAL_RUNTIME_UNAVAILABLE",
			wantMessage:    "The requested Runtime is currently unavailable on the Local Computer",
			forbidSubstrs:  []string{"Upgrade", "/Users/alice", "token=abc"},
		},
		{
			name:           "capability unavailable returns import upgrade message",
			upstreamStatus: http.StatusConflict,
			upstreamBody:   `{"error":{"code":"LOCAL_SKILL_CAPABILITY_UNAVAILABLE","message":"Upgrade Local Computer to import local Skills"}}`,
			wantStatus:     http.StatusConflict,
			wantCode:       "LOCAL_SKILL_CAPABILITY_UNAVAILABLE",
			wantMessage:    "Upgrade the Local Computer before importing Skills",
		},
		{
			name:           "allowlisted package error sanitizes untrusted upstream message",
			upstreamStatus: http.StatusConflict,
			upstreamBody:   `{"error":{"code":"LOCAL_SKILL_SECRET_FILE_UNSUPPORTED","message":"found /Users/alice/.gemini/skills/foo/.env API_KEY=secret"}}`,
			wantStatus:     http.StatusConflict,
			wantCode:       "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED",
			wantMessage:    "Local Skill contains a hidden or secret file that cannot be imported",
			forbidSubstrs:  []string{"/Users/alice", "API_KEY=secret"},
		},
		{
			name:           "unknown package conflict code uses static fallback without leaking raw code or message",
			upstreamStatus: http.StatusConflict,
			upstreamBody:   `{"error":{"code":"UNEXPECTED_INTERNAL_CODE","message":"stderr /private/path token=leak"}}`,
			wantStatus:     http.StatusConflict,
			wantCode:       "LOCAL_SKILL_PACKAGE_FAILED",
			wantMessage:    "Local Skill could not be packaged for import",
			forbidSubstrs:  []string{"UNEXPECTED_INTERNAL_CODE", "/private/path", "token=leak", "Upgrade"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstreamStatus = tc.upstreamStatus
			upstreamBody = tc.upstreamBody
			var logs bytes.Buffer
			a := &App{
				logger:         slog.New(slog.NewJSONHandler(&logs, nil)),
				localComputers: gateway,
			}
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest(
				http.MethodPost,
				"/v0/tenants/tenant_1/local-computers/computer_1/skill-imports",
				strings.NewReader(`{"runtime_type":"antigravity","skill_name":"verify"}`),
			)
			c.Request.Header.Set("Idempotency-Key", "idem-key-local-skill-1")
			c.Params = gin.Params{
				{Key: "tenantId", Value: "tenant_1"},
				{Key: "computerId", Value: "computer_1"},
			}
			c.Set("request_id", "req_import_test")
			c.Set(principalKey, testPrincipal("account_1", "tenant_1", "actor_owner", "session_1", time.Now().Add(time.Hour)))

			a.importLocalSkill(c)

			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d body=%s, want status=%d", rec.Code, rec.Body.String(), tc.wantStatus)
			}
			var got localSkillErrorEnvelope
			if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
				t.Fatalf("decode error envelope: %v (%s)", err, rec.Body.String())
			}
			if got.Error.Code != tc.wantCode || got.Error.Message != tc.wantMessage {
				t.Fatalf("got code=%q message=%q, want code=%q message=%q", got.Error.Code, got.Error.Message, tc.wantCode, tc.wantMessage)
			}
			for _, forbidden := range tc.forbidSubstrs {
				if strings.Contains(rec.Body.String(), forbidden) {
					t.Fatalf("response %s leaked forbidden substring %q", rec.Body.String(), forbidden)
				}
			}
		})
	}
}

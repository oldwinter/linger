package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagereaction"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var agentAPIErrorIssueCodePattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,127}$`)

func decodeAgentEmojiErrorEnvelope(t *testing.T, body []byte) teamhubagentapi.AgentApiErrorEnvelope {
	t.Helper()
	var envelope teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(body, &envelope); err != nil {
		t.Fatalf("decode error envelope: %v (body=%s)", err, body)
	}
	if envelope.Error.RequestId == "" {
		t.Fatalf("error envelope omitted request_id: %s", body)
	}
	if envelope.Error.Issues != nil {
		for _, issue := range *envelope.Error.Issues {
			if issue.Path == "" {
				t.Fatalf("issue omitted path: %+v", issue)
			}
			if !agentAPIErrorIssueCodePattern.MatchString(issue.Code) {
				t.Fatalf("issue code %q does not match OpenAPI pattern", issue.Code)
			}
			if issue.Message == "" {
				t.Fatalf("issue omitted message: %+v", issue)
			}
		}
	}
	return envelope
}

func TestAgentSendEmojiErrorMapping(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tests := []struct {
		name           string
		err            error
		status         int
		code           teamhubagentapi.AgentApiErrorCode
		wantIssuePath  string
		wantIssueCode  string
		wantIssueCount int
	}{
		{
			name:           "invalid reaction",
			err:            messagereaction.ErrInvalidReaction,
			status:         http.StatusBadRequest,
			code:           teamhubagentapi.AgentApiErrorCodeInvalidRequest,
			wantIssuePath:  "emoji",
			wantIssueCode:  "invalid_reaction",
			wantIssueCount: 1,
		},
		{
			name:           "unsupported message",
			err:            messagereaction.ErrUnsupported,
			status:         http.StatusBadRequest,
			code:           teamhubagentapi.AgentApiErrorCodeInvalidRequest,
			wantIssuePath:  "message_id",
			wantIssueCode:  "reaction_unsupported",
			wantIssueCount: 1,
		},
		{
			name:           "capacity reached",
			err:            messagereaction.ErrCapacity,
			status:         http.StatusBadRequest,
			code:           teamhubagentapi.AgentApiErrorCodeInvalidRequest,
			wantIssuePath:  "message_id",
			wantIssueCode:  "reaction_limit_reached",
			wantIssueCount: 1,
		},
		{
			name:   "invalid agent command target",
			err:    agentauth.ErrInvalid,
			status: http.StatusBadRequest,
			code:   teamhubagentapi.AgentApiErrorCodeInvalidRequest,
		},
		{
			name:   "invalid credential",
			err:    agentauth.ErrCredentialInvalid,
			status: http.StatusUnauthorized,
			code:   teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid,
		},
		{
			name:   "operation forbidden",
			err:    agentauth.ErrForbidden,
			status: http.StatusForbidden,
			code:   teamhubagentapi.AgentApiErrorCodeOperationForbidden,
		},
		{
			name:   "message unavailable",
			err:    pgx.ErrNoRows,
			status: http.StatusForbidden,
			code:   teamhubagentapi.AgentApiErrorCodeForbidden,
		},
		{
			name:   "unexpected dependency error",
			err:    errors.New("database failed"),
			status: http.StatusServiceUnavailable,
			code:   teamhubagentapi.AgentApiErrorCodeDependencyUnavailable,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/emoji-reactions", nil)
			c.Set("request_id", "emoji-error-test")

			(&App{}).writeAgentSendEmojiError(c, tc.err)

			if recorder.Code != tc.status {
				t.Fatalf("status=%d want=%d body=%s", recorder.Code, tc.status, recorder.Body)
			}
			envelope := decodeAgentEmojiErrorEnvelope(t, recorder.Body.Bytes())
			if envelope.Error.Code != tc.code {
				t.Fatalf("code=%q want=%q body=%s", envelope.Error.Code, tc.code, recorder.Body)
			}
			if tc.wantIssueCount == 0 {
				if envelope.Error.Issues != nil {
					t.Fatalf("expected no issues, got %+v", *envelope.Error.Issues)
				}
				return
			}
			if envelope.Error.Issues == nil || len(*envelope.Error.Issues) != tc.wantIssueCount {
				t.Fatalf("issues=%v want count=%d body=%s", envelope.Error.Issues, tc.wantIssueCount, recorder.Body)
			}
			issue := (*envelope.Error.Issues)[0]
			if issue.Path != tc.wantIssuePath || issue.Code != tc.wantIssueCode {
				t.Fatalf("issue=%+v want path=%q code=%q", issue, tc.wantIssuePath, tc.wantIssueCode)
			}
		})
	}
}

func TestAgentSendEmojiRequestValidation(t *testing.T) {
	gin.SetMode(gin.TestMode)
	engine := newAgentAPIContractTestEngine(&App{})

	type expectedIssue struct {
		path string
		code string
	}
	tests := []struct {
		name       string
		body       string
		wantIssues []expectedIssue
	}{
		{
			name: "malformed json",
			body: `{"message_id":`,
		},
		{
			name:       "missing message_id",
			body:       `{"invocation_id":"inv-1","message_id":"","emoji":"tada"}`,
			wantIssues: []expectedIssue{{path: "message_id", code: "missing_message_id"}},
		},
		{
			name:       "invalid emoji",
			body:       `{"invocation_id":"inv-2","message_id":"message_one","emoji":"not_an_emoji"}`,
			wantIssues: []expectedIssue{{path: "emoji", code: "invalid_reaction"}},
		},
		{
			name: "missing message_id and invalid emoji",
			body: `{"invocation_id":"inv-3","message_id":"","emoji":"not_an_emoji"}`,
			wantIssues: []expectedIssue{
				{path: "message_id", code: "missing_message_id"},
				{path: "emoji", code: "invalid_reaction"},
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/emoji-reactions", strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer test-agent-token")
			req.Header.Set("Content-Type", "application/json")
			recorder := httptest.NewRecorder()
			engine.ServeHTTP(recorder, req)

			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status=%d want=%d body=%s", recorder.Code, http.StatusBadRequest, recorder.Body)
			}
			envelope := decodeAgentEmojiErrorEnvelope(t, recorder.Body.Bytes())
			if envelope.Error.Code != teamhubagentapi.AgentApiErrorCodeInvalidRequest {
				t.Fatalf("code=%q want=%q body=%s", envelope.Error.Code, teamhubagentapi.AgentApiErrorCodeInvalidRequest, recorder.Body)
			}
			if len(tc.wantIssues) == 0 {
				if envelope.Error.Issues != nil {
					t.Fatalf("expected no issues, got %+v", *envelope.Error.Issues)
				}
				return
			}
			if envelope.Error.Issues == nil || len(*envelope.Error.Issues) != len(tc.wantIssues) {
				t.Fatalf("issues=%v want=%+v body=%s", envelope.Error.Issues, tc.wantIssues, recorder.Body)
			}
			for i, want := range tc.wantIssues {
				got := (*envelope.Error.Issues)[i]
				if got.Path != want.path || got.Code != want.code {
					t.Fatalf("issue[%d]=%+v want path=%q code=%q", i, got, want.path, want.code)
				}
			}
		})
	}
}

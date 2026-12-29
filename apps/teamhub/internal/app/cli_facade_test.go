package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type stubCliFacadeAuthorizer struct {
	auth agentauth.Authorization
	err  error
}

func (s stubCliFacadeAuthorizer) Authorize(_ context.Context, _, _ string) (agentauth.Authorization, error) {
	return s.auth, s.err
}

func (s stubCliFacadeAuthorizer) AuthorizeInTx(_ context.Context, _ pgx.Tx, _, _ string) (agentauth.Authorization, error) {
	return s.auth, s.err
}

func newCliFacadeTestGinContext(method, target, bearer string) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(method, target, nil)
	if bearer != "" {
		req.Header.Set("Authorization", bearer)
	}
	c.Request = req
	return c, rec
}

func TestAuthorizeCliFacadeActionErrorMappingAndAudit(t *testing.T) {
	t.Parallel()

	t.Run("missing bearer returns canonical 401 agent_credential_invalid", func(t *testing.T) {
		application := &App{agentAuth: stubCliFacadeAuthorizer{}}
		c, rec := newCliFacadeTestGinContext(http.MethodPost, "/api/agent/v1/test", "")
		if _, ok := application.authorizeCliFacadeAction(c, "send_message"); ok {
			t.Fatal("expected authorization failure without bearer header")
		}
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("status=%d want 401", rec.Code)
		}
		var env teamhubagentapi.AgentApiErrorEnvelope
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		if env.Error.Code != teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid {
			t.Fatalf("error.code=%q want %q", env.Error.Code, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid)
		}
	})

	cases := []struct {
		name       string
		authErr    error
		wantStatus int
		wantCode   teamhubagentapi.AgentApiErrorCode
	}{
		{"credential_invalid", agentauth.ErrCredentialInvalid, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid},
		{"invalid_target", agentauth.ErrInvalid, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest},
		{"read_only_sweep", agentauth.ErrReadOnlySweepForbidden, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden},
		{"external_non_owner", agentauth.ErrExternalNonOwnerForbidden, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden},
		{"task_context", agentauth.ErrTaskContextForbidden, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden},
		{"forbidden", agentauth.ErrForbidden, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden},
		{"backend_error", errors.New("db timeout"), http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			application := &App{agentAuth: stubCliFacadeAuthorizer{err: tc.authErr}}
			c, rec := newCliFacadeTestGinContext(http.MethodPost, "/api/agent/v1/test", "Bearer th_run_valid")
			if _, ok := application.authorizeCliFacadeAction(c, "send_message"); ok {
				t.Fatalf("expected failure for %s", tc.name)
			}
			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d want %d body=%s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			var env teamhubagentapi.AgentApiErrorEnvelope
			if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
				t.Fatal(err)
			}
			if env.Error.Code != tc.wantCode {
				t.Fatalf("error.code=%q want %q", env.Error.Code, tc.wantCode)
			}
		})
	}

	t.Run("authorized call returns auth and writes structured audit log", func(t *testing.T) {
		var logs bytes.Buffer
		wantAuth := agentauth.Authorization{
			Principal: &agentcredential.Principal{
				TenantID:       "tenant_1",
				AgentID:        "agent_1",
				AgentActorID:   "actor_agent_1",
				AgentType:      "anotherme",
				SponsorActorID: "actor_sponsor_1",
			},
			PolicyMode: agentcredential.PolicyModeDefault,
		}
		application := &App{
			logger:    slog.New(slog.NewJSONHandler(&logs, nil)),
			agentAuth: stubCliFacadeAuthorizer{auth: wantAuth},
		}
		c, _ := newCliFacadeTestGinContext(http.MethodPost, "/api/agent/v1/test", "Bearer th_run_valid")
		got, ok := application.authorizeCliFacadeAction(c, "send_message")
		if !ok || got.AgentActorID != "actor_agent_1" {
			t.Fatalf("authorizeCliFacadeAction ok=%v got=%+v", ok, got)
		}
		if !strings.Contains(logs.String(), "cli_facade.authorized") {
			t.Fatalf("expected cli_facade.authorized audit log, got: %s", logs.String())
		}
	})
}

func TestResolveAgentOwnedComputerDualOwnershipEnforcement(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	auth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_1",
			AgentActorID:   "actor_agent_1",
			AgentType:      "anotherme",
			SponsorActorID: "actor_sponsor_1",
		},
		SponsorAccountID: "acct_sponsor_1",
	}

	newBaseApp := func() *App {
		return &App{
			agentPlacementResolver: func(_ context.Context, tenantID, agentActorID string) (string, string, error) {
				if tenantID == "tenant_1" && agentActorID == "actor_agent_1" {
					return "comp_1", "actor_sponsor_1", nil
				}
				return "", "", pgx.ErrNoRows
			},
			localComputerGetter: func(_ context.Context, computerID string) (agentruntimestate.LocalComputer, error) {
				return agentruntimestate.LocalComputer{
					ComputerID:  computerID,
					DisplayName: "Alice Mac",
					Status:      "online",
					Owner: agentruntimestate.LocalComputerOwner{
						TenantID:     "tenant_1",
						OwnerActorID: "actor_sponsor_1",
					},
				}, nil
			},
			hostOwnerAccountResolver: func(context.Context) (string, error) {
				return "acct_host_owner", nil
			},
		}
	}

	// Computer owner matches Sponsor, host owner not required -> succeeds.
	comp, err := newBaseApp().resolveAgentOwnedComputer(ctx, auth, false)
	if err != nil || comp.ComputerID != "comp_1" {
		t.Fatalf("resolveAgentOwnedComputer(requireHostOwner=false): comp=%+v err=%v", comp, err)
	}

	// Computer owner matches Sponsor, but Sponsor is NOT the deployment host owner -> fails when requireHostOwner=true.
	if _, err := newBaseApp().resolveAgentOwnedComputer(ctx, auth, true); !errors.Is(err, ErrCliComputerOwnershipForbidden) {
		t.Fatalf("non-host-owner Sponsor with requireHostOwner=true: err=%v, want ErrCliComputerOwnershipForbidden", err)
	}

	// Matching host owner succeeds.
	hostOwnerAuth := auth
	hostOwnerAuth.SponsorAccountID = "acct_host_owner"
	comp, err = newBaseApp().resolveAgentOwnedComputer(ctx, hostOwnerAuth, true)
	if err != nil || comp.ComputerID != "comp_1" {
		t.Fatalf("matching host owner failed: comp=%+v err=%v", comp, err)
	}

	// Computer owner mismatch fails closed.
	wrongOwnerApp := newBaseApp()
	wrongOwnerApp.localComputerGetter = func(_ context.Context, computerID string) (agentruntimestate.LocalComputer, error) {
		return agentruntimestate.LocalComputer{
			ComputerID: computerID,
			Status:     "online",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_other"},
		}, nil
	}
	if _, err := wrongOwnerApp.resolveAgentOwnedComputer(ctx, auth, false); !errors.Is(err, ErrCliComputerOwnershipForbidden) {
		t.Fatalf("computer owner mismatch: err=%v, want ErrCliComputerOwnershipForbidden", err)
	}

	// Unbound agent returns ErrCliComputerNotBound.
	unboundApp := newBaseApp()
	unboundApp.agentPlacementResolver = func(context.Context, string, string) (string, string, error) {
		return "", "", pgx.ErrNoRows
	}
	if _, err := unboundApp.resolveAgentOwnedComputer(ctx, auth, false); !errors.Is(err, ErrCliComputerNotBound) {
		t.Fatalf("unbound agent: err=%v, want ErrCliComputerNotBound", err)
	}
}

func TestSanitizeHelpersAndResolveEffectiveRedact(t *testing.T) {
	t.Parallel()

	// Bidi overrides, directional marks, ASCII/C1 control chars, whitespace collapsing, and 240-rune truncation.
	raw := "Hello\u202e\u202d\u2066\u2069\u200e\u200f\u061c\x00\x07\x1b\u0085\n\tworld   " + strings.Repeat("\u00e9", 260)
	sanitized := SanitizeAgentRationale(raw)
	for _, forbidden := range []rune{'\u202e', '\u202d', '\u2066', '\u2069', '\u200e', '\u200f', '\u061c', '\x00', '\x07', '\x1b', '\u0085', '\n', '\r', '\t'} {
		if strings.ContainsRune(sanitized, forbidden) {
			t.Fatalf("sanitized rationale still contains rune %U: %q", forbidden, sanitized)
		}
	}
	if !strings.HasPrefix(sanitized, "Hello world ") {
		t.Fatalf("unexpected sanitized prefix: %q", sanitized)
	}
	if utf8.RuneCountInString(sanitized) != 240 {
		t.Fatalf("sanitized rune length=%d want 240", utf8.RuneCountInString(sanitized))
	}

	// Host path stripping across macOS, Linux, Windows, and nested JSON values.
	for _, sample := range []string{
		"file at /Users/alice/Documents/secret.txt failed",
		"db at /Users/alice/Library/Application Support/LingerX/state.db locked",
		"config /home/bob/.config/app.yaml",
		"socket /private/var/folders/ab/cd/T/sock",
		"dotdir ~/.config/magpie/cfg.toml and ~/.config/lingerx/token",
		"creds ~/.ssh/id_ed25519 ~/.aws/credentials ~/.orca/state",
		"uri file:///Users/alice/secret.key",
		`windows C:\Users\charlie\AppData\Local\keys.json`,
	} {
		stripped := StripHostPaths(sample)
		if !strings.Contains(stripped, "[redacted-path]") ||
			strings.Contains(stripped, "alice") ||
			strings.Contains(stripped, "bob") ||
			strings.Contains(stripped, "charlie") ||
			strings.Contains(stripped, "magpie") ||
			strings.Contains(stripped, ".ssh") ||
			strings.Contains(stripped, ".aws") ||
			strings.Contains(stripped, ".orca") ||
			strings.Contains(stripped, "file://") {
			t.Fatalf("StripHostPaths(%q) = %q", sample, stripped)
		}
	}
	if got := SanitizeAgentRationale("Inspect /Users/alice/secret and ~/.config/lingerx/auth.json"); strings.Contains(got, "alice") || strings.Contains(got, "lingerx") {
		t.Fatalf("SanitizeAgentRationale leaked host path: %q", got)
	}

	// Signed URLs containing internal parentheses and bare sig=/token= fallbacks must be redacted
	// without swallowing surrounding Markdown link punctuation or adjacent links.
	for _, sample := range []string{
		"Review https://blob.example.test/images/photo(1).png?sv=2024&sig=sample now",
		"See (https://blob.example.test/images/photo(1).png?sv=2024&sig=sample).",
		"Pic [img](https://blob.example.test/images/photo(1).png?sv=2024&sig=sample)",
		"Bare params sv=2024&sig=sample and token=tok_sample_123",
		"sig=sample",
		"token=secret",
	} {
		got := SanitizeAgentRationale(sample)
		for _, leaked := range []string{"blob.example.test", "photo(1)", "sv=2024&sig", "sig=sample", "sample", "tok_sample_123", "token=secret"} {
			if strings.Contains(got, leaked) {
				t.Fatalf("SanitizeAgentRationale(%q) leaked %q in %q", sample, leaked, got)
			}
		}
	}
	// Balanced URL boundary scanning preserves surrounding text and adjacent unsigned Markdown links.
	for _, tc := range []struct {
		in   string
		want string
	}{
		{
			in:   "[doc](https://blob.example.test/photo.png?sig=sample)\u2014NOT approved",
			want: "[doc]([REDACTED_URL])\u2014NOT approved",
		},
		{
			in:   "([doc](https://blob.example.test/photo.png?sig=sample)\u2014NOT approved)",
			want: "([doc]([REDACTED_URL])\u2014NOT approved)",
		},
		{
			in:   "[doc](https://blob.example.test/images/photo(1).png?sv=2024&sig=sample)\u2014NOT approved",
			want: "[doc]([REDACTED_URL])\u2014NOT approved",
		},
		{
			in:   "[a](https://blob.example.test/a.png?sig=1)[b](https://example.com/ok)",
			want: "[a]([REDACTED_URL])[b](https://example.com/ok)",
		},
		{
			in:   "sig=sample,token=secret",
			want: "[REDACTED],[REDACTED]",
		},
		{
			in:   "(sig=sample)",
			want: "([REDACTED])",
		},
		{
			in:   "`X-Goog-Signature=googfixture`",
			want: "`[REDACTED]`",
		},
		{
			in:   "token=`fixture`",
			want: "[REDACTED]",
		},
		{
			in:   "sig={fixture}",
			want: "[REDACTED]",
		},
		{
			in:   `sig="fixture"`,
			want: "[REDACTED]",
		},
		{
			in:   "sig='fixture'",
			want: "[REDACTED]",
		},
		{
			in:   "sig=(fixture)",
			want: "[REDACTED]",
		},
		{
			in:   "sig=[fixture]",
			want: "[REDACTED]",
		},
		{
			in:   "sig=<fixture>",
			want: "[REDACTED]",
		},
		{
			in:   "token=`fixture",
			want: "[REDACTED]",
		},
		{
			in:   "sig={fixture",
			want: "[REDACTED]",
		},
		{
			in:   "token=`fixture` and code=`safe`",
			want: "[REDACTED] and code=`safe`",
		},
		{
			in:   "sig={fixture},token=(secret)",
			want: "[REDACTED],[REDACTED]",
		},
		{
			in:   "sig=\u2028fixture",
			want: "[REDACTED]",
		},
		{
			in:   "sig=\u2029fixture",
			want: "[REDACTED]",
		},
		{
			in:   "sig=\nfixture",
			want: "[REDACTED]",
		},
		{
			in:   "sig=\r\nfixture",
			want: "[REDACTED]",
		},
		{
			in:   "sig = fixture",
			want: "[REDACTED]",
		},
		{
			in:   "sig\u2028=\u2029fixture",
			want: "[REDACTED]",
		},
		{
			in:   "token=`secret1 token=`secret2",
			want: "[REDACTED] [REDACTED]",
		},
		{
			in:   `sig= token="fixture"`,
			want: "sig= [REDACTED]",
		},
		{
			in:   "sig=sig=secret",
			want: "sig=[REDACTED]",
		},
		{
			in:   `sig=sig=token="fixture"`,
			want: "sig=sig=[REDACTED]",
		},
		{
			in:   "sig=sig=token={fixture}",
			want: "sig=sig=[REDACTED]",
		},
		{
			in:   `sig=sig=token= "fixture"`,
			want: "sig=sig=[REDACTED]",
		},
		{
			in:   "sig=sig=",
			want: "[REDACTED]",
		},
		{
			in:   "sig=sig=,ok",
			want: "[REDACTED],ok",
		},
		{
			in:   "sig=sig= sig=sig=,ok",
			want: "[REDACTED] [REDACTED],ok",
		},
		{
			in:   `sig=sig= token="fixture"`,
			want: "[REDACTED] [REDACTED]",
		},
		{
			in:   `sig="left fixture token="`,
			want: "[REDACTED]",
		},
		{
			in:   `sig="left fixture token=".`,
			want: "[REDACTED].",
		},
		{
			in:   "sig=\"left fixture token=\"\u2014NOT approved",
			want: "[REDACTED]\u2014NOT approved",
		},
		{
			in:   `sig="left fixture token=":`,
			want: "[REDACTED]:",
		},
		{
			in:   `sig="left fixture token=", ok`,
			want: "[REDACTED], ok",
		},
		{
			in:   `(sig="left fixture token=")`,
			want: "([REDACTED])",
		},
		{
			in:   "sig=abc==",
			want: "[REDACTED]",
		},
	} {
		if got := SanitizeAgentRationale(tc.in); got != tc.want {
			t.Fatalf("SanitizeAgentRationale(%q) = %q, want %q", tc.in, got, tc.want)
		}
		if got := SanitizeAgentSensitiveText(tc.in); got != tc.want {
			t.Fatalf("SanitizeAgentSensitiveText(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
	// Empty assignments separated by line breaks or Unicode separators must not consume the next key=.
	for _, tc := range []struct {
		in            string
		wantSensitive string
		wantRationale string
	}{
		{
			in:            "sig=\u2028token=\"fixture\"",
			wantSensitive: "sig=\u2028[REDACTED]",
			wantRationale: "sig= [REDACTED]",
		},
		{
			in:            "sig=\ntoken=\"fixture\"",
			wantSensitive: "sig=\n[REDACTED]",
			wantRationale: "sig= [REDACTED]",
		},
		{
			in:            "sig=\u2029token={fixture}",
			wantSensitive: "sig=\u2029[REDACTED]",
			wantRationale: "sig= [REDACTED]",
		},
		{
			in:            "sig=\u2028sig=sig=",
			wantSensitive: "sig=\u2028[REDACTED]",
			wantRationale: "sig= [REDACTED]",
		},
	} {
		if got := SanitizeAgentSensitiveText(tc.in); got != tc.wantSensitive {
			t.Fatalf("SanitizeAgentSensitiveText(%q) = %q, want %q", tc.in, got, tc.wantSensitive)
		}
		if got := SanitizeAgentRationale(tc.in); got != tc.wantRationale {
			t.Fatalf("SanitizeAgentRationale(%q) = %q, want %q", tc.in, got, tc.wantRationale)
		}
	}
	// Linear-time stress check on 5,000 repeated same-line unclosed wrapped values (strict O(n), zero leaks).
	const stressCount = 5000
	for _, tc := range []struct {
		name string
		in   string
		want string
	}{
		{
			name: "unclosed_braces",
			in:   strings.Repeat("sig={secret ", stressCount),
			want: strings.Repeat("[REDACTED] ", stressCount),
		},
		{
			name: "unclosed_braces_trailing_close",
			in:   strings.Repeat("sig={secret ", stressCount) + "}",
			want: strings.Repeat("[REDACTED] ", stressCount-1) + "[REDACTED]",
		},
		{
			name: "repeated_unclosed_backticks",
			in:   strings.Repeat("token=`secret ", stressCount),
			want: strings.Repeat("[REDACTED] ", stressCount),
		},
		{
			name: "single_unclosed_backtick_long_line",
			in:   "token=`secret " + strings.Repeat("a", stressCount*8),
			want: "[REDACTED] " + strings.Repeat("a", stressCount*8),
		},
	} {
		started := time.Now()
		got := redactSignedParams(tc.in)
		elapsed := time.Since(started)
		if got != tc.want {
			t.Fatalf("stress case %s mismatch (len got=%d want=%d, leaked=%v)", tc.name, len(got), len(tc.want), strings.Contains(got, "secret"))
		}
		if elapsed > 10*time.Second {
			t.Fatalf("stress case %s took %v (expected O(n) linear time even under -race)", tc.name, elapsed)
		}
	}
	// Also verify end-to-end SanitizeAgentSensitiveText on repeated unclosed wrappers.
	if got := SanitizeAgentSensitiveText(strings.Repeat("sig={secret ", 200) + strings.Repeat("token=`secret ", 200)); strings.Contains(got, "secret") {
		t.Fatalf("SanitizeAgentSensitiveText leaked repeated unclosed wrapper secret")
	}
	// Non-breaking space (\u00a0) acts as a valid key boundary in both helpers.
	if got, want := SanitizeAgentSensitiveText("note\u00a0X-Amz-Signature=fixture"), "note\u00a0[REDACTED]"; got != want {
		t.Fatalf("SanitizeAgentSensitiveText(NBSP) = %q, want %q", got, want)
	}
	if got, want := SanitizeAgentRationale("note\u00a0X-Amz-Signature=fixture"), "note [REDACTED]"; got != want {
		t.Fatalf("SanitizeAgentRationale(NBSP) = %q, want %q", got, want)
	}
	// Non-signed URLs and hyphenated/underscored compound parameter names stay completely intact.
	for _, safe := range []string{
		"Docs https://example.com/docs/v(1)/readme.md",
		"https://example.com/photo(1).png?show-token=false",
		"photo(1).png?show-token=false",
		"my_sig=1",
		"mytoken=1",
	} {
		if got := SanitizeAgentSensitiveText(safe); got != safe {
			t.Fatalf("SanitizeAgentSensitiveText(%q) = %q, want unchanged", safe, got)
		}
		if got := SanitizeAgentRationale(safe); got != safe {
			t.Fatalf("SanitizeAgentRationale(%q) = %q, want unchanged", safe, got)
		}
	}
	// 240-char rationale starting with two short home paths + trailing signed URL must redact BEFORE truncation.
	const signedParenURL = "https://blob.example.test/images/photo(1).png?sv=2024&sig=sample"
	const twoShortPaths = "/Users/a/1 /Users/a/2 "
	padLen := 240 - len(twoShortPaths) - len(signedParenURL) - 1
	boundaryRationale := twoShortPaths + strings.Repeat("x", padLen) + " " + signedParenURL
	if utf8.RuneCountInString(boundaryRationale) != 240 {
		t.Fatalf("test fixture length=%d want 240", utf8.RuneCountInString(boundaryRationale))
	}
	boundarySanitized := SanitizeAgentRationale(boundaryRationale)
	if utf8.RuneCountInString(boundarySanitized) > 240 {
		t.Fatalf("boundarySanitized exceeded 240 runes: %d", utf8.RuneCountInString(boundarySanitized))
	}
	for _, leaked := range []string{"/Users/a/1", "/Users/a/2", "blob.example.test", "photo(1)", "sv=2024", "sig=", "sample"} {
		if strings.Contains(boundarySanitized, leaked) {
			t.Fatalf("240-char path+signedURL rationale leaked %q in %q", leaked, boundarySanitized)
		}
	}

	nested := map[string]any{
		"path":   "/Users/alice/secret/file.go",
		"items":  []any{"/home/bob/data", map[string]any{"win": `C:\Users\eve\creds.json`}},
		"raw":    json.RawMessage(`{"sock":"/private/tmp/linger.sock","count":3}`),
		"normal": "safe-value",
	}
	cleanedJSON := SanitizeJSONHostPaths(nested).(map[string]any)
	encoded, _ := json.Marshal(cleanedJSON)
	if strings.Contains(string(encoded), "alice") || strings.Contains(string(encoded), "bob") ||
		strings.Contains(string(encoded), "eve") || strings.Contains(string(encoded), "/private/tmp") {
		t.Fatalf("SanitizeJSONHostPaths leaked host path: %s", encoded)
	}
	if !strings.Contains(string(encoded), "safe-value") {
		t.Fatalf("SanitizeJSONHostPaths altered safe value: %s", encoded)
	}

	// ResolveEffectiveRedact defaults to true and blocks redact=false under restricted contexts.
	f := false
	tr := true
	normalMeta := agentauth.Authorization{
		Principal:  &agentcredential.Principal{AgentType: "anotherme"},
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	if redact, err := ResolveEffectiveRedact(normalMeta, nil); err != nil || !redact {
		t.Fatalf("nil requested: redact=%v err=%v", redact, err)
	}
	if redact, err := ResolveEffectiveRedact(normalMeta, &tr); err != nil || !redact {
		t.Fatalf("true requested: redact=%v err=%v", redact, err)
	}
	if redact, err := ResolveEffectiveRedact(normalMeta, &f); err != nil || redact {
		t.Fatalf("false in normal meta: redact=%v err=%v", redact, err)
	}

	sweepAuth := normalMeta
	sweepAuth.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	if redact, err := ResolveEffectiveRedact(sweepAuth, &f); !errors.Is(err, agentauth.ErrReadOnlySweepForbidden) || !redact {
		t.Fatalf("false in read_only_sweep: redact=%v err=%v", redact, err)
	}

	taintedAuth := normalMeta
	taintedAuth.ExternalAttribution = agentauth.ExternalAttribution{ExternalNonOwner: true}
	if redact, err := ResolveEffectiveRedact(taintedAuth, &f); !errors.Is(err, agentauth.ErrExternalNonOwnerForbidden) || !redact {
		t.Fatalf("false in external non-Owner: redact=%v err=%v", redact, err)
	}

	taskAuth := normalMeta
	taskAuth.ParticipantTaskID = "task_1"
	if redact, err := ResolveEffectiveRedact(taskAuth, &f); !errors.Is(err, agentauth.ErrTaskContextForbidden) || !redact {
		t.Fatalf("false in alter_ego task: redact=%v err=%v", redact, err)
	}

	generalAuth := agentauth.Authorization{
		Principal:  &agentcredential.Principal{AgentType: "general"},
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	if redact, err := ResolveEffectiveRedact(generalAuth, &f); !errors.Is(err, agentauth.ErrForbidden) || !redact {
		t.Fatalf("false for general agent: redact=%v err=%v", redact, err)
	}
	if redact, err := ResolveEffectiveRedact(agentauth.Authorization{}, &f); !errors.Is(err, agentauth.ErrForbidden) || !redact {
		t.Fatalf("false for nil principal: redact=%v err=%v", redact, err)
	}
	if redact, err := ResolveEffectiveRedact(generalAuth, nil); err != nil || !redact {
		t.Fatalf("default redact for general agent: redact=%v err=%v", redact, err)
	}
}

func TestCreateAndWriteCliConfirmationGatesAndEnvelope(t *testing.T) {
	t.Parallel()

	wantExp := time.Date(2026, 12, 9, 15, 30, 0, 0, time.UTC)
	baseAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_1",
			AgentActorID:   "actor_agent_1",
			AgentType:      "anotherme",
			SponsorActorID: "actor_sponsor_1",
		},
		RoomID:           "room_1",
		SponsorAccountID: "acct_host_owner",
		PolicyMode:       agentcredential.PolicyModeDefault,
	}
	baseSpec := CliConfirmationSpec{
		ActionCode:           "privacy_router.update_glossary",
		Domain:               "privacy-router",
		RiskLevel:            "critical",
		ComputerID:           "comp_1",
		HostOwnerRequired:    true,
		ExpectedStateVersion: "rev_9",
		Params:               json.RawMessage(`{"action":"replace"}`),
		AgentRationale:       "Sync\u202e glossary\nrules",
		TargetSummary:        "Glossary at /Users/alice/glossary.json",
		ActionSummary:        "Update glossary at /Users/alice/glossary.json",
	}

	t.Run("external non-owner returns 403 and never creates a card", func(t *testing.T) {
		cardCreated := false
		application := &App{
			cliConfirmationRoom: func(context.Context, agentauth.Authorization) (string, error) {
				return "room_1", nil
			},
			cliCreateDecision: func(context.Context, string, string, string, []byte, typedcard.DecisionCommand) (typedcard.CreateResult, error) {
				cardCreated = true
				return typedcard.CreateResult{}, nil
			},
		}
		tainted := baseAuth
		tainted.ExternalAttribution = agentauth.ExternalAttribution{ExternalNonOwner: true}

		c, rec := newCliFacadeTestGinContext(http.MethodPost, "/api/agent/v1/cli-test", "Bearer th_run_tainted")
		if application.createAndWriteCliConfirmation(c, tainted, baseSpec) {
			t.Fatal("expected external non-Owner confirmation to fail")
		}
		if cardCreated {
			t.Fatal("ExternalNonOwner must NEVER create a confirmation card")
		}
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status=%d want 403", rec.Code)
		}
	})

	t.Run("read_only_sweep and alter_ego task return 403 without creating a card", func(t *testing.T) {
		for name, mutate := range map[string]func(*agentauth.Authorization){
			"read_only_sweep": func(a *agentauth.Authorization) { a.PolicyMode = agentcredential.PolicyModeReadOnlySweep },
			"alter_ego_task":  func(a *agentauth.Authorization) { a.ParticipantTaskID = "task_1" },
		} {
			t.Run(name, func(t *testing.T) {
				cardCreated := false
				application := &App{
					cliCreateDecision: func(context.Context, string, string, string, []byte, typedcard.DecisionCommand) (typedcard.CreateResult, error) {
						cardCreated = true
						return typedcard.CreateResult{}, nil
					},
				}
				auth := baseAuth
				mutate(&auth)
				c, rec := newCliFacadeTestGinContext(http.MethodPost, "/api/agent/v1/cli-test", "Bearer th_run_1")
				if application.createAndWriteCliConfirmation(c, auth, baseSpec) {
					t.Fatalf("%s unexpectedly succeeded", name)
				}
				if cardCreated || rec.Code != http.StatusForbidden {
					t.Fatalf("%s: cardCreated=%v status=%d", name, cardCreated, rec.Code)
				}
			})
		}
	})

	t.Run("happy path returns unified pending_confirmation JSON envelope and audit log", func(t *testing.T) {
		var logs bytes.Buffer
		var capturedCmd typedcard.DecisionCommand
		application := &App{
			logger: slog.New(slog.NewJSONHandler(&logs, nil)),
			hostOwnerAccountResolver: func(context.Context) (string, error) {
				return "acct_host_owner", nil
			},
			cliConfirmationRoom: func(_ context.Context, auth agentauth.Authorization) (string, error) {
				if auth.SponsorActorID != "actor_sponsor_1" {
					return "", errors.New("unexpected sponsor")
				}
				return "room_sponsor_direct", nil
			},
			cliCreateDecision: func(_ context.Context, roomID, agentID, _ string, _ []byte, cmd typedcard.DecisionCommand) (typedcard.CreateResult, error) {
				capturedCmd = cmd
				return typedcard.CreateResult{
					Status:     http.StatusCreated,
					DecisionID: "decision_cli_99",
					MessageID:  "message_cli_99",
					ExpiresAt:  &wantExp,
				}, nil
			},
		}

		c, rec := newCliFacadeTestGinContext(http.MethodPost, "/api/agent/v1/cli-test", "Bearer th_run_ok")
		if !application.createAndWriteCliConfirmation(c, baseAuth, baseSpec) {
			t.Fatalf("createAndWriteCliConfirmation failed: status=%d body=%s", rec.Code, rec.Body.String())
		}
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d want 200", rec.Code)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-store" {
			t.Fatalf("Cache-Control=%q want no-store", got)
		}

		var resp CliPendingConfirmationResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal response: %v", err)
		}
		if resp.Status != "pending_confirmation" ||
			resp.ApprovalRequestID != "decision_cli_99" ||
			resp.RoomID != "room_sponsor_direct" ||
			resp.MessageID != "message_cli_99" ||
			resp.ExpiresAt != wantExp.Format(time.RFC3339) ||
			resp.ActionCode != "privacy_router.update_glossary" {
			t.Fatalf("unexpected pending_confirmation response: %+v", resp)
		}
		if strings.Contains(resp.ActionSummary, "/Users/alice") {
			t.Fatalf("action_summary leaked host path: %q", resp.ActionSummary)
		}
		if capturedCmd.DeciderActorID != "actor_sponsor_1" ||
			capturedCmd.CliActionConfirmation == nil ||
			capturedCmd.CliActionConfirmation.View.CanRemember ||
			!typedcard.VerifyCliActionDigest(capturedCmd.CliActionConfirmation.Request) {
			t.Fatalf("unexpected DecisionCommand: %+v", capturedCmd)
		}
		if strings.ContainsRune(capturedCmd.CliActionConfirmation.View.AgentRationale, '\u202e') {
			t.Fatalf("rationale retained bidi override: %q", capturedCmd.CliActionConfirmation.View.AgentRationale)
		}
		if !strings.Contains(logs.String(), "cli_action_confirmation.issued") {
			t.Fatalf("expected cli_action_confirmation.issued audit log, got: %s", logs.String())
		}
	})

	t.Run("maps typedcard.ErrInvalid to HTTP 400 invalid_request while keeping ErrAssigneeNotMember 403", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			err      error
			wantCode int
			wantErr  string
		}{
			{name: "invalid_draft", err: typedcard.ErrInvalid, wantCode: http.StatusBadRequest, wantErr: "invalid_request"},
			{name: "assignee_not_member", err: typedcard.ErrAssigneeNotMember, wantCode: http.StatusForbidden, wantErr: "forbidden"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				application := &App{
					hostOwnerAccountResolver: func(context.Context) (string, error) {
						return "acct_host_owner", nil
					},
					cliConfirmationRoom: func(context.Context, agentauth.Authorization) (string, error) {
						return "room_sponsor_direct", nil
					},
					cliCreateDecision: func(context.Context, string, string, string, []byte, typedcard.DecisionCommand) (typedcard.CreateResult, error) {
						return typedcard.CreateResult{}, tc.err
					},
				}
				c, rec := newCliFacadeTestGinContext(http.MethodPost, "/api/agent/v1/cli-test", "Bearer th_run_ok")
				if application.createAndWriteCliConfirmation(c, baseAuth, baseSpec) {
					t.Fatalf("%s unexpectedly succeeded", tc.name)
				}
				if rec.Code != tc.wantCode {
					t.Fatalf("%s: status=%d want %d body=%s", tc.name, rec.Code, tc.wantCode, rec.Body.String())
				}
				if !strings.Contains(rec.Body.String(), `"`+tc.wantErr+`"`) {
					t.Fatalf("%s: expected error code %q in body=%s", tc.name, tc.wantErr, rec.Body.String())
				}
			})
		}
	})
}

package agentconnectedapps

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

type stubAttributionResolver struct{}

func (stubAttributionResolver) ResolveExternalAttribution(context.Context, string, string, string, string) (ExternalAttribution, error) {
	return ExternalAttribution{}, nil
}

func (stubAttributionResolver) ApplyToolWatermark(_ string, arguments map[string]any, askerName, agentName string) map[string]any {
	cloned := maps.Clone(arguments)
	if body, ok := cloned["body"].(string); ok {
		cloned["body"] = body + "\n\nasked by " + askerName + " via " + agentName
	}
	return cloned
}

type stubWriteProvider struct {
	tool     composio.Tool
	executed bool
}

func (p *stubWriteProvider) SearchTools(context.Context, composio.ToolSearchRequest) ([]composio.Tool, error) {
	return nil, nil
}
func (p *stubWriteProvider) GetTool(context.Context, string, string) (composio.Tool, error) {
	return p.tool, nil
}
func (p *stubWriteProvider) ExecuteTool(context.Context, string, string, string, string, map[string]any) (composio.ToolExecution, error) {
	p.executed = true
	return composio.ToolExecution{Successful: true, Data: map[string]any{"ok": true}}, nil
}
func (p *stubWriteProvider) GetConnectionStatusForToolkit(context.Context, string, string) (composio.ConnectionStatus, error) {
	return composio.ConnectionActive, nil
}
func (p *stubWriteProvider) GetDiscordChannelGuild(context.Context, string, string) (string, error) {
	return "", nil
}

func TestExternalNonOwnerForcesSponsorConfirmationAndWatermark(t *testing.T) {
	tool := composio.Tool{
		Slug:    "GITHUB_CREATE_AN_ISSUE_COMMENT",
		Version: "20260401_01",
	}
	tool.Toolkit.Slug = "github"
	provider := &stubWriteProvider{tool: tool}
	svc := &Service{
		provider:            provider,
		externalAttribution: stubAttributionResolver{},
	}
	conn := externalsource.AgentToolConnection{
		ID:                   "conn_github_1",
		AppKey:               "github",
		ToolkitSlug:          "github",
		UpstreamConnectionID: "up_1",
		UserID:               "usr_owner",
		WritePolicy:          externalsource.WritePolicyAlwaysAllow,
	}
	attr := ExternalAttribution{
		ExternalNonOwner: true,
		AskerDisplayName: "Alice",
		AgentDisplayName: "CodeBot",
	}

	// Even with WritePolicyAlwaysAllow, a non-Owner external trigger MUST be
	// held for Sponsor confirmation (canRemember=false) AND carry the watermark.
	res, err := svc.executeWithAttribution(t.Context(), ExecuteInput{
		ConnectionID: conn.ID,
		ToolSlug:     "GITHUB_CREATE_AN_ISSUE_COMMENT",
		ToolVersion:  "20260401_01",
		Arguments: map[string]any{
			"owner":        "acme",
			"repo":         "app",
			"issue_number": 42,
			"body":         "Tests look green.",
		},
	}, &attr, func(context.Context) (externalsource.AgentToolConnection, error) {
		return conn, nil
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if provider.executed {
		t.Fatal("non-Owner external write must never execute without Sponsor confirmation")
	}
	if res.Confirmation == nil {
		t.Fatal("expected PreparedConfirmation for non-Owner external write")
	}
	if res.Confirmation.Card.CanRemember {
		t.Fatal("non-Owner external write confirmation must have CanRemember=false")
	}
	var stored confirmationAction
	if err := json.Unmarshal(res.Confirmation.Action, &stored); err != nil {
		t.Fatal(err)
	}
	body, _ := stored.Arguments["body"].(string)
	if !strings.HasSuffix(body, "\n\nasked by Alice via CodeBot") {
		t.Fatalf("expected watermarked body on stored action, got %q", body)
	}
	if res.Confirmation.Card.Message == nil || !strings.Contains(res.Confirmation.Card.Message.Body, "asked by Alice via CodeBot") {
		t.Fatalf("expected watermarked body visible on Sponsor confirmation card, got %+v", res.Confirmation.Card.Message)
	}
}

type trackingAttributionResolver struct {
	stubAttributionResolver
	called bool
}

func (r *trackingAttributionResolver) ResolveExternalAttribution(context.Context, string, string, string, string) (ExternalAttribution, error) {
	r.called = true
	// Simulate a muted external thread where live DB lookup no longer sees taint.
	return ExternalAttribution{ExternalNonOwner: false}, nil
}

func TestImmutableRunTokenExternalTaintPersistsAfterThreadMute(t *testing.T) {
	resolver := &trackingAttributionResolver{}
	svc := &Service{
		externalAttribution: resolver,
	}
	auth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_acme",
			AgentActorID:   "actor_bot",
			AgentID:        "agent_bot",
			AgentType:      "general",
			SponsorActorID: "actor_owner",
		},
		RoomID: "room_ext_1",
		ExternalAttribution: agentauth.ExternalAttribution{
			ExternalNonOwner: true,
			AskerDisplayName: "External Charlie",
			AgentDisplayName: "CodeBot",
		},
	}

	attr, err := svc.resolveExecutionAttribution(t.Context(), auth)
	if err != nil {
		t.Fatalf("resolveExecutionAttribution() error = %v", err)
	}
	if !attr.ExternalNonOwner || attr.AskerDisplayName != "External Charlie" || attr.AgentDisplayName != "CodeBot" {
		t.Fatalf("resolved attribution = %+v, want immutable Run Token taint", attr)
	}
	if resolver.called {
		t.Fatal("immutable Run Token taint must not be downgraded by mutable DB lookup")
	}

	// Direct mail draft saves must remain blocked under immutable Run Token taint
	// even on an always_allow connection.
	conn := externalsource.AgentToolConnection{
		ID:          "conn_gmail_1",
		AppKey:      "gmail",
		ToolkitSlug: "gmail",
		WritePolicy: externalsource.WritePolicyAlwaysAllow,
	}
	if err := canDirectlySaveMailDraft(conn, attr); !errors.Is(err, agentauth.ErrForbidden) {
		t.Fatalf("canDirectlySaveMailDraft under immutable external taint = %v, want ErrForbidden", err)
	}
}

func TestExternalNonOwnerAndAlwaysAskHoldMailDraftToolsAndInjectWatermark(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name     string
		appKey   string
		toolkit  string
		toolSlug string
	}{
		{"gmail draft", "gmail", "gmail", "GMAIL_CREATE_EMAIL_DRAFT"},
		{"outlook draft", "outlook", "outlook", "OUTLOOK_CREATE_DRAFT"},
		{"feishu draft", "feishu_mail", "feishu_mail", "FEISHU_MAIL_CREATE_DRAFT"},
	}
	for _, tc := range cases {
		t.Run(tc.name+"/always_ask", func(t *testing.T) {
			tool := composio.Tool{Slug: tc.toolSlug, Version: "20260401_01"}
			tool.Toolkit.Slug = tc.toolkit
			provider := &stubWriteProvider{tool: tool}
			svc := &Service{provider: provider, externalAttribution: stubAttributionResolver{}}
			conn := externalsource.AgentToolConnection{
				ID: "conn_" + tc.appKey, AppKey: tc.appKey, ToolkitSlug: tc.toolkit,
				UpstreamConnectionID: "up_1", UserID: "usr_owner",
				WritePolicy: externalsource.WritePolicyAlwaysAsk,
			}
			res, err := svc.executeWithAttribution(t.Context(), ExecuteInput{
				ConnectionID: conn.ID, ToolSlug: tc.toolSlug, ToolVersion: "20260401_01",
				Arguments: map[string]any{"to": "bob@example.test", "subject": "Hi", "body": "Draft body"},
			}, &ExternalAttribution{}, func(context.Context) (externalsource.AgentToolConnection, error) {
				return conn, nil
			})
			if err != nil {
				t.Fatalf("execute error: %v", err)
			}
			if provider.executed || res.Confirmation == nil {
				t.Fatalf("%s must hold under WritePolicyAlwaysAsk", tc.toolSlug)
			}
		})

		t.Run(tc.name+"/external_non_owner", func(t *testing.T) {
			tool := composio.Tool{Slug: tc.toolSlug, Version: "20260401_01"}
			tool.Toolkit.Slug = tc.toolkit
			provider := &stubWriteProvider{tool: tool}
			svc := &Service{provider: provider, externalAttribution: stubAttributionResolver{}}
			conn := externalsource.AgentToolConnection{
				ID: "conn_" + tc.appKey, AppKey: tc.appKey, ToolkitSlug: tc.toolkit,
				UpstreamConnectionID: "up_1", UserID: "usr_owner",
				WritePolicy: externalsource.WritePolicyAlwaysAllow,
			}
			attr := ExternalAttribution{ExternalNonOwner: true, AskerDisplayName: "Mallory", AgentDisplayName: "MailBot"}
			res, err := svc.executeWithAttribution(t.Context(), ExecuteInput{
				ConnectionID: conn.ID, ToolSlug: tc.toolSlug, ToolVersion: "20260401_01",
				Arguments: map[string]any{"to": "bob@example.test", "subject": "Hi", "body": "Draft body"},
			}, &attr, func(context.Context) (externalsource.AgentToolConnection, error) {
				return conn, nil
			})
			if err != nil {
				t.Fatalf("execute error: %v", err)
			}
			if provider.executed || res.Confirmation == nil || res.Confirmation.Card.CanRemember {
				t.Fatalf("%s must hold strictly with CanRemember=false for external non-owner", tc.toolSlug)
			}
			var stored confirmationAction
			if err := json.Unmarshal(res.Confirmation.Action, &stored); err != nil {
				t.Fatal(err)
			}
			body, _ := stored.Arguments["body"].(string)
			if !strings.HasSuffix(body, "\n\nasked by Mallory via MailBot") {
				t.Fatalf("%s missing attribution watermark in stored draft: %q", tc.toolSlug, body)
			}
		})
	}
}

func TestExternalNonOwnerHoldsGitHubWorkspaceWritesEvenUnderAlwaysAllow(t *testing.T) {
	t.Parallel()
	validSHA := "0123456789abcdef0123456789abcdef01234567"
	cases := []struct {
		slug string
		args map[string]any
	}{
		{
			slug: "GITHUB_CREATE_A_REFERENCE",
			args: map[string]any{
				"owner": "oldwinter",
				"repo":  "linger",
				"ref":   "refs/heads/feat/external-request",
				"sha":   validSHA,
			},
		},
		{
			slug: "GITHUB_CREATE_A_COMMIT",
			args: map[string]any{
				"owner":   "oldwinter",
				"repo":    "linger",
				"message": "Apply change",
				"tree":    validSHA,
			},
		},
		{
			slug: "GITHUB_CREATE_A_PULL_REQUEST",
			args: map[string]any{
				"owner": "oldwinter",
				"repo":  "linger",
				"title": "External PR",
				"head":  "feat/external-request",
				"base":  "main",
				"body":  "Requested changes",
			},
		},
		{
			slug: "GITHUB_COMMIT_MULTIPLE_FILES",
			args: map[string]any{
				"owner":       "oldwinter",
				"repo":        "linger",
				"branch":      "feat/external-request",
				"max_retries": float64(2),
				"message":     "External commit",
				"upserts": []any{
					map[string]any{"path": "docs/ext.md", "content": "hello"},
				},
			},
		},
		{
			slug: "GITHUB_DELETE_A_REFERENCE",
			args: map[string]any{
				"owner": "oldwinter",
				"repo":  "linger",
				"ref":   "heads/feat/external-request",
			},
		},
		{
			slug: "GITHUB_DELETE_BRANCH",
			args: map[string]any{
				"owner":  "oldwinter",
				"repo":   "linger",
				"branch": "feat/external-request",
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.slug, func(t *testing.T) {
			tool := composio.Tool{Slug: tc.slug, Version: "20260401_01"}
			tool.Toolkit.Slug = "github"
			provider := &stubWriteProvider{tool: tool}
			svc := &Service{provider: provider, externalAttribution: stubAttributionResolver{}}
			conn := externalsource.AgentToolConnection{
				ID:                   "conn_github_ext",
				AppKey:               "github",
				ToolkitSlug:          "github",
				UpstreamConnectionID: "up_gh_1",
				UserID:               "usr_owner",
				WritePolicy:          externalsource.WritePolicyAlwaysAllow,
			}
			attr := ExternalAttribution{
				ExternalNonOwner: true,
				AskerDisplayName: "External Bob",
				AgentDisplayName: "CodeBot",
			}

			res, err := svc.executeWithAttribution(t.Context(), ExecuteInput{
				ConnectionID: conn.ID,
				ToolSlug:     tc.slug,
				ToolVersion:  "20260401_01",
				Arguments:    tc.args,
			}, &attr, func(context.Context) (externalsource.AgentToolConnection, error) {
				return conn, nil
			})
			if err != nil {
				t.Fatalf("execute error: %v", err)
			}
			if provider.executed {
				t.Fatalf("%s must never execute automatically when triggered by an external non-owner", tc.slug)
			}
			if res.Confirmation == nil || res.Confirmation.Card.CanRemember {
				t.Fatalf("%s must hold strictly with CanRemember=false for external non-owner, got %+v", tc.slug, res.Confirmation)
			}
			if tc.slug == "GITHUB_CREATE_A_PULL_REQUEST" {
				var stored confirmationAction
				if err := json.Unmarshal(res.Confirmation.Action, &stored); err != nil {
					t.Fatal(err)
				}
				body, _ := stored.Arguments["body"].(string)
				if !strings.HasSuffix(body, "\n\nasked by External Bob via CodeBot") {
					t.Fatalf("expected watermark on PR body, got %q", body)
				}
			}
		})
	}
}

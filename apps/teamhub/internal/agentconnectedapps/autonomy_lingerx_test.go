package agentconnectedapps

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestAttachConnectorAutonomyEnforcesEnterpriseLockAndIrreversibleVerbs(t *testing.T) {
	conn := externalsource.AgentToolConnection{AppKey: "stripe"}

	irreversibleCases := []struct {
		slug     string
		boundary string
	}{
		{slug: "STRIPE_ISSUE_REFUND", boundary: "payment_spend"},
		{slug: "STRIPE_CREATE_TRANSFER", boundary: "payment_spend"},
		{slug: "POSTGRES_DROP_TABLE", boundary: "destructive_delete"},
		{slug: "NOTION_PUBLISH_PAGE", boundary: "outbound_send"},
		{slug: "SLACK_BROADCAST_CHANNEL", boundary: "outbound_send"},
		{slug: "GMAIL_FORWARD_THREAD", boundary: "outbound_send"},
		{slug: "CALENDAR_INVITE_GUESTS", boundary: "outbound_send"},
		{slug: "GITHUB_GRANT_ADMIN_ACCESS", boundary: "security_policy_mutation"},
	}

	svc := &Service{}
	ctx := withRouteTenantID(context.Background(), "tenant_ent")
	for _, tc := range irreversibleCases {
		t.Run(tc.slug, func(t *testing.T) {
			streakCalls := 0
			lookupCtx := withAutonomyStreakLookup(ctx, func(_ context.Context, _ string, _ externalsource.AgentToolConnection, _ string) int {
				streakCalls++
				return 9
			})
			card := &typedcard.ConnectorWriteView{
				Kind:        "action",
				CanRemember: true,
			}
			svc.attachConnectorAutonomy(lookupCtx, conn, confirmationAction{ToolSlug: tc.slug}, tierConfirmStrict, card)
			if card.CanRemember {
				t.Fatalf("expected CanRemember=false for %s", tc.slug)
			}
			if card.Autonomy == nil {
				t.Fatalf("expected Autonomy metadata for %s", tc.slug)
			}
			if card.Autonomy.RiskTier != "irreversible" || card.Autonomy.IrreversibleBoundary != tc.boundary || card.Autonomy.CanRemember {
				t.Fatalf("expected irreversible/%s for %s, got %+v", tc.boundary, tc.slug, card.Autonomy)
			}
			if card.Autonomy.CleanApprovalStreak != 0 || card.Autonomy.SuggestAutoAllow || streakCalls != 0 {
				t.Fatalf("expected irreversible action to skip streak query and stay 0, got streak=%d suggest=%v calls=%d", card.Autonomy.CleanApprovalStreak, card.Autonomy.SuggestAutoAllow, streakCalls)
			}
			if card.Autonomy.ReviewEngine != "" || card.Autonomy.LocalZeroEgress {
				t.Fatalf("expected connector autonomy to omit local auto-review engine badge, got %+v", card.Autonomy)
			}
		})
	}

	t.Run("enterprise category lock disables remember and flags EnterpriseLocked", func(t *testing.T) {
		lockedSvc := &Service{}
		lockedSvc.SetEnterpriseAutoReviewLock(func(_ context.Context, tenantID, actionCategory string) (bool, bool) {
			if tenantID != "tenant_ent" {
				t.Fatalf("unexpected tenantID %q", tenantID)
			}
			return actionCategory == "connected_app.github.workspace_write", false
		})
		streakCalls := 0
		lookupCtx := withAutonomyStreakLookup(ctx, func(_ context.Context, _ string, _ externalsource.AgentToolConnection, _ string) int {
			streakCalls++
			return 7
		})
		card := &typedcard.ConnectorWriteView{
			Kind:        "action",
			CanRemember: true,
		}
		lockedSvc.attachConnectorAutonomy(lookupCtx, externalsource.AgentToolConnection{AppKey: "github"}, confirmationAction{ToolSlug: "GITHUB_UPDATE_ISSUE"}, tierWorkspaceWrite, card)
		if card.CanRemember {
			t.Fatalf("expected enterprise lock to clear card.CanRemember")
		}
		if card.Autonomy == nil || !card.Autonomy.EnterpriseLocked || card.Autonomy.CanRemember || card.Autonomy.CleanApprovalStreak != 0 || streakCalls != 0 {
			t.Fatalf("expected EnterpriseLocked=true, CanRemember=false, CleanApprovalStreak=0, calls=0; got autonomy=%+v calls=%d", card.Autonomy, streakCalls)
		}
	})

	t.Run("enterprise DisableGraduatedAutonomy disables remember globally", func(t *testing.T) {
		disabledSvc := &Service{}
		disabledSvc.SetEnterpriseAutoReviewLock(func(_ context.Context, _, _ string) (bool, bool) {
			return false, true
		})
		card := &typedcard.ConnectorWriteView{
			Kind:        "action",
			CanRemember: true,
		}
		disabledSvc.attachConnectorAutonomy(ctx, externalsource.AgentToolConnection{AppKey: "linear"}, confirmationAction{ToolSlug: "LINEAR_UPDATE_ISSUE"}, tierWorkspaceWrite, card)
		if card.CanRemember || card.Autonomy == nil || !card.Autonomy.EnterpriseLocked || card.Autonomy.CanRemember || card.Autonomy.CleanApprovalStreak != 0 {
			t.Fatalf("expected DisableGraduatedAutonomy to enforce EnterpriseLocked, got card.CanRemember=%v autonomy=%+v", card.CanRemember, card.Autonomy)
		}
	})

	t.Run("unlocked reversible write remains rememberable", func(t *testing.T) {
		unlockedSvc := &Service{}
		unlockedSvc.SetEnterpriseAutoReviewLock(func(_ context.Context, _, _ string) (bool, bool) {
			return false, false
		})
		card := &typedcard.ConnectorWriteView{
			Kind:        "action",
			CanRemember: true,
		}
		unlockedSvc.attachConnectorAutonomy(ctx, externalsource.AgentToolConnection{AppKey: "linear"}, confirmationAction{ToolSlug: "LINEAR_UPDATE_ISSUE"}, tierWorkspaceWrite, card)
		if !card.CanRemember || card.Autonomy == nil || card.Autonomy.EnterpriseLocked || !card.Autonomy.CanRemember || card.Autonomy.RiskTier != "medium" || card.Autonomy.ActionCategory != "connected_app.linear.workspace_write" {
			t.Fatalf("expected unlocked reversible write to remain rememberable, got card.CanRemember=%v autonomy=%+v", card.CanRemember, card.Autonomy)
		}
		if card.Autonomy.ReviewEngine != "" || card.Autonomy.LocalZeroEgress {
			t.Fatalf("expected connector write to omit ReviewEngine and LocalZeroEgress, got %+v", card.Autonomy)
		}
	})
}

func TestStrictConfirmAutonomyIsolationAndWorkspaceWriteStreak(t *testing.T) {
	t.Parallel()

	conn := externalsource.AgentToolConnection{
		ID:                   "conn_github_1",
		AppKey:               "github",
		ToolkitSlug:          "github",
		DisplayName:          "GitHub",
		IdentityLabel:        "demo-user",
		UpstreamConnectionID: "up_gh_1",
		UserID:               "owner_1",
		WritePolicy:          externalsource.WritePolicyAuto,
	}

	approvalsByCategory := map[string]int{}
	lookupCalls := 0
	baseCtx := withRouteTenantID(t.Context(), "tenant_demo")
	ctx := withAutonomyStreakLookup(baseCtx, func(_ context.Context, _ string, _ externalsource.AgentToolConnection, category string) int {
		lookupCalls++
		return approvalsByCategory[category]
	})

	// Repeatedly executing GITHUB_RUN_GRAPH_QL_QUERY mutations MUST land in
	// connected_app.github.strict_confirm, skip streak queries, omit local
	// review engine fields, and NEVER pollute workspace_write streak.
	gqlTool := tool(githubGraphQLTool, "github")
	gqlProvider := &recordingProvider{tool: gqlTool}
	gqlSvc := &Service{provider: gqlProvider}
	mutationArgs := map[string]any{
		"query": `mutation { closeIssue(input:{issueId:"I_1"}) { clientMutationId } }`,
	}
	for i := 0; i < 5; i++ {
		res, err := gqlSvc.execute(ctx, ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     gqlTool.Slug,
			ToolVersion:  gqlTool.Version,
			Arguments:    mutationArgs,
		}, func(context.Context) (externalsource.AgentToolConnection, error) {
			return conn, nil
		})
		if err != nil {
			t.Fatalf("iteration %d: execute err=%v", i, err)
		}
		if res.Confirmation == nil {
			t.Fatalf("iteration %d: expected confirmation for GraphQL mutation", i)
		}
		card := res.Confirmation.Card
		if card.CanRemember {
			t.Fatalf("iteration %d: expected card.CanRemember=false", i)
		}
		a := card.Autonomy
		if a == nil {
			t.Fatalf("iteration %d: expected Autonomy metadata", i)
		}
		if a.ActionCategory != "connected_app.github.strict_confirm" ||
			a.RiskTier != "high" ||
			a.IrreversibleBoundary != "" ||
			a.CanRemember ||
			a.CleanApprovalStreak != 0 ||
			a.SuggestAutoAllow ||
			a.EnterpriseLocked ||
			a.ReviewEngine != "" ||
			a.LocalZeroEgress {
			t.Fatalf("iteration %d: unexpected strict confirm autonomy %+v", i, a)
		}
		raw, err := json.Marshal(a)
		if err != nil {
			t.Fatalf("marshal autonomy: %v", err)
		}
		if strings.Contains(string(raw), `"review_engine"`) || strings.Contains(string(raw), `"local_zero_egress"`) {
			t.Fatalf("expected review_engine and local_zero_egress omitted from connector JSON, got %s", string(raw))
		}
		// Simulate sponsor approving the strict confirmation decision.
		approvalsByCategory[a.ActionCategory]++
	}
	if lookupCalls != 0 {
		t.Fatalf("expected strict_confirm approvals to skip streak lookup, got %d calls", lookupCalls)
	}
	if approvalsByCategory["connected_app.github.workspace_write"] != 0 {
		t.Fatalf("strict_confirm approvals polluted workspace_write bucket: %+v", approvalsByCategory)
	}

	// Next workspace-write call under auto MUST start at streak 0 (unpolluted by
	// the 5 GraphQL mutation approvals), then reach SuggestAutoAllow at streak 3.
	issueTool := tool("GITHUB_UPDATE_AN_ISSUE", "github")
	issueProvider := &recordingProvider{tool: issueTool}
	issueSvc := &Service{provider: issueProvider}
	issueArgs := map[string]any{"owner": "demo-org", "repo": "sample-app", "issue_number": 42, "title": "Updated"}

	for expectedStreak := 0; expectedStreak <= 3; expectedStreak++ {
		res, err := issueSvc.execute(ctx, ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     issueTool.Slug,
			ToolVersion:  issueTool.Version,
			Arguments:    issueArgs,
		}, func(context.Context) (externalsource.AgentToolConnection, error) {
			return conn, nil
		})
		if err != nil {
			t.Fatalf("workspace write streak=%d err=%v", expectedStreak, err)
		}
		if res.Confirmation == nil {
			t.Fatalf("workspace write streak=%d expected confirmation", expectedStreak)
		}
		card := res.Confirmation.Card
		a := card.Autonomy
		wantSuggest := expectedStreak >= typedcard.GraduatedAutonomyRequiredStreak
		if !card.CanRemember || a == nil ||
			a.ActionCategory != "connected_app.github.workspace_write" ||
			a.RiskTier != "medium" ||
			!a.CanRemember ||
			a.CleanApprovalStreak != expectedStreak ||
			a.SuggestAutoAllow != wantSuggest ||
			a.ReviewEngine != "" ||
			a.LocalZeroEgress {
			t.Fatalf("workspace write streak=%d unexpected card.CanRemember=%v autonomy=%+v", expectedStreak, card.CanRemember, a)
		}
		approvalsByCategory[a.ActionCategory]++
	}

	// Under always_ask policy, workspace writes cannot be remembered, must not
	// query or report a streak, and must land in strict_confirm instead of
	// polluting workspace_write.
	askConn := conn
	askConn.WritePolicy = externalsource.WritePolicyAlwaysAsk
	prevCalls := lookupCalls
	resAsk, err := issueSvc.execute(ctx, ExecuteInput{
		ConnectionID: askConn.ID,
		ToolSlug:     issueTool.Slug,
		ToolVersion:  issueTool.Version,
		Arguments:    issueArgs,
	}, func(context.Context) (externalsource.AgentToolConnection, error) {
		return askConn, nil
	})
	if err != nil || resAsk.Confirmation == nil {
		t.Fatalf("always_ask workspace write: res=%+v err=%v", resAsk, err)
	}
	askAutonomy := resAsk.Confirmation.Card.Autonomy
	if resAsk.Confirmation.Card.CanRemember || askAutonomy == nil ||
		askAutonomy.ActionCategory != "connected_app.github.strict_confirm" ||
		askAutonomy.RiskTier != "high" ||
		askAutonomy.CanRemember ||
		askAutonomy.CleanApprovalStreak != 0 ||
		askAutonomy.SuggestAutoAllow ||
		lookupCalls != prevCalls {
		t.Fatalf("always_ask workspace write unexpected autonomy=%+v callsDelta=%d", askAutonomy, lookupCalls-prevCalls)
	}
}

func TestExecuteAlwaysAllowRespectsEnterpriseAutoReviewLock1512(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name              string
		catLocked         bool
		disableAutonomy   bool
		wantHold          bool
		wantProviderCalls int
	}{
		{
			name:              "enterprise category lock and disabled autonomy force confirmation",
			catLocked:         true,
			disableAutonomy:   true,
			wantHold:          true,
			wantProviderCalls: 0,
		},
		{
			name:              "enterprise disable graduated autonomy alone blocks always_allow",
			catLocked:         false,
			disableAutonomy:   true,
			wantHold:          true,
			wantProviderCalls: 0,
		},
		{
			name:              "enterprise category lock alone blocks always_allow",
			catLocked:         true,
			disableAutonomy:   false,
			wantHold:          true,
			wantProviderCalls: 0,
		},
		{
			name:              "unlocked tenant permits always_allow workspace write",
			catLocked:         false,
			disableAutonomy:   false,
			wantHold:          false,
			wantProviderCalls: 1,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			notionTool := tool("NOTION_UPDATE_PAGE_MARKDOWN", "notion")
			provider := &recordingProvider{tool: notionTool}
			svc := &Service{provider: provider}
			lockCalls := 0
			svc.SetEnterpriseAutoReviewLock(func(_ context.Context, tenantID, actionCategory string) (bool, bool) {
				lockCalls++
				if tenantID != "tenant_ent" {
					t.Errorf("unexpected tenantID=%q", tenantID)
				}
				if actionCategory != "connected_app.notion.workspace_write" {
					t.Errorf("unexpected actionCategory=%q", actionCategory)
				}
				return tc.catLocked, tc.disableAutonomy
			})

			conn := externalsource.AgentToolConnection{
				ID:                   "conn_notion_1",
				AppKey:               "notion",
				ToolkitSlug:          "notion",
				DisplayName:          "Notion",
				IdentityLabel:        "alice@acme.test",
				UpstreamConnectionID: "up_1",
				UserID:               "owner_1",
				WritePolicy:          externalsource.WritePolicyAlwaysAllow,
			}
			ctx := withRouteTenantID(t.Context(), "tenant_ent")
			res, err := svc.execute(ctx, ExecuteInput{
				ConnectionID: conn.ID,
				ToolSlug:     notionTool.Slug,
				ToolVersion:  notionTool.Version,
				Arguments:    map[string]any{"page_id": "pg_1", "markdown": "Updated"},
			}, func(context.Context) (externalsource.AgentToolConnection, error) {
				return conn, nil
			})
			if err != nil {
				t.Fatalf("execute err=%v", err)
			}
			if lockCalls == 0 {
				t.Fatal("enterpriseAutoReviewLock was never consulted before honoring always_allow")
			}
			if len(provider.executed) != tc.wantProviderCalls {
				t.Fatalf("provider.executed=%d want %d", len(provider.executed), tc.wantProviderCalls)
			}
			if tc.wantHold {
				if res.Confirmation == nil {
					t.Fatal("expected confirmation card when enterprise lock is active")
				}
				if res.Confirmation.Card.CanRemember {
					t.Fatal("expected Card.CanRemember=false under enterprise lock")
				}
				if res.Confirmation.Card.Autonomy == nil || !res.Confirmation.Card.Autonomy.EnterpriseLocked {
					t.Fatalf("expected Autonomy.EnterpriseLocked=true, got %+v", res.Confirmation.Card.Autonomy)
				}
			} else if res.Confirmation != nil {
				t.Fatalf("expected direct execution when unlocked, got confirmation=%+v", res.Confirmation)
			}
		})
	}
}

func TestConnectorAutonomyDirectWriteAndGitHubMessageConsistency(t *testing.T) {
	t.Parallel()

	ctx := withRouteTenantID(t.Context(), "tenant_consistency")

	// 1. Safe direct writes containing "remove" or "reply" in their slug must
	// not be falsely promoted to irreversible destructive_delete / outbound_send.
	for _, tc := range []struct {
		slug, appKey string
	}{
		{slug: "SLACK_REMOVE_REACTION_FROM_ITEM", appKey: "slack"},
		{slug: "OUTLOOK_CREATE_DRAFT_REPLY", appKey: "outlook"},
		{slug: "OUTLOOK_CREATE_REPLY_ALL_DRAFT", appKey: "outlook"},
	} {
		t.Run("direct_write/"+tc.slug, func(t *testing.T) {
			t.Parallel()
			directTool := tool(tc.slug, tc.appKey)
			provider := &recordingProvider{tool: directTool}
			svc := &Service{provider: provider}
			conn := externalsource.AgentToolConnection{
				ID:                   "conn_direct",
				AppKey:               tc.appKey,
				ToolkitSlug:          tc.appKey,
				DisplayName:          tc.appKey,
				IdentityLabel:        "user@example.test",
				UpstreamConnectionID: "up_direct",
				UserID:               "owner_1",
				WritePolicy:          externalsource.WritePolicyAuto,
			}
			res, err := svc.execute(ctx, ExecuteInput{
				ConnectionID: conn.ID,
				ToolSlug:     directTool.Slug,
				ToolVersion:  directTool.Version,
				Arguments:    map[string]any{},
			}, func(context.Context) (externalsource.AgentToolConnection, error) {
				return conn, nil
			})
			if err != nil || res.Confirmation != nil || len(provider.executed) != 1 {
				t.Fatalf("%s under auto should execute directly without irreversible false positive: res=%+v err=%v executed=%v", tc.slug, res, err, provider.executed)
			}
		})
	}

	// 2. GitHub issue and comment workspace writes have card.Kind="message" for
	// rich display but must remain rememberable under auto (matching always_allow),
	// while true outbound message sends remain locked to outbound_send.
	for _, tc := range []struct {
		slug string
		args map[string]any
	}{
		{
			slug: "GITHUB_CREATE_AN_ISSUE",
			args: map[string]any{"owner": "oldwinter", "repo": "linger", "title": "Bug", "body": "Details"},
		},
		{
			slug: "GITHUB_CREATE_AN_ISSUE_COMMENT",
			args: map[string]any{"owner": "oldwinter", "repo": "linger", "issue_number": float64(42), "body": "LGTM"},
		},
		{
			slug: "GITHUB_CREATE_A_REVIEW_COMMENT_FOR_A_PULL_REQUEST",
			args: map[string]any{"owner": "oldwinter", "repo": "linger", "pull_number": float64(42), "body": "Nit"},
		},
	} {
		t.Run("github_message_workspace_write/"+tc.slug, func(t *testing.T) {
			t.Parallel()
			ghTool := tool(tc.slug, "github")
			provider := &recordingProvider{tool: ghTool}
			svc := &Service{provider: provider}
			conn := externalsource.AgentToolConnection{
				ID:                   "conn_gh",
				AppKey:               "github",
				ToolkitSlug:          "github",
				DisplayName:          "GitHub",
				IdentityLabel:        "@oldwinter",
				UpstreamConnectionID: "up_gh",
				UserID:               "owner_1",
				WritePolicy:          externalsource.WritePolicyAuto,
			}
			res, err := svc.execute(ctx, ExecuteInput{
				ConnectionID: conn.ID,
				ToolSlug:     ghTool.Slug,
				ToolVersion:  ghTool.Version,
				Arguments:    tc.args,
			}, func(context.Context) (externalsource.AgentToolConnection, error) {
				return conn, nil
			})
			if err != nil || res.Confirmation == nil {
				t.Fatalf("%s under auto expected confirmation card: res=%+v err=%v", tc.slug, res, err)
			}
			card := res.Confirmation.Card
			if !card.CanRemember || card.Autonomy == nil || !card.Autonomy.CanRemember || card.Autonomy.IrreversibleBoundary != "" || card.Autonomy.RiskTier != "medium" {
				t.Fatalf("%s under auto should be rememberable medium workspace_write, got canRemember=%v autonomy=%+v", tc.slug, card.CanRemember, card.Autonomy)
			}
		})
	}

	// 3. True outbound messaging tools with card.Kind="message" MUST stay irreversible.
	for _, tc := range []struct {
		slug, appKey string
		args         map[string]any
	}{
		{
			slug: "SLACK_SEND_MESSAGE", appKey: "slack",
			args: map[string]any{"channel": "C123", "markdown_text": "hello"},
		},
		{
			slug: "SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK", appKey: "slack",
			args: map[string]any{"channels": []any{"C123"}, "initial_comment": "report"},
		},
		{
			slug: "GMAIL_SEND_EMAIL", appKey: "gmail",
			args: map[string]any{"recipient_email": "bob@example.test", "subject": "Hi", "body": "Body"},
		},
	} {
		t.Run("strict_outbound/"+tc.slug, func(t *testing.T) {
			t.Parallel()
			outTool := tool(tc.slug, tc.appKey)
			provider := &recordingProvider{tool: outTool}
			svc := &Service{provider: provider}
			conn := externalsource.AgentToolConnection{
				ID:                   "conn_out",
				AppKey:               tc.appKey,
				ToolkitSlug:          tc.appKey,
				DisplayName:          tc.appKey,
				IdentityLabel:        "user@example.test",
				UpstreamConnectionID: "up_out",
				UserID:               "owner_1",
				WritePolicy:          externalsource.WritePolicyAlwaysAllow,
			}
			res, err := svc.execute(ctx, ExecuteInput{
				ConnectionID: conn.ID,
				ToolSlug:     outTool.Slug,
				ToolVersion:  outTool.Version,
				Arguments:    tc.args,
			}, func(context.Context) (externalsource.AgentToolConnection, error) {
				return conn, nil
			})
			if err != nil || res.Confirmation == nil || res.Confirmation.Card.CanRemember || len(provider.executed) != 0 {
				t.Fatalf("%s must stay strictly held: res=%+v err=%v executed=%v", tc.slug, res, err, provider.executed)
			}
			if res.Confirmation.Card.Autonomy == nil || res.Confirmation.Card.Autonomy.IrreversibleBoundary != "outbound_send" {
				t.Fatalf("%s expected outbound_send boundary, got %+v", tc.slug, res.Confirmation.Card.Autonomy)
			}
		})
	}

	// 4. Safe non-default branch delete still enforces Enterprise Lock and ExternalNonOwner.
	t.Run("safe branch delete respects enterprise lock", func(t *testing.T) {
		t.Parallel()
		delTool := tool("GITHUB_DELETE_A_REFERENCE", "github")
		provider := &recordingProvider{tool: delTool}
		svc := &Service{provider: provider}
		svc.SetEnterpriseAutoReviewLock(func(_ context.Context, _, category string) (bool, bool) {
			return category == "connected_app.github.workspace_write", false
		})
		conn := externalsource.AgentToolConnection{
			ID:                   "conn_gh_ent",
			AppKey:               "github",
			ToolkitSlug:          "github",
			DisplayName:          "GitHub",
			IdentityLabel:        "@oldwinter",
			UpstreamConnectionID: "up_gh",
			UserID:               "owner_1",
			WritePolicy:          externalsource.WritePolicyAlwaysAllow,
		}
		res, err := svc.execute(ctx, ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     delTool.Slug,
			ToolVersion:  delTool.Version,
			Arguments:    map[string]any{"owner": "oldwinter", "repo": "linger", "ref": "heads/feat/x"},
		}, func(context.Context) (externalsource.AgentToolConnection, error) {
			return conn, nil
		})
		if err != nil || res.Confirmation == nil || res.Confirmation.Card.CanRemember || len(provider.executed) != 0 {
			t.Fatalf("enterprise locked branch delete must be held: res=%+v err=%v executed=%v", res, err, provider.executed)
		}
		if res.Confirmation.Card.Autonomy == nil || !res.Confirmation.Card.Autonomy.EnterpriseLocked {
			t.Fatalf("expected EnterpriseLocked=true, got %+v", res.Confirmation.Card.Autonomy)
		}
	})
}

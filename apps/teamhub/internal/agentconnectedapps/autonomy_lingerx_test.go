package agentconnectedapps

import (
	"context"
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
			card := &typedcard.ConnectorWriteView{
				Kind:        "action",
				CanRemember: true,
			}
			svc.attachConnectorAutonomy(ctx, conn, confirmationAction{ToolSlug: tc.slug}, card)
			if card.CanRemember {
				t.Fatalf("expected CanRemember=false for %s", tc.slug)
			}
			if card.Autonomy == nil {
				t.Fatalf("expected Autonomy metadata for %s", tc.slug)
			}
			if card.Autonomy.RiskTier != "irreversible" || card.Autonomy.IrreversibleBoundary != tc.boundary || card.Autonomy.CanRemember {
				t.Fatalf("expected irreversible/%s for %s, got %+v", tc.boundary, tc.slug, card.Autonomy)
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
		card := &typedcard.ConnectorWriteView{
			Kind:        "action",
			CanRemember: true,
		}
		lockedSvc.attachConnectorAutonomy(ctx, externalsource.AgentToolConnection{AppKey: "github"}, confirmationAction{ToolSlug: "GITHUB_UPDATE_ISSUE"}, card)
		if card.CanRemember {
			t.Fatalf("expected enterprise lock to clear card.CanRemember")
		}
		if card.Autonomy == nil || !card.Autonomy.EnterpriseLocked || card.Autonomy.CanRemember {
			t.Fatalf("expected EnterpriseLocked=true and CanRemember=false, got %+v", card.Autonomy)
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
		disabledSvc.attachConnectorAutonomy(ctx, externalsource.AgentToolConnection{AppKey: "linear"}, confirmationAction{ToolSlug: "LINEAR_UPDATE_ISSUE"}, card)
		if card.CanRemember || card.Autonomy == nil || !card.Autonomy.EnterpriseLocked || card.Autonomy.CanRemember {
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
		unlockedSvc.attachConnectorAutonomy(ctx, externalsource.AgentToolConnection{AppKey: "linear"}, confirmationAction{ToolSlug: "LINEAR_UPDATE_ISSUE"}, card)
		if !card.CanRemember || card.Autonomy == nil || card.Autonomy.EnterpriseLocked || !card.Autonomy.CanRemember || card.Autonomy.RiskTier != "medium" {
			t.Fatalf("expected unlocked reversible write to remain rememberable, got card.CanRemember=%v autonomy=%+v", card.CanRemember, card.Autonomy)
		}
	})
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

package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestValidateRememberForRuntimePermissionRespectsIrreversibleAndEnterpriseLocks(t *testing.T) {
	t.Run("allows remember on eligible medium-risk runtime permission card", func(t *testing.T) {
		view, _ := json.Marshal(RuntimePermissionCard{
			Kind:  "code",
			Title: "Run pnpm test",
			Tool:  "Bash",
			Autonomy: &ActionAutonomyView{
				ActionCategory:      "shell.workspace_command",
				RiskTier:            "medium",
				CanRemember:         true,
				CleanApprovalStreak: 3,
				RequiredStreak:      3,
				SuggestAutoAllow:    true,
			},
		})
		ans, status, err := normalizeDecisionAnswer(DecisionKindRuntimePermission, view, DecisionAnswerCommand{
			Decision: "approve",
			Remember: true,
		})
		if err != nil {
			t.Fatalf("expected valid remember approval, got err=%v", err)
		}
		if status != "approved" || !ans.Remember {
			t.Fatalf("expected approved with Remember=true, got status=%q ans=%+v", status, ans)
		}
	})

	t.Run("rejects remember on irreversible boundary even if CanRemember was spoofed true", func(t *testing.T) {
		view, _ := json.Marshal(RuntimePermissionCard{
			Kind:  "code",
			Title: "Delete directory",
			Tool:  "Bash",
			Autonomy: &ActionAutonomyView{
				ActionCategory:       "shell.destructive_delete",
				RiskTier:             "irreversible",
				IrreversibleBoundary: "destructive_delete",
				CanRemember:          true,
			},
		})
		if _, _, err := normalizeDecisionAnswer(DecisionKindRuntimePermission, view, DecisionAnswerCommand{
			Decision: "approve",
			Remember: true,
		}); err == nil {
			t.Fatalf("expected ErrInvalid when remembering an irreversible action")
		}
	})

	t.Run("rejects remember when enterprise locked", func(t *testing.T) {
		view, _ := json.Marshal(RuntimePermissionCard{
			Kind:  "code",
			Title: "Run command",
			Tool:  "Bash",
			Autonomy: &ActionAutonomyView{
				ActionCategory:   "shell.workspace_command",
				RiskTier:         "medium",
				CanRemember:      true,
				EnterpriseLocked: true,
			},
		})
		if _, _, err := normalizeDecisionAnswer(DecisionKindRuntimePermission, view, DecisionAnswerCommand{
			Decision: "approve",
			Remember: true,
		}); err == nil {
			t.Fatalf("expected ErrInvalid when remembering an enterprise-locked action")
		}
	})

	t.Run("rejects remember on high-risk strict_confirm connector write even if view.CanRemember was spoofed true", func(t *testing.T) {
		view, _ := json.Marshal(ConnectorWriteView{
			Kind:        "change",
			App:         "github",
			Title:       "Run GITHUB_RUN_GRAPH_QL_QUERY",
			Tool:        "GITHUB_RUN_GRAPH_QL_QUERY",
			CanRemember: true,
			Autonomy: &ActionAutonomyView{
				ActionCategory: "connected_app.github.strict_confirm",
				RiskTier:       "high",
				CanRemember:    false,
				RequiredStreak: GraduatedAutonomyRequiredStreak,
			},
		})
		if _, _, err := normalizeDecisionAnswer(DecisionKindConnectorWrite, view, DecisionAnswerCommand{
			Decision: "approve",
			Remember: true,
		}); err == nil {
			t.Fatalf("expected ErrInvalid when remembering a strict_confirm connector write")
		}
	})
}

func TestRuntimeCategoryAutonomyRejectsNULAndControlBytes(t *testing.T) {
	svc := &Service{}
	badCategories := []string{
		"",
		"   ",
		"shell\x00evil",
		"shell\nevil",
		"shell\x07bell",
		strings.Repeat("a", 129),
	}
	for _, cat := range badCategories {
		if _, err := svc.RuntimeCategoryAutonomyStatus(context.Background(), "t1", "a1", cat); !errors.Is(err, ErrInvalid) {
			t.Fatalf("RuntimeCategoryAutonomyStatus(%q) err=%v want ErrInvalid", cat, err)
		}
		if _, err := svc.RevokeRuntimeCategoryAutonomy(context.Background(), "t1", "a1", cat); !errors.Is(err, ErrInvalid) {
			t.Fatalf("RevokeRuntimeCategoryAutonomy(%q) err=%v want ErrInvalid", cat, err)
		}
	}

	if summary, err := svc.RuntimeCategoryAutonomyStatus(context.Background(), "t1", "a1", "shell.cmd.pnpm.test"); err != nil || summary.ActionCategory != "shell.cmd.pnpm.test" {
		t.Fatalf("valid category failed: summary=%+v err=%v", summary, err)
	}
	if _, err := svc.RevokeRuntimeCategoryAutonomy(context.Background(), "t1", "a1", "shell.cmd.pnpm.test"); err != nil {
		t.Fatalf("valid revoke failed: %v", err)
	}
}

func TestConnectorAppKeyFromCategory1512(t *testing.T) {
	t.Parallel()
	cases := []struct {
		cat    string
		appKey string
		isConn bool
	}{
		{"connected_app.notion.workspace_write", "notion", true},
		{"connected_app.github.workspace_write", "github", true},
		{"connected_app.workspace_write", "", true},
		{"shell.cmd.pnpm.test", "", false},
		{"file_edit.workspace", "", false},
	}
	for _, tc := range cases {
		gotKey, gotIsConn := connectorAppKeyFromCategory(tc.cat)
		if gotKey != tc.appKey || gotIsConn != tc.isConn {
			t.Fatalf("connectorAppKeyFromCategory(%q) = (%q, %v), want (%q, %v)", tc.cat, gotKey, gotIsConn, tc.appKey, tc.isConn)
		}
	}
}

func TestRevokeRuntimeCategoryAutonomyResetsConnectorWritePolicyPostgres1512(t *testing.T) {
	dbURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if dbURL == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	defer pool.Close()

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	tenantID := "ten_1512_" + suffix
	accID := "acc_1512_" + suffix
	humanID := "act_1512_h_" + suffix
	agentID := "act_1512_a_" + suffix
	agentMgmtID := "agent_1512_" + suffix
	connID := "conn_1512_" + suffix
	grantID := "grant_1512_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM external_connection_agent_grants WHERE id = $1`, grantID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM external_connections WHERE id = $1`, connID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM agent_registrations WHERE actor_id = $1 AND tenant_id = $2`, agentID, tenantID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM actors WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM accounts WHERE id = $1`, accID)
	})

	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`, []any{accID, "u1512_" + suffix + "@example.com"}},
		{`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES ($1, $3, 'human', 'Alice', $2, NULL), ($4, $3, 'agent', 'Bot', NULL, $5)`, []any{humanID, accID, tenantID, agentID, "bot1512_" + suffix}},
		{`INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, agent_type, represented_human_actor_id, user_artifact_owner_actor_id,
			computer_id, local_runtime_type, workspace_grant_id
		) VALUES ($1, $2, $3, 'active', 'Bot', 'test-model', $4, 'anotherme', $4, $4, $5, 'codex', $6)`,
			[]any{agentID, tenantID, agentMgmtID, humanID, "comp_1512_" + suffix, "grant_ws_1512_" + suffix}},
		{`INSERT INTO external_connections(id, account_id, provider, upstream_connection_id, status, toolkit_slug, default_write_policy) VALUES ($1, $2, 'notion', $3, 'active', 'notion', 'auto')`, []any{connID, accID, "up_" + suffix}},
		{`INSERT INTO external_connection_agent_grants(id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status, write_policy) VALUES ($1, $2, $3, $4, $5, 'active', 'always_allow')`, []any{grantID, connID, tenantID, agentID, humanID}},
	} {
		if _, err := pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed SQL %q: %v", stmt.sql, err)
		}
	}

	svc := New(pool)
	revoked, err := svc.RevokeRuntimeCategoryAutonomy(ctx, tenantID, humanID, "connected_app.notion.workspace_write")
	if err != nil {
		t.Fatalf("RevokeRuntimeCategoryAutonomy: %v", err)
	}
	if revoked < 1 {
		t.Fatalf("expected revoked >= 1, got %d", revoked)
	}
	var policy string
	if err := pool.QueryRow(ctx, `SELECT write_policy FROM external_connection_agent_grants WHERE id = $1`, grantID).Scan(&policy); err != nil {
		t.Fatalf("query write_policy: %v", err)
	}
	if policy != "auto" {
		t.Fatalf("external_connection_agent_grants.write_policy = %q, want auto", policy)
	}
}

package mcpserver

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var mcpServer3251Suite testdb.Suite

func TestMain(m *testing.M) { os.Exit(mcpServer3251Suite.Run(m)) }

type mcpAuthFakeDB struct {
	allowWrite map[string]string // key: accountID+"|"+agentActorID -> callerActorID
	allowRead  map[string]string
}

func (db *mcpAuthFakeDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *mcpAuthFakeDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

func (db *mcpAuthFakeDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	agentID := args[0].(string)
	tenantID := args[1].(string)
	accountID := args[2].(string)
	key := accountID + "|" + agentID
	switch {
	case strings.Contains(sql, "-- name: AuthorizeAgentMCPServerWrite "):
		callerID, ok := db.allowWrite[key]
		if !ok {
			return mcpAuthFakeRow{err: pgx.ErrNoRows}
		}
		return mcpAuthFakeRow{vals: []any{agentID, tenantID, pgtype.Text{String: "mgmt_" + agentID, Valid: true}, true, callerID}}
	case strings.Contains(sql, "-- name: AuthorizeAgentMCPServerRead "):
		callerID, ok := db.allowRead[key]
		if !ok {
			return mcpAuthFakeRow{err: pgx.ErrNoRows}
		}
		return mcpAuthFakeRow{vals: []any{agentID, tenantID, pgtype.Text{String: "mgmt_" + agentID, Valid: true}, true, callerID}}
	default:
		return mcpAuthFakeRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
	}
}

type mcpAuthFakeRow struct {
	vals []any
	err  error
}

func (r mcpAuthFakeRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	for i := range dest {
		switch d := dest[i].(type) {
		case *string:
			*d = r.vals[i].(string)
		case *bool:
			*d = r.vals[i].(bool)
		case *pgtype.Text:
			*d = r.vals[i].(pgtype.Text)
		default:
			return fmt.Errorf("unsupported scan dest %T", dest[i])
		}
	}
	return nil
}

func TestAuthorizeAgentMCPServerWriteDistinguishesNotFoundVsForbidden3251(t *testing.T) {
	t.Parallel()
	db := &mcpAuthFakeDB{
		allowWrite: map[string]string{
			"acc_alice|agent_alice_am": "actor_alice",
		},
		allowRead: map[string]string{
			"acc_alice|agent_alice_am": "actor_alice",
			"acc_bob|agent_ws_gen":     "actor_bob",
		},
	}
	q := store.New(db)
	ctx := t.Context()

	// Admin has neither read nor write on Alice's private AnotherMe -> ErrNotFound (fail-closed).
	if _, err := authorizeAgentMCPServerWrite(ctx, q, "acc_admin", "ten_1", "agent_alice_am"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Admin authorizeAgentMCPServerWrite err = %v, want ErrNotFound", err)
	}
	// Alice owns her AnotherMe -> authorized.
	row, err := authorizeAgentMCPServerWrite(ctx, q, "acc_alice", "ten_1", "agent_alice_am")
	if err != nil || row.CallerActorID != "actor_alice" {
		t.Fatalf("Alice authorizeAgentMCPServerWrite = %+v err=%v", row, err)
	}
	// Bob can read workspace general agent but cannot write -> ErrForbidden.
	if _, err := authorizeAgentMCPServerWrite(ctx, q, "acc_bob", "ten_1", "agent_ws_gen"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("Bob authorizeAgentMCPServerWrite(workspace) err = %v, want ErrForbidden", err)
	}
}

func TestMCPServerServiceEffectiveOwnerPostgres3251(t *testing.T) {
	t.Parallel()
	pool := mcpServer3251Suite.Pool(t)
	ctx := t.Context()

	exec := func(sqlText string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sqlText, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql=%s", err, sqlText)
		}
	}

	const (
		tenantID = "ten_mcp_3251"
		accAdmin = "acc_mcp_3251_admin"
		accAlice = "acc_mcp_3251_alice"
		actAdmin = "act_mcp_3251_admin"
		actAlice = "act_mcp_3251_alice"
		actAM    = "act_mcp_3251_alice_am"
		actGen   = "act_mcp_3251_admin_gen"
	)

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES ($1,'mcp_admin@example.com','x'),($2,'mcp_alice@example.com','x')`, accAdmin, accAlice)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$3,'human','Admin',$4,NULL),
		($2,$3,'human','Alice',$5,NULL),
		($6,$3,'agent','Alice AM',NULL,'mcp-alice-am'),
		($7,$3,'agent','Admin Gen',NULL,'mcp-admin-gen')`,
		actAdmin, actAlice, tenantID, accAdmin, accAlice, actAM, actGen)
	exec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_type,status,instructions,
		created_by_actor_id,represented_human_actor_id,agent_management_id,runtime_model,
		computer_id,local_runtime_type,workspace_grant_id,visibility_scope,receives_all_messages,assignment_revision
	) VALUES (
		$1,$2,'anotherme','active','Alice AM',$3,$4,'am_mcp_3251','codex-default','comp_mcp_alice','codex','grant_mcp_alice','sponsor',true,1
	)`, actAM, tenantID, actAdmin, actAlice)
	exec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_type,status,instructions,
		created_by_actor_id,agent_management_id,runtime_model,
		computer_id,local_runtime_type,workspace_grant_id,visibility_scope,assignment_revision
	) VALUES (
		$1,$2,'general','active','Admin Gen',$3,'gen_mcp_3251','codex-default','comp_mcp_admin','codex','grant_mcp_admin','sponsor',1
	)`, actGen, tenantID, actAdmin)
	exec(`UPDATE agent_registrations SET user_artifact_owner_actor_id=NULL WHERE actor_id=$1`, actGen)

	svc := New(pool, nil, nil, nil)
	cmd := "npx"
	req := httpapi.AgentMcpServerCreateRequest{
		Name:      "linear-mcp",
		Transport: httpapi.AgentMcpTransport("stdio"),
		Command:   &cmd,
	}

	// Admin MUST be denied ListAgentServers, CreateAgentServer, and SetAgentInheritShared on Alice's AnotherMe.
	if _, err := svc.ListAgentServers(ctx, accAdmin, tenantID, actAM); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Admin ListAgentServers(Alice AM) err = %v, want ErrNotFound", err)
	}
	if _, err := svc.CreateAgentServer(ctx, accAdmin, tenantID, actAM, req); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Admin CreateAgentServer(Alice AM) err = %v, want ErrNotFound", err)
	}
	if _, err := svc.SetAgentInheritShared(ctx, accAdmin, tenantID, actAM, false); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Admin SetAgentInheritShared(Alice AM) err = %v, want ErrNotFound", err)
	}

	// Alice MUST succeed across CreateAgentServer, ListAgentServers, and SetAgentInheritShared on her AnotherMe.
	created, err := svc.CreateAgentServer(ctx, accAlice, tenantID, actAM, req)
	if err != nil || created.Name != "linear-mcp" {
		t.Fatalf("Alice CreateAgentServer(Alice AM) = %+v err=%v", created, err)
	}
	listed, err := svc.ListAgentServers(ctx, accAlice, tenantID, actAM)
	if err != nil || len(listed.Servers) != 1 || listed.Servers[0].McpServerId != created.McpServerId {
		t.Fatalf("Alice ListAgentServers(Alice AM) = %+v err=%v", listed, err)
	}
	if settings, err := svc.SetAgentInheritShared(ctx, accAlice, tenantID, actAM, false); err != nil || settings.InheritSharedMcps {
		t.Fatalf("Alice SetAgentInheritShared(Alice AM) = %+v err=%v", settings, err)
	}

	// Normal Admin-owned general agent still works 100% cleanly for Admin and denies Alice.
	if _, err := svc.ListAgentServers(ctx, accAdmin, tenantID, actGen); err != nil {
		t.Fatalf("Admin ListAgentServers(Admin Gen) err = %v", err)
	}
	if _, err := svc.ListAgentServers(ctx, accAlice, tenantID, actGen); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Alice ListAgentServers(Admin Gen) err = %v, want ErrNotFound", err)
	}
}

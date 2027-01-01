package agentregistry

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestEffectiveRegistrationOwnerOrder(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name             string
		artifactOwner    pgtype.Text
		representedHuman pgtype.Text
		createdBy        string
		want             string
	}{
		{
			name:             "admin-provisioned AnotherMe prefers user_artifact_owner_actor_id",
			artifactOwner:    pgtype.Text{String: "actor_bob", Valid: true},
			representedHuman: pgtype.Text{String: "actor_bob", Valid: true},
			createdBy:        "actor_alice",
			want:             "actor_bob",
		},
		{
			name:             "fallback AnotherMe with null user_artifact_owner uses represented_human_actor_id",
			artifactOwner:    pgtype.Text{},
			representedHuman: pgtype.Text{String: "actor_bob", Valid: true},
			createdBy:        "actor_alice",
			want:             "actor_bob",
		},
		{
			name:             "normal non-AnotherMe agent falls back to created_by_actor_id",
			artifactOwner:    pgtype.Text{},
			representedHuman: pgtype.Text{},
			createdBy:        "actor_owner",
			want:             "actor_owner",
		},
		{
			name:             "reassigned general agent prefers user_artifact_owner_actor_id",
			artifactOwner:    pgtype.Text{String: "actor_bob", Valid: true},
			representedHuman: pgtype.Text{},
			createdBy:        "actor_alice",
			want:             "actor_bob",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := EffectiveRegistrationOwner(tc.artifactOwner, tc.representedHuman, tc.createdBy)
			if got != tc.want {
				t.Fatalf("EffectiveRegistrationOwner() = %q, want %q", got, tc.want)
			}
		})
	}
}

type fakeEffectiveOwnerRow struct {
	scan func(dest ...any) error
}

func (r fakeEffectiveOwnerRow) Scan(dest ...any) error { return r.scan(dest...) }

type fakeEmptyRows struct {
	pgx.Rows
}

func (fakeEmptyRows) Close()     {}
func (fakeEmptyRows) Err() error { return nil }
func (fakeEmptyRows) Next() bool { return false }

type fakeRuntimeInheritanceDB struct {
	sources   map[string]store.GetAgentRuntimeInheritanceSourceRow
	fullRegs  map[string]store.GetAgentRegistrationRow
	computers map[string]store.RuntimeLocalComputer
}

func (db *fakeRuntimeInheritanceDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *fakeRuntimeInheritanceDB) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	if strings.Contains(sql, "ListOwnedLocalComputers") {
		return fakeEmptyRows{}, nil
	}
	return nil, errors.New("unexpected Query: " + sql)
}

func scanInheritanceRow(row store.GetAgentRuntimeInheritanceSourceRow, dest ...any) error {
	*(dest[0].(*string)) = row.ActorID
	*(dest[1].(*string)) = row.TenantID
	*(dest[2].(*string)) = row.Status
	*(dest[3].(*string)) = row.AgentType
	*(dest[4].(*string)) = row.CreatedByActorID
	*(dest[5].(*pgtype.Text)) = row.RepresentedHumanActorID
	*(dest[6].(*pgtype.Text)) = row.UserArtifactOwnerActorID
	*(dest[7].(*pgtype.Text)) = row.ComputerID
	*(dest[8].(*pgtype.Text)) = row.WorkspaceGrantID
	*(dest[9].(*pgtype.Text)) = row.LocalRuntimeType
	*(dest[10].(*string)) = row.RuntimeModel
	*(dest[11].(*pgtype.Text)) = row.RuntimeReasoningEffort
	*(dest[12].(*bool)) = row.FollowsAnotherMeRuntime
	*(dest[13].(*pgtype.Text)) = row.PendingRuntimeType
	*(dest[14].(*pgtype.Text)) = row.PendingRuntimeModel
	*(dest[15].(*pgtype.Text)) = row.PendingRuntimeReasoningEffort
	return nil
}

func (db *fakeRuntimeInheritanceDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	name := ""
	if fields := strings.Fields(sql); len(fields) >= 3 && fields[0] == "--" && fields[1] == "name:" {
		name = fields[2]
	}

	switch name {
	case "GetAgentRuntimeInheritanceSource":
		actorID := args[0].(string)
		tenantID := args[1].(string)
		row, ok := db.sources[actorID]
		if !ok || row.TenantID != tenantID {
			return fakeEffectiveOwnerRow{scan: func(...any) error { return pgx.ErrNoRows }}
		}
		return fakeEffectiveOwnerRow{scan: func(dest ...any) error {
			return scanInheritanceRow(row, dest...)
		}}

	case "GetSponsorAnotherMeRuntimeSource":
		tenantID := args[0].(string)
		sponsorID := args[1].(string)
		for _, row := range db.sources {
			if row.TenantID == tenantID &&
				row.AgentType == "anotherme" &&
				row.Status == "active" &&
				EffectiveRegistrationOwner(row.UserArtifactOwnerActorID, row.RepresentedHumanActorID, row.CreatedByActorID) == sponsorID {
				matched := row
				return fakeEffectiveOwnerRow{scan: func(dest ...any) error {
					return scanInheritanceRow(matched, dest...)
				}}
			}
		}
		return fakeEffectiveOwnerRow{scan: func(...any) error { return pgx.ErrNoRows }}

	case "GetAgentRuntimeLocalComputer":
		compID := args[0].(string)
		comp, ok := db.computers[compID]
		if !ok {
			return fakeEffectiveOwnerRow{scan: func(...any) error { return pgx.ErrNoRows }}
		}
		return fakeEffectiveOwnerRow{scan: func(dest ...any) error {
			*(dest[0].(*string)) = comp.ComputerID
			*(dest[1].(*string)) = comp.DisplayName
			*(dest[2].(*string)) = comp.Status
			*(dest[3].(*int64)) = comp.CredentialGeneration
			*(dest[4].(*int32)) = comp.ActiveOperations
			*(dest[5].(*[]byte)) = comp.RuntimeInventory
			*(dest[6].(*[]byte)) = comp.WorkspaceGrants
			*(dest[7].(*[]byte)) = comp.RuntimeDiagnostics
			*(dest[8].(*pgtype.Timestamptz)) = comp.LastSeenAt
			*(dest[9].(*pgtype.Timestamptz)) = comp.RemovedAt
			*(dest[10].(*pgtype.Timestamptz)) = comp.CreatedAt
			*(dest[11].(*pgtype.Timestamptz)) = comp.UpdatedAt
			*(dest[12].(*pgtype.Text)) = comp.DaemonID
			*(dest[13].(*[]byte)) = comp.DaemonPublicKey
			*(dest[14].(*int64)) = comp.DaemonIdentityVersion
			*(dest[15].(*pgtype.Text)) = comp.Platform
			*(dest[16].(*pgtype.Text)) = comp.DaemonVersion
			*(dest[17].(*pgtype.Text)) = comp.RecommendedVersion
			*(dest[18].(*string)) = comp.OwnerTenantID
			*(dest[19].(*string)) = comp.OwnerActorID
			*(dest[20].(*[]byte)) = comp.PluginInventory
			return nil
		}}

	case "GetAgentRegistration":
		actorID := args[0].(string)
		tenantID := args[1].(string)
		reg, ok := db.fullRegs[actorID]
		if !ok || reg.TenantID != tenantID {
			return fakeEffectiveOwnerRow{scan: func(...any) error { return pgx.ErrNoRows }}
		}
		return fakeEffectiveOwnerRow{scan: func(dest ...any) error {
			*(dest[0].(*string)) = reg.ActorID
			*(dest[1].(*string)) = reg.TenantID
			*(dest[2].(*pgtype.Text)) = reg.AgentManagementID
			*(dest[3].(*string)) = reg.Status
			*(dest[4].(*string)) = reg.Instructions
			*(dest[5].(*string)) = reg.RuntimeModel
			*(dest[6].(*string)) = reg.CreatedByActorID
			*(dest[7].(*pgtype.Timestamptz)) = reg.CreatedAt
			*(dest[8].(*pgtype.Timestamptz)) = reg.UpdatedAt
			*(dest[9].(*pgtype.Text)) = reg.ComputerID
			*(dest[10].(*pgtype.Text)) = reg.LocalRuntimeType
			*(dest[11].(*pgtype.Text)) = reg.WorkspaceGrantID
			*(dest[12].(*string)) = reg.VisibilityScope
			*(dest[13].(*string)) = reg.Description
			*(dest[14].(*int64)) = reg.ConfigurationRevision
			*(dest[15].(*string)) = reg.AgentType
			*(dest[16].(*pgtype.Text)) = reg.RepresentedHumanActorID
			*(dest[17].(*pgtype.Text)) = reg.UserArtifactOwnerActorID
			*(dest[18].(*pgtype.Text)) = reg.RuntimeReasoningEffort
			*(dest[19].(*pgtype.Text)) = reg.AvatarKey
			*(dest[20].(*int64)) = reg.RuntimeConfigurationRevision
			*(dest[21].(*int64)) = reg.AssignmentRevision
			*(dest[22].(*bool)) = reg.FollowsAnotherMeRuntime
			*(dest[23].(*pgtype.Timestamptz)) = reg.ArchivedAt
			*(dest[24].(*pgtype.Text)) = reg.ArchivedByActorID
			*(dest[25].(*pgtype.Text)) = reg.HelperPurpose
			*(dest[26].(*string)) = reg.HelperRule
			return nil
		}}

	default:
		return fakeEffectiveOwnerRow{scan: func(...any) error { return errors.New("unexpected query: " + name) }}
	}
}

func TestResolveInheritedAgentRuntimeInTxEffectiveOwnerParity(t *testing.T) {
	t.Parallel()

	grants := []byte(`[{"grant_id":"grant_bob","tenant_id":"tenant_acme","scope":"owner","label":"Workspace","mode":"workspace-write"}]`)
	bobComputer := store.RuntimeLocalComputer{
		ComputerID:      "comp_bob",
		DisplayName:     "Bob Mac",
		Status:          "online",
		OwnerTenantID:   "tenant_acme",
		OwnerActorID:    "actor_bob",
		WorkspaceGrants: grants,
	}
	aliceComputer := store.RuntimeLocalComputer{
		ComputerID:      "comp_alice",
		DisplayName:     "Alice Mac",
		Status:          "online",
		OwnerTenantID:   "tenant_acme",
		OwnerActorID:    "actor_alice",
		WorkspaceGrants: []byte(`[{"grant_id":"grant_alice","tenant_id":"tenant_acme","scope":"owner","label":"Workspace","mode":"workspace-write"}]`),
	}

	db := &fakeRuntimeInheritanceDB{
		computers: map[string]store.RuntimeLocalComputer{
			"comp_bob":   bobComputer,
			"comp_alice": aliceComputer,
		},
		sources: map[string]store.GetAgentRuntimeInheritanceSourceRow{
			"actor_bob_am": {
				ActorID:                  "actor_bob_am",
				TenantID:                 "tenant_acme",
				Status:                   "active",
				AgentType:                "anotherme",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_bob", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{String: "actor_bob", Valid: true},
				ComputerID:               pgtype.Text{String: "comp_bob", Valid: true},
				WorkspaceGrantID:         pgtype.Text{String: "grant_bob", Valid: true},
				LocalRuntimeType:         pgtype.Text{String: "codex", Valid: true},
				RuntimeModel:             "gpt-5.4",
				RuntimeReasoningEffort:   pgtype.Text{String: "high", Valid: true},
			},
			"actor_bob_am_fallback": {
				ActorID:                  "actor_bob_am_fallback",
				TenantID:                 "tenant_acme",
				Status:                   "active",
				AgentType:                "anotherme",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_bob", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{},
				ComputerID:               pgtype.Text{String: "comp_bob", Valid: true},
				WorkspaceGrantID:         pgtype.Text{String: "grant_bob", Valid: true},
				LocalRuntimeType:         pgtype.Text{String: "claude", Valid: true},
				RuntimeModel:             "claude-sonnet-4-5",
			},
			"actor_alice_gen": {
				ActorID:                  "actor_alice_gen",
				TenantID:                 "tenant_acme",
				Status:                   "active",
				AgentType:                "general",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{},
				UserArtifactOwnerActorID: pgtype.Text{},
				ComputerID:               pgtype.Text{String: "comp_alice", Valid: true},
				WorkspaceGrantID:         pgtype.Text{String: "grant_alice", Valid: true},
				LocalRuntimeType:         pgtype.Text{String: "codex", Valid: true},
				RuntimeModel:             "gpt-5.4-mini",
				FollowsAnotherMeRuntime:  false,
			},
		},
	}
	queries := store.New(db)
	ctx := t.Context()

	// 1. Admin-provisioned AnotherMe: Bob succeeds, Admin Alice is denied.
	res, err := ResolveInheritedAgentRuntimeInTx(ctx, queries, "tenant_acme", "actor_bob", "actor_bob_am", RuntimeOverride{})
	if err != nil {
		t.Fatalf("Bob ResolveInheritedAgentRuntimeInTx err = %v, want nil", err)
	}
	if res.Source != RuntimeInheritanceSourceAnotherMe || !res.FollowsAnotherMeRuntime || res.Runtime.Model != "gpt-5.4" ||
		*res.Runtime.Placement.ComputerId != "comp_bob" || *res.Runtime.Placement.RuntimeType != httpapi.LocalRuntimeTypeCodex {
		t.Fatalf("unexpected Bob inherited runtime: %+v", res)
	}
	if _, err := ResolveInheritedAgentRuntimeInTx(ctx, queries, "tenant_acme", "actor_alice", "actor_bob_am", RuntimeOverride{}); !errors.Is(err, collaboration.ErrAgentSponsorRequired) {
		t.Fatalf("Admin Alice ResolveInheritedAgentRuntimeInTx on Bob AnotherMe err = %v, want ErrAgentSponsorRequired", err)
	}

	// 2. Fallback case (user_artifact_owner=NULL, represented_human=Bob, created_by=Alice): Bob succeeds, Alice denied.
	fbRes, err := ResolveInheritedAgentRuntimeInTx(ctx, queries, "tenant_acme", "actor_bob", "actor_bob_am_fallback", RuntimeOverride{})
	if err != nil {
		t.Fatalf("Bob fallback ResolveInheritedAgentRuntimeInTx err = %v, want nil", err)
	}
	if fbRes.Source != RuntimeInheritanceSourceAnotherMe || fbRes.Runtime.Model != "claude-sonnet-4-5" || *fbRes.Runtime.Placement.ComputerId != "comp_bob" {
		t.Fatalf("unexpected Bob fallback inherited runtime: %+v", fbRes)
	}
	if _, err := ResolveInheritedAgentRuntimeInTx(ctx, queries, "tenant_acme", "actor_alice", "actor_bob_am_fallback", RuntimeOverride{}); !errors.Is(err, collaboration.ErrAgentSponsorRequired) {
		t.Fatalf("Admin Alice fallback ResolveInheritedAgentRuntimeInTx err = %v, want ErrAgentSponsorRequired", err)
	}

	// 3. Direct Human creation (callerActorID == ""): Bob inherits Bob's AnotherMe; Admin Alice does NOT inherit Bob's AnotherMe.
	directBob, err := ResolveInheritedAgentRuntimeInTx(ctx, queries, "tenant_acme", "actor_bob", "", RuntimeOverride{})
	if err != nil || directBob.Source != RuntimeInheritanceSourceAnotherMe || *directBob.Runtime.Placement.ComputerId != "comp_bob" {
		t.Fatalf("direct Bob ResolveInheritedAgentRuntimeInTx = (%+v, %v), want comp_bob AnotherMe", directBob, err)
	}
	if _, err := ResolveInheritedAgentRuntimeInTx(ctx, queries, "tenant_acme", "actor_alice", "", RuntimeOverride{}); !errors.Is(err, ErrAgentPlacementTargetUnavailable) {
		t.Fatalf("direct Alice ResolveInheritedAgentRuntimeInTx err = %v, want ErrAgentPlacementTargetUnavailable (must not inherit Bob AnotherMe)", err)
	}

	// 4. Normal user-owned General Agent (NULL owner columns, created_by=Alice): Alice succeeds, Bob denied.
	genRes, err := ResolveInheritedAgentRuntimeInTx(ctx, queries, "tenant_acme", "actor_alice", "actor_alice_gen", RuntimeOverride{})
	if err != nil || genRes.Source != RuntimeInheritanceSourceInitiatingAgent || genRes.Runtime.Model != "gpt-5.4-mini" {
		t.Fatalf("Alice normal general ResolveInheritedAgentRuntimeInTx = (%+v, %v)", genRes, err)
	}
	if _, err := ResolveInheritedAgentRuntimeInTx(ctx, queries, "tenant_acme", "actor_bob", "actor_alice_gen", RuntimeOverride{}); !errors.Is(err, collaboration.ErrAgentSponsorRequired) {
		t.Fatalf("Bob on Alice general agent err = %v, want ErrAgentSponsorRequired", err)
	}
}

func TestSiblingAgentRegistryEffectiveOwnerChecks(t *testing.T) {
	t.Parallel()

	db := &fakeRuntimeInheritanceDB{
		fullRegs: map[string]store.GetAgentRegistrationRow{
			"actor_bob_am": {
				ActorID:                  "actor_bob_am",
				TenantID:                 "tenant_acme",
				Status:                   "active",
				AgentType:                "anotherme",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_bob", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{String: "actor_bob", Valid: true},
			},
			"actor_bob_am_fb": {
				ActorID:                  "actor_bob_am_fb",
				TenantID:                 "tenant_acme",
				Status:                   "active",
				AgentType:                "anotherme",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_bob", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{},
			},
		},
	}
	svc := &Service{queries: store.New(db)}
	ctx := t.Context()

	// precheckSponsorAvatarTarget allows Bob and denies provisioning Admin Alice (both populated and fallback).
	for _, targetID := range []string{"actor_bob_am", "actor_bob_am_fb"} {
		if err := svc.precheckSponsorAvatarTarget(ctx, "tenant_acme", "actor_bob", targetID); err != nil {
			t.Fatalf("Bob precheckSponsorAvatarTarget(%s) err = %v, want nil", targetID, err)
		}
		if err := svc.precheckSponsorAvatarTarget(ctx, "tenant_acme", "actor_alice", targetID); !errors.Is(err, collaboration.ErrAgentSponsorRequired) {
			t.Fatalf("Admin Alice precheckSponsorAvatarTarget(%s) err = %v, want ErrAgentSponsorRequired", targetID, err)
		}
	}

	// validateLockedActiveGeneralHelper respects user_artifact_owner_actor_id override on general agents.
	reassignedHelper := store.GetAgentRegistrationForUpdateRow{
		ActorID:                  "actor_helper_reassigned",
		TenantID:                 "tenant_acme",
		Status:                   "active",
		AgentType:                "general",
		CreatedByActorID:         "actor_alice",
		UserArtifactOwnerActorID: pgtype.Text{String: "actor_bob", Valid: true},
	}
	if err := validateLockedActiveGeneralHelper(reassignedHelper, nil, "actor_bob"); err != nil {
		t.Fatalf("Bob validateLockedActiveGeneralHelper err = %v, want nil", err)
	}
	if err := validateLockedActiveGeneralHelper(reassignedHelper, nil, "actor_alice"); !errors.Is(err, collaboration.ErrAgentSponsorRequired) {
		t.Fatalf("Alice validateLockedActiveGeneralHelper err = %v, want ErrAgentSponsorRequired", err)
	}

	// ProjectAgentRuntimeConfigSnapshot emits effective owner (Bob), never provisioning Admin Alice.
	snap, err := ProjectAgentRuntimeConfigSnapshot(store.GetMaterializableAgentRuntimeRegistrationByManagementIDRow{
		ActorID:                      "actor_bob_am",
		TenantID:                     "tenant_acme",
		Status:                       "active",
		AgentManagementID:            pgtype.Text{String: "mgmt_bob_am", Valid: true},
		ConfigurationRevision:        1,
		RuntimeConfigurationRevision: 1,
		AssignmentRevision:           1,
		Instructions:                 "Represent Bob",
		RuntimeModel:                 "gpt-5.4",
		ComputerID:                   pgtype.Text{String: "comp_bob", Valid: true},
		LocalRuntimeType:             pgtype.Text{String: "codex", Valid: true},
		WorkspaceGrantID:             pgtype.Text{String: "grant_bob", Valid: true},
		AgentType:                    "anotherme",
		CreatedByActorID:             "actor_alice",
		RepresentedHumanActorID:      pgtype.Text{String: "actor_bob", Valid: true},
		UserArtifactOwnerActorID:     pgtype.Text{},
		DisplayName:                  "Bob AnotherMe",
	})
	if err != nil {
		t.Fatalf("ProjectAgentRuntimeConfigSnapshot err = %v", err)
	}
	if snap.Runtime.Placement.OwnerActorId != "actor_bob" {
		t.Fatalf("Placement.OwnerActorId = %q, want actor_bob", snap.Runtime.Placement.OwnerActorId)
	}
}

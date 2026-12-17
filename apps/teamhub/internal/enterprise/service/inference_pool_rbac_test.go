package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
)

func TestInferenceTokenRBACHierarchyPreventsAdminTargetingOwner1763(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)

	pub, _, env := newSignedTestLicense(t, now, license.EditionEnterprise, 10, 4, license.AllModules(), now.Add(30*24*time.Hour), 7)
	svc, repo, _ := newTestService(t, &now, config.EnterpriseConfig{
		Mode:             true,
		LicensePublicKey: formatKeyOverride("test-k1", pub),
	})

	ownerActor := AuditActor{AccountID: "acc_owner", Role: RoleOwner}
	if _, err := svc.InstallLicense(ctx, "ten_tok_rbac", env, ownerActor); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}
	org, err := svc.EnsureOrganization(ctx, "ten_tok_rbac")
	if err != nil {
		t.Fatalf("EnsureOrganization: %v", err)
	}

	// Seed active members for owner, second owner, admin, security_admin, and member.
	for _, m := range []Member{
		{ID: "mem_owner1", OrgID: org.ID, TenantID: "ten_tok_rbac", AccountID: "acc_owner", ActorID: "act_owner", Email: "owner@acme.local", Role: RoleOwner, Status: MemberStatusActive, SeatOccupied: true, CreatedAt: now, UpdatedAt: now},
		{ID: "mem_owner2", OrgID: org.ID, TenantID: "ten_tok_rbac", AccountID: "acc_owner2", ActorID: "act_owner2", Email: "owner2@acme.local", Role: RoleOwner, Status: MemberStatusActive, SeatOccupied: true, CreatedAt: now, UpdatedAt: now},
		{ID: "mem_admin", OrgID: org.ID, TenantID: "ten_tok_rbac", AccountID: "acc_admin", ActorID: "act_admin", Email: "admin@acme.local", Role: RoleAdmin, Status: MemberStatusActive, SeatOccupied: true, CreatedAt: now, UpdatedAt: now},
		{ID: "mem_sec", OrgID: org.ID, TenantID: "ten_tok_rbac", AccountID: "acc_sec", ActorID: "act_sec", Email: "sec@acme.local", Role: RoleSecurityAdmin, Status: MemberStatusActive, SeatOccupied: true, CreatedAt: now, UpdatedAt: now},
		{ID: "mem_member", OrgID: org.ID, TenantID: "ten_tok_rbac", AccountID: "acc_member", ActorID: "act_member", Email: "member@acme.local", Role: RoleMember, Status: MemberStatusActive, SeatOccupied: true, CreatedAt: now, UpdatedAt: now},
	} {
		if _, err := repo.UpsertMembership(ctx, m); err != nil {
			t.Fatalf("UpsertMembership %s: %v", m.AccountID, err)
		}
	}

	adminActor := AuditActor{AccountID: "acc_admin", Role: RoleAdmin}
	secActor := AuditActor{AccountID: "acc_sec", Role: RoleSecurityAdmin}
	memberActor := AuditActor{AccountID: "acc_member", Role: RoleMember}

	ownerTok, err := svc.CreateInferenceToken(ctx, "ten_tok_rbac", CreateInferenceTokenInput{
		TargetAccountID: "acc_owner",
		Label:           "owner-key",
	}, ownerActor)
	if err != nil {
		t.Fatalf("owner CreateInferenceToken self: %v", err)
	}

	// 1. RoleAdmin and RoleSecurityAdmin MUST NOT mint or revoke tokens targeting RoleOwner (#1763).
	for _, actor := range []AuditActor{adminActor, secActor} {
		if _, err := svc.CreateInferenceToken(ctx, "ten_tok_rbac", CreateInferenceTokenInput{
			TargetAccountID: "acc_owner",
			Label:           "escalated-owner-key",
		}, actor); !errors.Is(err, ErrForbidden) {
			t.Fatalf("%s minting token for owner: err=%v want ErrForbidden", actor.Role, err)
		}
		if err := svc.RevokeInferenceToken(ctx, "ten_tok_rbac", ownerTok.Token.ID, actor); !errors.Is(err, ErrForbidden) {
			t.Fatalf("%s revoking owner token: err=%v want ErrForbidden", actor.Role, err)
		}
	}

	// 2. RoleAdmin and RoleSecurityAdmin CAN mint/revoke tokens for themselves and RoleMember.
	adminSelfTok, err := svc.CreateInferenceToken(ctx, "ten_tok_rbac", CreateInferenceTokenInput{
		TargetAccountID: "acc_admin",
		Label:           "admin-self",
	}, adminActor)
	if err != nil {
		t.Fatalf("admin self CreateInferenceToken: %v", err)
	}
	if err := svc.RevokeInferenceToken(ctx, "ten_tok_rbac", adminSelfTok.Token.ID, adminActor); err != nil {
		t.Fatalf("admin self RevokeInferenceToken: %v", err)
	}
	memberTokByAdmin, err := svc.CreateInferenceToken(ctx, "ten_tok_rbac", CreateInferenceTokenInput{
		TargetAccountID: "acc_member",
		Label:           "member-by-admin",
	}, adminActor)
	if err != nil {
		t.Fatalf("admin minting member token: %v", err)
	}
	if err := svc.RevokeInferenceToken(ctx, "ten_tok_rbac", memberTokByAdmin.Token.ID, secActor); err != nil {
		t.Fatalf("security_admin revoking member token: %v", err)
	}

	// 3. RoleMember cannot mint or revoke another account's token.
	if _, err := svc.CreateInferenceToken(ctx, "ten_tok_rbac", CreateInferenceTokenInput{
		TargetAccountID: "acc_admin",
		Label:           "member-escalate",
	}, memberActor); !errors.Is(err, ErrForbidden) {
		t.Fatalf("member minting admin token: err=%v want ErrForbidden", err)
	}
	if err := svc.RevokeInferenceToken(ctx, "ten_tok_rbac", ownerTok.Token.ID, memberActor); !errors.Is(err, ErrForbidden) {
		t.Fatalf("member revoking owner token: err=%v want ErrForbidden", err)
	}

	// 4. RoleOwner CAN mint and revoke tokens for another RoleOwner.
	owner2Tok, err := svc.CreateInferenceToken(ctx, "ten_tok_rbac", CreateInferenceTokenInput{
		TargetAccountID: "acc_owner2",
		Label:           "owner2-key",
	}, ownerActor)
	if err != nil {
		t.Fatalf("owner minting owner2 token: %v", err)
	}
	if err := svc.RevokeInferenceToken(ctx, "ten_tok_rbac", owner2Tok.Token.ID, ownerActor); err != nil {
		t.Fatalf("owner revoking owner2 token: %v", err)
	}
}
